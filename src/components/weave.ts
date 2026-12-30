/**
 * Chinese-book weave (中英参杂, step two): a few Chinese words in a section are
 * replaced in place by English.
 *
 * The backend (`weave_visible`) returns, per section, the words that may be
 * swapped, each with the exact Chinese it replaces. Like pregloss there is no
 * CFI: a word is found by its quote, and an occurrence is "the n-th time this
 * quote appears in the section's text". This module decides which occurrences
 * to swap (density, per-sentence and per-clause caps) and where the one-time
 * Chinese hint goes, then draws them.
 *
 * Drawing keeps the book's own text in a dual-track wrapper: the original
 * Chinese stays in a zero-size `[data-weave-hidden][data-cfi-transparent]`
 * anchor, while a sibling `[data-weave-en][data-cfi-ignore]` carries the real
 * English text node, so CFIs and ordinals still match the original Chinese
 * while the English behaves like real text.
 */

import {
  PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE,
  PASSIVE_VOCAB_ROOT_ATTRIBUTE,
  PASSIVE_VOCAB_STYLE_ATTRIBUTE,
  RUBY_GLOSS_LINE_HEIGHT,
  RUBY_GLOSS_MIN_PX,
  RUBY_GLOSS_SCALE,
} from "./passive-vocab.ts";
import { type PreglossTextBlock, type TextIndex } from "./pregloss.ts";
import { CEFR_LEVELS, type CefrLevel } from "./settings/cefr.ts";
import type { ReaderInteraction } from "./reader-interaction.ts";

export interface VisibleWeave {
  /** Lowest eligible approach. One cache read serves all three. */
  minMode?: WeaveMode;
  /** The exact Chinese text as it appears in the section. */
  quote: string;
  /** What is drawn instead. */
  english: string;
  /** English dictionary form, lowercase. */
  lemma: string;
  level: string;
  /** 0 = vocabulary-book word, 1–3 new words, 4 known word, 5 sentence; lower goes first. */
  priority: number;
  /** 1 easy to guess from context … 3 hard. */
  guess: number;
  /** In the vocabulary book: never draw the Chinese hint. */
  inVocab: boolean;
  /** This section holds the hint: at this occurrence of `quote` (0-based). */
  glossOrdinal: number | null;
  /** No hint anywhere yet: the first occurrence swapped here gets it. */
  needsAnchor: boolean;
  /** A word a little above the reader (prompt v2); older backends leave it out. */
  isNew?: boolean;
  /** A whole sentence: `quote` is the Chinese sentence, `english` its translation. */
  sentence?: boolean;
  chunkCharStart?: number | null;
}

/** 「新词中文提示」: where a new word's small Chinese hint goes. */
export type WeaveHint = "first" | "chapter" | "never";
/** 「学法」 controls word eligibility in weave_select and local placement here. */
export type WeaveMode = "consolidate" | "mixed" | "stretch";

export interface WeaveStyle {
  /** 「整句换成英文」. */
  sentences: boolean;
  hint: WeaveHint;
}

export const DEFAULT_WEAVE_STYLE: WeaveStyle = { sentences: true, hint: "first" };
export const DEFAULT_WEAVE_MODE: WeaveMode = "mixed";

export function parseWeaveMode(value: string | undefined): WeaveMode {
  return value === "consolidate" || value === "stretch" ? value : DEFAULT_WEAVE_MODE;
}

export function parseWeaveStyle(sentences: string | undefined, hint: string | undefined): WeaveStyle {
  return {
    sentences: sentences !== "false",
    hint: hint === "chapter" || hint === "never" ? hint : "first",
  };
}

/** One swapped occurrence, in flat-text offsets. */
export interface WeavePlacement {
  item: VisibleWeave;
  /** Which occurrence of `item.quote` in the text (0-based). */
  ordinal: number;
  start: number;
  end: number;
  /** Draw the Chinese above the English here. */
  gloss: boolean;
  /**
   * Which sides get a thin space: only where the English meets a Han
   * character. Next to punctuation, a space, or a line's edge it would read
   * as a stray gap ("门口， hesitate").
   */
  padStart: boolean;
  padEnd: boolean;
}

/** "This word's hint lives at the ordinal-th occurrence of its quote here." */
export interface WeaveAnchor {
  lemma: string;
  quote: string;
  ordinal: number;
}

export interface WeavePlan {
  placements: WeavePlacement[];
  /** Hints placed here for the first time, for `weave_claim_anchors`. */
  anchors: WeaveAnchor[];
}

/** Fired when weave feedback changes what should be drawn. */
export const WEAVE_CHANGED_EVENT = "weave-changed";

/** Attribute on a weave wrapper carrying what its card shows. */
export const WEAVE_DATA_ATTRIBUTE = "data-weave";
/** Attribute on the dual-track visible English span. */
export const WEAVE_EN_ATTRIBUTE = "data-weave-en";
/** Attribute on the zero-size Chinese CFI anchor span. */
export const WEAVE_HIDDEN_ATTRIBUTE = "data-weave-hidden";
/** Attribute telling `epubcfi.js` to reject this subtree completely. */
export const WEAVE_CFI_IGNORE_ATTRIBUTE = "data-cfi-ignore";
const WEAVE_TEXT_ATTRIBUTE = "data-weave-text";
const WEAVE_GLOSS_ATTRIBUTE = "data-weave-gloss";
/** `start`, `end` or `both`: where the English needs a thin gap from Hanzi. */
const WEAVE_PAD_ATTRIBUTE = "data-weave-pad";
/** On a whole swapped sentence: its English may wrap. */
export const WEAVE_SENTENCE_ATTRIBUTE = "data-weave-sentence";
/** On multi-word English phrases that may wrap at spaces. */
const WEAVE_WRAP_ATTRIBUTE = "data-weave-wrap";
/** On English ending in half-width sentence punctuation followed by Hanzi. */
const WEAVE_PUNCT_END_ATTRIBUTE = "data-weave-punct-end";
const HAN_CHAR = /\p{Script=Han}/u;
const HALFWIDTH_SENTENCE_END = /[.!?]["'”’)\]]*$/;

const WEAVE_INDEX_EXCLUDED_SELECTOR = [
  "[data-passive-vocab-margin-rail]",
  "[data-passive-vocab-popover]",
  "[data-lantern-chapter-end]",
  "[data-lantern-book-finished]",
  `[${WEAVE_EN_ATTRIBUTE}]`,
  `[${WEAVE_CFI_IGNORE_ATTRIBUTE}]`,
  "script",
  "style",
  "noscript",
].join(",");

interface ZhWordSegmenter {
  segment(value: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }>;
}

let cachedZhSegmenter: ZhWordSegmenter | null | undefined;

function zhWordSegmenter(): ZhWordSegmenter | null {
  if (cachedZhSegmenter !== undefined) return cachedZhSegmenter;
  const Segmenter = (Intl as typeof Intl & {
    Segmenter?: new (locale?: string, options?: { granularity: "word" }) => ZhWordSegmenter;
  }).Segmenter;
  cachedZhSegmenter = Segmenter ? new Segmenter("zh", { granularity: "word" }) : null;
  return cachedZhSegmenter;
}

const PURE_HAN_1_2 = /^\p{Script=Han}{1,2}$/u;
// Common single-character Chinese surnames that rarely act as standalone
// 1-char modifiers/verbs before a 2-char word; paired with Intl.Segmenter's
// segment list so compounds like "森林" (2-char segment) are unaffected while
// "林安静" ("林" + "安静") is not split into "林 quiet".
const SURNAME_PREFIXES = new Set(
  "林张王李刘陈杨赵黄周吴徐孙胡朱何郭罗梁宋郑谢韩唐冯董萧曹袁邓许傅沈曾彭吕苏卢蒋蔡贾魏薛叶阎潘杜戴钟汪姜范姚谭廖邹熊陆郝孔崔康邱秦顾侯邵孟段钱汤尹黎乔贺赖龚柳裴严戚舒屈程阮蓝闵席季颜梅盛霍虞柯莫裘缪杭洪钮嵇邢荣荀甄芮羿储靳邴糜巫焦巴郗仲伊仇栾甘厉戎符詹束韶郜蓟蒲邰索咸卓蔺屠蒙莘翟逄姬扶堵郦雍桑桂扈冀郏晏柴瞿慕茹宦艾庾耿弘匡寇阙欧聂晁敖融阚饶鞠丰巢蒯查荆竺逯桓",
);

const ONE_HAN = /^\p{Script=Han}$/u;
// Closed-class characters that stand beside a word without being part of it:
// particles, pronouns, adverbs, auxiliaries, prepositions, conjunctions,
// directions. Any other lone character beside a one-character word means the
// segmenter's dictionary lacks the compound the two of them make: it cuts
// 活气 into 活|气, where 气 is no word ("活 anger").
const FUNCTION_CHARS = new Set(
  "的地得了着过吗呢吧啊呀嘛么之所们我你您他她它咱谁这那哪此其某每各另"
  + "不没未别勿莫也都还又就才便却只再已曾正将刚很太最更极挺真好多常总竟倒仍"
  + "是有在能会可要想须应该敢肯把被给让叫使令对向往从自由到于以为因用比跟和与同及或而且并若如像连除当按"
  + "来去上下里外内中前后旁边间时说道"
  + "過嗎麼們這沒別還卻將剛極總從為與並當裡裏內後邊間時說會應該給讓對連",
);

interface ZhWordSegmentation {
  boundaries: Set<number>;
  /** Segment text ending at each character offset. */
  prevSegmentAt: Map<number, string>;
  /** Segment text starting at each character offset. */
  nextSegmentAt: Map<number, string>;
}

/**
 * Word boundaries of `text` from `Intl.Segmenter("zh", { granularity: "word" })`.
 * A candidate span `[start, end)` that cuts inside a segmented word/name
 * (e.g. matching "犹豫" inside "犹豫不决" or "安静" inside "林安静") is rejected,
 * and so is one character of a compound the segmenter does not know ("气" in "活气").
 */
export function zhWordBoundaries(text: string): ZhWordSegmentation | null {
  const segmenter = zhWordSegmenter();
  if (!segmenter) return null;
  const boundaries = new Set<number>([0, text.length]);
  const prevSegmentAt = new Map<number, string>();
  const nextSegmentAt = new Map<number, string>();
  for (const part of segmenter.segment(text)) {
    boundaries.add(part.index);
    nextSegmentAt.set(part.index, part.segment);
    prevSegmentAt.set(part.index + part.segment.length, part.segment);
  }
  return { boundaries, prevSegmentAt, nextSegmentAt };
}

function breaksZhWordOrName(segmentation: ZhWordSegmentation | null, start: number, end: number, quote: string): boolean {
  if (!segmentation) return false;
  if (!segmentation.boundaries.has(start) || !segmentation.boundaries.has(end)) return true;
  if (PURE_HAN_1_2.test(quote)) {
    const prev = segmentation.prevSegmentAt.get(start);
    if (prev && prev.length === 1 && SURNAME_PREFIXES.has(prev)) return true;
  }
  if (ONE_HAN.test(quote)) {
    const loneNeighbour = (segment: string | undefined) => (
      segment !== undefined && ONE_HAN.test(segment) && !FUNCTION_CHARS.has(segment)
    );
    if (loneNeighbour(segmentation.prevSegmentAt.get(start)) || loneNeighbour(segmentation.nextSegmentAt.get(end))) return true;
  }
  return false;
}

/** Like `pregloss.ts#indexText`, but also ignores dual-track `[data-weave-en]` / `[data-cfi-ignore]`. */
export function indexWeaveText(doc: Document): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const root = doc.body;
  if (!root) return { text, nodes, starts };
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */, {
    acceptNode(node) {
      const parent = node.parentElement;
      return parent && !parent.closest(WEAVE_INDEX_EXCLUDED_SELECTOR) ? 1 : 2;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = (node as Text).data;
    if (!value) continue;
    nodes.push(node as Text);
    starts.push(text.length);
    text += value;
  }
  return { text, nodes, starts };
}

/**
 * The most of a section's words that may be swapped, in percent: a ceiling the
 * reader sets in Settings, never a quota. Only words the backend offered and
 * the reader's level lets through are candidates, so a section with fewer of
 * them simply gets fewer swaps.
 *
 * 5–50 in steps of 5, 20 by default, 30 「沉浸」. Past half the text a book is
 * an English book with Chinese help, better read as one with pregloss
 * (docs: /mnt/project-files/annotation-split-2026-12-08/).
 */
export const WEAVE_DEFAULT_PERCENT = 20;
export const WEAVE_MIN_PERCENT = 5;
export const WEAVE_MAX_PERCENT = 50;
export const WEAVE_PERCENT_STEP = 5;
export const WEAVE_IMMERSIVE_PERCENT = 30;
const WEAVE_LIMITS = {
  consolidate: { percent: 15, sentenceShare: 0.25, newShare: 0, newRatio: 0 },
  mixed: { percent: 35, sentenceShare: 0.5, newShare: 0.25, newRatio: 0.02 },
  stretch: { percent: 50, sentenceShare: 0.75, newShare: 0.5, newRatio: 0.04 },
};

/** Untouched settings keep the original 20%. An explicit approach supplies a default only. */
function defaultWeavePercent(mode?: WeaveMode) {
  return mode ? WEAVE_LIMITS[mode].percent : WEAVE_DEFAULT_PERCENT;
}

/** Han characters per Chinese word, to turn characters into words. */
const HAN_CHARS_PER_WORD = 1.6;
const MAX_PER_SENTENCE = 2;
const MAX_PER_CLAUSE = 1;

const SENTENCE_END = /[。！？!?…；;\n]/u;
const CLAUSE_END = /[，,、：:]/u;
const CLOSING_MARK = /[”’」』）)》〉】"']/u;
const HAN = /\p{Script=Han}/gu;
const LATIN = /[A-Za-z0-9]/;

/** Clamps a stored or stepped percent into the range the settings offer. */
export function clampWeavePercent(value: number) {
  if (!Number.isFinite(value)) return WEAVE_DEFAULT_PERCENT;
  return Math.min(WEAVE_MAX_PERCENT, Math.max(WEAVE_MIN_PERCENT, Math.round(value)));
}

/** The settings stepper's next value: multiples of `WEAVE_PERCENT_STEP`. */
export function stepWeavePercent(value: number, direction: 1 | -1) {
  const snapped = direction > 0
    ? Math.floor(value / WEAVE_PERCENT_STEP) * WEAVE_PERCENT_STEP + WEAVE_PERCENT_STEP
    : Math.ceil(value / WEAVE_PERCENT_STEP) * WEAVE_PERCENT_STEP - WEAVE_PERCENT_STEP;
  return clampWeavePercent(snapped);
}

/** The ceiling from the settings blob; a row never written is the default. */
export function parseWeavePercent(stored: string | undefined, mode?: string) {
  if (stored) return clampWeavePercent(Number(stored));
  return defaultWeavePercent(mode ? parseWeaveMode(mode) : undefined);
}

/** About how many Chinese words a text holds. */
function wordCount(text: string) {
  return (text.match(HAN)?.length ?? 0) / HAN_CHARS_PER_WORD;
}

/** How many words one section may swap at most (a sentence counts its words). */
export function weaveBudget(text: string, percent = WEAVE_DEFAULT_PERCENT) {
  return swapBudget(wordCount(text), clampWeavePercent(percent));
}

function swapBudget(total: number, percent: number) {
  return Math.max(1, Math.round(total * (percent / 100)));
}

/** Whether a section reads as Chinese (it gets the uniform line height). */
export function isMostlyHan(text: string) {
  const sample = text.slice(0, 4000).replace(/\s+/g, "");
  if (!sample) return false;
  return (sample.match(HAN)?.length ?? 0) / sample.length >= 0.3;
}

/**
 * Start offsets of every occurrence of `quote`, non-overlapping, in document
 * order; an occurrence's ordinal is its index here. Chinese has no word
 * boundaries, so this is a plain substring search.
 */
export function weaveOccurrences(text: string, quote: string): number[] {
  const out: number[] = [];
  if (!quote) return out;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + quote.length)) out.push(at);
  return out;
}

/** A quote with Latin at an edge must not match inside a longer Latin word. */
function insideLatinWord(text: string, at: number, quote: string) {
  return (LATIN.test(quote[0]) && LATIN.test(text[at - 1] ?? ""))
    || (LATIN.test(quote[quote.length - 1]) && LATIN.test(text[at + quote.length] ?? ""));
}

/** Sentence and clause number of every character. `breaks` also end a sentence. */
function segments(text: string, breaks: Iterable<number>) {
  const breakAt = new Set(breaks);
  const sentence = new Int32Array(text.length);
  const clause = new Int32Array(text.length);
  let s = 0;
  let c = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (i > 0 && breakAt.has(i)) {
      s += 1;
      c += 1;
    }
    sentence[i] = s;
    clause[i] = c;
    if (SENTENCE_END.test(text[i])) {
      // A closing quote after the full stop still belongs to its sentence.
      while (i + 1 < text.length && CLOSING_MARK.test(text[i + 1]) && !breakAt.has(i + 1)) {
        i += 1;
        sentence[i] = s;
        clause[i] = c;
      }
      s += 1;
      c += 1;
    } else if (CLAUSE_END.test(text[i])) {
      c += 1;
    }
  }
  return { sentence, clause };
}

/** The backend's claim stays put until the next fetch says so too. */
export function withClaimedAnchors(items: VisibleWeave[], claimed: ReadonlyMap<string, number>): VisibleWeave[] {
  return items.map((item) => {
    const ordinal = claimed.get(item.quote);
    return item.glossOrdinal === null && item.needsAnchor && ordinal !== undefined
      ? { ...item, glossOrdinal: ordinal, needsAnchor: false }
      : item;
  });
}

export interface WeavePlanOptions {
  /** Offsets where a new block starts: a sentence ends there. */
  breaks?: Iterable<number>;
  /** Whether a span can actually be drawn (EPUB: inside one text node). */
  canPlace?: (start: number, end: number) => boolean;
  /** The reader's ceiling, in percent of the section's words. */
  percent?: number;
  /** Whether the saved percent is user-picked or the displayed fallback. */
  percentExplicit?: boolean;
  style?: WeaveStyle;
  mode?: WeaveMode;
}

/** `items` in an order that spreads `want` picks evenly through them. */
function spread<T>(items: T[], want: number): T[] {
  if (want <= 0 || items.length <= want) return items;
  const stride = Math.max(1, Math.floor(items.length / want));
  const out: T[] = [];
  for (let offset = 0; offset < stride; offset += 1) {
    for (let i = offset; i < items.length; i += stride) out.push(items[i]);
  }
  return out;
}

type Candidate = { item: VisibleWeave; ordinal: number; start: number; end: number; anchor: boolean; cost: number };
const modes: WeaveMode[] = ["consolidate", "mixed", "stretch"];
const rank = (candidate: Candidate) => CEFR_LEVELS.indexOf(candidate.item.level as CefrLevel);
const isNew = ({ item }: Pick<Candidate, "item">) => item.isNew ?? (item.priority >= 1 && item.priority <= 3);

function mean(items: Candidate[]) {
  return items.length ? items.reduce((sum, candidate) => sum + rank(candidate), 0) / items.length : Infinity;
}

/** Prefer easy, middle or hard CEFR levels within the actual cache. Keep ties spread out. */
function byDifficulty(items: Candidate[], mode: WeaveMode) {
  let low = Infinity;
  let high = -Infinity;
  for (const candidate of items) {
    low = Math.min(low, rank(candidate));
    high = Math.max(high, rank(candidate));
  }
  if (low >= high) return items;
  const target = mode === "consolidate" ? low : mode === "stretch" ? high : (low + high) / 2;
  return items.sort((a, b) => Math.abs(rank(a) - target) - Math.abs(rank(b) - target));
}

// Mix in easier candidates when the next approach had to use easy filler.
// Keep the preferred order when it already fits, including ties within a band.
function belowMean(items: Candidate[], ceiling: number) {
  if (!Number.isFinite(ceiling) || !items.some((item) => rank(item) < ceiling)) return items;
  const easy = items.filter((item) => rank(item) < ceiling).sort((a, b) => rank(a) - rank(b));
  const result: Candidate[] = [];
  const taken = new Set<Candidate>();
  let balance = 0;
  let index = 0;
  for (const item of items) {
    if (taken.has(item)) continue;
    while (balance + rank(item) >= ceiling && index < easy.length) {
      const next = easy[index++];
      if (taken.has(next)) continue;
      result.push(next);
      taken.add(next);
      balance += rank(next) - ceiling;
    }
    if (!taken.has(item)) {
      result.push(item);
      taken.add(item);
      balance += rank(item) - ceiling;
    }
  }
  return result;
}

/** Find drawable spans once. Compare plans on exactly the same cached text. */
export function planWeave(text: string, items: VisibleWeave[], options: WeavePlanOptions = {}): WeavePlan {
  const style = options.style ?? DEFAULT_WEAVE_STYLE;
  const mode = options.mode ?? DEFAULT_WEAVE_MODE;
  const seen = new Set<string>();
  const words: Candidate[] = [];
  const sentenceCandidates: Candidate[] = [];
  const wordSeg = items.some((item) => !item.sentence) ? zhWordBoundaries(text) : null;
  for (const item of items) {
    if (!item.quote || !item.english || seen.has(item.quote)) continue;
    if (item.sentence && !style.sentences) continue;
    seen.add(item.quote);
    weaveOccurrences(text, item.quote).forEach((start, ordinal) => {
      const end = start + item.quote.length;
      if (insideLatinWord(text, start, item.quote)) return;
      if (!item.sentence && breaksZhWordOrName(wordSeg, start, end, item.quote)) return;
      if (options.canPlace && !options.canPlace(start, end)) return;
      const anchor = style.hint === "first" && !item.sentence && ordinal === item.glossOrdinal;
      if (item.sentence) {
        sentenceCandidates.push({ item, ordinal, start, end, anchor: false, cost: Math.max(1, Math.round(wordCount(item.quote))) });
      } else {
        words.push({ item, ordinal, start, end, anchor, cost: 1 });
      }
    });
  }

  const boundaries = segments(text, options.breaks ?? []);
  const plans = new Map<WeaveMode, Candidate[]>();
  const total = wordCount(text);
  const approaches = options.mode ? [...modes].reverse() : [mode];
  // With one hard sentence and uniform easier words, every extra word lowers
  // the mean. Share the smallest plan that fits the sentence across levels.
  const singleHardSentence = sentenceCandidates.length === 1 && words.length > 0
    && rank(sentenceCandidates[0]) > rank(words[0]) && words.every((word) => rank(word) === rank(words[0]));
  for (const approach of approaches) {
    const percent = clampWeavePercent(options.percentExplicit === false && approach !== mode
      ? defaultWeavePercent(approach)
      : options.percent ?? defaultWeavePercent(options.mode ? approach : undefined));
    const harder = modes.slice(modes.indexOf(approach) + 1).map((higher) => plans.get(higher) ?? []).find((plan) => plan.length);
    if (singleHardSentence && harder?.includes(sentenceCandidates[0])) {
      const shared = choose(total, words, sentenceCandidates, boundaries, approach, percent);
      if (shared.includes(sentenceCandidates[0])) {
        for (const level of modes.slice(modes.indexOf(approach))) plans.set(level, shared);
        continue;
      }
    }
    plans.set(approach, choose(total, words, sentenceCandidates, boundaries, approach, percent, harder));
  }
  if (options.mode) {
    for (let index = 1; index < modes.length; index += 1) {
      const easier = plans.get(modes[index - 1]) ?? [];
      const harder = plans.get(modes[index]) ?? [];
      if (easier.length && harder.length && easier !== harder) raiseDifficulty(
        harder,
        [...words, ...sentenceCandidates].filter(({ item }) => modes.indexOf(item.minMode ?? "consolidate") <= index),
        mean(easier),
      );
    }
  }
  const chosen = plans.get(mode) ?? [];
  chosen.sort((a, b) => a.start - b.start);

  const first = new Map<string, Candidate>();
  chosen.forEach((candidate) => {
    if (!candidate.item.sentence && !first.has(candidate.item.quote)) first.set(candidate.item.quote, candidate);
  });
  const hinted = (item: VisibleWeave) => !item.inVocab && !item.sentence && isNew({ item });
  const placements = chosen.map(({ item, ordinal, start, end, anchor }) => ({
    item,
    ordinal,
    start,
    end,
    gloss: hinted(item) && (
      style.hint === "chapter"
        ? first.get(item.quote)?.start === start
        : style.hint === "first" && (anchor || (item.needsAnchor && first.get(item.quote)?.start === start))
    ),
    padStart: start > 0 && HAN_CHAR.test(text[start - 1]),
    padEnd: end < text.length && HAN_CHAR.test(text[end]),
  }));
  const anchors = style.hint !== "first" ? [] : [...first.values()]
    .filter(({ item }) => item.needsAnchor && hinted(item) && item.glossOrdinal === null)
    .map(({ item, ordinal }) => ({ lemma: item.lemma, quote: item.quote, ordinal }));
  return { placements, anchors };
}

/** Raise a tied higher-mode plan with an unused same-cost cached candidate. */
function raiseDifficulty(plan: Candidate[], candidates: Candidate[], easierMean: number) {
  let score = plan.reduce((sum, candidate) => sum + rank(candidate), 0);
  while (score / plan.length <= easierMean) {
    let best: { index: number; replacement: Candidate } | undefined;
    for (let index = 0; index < plan.length; index += 1) {
      const current = plan[index];
      for (const replacement of candidates) {
        if (rank(replacement) <= rank(current) || replacement.cost !== current.cost
          || Boolean(replacement.item.sentence) !== Boolean(current.item.sentence)
          || plan.some((placed, other) => other !== index
            && placed.start < replacement.end && replacement.start < placed.end)) continue;
        const nextMean = (score - rank(current) + rank(replacement)) / plan.length;
        if (nextMean <= easierMean) continue;
        if (!best || rank(replacement) - rank(current) < rank(best.replacement) - rank(plan[best.index])) {
          best = { index, replacement };
        }
      }
    }
    if (!best) return;
    score += rank(best.replacement) - rank(plan[best.index]);
    plan[best.index] = best.replacement;
  }
}

function choose(
  total: number, candidates: Candidate[], sentenceCandidates: Candidate[],
  { sentence, clause }: ReturnType<typeof segments>, mode: WeaveMode, percent: number, harder?: Candidate[],
) {
  const covered = new Uint8Array(sentence.length);
  const isCovered = (candidate: Candidate) => {
    for (let i = candidate.start; i < candidate.end; i += 1) if (covered[i]) return true;
    return false;
  };
  const cover = (candidate: Candidate) => covered.fill(1, candidate.start, candidate.end);

  const { sentenceShare, newRatio, newShare } = WEAVE_LIMITS[mode];
  const budget = swapBudget(total, percent);
  const words = candidates.filter(({ item }) => modes.indexOf(item.minMode ?? "consolidate") <= modes.indexOf(mode));
  const hasBase = words.some((word) => !isNew(word));
  const harderSentences = harder?.filter(({ item }) => item.sentence);
  const nextCount = harderSentences?.length ?? Infinity;
  const sentenceMax = nextCount > 1 ? nextCount - 1 : nextCount;
  const newCap = newRatio === 0 ? 0 : Math.max(1, Math.round(Math.min(total * newRatio, hasBase ? budget * newShare : budget)));
  const perSentence = new Map<number, number>();
  const perClause = new Map<number, number>();
  const chosen: Candidate[] = [];
  let used = 0;
  let newUsed = 0;
  const take = (candidate: Candidate) => {
    chosen.push(candidate);
    cover(candidate);
    used += candidate.cost;
    if (isNew(candidate)) newUsed += 1;
    const s = sentence[candidate.start];
    const c = clause[candidate.start];
    perSentence.set(s, (perSentence.get(s) ?? 0) + 1);
    perClause.set(c, (perClause.get(c) ?? 0) + 1);
  };

  // Longer quotes win over shorter ones they overlap ("犹豫不决" over "犹豫").
  const longer = new Uint8Array(sentence.length);
  const fallback: Candidate[] = [];
  const freeWords = words
    .sort((a, b) => Number(b.anchor) - Number(a.anchor) || (b.end - b.start) - (a.end - a.start) || a.start - b.start)
    .filter((candidate) => {
      for (let i = candidate.start; i < candidate.end; i += 1) {
        if (!longer[i]) continue;
        fallback.push(candidate);
        return false;
      }
      longer.fill(1, candidate.start, candidate.end);
      return true;
    });

  // 1. Keep existing hints first, even after lowering the ceiling.
  for (const candidate of freeWords) {
    if (used >= budget) break;
    if (candidate.anchor) take(candidate);
  }

  // 2. Prefer the mode’s difficulty, spreading ties through the section.
  if (sentenceCandidates.length > 0) {
    const sentenceBudget = Math.min(budget - used, Math.round(budget * sentenceShare));
    const sentenceLimit = used + sentenceBudget;
    const gap = mode === "stretch" || percent >= WEAVE_IMMERSIVE_PERCENT ? 1 : 2;
    const ordered = [...sentenceCandidates].sort((a, b) => a.start - b.start);
    const average = ordered.reduce((sum, candidate) => sum + candidate.cost, 0) / ordered.length;
    const takenSentences = new Set<number>();
    const spaced = spread(ordered, Math.ceil(sentenceBudget / average));
    const orderedByLevel = belowMean(byDifficulty(spaced, mode), mean(harderSentences ?? []));
    for (const candidate of orderedByLevel) {
      if (takenSentences.size >= sentenceMax) break;
      // A short chapter may fit one sentence only by borrowing from the word share.
      const limit = takenSentences.size === 0 ? budget : sentenceLimit;
      if (used + candidate.cost > limit) continue;
      if (isCovered(candidate)) continue;
      const index = sentence[candidate.start];
      if (sentence[candidate.end - 1] !== index) continue;
      if (takenSentences.has(index) || (gap > 1 && (takenSentences.has(index - 1) || takenSentences.has(index + 1)))) continue;
      takenSentences.add(index);
      take(candidate);
    }
  }

  // 3. Single words: the vocabulary book's, then a few new ones, then known ones spread out.
  const fits = (candidate: Candidate) => !isCovered(candidate)
    && (perSentence.get(sentence[candidate.start]) ?? 0) < MAX_PER_SENTENCE
    && (perClause.get(clause[candidate.start]) ?? 0) < MAX_PER_CLAUSE;
  const rest = freeWords.filter((candidate) => !candidate.anchor);
  for (const candidate of rest.filter((candidate) => !isNew(candidate) && candidate.item.priority === 0)) {
    if (used >= budget) break;
    if (fits(candidate)) take(candidate);
  }
  const newWords = rest.filter(isNew).sort((a, b) => a.item.guess - b.item.guess || a.start - b.start);
  byDifficulty(newWords, mode).sort((a, b) => a.item.priority - b.item.priority);
  for (const candidate of newWords) {
    if (used >= budget || newUsed >= newCap) break;
    if (fits(candidate)) take(candidate);
  }
  const base = rest
    .filter((candidate) => !isNew(candidate) && candidate.item.priority !== 0)
    .sort((a, b) => a.start - b.start);
  const orderedBase = byDifficulty(spread(base, budget - used), mode);
  for (const candidate of belowMean(orderedBase, mean(harder ?? []))) {
    if (used >= budget) break;
    if (fits(candidate)) take(candidate);
  }
  // A longer new word that hit its quota must not mask a legal known word.
  for (const candidate of fallback) {
    if (used >= budget) break;
    if (!isNew(candidate) && fits(candidate)) take(candidate);
  }
  if (!harder) return chosen;
  // A sentence can cost several words. Respect both the number of visible
  // replacements and the amount of English, also when candidates are sparse.
  const harderCost = harder.reduce((sum, candidate) => sum + candidate.cost, 0);
  const harderScore = harder.reduce((sum, item) => sum + rank(item), 0);
  let score = chosen.reduce((sum, item) => sum + rank(item), 0);
  // When a lower mode must make room, shed ordinary words before its sentence
  // share. Sentence replacements are the learning signal controlled by the
  // separate sentence switch, so removing all of them to satisfy a count or
  // difficulty tie defeats that setting.
  chosen.sort((a, b) => Number(b.item.sentence) - Number(a.item.sentence) || rank(a) - rank(b)
    || Number(b.anchor) - Number(a.anchor));
  while (chosen.length > 0) {
    const sentenceCount = chosen.filter(({ item }) => item.sentence).length;
    const singleSentenceTie = sentenceCount === 1 && harderSentences?.length === 1;
    const sameLevelTie = chosen.every((item) => rank(item) === rank(chosen[0]));
    const rankCounts = new Map<number, number>();
    for (const candidate of chosen) rankCounts.set(rank(candidate), (rankCounts.get(rank(candidate)) ?? 0) + 1);
    const rankKinds = rankCounts.size;
    const mean = score / chosen.length;
    const tied = score * harder.length === harderScore * chosen.length;
    const difficultyOk = mean < harderScore / harder.length || (tied && (singleSentenceTie || sameLevelTie));
    const countOk = chosen.length < harder.length || (singleSentenceTie && chosen.length === harder.length);
    if (difficultyOk && countOk && used <= harderCost) break;

    const removals = chosen.map((candidate, index) => {
      const nextCount = chosen.length - 1;
      const nextMean = nextCount ? (score - rank(candidate)) / nextCount : 0;
      const nextScore = score - rank(candidate);
      const nextTie = nextScore * harder.length === harderScore * nextCount;
      const nextSameLevelTie = rankKinds === 1
        || (rankKinds === 2 && rankCounts.get(rank(candidate)) === 1);
      const nextDifficultyOk = nextMean < harderScore / harder.length
        || (nextTie && (singleSentenceTie || nextSameLevelTie));
      const nextCountOk = nextCount < harder.length || (singleSentenceTie && nextCount === harder.length);
      const nextCostOk = used - candidate.cost <= harderCost;
      return { candidate, index, nextMean, nextDifficultyOk, nextCountOk: nextCountOk && nextCostOk };
    });
    const eligible = removals.filter(({ nextDifficultyOk, nextCountOk }) => nextDifficultyOk && nextCountOk);
    const pool = eligible.length ? eligible : removals;
    pool.sort((a, b) => Number(a.candidate.item.sentence) - Number(b.candidate.item.sentence)
      || a.nextMean - b.nextMean);
    const [{ candidate, index }] = pool;
    chosen.splice(index, 1);
    used -= candidate.cost;
    score -= rank(candidate);
  }
  return chosen;
}

/** A swap pinned to a span of one text-book block. */
export interface BlockWeave {
  placement: WeavePlacement;
  /** The block's `source_start`. */
  block: number;
  /** Rendered offsets into the block's text. */
  start: number;
  end: number;
}

export interface WeaveTextBlock extends PreglossTextBlock {
  /** Headings are left in the book's original language while keeping section ordinals aligned. */
  heading?: boolean;
}

/**
 * The text-book twin of `planWeave`. A section's blocks are joined with line
 * breaks, which also end a sentence, so ordinals count over the whole section
 * as the backend counts them.
 */
export function planWeaveInBlocks(blocks: WeaveTextBlock[], items: VisibleWeave[], percent?: number, style: WeaveStyle = DEFAULT_WEAVE_STYLE, mode?: WeaveMode, percentExplicit?: boolean) {
  const starts: number[] = [];
  let text = "";
  blocks.forEach((block, index) => {
    if (index > 0) text += "\n";
    starts.push(text.length);
    text += block.text;
  });
  const blockAt = (offset: number) => {
    let index = starts.length - 1;
    while (index > 0 && starts[index] > offset) index -= 1;
    return index;
  };
  const plan = planWeave(text, items, {
    percent,
    percentExplicit,
    style,
    mode,
    canPlace: (start, end) => {
      const index = blockAt(start);
      if (blocks[index].heading) return false;
      return end <= starts[index] + blocks[index].text.length;
    },
  });
  const placed: BlockWeave[] = plan.placements.map((placement) => {
    const index = blockAt(placement.start);
    return {
      placement,
      block: blocks[index].start,
      start: placement.start - starts[index],
      end: placement.end - starts[index],
    };
  });
  return { placed, anchors: plan.anchors };
}

/** What the tapped word's card shows. */
export interface WeaveCardItem {
  english: string;
  lemma: string;
  level: string;
  quote: string;
  inVocab: boolean;
  /** A whole sentence: the card shows its Chinese original with sentence actions. */
  sentence?: boolean;
}

/** Extra context carried when tapping a swapped (中文替换) English span. */
export interface WeaveTapContext {
  /** The English word directly under the pointer, if any. */
  tappedWord?: string;
  /** Whole swapped sentence's selection interaction (present for swapped sentences only). */
  sentenceInteraction?: ReaderInteraction;
  /** True when the tap missed every word in a swapped sentence (whitespace / punctuation fallback). */
  wholeSentence?: boolean;
}

/** Result of resolving a click/tap inside a `[data-weave]` wrapper. */
export interface WeaveTapResolution {
  /** Range for the menu's primary target (word, whole phrase swap, or whole sentence fallback). */
  range: Range;
  /** True when the primary target is the whole swapped sentence rather than a single tapped word. */
  wholeSentence: boolean;
  /** Range covering the whole swapped sentence, present only for `[data-weave-sentence]`. */
  sentenceRange: Range | null;
  /** The English word directly under the pointer, if any. */
  tappedWord?: string;
}

/**
 * Resolves a click/tap inside a `[data-weave]` wrapper.
 * Single-word and phrase swaps always target the whole `[data-weave-en]` span.
 * Swapped sentences (`[data-weave-sentence]`) target the tapped word while also
 * returning `sentenceRange` for 「讲整句」; tapping whitespace or punctuation
 * inside the sentence falls back to the whole sentence (`wholeSentence: true`).
 */
export function resolveWeaveTap(
  doc: Document,
  weaveTarget: Element,
  weaveEnglish: Element,
  tappedWordRange: Range | null,
): WeaveTapResolution {
  const tappedWord = tappedWordRange && weaveEnglish.contains(tappedWordRange.commonAncestorContainer)
    ? tappedWordRange
    : null;
  const wholeRange = doc.createRange();
  wholeRange.selectNodeContents(weaveEnglish);
  if (!weaveTarget.hasAttribute(WEAVE_SENTENCE_ATTRIBUTE)) {
    return {
      range: wholeRange,
      wholeSentence: false,
      sentenceRange: null,
      tappedWord: tappedWord?.toString().trim() || undefined,
    };
  }
  if (tappedWord) {
    return {
      range: tappedWord,
      wholeSentence: false,
      sentenceRange: wholeRange,
      tappedWord: tappedWord.toString().trim() || undefined,
    };
  }
  return {
    range: wholeRange,
    wholeSentence: true,
    sentenceRange: wholeRange,
    tappedWord: undefined,
  };
}

export function weavePayload(item: VisibleWeave) {
  const payload: WeaveCardItem = {
    english: item.english,
    lemma: item.lemma,
    level: item.level,
    quote: item.quote,
    inVocab: item.inVocab,
    ...(item.sentence ? { sentence: true } : {}),
  };
  return JSON.stringify(payload);
}

/** The attributes of the dual-track wrappers, shared by the EPUB install and the text-book renderer. */
export function weaveWrapperAttributes(placement: WeavePlacement) {
  const wraps = placement.item.sentence || /\s/.test(placement.item.english);
  const punctEnd = placement.padEnd && HALFWIDTH_SENTENCE_END.test(placement.item.english.trimEnd());
  return {
    outer: {
      [PASSIVE_VOCAB_ROOT_ATTRIBUTE]: "",
      [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
      [WEAVE_DATA_ATTRIBUTE]: weavePayload(placement.item),
      [WEAVE_TEXT_ATTRIBUTE]: placement.item.english,
      ...(placement.item.sentence ? { [WEAVE_SENTENCE_ATTRIBUTE]: "" } : {}),
      ...(placement.gloss ? { [WEAVE_GLOSS_ATTRIBUTE]: placement.item.quote } : {}),
      ...(placement.padStart || placement.padEnd
        ? { [WEAVE_PAD_ATTRIBUTE]: placement.padStart && placement.padEnd ? "both" : placement.padStart ? "start" : "end" }
        : {}),
    } as Record<string, string>,
    inner: {
      [PASSIVE_VOCAB_ROOT_ATTRIBUTE]: "",
      [PASSIVE_VOCAB_CFI_TRANSPARENT_ATTRIBUTE]: "",
      [WEAVE_HIDDEN_ATTRIBUTE]: "",
    } as Record<string, string>,
    en: {
      [WEAVE_EN_ATTRIBUTE]: "",
      [WEAVE_CFI_IGNORE_ATTRIBUTE]: "",
      lang: "en",
      ...(wraps ? { [WEAVE_WRAP_ATTRIBUTE]: "" } : {}),
      ...(punctEnd ? { [WEAVE_PUNCT_END_ATTRIBUTE]: "" } : {}),
    } as Record<string, string>,
  };
}

/**
 * Dual-track weave CSS: the original Chinese inside `[data-weave-hidden]` is
 * shrunk to zero size and made non-interactive as the CFI anchor, while the
 * sibling `[data-weave-en]` renders real English text in the book's own font
 * and colour. Thin Hanzi spacing uses inline margins on `[data-weave-en]`
 * instead of injected whitespace nodes; the one-time hint is the outer
 * `::after` with an edge-clamping shift variable.
 */
export function weaveCss() {
  return `
    span[${WEAVE_DATA_ATTRIBUTE}] {
      position: relative;
      cursor: pointer;
    }
    span[${WEAVE_HIDDEN_ATTRIBUTE}] {
      display: inline-block;
      width: 0;
      height: 0;
      overflow: hidden;
      vertical-align: baseline;
      font-size: 0;
      line-height: 0;
      letter-spacing: 0;
      word-spacing: 0;
      pointer-events: none;
      -webkit-user-select: none;
      user-select: none;
    }
    span[${WEAVE_EN_ATTRIBUTE}] {
      white-space: nowrap;
    }
    span[${WEAVE_SENTENCE_ATTRIBUTE}] > span[${WEAVE_EN_ATTRIBUTE}],
    span[${WEAVE_EN_ATTRIBUTE}][${WEAVE_WRAP_ATTRIBUTE}] {
      white-space: normal;
    }
    span[${WEAVE_PAD_ATTRIBUTE}="start"] > span[${WEAVE_EN_ATTRIBUTE}],
    span[${WEAVE_PAD_ATTRIBUTE}="both"] > span[${WEAVE_EN_ATTRIBUTE}] {
      margin-inline-start: 0.18em;
    }
    span[${WEAVE_PAD_ATTRIBUTE}="end"] > span[${WEAVE_EN_ATTRIBUTE}],
    span[${WEAVE_PAD_ATTRIBUTE}="both"] > span[${WEAVE_EN_ATTRIBUTE}] {
      margin-inline-end: 0.18em;
    }
    span[${WEAVE_DATA_ATTRIBUTE}] > span[${WEAVE_EN_ATTRIBUTE}][${WEAVE_PUNCT_END_ATTRIBUTE}] {
      margin-inline-end: 0.25em;
    }
    span[${WEAVE_GLOSS_ATTRIBUTE}]::after {
      content: attr(${WEAVE_GLOSS_ATTRIBUTE});
      position: absolute;
      bottom: calc(100% - 0.08em);
      left: 50%;
      transform: translateX(calc(-50% + var(--lantern-weave-gloss-shift, 0px)));
      white-space: nowrap;
      text-indent: 0;
      color: inherit;
      opacity: .38;
      font: 400 max(${RUBY_GLOSS_MIN_PX}px, ${RUBY_GLOSS_SCALE}em)/${RUBY_GLOSS_LINE_HEIGHT} system-ui, sans-serif;
      pointer-events: none;
      -webkit-user-select: none;
      user-select: none;
    }
  `;
}

const WEAVE_HEADING_SELECTOR = "h1,h2,h3,h4,h5,h6";
const WEAVE_BLOCK_SELECTOR = "p,div,li,dd,dt,blockquote,pre,td,th,figcaption,section,article,body";
const WEAVE_BREAK_SELECTOR = `${WEAVE_BLOCK_SELECTOR},${WEAVE_HEADING_SELECTOR}`;

/**
 * Horizontal nudge (px) that keeps a centred hint above `[wordLeft, wordRight]`
 * from overflowing `[boundLeft, boundRight]`.
 */
export function clampWeaveGlossShift(
  wordLeft: number,
  wordRight: number,
  glossWidth: number,
  boundLeft: number,
  boundRight: number,
  pad = 2,
): number {
  if (!Number.isFinite(wordLeft) || !Number.isFinite(wordRight)
    || !Number.isFinite(glossWidth) || glossWidth <= 0
    || !Number.isFinite(boundLeft) || !Number.isFinite(boundRight)
    || boundRight <= boundLeft) {
    return 0;
  }
  const centre = (wordLeft + wordRight) / 2;
  const left = centre - glossWidth / 2;
  const right = centre + glossWidth / 2;
  const minLeft = boundLeft + pad;
  const maxRight = boundRight - pad;
  if (glossWidth >= maxRight - minLeft) return minLeft - left;
  if (left < minLeft) return minLeft - left;
  if (right > maxRight) return maxRight - right;
  return 0;
}

/** Measure each first-time hint once and clamp it inside its column/block edges. */
function clampWeaveGlosses(wrappers: HTMLElement[]) {
  if (wrappers.length === 0) return;
  const doc = wrappers[0].ownerDocument;
  const view = doc?.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return;
  const shifts: Array<{ wrapper: HTMLElement; shift: number }> = [];
  for (const wrapper of wrappers) {
    if (typeof wrapper.getBoundingClientRect !== "function") continue;
    const en = wrapper.querySelector?.(`[${WEAVE_EN_ATTRIBUTE}]`) ?? wrapper;
    const rect = en.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) continue;
    const glossWidth = parseFloat(view.getComputedStyle(wrapper, "::after").width);
    if (!Number.isFinite(glossWidth) || glossWidth <= 0) continue;
    const block = wrapper.closest?.(WEAVE_BLOCK_SELECTOR) ?? doc.body;
    let boundLeft = 0;
    let boundRight = doc.documentElement?.clientWidth ?? 0;
    if (block && typeof block.getClientRects === "function") {
      const midX = (rect.left + rect.right) / 2;
      const midY = (rect.top + rect.bottom) / 2;
      const blockRects = Array.from(block.getClientRects());
      const containing = blockRects.find((box) => (
        box.left <= midX && midX <= box.right && box.top <= midY && midY <= box.bottom
      )) ?? block.getBoundingClientRect?.();
      if (containing && containing.width > 0) {
        boundLeft = containing.left;
        boundRight = containing.right;
      }
    }
    const shift = clampWeaveGlossShift(rect.left, rect.right, glossWidth, boundLeft, boundRight);
    shifts.push({ wrapper, shift });
  }
  for (const { wrapper, shift } of shifts) {
    const value = Math.abs(shift) >= 0.5 ? `${Math.round(shift)}px` : "";
    if (value) wrapper.style?.setProperty?.("--lantern-weave-gloss-shift", value);
    else wrapper.style?.removeProperty?.("--lantern-weave-gloss-shift");
  }
}

/** Offsets where the text moves into another block element: sentences end there. */
function blockBreaks(index: TextIndex) {
  const breaks: number[] = [];
  let previous: Element | null = null;
  index.nodes.forEach((node, i) => {
    const block = node.parentElement?.closest(WEAVE_BREAK_SELECTOR) ?? null;
    if (i > 0 && block !== previous) breaks.push(index.starts[i]);
    previous = block;
  });
  return breaks;
}

/** Which text node holds `[start, end)` whole, or -1. */
function nodeHolding(index: TextIndex, start: number, end: number) {
  let low = 0;
  let high = index.nodes.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.starts[mid] > start) high = mid - 1;
    else if (index.starts[mid] + index.nodes[mid].data.length <= start) low = mid + 1;
    else return end <= index.starts[mid] + index.nodes[mid].data.length ? mid : -1;
  }
  return -1;
}

export interface WeaveInstallOptions extends Pick<WeavePlanOptions, "percent" | "percentExplicit" | "style" | "mode"> {
  /** The reader's line height (unitless); every line is raised to fit a hint. */
  uniformLineHeight?: number;
}

/** Remove dual-track weave wrappers and English nodes, restoring original Chinese text. */
export function cleanupWeave(doc: Document) {
  const parents = new Set<Node>();
  doc.querySelectorAll(`[${WEAVE_EN_ATTRIBUTE}]`).forEach((node) => node.remove());
  doc.querySelectorAll<HTMLElement>(`[${WEAVE_HIDDEN_ATTRIBUTE}]`).forEach((wrapper) => {
    if (wrapper.parentNode) parents.add(wrapper.parentNode);
    const content = doc.createDocumentFragment();
    content.append(...wrapper.childNodes);
    wrapper.replaceWith(content);
  });
  doc.querySelectorAll<HTMLElement>(`[${WEAVE_DATA_ATTRIBUTE}]`).forEach((wrapper) => {
    if (wrapper.parentNode) parents.add(wrapper.parentNode);
    const content = doc.createDocumentFragment();
    content.append(...wrapper.childNodes);
    wrapper.replaceWith(content);
  });
  for (const parent of parents) {
    if (typeof parent.normalize === "function") parent.normalize();
  }
  doc.querySelectorAll(`style[${PASSIVE_VOCAB_STYLE_ATTRIBUTE}="weave"]`).forEach((node) => node.remove());
}

/**
 * Swap words in one section document. Call after the passive-vocab install;
 * call `cleanupWeave(doc)` before tearing down or re-indexing the document. A
 * word inside one of its glosses, or split across elements, is left alone.
 * Returns the hints placed here for the first time, to be claimed.
 */
export function installWeave(doc: Document, items: VisibleWeave[], options: WeaveInstallOptions = {}): WeaveAnchor[] {
  const index = indexWeaveText(doc);
  const plan = items.length === 0 ? { placements: [], anchors: [] } : planWeave(index.text, items, {
    breaks: blockBreaks(index),
    percent: options.percent,
    percentExplicit: options.percentExplicit,
    mode: options.mode,
    style: options.style,
    canPlace: (start, end) => {
      const node = nodeHolding(index, start, end);
      if (node === -1) return false;
      const parent = index.nodes[node].parentElement;
      return !parent?.closest(`[${PASSIVE_VOCAB_ROOT_ATTRIBUTE}],${WEAVE_HEADING_SELECTOR}`);
    },
  });
  const glossedWrappers: HTMLElement[] = [];
  // Last first: splitting a text node keeps its head as the original node, so
  // the offsets of everything earlier stay valid.
  for (const placement of [...plan.placements].reverse()) {
    const at = nodeHolding(index, placement.start, placement.end);
    const node = index.nodes[at];
    const local = placement.start - index.starts[at];
    const word = local > 0 ? node.splitText(local) : node;
    if (word.data.length > placement.end - placement.start) word.splitText(placement.end - placement.start);
    const { outer, inner, en } = weaveWrapperAttributes(placement);
    const outerSpan = doc.createElement("span");
    const innerSpan = doc.createElement("span");
    const enSpan = doc.createElement("span");
    Object.entries(outer).forEach(([name, value]) => outerSpan.setAttribute(name, value));
    Object.entries(inner).forEach(([name, value]) => innerSpan.setAttribute(name, value));
    Object.entries(en).forEach(([name, value]) => enSpan.setAttribute(name, value));
    if (typeof doc.createTextNode === "function") {
      enSpan.append(doc.createTextNode(placement.item.english));
    } else {
      enSpan.textContent = placement.item.english;
    }
    word.parentNode?.insertBefore(outerSpan, word);
    innerSpan.append(word);
    outerSpan.append(innerSpan, enSpan);
    if (placement.gloss) glossedWrappers.push(outerSpan);
  }
  const uniform = options.uniformLineHeight && (plan.placements.length > 0 || isMostlyHan(index.text));
  if (plan.placements.length > 0 || uniform) {
    const style = doc.createElement("style");
    style.setAttribute(PASSIVE_VOCAB_STYLE_ATTRIBUTE, "weave");
    // `html` in the selector outranks the reader stylesheet's bare `p` etc.,
    // as the passive-vocab uniform sheet does.
    style.textContent = weaveCss() + (uniform ? `
      html body, html :is(p, span, div, li, td, th, blockquote) {
        line-height: max(${options.uniformLineHeight!}em, calc(1.45em + 14px)) !important;
      }
    ` : "");
    doc.head?.append(style);
  }
  clampWeaveGlosses(glossedWrappers);
  return plan.anchors;
}
