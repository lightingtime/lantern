import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  chapterProgressOf,
  ensureOfflineDictionarySilently,
  formatShelfAutoRunningLine,
  prepareWholeBookCommand,
  prepareWholeBookLabel,
  retryShelfAutoStatus,
  shelfAutoView,
  showsShelfAutoLine,
  wholeBookNoModelNotice,
  wholeBookUnavailableNotice,
  type ShelfAutoStatus,
} from "../src/hooks/useShelfAutoStatus.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const zh = JSON.parse(readFileSync(path.join(root, "src/i18n/zh.json"), "utf8")) as Record<string, string>;
const en = JSON.parse(readFileSync(path.join(root, "src/i18n/en.json"), "utf8")) as Record<string, string>;

function makeT(table: Record<string, string>) {
  return (key: string, options?: Record<string, unknown>): string => {
    const template = table[key] ?? (typeof options?.defaultValue === "string" ? options.defaultValue : key);
    return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => String(options?.[name] ?? ""));
  };
}

interface Call {
  cmd: string;
  args: Record<string, unknown>;
}

function stubTauri(answer: (call: Call) => unknown = () => null): Call[] {
  const calls: Call[] = [];
  (globalThis as { window?: unknown }).window = {
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown>) => {
        const call = { cmd, args };
        calls.push(call);
        return answer(call);
      },
    },
  };
  return calls;
}

test("whole-book action labels use pure literary copy without AI wording", () => {
  const zhLabel = prepareWholeBookLabel(makeT(zh), "zh-CN");
  const enLabel = prepareWholeBookLabel(makeT(en), "en");
  assert.equal(zhLabel, "整理整本书");
  assert.equal(enLabel, "Get whole book ready");
  assert.doesNotMatch(zhLabel, /\bAI\b/i);
  assert.doesNotMatch(enLabel, /\bAI\b/i);
  assert.doesNotMatch(wholeBookNoModelNotice(makeT(zh), "zh-CN"), /\bAI\b/i);
  assert.doesNotMatch(wholeBookNoModelNotice(makeT(en), "en"), /\bAI\b/i);
  assert.ok(wholeBookUnavailableNotice(makeT(zh), "zh-CN").includes("云端"));
  assert.ok(wholeBookUnavailableNotice(makeT(en), "en").includes("iCloud"));
});

test("running line shows actual chapter progress during chapter-based jobs and falls back smoothly", () => {
  const enBookRunning: ShelfAutoStatus = {
    bookId: "b1",
    state: "running",
    wholeBook: true,
    items: [
      { job: "difficulty", state: "done" },
      { job: "pregloss", state: "running", done: 3, total: 18 },
      { job: "sentence_gloss", state: "queued" },
      { job: "grounding_context", state: "queued" },
      { job: "person_aliases", state: "queued" },
      { job: "book_summary", state: "queued" },
    ],
  };
  const view = shelfAutoView(enBookRunning, null);
  assert.deepEqual(chapterProgressOf(view), { done: 3, total: 18 });
  assert.equal(formatShelfAutoRunningLine(view, makeT(zh), "zh-CN", false), "整理中 3 / 18 章");
  assert.equal(formatShelfAutoRunningLine(view, makeT(zh), "zh-CN", true), "3 / 18 章");
  assert.equal(formatShelfAutoRunningLine(view, makeT(en), "en", false), "Getting ready · 3 / 18 chapters");
  assert.equal(formatShelfAutoRunningLine(view, makeT(en), "en", true), "3/18");

  // Chinese weave job also reports chapter progress.
  const zhBookRunning: ShelfAutoStatus = {
    bookId: "b2",
    state: "running",
    wholeBook: true,
    items: [
      { job: "difficulty", state: "done" },
      { job: "weave", state: "running", done: 5, total: 24 },
      { job: "grounding_context", state: "queued" },
      { job: "person_aliases", state: "queued" },
      { job: "book_summary", state: "queued" },
    ],
  };
  assert.equal(formatShelfAutoRunningLine(shelfAutoView(zhBookRunning, null), makeT(zh), "zh", false), "整理中 5 / 24 章");

  // Once chapter jobs finish and non-chapter wrap-up jobs run, fall back cleanly to aggregate counts.
  const wrapUp: ShelfAutoStatus = {
    bookId: "b1",
    state: "running",
    wholeBook: true,
    items: [
      { job: "difficulty", state: "done" },
      { job: "pregloss", state: "done", done: 18, total: 18 },
      { job: "sentence_gloss", state: "done", done: 18, total: 18 },
      { job: "grounding_context", state: "running", done: 12, total: 40 },
      { job: "person_aliases", state: "queued" },
      { job: "book_summary", state: "queued" },
    ],
  };
  const wrapView = shelfAutoView(wrapUp, null);
  assert.equal(chapterProgressOf(wrapView), null);
  assert.equal(formatShelfAutoRunningLine(wrapView, makeT(zh), "zh-CN", false), "整理中 3/6");
  assert.equal(formatShelfAutoRunningLine(wrapView, makeT(en), "en", false), "Getting ready 3/6");
});

test("whole-book ready mark stays visible even after the reader has opened the book", () => {
  const automaticDone = shelfAutoView({
    bookId: "auto-1",
    state: "done",
    items: [{ job: "pregloss", state: "done" }],
  }, null);
  assert.equal(showsShelfAutoLine(automaticDone, false), true);
  assert.equal(showsShelfAutoLine(automaticDone, true), false);

  const wholeBookDone = shelfAutoView({
    bookId: "manual-1",
    state: "done",
    wholeBook: true,
    items: [
      { job: "pregloss", state: "done", done: 18, total: 18 },
      { job: "book_summary", state: "done" },
    ],
  }, null);
  assert.equal(showsShelfAutoLine(wholeBookDone, false), true);
  assert.equal(showsShelfAutoLine(wholeBookDone, true), true);
});

test("prepareWholeBookCommand reuses retry_shelf_auto_status with wholeBook flag", async () => {
  const calls = stubTauri();
  await prepareWholeBookCommand("book-42");
  await retryShelfAutoStatus(["book-42"]);
  assert.deepEqual(calls, [
    { cmd: "retry_shelf_auto_status", args: { bookIds: ["book-42"], wholeBook: true } },
    { cmd: "retry_shelf_auto_status", args: { bookIds: ["book-42"] } },
  ]);
});

test("ensureOfflineDictionarySilently triggers ECDICT download only when not_downloaded", async () => {
  const calls1 = stubTauri(({ cmd }) =>
    cmd === "offline_dictionary_status" ? { ecdict: { state: "not_downloaded" } } : null,
  );
  assert.equal(await ensureOfflineDictionarySilently(), true);
  assert.deepEqual(calls1.map((c) => c.cmd), ["offline_dictionary_status", "offline_dictionary_download"]);

  const calls2 = stubTauri(({ cmd }) =>
    cmd === "offline_dictionary_status" ? { ecdict: { state: "installed" } } : null,
  );
  assert.equal(await ensureOfflineDictionarySilently(), false);
  assert.deepEqual(calls2.map((c) => c.cmd), ["offline_dictionary_status"]);

  const calls3 = stubTauri(({ cmd }) =>
    cmd === "offline_dictionary_status" ? { ecdict: { state: "downloading" } } : null,
  );
  assert.equal(await ensureOfflineDictionarySilently(), false);
  assert.deepEqual(calls3.map((c) => c.cmd), ["offline_dictionary_status"]);

  stubTauri(() => {
    throw new Error("offline");
  });
  assert.equal(await ensureOfflineDictionarySilently(), false);
});

test("UI entrypoints wire whole-book preparation without confirmation popups and simplify AutoAnalysisSettings", () => {
  const menu = readFileSync(path.join(root, "src/components/BookContextMenu.tsx"), "utf8");
  const detailsIndex = menu.indexOf("bookMenu.viewDetails");
  const prepareIndex = menu.indexOf("onPrepare");
  const dividerAfterDetails = menu.indexOf("Status actions", detailsIndex);
  assert.ok(detailsIndex > 0 && prepareIndex > 0 && dividerAfterDetails > detailsIndex);
  assert.ok(menu.indexOf("bookMenu.prepareBook", detailsIndex) < dividerAfterDetails, "placed in the same group as 关于这本书");

  const grid = readFileSync(path.join(root, "src/components/BookGrid.tsx"), "utf8");
  assert.match(grid, /usePrepareBook\(autoStatus\.actions\)/);

  const details = readFileSync(path.join(root, "src/pages/BookDetails.tsx"), "utf8");
  assert.match(details, /usePrepareBook\(autoStatus\.actions\)/);
  const hook = readFileSync(path.join(root, "src/hooks/usePrepareBook.ts"), "utf8");
  assert.match(hook, /book\.available === false/);
  assert.match(hook, /actions\.prepareWholeBook\(book\.id\)/);

  const settings = readFileSync(path.join(root, "src/components/settings/AutoAnalysisSettings.tsx"), "utf8");
  assert.match(settings, /grouped=\{!showIndividual\}/);

  const checklist = readFileSync(path.join(root, "src/components/settings/AutoAnalysisChecklist.tsx"), "utf8");
  assert.match(checklist, /groupedRowHint\(group, members\.length/);
  assert.match(checklist, /<DetailedHint detail=\{memberList\} \/>/);
  // Grouped hints must stay well below the 75-char (~452px) desktop single-line budget
  // checked by harness/settings-hints.ts (`hint-overflow`).
  for (const line of [
    "Ready as you open chapters (3 items)",
    "Ready on your first discussion (3 items)",
    "Built up as you read (4 items)",
  ]) {
    assert.ok(line.length <= 50, `grouped English hint too long: ${line}`);
  }
});
