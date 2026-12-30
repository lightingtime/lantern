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

// The real reader: selects words at the end of a two-column spread, rebuilds
// the text nodes under them (as repainting the glosses does), narrows the page
// to one column as a side panel does, then widens it again.
async function exerciseReader() {
  localStorage.setItem("lantern-language", "en");
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const saves: { progress: number; cfi: string }[] = [];
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
      update_reading_progress: (args, original) => { saves.push(args); return original(); },
    },
  });
  type View = HTMLElement & { renderer?: any; lastLocation?: any };
  const waitFor = async <T>(read: () => T, label: string) => {
    const deadline = performance.now() + 20000;
    while (performance.now() < deadline) {
      let value: T | null = null;
      try { value = read(); } catch { /* its section is still loading */ }
      if (value) return value;
      await sleep(25);
    }
    throw new Error("Timed out waiting for " + label);
  };
  (await waitFor(() => document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf")).click();
  const view = await waitFor(() => {
    const found = document.querySelector("foliate-view") as View | null;
    return found?.renderer?.pages > 20 ? found : null;
  }, "paginated book");
  await sleep(800);
  await view.renderer.next();
  await view.renderer.next();
  await sleep(1500);
  const columns = () => view.renderer.getAttribute("max-column-count");
  const out: Record<string, string> = { columnsBefore: columns() };
  const spread = view.lastLocation.cfi;
  const savesBefore = saves.length;

  const page = view.lastLocation.range as Range;
  const doc = page.startContainer.ownerDocument!;
  const visible = [...doc.querySelectorAll("p")].filter(p => page.intersectsNode(p));
  const target = visible.at(-1)!;
  const text = target.firstChild as Text;
  doc.getSelection()!.setBaseAndExtent(text, 0, text, 12);
  await sleep(200);
  text.replaceWith(doc.createTextNode(text.data));
  doc.getSelection()!.removeAllRanges();

  const onPage = () => (view.lastLocation.range as Range).intersectsNode(target);
  const viewer = view.parentElement!;
  viewer.style.width = "520px";
  await waitFor(() => columns() === "1", "one column");
  await sleep(900);
  out.selectionOnPage = String(onPage());
  viewer.style.width = "";
  await waitFor(() => columns() === "2", "two columns");
  await sleep(900);
  out.spreadBack = String(view.lastLocation.cfi === spread);
  out.savedByLayout = String(saves.length - savesBefore);

  // Focus moving to a later page is the reader moving, and is saved.
  const later = [...doc.querySelectorAll("p")].at(-3)!;
  later.tabIndex = 0;
  later.focus();
  await sleep(2000);
  out.savedByFocus = String(saves.length - savesBefore > Number(out.savedByLayout));
  return out;
}

test("a layout change keeps the selection on the page and the progress still", { timeout: 90000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-layout-selection-"));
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
      name: "layout-selection-probe",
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
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=1440,900"]);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.deepEqual(Object.fromEntries(result), {
    columnsBefore: "2", selectionOnPage: "true", spreadBack: "true", savedByLayout: "0", savedByFocus: "true",
  });
});
