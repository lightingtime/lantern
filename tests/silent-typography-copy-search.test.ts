import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import type { ReaderSettingsState } from "../src/components/ReaderSettings";
import type { FoliateSearchYield, FoliateView } from "../src/pages/reader/foliate-types";
import type { SearchChapterGroup } from "../src/pages/reader/book-search";
import {
  TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS,
  hasLeadingFullwidthIndent,
  inferDocumentLanguage,
  markTypographyIndentExceptions,
  stampPublisherTypography,
} from "../src/pages/reader/reader-typography.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";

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
            filter: /^(?:@tauri-apps\/.*|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts|.*\/hooks\/useBookmarks|.*\/hooks\/useDictionary|.*\/utils\/logIgnoredError|.*\/ui\/ProgressBar)$/,
          },
          (args) => ({ path: args.path, namespace: "stub" }),
        );
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const initReactI18next = { type: "3rdParty", init() {} };
            export const useHighlights = () => ({ highlights: [] });
            export const useDictionary = () => ({ words: [] });
            export const logIgnoredError = () => {};
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const arch = () => "aarch64"; export const version = () => "26.1";
            export const platform = () => "macos";
            export const getCurrentWebviewWindow = () => ({ label: "main" });
            export const getCurrentWebview = () => ({ setZoom: async () => {} });
            export const Search = noop;
            export const SearchX = noop;
            export const ChevronDown = noop;
            export const ChevronUp = noop;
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
}>("src/pages/reader/reader-theme.ts");

const bookSearchPanelMod = await loadBundledModule<{
  startCancellableBookSearch: (
    iterator: AsyncIterator<FoliateSearchYield>,
    callbacks: {
      onProgress: (progress: number) => void;
      onGroup: (group: SearchChapterGroup) => void;
      onDone: () => void;
      onError: (error: unknown) => void;
    },
  ) => () => void;
}>("src/components/BookSearchPanel.tsx");

const interactionsMod = await loadBundledModule<{
  extractCleanCopyText: (range: Range) => { text: string; modified: boolean };
}>("src/pages/reader/useReaderInteractions.ts");

const continuousSourceMod = await loadBundledModule<{
  createFoliateContinuousSource: (
    viewRef: { current: FoliateView | null },
    currentCfiRef: { current: string | null },
  ) => {
    first(fromBeginning?: boolean): Promise<{ id: string; text: string; language?: string } | null>;
    next(after: { id: string; text: string }): Promise<{ id: string; text: string; language?: string } | null>;
  };
  isTtsExcludedElement: (element: Element) => boolean;
  cleanTtsSentenceText: (text: string) => string;
}>("src/pages/reader/foliate-continuous-source.ts");

const baseSettings: ReaderSettingsState = {
  lookupMarkersNeverFade: false,
  chapterEndReviewHint: true,
  bookFinishedHint: true,
  theme: "paper",
  customTheme: { color: "#DDE8D8", opacity: 70 },
  background: null,
  font: "palatino",
  cjkFont: "system",
  fontSize: 18,
  narrowFontShrink: true,
  readingMode: "paginated",
  pageColumns: 1,
  pageTurnAnimation: "slide",
  scrollChapterJoin: "continuous",
  showChapterProgress: true,
  showBookProgress: false,
  showPageNumbers: false,
  previousPageBinding: "key:ArrowLeft",
  nextPageBinding: "key:ArrowRight",
  lineSpacing: 1.6,
  charSpacing: 0,
  wordSpacing: 0,
  textJustification: false,
  paragraphSpacing: "original",
  firstLineIndent: false,
  margins: 8,
  showLookupMarkers: true,
  showNewVocabMarkers: true,
  showLearningMarkers: true,
};

// ---------------------------------------------------------------------------
// S6-1: reader-theme.ts text-wrap: pretty scoping + progressive typography CSS
// ---------------------------------------------------------------------------

test("[S6-1] getReaderCSS enables text-wrap: pretty only with justification and injects autospace + hanging-punctuation", () => {
  const raggedCss = readerThemeMod.getReaderCSS({ ...baseSettings, textJustification: false }, 18);
  const justifiedCss = readerThemeMod.getReaderCSS({ ...baseSettings, textJustification: true }, 18);

  const raggedBody = /body\s*\{[^}]*\}/s.exec(raggedCss)?.[0] ?? "";
  const justifiedBody = /body\s*\{[^}]*\}/s.exec(justifiedCss)?.[0] ?? "";

  assert.match(raggedBody, /text-wrap:\s*wrap;/);
  assert.doesNotMatch(raggedCss, /text-wrap:\s*pretty/);
  assert.match(justifiedBody, /text-wrap:\s*pretty;/);

  // Progressive typography enhancements on body, disabled on monospace code.
  assert.match(raggedBody, /text-autospace:\s*normal;/);
  assert.match(raggedBody, /hanging-punctuation:\s*allow-end;/);
  assert.match(justifiedBody, /text-autospace:\s*normal;/);
  assert.match(justifiedBody, /hanging-punctuation:\s*allow-end;/);
  assert.match(raggedCss, /pre,\s*code,\s*kbd,\s*samp,\s*tt\s*\{[^}]*text-autospace:\s*no-autospace;/s);
  assert.match(raggedCss, /pre,\s*code,\s*kbd,\s*samp,\s*tt\s*\{[^}]*hanging-punctuation:\s*none;/s);

  // PR #456 table / pre / single-image rules remain intact.
  assert.match(raggedCss, /table\s*\{[^}]*display:\s*block\s*!important/s);
  assert.match(raggedCss, /pre\s*\{[^}]*white-space:\s*pre-wrap\s*!important/s);
  assert.match(raggedCss, /html\[data-lantern-single-image\]\s+body\s*\{/s);
});

// ---------------------------------------------------------------------------
// S6-2: Missing <html lang> auto-tagging & full-width double-indent guard
// ---------------------------------------------------------------------------

test("[S6-2] inferDocumentLanguage classifies zh, ja, ko, en and abstains on empty/other scripts", () => {
  assert.equal(inferDocumentLanguage("从前有座山，山里有座庙，庙里有个老和尚。"), "zh");
  assert.equal(inferDocumentLanguage("在阅读器引擎中，使用 AsyncGenerator 管理搜索任务。"), "zh");
  assert.equal(inferDocumentLanguage("中文书里偶尔引用了一个「の」字，其余全部都是汉字正文。"), "zh");
  assert.equal(inferDocumentLanguage("吾輩は猫である。名前はまだ無い。"), "ja");
  assert.equal(inferDocumentLanguage("東京大学教授が発表した論文である。"), "ja");
  assert.equal(inferDocumentLanguage("はながさいた。"), "ja");
  assert.equal(inferDocumentLanguage("동해물과 백두산이 마르고 닳도록"), "ko");
  assert.equal(inferDocumentLanguage("It was the best of times, it was the worst of times."), "en");
  assert.equal(inferDocumentLanguage("   12345  —  "), null);
  assert.equal(inferDocumentLanguage("Привет мир, это русский текст для проверки."), null);
});

test("[S6-2] hasLeadingFullwidthIndent detects two or more leading ideographic spaces", () => {
  assert.equal(hasLeadingFullwidthIndent("\u3000\u3000正文第一行。"), true);
  assert.equal(hasLeadingFullwidthIndent("\u3000\u3000\u3000三格缩进。"), true);
  assert.equal(hasLeadingFullwidthIndent("\n  \u3000\u3000换行后的全角缩进。"), true);
  assert.equal(hasLeadingFullwidthIndent("\u3000仅一格全角空格。"), false);
  assert.equal(hasLeadingFullwidthIndent("  普通英文缩进。"), false);
  assert.equal(hasLeadingFullwidthIndent("中间有\u3000\u3000空格。"), false);
  assert.equal(hasLeadingFullwidthIndent(""), false);
  assert.equal(hasLeadingFullwidthIndent(null), false);
});

test("[S6-2] stampPublisherTypography backfills missing html lang in Pass 2 and marks \\u3000\\u3000 paragraphs no-indent", () => {
  const log: Array<"read" | "write"> = [];
  const makeParagraph = (textContent: string) => {
    const classes = new Set<string>();
    const properties = new Map<string, string>();
    return {
      localName: "p",
      tagName: "P",
      textContent,
      classes,
      previousElementSibling: null as unknown,
      classList: {
        toggle(name: string, force: boolean) {
          log.push("write");
          if (force) classes.add(name);
          else classes.delete(name);
        },
        add(name: string) {
          log.push("write");
          classes.add(name);
        },
      },
      style: {
        setProperty(name: string, value: string) {
          log.push("write");
          properties.set(name, value);
        },
        removeProperty(name: string) {
          log.push("write");
          properties.delete(name);
        },
      },
      querySelector: () => null,
    };
  };

  const p1 = makeParagraph("第一章 缘起");
  const p2 = makeParagraph("\u3000\u3000从前有座山，山里有座庙，庙里有个老和尚在讲故事。");
  const p3 = makeParagraph("没有全角空格缩进的普通中文段落。");
  p2.previousElementSibling = p1;
  p3.previousElementSibling = p2;
  const paragraphs = [p1, p2, p3];

  let rootLang = "";
  const doc = {
    documentElement: {
      get lang() {
        return rootLang;
      },
      set lang(value: string) {
        log.push("write");
        rootLang = value;
      },
      getAttribute: () => null,
    },
    body: { textContent: paragraphs.map((p) => p.textContent).join("\n") },
    head: { querySelectorAll: () => [] as unknown[] },
    defaultView: {
      getComputedStyle: () => {
        log.push("read");
        return { textAlign: "start", textIndent: "0px", fontSize: "16px", cssFloat: "none", lineHeight: "normal" };
      },
    },
    querySelectorAll: (selector: string) => (selector.includes("blockquote *") ? [] : paragraphs),
  } as unknown as Document;

  stampPublisherTypography(doc);
  assert.equal(rootLang, "zh");
  assert.ok(p2.classes.has(TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS));
  assert.ok(!p3.classes.has(TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS));
  assert.ok(
    log.lastIndexOf("read") < log.indexOf("write"),
    `reads and writes interleaved: ${log.join(",")}`,
  );

  // Also verify markTypographyIndentExceptions independently marks \u3000\u3000 paragraphs.
  p2.classes.clear();
  p3.classes.clear();
  markTypographyIndentExceptions(doc);
  assert.ok(p1.classes.has(TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS), "opening paragraph");
  assert.ok(p2.classes.has(TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS), "fullwidth-space indented paragraph");
  assert.ok(!p3.classes.has(TYPOGRAPHY_NO_INDENT_PARAGRAPH_CLASS), "regular paragraph");

  // Existing explicit lang is never overwritten; xml:lang is honoured when lang is empty.
  let presetLang = "fr";
  const presetDoc = {
    ...doc,
    documentElement: {
      get lang() { return presetLang; },
      set lang(v: string) { presetLang = v; },
      getAttribute: () => null,
    },
  } as unknown as Document;
  stampPublisherTypography(presetDoc);
  assert.equal(presetLang, "fr");

  let xmlFallbackLang = "";
  const xmlLangDoc = {
    ...doc,
    documentElement: {
      get lang() { return xmlFallbackLang; },
      set lang(v: string) { xmlFallbackLang = v; },
      getAttribute: (name: string) => (name === "xml:lang" ? "ja" : null),
    },
  } as unknown as Document;
  stampPublisherTypography(xmlLangDoc);
  assert.equal(xmlFallbackLang, "ja");
});

// ---------------------------------------------------------------------------
// S8-1: BookSearchPanel cancels active async generator via iterator.return()
// ---------------------------------------------------------------------------

test("[S8-1] startCancellableBookSearch immediately aborts abandoned async generator with return()", async () => {
  let chaptersScanned = 0;
  let generatorFinallyRan = false;
  let releaseChapter2!: () => void;

  async function* fakeBookSearch(): AsyncGenerator<FoliateSearchYield> {
    try {
      chaptersScanned += 1;
      yield { progress: 0.1 };
      yield { label: "Ch 1", subitems: [{ cfi: "cfi-1", excerpt: { pre: "", match: "a", post: "" } }] };

      // Stall on chapter 2 while user types a new word or closes the panel.
      await new Promise<void>((resolve) => { releaseChapter2 = resolve; });
      chaptersScanned += 1;
      yield { progress: 0.2 };

      // Must never reach chapter 3+ after cancellation.
      for (let i = 3; i <= 10; i += 1) {
        chaptersScanned += 1;
        yield { progress: i / 10 };
      }
      yield "done";
    } finally {
      generatorFinallyRan = true;
    }
  }

  const iterator = fakeBookSearch();
  let returnCalls = 0;
  const origReturn = iterator.return.bind(iterator);
  iterator.return = ((...args: Parameters<typeof origReturn>) => {
    returnCalls += 1;
    return origReturn(...args);
  }) as typeof iterator.return;

  const progressEvents: number[] = [];
  const groups: SearchChapterGroup[] = [];
  let doneCount = 0;
  let errorCount = 0;

  const cancel = bookSearchPanelMod.startCancellableBookSearch(iterator, {
    onProgress: (p) => progressEvents.push(p),
    onGroup: (g) => groups.push(g),
    onDone: () => { doneCount += 1; },
    onError: () => { errorCount += 1; },
  });

  // Wait for chapter 1 yields and stall on chapter 2.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(progressEvents, [0.1]);
  assert.equal(groups.length, 1);
  assert.equal(chaptersScanned, 1);

  // Cancel (simulates typing a new query, closing panel, or unmount).
  cancel();
  cancel(); // idempotent
  releaseChapter2();
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(returnCalls, 1, "iterator.return() should be called exactly once");
  assert.equal(generatorFinallyRan, true, "async generator finally block should execute immediately");
  assert.ok(chaptersScanned <= 2, `abandoned generator kept scanning (${chaptersScanned} chapters)`);
  assert.deepEqual(progressEvents, [0.1], "no stale progress emitted after cancel");
  assert.equal(groups.length, 1, "no stale hits emitted after cancel");
  assert.equal(doneCount, 0);
  assert.equal(errorCount, 0);

  // Verify BookSearchPanel wires cleanup + iterator ref.
  const panelSource = readFileSync(path.join(REPO_ROOT, "src/components/BookSearchPanel.tsx"), "utf8");
  assert.match(panelSource, /activeSearchIteratorRef/);
  assert.match(panelSource, /iterator\.return\?\.\(\)/);
  assert.match(panelSource, /startCancellableBookSearch\(/);
});

// ---------------------------------------------------------------------------
// Minimal DOM implementation for S8-2 (copy sanitization + TTS extraction)
// ---------------------------------------------------------------------------

Object.assign(globalThis, {
  Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 },
  NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
  Range: { START_TO_START: 0, START_TO_END: 1, END_TO_END: 2, END_TO_START: 3 },
});

class MiniNode {
  nodeType: number;
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;

  constructor(nodeType: number, ownerDocument: MiniDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): MiniNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  appendChild<T extends MiniNode>(child: T): T {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  contains(other: MiniNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  cloneNode(deep = false): MiniNode {
    const copy = new MiniNode(this.nodeType, this.ownerDocument);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

class MiniText extends MiniNode {
  data: string;
  constructor(data: string, ownerDocument: MiniDocument) {
    super(3, ownerDocument);
    this.data = data;
  }
  get nodeValue(): string {
    return this.data;
  }
  get length(): number {
    return this.data.length;
  }
  override get textContent(): string {
    return this.data;
  }
  override cloneNode(): MiniText {
    return new MiniText(this.data, this.ownerDocument);
  }
}

class MiniElement extends MiniNode {
  localName: string;
  tagName: string;
  attrs = new Map<string, string>();
  nsAttrs = new Map<string, string>();

  constructor(tag: string, ownerDocument: MiniDocument) {
    super(1, ownerDocument);
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  setAttributeNS(ns: string, name: string, value: string): void {
    this.nsAttrs.set(`${ns}|${name}`, value);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  getAttributeNS(ns: string, name: string): string | null {
    return this.nsAttrs.get(`${ns}|${name}`) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  matches(selector: string): boolean {
    return selector.split(",").some((part) => {
      const s = part.trim();
      if (!s) return false;
      if (s === "*") return true;
      const attrMatch = /^\[([^=\]]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/.exec(s);
      if (attrMatch) {
        const [, name, expected] = attrMatch;
        if (!this.attrs.has(name)) return false;
        return expected === undefined || this.attrs.get(name) === expected;
      }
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
  override cloneNode(deep = false): MiniElement {
    const copy = new MiniElement(this.localName, this.ownerDocument);
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    for (const [k, v] of this.nsAttrs) copy.nsAttrs.set(k, v);
    if (deep) {
      for (const child of this.childNodes) copy.appendChild(child.cloneNode(true));
    }
    return copy;
  }
}

class MiniRange {
  startContainer: MiniNode;
  startOffset = 0;
  endContainer: MiniNode;
  endOffset = 0;

  constructor(doc: MiniDocument) {
    this.startContainer = doc.body;
    this.endContainer = doc.body;
  }
  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }
  get commonAncestorContainer(): MiniNode {
    const ancestors = new Set<MiniNode>();
    let cur: MiniNode | null = this.startContainer;
    while (cur) {
      ancestors.add(cur);
      cur = cur.parentNode;
    }
    cur = this.endContainer;
    while (cur) {
      if (ancestors.has(cur)) return cur;
      cur = cur.parentNode;
    }
    return this.startContainer.ownerDocument.body;
  }
  selectNodeContents(node: MiniNode): void {
    this.startContainer = node;
    this.startOffset = 0;
    this.endContainer = node;
    this.endOffset = node instanceof MiniText ? node.length : node.childNodes.length;
  }
  setStart(node: MiniNode, offset: number): void {
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: MiniNode, offset: number): void {
    this.endContainer = node;
    this.endOffset = offset;
  }
  collapse(toStart = false): void {
    if (toStart) {
      this.endContainer = this.startContainer;
      this.endOffset = this.startOffset;
    } else {
      this.startContainer = this.endContainer;
      this.startOffset = this.endOffset;
    }
  }
  intersectsNode(node: MiniNode): boolean {
    return this.commonAncestorContainer.contains(node) || node.contains(this.commonAncestorContainer);
  }
  compareBoundaryPoints(_how: number, _other: MiniRange): number {
    return 0;
  }
  cloneContents(): MiniNode {
    const frag = new MiniNode(11, this.startContainer.ownerDocument);
    if (this.startContainer === this.endContainer && this.startContainer instanceof MiniText) {
      frag.appendChild(
        new MiniText(this.startContainer.data.slice(this.startOffset, this.endOffset), this.startContainer.ownerDocument),
      );
      return frag;
    }
    const root = this.commonAncestorContainer;
    for (const child of root.childNodes) {
      frag.appendChild(child.cloneNode(true));
    }
    return frag;
  }
  toString(): string {
    return this.cloneContents().textContent;
  }
}

class MiniDocument {
  documentElement: MiniElement;
  body: MiniElement;
  constructor(lang = "en") {
    this.documentElement = new MiniElement("html", this);
    if (lang) this.documentElement.setAttribute("lang", lang);
    this.body = new MiniElement("body", this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): MiniElement {
    return new MiniElement(tag, this);
  }
  createTextNode(text: string): MiniText {
    return new MiniText(text, this);
  }
  createRange(): MiniRange {
    return new MiniRange(this);
  }
  createTreeWalker(root: MiniNode, whatToShow: number) {
    const nodes: MiniNode[] = [];
    const visit = (node: MiniNode) => {
      for (const child of node.childNodes) {
        if (
          (child.nodeType === 1 && (whatToShow & 1))
          || (child.nodeType === 3 && (whatToShow & 4))
        ) {
          nodes.push(child);
        }
        visit(child);
      }
    };
    visit(root);
    let idx = -1;
    return {
      nextNode: () => {
        idx += 1;
        return nodes[idx] ?? null;
      },
    };
  }
}

// ---------------------------------------------------------------------------
// S8-2a: Copy sanitization in useReaderInteractions.ts
// ---------------------------------------------------------------------------

test("[S8-2] extractCleanCopyText strips soft hyphens, ruby <rt>/<rp>, footnote refs, and weave-hidden anchors", () => {
  const doc = new MiniDocument("en");

  // 1. Soft hyphen + HTML epub:type="noteref" + ARIA role="doc-noteref" + XHTML NS noteref wrapper
  const p1 = doc.createElement("p");
  p1.appendChild(doc.createTextNode("Extra\u00ADordinary"));
  const supHtml = doc.createElement("sup");
  supHtml.setAttribute("epub:type", "noteref");
  supHtml.appendChild(doc.createTextNode("12"));
  p1.appendChild(supHtml);
  p1.appendChild(doc.createTextNode(" claim"));
  const aRole = doc.createElement("a");
  aRole.setAttribute("role", "doc-noteref");
  aRole.appendChild(doc.createTextNode("23"));
  p1.appendChild(aRole);
  p1.appendChild(doc.createTextNode(" holds"));
  const supWrap = doc.createElement("sup");
  supWrap.appendChild(doc.createTextNode("["));
  const aNs = doc.createElement("a");
  aNs.setAttributeNS(EPUB_OPS_NS, "type", "noteref");
  aNs.appendChild(doc.createTextNode("4"));
  supWrap.appendChild(aNs);
  supWrap.appendChild(doc.createTextNode("]"));
  p1.appendChild(supWrap);
  p1.appendChild(doc.createTextNode("."));
  doc.body.appendChild(p1);

  const r1 = doc.createRange();
  r1.selectNodeContents(p1);
  assert.deepEqual(interactionsMod.extractCleanCopyText(r1 as unknown as Range), {
    text: "Extraordinary claim holds.",
    modified: true,
  });

  // 2. Ruby furigana (<rt>/<rp>) stripped while keeping base kanji
  const p2 = doc.createElement("p");
  const ruby = doc.createElement("ruby");
  ruby.appendChild(doc.createTextNode("漢字"));
  const rp1 = doc.createElement("rp");
  rp1.appendChild(doc.createTextNode("("));
  const rt = doc.createElement("rt");
  rt.appendChild(doc.createTextNode("かんじ"));
  const rp2 = doc.createElement("rp");
  rp2.appendChild(doc.createTextNode(")"));
  ruby.appendChild(rp1);
  ruby.appendChild(rt);
  ruby.appendChild(rp2);
  p2.appendChild(ruby);
  p2.appendChild(doc.createTextNode("を読む。"));
  doc.body.appendChild(p2);

  const r2 = doc.createRange();
  r2.selectNodeContents(p2);
  assert.deepEqual(interactionsMod.extractCleanCopyText(r2 as unknown as Range), {
    text: "漢字を読む。",
    modified: true,
  });

  // 3. Weave swap keeps visible English and drops [data-weave-hidden] Chinese
  const p3 = doc.createElement("p");
  const weave = doc.createElement("span");
  weave.setAttribute("data-weave", "{}");
  const hidden = doc.createElement("span");
  hidden.setAttribute("data-weave-hidden", "");
  hidden.appendChild(doc.createTextNode("苹果"));
  const en = doc.createElement("span");
  en.setAttribute("data-weave-en", "");
  en.appendChild(doc.createTextNode("apple"));
  weave.appendChild(hidden);
  weave.appendChild(en);
  p3.appendChild(weave);
  doc.body.appendChild(p3);

  const r3 = doc.createRange();
  r3.selectNodeContents(p3);
  assert.deepEqual(interactionsMod.extractCleanCopyText(r3 as unknown as Range), {
    text: "apple",
    modified: true,
  });

  // 4. Clean prose with ordinary math superscript reports modified: false
  const p4 = doc.createElement("p");
  p4.appendChild(doc.createTextNode("Area is r"));
  const mathSup = doc.createElement("sup");
  mathSup.appendChild(doc.createTextNode("2"));
  p4.appendChild(mathSup);
  p4.appendChild(doc.createTextNode("."));
  doc.body.appendChild(p4);

  const r4 = doc.createRange();
  r4.selectNodeContents(p4);
  assert.deepEqual(interactionsMod.extractCleanCopyText(r4 as unknown as Range), {
    text: "Area is r2.",
    modified: false,
  });

  // 5. Multi-paragraph selection preserves paragraph breaks while stripping soft hyphen
  const multiDoc = new MiniDocument("en");
  const mp1 = multiDoc.createElement("p");
  mp1.appendChild(multiDoc.createTextNode("First\u00AD paragraph."));
  const mp2 = multiDoc.createElement("p");
  mp2.appendChild(multiDoc.createTextNode("Second paragraph."));
  multiDoc.body.appendChild(mp1);
  multiDoc.body.appendChild(mp2);
  const mr = multiDoc.createRange();
  mr.selectNodeContents(multiDoc.body);
  assert.deepEqual(interactionsMod.extractCleanCopyText(mr as unknown as Range), {
    text: "First paragraph.\nSecond paragraph.",
    modified: true,
  });

  // 6. Selection wholly inside excluded ancestor returns empty text
  const insideRange = doc.createRange();
  const rtText = rt.firstChild!;
  insideRange.setStart(rtText, 0);
  insideRange.setEnd(rtText, 2);
  assert.deepEqual(interactionsMod.extractCleanCopyText(insideRange as unknown as Range), {
    text: "",
    modified: true,
  });
});

// ---------------------------------------------------------------------------
// S8-2b: TTS extraction skips <rt>/<rp> and footnote markers without mutating DOM
// ---------------------------------------------------------------------------

test("[S8-2] createFoliateContinuousSource skips ruby <rt>/<rp> and footnote refs without mutating chapter DOM", async () => {
  const doc = new MiniDocument("en");

  // Paragraph 1: footnote right after period (must NOT fuse `476.23` into one sentence) + soft hyphen
  const p1 = doc.createElement("p");
  p1.appendChild(doc.createTextNode("The em\u00ADpire fell in 476."));
  const fn1 = doc.createElement("sup");
  fn1.setAttribute("epub:type", "noteref");
  fn1.appendChild(doc.createTextNode("23"));
  p1.appendChild(fn1);
  p1.appendChild(doc.createTextNode(" A new era"));
  const fn2 = doc.createElement("a");
  fn2.setAttribute("role", "doc-noteref");
  fn2.appendChild(doc.createTextNode("24"));
  p1.appendChild(fn2);
  p1.appendChild(doc.createTextNode(" began."));
  doc.body.appendChild(p1);

  // Paragraph 2: bracketed XHTML-namespaced noteref + ordinary math superscript
  const p2 = doc.createElement("p");
  p2.appendChild(doc.createTextNode("Area equals r"));
  const mathSup = doc.createElement("sup");
  mathSup.appendChild(doc.createTextNode("2"));
  p2.appendChild(mathSup);
  const fnWrap = doc.createElement("sup");
  fnWrap.appendChild(doc.createTextNode("["));
  const fnNs = doc.createElement("a");
  fnNs.setAttributeNS(EPUB_OPS_NS, "type", "noteref");
  fnNs.appendChild(doc.createTextNode("9"));
  fnWrap.appendChild(fnNs);
  fnWrap.appendChild(doc.createTextNode("]"));
  p2.appendChild(fnWrap);
  p2.appendChild(doc.createTextNode("."));
  doc.body.appendChild(p2);

  // Paragraph 3: Japanese ruby furigana
  const p3 = doc.createElement("p");
  p3.setAttribute("lang", "ja");
  const ruby = doc.createElement("ruby");
  ruby.appendChild(doc.createTextNode("東京"));
  const rpOpen = doc.createElement("rp");
  rpOpen.appendChild(doc.createTextNode("("));
  const rt = doc.createElement("rt");
  rt.appendChild(doc.createTextNode("とうきょう"));
  const rpClose = doc.createElement("rp");
  rpClose.appendChild(doc.createTextNode(")"));
  ruby.appendChild(rpOpen);
  ruby.appendChild(rt);
  ruby.appendChild(rpClose);
  p3.appendChild(ruby);
  p3.appendChild(doc.createTextNode("に行く。"));
  doc.body.appendChild(p3);

  const initialChildCounts = [p1.childNodes.length, p2.childNodes.length, p3.childNodes.length];

  let nextId = 0;
  const view = {
    book: { sections: [{ linear: "yes", createDocument: async () => doc }] },
    lastLocation: null,
    getCFI: () => `cfi-${nextId++}`,
    resolveCFI: () => ({ index: 0, anchor: null }),
  } as unknown as FoliateView;

  const source = continuousSourceMod.createFoliateContinuousSource({ current: view }, { current: null });
  const spoken: string[] = [];
  let cursor = await source.first(true);
  while (cursor) {
    spoken.push(cursor.text);
    cursor = await source.next(cursor);
  }

  assert.deepEqual(spoken, [
    "The empire fell in 476.",
    "A new era began.",
    "Area equals r2.",
    "東京に行く。",
  ]);

  // DOM structure and attributes must be completely untouched so CFIs stay valid.
  assert.deepEqual(
    [p1.childNodes.length, p2.childNodes.length, p3.childNodes.length],
    initialChildCounts,
  );
  assert.equal(fn1.hasAttribute("data-weave-hidden"), false);
  assert.equal(fn2.hasAttribute("data-weave-hidden"), false);
  assert.equal(fnWrap.hasAttribute("data-weave-hidden"), false);
  assert.equal(fnNs.hasAttribute("data-weave-hidden"), false);
  assert.equal(rt.hasAttribute("data-weave-hidden"), false);
  assert.equal(rpOpen.hasAttribute("data-weave-hidden"), false);
});
