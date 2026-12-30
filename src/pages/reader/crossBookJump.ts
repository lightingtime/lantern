import type { QuotedSource } from "../../hooks/useAiChat.ts";

export interface BookOrigin {
  bookId: string;
  title: string;
  /** EPUB CFI or a serialized text location. Library discussions have neither. */
  cfi?: string;
  page?: number;
  /** Where in the book it was, for the reading trail. Never used to go back. */
  chapter?: string;
}

export interface CrossBookJump {
  quote: QuotedSource;
  from: BookOrigin;
  /** Older origins, oldest first. Absent for a jump from the library. */
  trail?: BookOrigin[];
}

const MAX_ORIGINS = 16;

function isPage(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOrigin(value: unknown): BookOrigin | null {
  if (!value || typeof value !== "object") return null;
  const { bookId, title, page, cfi, chapter } = value as Record<string, unknown>;
  if (typeof bookId !== "string" || !bookId || typeof title !== "string") return null;
  const where = typeof chapter === "string" && chapter ? { chapter } : {};
  if (isPage(page)) return { bookId, title, page, ...where };
  return { bookId, title, ...where, cfi: typeof cfi === "string" && cfi ? cfi : undefined };
}

function olderOrigins(value: unknown): BookOrigin[] {
  if (!Array.isArray(value)) return [];
  return value.slice(1 - MAX_ORIGINS).map(parseOrigin).filter(origin => origin !== null);
}

export function quoteTarget(quote: QuotedSource) {
  return {
    sectionIndex: quote.sectionIndex,
    sectionHref: quote.sectionHref,
    snippet: quote.text,
    prefix: quote.prefix,
    suffix: quote.suffix,
    charStart: quote.charStart,
    charEnd: quote.charStart == null ? undefined : quote.charStart + quote.text.length,
  };
}

function isQuotedSource(value: unknown): value is QuotedSource {
  if (!value || typeof value !== "object") return false;
  const quote = value as Record<string, unknown>;
  return typeof quote.marker === "string"
    && typeof quote.bookId === "string"
    && typeof quote.bookTitle === "string"
    && isPage(quote.sectionIndex)
    && (quote.charStart == null || isPage(quote.charStart))
    && typeof quote.text === "string";
}

/**
 * Read a jump out of the router's navigation state.
 *
 * Validated rather than cast: navigation state survives a reload and can be
 * anything a previous version of the app put there, and a half-shaped record
 * reaching the anchoring code would surface as a jump to nowhere.
 */
export function parseCrossBookJump(state: unknown): CrossBookJump | null {
  if (!state || typeof state !== "object") return null;
  const jump = (state as Record<string, unknown>).crossBookJump;
  if (!jump || typeof jump !== "object") return null;
  const { quote, from, trail } = jump as Record<string, unknown>;
  const origin = parseOrigin(from);
  if (!isQuotedSource(quote) || !origin) return null;
  return { quote, from: origin, trail: olderOrigins(trail) };
}

export function crossBookReturnState({ from }: Pick<CrossBookJump, "from">) {
  if (from.page != null) return { page: from.page };
  return from.cfi ? { cfi: from.cfi } : {};
}

export function quoteRoute(quote: QuotedSource, from: BookOrigin, trail: BookOrigin[]) {
  return { crossBookJump: { quote, from, trail: trail.slice(1 - MAX_ORIGINS) } };
}

export function returnRoute(trail: BookOrigin[]) {
  const from = trail[trail.length - 1];
  if (!from) return null;
  return { crossBookReturn: { from, trail: trail.slice(0, -1) } };
}

// Keep restores separate from ordinary cfi/page arrivals, which record a jump.
export function parseBookArrival(state: unknown, bookId: string) {
  const jump = parseCrossBookJump(state);
  if (jump && jump.quote.bookId === bookId) {
    const trail = jump.from.bookId === bookId ? [] : [...(jump.trail ?? []), jump.from];
    return { trail, quote: jump.quote, restore: null };
  }
  if (!state || typeof state !== "object") return null;
  const back = (state as Record<string, unknown>).crossBookReturn;
  if (!back || typeof back !== "object") return null;
  const { from, trail } = back as Record<string, unknown>;
  const origin = parseOrigin(from);
  if (!origin || origin.bookId !== bookId) return null;
  return { trail: olderOrigins(trail), quote: null, restore: crossBookReturnState({ from: origin }) };
}

/**
 * Whether a quote can be opened at all, versus only named.
 *
 * A quote whose book has since been removed from the library still belongs in
 * the answer — the sentence was real when it was retrieved and the answer was
 * built on it — but tapping it has nowhere to go, so the UI says so rather
 * than opening a blank reader.
 */
export function quoteIsReachable(quote: QuotedSource, libraryBookIds: Set<string>): boolean {
  return libraryBookIds.has(quote.bookId);
}
