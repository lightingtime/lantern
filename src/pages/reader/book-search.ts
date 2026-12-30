/**
 * Pure logic for the P1.2 book search panel — kept separate from
 * `BookSearchPanel.tsx` so the scope-filtering and CFI-containment math can
 * be unit tested without a live `view.search()` generator or a mounted
 * component. The engine (`view.search()`) already groups matches by chapter
 * as it streams them (see `FoliateSearchYield` in `foliate-types.ts`), so
 * there is no separate "group by chapter" step here — the interesting logic
 * starts once those groups exist.
 */
import { parseTextLocation } from "../../components/text-book-location.ts";
import type { FoliateSearchHit } from "./foliate-types";

/** Minimal shape of foliate-js's vendored `epubcfi.js` needed for containment checks. */
export interface CfiModule {
  parse?(cfi: string): unknown;
  collapse(cfi: unknown, toEnd?: boolean): unknown;
  compare(left: unknown, right: unknown): number;
}

export type BookSearchScope = "book" | "highlights" | "vocab";

/** One chapter's worth of search hits, as accumulated from `view.search()`'s yields. */
export interface SearchChapterGroup {
  label: string;
  hits: FoliateSearchHit[];
}

/** An empty/whitespace-only query is a no-op, not a full-book scan. */
export function isSearchableQuery(query: string): boolean {
  return query.trim().length > 0;
}

type Bounds<T> = { start: T; end: T };
type Scoped = Exclude<BookSearchScope, "book">;
type Compare<T> = (a: T, b: T) => number;

// The last eligible start carries the furthest end of any one eligible mark.
// This never joins adjacent or overlapping highlights into a larger range.
function intervalIndex<T>(marks: Bounds<T>[], compare: Compare<T>) {
  marks.sort((a, b) => compare(a.start, b.start));
  const ends: T[] = [];
  for (const { end } of marks) {
    const prev = ends[ends.length - 1];
    ends.push(ends.length && compare(prev, end) > 0 ? prev : end);
  }
  return (hit: Bounds<T>, compareHit: Compare<T> = compare) => {
    let lo = 0;
    let hi = marks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (compareHit(marks[mid].start, hit.start) <= 0) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && compareHit(ends[lo - 1], hit.end) >= 0;
  };
}

function textMatcher(locations: readonly string[], scope: Scoped) {
  const marks = locations.map(parseTextLocation).filter((mark) => mark !== null);
  const matches = intervalIndex<number>(marks, (a, b) => a - b);
  return (value: string) => {
    const hit = parseTextLocation(value);
    // Vocab needs overlap, so a mark may start as late as the hit's end.
    return hit && matches(scope === "vocab" ? { start: hit.end, end: hit.start } : hit);
  };
}

type CfiBounds = Bounds<unknown> & { ordered: boolean };

// Foliate treats an omitted text offset as equal to every offset at that
// step. Keep these out of the sort, but still compare their parsed bounds.
function preparePoint(point: unknown, whole: boolean): boolean | null {
  if (!Array.isArray(point)) return false;
  let ordered = true;
  for (const path of point) {
    for (const step of path) {
      // Foliate's string round trip can change these steps. Defer to it.
      if (!Number.isSafeInteger(step.index) ||
          (step.offset != null && !Number.isSafeInteger(step.offset)) ||
          (step.side != null && step.side !== "a" && step.side !== "b")) return null;
      // String collapse drops offsets on even steps. Mirror that on the
      // freshly parsed steps except for vocab hits, compared as written.
      if (step.index % 2 === 0 && step.offset != null) {
        if (whole) ordered = false;
        else delete step.offset;
      }
    }
    const last = path[path.length - 1];
    if (last?.index % 2 && !Number.isSafeInteger(last.offset)) ordered = false;
  }
  return ordered;
}

function cfiBounds(value: string, cfi: CfiModule, whole = false): CfiBounds | null {
  let parsed: unknown;
  try {
    parsed = cfi.parse?.(value) ?? value;
    if (whole && typeof parsed === "string") return { start: value, end: value, ordered: false };
    const start = cfi.collapse(parsed);
    const end = cfi.collapse(parsed, true);
    const orderedStart = preparePoint(start, whole);
    const orderedEnd = preparePoint(end, whole);
    if (orderedStart === null || orderedEnd === null) {
      if (whole) return { start: parsed, end: parsed, ordered: false };
      return { start: cfi.collapse(value), end: cfi.collapse(value, true), ordered: false };
    }
    return { start, end, ordered: orderedStart && orderedEnd };
  } catch {
    // A malformed range can still compare by start alone in vocab scope.
    return whole && parsed ? { start: parsed, end: parsed, ordered: false } : null;
  }
}

function cfiMatcher(locations: readonly string[], scope: Scoped, cfi: CfiModule) {
  const marks = locations.map((value) => cfiBounds(value, cfi)).filter((mark) => mark !== null);
  const fallback = marks.filter((mark) => !mark.ordered);
  const indexed = intervalIndex(marks.filter((mark) => mark.ordered), cfi.compare);
  return (value: string) => {
    const hit = cfiBounds(value, cfi, scope === "vocab");
    if (!hit) return false;
    // Foliate orders whole vocab hits by start, then end on a tie.
    const compare = scope === "vocab"
      ? (point: unknown) => cfi.compare(point, hit.start) || cfi.compare(point, hit.end)
      : cfi.compare;
    if (hit.ordered && indexed(hit, compare)) return true;
    return (hit.ordered ? fallback : marks).some((mark) => {
      try {
        return compare(mark.start, hit.start) <= 0 && compare(mark.end, hit.end) >= 0;
      } catch {
        return false;
      }
    });
  };
}

export function cfiFallsWithin(hitCfi: string, location: string, cfi: CfiModule): boolean {
  return cfiMatcher([location], "highlights", cfi)(hitCfi);
}

// Both readers append immutable chapter groups. Keep their filtered copies
// only for this scope, so streaming another chapter never reparses old hits.
function groupFilter(matches: (value: string) => boolean | null) {
  const cache = new WeakMap<SearchChapterGroup, SearchChapterGroup>();
  return (groups: readonly SearchChapterGroup[]) => groups.map((group) => {
    let result = cache.get(group);
    if (!result) {
      result = { label: group.label, hits: group.hits.filter(({ cfi }) => matches(cfi)) };
      cache.set(group, result);
    }
    return result;
  }).filter((group) => group.hits.length > 0);
}

export function createSearchFilter(scope: BookSearchScope, locations: readonly string[], cfi: CfiModule | null) {
  const textGroups = new WeakMap<SearchChapterGroup, boolean>();
  function hasTextHits(group: SearchChapterGroup) {
    const cached = textGroups.get(group);
    if (cached !== undefined) return cached;
    const result = group.hits.some((hit) => hit.cfi.startsWith("textloc:"));
    textGroups.set(group, result);
    return result;
  }
  let text: ReturnType<typeof groupFilter> | undefined;
  let epub: ReturnType<typeof groupFilter> | undefined;
  return (groups: SearchChapterGroup[]) => {
    if (scope === "book") return groups;
    if (!groups.length || !locations.length) return [];
    if (groups.some(hasTextHits)) {
      text ??= groupFilter(textMatcher(locations, scope));
      return text(groups);
    }
    if (!cfi) return [];
    epub ??= groupFilter(cfiMatcher(locations, scope, cfi));
    return epub(groups);
  };
}

export function filterTextGroupsByScope(
  groups: readonly SearchChapterGroup[],
  locations: readonly string[],
  scope: Scoped = "vocab",
): SearchChapterGroup[] {
  if (!groups.length || !locations.length) return [];
  return groupFilter(textMatcher(locations, scope))(groups);
}

export function filterGroupsByScope(
  groups: readonly SearchChapterGroup[],
  scope: BookSearchScope,
  locations: readonly string[],
  cfi: CfiModule,
): SearchChapterGroup[] {
  if (scope === "book") return groups.map(({ label, hits }) => ({ label, hits: [...hits] }));
  if (!groups.length || !locations.length) return [];
  return groupFilter(cfiMatcher(locations, scope, cfi))(groups);
}

/** Total hit count across every chapter group — the result-count line in the panel. */
export function countHits(groups: readonly SearchChapterGroup[]): number {
  return groups.reduce((total, group) => total + group.hits.length, 0);
}

/**
 * The hit 「下一个」 (`step` 1) or 「上一个」 (`step` -1) lands on, in reading
 * order across chapters, wrapping at either end. With no current hit — or one
 * the scope filter has since hidden — 下一个 starts at the first and 上一个 at
 * the last. `null` when there is nothing to step through.
 */
export function stepSearchHit(
  groups: readonly SearchChapterGroup[],
  current: string | null,
  step: 1 | -1,
): string | null {
  const cfis = groups.flatMap((group) => group.hits.map((hit) => hit.cfi));
  if (cfis.length === 0) return null;
  const at = current === null ? -1 : cfis.indexOf(current);
  if (at < 0) return step === 1 ? cfis[0] : cfis[cfis.length - 1];
  return cfis[(at + step + cfis.length) % cfis.length];
}

/** 1-based position of `current` among the shown hits, or 0 when it is not one of them. */
export function searchHitPosition(groups: readonly SearchChapterGroup[], current: string | null): number {
  if (current === null) return 0;
  let seen = 0;
  for (const group of groups) {
    for (const hit of group.hits) {
      seen += 1;
      if (hit.cfi === current) return seen;
    }
  }
  return 0;
}

export interface SearchExcerptParts {
  pre: string;
  match: string;
  post: string;
}

/** Defensive normalization of the engine's excerpt shape — `pre`/`match`/`post` render as plain text with `match` emphasized. */
export function normalizeExcerpt(
  excerpt: { pre?: string; match?: string; post?: string } | null | undefined,
): SearchExcerptParts {
  return {
    pre: excerpt?.pre ?? "",
    match: excerpt?.match ?? "",
    post: excerpt?.post ?? "",
  };
}
