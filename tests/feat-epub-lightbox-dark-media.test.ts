import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import type { ReaderSettingsState } from "../src/components/ReaderSettings";
import { SectionAidCache } from "../src/pages/reader/section-aids.ts";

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
        b.onResolve(
          {
            filter: /^(?:@tauri-apps\/.*|react-i18next|@floating-ui\/react-dom|.*\/icons(?:\.ts)?)$/,
          },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const arch = () => "aarch64"; export const version = () => "26.1";
            export const platform = () => "macos";
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const ArrowRight = noop;
            export const Minus = noop;
            export const Moon = noop;
            export const Plus = noop;
            export const RotateCcw = noop;
            export const Sun = noop;
            export const X = noop;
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

const darkMediaMod = await loadBundledModule<{
  DARK_MEDIA_ATTR: string;
  DARK_MEDIA_ACTIVE_ATTR: string;
  classifyMediaPixels: (data: Uint8ClampedArray | readonly number[]) => "invert-ink" | "soft-paper" | "photo" | null;
  classifyInlineSvg: (svg: Element) => "invert-ink" | "soft-paper" | "photo";
  sampleImageElement: (img: HTMLImageElement, sampleSize?: number) => "invert-ink" | "soft-paper" | "photo" | null;
  applyDarkMediaGuard: (doc: Document, isDark: boolean) => void;
  isDarkReaderTheme: (theme: string, customTheme?: { color: string; opacity: number }) => boolean;
}>("src/pages/reader/dark-media-guard.ts");

const readerThemeMod = await loadBundledModule<{
  getReaderCSS: (settings: ReaderSettingsState, fontSize?: number) => string;
}>("src/pages/reader/reader-theme.ts");

const lightboxMod = await loadBundledModule<{
  LIGHTBOX_MIN_SCALE: number;
  LIGHTBOX_MAX_SCALE: number;
  LIGHTBOX_DOUBLE_TAP_SCALE: number;
  MIN_LIGHTBOX_MEDIA_PX: number;
  clampLightboxScale: (scale: number) => number;
  computeDoubleTapScale: (scale: number) => number;
  isMeaningfulAltText: (alt: string | null | undefined, src?: string) => boolean;
  extractLightboxCaption: (element: Element, src?: string) => string | undefined;
  resolveLightboxMediaTarget: (target: EventTarget | null) => {
    element: Element;
    src: string;
    alt?: string;
    caption?: string;
    darkMediaKind?: "invert-ink" | "soft-paper" | "photo";
  } | null;
  createMediaDoubleTapTracker: (options?: { maxIntervalMs?: number; maxDistancePx?: number }) => {
    tap: (target: Element, x: number, y: number, now: number) => boolean;
    reset: () => void;
  };
  resolveLightboxImageFilter: (
    isDarkTheme: boolean,
    dimmed: boolean,
    darkMediaKind?: "invert-ink" | "soft-paper" | "photo",
  ) => string | undefined;
}>("src/components/ImageLightbox.tsx");

const footnoteMod = await loadBundledModule<{
  FOOTNOTE_WORD_LOOKUP_EVENT: string;
  buildFootnoteContentHost: (
    doc: Document | null | undefined,
    cssText: string,
    options?: { hidden?: boolean; target?: Element | null; ownerDocument?: Document },
  ) => HTMLElement;
  resolveFootnoteWordAtPoint: (
    shadowRoot: ShadowRoot,
    body: Element,
    clientX: number,
    clientY: number,
  ) => {
    word: string;
    sentence: string;
    rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  } | null;
  attachFootnoteWordLookup: (
    contentHost: HTMLElement,
    onWordLookup?: (detail: {
      word: string;
      sentence: string;
      rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
    }) => void,
  ) => () => void;
}>("src/components/FootnotePopover.tsx");

// ---------------------------------------------------------------------------
// Minimal DOM doubles for DOM-free testing
// ---------------------------------------------------------------------------

class MiniNode {
  nodeType: number;
  nodeValue: string | null;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument | null = null;

  constructor(nodeType: number, value: string | null = null, doc: MiniDocument | null = null) {
    this.nodeType = nodeType;
    this.nodeValue = value;
    this.ownerDocument = doc;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.childNodes = [];
    if (this.nodeType === 3) {
      this.nodeValue = value;
    } else if (value) {
      this.appendChild(new MiniNode(3, value, this.ownerDocument));
    }
  }

  appendChild<T extends MiniNode>(child: T): T {
    child.parentNode = this;
    child.ownerDocument = this.ownerDocument;
    this.childNodes.push(child);
    return child;
  }
}

class MiniElement extends MiniNode {
  localName: string;
  tagName: string;
  attrs = new Map<string, string>();
  rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  listeners = new Map<string, Array<(event: unknown) => void>>();
  shadowRoot: MiniShadowRoot | null = null;
  complete = true;
  naturalWidth = 0;
  naturalHeight = 0;
  src = "";
  currentSrc = "";
  outerHTML = "";

  constructor(tag: string, doc: MiniDocument | null = null) {
    super(1, null, doc);
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }

  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  set className(value: string) {
    this.attrs.set("class", value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  getAttributeNS(_ns: string, name: string): string | null {
    return this.attrs.get(`xlink:${name}`) ?? this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
    if (name === "src") {
      this.src = String(value);
      this.currentSrc = String(value);
    }
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  getBoundingClientRect() {
    return this.rect;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (s === "*") return true;
      if (s.startsWith(".")) {
        return this.className.split(/\s+/).includes(s.slice(1));
      }
      const attrVal = /^\[([a-z0-9_-]+)=["']?([^"'[\]]+)["']?\]$/i.exec(s);
      if (attrVal) return this.attrs.get(attrVal[1]) === attrVal[2];
      const bareAttr = /^\[([a-z0-9_-]+)\]$/i.exec(s);
      if (bareAttr) return this.attrs.has(bareAttr[1]);
      return this.localName === s.toLowerCase();
    });
  }

  closest(selector: string): MiniElement | null {
    let cur: MiniElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (child instanceof MiniElement) {
          if (child.matches(selector)) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((fn) => fn !== listener));
  }

  dispatchEvent(type: string, event: Record<string, unknown>): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) {
      fn(event);
    }
  }
}

class MiniShadowRoot extends MiniElement {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: MiniNode; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => { startContainer: MiniNode; startOffset: number } | null;
  getSelection?: () => { isCollapsed: boolean; toString(): string } | null;

  constructor(doc: MiniDocument) {
    super("#shadow-root", doc);
  }
}

class MiniDocument {
  documentElement: MiniElement;
  body: MiniElement;
  canvasPixelProvider: ((img: MiniElement) => Uint8ClampedArray | "throw") | null = null;
  rangeRect = { left: 100, top: 200, right: 164, bottom: 218, width: 64, height: 18 };
  selection: { isCollapsed: boolean; toString(): string } | null = null;
  caretPositionFromPoint?: (
    x: number,
    y: number,
    options?: { shadowRoots?: unknown[] },
  ) => { offsetNode: MiniNode; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => { startContainer: MiniNode; startOffset: number } | null;

  constructor() {
    this.documentElement = new MiniElement("html", this);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MiniElement {
    if (tag.toLowerCase() === "canvas") {
      const canvas = new MiniElement("canvas", this) as MiniElement & {
        width: number;
        height: number;
        getContext: () => {
          clearRect: () => void;
          drawImage: (img: MiniElement) => void;
          getImageData: () => { data: Uint8ClampedArray };
        };
      };
      let drawn: MiniElement | null = null;
      canvas.width = 24;
      canvas.height = 24;
      canvas.getContext = () => ({
        clearRect: () => {},
        drawImage: (img: MiniElement) => { drawn = img; },
        getImageData: () => {
          const result = drawn && this.canvasPixelProvider ? this.canvasPixelProvider(drawn) : "throw";
          if (result === "throw") throw new Error("SecurityError: tainted canvas");
          return { data: result };
        },
      });
      return canvas;
    }
    return new MiniElement(tag, this);
  }

  createTextNode(text: string): MiniNode {
    return new MiniNode(3, text, this);
  }

  createRange() {
    let startNode: MiniNode | null = null;
    let startOffset = 0;
    let endNode: MiniNode | null = null;
    let endOffset = 0;
    const rect = this.rangeRect;
    return {
      setStart(node: MiniNode, offset: number) {
        startNode = node;
        startOffset = offset;
      },
      setEnd(node: MiniNode, offset: number) {
        endNode = node;
        endOffset = offset;
      },
      getBoundingClientRect() {
        void startNode;
        void startOffset;
        void endNode;
        void endOffset;
        return rect;
      },
    };
  }

  getSelection() {
    return this.selection;
  }

  querySelectorAll(selector: string): MiniElement[] {
    return this.documentElement.querySelectorAll(selector);
  }
}

const baseReaderSettings: ReaderSettingsState = {
  lookupMarkersNeverFade: false,
  chapterEndReviewHint: true,
  bookFinishedHint: true,
  theme: "dark",
  customTheme: { color: "#151518", opacity: 100 },
  background: null,
  font: "literata",
  cjkFont: "system",
  fontSize: 18,
  lineSpacing: "auto",
  charSpacing: 0,
  wordSpacing: 0,
  margins: 6,
  readingMode: "paginated",
  scrollChapterJoin: "gap",
  pageTurnAnimation: "slide",
  pageColumns: 2,
  textJustification: true,
  paragraphSpacing: "publisher",
  paragraphIndent: "publisher",
  showLookupMarkers: true,
  showPassiveVocab: true,
  showAutoPregloss: false,
  showSentenceGloss: false,
  showWeave: false,
  showProgressBar: true,
  showReadingPace: false,
  showChapterProgress: false,
  doubleClickQuickLookup: true,
  tripleClickQuickSelect: true,
  tripleClickScope: "sentence",
  oneHandMode: false,
  skipFrontMatter: true,
} as unknown as ReaderSettingsState;

// ---------------------------------------------------------------------------
// 1. D1 — ImageLightbox media resolution, captions, zoom, double-tap, dark toggle
// ---------------------------------------------------------------------------

test("[D1] resolveLightboxMediaTarget accepts substantive illustrations, rejects <48px icons, and extracts captions", () => {
  const doc = new MiniDocument();

  // Tiny decorative inline bullet (<48px) is rejected
  const bullet = doc.createElement("img");
  bullet.setAttribute("src", "blob:https://app.local/bullet.png");
  bullet.rect = { left: 0, top: 0, right: 20, bottom: 20, width: 20, height: 20 };
  assert.equal(lightboxMod.resolveLightboxMediaTarget(bullet as unknown as EventTarget), null);

  // Thin decorative rule (300x4) is rejected
  const rule = doc.createElement("img");
  rule.setAttribute("src", "blob:https://app.local/divider.png");
  rule.rect = { left: 0, top: 0, right: 300, bottom: 4, width: 300, height: 4 };
  assert.equal(lightboxMod.resolveLightboxMediaTarget(rule as unknown as EventTarget), null);

  // Substantive figure with <figcaption> prefers figcaption over alt
  const figure = doc.createElement("figure");
  const plate = doc.createElement("img");
  plate.setAttribute("src", "blob:https://app.local/fig-3.png");
  plate.setAttribute("alt", "Fallback alt text");
  plate.setAttribute(darkMediaMod.DARK_MEDIA_ATTR, "soft-paper");
  plate.rect = { left: 0, top: 0, right: 420, bottom: 300, width: 420, height: 300 };
  const figcaption = doc.createElement("figcaption");
  figcaption.textContent = "  Figure 3.   Archipelago wind currents in 1894. ";
  figure.appendChild(plate);
  figure.appendChild(figcaption);
  doc.body.appendChild(figure);

  const resolvedPlate = lightboxMod.resolveLightboxMediaTarget(plate as unknown as EventTarget);
  assert.ok(resolvedPlate);
  assert.equal(resolvedPlate.src, "blob:https://app.local/fig-3.png");
  assert.equal(resolvedPlate.caption, "Figure 3. Archipelago wind currents in 1894.");
  assert.equal(resolvedPlate.darkMediaKind, "soft-paper");

  // Substantive standalone img with meaningful alt uses alt; filename-like alt is suppressed
  const diagram = doc.createElement("img");
  diagram.setAttribute("src", "blob:https://app.local/ch2/plate04.png");
  diagram.setAttribute("alt", "Cross-section of the turbine chamber");
  diagram.rect = { left: 0, top: 0, right: 240, bottom: 160, width: 240, height: 160 };
  assert.equal(
    lightboxMod.resolveLightboxMediaTarget(diagram as unknown as EventTarget)?.caption,
    "Cross-section of the turbine chamber",
  );

  const rawFileAlt = doc.createElement("img");
  rawFileAlt.setAttribute("src", "blob:https://app.local/ch2/plate04.png");
  rawFileAlt.setAttribute("alt", "plate04.png");
  rawFileAlt.rect = { left: 0, top: 0, right: 240, bottom: 160, width: 240, height: 160 };
  assert.equal(
    lightboxMod.resolveLightboxMediaTarget(rawFileAlt as unknown as EventTarget)?.caption,
    undefined,
  );
  assert.equal(lightboxMod.isMeaningfulAltText("plate04", "blob:https://app.local/ch2/plate04.png"), false);
  assert.equal(lightboxMod.isMeaningfulAltText("IMG_0042"), false);

  // SVG <image> cover wrapper extracts href directly and ignores SVG <text>
  const svg = doc.createElement("svg");
  svg.rect = { left: 0, top: 0, right: 500, bottom: 700, width: 500, height: 700 };
  const svgImg = doc.createElement("image");
  svgImg.setAttribute("xlink:href", "blob:https://app.local/cover.jpg");
  svg.appendChild(svgImg);
  const svgText = doc.createElement("text");
  svgText.textContent = "Diagram label";
  svg.appendChild(svgText);

  const resolvedSvgImage = lightboxMod.resolveLightboxMediaTarget(svgImg as unknown as EventTarget);
  assert.equal(resolvedSvgImage?.src, "blob:https://app.local/cover.jpg");
  assert.equal(lightboxMod.resolveLightboxMediaTarget(svgText as unknown as EventTarget), null);

  // Pure inline vector <svg> serializes to data:image/svg+xml
  const vectorSvg = doc.createElement("svg");
  vectorSvg.rect = { left: 0, top: 0, right: 180, bottom: 90, width: 180, height: 90 };
  vectorSvg.outerHTML = '<svg viewBox="0 0 180 90"><path d="M0 0 L180 90"/></svg>';
  const resolvedVector = lightboxMod.resolveLightboxMediaTarget(vectorSvg as unknown as EventTarget);
  assert.ok(resolvedVector?.src.startsWith("data:image/svg+xml;charset=utf-8,"));
});

test("[D1] zoom math, double-tap tracker (280ms & 24px), and dark-theme Original/Dimmed filter toggle", () => {
  assert.equal(lightboxMod.clampLightboxScale(0.2), 1);
  assert.equal(lightboxMod.clampLightboxScale(2.5), 2.5);
  assert.equal(lightboxMod.clampLightboxScale(9), 5);
  assert.equal(lightboxMod.computeDoubleTapScale(1), 2.5);
  assert.equal(lightboxMod.computeDoubleTapScale(2.5), 1);

  // Dark-theme filter resolution: Dimmed applies comfort filter, Original removes filter
  assert.equal(lightboxMod.resolveLightboxImageFilter(true, true, "photo"), "brightness(0.92)");
  assert.equal(lightboxMod.resolveLightboxImageFilter(true, true, "invert-ink"), "invert(0.92) hue-rotate(180deg)");
  assert.equal(lightboxMod.resolveLightboxImageFilter(true, true, "soft-paper"), "brightness(0.88) contrast(1.04)");
  assert.equal(lightboxMod.resolveLightboxImageFilter(true, false, "photo"), undefined);
  assert.equal(lightboxMod.resolveLightboxImageFilter(true, false, "invert-ink"), undefined);
  assert.equal(lightboxMod.resolveLightboxImageFilter(false, true, "photo"), undefined);

  // Double-tap tracker boundaries
  const tracker = lightboxMod.createMediaDoubleTapTracker();
  const doc = new MiniDocument();
  const imgA = doc.createElement("img") as unknown as Element;
  const imgB = doc.createElement("img") as unknown as Element;

  assert.equal(tracker.tap(imgA, 100, 100, 1000), false);
  assert.equal(tracker.tap(imgA, 110, 110, 1240), true, "within 280ms and ~14px triggers double-tap");
  assert.equal(tracker.tap(imgA, 110, 110, 1300), false, "resets after triggering");
  assert.equal(tracker.tap(imgA, 110, 110, 1650), false, ">280ms does not trigger");
  assert.equal(tracker.tap(imgA, 150, 110, 1750), false, ">24px does not trigger");
  assert.equal(tracker.tap(imgB, 150, 110, 1800), false, "different element does not trigger");

  // Verify layer-stack integration and zero Reader.tsx coupling
  const lightboxSrc = readFileSync(path.join(REPO_ROOT, "src/components/ImageLightbox.tsx"), "utf8");
  const interactionsSrc = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useReaderInteractions.ts"), "utf8");
  assert.match(lightboxSrc, /pushKeyLayer\(\{\s*onEscape:/);
  assert.match(lightboxSrc, /createRoot\(/);
  assert.match(interactionsSrc, /openImageLightbox\(/);
  assert.match(interactionsSrc, /resolveLightboxMediaTarget\(/);
});

// ---------------------------------------------------------------------------
// 2. S6-dark-media — Transparent formula & monochrome diagram classifier + CSS
// ---------------------------------------------------------------------------

function makePixels(entries: Array<[number, number, number, number, number]>): Uint8ClampedArray {
  const total = entries.reduce((sum, [, , , , count]) => sum + count, 0);
  const out = new Uint8ClampedArray(total * 4);
  let cursor = 0;
  for (const [r, g, b, a, count] of entries) {
    for (let i = 0; i < count; i += 1) {
      out[cursor] = r;
      out[cursor + 1] = g;
      out[cursor + 2] = b;
      out[cursor + 3] = a;
      cursor += 4;
    }
  }
  return out;
}

test("[S6-dark-media] classifyMediaPixels separates transparent dark-ink formulas, white-bg diagrams, and color photos", () => {
  // Transparent PNG math formula: 80% transparent, 20% crisp black & anti-aliased dark-ink strokes
  const transparentFormula = makePixels([
    [0, 0, 0, 0, 460],
    [12, 12, 12, 255, 76],
    [24, 24, 24, 140, 40],
  ]);
  assert.equal(darkMediaMod.classifyMediaPixels(transparentFormula), "invert-ink");

  // Opaque white-background monochrome technical diagram: 75% white, 25% dark gray/black lines
  const whiteBgDiagram = makePixels([
    [255, 255, 255, 255, 432],
    [20, 20, 20, 255, 144],
  ]);
  assert.equal(darkMediaMod.classifyMediaPixels(whiteBgDiagram), "soft-paper");

  // Full-color photograph (saturated landscape)
  const colorPhoto = makePixels([
    [34, 118, 210, 255, 240],
    [48, 145, 72, 255, 200],
    [215, 132, 62, 255, 136],
  ]);
  assert.equal(darkMediaMod.classifyMediaPixels(colorPhoto), "photo");

  // Bright snowy color photo (65% snow, 35% saturated sky/jacket) stays "photo"
  const snowyColorPhoto = makePixels([
    [248, 248, 250, 255, 370],
    [28, 120, 230, 255, 130],
    [220, 50, 45, 255, 76],
  ]);
  assert.equal(darkMediaMod.classifyMediaPixels(snowyColorPhoto), "photo");

  // Completely blank transparent image returns null
  const emptyTransparent = makePixels([[0, 0, 0, 0, 64]]);
  assert.equal(darkMediaMod.classifyMediaPixels(emptyTransparent), null);
});

test("[S6-dark-media] classifyInlineSvg handles MathJax black paths, white-bg diagrams, currentColor icons, and cover wrappers", () => {
  const doc = new MiniDocument();

  // Bare black-ink equation SVG (default SVG fill is black)
  const bareFormula = doc.createElement("svg");
  bareFormula.appendChild(doc.createElement("path"));
  assert.equal(darkMediaMod.classifyInlineSvg(bareFormula as unknown as Element), "invert-ink");

  // Explicit dark fill formula SVG
  const darkFormula = doc.createElement("svg");
  const p = doc.createElement("path");
  p.setAttribute("fill", "#111111");
  darkFormula.appendChild(p);
  assert.equal(darkMediaMod.classifyInlineSvg(darkFormula as unknown as Element), "invert-ink");

  // Cover wrapper <svg><image/></svg> stays "photo"
  const coverSvg = doc.createElement("svg");
  coverSvg.appendChild(doc.createElement("image"));
  assert.equal(darkMediaMod.classifyInlineSvg(coverSvg as unknown as Element), "photo");

  // currentColor SVG already adapts via CSS color -> "photo"
  const currentColorSvg = doc.createElement("svg");
  currentColorSvg.setAttribute("fill", "currentColor");
  currentColorSvg.appendChild(doc.createElement("path"));
  assert.equal(darkMediaMod.classifyInlineSvg(currentColorSvg as unknown as Element), "photo");

  // White-background monochrome SVG diagram -> "soft-paper"
  const whiteDiagramSvg = doc.createElement("svg");
  const bg = doc.createElement("rect");
  bg.setAttribute("fill", "#ffffff");
  const line = doc.createElement("line");
  line.setAttribute("stroke", "#000000");
  whiteDiagramSvg.appendChild(bg);
  whiteDiagramSvg.appendChild(line);
  assert.equal(darkMediaMod.classifyInlineSvg(whiteDiagramSvg as unknown as Element), "soft-paper");
});

test("[S6-dark-media] applyDarkMediaGuard stamps/clears attributes safely, survives CORS taint, and pairs with getReaderCSS", () => {
  const doc = new MiniDocument();
  const formulaImg = doc.createElement("img");
  formulaImg.naturalWidth = 200;
  formulaImg.naturalHeight = 60;
  const taintedImg = doc.createElement("img");
  taintedImg.naturalWidth = 300;
  taintedImg.naturalHeight = 200;
  const svg = doc.createElement("svg");
  svg.appendChild(doc.createElement("path"));
  doc.body.appendChild(formulaImg);
  doc.body.appendChild(taintedImg);
  doc.body.appendChild(svg);

  doc.canvasPixelProvider = (img) => {
    if (img === formulaImg) {
      return makePixels([
        [0, 0, 0, 0, 500],
        [10, 10, 10, 255, 76],
      ]);
    }
    return "throw";
  };

  darkMediaMod.applyDarkMediaGuard(doc as unknown as Document, true);
  assert.equal(doc.documentElement.getAttribute(darkMediaMod.DARK_MEDIA_ACTIVE_ATTR), "1");
  assert.equal(formulaImg.getAttribute(darkMediaMod.DARK_MEDIA_ATTR), "invert-ink");
  assert.equal(taintedImg.getAttribute(darkMediaMod.DARK_MEDIA_ATTR), "photo");
  assert.equal(svg.getAttribute(darkMediaMod.DARK_MEDIA_ATTR), "invert-ink");

  // Switching back to a light theme clears every dark-media attribute
  darkMediaMod.applyDarkMediaGuard(doc as unknown as Document, false);
  assert.equal(doc.documentElement.hasAttribute(darkMediaMod.DARK_MEDIA_ACTIVE_ATTR), false);
  assert.equal(formulaImg.hasAttribute(darkMediaMod.DARK_MEDIA_ATTR), false);
  assert.equal(taintedImg.hasAttribute(darkMediaMod.DARK_MEDIA_ATTR), false);
  assert.equal(svg.hasAttribute(darkMediaMod.DARK_MEDIA_ATTR), false);

  // Dark reader CSS contains rules for all three media categories; light CSS omits them
  const darkCss = readerThemeMod.getReaderCSS({ ...baseReaderSettings, theme: "dark" }, 18);
  assert.match(darkCss, /data-lantern-dark-media="invert-ink"[\s\S]*invert\(0\.92\)\s+hue-rotate\(180deg\)/);
  assert.match(darkCss, /data-lantern-dark-media="soft-paper"[\s\S]*brightness\(0\.88\)\s+contrast\(1\.04\)/);
  assert.match(darkCss, /filter:\s*brightness\(0\.92\)/);

  const paperCss = readerThemeMod.getReaderCSS({ ...baseReaderSettings, theme: "paper" }, 18);
  assert.doesNotMatch(paperCss, /data-lantern-dark-media="invert-ink"/);
});

// ---------------------------------------------------------------------------
// 3. I5-footnote-word-tap — Tap plain word in FootnotePopover Shadow DOM
// ---------------------------------------------------------------------------

test("[I5-footnote-word-tap] clicking a plain word in FootnotePopover Shadow DOM resolves word+sentence+rect and dispatches event", () => {
  const doc = new MiniDocument();
  doc.rangeRect = { left: 142, top: 210, right: 204, bottom: 228, width: 62, height: 18 };

  const host = doc.createElement("div");
  const shadow = new MiniShadowRoot(doc);
  host.shadowRoot = shadow;

  const body = doc.createElement("div");
  body.className = "lantern-footnote-body";
  body.setAttribute("lang", "en");

  const para = doc.createElement("p");
  const text1 = doc.createTextNode("See the earlier ");
  const em = doc.createElement("em");
  const text2 = doc.createTextNode("cartographic");
  const text3 = doc.createTextNode(" ledger of 1842. Another note follows. ");
  const link = doc.createElement("a");
  link.setAttribute("href", "#ref1");
  const linkText = doc.createTextNode("Return");
  link.appendChild(linkText);

  em.appendChild(text2);
  para.appendChild(text1);
  para.appendChild(em);
  para.appendChild(text3);
  para.appendChild(link);
  body.appendChild(para);
  shadow.appendChild(body);

  // Wire caretPositionFromPoint pointing into "cartographic"
  shadow.caretPositionFromPoint = () => ({ offsetNode: text2, offset: 4 });

  // Capture both CustomEvent on window and onWordLookup callback
  const dispatched: Array<{ type: string; detail: unknown }> = [];
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    dispatchEvent(ev: CustomEvent) {
      dispatched.push({ type: ev.type, detail: ev.detail });
      return true;
    },
  };

  try {
    const callbackDetails: unknown[] = [];
    const detach = footnoteMod.attachFootnoteWordLookup(
      host as unknown as HTMLElement,
      (detail) => callbackDetails.push(detail),
    );

    // 1. Plain word click dispatches event & invokes callback
    body.dispatchEvent("click", {
      button: 0,
      clientX: 160,
      clientY: 218,
      target: em,
      defaultPrevented: false,
    });
    assert.equal(callbackDetails.length, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].type, footnoteMod.FOOTNOTE_WORD_LOOKUP_EVENT);
    assert.deepEqual(dispatched[0].detail, {
      word: "cartographic",
      sentence: "See the earlier cartographic ledger of 1842.",
      rect: { left: 142, top: 210, right: 204, bottom: 228, width: 62, height: 18 },
    });

    // 2. Clicking an <a> link does NOT trigger word lookup
    body.dispatchEvent("click", {
      button: 0,
      clientX: 250,
      clientY: 218,
      target: link,
      defaultPrevented: false,
    });
    assert.equal(callbackDetails.length, 1);
    assert.equal(dispatched.length, 1);

    // 3. Active multi-word selection suppresses word lookup
    shadow.getSelection = () => ({ isCollapsed: false, toString: () => "earlier cartographic ledger" });
    body.dispatchEvent("click", {
      button: 0,
      clientX: 160,
      clientY: 218,
      target: em,
      defaultPrevented: false,
    });
    assert.equal(callbackDetails.length, 1);
    assert.equal(dispatched.length, 1);

    // The same words where only getComposedRanges sees them (WebKit)
    shadow.getSelection = undefined;
    const ends = { collapsed: false, startContainer: text3, startOffset: 0, endContainer: text3, endOffset: 3 };
    Object.assign(shadow, { contains: () => true });
    Object.assign(doc, {
      getSelection: () => ({ isCollapsed: true, toString: () => "", getComposedRanges: () => [ends] }),
      createRange: () => ({ setStart() {}, setEnd() {}, toString: () => "earlier cartographic ledger" }),
    });
    body.dispatchEvent("click", { button: 0, clientX: 160, clientY: 218, target: em, defaultPrevented: false });
    assert.equal(callbackDetails.length, 1);
    assert.equal(dispatched.length, 1);
    Object.assign(doc, { getSelection: undefined });

    // 4. Fallback to document.caretRangeFromPoint when shadowRoot lacks caretPositionFromPoint
    shadow.getSelection = () => ({ isCollapsed: true, toString: () => "" });
    shadow.caretPositionFromPoint = undefined;
    doc.caretRangeFromPoint = () => ({ startContainer: text3, startOffset: 3 });
    body.dispatchEvent("click", {
      button: 0,
      clientX: 215,
      clientY: 218,
      target: para,
      defaultPrevented: false,
    });
    assert.equal(callbackDetails.length, 2);
    assert.equal((dispatched[1].detail as { word: string }).word, "ledger");

    detach();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

// ---------------------------------------------------------------------------
// 4. S9-lookahead — Sliding 2-chapter prefetch in SectionAidCache
// ---------------------------------------------------------------------------

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((yes) => setImmediate(yes));

function makeAidBackend() {
  const calls: string[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<Array<{ quote: string }>>>>();
  const make = (name: string) => (index: number) => {
    const key = `${name}:${index}`;
    calls.push(key);
    const d = deferred<Array<{ quote: string }>>();
    pending.set(key, d);
    return d.promise;
  };
  return {
    calls,
    commands: { read: make("read"), fill: make("fill") },
    async give(key: string, items: Array<{ quote: string }>) {
      const d = pending.get(key);
      assert.ok(d, `missing pending ${key}`);
      pending.delete(key);
      d.resolve(items);
      await settle();
    },
  };
}

test("[S9-lookahead] SectionAidCache prefetches index+1 and index+2 sequentially and slides forward on turn", async () => {
  const cache = new SectionAidCache<{ quote: string }>();
  const api = makeAidBackend();

  cache.request(2, api.commands, () => {}, { totalSections: 6 });
  await api.give("read:2", [{ quote: "ch2" }]);
  await api.give("fill:2", [{ quote: "ch2" }]);
  // Starts index+1 first (sequential, not parallel burst)
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3"]);

  // Completing index+1 advances gently to index+2
  await api.give("fill:3", [{ quote: "ch3" }]);
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3", "fill:4"]);
  assert.deepEqual(cache.get(3), [{ quote: "ch3" }]);

  // Completing index+2 stops at the 2-chapter lookahead boundary
  await api.give("fill:4", [{ quote: "ch4" }]);
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3", "fill:4"]);
  assert.deepEqual(cache.get(4), [{ quote: "ch4" }]);

  // Turning to chapter 3 uses cached 3, skips cached 4, and prefetches 5 (stops before out-of-range 6)
  cache.request(3, api.commands, () => {}, { totalSections: 6 });
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3", "fill:4", "fill:5"]);
  await api.give("fill:5", [{ quote: "ch5" }]);
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3", "fill:4", "fill:5"]);

  // Turning to chapter 4 at end of book skips out-of-range index 6 cleanly
  cache.request(4, api.commands, () => {}, { totalSections: 6 });
  assert.deepEqual(api.calls, ["read:2", "fill:2", "fill:3", "fill:4", "fill:5"]);
});

test("[S9-lookahead] SectionAidCache yields older prefetch chain cleanly when reader jumps away", async () => {
  const cache = new SectionAidCache<{ quote: string }>();
  const api = makeAidBackend();

  cache.request(1, api.commands, () => {}, { totalSections: 30 });
  await api.give("read:1", [{ quote: "ch1" }]);
  await api.give("fill:1", [{ quote: "ch1" }]);
  assert.deepEqual(api.calls, ["read:1", "fill:1", "fill:2"]);

  // Reader jumps far away to chapter 20 while fill:2 is still in flight
  cache.request(20, api.commands, () => {}, { totalSections: 30 });
  // When fill:2 resolves, it stores ch2 but MUST NOT continue prefetching ch3
  await api.give("fill:2", [{ quote: "ch2" }]);
  assert.deepEqual(cache.get(2), [{ quote: "ch2" }]);
  assert.equal(api.calls.includes("fill:3"), false, "abandoned lookahead chain must yield on jump");

  // Meanwhile chapter 20 runs its own 2-chapter lookahead (21 -> 22)
  await api.give("read:20", [{ quote: "ch20" }]);
  await api.give("fill:20", [{ quote: "ch20" }]);
  assert.deepEqual(api.calls.slice(-1), ["fill:21"]);
  await api.give("fill:21", [{ quote: "ch21" }]);
  assert.deepEqual(api.calls.slice(-1), ["fill:22"]);
  await api.give("fill:22", [{ quote: "ch22" }]);
  assert.deepEqual(cache.get(22), [{ quote: "ch22" }]);
});

test("words selected in a footnote are read through either WebKit form of getComposedRanges", async () => {
  const { selectedRangeInShadow } = await loadBundledModule<{ selectedRangeInShadow(root: ShadowRoot): unknown }>("src/components/FootnotePopover.tsx");
  const text = {};
  const root = { contains: (node: unknown) => node === text } as unknown as ShadowRoot;
  const picked = { collapsed: false, startContainer: text, startOffset: 2, endContainer: text, endOffset: 9 };
  const forms = [
    (arg: unknown) => (arg as { shadowRoots?: unknown[] }).shadowRoots?.[0] === root ? [picked] : [],
    (arg: unknown) => { if (arg !== root) throw new TypeError("not a ShadowRoot"); return [picked]; },
  ];
  const before = globalThis.document;
  try {
    for (const getComposedRanges of forms) {
      const ends: unknown[] = [];
      globalThis.document = {
        getSelection: () => ({ getComposedRanges }),
        createRange: () => ({ setStart: (...at: unknown[]) => ends.push(at), setEnd: (...at: unknown[]) => ends.push(at) }),
      } as unknown as Document;
      assert.ok(selectedRangeInShadow(root));
      assert.deepEqual(ends, [[text, 2], [text, 9]]);
    }
  } finally {
    globalThis.document = before;
  }
});
