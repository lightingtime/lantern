import { listen } from "@tauri-apps/api/event";

/**
 * Counts `sync-applied` ticks from app start, so a reader can tell whether any
 * peer data landed since a moment it remembers without reading the book again
 * (opening a book stays within its command budget, scripts/perf/budgets.mjs).
 */
let count = 0;
let listening = false;
let started = false;

/** Started once from main.tsx. Safe to call again. */
export function installSyncTicks(): void {
  if (started) return;
  started = true;
  listen("sync-applied", () => { count += 1; }).then(
    () => { listening = true; },
    () => { started = false; },
  );
}

/** Where the count stands now; `listening` false means ticks may have gone uncounted. */
export function syncTickMark(): { count: number; listening: boolean } {
  return { count, listening };
}

/** True when a tick landed since `mark`, or when `mark` could not have seen one. */
export function syncTickedSince(mark: { count: number; listening: boolean }): boolean {
  return !mark.listening || count !== mark.count;
}
