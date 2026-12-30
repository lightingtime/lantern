import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import {
  AI_SURFACES,
  detachedInteraction,
  READER_SURFACES,
  withInheritedContext,
  type ReaderInteraction,
} from "../src/components/reader-interaction.ts";
import {
  composerQuoteFromHandoff,
  handoffFromInteraction,
  handoffFromStashedSelection,
  quotedContextBlock,
} from "../src/services/aiHandoff.ts";

(globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

const bundle = await build({
  entryPoints: ["src/hooks/useAiChat.ts"],
  bundle: true, write: false, format: "cjs", platform: "node",
  footer: { js: "module.exports = { messageContentForApi, serializeMessageMetadata, messageFromRecord };" },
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

const STATEMENT = "Iago leaves the handkerchief in Cassio's room.";

/** A selection of `text` inside one paragraph, as the panel's menu reads it. */
function selectIn(surface: string | null, text = "leaves the handkerchief", parts: unknown[] = [], about: string | null = null) {
  const paragraph = {
    nodeType: 1,
    textContent: STATEMENT,
    tagName: "P",
    parentElement: null,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    closest: (selector: string) => selector === "[data-ai-surface]"
      ? surface && { getAttribute: (name: string) => name === "data-ai-about" ? about : surface }
      : selector.includes("weave") ? null : paragraph,
    querySelector: () => null,
    querySelectorAll: () => [],
    cloneNode: () => paragraph,
  };
  const node = { nodeType: 3, parentElement: paragraph, textContent: STATEMENT };
  const range = {
    commonAncestorContainer: node, startContainer: node, endContainer: node,
    startOffset: STATEMENT.indexOf(text), endOffset: STATEMENT.indexOf(text) + text.length,
    toString: () => text,
    cloneRange: () => range,
    cloneContents: () => ({
      textContent: text,
      querySelector: () => null,
      nodeType: 11,
      firstChild: (parts as { firstChild?: unknown }).firstChild,
      querySelectorAll: (selector: string) => selector === "[data-ai-surface]" ? parts
        : selector.includes("book") ? (parts as Element[]).filter((part) => part.getAttribute("data-ai-surface") === "book") : [],
    }),
    getClientRects: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  } as unknown as Range;
  const found = detachedInteraction(range, { contains: () => true } as unknown as Node, "selection-menu");
  assert.ok(found);
  return found.text !== text ? found : { ...found, context: STATEMENT, sentenceContext: { sentence: STATEMENT } } as ReaderInteraction;
}

const quoteOf = (interaction: ReaderInteraction) =>
  composerQuoteFromHandoff(handoffFromInteraction(interaction, "context_menu"));

test("words selected in AI-written text are never sent as the book's text", () => {
  for (const surface of AI_SURFACES) {
    const block = quotedContextBlock(quoteOf(selectIn(surface)));
    assert.doesNotMatch(block, /\[Selected passage\]/, surface);
    // The reader's own words are neither the book's nor the assistant's.
    const whose = READER_SURFACES.includes(surface) ? "the reader's own words" : "your earlier reply";
    assert.ok(block.startsWith(`[Quoted from ${whose}]\nFrom: `), block);
    assert.ok(block.includes("Selected text: leaves the handkerchief"));
    assert.ok(block.includes(`Sentence containing selection: ${STATEMENT}`));
  }
});

test("text no AI surface claims is still the book's", () => {
  for (const surface of [null, "something-newer"]) {
    const quote = quoteOf(selectIn(surface));
    assert.equal(quote.kind, undefined);
    assert.match(quotedContextBlock(quote), /^\[Selected passage\]/);
  }
});

test("a word the card shares with the book's sentence goes with the book's sentence", () => {
  const origin = { ...selectIn(null), context: `${STATEMENT} That is all.`, location: "cfi" };
  const inherited = withInheritedContext(selectIn("lookup_card"), origin);
  assert.equal(inherited.aiSurface, undefined);
  assert.match(quotedContextBlock(quoteOf(inherited)), /^\[Selected passage\]/);
});

test("a word shared with an answer the card was opened from is still the AI's", () => {
  const inherited = withInheritedContext(selectIn("lookup_card"), selectIn("answer"));
  assert.equal(inherited.aiSurface, "answer");
  assert.doesNotMatch(quotedContextBlock(quoteOf(inherited)), /\[Selected passage\]/);
});

test("a sentence of the lookup card says which word it explains", () => {
  const origin = { ...selectIn(null), text: "napkin", context: "Iago shows Cassio the napkin.", location: "cfi" };
  const block = quotedContextBlock(quoteOf(withInheritedContext(selectIn("lookup_card"), origin)));
  assert.match(block, /It is about: napkin \(in: Iago shows Cassio the napkin\.\)/);
});

test("words from a translation go with the passage it translates", () => {
  const long = `Trifles  light\nas air ${"x".repeat(900)}`;
  const quote = quoteOf(selectIn("translation", undefined, [], long));
  assert.equal(quote.about?.length, 600);
  assert.match(quotedContextBlock(quote), /From: a translation you wrote[^]*It is about: Trifles light as air x/);
});

test("a drag from one question to the next, over a whole answer, holds AI words", () => {
  const part = (textContent: string) => ({ textContent, getAttribute: (name: string) => name === "data-ai-surface" ? "answer" : null });
  assert.equal(selectIn(null, undefined, [part("Because Iago lied.")]).aiSurface, "answer");
  assert.equal(selectIn(null, undefined, [part("")]).aiSurface, undefined);
});

test("a selection over both the reader's words and the AI's is the AI's, and says so", () => {
  const part = (surface: string) => ({ textContent: "Words", getAttribute: (name: string) => name === "data-ai-surface" ? surface : null });
  for (const found of [
    selectIn(null, undefined, [part("reader_question"), part("answer")]),
    selectIn("lookup_card", undefined, [part("reader_note")]),
  ]) {
    const block = quotedContextBlock(quoteOf(found));
    assert.match(block, /^\[Quoted from your earlier reply\]/);
    assert.match(block, /It is about: a selection that also holds the reader's own words/);
  }
  assert.equal(selectIn(null, undefined, [part("reader_question"), part("reader_question")]).aiSurface, "reader_question");
});

test("whole passages listed in a card are the book's, also with their labels between", () => {
  const text = (data: string) => ({ nodeType: 3, data, nextSibling: null as unknown });
  const element = (mark: string, data: string) => ({
    nodeType: 1, textContent: data, firstChild: text(data), nextSibling: null as unknown,
    getAttribute: () => mark, matches: (selector: string) => selector.includes(mark),
  });
  const pick = (...nodes: ReturnType<typeof element>[]) => {
    nodes.forEach((node, index) => { node.nextSibling = nodes[index + 1] ?? null; });
    const parts = Object.assign(nodes.filter((node) => node.getAttribute() !== "select-none"), { firstChild: nodes[0] });
    return selectIn("person_card", undefined, parts);
  };
  const passages = () => [element("select-none", "Act I"), element("book", "I follow him"), element("select-none", "Act II"), element("book", "to serve my turn")];
  const listed = pick(...passages());
  assert.equal(listed.aiSurface, undefined);
  assert.equal(listed.context, "I follow him\nto serve my turn");
  assert.equal(quotedContextBlock(quoteOf(listed)), "[Selected passage]\nI follow him\nto serve my turn\n[/Selected passage]");
  assert.equal(pick(element("person_card", "Iago's rank"), ...passages()).aiSurface, "person_card");
});

test("a note that shares a word with the card's sentence is still the reader's", () => {
  for (const origin of [selectIn(null), selectIn("answer")]) {
    const note = withInheritedContext(selectIn("reader_note"), origin);
    assert.match(quotedContextBlock(quoteOf(note)), /^\[Quoted from the reader's own words\]/);
  }
});

test("translating the AI's words first does not turn them into the book's", () => {
  const payload = handoffFromStashedSelection(
    { text: "leaves the handkerchief", context: STATEMENT, aiSurface: "answer" },
    "translation",
    { priorAnalysis: { kind: "translation", text: "留下手帕" } },
  );
  assert.doesNotMatch(quotedContextBlock(composerQuoteFromHandoff(payload)), /\[Selected passage\]/);
  const reader = readFileSync("src/pages/Reader.tsx", "utf8");
  for (const from of ["translation", "customAction.interaction"]) {
    assert.ok(reader.includes(`aiSurface={${from}.aiSurface}`), from);
  }
});

test("where the words came from survives saving and reopening the discussion", () => {
  const quote = quoteOf(selectIn("lookup_card", undefined, [], "napkin"));
  const record = { role: "user", content: "Why?", context: quote.text };
  const first = chat.messageContentForApi({ ...record, contexts: [quote] });
  const metadata = chat.serializeMessageMetadata({ contexts: [quote], contextKind: quote.kind });
  assert.equal(chat.messageContentForApi(chat.messageFromRecord({ ...record, metadata })), first);
});

test("the places visited go after the question, are kept with it, and are never a passage", () => {
  const trail = [{ bookId: "o", title: "Othello" }, { bookId: "n", title: "Northanger Abbey", text: "Trifles light as air" }];
  const sent = chat.messageContentForApi({ role: "user", content: "Same idea?", trail });
  assert.match(sent, /^Same idea\?\n\n\[Places the reader visited\]/);
  assert.doesNotMatch(sent, /\[Selected passage\]/);
  const metadata = chat.serializeMessageMetadata({ trail });
  assert.equal(chat.messageContentForApi(chat.messageFromRecord({ role: "user", content: "Same idea?", metadata })), sent);
});

test("every AI surface with a selection menu says what it is", () => {
  assert.match(readFileSync("src/components/MessageBubble.tsx", "utf8"), /data-ai-surface="answer"/);
  assert.match(readFileSync("src/components/ReaderXrayPanel.tsx", "utf8"), /"data-ai-surface": "person_card"/);
  assert.match(readFileSync("src/components/learning-card/LearningCardView.tsx", "utf8"), /data-ai-surface="lookup_card"/);
  assert.match(readFileSync("src/components/MessageBubble.tsx", "utf8"), /data-ai-surface="reader_question"/);
  for (const file of ["ReaderNotesPanel", "learning-card/LearningCardNotes"]) {
    assert.match(readFileSync(`src/components/${file}.tsx`, "utf8"), /data-ai-surface="reader_note"/);
  }
  assert.match(readFileSync("src/components/ExplainPopover.tsx", "utf8"), /data-ai-surface="explanation" data-ai-about={text}/);
  assert.match(readFileSync("src/components/TranslationPopover.tsx", "utf8"), /data-ai-surface="translation"\s+data-ai-about={text}/);
});
