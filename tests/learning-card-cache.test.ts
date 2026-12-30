import assert from "node:assert/strict";
import test from "node:test";

import {
  cachedLearningCardResult,
  learningCardCacheEnvelope,
  learningCardCacheSignature,
} from "../src/components/learning-card/cache.ts";
import { DEFAULT_CARD_DESIGN_CONFIG } from "../src/components/learning-card/config.ts";
import { readingAssistReplacementsOf } from "../src/services/aiHandoff.ts";
import type { LearningCardResult } from "../src/components/learning-card/types.ts";

const wordCard = () => structuredClone(DEFAULT_CARD_DESIGN_CONFIG.cards.word);

const result: LearningCardResult = {
  version: 1,
  kind: "word",
  sourceText: "spoiling",
  modules: { context_meaning: { summary: "宠爱" } },
};

test("reuses a stored card when the card design is unchanged", () => {
  const signature = learningCardCacheSignature(wordCard());
  const stored = learningCardCacheEnvelope(result, signature);
  assert.deepEqual(
    cachedLearningCardResult(stored, "word", signature)?.modules,
    result.modules,
  );
});

test("does not reuse a card across reading-assist replacements", () => {
  const card = wordCard();
  const signatureFor = (original: string) => {
    const replacements = original ? [{ kind: "word" as const, english: "notice", original, selected: "notice" }] : [];
    const payload = readingAssistReplacementsOf({ weaveReplacements: replacements });
    return learningCardCacheSignature(card, payload ? JSON.stringify(payload) : undefined);
  };
  const withSwap = signatureFor("注意到");
  const changedPair = signatureFor("告示");
  const withoutSwap = signatureFor("");
  const empty = learningCardCacheSignature(card, "");
  assert.notEqual(withSwap, withoutSwap);
  assert.notEqual(withSwap, changedPair);
  assert.equal(withSwap, signatureFor("注意到"));
  assert.equal(empty, withoutSwap);
  const stored = learningCardCacheEnvelope(result, withSwap);
  assert.equal(cachedLearningCardResult(stored, "word", withoutSwap), null);
});

test("reads a stored pre-change envelope when the production mapping is absent or empty", () => {
  const oldSample = `{"version":1,"kind":"word","sourceText":"spoiling","modules":{"context_meaning":{"summary":"宠爱"}},"cacheSignature":"3|compact|1|3|collocations:inherit,common_senses:inherit,context_meaning:detailed,synonyms:standard,word_info:inherit|"}`;
  const signature = learningCardCacheSignature(wordCard());
  const productionSignature = (original?: string) => {
    const replacements = original ? [{ kind: "word" as const, english: "notice", original, selected: "notice" }] : [];
    const payload = readingAssistReplacementsOf({ weaveReplacements: replacements });
    return learningCardCacheSignature(wordCard(), payload ? JSON.stringify(payload) : undefined);
  };
  assert.equal(productionSignature(), signature);
  assert.equal(productionSignature(""), signature);
  assert.equal(cachedLearningCardResult(oldSample, "word", productionSignature())?.sourceText, "spoiling");
  const activeSignature = productionSignature("注意到");
  assert.notEqual(activeSignature, signature);
  assert.equal(productionSignature("注意到"), activeSignature);
  assert.equal(productionSignature(), signature);
  assert.equal(cachedLearningCardResult(oldSample, "word", activeSignature), null);
});

test("drops a stored card once the card design changes", () => {
  const stored = learningCardCacheEnvelope(result, learningCardCacheSignature(wordCard()));

  const withoutModule = wordCard();
  withoutModule.modules[0].enabled = !withoutModule.modules[0].enabled;
  assert.equal(
    cachedLearningCardResult(stored, "word", learningCardCacheSignature(withoutModule)),
    null,
  );

  const denser = wordCard();
  denser.defaultDensity = denser.defaultDensity === "detailed" ? "compact" : "detailed";
  assert.equal(cachedLearningCardResult(stored, "word", learningCardCacheSignature(denser)), null);

  const moreExamples = wordCard();
  moreExamples.exampleCount += 1;
  assert.equal(
    cachedLearningCardResult(stored, "word", learningCardCacheSignature(moreExamples)),
    null,
  );
});

test("module order does not change the cache signature", () => {
  const reordered = wordCard();
  reordered.modules.reverse();
  assert.equal(learningCardCacheSignature(reordered), learningCardCacheSignature(wordCard()));
});

test("rejects stored cards of another kind, empty cards, and junk", () => {
  const signature = learningCardCacheSignature(wordCard());
  const stored = learningCardCacheEnvelope(result, signature);
  assert.equal(cachedLearningCardResult(stored, "phrase", signature), null);
  assert.equal(cachedLearningCardResult(null, "word", signature), null);
  assert.equal(cachedLearningCardResult("not json", "word", signature), null);
  assert.equal(cachedLearningCardResult(JSON.stringify(result), "word", signature), null);
  assert.equal(
    cachedLearningCardResult(
      learningCardCacheEnvelope({ ...result, modules: {} }, signature),
      "word",
      signature,
    ),
    null,
  );
});

test("never reuses a salvaged card even when its design signature matches", () => {
  const signature = learningCardCacheSignature(wordCard());
  const stored = learningCardCacheEnvelope({ ...result, complete: false }, signature);
  assert.equal(cachedLearningCardResult(stored, "word", signature), null);
});
