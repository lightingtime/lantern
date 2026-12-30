// @browser-test
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome, waitForBrowserWsUrl } from "./headless-chrome-helper.ts";

function capture() {
  const { chatViewportOfRange } = (window as unknown as {
    reader: typeof import("../src/services/aiHandoff.ts");
  }).reader;
  const book = document.body.appendChild(document.createElement("article"));
  const range = document.createRange();
  const swap = (zh: string, en: string, sentence = false) =>
    `<span data-weave ${sentence ? "data-weave-sentence" : ""}><span data-weave-hidden>${zh}</span><span data-weave-en>${en}</span></span>`;
  const cached = "notice 她" + swap("注意到", "notice") + swap("通知", "notice") + swap("我看见了。", "I saw it.", true) + "UNREAD";
  function read(end: number) {
    const sentence = book.querySelector("[data-weave-sentence] [data-weave-en]")!.firstChild!;
    range.setStart(book, 0);
    range.setEnd(sentence, end);
    return chatViewportOfRange(range)!;
  }
  book.innerHTML = cached;
  const full = read(9);
  const partial = read(5);
  range.setStart(range.endContainer, 2);
  const single = chatViewportOfRange(range)!;
  book.textContent = "notice 她注意到通知。我看见了。";
  range.selectNodeContents(book);
  const off = chatViewportOfRange(range)!;
  book.innerHTML = cached;
  return { full, partial, single, off, reloaded: read(9) };
}

test("chat captures each live replacement and excludes the unseen end of a translated sentence", async () => {
  const bundle = await build({
    entryPoints: ["src/services/aiHandoff.ts"], bundle: true, write: false, globalName: "reader", format: "iife",
  });
  const userDataDir = mkdtempSync(join(tmpdir(), "lantern-viewport-"));
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  let cdp: WebSocket | undefined;
  try {
    const url = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
    const targets = await (await fetch(`http://${url.host}/json/list`)).json();
    cdp = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
    const socket = cdp;
    const result = await new Promise<ReturnType<typeof capture>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Viewport capture timed out")), 10000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
        returnByValue: true, expression: bundle.outputFiles[0].text + "\n(" + capture.toString() + ")()",
      } }));
      socket.onmessage = ({ data }) => {
        clearTimeout(timer);
        const { result, error } = JSON.parse(data);
        if (error || result.exceptionDetails) reject(new Error(error?.message ?? result.exceptionDetails.exception.description));
        else resolve(result.result.value);
      };
    });
    assert.equal(result.full.display, "notice 她noticenoticeI saw it.");
    assert.equal(result.full.assist?.original, "notice 她注意到通知我看见了。");
    assert.deepEqual(result.full.assist?.replacements.map(r => r.original), ["注意到", "通知", "我看见了。"]);
    assert.equal(result.partial.display, "notice 她noticenoticeI saw");
    assert.equal(result.partial.assist?.original, "notice 她注意到通知");
    assert.equal(result.partial.assist?.replacements.length, 2);
    assert.deepEqual(result.single, { display: "saw", assist: { original: "", replacements: [] } });
    assert.deepEqual(result.off, { display: "notice 她注意到通知。我看见了。" });
    assert.deepEqual(result.reloaded, result.full);
  } finally {
    await stopHeadlessChrome({ chrome, cdp, userDataDir });
  }
});

test("a paginated unindexed div and a paragraph both report an empty prefix before the first dance", async () => {
  const { readFileSync } = await import("node:fs");
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: readFileSync("public/foliate-js/paginator.js", "utf8") +
        '\nexport { getVisibleRange }; export { chatViewportWithPosition } from "./src/services/aiHandoff.ts";',
    },
    bundle: true, write: false, globalName: "reader", format: "iife",
  });
  const userDataDir = mkdtempSync(join(tmpdir(), "lantern-viewport-"));
  const chrome = spawnHeadlessChrome(findHeadlessChromium(), buildHeadlessChromeArgs(userDataDir));
  let cdp: WebSocket | undefined;
  try {
    const url = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
    const targets = await (await fetch(`http://${url.host}/json/list`)).json();
    cdp = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
    const socket = cdp;
    const result = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Viewport capture timed out")), 10000);
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: {
        returnByValue: true, expression: bundle.outputFiles[0].text + `
          document.body.style.cssText = 'margin:0;width:300px;height:150px;columns:300px;column-gap:30px;column-fill:auto';
          ['div','p'].map(tag => {
            document.body.innerHTML = '<'+tag+' style="break-after:column">dance</'+tag+'><p>SECRETBEFORE</p><p>dance</p><p>SECRETEND</p>';
            const range = reader.getVisibleRange(document, 0, 300, rect => rect);
            const first = reader.chatViewportWithPosition(range);
            range.selectNodeContents(document.body.children[2]);
            return [first, reader.chatViewportWithPosition(range)];
          })
        `,
      } }));
      socket.onmessage = ({ data }) => {
        clearTimeout(timer);
        const { result, error } = JSON.parse(data);
        if (error || result.exceptionDetails) reject(new Error(error?.message ?? result.exceptionDetails.exception.description));
        else resolve(result.result.value);
      };
    });
    assert.deepEqual(result, Array(2).fill([
      { display: "dance", before: "" },
      { display: "dance", before: "danceSECRETBEFORE" },
    ]));
  } finally {
    await stopHeadlessChrome({ chrome, cdp, userDataDir });
  }
});

test("Foliate emits an empty relative start for a paragraph and a two-element range for an assisted word", async () => {
  const { readFileSync, writeFileSync, rmSync } = await import("node:fs");
  const { pathToFileURL } = await import("node:url");
  const { spawnSync } = await import("node:child_process");
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: readFileSync("public/foliate-js/paginator.js", "utf8") + `
        export { getVisibleRange };
        export { fromRange, joinIndir, skipTransparent } from "./public/foliate-js/epubcfi.js";
        export { chatViewportWithPosition } from "./src/services/aiHandoff.ts";
        export { installWeave } from "./src/components/weave.ts";
      `,
    },
    bundle: true, write: false, globalName: "reader", format: "iife",
  });
  const dir = mkdtempSync(join(tmpdir(), "lantern-cfi-"));
  try {
    const page = join(dir, "page.html");
    writeFileSync(join(dir, "reader.js"), bundle.outputFiles[0].text);
    writeFileSync(page, `<!doctype html><meta charset="utf-8"><script src="reader.js"></script>
      <body style="margin:0;width:300px;height:150px;columns:300px;column-gap:30px;column-fill:auto"><script>
        const captures = [false, true].map(assist => {
          document.body.innerHTML = (assist
            ? '<div>We </div><div style="break-after:column">留意.</div><p>I notice a SECRETPLOT.</p><p>'+'字'.repeat(348)+'</p><p>We 留意.</p>'
            : '<p style="break-after:column">We notice.</p>') + '<p>SECRETTAIL</p>';
          if (assist) reader.installWeave(document, [{quote:'留意',english:'notice',lemma:'notice',level:'B1',
            priority:3,guess:1,inVocab:false,glossOrdinal:null,needsAnchor:false}], {percent:100});
          const range = reader.getVisibleRange(document,0,300,rect=>rect);
          const viewport = reader.chatViewportWithPosition(range);
          return [reader.joinIndir('/6/4',reader.fromRange(range,reader.skipTransparent)),
            viewport.display,viewport.assist?.original,viewport.before];
        });
        document.body.textContent = JSON.stringify(captures);
      </script>`);
    const args = buildHeadlessChromeArgs(join(dir, "profile")).filter(arg => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
    const output = spawnSync(findHeadlessChromium(), [...args, "--dump-dom", pathToFileURL(page).href], { encoding: "utf8", timeout: 20000 });
    assert.equal(output.status, 0, output.stderr);
    assert.ok(output.stdout.includes(JSON.stringify([
      ["epubcfi(/6/4!/4/2,,/1:10)", "We notice.", null, ""],
      ["epubcfi(/6/4!/4,/2,/4/1:3)", "We notice.", "We 留意.", ""],
    ])), output.stdout.slice(-800));
  } finally {
    rmSync(dir, { recursive: true });
  }
});
