import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getAllSettings } from "../../hooks/useSettings";
import { AlertCircle } from "../icons.ts";
import { listenForSettingsChanged } from "../settings-events";
import { openSettings } from "../settings-open";
import { isCefrLevelUnset } from "./onboarding-state";
import { AI_CONFIG_CHANGED_EVENT, fetchAiConfigured } from "./ai-configured";

type Reason = "aiNotConfigured" | "levelNotSet" | null;

// Remember the most recent resolved hint across `<Home>` remounts (e.g.
// returning from `/reader/:id`) so the shelf never jumps downward ~52 px
// mid-transition when the async check re-resolves. Cold start stays `null`
// until the first check completes, avoiding false warnings on first paint.
let cachedHintChecked = false;
let cachedHintReason: Reason = null;
// Across mounts too: only the newest check may answer, or an older one that
// finishes last would bring back what was true before a change.
let latestCheck = 0;

/**
 * A quiet reminder atop the library for whichever setup step onboarding was
 * skipped on. It carries no dismiss button on purpose — the way to make it
 * go away is to fix the thing, not to hide the reminder — and it does go
 * away on its own, in this window or any other, the moment that happens.
 *
 * AI-not-configured takes priority over level-not-set: lookups being fully
 * broken matters more than explanations being pitched slightly wrong.
 */
export default function LibraryHintBanner() {
  const { t } = useTranslation();
  // Nothing shown until the first check resolves, so a slow AI list query
  // never flashes a false warning on first paint.
  const [reason, setReason] = useState<Reason>(() => cachedHintReason);
  const [checked, setChecked] = useState(() => cachedHintChecked);

  const check = useCallback(async () => {
    const run = ++latestCheck;
    // Unable to check — say nothing rather than nag on a guess.
    let next: Reason = null;
    try {
      const [settings, aiConfigured] = await Promise.all([getAllSettings(), fetchAiConfigured()]);
      if (aiConfigured === false) next = "aiNotConfigured";
      else if (aiConfigured && isCefrLevelUnset(settings)) next = "levelNotSet";
    } catch {
      next = null;
    }
    if (run !== latestCheck) return;
    cachedHintReason = next;
    cachedHintChecked = true;
    setReason(next);
    setChecked(true);
  }, []);

  useEffect(() => {
    void check();
    const onFocus = () => void check();
    window.addEventListener("focus", onFocus);
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, onFocus);
    const unlisten = listenForSettingsChanged(onFocus);
    return () => {
      void unlisten.then((stop) => stop()).catch(() => {});
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(AI_CONFIG_CHANGED_EVENT, onFocus);
    };
  }, [check]);

  if (!checked || !reason) return null;

  return (
    <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-bg-muted px-page py-2">
      <div className="flex min-w-0 items-center gap-2 text-caption text-text-secondary">
        <AlertCircle size={14} className="shrink-0 text-text-muted" />
        {/* Wraps rather than truncates. Both hints spend their second half
            saying what stops working — "…查词和解释暂时用不了" — and a phone
            has room for about the first half, so a single truncated line cut
            the sentence exactly where it started to matter. Still capped at
            two lines: this is a hint above the shelf, not a paragraph. */}
        <span className="line-clamp-2">{t(`home.onboardingHint.${reason}`)}</span>
      </div>
      <button
        type="button"
        onClick={() => openSettings(reason === "aiNotConfigured" ? "services" : "general")}
        className="tap-44 shrink-0 text-caption font-medium text-accent-text hover:opacity-70"
      >
        {t("home.onboardingHint.openSettings")}
      </button>
    </div>
  );
}
