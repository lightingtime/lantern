/** How long an answered check keeps the automatic one quiet. */
export const AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How often an open app looks whether a check is due, and retries a failed one. */
export const AUTO_CHECK_TICK_MS = 15 * 60 * 1000;

/**
 * Whether the automatic check should run now. A next check more than a full
 * interval away means the clock was set back, so it counts as due.
 */
export function isAutoCheckDue(now: number, nextCheckAt: number): boolean {
  return now >= nextCheckAt || nextCheckAt - now > AUTO_CHECK_INTERVAL_MS;
}

/**
 * Settings key: the version number the reader last dismissed from the
 * automatic update toast.
 *
 * Version-keyed, not a boolean flag. A flag can only mean "a toast has been
 * shown and dismissed" — once set, there is no way back to "show the next
 * one", so the very next real release would stay silent forever too. Storing
 * the version means dismissing v2.1.0 goes quiet only for v2.1.0; a
 * subsequently released v2.2.0 compares unequal and prompts again.
 */
export const DISMISSED_UPDATE_VERSION_KEY = "dismissed_update_version";

/**
 * Whether an automatic (non-manual) check should stay silent for the given
 * available version, because the reader already dismissed exactly this one.
 *
 * A manual check — the menu item or the Settings row — always answers for
 * real: someone who explicitly asked "is there an update" gets a real
 * answer, including "yes, the one you dismissed before."
 *
 * Kept out of `useUpdater` so it can be read and tested without a React tree.
 * The rest of the update lifecycle moved into that hook when downloads started
 * living on disk across sessions; this decision did not have to move with it.
 */
export function shouldSuppressAutoPrompt(
  manual: boolean,
  latestVersion: string,
  dismissedVersion: string | null | undefined,
): boolean {
  if (manual) return false;
  return dismissedVersion === latestVersion;
}
