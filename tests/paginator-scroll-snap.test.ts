// @browser-test
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import {
  buildHeadlessChromeArgs,
  CDP_CALL_TIMEOUT_MS,
  CHROME_STARTUP_TIMEOUT_MS,
  findHeadlessChromium,
  spawnHeadlessChrome,
  stopHeadlessChrome,
  waitForBrowserWsUrl,
} from "./headless-chrome-helper.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

// DOM-free harness for loading paginator.js exports directly in Node.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: globalThis.HTMLElement ?? class {},
  customElements: globalThis.customElements ?? { define() {} },
});

const paginatorMod = await import("../public/foliate-js/paginator.js") as {
  resolvePaginatorTouchAction: (input?: {
    scrolled?: boolean;
    vertical?: boolean;
    coarsePointer?: boolean;
    scrollSnap?: boolean;
  }) => string;
  shouldUseNativeScrollSnap: (input?: {
    enabled?: boolean;
    scrolled?: boolean;
    vertical?: boolean;
    rtl?: boolean;
    animated?: boolean;
    turnStyle?: string;
    reducedMotion?: boolean;
  }) => boolean;
  resolveScrollSnapSettlement: (input?: {
    scrollLeft?: number;
    stride?: number;
    pages?: number;
    hasPrev?: boolean;
    hasNext?: boolean;
  }) => {
    action: "stay" | "page" | "clamp" | "prev-section" | "next-section";
    page: number;
    offset: number;
    aligned: boolean;
  };
};

async function loadUseFoliateViewHelpers() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime-only",
      setup(b) {
        b.onResolve({ filter: /^(?:@tauri-apps\/(?:api|plugin-os)(?:\/.*)?|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts)$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const convertFileSrc = (p) => p;
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const getCurrentWebviewWindow = () => ({ label: "main" });
            export const arch = () => "aarch64"; export const version = () => "26.1";
            export const platform = () => "macos";
            export const ArrowRight = noop;
            export const autoUpdate = noop;
            export const offset = () => ({});
            export const flip = () => ({});
            export const shift = () => ({});
            export const useFloating = () => ({ refs: { setFloating: noop }, elements: {}, floatingStyles: {}, isPositioned: false, x: 0, y: 0 });
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return await import(dataUrl) as {
    READER_SCROLL_SNAP_STORAGE_KEY: string;
    READER_SCROLL_SNAP_EVENT: string;
    isReaderScrollSnapEnabled: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
    ) => boolean;
    setReaderScrollSnapEnabled: (
      enabled: boolean,
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
    ) => boolean;
    syncRendererScrollSnap: (
      renderer: { toggleAttribute?(name: string, force?: boolean): boolean } | null | undefined,
      enabled?: boolean,
    ) => boolean;
  };
}

const useFoliateViewMod = await loadUseFoliateViewHelpers();

test("shouldUseNativeScrollSnap is default OFF and automatically falls back for unsupported combinations", () => {
  assert.equal(paginatorMod.shouldUseNativeScrollSnap(), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: false, turnStyle: "slide" }), false);

  for (const turnStyle of ["cover", "slide", "light"]) {
    assert.equal(
      paginatorMod.shouldUseNativeScrollSnap({
        enabled: true,
        scrolled: false,
        vertical: false,
        rtl: false,
        animated: true,
        turnStyle,
        reducedMotion: false,
      }),
      true,
      `expected scroll-snap active for turnStyle=${turnStyle}`,
    );
  }

  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, turnStyle: "curl" }), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, scrolled: true, turnStyle: "slide" }), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, vertical: true, turnStyle: "slide" }), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, rtl: true, turnStyle: "slide" }), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, animated: false, turnStyle: "slide" }), false);
  assert.equal(paginatorMod.shouldUseNativeScrollSnap({ enabled: true, reducedMotion: true, turnStyle: "slide" }), false);
});

test("resolvePaginatorTouchAction switches horizontal paginated axis to pan-x only when scrollSnap is active", () => {
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: false, coarsePointer: true, scrollSnap: false }),
    "pan-y",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: false, coarsePointer: true, scrollSnap: true }),
    "pan-x",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: false, vertical: true, coarsePointer: true, scrollSnap: true }),
    "pan-x",
  );
  assert.equal(
    paginatorMod.resolvePaginatorTouchAction({ scrolled: true, vertical: false, coarsePointer: true, scrollSnap: true }),
    "pan-x pan-y",
  );
});

test("resolveScrollSnapSettlement handles normal pages, cross-chapter buffers, book boundaries, and long chapters", () => {
  const stride = 390;

  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 2, stride, pages: 6, hasPrev: true, hasNext: true }),
    { action: "page", page: 2, offset: stride * 2, aligned: true },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 3 + 4.2, stride, pages: 6, hasPrev: true, hasNext: true }),
    { action: "page", page: 3, offset: stride * 3, aligned: false },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: 0, stride, pages: 6, hasPrev: true, hasNext: true }),
    { action: "prev-section", page: 0, offset: 0, aligned: true },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: 0, stride, pages: 6, hasPrev: false, hasNext: true }),
    { action: "clamp", page: 1, offset: stride, aligned: false },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 5, stride, pages: 6, hasPrev: true, hasNext: true }),
    { action: "next-section", page: 5, offset: stride * 5, aligned: true },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 5, stride, pages: 6, hasPrev: true, hasNext: false }),
    { action: "clamp", page: 4, offset: stride * 4, aligned: false },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 120, stride, pages: 152, hasPrev: true, hasNext: true }),
    { action: "page", page: 120, offset: stride * 120, aligned: true },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: stride * 151, stride, pages: 152, hasPrev: true, hasNext: true }),
    { action: "next-section", page: 151, offset: stride * 151, aligned: true },
  );
  assert.deepEqual(
    paginatorMod.resolveScrollSnapSettlement({ scrollLeft: 0, stride: 0, pages: 0 }),
    { action: "stay", page: 1, offset: 0, aligned: true },
  );
});

test("useFoliateView experimental scroll-snap switch is default OFF, mobile-only, and safe on restricted storage", () => {
  const backing = new Map<string, string>();
  const mockStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => { backing.set(key, value); },
    removeItem: (key) => { backing.delete(key); },
  };

  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), false);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(false, mockStorage), false);

  assert.equal(useFoliateViewMod.setReaderScrollSnapEnabled(true, true, mockStorage), true);
  assert.equal(backing.get(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), "1");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), true);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(false, mockStorage), false);

  for (const raw of ["true", "TRUE", " on ", "1"]) {
    backing.set(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY, raw);
    assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), true);
  }
  for (const raw of ["0", "false", "", "yes", "off"]) {
    backing.set(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY, raw);
    assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, mockStorage), false);
  }

  assert.equal(useFoliateViewMod.setReaderScrollSnapEnabled(false, true, mockStorage), false);
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);

  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
  };
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, brokenStorage), false);

  const attrs = new Set<string>();
  const fakeRenderer = {
    toggleAttribute(name: string, force?: boolean) {
      if (force) {
        attrs.add(name);
        return true;
      }
      attrs.delete(name);
      return false;
    },
  };
  assert.equal(useFoliateViewMod.syncRendererScrollSnap(fakeRenderer, false), false);
  assert.equal(attrs.has("scroll-snap"), false);
  assert.equal(useFoliateViewMod.syncRendererScrollSnap(fakeRenderer, true), true);
  assert.equal(attrs.has("scroll-snap"), true);
  assert.equal(useFoliateViewMod.syncRendererScrollSnap(fakeRenderer, false), false);
  assert.equal(attrs.has("scroll-snap"), false);
});

test("paginator.js wires CSS scroll-snap rules, scrollend settle, selection lock, and zero extra Range allocations", () => {
  const src = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");

  assert.match(src, /:host\(\[data-scroll-snap-active\]\)\s*#container\s*\{[\s\S]*?scroll-snap-type:\s*x mandatory;/);
  assert.match(src, /\.lantern-snap-slot\[data-snap="1"\]\s*\{[\s\S]*?scroll-snap-align:\s*start;[\s\S]*?scroll-snap-stop:\s*always;/);
  assert.match(src, /:host\(\[data-scroll-snap-active\]\[data-scroll-snap-selecting\]\)\s*#container\s*\{[\s\S]*?overflow-x:\s*hidden;[\s\S]*?scroll-snap-type:\s*none;/);
  assert.match(src, /addEventListener\('scrollend'/);
  assert.match(src, /#onNativeScrollSnapSettled\(\)/);
  assert.match(src, /#animateNativeScrollSnapTo\(/);

  for (const method of [
    "#syncSnapTrack()",
    "#syncScrollSnapMode()",
    "#onNativeScrollSnapScroll()",
    "#onNativeScrollSnapScrollEnd()",
    "#onNativeScrollSnapSettled()",
    "#animateNativeScrollSnapTo(offset, reason)",
  ]) {
    const start = src.indexOf(`    ${method} {`);
    assert.ok(start !== -1, `missing method ${method}`);
    const end = src.indexOf("\n    }", start);
    assert.ok(end > start, `could not bound method ${method}`);
    const body = src.slice(start, end);
    assert.doesNotMatch(body, /createRange\s*\(/, `${method} must not create live Ranges`);
  }

  const lanternDoc = readFileSync(path.join(REPO_ROOT, "public/foliate-js/LANTERN.md"), "utf8");
  assert.match(lanternDoc, /scroll-snap/);
  assert.match(lanternDoc, /lantern-exp-reader-scroll-snap/);
});

class CdpClient {
  #ws: WebSocket;
  #nextId = 1;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      if (typeof msg.id === "number") {
        const entry = this.#pending.get(msg.id);
        if (entry) {
          this.#pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
          else entry.resolve(msg.result);
        }
      }
    });
    ws.addEventListener("close", () => {
      for (const entry of this.#pending.values()) entry.reject(new Error("CDP closed"));
      this.#pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
    });
    return new CdpClient(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${CDP_CALL_TIMEOUT_MS}ms`));
      }, CDP_CALL_TIMEOUT_MS);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
    );
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval failed");
    }
    return res.result?.value as T;
  }

  close() {
    try { this.#ws.close(); } catch { /* noop */ }
  }
}

function buildScrollSnapHarnessHtml(): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: #fbfaf7; }
  foliate-paginator { display: block; width: 393px; height: 852px; }
</style>
</head>
<body>
<script>
  const shadowMap = new WeakMap();
  const origAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(init) {
    const sr = origAttach.call(this, init);
    shadowMap.set(this, sr);
    return sr;
  };
  window.__getShadow = el => shadowMap.get(el);
</script>
<script type="module">
  import '/public/foliate-js/paginator.js';

  const makeChapterHtml = (title, paraCount) => {
    const paras = Array.from({ length: paraCount }, (_, i) =>
      '<p id="p-' + i + '">' + title + ' paragraph ' + (i + 1) + ': ' +
      'The quick brown fox jumps over the lazy dog while readers glide across crisp typographic columns at native frame cadence. '.repeat(3) +
      '</p>'
    ).join('');
    return '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fbfaf7;color:#1b1a17;font:17px/1.6 Georgia,serif;}</style></head><body><h1>' + title + '</h1>' + paras + '</body></html>';
  };

  const chapterUrls = [
    URL.createObjectURL(new Blob([makeChapterHtml('Chapter 1', 28)], { type: 'text/html' })),
    URL.createObjectURL(new Blob([makeChapterHtml('Chapter 2', 26)], { type: 'text/html' })),
    URL.createObjectURL(new Blob([makeChapterHtml('Chapter 3 Long', 140)], { type: 'text/html' })),
    URL.createObjectURL(new Blob([makeChapterHtml('Chapter 4 One page', 1)], { type: 'text/html' })),
    URL.createObjectURL(new Blob([makeChapterHtml('Chapter 5', 12)], { type: 'text/html' })),
  ];

  const paginator = document.createElement('foliate-paginator');
  paginator.setAttribute('flow', 'paginated');
  paginator.setAttribute('gap', '7%');
  paginator.setAttribute('max-column-count', '1');
  paginator.setAttribute('max-inline-size', '360px');
  paginator.setAttribute('turn-style', 'cover');
  paginator.setAttribute('animated', '');
  document.body.appendChild(paginator);

  const relocates = [];
  paginator.addEventListener('relocate', (e) => {
    relocates.push({ index: e.detail.index, fraction: e.detail.fraction, page: paginator.page, pages: paginator.pages, reason: e.detail.reason });
  });

  const book = {
    dir: 'ltr',
    sections: chapterUrls.map((url) => ({
      load: async () => url,
      unload: () => {},
    })),
  };
  paginator.open(book);
  await paginator.goTo({ index: 0, anchor: () => 0 });
  await new Promise(r => setTimeout(r, 220));

  const waitFrames = (n = 4) => new Promise(r => {
    const step = () => (--n <= 0 ? r() : requestAnimationFrame(step));
    requestAnimationFrame(step);
  });
  const waitMs = (ms) => new Promise(r => setTimeout(r, ms));

  window.__SNAP_TEST__ = {
    inspect() {
      const sr = window.__getShadow(paginator);
      const container = sr.getElementById('container');
      const track = sr.getElementById('snap-track');
      const slots = track ? Array.from(track.children) : [];
      const cs = getComputedStyle(container);
      const doc = paginator.getContents()[0]?.doc;
      const firstContentSlot = slots[1];
      const slotStyle = firstContentSlot ? getComputedStyle(firstContentSlot) : null;
      return {
        scrollSnapAttr: paginator.hasAttribute('scroll-snap'),
        activeAttr: paginator.hasAttribute('data-scroll-snap-active'),
        selectingAttr: paginator.hasAttribute('data-scroll-snap-selecting'),
        overflowX: cs.overflowX,
        scrollSnapType: cs.scrollSnapType,
        docTouchAction: doc?.documentElement?.style?.touchAction ?? '',
        hasTrack: Boolean(track),
        slotCount: slots.length,
        slot0Snap: slots[0]?.getAttribute('data-snap') ?? null,
        slot1Snap: slots[1]?.getAttribute('data-snap') ?? null,
        lastSlotSnap: slots[slots.length - 1]?.getAttribute('data-snap') ?? null,
        slotSnapAlign: slotStyle?.scrollSnapAlign ?? '',
        slotSnapStop: slotStyle?.scrollSnapStop ?? '',
        page: paginator.page,
        pages: paginator.pages,
        size: paginator.size,
        scrollLeft: container.scrollLeft,
        sectionIndex: paginator.getContents()[0]?.index ?? -1,
        relocateCount: relocates.length,
        lastRelocate: relocates[relocates.length - 1] ?? null,
      };
    },
    async enable(on) {
      paginator.toggleAttribute('scroll-snap', on);
      await waitFrames(4);
      return this.inspect();
    },
    async setTurnStyle(style) {
      paginator.setAttribute('turn-style', style);
      await waitFrames(4);
      return this.inspect();
    },
    async nativeScrollToPageAndMeasureRanges(targetPage) {
      const sr = window.__getShadow(paginator);
      const container = sr.getElementById('container');
      const doc = paginator.getContents()[0].doc;
      let createdRanges = 0;
      const rangeStacks = [];
      const origCreateRange = doc.createRange.bind(doc);
      doc.createRange = () => {
        createdRanges += 1;
        rangeStacks.push((new Error().stack || '').split('\\n').slice(1, 9).join(' | '));
        return origCreateRange();
      };
      const beforeRelocates = relocates.length;
      container.scrollLeft = targetPage * paginator.size;
      container.dispatchEvent(new Event('scroll'));
      container.dispatchEvent(new Event('scrollend'));
      await waitFrames(6);
      doc.createRange = origCreateRange;
      return {
        createdRanges,
        rangeStacks,
        relocateDelta: relocates.length - beforeRelocates,
        state: this.inspect(),
      };
    },
    async turnNext() {
      await paginator.next();
      await waitFrames(6);
      return this.inspect();
    },
    async turnPrev() {
      await paginator.prev();
      await waitFrames(6);
      return this.inspect();
    },
    async crossToNextChapterByNativeScroll() {
      const sr = window.__getShadow(paginator);
      const container = sr.getElementById('container');
      const trailingBuffer = paginator.pages - 1;
      const t0 = performance.now();
      container.scrollLeft = trailingBuffer * paginator.size;
      container.dispatchEvent(new Event('scroll'));
      container.dispatchEvent(new Event('scrollend'));
      const deadline = performance.now() + 5000;
      while ((paginator.getContents()[0]?.index ?? -1) === 0 && performance.now() < deadline) {
        await waitMs(20);
      }
      await waitFrames(6);
      return {
        latencyMs: Math.round(performance.now() - t0),
        state: this.inspect(),
      };
    },
    async crossToPrevChapterByNativeScroll() {
      const sr = window.__getShadow(paginator);
      const container = sr.getElementById('container');
      const curIndex = paginator.getContents()[0]?.index ?? -1;
      this.touch('touchstart');
      this.touch('touchend');
      container.scrollLeft = 0;
      container.dispatchEvent(new Event('scroll'));
      container.dispatchEvent(new Event('scrollend'));
      const deadline = performance.now() + 5000;
      while ((paginator.getContents()[0]?.index ?? -1) === curIndex && performance.now() < deadline) {
        await waitMs(20);
      }
      await waitFrames(6);
      return this.inspect();
    },
    touch(type) {
      const touch = { identifier: 1, screenX: 100, screenY: 400, clientX: 100, clientY: 400 };
      const event = new Event(type);
      event.changedTouches = [touch];
      event.touches = type === 'touchstart' ? [touch] : [];
      paginator.dispatchEvent(event);
    },
    // One swipe over a chapter's edge, on iPhone's own scroller: it glides on
    // after the next chapter is placed and puts the old chapter's offset into it.
    async crossWithGlide(from, dir) {
      const container = window.__getShadow(paginator).getElementById('container');
      await paginator.goTo({ index: from, anchor: () => dir > 0 ? 1 : 0 });
      await waitFrames(4);
      const oldOffset = dir > 0 ? (paginator.pages - 1) * paginator.size : 0;
      const relocated = relocates.length;
      this.touch('touchstart');
      container.scrollLeft = oldOffset;
      container.dispatchEvent(new Event('scroll'));
      this.touch('touchend');
      const deadline = performance.now() + 5000;
      while (relocates.length === relocated && performance.now() < deadline) await waitMs(5);
      const held = getComputedStyle(container).overflowX;
      for (let i = 0; i < 6; i++) {
        container.scrollLeft = oldOffset;
        await waitMs(30);
      }
      container.dispatchEvent(new Event('scrollend'));
      await waitMs(500);
      return { held, relocated: relocates.slice(relocated).map(r => r.index), state: this.inspect() };
    },
    async testBookStartClamp() {
      await paginator.goTo({ index: 0, anchor: () => 0 });
      await waitFrames(4);
      const sr = window.__getShadow(paginator);
      const container = sr.getElementById('container');
      container.scrollLeft = 0;
      container.dispatchEvent(new Event('scroll'));
      container.dispatchEvent(new Event('scrollend'));
      await waitFrames(4);
      return this.inspect();
    },
    async testSelectionLock() {
      const doc = paginator.getContents()[0].doc;
      const p = doc.querySelector('p');
      const range = doc.createRange();
      range.setStart(p.firstChild, 0);
      range.setEnd(p.firstChild, 12);
      const sel = doc.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      doc.dispatchEvent(new Event('selectionchange'));
      await waitFrames(2);
      const during = this.inspect();
      sel.removeAllRanges();
      doc.dispatchEvent(new Event('selectionchange'));
      await waitFrames(2);
      const after = this.inspect();
      return { during, after };
    },
    // Crosses from section 1 to section 2 and returns as soon as it is placed;
    // 'during' runs once while the chapter is being swapped.
    async crossTo2(during) {
      const container = window.__getShadow(paginator).getElementById('container');
      await paginator.goTo({ index: 1, anchor: () => 1 });
      await waitFrames(4);
      const relocated = relocates.length;
      if (during) paginator.addEventListener('load', during, { once: true });
      this.touch('touchstart');
      this.touch('touchend');
      container.scrollLeft = (paginator.pages - 1) * paginator.size;
      const deadline = performance.now() + 5000;
      while (relocates.length === relocated && performance.now() < deadline) await waitMs(5);
      return container;
    },
    async swipeStartedDuringSwap() {
      const container = await this.crossTo2(() => this.touch('touchstart'));
      await waitMs(60);
      container.scrollLeft = 2 * paginator.size;
      await waitMs(60);
      this.touch('touchend');
      await waitMs(500);
      return this.inspect();
    },
    async swipeStartedDuringEdgeTap() {
      const container = window.__getShadow(paginator).getElementById('container');
      await paginator.goTo({ index: 1, anchor: () => 1 });
      await waitFrames(4);
      const turn = paginator.next();
      await waitMs(60);
      this.touch('touchstart');
      await turn;
      container.scrollLeft = 2 * paginator.size;
      await waitMs(60);
      this.touch('touchend');
      await waitMs(500);
      return this.inspect();
    },
    async edgeTapThenGlide() {
      const container = window.__getShadow(paginator).getElementById('container');
      await paginator.goTo({ index: 1, anchor: () => 0 });
      await waitFrames(4);
      const turn = paginator.prev();
      const deadline = performance.now() + 5000;
      while (relocates.at(-1).index !== 0 && performance.now() < deadline) await waitMs(5);
      container.scrollLeft = 0;
      await turn;
      await waitMs(500);
      return this.inspect();
    },
    async rotateAfterCrossing() {
      await this.crossTo2();
      await waitMs(60);
      paginator.style.width = '320px';
      paginator.style.height = '393px';
      await waitMs(1500);
      const rotated = this.inspect();
      paginator.style.width = '';
      paginator.style.height = '';
      await waitMs(500);
      return rotated;
    },
    async lastChapter() {
      await paginator.goTo({ index: 4, anchor: () => 1 });
      await waitFrames(6);
      return this.inspect();
    },
    async jumpToLongChapter() {
      const t0 = performance.now();
      await paginator.goTo({ index: 2, anchor: () => 0 });
      await waitFrames(6);
      return {
        loadMs: Math.round(performance.now() - t0),
        state: this.inspect(),
      };
    },
  };

  window.__READY__ = true;
</script>
</body>
</html>`;
}

test("headless Chromium: native CSS scroll-snap activates cleanly, enforces Ranges <= 2, crosses chapters, locks during selection, and falls back on curl", async () => {
  const chromeBin = findHeadlessChromium();

  const harnessHtml = buildScrollSnapHarnessHtml();
  let server: Server | null = null;
  let chrome: ChildProcess | null = null;
  let cdp: CdpClient | null = null;
  const userDataDir = await mkdtemp(path.join(tmpdir(), "lantern-scroll-snap-"));

  try {
    server = createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath === "/" || urlPath === "/harness.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(harnessHtml);
        return;
      }
      const filePath = path.join(REPO_ROOT, urlPath.replace(/^\/+/, ""));
      if (filePath.startsWith(REPO_ROOT) && existsSync(filePath)) {
        const ext = path.extname(filePath);
        const contentType = ext === ".js" ? "application/javascript; charset=utf-8" : "text/plain";
        res.writeHead(200, { "Content-Type": contentType });
        res.end(readFileSync(filePath));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    chrome = spawnHeadlessChrome(chromeBin, buildHeadlessChromeArgs(userDataDir));

    const browserWsUrl = await waitForBrowserWsUrl(chrome, userDataDir, CHROME_STARTUP_TIMEOUT_MS);

    const httpBase = browserWsUrl.replace(/^ws:\/\//, "http://").replace(/\/devtools\/.*$/, "");
    const targets = await (await fetch(`${httpBase}/json/list`)).json() as Array<{
      type: string;
      webSocketDebuggerUrl?: string;
    }>;
    const pageTarget = targets.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = await CdpClient.connect(pageTarget.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 393,
      height: 852,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await cdp.send("Page.navigate", { url: `${baseUrl}/harness.html` });

    await cdp.eval(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 15000;
      const poll = () => {
        if (window.__READY__) return resolve(true);
        if (Date.now() > deadline) return reject(new Error('harness timeout'));
        setTimeout(poll, 50);
      };
      poll();
    })`);

    type SnapState = {
      scrollSnapAttr: boolean;
      activeAttr: boolean;
      selectingAttr: boolean;
      overflowX: string;
      scrollSnapType: string;
      docTouchAction: string;
      hasTrack: boolean;
      slotCount: number;
      slot0Snap: string | null;
      slot1Snap: string | null;
      lastSlotSnap: string | null;
      slotSnapAlign: string;
      slotSnapStop: string;
      page: number;
      pages: number;
      size: number;
      scrollLeft: number;
      sectionIndex: number;
      relocateCount: number;
    };

    // 1. Default OFF: zero scroll-snap DOM or CSS rules active.
    const off = await cdp.eval<SnapState>(`window.__SNAP_TEST__.inspect()`);
    assert.equal(off.scrollSnapAttr, false);
    assert.equal(off.activeAttr, false);
    assert.equal(off.hasTrack, false);
    assert.equal(off.overflowX, "hidden");
    assert.equal(off.docTouchAction, "pan-y");
    assert.ok(off.pages >= 4, `expected multi-page chapter 1, got pages=${off.pages}`);

    // 2. Enable scroll-snap: container switches to native horizontal mandatory scroll-snap.
    const on = await cdp.eval<SnapState>(`window.__SNAP_TEST__.enable(true)`);
    assert.equal(on.activeAttr, true);
    assert.equal(on.overflowX, "auto");
    assert.match(on.scrollSnapType, /x mandatory/);
    assert.equal(on.docTouchAction, "pan-x");
    assert.equal(on.hasTrack, true);
    assert.equal(on.slotCount, on.pages);
    assert.equal(on.slot0Snap, "0", "chapter 0 has no prev chapter so slot 0 must not snap");
    assert.equal(on.slot1Snap, "1");
    assert.equal(on.lastSlotSnap, "1", "chapter 0 has next chapter so trailing slot must snap");
    assert.equal(on.slotSnapAlign, "start");
    assert.equal(on.slotSnapStop, "always");

    // 3. Native scroll to page 2 + scrollend emits relocate and respects Ranges <= 2 budget.
    const nativeTurn = await cdp.eval<{ createdRanges: number; rangeStacks: string[]; relocateDelta: number; state: SnapState }>(
      `window.__SNAP_TEST__.nativeScrollToPageAndMeasureRanges(2)`,
    );
    assert.equal(nativeTurn.state.page, 2);
    assert.equal(nativeTurn.relocateDelta, 1);
    assert.ok(nativeTurn.createdRanges <= 2, `expected <= 2 Ranges per page turn, got ${nativeTurn.createdRanges}: ${JSON.stringify(nativeTurn.rangeStacks)}`);

    // 4. Programmatic next() / prev() smooth turns advance & retreat accurately.
    const afterNext = await cdp.eval<SnapState>(`window.__SNAP_TEST__.turnNext()`);
    assert.equal(afterNext.page, 3);
    const afterPrev = await cdp.eval<SnapState>(`window.__SNAP_TEST__.turnPrev()`);
    assert.equal(afterPrev.page, 2);

    // 5. Book start boundary clamps safely back to page 1 (never stuck on blank buffer).
    const clampedStart = await cdp.eval<SnapState>(`window.__SNAP_TEST__.testBookStartClamp()`);
    assert.equal(clampedStart.sectionIndex, 0);
    assert.equal(clampedStart.page, 1);

    // 6. Cross-chapter forward and backward via native scroll onto buffer slots.
    const crossedFwd = await cdp.eval<{ latencyMs: number; state: SnapState }>(
      `window.__SNAP_TEST__.crossToNextChapterByNativeScroll()`,
    );
    assert.equal(crossedFwd.state.sectionIndex, 1);
    assert.equal(crossedFwd.state.page, 1);
    assert.equal(crossedFwd.state.slot0Snap, "1", "chapter 1 has prev chapter so slot 0 snaps");

    const crossedBack = await cdp.eval<SnapState>(
      `window.__SNAP_TEST__.crossToPrevChapterByNativeScroll()`,
    );
    assert.equal(crossedBack.sectionIndex, 0);
    assert.equal(crossedBack.page, crossedBack.pages - 2, "backward cross-chapter lands on last content page");

    // 7. Active text selection locks horizontal scroll-snap and restores when collapsed.
    const selTest = await cdp.eval<{ during: SnapState; after: SnapState }>(
      `window.__SNAP_TEST__.testSelectionLock()`,
    );
    assert.equal(selTest.during.selectingAttr, true);
    assert.equal(selTest.during.overflowX, "hidden");
    assert.equal(selTest.after.selectingAttr, false);
    assert.equal(selTest.after.overflowX, "auto");

    // 8. Long chapter (140 paragraphs) builds matching snap slots cleanly.
    const longCh = await cdp.eval<{ loadMs: number; state: SnapState }>(
      `window.__SNAP_TEST__.jumpToLongChapter()`,
    );
    assert.equal(longCh.state.sectionIndex, 2);
    assert.ok(longCh.state.pages >= 20, `expected long chapter >= 20 pages, got ${longCh.state.pages}`);
    assert.equal(longCh.state.slotCount, longCh.state.pages);
    assert.equal(longCh.state.lastSlotSnap, "1", "a next chapter follows so trailing slot must snap");

    const lastCh = await cdp.eval<SnapState>(`window.__SNAP_TEST__.lastChapter()`);
    assert.equal(lastCh.lastSlotSnap, "0", "last chapter has no next chapter so trailing slot must not snap");

    // 9. The system scroller gliding on into the new chapter: one swipe is one
    // chapter, it lands on the page next to the edge, and only that is saved.
    for (const [from, dir] of [[0, 1], [1, 1], [2, 1], [3, 1], [4, -1], [3, -1], [2, -1], [1, -1]]) {
      const crossed = await cdp.eval<{ held: string; relocated: number[]; state: SnapState }>(
        `window.__SNAP_TEST__.crossWithGlide(${from}, ${dir})`,
      );
      const label = `from section ${from}, direction ${dir}`;
      assert.equal(crossed.held, "hidden", `native scrolling is off while the chapter changes: ${label}`);
      assert.deepEqual(crossed.relocated, [from + dir], label);
      assert.equal(crossed.state.sectionIndex, from + dir, label);
      assert.equal(crossed.state.page, dir > 0 ? 1 : crossed.state.pages - 2, label);
      assert.equal(crossed.state.overflowX, "auto", `native scrolling is back on: ${label}`);
    }

    // 10. A finger that comes down while the chapter is swapped turns its page.
    const second = await cdp.eval<SnapState>(`window.__SNAP_TEST__.swipeStartedDuringSwap()`);
    assert.deepEqual([second.sectionIndex, second.page], [2, 2]);
    const afterTap = await cdp.eval<SnapState>(`window.__SNAP_TEST__.swipeStartedDuringEdgeTap()`);
    assert.deepEqual([afterTap.sectionIndex, afterTap.page], [2, 2]);

    // 11. The glide reaching a chapter opened by an edge tap is undone too.
    const tapped = await cdp.eval<SnapState>(`window.__SNAP_TEST__.edgeTapThenGlide()`);
    assert.deepEqual([tapped.sectionIndex, tapped.page], [0, tapped.pages - 2]);

    // 12. Resizing (rotation) right after a crossing keeps the page it landed on.
    const rotated = await cdp.eval<SnapState>(`window.__SNAP_TEST__.rotateAfterCrossing()`);
    assert.ok(rotated.size < 330, `rotated width, got ${rotated.size}`);
    assert.deepEqual([rotated.sectionIndex, rotated.page, rotated.scrollLeft], [2, 1, rotated.size]);

    // 13. Automatic fallback on unsupported turn-style="curl", and seamless re-activation on "slide".
    const curlFallback = await cdp.eval<SnapState>(`window.__SNAP_TEST__.setTurnStyle('curl')`);
    assert.equal(curlFallback.activeAttr, false);
    assert.equal(curlFallback.hasTrack, false);
    assert.equal(curlFallback.overflowX, "hidden");
    assert.equal(curlFallback.docTouchAction, "pan-y");

    const slideBack = await cdp.eval<SnapState>(`window.__SNAP_TEST__.setTurnStyle('slide')`);
    assert.equal(slideBack.activeAttr, true);
    assert.equal(slideBack.hasTrack, true);
    assert.equal(slideBack.overflowX, "auto");
    assert.equal(slideBack.docTouchAction, "pan-x");
  } finally {
    await stopHeadlessChrome({ cdp, chrome, server, userDataDir });
  }
});
