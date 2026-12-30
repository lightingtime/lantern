import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { formatShelfAutoDoneLine, formatShelfCardProgress, shelfAutoView, type ShelfAutoItem } from "../src/hooks/useShelfAutoStatus.ts";

function line(items: ShelfAutoItem[], compact = false, language = "zh") {
  const view = shelfAutoView({ bookId: "book", state: "running", wholeBook: true, items }, null);
  const copy = JSON.parse(readFileSync(new URL(`../src/i18n/${language}.json`, import.meta.url), "utf8"));
  return formatShelfCardProgress(view, (key, values) =>
    copy[key].replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(values?.[name])), language, compact);
}

test("the shelf names each English pass when the chapter counter starts over", () => {
  const words: ShelfAutoItem = { job: "pregloss", state: "running", done: 35, total: 36 };
  const sentences: ShelfAutoItem = { job: "sentence_gloss", state: "running", total: 36 };
  assert.equal(line([words]), "难词预注 35/36 章");
  assert.equal(line([words], true), "预注 35/36");
  assert.equal(line([{ ...words, state: "done", done: 36 }, sentences]), "难句译文 0/36 章");
  const screenshot: ShelfAutoItem[] = [
    { job: "difficulty", state: "done" },
    { ...words, state: "done", done: 36 },
    { ...sentences, done: 8 },
    { job: "grounding_context", state: "queued", done: 147, total: 685 },
    { job: "person_aliases", state: "queued" },
    { job: "book_summary", state: "done" },
  ];
  assert.equal(line(screenshot), "难句译文 8/36 章");
  assert.equal(line(screenshot, true), "译文 8/36");
  assert.equal(line(screenshot, false, "en"), "Translations 8/36 ch.");
  assert.equal(line(screenshot, true, "en"), "Lines 8/36");
  assert.equal(line([words], false, "en"), "Glosses 35/36 ch.");
  assert.equal(line([words], true, "en"), "Gloss 35/36");
});

test("the shelf falls back to item counts after chapter work", () => {
  assert.equal(line([
    { job: "sentence_gloss", state: "done", done: 36, total: 36 },
    { job: "grounding_context", state: "running", done: 147, total: 685 },
  ]), "整理中 1/2");
  assert.equal(line([{ job: "weave", state: "running", done: 2, total: 9 }]), "整理中 2 / 9 章");
});

test("a book waiting for its next try reads as stopped only while the model needs the reader", () => {
  const status = {
    bookId: "book",
    state: "retrying" as const,
    items: [{ job: "weave", state: "done" as const }, { job: "grounding_context", state: "retrying" as const }],
  };
  assert.equal(shelfAutoView(status, null).state, "retrying");
  assert.equal(shelfAutoView(status, null).finished, 1);
  const hold = { profileId: "p", label: "Claude", provider: "anthropic", model: "m", site: null, kind: "quota", status: 402, retryAt: null };
  assert.equal(shelfAutoView(status, hold).state, "failed");
});

test("a finished book says what it goes without, and never adds passages to chapters", () => {
  const copy = JSON.parse(readFileSync(new URL("../src/i18n/zh.json", import.meta.url), "utf8"));
  const done = (items: ShelfAutoItem[], compact = false) =>
    formatShelfAutoDoneLine(shelfAutoView({ bookId: "book", state: "done", items }, null), (key, values) =>
      (copy[key] ?? copy[`${key}_other`]).replace(/\{\{(\w+)\}\}/g, (_: string, name: string) => String(values?.[name])), compact);
  const passages: ShelfAutoItem = { job: "grounding_context", state: "skipped", done: 88, total: 100 };
  const chapters: ShelfAutoItem = { job: "pregloss", state: "skipped", done: 28, total: 30 };
  assert.equal(done([{ job: "weave", state: "done" }]), "整理好了");
  assert.equal(done([passages]), "整理好了，跳过 12 段");
  assert.equal(done([chapters]), "整理好了，跳过 2 章");
  assert.equal(done([passages, chapters]), "整理好了，有跳过");
  assert.equal(done([{ job: "person_aliases", state: "skipped" }]), "整理好了，有跳过");
  assert.equal(done([passages], true), "整理好了");
});
