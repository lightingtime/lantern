import { forwardRef, isValidElement, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactElement, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  fitPageColumnsToFontSize,
  getEffectivePageColumns,
  getFontFamily,
  getTextReaderMeasure,
  getThemeStyles,
} from "./reader-settings";
import {
  effectiveAutomaticMarkerStyle,
  markerFontFamily,
  markerStyleCss,
  type MarkerStyleConfig,
} from "./marker-style";
import {
  fadedLookupMarkStyle,
  lookupFadeLevel,
  FADED_LOOKUP_STRENGTH,
  type LookupFade,
} from "./lookup-fade";
import type { PageColumns, ReaderSettingsState } from "./ReaderSettings";
import { prefersReducedMotion } from "./page-turn-transition";
import type { Highlight } from "../hooks/useBookmarks";
import {
  classifySelection,
  contextForRange,
  extractSentenceContext,
  sentenceContextForRange,
  expandRangeToWordBoundaries,
  isInteractiveReaderTarget,
  normalizeInteractionText,
  rangeFromSelectionSnapshotAtPoint,
  rangeLocale,
  replaceDocumentSelection,
  selectedRange,
  serializableRect,
  snapshotSelectionRange,
  viewportRectForRange,
  weaveContextOfRange,
  wordRangeAtPoint,
  type ReaderInteraction,
  type ReaderSelectionSnapshot,
  type SelectionSentenceContext,
} from "./reader-interaction";
import type { FoliateSearchHit, FoliateSearchYield } from "../pages/reader/foliate-types";
import type { PacePosition } from "../pages/reader/reading-pace";
import { bindingFromKeyboardEvent } from "./reader-bindings";
import { expandWordForms } from "./word-forms";
import {
  parseTextLocation,
  textLocation,
  type TextBookBlock,
  type TextBookDocument,
} from "./text-book-location";
import { getTextBookParagraphStyle, isCjkText } from "./text-book-typography";
import {
  buildTextBookSegments,
  chapterSegmentRange,
  desiredTextBookWindow,
  needsTailColumn,
  nextTextBookWindow,
  paginatedSpreads,
  segmentIndexAtOffset,
  unindentedBlockStarts,
  WINDOW_MIN_MARGIN_CHARS,
  type TextBookSegment,
  type TextBookWindow,
} from "./text-book-window";
import { resolveLineSpacing } from "./reader-paragraph-settings";
import {
  classifyEdgePageTurnZone,
  classifyReaderTapInBox,
  createMobileTapGestureController,
  isMobileTouchReaderNow,
  type TapZone,
} from "../pages/reader/tap-zones";
import { aidSignature, loadSectionAid } from "../pages/reader/section-aids";
import { isCoarsePointer } from "../hooks/useCoarsePointer";
import {
  PREGLOSS_CHANGED_EVENT,
  capPreglossPerScreen,
  placePreglossInBlocks,
  type BlockPregloss,
  type VisiblePregloss,
} from "./pregloss";
import type { PreglossTap } from "./pregloss";
import {
  PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE,
  PASSIVE_VOCAB_NOWRAP_ATTRIBUTE,
  boundPunctuation,
  PASSIVE_VOCAB_COL_TOP_ATTRIBUTE,
  passiveVocabRubyCss,
  reserveColumnTopGlosses,
  spreadGlosses,
  uniformGlossLineHeight,
} from "./passive-vocab";
import {
  SENTENCE_GLOSS_ATTRIBUTE,
  SENTENCE_GLOSS_CHANGED_EVENT,
  SENTENCE_GLOSS_TEXT_ATTRIBUTE,
  insideSentence,
  placeSentencesInBlocks,
  sentenceGlossCss,
  sentenceGlossPayload,
  sentenceRangeAfter,
  type BlockSentence,
  type SentenceGlossCardItem,
  type VisibleSentenceGloss,
} from "./sentence-gloss";
import {
  WEAVE_CHANGED_EVENT,
  WEAVE_CFI_IGNORE_ATTRIBUTE,
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_DEFAULT_PERCENT,
  DEFAULT_WEAVE_MODE,
  WEAVE_EN_ATTRIBUTE,
  WEAVE_HIDDEN_ATTRIBUTE,
  DEFAULT_WEAVE_STYLE,
  type WeaveStyle,
  type WeaveMode,
  clampWeaveGlossShift,
  isMostlyHan,
  planWeaveInBlocks,
  resolveWeaveTap,
  weaveCss,
  weaveWrapperAttributes,
  withClaimedAnchors,
  type BlockWeave,
  type VisibleWeave,
  type WeaveAnchor,
  type WeaveTapContext,
} from "./weave";

interface PinnedSpreadAnchor {
  spread: number;
  offset: number;
  /** While a smooth programmatic jump is travelling toward `spread`, intermediate spreads do not clear it. */
  settlingUntil?: number;
}

interface PaginatedScrollOffsetInput {
  sampledOffset: number;
  currentSpread: number;
  pinned: PinnedSpreadAnchor | null;
  /** Whether `pinned.offset` currently lies inside the visible spread (`leftColumnStart <= offset <= rightColumnEnd`). */
  pinnedInVisibleSpread: boolean;
  now?: number;
}

interface PaginatedScrollOffsetResolution {
  offset: number;
  nextPinned: PinnedSpreadAnchor | null;
  preservedPinned: boolean;
  skipReport: boolean;
}

/**
 * In paginated mode (especially two-column spreads), restoring or jumping to an
 * offset in the right column aligns the viewport to the spread's left column.
 * Keep the saved offset while the reader remains on that spread and the offset
 * is still inside the visible spread; only switch to the sampled left-column
 * offset after the reader actually turns pages or scrolls away.
 */
function resolvePaginatedScrollOffset({
  sampledOffset,
  currentSpread,
  pinned,
  pinnedInVisibleSpread,
  now = Date.now(),
}: PaginatedScrollOffsetInput): PaginatedScrollOffsetResolution {
  if (!pinned) {
    return { offset: sampledOffset, nextPinned: null, preservedPinned: false, skipReport: false };
  }
  if (currentSpread === pinned.spread) {
    if (pinnedInVisibleSpread) {
      return {
        offset: pinned.offset,
        nextPinned: { spread: pinned.spread, offset: pinned.offset },
        preservedPinned: true,
        skipReport: false,
      };
    }
    return { offset: sampledOffset, nextPinned: null, preservedPinned: false, skipReport: false };
  }
  if (pinned.settlingUntil !== undefined && now < pinned.settlingUntil) {
    return { offset: pinned.offset, nextPinned: pinned, preservedPinned: true, skipReport: true };
  }
  return { offset: sampledOffset, nextPinned: null, preservedPinned: false, skipReport: false };
}

interface TextBookReaderProps {
  bookId: string;
  initialLocation?: string | null;
  settings: ReaderSettingsState;
  onReady: (document: TextBookDocument) => void;
  onProgress: (
    progress: number,
    location: string,
    tocIndex: number,
    details?: TextBookProgressDetails,
  ) => void;
  onInteraction: (interaction: ReaderInteraction) => void;
  onError: (error: string) => void;
  // Returns whether the location actually resolved and was scrolled to. The
  // X-Ray card and citation jumps only dismiss themselves on a real success
  // (see docs/impls/archive/reader-p3-xray.md), so this must not collapse to void.
  onRegisterNavigation: (navigate: (location: string, flash?: boolean) => boolean) => void;
  onRegisterPageNavigation?: (navigation: TextBookPageNavigation) => void;
  onHighlightClick: (highlight: Highlight, rect: DOMRect, fallbackText?: string) => void;
  doubleClickQuickLookup?: boolean;
  markerStyle: MarkerStyleConfig;
  onReaderBinding?: (trigger: string, interaction: ReaderInteraction | null) => boolean;
  /**
   * The phone's tap zones, wired to the same handler the foliate reader uses so
   * a text book pages, and raises the chrome, exactly the way an EPUB does.
   *
   * Refs rather than values: this component is memoized and re-renders cost a
   * full re-measure of the page, so the two pieces of state a tap reads must not
   * be props that change identity. They are only ever read inside a click.
   */
  onTapZone?: (zone: TapZone) => void;
  chromeOpenRef?: MutableRefObject<boolean>;
  nativeReaderChrome?: boolean;
  transientOverlayOpenRef?: MutableRefObject<boolean>;
  onDismissOverlay?: () => boolean;
  oneHandModeRef?: MutableRefObject<boolean>;
  /** English-book pregloss (an auto-analysis job, default on). */
  preglossEnabled?: boolean;
  /** A tap on a pregloss gloss; `data` is the wrapper's `data-pregloss` JSON. */
  onPreglossTap?: (interaction: ReaderInteraction, data: string, tap?: PreglossTap) => void;
  /** English-book sentence translations (an auto-analysis job, default on). */
  sentenceGlossEnabled?: boolean;
  /** A tap on a translation line; `data` is the line's `data-sentence-gloss` JSON. */
  onSentenceGlossTap?: (interaction: ReaderInteraction, data: string) => void;
  /** Chinese-book weave (an auto-analysis job, default on). */
  weaveEnabled?: boolean;
  /** Weave's ceiling, in percent of a section's words. */
  weavePercent?: number;
  weavePercentExplicit?: boolean;
  weaveMode?: WeaveMode;
  /** 「整句换成英文」 and 「新词中文提示」. */
  weaveStyle?: WeaveStyle;
  /** A tap on a swap's English; `data` is the wrapper's `data-weave` JSON and `tap` carries word / sentence context. */
  onWeaveTap?: (interaction: ReaderInteraction, data: string, tap?: WeaveTapContext) => void;
}

/**
 * How much of a section one pregloss or sentence-translation request covers,
 * in characters. A text
 * book without headings is a single section, and asking for all of it would
 * send the whole book at once; a window is about three of the backend's
 * chunks, and the next one is prepared while the reader is in this one.
 */
const PREGLOSS_WINDOW_CHARS = 30_000;
// Comfortably more text than one screen holds, two columns of small type
// included: the parts that start within it are asked for together.
const PREGLOSS_SCREEN_CHARS = 8_000;

const NO_PREGLOSS: BlockPregloss[] = [];
const NO_SENTENCES: BlockSentence[] = [];

/** An auto-analysis job's two section commands and its changed event. */
interface SectionGlossJob {
  visible: string;
  section: string;
  changed: string;
}

const PREGLOSS_JOB: SectionGlossJob = {
  visible: "pregloss_visible",
  section: "pregloss_section",
  changed: PREGLOSS_CHANGED_EVENT,
};
const SENTENCE_GLOSS_JOB: SectionGlossJob = {
  visible: "sentence_gloss_visible",
  section: "sentence_gloss_section",
  changed: SENTENCE_GLOSS_CHANGED_EVENT,
};
const NO_WEAVE: BlockWeave[] = [];

function preglossKey(entry: BlockPregloss) {
  return `${entry.block}:${entry.start}:${entry.end}`;
}

/** What the tapped gloss's card shows, as the EPUB reader writes it. */
function preglossPayload(item: VisiblePregloss) {
  return JSON.stringify({ lemma: item.lemma, kind: item.kind, level: item.level, gloss: item.gloss });
}

export interface TextBookPageNavigation {
  prev: () => void;
  next: () => void;
}

export interface TextBookSearchSource {
  search: (opts: { query: string; matchCase?: boolean }) => AsyncGenerator<FoliateSearchYield>;
  clearSearch: () => void;
  /** Only the active hit is drawn in a text book, so there is nothing else to put back. */
  restoreSearch?: (locations: string[]) => void;
  setActiveSearch: (location: string | null) => void;
}

export interface TextBookReaderHandle extends TextBookSearchSource {
  /** Visible text currently on screen (uses weave visible English, skips hidden Chinese). */
  getViewportText: () => string;
  /** Current TOC/section index at the reader's position. */
  getCurrentSectionIndex: () => number;
  /** Current whole-book fraction (0-1) and `textloc:v2:...` string. */
  getLocation: () => { fraction: number; location: string | null };
  /** Paragraph and sentence context surrounding a `textloc:v2:...` range (e.g. clicked highlight). */
  getHighlightContext: (location: string, fallbackText?: string) => {
    context: string;
    sentenceContext?: SelectionSentenceContext;
  };
  /** Jump to a whole-book fraction (0-1), used by `ProgressScrubber`. */
  goToFraction: (fraction: number) => boolean;
  /** Whole-book start fraction (0-1) for each TOC entry, used by scrubber ticks and left spine. */
  getSectionFractions: () => number[];
  /** Total source length of the prepared text document in normalized UTF-16 code units. */
  getTotalSourceLength: () => number;
}

export interface TextBookProgressDetails {
  chapterProgress: number;
  page?: {
    current: number;
    visibleEnd: number;
    total: number;
  };
  pacePosition?: PacePosition | null;
  visibleText?: string;
  /** Set on initial offset-0 open so Reader updates live state/tracking without writing a redundant DB row. */
  skipPersist?: boolean;
}

export interface ViewportRectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Computes `PacePosition` for a TXT/Markdown viewport in the same whole-book
 * fraction units EPUB uses, so `derivePaceStep` and `useProgressReadout` work
 * identically across both formats in paginated and scrolled layouts.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function computeTextBookPacePosition(input: {
  sourceOffset: number;
  sourceEnd: number;
  sectionEndOffset: number;
  isPaginated: boolean;
  clientWidth: number;
  scrollWidth: number;
  clientHeight: number;
  scrollHeight: number;
}): PacePosition | null {
  if (!(input.sourceEnd > 0) || !Number.isFinite(input.sourceOffset)) return null;
  const fraction = Math.min(1, Math.max(0, input.sourceOffset / input.sourceEnd));
  const sectionEnd = Math.min(1, Math.max(fraction, input.sectionEndOffset / input.sourceEnd));
  const viewportSize = input.isPaginated ? input.clientWidth : input.clientHeight;
  const totalSize = input.isPaginated ? input.scrollWidth : input.scrollHeight;
  if (!(viewportSize > 0) || !(totalSize > 0)) return null;
  const screen = Math.min(1, Math.max(1e-6, viewportSize / totalSize));
  return { fraction, sectionEnd, screen };
}

/**
 * Slices a rendered block's visible text proportionally when the block spans
 * beyond the reader viewport (e.g. a long paragraph straddling columns in
 * paginated mode or partially scrolled off-screen). Allocates zero live Ranges.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function slicePartiallyVisibleBlockText(
  text: string,
  rects: readonly ViewportRectBox[],
  container: ViewportRectBox,
  isPaginated: boolean,
): string {
  if (!text || rects.length === 0) return "";
  let before = 0;
  let visible = 0;
  let after = 0;
  let sawVisible = false;

  for (const rect of rects) {
    if (rect.width <= 0 && rect.height <= 0) continue;
    const span = Math.max(1, rect.height);
    if (isPaginated) {
      if (rect.right <= container.left + 1) {
        if (!sawVisible) before += span;
        else after += span;
      } else if (rect.left >= container.right - 1) {
        after += span;
      } else {
        sawVisible = true;
        const visH = Math.max(0, Math.min(rect.bottom, container.bottom) - Math.max(rect.top, container.top));
        const aboveH = Math.max(0, container.top - rect.top);
        const belowH = Math.max(0, rect.bottom - container.bottom);
        if (visH > 0) {
          before += aboveH;
          visible += visH;
          after += belowH;
        } else if (rect.bottom <= container.top) {
          before += span;
        } else {
          after += span;
        }
      }
    } else if (rect.bottom <= container.top + 1) {
      if (!sawVisible) before += span;
      else after += span;
    } else if (rect.top >= container.bottom - 1) {
      after += span;
    } else {
      sawVisible = true;
      const aboveH = Math.max(0, container.top - rect.top);
      const belowH = Math.max(0, rect.bottom - container.bottom);
      const visH = Math.max(0, Math.min(rect.bottom, container.bottom) - Math.max(rect.top, container.top));
      before += aboveH;
      visible += visH;
      after += belowH;
    }
  }

  if (visible <= 0) return "";
  const total = before + visible + after;
  if (total <= 0 || (before <= 1 && after <= 1)) return text;

  let startIdx = Math.floor((before / total) * text.length);
  let endIdx = Math.ceil(((before + visible) / total) * text.length);
  if (
    startIdx > 0
    && startIdx < text.length
    && /[A-Za-z0-9]/.test(text[startIdx])
    && /[A-Za-z0-9]/.test(text[startIdx - 1])
  ) {
    const nextBreak = text.slice(startIdx).search(/[^A-Za-z0-9]/);
    if (nextBreak > 0 && nextBreak < 24) startIdx += nextBreak;
  }
  if (
    endIdx > startIdx
    && endIdx < text.length
    && /[A-Za-z0-9]/.test(text[endIdx - 1])
    && /[A-Za-z0-9]/.test(text[endIdx])
  ) {
    const nextBreak = text.slice(endIdx).search(/[^A-Za-z0-9]/);
    if (nextBreak > 0 && nextBreak < 24) endIdx += nextBreak;
  }
  return text.slice(Math.max(0, startIdx), Math.min(text.length, endIdx)).trim();
}

const SEARCH_EXCERPT_BEFORE = 36;
const SEARCH_EXCERPT_AFTER = 48;
const SEARCH_YIELD_EVERY_BLOCKS = 120;

function escapeSearchRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchExcerpt(text: string, start: number, end: number) {
  const preStart = Math.max(0, start - SEARCH_EXCERPT_BEFORE);
  const postEnd = Math.min(text.length, end + SEARCH_EXCERPT_AFTER);
  return {
    pre: `${preStart > 0 ? "…" : ""}${text.slice(preStart, start)}`,
    match: text.slice(start, end),
    post: `${text.slice(end, postEnd)}${postEnd < text.length ? "…" : ""}`,
  };
}

/**
 * Streams whole-book search matches over a prepared `TextBookDocument` in the
 * exact `FoliateSearchYield` protocol that `BookSearchPanel` and
 * `startCancellableBookSearch` consume, yielding cooperatively between chapters
 * and block batches so `iterator.return?.()` aborts immediately.
 */
// eslint-disable-next-line react-refresh/only-export-components
export async function* searchTextBookDocument(
  doc: TextBookDocument,
  query: string,
  options: { matchCase?: boolean; yieldEveryBlocks?: number } = {},
): AsyncGenerator<FoliateSearchYield> {
  const needle = query.trim();
  if (!needle) {
    yield "done";
    return;
  }
  const blocks = doc.chunks.flatMap((chunk) => chunk.blocks);
  if (blocks.length === 0) {
    yield "done";
    return;
  }
  const regex = new RegExp(escapeSearchRegExp(needle), options.matchCase ? "g" : "gi");
  const yieldEvery = Math.max(1, options.yieldEveryBlocks ?? SEARCH_YIELD_EVERY_BLOCKS);

  let currentSection = -1;
  let currentLabel = "";
  let sectionHits: FoliateSearchHit[] = [];

  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index];
    const section = tocIndexAtOffset(doc, block.source_start);
    if (section !== currentSection) {
      if (sectionHits.length > 0) {
        yield { label: currentLabel, subitems: sectionHits };
        sectionHits = [];
      }
      currentSection = section;
      currentLabel = doc.toc[section]?.title ?? "";
      if (index > 0) {
        yield { progress: index / blocks.length };
        await Promise.resolve();
      }
    }

    regex.lastIndex = 0;
    let match = regex.exec(block.text);
    while (match !== null) {
      const matchStart = match.index;
      const matchEnd = matchStart + match[0].length;
      if (matchEnd > matchStart) {
        const sourceStart = renderedOffsetToSourceOffset(block, matchStart, "start");
        const sourceEnd = renderedOffsetToSourceOffset(block, matchEnd, "end");
        sectionHits.push({
          cfi: textLocation(sourceStart, sourceEnd),
          excerpt: buildSearchExcerpt(block.text, matchStart, matchEnd),
        });
      }
      match = regex.exec(block.text);
    }

    if ((index + 1) % yieldEvery === 0 && index + 1 < blocks.length) {
      yield { progress: (index + 1) / blocks.length };
      await Promise.resolve();
    }
  }

  if (sectionHits.length > 0) {
    yield { label: currentLabel, subitems: sectionHits };
  }
  yield { progress: 1 };
  yield "done";
}

/**
 * Resolves full paragraph and sentence context around a `textloc:v2:...` range
 * for clicked TXT highlights and AI/lookup handoffs.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function extractTextBookHighlightContext(
  blocks: readonly TextBookBlock[],
  location: string,
  fallbackText?: string,
  renderedElement?: HTMLElement | null,
  locale?: string,
): { context: string; sentenceContext?: SelectionSentenceContext } {
  const resolved = parseTextLocation(location);
  if (!resolved || blocks.length === 0) {
    return { context: fallbackText?.trim() ?? "" };
  }
  const block = blocks[blockIndexAtOffset(blocks as TextBookBlock[], resolved.start)];
  if (!block) {
    return { context: fallbackText?.trim() ?? "" };
  }
  const paragraphText = (renderedElement ? visibleTextOfNode(renderedElement) : block.text).trim();
  const startRendered = sourceOffsetToRenderedOffset(block, Math.max(resolved.start, block.source_start));
  const endRendered = sourceOffsetToRenderedOffset(block, Math.min(resolved.end, block.source_end));
  const sliceFromBlock = endRendered > startRendered
    ? block.text.slice(startRendered, endRendered).trim()
    : "";
  const selected = fallbackText?.trim() || sliceFromBlock;
  const context = paragraphText || selected;
  const sentenceContext = selected && context
    ? extractSentenceContext(selected, context, locale)
    : undefined;
  return { context, sentenceContext };
}

interface WordMarkRule {
  normalized_word: string;
  enabled: boolean;
}

interface WordMarkException {
  normalized_word: string;
  location: string;
  excluded: boolean;
}

interface LookupOccurrenceMark {
  location: string;
  enabled: boolean;
  /** How much of the mark is left. `gone` still arrives here; it just isn't drawn. */
  fade: LookupFade;
}

/** A lookup occurrence that survived the fade check, and how faint to draw it. */
interface ResolvedLookupMark {
  location: string;
  faded: boolean;
}

const WEAVE_IGNORED_SELECTOR = `[${WEAVE_EN_ATTRIBUTE}],[${WEAVE_CFI_IGNORE_ATTRIBUTE}]`;

function isWeaveIgnoredNode(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  return el.hasAttribute(WEAVE_EN_ATTRIBUTE) || el.hasAttribute(WEAVE_CFI_IGNORE_ATTRIBUTE);
}

function sumSourceText(node: Node): number {
  if (isWeaveIgnoredNode(node)) return 0;
  if (node.nodeType === 3) return (node as Text).data.length;
  let total = 0;
  for (let index = 0; index < node.childNodes.length; index += 1) {
    total += sumSourceText(node.childNodes[index]);
  }
  return total;
}

function sumSourceTextBefore(
  root: Node,
  targetNode: Node,
  targetOffset: number,
): { count: number; reached: boolean } {
  if (isWeaveIgnoredNode(root)) return { count: 0, reached: false };
  if (root === targetNode) {
    if (root.nodeType === 3) {
      return {
        count: Math.min(Math.max(0, targetOffset), (root as Text).data.length),
        reached: true,
      };
    }
    let count = 0;
    const limit = Math.min(Math.max(0, targetOffset), root.childNodes.length);
    for (let index = 0; index < limit; index += 1) {
      count += sumSourceText(root.childNodes[index]);
    }
    return { count, reached: true };
  }
  if (root.nodeType === 3) return { count: (root as Text).data.length, reached: false };
  let count = 0;
  for (let index = 0; index < root.childNodes.length; index += 1) {
    const result = sumSourceTextBefore(root.childNodes[index], targetNode, targetOffset);
    count += result.count;
    if (result.reached) return { count, reached: true };
  }
  return { count, reached: false };
}

function visibleTextOfNode(node: Node): string {
  if (node.nodeType === 1 && (node as Element).hasAttribute(WEAVE_HIDDEN_ATTRIBUTE)) return "";
  if (node.nodeType === 3) return (node as Text).data;
  let out = "";
  for (let index = 0; index < node.childNodes.length; index += 1) {
    out += visibleTextOfNode(node.childNodes[index]);
  }
  return out;
}

function visibleTextOfRange(range: Range): string {
  try {
    const fragment = range.cloneContents();
    const visible = visibleTextOfNode(fragment).trim();
    if (visible) return visible;
  } catch {
    // Fall back to raw range text when cloning fails.
  }
  return range.toString().trim();
}

function textOffsetInBlock(
  element: HTMLElement,
  node: Node,
  offset: number,
  boundary: "start" | "end" = "start",
): number {
  if (node !== element && !element.contains(node)) return 0;
  let targetNode: Node = node;
  let targetOffset = offset;
  const nodeEl = node.nodeType === 1 ? node as Element : node.parentElement;
  const ignored = nodeEl?.closest(WEAVE_IGNORED_SELECTOR);
  if (ignored && element.contains(ignored)) {
    const hidden = ignored.closest(`[${WEAVE_DATA_ATTRIBUTE}]`)?.querySelector(`[${WEAVE_HIDDEN_ATTRIBUTE}]`);
    if (hidden) {
      targetNode = hidden;
      targetOffset = boundary === "end" ? hidden.childNodes.length : 0;
    } else if (ignored.parentNode) {
      const parent = ignored.parentNode;
      const childIndex = Array.prototype.indexOf.call(parent.childNodes, ignored);
      targetNode = parent;
      targetOffset = childIndex >= 0 ? childIndex : 0;
    }
  }
  return sumSourceTextBefore(element, targetNode, targetOffset).count;
}

interface DomTextPosition {
  node: Node;
  offset: number;
}

function domPositionAtRenderedOffset(element: HTMLElement, renderedOffset: number): DomTextPosition {
  const targetOffset = Math.min(Math.max(0, renderedOffset), sumSourceText(element));
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode(current) {
      const parent = current.parentElement;
      return parent?.closest(WEAVE_IGNORED_SELECTOR)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  let remaining = targetOffset;
  let lastTextNode: Node | null = null;
  let current = walker.nextNode();
  while (current) {
    const length = current.textContent?.length ?? 0;
    if (remaining <= length) return { node: current, offset: remaining };
    remaining -= length;
    lastTextNode = current;
    current = walker.nextNode();
  }
  return lastTextNode
    ? { node: lastTextNode, offset: lastTextNode.textContent?.length ?? 0 }
    : { node: element, offset: 0 };
}

function usableRangeRect(range: Range, last = false): DOMRect | null {
  const rects = Array.from(range.getClientRects()).filter((rect) => (
    Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.height > 0
  ));
  return (last ? rects[rects.length - 1] : rects[0]) ?? null;
}

function weaveVisibleRectForNode(node: Node, last = false): DOMRect | null {
  const el = node.nodeType === 1 ? node as Element : node.parentElement;
  const hidden = el?.closest(`[${WEAVE_HIDDEN_ATTRIBUTE}]`);
  if (!hidden) return null;
  const en = hidden.closest(`[${WEAVE_DATA_ATTRIBUTE}]`)?.querySelector(`[${WEAVE_EN_ATTRIBUTE}]`);
  if (!en) return null;
  const rects = Array.from(en.getClientRects()).filter((rect) => (
    Number.isFinite(rect.top) && Number.isFinite(rect.bottom) && rect.height > 0 && rect.width > 0
  ));
  return (last ? rects[rects.length - 1] : rects[0]) ?? null;
}

function rectAtRenderedOffset(element: HTMLElement, renderedOffset: number): DOMRect | null {
  const length = sumSourceText(element);
  const offset = Math.min(Math.max(0, renderedOffset), length);
  const range = document.createRange();

  // Selecting the character at the offset gives a stable line box at soft-wrap
  // boundaries, where a collapsed range can resolve to the preceding line.
  for (let candidate = offset; candidate < Math.min(length, offset + 8); candidate += 1) {
    const start = domPositionAtRenderedOffset(element, candidate);
    const weaveRect = weaveVisibleRectForNode(start.node);
    if (weaveRect) return weaveRect;
    const end = domPositionAtRenderedOffset(element, candidate + 1);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rect = usableRangeRect(range);
    if (rect) return rect;
  }

  for (let candidate = offset; candidate > Math.max(0, offset - 8); candidate -= 1) {
    const start = domPositionAtRenderedOffset(element, candidate - 1);
    const weaveRect = weaveVisibleRectForNode(start.node, true);
    if (weaveRect) return weaveRect;
    const end = domPositionAtRenderedOffset(element, candidate);
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    const rect = usableRangeRect(range, true);
    if (rect) return rect;
  }

  const position = domPositionAtRenderedOffset(element, offset);
  const weaveRect = weaveVisibleRectForNode(position.node);
  if (weaveRect) return weaveRect;
  range.setStart(position.node, position.offset);
  range.collapse(true);
  return usableRangeRect(range);
}

function domPositionFromPoint(x: number, y: number): DomTextPosition | null {
  const caretDocument = document as Document & {
    caretPositionFromPoint?: (
      x: number,
      y: number,
    ) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  const caretPosition = caretDocument.caretPositionFromPoint?.(x, y);
  if (caretPosition) return { node: caretPosition.offsetNode, offset: caretPosition.offset };
  const caretRange = caretDocument.caretRangeFromPoint?.(x, y);
  return caretRange
    ? { node: caretRange.startContainer, offset: caretRange.startOffset }
    : null;
}

function renderedOffsetFromCaretPoint(element: HTMLElement, x: number, y: number): number | null {
  const position = domPositionFromPoint(x, y);
  if (position && (position.node === element || element.contains(position.node))) {
    return textOffsetInBlock(element, position.node, position.offset);
  }
  return null;
}

function renderedOffsetNearPoint(element: HTMLElement, x: number, y: number): number {
  const caretOffset = renderedOffsetFromCaretPoint(element, x, y);
  const length = sumSourceText(element);
  if (caretOffset !== null) return Math.min(Math.max(0, caretOffset), length);
  if (length === 0) return 0;

  // Range geometry is the fallback for engines that do not expose a caret API.
  // Find the first rendered character whose line box reaches the sample height.
  let low = 0;
  let high = length - 1;
  let bestOffset = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const rect = rectAtRenderedOffset(element, middle);
    if (!rect) break;
    const distance = y < rect.top ? rect.top - y : y > rect.bottom ? y - rect.bottom : 0;
    if (distance < bestDistance || (distance === bestDistance && middle < bestOffset)) {
      bestOffset = middle;
      bestDistance = distance;
    }
    if (rect.bottom <= y) low = middle + 1;
    else high = middle - 1;
  }
  return bestOffset;
}

function scrollRenderedOffsetIntoView(
  container: HTMLElement,
  element: HTMLElement,
  renderedOffset: number,
  behavior: ScrollBehavior,
) {
  const targetRect = rectAtRenderedOffset(element, renderedOffset);
  if (!targetRect) {
    element.scrollIntoView({ behavior, block: "center" });
    return;
  }
  const containerRect = container.getBoundingClientRect();
  const targetTop = container.scrollTop + targetRect.top - containerRect.top;
  const centeredTop = targetTop - (container.clientHeight - targetRect.height) / 2;
  const maximumTop = Math.max(0, container.scrollHeight - container.clientHeight);
  container.scrollTo({
    top: Math.min(maximumTop, Math.max(0, centeredTop)),
    behavior,
  });
}

function blockFromNode(node: Node | null): HTMLElement | null {
  const element = node?.nodeType === Node.ELEMENT_NODE
    ? node as HTMLElement
    : node?.parentElement;
  return element?.closest<HTMLElement>("[data-text-source-start][data-text-source-end]") ?? null;
}

function blockRange(element: HTMLElement): { start: number; end: number } | null {
  const start = Number(element.dataset.textSourceStart);
  const end = Number(element.dataset.textSourceEnd);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  return { start, end };
}

function sourceOffsetToRenderedOffset(block: TextBookBlock, sourceOffset: number): number {
  let previousRenderedEnd = 0;
  for (const span of block.source_spans) {
    const sourceEnd = span.source_start + span.length;
    if (sourceOffset < span.source_start) return previousRenderedEnd;
    if (sourceOffset <= sourceEnd) {
      return span.rendered_start + Math.min(span.length, sourceOffset - span.source_start);
    }
    previousRenderedEnd = span.rendered_start + span.length;
  }
  return block.text.length;
}

function renderedOffsetToSourceOffset(
  block: TextBookBlock,
  renderedOffset: number,
  boundary: "start" | "end",
): number {
  for (let index = 0; index < block.source_spans.length; index += 1) {
    const span = block.source_spans[index];
    const renderedEnd = span.rendered_start + span.length;
    if (renderedOffset < span.rendered_start) return span.source_start;
    if (renderedOffset < renderedEnd) {
      return span.source_start + renderedOffset - span.rendered_start;
    }
    if (renderedOffset === renderedEnd) {
      const next = block.source_spans[index + 1];
      if (boundary === "start" && next?.rendered_start === renderedOffset) return next.source_start;
      return span.source_start + span.length;
    }
  }
  return block.source_end;
}

function formatError(error: unknown) {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return String(error);
}

function renderWeaveEnglishContent(
  english: string,
  entry: BlockWeave,
  block: TextBookBlock,
  automaticWords: Set<string>,
  automaticExceptions: Set<string>,
  markerStyle: MarkerStyleConfig,
  readerFontFamily: string,
): ReactNode {
  if (automaticWords.size === 0) return english;
  const segments = wordSegmenter
    ? Array.from(wordSegmenter.segment(english)).filter((segment) => segment.isWordLike)
    : Array.from(english.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu))
      .map((match) => ({ segment: match[0], index: match.index ?? 0 }));
  const location = textLocation(
    renderedOffsetToSourceOffset(block, entry.start, "start"),
    renderedOffsetToSourceOffset(block, entry.end, "end"),
  );
  const matches = segments.filter((segment) => {
    const normalized = normalizeInteractionText(segment.segment);
    return automaticWords.has(normalized) && !automaticExceptions.has(`${normalized}\0${location}`);
  });
  if (matches.length === 0) return english;
  const automaticStyle = effectiveAutomaticMarkerStyle(markerStyle);
  const style = markerStyleCss(automaticStyle, markerFontFamily(automaticStyle.font, readerFontFamily), 1);
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.index > cursor) out.push(english.slice(cursor, match.index));
    const end = match.index + match.segment.length;
    out.push(
      <span key={`weave-auto:${entry.block}:${entry.start}:${match.index}`} style={style}>
        {english.slice(match.index, end)}
      </span>,
    );
    cursor = end;
  }
  if (cursor < english.length) out.push(english.slice(cursor));
  return out;
}

function renderHighlightedBlock(
  block: TextBookBlock,
  highlights: Highlight[],
  onHighlightClick: (highlight: Highlight, rect: DOMRect, fallbackText?: string) => void,
  markerStyle: MarkerStyleConfig,
  readerFontFamily: string,
  automaticWords: Set<string>,
  automaticExceptions: Set<string>,
  lookupOccurrenceMarks: ResolvedLookupMark[],
  preglossOnly: BlockPregloss[] = NO_PREGLOSS,
  hiddenPregloss: ReadonlySet<string> = new Set(),
  sentences: BlockSentence[] = NO_SENTENCES,
  weave: BlockWeave[] = NO_WEAVE,
  activeSearchRange: { start: number; end: number } | null = null,
): ReactNode[] {
  // Never place passive/pregloss ruby over a weave span.
  const filteredPregloss = weave.length === 0
    ? preglossOnly
    : preglossOnly.filter((entry) => !weave.some((w) => entry.start < w.end && entry.end > w.start));
  const pregloss: Array<BlockPregloss | BlockWeave> = weave.length === 0
    ? filteredPregloss
    : [...filteredPregloss, ...weave];
  const manualRanges = highlights
    .flatMap((highlight, priority) => {
      const location = parseTextLocation(highlight.cfi_range);
      if (!location || location.end <= block.source_start || location.start >= block.source_end) return [];
      const start = sourceOffsetToRenderedOffset(block, Math.max(location.start, block.source_start));
      const end = sourceOffsetToRenderedOffset(block, Math.min(location.end, block.source_end));
      return end > start ? [{ highlight, start, end, priority }] : [];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.priority - b.priority);

  const wholeBookAutomaticRanges = automaticWords.size === 0
    ? []
    : lexicalSegmentsForBlock(block).flatMap((segment) => {
        const word = normalizeInteractionText(segment.segment);
        if (!automaticWords.has(word)) return [];
        const end = segment.index + segment.segment.length;
        const location = textLocation(
          renderedOffsetToSourceOffset(block, segment.index, "start"),
          renderedOffsetToSourceOffset(block, end, "end"),
        );
        return automaticExceptions.has(`${word}\0${location}`)
          ? []
          : [{ start: segment.index, end, faded: false }];
      });
  const occurrenceAutomaticRanges = lookupOccurrenceMarks.flatMap((mark) => {
    const location = parseTextLocation(mark.location);
    if (!location || location.end <= block.source_start || location.start >= block.source_end) return [];
    const start = sourceOffsetToRenderedOffset(block, Math.max(location.start, block.source_start));
    const end = sourceOffsetToRenderedOffset(block, Math.min(location.end, block.source_end));
    return end > start ? [{ start, end, faded: mark.faded }] : [];
  });
  // Word-mark rules go first and the dedupe keeps the first of any pair, so a
  // span that is both a marked word and a faded occurrence stays full strength
  // — the rule says "always mark this word", and it outranks the fade.
  const automaticRanges = [
    ...wholeBookAutomaticRanges,
    ...occurrenceAutomaticRanges,
  ].filter((range, index, ranges) => (
    ranges.findIndex((candidate) => candidate.start === range.start && candidate.end === range.end) === index
  ));

  const searchRanges = (() => {
    if (!activeSearchRange || activeSearchRange.end <= block.source_start || activeSearchRange.start >= block.source_end) {
      return [];
    }
    const start = sourceOffsetToRenderedOffset(block, Math.max(activeSearchRange.start, block.source_start));
    const end = sourceOffsetToRenderedOffset(block, Math.min(activeSearchRange.end, block.source_end));
    return end > start ? [{ start, end }] : [];
  })();

  const ranges = [
    ...searchRanges.map((range, priority) => ({
      start: range.start,
      end: range.end,
      highlight: null,
      priority,
      kind: "search" as const,
    })),
    ...manualRanges.map((range) => ({
      ...range,
      priority: searchRanges.length + range.priority,
      kind: "manual" as const,
    })),
    ...automaticRanges.map((range, priority) => ({
      start: range.start,
      end: range.end,
      highlight: null,
      priority: searchRanges.length + manualRanges.length + priority,
      kind: (range.faded ? "automaticFaded" : "automatic") as "automatic" | "automaticFaded",
    })),
  ].sort((a, b) => a.start - b.start || a.end - b.end || a.priority - b.priority);

  if (ranges.length === 0 && pregloss.length === 0 && sentences.length === 0) return [block.text];

  // Split at every boundary instead of advancing a single cursor per stored
  // range. The old renderer skipped an entire later range when its start was
  // inside an earlier one, including the non-overlapping text after it.
  // A pregloss span adds its own two boundaries, so every segment is either
  // wholly inside one gloss or outside them all, and the gloss wraps whole
  // segments below. Placement never lets two glosses overlap. A translated
  // sentence splits too, and no segment runs across its start, where its
  // translation line goes.
  const boundaries = [...new Set([
    ...ranges.flatMap((range) => [range.start, range.end]),
    ...pregloss.flatMap((entry) => [entry.start, entry.end]),
    ...sentences.flatMap((entry) => [entry.start, entry.end]),
  ])]
    .sort((left, right) => left - right);
  const glossAt = (start: number, end: number) => (
    pregloss.findIndex((entry) => entry.start < end && entry.end > start)
  );
  const segments: Array<{
    start: number;
    end: number;
    highlight: Highlight | null;
    kind: "search" | "manual" | "automatic" | "automaticFaded" | null;
    gloss?: number;
  }> = [];
  let previous = 0;
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const start = boundaries[index];
    const end = boundaries[index + 1];
    if (start > previous) segments.push({ start: previous, end: start, highlight: null, kind: null });
    const active = ranges
      .filter((range) => range.start < end && range.end > start)
      .sort((left, right) => left.priority - right.priority)[0];
    segments.push({ start, end, highlight: active?.highlight ?? null, kind: active?.kind ?? null });
    previous = end;
  }
  if (previous < block.text.length) {
    segments.push({ start: previous, end: block.text.length, highlight: null, kind: null });
  }

  const coalesced = segments.reduce<typeof segments>((result, segment) => {
    if (segment.end <= segment.start) return result;
    const gloss = glossAt(segment.start, segment.end);
    const last = result[result.length - 1];
    if (last?.end === segment.start
      && last.kind === segment.kind
      && last.highlight?.id === segment.highlight?.id
      && last.gloss === gloss
      && !sentences.some((entry) => entry.start === segment.start)) {
      last.end = segment.end;
    } else {
      result.push({ ...segment, gloss });
    }
    return result;
  }, []);

  const nodes: ReactNode[] = [];
  // While a pregloss's segments are being rendered they collect here, and the
  // gloss wraps them once its last one is in.
  let glossChildren: ReactNode[] = [];
  // For a weave entry, manual highlights (<mark>) and occurrence marks wrap
  // the outer dual-track weave span rather than the zero-size hidden Chinese.
  let weaveHighlight: Highlight | null = null;
  let weaveAutoKind: "automatic" | "automaticFaded" | null = null;
  const pushNode = (node: ReactNode, gloss: number | undefined, next: number | undefined) => {
    const entry = gloss === undefined || gloss < 0 ? undefined : pregloss[gloss];
    if (!entry) {
      nodes.push(node);
      return;
    }
    if ("placement" in entry) return;
    glossChildren.push(node);
    if (next === gloss) return;
    const children = glossChildren;
    glossChildren = [];
    const key = preglossKey(entry);
    const payload = preglossPayload(entry.item);
    // Over the per-screen cap: kept as a measurable plain span (the cap is
    // worked out from where every candidate lands) and reads as a plain word.
    nodes.push(hiddenPregloss.has(key) ? (
      <span key={`pregloss:${key}`} data-pregloss-key={key}>{children}</span>
    ) : (
      // Same element and attributes the EPUB install writes, so the shared
      // ruby rules draw it and a tap finds `data-pregloss` the same way.
      <ruby
        key={`pregloss:${key}`}
        className="lantern-passive-vocab-ruby"
        data-passive-vocab-root=""
        data-passive-vocab-ruby-text={entry.item.gloss}
        data-passive-vocab-kind={entry.saved ? "saved" : "pregloss"}
        data-pregloss={payload}
        data-pregloss-key={key}
      >
        {children}
      </ruby>
    ));
  };
  for (let index = 0; index < coalesced.length; index += 1) {
    const segment = coalesced[index];
    const next = coalesced[index + 1]?.gloss;
    const sentence = sentences.find((entry) => entry.start === segment.start);
    if (sentence) {
      // Same empty line the EPUB install writes; never inside a gloss, as
      // no gloss straddles a translated sentence's start.
      nodes.push(
        <span
          key={`sentence:${sentence.start}`}
          lang="zh-Hans"
          {...{
            [SENTENCE_GLOSS_ATTRIBUTE]: sentenceGlossPayload(sentence.item),
            [SENTENCE_GLOSS_TEXT_ATTRIBUTE]: sentence.item.translation,
            [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
          }}
        />,
      );
    }
    const activeEntry = segment.gloss === undefined || segment.gloss < 0 ? undefined : pregloss[segment.gloss];
    if (activeEntry && "placement" in activeEntry) {
      if (!weaveHighlight && segment.highlight) weaveHighlight = segment.highlight;
      if (segment.kind === "automatic") weaveAutoKind = "automatic";
      else if (segment.kind === "automaticFaded" && !weaveAutoKind) weaveAutoKind = "automaticFaded";
      if (next !== segment.gloss) {
        const { outer, inner, en } = weaveWrapperAttributes(activeEntry.placement);
        const weaveNode = (
          <span key={`weave:${activeEntry.block}:${activeEntry.start}`} {...outer}>
            <span {...inner}>{block.text.slice(activeEntry.start, activeEntry.end)}</span>
            <span {...en}>
              {renderWeaveEnglishContent(
                activeEntry.placement.item.english,
                activeEntry,
                block,
                automaticWords,
                automaticExceptions,
                markerStyle,
                readerFontFamily,
              )}
            </span>
          </span>
        );
        const highlight = weaveHighlight;
        const autoKind = weaveAutoKind;
        weaveHighlight = null;
        weaveAutoKind = null;
        if (highlight) {
          nodes.push(
            <mark
              key={`${highlight.id}:weave:${activeEntry.block}:${activeEntry.start}:${activeEntry.end}`}
              className="cursor-pointer"
              style={{
                ...markerStyleCss(
                  markerStyle.manual,
                  markerFontFamily(markerStyle.manual.font, readerFontFamily),
                ),
              }}
              onClick={(event) => {
                event.stopPropagation();
                onHighlightClick(
                  highlight,
                  event.currentTarget.getBoundingClientRect(),
                  activeEntry.placement.item.english,
                );
              }}
            >
              {weaveNode}
            </mark>,
          );
        } else if (autoKind) {
          const faded = autoKind === "automaticFaded";
          const configured = effectiveAutomaticMarkerStyle(markerStyle);
          const automaticStyle = faded ? fadedLookupMarkStyle(configured) : configured;
          nodes.push(
            <span
              key={`${autoKind}:weave:${activeEntry.block}:${activeEntry.start}:${activeEntry.end}`}
              style={markerStyleCss(
                automaticStyle,
                markerFontFamily(automaticStyle.font, readerFontFamily),
                faded ? FADED_LOOKUP_STRENGTH : 1,
              )}
            >
              {weaveNode}
            </span>,
          );
        } else {
          nodes.push(weaveNode);
        }
      }
      continue;
    }
    if (segment.kind === "search") {
      pushNode(
        <span
          key={`search:${segment.start}:${segment.end}`}
          data-search-hit="active"
          className="rounded-sm bg-accent-bg text-accent-text"
        >
          {block.text.slice(segment.start, segment.end)}
        </span>,
        segment.gloss,
        next,
      );
      continue;
    }
    if (segment.kind === "automatic" || segment.kind === "automaticFaded") {
      const faded = segment.kind === "automaticFaded";
      const configured = effectiveAutomaticMarkerStyle(markerStyle);
      // Same fade the foliate overlay applies, by a completely different route
      // — inline CSS here, SVG rects there — which is why the arithmetic lives
      // in `lookup-fade.ts` and neither renderer keeps its own copy.
      const automaticStyle = faded ? fadedLookupMarkStyle(configured) : configured;
      pushNode(
        <span
          key={`${segment.kind}:${segment.start}:${segment.end}`}
          style={markerStyleCss(
            automaticStyle,
            markerFontFamily(automaticStyle.font, readerFontFamily),
            faded ? FADED_LOOKUP_STRENGTH : 1,
          )}
        >
          {block.text.slice(segment.start, segment.end)}
        </span>,
        segment.gloss,
        next,
      );
      continue;
    }
    if (!segment.highlight) {
      pushNode(block.text.slice(segment.start, segment.end), segment.gloss, next);
      continue;
    }
    pushNode(
      <mark
        key={`${segment.highlight.id}:${segment.start}:${segment.end}`}
        className="cursor-pointer"
        style={{
          ...markerStyleCss(
            markerStyle.manual,
            markerFontFamily(markerStyle.manual.font, readerFontFamily),
          ),
        }}
        onClick={(event) => {
          event.stopPropagation();
          onHighlightClick(
            segment.highlight!,
            event.currentTarget.getBoundingClientRect(),
            event.currentTarget.textContent ?? undefined,
          );
        }}
      >
        {block.text.slice(segment.start, segment.end)}
      </mark>,
      segment.gloss,
      next,
    );
  }
  return bindRubyPunctuation(nodes);
}

/**
 * Keep a glossed word and the punctuation touching it on one line — the same
 * fix the EPUB install applies (`bindPunctuationToRuby` in passive-vocab.ts):
 * WebKit breaks after an inline-block ruby even before a full stop. Only plain
 * text neighbours are split; the extra text nodes do not change offsets, which
 * are counted over text nodes.
 */
function bindRubyPunctuation(nodes: ReactNode[]): ReactNode[] {
  const isRuby = (node: ReactNode): node is ReactElement => (
    isValidElement(node) && node.type === "ruby"
  );
  if (!nodes.some(isRuby)) return nodes;
  const out: ReactNode[] = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    if (!isRuby(node)) {
      out.push(node);
      continue;
    }
    const previous = out[out.length - 1];
    const next = nodes[index + 1];
    const before = typeof previous === "string" ? previous : "";
    const after = typeof next === "string" ? next : "";
    const { lead, trail } = boundPunctuation(before, after);
    if (!lead && !trail) {
      out.push(node);
      continue;
    }
    if (lead) out[out.length - 1] = before.slice(0, before.length - lead);
    out.push(
      <span key={`nowrap:${String(node.key)}`} {...{ [PASSIVE_VOCAB_NOWRAP_ATTRIBUTE]: "", [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "" }} style={{ whiteSpace: "nowrap" }}>
        {lead ? before.slice(before.length - lead) : null}
        {node}
        {trail ? after.slice(0, trail) : null}
      </span>,
    );
    if (trail) {
      index += 1;
      if (trail < after.length) out.push(after.slice(trail));
    }
  }
  return out;
}

interface LexicalSegment {
  segment: string;
  index: number;
  isWordLike?: boolean;
}

const Segmenter = (Intl as typeof Intl & {
  Segmenter?: new (locale?: string, options?: { granularity: "word" }) => {
    segment(value: string): Iterable<LexicalSegment>;
  };
}).Segmenter;
const wordSegmenter = Segmenter ? new Segmenter(undefined, { granularity: "word" }) : null;
const lexicalSegmentCache = new WeakMap<TextBookBlock, LexicalSegment[]>();

function lexicalSegmentsForBlock(block: TextBookBlock) {
  const cached = lexicalSegmentCache.get(block);
  if (cached) return cached;
  const segments = wordSegmenter
    ? Array.from(wordSegmenter.segment(block.text))
      .filter((segment) => segment.isWordLike)
    : Array.from(block.text.matchAll(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu))
      .map((match) => ({ segment: match[0], index: match.index ?? 0 }));
  lexicalSegmentCache.set(block, segments);
  return segments;
}

/** Index of the first block starting at or after `sourceOffset`. */
function firstBlockStartingAt(blocks: readonly TextBookBlock[], sourceOffset: number) {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (blocks[middle].source_start < sourceOffset) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The blocks `tocIndexAtOffset` puts in `section`, found by binary search
 * rather than by classifying every block of the book.
 */
function sectionBlockBounds(document: TextBookDocument, blocks: readonly TextBookBlock[], section: number) {
  const from = section === 0 ? 0 : firstBlockStartingAt(blocks, document.toc[section]?.source_offset ?? 0);
  const nextOffset = document.toc[section + 1]?.source_offset;
  const to = nextOffset === undefined ? blocks.length : firstBlockStartingAt(blocks, nextOffset);
  return { from, to: Math.max(from, to) };
}

function sectionBlocks(document: TextBookDocument, blocks: readonly TextBookBlock[], section: number) {
  const { from, to } = sectionBlockBounds(document, blocks, section);
  return blocks.slice(from, to);
}

/** One section's blocks, as pregloss and sentence placement take them. */
function sectionTextBlocks(document: TextBookDocument, blocks: TextBookBlock[], section: number) {
  return sectionBlocks(document, blocks, section)
    .map((block) => ({ start: block.source_start, text: block.text }));
}

function tocIndexAtOffset(document: TextBookDocument, sourceOffset: number) {
  let low = 0;
  let high = document.toc.length - 1;
  let current = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (document.toc[middle].source_offset <= sourceOffset) {
      current = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return current;
}

function chapterEndOffset(
  document: TextBookDocument,
  tocIndex: number,
  sourceEnd: number,
): number {
  const chapterStart = document.toc[tocIndex]?.source_offset ?? 0;
  for (let index = tocIndex + 1; index < document.toc.length; index += 1) {
    if (document.toc[index].source_offset > chapterStart) {
      return document.toc[index].source_offset;
    }
  }
  return sourceEnd;
}

function chapterProgressAtOffset(
  document: TextBookDocument,
  tocIndex: number,
  sourceOffset: number,
  sourceEnd: number,
) {
  const chapterStart = document.toc[tocIndex]?.source_offset ?? 0;
  const chapterEnd = chapterEndOffset(document, tocIndex, sourceEnd);
  const fraction = (sourceOffset - chapterStart) / Math.max(1, chapterEnd - chapterStart);
  return Math.min(100, Math.max(0, Math.round(fraction * 100)));
}

/** An element on screen and where it was, to scroll it back there after the window changes. */
interface WindowAnchor {
  blockStart: number;
  /** Content coordinates (viewport position plus scroll offset). */
  left: number;
  top: number;
  /** The scroll offsets when it was measured. */
  scrollLeft: number;
  scrollTop: number;
  /** The empty lead column has been flipped once for this anchor already. */
  flipped: boolean;
}

interface RenderedBlockEntry {
  element: HTMLElement;
  block: TextBookBlock;
  top: number;
  bottom: number;
}

function blockIndexAtOffset(blocks: TextBookBlock[], sourceOffset: number) {
  let low = 0;
  let high = blocks.length - 1;
  let result = blocks.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (blocks[middle].source_end > sourceOffset) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return Math.max(0, result);
}

function visibleBlockIndex(entries: RenderedBlockEntry[], targetTop: number) {
  let low = 0;
  let high = entries.length - 1;
  let result = 0;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (entries[middle].bottom > targetTop) {
      result = middle;
      high = middle - 1;
    } else {
      low = middle + 1;
    }
  }
  return result;
}

function sectionIsMostlyHan(
  document: TextBookDocument,
  documentBlocks: TextBookBlock[],
  sourceOffset: number,
): boolean | null {
  const section = tocIndexAtOffset(document, sourceOffset);
  let sample = "";
  const { from, to } = sectionBlockBounds(document, documentBlocks, section);
  for (let index = from; index < to; index += 1) {
    sample += documentBlocks[index].text;
    if (sample.length >= 4000) break;
  }
  if (!sample.trim()) return null;
  return isMostlyHan(sample);
}

/**
 * One auto-analysis job's results for a text book, per section: pregloss
 * words and sentence translations share the backend's sections and windows.
 * A text book's "section" is a table-of-contents entry, exactly as the
 * backend's text extraction numbers them: the blocks before the second entry
 * are section 0, and a book with no contents is one section. The reader asks
 * for the window around where it is, through `requestAtRef`.
 */
function useSectionGlosses<T>(
  job: SectionGlossJob,
  enabled: boolean,
  bookId: string,
  document: TextBookDocument | null,
  documentBlocks: TextBookBlock[],
  initialLocationRef: MutableRefObject<string | null | undefined>,
  progressReadyRef: MutableRefObject<boolean>,
) {
  const [bySection, setBySection] = useState<ReadonlyMap<number, T[]>>(() => new Map());
  const requestedRef = useRef(new Set<string>());
  const prefetchedRef = useRef(new Set<string>());
  const signaturesRef = useRef(new Map<number, string>());
  const generationRef = useRef(0);
  const requestAtRef = useRef<((sourceOffset: number) => void) | null>(null);

  const sectionBounds = useCallback((section: number) => {
    const toc = document?.toc ?? [];
    const start = section === 0 ? 0 : (toc[section]?.source_offset ?? 0);
    const end = toc[section + 1]?.source_offset ?? Number.POSITIVE_INFINITY;
    return { start, end };
  }, [document]);

  const store = useCallback((generation: number, section: number, items: T[]) => {
    if (generation !== generationRef.current) return;
    const signature = aidSignature(items);
    if (signaturesRef.current.get(section) === signature) return;
    signaturesRef.current.set(section, signature);
    setBySection((current) => new Map(current).set(section, items));
  }, []);

  /**
   * Same load as the EPUB reader (`loadSectionAid`): whatever is cached
   * first, then the backend fills the chunks of this window it has not seen
   * and answers with the section's final list, then the next window is
   * prepared.
   */
  const requestWindow = useCallback((section: number, sourceOffset: number) => {
    if (!document || !enabled) return;
    const generation = generationRef.current;
    const bounds = sectionBounds(section);
    const windowIndex = Math.max(0, Math.floor((sourceOffset - bounds.start) / PREGLOSS_WINDOW_CHARS));
    const range = (target: number, index: number) => {
      const from = sectionBounds(target).start + index * PREGLOSS_WINDOW_CHARS;
      return { bookId, sectionIndex: target, fromChar: from, toChar: from + PREGLOSS_WINDOW_CHARS };
    };
    const prefetchNext = async () => {
      const nextStart = bounds.start + (windowIndex + 1) * PREGLOSS_WINDOW_CHARS;
      const lastEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
      const next = nextStart < Math.min(bounds.end, lastEnd)
        ? range(section, windowIndex + 1)
        : section + 1 < document.toc.length ? range(section + 1, 0) : null;
      if (!next) return;
      const key = `${next.sectionIndex}:${next.fromChar}`;
      if (requestedRef.current.has(key) || prefetchedRef.current.has(key)) return;
      prefetchedRef.current.add(key);
      // Show what the next part gets, too, so it is ready when it scrolls in.
      store(generation, next.sectionIndex, await invoke<T[]>(job.section, next));
    };
    const current = range(section, windowIndex);
    const key = `${section}:${current.fromChar}`;
    if (requestedRef.current.has(key)) return;
    requestedRef.current.add(key);
    void loadSectionAid<T>({
      read: () => invoke<T[]>(job.visible, { bookId, sectionIndex: section }),
      fill: () => invoke<T[]>(job.section, current),
      prefetch: prefetchNext,
      store: (items) => store(generation, section, items),
      live: () => generation === generationRef.current,
    });
  }, [bookId, document, documentBlocks, enabled, job, sectionBounds, store]);

  // Every part that starts on this screen, not only the one at its top: a
  // title line or a short chapter leaves the next ones in view too.
  const requestAt = useCallback((sourceOffset: number) => {
    if (!document || !enabled) return;
    if (sectionIsMostlyHan(document, documentBlocks, sourceOffset) !== false) return;
    const first = tocIndexAtOffset(document, sourceOffset);
    const screenEnd = sourceOffset + PREGLOSS_SCREEN_CHARS;
    requestWindow(first, sourceOffset);
    for (let section = first + 1; section < document.toc.length; section += 1) {
      const { start } = sectionBounds(section);
      if (start >= screenEnd) break;
      if (sectionIsMostlyHan(document, documentBlocks, start) !== false) continue;
      requestWindow(section, start);
    }
  }, [document, documentBlocks, enabled, sectionBounds, requestWindow]);

  useEffect(() => {
    requestAtRef.current = requestAt;
  }, [requestAt]);

  // New book, new document, or the switch flipped: forget what was fetched
  // and ask again for where the reader is (the backend answers from its
  // cache). The cards' feedback does the same, through the job's event.
  useEffect(() => {
    const reset = () => {
      generationRef.current += 1;
      requestedRef.current = new Set();
      prefetchedRef.current = new Set();
      signaturesRef.current = new Map();
      setBySection((current) => (current.size === 0 ? current : new Map()));
      const location = parseTextLocation(initialLocationRef.current);
      if (progressReadyRef.current) requestAtRef.current?.(location?.start ?? 0);
    };
    reset();
    window.addEventListener(job.changed, reset);
    return () => window.removeEventListener(job.changed, reset);
  }, [bookId, document, enabled, initialLocationRef, job, progressReadyRef]);

  return { bySection, requestAtRef };
}

const TextBookReader = forwardRef<TextBookReaderHandle, TextBookReaderProps>(function TextBookReader({
  bookId,
  initialLocation,
  settings,
  onReady,
  onProgress,
  onInteraction,
  onError,
  onRegisterNavigation,
  onRegisterPageNavigation,
  onHighlightClick,
  doubleClickQuickLookup = true,
  markerStyle,
  onReaderBinding,
  onTapZone,
  chromeOpenRef,
  nativeReaderChrome = false,
  transientOverlayOpenRef,
  onDismissOverlay,
  oneHandModeRef,
  preglossEnabled = false,
  onPreglossTap,
  sentenceGlossEnabled = false,
  onSentenceGlossTap,
  weaveEnabled = false,
  weavePercent = WEAVE_DEFAULT_PERCENT,
  weavePercentExplicit = true,
  weaveMode = DEFAULT_WEAVE_MODE,
  weaveStyle = DEFAULT_WEAVE_STYLE,
  onWeaveTap,
}: TextBookReaderProps, ref) {
  const [document, setDocument] = useState<TextBookDocument | null>(null);
  const [textWindow, setTextWindow] = useState<TextBookWindow>({ lo: 0, hi: -1, lead: 0 });
  const textWindowRef = useRef(textWindow);
  /** What has to stay put on screen across the next window change, measured before it. */
  const windowAnchorRef = useRef<WindowAnchor | null>(null);
  /** A jump to a place outside the window, made once the window holding it is rendered. */
  const pendingNavigationRef = useRef<{ location: string; flash: boolean } | null>(null);
  /** A page turn that ran off the window's edge, made once the window has grown. */
  const pendingTurnRef = useRef<-1 | 1 | null>(null);
  /** A smooth programmatic scroll is still travelling; the window's front waits for it. */
  const smoothScrollUntilRef = useRef(0);
  const windowSettleTimerRef = useRef<number | null>(null);
  const navigateToLocationRef = useRef<((location: string, flash?: boolean, behavior?: ScrollBehavior) => unknown) | null>(null);
  const navigateByPageRef = useRef<((direction: -1 | 1) => void) | null>(null);
  const scheduleScrollProgressRef = useRef<(() => void) | null>(null);
  const documentRef = useRef<TextBookDocument | null>(null);
  const documentBlocksRef = useRef<TextBookBlock[]>([]);
  const currentSourceOffsetRef = useRef(0);
  const currentTocIndexRef = useRef(0);
  const [activeSearchRange, setActiveSearchRange] = useState<{ start: number; end: number } | null>(null);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [wordMarks, setWordMarks] = useState<WordMarkRule[]>([]);
  const [wordMarkExceptions, setWordMarkExceptions] = useState<WordMarkException[]>([]);
  const [lookupOccurrenceMarks, setLookupOccurrenceMarks] = useState<LookupOccurrenceMark[]>([]);
  const [wordFormWords, setWordFormWords] = useState<string[]>([]);
  const [preparationPending, setPreparationPending] = useState(false);
  const [hiddenPregloss, setHiddenPregloss] = useState<ReadonlySet<string>>(() => new Set());
  const [savedWords, setSavedWords] = useState<string[]>([]);
  const [weaveBySection, setWeaveBySection] = useState<ReadonlyMap<number, VisibleWeave[]>>(() => new Map());
  const weaveVisitedRef = useRef(new Set<string>());
  const weaveFilledRef = useRef(new Set<string>());
  const weaveClaimedRef = useRef(new Map<number, Map<string, number>>());
  const weaveGenerationRef = useRef(0);
  const requestWeaveAtRef = useRef<((sourceOffset: number) => void) | null>(null);
  const prevWeavePlanRef = useRef<{ byBlock: Map<number, BlockWeave[]>; anchors: Array<{ section: number; anchors: WeaveAnchor[] }> } | null>(null);
  const weaveReanchoringRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const tailColumnRef = useRef<HTMLDivElement>(null);
  const renderedBlocksRef = useRef<RenderedBlockEntry[]>([]);
  const renderedElementsByStartRef = useRef(new Map<number, HTMLElement>());
  const layoutFrameRef = useRef<number | null>(null);
  const scrollFrameRef = useRef<number | null>(null);
  const paginationSettleTimerRef = useRef<number | null>(null);
  const initialLocationRef = useRef(initialLocation);
  const pinnedSpreadAnchorRef = useRef<PinnedSpreadAnchor | null>(null);
  const progressReadyRef = useRef(false);
  const loadGenerationRef = useRef(0);
  const loadActiveRef = useRef(false);
  const loadInFlightRef = useRef<Promise<void> | null>(null);
  const loadedGenerationRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const selectionMenuTimerRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const pointerCaptureTargetRef = useRef<HTMLElement | null>(null);
  const selectionNormalizationUntilRef = useRef(0);
  const forceClickSuppressedUntilRef = useRef(0);
  const doubleClickSelectionRef = useRef<ReaderSelectionSnapshot | null>(null);
  const [flashOffset, setFlashOffset] = useState<number | null>(null);
  const isPaginated = settings.readingMode === "paginated";
  const [effectivePageColumns, setEffectivePageColumns] = useState<PageColumns>(() => (
    isPaginated ? settings.pageColumns : 1
  ));
  const [containerWidth, setContainerWidth] = useState(0);
  const measureSettings = useMemo(() => ({
    margins: settings.margins,
    fontSize: settings.fontSize,
    narrowFontShrink: settings.narrowFontShrink,
  }), [settings.fontSize, settings.margins, settings.narrowFontShrink]);
  const pageTurnAnimation = settings.pageTurnAnimation;
  const documentBlocks = useMemo(
    () => document?.chunks.flatMap((chunk) => chunk.blocks) ?? [],
    [document],
  );
  const documentBlocksByStart = useMemo(
    () => new Map(documentBlocks.map((block) => [block.source_start, block])),
    [documentBlocks],
  );
  const firstDocumentBlockStart = documentBlocks[0]?.source_start;
  // Only a window of the book is in the DOM (text-book-window.ts): laying out
  // a multi-megabyte TXT whole froze the reader for tens of seconds.
  const segments = useMemo(() => buildTextBookSegments(documentBlocks), [documentBlocks]);
  const segmentsRef = useRef<TextBookSegment[]>([]);
  useLayoutEffect(() => {
    segmentsRef.current = segments;
  }, [segments]);
  const changeTextWindow = useCallback((next: TextBookWindow) => {
    textWindowRef.current = next;
    setTextWindow(next);
  }, []);
  const unindentedStarts = useMemo(
    () => unindentedBlockStarts(document?.chunks ?? []),
    [document],
  );
  const readerFontFamily = getFontFamily(settings.font, settings.cjkFont);
  // The paragraph renderer below depends on exactly these three fields, but
  // `settings` is a fresh object on every reader-settings change. Depending
  // on the whole object would rebuild every paragraph element in the window
  // on each frame of, say, a line-spacing drag.
  const paragraphSettings = useMemo(() => ({
    textJustification: settings.textJustification,
    paragraphSpacing: settings.paragraphSpacing,
    firstLineIndent: settings.firstLineIndent,
  }), [settings.textJustification, settings.paragraphSpacing, settings.firstLineIndent]);
  const automaticWordSet = useMemo(
    () => new Set(settings.showLookupMarkers
      ? [
          ...wordMarks.map((rule) => normalizeInteractionText(rule.normalized_word)),
          ...(markerStyle.wordMatchScope === "forms" ? wordFormWords : []),
        ]
      : []),
    [markerStyle.wordMatchScope, settings.showLookupMarkers, wordFormWords, wordMarks],
  );
  const automaticExceptionSet = useMemo(
    () => new Set(wordMarkExceptions.map((exception) => `${exception.normalized_word}\0${exception.location}`)),
    [wordMarkExceptions],
  );
  const visibleLookupOccurrenceMarks = useMemo<ResolvedLookupMark[]>(
    () => settings.showLookupMarkers
      ? lookupOccurrenceMarks.flatMap((mark) => {
          if (!mark.enabled) return [];
          const level = lookupFadeLevel(mark.fade, settings.lookupMarkersNeverFade);
          return level ? [{ location: mark.location, faded: level === "faded" }] : [];
        })
      : [],
    [lookupOccurrenceMarks, settings.lookupMarkersNeverFade, settings.showLookupMarkers],
  );

  const { bySection: preglossBySection, requestAtRef: requestPreglossAtRef } = useSectionGlosses<VisiblePregloss>(
    PREGLOSS_JOB,
    preglossEnabled,
    bookId,
    document,
    documentBlocks,
    initialLocationRef,
    progressReadyRef,
  );
  const {
    bySection: sentenceGlossBySection,
    requestAtRef: requestSentenceGlossAtRef,
  } = useSectionGlosses<VisibleSentenceGloss>(
    SENTENCE_GLOSS_JOB,
    sentenceGlossEnabled,
    bookId,
    document,
    documentBlocks,
    initialLocationRef,
    progressReadyRef,
  );

  // The vocabulary book, so a pregloss word that is in it is drawn as one of
  // the reader's own ("查过的") — text books have no saved-word gloss of
  // their own for it to give way to.
  useEffect(() => {
    if (!preglossEnabled) return;
    let cancelled = false;
    const refresh = () => {
      invoke<Array<{ word: string }>>("list_vocab_words", { bookId })
        .then((words) => {
          if (!cancelled) setSavedWords(words.map((word) => word.word));
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener("vocab-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("vocab-changed", refresh);
    };
  }, [bookId, preglossEnabled]);

  const sentenceGlossByBlock = useMemo(() => {
    const byBlock = new Map<number, BlockSentence[]>();
    if (!sentenceGlossEnabled || !document) return byBlock;
    for (const [section, items] of sentenceGlossBySection) {
      if (items.length === 0) continue;
      for (const entry of placeSentencesInBlocks(sectionTextBlocks(document, documentBlocks, section), items)) {
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
    }
    return byBlock;
  }, [document, documentBlocks, sentenceGlossBySection, sentenceGlossEnabled]);
  const hasSentenceGloss = sentenceGlossByBlock.size > 0;

  const preglossByBlock = useMemo(() => {
    const byBlock = new Map<number, BlockPregloss[]>();
    if (!preglossEnabled || !document) return byBlock;
    for (const [section, items] of preglossBySection) {
      if (items.length === 0) continue;
      const blocks = sectionTextBlocks(document, documentBlocks, section);
      for (const entry of placePreglossInBlocks(blocks, items, savedWords)) {
        // A translated sentence gets no pregloss words on top; the reader's
        // own words keep theirs, unless one straddles where the line goes.
        const sentences = sentenceGlossByBlock.get(entry.block) ?? NO_SENTENCES;
        if (!entry.saved && insideSentence(sentences, entry.start)) continue;
        if (sentences.some((sentence) => entry.start < sentence.start && sentence.start < entry.end)) continue;
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
    }
    byBlock.forEach((list) => list.sort((left, right) => left.start - right.start));
    return byBlock;
  }, [document, documentBlocks, preglossBySection, preglossEnabled, savedWords, sentenceGlossByBlock]);
  const hasPregloss = preglossByBlock.size > 0;

  // Weave: the same windows as pregloss, kept to the essentials — the window
  // the reader enters (cache first, then the backend fills it), then the next.
  const weaveSectionBounds = useCallback((section: number) => {
    const toc = document?.toc ?? [];
    const start = section === 0 ? 0 : (toc[section]?.source_offset ?? 0);
    const end = toc[section + 1]?.source_offset ?? Number.POSITIVE_INFINITY;
    return { start, end };
  }, [document]);
  const requestWeaveAt = useCallback((sourceOffset: number) => {
    if (!document || !weaveEnabled) return;
    if (sectionIsMostlyHan(document, documentBlocks, sourceOffset) !== true) return;
    const generation = weaveGenerationRef.current;
    const section = tocIndexAtOffset(document, sourceOffset);
    const bounds = weaveSectionBounds(section);
    const windowIndex = Math.max(0, Math.floor((sourceOffset - bounds.start) / PREGLOSS_WINDOW_CHARS));
    const visitKey = `${section}:${windowIndex}`;
    if (weaveVisitedRef.current.has(visitKey)) return;
    weaveVisitedRef.current.add(visitKey);
    const lastEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
    const show = (target: number, fetched: VisibleWeave[]) => {
      if (generation !== weaveGenerationRef.current) return;
      const items = withClaimedAnchors(fetched, weaveClaimedRef.current.get(target) ?? new Map());
      setWeaveBySection((current) => (
        aidSignature(current.get(target) ?? []) === aidSignature(items) ? current : new Map(current).set(target, items)
      ));
    };
    // `weave_section` answers with the section's final list: nothing is read twice.
    const fill = async (target: number, index: number) => {
      await invoke<VisibleWeave[]>("weave_visible", { bookId, sectionIndex: target })
        .then((fetched) => show(target, fetched), () => {});
      const fromChar = weaveSectionBounds(target).start + index * PREGLOSS_WINDOW_CHARS;
      const key = `${target}:${fromChar}`;
      if (weaveFilledRef.current.has(key) || generation !== weaveGenerationRef.current) return;
      weaveFilledRef.current.add(key);
      show(target, await invoke<VisibleWeave[]>("weave_section", { bookId, sectionIndex: target, fromChar, toChar: fromChar + PREGLOSS_WINDOW_CHARS }));
    };
    void (async () => {
      // Every failure is silent: the page simply reads as the book wrote it.
      try {
        await fill(section, windowIndex);
        const nextStart = bounds.start + (windowIndex + 1) * PREGLOSS_WINDOW_CHARS;
        if (nextStart < Math.min(bounds.end, lastEnd)) await fill(section, windowIndex + 1);
        else if (section + 1 < document.toc.length) await fill(section + 1, 0);
      } catch {
        // Nothing more to draw.
      }
    })();
  }, [bookId, document, documentBlocks, weaveSectionBounds, weaveEnabled]);

  useEffect(() => {
    requestWeaveAtRef.current = requestWeaveAt;
  }, [requestWeaveAt]);

  // New book, new document, or the switch flipped: start over. The card's
  // answers keep what is drawn and only read it again, so the page does not
  // flash back to Chinese while the new selection loads.
  useEffect(() => {
    const refetch = () => {
      weaveGenerationRef.current += 1;
      weaveVisitedRef.current = new Set();
      const location = parseTextLocation(initialLocationRef.current);
      if (progressReadyRef.current) requestWeaveAtRef.current?.(location?.start ?? 0);
    };
    weaveFilledRef.current = new Set();
    weaveClaimedRef.current = new Map();
    setWeaveBySection(new Map());
    refetch();
    window.addEventListener(WEAVE_CHANGED_EVENT, refetch);
    return () => window.removeEventListener(WEAVE_CHANGED_EVENT, refetch);
  }, [bookId, document, weaveEnabled]);

  const weavePlan = useMemo(() => {
    const byBlock = new Map<number, BlockWeave[]>();
    const anchors: Array<{ section: number; anchors: WeaveAnchor[] }> = [];
    if (!weaveEnabled || !document) return { byBlock, anchors };
    for (const [section, items] of weaveBySection) {
      if (items.length === 0) continue;
      const blocks = sectionBlocks(document, documentBlocks, section)
        .map((block) => ({
          start: block.source_start,
          text: block.text,
          heading: block.kind === "heading",
        }));
      const plan = planWeaveInBlocks(blocks, items, weavePercent, weaveStyle, weaveMode, weavePercentExplicit);
      for (const entry of plan.placed) {
        const list = byBlock.get(entry.block) ?? [];
        list.push(entry);
        byBlock.set(entry.block, list);
      }
      if (plan.anchors.length > 0) anchors.push({ section, anchors: plan.anchors });
    }
    return { byBlock, anchors };
  }, [document, documentBlocks, weaveBySection, weaveEnabled, weaveMode, weavePercent, weavePercentExplicit, weaveStyle]);
  const hasWeave = weavePlan.byBlock.size > 0;

  // Remember the hints placed for the first time, so they stay where they
  // are until the backend reports them (`store` keeps applying them), and
  // tell the backend.
  useEffect(() => {
    for (const { section, anchors } of weavePlan.anchors) {
      const claimed = weaveClaimedRef.current.get(section) ?? new Map<string, number>();
      const fresh = anchors.filter((anchor) => !claimed.has(anchor.quote));
      if (fresh.length === 0) continue;
      fresh.forEach((anchor) => claimed.set(anchor.quote, anchor.ordinal));
      weaveClaimedRef.current.set(section, claimed);
      void invoke("weave_claim_anchors", { bookId, sectionIndex: section, anchors: fresh }).catch(() => {});
      setWeaveBySection((current) => new Map(current).set(section, withClaimedAnchors(current.get(section) ?? [], claimed)));
    }
  }, [bookId, weavePlan]);

  const updateEffectivePageColumns = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const next = fitPageColumnsToFontSize(
      getEffectivePageColumns(
        { readingMode: settings.readingMode, pageColumns: settings.pageColumns },
        container.clientWidth,
        container.clientHeight,
      ),
      settings.fontSize,
      container.clientWidth * (1 - Math.min(30, Math.max(0, settings.margins)) / 100),
    );
    setEffectivePageColumns((current) => current === next ? current : next);
    setContainerWidth((current) => current === container.clientWidth ? current : container.clientWidth);
  }, [settings.fontSize, settings.margins, settings.pageColumns, settings.readingMode]);

  // Scrolled mode reserves the scrollbar gutter (see the container's className). On Windows
  // WebView2 the scrollbar takes layout width, and without the gutter a book whose height sits
  // near the viewport kept flipping it on and off: width -> font size/columns -> height ->
  // scrollbar -> width, about once a frame, each loop logging a ResizeObserver warning.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    updateEffectivePageColumns();
    const observer = new ResizeObserver(updateEffectivePageColumns);
    observer.observe(container);
    return () => observer.disconnect();
  }, [updateEffectivePageColumns]);

  const refreshHighlights = useCallback(async () => {
    const generation = loadGenerationRef.current;
    const result = await invoke<Highlight[]>("list_highlights", { bookId });
    if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
    setHighlights(result.filter((highlight) => highlight.cfi_range.startsWith("textloc:")));
  }, [bookId]);

  const refreshWordMarks = useCallback(async () => {
    const generation = loadGenerationRef.current;
    const [rules, exceptions, occurrences] = await Promise.all([
      invoke<WordMarkRule[]>("list_word_marks", { bookId }),
      invoke<WordMarkException[]>("list_word_mark_exceptions", { bookId }),
      invoke<LookupOccurrenceMark[]>("list_lookup_occurrence_marks", { bookId }),
    ]);
    if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
    setWordMarks(rules.filter((rule) => rule.enabled));
    setWordFormWords(await expandWordForms(
      rules.filter((rule) => rule.enabled).map((rule) => rule.normalized_word),
      markerStyle.wordMatchScope === "forms",
    ));
    setWordMarkExceptions(exceptions.filter((exception) => exception.excluded));
    setLookupOccurrenceMarks(occurrences.filter((mark) => mark.enabled));
  }, [bookId, markerStyle.wordMatchScope]);

  const loadDocument = useCallback(() => {
    if (!loadActiveRef.current) return Promise.resolve();
    if (loadedGenerationRef.current === loadGenerationRef.current) return Promise.resolve();
    if (loadInFlightRef.current) return loadInFlightRef.current;
    const generation = loadGenerationRef.current;
    const request = (async () => {
      try {
        const result = await invoke<TextBookDocument>("get_text_book_document", { bookId });
        if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
        setPreparationPending(false);
        loadedGenerationRef.current = generation;
        pinnedSpreadAnchorRef.current = null;
        progressReadyRef.current = false;
        documentRef.current = result;
        documentBlocksRef.current = result.chunks.flatMap((chunk) => chunk.blocks);
        currentSourceOffsetRef.current = parseTextLocation(initialLocationRef.current)?.start ?? 0;
        currentTocIndexRef.current = tocIndexAtOffset(result, currentSourceOffsetRef.current);
        // The first render already holds the place the book reopens at.
        const initialSegments = buildTextBookSegments(documentBlocksRef.current);
        segmentsRef.current = initialSegments;
        windowAnchorRef.current = null;
        pendingNavigationRef.current = null;
        pendingTurnRef.current = null;
        changeTextWindow(desiredTextBookWindow(initialSegments, currentSourceOffsetRef.current));
        setDocument(result);
        onReady(result);
        await Promise.allSettled([refreshHighlights(), refreshWordMarks()]);
      } catch (error) {
        if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
        const message = formatError(error);
        if (message.includes("TEXT_PREPARATION_PENDING")) setPreparationPending(true);
        else {
          setPreparationPending(false);
          onError(message);
        }
      }
    })().finally(() => {
      if (loadInFlightRef.current === request) loadInFlightRef.current = null;
    });
    loadInFlightRef.current = request;
    return request;
  }, [bookId, changeTextWindow, onError, onReady, refreshHighlights, refreshWordMarks]);

  useEffect(() => {
    initialLocationRef.current = initialLocation;
    pinnedSpreadAnchorRef.current = null;
  }, [bookId, initialLocation]);

  useEffect(() => {
    loadGenerationRef.current += 1;
    loadActiveRef.current = true;
    loadInFlightRef.current = null;
    loadedGenerationRef.current = null;
    documentRef.current = null;
    documentBlocksRef.current = [];
    currentSourceOffsetRef.current = 0;
    currentTocIndexRef.current = 0;
    setActiveSearchRange(null);
    setDocument(null);
    setPreparationPending(false);
    progressReadyRef.current = false;
    loadDocument().catch(() => {});
    return () => {
      loadActiveRef.current = false;
      loadGenerationRef.current += 1;
      loadInFlightRef.current = null;
      loadedGenerationRef.current = null;
    };
  }, [bookId, loadDocument]);

  useEffect(() => {
    if (!preparationPending) return;
    const timer = window.setInterval(() => loadDocument().catch(() => {}), 750);
    return () => window.clearInterval(timer);
  }, [loadDocument, preparationPending]);

  useEffect(() => {
    const generation = loadGenerationRef.current;
    const unlisten = listen<{ book_id?: string; state?: string }>("book-preparation-changed", (event) => {
      if (event.payload.book_id !== bookId) return;
      if (!loadActiveRef.current || generation !== loadGenerationRef.current) return;
      if (event.payload.state === "ready") loadDocument().catch(() => {});
      if (event.payload.state === "failed") {
        setPreparationPending(false);
        onError("TEXT_PREPARATION_FAILED");
      }
    });
    const refresh = (event: Event) => {
      const detail = (event as CustomEvent<{ bookId?: string }>).detail;
      if (!detail?.bookId || detail.bookId === bookId) refreshHighlights().catch(() => {});
    };
    const refreshMarks = (event: Event) => {
      const detail = (event as CustomEvent<{ bookId?: string }>).detail;
      if (!detail?.bookId || detail.bookId === bookId) refreshWordMarks().catch(() => {});
    };
    window.addEventListener("highlight-changed", refresh);
    window.addEventListener("word-mark-changed", refreshMarks);
    window.addEventListener("lookup-mark-changed", refreshMarks);
    window.addEventListener("word-forms-changed", refreshMarks);
    return () => {
      unlisten.then((stop) => stop());
      window.removeEventListener("highlight-changed", refresh);
      window.removeEventListener("word-mark-changed", refreshMarks);
      window.removeEventListener("lookup-mark-changed", refreshMarks);
      window.removeEventListener("word-forms-changed", refreshMarks);
    };
  }, [bookId, loadDocument, onError, refreshHighlights, refreshWordMarks]);

  // Copy gives what the page shows: a swap's English, not the hidden Chinese
  // kept beside it as the position anchor.
  useEffect(() => {
    const onCopy = (event: ClipboardEvent) => {
      const article = articleRef.current;
      const range = selectedRange(window.document);
      if (!article || !range || !event.clipboardData || !article.contains(range.commonAncestorContainer)) return;
      if (!article.querySelector(`[${WEAVE_DATA_ATTRIBUTE}]`)) return;
      event.clipboardData.setData("text/plain", visibleTextOfRange(range));
      event.preventDefault();
    };
    window.document.addEventListener("copy", onCopy);
    return () => window.document.removeEventListener("copy", onCopy);
  }, []);

  // The empty block that closes the book (paginated): on a two-page spread
  // after an odd number of columns it starts a column of its own, so the last
  // spread is a whole one the scroller can reach (`paginatedSpreads`).
  const fitTailColumn = useCallback(() => {
    const container = containerRef.current;
    const tail = tailColumnRef.current;
    if (!container || !tail) return;
    const shown = tail.style.breakBefore === "column";
    const wanted = needsTailColumn(container.scrollWidth, container.clientWidth, effectivePageColumns, shown);
    if (wanted === shown) return;
    // A forced break needs something after it; without one the block takes no room.
    tail.style.height = wanted ? "1px" : "0px";
    tail.style.breakBefore = wanted ? "column" : "auto";
  }, [effectivePageColumns]);

  const updateRenderedBlockCache = useCallback(() => {
    const container = containerRef.current;
    const article = articleRef.current;
    if (!container || !article) return;

    if (isPaginated) {
      if (container.scrollTop !== 0) container.scrollTop = 0;
      // Each column spans one full page slot (`column-count` + `column-gap: 0`)
      // and the horizontal gutter lives as padding inside each `<section>`, so
      // WebKit's `scrollWidth` reaches the end of the last column's slot
      // instead of stopping a padding short of the last spread.
      const measure = getTextReaderMeasure(
        measureSettings,
        container.clientWidth,
        effectivePageColumns,
      );
      const countValue = String(effectivePageColumns);
      const padValue = `${measure.padding}px`;
      if (article.style.columnCount !== countValue) article.style.columnCount = countValue;
      if (article.style.columnGap !== "0px") article.style.columnGap = "0px";
      article.style.removeProperty("column-width");
      if (article.style.getPropertyValue("--text-column-padding") !== padValue) {
        article.style.setProperty("--text-column-padding", padValue);
      }
      fitTailColumn();
    } else {
      if (container.scrollLeft !== 0) container.scrollLeft = 0;
      article.style.removeProperty("column-count");
      article.style.removeProperty("column-width");
      article.style.removeProperty("column-gap");
      article.style.removeProperty("--text-column-padding");
    }

    const elements = Array.from(article.querySelectorAll<HTMLElement>(
      "[data-text-source-start][data-text-source-end]",
    ));
    const byStart = new Map<number, HTMLElement>();
    const containerRect = container.getBoundingClientRect();
    const scrollTop = container.scrollTop;
    const entries = elements.flatMap((element) => {
      const start = Number(element.dataset.textSourceStart);
      const block = documentBlocksByStart.get(start);
      if (!block) return [];
      byStart.set(start, element);
      if (isPaginated) return [{ element, block, top: 0, bottom: 0 }];
      const rect = element.getBoundingClientRect();
      return [{
        element,
        block,
        top: rect.top - containerRect.top + scrollTop,
        bottom: rect.bottom - containerRect.top + scrollTop,
      }];
    });
    renderedElementsByStartRef.current = byStart;
    renderedBlocksRef.current = entries;
  }, [documentBlocksByStart, effectivePageColumns, fitTailColumn, isPaginated, measureSettings]);

  const scheduleRenderedBlockCacheUpdate = useCallback(() => {
    if (layoutFrameRef.current !== null) return;
    layoutFrameRef.current = requestAnimationFrame(() => {
      layoutFrameRef.current = null;
      updateRenderedBlockCache();
    });
  }, [updateRenderedBlockCache]);

  useEffect(() => {
    if (!document || !containerRef.current || !articleRef.current) return;
    scheduleRenderedBlockCacheUpdate();
    const observer = new ResizeObserver(scheduleRenderedBlockCacheUpdate);
    observer.observe(containerRef.current);
    observer.observe(articleRef.current);
    window.document.fonts?.addEventListener?.("loadingdone", scheduleRenderedBlockCacheUpdate);
    window.addEventListener("resize", scheduleRenderedBlockCacheUpdate);
    return () => {
      observer.disconnect();
      window.document.fonts?.removeEventListener?.("loadingdone", scheduleRenderedBlockCacheUpdate);
      window.removeEventListener("resize", scheduleRenderedBlockCacheUpdate);
      if (layoutFrameRef.current !== null) {
        cancelAnimationFrame(layoutFrameRef.current);
        layoutFrameRef.current = null;
      }
      renderedBlocksRef.current = [];
      renderedElementsByStartRef.current.clear();
    };
  }, [document, scheduleRenderedBlockCacheUpdate]);

  /**
   * Remembers where the block the reader is in sits on screen, before a
   * window change that adds or drops text in front of it; the layout effect
   * below scrolls it back there. The first capture wins until it is used:
   * the DOM does not change in between.
   */
  const captureWindowAnchor = useCallback((): boolean => {
    if (windowAnchorRef.current) return true;
    const blocks = documentBlocksRef.current;
    if (blocks.length === 0) return false;
    const block = blocks[blockIndexAtOffset(blocks, currentSourceOffsetRef.current)];
    let element = renderedElementsByStartRef.current.get(block.source_start);
    if (!element?.isConnected) {
      element = articleRef.current?.querySelector<HTMLElement>(
        `[data-text-source-start="${block.source_start}"]`,
      ) ?? undefined;
    }
    const container = containerRef.current;
    if (!element || !container) return false;
    const rect = element.getClientRects()[0] ?? element.getBoundingClientRect();
    // In content coordinates: the browser clamps the scroll offset when the
    // window shrinks, and that must not read as the text having moved.
    windowAnchorRef.current = {
      blockStart: block.source_start,
      left: rect.left + container.scrollLeft,
      top: rect.top + container.scrollTop,
      scrollLeft: container.scrollLeft,
      scrollTop: container.scrollTop,
      flipped: false,
    };
    return true;
  }, []);

  /**
   * Moves the window along with the reader at `sourceOffset`. Text after the
   * reader can come and go at any time — nothing on screen moves. Text in
   * front moves what is on screen, so that change waits until scrolling has
   * settled (or the reader is about to run out of it) and is re-anchored.
   */
  const maintainTextWindow = useCallback((sourceOffset: number, settled: boolean) => {
    if (pendingNavigationRef.current || pendingTurnRef.current !== null) return;
    const segs = segmentsRef.current;
    const current = textWindowRef.current;
    const next = nextTextBookWindow(segs, current, sourceOffset);
    if (!next) return;
    if (next.lo !== current.lo) {
      const critical = current.lo > 0 && sourceOffset - (segs[current.lo]?.start ?? 0) < WINDOW_MIN_MARGIN_CHARS / 2;
      const scrolling = Date.now() < smoothScrollUntilRef.current;
      if ((settled || critical) && !scrolling && captureWindowAnchor()) {
        changeTextWindow(next);
        return;
      }
      if (next.hi !== current.hi) changeTextWindow({ ...current, hi: next.hi });
      return;
    }
    changeTextWindow(next);
  }, [captureWindowAnchor, changeTextWindow]);

  /**
   * Pages are counted within the chapter, as the EPUB reader counts them
   * within its section: only a window of the book is laid out, so the whole
   * book's page count is never known. A chapter longer than the window is
   * counted exactly where it is rendered and estimated, from the same pages'
   * density, where it is not.
   */
  const paginationInfo = useCallback(() => {
    const container = containerRef.current;
    if (!container || !isPaginated) return undefined;
    const viewportWidth = Math.max(1, container.clientWidth);
    const pageSlotWidth = viewportWidth / effectivePageColumns;
    const currentColumn = Math.round(container.scrollLeft / pageSlotWidth);
    const wholeWindow = () => {
      const total = Math.max(1, Math.ceil((container.scrollWidth - 1) / pageSlotWidth));
      const current = Math.min(total, Math.max(1, currentColumn + 1));
      return { current, visibleEnd: Math.min(total, current + effectivePageColumns - 1), total };
    };
    const segs = segmentsRef.current;
    const win = textWindowRef.current;
    const blocks = documentBlocksRef.current;
    if (segs.length === 0 || win.hi < win.lo || blocks.length === 0) return wholeWindow();
    const segmentIndex = Math.min(win.hi, Math.max(win.lo, segmentIndexAtOffset(segs, currentSourceOffsetRef.current)));
    const { first, last } = chapterSegmentRange(segs, segmentIndex);
    const renderedFirst = Math.max(first, win.lo);
    const renderedLast = Math.min(last, win.hi);
    const elementFor = (blockIndex: number) => {
      const element = renderedElementsByStartRef.current.get(blocks[blockIndex]?.source_start ?? -1);
      return element?.isConnected ? element : undefined;
    };
    const firstElement = elementFor(segs[renderedFirst].firstBlock);
    const lastElement = elementFor(segs[renderedLast].endBlock - 1);
    const firstRects = firstElement?.getClientRects();
    const lastRects = lastElement?.getClientRects();
    const firstRect = firstRects?.[0];
    const lastRect = lastRects?.[lastRects.length - 1];
    if (!firstRect || !lastRect) return wholeWindow();
    const containerLeft = container.getBoundingClientRect().left;
    const columnAt = (x: number) => Math.floor((container.scrollLeft + x - containerLeft) / pageSlotWidth);
    const firstColumn = columnAt(firstRect.left);
    const lastColumn = Math.max(firstColumn, columnAt(lastRect.right - 1));
    const renderedColumns = lastColumn - firstColumn + 1;
    const renderedChars = Math.max(1, segs[renderedLast].end - segs[renderedFirst].start);
    const charsPerColumn = renderedChars / renderedColumns;
    const columnsBefore = renderedFirst > first
      ? Math.round((segs[renderedFirst].start - segs[first].start) / charsPerColumn)
      : 0;
    const columnsAfter = renderedLast < last
      ? Math.round((segs[last].end - segs[renderedLast].end) / charsPerColumn)
      : 0;
    const total = Math.max(1, columnsBefore + renderedColumns + columnsAfter);
    const current = Math.min(total, Math.max(1, columnsBefore + currentColumn - firstColumn + 1));
    return {
      current,
      visibleEnd: Math.min(total, current + effectivePageColumns - 1),
      total,
    };
  }, [effectivePageColumns, isPaginated]);

  const scrollToSpread = useCallback((spreadIndex: number, behavior?: ScrollBehavior): number | null => {
    const container = containerRef.current;
    if (!container || !isPaginated) return null;
    const viewportWidth = Math.max(1, container.clientWidth);
    const { columns } = paginatedSpreads(container.scrollWidth, viewportWidth, effectivePageColumns);
    const maximumIndex = Math.max(0, Math.ceil(columns / effectivePageColumns) - 1);
    const targetIndex = Math.min(maximumIndex, Math.max(0, spreadIndex));
    const targetLeft = targetIndex * viewportWidth;
    if (Math.abs(container.scrollLeft - targetLeft) >= 1) {
      const effective = behavior ?? (
        pageTurnAnimation === "slide" && !prefersReducedMotion()
          ? "smooth"
          : "auto"
      );
      if (effective === "smooth") smoothScrollUntilRef.current = Date.now() + 600;
      container.scrollTo({ left: targetLeft, behavior: effective });
    }
    return targetIndex;
  }, [effectivePageColumns, isPaginated, pageTurnAnimation]);

  const navigateByPage = useCallback((direction: -1 | 1) => {
    const container = containerRef.current;
    if (!container) return;
    pinnedSpreadAnchorRef.current = null;
    // A turn past the window's edge grows the window first and turns once it
    // is laid out; reading normally keeps the window well ahead of this.
    const win = textWindowRef.current;
    const lastSegment = segmentsRef.current.length - 1;
    const growForward = () => {
      pendingTurnRef.current = direction;
      changeTextWindow({ ...win, hi: Math.min(lastSegment, win.hi + 1) });
    };
    const growBackward = () => {
      captureWindowAnchor();
      pendingTurnRef.current = direction;
      changeTextWindow({ ...win, lo: Math.max(0, win.lo - 1) });
    };
    if (isPaginated) {
      fitTailColumn();
      const viewportWidth = Math.max(1, container.clientWidth);
      const currentSpread = Math.round(container.scrollLeft / viewportWidth);
      // Mid-book the window's last spread cannot be scrolled to whole (see
      // `paginatedSpreads`); the text after it is rendered first.
      const { lastReachable } = paginatedSpreads(container.scrollWidth, container.clientWidth, effectivePageColumns);
      const target = currentSpread + direction;
      if (direction > 0 && target > lastReachable && win.hi < lastSegment) {
        growForward();
        return;
      }
      // A window that starts inside the book has an empty column on spread 0.
      if (direction < 0 && win.lo > 0 && target <= 0) {
        growBackward();
        return;
      }
      scrollToSpread(target);
      return;
    }
    const step = Math.max(1, container.clientHeight - 64);
    if (direction > 0 && win.hi < lastSegment
      && container.scrollTop + container.clientHeight + step > container.scrollHeight) {
      growForward();
      return;
    }
    if (direction < 0 && win.lo > 0 && container.scrollTop - step < 0) {
      growBackward();
      return;
    }
    container.scrollBy({
      top: direction * step,
      behavior: pageTurnAnimation === "slide" && !prefersReducedMotion() ? "smooth" : "auto",
    });
  }, [captureWindowAnchor, changeTextWindow, effectivePageColumns, fitTailColumn, isPaginated, pageTurnAnimation, scrollToSpread]);

  useEffect(() => {
    onRegisterPageNavigation?.({
      prev: () => navigateByPage(-1),
      next: () => navigateByPage(1),
    });
  }, [navigateByPage, onRegisterPageNavigation]);

  const navigateToLocation = useCallback((
    location: string,
    flash = false,
    behavior: ScrollBehavior = "smooth",
  ) => {
    if (!document || !containerRef.current) return null;
    const resolved = parseTextLocation(location);
    if (!resolved) return null;
    if (renderedElementsByStartRef.current.size === 0) updateRenderedBlockCache();
    const targetBlock = documentBlocks[blockIndexAtOffset(documentBlocks, resolved.start)];
    let target = targetBlock
      ? renderedElementsByStartRef.current.get(targetBlock.source_start)
      : undefined;
    if (target && !target.isConnected) {
      updateRenderedBlockCache();
      target = renderedElementsByStartRef.current.get(targetBlock.source_start);
    }
    if (!target) {
      // Outside the rendered window: render the window around it, then jump
      // (instantly — there is no laid-out path to travel along).
      const wanted = desiredTextBookWindow(segmentsRef.current, resolved.start);
      const current = textWindowRef.current;
      if (!targetBlock || (wanted.lo === current.lo && wanted.hi === current.hi)) return null;
      windowAnchorRef.current = null;
      pendingTurnRef.current = null;
      pendingNavigationRef.current = { location, flash };
      pinnedSpreadAnchorRef.current = null;
      initialLocationRef.current = textLocation(resolved.start);
      changeTextWindow(wanted);
      return resolved;
    }
    const renderedOffset = targetBlock
      ? sourceOffsetToRenderedOffset(targetBlock, resolved.start)
      : 0;
    initialLocationRef.current = textLocation(resolved.start);
    const effectiveBehavior = behavior === "smooth" && prefersReducedMotion() ? "auto" : behavior;
    if (isPaginated) {
      fitTailColumn();
      const targetRect = rectAtRenderedOffset(target, renderedOffset) ?? target.getBoundingClientRect();
      const containerRect = containerRef.current.getBoundingClientRect();
      const viewportWidth = Math.max(1, containerRef.current.clientWidth);
      const pageSlotWidth = viewportWidth / effectivePageColumns;
      const targetLeft = containerRef.current.scrollLeft + targetRect.left - containerRect.left;
      const physicalPage = Math.max(0, Math.floor(targetLeft / Math.max(1, pageSlotWidth)));
      const targetSpread = Math.floor(physicalPage / effectivePageColumns);
      const landedSpread = scrollToSpread(targetSpread, effectiveBehavior);
      pinnedSpreadAnchorRef.current = landedSpread !== null
        ? {
          spread: landedSpread,
          offset: resolved.start,
          ...(effectiveBehavior === "smooth" ? { settlingUntil: Date.now() + 800 } : {}),
        }
        : null;
    } else {
      pinnedSpreadAnchorRef.current = null;
      scrollRenderedOffsetIntoView(containerRef.current, target, renderedOffset, effectiveBehavior);
    }
    if (flash) {
      setFlashOffset(resolved.start);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashOffset(null), 3000);
    }
    return resolved;
  }, [
    changeTextWindow,
    document,
    documentBlocks,
    effectivePageColumns,
    fitTailColumn,
    isPaginated,
    scrollToSpread,
    updateRenderedBlockCache,
  ]);

  useEffect(() => {
    const container = containerRef.current;
    if (!document || !container || !isPaginated) return;
    let reanchorTimer: number | null = null;
    const observer = new ResizeObserver(() => {
      if (reanchorTimer !== null) window.clearTimeout(reanchorTimer);
      reanchorTimer = window.setTimeout(() => {
        reanchorTimer = null;
        const location = initialLocationRef.current;
        if (location) navigateToLocation(location, false, "auto");
      }, 180);
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (reanchorTimer !== null) window.clearTimeout(reanchorTimer);
    };
  }, [document, isPaginated, navigateToLocation]);

  const readViewportText = useCallback((): string => {
    const container = containerRef.current;
    const article = articleRef.current;
    if (container && article) {
      const containerRect = container.getBoundingClientRect();
      if (containerRect.width > 0 && containerRect.height > 0) {
        const elements = renderedBlocksRef.current.length > 0
          ? renderedBlocksRef.current.map((entry) => entry.element)
          : Array.from(article.querySelectorAll<HTMLElement>("[data-text-source-start][data-text-source-end]"));
        const parts: string[] = [];
        for (const element of elements) {
          const bounds = element.getBoundingClientRect();
          if (
            bounds.right <= containerRect.left + 1
            || bounds.left >= containerRect.right - 1
            || bounds.bottom <= containerRect.top + 1
            || bounds.top >= containerRect.bottom - 1
          ) {
            continue;
          }
          const clientRects = Array.from(element.getClientRects());
          const rects = clientRects.length > 0 ? clientRects : [bounds];
          const text = visibleTextOfNode(element);
          const slice = slicePartiallyVisibleBlockText(text, rects, containerRect, isPaginated).trim();
          if (slice) parts.push(slice);
        }
        if (parts.length > 0) return parts.join("\n");
      }
    }
    const blocks = documentBlocksRef.current;
    if (blocks.length === 0) return "";
    const startIdx = blockIndexAtOffset(blocks, currentSourceOffsetRef.current);
    const fallbackParts: string[] = [];
    let chars = 0;
    for (let index = startIdx; index < blocks.length && chars < 1500; index += 1) {
      const text = blocks[index].text.trim();
      if (!text) continue;
      fallbackParts.push(text);
      chars += text.length;
    }
    return fallbackParts.join("\n");
  }, [isPaginated]);

  const computeCurrentPacePosition = useCallback((
    doc: TextBookDocument,
    tocIndex: number,
    sourceOffset: number,
    sourceEnd: number,
  ): PacePosition | null => {
    const container = containerRef.current;
    if (!container) return null;
    // What is laid out is the window, so one screen's share of the book is
    // its share of the window times the window's share of the book.
    const win = textWindowRef.current;
    const segs = segmentsRef.current;
    const windowChars = (segs[win.hi]?.end ?? sourceEnd) - (segs[win.lo]?.start ?? 0);
    const scale = windowChars > 0 && sourceEnd > 0 ? sourceEnd / windowChars : 1;
    return computeTextBookPacePosition({
      sourceOffset,
      sourceEnd,
      sectionEndOffset: chapterEndOffset(doc, tocIndex, sourceEnd),
      isPaginated,
      clientWidth: container.clientWidth,
      scrollWidth: container.scrollWidth * scale,
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight * scale,
    });
  }, [isPaginated]);

  useImperativeHandle(ref, () => ({
    getViewportText: () => readViewportText(),
    getCurrentSectionIndex: () => currentTocIndexRef.current,
    getLocation: () => {
      const blocks = documentBlocksRef.current;
      const sourceEnd = blocks[blocks.length - 1]?.source_end ?? 0;
      const offset = currentSourceOffsetRef.current;
      return {
        fraction: sourceEnd > 0 ? Math.min(1, Math.max(0, offset / sourceEnd)) : 0,
        location: blocks.length > 0 ? textLocation(offset) : null,
      };
    },
    getHighlightContext: (location: string, fallbackText?: string) => {
      const blocks = documentBlocksRef.current;
      const resolved = parseTextLocation(location);
      const block = resolved && blocks.length > 0
        ? blocks[blockIndexAtOffset(blocks, resolved.start)]
        : undefined;
      const element = block ? renderedElementsByStartRef.current.get(block.source_start) : undefined;
      return extractTextBookHighlightContext(
        blocks,
        location,
        fallbackText,
        element,
        window.document.documentElement.lang || undefined,
      );
    },
    search: ({ query, matchCase }) => {
      const doc = documentRef.current;
      if (!doc) {
        return (async function* empty() {
          yield "done" as const;
        })();
      }
      return searchTextBookDocument(doc, query, { matchCase });
    },
    setActiveSearch: (location: string | null) => {
      const parsed = parseTextLocation(location);
      setActiveSearchRange(parsed && parsed.end > parsed.start ? { start: parsed.start, end: parsed.end } : null);
    },
    clearSearch: () => {
      setActiveSearchRange(null);
    },
    goToFraction: (fraction: number) => {
      const blocks = documentBlocksRef.current;
      const sourceEnd = blocks[blocks.length - 1]?.source_end ?? 0;
      if (sourceEnd <= 0) return false;
      const clamped = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
      const targetOffset = Math.round(clamped * sourceEnd);
      return navigateToLocation(textLocation(targetOffset), false, "smooth") !== null;
    },
    getSectionFractions: () => {
      const doc = documentRef.current;
      if (!doc) return [];
      const blocks = documentBlocksRef.current;
      const sourceEnd = blocks[blocks.length - 1]?.source_end ?? 0;
      if (sourceEnd <= 0) return doc.toc.map(() => 0);
      return doc.toc.map((entry) => Math.min(1, Math.max(0, entry.source_offset / sourceEnd)));
    },
    getTotalSourceLength: () => {
      const blocks = documentBlocksRef.current;
      return blocks[blocks.length - 1]?.source_end ?? 0;
    },
  }), [navigateToLocation, readViewportText]);

  // When weave placements appear, disappear, or change density in paginated
  // mode, English text changes column counts before the reader's current
  // offset. Re-anchor synchronously before paint so the reader stays on the
  // same source location instead of drifting pages.
  useLayoutEffect(() => {
    const previous = prevWeavePlanRef.current;
    prevWeavePlanRef.current = weavePlan;
    if (!previous || previous === weavePlan) return;
    if (previous.byBlock.size === 0 && weavePlan.byBlock.size === 0) return;
    if (!document || !isPaginated || !progressReadyRef.current) return;
    const anchor = initialLocationRef.current;
    if (!anchor) return;
    if (scrollFrameRef.current !== null) {
      cancelAnimationFrame(scrollFrameRef.current);
      scrollFrameRef.current = null;
    }
    if (paginationSettleTimerRef.current !== null) {
      window.clearTimeout(paginationSettleTimerRef.current);
      paginationSettleTimerRef.current = null;
    }
    weaveReanchoringRef.current = true;
    updateRenderedBlockCache();
    const restored = navigateToLocation(anchor, false, "auto");
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      if (cancelled) return;
      weaveReanchoringRef.current = false;
      if (!restored) return;
      const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
      const sourceOffset = Math.min(Math.max(0, restored.start), sourceEnd);
      const normalizedLocation = textLocation(sourceOffset);
      initialLocationRef.current = normalizedLocation;
      const tocIndex = tocIndexAtOffset(document, sourceOffset);
      currentSourceOffsetRef.current = sourceOffset;
      currentTocIndexRef.current = tocIndex;
      onProgress(
        Math.min(100, Math.max(0, Math.round((sourceOffset / Math.max(1, sourceEnd)) * 100))),
        normalizedLocation,
        tocIndex,
        {
          chapterProgress: chapterProgressAtOffset(document, tocIndex, sourceOffset, sourceEnd),
          page: paginationInfo(),
          pacePosition: computeCurrentPacePosition(document, tocIndex, sourceOffset, sourceEnd),
          visibleText: readViewportText(),
        },
      );
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      weaveReanchoringRef.current = false;
    };
  }, [
    computeCurrentPacePosition,
    document,
    documentBlocks,
    isPaginated,
    navigateToLocation,
    onProgress,
    paginationInfo,
    readViewportText,
    updateRenderedBlockCache,
    weavePlan,
  ]);

  useEffect(() => {
    // `navigateToLocation` already returns null for every failure (no document,
    // unresolvable location, block not rendered); narrow it to the boolean the
    // caller needs rather than discarding it.
    onRegisterNavigation((location, flash) => navigateToLocation(location, flash) !== null);
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, [navigateToLocation, onRegisterNavigation]);

  useEffect(() => {
    if (!document) return;
    let cancelled = false;
    let settleFrame = 0;
    const frame = requestAnimationFrame(() => {
      const location = initialLocationRef.current;
      const restored = location ? navigateToLocation(location, false, "auto") : null;
      // Scrolling can dispatch synchronously. Enable persistence only after
      // the restoration scroll and its first scroll event have completed.
      settleFrame = requestAnimationFrame(() => {
        if (cancelled) return;
        if (restored) {
          const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
          const sourceOffset = Math.min(Math.max(0, restored.start), sourceEnd);
          const normalizedLocation = textLocation(sourceOffset);
          initialLocationRef.current = normalizedLocation;
          requestPreglossAtRef.current?.(sourceOffset);
          requestSentenceGlossAtRef.current?.(sourceOffset);
          requestWeaveAtRef.current?.(sourceOffset);
          const progress = Math.round((sourceOffset / Math.max(1, sourceEnd)) * 100);
          const tocIndex = tocIndexAtOffset(document, sourceOffset);
          currentSourceOffsetRef.current = sourceOffset;
          currentTocIndexRef.current = tocIndex;
          onProgress(
            Math.min(100, Math.max(0, progress)),
            normalizedLocation,
            tocIndex,
            {
              chapterProgress: chapterProgressAtOffset(document, tocIndex, sourceOffset, sourceEnd),
              page: paginationInfo(),
              pacePosition: computeCurrentPacePosition(document, tocIndex, sourceOffset, sourceEnd),
              visibleText: readViewportText(),
            },
          );
        }
        progressReadyRef.current = true;
        // A book opened at its start has no restore scroll to report from.
        if (!restored) {
          requestPreglossAtRef.current?.(0);
          requestSentenceGlossAtRef.current?.(0);
          requestWeaveAtRef.current?.(0);
          const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
          const tocIndex = tocIndexAtOffset(document, 0);
          const normalizedLocation = textLocation(0);
          currentSourceOffsetRef.current = 0;
          currentTocIndexRef.current = tocIndex;
          onProgress(
            0,
            normalizedLocation,
            tocIndex,
            {
              chapterProgress: chapterProgressAtOffset(document, tocIndex, 0, sourceEnd),
              page: paginationInfo(),
              pacePosition: computeCurrentPacePosition(document, tocIndex, 0, sourceEnd),
              visibleText: readViewportText(),
              skipPersist: true,
            },
          );
        }
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (settleFrame) cancelAnimationFrame(settleFrame);
    };
  }, [
    computeCurrentPacePosition,
    document,
    documentBlocks,
    navigateToLocation,
    onProgress,
    paginationInfo,
    readViewportText,
    requestPreglossAtRef,
    requestSentenceGlossAtRef,
  ]);

  const reportScrollProgress = useCallback(() => {
    const container = containerRef.current;
    if (!container || !document || !progressReadyRef.current || weaveReanchoringRef.current) return;
    const containerRect = container.getBoundingClientRect();
    let sourceOffset: number | null = null;

    if (isPaginated) {
      const marginPercent = Math.min(30, Math.max(0, settings.margins));
      const pageSlotWidth = container.clientWidth / effectivePageColumns;
      const pageMargin = Math.max(12, pageSlotWidth * marginPercent / 100);
      const sampleX = Math.min(containerRect.right - 2, containerRect.left + pageMargin + 2);
      const contentTop = containerRect.top + 48;
      const sampleYs = [
        contentTop + 2,
        contentTop + 24,
        contentTop + 64,
        containerRect.top + container.clientHeight * 0.3,
        containerRect.top + container.clientHeight * 0.5,
      ].filter((value) => value < containerRect.bottom - 2);
      for (const sampleY of sampleYs) {
        const position = domPositionFromPoint(sampleX, sampleY);
        const element = position ? blockFromNode(position.node) : null;
        const range = element ? blockRange(element) : null;
        const block = range ? documentBlocksByStart.get(range.start) : null;
        if (!position || !element || !block) continue;
        const renderedOffset = textOffsetInBlock(element, position.node, position.offset);
        sourceOffset = renderedOffsetToSourceOffset(block, renderedOffset, "start");
        break;
      }
    } else {
      if (renderedBlocksRef.current.length === 0) updateRenderedBlockCache();
      const entries = renderedBlocksRef.current;
      const visible = entries[visibleBlockIndex(entries, container.scrollTop + 24)];
      if (visible) {
        const blockRect = visible.element.getBoundingClientRect();
        const sampleY = Math.min(
          Math.max(containerRect.top + 24, blockRect.top + 1),
          Math.min(containerRect.bottom - 1, blockRect.bottom - 1),
        );
        const sampleX = Math.min(
          Math.max(containerRect.left + 1, blockRect.left + 2),
          Math.min(containerRect.right - 1, blockRect.right - 2),
        );
        const renderedOffset = renderedOffsetNearPoint(visible.element, sampleX, sampleY);
        sourceOffset = renderedOffsetToSourceOffset(visible.block, renderedOffset, "start");
      }
    }

    const sourceEnd = documentBlocks[documentBlocks.length - 1]?.source_end ?? 0;
    // The scroll range is the rendered window's, not the book's.
    const win = textWindowRef.current;
    const segs = segmentsRef.current;
    const windowStart = segs[win.lo]?.start ?? 0;
    const windowEnd = segs[win.hi]?.end ?? sourceEnd;
    const windowHasEnd = win.hi >= segs.length - 1;
    const atEnd = windowHasEnd && (isPaginated
      ? container.scrollLeft >= container.scrollWidth - container.clientWidth - 1
      : container.scrollTop >= container.scrollHeight - container.clientHeight - 1);
    if (sourceOffset === null) {
      const numerator = isPaginated ? container.scrollLeft : container.scrollTop;
      const denominator = isPaginated
        ? container.scrollWidth - container.clientWidth
        : container.scrollHeight - container.clientHeight;
      sourceOffset = windowStart + Math.round((numerator / Math.max(1, denominator)) * (windowEnd - windowStart));
    }
    let preservedPinned = false;
    if (isPaginated && pinnedSpreadAnchorRef.current) {
      const pinned = pinnedSpreadAnchorRef.current;
      const viewportWidth = Math.max(1, container.clientWidth);
      const pageSlotWidth = viewportWidth / effectivePageColumns;
      const currentSpread = Math.round(container.scrollLeft / viewportWidth);
      let pinnedInVisibleSpread = sourceOffset <= pinned.offset;
      if (currentSpread === pinned.spread) {
        if (renderedElementsByStartRef.current.size === 0) updateRenderedBlockCache();
        const pinnedBlock = documentBlocks[blockIndexAtOffset(documentBlocks, pinned.offset)];
        const pinnedElement = pinnedBlock
          ? renderedElementsByStartRef.current.get(pinnedBlock.source_start)
          : undefined;
        if (pinnedBlock && pinnedElement) {
          const renderedOff = sourceOffsetToRenderedOffset(pinnedBlock, pinned.offset);
          const pinnedRect = rectAtRenderedOffset(pinnedElement, renderedOff) ?? pinnedElement.getBoundingClientRect();
          const pinnedLeft = container.scrollLeft + pinnedRect.left - containerRect.left;
          const pinnedPhysicalPage = Math.max(0, Math.floor(pinnedLeft / Math.max(1, pageSlotWidth)));
          const pinnedSpread = Math.floor(pinnedPhysicalPage / effectivePageColumns);
          pinnedInVisibleSpread = pinnedSpread === currentSpread && sourceOffset <= pinned.offset;
        }
      }
      const resolution = resolvePaginatedScrollOffset({
        sampledOffset: sourceOffset,
        currentSpread,
        pinned,
        pinnedInVisibleSpread,
      });
      pinnedSpreadAnchorRef.current = resolution.nextPinned;
      if (resolution.skipReport) return;
      sourceOffset = resolution.offset;
      preservedPinned = resolution.preservedPinned;
    }
    sourceOffset = atEnd && !preservedPinned
      ? sourceEnd
      : Math.min(sourceEnd, Math.max(0, sourceOffset));
    const progress = atEnd && !preservedPinned
      ? 100
      : Math.round((sourceOffset / Math.max(1, sourceEnd)) * 100);
    const location = textLocation(sourceOffset);
    initialLocationRef.current = location;
    requestPreglossAtRef.current?.(sourceOffset);
    requestSentenceGlossAtRef.current?.(sourceOffset);
    requestWeaveAtRef.current?.(sourceOffset);
    const tocIndex = tocIndexAtOffset(document, sourceOffset);
    currentSourceOffsetRef.current = sourceOffset;
    currentTocIndexRef.current = tocIndex;
    maintainTextWindow(sourceOffset, false);
    onProgress(
      Math.min(100, Math.max(0, progress)),
      location,
      tocIndex,
      {
        chapterProgress: chapterProgressAtOffset(document, tocIndex, sourceOffset, sourceEnd),
        page: paginationInfo(),
        pacePosition: computeCurrentPacePosition(document, tocIndex, sourceOffset, sourceEnd),
        visibleText: readViewportText(),
      },
    );
  }, [
    computeCurrentPacePosition,
    document,
    documentBlocks,
    documentBlocksByStart,
    effectivePageColumns,
    isPaginated,
    onProgress,
    paginationInfo,
    maintainTextWindow,
    readViewportText,
    requestPreglossAtRef,
    requestSentenceGlossAtRef,
    settings.margins,
    updateRenderedBlockCache,
  ]);

  const scheduleScrollProgress = useCallback(() => {
    if (scrollFrameRef.current !== null) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = null;
      reportScrollProgress();
    });
  }, [reportScrollProgress]);

  useEffect(() => {
    navigateToLocationRef.current = navigateToLocation;
    navigateByPageRef.current = navigateByPage;
    scheduleScrollProgressRef.current = scheduleScrollProgress;
  }, [navigateByPage, navigateToLocation, scheduleScrollProgress]);

  // After the window changes: scroll what was on screen back onto it, or
  // make the jump or page turn that was waiting for the window.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!document || !container || textWindow.hi < textWindow.lo) return;
    updateRenderedBlockCache();
    const pendingNavigation = pendingNavigationRef.current;
    if (pendingNavigation) {
      pendingNavigationRef.current = null;
      windowAnchorRef.current = null;
      navigateToLocationRef.current?.(pendingNavigation.location, pendingNavigation.flash, "auto");
      scheduleScrollProgressRef.current?.();
      return;
    }
    const anchor = windowAnchorRef.current;
    if (anchor) {
      const element = renderedElementsByStartRef.current.get(anchor.blockStart);
      const rect = element?.isConnected
        ? element.getClientRects()[0] ?? element.getBoundingClientRect()
        : null;
      if (rect && isPaginated) {
        const viewportWidth = Math.max(1, container.clientWidth);
        const pageSlotWidth = viewportWidth / effectivePageColumns;
        const shift = Math.round((rect.left + container.scrollLeft - anchor.left) / pageSlotWidth);
        if (effectivePageColumns === 2 && shift % 2 !== 0 && !anchor.flipped) {
          // The text in front changed by an odd number of pages: one empty
          // column more or less keeps every page on the side it was on.
          anchor.flipped = true;
          changeTextWindow({ ...textWindow, lead: textWindow.lead === 1 ? 0 : 1 });
          return;
        }
        const targetLeft = Math.max(
          0,
          Math.round((anchor.scrollLeft + shift * pageSlotWidth) / viewportWidth) * viewportWidth,
        );
        if (Math.abs(container.scrollLeft - targetLeft) >= 1) container.scrollTo({ left: targetLeft, behavior: "auto" });
        const pinned = pinnedSpreadAnchorRef.current;
        if (pinned) {
          pinnedSpreadAnchorRef.current = {
            ...pinned,
            spread: pinned.spread + Math.round((targetLeft - anchor.scrollLeft) / viewportWidth),
          };
        }
      } else if (rect) {
        const targetTop = anchor.scrollTop + (rect.top + container.scrollTop - anchor.top);
        if (Math.abs(container.scrollTop - targetTop) >= 0.5) container.scrollTop = targetTop;
      }
      windowAnchorRef.current = null;
    }
    const turn = pendingTurnRef.current;
    if (turn !== null) {
      pendingTurnRef.current = null;
      navigateByPageRef.current?.(turn);
    }
  }, [changeTextWindow, document, effectivePageColumns, isPaginated, textWindow, updateRenderedBlockCache]);

  // Two-page spreads are the only layout the extra lead column is for.
  useEffect(() => {
    if (effectivePageColumns === 2 && isPaginated) return;
    const current = textWindowRef.current;
    if (current.lead !== 0) changeTextWindow({ ...current, lead: 0 });
  }, [changeTextWindow, effectivePageColumns, isPaginated]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const handleScroll = () => {
      scheduleScrollProgress();
      if (windowSettleTimerRef.current !== null) window.clearTimeout(windowSettleTimerRef.current);
      windowSettleTimerRef.current = window.setTimeout(() => {
        windowSettleTimerRef.current = null;
        if (progressReadyRef.current) maintainTextWindow(currentSourceOffsetRef.current, true);
      }, 200);
      if (!isPaginated) return;
      if (paginationSettleTimerRef.current !== null) {
        window.clearTimeout(paginationSettleTimerRef.current);
      }
      paginationSettleTimerRef.current = window.setTimeout(() => {
        paginationSettleTimerRef.current = null;
        fitTailColumn();
        const spread = Math.round(container.scrollLeft / Math.max(1, container.clientWidth));
        scrollToSpread(spread);
      }, 140);
    };
    container.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", handleScroll);
      if (scrollFrameRef.current !== null) {
        cancelAnimationFrame(scrollFrameRef.current);
        scrollFrameRef.current = null;
      }
      if (paginationSettleTimerRef.current !== null) {
        window.clearTimeout(paginationSettleTimerRef.current);
        paginationSettleTimerRef.current = null;
      }
      if (windowSettleTimerRef.current !== null) {
        window.clearTimeout(windowSettleTimerRef.current);
        windowSettleTimerRef.current = null;
      }
    };
  }, [fitTailColumn, isPaginated, maintainTextWindow, scheduleScrollProgress, scrollToSpread]);

  const interactionFromRange = useCallback((
    range: Range,
    trigger: ReaderInteraction["trigger"],
  ): ReaderInteraction | null => {
      const text = visibleTextOfRange(range);
      const normalizedText = normalizeInteractionText(text);
      if (!text || !normalizedText) return null;
      const startBlock = blockFromNode(range.startContainer);
      const endBlock = blockFromNode(range.endContainer);
      if (!startBlock || !endBlock) return null;
      const startRange = blockRange(startBlock);
      const endRange = blockRange(endBlock);
      if (!startRange || !endRange) return null;
      const startCandidate = documentBlocksByStart.get(startRange.start);
      const startBlockData = startCandidate?.source_end === startRange.end ? startCandidate : undefined;
      const endCandidate = documentBlocksByStart.get(endRange.start);
      const endBlockData = startBlock === endBlock
        ? startBlockData
        : endCandidate?.source_end === endRange.end ? endCandidate : undefined;
      if (!startBlockData || !endBlockData) return null;
      const start = renderedOffsetToSourceOffset(
        startBlockData,
        textOffsetInBlock(startBlock, range.startContainer, range.startOffset, "start"),
        "start",
      );
      const end = renderedOffsetToSourceOffset(
        endBlockData,
        textOffsetInBlock(endBlock, range.endContainer, range.endOffset, "end"),
        "end",
      );
      const locale = rangeLocale(range, window.document.documentElement.lang || undefined);
      const context = contextForRange(range, visibleTextOfNode(startBlock) || text);
      return {
        trigger,
        kind: trigger === "word-menu"
          ? "word"
          : classifySelection(text, locale),
        text,
        normalizedText,
        context,
        sentenceContext: sentenceContextForRange(range, context, locale),
        location: textLocation(start, end),
        anchorRect: viewportRectForRange(range),
        source: "text",
        format: "text",
        locale,
        ...weaveContextOfRange(range),
      };
  }, [documentBlocksByStart]);

  const cancelSelectionMenu = useCallback(() => {
    if (selectionMenuTimerRef.current !== null) {
      window.clearTimeout(selectionMenuTimerRef.current);
      selectionMenuTimerRef.current = null;
    }
  }, []);

  const [mobileTap] = useState(() => createMobileTapGestureController());
  useEffect(() => () => {
    mobileTap.reset();
  }, [mobileTap]);

  // Strict Overlay-Dismiss Shield (capture phase): runs before `<mark>`
  // highlight clicks, links, and `handleTextClick` so tapping anywhere on the
  // page while chrome or any card/popover/sheet is open ONLY dismisses it.
  const handleTextClickCapture = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < forceClickSuppressedUntilRef.current) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const chromeIsOpen = Boolean(chromeOpenRef?.current);
    const overlayRefOpen = Boolean(transientOverlayOpenRef?.current);
    const outcome = mobileTap.handleActiveShield({
      x: event.clientX,
      y: event.clientY,
      now: performance.now(),
      chromeOpen: chromeIsOpen,
      transientOverlayOpen: overlayRefOpen || Boolean(onDismissOverlay),
      onTapZone: (zone) => onTapZone?.(zone),
      onDismissOverlay: () => {
        if (onDismissOverlay) return onDismissOverlay();
        return overlayRefOpen;
      },
    });
    if (outcome) {
      cancelSelectionMenu();
      event.preventDefault();
      event.stopPropagation();
    }
  }, [cancelSelectionMenu, chromeOpenRef, mobileTap, onDismissOverlay, onTapZone, transientOverlayOpenRef]);

  const handleTextClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() < forceClickSuppressedUntilRef.current) return;
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (isInteractiveReaderTarget(event.target) || (event.target as Element | null)?.closest?.("mark")) {
      mobileTap.cancelPendingWordLookup();
      return;
    }
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;

    const resolveAidLookupAction = (): (() => void) | null => {
      // The container holds pointer capture during a press, and Chromium (the
      // Windows webview) then aims the click at the container rather than at
      // the word, so look at what is under the pointer as well.
      const pointed = window.document.elementFromPoint(event.clientX, event.clientY);
      const tapped = (selector: string) => (event.target as Element | null)?.closest?.(selector)
        ?? (pointed && containerRef.current?.contains(pointed) ? pointed.closest(selector) : null);
      const sentenceTarget = tapped(`[${SENTENCE_GLOSS_ATTRIBUTE}]`);
      const sentenceData = sentenceTarget?.getAttribute(SENTENCE_GLOSS_ATTRIBUTE);
      if (sentenceTarget && sentenceData && onSentenceGlossTap) {
        const { sentence } = JSON.parse(sentenceData) as SentenceGlossCardItem;
        const range = sentenceRangeAfter(sentenceTarget, sentence);
        const interaction = range ? interactionFromRange(range, "selection-menu") : null;
        if (interaction) {
          const anchoredInteraction = {
            ...interaction,
            anchorRect: serializableRect(sentenceTarget.getBoundingClientRect()),
          };
          return () => {
            doubleClickSelectionRef.current = null;
            onSentenceGlossTap(anchoredInteraction, sentenceData);
          };
        }
      }
      const weaveTarget = tapped(`[${WEAVE_DATA_ATTRIBUTE}]`);
      const weaveData = weaveTarget?.getAttribute(WEAVE_DATA_ATTRIBUTE);
      const weaveEnglish = weaveTarget?.querySelector(`[${WEAVE_EN_ATTRIBUTE}]`);
      if (weaveTarget && weaveData && weaveEnglish && onWeaveTap) {
        const tappedWordRange = wordRangeAtPoint(window.document, event.clientX, event.clientY, "en");
        const resolved = resolveWeaveTap(window.document, weaveTarget, weaveEnglish, tappedWordRange);
        const interaction = interactionFromRange(
          resolved.range,
          resolved.wholeSentence ? "selection-menu" : "word-menu",
        );
        if (interaction) {
          const sentenceInteraction = resolved.sentenceRange
            ? (resolved.wholeSentence
              ? interaction
              : interactionFromRange(resolved.sentenceRange, "selection-menu") ?? undefined)
            : undefined;
          return () => {
            doubleClickSelectionRef.current = null;
            onWeaveTap(interaction, weaveData, {
              tappedWord: resolved.tappedWord,
              sentenceInteraction,
              wholeSentence: resolved.wholeSentence,
            });
          };
        }
      }
      const preglossTarget = tapped("[data-pregloss]");
      const preglossData = preglossTarget?.getAttribute("data-pregloss");
      if (preglossTarget && preglossData && onPreglossTap) {
        const range = window.document.createRange();
        range.selectNodeContents(preglossTarget);
        const interaction = interactionFromRange(range, "word-menu");
        if (interaction) {
          const saved = preglossTarget.getAttribute("data-passive-vocab-kind") === "saved";
          const tappedWord = wordRangeAtPoint(window.document, event.clientX, event.clientY)?.toString() || undefined;
          return () => {
            doubleClickSelectionRef.current = null;
            onPreglossTap(interaction, preglossData, { saved, tappedWord });
          };
        }
      }
      return null;
    };

    // Mobile touch reader (portrait AND phone landscape via top-level host
    // window dimensions): mirrors EPUB's `1A` state machine identically.
    if ((isMobileTouchReaderNow() || nativeReaderChrome) && onTapZone) {
      const box = containerRef.current?.getBoundingClientRect() ?? { left: 0, width: 0 };
      const oneHand = oneHandModeRef?.current ?? false;
      const zone = classifyReaderTapInBox(event.clientX, box, oneHand);
      const edgeZone = classifyEdgePageTurnZone(event.clientX, box, oneHand);

      let lookupAction: (() => void) | null = null;
      const aidAction = resolveAidLookupAction();
      if (aidAction) {
        lookupAction = aidAction;
      } else {
        const wordRange = wordRangeAtPoint(window.document, event.clientX, event.clientY);
        if (wordRange && containerRef.current?.contains(wordRange.startContainer)) {
          const wordInteraction = interactionFromRange(wordRange, "word-menu");
          if (wordInteraction?.normalizedText) {
            lookupAction = () => {
              doubleClickSelectionRef.current = null;
              onInteraction(wordInteraction);
            };
          }
        }
      }

      mobileTap.handleContentTap({
        x: event.clientX,
        y: event.clientY,
        now: performance.now(),
        zone,
        edgeZone,
        hasWordTarget: Boolean(lookupAction),
        onTapZone,
        onWordLookup: () => {
          lookupAction?.();
        },
        canFireDeferredLookup: () => !chromeOpenRef?.current && !transientOverlayOpenRef?.current,
      });
      return;
    }

    const aidAction = resolveAidLookupAction();
    if (aidAction) {
      aidAction();
      return;
    }
    const selectionRange = rangeFromSelectionSnapshotAtPoint(
      doubleClickSelectionRef.current,
      event.clientX,
      event.clientY,
    );
    const range = selectionRange ?? wordRangeAtPoint(window.document, event.clientX, event.clientY);
    if (!range || !containerRef.current?.contains(range.startContainer)) {
      // A click on blank space is a dismissal, not a near-miss on a word.
      doubleClickSelectionRef.current = null;
      window.getSelection()?.removeAllRanges();
      return;
    }
    replaceDocumentSelection(window.document, range);
    doubleClickSelectionRef.current = snapshotSelectionRange(range);
    const interaction = interactionFromRange(
      range,
      selectionRange ? "selection-menu" : "word-menu",
    );
    if (!interaction?.normalizedText) return;
    // Immediate, not deferred behind the double-click grace — the tap is the
    // lookup gesture and the card must answer it; a double-click that follows
    // repaints the card mid-flight, the accepted cost of a first click that
    // never waits. Mirrors the foliate reader.
    onInteraction(interaction);
  }, [chromeOpenRef, interactionFromRange, mobileTap, nativeReaderChrome, onInteraction, onPreglossTap, onSentenceGlossTap, onWeaveTap, oneHandModeRef, onTapZone, transientOverlayOpenRef]);

  const handleTextDoubleClick = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    cancelSelectionMenu();
    // On mobile touch readers, center double-tap toggles the chrome menu in
    // the click handler — dblclick must never reopen a word card on top.
    if (isMobileTouchReaderNow() || nativeReaderChrome) return;
    if (event.button !== 0 || isInteractiveReaderTarget(event.target)) return;
    // Quick lookup always targets the word under the cursor; sentences and
    // phrases go through the selection menu. See useReaderInteractions.
    const range = wordRangeAtPoint(window.document, event.clientX, event.clientY);
    if (!range || !containerRef.current?.contains(range.startContainer)) return;
    const interaction = interactionFromRange(range, "word-quick-lookup");
    if (!interaction?.normalizedText) return;
    if (!doubleClickQuickLookup) {
      if (onReaderBinding?.("mouse:double", interaction)) event.preventDefault();
      return;
    }
    event.preventDefault();
    replaceDocumentSelection(window.document, range);
    doubleClickSelectionRef.current = snapshotSelectionRange(range);
    onInteraction(interaction);
  }, [cancelSelectionMenu, doubleClickQuickLookup, interactionFromRange, nativeReaderChrome, onInteraction, onReaderBinding]);

  useEffect(() => {
    if (!onReaderBinding) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.target as Element | null)?.closest?.("input,textarea,select,[contenteditable='true']")) return;
      const trigger = bindingFromKeyboardEvent(event);
      if (!trigger) return;
      const range = selectedRange(window.document);
      const interaction = range && containerRef.current?.contains(range.commonAncestorContainer)
        ? interactionFromRange(range, "selection-menu")
        : null;
      if (!onReaderBinding(trigger, interaction)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [interactionFromRange, onReaderBinding]);

  const scheduleSelectionMenu = useCallback((delay = 150, includeWord = false) => {
    cancelSelectionMenu();
    selectionMenuTimerRef.current = window.setTimeout(() => {
      selectionMenuTimerRef.current = null;
      const range = selectedRange(window.document);
      if (!range || !containerRef.current?.contains(range.commonAncestorContainer)) return;
      const interaction = interactionFromRange(range, "selection-menu");
      if (interaction && (includeWord || interaction.kind !== "word")) onInteraction(interaction);
    }, delay);
  }, [cancelSelectionMenu, interactionFromRange, onInteraction]);

  const handleTextContextMenu = useCallback((event: React.MouseEvent<HTMLDivElement>) => {
    cancelSelectionMenu();
    const range = selectedRange(window.document);
    if (!range || !containerRef.current?.contains(range.commonAncestorContainer)) return;
    const interaction = interactionFromRange(range, "selection-menu");
    if (!interaction) return;
    event.preventDefault();
    onInteraction(interaction);
  }, [cancelSelectionMenu, interactionFromRange, onInteraction]);

  useEffect(() => {
    const handleSelectionChange = () => {
      if (
        activePointerIdRef.current === null
        && Date.now() >= selectionNormalizationUntilRef.current
      ) {
        const range = selectedRange(window.document);
        doubleClickSelectionRef.current = range
          && containerRef.current?.contains(range.commonAncestorContainer)
          ? snapshotSelectionRange(range)
          : null;
        // A touch long-press hands the gesture to the OS selection UI and never
        // reaches our pointer handlers — this `selectionchange` firing is the
        // only signal a single-word selection happened at all. On a mouse the
        // default still drops word-kind selections, because a plain click
        // already opens the learning card for a word and a lone left click
        // collapsing to a word range should not also pop the menu underneath it.
        scheduleSelectionMenu(150, isCoarsePointer());
      }
    };
    window.document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      window.document.removeEventListener("selectionchange", handleSelectionChange);
      cancelSelectionMenu();
    };
  }, [cancelSelectionMenu, scheduleSelectionMenu]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const preserveSystemForceClick = () => {
      forceClickSuppressedUntilRef.current = Date.now() + 600;
      cancelSelectionMenu();
    };
    container.addEventListener("webkitmouseforcedown", preserveSystemForceClick);
    return () => {
      container.removeEventListener("webkitmouseforcedown", preserveSystemForceClick);
    };
  }, [cancelSelectionMenu]);

  const finalizePointerSelection = useCallback((pointerId?: number, openMenu = true) => {
    const activePointerId = activePointerIdRef.current;
    if (activePointerId === null || (pointerId !== undefined && pointerId !== activePointerId)) return;
    activePointerIdRef.current = null;
    const captureTarget = pointerCaptureTargetRef.current;
    pointerCaptureTargetRef.current = null;
    try {
      if (captureTarget?.hasPointerCapture(activePointerId)) {
        captureTarget.releasePointerCapture(activePointerId);
      }
    } catch {
      // Pointer capture is best-effort and may already be released by WebKit.
    }
    if (!openMenu || Date.now() < forceClickSuppressedUntilRef.current) {
      cancelSelectionMenu();
      return;
    }
    const range = selectedRange(window.document);
    const expanded = range && containerRef.current?.contains(range.commonAncestorContainer)
      ? expandRangeToWordBoundaries(range, window.document.documentElement.lang || undefined)
      : null;
    if (expanded) {
      mobileTap.reset();
      selectionNormalizationUntilRef.current = Date.now() + 80;
      replaceDocumentSelection(window.document, expanded);
      doubleClickSelectionRef.current = snapshotSelectionRange(expanded);
      scheduleSelectionMenu(30, true);
    } else cancelSelectionMenu();
  }, [cancelSelectionMenu, mobileTap, scheduleSelectionMenu]);

  const handleSelectionPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    activePointerIdRef.current = event.pointerId;
    pointerCaptureTargetRef.current = event.currentTarget;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Some WebKit reader surfaces reject capture; window listeners are the fallback.
    }
    cancelSelectionMenu();
  }, [cancelSelectionMenu]);

  const handleSelectionPointerUp = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId);
  }, [finalizePointerSelection]);

  const handleSelectionPointerCancel = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId, false);
  }, [finalizePointerSelection]);

  const handleLostPointerCapture = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    finalizePointerSelection(event.pointerId);
  }, [finalizePointerSelection]);

  useEffect(() => {
    const handlePointerUp = (event: PointerEvent) => finalizePointerSelection(event.pointerId);
    const handlePointerCancel = (event: PointerEvent) => finalizePointerSelection(event.pointerId, false);
    const handleWindowBlur = () => finalizePointerSelection(undefined, false);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("blur", handleWindowBlur);
    return () => {
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("blur", handleWindowBlur);
      activePointerIdRef.current = null;
      pointerCaptureTargetRef.current = null;
    };
  }, [finalizePointerSelection]);

  // Same measure rules as the EPUB reader: the column never runs wider than
  // MEASURE_EM_CAP ems, and on a viewport too narrow for a comfortable line the
  // rendered size shrinks. Render-time only — `settings` keeps the user's number.
  const measure = useMemo(
    () => getTextReaderMeasure(measureSettings, containerWidth, effectivePageColumns),
    [containerWidth, effectivePageColumns, measureSettings],
  );

  const typography = useMemo(() => ({
    // A background picture shows through from the reader shell behind this.
    backgroundColor: settings.background ? "transparent" : getThemeStyles(settings.theme, settings.customTheme).body,
    color: getThemeStyles(settings.theme, settings.customTheme).text,
    fontFamily: getFontFamily(settings.font, settings.cjkFont),
    fontSize: `${measure.fontSize}px`,
    // 容器上的行距按西文解析——标题、分隔线这些非正文块用它。正文段落在下面
    // 按自己那一段是中文还是西文各自覆盖，因为「自动」行距是按脚本分的。
    lineHeight: resolveLineSpacing(settings.lineSpacing, false),
    letterSpacing: settings.charSpacing === 0 ? undefined : `${settings.charSpacing * 0.01}em`,
    wordSpacing: settings.wordSpacing === 0 ? undefined : `${settings.wordSpacing * 0.01}em`,
    // The window keeps what is on screen in place itself when text in front
    // of it is added or dropped; the browser's own scroll anchoring would
    // move it a second time.
    overflowAnchor: "none" as const,
  }), [measure.fontSize, settings]);

  const renderedDocument = useMemo(() => {
    if (!document || textWindow.hi < textWindow.lo) return null;
    const out: ReactNode[] = [];
    // Paginated, a window that starts inside the book starts with an empty
    // column, and `lead` can add one more, which keeps a two-page spread's
    // pages on their sides (see `TextBookWindow.lead`). Neither is ever on
    // screen: the window always reaches further back than the page being
    // read. A spacer is 1px tall because WebKit ignores a forced break after
    // nothing at all.
    const spacers = isPaginated ? (textWindow.lo > 0 ? 1 : 0) + textWindow.lead : 0;
    for (let index = 0; index < spacers; index += 1) {
      out.push(<div key={`lead:${index}`} aria-hidden="true" data-text-window-lead="" style={{ height: 1, breakAfter: "column" }} />);
    }
    // Mid-book, WebKit truncates the top margin of a block its own forced
    // break moved to a new column; after a spacer's break it keeps it. The
    // window's first block, when the window starts inside the book, gets the
    // truncated margin outright, so it lays out exactly as it does mid-book.
    const windowStartsInsideBook = isPaginated && textWindow.lo > 0;
    for (let segmentIndex = textWindow.lo; segmentIndex <= textWindow.hi; segmentIndex += 1) {
      const segment = segments[segmentIndex];
      if (!segment) break;
      const blocks = documentBlocks.slice(segment.firstBlock, segment.endBlock);
      out.push(
        <section
          key={segment.start}
          data-text-segment={segmentIndex}
          style={isPaginated
            ? { paddingLeft: "var(--text-column-padding)", paddingRight: "var(--text-column-padding)" }
            : undefined}
        >
          {blocks.map((block, blockIndex) => {
            const startsSoftSegment = blockIndex === 0 && !segment.hard;
            const isFlashing = flashOffset !== null
              && block.source_start <= flashOffset
              && block.source_end >= flashOffset;
            const className = `${isFlashing ? "outline outline-2 outline-purple-400 outline-offset-4" : ""} transition-colors`;
            const content = renderHighlightedBlock(
              block,
              highlights,
              onHighlightClick,
              markerStyle,
              readerFontFamily,
              automaticWordSet,
              automaticExceptionSet,
              visibleLookupOccurrenceMarks,
              preglossByBlock.get(block.source_start),
              hiddenPregloss,
              sentenceGlossByBlock.get(block.source_start),
              weavePlan.byBlock.get(block.source_start),
              activeSearchRange,
            );
            // Weave on: Chinese lines get the same uniform height, for the
            // one-time hint above a swapped word.
            const uniformLines = preglossEnabled || (weaveEnabled && isCjkText(block.text));
            const attributes = {
              "data-text-source-start": block.source_start,
              "data-text-source-end": block.source_end,
            };
            if (block.kind === "heading") {
              const startsChapterPage = isPaginated
                && (startsSoftSegment || (block.starts_page === true
                  && block.source_start !== firstDocumentBlockStart));
              // With pregloss on every line is raised to fit a gloss above it,
              // headings included, as the EPUB reader's uniform rule does.
              // Only `break-before: column`: the legacy `page-break-before`
              // alias would overwrite it with `page`, which WebKit ignores
              // inside columns — chapters then ran on mid-page, and the window
              // relies on them starting a column (text-book-window.ts).
              const headingStyle = {
                ...(startsChapterPage
                  ? { breakBefore: "column" } as React.CSSProperties
                  : undefined),
                ...(uniformLines ? { lineHeight: uniformGlossLineHeight(1.375) } : undefined),
                ...(windowStartsInsideBook && segmentIndex === textWindow.lo && blockIndex === 0
                  ? { marginTop: 0 }
                  : undefined),
              };
              return block.depth === 0 ? (
                <h2 key={block.source_start} {...attributes} style={headingStyle} className={`mb-8 mt-14 text-[1.35em] font-semibold leading-snug ${className}`}>
                  {content}
                </h2>
              ) : (
                <h3 key={block.source_start} {...attributes} style={headingStyle} className={`mb-6 mt-10 text-[1.15em] font-semibold leading-snug ${className}`}>
                  {content}
                </h3>
              );
            }
            const isCjkParagraph = isCjkText(block.text);
            const paragraphStyle = {
              ...getTextBookParagraphStyle(paragraphSettings, {
                isCjk: isCjkParagraph,
                noIndent: unindentedStarts.has(block.source_start),
              }),
              // A long chapter's cut into segments starts a new column, the
              // way a chapter heading does (text-book-window.ts).
              ...(isPaginated && startsSoftSegment
                ? { breakBefore: "column" } as React.CSSProperties
                : undefined),
            ...(windowStartsInsideBook && segmentIndex === textWindow.lo && blockIndex === 0
              ? { marginTop: 0 }
              : undefined),
              // Pregloss on: one line height for every line, whether or not it
              // carries a gloss yet — glosses arrive a window at a time, and an
              // uneven page would jump as they do.
              lineHeight: uniformLines
                ? uniformGlossLineHeight(resolveLineSpacing(settings.lineSpacing, isCjkParagraph))
                : resolveLineSpacing(settings.lineSpacing, isCjkParagraph),
            };
            return (
              <p key={block.source_start} {...attributes} style={paragraphStyle} className={`mb-5 whitespace-pre-wrap ${className}`}>
                {content}
              </p>
            );
          })}
        </section>,
      );
    }
    if (isPaginated && textWindow.hi === segments.length - 1) {
      out.push(<div key="tail" ref={tailColumnRef} aria-hidden="true" data-text-window-tail="" style={{ height: 0, breakBefore: "auto" }} />);
    }
    return out;
  }, [
    activeSearchRange,
    automaticExceptionSet,
    automaticWordSet,
    document,
    documentBlocks,
    firstDocumentBlockStart,
    flashOffset,
    hiddenPregloss,
    highlights,
    isPaginated,
    markerStyle,
    onHighlightClick,
    preglossByBlock,
    preglossEnabled,
    readerFontFamily,
    paragraphSettings,
    segments,
    sentenceGlossByBlock,
    settings.lineSpacing,
    textWindow,
    unindentedStarts,
    visibleLookupOccurrenceMarks,
    weaveEnabled,
    weavePlan,
  ]);

  // The per-screen cap and the nudge that keeps two glosses on one line off
  // each other both need the laid-out page, so they run after render. With
  // the uniform line height a gloss changes no line's height, so hiding one
  // over the cap does not move the others and this settles in one pass.
  const layoutPregloss = useCallback(() => {
    const container = containerRef.current;
    const article = articleRef.current;
    if (!container || !article) return;
    const nodes = Array.from(article.querySelectorAll<HTMLElement>("[data-pregloss-key]"))
      .filter((node) => !node.closest(`[${WEAVE_DATA_ATTRIBUTE}],[${WEAVE_EN_ATTRIBUTE}]`));
    if (nodes.length === 0) {
      setHiddenPregloss((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    const entries = new Map<string, BlockPregloss>();
    preglossByBlock.forEach((list) => list.forEach((entry) => entries.set(preglossKey(entry), entry)));
    const articleRect = article.getBoundingClientRect();
    const screenSize = isPaginated
      ? Math.max(1, container.clientWidth / effectivePageColumns)
      : Math.max(1, container.clientHeight);
    const measured = nodes.flatMap((node) => {
      const key = node.dataset.preglossKey ?? "";
      const entry = entries.get(key);
      const rect = node.getClientRects()[0];
      if (!entry || !rect) return [];
      const offset = isPaginated ? rect.left - articleRect.left : rect.top - articleRect.top;
      return [{ key, item: entry.item, screen: Math.floor(Math.max(0, offset) / screenSize) }];
    });
    const kept = new Set(capPreglossPerScreen(measured).map((entry) => entry.key));
    const hidden = measured.filter((entry) => !kept.has(entry.key)).map((entry) => entry.key);
    setHiddenPregloss((current) => (
      current.size === hidden.length && hidden.every((key) => current.has(key)) ? current : new Set(hidden)
    ));
    // React keeps the element across renders, so last pass's nudge is
    // cleared before measuring again.
    const rubies = Array.from(article.querySelectorAll<HTMLElement>("ruby[data-pregloss-key]"));
    rubies.forEach((ruby) => ruby.style.removeProperty("--lantern-passive-vocab-shift"));
    if (isPaginated) reserveColumnTopGlosses(rubies, { container: article });
    else rubies.forEach((ruby) => ruby.removeAttribute(PASSIVE_VOCAB_COL_TOP_ATTRIBUTE));
    spreadGlosses(rubies);
  }, [effectivePageColumns, isPaginated, preglossByBlock]);

  useLayoutEffect(() => {
    if (!hasPregloss) {
      setHiddenPregloss((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    layoutPregloss();
  }, [hasPregloss, layoutPregloss, renderedDocument]);

  useEffect(() => {
    const container = containerRef.current;
    if (!hasPregloss || !container) return;
    let frame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = null;
        layoutPregloss();
      });
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [hasPregloss, layoutPregloss]);

  useLayoutEffect(() => {
    if (!hasWeave) return;
    const article = articleRef.current;
    if (!article) return;
    const wrappers = Array.from(article.querySelectorAll<HTMLElement>("[data-weave-gloss]"));
    if (wrappers.length === 0) return;
    const shifts: Array<{ wrapper: HTMLElement; shift: number }> = [];
    for (const wrapper of wrappers) {
      const en = wrapper.querySelector<HTMLElement>(`[${WEAVE_EN_ATTRIBUTE}]`) ?? wrapper;
      const rect = en.getBoundingClientRect();
      if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
      const glossWidth = parseFloat(window.getComputedStyle(wrapper, "::after").width);
      if (!Number.isFinite(glossWidth) || glossWidth <= 0) continue;
      const block = wrapper.closest<HTMLElement>("[data-text-source-start]") ?? article;
      const midX = (rect.left + rect.right) / 2;
      const midY = (rect.top + rect.bottom) / 2;
      const containing = Array.from(block.getClientRects()).find((box) => (
        box.left <= midX && midX <= box.right && box.top <= midY && midY <= box.bottom
      )) ?? block.getBoundingClientRect();
      const shift = clampWeaveGlossShift(rect.left, rect.right, glossWidth, containing.left, containing.right);
      shifts.push({ wrapper, shift });
    }
    for (const { wrapper, shift } of shifts) {
      const value = Math.abs(shift) >= 0.5 ? `${Math.round(shift)}px` : "";
      if (value) wrapper.style.setProperty("--lantern-weave-gloss-shift", value);
      else wrapper.style.removeProperty("--lantern-weave-gloss-shift");
    }
  }, [effectivePageColumns, hasWeave, renderedDocument]);

  return (
    <div
      ref={containerRef}
      data-reader-theme={settings.theme}
      className={`text-book-reader h-full overscroll-contain ${isPaginated
        ? "overflow-x-auto overflow-y-hidden [&::-webkit-scrollbar]:hidden"
        : "overflow-y-auto overflow-x-hidden [scrollbar-gutter:stable]"}`}
      style={typography}
      onClickCapture={handleTextClickCapture}
      onClick={handleTextClick}
      onDoubleClick={handleTextDoubleClick}
      onMouseDownCapture={() => {
        const range = selectedRange(window.document);
        if (range) doubleClickSelectionRef.current = snapshotSelectionRange(range);
      }}
      onContextMenu={handleTextContextMenu}
      onPointerDown={handleSelectionPointerDown}
      onPointerUp={handleSelectionPointerUp}
      onPointerCancel={handleSelectionPointerCancel}
      onLostPointerCapture={handleLostPointerCapture}
    >
      {document && (
        <article
          ref={articleRef}
          className={`w-full py-12 ${isPaginated ? "h-full" : "min-h-full"}`}
          style={{
            paddingLeft: isPaginated ? 0 : `${measure.padding}px`,
            paddingRight: isPaginated ? 0 : `${measure.padding}px`,
            columnCount: isPaginated ? effectivePageColumns : undefined,
            columnGap: isPaginated ? "0px" : undefined,
            columnFill: isPaginated ? "auto" : undefined,
            ...(isPaginated ? { "--text-column-padding": `${measure.padding}px` } : undefined),
          } as React.CSSProperties}
        >
          {hasPregloss && (
            // The shared ruby rules, plus the uniform line height's one change
            // to them: the line already has room, so the word reserves none.
            <style data-text-book-pregloss="">
              {`${passiveVocabRubyCss()}
              .text-book-reader ruby[data-passive-vocab-root]:not([${PASSIVE_VOCAB_COL_TOP_ATTRIBUTE}]) { margin-top: 0; }`}
            </style>
          )}
          {hasSentenceGloss && (
            <style data-text-book-sentence-gloss="">{sentenceGlossCss()}</style>
          )}
          {hasWeave && <style data-text-book-weave="">{weaveCss()}</style>}
          {renderedDocument}
        </article>
      )}
    </div>
  );
});

export default memo(TextBookReader);
