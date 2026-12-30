import assert from "node:assert/strict";
import test from "node:test";
import {
  buildWeavePresetSettings,
  detectWeavePreset,
  parseWeaveAidState,
  weaveDensityHint,
} from "../src/components/settings/vocab-aid-presets.ts";
import { parseWeaveMode, planWeave, planWeaveInBlocks, type VisibleWeave } from "../src/components/weave.ts";

test("Rich selects Mixed with a 35% cap and whole sentences enabled", () => {
  assert.deepEqual(buildWeavePresetSettings("rich"), {
    weave_mode: "mixed",
    weave_max_percent: "35",
    weave_sentences: "true",
  });
  for (const preset of ["subtle", "moderate", "rich"] as const) {
    const state = parseWeaveAidState({ ...buildWeavePresetSettings(preset), weave_hint: "never" });
    assert.equal(weaveDensityHint(detectWeavePreset(state), state), "preset");
  }
});

test("old Rich and hand-picked Stretch keep their level and sentence switch", () => {
  for (const percent of [35, 50]) {
    const state = parseWeaveAidState({
      weave_mode: "stretch",
      weave_max_percent: String(percent),
      weave_sentences: "true",
      weave_hint: "chapter",
    });
    assert.equal(detectWeavePreset(state), "rich");
    assert.equal(weaveDensityHint("rich", state), "settings.reading.weave.withSentences");
    assert.equal(state.mode, "stretch");
    assert.equal(state.percent, percent);
    assert.deepEqual(state.style, { sentences: true, hint: "chapter" });
  }
});

test("fine-tuned density describes the actual mode and sentence switch, even at 50%", () => {
  for (const mode of ["mixed", "consolidate", "stretch"]) {
    for (const sentences of [true, false]) {
      const state = parseWeaveAidState({
        weave_mode: mode,
        weave_max_percent: "50",
        weave_sentences: String(sentences),
      });
      assert.equal(state.mode, mode);
      assert.equal(state.style.sentences, sentences);
      assert.equal(state.percent, 50);
      assert.equal(weaveDensityHint(detectWeavePreset(state), state), sentences
        ? "settings.reading.weave.withSentences"
        : "settings.reading.weave.wordsOnly");
    }
  }
});

test("Rich can place a matching sentence before and after raising the cap, unless switched off", () => {
  const sentence: VisibleWeave = {
    quote: "雨停了。", english: "The rain stopped.", sentence: true, lemma: "", level: "A1",
    priority: 5, guess: 1, inVocab: false, glossOrdinal: null, needsAnchor: false,
  };
  const text = sentence.quote + "窗外传来鸟鸣。".repeat(30);
  const rich = buildWeavePresetSettings("rich");
  for (const percent of [rich.weave_max_percent, "50"]) {
    const settings = { ...rich, weave_max_percent: percent };
    const on = parseWeaveAidState(settings);
    const off = parseWeaveAidState({ ...settings, weave_sentences: "false" });
    assert.equal(on.mode, "mixed");
    assert.equal(planWeave(text, [sentence], on).placements.length, 1);
    assert.equal(planWeave(text, [sentence], off).placements.length, 0);
    assert.equal(weaveDensityHint("rich", off), "settings.reading.weave.wordsOnly");
  }
});

const modes = ["consolidate", "mixed", "stretch"] as const;
const cached: VisibleWeave[] = [
  { quote: "雨停了。", english: "The rain stopped.", level: "A1" },
  { quote: "风起了。", english: "The wind picked up.", level: "A2" },
  { quote: "雾散了。", english: "The fog cleared.", level: "B1" },
].map((item) => ({
  ...item, sentence: true, lemma: "", priority: 5, guess: 1, inVocab: false,
  glossOrdinal: null, needsAnchor: false,
}));
const chapter = cached.map((item) => item.quote).join("").repeat(120);

function planBoth(text: string, items: VisibleWeave[], mode: typeof modes[number], settings: Record<string, string | undefined>) {
  const state = parseWeaveAidState({ ...settings, weave_mode: mode });
  const options = { mode: state.mode, percent: state.percent, percentExplicit: state.percentExplicit, style: state.style };
  const epub = planWeave(text, items, options).placements;
  const txt = planWeaveInBlocks([{ text, start: 0 }], items, state.percent, state.style, state.mode, state.percentExplicit)
    .placed.map(({ placement }) => placement);
  assert.deepEqual(txt, epub);
  return epub;
}

const averageLevel = (placements: ReturnType<typeof planWeave>["placements"]) =>
  placements.reduce((sum, placement) => sum + CEFR_INDEX.get(placement.item.level ?? "")!, 0) / placements.length;
const CEFR_INDEX = new Map([["A1", 0], ["A2", 1], ["B1", 2], ["B2", 3]]);

test("the same cached chapter yields progressively more and harder sentences in both readers", () => {
  const plans = modes.map((mode) => {
    const plan = planWeave(chapter, cached, { mode, percent: 50 });
    const blocks = planWeaveInBlocks([{ text: chapter, start: 0 }], cached, 50, undefined, mode);
    assert.deepEqual(blocks.placed.map((entry) => entry.placement), plan.placements);
    return plan.placements;
  });
  // 675 estimated words, two per sentence. User cap 50%, sentence shares 25/50/75%.
  assert.deepEqual(plans.map((plan) => plan.length), [42, 84, 127]);
  const difficulty = plans.map((plan) =>
    plan.reduce((sum, entry) => sum + cached.indexOf(entry.item), 0) / plan.length);
  assert.ok(difficulty[0] < difficulty[1] && difficulty[1] < difficulty[2]);
});

test("whole sentences follow the switch even in Stretch and with only an easy cached sentence", () => {
  const sentence = cached[0];
  for (const mode of modes) {
    for (const sentences of [false, true, false]) {
      const style = { sentences, hint: "first" } as const;
      const options = { mode, percent: 35, style };
      const plan = planWeave(sentence.quote + "窗外传来鸟鸣。".repeat(3), [sentence], options);
      assert.equal(plan.placements.length, Number(sentences), mode);
      if (sentences) assert.equal(plan.placements[0].item, sentence);
    }
  }
});

test("words-only plans respect saved ceilings and use level defaults only when unset", () => {
  const items = ["雨水", "微风", "浓雾"].map((quote, i) => ({
    ...cached[i], quote, english: ["rain", "breeze", "fog"][i], sentence: false, isNew: false, priority: 4,
  }));
  const text = items.map((item) => item.quote + "。").join("").repeat(80);
  const style = { sentences: false, hint: "chapter" } as const;
  const plans = modes.map((mode) => {
    for (const percent of [5, 50]) {
      assert.equal(planWeave(text, items, { mode, percent, style }).placements.length, 3 * percent - 2 + modes.indexOf(mode));
    }
    const { placements } = planWeave(text, [...items, ...cached], { mode, style });
    assert.ok(placements.every(({ item }) => !item.sentence));
    return placements;
  });
  assert.deepEqual(plans.map((plan) => plan.length), [45, 105, 150]);
  const difficulty = plans.map((plan) =>
    plan.reduce((sum, entry) => sum + items.findIndex((item) => item.quote === entry.item.quote), 0) / plan.length);
  assert.ok(difficulty[0] < difficulty[1] && difficulty[1] < difficulty[2]);
});

test("Stretch allows more new words and prefers the harder ones at equal priority", () => {
  const items = ["雨水", "微风", "浓雾"].map((quote, i) => ({
    ...cached[i], quote, english: ["rain", "breeze", "fog"][i], sentence: false, isNew: true,
    priority: 3, guess: i === 2 ? 2 : 1,
  }));
  const text = items.map((item) => item.quote + "。").join("").repeat(80);
  const plans = modes.map((mode) => planWeave(text, items, { mode, percent: 35 }).placements);
  assert.deepEqual(plans.map((plan) => plan.length), [0, 6, 12]);
  assert.ok(plans[1].every(({ item }) => item.level === "A2"));
  assert.ok(plans[2].every(({ item }) => item.level === "B1"));
});

test("a saved percent overrides every approach default, including Mixed at 50% vs 35%", () => {
  assert.equal(parseWeaveMode(undefined), "mixed");
  assert.equal(parseWeaveMode("stretch"), "stretch");
  assert.equal(parseWeaveAidState({}).percent, 20);
  assert.deepEqual(modes.map((mode) => parseWeaveAidState({ weave_mode: mode }).percent), [15, 35, 50]);
  const count = (percent: string) => {
    const state = parseWeaveAidState({ weave_mode: "mixed", weave_max_percent: percent });
    const plan = planWeave(chapter, cached, state);
    const blocks = planWeaveInBlocks([{ text: chapter, start: 0 }], cached, state.percent, state.style, state.mode);
    assert.equal(blocks.placed.length, plan.placements.length);
    return plan.placements.length;
  };
  assert.ok(count("50") > count("35"));
});

test("a Stretch-only long word can only displace a shorter known word where actually placed", () => {
  const text = "独立书店。".repeat(40);
  const known = { ...cached[0], quote: "书店", english: "bookshop", sentence: false, priority: 4, isNew: false };
  const fresh = { ...known, quote: "独立书店", english: "independent bookshop", level: "B2",
    priority: 3, isNew: true, minMode: "stretch" as const };
  const style = { sentences: false, hint: "first" } as const;
  assert.equal(planWeave(text, [known, fresh], { mode: "stretch", percent: 20, style }).placements.length, 20);
  const counts = modes.map((mode) => {
    const items = [known, fresh];
    const plan = planWeave(text, items, { mode, percent: 20, style });
    const blocks = planWeaveInBlocks([{ start: 0, text }], items, 20, style, mode);
    assert.deepEqual(blocks.placed.map(({ placement }) => placement), plan.placements);
    assert.equal(plan.placements.filter(({ item }) => item === fresh).length, mode === "stretch" ? 4 : 0);
    assert.equal(new Set(plan.placements.map(({ start }) => Math.floor(start / 5))).size, plan.placements.length);
    return plan.placements.length;
  });
  assert.deepEqual(counts, [18, 19, 20]);
});

test("a single hard sentence among mostly easy ones still yields rising average difficulty", () => {
  const text = cached[0].quote.repeat(275) + cached[1].quote.repeat(84) + cached[2].quote;
  const plans = modes.map((mode) => planWeave(text, cached, { mode, percent: 50 }).placements);
  const averages = plans.map((plan) => plan.reduce((sum, { item }) => sum + cached.indexOf(item), 0) / plan.length);
  assert.ok(averages[0] < averages[1] && averages[1] < averages[2], JSON.stringify(averages));
  assert.deepEqual(plans.map((plan) => plan.length), [42, 84, 127]);
});

test("a single harder sentence stays on when removing easy words would invert the average", () => {
  const word = { ...cached[0], quote: "雨伞", english: "umbrella", sentence: false, priority: 4, isNew: false };
  const text = cached[2].quote + "雨伞。".repeat(120);
  const plans = modes.map((mode) => planWeave(text, [word, cached[2]], { mode, percent: 50 }).placements);
  for (const plan of plans) {
    assert.equal(plan.filter(({ item }) => item.sentence).length, 1);
    assert.equal(plan.length, plans[2].length);
  }
});

test("Consolidate keeps an easy sentence share with harder sentence candidates available", () => {
  const sentences = [
    { ...cached[0], level: "A2" },
    { ...cached[1], level: "B1" },
    { ...cached[2], level: "B2" },
  ];
  const umbrella = { ...cached[0], quote: "雨伞", english: "umbrella", sentence: false, level: "A1", isNew: false, priority: 4 };
  const text = "雨停了。风起了。雾散了。雨伞。雨伞。雨伞。雨伞。".repeat(30);
  const plans = modes.map((mode) => planBoth(text, [...sentences, umbrella], mode, {
    weave_max_percent: "35", weave_sentences: "true",
  }));
  assert.deepEqual(plans.map((plan) => plan.filter(({ item }) => item.sentence).length), [14, 28, 42]);
  assert.deepEqual(plans.map((plan) => plan.length), [68, 69, 70]);
  assert.ok(averageLevel(plans[0]) < averageLevel(plans[1]));
  assert.ok(averageLevel(plans[1]) < averageLevel(plans[2]));
});

test("unset ratio uses each level default when comparing sentence difficulty in both readers", () => {
  const hardSentence = { ...cached[2], quote: "雾散了。", level: "B1" };
  const easyWord = { ...cached[0], quote: "雨伞", english: "umbrella", sentence: false, level: "A1", isNew: false, priority: 4 };
  const text = hardSentence.quote + "雨伞。".repeat(120);
  const plans = modes.map((mode) => planBoth(text, [hardSentence, easyWord], mode, { weave_sentences: "true" }));
  assert.deepEqual(plans.map((plan) => plan.filter(({ item }) => item.sentence).length), [1, 1, 1]);
  assert.deepEqual(plans.map((plan) => plan.length), [22, 22, 22]);
  assert.ok(averageLevel(plans[0]) <= averageLevel(plans[1]), JSON.stringify(plans.map(averageLevel)));
  assert.ok(averageLevel(plans[1]) <= averageLevel(plans[2]), JSON.stringify(plans.map(averageLevel)));

  // The sentence costs two words. A short section may only fit it in the higher levels.
  const short = hardSentence.quote + "雨伞。".repeat(5);
  const limited = modes.map((mode) => planBoth(short, [hardSentence, easyWord], mode, { weave_sentences: "true" }));
  assert.deepEqual(limited.map((plan) => plan.filter(({ item }) => item.sentence).length), [0, 1, 1]);
  assert.deepEqual(limited.map((plan) => plan.length), [1, 2, 2]);
});

test("same-level cached words keep strictly increasing counts when difficulty cannot rise", () => {
  const words = ["雨伞", "森林", "微风"].map((quote, index) => ({
    ...cached[0], quote, english: ["umbrella", "forest", "breeze"][index], sentence: false,
    level: "A1", isNew: false, priority: 4,
  }));
  const text = words.map(({ quote }) => `${quote}。`).join("").repeat(80);
  const plans = modes.map((mode) => planBoth(text, words, mode, {
    weave_max_percent: "35", weave_sentences: "false",
  }));
  assert.deepEqual(plans.map((plan) => plan.length), [103, 104, 105]);
  assert.deepEqual(plans.map(averageLevel), [0, 0, 0]);
});

test("unset ratio uses each level default when comparing word difficulty in both readers", () => {
  const familiar = { ...cached[0], quote: "雨伞", english: "umbrella", sentence: false, level: "A1", isNew: false, priority: 4 };
  const fresh = { ...cached[2], quote: "森林", english: "forest", sentence: false, level: "B1", isNew: true, priority: 3, minMode: "mixed" as const };
  const text = ("雨伞。".repeat(48) + "森林。").repeat(5);
  const plans = modes.map((mode) => planBoth(text, [familiar, fresh], mode, { weave_sentences: "false" }));
  assert.ok(averageLevel(plans[0]) < averageLevel(plans[1]), JSON.stringify(plans.map(averageLevel)));
  assert.ok(averageLevel(plans[1]) < averageLevel(plans[2]), JSON.stringify(plans.map(averageLevel)));
});

test("mixed replaces a same-cost easy sentence when that is needed to avoid a tie", () => {
  const repeatedSentences = cached.flatMap((item) => Array.from({ length: 3 }, () => item.quote)).join("");
  const umbrella = { ...cached[0], quote: "雨伞", english: "umbrella", sentence: false, level: "A1", isNew: false, priority: 4 };
  const text = repeatedSentences + "雨伞。".repeat(30);
  const plans = modes.map((mode) => planBoth(text, [...cached, umbrella], mode, {
    weave_max_percent: "35", weave_sentences: "true",
  }));
  assert.ok(averageLevel(plans[0]) < averageLevel(plans[1]));
  assert.ok(averageLevel(plans[1]) < averageLevel(plans[2]));
});
