// @browser-test
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome,
} from "./headless-chrome-helper.ts";

// Runs in the real reader. Hold the first section until the layout hint is
// visible, then fail it once. Retry must open the unmodified synthetic EPUB.
async function exerciseReader() {
  localStorage.setItem("lantern-language", "en");
  const waitFor = async <T>(read: () => T, label: string) => {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      const value = read();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    // Name what was on screen, so a timeout in CI says where the open stopped.
    const shown = Array.from(document.querySelectorAll('[role="status"], [role="alert"]'), el => el.textContent);
    throw new Error("Timed out waiting for " + label + "; on screen: " + JSON.stringify(shown));
  };
  Object.assign(window, {
    __PERF_OVERRIDES__: {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
    },
  });
  const cover = await waitFor(() =>
    document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]'), "shelf");
  const defined = customElements.whenDefined("foliate-view");
  cover.click();
  const { prototype } = await defined;
  const init = prototype.init;
  const raisedProgress = async () => {
    const chrome = document.querySelector<HTMLElement>('[data-reader-chrome="narrow"]')!;
    if (chrome.inert) document.querySelector<HTMLButtonElement>('[aria-label="Show controls"]')!.click();
    await waitFor(() => !chrome.inert, "raised controls");
    const tray = chrome.querySelector<HTMLElement>("[data-reader-chrome-tray]")!;
    const visible = (selector: string) => {
      const el = tray.querySelector(selector);
      return !!el && !el.closest("[inert]") && el.checkVisibility({ visibilityProperty: true });
    };
    return [visible('[title="Cycle progress display"]'), visible('[role="slider"]'), tray.offsetHeight].join(",");
  };
  let pending = "";
  // Settles once the held load has thrown. The alert is waited for only from
  // then on: its clock used to start before the load and could run out while
  // the load was still holding. The load cannot hold forever, since each wait
  // inside it throws after 15s, and that error reaches the alert.
  let settleLoad = () => {};
  const loadSettled = new Promise<void>(resolve => { settleLoad = resolve; });
  prototype.init = function (options) {
    prototype.init = init;
    this.book.sections[0].load = async () => {
      try {
        await waitFor(() => Array.from(document.querySelectorAll('[role="status"]'))
          .some(el => el.textContent?.includes("Laying out the page…")), "layout status");
        if (document.querySelector("footer")?.textContent?.includes("Book 0%")) {
          throw new Error("Progress shown before first page");
        }
        pending = await raisedProgress();
        throw new Error("synthetic section failure");
      } finally {
        settleLoad();
      }
    };
    return init.call(this, options);
  };
  await loadSettled;
  const alert = await waitFor(() => document.querySelector('[role="alert"]'), "open error");
  const retry = Array.from(alert.querySelectorAll("button")).find(button => button.textContent === "Retry");
  if (!retry) throw new Error("Missing Retry");
  const message = alert.textContent;
  retry.click();
  const view = await waitFor(() => {
    const el = document.querySelector("foliate-view") as any;
    return el?.lastLocation && el;
  }, "first relocation after retry");
  const [{ doc }] = view.renderer.getContents();
  // The overlay, not its note: the note stays empty for its first 400ms, so
  // "no note" also holds while the remounted overlay still covers the page.
  await waitFor(() => !document.querySelector('[role="status"][aria-busy="true"]'), "reader ready");
  const ready = await raisedProgress();
  const imageWidth = doc.images[0].naturalWidth;

  // Reopen a fresh view for each broken guide, without a keypress or a saved location.
  const book = await (await fetch("/__harness/book.epub")).blob();
  const openAt = async (href: string) => {
    const reader = document.createElement("foliate-view") as any;
    reader.style.cssText = "display:block;width:390px;height:820px";
    document.body.append(reader);
    try {
      await reader.open(new File([book], "test.epub"));
      reader.book.landmarks[0].href = href;
      await reader.init({ showTextStart: true });
      return reader.renderer.getContents()[0]?.doc.body.textContent.includes("分页测试") ?? false;
    } catch (error) {
      return String(error);
    } finally {
      reader.close();
      reader.remove();
    }
  };
  return {
    message, text: doc.body.textContent.includes("分页测试"), pages: view.renderer.pages - 2,
    pending, ready, imageWidth, missing: await openAt("missing.xhtml"), outside: await openAt("aside.xhtml"),
  };
}

test("EPUB first page", { timeout: 60000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-first-page-"));
  process.env.HARNESS_EPUB = resolve("tests/fixtures/reader-compat/empty-font-url.epub");
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "first-page-probe",
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend",
        // ASCII only: prepended, this script pushes `<meta charset>` past the
        // first 1024 bytes the browser scans for it, so the page's encoding
        // is a guess. Guessed wrong, "…" and "分页测试" in here no longer
        // match the page and the waits time out with the text on screen.
        children: `(${exerciseReader.toString()})().catch(e => ({ error: String(e) }))
          .then(data => fetch("/__result?" + new URLSearchParams(data)))`
          .replace(/[^\x00-\x7f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`),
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
  const args = buildHeadlessChromeArgs(userDataDir, ["--window-size=390,820"]);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.get("error"), null);
  await t.test("layout status leads to an actionable failure with the original error", () => {
    const message = result.get("message");
    assert.match(message, /Couldn’t display the text\. Try again\./);
    assert.match(message, /synthetic section failure/);
  });
  await t.test("Retry paginates an external stylesheet with an empty font url()", () => {
    assert.equal(result.get("text"), "true");
    assert.ok(Number(result.get("pages")) > 1);
  });
  for (const [key, reason] of [["missing", "missing file"], ["outside", "file outside the spine"]]) {
    await t.test(`a landmark pointing to a ${reason} falls back to the first linear section`, () => {
      assert.equal(result.get(key), "true");
    });
  }
  await t.test("raised controls reserve the progress row until the first page is ready", () => {
    const height = result.get("ready").split(",")[2];
    assert.equal(result.get("pending"), `false,false,${height}`);
    assert.equal(result.get("ready"), `true,true,${height}`);
  });
  await t.test("an image named with a single U+3000 is a resource", () => {
    assert.equal(result.get("imageWidth"), "40");
  });
});
