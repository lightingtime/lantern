// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";
import { longEpub } from "./long-epub-fixture.ts";

Object.assign(globalThis, {
  NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, SHOW_CDATA_SECTION: 8, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});
type Box = Record<"left" | "top" | "width" | "height", number>;
const { unscaledBox } = await import("../public/foliate-js/paginator.js") as unknown as {
  unscaledBox: (box: Box, scale?: number) => Box;
};

// The page is scaled down while a sheet is up. The keyboard lays it out again
// just then, and the text came out narrower and stayed so (real reader).
async function exerciseReader() {
  localStorage.setItem("lantern-language", "en");
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const waitFor = async <T>(read: () => T, label: string) => {
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await sleep(25);
    }
    const view = document.querySelector("foliate-view") as (Element & { renderer?: any }) | null;
    let pages = "?";
    try { pages = String(view?.renderer?.pages); } catch { /* loading */ }
    throw new Error("Timed out waiting for " + label + " at " + location.pathname
      + " renderer=" + view?.renderer?.localName + " pages=" + pages);
  };
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
    },
  });
  type Paginator = Element & {
    page: number;
    pages: number;
    goTo(target: { index: number; anchor: number }): Promise<void>;
  };
  const paginator = () => {
    const view = document.querySelector("foliate-view") as (Element & { renderer?: Paginator }) | null;
    const renderer = view?.renderer;
    try {
      return renderer?.localName === "foliate-paginator" && renderer.pages > 20 ? renderer : null;
    } catch {
      return null; // its section is still loading
    }
  };
  const cover = await waitFor(() =>
    document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf");
  cover.click();
  const renderer = await waitFor(paginator, "paginated book");
  await sleep(800);
  const press = (key: string) => window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  // Waits until the page has stayed put for half a second.
  const settledPage = async () => {
    let last = renderer.page;
    let stableSince = performance.now();
    const deadline = performance.now() + 8000;
    while (performance.now() < deadline) {
      await sleep(25);
      if (renderer.page !== last) {
        last = renderer.page;
        stableSince = performance.now();
      } else if (performance.now() - stableSince > 500) return last;
    }
    return last;
  };
  const viewport = document.querySelector<HTMLElement>(".reader-page-viewport")!;
  const look = async () => {
    await sleep(500);
    const page = (renderer as any).getContents()[0].doc as Document;
    return [page.defaultView!.getComputedStyle(page.documentElement).columnWidth, renderer.pages].join(" of ");
  };
  const { invoke } = await import("/harness/tauri/core.ts" as string);
  const { emit } = await import("/harness/tauri/event.ts" as string);
  await renderer.goTo({ index: 0, anchor: 0 });
  await settledPage();
  const out: Record<string, string> = { start: await look() };
  viewport.parentElement!.style.transform = "scale(0.98)";
  out.scaled = await look();
  viewport.style.maxHeight = "360px"; // the keyboard comes
  out.keyboard = await look();
  viewport.style.maxHeight = "";
  out.keyboardGone = await look();
  for (const style of ["slide", "cover", "curl", "none"]) {
    await invoke("set_setting", { key: "page_turn_animation", value: style });
    await emit("settings-changed", { values: { page_turn_animation: style } });
    await sleep(300);
    const before = await settledPage();
    press("ArrowRight");
    out[style] = String(await settledPage() - before);
  }
  viewport.parentElement!.style.transform = "";
  out.back = await look();
  return out;
}

test("a page scaled down behind a sheet is laid out at its own size", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-scaled-page-"));
  const epub = join(userDataDir, "willows-long.epub");
  await writeFile(epub, longEpub());
  // Read by the harness when the server starts (`vite.config.harness.ts`).
  process.env.HARNESS_EPUB = epub;
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "scaled-page-probe",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend", attrs: { type: "module" },
        children: `(${exerciseReader.toString()})().catch(e => ({ error: String(e) }))
          .then(data => fetch("/__result?" + new URLSearchParams(data)))`,
      }],
      configureServer(vite) {
        vite.middlewares.use("/__result", (req, res) => {
          results.emit("result", new URL(req.url!, "http://localhost").searchParams);
          res.end();
        });
      },
    }],
  });
  t.after(() => server.close());
  await server.listen();
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=1280,800"]);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.get("error"), null);
  assert.match(result.get("start")!, /^\d+px of \d+$/);
  assert.notEqual(result.get("keyboard"), result.get("start"), "the page was laid out again meanwhile");
  assert.equal(result.get("keyboard")!.split(" ")[0], result.get("start")!.split(" ")[0]);
  for (const state of ["scaled", "keyboardGone", "back"]) assert.equal(result.get(state), result.get("start"), state);
  for (const style of ["slide", "cover", "curl", "none"]) assert.equal(result.get(style), "1", style);
});

test("a box is given without the scale, and exactly", () => {
  const box = { left: 10, top: 20, width: 386, height: 666 };
  assert.deepEqual(unscaledBox(box, 1), box);
  for (const scale of [0.94, 0.979, 0.9991, 0.99985, 0.9999, 0.999999]) {
    const seen = { left: 10 * scale, top: 20 * scale, width: 386 * scale, height: 666 * scale };
    assert.deepEqual(unscaledBox(seen, scale), box);
  }
  assert.deepEqual(unscaledBox(box, Number.NaN), box);
});
