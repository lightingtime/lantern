/**
 * What 设置 › 高级 › 问整本书 says, kept free of React and Tauri so it can be
 * tested on its own. The shapes mirror
 * `src-tauri/src/commands/ai/book_index/ask_book.rs`.
 */

export type AskBookState = "ready" | "preparing" | "waiting" | "failed" | "unreadable";

export interface AskBook {
  bookId: string;
  title: string;
  state: AskBookState;
  chaptersDone: number;
  chaptersTotal: number;
}

/** How many books show before the rest are asked for (rule S4: six rows a block). */
export const ASK_BOOKS_SHOWN = 6;

/**
 * What the switch can do right now.
 *
 * - `ready`: a service that can search is there.
 * - `local`: a local service will be asked when the switch is turned on.
 * - `failing`: the service should be able to, and did not when last asked.
 * - `noKey`: the service in line has no key on this device.
 * - `unsupported`: a service is connected, of a kind that cannot search.
 * - `none`: no service is connected.
 */
export type AskSwitchKind = "ready" | "local" | "failing" | "noKey" | "unsupported" | "none";

/**
 * The services in use, in calling order, from the one Rust says search uses
 * (`serviceId`). Those ahead of it were passed over: they never had a key.
 * While Rust has not said, nothing is left out.
 */
export function servicesForSearch<T extends { id: string; enabled: boolean; priority: number }>(
  profiles: readonly T[],
  serviceId: string | null | undefined,
): T[] {
  const enabled = profiles
    .filter((profile) => profile.enabled)
    .sort((left, right) => left.priority - right.priority);
  if (serviceId === undefined) return enabled;
  const first = enabled.findIndex((profile) => profile.id === serviceId);
  return first < 0 ? [] : enabled.slice(first);
}

export function askSwitchKind(input: {
  available: boolean;
  /** `ai_vector_retrieval_status`' reason. */
  reason: string | null;
  /** The reader set up a search model of their own. */
  explicit: boolean;
  /** Ids of the services in use, in calling order. */
  enabledProfileIds: readonly string[];
  /** The first service that could search: `findReusableEmbeddingSource`. */
  reusable: { profileId: string; keyless: boolean } | null;
}): AskSwitchKind {
  const { available, reason, explicit, enabledProfileIds, reusable } = input;
  if (available) return "ready";
  if (explicit) return "failing";
  if (reason === "service_key_missing") return "noKey";
  if (reusable?.keyless) return "local";
  if (enabledProfileIds.length === 0) return "none";
  // Of the right kind and first in line, yet not usable: it refused, or its
  // key is resting or switched off.
  if (reason !== "requires_compatible_provider" || reusable?.profileId === enabledProfileIds[0]) return "failing";
  return "unsupported";
}

/**
 * What the row under the switch says. A service that was just tried and did not
 * answer reads as failing, while `kind` stays what it was: trying a local
 * service again has to ask it again, not take the refusal for its kind.
 */
export function askHintKind(kind: AskSwitchKind, refused: boolean): AskSwitchKind {
  return refused && (kind === "ready" || kind === "local") ? "failing" : kind;
}

/** A switch that is on can always be turned off; off, only where turning it on could work. */
export function askSwitchDisabled(on: boolean, kind: AskSwitchKind): boolean {
  return !on && (kind === "none" || kind === "noKey" || kind === "unsupported");
}

/** The chapter being worked on, counted from 1, or `null` before the book is split up. */
export function chapterInHand(book: Pick<AskBook, "chaptersDone" | "chaptersTotal">): number | null {
  return book.chaptersTotal > 0 ? Math.min(book.chaptersDone + 1, book.chaptersTotal) : null;
}
