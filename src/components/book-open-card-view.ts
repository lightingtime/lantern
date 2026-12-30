/**
 * Pure logic for the Book Open Card (`docs/impls/archive/book-open-card-mockup.html`).
 * No React, no `invoke` — every function here takes plain data and returns a
 * plain answer, so the rules that decide what the card shows can be tested
 * without a database or a component tree.
 *
 * Reuses `hardShare`/`difficultyVerdict`/`VERDICT_MARGIN` from the book
 * details page's own difficulty view rather than duplicating them — both
 * pages read the same `book_difficulty` row and must agree on what "harder"
 * means.
 */
import type { Book } from "../hooks/useBooks";
import type { BookDifficulty, BookDifficultyStatus } from "../hooks/useBookDifficulty";
import type { BookDifficultySection } from "../hooks/useOpenCardData";
// Explicit extension: this module is exercised by node:test through
// `--experimental-strip-types`, which does no extensionless resolution.
import { VERDICT_MARGIN, difficultyVerdict } from "../pages/book-details/difficulty-view.ts";

/** The extraction layer's own signal for a scanned PDF (`extract_pdf`'s
 *  `is_scanned_pdf`, page_count > 5 && total_chars < 500), round-tripped
 *  losslessly through `AppError::Other` into `book_difficulty.error`
 *  (`src-tauri/src/ai/grounding/extract.rs`, `source.rs`). No frontend-side
 *  detection needed — the backend already tells us. */
const SCANNED_PDF_ERROR = "PDF_TEXT_LAYER_UNAVAILABLE";

export function isScannedPdf(
  book: Pick<Book, "format">,
  difficulty: Pick<BookDifficulty, "status" | "error"> | null,
): boolean {
  return (
    book.format === "pdf"
    && difficulty !== null
    && difficulty.status === "failed"
    && !!difficulty.error
    && difficulty.error.includes(SCANNED_PDF_ERROR)
  );
}

export type OpenSurface = "card" | "none";

export interface OpenSurfaceOptions {
  /** The Settings → Reading master toggle. */
  enabled: boolean;
  /** This one book's ✕ was pressed already this session. */
  sessionDismissed: boolean;
}

const CHINESE_CODES = new Set(["zh", "zho", "chi", "cmn", "yue"]);

/** By the book's own language; by its title while that isn't known yet. */
export function isChineseBook(book: Pick<Book, "title" | "language">): boolean {
  const code = book.language?.trim().toLowerCase().split(/[-_]/)[0];
  // "und" is the standard code for "not determined".
  return code && code !== "und" ? CHINESE_CODES.has(code) : /\p{Script=Han}/u.test(book.title);
}

/**
 * What clicking this book's cover should do: show the full-screen card, or
 * go straight to the reader. A Chinese book never gets the card: it is about
 * English vocabulary. Otherwise the card is a first-open-only greeting — it
 * shows once, the moment a book stops being `"unread"`, and never again for
 * that book. A book that has already been opened once (`"reading"` or
 * `"finished"`) always goes straight to the reader: whoever wants this same
 * information back goes to the book's own Details page — "已经打开过的书想
 * 再看这些数字，去书籍详情页". No difficulty data is consulted here; that
 * information belongs to what the card shows once open (see
 * `classifyOpenCardBody`), not to whether it opens at all.
 */
export function openSurface(
  book: Pick<Book, "status" | "title" | "language">,
  options: OpenSurfaceOptions,
): OpenSurface {
  if (!options.enabled || options.sessionDismissed) return "none";
  return book.status === "unread" && !isChineseBook(book) ? "card" : "none";
}

export type OpenCardBodyState =
  | "scanned"
  | "neverComputed"
  | "computing"
  | "noConclusion"
  | "insufficientRecord"
  | "ready";

/**
 * Which of the mockup's body states applies. Order matters: a scanned PDF's
 * `book_difficulty.status` is also literally `"failed"`, so the scanned
 * check must run before the generic no-conclusion one or every scanned PDF
 * would render as a plain, unexplained failure (§3, not §2c).
 *
 * `ocrAvailable` (default `true`, so existing callers/tests are unaffected)
 * is `platform.hasOcr` in practice: the OCR package/job commands this state's
 * offer depends on are compiled out on iOS/Android (D-003), so on those
 * platforms a scanned PDF must not classify as `"scanned"` at all — it falls
 * through to the plain `"noConclusion"` failure a step below, which already
 * says the book still reads normally and just has no difficulty figure,
 * instead of offering a download that can never complete.
 */
export function classifyOpenCardBody(
  book: Pick<Book, "format">,
  difficulty: BookDifficulty | null,
  passRatesSufficient: boolean,
  ocrAvailable: boolean = true,
): OpenCardBodyState {
  if (ocrAvailable && isScannedPdf(book, difficulty)) return "scanned";
  if (!difficulty || difficulty.status === "pending") return "neverComputed";
  if (difficulty.status === "running") return "computing";
  if (difficulty.status === "too_short" || difficulty.status === "unsupported" || difficulty.status === "failed") {
    return "noConclusion";
  }
  return passRatesSufficient ? "ready" : "insufficientRecord";
}

export type BandShares = readonly [number, number, number, number, number];
export type BandPassRates = readonly [number | null, number | null, number | null, number | null, number | null];

/** Each band's share of the book's total tokens (band count / totalTokens),
 *  index 0 is band 1. `[0,0,0,0,0]` for a book with no tokens counted yet. */
export function bandShares(
  difficulty: Pick<BookDifficulty, "band1" | "band2" | "band3" | "band4" | "band5" | "totalTokens">,
): BandShares {
  const total = difficulty.totalTokens;
  if (total <= 0) return [0, 0, 0, 0, 0];
  return [
    difficulty.band1 / total,
    difficulty.band2 / total,
    difficulty.band3 / total,
    difficulty.band4 / total,
    difficulty.band5 / total,
  ];
}

/**
 * Σ(band share × (1 − pass rate)) across bands 1–5 — the mockup §8 formula.
 * A band the reader has no evidence for (`null`) is treated as fully
 * unfamiliar rather than skipped: an undefined rate is not the same claim as
 * a zero one, but the card only has one number to show, and "no evidence
 * this was known" is the direction that does not overstate the reader.
 */
export function weightedHardShare(shares: BandShares, passRates: BandPassRates): number {
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    sum += shares[i] * (1 - (passRates[i] ?? 0));
  }
  return sum;
}

/** Whole-percent, "约"-prefixed rounding — the one rule every number on this
 *  card follows (mockup: "都用整数百分比，前面挂一个「约」"). */
export function roundPercent(share: number): number {
  return Math.round(share * 100);
}

export interface DisclosureRow {
  band: 1 | 2 | 3 | 4 | 5;
  bookSharePercent: number;
  /** `null` when the reader has no evidence for this band at all. */
  passRatePercent: number | null;
  contribution: number;
  /** This row's contribution relative to the largest one, 0–100. Purely for
   *  the disclosure table's relative bar — the mockup never draws an axis
   *  with units on it, only relative weight. */
  contributionWidthPercent: number;
}

export function disclosureRows(shares: BandShares, passRates: BandPassRates): DisclosureRow[] {
  const rows = ([1, 2, 3, 4, 5] as const).map((band) => {
    const share = shares[band - 1];
    const passRate = passRates[band - 1];
    const contribution = share * (1 - (passRate ?? 0));
    return {
      band,
      bookSharePercent: roundPercent(share),
      passRatePercent: passRate === null ? null : roundPercent(passRate),
      contribution,
    };
  });
  const max = Math.max(...rows.map((row) => row.contribution), 0.0001);
  return rows.map((row) => ({
    ...row,
    contributionWidthPercent: Math.round((row.contribution / max) * 100),
  }));
}

export type RidgeBarTier = "hi" | "mid" | "none";

export interface RidgeBar {
  sectionOrder: number;
  /** 24–100, the mockup's own bar-height range (never flat to zero — a
   *  section with the least hard words is still legible as a bar). */
  heightPercent: number;
  tier: RidgeBarTier;
  chapterTitle: string | null;
}

export type RidgeState =
  | { kind: "unavailable" }
  | { kind: "backfilling" }
  | { kind: "flat"; bars: RidgeBar[] }
  | { kind: "peak"; bars: RidgeBar[]; peakSectionOrder: number; peakTitle: string };

/**
 * The three-state (plus backfilling) "which chapter is hardest" block
 * (mockup §6). Three gates, in order: no usable per-section data at all
 * (PDF, or an old book still waiting on backfill); the peak isn't enough
 * above the median to call out (flat sentence instead); the peak section
 * has no chapter title that maps onto the book's own table of contents (the
 * whole block is dropped rather than naming a machine section index).
 */
/** Whitespace- and case-insensitive, because a TOC entry and the book's own
 *  metadata title routinely differ by capitalisation alone. */
function sameTitle(a: string, b: string | null | undefined): boolean {
  if (!b) return false;
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, " ");
  const left = normalize(a);
  return left.length > 0 && left === normalize(b);
}

/**
 * Pages that belong to the edition, not the story: they are full of rare
 * words and nobody is reading them for their difficulty. Whole titles only,
 * so a chapter called 「The Contents of the Box」 stays. Preface, prologue and
 * epilogue are read, so they are not here.
 */
const EDITION_PAGE =
  /^(cover|title ?page|half ?title ?page|half title|imprint|colophon|uncopyright|copyright( page| notice)?|copyright (©|\(c\)|\d).*|(table of |list of )?contents|list of illustrations|illustrations|(end|foot)?notes|index|bibliography|(the )?(full )?project gutenberg('s)?( ebook)?( of)?\b.*|(full )?licen[cs]e|transcriber['’]?s? notes?|also by\b.*|about the (author|publisher)|封面|扉页|书名页|版权(页|信息|声明)?|目录|尾注|注释|索引)$/i;

/** Fewer words than this is a divider page (「Epilogue」 alone on a leaf), where one rare word is all of it. */
const MIN_SECTION_TOKENS = 100;

function isStorySection(section: BookDifficultySection): boolean {
  return section.totalTokens >= MIN_SECTION_TOKENS
    && !EDITION_PAGE.test((section.chapterTitle ?? "").trim().replace(/\s+/g, " "));
}

const ROMAN_DIGITS: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
const ROMAN_NUMERAL = /^(c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;

const CHINESE_DIGITS = "零一二三四五六七八九";

/** 「八」「十二」「四十三」「一百零五」. */
function chineseNumber(text: string): number | null {
  const match = /^(?:([一二三四五六七八九])百)?零?(?:([一二三四五六七八九])?(十))?零?([一二三四五六七八九])?$/.exec(text.replace(/〇/g, "零").replace(/两/g, "二"));
  if (!match || !text) return null;
  const digit = (value: string | undefined) => (value ? CHINESE_DIGITS.indexOf(value) : 0);
  return digit(match[1]) * 100 + (match[3] ? (digit(match[2]) || 1) * 10 : 0) + digit(match[4]);
}

function chapterNumber(text: string): number | null {
  if (/^\d{1,3}$/.test(text)) return Number(text);
  if (!text || !ROMAN_NUMERAL.test(text)) return null;
  const digits = [...text.toLowerCase()].map((char) => ROMAN_DIGITS[char]);
  return digits.reduce((sum, digit, index) => sum + (digit < (digits[index + 1] ?? 0) ? -digit : digit), 0);
}

/**
 * The number and name a chapter's own title states: 「VIII: Salisbury」,
 * 「Chapter 8. Salisbury」, 「XLIII」. Read, never counted: prologues, parts
 * and front matter make a position in the file a wrong chapter number.
 */
export function splitChapterTitle(title: string): { number: number | null; name: string | null } {
  const text = title.trim().replace(/\s+/g, " ");
  const chinese = /^第\s*(\d{1,3}|[〇零一二两三四五六七八九十百]+)\s*[章回][\s:：.、]*(.*)$/.exec(text);
  const labelled = /^chapter\s+([0-9]+|[ivxlc]+)\b(?!\.\d)[\s.:—–-]*(.*)$/i.exec(text);
  // A lone C or L is more often an initial than a chapter; 「1.2 …」 is a section of one.
  const bare = /^(?![CL]\b\W)([0-9]+|[IVXLC]+)(?:\s*[.:—–](?!\d)\s*(.*)|)$/.exec(text);
  const match = chinese ?? labelled ?? bare;
  const number = match ? chapterNumber(match[1]) ?? (chinese ? chineseNumber(match[1]) : null) : null;
  if (!match || !number) return { number: null, name: text };
  return { number, name: match[2]?.trim() || null };
}

export function classifyRidge(
  sections: readonly BookDifficultySection[],
  book: Pick<Book, "format" | "title">,
  bookStatus: BookDifficultyStatus,
): RidgeState {
  const usable = sections.filter((section) => section.totalTokens > 0);
  if (usable.length === 0) {
    // PDFs never get section rows (write_sections skips the format
    // entirely) — that is permanent, not a wait. A non-PDF book whose whole-
    // book row is already `done` but has no section rows yet is the backfill
    // case; anything else (not computed, failed, too short) has nothing to
    // wait for either.
    if (book.format !== "pdf" && bookStatus === "done") return { kind: "backfilling" };
    return { kind: "unavailable" };
  }
  const story = usable.filter(isStorySection);
  if (story.length === 0) return { kind: "unavailable" };

  const withShare = story.map((section) => ({
    ...section,
    hardShare: (section.band4 + section.band5) / section.totalTokens,
  }));
  const sorted = [...withShare].sort((a, b) => a.hardShare - b.hardShare);
  const median = sorted[Math.floor(sorted.length / 2)].hardShare;
  const min = sorted[0].hardShare;
  const max = Math.max(...withShare.map((section) => section.hardShare));
  const range = Math.max(max - min, 0.0001);

  const bars: RidgeBar[] = withShare.map((section) => {
    const norm = (section.hardShare - min) / range;
    return {
      sectionOrder: section.sectionOrder,
      heightPercent: 24 + norm * 76,
      tier: norm >= 0.85 ? "hi" : norm >= 0.55 ? "mid" : "none",
      chapterTitle: section.chapterTitle,
    };
  });

  if (max - median < VERDICT_MARGIN) {
    // Level bars in one colour: stretching the small differences to full
    // height would draw the peak this sentence says is not there.
    return {
      kind: "flat",
      bars: bars.map((bar) => ({ ...bar, tier: "none", heightPercent: 34 + ((bar.heightPercent - 24) / 76) * 13 })),
    };
  }

  const peak = withShare.reduce((best, section) => (section.hardShare > best.hardShare ? section : best));
  // A section titled after the book itself is not a chapter name. Gutenberg
  // and similar editions open with front matter — title page, contents,
  // licence — whose TOC entry is the book's own title, and that front matter
  // is also, reliably, the densest vocabulary in the file. Naming it produced
  // 「最吃力的一段在「THE ADVENTURES OF TOM SAWYER」前后」: a sentence that
  // tells the reader nothing and points at nothing they will ever read.
  //
  // Dropped rather than downgraded to the flat sentence: "flat" asserts that
  // no chapter stands out, and here one does — we just cannot name it. The
  // mockup's own "对不上目录就整块不出现" rule already covers the untitled
  // peak below for the same reason, so this takes the same exit.
  if (!peak.chapterTitle || sameTitle(peak.chapterTitle, book.title)) {
    // Judgment call: the mockup's "对不上目录就整块不出现" rule is written
    // for this peak-naming case specifically. The flat sentence above never
    // names a chapter, so it can render even when no section in the book has
    // a title — only naming an untitled peak would produce the forbidden
    // machine index ("第 7 段").
    return { kind: "unavailable" };
  }
  return { kind: "peak", bars, peakSectionOrder: peak.sectionOrder, peakTitle: peak.chapterTitle };
}

/** Most bars the card has room for: at 2px each plus a 2px gap, more run off its edge. */
export const MAX_RIDGE_BARS = 72;

/** Merges neighbours so a long book still fits. The hardest section of each
 *  group stands for it, so the peak never disappears. */
export function fitRidgeBars(bars: readonly RidgeBar[], max = MAX_RIDGE_BARS): RidgeBar[] {
  if (bars.length <= max) return [...bars];
  return Array.from({ length: max }, (_, index) =>
    bars
      .slice(Math.floor((index * bars.length) / max), Math.floor(((index + 1) * bars.length) / max))
      .reduce((best, bar) => (bar.heightPercent > best.heightPercent ? bar : best)),
  );
}

export function estimateRemainingWords(totalTokens: number, progress: number): number {
  const clamped = Math.min(Math.max(progress, 0), 1);
  return Math.max(0, Math.round(totalTokens * (1 - clamped)));
}

/**
 * Rounded to the nearest whole hour, minimum 1. The mockup itself is
 * inconsistent between a range ("7–8 小时", §1) and a single value ("4 小时",
 * §5) for the same kind of estimate; this standardizes on one rounded point
 * value everywhere rather than carrying that inconsistency into the copy.
 */
export function formatApproxHours(words: number, wordsPerMinute: number | null): number | null {
  if (!wordsPerMinute || wordsPerMinute <= 0 || words <= 0) return null;
  return Math.max(1, Math.round(words / wordsPerMinute / 60));
}

export type ReferenceComparison = "referenceLighter" | "referenceHeavier" | "referenceSimilar";

/** Direction only, never both percentages side by side (mockup §8's "砍"
 *  list explicitly rejects a two-number comparison). */
export function referenceBookComparison(thisShare: number, referenceShare: number): ReferenceComparison {
  const verdict = difficultyVerdict(thisShare, referenceShare);
  if (verdict === "harder") return "referenceLighter";
  if (verdict === "easier") return "referenceHeavier";
  return "referenceSimilar";
}
