import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "esbuild";
import * as keys from "../src/components/reading-assistance-events.ts";
import {
  WEAVE_CHANGED_EVENT, parseWeaveMode, parseWeavePercent, planWeave, planWeaveInBlocks,
  withClaimedAnchors, type VisibleWeave, type WeaveMode,
} from "../src/components/weave.ts";
import { SectionAidCache, aidSignature } from "../src/pages/reader/section-aids.ts";

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const text = "雨停了。风起了。雾散了。雨伞。".repeat(120);
const word: VisibleWeave = {
  quote: "雨伞", english: "umbrella", lemma: "umbrella", level: "A1", priority: 4,
  guess: 1, inVocab: false, needsAnchor: false, glossOrdinal: null, sentence: false,
};
const sentences = ["雨停了。", "风起了。", "雾散了。"].map((quote, index) => ({
  ...word, quote, english: ["It stopped raining.", "The wind blew.", "The fog lifted."][index],
  level: ["A1", "A2", "B1"][index], sentence: true, priority: 5,
}));

// Execute the readers' actual request and invalidation callbacks with a single
// open chapter and a controllable Tauri bridge. Effects run once on mount.
function snippet(file: string, start: string, end: string) {
  const source = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, file);
  return source.slice(from, to);
}
function run(source: string, scope: Record<string, unknown>) {
  const { code } = transformSync(source, { loader: "ts", target: "es2022" });
  new Function(...Object.keys(scope), code)(...Object.values(scope));
}

function reader(fill: () => Promise<VisibleWeave[]>, cached: VisibleWeave[]) {
  const window = new EventTarget();
  const calls: string[] = [];
  const scope = {
    window, WEAVE_CHANGED_EVENT, bookId: "book", weaveEnabled: true,
    useCallback: (fn: unknown) => fn, useEffect: (fn: () => void) => fn(),
    invoke: async (name: string) => {
      calls.push(name);
      return name === "weave_visible" ? cached : fill();
    },
  };
  let mode: WeaveMode = "consolidate";
  const settings = snippet("pages/reader/useReadingAssistanceSettings.ts",
    "const mode = settings[WEAVE_MODE_SETTING_KEY]", "const doubleClick =");
  const backendChoicesRef = { current: null };
  const switchTo = (value: WeaveMode) => {
    run(settings, {
      ...keys, ...scope, settings: { weave_mode: value }, backendChoicesRef,
      parseWeavePercent, parseWeaveMode, setWeaveMode: (next: WeaveMode) => { mode = next; },
      setWeavePercent: () => {}, setWeavePercentExplicit: () => {}, setWeaveStyle: () => {},
    });
    assert.equal(mode, value);
  };
  switchTo("consolidate");
  return { scope, calls, switchTo, mode: () => mode };
}

test("TXT: switching approach during a pending fill displays the returned v2 sentences", async () => {
  let resolve!: (items: VisibleWeave[]) => void;
  const pending = new Promise<VisibleWeave[]>((done) => { resolve = done; });
  const { scope, calls, switchTo, mode } = reader(() => pending, [word]);
  type Sections = Map<number, VisibleWeave[]>;
  let sections: Sections = new Map();
  run(snippet("components/TextBookReader.tsx", "const weaveSectionBounds =", "const weavePlan ="), {
    ...scope, document: { toc: [] }, documentBlocks: [{ source_end: text.length }],
    sectionIsMostlyHan: () => true, tocIndexAtOffset: () => 0, PREGLOSS_WINDOW_CHARS: 10000,
    weaveGenerationRef: { current: 0 }, weaveVisitedRef: {}, weaveFilledRef: {}, weaveClaimedRef: {},
    initialLocationRef: {}, parseTextLocation: () => null, progressReadyRef: { current: true },
    requestWeaveAtRef: {}, aidSignature, withClaimedAnchors,
    setWeaveBySection: (value: Sections | ((s: Sections) => Sections)) => {
      sections = typeof value === "function" ? value(sections) : value;
    },
  });
  await settle();
  assert.deepEqual(sections.get(0), [word]);
  switchTo("mixed");
  await settle();
  resolve([word, ...sentences]);
  await settle();
  const plan = planWeaveInBlocks([{ start: 0, text }], sections.get(0)!, 50, undefined, mode());
  assert.equal(plan.placed.filter(({ placement }) => placement.item.sentence).length, 103);
  assert.deepEqual(calls, ["weave_visible", "weave_section"]);
});

test("EPUB: changing approach reuses cached candidates after a failed fill without retrying", async () => {
  const { scope, calls, switchTo, mode } = reader(async () => { throw new Error("offline"); }, sentences);
  const cache = new SectionAidCache<VisibleWeave>();
  const requestWeaveRef = { current: (_index: number) => {} };
  const redraw = () => requestWeaveRef.current(0);
  run(snippet("pages/reader/useFoliateAnnotations.ts", "const requestWeave =", "The in-text word layer").split("/**")[0], {
    ...scope, isTextBook: false, weaveRef: { current: cache }, requestWeaveRef,
    redrawGlosses: () => {}, applyPassiveVocabRef: { current: redraw },
  });
  redraw();
  await settle();
  const count = () => planWeave(text, cache.get(0)!, { mode: mode(), percent: 50 }).placements.length;
  const before = count();
  switchTo("stretch");
  redraw();
  await settle();
  assert.ok(count() > before);
  assert.deepEqual(calls, ["weave_visible", "weave_section"]);
});
