export type PageTurnDirection = "previous" | "next";

export interface PageTurnDispatcher {
  dispatch(direction: PageTurnDirection): void;
  cancelPending(): void;
}

/**
 * Most presses a reader can have waiting behind the active turn. Each one is
 * a page they asked for, so this only guards against a runaway input source;
 * a held key is already throttled by `keyboard-page-turn.ts` and a wheel
 * stream turns once per gesture (`wheel-page-turn.ts`).
 */
export const MAX_PENDING_PAGE_TURNS = 16;

/**
 * Turns one page per press, in order, however fast the presses come.
 *
 * Only one turn runs at a time. A press that arrives while a turn is still
 * animating is queued and asks the active turn to `finish` — land on its page
 * now — so the next turn starts at once instead of after the animation. Slow
 * paging never calls `finish` and keeps its full animation.
 */
export function createPageTurnDispatcher({
  turn,
  finish,
}: {
  turn(direction: PageTurnDirection): void | Promise<void>;
  /** Lands the active turn's animation on its target page immediately. */
  finish?(): void;
}): PageTurnDispatcher {
  let active = false;
  const pending: PageTurnDirection[] = [];

  const run = (direction: PageTurnDirection) => {
    active = true;
    let result: void | Promise<void>;
    try {
      result = turn(direction);
    } catch {
      result = Promise.reject();
    }
    void Promise.resolve(result)
      .catch(() => {})
      .then(() => {
        const next = pending.shift();
        if (next) run(next);
        else active = false;
      });
  };

  const dispatch = (direction: PageTurnDirection) => {
    if (!active) {
      run(direction);
      return;
    }
    if (pending.length < MAX_PENDING_PAGE_TURNS) pending.push(direction);
    try {
      finish?.();
    } catch {
      // A turn that cannot be hurried still lands when its animation ends.
    }
  };

  const cancelPending = () => {
    pending.length = 0;
  };

  return { dispatch, cancelPending };
}
