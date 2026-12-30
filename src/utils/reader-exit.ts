/**
 * Where "leave the reader" lands: the page under the whole run of books the
 * reader went through, not the previous book.
 *
 * Jumping from one book to another pushes a new history entry, so a plain
 * `navigate(-1)` walked back through every book skipped on the way. The
 * router's `history.state.idx` numbers the entries; this remembers which
 * path sat at each index so the exit can step over every reader entry at once.
 */
const pathsByIdx = new Map<number, string>();

export function isReaderPath(pathname: string): boolean {
  return pathname.startsWith("/reader/");
}

/** Records the path at a history index. Pushing to an index forgets the entries above it. */
export function recordRouteEntry(idx: number, pathname: string, action: "PUSH" | "REPLACE" | "POP"): void {
  if (action === "PUSH") {
    for (const key of [...pathsByIdx.keys()]) if (key > idx) pathsByIdx.delete(key);
  }
  pathsByIdx.set(idx, pathname);
}

/**
 * How many entries to go back from `idx` to leave the reader, or `null` when
 * there is no in-app page below the run of readers (go to the shelf instead).
 */
export function stepsOutOfReader(idx: number): number | null {
  for (let i = idx - 1; i >= 0; i -= 1) {
    const path = pathsByIdx.get(i);
    if (path === undefined) return i === idx - 1 ? 1 : null;
    if (!isReaderPath(path)) return idx - i;
  }
  return null;
}

export function resetRouteEntriesForTest(): void {
  pathsByIdx.clear();
}
