import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import type { ReaderSettingsState } from "../src/components/ReaderSettings";
import type { ReflowHold } from "../src/pages/reader/reader-reflow-anchor.ts";

interface ReflowAnchorState {
  hold: ReflowHold | null;
  restoring: boolean;
  restoreToken: number;
}

// DOM-free harness matching tests/reader-image-and-progress.test.ts.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: class {},
  customElements: { define() {} },
});

const {
  computePaginatedImageMaxExtent,
  inspectSingleImageDocument,
  isPureSingleImageDocument,
  computeColumnizeWidth,
} = await import("../public/foliate-js/paginator.js") as {
  computePaginatedImageMaxExtent: (availableExtent: number, captionAllowance?: number) => number;
  inspectSingleImageDocument: (doc: unknown) => { isSingleImage: boolean; hasCaption: boolean };
  isPureSingleImageDocument: (doc: unknown) => boolean;
  computeColumnizeWidth: (input: {
    width: number;
    gap: number;
    columnWidth: number;
    singleImage: boolean;
    vertical: boolean;
  }) => number;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadBundledModule<T>(entryPoint: string): Promise<T> {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, entryPoint)],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime-only",
      setup(b) {
        b.onResolve({ filter: /^(?:@tauri-apps\/api(?:\/.*)?|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts)$/ }, (args) => ({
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
  return import(dataUrl) as Promise<T>;
}

const readerThemeMod = await loadBundledModule<{
  getReaderCSS: (settings: ReaderSettingsState, fontSize?: number) => string;
  getFootnoteCSS: (settings: ReaderSettingsState) => string;
}>("src/pages/reader/reader-theme.ts");

const footnotePopoverMod = await loadBundledModule<{
  buildFootnoteContentHost: (
    doc: Document | null | undefined,
    cssText: string,
    options?: { hidden?: boolean; target?: Element | null; ownerDocument?: Document },
  ) => HTMLElement;
  clampFootnoteHeight: (measured: number) => number;
  FOOTNOTE_POPOVER_MIN_HEIGHT: number;
  FOOTNOTE_POPOVER_MAX_HEIGHT: number;
}>("src/components/FootnotePopover.tsx");

const useFoliateViewMod = await loadBundledModule<{
  runReflowWithAnchorRestore: (options: {
    state: ReflowAnchorState;
    enabled: boolean;
    getCurrentCfi: () => string | null | undefined;
    performReflow: () => void;
    goToAnchor: ((anchor: string) => unknown) | undefined;
    keepVisible?: () => Promise<unknown> | undefined;
  }) => Promise<void>;
  relocatedByLayout: (reason: string | undefined, state: { reflowing?: boolean; restoring: boolean }) => boolean;
}>("src/pages/reader/useFoliateView.ts");

const baseSettings: ReaderSettingsState = {
  lookupMarkersNeverFade: false,
  chapterEndReviewHint: true,
  bookFinishedHint: true,
  theme: "original",
  customTheme: { color: "#DDE8D8", opacity: 70 },
  background: null,
  font: "literata",
  cjkFont: "system",
  fontSize: 18,
  narrowFontShrink: true,
  readingMode: "paginated",
  pageColumns: 2,
  pageTurnAnimation: "cover",
  scrollChapterJoin: "continuous",
  showChapterProgress: true,
  showBookProgress: true,
  showPageNumbers: true,
  previousPageBinding: "key:ArrowLeft",
  nextPageBinding: "key:ArrowRight",
  lineSpacing: "auto",
  charSpacing: 0,
  wordSpacing: 0,
  textJustification: true,
  paragraphSpacing: "original",
  firstLineIndent: false,
  margins: 7,
  showLookupMarkers: true,
  showNewVocabMarkers: true,
  showLearningMarkers: true,
};

// Minimal DOM simulator for Shadow DOM & footnote sanitization tests (no browser needed).
class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  textContent: string;
  constructor(nodeType: number, text = "") {
    this.nodeType = nodeType;
    this.textContent = text;
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }
  cloneNode(deep = false): FakeNode {
    const copy = new FakeNode(this.nodeType, this.textContent);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  localName: string;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  shadowRoot: FakeElement | null = null;
  listeners = new Map<string, Array<(e: unknown) => void>>();
  naturalWidth = 0;
  naturalHeight = 0;

  constructor(tag: string) {
    super(1, "");
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", v);
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", v);
  }
  get rel(): string {
    return this.attrs.get("rel") ?? "";
  }
  set rel(v: string) {
    this.attrs.set("rel", v);
  }
  get href(): string {
    return this.attrs.get("href") ?? "";
  }
  set href(v: string) {
    this.attrs.set("href", v);
  }
  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }
  get attributes(): Array<{ name: string; value: string }> {
    return Array.from(this.attrs.entries()).map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  attachShadow(_init: { mode: string }): FakeElement {
    const root = new FakeElement("#shadow-root");
    this.shadowRoot = root;
    return root;
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatchClick(target: FakeElement): { defaultPrevented: boolean } {
    const event = {
      target,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const fn of this.listeners.get("click") ?? []) fn(event);
    return event;
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (s === "*") return true;
      const attrMatch = /^([a-z0-9_-]+)\[([a-z0-9_-]+)\]$/i.exec(s);
      if (attrMatch) {
        return this.localName === attrMatch[1].toLowerCase() && this.hasAttribute(attrMatch[2]);
      }
      return this.localName === s.toLowerCase();
    });
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  get aggregateText(): string {
    if (this.childNodes.length === 0) return this.textContent;
    return this.childNodes.map((n) => (n instanceof FakeElement ? n.aggregateText : n.textContent)).join("");
  }
  override cloneNode(deep = false): FakeElement {
    const copy = new FakeElement(this.localName);
    copy.textContent = this.textContent;
    copy.naturalWidth = this.naturalWidth;
    copy.naturalHeight = this.naturalHeight;
    for (const [k, v] of this.attrs.entries()) copy.attrs.set(k, v);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

class FakeDocument {
  documentElement = new FakeElement("html");
  head = new FakeElement("head");
  body = new FakeElement("body");
  constructor() {
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag);
  }
  createTextNode(text: string): FakeNode {
    return new FakeNode(3, text);
  }
  importNode<T extends FakeNode>(node: T, deep = false): T {
    return node.cloneNode(deep) as T;
  }
}

// ---------------------------------------------------------------------------
// B-P0-1: FootnotePopover iframe-free Shadow DOM materialization
// ---------------------------------------------------------------------------

test("[B-P0-1] buildFootnoteContentHost extracts footnote DOM into an iframe-free Shadow DOM and sanitizes untrusted nodes", () => {
  const sourceDoc = new FakeDocument();
  sourceDoc.documentElement.setAttribute("lang", "en");
  sourceDoc.documentElement.setAttribute("dir", "ltr");

  // Publisher styles + unsafe external link + Lantern font-face style
  const blobCss = sourceDoc.createElement("link");
  blobCss.setAttribute("rel", "stylesheet");
  blobCss.setAttribute("href", "blob:https://app.local/book-style");
  sourceDoc.head.appendChild(blobCss);

  const externalCss = sourceDoc.createElement("link");
  externalCss.setAttribute("rel", "stylesheet");
  externalCss.setAttribute("href", "https://evil.example/track.css");
  sourceDoc.head.appendChild(externalCss);

  const pubStyle = sourceDoc.createElement("style");
  pubStyle.textContent = ".fn-italic { font-style: italic; }";
  sourceDoc.head.appendChild(pubStyle);

  const fontStyle = sourceDoc.createElement("style");
  fontStyle.id = "lantern-builtin-font-faces";
  fontStyle.textContent = "@font-face { font-family: Literata; }";
  sourceDoc.head.appendChild(fontStyle);

  // Extracted footnote body with hidden root, script, iframe, inline handler, javascript link, and backlink
  const wrapper = sourceDoc.createElement("div");
  wrapper.setAttribute("hidden", "");
  const para = sourceDoc.createElement("p");
  para.appendChild(sourceDoc.createTextNode("Footnote 1: The coastal tariff ledger was revised in 1842."));
  wrapper.appendChild(para);

  const script = sourceDoc.createElement("script");
  script.textContent = "alert('xss')";
  wrapper.appendChild(script);

  const iframe = sourceDoc.createElement("iframe");
  iframe.setAttribute("src", "blob:https://app.local/full-chapter");
  wrapper.appendChild(iframe);

  const img = sourceDoc.createElement("img");
  img.setAttribute("src", "blob:https://app.local/diagram.png");
  img.setAttribute("onerror", "alert(1)");
  wrapper.appendChild(img);

  const badLink = sourceDoc.createElement("a");
  badLink.setAttribute("href", "javascript:alert(1)");
  badLink.appendChild(sourceDoc.createTextNode("bad"));
  wrapper.appendChild(badLink);

  const backlink = sourceDoc.createElement("a");
  backlink.setAttribute("href", "#ref1");
  backlink.appendChild(sourceDoc.createTextNode("↩"));
  wrapper.appendChild(backlink);

  sourceDoc.body.appendChild(wrapper);

  const targetDoc = new FakeDocument();
  const cssText = readerThemeMod.getFootnoteCSS({ ...baseSettings, theme: "dark" });
  const host = footnotePopoverMod.buildFootnoteContentHost(
    sourceDoc as unknown as Document,
    cssText,
    { hidden: true, target: wrapper as unknown as Element, ownerDocument: targetDoc as unknown as Document },
  ) as unknown as FakeElement;

  assert.equal(host.getAttribute("data-lantern-footnote-host"), "1");
  assert.ok(host.shadowRoot, "host must attach an open shadowRoot");

  // Zero iframes anywhere -> reparenting into FootnotePopover can NEVER trigger an iframe reload.
  assert.equal(host.querySelectorAll("iframe").length, 0);
  assert.equal(host.shadowRoot.querySelectorAll("iframe").length, 0);
  assert.equal(host.shadowRoot.querySelectorAll("script").length, 0);

  // Safe blob stylesheet & publisher <style> preserved; external CSS & duplicate font style skipped.
  const links = host.shadowRoot.querySelectorAll("link");
  assert.equal(links.length, 1);
  assert.equal(links[0].getAttribute("href"), "blob:https://app.local/book-style");

  const styles = host.shadowRoot.querySelectorAll("style");
  assert.equal(styles.length, 2);
  assert.match(styles[0].textContent, /\.fn-italic/);
  assert.equal(styles[1].getAttribute("data-lantern-footnote-style"), "1");
  assert.match(styles[1].textContent, /:host,\s*\.lantern-footnote-body/);

  // Extracted footnote content preserved and `hidden` cleared.
  const body = host.shadowRoot.children.find((el) => el.className === "lantern-footnote-body");
  assert.ok(body);
  assert.equal(body.getAttribute("lang"), "en");
  assert.equal(body.getAttribute("dir"), "ltr");
  assert.match(body.aggregateText, /Footnote 1: The coastal tariff ledger was revised in 1842\./);
  assert.equal(body.children[0].hasAttribute("hidden"), false);

  // Inline handlers and javascript: URLs stripped, safe blob: image preserved.
  const clonedImg = body.querySelector("img");
  assert.ok(clonedImg);
  assert.equal(clonedImg.getAttribute("src"), "blob:https://app.local/diagram.png");
  assert.equal(clonedImg.hasAttribute("onerror"), false);

  const clonedLinks = body.querySelectorAll("a");
  assert.equal(clonedLinks.length, 2);
  assert.equal(clonedLinks[0].hasAttribute("href"), false);
  assert.equal(clonedLinks[1].getAttribute("href"), "#ref1");

  // Clicking an internal backlink inside the popover calls preventDefault (never mutates app hash).
  const clickResult = body.dispatchClick(clonedLinks[1]);
  assert.equal(clickResult.defaultPrevented, true);
});

test("[B-P0-1] clampFootnoteHeight clamps degenerate, medium, and tall heights cleanly", () => {
  const { clampFootnoteHeight, FOOTNOTE_POPOVER_MIN_HEIGHT, FOOTNOTE_POPOVER_MAX_HEIGHT } = footnotePopoverMod;
  assert.equal(clampFootnoteHeight(0), FOOTNOTE_POPOVER_MIN_HEIGHT);
  assert.equal(clampFootnoteHeight(-10), FOOTNOTE_POPOVER_MIN_HEIGHT);
  assert.equal(clampFootnoteHeight(Number.NaN), FOOTNOTE_POPOVER_MIN_HEIGHT);
  assert.equal(clampFootnoteHeight(24), FOOTNOTE_POPOVER_MIN_HEIGHT);
  assert.equal(clampFootnoteHeight(132.2), 133);
  assert.equal(clampFootnoteHeight(640), FOOTNOTE_POPOVER_MAX_HEIGHT);
});

test("[B-P0-1] useFoliateView materializes footnotes via buildFootnoteContentHost and FootnotePopover auto-sizes without reparenting iframes", () => {
  const useFoliateSource = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts"), "utf8");
  const popoverSource = readFileSync(path.join(REPO_ROOT, "src/components/FootnotePopover.tsx"), "utf8");

  assert.match(useFoliateSource, /buildFootnoteContentHost\(/);
  assert.match(useFoliateSource, /window\.setTimeout\(\(\) => nestedView\.remove\(\), 0\)/);
  assert.doesNotMatch(useFoliateSource, /contentHost:\s*nestedView/);
  assert.match(popoverSource, /useLayoutEffect\(/);
  assert.match(popoverSource, /minHeight:\s*FOOTNOTE_POPOVER_MIN_HEIGHT/);
  assert.match(popoverSource, /maxHeight:\s*FOOTNOTE_POPOVER_MAX_HEIGHT/);
});

// ---------------------------------------------------------------------------
// B-P0-2: EPUB font-size / readerSettings reflow anchor stability
// ---------------------------------------------------------------------------

test("[B-P0-2] 6 consecutive A+ reflows keep the original reading anchor without walking backwards", async () => {
  const originalCfi = "epubcfi(/6/2!/4,/14[eta]/1:0,/28[xi]/1:100)";
  let currentCfi = originalCfi;
  const restoredTargets: string[] = [];
  const state: ReflowAnchorState = { hold: null, restoring: false, restoreToken: 0 };

  for (let step = 1; step <= 6; step += 1) {
    // Simulate foliate drifting backwards on each font-size increase, and
    // goTo(anchor) settling on the page that *contains* anchor (whose start
    // sits slightly earlier than anchor itself).
    const driftedCfi = `epubcfi(/6/2!/4,/${14 - step * 2}/1:0,/${26 - step * 2}/1:40)`;
    const settledCfi = `epubcfi(/6/2!/4,/12[zeta]/1:${step * 10},/22/1:40)`;

    useFoliateViewMod.runReflowWithAnchorRestore({
      state,
      enabled: true,
      getCurrentCfi: () => currentCfi,
      performReflow: () => {
        currentCfi = driftedCfi;
      },
      goToAnchor: async (anchor) => {
        restoredTargets.push(anchor);
        await Promise.resolve();
        currentCfi = settledCfi;
      },
    });
    await new Promise((r) => setTimeout(r, 0));
  }

  assert.equal(restoredTargets.length, 6);
  for (const target of restoredTargets) {
    assert.equal(target, originalCfi, "every A+ step must restore to the original anchor, not a drifted page");
  }
  assert.equal(state.restoring, false);
  assert.equal(state.hold?.anchor, originalCfi);

  // Once the reader manually turns to a later page, the next reflow adopts it.
  const nextPageCfi = "epubcfi(/6/2!/4,/32[omicron]/1:0,/40/1:80)";
  currentCfi = nextPageCfi;
  useFoliateViewMod.runReflowWithAnchorRestore({
    state,
    enabled: true,
    getCurrentCfi: () => currentCfi,
    performReflow: () => {
      currentCfi = "epubcfi(/6/2!/4,/28/1:0,/36/1:80)";
    },
    goToAnchor: async (anchor) => {
      restoredTargets.push(anchor);
      currentCfi = nextPageCfi;
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(restoredTargets[6], nextPageCfi);
});

test("[B-P0-2] rapid overlapping A+ clicks keep the initial anchor even while earlier goTo restores are still in flight", async () => {
  const originalCfi = "epubcfi(/6/2!/4,/14[eta]/1:0,/28[xi]/1:100)";
  let currentCfi = originalCfi;
  const restoredTargets: string[] = [];
  const resolvers: Array<() => void> = [];
  const state: ReflowAnchorState = { hold: null, restoring: false, restoreToken: 0 };

  for (let click = 1; click <= 6; click += 1) {
    useFoliateViewMod.runReflowWithAnchorRestore({
      state,
      enabled: true,
      getCurrentCfi: () => currentCfi,
      performReflow: () => {
        // Each click shifts currentCfi synchronously before the previous goTo resolves.
        currentCfi = `epubcfi(/6/2!/4,/${14 - click}/1:0,/${24 - click}/1:50)`;
      },
      goToAnchor: (anchor) => {
        restoredTargets.push(anchor);
        return new Promise<void>((resolve) => {
          resolvers.push(() => {
            currentCfi = `epubcfi(/6/2!/4,/12/1:${click * 5},/20/1:50)`;
            resolve();
          });
        });
      },
    });
  }

  assert.equal(state.restoring, true);
  assert.deepEqual(restoredTargets, Array(6).fill(originalCfi));

  // Resolve earlier restores out of order; restoring stays true until the last token resolves.
  for (let i = 0; i < 5; i += 1) resolvers[i]();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.restoring, true);

  resolvers[5]();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(state.restoring, false);
  assert.equal(state.hold?.anchor, originalCfi);
});

test("a narrower page shows what was selected, and the wider page comes back as it was", async () => {
  const spread = "epubcfi(/6/2!/4,/12/1:0,/26/1:80)";
  const leftPage = "epubcfi(/6/2!/4,/12/1:0,/18/1:80)";
  const selectionPage = "epubcfi(/6/2!/4,/20/1:0,/26/1:80)";
  const state: ReflowAnchorState = { hold: null, restoring: false, restoreToken: 0 };
  let currentCfi = spread;
  let kept = 0;
  await useFoliateViewMod.runReflowWithAnchorRestore({
    state,
    enabled: true,
    getCurrentCfi: () => currentCfi,
    performReflow: () => { currentCfi = leftPage; },
    goToAnchor: () => assert.fail("the page already starts at the anchor"),
    keepVisible: () => {
      kept += 1;
      assert.equal(useFoliateViewMod.relocatedByLayout("navigation", state), true, "showing it is not reading on");
      currentCfi = selectionPage;
      return Promise.resolve();
    },
  });
  assert.equal(kept, 1);
  assert.equal(state.restoring, false);

  const restored: string[] = [];
  await useFoliateViewMod.runReflowWithAnchorRestore({
    state,
    enabled: true,
    getCurrentCfi: () => currentCfi,
    performReflow: () => {},
    goToAnchor: async (anchor) => { restored.push(anchor); currentCfi = spread; },
    keepVisible: () => undefined,
  });
  assert.deepEqual(restored, [spread]);
});

test("a selection is brought back only after the newest relayout", async () => {
  const state: ReflowAnchorState = { hold: null, restoring: false, restoreToken: 0 };
  let currentCfi = "epubcfi(/6/2!/4,/12/1:0,/26/1:80)";
  const resolvers: Array<() => void> = [];
  let kept = 0;
  const run = (page: number) => useFoliateViewMod.runReflowWithAnchorRestore({
    state,
    enabled: true,
    getCurrentCfi: () => currentCfi,
    performReflow: () => { currentCfi = `epubcfi(/6/2!/4,/${page}/1:0,/26/1:80)`; },
    goToAnchor: () => new Promise<void>((resolve) => { resolvers.push(resolve); }),
    keepVisible: () => { kept += 1; return undefined; },
  });
  const both = [run(10), run(8)];
  resolvers.forEach((resolve) => resolve());
  await Promise.all(both);
  assert.equal(kept, 1);
});

test("only the reader moving counts as progress", () => {
  const { relocatedByLayout } = useFoliateViewMod;
  const idle = { restoring: false };
  assert.equal(relocatedByLayout("anchor", idle), true);
  assert.equal(relocatedByLayout("navigation", { restoring: true }), true);
  assert.equal(relocatedByLayout("navigation", { reflowing: true, restoring: false }), true);
  for (const reason of ["page", "snap", "scroll"]) assert.equal(relocatedByLayout(reason, { restoring: true }), false);
  assert.equal(relocatedByLayout("navigation", idle), false);
  assert.equal(relocatedByLayout(undefined, idle), false);
});

test("[B-P0-2] useFoliateView routes both readerSettings and ResizeObserver reflows through runReflowWithAnchorRestore", () => {
  const source = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts"), "utf8");
  const matches = source.match(/runReflowWithAnchorRestore\(/g) ?? [];
  assert.ok(matches.length >= 3, "expected definition plus both settings and resize callers");
});

// ---------------------------------------------------------------------------
// B-P0-3: Wide <table> and <pre><code> column-safe CSS constraints
// ---------------------------------------------------------------------------

test("[B-P0-3] getReaderCSS constrains wide tables and preformatted code blocks inside their column", () => {
  const css = readerThemeMod.getReaderCSS(baseSettings, 18);

  // <pre> and <pre><code> wrap safely with Safari 15 break-word fallback + anywhere + horizontal scroll guard.
  assert.match(css, /pre\s*\{[^}]*max-width:\s*100%\s*!important/s);
  assert.match(css, /pre\s*\{[^}]*box-sizing:\s*border-box\s*!important/s);
  assert.match(css, /pre\s*\{[^}]*white-space:\s*pre-wrap\s*!important/s);
  assert.match(css, /pre\s*\{[^}]*overflow-wrap:\s*break-word\s*!important/s);
  assert.match(css, /pre\s*\{[^}]*overflow-wrap:\s*anywhere\s*!important/s);
  assert.match(css, /pre\s*\{[^}]*overflow-x:\s*auto\s*!important/s);
  assert.match(css, /pre code\s*\{[^}]*white-space:\s*pre-wrap\s*!important/s);

  // <table> uses display:block + fit-content + max-width:100% + overflow-x:auto so wide tables never pierce adjacent columns.
  assert.match(css, /table\s*\{[^}]*display:\s*block\s*!important/s);
  assert.match(css, /table\s*\{[^}]*width:\s*fit-content/s);
  assert.match(css, /table\s*\{[^}]*max-width:\s*100%\s*!important/s);
  assert.match(css, /table\s*\{[^}]*overflow-x:\s*auto\s*!important/s);
  assert.match(css, /table\s*\{[^}]*box-sizing:\s*border-box\s*!important/s);
  assert.match(css, /td,\s*th\s*\{[^}]*overflow-wrap:\s*break-word/s);
});

// ---------------------------------------------------------------------------
// B-P1-2 & B-P2-4: Paginated image sizing & pure single-image spread centering
// ---------------------------------------------------------------------------

test("[B-P1-2] computePaginatedImageMaxExtent does not double-subtract margin on short landscape screens", () => {
  // Mobile landscape 852x393 (#container height ~180px after #top margin tracks).
  // Previously `180 - 48 * 2 = 84px`; now uses almost the full container height.
  const landscapePure = computePaginatedImageMaxExtent(180);
  assert.ok(landscapePure >= 170 && landscapePure <= 176, `expected ~173px, got ${landscapePure}`);

  const landscapeWithCaption = computePaginatedImageMaxExtent(180, 40);
  assert.ok(landscapeWithCaption >= 130 && landscapeWithCaption <= 140, `expected ~133px, got ${landscapeWithCaption}`);

  // Portrait mobile (~599px) and desktop (~650px) also recover the wasted 96px.
  assert.equal(computePaginatedImageMaxExtent(599), 591);
  assert.equal(computePaginatedImageMaxExtent(650), 642);

  // Non-positive or non-finite inputs stay safely floored at 1px.
  assert.equal(computePaginatedImageMaxExtent(0), 1);
  assert.equal(computePaginatedImageMaxExtent(-20), 1);
  assert.equal(computePaginatedImageMaxExtent(Number.NaN), 1);

  // Confirm the old double-subtraction formulas are gone from paginator.js.
  const paginatorSource = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");
  assert.doesNotMatch(paginatorSource, /height\s*-\s*margin\s*\*\s*2/);
  assert.doesNotMatch(paginatorSource, /width\s*-\s*margin\s*\*\s*2/);
});

test("[B-P2-4] inspectSingleImageDocument detects pure single-image plates and rejects prose/multi-image chapters", () => {
  // 1. Pure single <img> plate
  const pureImgDoc = new FakeDocument();
  const img = pureImgDoc.createElement("img");
  img.naturalWidth = 1200;
  img.naturalHeight = 600;
  pureImgDoc.body.appendChild(img);
  assert.deepEqual(inspectSingleImageDocument(pureImgDoc), { isSingleImage: true, hasCaption: false });
  assert.equal(isPureSingleImageDocument(pureImgDoc), true);

  // 2. Pure SVG-wrapped plate (including SVG internal text and nested <svg>)
  const svgDoc = new FakeDocument();
  const svg = svgDoc.createElement("svg");
  svg.textContent = "Plate 2 Vector Artwork";
  const innerSvg = svgDoc.createElement("svg");
  svg.appendChild(innerSvg);
  svgDoc.body.appendChild(svg);
  assert.deepEqual(inspectSingleImageDocument(svgDoc), { isSingleImage: true, hasCaption: false });

  // 3. Single <figure> with short <figcaption>
  const figureDoc = new FakeDocument();
  const figure = figureDoc.createElement("figure");
  const figImg = figureDoc.createElement("img");
  figImg.naturalWidth = 800;
  figImg.naturalHeight = 1200;
  const caption = figureDoc.createElement("figcaption");
  caption.textContent = "Plate 3: Harbour at Dawn";
  figure.appendChild(figImg);
  figure.appendChild(caption);
  figureDoc.body.appendChild(figure);
  figureDoc.body.textContent = "Plate 3: Harbour at Dawn";
  assert.deepEqual(inspectSingleImageDocument(figureDoc), { isSingleImage: true, hasCaption: true });

  // 4. Prose chapter with an illustration (>140 chars) -> NOT single-image
  const proseDoc = new FakeDocument();
  const proseP = proseDoc.createElement("p");
  proseP.textContent = "A".repeat(200);
  proseDoc.body.appendChild(proseP);
  proseDoc.body.appendChild(proseDoc.createElement("img"));
  proseDoc.body.textContent = proseP.textContent;
  assert.deepEqual(inspectSingleImageDocument(proseDoc), { isSingleImage: false, hasCaption: false });

  // 5. Two images -> NOT single-image
  const twoImgDoc = new FakeDocument();
  twoImgDoc.body.appendChild(twoImgDoc.createElement("img"));
  twoImgDoc.body.appendChild(twoImgDoc.createElement("img"));
  assert.deepEqual(inspectSingleImageDocument(twoImgDoc), { isSingleImage: false, hasCaption: false });

  // 6. Tiny decorative fleuron (32x32) -> NOT single-image
  const fleuronDoc = new FakeDocument();
  const fleuron = fleuronDoc.createElement("img");
  fleuron.naturalWidth = 32;
  fleuron.naturalHeight = 32;
  fleuronDoc.body.appendChild(fleuron);
  assert.deepEqual(inspectSingleImageDocument(fleuronDoc), { isSingleImage: false, hasCaption: false });

  // 7. Table alongside image -> NOT single-image
  const tableDoc = new FakeDocument();
  tableDoc.body.appendChild(tableDoc.createElement("table"));
  tableDoc.body.appendChild(tableDoc.createElement("img"));
  assert.deepEqual(inspectSingleImageDocument(tableDoc), { isSingleImage: false, hasCaption: false });
});

test("[B-P2-4] computeColumnizeWidth spans full spread for pure single-image plates and getReaderCSS centers without collapsing SVGs", () => {
  // Desktop 2-column spread (width=1200, gap=40, columnWidth=560)
  assert.equal(
    computeColumnizeWidth({ width: 1200, gap: 40, columnWidth: 560, singleImage: true, vertical: false }),
    1160,
  );
  assert.equal(
    computeColumnizeWidth({ width: 1200, gap: 40, columnWidth: 560, singleImage: false, vertical: false }),
    560,
  );
  assert.equal(
    computeColumnizeWidth({ width: 1200, gap: 40, columnWidth: 560, singleImage: true, vertical: true }),
    560,
  );

  const css = readerThemeMod.getReaderCSS(baseSettings, 18);
  assert.match(css, /html\[data-lantern-single-image\]\s+body\s*\{[^}]*display:\s*flex\s*!important/s);
  assert.match(css, /html\[data-lantern-single-image\]\s+body\s*\{[^}]*justify-content:\s*center\s*!important/s);
  // Must NOT set align-items: center on body (collapses percentage-width SVGs in WebKit/Chromium).
  const singleImageBodyRule = /html\[data-lantern-single-image\]\s+body\s*\{[^}]*\}/s.exec(css)?.[0] ?? "";
  assert.doesNotMatch(singleImageBodyRule, /align-items:\s*center/);
  assert.match(css, /html\[data-lantern-single-image\]\s+img,\s*html\[data-lantern-single-image\]\s+svg/s);
});
