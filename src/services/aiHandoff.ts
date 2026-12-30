/**
 * One package for everything the reader hands to the AI panel.
 *
 * Six surfaces send a passage to the discussion — the reader's context menu
 * (引用), the learning card's 问 AI, the explain and translation popovers'
 * follow-ups, a custom action's follow-up, and the selection the composer picks
 * up on its own. Each used to build its own little object, and each drifted:
 * one forgot the sentence, one computed the focus word from the wrong text, one
 * sent the card's JSON. Every one of them now goes through the factories here,
 * so the fields mean the same thing whoever sent them.
 *
 * Imports are spelled with `.ts` so the unit tests and the AI eval
 * (`scripts/ai-eval/request-builder.mjs`) can load this file under Node's type
 * stripping.
 */
import { focusWordFor } from "../components/focus-word.ts";
import {
  cfiRangeOf,
  extractSentenceContext,
  originalTextOfRange,
  visibleTextOfRange,
  READER_SURFACES,
  weaveContextOfRange,
  type WeaveReplacement,
  type ReaderInteraction,
  type WeaveContext,
  type AiSurface,
  type SelectionSentenceContext,
} from "../components/reader-interaction.ts";
import { formatLearningCardAnalysis } from "../components/learning-card/ai-summary.ts";
import type { LearningCardResult } from "../components/learning-card/types.ts";

export interface ChatViewport {
  display: string;
  before?: string;
  assist?: { original: string; replacements: WeaveReplacement[] };
}

/** Capture both layers from one live range. Never locate by replacing strings:
 * identical English can be natural text or several different Chinese spans. */
export function chatViewportOfRange(range: Range): ChatViewport | undefined {
  const display = visibleTextOfRange(range).trim();
  if (!display) return undefined;
  const end = range.endContainer;
  const wrapper = (end.nodeType === Node.ELEMENT_NODE ? end as Element : end.parentElement)?.closest("[data-weave]");
  const english = wrapper?.querySelector("[data-weave-en]");
  let source = range;
  if (wrapper && english && range.comparePoint(english, english.childNodes.length) > 0) {
    // The original precedes its English in the DOM. A partial final
    // translation must not authorize the rest of the original sentence.
    const remaining = range.cloneRange();
    remaining.selectNodeContents(english);
    if (english.contains(end)) remaining.setStart(end, range.endOffset);
    if (remaining.toString().trim()) {
      source = range.cloneRange();
      source.setEndBefore(wrapper);
      if (source.collapsed) return { display, assist: { original: "", replacements: [] } };
    }
  }
  const replacements = weaveContextOfRange(source).weaveReplacements ?? [];
  if (!replacements.length && source === range) return { display };
  return { display, assist: { original: originalTextOfRange(cfiRangeOf(source)).trim(), replacements } };
}

/** The index can omit an entire paragraph. Only a matching DOM prefix
 * proves that an indexed occurrence is the one on screen. Local IPC only. */
export function chatViewportWithPosition(range: Range): ChatViewport | undefined {
  const viewport = chatViewportOfRange(range);
  const body = range.startContainer.ownerDocument?.body;
  if (!viewport || !body?.contains(range.startContainer)) return viewport;
  const before = cfiRangeOf(range).cloneRange();
  before.collapse(true);
  before.setStart(body, 0);
  const original = originalTextOfRange(before);
  // On very long sections, fall back to just the visible passage.
  if (original.length <= 128_000) viewport.before = original;
  return viewport;
}

export type AiHandoffSource =
  | "context_menu"
  | "learning_card"
  | "explain"
  | "translation"
  | "custom_action"
  | "auto_selection"
  | "chat_detail";

export interface AiHandoffPayload extends WeaveContext {
  source: AiHandoffSource;
  /** What the reader selected, as the page shows it. The only part the chip shows. */
  selectedText: string;
  /** The sentence containing the selection, when it is not the selection itself. */
  sentence?: string;
  previousSentence?: string;
  nextSentence?: string;
  cfi?: string;
  chapter?: string;
  sectionIndex?: number;
  /** The one word to fetch library examples for — see `focus-word.ts`. */
  focusWord?: string;
  /** What the surface already told the reader, as plain text (never JSON). */
  priorAnalysis?: string;
  /** Set when `selectedText` is the AI's writing rather than the book's. */
  aiSurface?: AiSurface;
  /** With `aiSurface`: the book text or the word that writing is about. */
  aiAbout?: string;
  /** The marker of the footnote the words come from, "" when it has none. */
  footnote?: string;
}

/** What the surface already showed the reader before they asked a follow-up. */
export type PriorAnalysis =
  /** The card itself, or the summary the card already made of itself with
   *  `formatLearningCardAnalysis` (what its 问 AI button hands over). */
  | { kind: "learning_card"; result?: LearningCardResult; summary?: string }
  | { kind: "explanation"; text: string }
  | { kind: "translation"; text: string };

export interface AiHandoffExtra extends WeaveContext {
  cfi?: string;
  chapter?: string;
  sectionIndex?: number;
  /** Text to take the focus word from, when it is not the selection — the
   *  learning card's own `sourceText`, which has the lemma the card is about. */
  focusWordFrom?: string;
  priorAnalysis?: PriorAnalysis;
  /** Sentence context already worked out by the surface (from the live Range). */
  sentenceContext?: SelectionSentenceContext;
}

/** A reader selection that no longer has its `ReaderInteraction`: the one the
 *  composer reads off the page, or the one stashed when a finger dropped it. */
export interface StashedSelection extends WeaveContext {
  text: string;
  cfi?: string;
  /** The paragraph or snippet around `text`, to find its sentence in. */
  context?: string;
  locale?: string;
  sentence?: string;
  previousSentence?: string;
  nextSentence?: string;
  aiSurface?: AiSurface;
  aiAbout?: string;
  footnote?: string;
}

/** A chip in the composer. `kind: "reply"` quotes the assistant's own words. */
export interface ComposerQuote extends WeaveContext {
  text: string;
  kind?: "passage" | "reply";
  cfi?: string;
  analysis?: string;
  sentence?: string;
  previousSentence?: string;
  nextSentence?: string;
  focusWord?: string;
  /** With `kind: "reply"`: which AI-written text the words were selected in. */
  surface?: AiSurface;
  /** With `surface`: what that text is about. */
  about?: string;
  footnote?: string;
}

function clean(value: string | undefined): string | undefined {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  return trimmed ? trimmed : undefined;
}

/** Plain text only: a JSON object or array is never a summary a model should
 *  read back as the reader's context. */
function plainText(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return undefined;
    } catch {
      // Prose that happens to start with a bracket.
    }
  }
  return text;
}

export function priorAnalysisText(prior: PriorAnalysis | undefined): string | undefined {
  if (!prior) return undefined;
  if (prior.kind === "learning_card") {
    return prior.result ? formatLearningCardAnalysis(prior.result) : plainText(prior.summary);
  }
  const text = plainText(prior.text);
  if (!text) return undefined;
  return prior.kind === "explanation" ? `Explanation: ${text}` : `Translation: ${text}`;
}

/** Drops the sentence when it only repeats the selection, as the reader menu does. */
function sentenceFields(
  selectedText: string,
  context: SelectionSentenceContext | undefined,
): SelectionSentenceContext {
  const out: SelectionSentenceContext = {};
  const sentence = clean(context?.sentence);
  if (sentence && sentence !== clean(selectedText)) out.sentence = sentence;
  const previousSentence = clean(context?.previousSentence);
  if (previousSentence) out.previousSentence = previousSentence;
  const nextSentence = clean(context?.nextSentence);
  if (nextSentence) out.nextSentence = nextSentence;
  return out;
}

function build(
  source: AiHandoffSource,
  selectedText: string,
  sentenceContext: SelectionSentenceContext | undefined,
  base: WeaveContext & { cfi?: string; aiSurface?: AiSurface; aiAbout?: string; footnote?: string },
  extra: AiHandoffExtra,
): AiHandoffPayload {
  const text = selectedText.trim();
  const payload: AiHandoffPayload = {
    source,
    selectedText: text,
    ...sentenceFields(text, extra.sentenceContext ?? sentenceContext),
  };
  if (base.aiSurface) {
    payload.aiSurface = base.aiSurface;
    if (base.aiAbout) payload.aiAbout = base.aiAbout;
  }
  if (base.footnote !== undefined) payload.footnote = base.footnote;
  const cfi = extra.cfi ?? base.cfi;
  if (cfi) payload.cfi = cfi;
  const chapter = clean(extra.chapter);
  if (chapter) payload.chapter = chapter;
  if (extra.sectionIndex !== undefined && extra.sectionIndex >= 0) payload.sectionIndex = extra.sectionIndex;
  const focusWord = focusWordFor(extra.focusWordFrom || text);
  if (focusWord) payload.focusWord = focusWord;
  const priorAnalysis = priorAnalysisText(extra.priorAnalysis);
  if (priorAnalysis) payload.priorAnalysis = priorAnalysis;
  const weaveQuote = clean(extra.weaveQuote ?? base.weaveQuote);
  if (weaveQuote) payload.weaveQuote = weaveQuote;
  const replacements = extra.weaveReplacements ?? base.weaveReplacements;
  if (replacements?.length) payload.weaveReplacements = replacements;
  return payload;
}

export function handoffFromInteraction(
  interaction: Pick<ReaderInteraction, "text" | "context" | "locale" | "sentenceContext" | "location" | "weaveQuote" | "weaveReplacements" | "aiSurface" | "aiAbout" | "footnote">,
  source: AiHandoffSource,
  extra: AiHandoffExtra = {},
): AiHandoffPayload {
  const sentenceContext = interaction.sentenceContext
    ?? extractSentenceContext(interaction.text, interaction.context, interaction.locale);
  return build(source, interaction.text, sentenceContext, {
    cfi: interaction.location || undefined,
    weaveQuote: interaction.weaveQuote,
    weaveReplacements: interaction.weaveReplacements,
    aiSurface: interaction.aiSurface,
    aiAbout: interaction.aiAbout,
    footnote: interaction.footnote,
  }, extra);
}

export function handoffFromStashedSelection(
  selection: StashedSelection,
  source: AiHandoffSource,
  extra: AiHandoffExtra = {},
): AiHandoffPayload {
  const given = selection.sentence || selection.previousSentence || selection.nextSentence
    ? { sentence: selection.sentence, previousSentence: selection.previousSentence, nextSentence: selection.nextSentence }
    : extractSentenceContext(selection.text, selection.context, selection.locale);
  return build(source, selection.text, given, selection, extra);
}

/** The composer's chip for a payload. The chip shows `text`; the rest rides along. */
export function composerQuoteFromHandoff(payload: AiHandoffPayload): ComposerQuote {
  const quote: ComposerQuote = { text: payload.selectedText };
  if (payload.aiSurface) {
    quote.kind = "reply";
    quote.surface = payload.aiSurface;
    if (payload.aiAbout) quote.about = payload.aiAbout;
  }
  if (payload.footnote !== undefined) quote.footnote = payload.footnote;
  if (payload.cfi) quote.cfi = payload.cfi;
  if (payload.priorAnalysis) quote.analysis = payload.priorAnalysis;
  if (payload.sentence) quote.sentence = payload.sentence;
  if (payload.previousSentence) quote.previousSentence = payload.previousSentence;
  if (payload.nextSentence) quote.nextSentence = payload.nextSentence;
  if (payload.focusWord) quote.focusWord = payload.focusWord;
  if (payload.weaveQuote) quote.weaveQuote = payload.weaveQuote;
  if (payload.weaveReplacements) quote.weaveReplacements = payload.weaveReplacements;
  return quote;
}

/** A quote as it travels with a turn: a book passage, or the assistant's own
 *  earlier words (`kind: "reply"`). */
export interface QuotedContext extends WeaveContext {
  text: string;
  kind?: "passage" | "reply";
  cfi?: string;
  sentence?: string;
  previousSentence?: string;
  nextSentence?: string;
  surface?: AiSurface;
  about?: string;
  footnote?: string;
}

const SURFACE_LINES: Record<AiSurface, string> = {
  answer: "From: an answer in this discussion",
  lookup_card: "From: the lookup card's explanation",
  explanation: "From: an explanation you wrote for the reader",
  translation: "From: a translation you wrote for the reader",
  person_card: "From: the card you wrote about a person or term in this book",
  reader_note: "From: a note the reader wrote",
  reader_question: "From: an earlier question of the reader",
};

export const READING_ASSIST_SOURCE_RULE = "Lantern temporarily displays English learning replacements in this Chinese book. Do not infer the source edition, its wording or the translator's intent from these replacements.";

export interface ReadingAssistReplacements {
  pairs: Array<Pick<WeaveReplacement, "kind" | "english" | "original"> & { selected?: string }>;
  order: Array<[index: number, count: number]>;
  omittedOccurrenceCount: number;
}

export function readingAssistReplacementsOf(context: WeaveContext): ReadingAssistReplacements | undefined {
  if (!context.weaveReplacements?.length) return undefined;
  const maxPairs = 400;
  const maxRuns = 2_000;
  const maxPairTextChars = 12_000;
  const pairs: ReadingAssistReplacements["pairs"] = [];
  const indices = new Map<string, number>();
  const order: ReadingAssistReplacements["order"] = [];
  let pairTextChars = 0;
  let retained = 0;
  for (const { kind, english, original, selected } of context.weaveReplacements) {
    const key = JSON.stringify([kind, english, original, selected]);
    let index = indices.get(key);
    const last = order[order.length - 1];
    if (last && last[0] === index) {
      last[1] += 1;
      retained += 1;
      continue;
    }
    if (order.length >= maxRuns) break;
    if (index === undefined) {
      const pairChars = english.length + original.length + (selected === english ? 0 : selected.length);
      if (pairs.length >= maxPairs || pairTextChars + pairChars > maxPairTextChars) break;
      index = pairs.length;
      indices.set(key, index);
      pairs.push({ kind, english, original, ...(selected === english ? {} : { selected }) });
      pairTextChars += pairChars;
    }
    order.push([index, 1]);
    retained += 1;
  }
  return { pairs, order, omittedOccurrenceCount: context.weaveReplacements.length - retained };
}

function assistLines(compact: ReadingAssistReplacements, selection: string[] = []): string {
  const lines = [READING_ASSIST_SOURCE_RULE];
  if (compact.omittedOccurrenceCount) {
    lines.push(`Additional ${compact.omittedOccurrenceCount} reading-assist replacement occurrence(s) omitted from this bounded summary.`);
  }
  lines.push(...selection);
  for (const [index, count] of compact.order) {
    const { kind, english, original, selected } = compact.pairs[index];
    const occurrenceNote = count === 1 ? "" : `, ${count} occurrences`;
    lines.push(`Replacement (${kind}${occurrenceNote}): ${english}\nOriginal Chinese: ${original}\nSelected part: ${selected ?? english}`);
  }
  return lines.join("\n");
}

export function readingAssistContextOf(context: WeaveContext): string | undefined {
  const compact = readingAssistReplacementsOf(context);
  if (compact) return assistLines(compact);
  const quote = context.weaveQuote?.trim();
  return quote ? `${READING_ASSIST_SOURCE_RULE}\nOriginal Chinese: ${quote} (unpaired; no English alignment available)` : undefined;
}

// A quoted reply must not carry the passage marker: the backend routes on
// that literal string, and the selected-context route would present the
// assistant's own earlier words as the book's source text for this turn.
export function quotedContextBlock(quote: QuotedContext): string {
  if (quote.kind === "reply") {
    const lines = quote.surface ? [SURFACE_LINES[quote.surface], `Selected text: ${quote.text}`] : [quote.text];
    if (quote.surface && quote.sentence?.trim()) lines.push(`Sentence containing selection: ${quote.sentence.trim()}`);
    if (quote.surface && quote.about?.trim()) lines.push(`It is about: ${quote.about.trim()}`);
    const marker = quote.surface && READER_SURFACES.includes(quote.surface)
      ? "Quoted from the reader's own words"
      : "Quoted from your earlier reply";
    return `[${marker}]\n${lines.join("\n")}\n[/${marker}]`;
  }
  const sentence = quote.sentence?.trim();
  const previousSentence = quote.previousSentence?.trim();
  const nextSentence = quote.nextSentence?.trim();
  const weaveQuote = quote.weaveQuote?.trim();
  const replacements = quote.weaveReplacements;
  if (!sentence && !previousSentence && !nextSentence && !weaveQuote && !replacements?.length) {
    return `[Selected passage]\n${quote.text}\n[/Selected passage]`;
  }
  const lines = [`Selected text: ${quote.text}`];
  if (sentence) lines.push(`Sentence containing selection: ${sentence}`);
  if (previousSentence) lines.push(`Previous sentence: ${previousSentence}`);
  if (nextSentence) lines.push(`Next sentence: ${nextSentence}`);
  const compact = readingAssistReplacementsOf({ weaveReplacements: replacements });
  // Keep the omission notice ahead of even a very long selection in clipped chat messages.
  if (compact?.omittedOccurrenceCount) {
    return `[Selected passage]\n${assistLines(compact, lines)}\n[/Selected passage]`;
  }
  const assistContext = compact ? assistLines(compact) : readingAssistContextOf({ weaveQuote });
  if (assistContext) lines.push(assistContext);
  return `[Selected passage]\n${lines.join("\n")}\n[/Selected passage]`;
}
