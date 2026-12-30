import { useCallback, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { ArrowRight } from "./icons.ts";
import {
  normalizeInteractionText,
  segmentInteractionWords,
  type SerializableRect,
} from "./reader-interaction.ts";
import { segmentSentences } from "./speech/routing.ts";
import { useKeyLayer } from "./use-key-layer";
import { usePanelTextSelection } from "../hooks/usePanelTextSelection";
import { useOutsideDismiss } from "./outside-dismiss";
import { usePopoverPosition } from "./use-popover-position";

// Total bubble width and the staging width used when laying out and measuring
// extracted footnote content before mount. Kept a little narrower than the
// bubble's padded content box as a safety margin against the hairline border,
// so the footnote body never forces a horizontal scrollbar.
export const FOOTNOTE_POPOVER_WIDTH = 340;
export const FOOTNOTE_CONTENT_WIDTH = 300;
export const FOOTNOTE_POPOVER_MIN_HEIGHT = 48;
export const FOOTNOTE_POPOVER_MAX_HEIGHT = 320;
export const FOOTNOTE_WORD_LOOKUP_EVENT = "lantern:footnote-word-lookup";

export interface FootnoteWordLookupDetail {
  word: string;
  sentence: string;
  rect: SerializableRect;
}

const FOOTNOTE_INTERACTIVE_SELECTOR = 'a, button, input, textarea, select, [role="link"], [role="button"]';
const FOOTNOTE_BLOCK_TAGS = new Set([
  "P", "DIV", "LI", "DD", "DT", "BLOCKQUOTE", "TD", "TH", "SECTION", "ARTICLE", "ASIDE",
]);

interface CaretPositionLike {
  offsetNode: Node | null;
  offset: number;
}

interface ShadowCaretDocument {
  caretPositionFromPoint?(
    x: number,
    y: number,
    options?: { shadowRoots?: ShadowRoot[] },
  ): CaretPositionLike | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
}

interface ShadowRootCaretLike extends ShadowRoot {
  caretPositionFromPoint?(x: number, y: number): CaretPositionLike | null;
  caretRangeFromPoint?(x: number, y: number): Range | null;
  getSelection?(): Selection | null;
}

function nodeIsInside(root: Node, candidate: Node | null): boolean {
  let current: Node | null = candidate;
  while (current) {
    if (current === root) return true;
    current = current.parentNode;
  }
  return false;
}

function closestElementOf(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === 1 ? node as Element : node.parentElement;
}

function isInsideInteractiveElement(node: Node | null): boolean {
  const el = closestElementOf(node);
  return Boolean(el && typeof el.closest === "function" && el.closest(FOOTNOTE_INTERACTIVE_SELECTOR));
}

function resolveCaretPointInShadow(
  shadowRoot: ShadowRootCaretLike,
  body: Element,
  x: number,
  y: number,
): { node: Text; offset: number } | null {
  const doc = (body.ownerDocument ?? (typeof document !== "undefined" ? document : null)) as ShadowCaretDocument | null;

  const tryPos = (pos: CaretPositionLike | null | undefined) => {
    if (!pos?.offsetNode || pos.offsetNode.nodeType !== 3) return null;
    if (!nodeIsInside(body, pos.offsetNode)) return null;
    return { node: pos.offsetNode as Text, offset: Math.max(0, pos.offset) };
  };

  const tryRange = (range: Range | null | undefined) => {
    if (!range?.startContainer || range.startContainer.nodeType !== 3) return null;
    if (!nodeIsInside(body, range.startContainer)) return null;
    return { node: range.startContainer as Text, offset: Math.max(0, range.startOffset) };
  };

  if (typeof shadowRoot.caretPositionFromPoint === "function") {
    const hit = tryPos(shadowRoot.caretPositionFromPoint(x, y));
    if (hit) return hit;
  }
  if (doc && typeof doc.caretPositionFromPoint === "function") {
    const hit = tryPos(doc.caretPositionFromPoint(x, y, { shadowRoots: [shadowRoot] }));
    if (hit) return hit;
  }
  if (typeof shadowRoot.caretRangeFromPoint === "function") {
    const hit = tryRange(shadowRoot.caretRangeFromPoint(x, y));
    if (hit) return hit;
  }
  if (doc && typeof doc.caretRangeFromPoint === "function") {
    const hit = tryRange(doc.caretRangeFromPoint(x, y));
    if (hit) return hit;
  }
  return null;
}

function findBlockRootWithin(node: Node, body: Element): Element {
  let current: Element | null = closestElementOf(node);
  while (current && current !== body) {
    const tag = (current.localName || current.tagName || "").toUpperCase();
    if (FOOTNOTE_BLOCK_TAGS.has(tag)) return current;
    current = current.parentElement;
  }
  return body;
}

interface FootnoteTextEntry {
  node: Text;
  start: number;
  end: number;
}

function collectBlockTextEntries(root: Element): { text: string; entries: FootnoteTextEntry[] } {
  const entries: FootnoteTextEntry[] = [];
  let text = "";
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      if (value.length > 0) {
        const start = text.length;
        text += value;
        entries.push({ node: node as Text, start, end: text.length });
      }
      return;
    }
    if (node.nodeType === 1) {
      const tag = ((node as Element).localName || (node as Element).tagName || "").toUpperCase();
      if (tag === "SCRIPT" || tag === "STYLE") return;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
    }
  };
  walk(root);
  return { text, entries };
}

function resolveDomPoint(
  entries: readonly FootnoteTextEntry[],
  flatOffset: number,
  preferEnd: boolean,
): { node: Text; offset: number } | null {
  for (const entry of entries) {
    const inRange = preferEnd
      ? flatOffset >= entry.start && flatOffset <= entry.end
      : flatOffset >= entry.start && flatOffset < entry.end;
    if (inRange) {
      return { node: entry.node, offset: flatOffset - entry.start };
    }
  }
  const last = entries[entries.length - 1];
  return last ? { node: last.node, offset: last.end - last.start } : null;
}

function measureWordRect(
  doc: Document | null,
  entries: readonly FootnoteTextEntry[],
  wordStart: number,
  wordEnd: number,
  fallbackX: number,
  fallbackY: number,
): SerializableRect {
  if (doc && typeof doc.createRange === "function") {
    const startPoint = resolveDomPoint(entries, wordStart, false);
    const endPoint = resolveDomPoint(entries, wordEnd, true);
    if (startPoint && endPoint) {
      try {
        const range = doc.createRange();
        range.setStart(startPoint.node, startPoint.offset);
        range.setEnd(endPoint.node, endPoint.offset);
        const rect = range.getBoundingClientRect?.();
        if (rect && (rect.width > 0 || rect.height > 0 || rect.left !== 0 || rect.top !== 0)) {
          return {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        }
      } catch {
        // Fall through to pointer coordinate rect.
      }
    }
  }
  return {
    left: fallbackX,
    top: fallbackY,
    right: fallbackX,
    bottom: fallbackY,
    width: 0,
    height: 0,
  };
}

/**
 * Resolves the plain word, surrounding sentence, and client `DOMRect` at `(x, y)`
 * inside a FootnotePopover Shadow DOM body. Returns `null` when the tap landed
 * on whitespace, punctuation, or an interactive `<a>` element.
 */
export function resolveFootnoteWordAtPoint(
  shadowRoot: ShadowRoot,
  body: Element,
  clientX: number,
  clientY: number,
): FootnoteWordLookupDetail | null {
  const caret = resolveCaretPointInShadow(shadowRoot as ShadowRootCaretLike, body, clientX, clientY);
  if (!caret) return null;
  if (isInsideInteractiveElement(caret.node)) return null;

  const blockRoot = findBlockRootWithin(caret.node, body);
  const { text, entries } = collectBlockTextEntries(blockRoot);
  const targetEntry = entries.find((entry) => entry.node === caret.node);
  if (!targetEntry) return null;

  const clampedLocal = Math.min(caret.offset, targetEntry.end - targetEntry.start);
  const flatOffset = targetEntry.start + clampedLocal;
  const locale = body.getAttribute("lang") || undefined;

  const words = segmentInteractionWords(text, locale);
  const matchedWord = words.find((w) => flatOffset >= w.index && flatOffset < w.index + w.segment.length)
    ?? words.find((w) => flatOffset === w.index + w.segment.length);
  if (!matchedWord) return null;

  const word = matchedWord.segment.trim();
  if (!word || !normalizeInteractionText(word)) return null;

  const sentences = segmentSentences(text, locale);
  const matchedSentence = sentences.find((s) => flatOffset >= s.start && flatOffset < s.end)
    ?? sentences.find((s) => flatOffset === s.end);
  const sentence = (matchedSentence?.text ?? text).replace(/\s+/g, " ").trim();

  const rect = measureWordRect(
    body.ownerDocument,
    entries,
    matchedWord.index,
    matchedWord.index + matchedWord.segment.length,
    clientX,
    clientY,
  );
  return { word, sentence, rect };
}

function isMultiWord(text: string, locale: string | undefined): boolean {
  return text !== "" && (/\s/.test(text) || segmentInteractionWords(text, locale).length > 1);
}

function hasMultiWordSelection(
  shadowRoot: ShadowRootCaretLike,
  doc: Document | null,
  locale: string | undefined,
): boolean {
  const selections = [
    shadowRoot.getSelection?.() ?? null,
    doc?.getSelection?.() ?? null,
  ];
  for (const selection of selections) {
    if (!selection || selection.isCollapsed) continue;
    const selectedText = selection.toString().trim();
    if (isMultiWord(selectedText, locale)) return true;
  }
  const composed = doc && composedRangeInShadow(shadowRoot as ShadowRoot, doc);
  return isMultiWord(composed?.toString().trim() ?? "", locale);
}

/**
 * Attaches plain-word tap lookup inside a FootnotePopover Shadow DOM host.
 * Dispatches `"lantern:footnote-word-lookup"` on `window` and invokes optional
 * `onWordLookup` when the reader clicks a plain word (not a link or multi-word selection).
 */
export function attachFootnoteWordLookup(
  contentHost: HTMLElement,
  onWordLookup?: (detail: FootnoteWordLookupDetail) => void,
): () => void {
  const shadowRoot = contentHost.shadowRoot as ShadowRootCaretLike | null;
  const body = shadowRoot?.querySelector?.(".lantern-footnote-body") ?? null;
  if (!shadowRoot || !body) return () => {};

  const handleClick = (event: Event) => {
    const mouseEvent = event as MouseEvent;
    if (
      mouseEvent.defaultPrevented
      || (typeof mouseEvent.button === "number" && mouseEvent.button !== 0)
      || mouseEvent.metaKey
      || mouseEvent.ctrlKey
      || mouseEvent.altKey
      || mouseEvent.shiftKey
    ) {
      return;
    }
    if (isInsideInteractiveElement(mouseEvent.target as Node | null)) return;

    const locale = body.getAttribute("lang") || undefined;
    if (hasMultiWordSelection(shadowRoot, body.ownerDocument, locale)) return;

    const detail = resolveFootnoteWordAtPoint(
      shadowRoot,
      body,
      mouseEvent.clientX,
      mouseEvent.clientY,
    );
    if (!detail) return;

    onWordLookup?.(detail);
    if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
      window.dispatchEvent(new CustomEvent<FootnoteWordLookupDetail>(
        FOOTNOTE_WORD_LOOKUP_EVENT,
        { detail },
      ));
    }
  };

  body.addEventListener("click", handleClick);
  return () => {
    body.removeEventListener("click", handleClick);
  };
}

/**
 * What is selected inside the footnote. The document's own selection stops at
 * the shadow root: Chromium answers on the root itself, WebKit through
 * `getComposedRanges`, which took the roots themselves before it took options.
 */
export function selectedRangeInShadow(shadowRoot: ShadowRoot): Range | null {
  const own = (shadowRoot as ShadowRootCaretLike).getSelection?.();
  if (own && !own.isCollapsed && own.rangeCount > 0) return own.getRangeAt(0).cloneRange();
  return composedRangeInShadow(shadowRoot, document);
}

function composedRangeInShadow(shadowRoot: ShadowRoot, doc: Document): Range | null {
  const outer = doc.getSelection?.() as (Selection & {
    getComposedRanges?(...roots: [{ shadowRoots: ShadowRoot[] }] | ShadowRoot[]): StaticRange[];
  }) | null;
  let found: StaticRange | undefined;
  try {
    found = outer?.getComposedRanges?.({ shadowRoots: [shadowRoot] })[0];
  } catch {
    found = outer?.getComposedRanges?.(shadowRoot)[0];
  }
  if (!found || found.collapsed) return null;
  if (!shadowRoot.contains(found.startContainer) || !shadowRoot.contains(found.endContainer)) return null;
  const range = doc.createRange();
  range.setStart(found.startContainer, found.startOffset);
  range.setEnd(found.endContainer, found.endOffset);
  return range;
}

const FOOTNOTE_FORBIDDEN_TAGS = "script, iframe, object, embed, base, meta";
const FOOTNOTE_DANGEROUS_URL = /^\s*(?:javascript|vbscript|data\s*:\s*text\/html)/i;
const FOOTNOTE_LANTERN_FONT_STYLE_IDS = new Set([
  "lantern-builtin-font-faces",
  "lantern-cjk-font-faces",
  "lantern-enhanced-font-face",
  "lantern-custom-font-faces",
]);

export function clampFootnoteHeight(measured: number): number {
  if (!Number.isFinite(measured) || measured <= 0) {
    return FOOTNOTE_POPOVER_MIN_HEIGHT;
  }
  return Math.min(
    FOOTNOTE_POPOVER_MAX_HEIGHT,
    Math.max(FOOTNOTE_POPOVER_MIN_HEIGHT, Math.ceil(measured)),
  );
}

function sanitizeFootnoteFragment(root: Element): void {
  for (const forbidden of Array.from(root.querySelectorAll(FOOTNOTE_FORBIDDEN_TAGS))) {
    forbidden.remove();
  }
  const elements: Element[] = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (name === "href" || name === "src" || name === "xlink:href")
        && FOOTNOTE_DANGEROUS_URL.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }
}

/**
 * Materializes the footnote fragment that Foliate's `FootnoteHandler` extracted
 * into `doc.body` as a self-contained Shadow DOM host.
 *
 * Keeping the popover free of a live `<iframe>` avoids the HTML/WebKit rule
 * where reparenting an `<iframe>` into the visible bubble destroys the
 * in-place extracted `doc.body` and reloads the original full-chapter `blob:`
 * URL (B-P0-1).
 */
export function buildFootnoteContentHost(
  doc: Document | null | undefined,
  cssText: string,
  options: { hidden?: boolean; target?: Element | null; ownerDocument?: Document } = {},
): HTMLDivElement {
  const targetDoc = options.ownerDocument ?? document;
  const host = targetDoc.createElement("div");
  host.setAttribute("data-lantern-footnote-host", "1");
  host.style.display = "block";
  host.style.width = "100%";

  const root = host.attachShadow({ mode: "open" });

  // Preserve safe publisher stylesheets from the chapter <head> (italic,
  // small-caps, bibliography classes) before appending Lantern's theme CSS so
  // readable colors and typography always take precedence.
  if (doc?.head) {
    const trimmedThemeCss = cssText.trim();
    for (const node of Array.from(doc.head.children)) {
      const tag = (node.localName || node.tagName).toLowerCase();
      if (tag === "link") {
        const rel = (node.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
        const href = node.getAttribute("href") ?? "";
        if (rel.includes("stylesheet") && href.startsWith("blob:")) {
          const link = targetDoc.createElement("link");
          link.rel = "stylesheet";
          link.href = href;
          root.appendChild(link);
        }
      } else if (tag === "style") {
        if (FOOTNOTE_LANTERN_FONT_STYLE_IDS.has(node.id)) continue;
        const text = node.textContent?.trim();
        if (!text || text === trimmedThemeCss) continue;
        const style = targetDoc.createElement("style");
        style.textContent = text;
        root.appendChild(style);
      }
    }
  }

  const themeStyle = targetDoc.createElement("style");
  themeStyle.setAttribute("data-lantern-footnote-style", "1");
  themeStyle.textContent = cssText;
  root.appendChild(themeStyle);

  const body = targetDoc.createElement("div");
  body.className = "lantern-footnote-body";
  const lang = doc?.documentElement?.getAttribute("lang") || doc?.body?.getAttribute("lang");
  const dir = doc?.documentElement?.getAttribute("dir") || doc?.body?.getAttribute("dir");
  if (lang) body.setAttribute("lang", lang);
  if (dir) body.setAttribute("dir", dir);

  if (options.hidden) {
    (options.target as HTMLElement | null)?.removeAttribute?.("hidden");
  }
  if (doc?.body) {
    for (const child of Array.from(doc.body.childNodes)) {
      body.appendChild(targetDoc.importNode(child, true));
    }
  }
  for (const child of Array.from(body.children)) {
    if (child.hasAttribute("hidden")) {
      child.removeAttribute("hidden");
    }
  }
  sanitizeFootnoteFragment(body);

  // Prevent backlinks (e.g. `<a href="#ref1">`) inside the extracted note from
  // mutating the host application's URL hash.
  body.addEventListener("click", (event) => {
    const target = event.target as Element | null;
    if (target && typeof target.closest === "function" && target.closest("a[href]")) {
      event.preventDefault();
    }
  });

  root.appendChild(body);
  return host;
}

export interface FootnotePopoverData {
  x: number;
  y: number;
  /** Visible text of the clicked reference marker (e.g. "1", "*"). */
  marker: string;
  href: string;
  /** Extracted, iframe-free Shadow DOM host ready to mount into the bubble. */
  contentHost: HTMLElement;
  contentHeight: number;
}

interface FootnotePopoverProps extends FootnotePopoverData {
  onClose: () => void;
  onJumpToSource: () => void;
  onWordLookup?: (detail: FootnoteWordLookupDetail) => void;
}

export default function FootnotePopover({
  x,
  y,
  marker,
  contentHost,
  onClose,
  onJumpToSource,
  onWordLookup,
}: FootnotePopoverProps) {
  const { t } = useTranslation();
  const { ref: floatingRef, style: floatingStyle, className: motionClass, isOutside } = usePopoverPosition(x, y);
  const bodyHostRef = useRef<HTMLDivElement>(null);
  // Read again when the menu is due: by then the footnote may have closed, or
  // the selection moved on.
  const readRange = useCallback(() => {
    const root = contentHost.isConnected ? contentHost.shadowRoot : null;
    return root && selectedRangeInShadow(root);
  }, [contentHost]);
  const { selectionProps } = usePanelTextSelection(undefined, bodyHostRef, readRange);
  const onWordLookupRef = useRef(onWordLookup);
  useLayoutEffect(() => {
    onWordLookupRef.current = onWordLookup;
  }, [onWordLookup]);

  // Mount the extracted, iframe-free footnote host synchronously before paint
  // so Floating UI measures the real bubble height on its first pass. Moving a
  // Shadow DOM host never triggers an iframe reload.
  useLayoutEffect(() => {
    const host = bodyHostRef.current;
    if (!host) return;
    host.replaceChildren(contentHost);
    const detachWordLookup = attachFootnoteWordLookup(contentHost, (detail) => {
      onWordLookupRef.current?.(detail);
    });
    return () => {
      detachWordLookup();
      if (contentHost.parentNode === host) {
        host.removeChild(contentHost);
      }
    };
  }, [contentHost]);

  useKeyLayer(true, { onEscape: onClose });

  useOutsideDismiss({
    open: true,
    contains: (target) => !isOutside(target as Node | null),
    onDismiss: onClose,
  });

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div
        ref={floatingRef}
        className={`${motionClass} fixed z-50 rounded-[var(--radius-card)] border border-border/80 bg-bg-surface shadow-context`}
        style={{ ...floatingStyle, width: FOOTNOTE_POPOVER_WIDTH }}
      >
        <div className="px-3.5 pt-3">
          <span className="text-caption font-medium text-text-muted">
            {marker ? t("reader.footnote.label", { marker }) : t("reader.footnote.labelGeneric")}
          </span>
        </div>
        <div
          ref={bodyHostRef}
          {...selectionProps}
          data-footnote={marker ?? ""}
          className="px-3.5 pt-1.5 pb-3 overflow-auto"
          style={{
            minHeight: FOOTNOTE_POPOVER_MIN_HEIGHT,
            maxHeight: FOOTNOTE_POPOVER_MAX_HEIGHT,
          }}
        />
        <div className="border-t border-border/40 px-3.5 py-2">
          <button
            onClick={onJumpToSource}
            className="flex items-center gap-1.5 text-body font-medium text-accent-text hover:opacity-70 cursor-pointer"
          >
            <ArrowRight size={14} />
            {t("reader.footnote.jumpToSource")}
          </button>
        </div>
      </div>
    </>
  );
}
