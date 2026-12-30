import type { ShelfChapters } from "../hooks/useShelfAutoStatus.ts";

type Run = [number, number];
type Translator = (key: string, options?: Record<string, unknown>) => string;

/** 「接着往后」 goes this far. */
export const NEXT_CHAPTERS = 20;

/** 「章」, or 「页」 for a PDF. */
export function chapterUnit(chapters: Pick<ShelfChapters, "pages">, t: Translator): string {
  return t(chapters.pages ? "shelfAuto.range.page" : "shelfAuto.range.chapter");
}

/** 「130–149、160」. */
export function formatRuns(runs: Run[], t: Translator): string {
  return runs
    .map(([first, last]) => (first === last ? String(first) : `${first}–${last}`))
    .join(t("shelfAuto.range.and"));
}

/** 「第 130–149 章」. */
export function chapterRunsLabel(chapters: Pick<ShelfChapters, "pages">, runs: Run[], t: Translator): string {
  return t(chapters.pages ? "shelfAuto.range.pages" : "shelfAuto.range.chapters", { ranges: formatRuns(runs, t) });
}

/** What of the last order is ready. */
export function readyOfOrder({ askedRanges, readyRanges }: ShelfChapters): Run[] {
  return askedRanges.flatMap(([first, last]) =>
    readyRanges
      .map(([from, to]): Run => [Math.max(first, from), Math.min(last, to)])
      .filter(([from, to]) => from <= to));
}

/** The chapters 「接着往后」 asks for, or `null` when none is left. */
export function nextRun({ next, count }: { next?: number | null; count: number }, howMany = NEXT_CHAPTERS): Run | null {
  return next ? [next, Math.min(count, next + howMany - 1)] : null;
}

/** Only digits, also when a Chinese keyboard typed them full width. */
export function chapterDigits(typed: string): string {
  return typed.normalize("NFKC").replace(/\D/g, "").slice(0, 5);
}

export type RangeProblem = "fromOne" | "pastEnd" | "swapped";

/**
 * The run between two typed numbers, or why there is none. Both `null`: a
 * number is missing, or `typing` may still change the last one.
 */
export function typedRun(first: string, last: string, count: number, typing = false): { run: Run | null; problem: RangeProblem | null } {
  const [from, to] = [first, last].map((typed) => (typed === "" ? null : Number(typed)));
  const none = (problem: RangeProblem | null) => ({ run: null, problem });
  if (from === 0 || to === 0) return none("fromOne");
  if ((from ?? 0) > count || (to ?? 0) > count) return none("pastEnd");
  if (from === null || to === null) return none(null);
  // 「8」 to 「1」 may still become 「15」, 「200」 to 「2」 「230」.
  if (to < from) return none(typing && to * 10 <= count ? null : "swapped");
  return { run: [from, to], problem: null };
}
