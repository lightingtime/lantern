import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink } from "../icons.ts";
import { platform, platformVersionLabel } from "../../services/platform";
import { copyToClipboard } from "../../utils/clipboard";
import Button from "../ui/Button";
import Segmented from "../ui/Segmented";
import { feedbackIssue, ISSUES_URL } from "./feedback-issue";
import { SettingsGroup, SettingsNotice } from "./SettingsRow";

const KINDS = ["problem", "idea", "other"] as const;
type Kind = (typeof KINDS)[number];
/** `openUrl` answers before the browser shows, so a second tap waits this long. */
const REOPEN_AFTER_MS = 1_500;

/** Kept while the app runs, so closing settings to look something up loses nothing. */
const draft: { kind: Kind; message: string; device: string | null } = { kind: "problem", message: "", device: null };

const FIELD = "field-soft block w-full resize-none rounded-field bg-bg-surface px-3.5 py-2.5 text-callout text-text-primary outline-none placeholder:text-text-placeholder touch:text-subhead";

/**
 * 反馈: written here, posted by the reader on GitHub as a public issue. Lantern
 * sends nothing itself; the button only opens the filled-in page.
 */
export default function FeedbackSettings() {
  const { t } = useTranslation();
  const [kind, setKind] = useState(draft.kind);
  const [message, setMessage] = useState(draft.message);
  const [device, setDevice] = useState(draft.device ?? "");
  const [result, setResult] = useState<"copied" | "copyFailed" | "failed" | null>(null);

  useEffect(() => {
    if (draft.device !== null) return;
    let live = true;
    const fill = (version: string) => {
      if (!live || draft.device !== null) return;
      draft.device = [version, platformVersionLabel()].filter(Boolean).join("\n");
      setDevice(draft.device);
    };
    invoke<{ version: string; test_build?: string | null }>("app_build_info")
      .then((build) => fill(`Lantern ${build.test_build ?? build.version}`))
      .catch(() => fill("Lantern"));
    return () => { live = false; };
  }, []);

  const opening = useRef(false);
  const submit = async () => {
    if (opening.current) return;
    opening.current = true;
    try {
      await openIssue();
    } finally {
      window.setTimeout(() => { opening.current = false; }, REOPEN_AFTER_MS);
    }
  };

  const openIssue = async () => {
    setResult(null);
    const issue = feedbackIssue({
      kindLabel: t(`settings.feedback.kinds.${kind}`),
      message,
      device,
      pasteHere: t("settings.feedback.pasteHere"),
      shortLinks: platform.needsShortLinks,
    });
    // Without the copy the page would open empty, so stop here if it failed.
    if (issue.copy !== null && !(await copyToClipboard(issue.copy))) return setResult("copyFailed");
    try {
      await openUrl(issue.url);
      if (issue.copy !== null) setResult("copied");
    } catch {
      setResult("failed");
    }
  };

  return (
    <div className="flex flex-col gap-3 pb-4 pt-1">
      <SettingsNotice tone="warn">{t("settings.feedback.public")}</SettingsNotice>
      <Segmented
        fill
        label={t("settings.feedback.kind")}
        value={kind}
        onChange={(value) => { draft.kind = value; setKind(value); }}
        options={KINDS.map((value) => ({ value, label: t(`settings.feedback.kinds.${value}`) }))}
      />
      <SettingsGroup label={t("settings.feedback.message")}>
        <textarea
          rows={5}
          aria-label={t("settings.feedback.message")}
          placeholder={t(`settings.feedback.placeholder.${kind}`)}
          value={message}
          onChange={(event) => { draft.message = event.target.value; setMessage(event.target.value); }}
          className={FIELD}
        />
      </SettingsGroup>
      <SettingsGroup label={t("settings.feedback.device")} footnote={t("settings.feedback.deviceHint")}>
        <textarea
          rows={2}
          spellCheck={false}
          aria-label={t("settings.feedback.device")}
          value={device}
          onChange={(event) => { draft.device = event.target.value; setDevice(event.target.value); }}
          className={FIELD}
        />
      </SettingsGroup>
      <div className="flex flex-col gap-1 text-caption text-text-muted">
        <p>{t("settings.feedback.next")}</p>
        <p>{t("settings.feedback.account")}</p>
      </div>
      {result && (
        <SettingsNotice tone={result === "copied" ? "ok" : "danger"}>{t(`settings.feedback.${result}`)}</SettingsNotice>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 max-md:flex-col-reverse max-md:items-stretch">
        <Button variant="ghost" className="justify-center" onClick={() => { void openUrl(ISSUES_URL).catch(() => setResult("failed")); }}>
          {t("settings.feedback.browse")}
        </Button>
        <Button variant="primary" className="justify-center gap-1.5" disabled={!message.trim()} onClick={() => void submit()}>
          {t("settings.feedback.submit")}
          <ExternalLink size={16} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
