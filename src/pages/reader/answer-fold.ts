import type { ReaderInteraction } from "../../components/reader-interaction";
import type { SentenceLocation } from "./read-aloud-follow";

/**
 * The bookmark ear collects an answer whose sentence a page turn took away
 * (design §12): a learning card stands beside its sentence, and once that
 * sentence is no longer on the page the card has nothing to stand beside.
 *
 * Only a definite "off the page" folds a card. `null` means the sentence could
 * not be placed at all (nothing rendered yet, a fixed-layout page with no
 * visible text range, a document replaced mid-measure), and a card the reader
 * may still be looking at is never hidden on a guess.
 */
export function isAnchorOffPage(location: SentenceLocation): boolean {
  if (location === "other-chapter") return true;
  if (location === null) return false;
  return !(location.startVsVisibleEnd < 0 && location.endVsVisibleStart > 0);
}

/**
 * Cards that can follow their sentence at all: ones opened on a Foliate page,
 * with a range to place. A text book's card has no range on a paginated page.
 */
export function canFoldWithPage(interaction: ReaderInteraction): boolean {
  return interaction.source === "foliate" && Boolean(interaction.location);
}

export type CardChip = "pending" | "ready" | "failed";

export interface FoldableCard {
  chip?: CardChip;
  id: string;
  folded?: boolean;
  loading?: boolean;
}

/**
 * What the ear shows for the folded cards: whether there are any, and whether
 * one of them is still being written (the dot breathes until it is done).
 */
export function foldedEar(cards: readonly FoldableCard[]): {
  count: number;
  writing: boolean;
  chip?: CardChip;
} {
  const folded = cards.filter((card) => card.folded);
  const writing = folded.some((card) => card.loading || card.chip === "pending");
  const ear = { count: folded.length, writing };
  if (!folded.some((card) => card.chip)) return ear;
  // One chip restores the whole stack. Never signal success on error.
  const failed = folded.some((card) => card.chip === "failed");
  return { ...ear, chip: writing ? "pending" : failed ? "failed" : "ready" };
}

export function cardsForLookup<T extends FoldableCard>(cards: T[], id: string): T[] {
  // Retire the old spread chip and its request together. A lookup of the
  // same location can still restore its existing card without starting over.
  return cards.filter((card) => card.id === id || !card.folded || !card.chip);
}
