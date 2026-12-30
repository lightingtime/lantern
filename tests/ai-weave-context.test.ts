import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { weaveWrapperAttributes } from "../src/components/weave.ts";
import { weaveContextOfRange } from "../src/components/reader-interaction.ts";
import { composerQuoteFromHandoff, handoffFromInteraction, handoffFromStashedSelection, quotedContextBlock, readingAssistContextOf, readingAssistReplacementsOf, READING_ASSIST_SOURCE_RULE } from "../src/services/aiHandoff.ts";

(globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

// Each rendered occurrence has its own English node, even on a cache hit.
function swap(english: string, original: string, sentence = false) {
  const item = JSON.parse(JSON.stringify({
    english, quote: original, sentence, lemma: english, level: "A2", priority: 1,
    guess: 1, inVocab: false, glossOrdinal: null, needsAnchor: false,
  }));
  const { outer } = weaveWrapperAttributes({
    item, ordinal: 0, start: 0, end: original.length, gloss: false, padStart: false, padEnd: false,
  });
  const en = { textContent: outer["data-weave-text"], contains: (node: unknown) => node === en };
  return {
    en,
    hasAttribute: (name: string) => name in outer,
    querySelector: (selector: string) => selector === "[data-weave-en]" ? en : { textContent: original },
  };
}

type Swap = ReturnType<typeof swap>;
function select(page: Swap[], first: Swap, last = first, start = 0, end = last.en.textContent.length) {
  const hits = page.slice(page.indexOf(first), page.indexOf(last) + 1);
  let text = "";
  let from = 0;
  let to = 0;
  return weaveContextOfRange({
    commonAncestorContainer: {
      nodeType: 1,
      closest: () => first === last && page.includes(first) ? first : null,
      querySelector: () => page[0],
      querySelectorAll: () => page,
    },
    startContainer: first.en, startOffset: start,
    endContainer: last.en, endOffset: end,
    intersectsNode: (node: unknown) => hits.some((item) => node === item || node === item.en),
    cloneRange: () => ({
      selectNodeContents(en: Swap["en"]) { text = en.textContent; from = 0; to = text.length; },
      setStart(_: unknown, offset: number) { from = offset; },
      setEnd(_: unknown, offset: number) { to = offset; },
      toString: () => text.slice(from, to),
    }),
  } as unknown as Range);
}

const word = swap("notice", "注意到");
const sentence = swap("I notice it.", "我注意到了。", true);
const repeated = swap("notice", "通知");
const page = [word, sentence, repeated];

test("a repeated word uses only the hit span, and a selection preserves page order", () => {
  const quote = composerQuoteFromHandoff(handoffFromInteraction({
    text: "notice", location: "cfi", context: "这份 notice", ...select(page, repeated),
  }, "context_menu"));
  const message = quotedContextBlock(quote);
  assert.match(message, /Replacement \(word\): notice\nOriginal Chinese: 通知\nSelected part: notice/);
  assert.doesNotMatch(message, /注意到/);
  const multi = quotedContextBlock({ text: "notice I notice it. not", ...select(page, word, repeated, 0, 3) });
  assert.match(multi, /Original Chinese: 注意到\n[\s\S]*Original Chinese: 我注意到了。\n[\s\S]*Original Chinese: 通知\nSelected part: not\n/);
  assert.doesNotMatch(multi, /注意到 \/ /);
});

test("first-question popover context repeats the discussion source rule and leaves ordinary text alone", () => {
  const context = readingAssistContextOf(select(page, word));
  assert.match(context ?? "", /Lantern temporarily displays English learning replacements/);
  assert.match(context ?? "", /Do not infer the source edition, its wording or the translator's intent/);
  assert.match(context ?? "", /Original Chinese: 注意到/);
  assert.equal(readingAssistContextOf({}), undefined);
});

test("the frontend and Rust source-rule literals stay identical", () => {
  const rust = readFileSync("src-tauri/src/commands/ai/learning_card.rs", "utf8");
  const match = rust.match(/READING_ASSIST_SOURCE_RULE: &str = "([^"]+)"/);
  assert.equal(match?.[1], READING_ASSIST_SOURCE_RULE);
});

test("replacement payload compresses repeated pairs while preserving their order", () => {
  const replacements = Array.from({ length: 400 }, () => ({
    kind: "word" as const,
    english: "hesitate",
    original: "犹豫",
    selected: "犹豫",
  }));
  const payload = readingAssistReplacementsOf({ weaveReplacements: replacements });
  assert.equal(payload?.pairs.length, 1);
  assert.deepEqual(payload?.order, [[0, 400]]);
  assert.equal(payload?.pairs[0].selected, "犹豫");
});

test("real whole-sentence and repeated-word selections stay within the compact mapping budget", () => {
  const sentences = Array.from({ length: 88 }, (_, index) => {
    const day = index + 1;
    return swap(
      `On day ${day}, they went for another walk together along the bank of the river.`,
      `第${day}天他们又一起去了河边散步。`,
      true,
    );
  });
  const sentenceSelection = select(sentences, sentences[0], sentences.at(-1)!);
  const sentencePayload = readingAssistReplacementsOf(sentenceSelection);
  assert.equal(sentenceSelection.weaveReplacements?.length, 88);
  assert.ok(sentenceSelection.weaveReplacements?.every(({ selected, english }) => selected === english));
  assert.ok(sentencePayload?.pairs.every((pair) => pair.selected === undefined));
  assert.equal(sentencePayload?.omittedOccurrenceCount, 0);
  assert.ok(JSON.stringify(sentencePayload).length < 20_000);

  const repeated = Array.from({ length: 2_001 }, () => swap("go", "出去。"));
  const wordSelection = select(repeated, repeated[0], repeated.at(-1)!);
  const wordPayload = readingAssistReplacementsOf(wordSelection);
  assert.equal(wordSelection.weaveReplacements?.length, 2_001);
  assert.deepEqual(wordPayload?.order, [[0, 2_001]]);
  assert.equal(wordPayload?.pairs[0].selected, undefined);
  assert.equal(wordPayload?.omittedOccurrenceCount, 0);
});

test("oversized mappings keep a bounded prefix and report the omitted occurrence count", () => {
  const replacements = Array.from({ length: 430 }, (_, index) => ({
    kind: "sentence" as const,
    english: `English sentence ${index}: ${"x".repeat(28)}`,
    original: `中文原句${index}${"天".repeat(4)}`,
    selected: `English sentence ${index}: ${"x".repeat(28)}`,
  }));
  const payload = readingAssistReplacementsOf({ weaveReplacements: replacements });
  assert.ok(payload);
  assert.ok(payload.pairs.length <= 400);
  assert.ok(JSON.stringify(payload).length < 40_000);
  assert.ok(payload.omittedOccurrenceCount > 0);
  assert.match(readingAssistContextOf({ weaveReplacements: replacements }) ?? "", /omitted from this bounded summary/);
});

test("reading-assist prompt context has the same source explanation for popover first questions", () => {
  const mapped = readingAssistContextOf(select(page, word));
  assert.match(mapped ?? "", /Lantern temporarily displays English learning replacements/);
  assert.match(mapped ?? "", /Do not infer the source edition, its wording or the translator's intent/);
  assert.match(mapped ?? "", /Original Chinese: 注意到/);
  assert.equal(readingAssistContextOf({}), undefined);
});

test("natural English and switching off assist do not inherit cached replacements", () => {
  const natural = swap("notice", "");
  for (const rendered of [page, [], [swap("notice", "告示")]]) {
    const context = select(rendered, natural);
    assert.equal(quotedContextBlock({ text: "notice", ...context }), "[Selected passage]\nnotice\n[/Selected passage]");
    if (rendered.length) {
      const current = select(rendered, rendered[0]);
      assert.equal(current.weaveQuote, rendered === page ? "注意到" : "告示");
    }
  }
});

test("legacy Chinese remains unpaired and an assistant reply never becomes a replacement", () => {
  const legacy = { text: "notice", weaveQuote: "通知 / 注意到" };
  assert.match(quotedContextBlock(legacy), /Original Chinese: 通知 \/ 注意到 \(unpaired/);
  assert.doesNotMatch(quotedContextBlock(legacy), /Replacement \(/);
  assert.doesNotMatch(quotedContextBlock({ ...legacy, kind: "reply" }), /Lantern|通知/);
});

// Exercise the hook's real history serializer and API formatter offline.
const bundle = await build({
  stdin: {
    contents: readFileSync("src/hooks/useAiChat.ts", "utf8") + "\nexport { messageContentForApi, messageFromRecord };",
    resolveDir: "src/hooks", loader: "ts",
  },
  bundle: true, write: false, format: "cjs", platform: "node",
  plugins: [{
    name: "offline-chat",
    setup(builder) {
      builder.onResolve({ filter: /^(react|@tauri-apps\/api\/(core|event)|\.\/useSettings)$/ }, ({ path }) => ({ path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "module.exports = {}" }));
    },
  }],
});
const mod = { exports: {} };
runInNewContext(bundle.outputFiles[0].text, { module: mod, exports: mod.exports });
const chat = mod.exports as {
  messageContentForApi(message: unknown): string;
  serializeMessageMetadata(metadata: unknown): string | null;
  messageFromRecord(record: unknown): unknown;
};

test("sentence tap, full sentence and automatic selection survive follow-up history and reload", () => {
  for (const whole of [false, true]) {
    const text = whole ? "I notice it." : "notice";
    const context = whole ? select(page, sentence) : select(page, sentence, sentence, 2, 8);
    const quote = composerQuoteFromHandoff(whole
      ? handoffFromStashedSelection({ text, ...context }, "auto_selection")
      : handoffFromInteraction({ text, ...context, context: "I notice it.", location: "cfi" }, "learning_card",
          { priorAnalysis: { kind: "learning_card", summary: "Earlier analysis" } }));
    const record = { role: "user", content: "Why?", context: text };
    const contexts = [quote];
    const first = chat.messageContentForApi({ ...record, contexts, contextAnalysis: quote.analysis });
    assert.match(first, /Lantern temporarily displays English learning replacements in this Chinese book/);
    assert.match(first, /Do not infer the source edition, its wording or the translator's intent/);
    assert.ok(first.includes("Replacement (sentence): I notice it.\nOriginal Chinese: 我注意到了。\nSelected part: " + text + "\n"));
    if (!whole) assert.match(first, /Earlier analysis/);
    const metadata = chat.serializeMessageMetadata({ contexts, analysis: quote.analysis });
    const reloaded = chat.messageFromRecord({ ...record, metadata });
    const history = [reloaded, { role: "user", content: "And here?" }].map(chat.messageContentForApi);
    assert.deepEqual(history, [first, "And here?"]);
  }
});

test("full run budget retains only referenced pairs and can extend the final run", () => {
  const word = (english: string, original: string) => ({ kind: "word" as const, english, original, selected: english });
  const go = word("go", "出去");
  const come = word("come", "回来");
  const rest = word("rest", "休息");
  const full = Array.from({ length: 2_000 }, (_, i) => i % 2 ? come : go);
  for (const tail of [[rest], [come, rest], Array(12_001).fill(go)]) {
    const weaveReplacements = [...full, ...tail];
    const compact = readingAssistReplacementsOf({ weaveReplacements })!;
    assert.equal(compact.order.length, 2_000);
    assert.equal(compact.pairs.length, 2);
    assert.deepEqual(new Set(compact.order.map(([index]) => index)), new Set(compact.pairs.keys()));
    assert.deepEqual(compact.order[1_999], [1, tail[0] === come ? 2 : 1]);
    assert.equal(compact.omittedOccurrenceCount, tail[0] === come ? 1 : tail.length);
    const quote = quotedContextBlock({ text: "go。".repeat(12_001), weaveReplacements });
    assert.ok(Buffer.from(quote).subarray(0, 16_000).toString().includes(`Additional ${compact.omittedOccurrenceCount} reading-assist`));
  }
  assert.deepEqual(readingAssistReplacementsOf({ weaveReplacements: Array(12_001).fill(go) })?.order, [[0, 12_001]]);
});
