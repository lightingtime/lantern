/**
 * Pure pieces of 重置全部数据, kept free of React and Tauri so they run under
 * the plain `node:test` runner (see tests/reset-data.test.ts).
 */

/** Typed the same in every interface language, by design of the spec. */
export const RESET_CONFIRMATION_WORD = "RESET";

/** Exact word, case-sensitive; surrounding whitespace from a paste is forgiven. */
export function isResetConfirmed(typed: string): boolean {
  return typed.trim() === RESET_CONFIRMATION_WORD;
}

export type ResetSyncChannels = "icloud" | "webdav" | "both";

/** What has not reached the drive. `known: false` when that could not be told. */
export interface ResetUnsent {
  known: boolean;
  books: number;
  changes: boolean;
}

export interface ResetDataSummary {
  bookCount: number;
  /** Which sync is on, so which copy stays; null with sync off. */
  sync: ResetSyncChannels | null;
  /** Null unless the device syncs through a cloud drive alone. */
  unsent: ResetUnsent | null;
}

/** The first step's note on sync, or null with sync off. */
export function resetSyncNote({ sync, unsent }: ResetDataSummary) {
  if (sync === null) return null;
  if (sync === "icloud") return { key: "settings.reset.syncNote", count: 0 } as const;
  if (sync === "both") return { key: "settings.reset.syncNoteBoth", count: 0 } as const;
  if (!unsent?.known) return { key: "settings.reset.syncNoteDriveUnknown", count: 0 } as const;
  const { books: count, changes } = unsent;
  if (count > 0) {
    return changes
      ? { key: "settings.reset.syncNoteDriveUnsentAll", count } as const
      : { key: "settings.reset.syncNoteDriveUnsentBooks", count } as const;
  }
  return changes
    ? { key: "settings.reset.syncNoteDriveUnsentChanges", count: 0 } as const
    : { key: "settings.reset.syncNoteDrive", count: 0 } as const;
}

export type ResetStep = "closed" | "explain" | "confirm" | "resetting";

/**
 * Run the reset in the only order that cannot leave the reader stranded:
 * the backend marks the data for wiping first, and only once that has
 * succeeded is the webview's own storage cleared and the app relaunched.
 * A failure in `request` therefore leaves everything — including UI
 * preferences in localStorage — exactly as it was.
 */
export async function runReset(deps: {
  request: () => Promise<void>;
  clearWebStorage: () => void;
  relaunch: () => Promise<void>;
}): Promise<"relaunching" | "request-failed" | "relaunch-failed"> {
  try {
    await deps.request();
  } catch {
    return "request-failed";
  }
  try {
    deps.clearWebStorage();
  } catch {
    // Storage can be unavailable; the backend wipe is what matters.
  }
  try {
    await deps.relaunch();
  } catch {
    return "relaunch-failed";
  }
  return "relaunching";
}
