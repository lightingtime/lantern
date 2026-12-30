import { updateReadingProgress } from "../../hooks/useBooks";

interface Position {
  bookId: string;
  progress: number;
  cfi: string;
  sequence: number;
  priorSequence: number;
}
interface SavedPosition {
  progress: number;
  cfi: string;
  sequence: number;
}
// A → B → A can leave an older session saving while its replacement starts.
// Serialize each book and never retry an obsolete position over a newer one.
let nextSequence = 0;
const newestPosition = new Map<string, number>();
const bookWrites = new Map<string, Promise<boolean>>();
// Every position this device opened at, queued or saved, per book, across
// reader sessions (A → B → A can land an older session's write after the new
// one opened), so a stored position this device wrote is never mistaken for
// another device's. Bounded: the oldest are forgotten first.
const OWN_POSITIONS_PER_BOOK = 256;
const ownPositions = new Map<string, Set<string>>();
function rememberOwn(bookId: string, cfi: string): void {
  let seen = ownPositions.get(bookId);
  if (!seen) ownPositions.set(bookId, seen = new Set());
  seen.delete(cfi);
  seen.add(cfi);
  if (seen.size > OWN_POSITIONS_PER_BOOK) seen.delete(seen.values().next().value as string);
}
/** Page turns after the notice that count as answering "stay here". */
export const HOLD_TURNS_AS_STAY = 2;

export class ReadingProgressWriter {
  private pending: Position | null = null;
  private timer: number | null = null;
  /** Counts settled pages while a book is held, whether or not autosave is on. */
  private settleTimer: number | null = null;
  private inFlight: Promise<boolean> | null = null;
  private inFlightPosition: Position | null = null;
  private lastSaved = new Map<string, SavedPosition>();
  private autoSave: boolean;
  /**
   * Books whose stored position came from another device and is further on
   * than this reader (`usePeerProgress`). Until the reader answers, nothing
   * behind that floor is written, so a stale page here never replaces the
   * other device's newer progress (a page turn carries a newer clock and
   * would win last-writer-wins everywhere).
   */
  private holds = new Map<string, { floor: number; turns: number; last: string }>();
  private holdReleased: ((bookId: string) => void) | null = null;

  /**
   * Fired when a flush cleared the §2.2 auto-finish gate on the backend, so
   * the caller can reflect the book's new "finished" status locally without
   * waiting for a full refetch — mainly so the book-finished hint (which
   * reads local book status) disappears the moment it should rather than
   * lingering until the reader next revisits the book.
   */
  constructor(private readonly onAutoFinished?: (bookId: string) => void, autoSave = true) {
    this.autoSave = autoSave;
  }

  hasPending(): boolean {
    return this.pending !== null || this.inFlight !== null;
  }

  /**
   * Record a position already known to be persisted on disk (e.g. the initial
   * position loaded when opening a book) so redundant relocates at that exact
   * `(progress, cfi)` — such as wake-from-sleep or pure window resize — never
   * emit a new `update_reading_progress` write and refresh LWW `updated_at`.
   */
  setBaseline(bookId: string, progress: number, cfi: string): void {
    rememberOwn(bookId, cfi);
    const latestSeq = newestPosition.get(bookId) ?? 0;
    this.lastSaved.set(bookId, { progress, cfi, sequence: latestSeq });
    if (
      !this.inFlight
      && this.pending
      && this.pending.bookId === bookId
      && this.pending.progress === progress
      && this.pending.cfi === cfi
    ) {
      this.pending = null;
      this.clearTimer();
    }
  }

  /** Whether `cfi` is a position this device opened at, queued or saved. */
  knows(bookId: string, cfi: string): boolean {
    return ownPositions.get(bookId)?.has(cfi) ?? false;
  }

  /** Whether a save of `bookId` is on its way to the library right now. */
  isWriting(bookId: string): boolean {
    return this.inFlightPosition?.bookId === bookId;
  }

  /**
   * Write nothing for `bookId` at or below `floor` until `releaseHold`, the
   * reader reads past it, or turns `HOLD_TURNS_AS_STAY` pages without
   * answering (reading on here is staying here: their own reading is never
   * dropped).
   */
  holdBelow(bookId: string, floor: number, currentCfi: string): void {
    const held = this.holds.get(bookId);
    this.holds.set(bookId, held ? { ...held, floor } : { floor, turns: 0, last: currentCfi });
    if (this.pending?.bookId === bookId) this.clearTimer();
  }

  isHeld(bookId: string): boolean {
    return this.holds.has(bookId);
  }

  /**
   * Count `pending` as a page read while its book is held, and lift the hold
   * at `HOLD_TURNS_AS_STAY`. A page counts when it settles (the settle timer,
   * or a flush on leaving), not per relocate: one turn into a new chapter
   * relocates twice. Returns whether the book is still held.
   */
  private stillHeld(pending: Position): boolean {
    const hold = this.holds.get(pending.bookId);
    if (!hold) return false;
    if (pending.cfi !== hold.last) {
      hold.turns += 1;
      hold.last = pending.cfi;
    }
    if (hold.turns < HOLD_TURNS_AS_STAY) return true;
    this.lift(pending.bookId);
    return false;
  }

  private lift(bookId: string): void {
    this.holds.delete(bookId);
    this.holdReleased?.(bookId);
  }

  /** Called when reading on lifts a hold by itself. */
  onHoldReleased(listener: ((bookId: string) => void) | null): void {
    this.holdReleased = listener;
  }

  /**
   * Lift the hold. `keep` false drops the held position (the other device's
   * stands); otherwise it is written, and `current`, when given, is written
   * even if it equals the last position saved here.
   */
  releaseHold(bookId: string, keep: boolean, current?: { progress: number; cfi: string }): void {
    if (!this.holds.delete(bookId)) return;
    if (!keep) {
      if (this.pending?.bookId === bookId) {
        this.pending = null;
        this.clearTimer();
      }
      return;
    }
    if (current) {
      this.lastSaved.delete(bookId);
      this.queue(bookId, current.progress, current.cfi);
    }
    if (this.pending && this.autoSave && this.timer === null && !this.inFlight) this.schedule(250);
  }

  setAutoSave(enabled: boolean): void {
    this.autoSave = enabled;
    if (!enabled) this.clearTimer();
    if (enabled && this.pending && this.timer === null && !this.inFlight) this.schedule(750);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private matchesSaved(bookId: string, progress: number, cfi: string, expectedSequence: number): boolean {
    const saved = this.lastSaved.get(bookId);
    return !!saved
      && saved.sequence === expectedSequence
      && saved.progress === progress
      && saved.cfi === cfi;
  }

  /**
   * The §2.2 auto-finish coverage check's denominator (how many screens the
   * whole book takes) is computed entirely on the backend now — see
   * `reading_behavior::estimate_total_book_screens` in
   * `commands/reading_behavior.rs` — from this book's own recorded reading
   * history, not from anything the reader UI passes in here. It used to be
   * threaded through from `view.renderer?.pages`, foliate's current-*chapter*
   * page count, which silently measured the wrong thing (see the removed
   * `totalScreens` plumbing this replaces, in `useFoliateView.ts`).
   */
  queue(bookId: string, progress: number, cfi: string): void {
    const latestSeq = newestPosition.get(bookId) ?? 0;
    rememberOwn(bookId, cfi);
    const hold = this.holds.get(bookId);
    if (hold && progress > hold.floor) this.lift(bookId);
    else if (hold && this.settleTimer === null) {
      this.settleTimer = window.setTimeout(() => {
        this.settleTimer = null;
        if (this.pending && !this.stillHeld(this.pending) && this.autoSave && this.timer === null && !this.inFlight) {
          this.schedule(250);
        }
      }, 750);
    }

    if (
      this.pending
      && this.pending.bookId === bookId
      && this.pending.progress === progress
      && this.pending.cfi === cfi
    ) {
      if (this.autoSave && this.timer === null && !this.inFlight) this.schedule(750);
      return;
    }

    if (!this.inFlight) {
      if (
        this.pending
        && this.pending.bookId === bookId
        && this.pending.sequence === latestSeq
        && this.matchesSaved(bookId, progress, cfi, this.pending.priorSequence)
      ) {
        this.pending = null;
        this.clearTimer();
        this.lastSaved.set(bookId, { progress, cfi, sequence: latestSeq });
        return;
      }
      if (!this.pending && this.matchesSaved(bookId, progress, cfi, latestSeq)) {
        return;
      }
    } else if (
      !this.pending
      && this.inFlightPosition
      && this.inFlightPosition.bookId === bookId
      && this.inFlightPosition.progress === progress
      && this.inFlightPosition.cfi === cfi
      && this.inFlightPosition.sequence === latestSeq
    ) {
      return;
    }

    const sequence = ++nextSequence;
    newestPosition.set(bookId, sequence);
    this.pending = { bookId, progress, cfi, sequence, priorSequence: latestSeq };
    if (!this.autoSave || this.timer !== null || this.inFlight) return;
    this.schedule(750);
  }

  private schedule(delay: number): void {
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.flush(false);
    }, delay);
  }

  async flush(drain = true): Promise<boolean> {
    this.clearTimer();
    if (this.inFlight) {
      if (!await this.inFlight) return false;
      return drain ? this.flush() : true;
    }
    const pending = this.pending;
    if (!pending) return true;
    // Held: keep it, so answering "stay here" can still write it.
    if (this.stillHeld(pending)) return true;
    this.pending = null;
    this.inFlightPosition = pending;
    this.inFlight = this.write(pending, bookWrites.get(pending.bookId));
    const writing = this.inFlight;
    bookWrites.set(pending.bookId, writing);
    const saved = await writing;
    this.inFlight = null;
    this.inFlightPosition = null;
    if (bookWrites.get(pending.bookId) === writing) bookWrites.delete(pending.bookId);
    return saved && drain && this.pending ? this.flush() : saved;
  }

  private async write(pending: Position, previous?: Promise<boolean>): Promise<boolean> {
    let saved = false;
    try {
      if (previous) await previous;
      if (newestPosition.get(pending.bookId) !== pending.sequence) {
        saved = true;
        return true;
      }
      if (this.matchesSaved(pending.bookId, pending.progress, pending.cfi, pending.priorSequence)) {
        this.lastSaved.set(pending.bookId, {
          progress: pending.progress,
          cfi: pending.cfi,
          sequence: pending.sequence,
        });
        saved = true;
        return true;
      }
      const autoFinished = await updateReadingProgress(pending.bookId, pending.progress, pending.cfi);
      this.lastSaved.set(pending.bookId, {
        progress: pending.progress,
        cfi: pending.cfi,
        sequence: pending.sequence,
      });
      saved = true;
      if (autoFinished) this.onAutoFinished?.(pending.bookId);
      return true;
    } catch {
      // Keep the exit position available for an explicit retry.
      this.pending ??= pending;
      return false;
    } finally {
      if (saved && this.autoSave && this.pending && !this.holds.has(this.pending.bookId)) this.schedule(250);
    }
  }
}
