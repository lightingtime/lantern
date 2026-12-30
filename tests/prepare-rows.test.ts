import assert from "node:assert/strict";
import test from "node:test";

import type { ShelfAutoView } from "../src/hooks/useShelfAutoStatus.ts";
import { actOnPrepareRow, prepareRows } from "../src/utils/prepareRows.ts";
import zh from "../src/i18n/zh.json" with { type: "json" };

const t = (key: string, options: Record<string, unknown> = {}) =>
  ((zh as Record<string, string>)[key] ?? String(options.defaultValue ?? key)).replace(/\{\{(\w+)\}\}/g, (_, name) => String(options[name]));
const rows = (view: Partial<ShelfAutoView> | null, next: number | null, count = 364, pages = false) =>
  prepareRows(view as ShelfAutoView | null, { pages, count, next }, t, "zh")
    .map((group) => group.map(({ id, label, hint }) => [id, label, hint].filter(Boolean).join(" | ")));
const chapters = { pages: false, count: 364, ready: 8, readyRanges: [], askedRanges: [], total: 20, done: 8 };

test("a book nobody asked for: whole, 20, 50, choose", () => {
  assert.deepEqual(rows(null, 130), [
    ["prepare:all | 整理整本书 | 第 1–364 章", "prepare:130-149 | 往后 20 章 | 第 130–149 章", "prepare:130-179 | 往后 50 章 | 第 130–179 章"],
    ["prepare:choose | 选择章节…"],
  ]);
  assert.deepEqual(rows(null, 355)[0].slice(1), ["prepare:355-364 | 往后 10 章 | 第 355–364 章"], "20 and 50 are the same ten");
  assert.deepEqual(rows(null, null), [["prepare:all | 整理整本书 | 第 1–364 章"], ["prepare:choose | 选择章节…"]]);
  assert.deepEqual(rows(null, 3, 300, true)[1], ["prepare:choose | 选择页码…"]);
});

test("no numbers without an index, or for a book of one chapter", () => {
  assert.deepEqual(rows(null, 1, 1), [["prepare:all | 整理整本书"]]);
  assert.deepEqual(prepareRows(null, null, t, "zh").flat().map(({ id }) => id), ["prepare:all"]);
});

test("under way it can be paused, paused it goes on, and the whole book takes in every range", () => {
  const running = rows({ state: "running", chapters: { ...chapters, current: 138 } }, 150);
  assert.deepEqual(running[0], ["prepare:pause | 暂停 | 正在做第 138 章"]);
  assert.equal(running[1][1], "prepare:150-169 | 接着往后 20 章 | 第 150–169 章");
  const paused = rows({ state: "queued", paused: true, chapters }, 150);
  assert.deepEqual(paused[0], ["prepare:goOn | 继续 | 已暂停 8/20 章"]);
  assert.deepEqual(rows({ state: "running", wholeBook: true }, 150), [["prepare:pause | 暂停"], ["prepare:all | 整理整本书 | 第 1–364 章"]]);
  assert.equal(rows({ state: "running", wholeBook: true, paused: true }, 150).length, 3);
});

test("a line does what its id says", () => {
  const log: unknown[] = [];
  const does = {
    pause: () => log.push("pause"),
    goOn: () => log.push("goOn"),
    choose: () => log.push("choose"),
    prepare: (chapters: [number, number] | null) => log.push(chapters),
  };
  for (const id of ["pause", "goOn", "choose", "all", "130-149", "group-0", ""]) actOnPrepareRow(`prepare:${id}`, does);
  assert.deepEqual(log, ["pause", "goOn", "choose", null, [130, 149]]);
});
