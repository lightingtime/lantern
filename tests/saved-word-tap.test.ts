// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";

/**
 * Marks a word as watched, then as saved, and taps it each time. `?platform=ios`
 * takes the iPad's tap path in a wide window, `&center` picks a word in the
 * page's middle, where the word card waits for a second tap, and `&pin` keeps
 * the right panel beside the page.
 */
async function tapMarkedWord() {
  const probe = window as any;
  const asked = new URLSearchParams(location.search);
  const center = asked.has("center");
  if (asked.has("platform")) probe.__TAURI_INTERNALS__ ??= {};
  if (asked.has("pin")) localStorage.setItem("reader-side-pins", JSON.stringify({ left: false, right: true }));
  let vocab: unknown[] = [];
  probe.__PERF_OVERRIDES__ = { list_vocab_words: () => vocab };
  const waitFor = async <T>(read: () => T, label: string) => {
    const start = performance.now();
    for (;;) {
      const value = read();
      if (value) return value;
      if (performance.now() - start > 15000) throw new Error(`timed out: ${label}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  };
  const settle = () => new Promise((done) => setTimeout(done, 700));
  const card = () => !!document.querySelector("[data-quick-bar]");
  const list = () => document.querySelectorAll("[role=tab]")[1]?.getAttribute("aria-selected") === "true";

  (await waitFor(() => document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf")).click();
  const view = await waitFor(() => {
    const found = document.querySelector("foliate-view") as any;
    return found?.renderer?.getContents()[0]?.doc.body.textContent.trim() ? found : null;
  }, "book");
  await settle();

  const { doc, index } = view.renderer.getContents()[0];
  const frame = doc.defaultView.frameElement;
  const wordToTap = () => {
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement.closest("a,h1,h2,h3,ruby")) continue;
      for (const match of node.data.matchAll(/\b[a-z]{5,}\b/g)) {
        const range = doc.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const box = range.getBoundingClientRect();
        const left = box.left + frame.getBoundingClientRect().left;
        const top = box.top + frame.getBoundingClientRect().top;
        const middle = (left + box.width / 2) / innerWidth;
        const placed = center ? middle > 0.4 && middle < 0.6 : left > 0 && middle < 0.2;
        if (placed && top > 100 && top < innerHeight - 150) {
          return { range, word: match[0] };
        }
      }
    }
    return null;
  };
  const { range, word } = (await waitFor(wordToTap, "a word to tap"))!;
  const cfi = view.getCFI(index, range);
  const tapAs = async (list_status: string) => {
    vocab = [{
      id: "w", book_id: "book-epub-reading", word, definition: "meaning", cfi, list_status,
      mastery: "learning", created_at: 1, updated_at: 1,
    }];
    dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId: "book-epub-reading" } }));
    await settle();
    // Found again: the word's gloss rebuilds the text it was found in.
    const box = view.resolveCFI(cfi).anchor(doc).getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, view: doc.defaultView, detail: 1,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    doc.elementFromPoint(at.clientX, at.clientY).dispatchEvent(new (doc.defaultView as any).MouseEvent("click", at));
    await settle();
    return { card: card(), list: list(), marked: view.markAnswersTap(cfi) };
  };
  const watched = await tapAs("watchlist");
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  await settle();
  const closed = !card();
  return { width: innerWidth, watched, closed, saved: await tapAs("confirmed") };
}

const PHONE = "500,900";
const IPAD = "1200,900";
const CASES = [
  { name: "a phone page's edge", window: PHONE, query: "" },
  { name: "an iPad page's edge", window: IPAD, query: "?platform=ios" },
  { name: "an iPad page's middle", window: IPAD, query: "?platform=ios&center" },
  { name: "an iPad page's edge, panel pinned", window: IPAD, query: "?platform=ios&pin" },
  { name: "an iPad page's middle, panel pinned", window: IPAD, query: "?platform=ios&pin&center" },
];

test("a saved word opens its list alone, a watched one its card", { timeout: 150000 }, async (t) => {
  const results = new EventEmitter();
  const cacheDir = await mkdtemp(join(tmpdir(), "lantern-saved-word-tap-"));
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(cacheDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "saved-word-tap-probe",
      enforce: "pre",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend",
        children: `(${tapMarkedWord.toString()})().catch(error => ({ error: String(error) }))
          .then(data => fetch("/__result?" + encodeURIComponent(JSON.stringify(data))))`,
      }],
      configureServer(vite) {
        vite.middlewares.use("/__result", (req, res) => {
          results.emit("result", JSON.parse(decodeURIComponent(req.url!.split("?")[1])));
          res.end();
        });
      },
    }],
  });
  t.after(async () => {
    await server.close();
    await rm(cacheDir, { recursive: true, force: true });
  });
  await server.listen();
  for (const { name, window: size, query } of CASES) {
    await t.test(name, async (t) => {
      const userDataDir = await mkdtemp(join(tmpdir(), "lantern-saved-word-tap-"));
      const args = buildHeadlessChromeArgs(userDataDir, [`--window-size=${size}`]);
      args[args.length - 1] = server.resolvedUrls!.local[0] + query;
      const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
      t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
      chrome.once("error", (error) => results.emit("error", error));
      const [result] = await once(results, "result", { signal: t.signal });
      assert.equal(result.error, undefined);
      assert.equal(result.width < 768, size === PHONE, `the window is ${result.width} px wide`);
      assert.deepEqual(result.watched, { card: true, list: false, marked: false });
      assert.equal(result.closed, true);
      assert.deepEqual(result.saved, { card: false, list: true, marked: true });
    });
  }
});
