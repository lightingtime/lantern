import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isAiConfigured, type AiCredentialLike, type AiProfileLike } from "./onboarding-state";

/** Sent on `window` once an AI service, model or key has been saved here. */
export const AI_CONFIG_CHANGED_EVENT = "lantern:ai-config-changed";

/** Said right after a write, so it is heard even if the page that wrote has closed. */
export function announceAiConfigChange(): void {
  window.dispatchEvent(new CustomEvent(AI_CONFIG_CHANGED_EVENT));
}

/**
 * Whether this device has an AI service a person can actually use — the one
 * definition onboarding, the library hint, the X-ray panel and the 阅读辅助
 * rows all share (`isAiConfigured`: an enabled, non-invalid credential on an
 * enabled profile), read through the same two commands.
 *
 * `null`, not `false`, when the check itself fails: callers fail open rather
 * than grey out or block on a guess.
 */
export async function fetchAiConfigured(): Promise<boolean | null> {
  try {
    const profiles = await invoke<AiProfileLike[]>("ai_list_profiles");
    const credentialLists = await Promise.all(
      profiles.map((profile) => invoke<AiCredentialLike[]>("ai_list_credentials", { profileId: profile.id })),
    );
    return isAiConfigured(profiles, credentialLists.flat());
  } catch {
    return null;
  }
}

/**
 * `fetchAiConfigured` once on mount, again when the AI settings change, and
 * again when the window regains focus (the reader may have gone off to set a
 * key up elsewhere). `null` until the
 * first answer, and whenever the check fails.
 */
export function useAiConfigured(): boolean | null {
  const [configured, setConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    let latest = 0;
    const check = () => {
      const run = ++latest;
      void fetchAiConfigured().then((value) => {
        // An older check may finish last, with what was true before the change.
        if (live && run === latest) setConfigured(value);
      });
    };
    check();
    window.addEventListener("focus", check);
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, check);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
      window.removeEventListener(AI_CONFIG_CHANGED_EVENT, check);
    };
  }, []);
  return configured;
}
