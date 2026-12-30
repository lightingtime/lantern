/**
 * The places a reader jumped between before asking a question: a sentence an
 * answer pointed at, the same line in another book, and back again. The next
 * question can carry them, so "are these two the same idea?" makes sense.
 *
 * Kept for this session only and never stored on its own. It holds nothing the
 * reader has not already been shown, it is listed above the composer before it
 * is sent, and one press removes it.
 */
export interface VisitedPlace {
  bookId: string;
  title: string;
  chapter?: string;
  /** The sentence the reader was sent to. Absent for where they started. */
  text?: string;
}

/** Enough to compare a few passages; more only distracts the model. */
export const MAX_PLACES = 5;
export const MAX_PLACE_TEXT_CHARS = 300;
/** After a break this long, the next question is about something else. */
export const TRAIL_LIFETIME_MS = 30 * 60 * 1000;

export interface Trail {
  places: readonly VisitedPlace[];
  at: number;
}

const EMPTY: Trail = { places: [], at: 0 };
let trail = EMPTY;
const listeners = new Set<() => void>();

function set(next: Trail): void {
  trail = next;
  for (const listener of [...listeners]) listener();
}

const oneLine = (value: string | undefined, max: number) =>
  value?.replace(/\s+/g, " ").trim().slice(0, max) || undefined;

const samePlace = (a: VisitedPlace, b: VisitedPlace) =>
  a.bookId === b.bookId && a.text === b.text && (a.text !== undefined || a.chapter === b.chapter);

function tidy(place: VisitedPlace): VisitedPlace {
  const chapter = oneLine(place.chapter, 120);
  const text = oneLine(place.text, MAX_PLACE_TEXT_CHARS);
  return {
    bookId: place.bookId,
    title: oneLine(place.title, 120) ?? "",
    ...(chapter ? { chapter } : {}),
    ...(text ? { text } : {}),
  };
}

/** The reader followed a link from `from` to `to`. */
export function recordJumpBetween(from: VisitedPlace, to: VisitedPlace, now = Date.now()): void {
  const earlier = now - trail.at > TRAIL_LIFETIME_MS ? [] : trail.places;
  const start = tidy(from);
  const target = tidy(to);
  // Already standing on a place of this book: that is where they started.
  const places = earlier.some((place) => place.bookId === start.bookId) ? [...earlier] : [...earlier, start];
  set({
    places: [...places.filter((place) => !samePlace(place, target)), target].slice(-MAX_PLACES),
    at: now,
  });
}

/** The reader landed in another book. Not reaching it is no visit; reaching
 *  only its chapter is one without the sentence they never saw there. */
export function recordArrival(
  from: { bookId: string; title: string; chapter?: string },
  quote: { bookId: string; bookTitle: string; text: string },
  outcome: false | "anchored" | "section",
  now = Date.now(),
): void {
  if (outcome === false) return;
  recordJumpBetween(from, {
    bookId: quote.bookId,
    title: quote.bookTitle,
    text: outcome === "anchored" ? quote.text : undefined,
  }, now);
}

export function clearReadingTrail(): void {
  if (trail.places.length > 0) set(EMPTY);
}

/** Take the trail along with a question, so the next one does not repeat it. */
export function takeReadingTrail(bookId: string | undefined, now = Date.now()): Trail | undefined {
  const taken = trail;
  if (!trailFor(bookId, taken, now)) return undefined;
  clearReadingTrail();
  return taken;
}

/** Put it back when that question was not sent after all, no younger than it was. */
export function restoreReadingTrail(taken: Trail | undefined): void {
  if (taken && trail.places.length === 0) set(taken);
}

/** What a question asked in `bookId` would carry, or nothing: following one
 *  citation inside a book is not a trail (two sentences or two books are), and
 *  a trail that never touched this book is about another one. */
export function trailFor(
  bookId: string | undefined,
  { places, at }: Trail = trail,
  now = Date.now(),
): readonly VisitedPlace[] | undefined {
  if (now - at > TRAIL_LIFETIME_MS) return undefined;
  if (places.filter((place) => place.text).length < 2 && trailTitles(places).length < 2) return undefined;
  return places.some((place) => place.bookId === bookId) ? places : undefined;
}

export const currentTrail = (): Trail => trail;

export function subscribeTrail(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function parseVisitedPlaces(value: unknown): VisitedPlace[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const places = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const { bookId, title, chapter, text } = item as Record<string, unknown>;
    if (typeof bookId !== "string" || typeof title !== "string") return [];
    return [tidy({
      bookId,
      title,
      chapter: typeof chapter === "string" ? chapter : undefined,
      text: typeof text === "string" ? text : undefined,
    })];
  });
  return places.length ? places.slice(-MAX_PLACES) : undefined;
}

/** How the trail travels with a question. The markers are known to the
 *  backend's `routing_instruction`, so a word in a title never picks a route. */
export function readingTrailBlock(places: readonly VisitedPlace[], bookId: string | undefined): string {
  const lines = places.map((place, index) => {
    const where = [
      place.bookId === bookId ? `${place.title} (the open book)` : place.title,
      place.chapter,
    ].filter(Boolean).join(", ");
    return `${index + 1}. ${where}${place.text ? `: "${place.text}"` : ""}`;
  });
  return [
    "[Places the reader visited]",
    "Before asking, the reader jumped between these places, oldest first. Quoted lines are book text they saw. Use them only if the question is about them.",
    ...lines,
    "[/Places the reader visited]",
  ].join("\n");
}

/** The books of a trail, each once, in the order they were first visited. */
export function trailTitles(places: readonly VisitedPlace[]): string[] {
  return [...new Map(places.map((place) => [place.bookId, place.title])).values()];
}
