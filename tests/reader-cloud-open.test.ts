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

async function exerciseReader() {
  const probe = window as any;
  const reads: boolean[] = [];
  const opens: string[] = [];
  let raced = false;
  let release: () => void;
  const checking = new Promise<void>(resolve => { release = resolve; });
  probe.__PERF_OVERRIDES__ = {
    async get_book({ id }, original) {
      const row = { ...original(), id, current_cfi: null, progress: 0 };
      if (id !== "cloud") return row;
      const available = reads.length > 0;
      reads.push(available);
      if (available) await checking;
      return { ...row, available };
    },
    check_book_available: () => ({ available: false, status: "icloud_placeholder" }),
  };
  probe.observeReader = (id, available, settingsReady, state, ready, jump) => {
    if (state === "checking") release();
    if (id === "cloud" && available && settingsReady && state) raced = true;
    probe.reader = { id, ready, jump };
  };
  void customElements.whenDefined("foliate-view").then(({ prototype }) => {
    const open = prototype.open;
    prototype.open = function (file) {
      if (this.isConnected) opens.push(probe.reader.id);
      return open.call(this, file);
    };
  });
  const waitFor = async (read, label) => {
    const start = performance.now();
    while (!read()) {
      if (performance.now() - start > 15000) {
        throw new Error(JSON.stringify({ label, reads, opens, raced, reader: probe.reader }));
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  const cover = () => document.querySelector<HTMLElement>('[data-book-cover="book-epub-reading"]');
  const ready = (id: string) => {
    const view = document.querySelector("foliate-view") as any;
    return probe.reader?.id === id && probe.reader.ready
      && view?.renderer.getContents().some(({ doc }) => doc.body.textContent.trim());
  };
  await waitFor(cover, "shelf");
  cover()!.click();
  await waitFor(() => ready("book-epub-reading"), "local book");
  probe.reader.jump({ marker: "Q1", bookId: "cloud", bookTitle: "Cloud", sectionIndex: 0, text: "" });
  await waitFor(() => ready("cloud"), "cloud book");
  return { reads, opens, raced };
}

test("a local book and a placeholder available on the next read each open once", { timeout: 60000 }, async t => {
  const userDataDir = await mkdtemp(join(tmpdir(), "lantern-cloud-open-"));
  const results = new EventEmitter();
  const server = await createServer({
    configFile: resolve("vite.config.harness.ts"),
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { host: "127.0.0.1", port: 0, watch: null },
    plugins: [{
      name: "cloud-open-probe",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/pages/Reader.tsx")) {
          return code.replace("if (awaitingRoutedBook)", `
            window.observeReader(bookId, book?.available, settingsReady, availabilityState, bookReady, navigateToQuote);
            if (awaitingRoutedBook)`);
        }
      },
      transformIndexHtml: () => [{
        tag: "script", injectTo: "head-prepend",
        children: `(${exerciseReader.toString()})().catch(error => ({ error: String(error) }))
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
  t.after(() => server.close());
  await server.listen();
  const args = buildHeadlessChromeArgs(userDataDir);
  args[args.length - 1] = server.resolvedUrls!.local[0];
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), args);
  t.after(() => stopHeadlessChrome({ chrome, userDataDir }));
  chrome.once("error", error => results.emit("error", error));
  const [result] = await once(results, "result", { signal: t.signal });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.reads.slice(0, 2), [false, true]);
  assert.equal(result.raced, true);
  assert.deepEqual(result.opens, ["book-epub-reading", "cloud"]);
});
