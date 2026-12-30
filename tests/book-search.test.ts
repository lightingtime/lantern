import assert from "node:assert/strict";
import test from "node:test";

import {
  cfiFallsWithin,
  countHits,
  filterGroupsByScope,
  isSearchableQuery,
  normalizeExcerpt,
  searchHitPosition,
  stepSearchHit,
  type SearchChapterGroup,
} from "../src/pages/reader/book-search.ts";
import type { CfiModule } from "../src/pages/reader/book-search.ts";

// The containment check is exercised against the real vendored CFI module
// (pure string parsing, no DOM) rather than a stand-in, so the range/point
// math in the test matches what the reader actually compares in production.
const cfi = await import("../public/foliate-js/epubcfi.js") as unknown as CfiModule;

const hit = (offset: number): { cfi: string; excerpt: { pre: string; match: string; post: string } } => ({
  cfi: `epubcfi(/6/14!/4/2/3:${offset})`,
  excerpt: { pre: "…", match: "word", post: "…" },
});

const RANGE_5_20 = "epubcfi(/6/14!/4/2,/3:5,/3:20)";
const POINT_10 = "epubcfi(/6/14!/4/2/3:10)";

test("isSearchableQuery rejects empty and whitespace-only queries", () => {
  assert.equal(isSearchableQuery(""), false);
  assert.equal(isSearchableQuery("   "), false);
  assert.equal(isSearchableQuery("  a "), true);
});

test("cfiFallsWithin: a point inside a range CFI is contained", () => {
  assert.equal(cfiFallsWithin(hit(10).cfi, RANGE_5_20, cfi), true);
});

test("cfiFallsWithin: a point outside a range CFI is not contained", () => {
  assert.equal(cfiFallsWithin(hit(30).cfi, RANGE_5_20, cfi), false);
  assert.equal(cfiFallsWithin(hit(1).cfi, RANGE_5_20, cfi), false);
});

test("cfiFallsWithin: the range's own boundaries are inclusive", () => {
  assert.equal(cfiFallsWithin("epubcfi(/6/14!/4/2/3:5)", RANGE_5_20, cfi), true);
  assert.equal(cfiFallsWithin("epubcfi(/6/14!/4/2/3:20)", RANGE_5_20, cfi), true);
});

test("cfiFallsWithin: a point CFI (vocab) matches only the exact point", () => {
  assert.equal(cfiFallsWithin(POINT_10, POINT_10, cfi), true);
  assert.equal(cfiFallsWithin(hit(11).cfi, POINT_10, cfi), false);
});

test("cfiFallsWithin: an unparsable location is never a match", () => {
  assert.equal(cfiFallsWithin(POINT_10, "not a cfi", cfi), false);
});

const groups: SearchChapterGroup[] = [
  { label: "Chapter 1", hits: [hit(10), hit(30)] },
  { label: "Chapter 2", hits: [hit(10)] },
];

test("filterGroupsByScope: 'book' scope is the identity (but a fresh copy)", () => {
  const result = filterGroupsByScope(groups, "book", [], cfi);
  assert.deepEqual(result, groups);
  assert.notEqual(result, groups);
});

test("filterGroupsByScope: 'highlights' scope keeps only hits inside a highlight range, drops empty chapters", () => {
  const result = filterGroupsByScope(groups, "highlights", [RANGE_5_20], cfi);
  assert.deepEqual(result, [
    { label: "Chapter 1", hits: [hit(10)] },
    { label: "Chapter 2", hits: [hit(10)] },
  ]);
});

test("filterGroupsByScope: 'vocab' scope matches a point CFI and nothing else", () => {
  const result = filterGroupsByScope(groups, "vocab", [POINT_10], cfi);
  assert.deepEqual(result, [
    { label: "Chapter 1", hits: [hit(10)] },
    { label: "Chapter 2", hits: [hit(10)] },
  ]);
});

test("filterGroupsByScope: no scope locations at all leaves nothing", () => {
  assert.deepEqual(filterGroupsByScope(groups, "highlights", [], cfi), []);
});

test("countHits sums hits across all groups", () => {
  assert.equal(countHits(groups), 3);
  assert.equal(countHits([]), 0);
});

test("normalizeExcerpt fills in missing pieces as empty strings", () => {
  assert.deepEqual(normalizeExcerpt({ pre: "a", match: "b", post: "c" }), { pre: "a", match: "b", post: "c" });
  assert.deepEqual(normalizeExcerpt(undefined), { pre: "", match: "", post: "" });
  assert.deepEqual(normalizeExcerpt({ match: "only" }), { pre: "", match: "only", post: "" });
});

test("highlight search requires both ends of a range hit inside one highlight", () => {
  const range = (start: number, end: number) => ({
    ...hit(start), cfi: `epubcfi(/6/14!/4/2,/3:${start},/3:${end})`,
  });
  const hits = [range(1, 3), range(3, 10), range(1, 2), range(5, 8), range(2, 5), range(3, 4)];
  const result = filterGroupsByScope([{ label: "One", hits }], "highlights", [range(2, 5).cfi], cfi);
  assert.deepEqual(result[0].hits, [range(2, 5), range(3, 4)]);
  assert.equal(cfiFallsWithin(range(2, 5).cfi, hit(2).cfi, cfi), false);
});

test("highlight search collapses each hit and highlight only once per endpoint", () => {
  let collapses = 0;
  const counted = {
    compare: cfi.compare,
    collapse(value: string, toEnd?: boolean) {
      collapses++;
      return cfi.collapse(value, toEnd);
    },
  };
  const locations = [RANGE_5_20, POINT_10, hit(30).cfi];
  const misses = [{ label: "One", hits: [hit(40), hit(50)] }];
  assert.deepEqual(filterGroupsByScope(misses, "highlights", locations, counted), []);
  assert.equal(collapses, 2 * (locations.length + misses[0].hits.length));
});

const stepGroups: SearchChapterGroup[] = [
  { label: "I", hits: [{ cfi: "a", excerpt: { pre: "", match: "x", post: "" } }, { cfi: "b", excerpt: { pre: "", match: "x", post: "" } }] },
  { label: "II", hits: [{ cfi: "c", excerpt: { pre: "", match: "x", post: "" } }] },
];

test("next and previous walk hits in reading order across chapters and wrap", () => {
  assert.equal(stepSearchHit(stepGroups, "a", 1), "b");
  assert.equal(stepSearchHit(stepGroups, "b", 1), "c");
  assert.equal(stepSearchHit(stepGroups, "c", 1), "a");
  assert.equal(stepSearchHit(stepGroups, "a", -1), "c");
  assert.equal(stepSearchHit(stepGroups, "c", -1), "b");
});

test("with no current hit, or one the scope hid, next starts at the first and previous at the last", () => {
  assert.equal(stepSearchHit(stepGroups, null, 1), "a");
  assert.equal(stepSearchHit(stepGroups, null, -1), "c");
  assert.equal(stepSearchHit(stepGroups, "gone", 1), "a");
  assert.equal(stepSearchHit([], null, 1), null);
});

test("the position counts hits across chapters, 0 when the current hit is not shown", () => {
  assert.equal(searchHitPosition(stepGroups, "c"), 3);
  assert.equal(searchHitPosition(stepGroups, "a"), 1);
  assert.equal(searchHitPosition(stepGroups, "gone"), 0);
  assert.equal(searchHitPosition(stepGroups, null), 0);
});
