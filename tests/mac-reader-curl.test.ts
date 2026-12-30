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
import { longEpub } from "./long-epub-fixture.ts";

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

async function clickAt(point: { x: number; y: number }) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

async function clickButton(label: string) {
  const button = `[...document.querySelectorAll('button')].find(b =>
    b.ariaLabel === ${JSON.stringify(label)} || b.innerText.trim() === ${JSON.stringify(label)})`;
  await until(`Boolean(${button})`);
  await read(`(${button}).scrollIntoView({ block: "nearest" })`);
  await sleep(250);
  await clickAt(await read(`(() => {
    const r = (${button}).getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`));
}

before(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), "mac-reader-"));
  // A book with pages to turn (the harness default is one spread long).
  // Read by the harness when the server starts (`vite.config.harness.ts`).
  const epub = join(userDataDir, "willows-long.epub");
  await writeFile(epub, longEpub());
  process.env.HARNESS_EPUB = epub;
  server = await createServer({ configFile: "vite.config.harness.ts", server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
  await server.listen();
  chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  const ws = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
  const targets = await (await fetch(`http://${ws.host}/json/list`)).json();
  cdp = await connect(targets.find((t: { type: string }) => t.type === "page").webSocketDebuggerUrl);
  // Chrome on Linux includes the window frame in --window-size.
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 1200, height: 1220, deviceScaleFactor: 1, mobile: false,
  });
  await cdp.send("Page.enable");
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `
    window.__PERF_OVERRIDES__ = {
      get_all_settings: (_, defaults) => ({ ...defaults(), page_turn_animation: "curl",
        reading_mode: "paginated", page_columns: "2", font_size: "22", margins: "4", reader_theme: "paper" }),
    };
    if (location.search.includes("jump")) history.replaceState({usr:{crossBookJump:{
      from:{bookId:"source",title:"Source"},
      quote:{marker:"1",bookId:"book-epub-reading",bookTitle:"Book",sectionIndex:0,text:"quote"}
    }}}, "");
  ` });
  await openReader(true);
});

async function openReader(jump: boolean) {
  const url = server.resolvedUrls!.local[0] + "reader/book-epub-reading?lang=en" + (jump ? "&jump" : "");
  await cdp.send("Page.navigate", { url });
  await until('document.querySelector("foliate-view")?.renderer?.heads?.length > 0');
  if (jump) await until('document.querySelector("main [role=status] button") != null');
  await sleep(650);
  assert.ok(await read('!!document.querySelector("main[data-reader-fullscreen-sheet]")'));
  assert.deepEqual(await read('[innerWidth, innerHeight]'), [1200, 1220]);
}

after(async () => {
  await stopHeadlessChrome({ cdp, chrome, userDataDir });
  await server?.close();
});

test("Mac curl retains both columns at 1200 × 1220", async () => {
  assert.equal(await read('document.querySelector("foliate-view").renderer.heads.length'), 2);
  assert.equal(await read('document.querySelector("foliate-view").renderer.getBoundingClientRect().top'), 0);
});

test("Mac curl leaves the cross-book return controls below the toolbar", async () => {
  assert.ok(await read('document.querySelector("main [role=status] button").getBoundingClientRect().top >= document.querySelector("header").getBoundingClientRect().bottom'));
});

test("Mac curl turns the whole window: toolbar and spine step back for the first turn", async () => {
  await openReader(false);
  const spine = 'document.querySelector("[data-reader-spine]")';
  assert.equal(await read('document.querySelector("header").inert'), false);
  assert.ok(await read(`!!${spine}`));
  // Watch the turn frame by frame: while the curl runs, nothing static may
  // stand over the paper. The toolbar fades on this first turn (not the
  // second) and the spine goes; the spine comes back once the page lands.
  await read(`(() => {
    window.__curlSeen = [];
    document.querySelector("foliate-view").renderer.addEventListener("curl-state", event => {
      requestAnimationFrame(() => window.__curlSeen.push({
        active: event.detail.active,
        headerInert: document.querySelector("header").inert,
        spineOpacity: ${spine}?.style.opacity ?? null,
      }));
    });
  })()`);
  await read('window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))');
  await until("window.__curlSeen.some(s => !s.active)");
  const seen = await read("window.__curlSeen") as Array<{ active: boolean; headerInert: boolean; spineOpacity: string | null }>;
  const during = seen.find(s => s.active)!;
  assert.ok(during, JSON.stringify(seen));
  assert.equal(during.spineOpacity, "0");
  const landed = seen.at(-1)!;
  // The fade is a React state change, so it is asserted once the page lands
  // rather than on the curl's first frame.
  assert.equal(landed.headerInert, true);
  assert.equal(landed.spineOpacity, "");
});

test("Mac curl settings receive pointer clicks through the dismissal layer", async () => {
  await openReader(false);
  await clickButton("Typography");
  await sleep(300);
  await clickButton("A+");
  await sleep(350);
  assert.ok(await read('document.querySelector("[data-reader-settings]")?.innerText.includes("24px")'));
  await clickButton("Dark");
  await until('getComputedStyle(document.querySelector("[data-reader-shell]")).backgroundColor === "rgb(18, 18, 22)"');
  await clickButton("Page curl");
  await clickButton("Cover");
  await until('!document.querySelector("main[data-reader-fullscreen-sheet]")');
  assert.ok(await read('!!document.querySelector("[data-reader-settings]")'));
  await until('!document.querySelector(".surface-menu")');
  await clickAt({ x: 100, y: 400 });
  await until('!document.querySelector("[data-reader-settings]")');
});
