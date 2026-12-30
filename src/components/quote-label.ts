import type { TFunction } from "i18next";
import type { ComposerQuote } from "../services/aiHandoff";
import type { AiSurface } from "./reader-interaction";

const LABELS: Record<AiSurface, string> = {
  answer: "aiPanel.quoteChip.replyLabel",
  lookup_card: "aiPanel.quoteChip.lookupCardLabel",
  explanation: "aiPanel.quoteChip.explanationLabel",
  translation: "aiPanel.quoteChip.translationLabel",
  person_card: "aiPanel.quoteChip.personCardLabel",
  reader_note: "aiPanel.quoteChip.noteLabel",
  reader_question: "aiPanel.quoteChip.questionLabel",
};

/** What the chip above the composer calls words that are not the book's. */
export function replyLabelKey(surface: AiSurface | undefined): string {
  return LABELS[surface ?? "answer"];
}

/** What goes along with the words but cannot be read off them: whose card, how
 *  the reader came to it, how far into the book it was written from. */
export function replyDetail({ surface, about }: { surface?: AiSurface; about?: string }): string {
  return surface === "person_card" && about ? ` · ${about}` : "";
}

/** The line above a quote, or nothing for words of the book's own text. */
export function quoteLabel(t: TFunction, quote: Pick<ComposerQuote, "kind" | "surface" | "about" | "footnote">): string | undefined {
  if (quote.kind === "reply") return `${t(replyLabelKey(quote.surface))}${replyDetail(quote)}`;
  if (quote.footnote === undefined) return undefined;
  return quote.footnote
    ? t("aiPanel.quoteChip.footnoteLabel", { marker: quote.footnote })
    : t("aiPanel.quoteChip.footnoteLabelGeneric");
}
