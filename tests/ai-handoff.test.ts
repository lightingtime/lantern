import assert from "node:assert/strict";
import test from "node:test";

// reader-interaction.ts reads DOM node constants at call time; Node has none.
(globalThis as { Node?: unknown }).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };

const {
  composerQuoteFromHandoff,
  handoffFromInteraction,
  handoffFromStashedSelection,
  priorAnalysisText,
} = await import("../src/services/aiHandoff.ts");
type Payload = import("../src/services/aiHandoff.ts").AiHandoffPayload;
type Source = import("../src/services/aiHandoff.ts").AiHandoffSource;

const PARAGRAPH = "The night was cold. She lifted the lantern high. Nobody answered from the dark.";

const interaction = {
  text: "lantern",
  context: PARAGRAPH,
  locale: "en",
  location: "epubcfi(/6/4!/4/2,/1:20,/1:27)",
  sentenceContext: undefined,
  weaveQuote: undefined,
};

const cardResult = {
  sourceText: "lanterns",
  modules: {
    word_info: { heading: "lantern", meta: ["/ˈlæntən/"] },
    context_meaning: { summary: "a lamp with a protective case" },
  },
} as never;

function assertNoJson(payload: Payload) {
  if (!payload.priorAnalysis) return;
  assert.doesNotMatch(payload.priorAnalysis, /^\s*[[{]/);
  assert.doesNotMatch(payload.priorAnalysis, /"modules"|"sourceText"/);
}

function assertCommon(payload: Payload, source: Source) {
  assert.equal(payload.source, source);
  assert.equal(payload.selectedText, "lantern");
  assert.equal(payload.sentence, "She lifted the lantern high.");
  assert.equal(payload.previousSentence, "The night was cold.");
  assert.equal(payload.nextSentence, "Nobody answered from the dark.");
  assert.equal(payload.cfi, interaction.location);
  assertNoJson(payload);
}

test("context menu quote carries the sentence, neighbours, cfi and focus word", () => {
  const payload = handoffFromInteraction(interaction, "context_menu", { chapter: " Chapter 1 ", sectionIndex: 0 });
  assertCommon(payload, "context_menu");
  assert.equal(payload.focusWord, "lantern");
  assert.equal(payload.chapter, "Chapter 1");
  assert.equal(payload.sectionIndex, 0);
  assert.equal(payload.priorAnalysis, undefined);
});

test("learning card takes its focus word from the card's source text and a plain summary", () => {
  const payload = handoffFromInteraction(interaction, "learning_card", {
    focusWordFrom: "lanterns",
    priorAnalysis: { kind: "learning_card", result: cardResult },
  });
  assertCommon(payload, "learning_card");
  assert.equal(payload.focusWord, "lanterns");
  assert.match(payload.priorAnalysis ?? "", /^Word: lanterns/);
  assert.match(payload.priorAnalysis ?? "", /Pronunciation: \/ˈlæntən\//);
});

test("explain, translation and custom action label their earlier answer", () => {
  for (const [source, kind, label] of [
    ["explain", "explanation", "Explanation"],
    ["custom_action", "explanation", "Explanation"],
    ["translation", "translation", "Translation"],
  ] as const) {
    const payload = handoffFromStashedSelection(
      { text: interaction.text, cfi: interaction.location, context: PARAGRAPH, locale: "en" },
      source,
      { priorAnalysis: { kind, text: "  a lamp you carry  " } },
    );
    assertCommon(payload, source);
    assert.equal(payload.focusWord, "lantern");
    assert.equal(payload.priorAnalysis, `${label}: a lamp you carry`);
  }
});

test("a JSON answer is never handed on as the earlier analysis", () => {
  assert.equal(priorAnalysisText({ kind: "learning_card", summary: JSON.stringify({ modules: {} }) }), undefined);
  assert.equal(priorAnalysisText({ kind: "learning_card", summary: "Word: lantern" }), "Word: lantern");
  assert.equal(priorAnalysisText({ kind: "explanation", text: '{"modules":{}}' }), undefined);
  assert.equal(priorAnalysisText({ kind: "translation", text: "[1, 2]" }), undefined);
  assert.equal(priorAnalysisText({ kind: "translation", text: "[sic] a lamp" }), "Translation: [sic] a lamp");
});

test("auto selection keeps the sentence context it was given", () => {
  const payload = handoffFromStashedSelection({
    text: "lantern",
    cfi: interaction.location,
    sentence: "She lifted the lantern high.",
    previousSentence: "The night was cold.",
    nextSentence: "Nobody answered from the dark.",
  }, "auto_selection");
  assertCommon(payload, "auto_selection");
  assert.equal(payload.focusWord, "lantern");
});

test("chat detail quotes carry the text and no reader position", () => {
  const payload = handoffFromStashedSelection({ text: "the whole of the first chapter, quoted" }, "chat_detail");
  assert.equal(payload.source, "chat_detail");
  assert.equal(payload.selectedText, "the whole of the first chapter, quoted");
  assert.equal(payload.focusWord, undefined, "a clause is not a word");
  assert.equal(payload.cfi, undefined);
  assert.equal(payload.sentence, undefined);
});

test("a swapped English word brings its original Chinese along", () => {
  const payload = handoffFromInteraction({ ...interaction, weaveQuote: "灯笼" }, "learning_card");
  assert.equal(payload.weaveQuote, "灯笼");
  const quote = composerQuoteFromHandoff(payload);
  assert.equal(quote.weaveQuote, "灯笼");
});

test("the composer chip shows only the selected text and keeps the rest", () => {
  const payload = handoffFromInteraction(interaction, "explain", {
    priorAnalysis: { kind: "explanation", text: "a lamp" },
  });
  const quote = composerQuoteFromHandoff(payload);
  assert.deepEqual(quote, {
    text: "lantern",
    cfi: interaction.location,
    analysis: "Explanation: a lamp",
    sentence: "She lifted the lantern high.",
    previousSentence: "The night was cold.",
    nextSentence: "Nobody answered from the dark.",
    focusWord: "lantern",
  });
});

test("a sentence that only repeats the selection is dropped", () => {
  const payload = handoffFromStashedSelection({
    text: "She lifted the lantern high.",
    sentence: "She lifted the lantern high.",
    nextSentence: "Nobody answered from the dark.",
  }, "auto_selection");
  assert.equal(payload.sentence, undefined);
  assert.equal(payload.nextSentence, "Nobody answered from the dark.");
  assert.equal(payload.focusWord, undefined);
});

test("a footnote quote keeps the footnote's marker, also when it has none", () => {
  const quoteOf = (footnote?: string) => composerQuoteFromHandoff(handoffFromInteraction({ ...interaction, footnote }, "context_menu"));
  assert.equal(quoteOf("3").footnote, "3");
  assert.equal(quoteOf("").footnote, "");
  assert.equal("footnote" in quoteOf(), false);
  // By way of a translation or an explanation of it.
  const stashed = handoffFromStashedSelection({ text: "lantern", footnote: "3" }, "translation");
  assert.equal(composerQuoteFromHandoff(stashed).footnote, "3");
});
