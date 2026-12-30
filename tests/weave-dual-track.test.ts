import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  WEAVE_CFI_IGNORE_ATTRIBUTE,
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_EN_ATTRIBUTE,
  WEAVE_HIDDEN_ATTRIBUTE,
  clampWeaveGlossShift,
  cleanupWeave,
  indexWeaveText,
  installWeave,
  planWeave,
  planWeaveInBlocks,
  weaveCss,
  weaveWrapperAttributes,
  type VisibleWeave,
  type WeavePlacement,
} from "../src/components/weave.ts";
import { parseTextLocation, textLocation } from "../src/components/text-book-location.ts";

// epubcfi.js reads NodeFilter off the global, the way it does inside the reader.
(globalThis as { NodeFilter?: unknown }).NodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
};

const {
  fromRange,
  toRange,
  parse,
  skipTransparent,
  TRANSPARENT_ATTRIBUTE,
  IGNORE_ATTRIBUTE,
} = await import("../public/foliate-js/epubcfi.js") as {
  fromRange: (range: unknown, filter?: unknown) => string;
  toRange: (doc: unknown, parts: unknown, filter?: unknown) => {
    startContainer: unknown;
    startOffset: number;
    endContainer: unknown;
    endOffset: number;
  };
  parse: (cfi: string) => unknown;
  skipTransparent: unknown;
  TRANSPARENT_ATTRIBUTE: string;
  IGNORE_ATTRIBUTE: string;
};

const { visibleRects } = await import("../public/foliate-js/overlayer.js") as {
  visibleRects: (range: unknown) => Array<{ left: number; top: number; width: number; height: number }>;
};

function makeItem(quote: string, english: string, extra: Partial<VisibleWeave> = {}): VisibleWeave {
  return {
    quote,
    english,
    lemma: english,
    level: "B1",
    priority: 3,
    guess: 1,
    inVocab: false,
    glossOrdinal: null,
    needsAnchor: false,
    ...extra,
  };
}

class FakeNode {
  parentNode: FakeElement | null = null;
  ownerDocument: FakeDocument | null = null;
  get parentElement() {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }
  get nextSibling(): FakeElement | FakeText | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this as unknown as FakeElement | FakeText);
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null;
  }
  get previousSibling(): FakeElement | FakeText | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this as unknown as FakeElement | FakeText);
    return index > 0 ? (this.parentNode.childNodes[index - 1] ?? null) : null;
  }
}

class FakeText extends FakeNode {
  nodeType = 3;
  data: string;
  childNodes: Array<FakeElement | FakeText> = [];
  constructor(data: string) {
    super();
    this.data = data;
  }
  get nodeValue() {
    return this.data;
  }
  get length() {
    return this.data.length;
  }
  get textContent() {
    return this.data;
  }
  splitText(offset: number) {
    const tail = new FakeText(this.data.slice(offset));
    tail.ownerDocument = this.ownerDocument;
    this.data = this.data.slice(0, offset);
    const parent = this.parentNode!;
    parent.childNodes.splice(parent.childNodes.indexOf(this) + 1, 0, tail);
    tail.parentNode = parent;
    return tail;
  }
}

function matchesSingleSelector(element: FakeElement, part: string): boolean {
  const trimmed = part.trim();
  const match = /^([a-z0-9]*)((?:\[[a-z-]+(?:="[^"]*")?\])*)$/.exec(trimmed);
  if (!match) return false;
  const [, tag, attrs] = match;
  if (tag && element.tagName !== tag) return false;
  const attrPattern = /\[([a-z-]+)(?:="([^"]*)")?\]/g;
  for (const attrMatch of attrs.matchAll(attrPattern)) {
    const [, name, value] = attrMatch;
    if (!element.attributes.has(name)) return false;
    if (value !== undefined && element.attributes.get(name) !== value) return false;
  }
  return true;
}

function matchesSelector(element: FakeElement, selector: string): boolean {
  return selector.split(",").some((part) => matchesSingleSelector(element, part));
}

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

class FakeElement extends FakeNode {
  nodeType = 1;
  attributes = new Map<string, string>();
  childNodes: Array<FakeElement | FakeText> = [];
  tagName: string;
  mockRects: FakeRect[] = [];
  constructor(tagName: string) {
    super();
    this.tagName = tagName;
  }
  get textContent(): string {
    return this.childNodes.map((child) => (child instanceof FakeText ? child.data : child.textContent)).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value) {
      const node = new FakeText(value);
      node.ownerDocument = this.ownerDocument;
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name);
  }
  append(...nodes: Array<FakeElement | FakeText | FakeFragment>) {
    for (const node of nodes) {
      if (node instanceof FakeFragment) {
        this.append(...node.childNodes);
        node.childNodes = [];
        continue;
      }
      node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
      node.parentNode = this;
      if (this.ownerDocument) wireDoc(node, this.ownerDocument);
      this.childNodes.push(node);
    }
  }
  insertBefore(node: FakeElement | FakeText, before: FakeElement | FakeText) {
    node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
    node.parentNode = this;
    if (this.ownerDocument) wireDoc(node, this.ownerDocument);
    this.childNodes.splice(this.childNodes.indexOf(before), 0, node);
  }
  replaceWith(fragment: FakeFragment) {
    const parent = this.parentNode!;
    const at = parent.childNodes.indexOf(this);
    const nodes = fragment.childNodes;
    fragment.childNodes = [];
    nodes.forEach((node) => {
      node.parentNode = parent;
      if (parent.ownerDocument) wireDoc(node, parent.ownerDocument);
    });
    parent.childNodes.splice(at, 1, ...nodes);
    this.parentNode = null;
  }
  remove() {
    this.parentNode?.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1);
    this.parentNode = null;
  }
  normalize() {
    for (let i = 0; i < this.childNodes.length; i += 1) {
      const current = this.childNodes[i];
      if (current instanceof FakeText) {
        while (this.childNodes[i + 1] instanceof FakeText) {
          current.data += (this.childNodes[i + 1] as FakeText).data;
          this.childNodes.splice(i + 1, 1);
        }
      } else {
        current.normalize();
      }
    }
  }
  contains(node: FakeNode | null): boolean {
    let cur: FakeNode | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  closest(selector: string): FakeElement | null {
    return matchesSelector(this, selector) ? this : this.parentElement?.closest(selector) ?? null;
  }
  descendants(): Array<FakeElement | FakeText> {
    return this.childNodes.flatMap((node) => (node instanceof FakeElement ? [node, ...node.descendants()] : [node]));
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.descendants().filter(
      (node): node is FakeElement => node instanceof FakeElement && matchesSelector(node, selector),
    );
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  getClientRects(): FakeRect[] {
    return this.mockRects;
  }
}

class FakeFragment {
  childNodes: Array<FakeElement | FakeText> = [];
  append(...nodes: Array<FakeElement | FakeText>) {
    for (const node of nodes) this.childNodes.push(node);
  }
}

function wireDoc(node: FakeElement | FakeText, doc: FakeDocument) {
  node.ownerDocument = doc;
  if (node instanceof FakeElement) {
    node.childNodes.forEach((child) => wireDoc(child, doc));
  }
}

interface FakeDocument {
  head: FakeElement;
  body: FakeElement;
  documentElement: FakeElement;
  createElement: (tag: string) => FakeElement;
  createTextNode: (data: string) => FakeText;
  createDocumentFragment: () => FakeFragment;
  createRange: () => {
    startContainer: FakeNode | null;
    startOffset: number;
    endContainer: FakeNode | null;
    endOffset: number;
    collapsed: boolean;
    setStart: (node: FakeNode, offset: number) => void;
    setEnd: (node: FakeNode, offset: number) => void;
    setStartAfter: (node: FakeNode) => void;
    getClientRects: () => FakeRect[];
  };
  querySelectorAll: (selector: string) => FakeElement[];
  querySelector: (selector: string) => FakeElement | null;
  createTreeWalker: (
    root: FakeElement,
    _show: number,
    filter: { acceptNode(node: FakeText): number },
  ) => { nextNode: () => FakeText | null };
}

function createFakeDocument(paragraphs: string[]) {
  const html = new FakeElement("html");
  const head = new FakeElement("head");
  const body = new FakeElement("body");
  html.append(head, body);
  const doc: FakeDocument = {
    head,
    body,
    documentElement: html,
    createElement: (tag: string) => {
      const el = new FakeElement(tag);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (data: string) => {
      const node = new FakeText(data);
      node.ownerDocument = doc;
      return node;
    },
    createDocumentFragment: () => new FakeFragment(),
    createRange: () => {
      const r = {
        startContainer: null as FakeNode | null,
        startOffset: 0,
        endContainer: null as FakeNode | null,
        endOffset: 0,
        collapsed: false,
        setStart(node: FakeNode, offset: number) {
          r.startContainer = node;
          r.startOffset = offset;
        },
        setEnd(node: FakeNode, offset: number) {
          r.endContainer = node;
          r.endOffset = offset;
        },
        setStartAfter(node: FakeNode) {
          const parent = node.parentNode!;
          r.startContainer = parent;
          r.startOffset = parent.childNodes.indexOf(node as FakeElement | FakeText) + 1;
        },
        getClientRects: () => [] as FakeRect[],
      };
      return r;
    },
    querySelectorAll: (selector: string) => html.querySelectorAll(selector),
    querySelector: (selector: string) => html.querySelector(selector),
    createTreeWalker: (root: FakeElement, _show: number, filter: { acceptNode(node: FakeText): number }) => {
      const nodes = root.descendants().filter(
        (node): node is FakeText => node instanceof FakeText && filter.acceptNode(node) === 1,
      );
      let at = -1;
      return { nextNode: () => nodes[++at] ?? null };
    },
  };
  wireDoc(html, doc);
  const texts = paragraphs.map((value) => {
    const p = doc.createElement("p");
    const t = doc.createTextNode(value);
    p.append(t);
    body.append(p);
    return t;
  });
  return { doc: doc as unknown as Document, rawDoc: doc, body, head, texts };
}

const makeRange = (
  startContainer: FakeNode,
  startOffset: number,
  endContainer: FakeNode,
  endOffset: number,
) => ({
  startContainer,
  startOffset,
  endContainer,
  endOffset,
  collapsed: startContainer === endContainer && startOffset === endOffset,
});

const FILLER = "天".repeat(400);

test("dual-track weave leaves CFIs identical to plain text (before, inside, spanning, and after)", () => {
  const sentence = `他犹豫了很久，终于推开了那扇门。${FILLER}`;
  const plainSetup = createFakeDocument([sentence]);
  const plainText = plainSetup.texts[0];

  const wordStart = sentence.indexOf("犹豫");
  const wordEnd = wordStart + 2;
  const tailStart = sentence.indexOf("推开");
  const tailEnd = tailStart + 2;

  const plainBefore = fromRange(makeRange(plainText, 0, plainText, 1), skipTransparent);
  const plainWord = fromRange(makeRange(plainText, wordStart, plainText, wordEnd), skipTransparent);
  const plainSpan = fromRange(makeRange(plainText, 0, plainText, tailEnd), skipTransparent);
  const plainAfter = fromRange(makeRange(plainText, tailStart, plainText, tailEnd), skipTransparent);

  const weaveSetup = createFakeDocument([sentence]);
  installWeave(weaveSetup.doc, [makeItem("犹豫", "hesitate", { needsAnchor: true })]);

  const p = weaveSetup.body.childNodes[0] as FakeElement;
  const headText = p.childNodes[0] as FakeText;
  const outer = p.childNodes[1] as FakeElement;
  const hiddenText = (outer.childNodes[0] as FakeElement).childNodes[0] as FakeText;
  const tailText = p.childNodes[2] as FakeText;

  assert.equal(headText.data, "他");
  assert.equal(hiddenText.data, "犹豫");
  assert.equal(tailText.data.startsWith("了很久"), true);

  const weaveBefore = fromRange(makeRange(headText, 0, headText, 1), skipTransparent);
  const weaveWord = fromRange(makeRange(hiddenText, 0, hiddenText, 2), skipTransparent);
  const weaveSpan = fromRange(
    makeRange(headText, 0, tailText, tailText.data.indexOf("推开") + 2),
    skipTransparent,
  );
  const weaveAfter = fromRange(
    makeRange(tailText, tailText.data.indexOf("推开"), tailText, tailText.data.indexOf("推开") + 2),
    skipTransparent,
  );

  assert.equal(weaveBefore, plainBefore);
  assert.equal(weaveWord, plainWord);
  assert.equal(weaveSpan, plainSpan);
  assert.equal(weaveAfter, plainAfter);

  // Round-trip via toRange lands back on the original Chinese text nodes.
  const resolvedAfter = toRange(weaveSetup.doc, parse(plainAfter), skipTransparent);
  assert.equal(resolvedAfter.startContainer, tailText);
  assert.equal(resolvedAfter.startOffset, tailText.data.indexOf("推开"));
  assert.equal(resolvedAfter.endContainer, tailText);
  assert.equal(resolvedAfter.endOffset, tailText.data.indexOf("推开") + 2);

  // After cleanup, CFIs remain identical.
  cleanupWeave(weaveSetup.doc);
  const restoredText = (weaveSetup.body.childNodes[0] as FakeElement).childNodes[0] as FakeText;
  assert.equal(restoredText.data, sentence);
  assert.equal(fromRange(makeRange(restoredText, tailStart, restoredText, tailEnd), skipTransparent), plainAfter);
});

test("a [data-cfi-ignore] subtree (including nested elements) does not affect CFIs", () => {
  assert.equal(IGNORE_ATTRIBUTE, WEAVE_CFI_IGNORE_ATTRIBUTE);
  const plainSetup = createFakeDocument(["他犹豫了很久"]);
  const plainText = plainSetup.texts[0];
  const plainCfi = fromRange(makeRange(plainText, 3, plainText, 6), skipTransparent);

  const ignoredSetup = createFakeDocument([""]);
  const p = ignoredSetup.body.childNodes[0] as FakeElement;
  p.childNodes = [];
  const before = ignoredSetup.rawDoc.createTextNode("他");
  const outer = ignoredSetup.rawDoc.createElement("span");
  outer.setAttribute(TRANSPARENT_ATTRIBUTE, "");
  const hidden = ignoredSetup.rawDoc.createElement("span");
  hidden.setAttribute(TRANSPARENT_ATTRIBUTE, "");
  hidden.append(ignoredSetup.rawDoc.createTextNode("犹豫"));
  const en = ignoredSetup.rawDoc.createElement("span");
  en.setAttribute(IGNORE_ATTRIBUTE, "");
  const nestedMark = ignoredSetup.rawDoc.createElement("lantern-mark");
  nestedMark.append(ignoredSetup.rawDoc.createTextNode("hesitate"));
  en.append(nestedMark, ignoredSetup.rawDoc.createTextNode(" extra words"));
  outer.append(hidden, en);
  const after = ignoredSetup.rawDoc.createTextNode("了很久");
  p.append(before, outer, after);

  const filteredCfi = fromRange(makeRange(after, 0, after, 3), skipTransparent);
  const unfilteredCfi = fromRange(makeRange(after, 0, after, 3));

  assert.equal(filteredCfi, plainCfi);
  assert.notEqual(unfilteredCfi, plainCfi);
});

test("dual-track DOM structure, CSS rules, indexWeaveText, and cleanupWeave", () => {
  const original = `屋里很安静。他犹豫了很久。${FILLER}`;
  const { doc, body, head } = createFakeDocument([original]);
  installWeave(doc, [
    makeItem("犹豫", "hesitate", { needsAnchor: true }),
    makeItem("屋里很安静。", "It was quiet in the room.", { sentence: true, priority: 5, isNew: false }),
  ], { percent: 30, uniformLineHeight: 1.8 });

  const wrappers = doc.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`) as unknown as FakeElement[];
  assert.ok(wrappers.length >= 1);
  const wordWrapper = wrappers.find((el) => el.getAttribute("data-weave-text") === "hesitate");
  assert.ok(wordWrapper, "expected word wrapper for hesitate");
  assert.equal(wordWrapper.childNodes.length, 2);

  const hidden = wordWrapper.childNodes[0] as FakeElement;
  const en = wordWrapper.childNodes[1] as FakeElement;
  assert.ok(hidden.hasAttribute(WEAVE_HIDDEN_ATTRIBUTE));
  assert.ok(hidden.hasAttribute(TRANSPARENT_ATTRIBUTE));
  assert.equal((hidden.childNodes[0] as FakeText).data, "犹豫");

  assert.ok(en.hasAttribute(WEAVE_EN_ATTRIBUTE));
  assert.ok(en.hasAttribute(WEAVE_CFI_IGNORE_ATTRIBUTE));
  assert.equal(en.getAttribute("lang"), "en");
  assert.equal(en.childNodes.length, 1);
  assert.ok(en.childNodes[0] instanceof FakeText);
  assert.equal((en.childNodes[0] as FakeText).data, "hesitate");

  // indexWeaveText ignores [data-weave-en] and indexes only original Chinese.
  assert.equal(indexWeaveText(doc).text, original);

  // CSS rules: no ::before English drawing, real margins for pad, wrapping for sentences, punctuation spacing, gloss shift.
  const css = weaveCss();
  assert.doesNotMatch(css, /data-weave\]::before/);
  assert.doesNotMatch(css, /\\2009/);
  assert.match(css, /data-weave-hidden[\s\S]*user-select:\s*none/);
  assert.match(css, /data-weave-hidden[\s\S]*pointer-events:\s*none/);
  assert.match(css, /data-weave-sentence.*data-weave-en[\s\S]*white-space:\s*normal/);
  assert.match(css, /margin-inline-start:/);
  assert.match(css, /margin-inline-end:/);
  assert.match(css, /--lantern-weave-gloss-shift/);

  // Sentence wrapper attributes include wrap & punctuation-end spacing when followed by Hanzi.
  const sentencePlacement: WeavePlacement = {
    item: makeItem("屋里很安静。", "It was quiet in the room.", { sentence: true }),
    ordinal: 0,
    start: 0,
    end: 6,
    gloss: false,
    padStart: false,
    padEnd: true,
  };
  const sentenceAttrs = weaveWrapperAttributes(sentencePlacement);
  assert.equal(sentenceAttrs.en[WEAVE_EN_ATTRIBUTE], "");
  assert.equal(sentenceAttrs.en[WEAVE_CFI_IGNORE_ATTRIBUTE], "");
  assert.equal(sentenceAttrs.en.lang, "en");
  assert.equal(sentenceAttrs.en["data-weave-wrap"], "");
  assert.equal(sentenceAttrs.en["data-weave-punct-end"], "");

  // Hint edge clamping keeps hints within column bounds.
  assert.equal(clampWeaveGlossShift(100, 140, 30, 0, 300), 0);
  assert.ok(clampWeaveGlossShift(0, 16, 40, 0, 300) > 0, "left-edge hint nudges right");
  assert.ok(clampWeaveGlossShift(284, 300, 40, 0, 300) < 0, "right-edge hint nudges left");

  cleanupWeave(doc);
  assert.equal(doc.querySelectorAll(`[${WEAVE_DATA_ATTRIBUTE}]`).length, 0);
  assert.equal(doc.querySelectorAll(`[${WEAVE_EN_ATTRIBUTE}]`).length, 0);
  assert.equal(head.childNodes.length, 0);
  assert.equal((body.childNodes[0] as FakeElement).textContent, original);
});

test("Intl.Segmenter word boundary guard prevents splitting Chinese names and compound words", () => {
  // "林安静" should not be split into "林 quiet", while "森林安静了下来" and standalone "安静" are still swapped.
  const text = `林安静走进了房间。森林安静了下来。屋里很安静。${FILLER}`;
  const plan = planWeave(text, [makeItem("安静", "quiet")]);
  const swappedStarts = plan.placements.map((entry) => entry.start);
  assert.equal(swappedStarts.includes(text.indexOf("林安静") + 1), false, "must not split 林安静");
  assert.equal(swappedStarts.includes(text.indexOf("森林安静") + 2), true, "2-char word 森林 before 安静 is still swapped");
  assert.equal(swappedStarts.includes(text.lastIndexOf("安静")), true, "standalone 安静 is still swapped");

  // A quote that cuts inside an Intl.Segmenter word (e.g. "学校" / "学生" inside "大学生",
  // or "安全" inside "安全感") is rejected, while the standalone word is still swapped.
  const compound = `他在学校里看见了几个大学生，对那个学生笑了笑。${FILLER}`;
  const compoundPlan = planWeave(compound, [makeItem("学生", "student")]);
  assert.deepEqual(
    compoundPlan.placements.map((entry) => entry.start),
    [compound.lastIndexOf("学生")],
  );
});

test("Overlayer visibleRects maps [data-weave-hidden] intersections to sibling [data-weave-en]", () => {
  const { rawDoc, body } = createFakeDocument([""]);
  const p = body.childNodes[0] as FakeElement;
  p.childNodes = [];
  const before = rawDoc.createTextNode("他");
  const outer = rawDoc.createElement("span");
  outer.setAttribute(WEAVE_DATA_ATTRIBUTE, "{}");
  const hidden = rawDoc.createElement("span");
  hidden.setAttribute(WEAVE_HIDDEN_ATTRIBUTE, "");
  const hiddenText = rawDoc.createTextNode("犹豫");
  hidden.append(hiddenText);
  const en = rawDoc.createElement("span");
  en.setAttribute(WEAVE_EN_ATTRIBUTE, "");
  en.append(rawDoc.createTextNode("hesitate"));
  en.mockRects = [{ left: 20, top: 10, width: 60, height: 18 }];
  outer.append(hidden, en);
  const after = rawDoc.createTextNode("了很久");
  p.append(before, outer, after);

  const beforeRect = { left: 0, top: 10, width: 18, height: 18 };
  const afterRect = { left: 82, top: 10, width: 50, height: 18 };

  // 1. Range wholly inside [data-weave-hidden] -> returns [data-weave-en] rect.
  const insideHiddenRange = {
    startContainer: hiddenText,
    startOffset: 0,
    endContainer: hiddenText,
    endOffset: 2,
    commonAncestorContainer: hiddenText,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === hidden || node === hiddenText,
    getClientRects: () => [],
  };
  assert.deepEqual(visibleRects(insideHiddenRange), en.mockRects);

  // 2. Range starting in preceding Chinese and ending inside [data-weave-hidden]
  //    (base rects non-empty!) -> keeps preceding rect AND appends [data-weave-en] rect.
  const crossEndRange = {
    startContainer: before,
    startOffset: 0,
    endContainer: hiddenText,
    endOffset: 2,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === before || node === outer || node === hidden || node === hiddenText,
    getClientRects: () => [beforeRect],
  };
  assert.deepEqual(visibleRects(crossEndRange), [beforeRect, ...en.mockRects]);

  // 3. Range spanning across the whole weave wrapper (already includes en) -> no duplicate en rect.
  const fullSpanRange = {
    startContainer: before,
    startOffset: 0,
    endContainer: after,
    endOffset: 3,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: () => true,
    getClientRects: () => [beforeRect, ...en.mockRects, afterRect],
  };
  assert.deepEqual(visibleRects(fullSpanRange), [beforeRect, ...en.mockRects, afterRect]);

  // 4. Range starting at the exact end of [data-weave-hidden] (offset 2, 0 chars covered)
  //    and ending in `after` -> does not falsely add [data-weave-en] rect.
  const afterOnlyRange = {
    startContainer: hiddenText,
    startOffset: 2,
    endContainer: after,
    endOffset: 3,
    commonAncestorContainer: p,
    collapsed: false,
    intersectsNode: (node: FakeNode) => node === hidden || node === en || node === after,
    getClientRects: () => [afterRect],
  };
  // Override createRange so scratch range returns only `afterRect`.
  rawDoc.createRange = () => {
    const r = {
      startContainer: null as FakeNode | null,
      startOffset: 0,
      endContainer: null as FakeNode | null,
      endOffset: 0,
      collapsed: false,
      setStart(node: FakeNode, offset: number) { r.startContainer = node; r.startOffset = offset; },
      setEnd(node: FakeNode, offset: number) { r.endContainer = node; r.endOffset = offset; },
      setStartAfter(node: FakeNode) {
        const parent = node.parentNode!;
        r.startContainer = parent;
        r.startOffset = parent.childNodes.indexOf(node as FakeElement | FakeText) + 1;
      },
      intersectsNode: (node: FakeNode) => node === after,
      getClientRects: () => [afterRect],
    };
    return r;
  };
  assert.deepEqual(visibleRects(afterOnlyRange), [afterRect]);
});

// Pure mirror of TextBookReader.tsx's source-offset calculation over a block DOM
// tree that skips `[data-weave-en]` / `[data-cfi-ignore]` and snaps endpoints
// inside `[data-weave-en]` back to sibling `[data-weave-hidden]`.
function txtSumSourceText(node: FakeElement | FakeText): number {
  if (node instanceof FakeElement && (node.hasAttribute(WEAVE_EN_ATTRIBUTE) || node.hasAttribute(WEAVE_CFI_IGNORE_ATTRIBUTE))) {
    return 0;
  }
  if (node instanceof FakeText) return node.data.length;
  return node.childNodes.reduce((sum, child) => sum + txtSumSourceText(child), 0);
}

function txtSumSourceTextBefore(
  root: FakeElement | FakeText,
  targetNode: FakeNode,
  targetOffset: number,
): { count: number; reached: boolean } {
  if (root instanceof FakeElement && (root.hasAttribute(WEAVE_EN_ATTRIBUTE) || root.hasAttribute(WEAVE_CFI_IGNORE_ATTRIBUTE))) {
    return { count: 0, reached: false };
  }
  if (root === targetNode) {
    if (root instanceof FakeText) {
      return { count: Math.min(Math.max(0, targetOffset), root.data.length), reached: true };
    }
    let count = 0;
    const limit = Math.min(Math.max(0, targetOffset), root.childNodes.length);
    for (let i = 0; i < limit; i += 1) count += txtSumSourceText(root.childNodes[i]);
    return { count, reached: true };
  }
  if (root instanceof FakeText) return { count: root.data.length, reached: false };
  let count = 0;
  for (const child of root.childNodes) {
    const result = txtSumSourceTextBefore(child, targetNode, targetOffset);
    count += result.count;
    if (result.reached) return { count, reached: true };
  }
  return { count, reached: false };
}

function txtOffsetInBlock(
  blockEl: FakeElement,
  node: FakeNode,
  offset: number,
  boundary: "start" | "end" = "start",
): number {
  let targetNode = node;
  let targetOffset = offset;
  const nodeEl = node instanceof FakeElement ? node : node.parentElement;
  const ignored = nodeEl?.closest(`[${WEAVE_EN_ATTRIBUTE}],[${WEAVE_CFI_IGNORE_ATTRIBUTE}]`);
  if (ignored && blockEl.contains(ignored)) {
    const hidden = ignored.closest(`[${WEAVE_DATA_ATTRIBUTE}]`)?.querySelector(`[${WEAVE_HIDDEN_ATTRIBUTE}]`);
    if (hidden) {
      targetNode = hidden;
      targetOffset = boundary === "end" ? hidden.childNodes.length : 0;
    }
  }
  return txtSumSourceTextBefore(blockEl, targetNode, targetOffset).count;
}

test("TXT dual-track weave keeps textloc: identical whether weave is on or off (including <mark> outer wrap)", () => {
  const blockStart = 1000;
  const text = `他犹豫了很久，终于推开了那扇门。${FILLER}`;
  const { placed } = planWeaveInBlocks([{ start: blockStart, text }], [makeItem("犹豫", "hesitate", { needsAnchor: true })]);
  assert.equal(placed.length, 1);
  const entry = placed[0];
  const { outer, inner, en } = weaveWrapperAttributes(entry.placement);

  // Plain TXT block (weave off).
  const plainSetup = createFakeDocument([text]);
  const plainP = plainSetup.body.childNodes[0] as FakeElement;
  const plainText = plainSetup.texts[0];

  // Dual-track TXT block (weave on) with <mark> wrapping the ENTIRE outer weave span.
  const weaveSetup = createFakeDocument([""]);
  const weaveP = weaveSetup.body.childNodes[0] as FakeElement;
  weaveP.childNodes = [];
  const head = weaveSetup.rawDoc.createTextNode(text.slice(0, entry.start));
  const mark = weaveSetup.rawDoc.createElement("mark");
  const outerSpan = weaveSetup.rawDoc.createElement("span");
  Object.entries(outer).forEach(([k, v]) => outerSpan.setAttribute(k, v));
  const innerSpan = weaveSetup.rawDoc.createElement("span");
  Object.entries(inner).forEach(([k, v]) => innerSpan.setAttribute(k, v));
  const hiddenText = weaveSetup.rawDoc.createTextNode(text.slice(entry.start, entry.end));
  innerSpan.append(hiddenText);
  const enSpan = weaveSetup.rawDoc.createElement("span");
  Object.entries(en).forEach(([k, v]) => enSpan.setAttribute(k, v));
  const enText = weaveSetup.rawDoc.createTextNode(entry.placement.item.english);
  enSpan.append(enText);
  outerSpan.append(innerSpan, enSpan);
  mark.append(outerSpan);
  const tail = weaveSetup.rawDoc.createTextNode(text.slice(entry.end));
  weaveP.append(head, mark, tail);

  // Source text length ignores [data-weave-en].
  assert.equal(txtSumSourceText(weaveP), txtSumSourceText(plainP));
  assert.equal(indexWeaveText(weaveSetup.doc).text, text);

  const locOf = (
    p: FakeElement,
    sNode: FakeNode,
    sOff: number,
    eNode: FakeNode,
    eOff: number,
  ) => textLocation(
    blockStart + txtOffsetInBlock(p, sNode, sOff, "start"),
    blockStart + txtOffsetInBlock(p, eNode, eOff, "end"),
  );

  const tailWordStart = text.indexOf("推开");
  const tailWordEnd = tailWordStart + 2;
  const tailLocalStart = tail.data.indexOf("推开");
  const tailLocalEnd = tailLocalStart + 2;

  // 1. Before weave span.
  assert.equal(
    locOf(weaveP, head, 0, head, 1),
    locOf(plainP, plainText, 0, plainText, 1),
  );
  // 2. Selecting inside [data-weave-en] snaps to the exact same textloc: as the original Chinese word.
  assert.equal(
    locOf(weaveP, enText, 0, enText, enText.data.length),
    locOf(plainP, plainText, entry.start, plainText, entry.end),
  );
  // 3. Spanning across the highlighted dual-track weave span.
  assert.equal(
    locOf(weaveP, head, 0, tail, tailLocalEnd),
    locOf(plainP, plainText, 0, plainText, tailWordEnd),
  );
  // 4. After the weave span: English length does not shift downstream textloc:.
  const afterLoc = locOf(weaveP, tail, tailLocalStart, tail, tailLocalEnd);
  assert.equal(afterLoc, locOf(plainP, plainText, tailWordStart, plainText, tailWordEnd));
  assert.deepEqual(parseTextLocation(afterLoc), {
    version: 2,
    start: blockStart + tailWordStart,
    end: blockStart + tailWordEnd,
  });
});

test("TextBookReader.tsx implements dual-track weave, outer <mark>, [data-weave-en] exclusion, and weavePlan pagination re-anchoring", () => {
  const source = readFileSync(
    path.join(import.meta.dirname, "../src/components/TextBookReader.tsx"),
    "utf8",
  );

  // B.6: dual-track weave rendering uses { outer, inner, en } and skips [data-weave-en] in offsets.
  assert.match(source, /const \{ outer, inner, en \} = weaveWrapperAttributes\(activeEntry\.placement\);/);
  assert.match(source, /<span \{\.\.\.inner\}>\{block\.text\.slice\(activeEntry\.start, activeEntry\.end\)\}<\/span>/);
  assert.match(source, /<span \{\.\.\.en\}>/);
  assert.match(source, /function sumSourceText\(node: Node\)/);
  assert.match(source, /isWeaveIgnoredNode\(root\)/);
  assert.match(source, /parent\?\.closest\(WEAVE_IGNORED_SELECTOR\)/);

  // B.7: manual highlight <mark> wraps weaveNode on the outside, never buried inside [data-weave-hidden].
  assert.match(source, /<mark[\s\S]*?>\s*\{weaveNode\}\s*<\/mark>/);

  // B.8: pregloss/passive layout excludes weave spans and requests are gated by sectionIsMostlyHan.
  assert.match(source, /const filteredPregloss = weave\.length === 0[\s\S]*?!weave\.some/);
  assert.match(source, /!node\.closest\(`\[\$\{WEAVE_DATA_ATTRIBUTE\}\],\[\$\{WEAVE_EN_ATTRIBUTE\}\]`\)/);
  assert.match(source, /sectionIsMostlyHan\(document, documentBlocks, sourceOffset\) !== false/);
  assert.match(source, /sectionIsMostlyHan\(document, documentBlocks, sourceOffset\) !== true/);

  // B.9: weavePlan change triggers synchronous useLayoutEffect pagination re-anchoring without losing anchor.
  assert.match(source, /prevWeavePlanRef\.current = weavePlan;/);
  assert.match(source, /weaveReanchoringRef\.current = true;/);
  assert.match(source, /navigateToLocation\(anchor, false, "auto"\)/);
  assert.match(source, /if \(!container \|\| !document \|\| !progressReadyRef\.current \|\| weaveReanchoringRef\.current\) return;/);
});

test("EPUB weave plans with the same percent source as the TXT reader", () => {
  const paragraph = "雨停了。风起了。雾散了。雨伞。".repeat(120);
  const items = [
    makeItem("雨伞", "umbrella", { level: "A1", priority: 4 }),
    makeItem("雨停了。", "It stopped raining.", { level: "A1", priority: 5, sentence: true }),
    makeItem("风起了。", "The wind blew.", { level: "A2", priority: 5, sentence: true }),
    makeItem("雾散了。", "The fog lifted.", { level: "B1", priority: 5, sentence: true }),
  ];
  const swapped = (percentExplicit: boolean) => {
    const options = { percent: 10, percentExplicit, mode: "consolidate" as const };
    const { doc, body } = createFakeDocument([paragraph]);
    installWeave(doc, items, options);
    const drawn = body.querySelectorAll(`[${WEAVE_EN_ATTRIBUTE}]`).map((node) => node.textContent);
    assert.deepEqual(drawn, planWeave(paragraph, items, options).placements.map(({ item }) => item.english));
    return drawn;
  };
  assert.notDeepEqual(swapped(false), swapped(true));
});

test("one character of a compound the segmenter does not know is not swapped", () => {
  // Lu Xun, 故乡: 活气, 狗气杀 and 忙月 are no dictionary words, so the segmenter cuts them into characters.
  const text = `远近横着几个萧索的荒村，没有一些活气。便拿了那狗气杀。我们这里给人做工的称忙月。他的气还没有消。我很忙。${FILLER}`;
  const plan = planWeave(text, [makeItem("气", "anger"), makeItem("忙", "busy")], { percent: 50 });
  assert.deepEqual(
    plan.placements.map(({ start }) => text.slice(start - 1, start + 2)),
    ["的气还", "很忙。"],
  );
});
