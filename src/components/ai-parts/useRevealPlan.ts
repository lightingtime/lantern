import { useEffect, useLayoutEffect, useState } from "react";
import {
  advanceReveal,
  nextRevealAt,
  revealFinished,
  startReveal,
  viewParts,
  type PartsTail,
  type PartView,
  type PlannedPart,
} from "./reveal-plan";

/**
 * The reveal rule (`reveal-plan.ts`) as a hook, for a card that draws its parts
 * itself; `AiParts` is the hook with places, movement and failure lines.
 * `cardKey` names what the card is about: when it changes, everything already
 * written shows at once and still.
 */
export function useRevealPlan(
  cardKey: string,
  parts: readonly PlannedPart[],
  tail: PartsTail,
): { views: PartView[]; finished: boolean } {
  const [state, setState] = useState(() => ({ cardKey, memory: startReveal(parts) }));
  const current = state.cardKey === cardKey ? state : { cardKey, memory: startReveal(parts) };
  if (current !== state) setState(current);
  const { memory } = current;

  useLayoutEffect(() => {
    const now = performance.now();
    setState((previous) => {
      const next = advanceReveal(previous.memory, parts, now);
      return next === previous.memory ? previous : { ...previous, memory: next };
    });
  }, [parts]);

  useEffect(() => {
    const due = nextRevealAt(memory, parts);
    if (due === null) return;
    const timer = window.setTimeout(() => {
      // The timer may fire a fraction early; the part is due all the same.
      const now = Math.max(performance.now(), due);
      setState((previous) => ({ ...previous, memory: advanceReveal(previous.memory, parts, now) }));
    }, Math.max(0, due - performance.now()));
    return () => window.clearTimeout(timer);
  }, [memory, parts]);

  return { views: viewParts(memory, parts, tail), finished: revealFinished(memory, parts) };
}
