// @browser-test
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createServer } from "vite";
import { connect, sleep } from "../scripts/e2e-windows-lib.mjs";
import {
  buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome,
  stopHeadlessChrome, waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";
import { chapteredEpub } from "./long-epub-fixture.ts";

// Turning past a chapter's last page used to slide into a blank page and
// only then load the next chapter, so the reader saw an empty page for
// 150–300 ms. This watches the screen through such turns, both ways, and
// checks it never goes blank and that no relocate pairs the old chapter's
// index with the new chapter's text.

let server: Awaited<ReturnType<typeof createServer>>;
let chrome: ReturnType<typeof spawnHeadlessChrome>;
let cdp: Awaited<ReturnType<typeof connect>>;
let userDataDir: string;
const read = (expr: string) => cdp.evaluate(expr);
async function until(expr: string) {
  for (let i = 0; i < 200; i++) {
    if (await read(expr)) return;
    await sleep(100);
  }
  assert.fail(`Timed out waiting for ${expr}`);
}

before(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), "chapter-turn-"));
  const epub = join(userDataDir, "willows-chapters.epub");
  await writeFile(epub, chapteredEpub(6, 14));
  // Read by the harness when the server starts (`vite.config.harness.ts`).
  process.env.HARNESS_EPUB = epub;
  server = await createServer({
    configFile: "vite.config.harness.ts",
    cacheDir: join(userDataDir, "vite.noindex"),
    server: { port: 0, host: "127.0.0.1", watch: null },
    logLevel: "error",
  });
  await server.listen();
  chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  const ws = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
  const targets = await (await fetch(`http://${ws.host}/json/list`)).json();
  cdp = await connect(targets.find((t: { type: string }) => t.type === "page").webSocketDebuggerUrl);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    localStorage.setItem("lantern-language", "en");
    window.__PERF_OVERRIDES__ = {
      get_book: (_args, original) => ({ ...original(), current_cfi: null, progress: 0 }),
      get_all_settings: (_, defaults) => ({ ...defaults(), reading_mode: "paginated", page_columns: "2" }),
    };
  ` });
  await cdp.send("Page.navigate", { url: server.resolvedUrls!.local[0] + "reader/book-epub-reading?lang=en" });
  await until(`(() => { try {
    const r = document.querySelector("foliate-view")?.renderer;
    return r?.localName === "foliate-paginator" && r.pages > 2;
  } catch { return false; } })()`);
  await sleep(800);
});

after(async () => {
  await stopHeadlessChrome({ cdp, chrome, userDataDir });
  await server?.close();
});

const renderer = 'document.querySelector("foliate-view").renderer';

/** Dark (text) pixels in the reading area of a screenshot, counted on a canvas in the page. */
async function inkIn(data: string, rect: { x: number; y: number; width: number; height: number }) {
  return await read(`new Promise(resolve => {
    const image = new Image();
    image.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(${rect.x}, ${rect.y}, ${rect.width}, ${rect.height});
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] * 0.3 + data[i + 1] * 0.59 + data[i + 2] * 0.11 < 110) ink += 1;
      }
      resolve(ink);
    };
    image.src = "data:image/png;base64,${data}";
  })`) as number;
}

async function turnAcross(style: string, key: "ArrowRight" | "ArrowLeft", from: number) {
  await read(`(async () => {
    const { invoke } = await import("/harness/tauri/core.ts");
    const { emit } = await import("/harness/tauri/event.ts");
    await invoke("set_setting", { key: "page_turn_animation", value: ${JSON.stringify(style)} });
    await emit("settings-changed", { values: { page_turn_animation: ${JSON.stringify(style)} } });
  })()`);
  await sleep(300);
  // Stand on the chapter's last spread (turning forward) or its first (back).
  await read(`${renderer}.goTo({ index: ${from}, anchor: () => ${key === "ArrowRight" ? 1 : 0} })`);
  await sleep(1200);
  const rect = await read(`(() => {
    const r = ${renderer}.getBoundingClientRect();
    return { x: Math.round(r.x + 40), y: Math.round(r.y + 60), width: Math.round(r.width - 80), height: Math.round(r.height - 120) };
  })()`) as { x: number; y: number; width: number; height: number };
  await read(`(() => {
    window.__relocates = [];
    ${renderer}.addEventListener("relocate", event => window.__relocates.push({
      index: event.detail.index,
      text: event.detail.range?.startContainer?.ownerDocument?.title ?? "",
    }));
  })()`);
  const shots: string[] = [];
  await read(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true }))`);
  const started = Date.now();
  while (Date.now() - started < 700) {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }) as { data: string };
    shots.push(data);
  }
  await sleep(400);
  const ink: number[] = [];
  for (const shot of shots) ink.push(await inkIn(shot, rect));
  const landed = await read(`({ index: ${renderer}.getContents()[0].index, page: ${renderer}.page, pages: ${renderer}.pages })`) as
    { index: number; page: number; pages: number };
  const relocates = await read("window.__relocates") as Array<{ index: number; text: string }>;
  return { ink, landed, relocates };
}

for (const style of ["cover", "slide", "none"]) {
  test(`turning forward past a chapter's end never shows a blank page (${style})`, async () => {
    const { ink, landed, relocates } = await turnAcross(style, "ArrowRight", 1);
    assert.ok(ink.length >= 3, `only ${ink.length} screenshots`);
    assert.ok(Math.min(...ink) > 500, `ink per frame: ${ink.join(", ")}`);
    assert.equal(landed.index, 2);
    assert.equal(landed.page, 1);
    for (const relocate of relocates) {
      assert.equal(relocate.index, 2, JSON.stringify(relocates));
      assert.equal(relocate.text, "Chapter 3", JSON.stringify(relocates));
    }
  });
}

test("turning back past a chapter's start never shows a blank page (cover)", async () => {
  const { ink, landed, relocates } = await turnAcross("cover", "ArrowLeft", 3);
  assert.ok(Math.min(...ink) > 500, `ink per frame: ${ink.join(", ")}`);
  assert.equal(landed.index, 2);
  assert.equal(landed.page, landed.pages - 2);
  for (const relocate of relocates) assert.equal(relocate.index, 2, JSON.stringify(relocates));
});
