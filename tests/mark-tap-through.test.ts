import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

// The few browser pieces the view, its overlayer and the hook's imports touch.
const makeElement = () => Object.assign(new EventTarget(), {
  style: {}, setAttribute() {}, append() {}, remove() {}, removeChild() {}, open: async () => {}, getRootNode: () => null,
});
class FakeHTMLElement extends EventTarget {
  attachShadow() { return makeElement(); }
  getAttribute() { return null; }
  hasAttribute() { return false; }
}
Object.assign(globalThis, {
  window: globalThis,
  NodeFilter: {},
  __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } } },
  addEventListener() {},
  HTMLElement: FakeHTMLElement,
  customElements: { define() {}, get() {} },
  document: { createElementNS: makeElement, createElement: makeElement, documentElement: { lang: "en" } },
});

const { View } = await import("../public/foliate-js/view.js");
// Bundled because the hook's own imports leave the file extension out.
const bundle = await build({
  entryPoints: [path.resolve(import.meta.dirname, "../src/pages/reader/useFoliateAnnotations.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  jsx: "automatic",
  loader: { ".css": "empty" },
  logLevel: "silent",
});
const { markAnswersTap, vocabMarker } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
) as typeof import("../src/pages/reader/useFoliateAnnotations");

const HIGHLIGHT = "epubcfi(/6/4!/4/2,/1:0,/1:9)";
const SAVED = "epubcfi(/6/4!/4/4,/1:0,/1:9)";
const WATCHED = "epubcfi(/6/4!/4/8,/1:0,/1:9)";
const NOTE = "epubcfi(/6/4!/4/6,/1:0,/1:9)";
const word = { left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20 };
const range = { getClientRects: () => [word], toString: () => "whitewash", startContainer: null };

/** Draws these marks over one word, taps it, and says which marks were opened. */
async function tapOver(...marks: string[]): Promise<string[]> {
  const view = new View();
  await view.open({ sections: [], metadata: {} });
  const doc = new EventTarget();
  let overlayer: { add(key: string, range: unknown, draw: unknown): void } | undefined;
  view.renderer.getContents = () => [{ index: 0, doc, overlayer }];
  view.renderer.dispatchEvent(new CustomEvent("create-overlayer", {
    detail: { doc, index: 0, attach: (made: typeof overlayer) => { overlayer = made; } },
  }));
  for (const key of marks) overlayer!.add(key, range, makeElement);
  view.markAnswersTap = (value: string) => markAnswersTap(
    value,
    new Map([
      [SAVED, vocabMarker({ cfi: SAVED, list_status: "confirmed" }, "red")],
      [WATCHED, vocabMarker({ cfi: WATCHED, list_status: "watchlist" }, "red")],
    ]),
    [{ cfi_range: HIGHLIGHT }],
  );
  const opened: string[] = [];
  view.addEventListener("show-annotation", (event: CustomEvent) => opened.push(event.detail.value));
  doc.dispatchEvent(Object.assign(new Event("click"), { x: 30, y: 20 }));
  return opened;
}

test("a note, or any mark that opens nothing, leaves the tap to the word", async () => {
  assert.deepEqual(await tapOver(NOTE), []);
});

test("highlights and saved words still answer a tap, also under a note", async () => {
  assert.deepEqual(await tapOver(HIGHLIGHT), [HIGHLIGHT]);
  assert.deepEqual(await tapOver(SAVED, NOTE), [SAVED]);
});

test("a word on the watchlist, which the list does not show, leaves the tap to the word", async () => {
  assert.deepEqual(await tapOver(WATCHED), []);
  assert.deepEqual(await tapOver(HIGHLIGHT, WATCHED), [HIGHLIGHT]);
});

test("a word both saved and watched opens the list, whichever row comes last", () => {
  const saved = { cfi: SAVED, list_status: "confirmed" } as const;
  const watched = { cfi: WATCHED, list_status: "watchlist" } as const;
  const opensSaved = { color: "blue", kind: "vocab", sourceLocation: SAVED, tapsThrough: false };
  assert.deepEqual(vocabMarker(watched, "blue", vocabMarker(saved, "red")), opensSaved);
  assert.deepEqual(vocabMarker(saved, "blue", vocabMarker(watched, "red")), opensSaved);
  assert.equal(vocabMarker(watched, "blue", { color: "red", kind: "lookup" }).tapsThrough, true);
});

test("a highlight still answers while a jump's flash is drawn in its place", async () => {
  assert.deepEqual(await tapOver(HIGHLIGHT, HIGHLIGHT), [HIGHLIGHT]);
});
