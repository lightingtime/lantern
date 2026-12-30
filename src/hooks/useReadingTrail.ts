import { useEffect, useReducer, useSyncExternalStore } from "react";
import { currentTrail, subscribeTrail, TRAIL_LIFETIME_MS, trailFor, type VisitedPlace } from "../services/reading-trail";

/** What the next question asked in this book would carry, kept current. */
export function useReadingTrail(bookId: string | undefined): readonly VisitedPlace[] | undefined {
  const trail = useSyncExternalStore(subscribeTrail, currentTrail);
  const [, expire] = useReducer((count: number) => count + 1, 0);
  const { at, places } = trail;
  useEffect(() => {
    if (places.length === 0) return;
    // So the chip goes away on its own, not at the next unrelated render.
    const timer = window.setTimeout(expire, Math.max(0, at + TRAIL_LIFETIME_MS - Date.now()) + 1);
    return () => window.clearTimeout(timer);
  }, [at, places]);
  return trailFor(bookId, trail);
}
