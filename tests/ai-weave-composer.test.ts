// @browser-test
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { buildHeadlessChromeArgs, findHeadlessChromium, spawnHeadlessChrome, stopHeadlessChrome, waitForBrowserWsUrl } from "./headless-chrome-helper.ts";

type BrowserHost = Window & {
  reader: typeof import("../src/services/aiHandoff.ts") & {
    createRoot: typeof import("react-dom/client").createRoot;
    createElement: typeof import("react").createElement;
    flushSync: typeof import("react-dom").flushSync;
    AiPanel: typeof import("../src/components/AiPanel.tsx").default;
    weaveContextOfRange: typeof import("../src/components/reader-interaction.ts").weaveContextOfRange;
  };
  capture: (quotes: import("../src/services/aiHandoff.ts").QuotedContext[]) => void;
};

// Run the real panel's focus, dismissal and send handlers against native Ranges.
async function exerciseComposer() {
  async function waitFor<T>(read: () => T | null, label: string): Promise<T> {
    const deadline = performance.now() + 4000;
    for (;;) {
      const value = read();
      if (value !== null) return value;
      if (performance.now() > deadline) throw new Error(`Missing ${label}, focused=${document.hasFocus()}`);
      await new Promise(requestAnimationFrame);
    }
  }
  const host = window as unknown as BrowserHost;
  const { createRoot, createElement, flushSync, AiPanel, weaveContextOfRange, composerQuoteFromHandoff,
    handoffFromStashedSelection, quotedContextBlock } = host.reader;
  const book = document.body.appendChild(document.createElement("article"));
  function swap(original: string, english: string, sentence = false) {
    const p = book.appendChild(document.createElement("p"));
    p.innerHTML = `<span data-weave ${sentence ? "data-weave-sentence" : ""}><span data-weave-hidden>${original}</span><span data-weave-en>${english}</span></span>`;
    return p.querySelector("[data-weave-en]")!.firstChild!;
  }
  const sentence = swap("每會該一萬八百歲。", "Each period lasts 10,800 years.", true);
  const first = swap("萬物", "world");
  const second = swap("天地", "world");
  const third = swap("天地", "world");
  const repeat = swap("一再重复", "again and again", true);
  for (let i = 0; i < 300; i++) swap("萬物", "world");
  const range = document.createRange();
  range.setStart(sentence, 5);
  range.setEnd(first, 0);
  let checks = 0;
  range.intersectsNode = (node) => {
    checks++;
    return Range.prototype.intersectsNode.call(range, node);
  };
  const clipped = weaveContextOfRange(range);
  const scanChecks = checks;

  const messages: string[] = [];
  host.capture = (quotes) => messages.push(quotes.map(quotedContextBlock).join("\n"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const getSelectionQuote = () => composerQuoteFromHandoff(handoffFromStashedSelection({
    text: range.toString(), cfi: range.startContainer === sentence ? "same-cfi" : undefined,
    ...weaveContextOfRange(range),
  }, "auto_selection"));
  flushSync(() => root.render(createElement(AiPanel, { active: true, bookId: "book", getSelectionQuote })));
  const input = await waitFor(() => document.querySelector("textarea"), "composer");
  const dismiss = () => document.querySelector<HTMLButtonElement>('[aria-label="aiPanel.quoteChip.dismiss"]');
  function select(node: Node, start: number, end: number) {
    range.setStart(node, start);
    range.setEnd(node, end);
    input.blur();
    flushSync(() => input.focus());
  }
  async function ask(question: string) {
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, question);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const send = await waitFor(() => document.querySelector<HTMLButtonElement>(".composer-send:enabled"), "send");
    flushSync(() => send.click());
  }
  const suppressed: boolean[] = [];
  async function retry(a: Parameters<typeof select>, b: Parameters<typeof select>) {
    select(...a);
    const button = await waitFor(dismiss, `dismiss ${range.toString()}`);
    flushSync(() => button.click());
    select(...a);
    await new Promise(requestAnimationFrame);
    suppressed.push(!dismiss());
    select(...b);
    await waitFor(dismiss, `new quote ${range.toString()}`);
    await ask("What about the second?");
  }
  await retry([sentence, 5, 11], [sentence, 12, 17]);
  await retry([first, 0, 5], [second, 0, 5]);
  await retry([second, 0, 5], [third, 0, 5]);
  await retry([repeat, 0, 5], [repeat, 10, 15]);
  // The words stay selected on the page, and no chip shows them.
  await ask("And in general?");
  range.setStart(first, 0);
  range.setEnd(first, 5);
  await ask("And these other words?");
  root.unmount();
  return { messages, suppressed, scanChecks, original: clipped.weaveQuote };
}

test("dismissing one selection keeps a second word under the same CFI or another TXT occurrence", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      export { createRoot } from "react-dom/client";
      export { createElement } from "react";
      export { flushSync } from "react-dom";
      export { default as AiPanel } from "./src/components/AiPanel";
      export { weaveContextOfRange } from "./src/components/reader-interaction";
      export * from "./src/services/aiHandoff";` },
    bundle: true, write: false, globalName: "reader", jsx: "automatic", format: "iife",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "offline",
      setup(builder) {
        builder.onResolve({ filter: /\/useAiChat$|^react-i18next$/ }, ({ path }) => ({ path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
          export const initReactI18next = { type: "3rdParty", init() {} }; export const serializeAnswerMetadata = () => null;
          export const useTranslation = () => ({t: key => key});
          export const useAiChat = () => ({messages: [], chats: [], initialize() {},
            async send(...args) { window.capture(args[4].contexts); return true; }});` }));
      },
    }],
  });
  const executable = findHeadlessChromium();
  const userDataDir = mkdtempSync(join(tmpdir(), "lantern-weave-"));
  const chrome = spawnHeadlessChrome(executable, buildHeadlessChromeArgs(userDataDir, ["--window-size=1200,850"]));
  let cdp: WebSocket | undefined;
  try {
    const url = new URL(await waitForBrowserWsUrl(chrome, userDataDir));
    const targets = await (await fetch(`http://${url.host}/json/list`)).json();
    cdp = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
    const socket = cdp;
    const result = await new Promise<Awaited<ReturnType<typeof exerciseComposer>>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Composer timed out")), 20000);
      // A headless page may be backgrounded, in which case focus() does not
      // dispatch the focusin event React uses to pick up the selection.
      socket.onopen = () => socket.send(JSON.stringify({
        id: 1, method: "Emulation.setFocusEmulationEnabled", params: { enabled: true },
      }));
      socket.onmessage = ({ data }) => {
        const { id, result, error } = JSON.parse(data);
        if (id === 1 && !error) {
          socket.send(JSON.stringify({ id: 2, method: "Runtime.evaluate", params: {
            awaitPromise: true, returnByValue: true,
            expression: "Object.defineProperty(window, 'localStorage', { value: { getItem: () => null, setItem() {} } });\n" + bundle.outputFiles[0].text + "\n(" + exerciseComposer.toString() + ")()",
          } }));
          return;
        }
        clearTimeout(timer);
        if (error || result.exceptionDetails) reject(new Error(error?.message ?? result.exceptionDetails.exception.description));
        else resolve(result.result.value);
      };
    });
    assert.deepEqual(result.suppressed, [true, true, true, true]);
    assert.match(result.messages[0], /Selected part: lasts/);
    assert.match(result.messages[1], /Original Chinese: 天地/);
    assert.match(result.messages[2], /Original Chinese: 天地/);
    assert.match(result.messages[3], /Selected part: again/);
    assert.equal(result.messages[4], "", "a sent selection does not go along again unseen");
    assert.match(result.messages[5], /Original Chinese: 萬物/);
    assert.equal(result.original, "每會該一萬八百歲。");
    assert.ok(result.scanChecks < 20, String(result.scanChecks));
  } finally {
    await stopHeadlessChrome({ cdp, chrome, userDataDir });
  }
});
