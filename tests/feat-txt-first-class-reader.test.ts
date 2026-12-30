import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import type { TextBookDocument, TextBookBlock } from "../src/components/text-book-location.ts";
import { parseTextLocation, textLocation } from "../src/components/text-book-location.ts";
import type { SelectionSentenceContext } from "../src/components/reader-interaction.ts";
import type { FoliateSearchYield } from "../src/pages/reader/foliate-types.ts";
import type { SearchChapterGroup } from "../src/pages/reader/book-search.ts";
import {
  averageSecondsPerFraction,
  derivePaceStep,
  minutesLeft,
  PACE_MIN_SAMPLES,
  pushPaceSample,
  type PacePosition,
  type PaceSample,
} from "../src/pages/reader/reading-pace.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadBundledModule<T>(entryPoint: string): Promise<T> {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, entryPoint)],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime-only",
      setup(b) {
        b.onResolve(
          {
            filter: /^(?:@tauri-apps\/.*|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts|.*\/hooks\/useBookmarks|.*\/hooks\/useDictionary|.*\/utils\/logIgnoredError|.*\/ui\/ProgressBar)$/,
          },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const initReactI18next = { type: "3rdParty", init() {} };
            export const useHighlights = () => ({ highlights: [] });
            export const useDictionary = () => ({ words: [] });
            export const logIgnoredError = () => {};
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const arch = () => "aarch64"; export const version = () => "26.1";
            export const platform = () => "macos";
            export const Search = noop;
            export const SearchX = noop;
            export const ChevronDown = noop;
            export const ChevronUp = noop;
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl) as Promise<T>;
}

interface ViewportRectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

const textBookMod = await loadBundledModule<{
  computeTextBookPacePosition: (input: {
    sourceOffset: number;
    sourceEnd: number;
    sectionEndOffset: number;
    isPaginated: boolean;
    clientWidth: number;
    scrollWidth: number;
    clientHeight: number;
    scrollHeight: number;
  }) => PacePosition | null;
  slicePartiallyVisibleBlockText: (
    text: string,
    rects: readonly ViewportRectBox[],
    container: ViewportRectBox,
    isPaginated: boolean,
  ) => string;
  searchTextBookDocument: (
    doc: TextBookDocument,
    query: string,
    options?: { matchCase?: boolean; yieldEveryBlocks?: number },
  ) => AsyncGenerator<FoliateSearchYield>;
  extractTextBookHighlightContext: (
    blocks: readonly TextBookBlock[],
    location: string,
    fallbackText?: string,
    renderedElement?: HTMLElement | null,
    locale?: string,
  ) => { context: string; sentenceContext?: SelectionSentenceContext };
}>("src/components/TextBookReader.tsx");

const bookSearchPanelMod = await loadBundledModule<{
  startCancellableBookSearch: (
    iterator: AsyncIterator<FoliateSearchYield>,
    callbacks: {
      onProgress: (progress: number) => void;
      onGroup: (group: SearchChapterGroup) => void;
      onDone: () => void;
      onError: (error: unknown) => void;
    },
  ) => () => void;
  textLocationFallsWithin: (hitLocation: string, scopeLocation: string) => boolean;
  filterTextGroupsByScope: (
    groups: readonly SearchChapterGroup[],
    scopeLocations: readonly string[],
    scope?: "highlights" | "vocab",
  ) => SearchChapterGroup[];
}>("src/components/BookSearchPanel.tsx");

interface PersistedReadingPace {
  cjkCpm?: number;
  latinCpm?: number;
  cjkSecPerScreen?: number;
  latinSecPerScreen?: number;
  samples: number;
  updatedAt: number;
}

const progressReadoutMod = await loadBundledModule<{
  READING_PACE_STORAGE_KEY: string;
  isMostlyCjkText: (text: string | null | undefined) => boolean | null;
  readPersistedReadingPace: (storage?: Pick<Storage, "getItem"> | null) => PersistedReadingPace | null;
  writePersistedReadingPace: (pace: PersistedReadingPace, storage?: Pick<Storage, "setItem"> | null) => void;
  updatePersistedReadingPace: (
    current: PersistedReadingPace | null,
    observation: {
      elapsedMs: number;
      fractionDelta: number;
      screen: number;
      isCjk: boolean;
      totalChars?: number;
      screenChars?: number;
      now?: number;
    },
  ) => PersistedReadingPace | null;
  baselineSecondsPerFraction: (
    persisted: PersistedReadingPace | null,
    context: {
      isCjk: boolean;
      screen?: number;
      totalChars?: number;
      screenChars?: number;
    },
  ) => number | null;
  resolveSecondsPerFraction: (
    paceWindow: readonly PaceSample[],
    baseline: number | null,
  ) => number | null;
}>("src/pages/reader/useProgressReadout.ts");

function makeBlock(text: string, sourceStart: number, kind: "heading" | "paragraph" = "paragraph"): TextBookBlock {
  return {
    kind,
    text,
    source_start: sourceStart,
    source_end: sourceStart + text.length,
    source_spans: [{ rendered_start: 0, source_start: sourceStart, length: text.length }],
  };
}

function makeSampleDoc(): TextBookDocument {
  const b0 = makeBlock("Chapter 1: The Lantern", 0, "heading");
  const b1 = makeBlock("The quiet lantern glowed brightly in the dusk. Everyone admired the lantern.", 30);
  const b2 = makeBlock("Chapter 2: Harbor Lights", 120, "heading");
  const b3 = makeBlock("C++ notes and (lantern) costs $5.00 in harbor fog. Another lantern shone.", 160);
  return {
    version: 2,
    source_sha256: null,
    coordinate_space: "normalized_utf16",
    chunks: [{ blocks: [b0, b1] }, { blocks: [b2, b3] }],
    toc: [
      { title: "Chapter 1: The Lantern", depth: 0, source_offset: 0 },
      { title: "Chapter 2: Harbor Lights", depth: 0, source_offset: 120 },
    ],
  };
}

// ---------------------------------------------------------------------------
// 1. TXT Viewport Text Slicing & Highlight Context
// ---------------------------------------------------------------------------

test("[I4] slicePartiallyVisibleBlockText handles fully visible, offscreen, multi-column, and scrolled partial blocks", () => {
  const container: ViewportRectBox = { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 };
  const sample = "Alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa.";

  // Fully inside viewport -> full text verbatim
  assert.equal(
    textBookMod.slicePartiallyVisibleBlockText(
      sample,
      [{ left: 40, right: 760, top: 80, bottom: 200, width: 720, height: 120 }],
      container,
      true,
    ),
    sample,
  );

  // Completely outside viewport -> empty
  assert.equal(
    textBookMod.slicePartiallyVisibleBlockText(
      sample,
      [{ left: 820, right: 1500, top: 80, bottom: 200, width: 680, height: 120 }],
      container,
      true,
    ),
    "",
  );

  // Paginated multi-column block spanning col 1 (off-left), col 2 (visible), col 3 (off-right)
  const middleSlice = textBookMod.slicePartiallyVisibleBlockText(
    sample,
    [
      { left: -780, right: -20, top: 48, bottom: 548, width: 760, height: 500 },
      { left: 20, right: 780, top: 48, bottom: 548, width: 760, height: 500 },
      { left: 820, right: 1580, top: 48, bottom: 548, width: 760, height: 500 },
    ],
    container,
    true,
  );
  assert.ok(middleSlice.length > 10 && middleSlice.length < sample.length);
  assert.ok(!middleSlice.startsWith("Alpha"), "column 1 text should be excluded");
  assert.ok(!middleSlice.endsWith("papa."), "column 3 text should be excluded");

  // Scrolled tall paragraph clipped at top and bottom
  const scrolledSlice = textBookMod.slicePartiallyVisibleBlockText(
    sample,
    [{ left: 40, right: 760, top: -600, bottom: 1200, width: 720, height: 1800 }],
    container,
    false,
  );
  assert.ok(scrolledSlice.length > 10 && scrolledSlice.length < sample.length);
});

test("[I4] extractTextBookHighlightContext resolves full paragraph and neighboring sentenceContext", () => {
  const paragraph = "The night was calm. A bright lantern hung above the pier. Waves lapped softly against the stones.";
  const block = makeBlock(paragraph, 500);
  const wordStart = paragraph.indexOf("lantern");
  const loc = textLocation(500 + wordStart, 500 + wordStart + "lantern".length);

  const result = textBookMod.extractTextBookHighlightContext([block], loc, "lantern", null, "en");
  assert.equal(result.context, paragraph);
  assert.equal(result.sentenceContext?.sentence, "A bright lantern hung above the pier.");
  assert.equal(result.sentenceContext?.previousSentence, "The night was calm.");
  assert.equal(result.sentenceContext?.nextSentence, "Waves lapped softly against the stones.");

  // Fallback on unparseable location
  const fallback = textBookMod.extractTextBookHighlightContext([block], "invalid", "lantern");
  assert.deepEqual(fallback, { context: "lantern" });
});

// ---------------------------------------------------------------------------
// 2. TXT Pace Position Calculation
// ---------------------------------------------------------------------------

test("[I4] computeTextBookPacePosition matches EPUB PacePosition contract in paginated and scrolled modes", () => {
  const paginated = textBookMod.computeTextBookPacePosition({
    sourceOffset: 25_000,
    sourceEnd: 100_000,
    sectionEndOffset: 40_000,
    isPaginated: true,
    clientWidth: 800,
    scrollWidth: 80_000,
    clientHeight: 600,
    scrollHeight: 600,
  });
  assert.ok(paginated);
  assert.equal(paginated.fraction, 0.25);
  assert.equal(paginated.sectionEnd, 0.4);
  assert.equal(paginated.screen, 0.01);

  // Turning 1 spread (0.01 fraction) over 25s produces a qualifying pace sample.
  const step = derivePaceStep(
    { fraction: paginated.fraction, screen: paginated.screen, timestampMs: 1_000 },
    { fraction: paginated.fraction + 0.01, screen: paginated.screen, timestampMs: 26_000 },
  );
  assert.equal(step.kind, "sample");

  // Jumping via scrubber (0.30 fraction = 30 screens) resets instead of polluting pace.
  const jump = derivePaceStep(
    { fraction: paginated.fraction, screen: paginated.screen, timestampMs: 1_000 },
    { fraction: paginated.fraction + 0.30, screen: paginated.screen, timestampMs: 2_000 },
  );
  assert.equal(jump.kind, "reset");

  // Scrolled mode uses clientHeight / scrollHeight.
  const scrolled = textBookMod.computeTextBookPacePosition({
    sourceOffset: 50_000,
    sourceEnd: 100_000,
    sectionEndOffset: 100_000,
    isPaginated: false,
    clientWidth: 800,
    scrollWidth: 800,
    clientHeight: 700,
    scrollHeight: 35_000,
  });
  assert.ok(scrolled);
  assert.equal(scrolled.fraction, 0.5);
  assert.equal(scrolled.screen, 0.02);

  // Invalid dimensions yield null.
  assert.equal(
    textBookMod.computeTextBookPacePosition({
      sourceOffset: 0,
      sourceEnd: 0,
      sectionEndOffset: 0,
      isPaginated: true,
      clientWidth: 800,
      scrollWidth: 800,
      clientHeight: 600,
      scrollHeight: 600,
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// 3. TXT Full-Book Search, Cancellation, and Scope Filtering
// ---------------------------------------------------------------------------

test("[I4] searchTextBookDocument groups matches by TOC chapter, escapes regex syntax, and emits textloc:v2 locations", async () => {
  const doc = makeSampleDoc();
  const groups: SearchChapterGroup[] = [];
  const progresses: number[] = [];
  let sawDone = false;

  for await (const yieldItem of textBookMod.searchTextBookDocument(doc, "lantern")) {
    if (yieldItem === "done") sawDone = true;
    else if ("progress" in yieldItem) progresses.push(yieldItem.progress);
    else groups.push({ label: yieldItem.label, hits: yieldItem.subitems });
  }

  assert.equal(sawDone, true);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].label, "Chapter 1: The Lantern");
  assert.equal(groups[0].hits.length, 3); // 1 in heading + 2 in body
  assert.equal(groups[1].label, "Chapter 2: Harbor Lights");
  assert.equal(groups[1].hits.length, 2);
  assert.equal(progresses[progresses.length - 1], 1);

  // Every hit has a valid textloc:v2:start:end location and non-empty match excerpt.
  for (const group of groups) {
    for (const hit of group.hits) {
      const parsed = parseTextLocation(hit.cfi);
      assert.ok(parsed && parsed.end > parsed.start, `invalid textloc: ${hit.cfi}`);
      assert.equal(hit.excerpt?.match?.toLowerCase(), "lantern");
    }
  }

  // Regex metacharacters search literally without throwing.
  const literalGroups: SearchChapterGroup[] = [];
  for await (const item of textBookMod.searchTextBookDocument(doc, "C++")) {
    if (item !== "done" && !("progress" in item)) {
      literalGroups.push({ label: item.label, hits: item.subitems });
    }
  }
  assert.equal(literalGroups.length, 1);
  assert.equal(literalGroups[0].hits.length, 1);
  assert.equal(literalGroups[0].hits[0].excerpt?.match, "C++");

  // Case-sensitive mode respects case.
  const caseGroups: SearchChapterGroup[] = [];
  for await (const item of textBookMod.searchTextBookDocument(doc, "Lantern", { matchCase: true })) {
    if (item !== "done" && !("progress" in item)) {
      caseGroups.push({ label: item.label, hits: item.subitems });
    }
  }
  assert.equal(caseGroups.length, 1);
  assert.equal(caseGroups[0].hits.length, 1);
});

test("[I4] searchTextBookDocument integrates with startCancellableBookSearch and aborts cleanly via iterator.return()", async () => {
  const blocks: TextBookBlock[] = [];
  const toc: TextBookDocument["toc"] = [];
  let cursor = 0;
  for (let ch = 0; ch < 20; ch += 1) {
    toc.push({ title: `Chapter ${ch + 1}`, depth: 0, source_offset: cursor });
    const text = `Chapter ${ch + 1} mentions lantern once.`;
    blocks.push(makeBlock(text, cursor));
    cursor += text.length + 1;
  }
  const bigDoc: TextBookDocument = {
    version: 2,
    source_sha256: null,
    coordinate_space: "normalized_utf16",
    chunks: [{ blocks }],
    toc,
  };

  const iterator = textBookMod.searchTextBookDocument(bigDoc, "lantern", { yieldEveryBlocks: 1 });
  let returnCalls = 0;
  const origReturn = iterator.return.bind(iterator);
  iterator.return = ((...args: Parameters<typeof origReturn>) => {
    returnCalls += 1;
    return origReturn(...args);
  }) as typeof iterator.return;

  const groups: SearchChapterGroup[] = [];
  let doneCalled = false;
  const cancel = bookSearchPanelMod.startCancellableBookSearch(iterator, {
    onProgress: () => {},
    onGroup: (group) => {
      groups.push(group);
      if (groups.length === 1) cancel();
    },
    onDone: () => { doneCalled = true; },
    onError: (err) => { throw err; },
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(returnCalls, 1);
  assert.equal(groups.length, 1);
  assert.equal(doneCalled, false);
});

test("[I4] filterTextGroupsByScope filters textloc:v2 hits by highlight ranges and vocab point/range locations", () => {
  const groups: SearchChapterGroup[] = [
    {
      label: "Chapter 1",
      hits: [
        { cfi: textLocation(40, 47), excerpt: { pre: "The ", match: "lantern", post: " glowed" } },
        { cfi: textLocation(100, 107), excerpt: { pre: "Another ", match: "lantern", post: "." } },
      ],
    },
    {
      label: "Chapter 2",
      hits: [
        { cfi: textLocation(250, 257), excerpt: { pre: "Far ", match: "lantern", post: "" } },
      ],
    },
  ];

  // Highlight spanning [30, 80] matches only the first hit and drops Chapter 2.
  const highlightFiltered = bookSearchPanelMod.filterTextGroupsByScope(groups, [textLocation(30, 80)]);
  assert.equal(highlightFiltered.length, 1);
  assert.equal(highlightFiltered[0].label, "Chapter 1");
  assert.equal(highlightFiltered[0].hits.length, 1);
  assert.equal(highlightFiltered[0].hits[0].cfi, textLocation(40, 47));

  // Vocab point location inside the second hit matches only that hit.
  const vocabFiltered = bookSearchPanelMod.filterTextGroupsByScope(groups, [textLocation(102, 102)]);
  assert.equal(vocabFiltered.length, 1);
  assert.equal(vocabFiltered[0].hits.length, 1);
  assert.equal(vocabFiltered[0].hits[0].cfi, textLocation(100, 107));
});

// ---------------------------------------------------------------------------
// 4. Persistent Reading-Pace Baseline (CJK vs Latin EMA)
// ---------------------------------------------------------------------------

test("[I4] persistent reading-pace baseline stays null when unseeded, persists EMA across cold opens, and refines live", () => {
  const store = new Map<string, string>();
  const mockStorage: Pick<Storage, "getItem" | "setItem"> = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => { store.set(key, value); },
  };

  // Unseeded storage -> null (cold open shows "calculating…" until real data exists).
  assert.equal(progressReadoutMod.readPersistedReadingPace(mockStorage), null);
  assert.equal(progressReadoutMod.resolveSecondsPerFraction([], null), null);

  // Corrupted or out-of-range JSON -> safely ignored.
  mockStorage.setItem(progressReadoutMod.READING_PACE_STORAGE_KEY, "{not-json");
  assert.equal(progressReadoutMod.readPersistedReadingPace(mockStorage), null);
  mockStorage.setItem(
    progressReadoutMod.READING_PACE_STORAGE_KEY,
    JSON.stringify({ cjkCpm: 999_999, latinCpm: -5, samples: 1, updatedAt: 1 }),
  );
  assert.equal(progressReadoutMod.readPersistedReadingPace(mockStorage), null);

  // Record a Latin TXT reading step: 1,000 chars read in 60s = 1000 CPM, 1 screen = 60s/screen.
  let pace = progressReadoutMod.updatePersistedReadingPace(null, {
    elapsedMs: 60_000,
    fractionDelta: 0.01,
    screen: 0.01,
    isCjk: false,
    totalChars: 100_000,
    now: 1000,
  });
  assert.ok(pace);
  assert.equal(pace.latinCpm, 1000);
  assert.equal(pace.latinSecPerScreen, 60);
  assert.equal(pace.cjkCpm, undefined);

  // Record a faster step (1500 CPM) -> EMA moves smoothly (0.8 * 1000 + 0.2 * 1500 = 1100).
  pace = progressReadoutMod.updatePersistedReadingPace(pace, {
    elapsedMs: 40_000,
    fractionDelta: 0.01,
    screen: 0.01,
    isCjk: false,
    totalChars: 100_000,
    now: 2000,
  });
  assert.ok(pace);
  assert.equal(pace.latinCpm, 1100);

  // Record a separate CJK reading step (400 CPM) without touching Latin baseline.
  pace = progressReadoutMod.updatePersistedReadingPace(pace, {
    elapsedMs: 60_000,
    fractionDelta: 0.008,
    screen: 0.008,
    isCjk: true,
    totalChars: 50_000,
    now: 3000,
  });
  assert.ok(pace);
  assert.equal(pace.cjkCpm, 400);
  assert.equal(pace.latinCpm, 1100);

  // Round-trip through storage.
  progressReadoutMod.writePersistedReadingPace(pace, mockStorage);
  const reloaded = progressReadoutMod.readPersistedReadingPace(mockStorage);
  assert.ok(reloaded);
  assert.equal(reloaded.cjkCpm, 400);
  assert.equal(reloaded.latinCpm, 1100);

  // Cold open of a 40,000-char CJK TXT book immediately projects 100 minutes (6000s whole book).
  const cjkBaseline = progressReadoutMod.baselineSecondsPerFraction(reloaded, {
    isCjk: true,
    screen: 0.02,
    totalChars: 40_000,
  });
  assert.equal(cjkBaseline, 6000);
  assert.equal(minutesLeft(progressReadoutMod.resolveSecondsPerFraction([], cjkBaseline), 0.5), 50);

  // 1 live sample blends (1/3 live + 2/3 baseline) instead of jumping or showing "calculating…".
  const oneSample: PaceSample[] = [{ elapsedMs: 30_000, fractionDelta: 0.01 }]; // live = 3000s/fraction
  const blended = progressReadoutMod.resolveSecondsPerFraction(oneSample, cjkBaseline);
  assert.ok(blended !== null);
  assert.ok(Math.abs(blended - (3000 * (1 / PACE_MIN_SAMPLES) + 6000 * (1 - 1 / PACE_MIN_SAMPLES))) < 1e-6);

  // At PACE_MIN_SAMPLES, exact live window takes over completely.
  const fullWindow: PaceSample[] = Array.from({ length: PACE_MIN_SAMPLES }, () => ({
    elapsedMs: 30_000,
    fractionDelta: 0.01,
  }));
  let pushed: PaceSample[] = [];
  for (const s of fullWindow) pushed = pushPaceSample(pushed, s);
  assert.equal(
    progressReadoutMod.resolveSecondsPerFraction(pushed, cjkBaseline),
    averageSecondsPerFraction(pushed),
  );
});

test("[I4] isMostlyCjkText distinguishes CJK, Latin, and indeterminate samples", () => {
  assert.equal(progressReadoutMod.isMostlyCjkText("这是一段足够长的中文小说正文，用来验证阅读速度按语种分别统计。"), true);
  assert.equal(progressReadoutMod.isMostlyCjkText("This is an English paragraph with one 中文 quote inside it."), false);
  assert.equal(progressReadoutMod.isMostlyCjkText("short"), null);
});

// ---------------------------------------------------------------------------
// 5. Source Wiring Verification (Behavior Tracking, Search, Scrubber, Footnote Lookup)
// ---------------------------------------------------------------------------

test("[I4] Reader.tsx, TextBookReader.tsx, BookSearchPanel.tsx, and useReadingBehaviorTracking.ts wire all TXT parity and footnote lookup contracts", () => {
  const readerSrc = readFileSync(path.join(REPO_ROOT, "src/pages/Reader.tsx"), "utf8");
  const behaviorSrc = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useReadingBehaviorTracking.ts"), "utf8");
  const searchSrc = readFileSync(path.join(REPO_ROOT, "src/components/BookSearchPanel.tsx"), "utf8");

  // TXT enabled for scrubber + search
  assert.match(readerSrc, /const supportsScrubber = \(book\?\.render_format \|\| book\?\.format\) === "epub" \|\| isTextBook;/);
  assert.match(readerSrc, /const supportsSearch = \(book\?\.render_format \|\| book\?\.format\) === "epub" \|\| isTextBook;/);

  // TXT viewport text + behavior tracking + highlight context + scrubber commit
  assert.match(readerSrc, /textBookReaderRef\.current\?\.getViewportText\(\)/);
  assert.match(readerSrc, /noteReadingRelocate\(\{/);
  assert.match(readerSrc, /textBookReaderRef\.current\?\.getHighlightContext\(/);
  assert.match(readerSrc, /textReader\.goToFraction\(fraction\)/);
  assert.match(readerSrc, /textSearchRef=\{textBookReaderRef\}/);

  // Footnote word-tap lookup custom event listener
  assert.match(readerSrc, /window\.addEventListener\("lantern:footnote-word-lookup"/);
  assert.match(readerSrc, /window\.removeEventListener\("lantern:footnote-word-lookup"/);

  // Behavior tracking runs even when viewRef.current is null (TXT books)
  assert.doesNotMatch(behaviorSrc, /const view = viewRef\.current;\s*if \(!view\) return;/);
  assert.match(behaviorSrc, /if \(view\) view\.addEventListener\("relocate", onRelocate\);/);
  assert.match(behaviorSrc, /noteRelocate:/);

  // BookSearchPanel accepts textSearchRef and supports textloc scope filtering
  assert.match(searchSrc, /textSearchRef\?:/);
  assert.match(searchSrc, /filterTextGroupsByScope/);
});

test("TXT highlight search excludes partial overlaps and edge contact but keeps exact matches", () => {
  const hits = [[1, 3], [3, 10], [1, 2], [5, 8], [2, 5], [3, 4]].map(([start, end]) => ({
    cfi: textLocation(start, end), excerpt: { pre: "", match: "x", post: "" },
  }));
  const filter = bookSearchPanelMod.filterTextGroupsByScope;
  const groups = [{ label: "One", hits }];
  assert.deepEqual(filter(groups, [textLocation(2, 5)], "highlights")[0].hits, hits.slice(4));
  assert.deepEqual(filter(groups, [textLocation(3, 3)], "highlights"), []);
});
