import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { shelfAutoView, showsShelfAutoLine, type ShelfAutoStatus, type ShelfChapters } from "../src/hooks/useShelfAutoStatus.ts";
import { chapterDigits, chapterRunsLabel, nextRun, readyOfOrder, typedRun } from "../src/utils/shelfChapters.ts";

const copy = JSON.parse(readFileSync(new URL("../src/i18n/zh.json", import.meta.url), "utf8"));
const t = (key: string, values?: Record<string, unknown>) =>
  copy[key].replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(values?.[name]));

const chapters: ShelfChapters = {
  pages: false,
  count: 364,
  ready: 12,
  readyRanges: [[1, 3], [130, 137], [160, 160]],
  askedRanges: [[130, 149], [155, 170]],
  total: 36,
  done: 9,
  next: 150,
};

test("what of an order is ready is told apart from what was ready before", () => {
  assert.deepEqual(readyOfOrder(chapters), [[130, 137], [160, 160]]);
  assert.equal(chapterRunsLabel(chapters, readyOfOrder(chapters), t), "第 130–137、160 章");
  assert.equal(chapterRunsLabel({ pages: true }, [[4, 9]], t), "第 4–9 页");
});

test("going on stops at the last chapter, and there is nothing after it", () => {
  assert.deepEqual(nextRun(chapters), [150, 169]);
  assert.deepEqual(nextRun({ next: 360, count: 364 }), [360, 364]);
  assert.equal(nextRun({ count: 364 }), null);
});

test("a paused book stays paused while background work is held", () => {
  const status: ShelfAutoStatus = { bookId: "book", state: "queued", items: [], paused: true, chapters };
  const hold = { kind: "quota" } as never;
  assert.equal(shelfAutoView(status, hold).state, "queued");
  assert.equal(shelfAutoView({ ...status, paused: false }, hold).state, "failed");
  assert.ok(showsShelfAutoLine(shelfAutoView({ ...status, state: "done" }, null), true), "also of a book being read");
});

test("two typed numbers make a run, or say what is wrong with them", () => {
  const of = (first: string, last: string) => typedRun(first, last, 364);
  assert.deepEqual(of("200", "230"), { run: [200, 230], problem: null });
  assert.deepEqual(of("7", "7").run, [7, 7]);
  for (const [first, last] of [["", ""], ["200", ""], ["", "9"]]) {
    assert.deepEqual(of(first, last), { run: null, problem: null }, `${first}-${last}`);
  }
  assert.equal(of("230", "200").problem, "swapped");
  assert.equal(of("100", "20").problem, "swapped");
  assert.equal(typedRun("200", "2", 364, true).problem, null, "it may become 230");
  assert.equal(typedRun("8", "1", 364, true).problem, null, "it may become 15");
  assert.equal(typedRun("230", "200", 364, true).problem, "swapped", "nothing longer is in the book");
  assert.equal(of("350", "400").problem, "pastEnd");
  assert.equal(of("0", "").problem, "fromOne");
  assert.equal(chapterDigits("１３a0"), "130");
});
