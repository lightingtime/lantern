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

// Runs in the real reader (harness book: The Wind in the Willows, public
// domain). Presses the next-page key six times, 100ms apart — faster than one
// page-turn animation — under each page-turn style, and reports how many pages
// the paginator actually moved. Before the fix the presses in between
// collapsed into one, so six presses turned three pages.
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
  const { invoke } = await import("/harness/tauri/core.ts" as string);
  const { emit } = await import("/harness/tauri/event.ts" as string);
  const out: Record<string, string> = {};
  for (const style of ["slide", "cover", "curl", "light", "none"]) {
    await invoke("set_setting", { key: "page_turn_animation", value: style });
    await emit("settings-changed", { values: { page_turn_animation: style } });
    await sleep(300);
    // Each style starts on the first page. One after another they need 30
    // pages, and how many the book has depends on the system's fonts.
    await renderer.goTo({ index: 0, anchor: 0 });
    const before = await settledPage();
    const startedAt = performance.now();
    for (let i = 0; i < 6; i += 1) {
      press("ArrowRight");
      await sleep(100);
    }
    const after = await settledPage();
    out[style] = String(after - before);
    out[style + "Ms"] = String(Math.round(performance.now() - startedAt - 500));
  }
  // Slow presses keep one page each.
  const before = await settledPage();
  for (let i = 0; i < 3; i += 1) {
    press("ArrowLeft");
    await sleep(600);
  }
  out.slowBack = String(before - await settledPage());
  return out;
}



test("rapid page turns", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-rapid-turn-"));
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
      name: "rapid-turn-probe",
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
  for (const style of ["slide", "cover", "curl", "light", "none"]) {
    await t.test(`six quick presses turn six pages (${style})`, () => {
      assert.equal(result.get(style), "6", `ms=${result.get(style + "Ms")}`);
    });
  }
  await t.test("slow presses still turn one page each", () => {
    assert.equal(result.get("slowBack"), "3");
  });
});
