// @browser-test
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome, waitForBrowserWsUrl } from "./headless-chrome-helper.ts";

async function exerciseRealSelections() {
  const { installWeave, visibleTextOfRange, weaveContextOfRange, readingAssistReplacementsOf } = (window as any).reader;

  function readSelection(text: string, items: Array<Record<string, unknown>>, extra: string, wholeParagraph = false) {
    const book = document.createElement("article");
    const paragraph = book.appendChild(document.createElement("p"));
    paragraph.textContent = text;
    const other = book.appendChild(document.createElement("p"));
    other.textContent = extra;
    document.body.replaceChildren(book);
    installWeave(document, items, { mode: "stretch", percent: 50 });
    const english = Array.from(book.querySelectorAll<HTMLElement>("[data-weave-en]"));
    const first = english[0].firstChild!;
    const last = english.at(-1)!.firstChild!;
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.textContent?.length ?? 0);
    if (wholeParagraph) range.selectNodeContents(paragraph);
    const selected = visibleTextOfRange(range);
    const context = weaveContextOfRange(range);
    return { selected, replacements: context.weaveReplacements ?? [], compact: readingAssistReplacementsOf(context) };
  }

  const chineseSentences = Array.from({ length: 88 }, (_, i) => `第${i + 1}天他们又一起去了河边散步。`);
  const sentenceItems = chineseSentences.map((quote, i) => ({
    quote,
    english: `On day ${i + 1}, they went for another walk together along the bank of the river.`,
    sentence: true,
    lemma: "walk",
    level: "A2",
    priority: 1,
    guess: 1,
    inVocab: false,
    glossOrdinal: null,
    needsAnchor: false,
  }));
  const sentence = readSelection(chineseSentences.join(""), sentenceItems, "天".repeat(5_000));

  const repeated = "出去。".repeat(2_001);
  const word = readSelection(repeated, [{
    quote: "出去。",
    english: "go",
    sentence: false,
    lemma: "go",
    level: "A2",
    priority: 0,
    guess: 1,
    inVocab: true,
    glossOrdinal: null,
    needsAnchor: false,
  }], "天".repeat(11_000));

  const longTranslation = readSelection("出去。".repeat(12_001), [{
    ...sentenceItems[0], quote: "出去", english: "go", lemma: "go",
    sentence: false, priority: 0, inVocab: true,
  }], "天".repeat(66_000), true);

  return {
    longTranslation: {
      visibleChars: longTranslation.selected.length,
      compact: longTranslation.compact,
    },
    sentence: {
      visibleChars: sentence.selected.length,
      mappedOccurrences: sentence.replacements.length,
      omitted: sentence.compact?.omittedOccurrenceCount,
      pairChars: sentence.compact?.pairs.reduce((total: number, pair: any) => total + pair.english.length + pair.original.length + (pair.selected?.length ?? 0), 0),
      selectedFieldsOmitted: sentence.compact?.pairs.every((pair: any) => pair.selected === undefined),
      orderRuns: sentence.compact?.order.length,
    },
    word: {
      visibleChars: word.selected.length,
      mappedOccurrences: word.replacements.length,
      omitted: word.compact?.omittedOccurrenceCount,
      order: word.compact?.order,
      selectedFieldOmitted: word.compact?.pairs[0]?.selected === undefined,
    },
  };
}

test("actual installed DOM selections compact before command payload validation", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { installWeave } from "./src/components/weave";
      export { visibleTextOfRange, weaveContextOfRange } from "./src/components/reader-interaction";
      export { readingAssistReplacementsOf } from "./src/services/aiHandoff";` },
    bundle: true,
    write: false,
    globalName: "reader",
    format: "iife",
  });
  const userDataDir = mkdtempSync(join(tmpdir(), "lantern-weave-budget-"));
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  let cdp: WebSocket | undefined;
  try {
    const url = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
    const targets = await (await fetch(`http://${url.host}/json/list`)).json();
    cdp = new WebSocket(targets.find((target: { type: string }) => target.type === "page").webSocketDebuggerUrl);
    const socket = cdp;
    const result = await new Promise<Awaited<ReturnType<typeof exerciseRealSelections>>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Weave budget selection test timed out")), 30_000);
      socket.onmessage = ({ data }) => {
        const response = JSON.parse(data);
        if (response.id !== 1) return;
        clearTimeout(timer);
        if (response.error || response.result.exceptionDetails) {
          reject(new Error(response.error?.message ?? response.result.exceptionDetails.exception.description));
        } else {
          resolve(response.result.result.value);
        }
      };
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: {
          awaitPromise: true,
          returnByValue: true,
          expression: `${bundle.outputFiles[0].text}\n(${exerciseRealSelections.toString()})()`,
        },
      }));
    });
    assert.deepEqual(result.longTranslation, {
      visibleChars: 36_003,
      compact: {
        pairs: [{ kind: "word", original: "出去", english: "go" }],
        order: [[0, 12_001]],
        omittedOccurrenceCount: 0,
      },
    });
    assert.deepEqual(result.sentence, {
      visibleChars: 6_591,
      mappedOccurrences: 88,
      omitted: 0,
      pairChars: 7_990,
      selectedFieldsOmitted: true,
      orderRuns: 88,
    });
    assert.deepEqual(result.word, {
      visibleChars: 4_002,
      mappedOccurrences: 2_001,
      omitted: 0,
      order: [[0, 2_001]],
      selectedFieldOmitted: true,
    });
  } finally {
    await stopHeadlessChrome({ cdp, chrome, userDataDir });
    rmSync(userDataDir, { recursive: true, force: true });
  }
});
