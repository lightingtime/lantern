import {
  useCallback,
  type MutableRefObject,
} from "react";
import {
  cfiRangeOf,
  classifySelection,
  contextForRange,
  expandRangeToWordBoundaries,
  forwardReaderContextMenuKey,
  isInteractiveReaderTarget,
  normalizeInteractionText,
  rangeFromSelectionSnapshotAtPoint,
  rangeLocale,
  replaceDocumentSelection,
  selectedRange,
  sentenceContextForRange,
  snapshotSelectionRange,
  tripleClickRangeAtPoint,
  viewportRectForRange,
  visibleTextOfRange,
  weaveContextOfRange,
  wordRangeAtPoint,
  type ReaderInteraction,
  type ReaderSelectionSnapshot,
  type TripleClickScope,
} from "../../components/reader-interaction";
import { bindingFromKeyboardEvent } from "../../components/reader-bindings";
import { dismissTopOutsideLayer } from "../../components/outside-dismiss";
import { handleWindowShortcut } from "../../services/window-shortcuts";
import { appZoomCommandFor, nextAppZoom } from "../../services/app-zoom";
import { persistAppZoom, readAppZoom } from "../../services/app-zoom-window";
import { clickCountGraceMs } from "./click-grace";
import { createLongPressTracker, LONG_PRESS } from "../../utils/long-press";
import { createSwipeTracker } from "./swipe-page-turn";
import {
  classifyEdgePageTurnZone,
  classifyReaderTapInBox,
  createMobileTapGestureController,
  frameClientXToHost,
  frameClientYToHost,
  frameLayoutHeight,
  frameLayoutWidth,
  isMobileTouchReaderNow,
  isReaderMediaTapTarget,
  type TapZone,
} from "./tap-zones";
import { triggerHaptic } from "../../services/haptics";
import { SENTENCE_GLOSS_ATTRIBUTE, sentenceRangeAfter, type SentenceGlossCardItem } from "../../components/sentence-gloss";
import type { PreglossTap } from "../../components/pregloss";
import {
  WEAVE_DATA_ATTRIBUTE,
  WEAVE_EN_ATTRIBUTE,
  resolveWeaveTap,
  type WeaveTapContext,
} from "../../components/weave";
import {
  createMediaDoubleTapTracker,
  LIGHTBOX_DOUBLE_TAP_WINDOW_MS,
  openImageLightbox,
  resolveLightboxMediaTarget,
  type LightboxMediaTarget,
} from "../../components/ImageLightbox";
import { DARK_MEDIA_ACTIVE_ATTR } from "./dark-media-guard";

/**
 * How close to the edge a drag has to get before the page turns. Wide enough to
 * be reachable without precision, narrow enough that selecting the last word on
 * a line does not trigger it.
 */
const EDGE_TURN_MARGIN_PX = 24;
/** Minimum spacing between page turns while the pointer is held at the edge. */
const EDGE_TURN_INTERVAL_MS = 600;

const TOUCH_CALLOUT_STYLE_ID = "lantern-touch-callout";
const EPUB_OPS_NS = "http://www.idpf.org/2007/ops";
const SOFT_HYPHEN_RE = /\u00AD/g;
const FOOTNOTE_WRAPPER_PUNCTUATION_RE = /^[\s()[\]{}〔〕【】*†‡§]*$/;
const COPY_BLOCK_TAGS = new Set([
  "P", "DIV", "LI", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6",
  "TR", "SECTION", "ARTICLE", "ASIDE", "FIGCAPTION", "DT", "DD", "PRE",
]);

function normalizedElementTag(element: Element): string {
  return (element.localName || element.tagName || "").toUpperCase();
}

function hasAttributeToken(value: string | null | undefined, token: string): boolean {
  if (!value) return false;
  return value.trim().split(/\s+/).includes(token);
}

function isNoterefElement(element: Element): boolean {
  const epubType = element.getAttributeNS?.(EPUB_OPS_NS, "type")
    || element.getAttribute?.("epub:type");
  if (hasAttributeToken(epubType, "noteref")) return true;
  const role = element.getAttribute?.("role");
  if (hasAttributeToken(role, "doc-noteref")) return true;
  return false;
}

function isFootnoteSupWrapper(element: Element): boolean {
  if (normalizedElementTag(element) !== "SUP") return false;
  let hasNoteref = false;
  const walk = (node: Node): boolean => {
    if (node.nodeType === 3) {
      return FOOTNOTE_WRAPPER_PUNCTUATION_RE.test(node.nodeValue ?? "");
    }
    if (node.nodeType === 1) {
      const child = node as Element;
      if (isNoterefElement(child)) {
        hasNoteref = true;
        return true;
      }
      for (let grand = child.firstChild; grand; grand = grand.nextSibling) {
        if (!walk(grand)) return false;
      }
      return true;
    }
    return true;
  };
  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (!walk(child)) return false;
  }
  return hasNoteref;
}

function isCopyExcludedElement(element: Element): boolean {
  if (element.hasAttribute?.("data-weave-hidden")) return true;
  const tag = normalizedElementTag(element);
  if (tag === "RT" || tag === "RP") return true;
  if (isNoterefElement(element)) return true;
  if (isFootnoteSupWrapper(element)) return true;
  return false;
}

function hasCopyExcludedAncestor(node: Node | null): boolean {
  let current: Element | null = node
    ? (node.nodeType === 1 ? node as Element : node.parentElement)
    : null;
  while (current) {
    if (isCopyExcludedElement(current)) return true;
    current = current.parentElement;
  }
  return false;
}

/**
 * Extracts clean plain text for clipboard copy: keeps weave English (stripping
 * hidden Chinese anchors), drops soft hyphens (`\u00AD`), ruby annotations
 * (`<rt>`/`<rp>`), and footnote reference markers (`epub:type="noteref"` /
 * `role="doc-noteref"`). Reports `modified: false` when nothing was stripped so
 * the caller can leave native browser copy untouched.
 */
export function extractCleanCopyText(range: Range): { text: string; modified: boolean } {
  if (hasCopyExcludedAncestor(range.commonAncestorContainer)) {
    return { text: "", modified: range.toString().length > 0 };
  }
  try {
    const fragment = range.cloneContents();
    let stripped = false;
    const parts: string[] = [];
    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        const raw = node.nodeValue ?? "";
        if (raw.includes("\u00AD")) {
          stripped = true;
          parts.push(raw.replace(SOFT_HYPHEN_RE, ""));
        } else {
          parts.push(raw);
        }
        return;
      }
      if (node.nodeType === 1) {
        const element = node as Element;
        if (isCopyExcludedElement(element)) {
          if ((element.textContent ?? "").length > 0) stripped = true;
          return;
        }
        const tag = normalizedElementTag(element);
        if (tag === "BR") {
          parts.push("\n");
          return;
        }
        const isBlock = COPY_BLOCK_TAGS.has(tag);
        const beforeLen = parts.length;
        if (
          isBlock
          && parts.length > 0
          && !/\n[ \t]*$/.test(parts[parts.length - 1])
        ) {
          parts.push("\n");
        }
        const contentStart = parts.length;
        for (let child = element.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
        if (isBlock && parts.length === contentStart && parts.length > beforeLen) {
          parts.pop();
        }
        return;
      }
      for (let child = node.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
    };
    walk(fragment);
    return { text: parts.join(""), modified: stripped };
  } catch {
    const fallback = visibleTextOfRange(range).replace(SOFT_HYPHEN_RE, "");
    return { text: fallback, modified: fallback !== range.toString() };
  }
}

interface InteractionView {
  getCFI(index: number, range: Range): string;
  next(): Promise<void>;
  prev(): Promise<void>;
  /**
   * The view's box in host-viewport coordinates. `foliate-view` is a host
   * element, so this is the DOM's own — declared here because the tap zones
   * and the edge-turn drag measure against the box the reader sees, not the
   * chapter document (which, paginated, is every page of the section side by
   * side).
   */
  getBoundingClientRect(): { left: number; right: number; width: number };
  renderer?: {
    localName?: string;
    hasAttribute?(name: string): boolean;
    getContents?(): Array<{ doc?: Document }>;
  };
}

interface InstallDocumentInteractionsOptions {
  doc: Document;
  index: number;
  view: InteractionView;
  bookFormat: string;
  interactionGeneration: number;
}

/** One tap on the phone's and iPad's path, shared with the marks' own handler. */
export interface TouchTap {
  /** A mark under the word answered instead; the word's card must not open. */
  answered: boolean;
}

interface ReaderInteractionsOptions {
  supportsSelection: boolean;
  pendingSelectionMenuRef: MutableRefObject<number | null>;
  pendingWordClickRef: MutableRefObject<number | null>;
  readerInteractionGenerationRef: MutableRefObject<number>;
  forceClickSuppressedUntilRef: MutableRefObject<number>;
  annotationClickDocumentRef: MutableRefObject<Document | null>;
  /** The tap being handled, or null when it was a desktop click. */
  touchTapRef: MutableRefObject<TouchTap | null>;
  doubleClickQuickLookupRef: MutableRefObject<boolean>;
  tripleClickQuickSelectRef: MutableRefObject<boolean>;
  tripleClickScopeRef: MutableRefObject<TripleClickScope>;
  /**
   * Whether native iOS/iPadOS reader chrome is active on this surface. Enables
   * center double-tap menu summoning, outer edge page-turn strips, and active
   * overlay-dismiss shield on iPad wide layouts as well as iPhone.
   */
  nativeReaderChrome?: boolean;
  /**
   * Whether the phone's chrome is currently raised. A ref rather than a value
   * because the listeners below are installed once per chapter document and
   * outlive every re-render — a captured boolean would be whatever it was when
   * the chapter loaded.
   */
  chromeOpenRef: MutableRefObject<boolean>;
  /**
   * Whether any transient reader overlay (word/selection menu, sentence gloss,
   * footnote, translation/explain popover, settings, or mobile card/sheet) is
   * currently open. Read by the overlay-dismiss shield so a tap on the page
   * dismisses that overlay instead of triggering another lookup or page turn.
   */
  transientOverlayOpenRef?: MutableRefObject<boolean>;
  /**
   * Dismisses whichever transient overlay is open (or was just dismissed on
   * this tap's pointerdown). Returns `true` when the tap was consumed as an
   * overlay dismissal.
   */
  onDismissOverlay?(): boolean;
  /** One-handed mode ("both margins advance") — a ref for the same reason as `chromeOpenRef`. */
  oneHandModeRef: MutableRefObject<boolean>;
  /**
   * What a tap on the page means below the breakpoint: the outer thirds page,
   * the middle one toggles the chrome. Called with `"menu"` for any tap while
   * the chrome is up, since the whole page is a dismiss target then.
   */
  onTapZone(zone: TapZone): void;
  cancelPendingSelectionMenu(): void;
  cancelPendingWordClick(): void;
  openLearningInteraction(interaction: ReaderInteraction): void;
  /** A tap on a pregloss gloss; `data` is the wrapper's `data-pregloss` JSON. */
  openPreglossCard?(interaction: ReaderInteraction, data: string, tap?: PreglossTap): void;
  /** A tap on a sentence translation line; `data` is its `data-sentence-gloss` JSON. */
  openSentenceGlossCard?(interaction: ReaderInteraction, data: string): void;
  /**
   * A tap on a swap's English; `data` is the wrapper's `data-weave` JSON and
   * `tap` carries the tapped word / swapped-sentence context.
   */
  openWeaveCard?(interaction: ReaderInteraction, data: string, tap?: WeaveTapContext): void;
  setContextMenu(value: ReaderInteraction | null): void;
  onMissingPdfTextIntent(pageIndex: number): void;
  handleZoom(delta: number): void;
  handleZoomFit(): void;
  handlePageTurnKeyDown(event: KeyboardEvent): void;
  handlePageTurnMouseDown(event: MouseEvent): void;
  handlePageTurnContextMenu(event: MouseEvent): void;
  handlePageTurnWheel(event: WheelEvent): void;
  handleSwipePageTurn(direction: "previous" | "next"): void;
  handleReaderBinding(trigger: string, interaction: ReaderInteraction | null): boolean;
  /**
   * The unified jump-history return action (P1.3), bound to ⌘[ and Alt+←
   * inside each chapter document (a separate document context from the main
   * window, so a window-level listener alone cannot catch it here). Returns
   * whether it actually navigated, so the keystroke is only swallowed when
   * there was something to return to.
   */
  onReturnJump(): boolean;
  /**
   * ⌘F / Ctrl+F — opens the P1.2 book search panel, bound inside each chapter
   * document for the same reason `onReturnJump` is: a window-level listener
   * alone cannot catch it inside a foliate chapter's iframe.
   */
  onOpenSearch(): void;
  /** ⌘K / Ctrl+K — the chapter palette, bound inside each chapter document for the same reason. */
  onOpenChapterPalette(): void;
  /**
   * A bare Esc inside a chapter document, handed to the reader so the same
   * one-layer-per-press order applies wherever focus happens to be.
   */
  onEscape(): void;
}

function isChapterDarkTheme(doc: Document): boolean {
  if (doc.documentElement?.getAttribute(DARK_MEDIA_ACTIVE_ATTR) === "1") return true;
  try {
    const scheme = doc.defaultView?.getComputedStyle?.(doc.documentElement)?.colorScheme;
    if (scheme && scheme.includes("dark") && !scheme.includes("light")) return true;
  } catch {
    // Ignore style lookup failures on detached or test documents.
  }
  return false;
}

function canvasHasVisibleContent(canvas: HTMLCanvasElement): boolean {
  try {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return true;
    const stepX = Math.max(1, Math.floor(canvas.width / 32));
    const stepY = Math.max(1, Math.floor(canvas.height / 32));
    let visibleSamples = 0;
    for (let y = Math.floor(stepY / 2); y < canvas.height; y += stepY) {
      for (let x = Math.floor(stepX / 2); x < canvas.width; x += stepX) {
        const [red, green, blue, alpha] = context.getImageData(x, y, 1, 1).data;
        if (alpha > 16 && (red < 246 || green < 246 || blue < 246)) {
          visibleSamples += 1;
          if (visibleSamples >= 3) return true;
        }
      }
    }
    return false;
  } catch {
    // A rendered page whose pixels cannot be sampled is still a valid text-intent target.
    return true;
  }
}

export function useReaderInteractions({
  supportsSelection,
  pendingSelectionMenuRef,
  pendingWordClickRef,
  readerInteractionGenerationRef,
  forceClickSuppressedUntilRef,
  annotationClickDocumentRef,
  touchTapRef,
  doubleClickQuickLookupRef,
  tripleClickQuickSelectRef,
  tripleClickScopeRef,
  chromeOpenRef,
  nativeReaderChrome = false,
  transientOverlayOpenRef,
  onDismissOverlay,
  oneHandModeRef,
  onTapZone,
  cancelPendingSelectionMenu,
  cancelPendingWordClick,
  openLearningInteraction,
  openPreglossCard,
  openSentenceGlossCard,
  openWeaveCard,
  setContextMenu,
  onMissingPdfTextIntent,
  handleZoom,
  handleZoomFit,
  handlePageTurnKeyDown,
  handlePageTurnMouseDown,
  handlePageTurnContextMenu,
  handlePageTurnWheel,
  handleSwipePageTurn,
  handleReaderBinding,
  onReturnJump,
  onOpenSearch,
  onOpenChapterPalette,
  onEscape,
}: ReaderInteractionsOptions) {
  const installDocumentInteractions = useCallback(({
    doc,
    index,
    view,
    bookFormat,
    interactionGeneration,
  }: InstallDocumentInteractionsOptions) => {
    // WebKit answers a long press on text with its own callout (拷贝 / 查询),
    // which would open on top of the menu this file now opens for the same
    // gesture. Only the callout is suppressed — selection itself is
    // `-webkit-user-select`, deliberately untouched, so dragging the handles
    // still works and the reader can still hand a passage to the OS. Scoped by
    // the same media query the `touch:` class variant uses, so a mouse-driven
    // document keeps exactly the behaviour it had.
    if (!doc.getElementById(TOUCH_CALLOUT_STYLE_ID)) {
      const calloutStyle = doc.createElement("style");
      calloutStyle.id = TOUCH_CALLOUT_STYLE_ID;
      calloutStyle.textContent = "@media (pointer: coarse){html{-webkit-touch-callout:none}}";
      (doc.head ?? doc.documentElement).appendChild(calloutStyle);
    }

    const missingPdfTextLayer = () => {
      if (bookFormat !== "pdf") return false;
      const canvas = doc.querySelector("#canvas > canvas") as HTMLCanvasElement | null;
      const textLayer = doc.querySelector(".textLayer") as HTMLElement | null;
      return Boolean(
        canvas
        && canvas.width > 0
        && canvas.height > 0
        && textLayer?.querySelector(".endOfContent")
        && !textLayer.textContent?.trim()
        && canvasHasVisibleContent(canvas),
      );
    };
    const showMissingPdfTextIntent = () => {
      if (!missingPdfTextLayer()) return false;
      onMissingPdfTextIntent(index);
      return true;
    };

    const interactionForSelection = (
      trigger: ReaderInteraction["trigger"],
    ): ReaderInteraction | null => {
      if (!supportsSelection) return null;
      const range = selectedRange(doc);
      if (!range) return null;
      const text = visibleTextOfRange(range).trim();
      const normalizedText = normalizeInteractionText(text);
      const location = view.getCFI(index, cfiRangeOf(range));
      if (!text || !normalizedText || !location) return null;
      const locale = rangeLocale(range, doc.documentElement.lang || undefined);
      const context = contextForRange(range, text);
      return {
        trigger,
        kind: classifySelection(text, locale),
        text,
        normalizedText,
        context,
        sentenceContext: sentenceContextForRange(range, context, locale),
        location,
        anchorRect: viewportRectForRange(range),
        source: "foliate",
        format: bookFormat === "pdf" ? "pdf" : "epub",
        locale,
        ...weaveContextOfRange(range),
      };
    };

    /**
     * The menu for a range the pointer landed on, shaped exactly the way the
     * single-click path shapes it.
     *
     * `viaSelection` is the one thing that varies: a range taken from a
     * selection the reader already had is a selection menu of whatever kind
     * the text classifies as, while a range resolved from the point under the
     * pointer is always the word menu. That distinction is not cosmetic — the
     * reader only counts a dictionary glance towards mastery for the
     * `word-menu` trigger, so it decides whether a lookup on this platform
     * feeds the mastery engine at all.
     */
    const interactionForRange = (
      range: Range,
      viaSelection: boolean,
    ): ReaderInteraction | null => {
      const text = visibleTextOfRange(range).trim();
      const normalizedText = normalizeInteractionText(text);
      const location = view.getCFI(index, cfiRangeOf(range));
      if (!text || !normalizedText || !location) return null;
      const locale = rangeLocale(range, doc.documentElement.lang || undefined);
      const context = contextForRange(range, text);
      return {
        trigger: viaSelection ? "selection-menu" : "word-menu",
        kind: viaSelection ? classifySelection(text, locale) : "word",
        text,
        normalizedText,
        context,
        sentenceContext: sentenceContextForRange(range, context, locale),
        location,
        anchorRect: viewportRectForRange(range),
        source: "foliate",
        format: bookFormat === "pdf" ? "pdf" : "epub",
        locale,
        ...weaveContextOfRange(range),
      };
    };

    let activePointerId: number | null = null;
    let selectionSnapshot: ReaderSelectionSnapshot | null = null;
    let pointerStart: { x: number; y: number } | null = null;
    let pointerMoved = false;
    let selectionNormalizationUntil = 0;
    /**
     * Set once the triple-click handler has put its own range in place at
     * mousedown. The pointerup closing that same click still runs
     * `finalizePointerSelection`, which would re-derive the selection from the
     * document and reschedule the menu on top of the one this gesture just
     * opened — so that one finalize is skipped. Only armed while a pointer is
     * actually down, or the flag would outlive the gesture and swallow the next
     * drag's finalize.
     */
    let tripleClickSelectionHandled = false;
    /**
     * Set when the triple-click handler answered the press, so the `click` that
     * closes it can stand down instead of clearing the menu that handler just
     * opened. Cleared on every pointerdown, so it cannot outlive its gesture.
     */
    let tripleClickOwnsClick = false;
    /**
     * Long press — the touch spelling of right-click.
     *
     * A finger has no second button, so every path into this menu was a
     * `contextmenu` event and a phone could not open it at all. Held here
     * rather than in the tracker: the tracker decides, these three carry the
     * decision through the rest of the gesture.
     */
    const longPress = createLongPressTracker();
    /**
     * The other gesture the same finger might mean. It is fed from the same
     * three listeners as the long press, and the two are wired to rule each
     * other out: a hold that fires cancels the swipe, and a swipe that turns a
     * page has already travelled far past the hold's tolerance.
     */
    const swipe = createSwipeTracker();
    const mediaDoubleTap = createMediaDoubleTapTracker();
    const mobileTap = createMobileTapGestureController();
    let overlayOpenAtPointerDown = false;
    let dismissedMenuAtPointerDown = false;
    let lastPointerType = "mouse";
    let pendingMediaMenuTapTimer: number | null = null;
    let lastLightboxOpenedAt = 0;
    const cancelPendingMediaMenuTap = () => {
      if (pendingMediaMenuTapTimer !== null) {
        window.clearTimeout(pendingMediaMenuTapTimer);
        pendingMediaMenuTapTimer = null;
      }
    };
    const openLightboxForMedia = (media: LightboxMediaTarget) => {
      mobileTap.reset();
      cancelPendingMediaMenuTap();
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      lastLightboxOpenedAt = performance.now();
      openImageLightbox({
        src: media.src,
        alt: media.alt,
        caption: media.caption,
        isDarkTheme: isChapterDarkTheme(doc),
        darkMediaKind: media.darkMediaKind,
        sourceElement: doc.defaultView?.frameElement ?? (typeof document !== "undefined" ? document.documentElement : null),
      });
    };
    let longPressTimer: number | null = null;
    /**
     * The selection this press started with, taken at pointerdown rather than
     * when the timer fires. WebKit makes its own word selection partway
     * through a long press, so a snapshot read at 500 ms would sometimes find
     * a selection the reader never made — and the menu would open as a
     * "selection menu" on a word, which is the shape that does *not* count a
     * dictionary glance. Read before the finger has been down long enough for
     * WebKit to have done anything, the answer is the reader's alone.
     */
    let longPressSnapshot: ReaderSelectionSnapshot | null = null;
    /** Same job as `tripleClickSelectionHandled`, for the press that held. */
    let longPressSelectionHandled = false;
    const cancelLongPress = () => {
      if (longPressTimer !== null) {
        window.clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      longPress.cancel();
    };
    const scheduleSelectionMenu = (delay = 150, includeWord = false) => {
      cancelPendingSelectionMenu();
      pendingSelectionMenuRef.current = window.setTimeout(() => {
        pendingSelectionMenuRef.current = null;
        if (readerInteractionGenerationRef.current !== interactionGeneration) return;
        const interaction = interactionForSelection("selection-menu");
        if (interaction && (includeWord || interaction.kind !== "word")) {
          openLearningInteraction(interaction);
        }
      }, delay);
    };

    doc.addEventListener("selectionchange", () => {
      if (activePointerId === null && Date.now() >= selectionNormalizationUntil) {
        const range = selectedRange(doc);
        selectionSnapshot = snapshotSelectionRange(range);
        scheduleSelectionMenu();
      }
    });

    const finalizePointerSelection = (pointerId?: number, openMenu = true) => {
      if (
        activePointerId === null
        || (pointerId !== undefined && pointerId !== activePointerId)
      ) return;
      activePointerId = null;
      const completedDrag = pointerMoved;
      pointerStart = null;
      pointerMoved = false;
      if (tripleClickSelectionHandled || longPressSelectionHandled) {
        tripleClickSelectionHandled = false;
        longPressSelectionHandled = false;
        return;
      }
      if (!openMenu || Date.now() < forceClickSuppressedUntilRef.current) {
        cancelPendingSelectionMenu();
        return;
      }
      const range = selectedRange(doc);
      const expanded = range
        ? expandRangeToWordBoundaries(range, doc.documentElement.lang || undefined)
        : null;
      if (expanded) {
        mobileTap.reset();
        selectionNormalizationUntil = Date.now() + 80;
        replaceDocumentSelection(doc, expanded);
        selectionSnapshot = snapshotSelectionRange(expanded);
        scheduleSelectionMenu(30, true);
      } else {
        cancelPendingSelectionMenu();
        if (completedDrag) showMissingPdfTextIntent();
      }
    };

    /**
     * The held press resolved. Deliberately the same two steps the single-click
     * path takes — snapshot first, word under the pointer second — so the menu
     * a phone opens carries the identical interaction a mouse would have
     * produced, down to the trigger the mastery engine reads.
     */
    const openLongPressMenu = (x: number, y: number, target: EventTarget | null) => {
      if (!supportsSelection || isInteractiveReaderTarget(target)) return;
      mobileTap.reset();
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      const selectionRange = rangeFromSelectionSnapshotAtPoint(longPressSnapshot, x, y);
      const range = selectionRange ?? wordRangeAtPoint(
        doc,
        x,
        y,
        doc.documentElement.lang || undefined,
      );
      if (!range) {
        // A held press on a scanned page is the same "there is no text here"
        // question a right-click asks, and gets the same answer.
        if (showMissingPdfTextIntent()) longPress.suppressClick(Date.now());
        return;
      }
      const interaction = interactionForRange(range, Boolean(selectionRange));
      if (!interaction) return;
      // This gesture decided what is selected; the pointerup closing it must
      // not re-derive a selection and reschedule a menu over this one.
      longPressSelectionHandled = true;
      // Same 80 ms window `finalizePointerSelection` uses — replacing the
      // selection fires `selectionchange`, and letting that reschedule would
      // drop back to the word-suppressing default menu.
      selectionNormalizationUntil = Date.now() + 80;
      replaceDocumentSelection(doc, range);
      selectionSnapshot = snapshotSelectionRange(range);
      longPress.suppressClick(Date.now());
      triggerHaptic("light");
      openLearningInteraction(interaction);
    };

    // Snapshot whether a transient overlay was open when the press started
    // inside this chapter iframe, ahead of any host blur/focus dismiss that
    // could clear React state before `click` fires.
    doc.addEventListener("pointerdown", (event: PointerEvent) => {
      dismissedMenuAtPointerDown = false;
      if (event.button === 0 && dismissTopOutsideLayer()) {
        dismissedMenuAtPointerDown = true;
        overlayOpenAtPointerDown = false;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      overlayOpenAtPointerDown = event.button === 0 && Boolean(transientOverlayOpenRef?.current);
    }, true);

    doc.addEventListener("pointerdown", (event: PointerEvent) => {
      if (event.button !== 0) return;
      lastPointerType = event.pointerType || "mouse";
      activePointerId = event.pointerId;
      pointerStart = { x: event.clientX, y: event.clientY };
      pointerMoved = false;
      tripleClickOwnsClick = false;
      // No setPointerCapture here. Chromium (the Windows WebView2) confines a
      // drag selection to the captured element's subtree, and the press lands
      // on a single span: one PDF text-layer line, or one EPUB paragraph. A
      // capture there meant a drag could never leave the line it began on
      // (issue #43). The mouse drag already stays with this frame, and the
      // content/host pointerup and blur listeners below close the gesture.
      cancelPendingSelectionMenu();
      cancelLongPress();
      // Not while text is selected: the finger is most likely on a selection
      // handle, and dragging one across the page is how a reader extends a
      // selection — the one horizontal touch gesture that must never page.
      // Also stand down when foliate's paginator owns native slide dragging
      // (`animated`), so one finger drag never fires both paginator's follow
      // animation and a second `view.next()` mid-drag.
      swipe.cancel();
      const nativeSlideDrag = view.renderer?.localName === "foliate-paginator"
        && Boolean(view.renderer.hasAttribute?.("animated"));
      if (!selectedRange(doc) && !nativeSlideDrag) {
        swipe.begin({
          pointerId: event.pointerId,
          pointerType: event.pointerType,
          isPrimary: event.isPrimary,
          button: event.button,
          x: event.clientX,
          y: event.clientY,
          // One clock for every event this tracker sees, never
          // `event.timeStamp`: that is relative to the time origin of the
          // document the event came from, and foliate's iframe gets a fresh
          // origin on every section load. `wheel-page-turn.ts` carries the
          // same note for the same reason.
        }, performance.now());
      }
      longPressSelectionHandled = false;
      longPressSnapshot = null;
      if (longPress.begin({
        pointerId: event.pointerId,
        pointerType: event.pointerType,
        button: event.button,
        isPrimary: event.isPrimary,
        x: event.clientX,
        y: event.clientY,
      })) {
        longPressSnapshot = snapshotSelectionRange(selectedRange(doc));
        const { pointerId, clientX, clientY, target } = event;
        longPressTimer = window.setTimeout(() => {
          longPressTimer = null;
          if (readerInteractionGenerationRef.current !== interactionGeneration) return;
          if (!longPress.hold(pointerId)) return;
          // The menu is opening under this finger. Whatever it does next is
          // not a page turn — without this, a reader who holds, sees the menu,
          // then drags would page out from under it.
          swipe.cancel(pointerId);
          openLongPressMenu(clientX, clientY, target);
        }, LONG_PRESS.holdMs);
      }
    });
    doc.addEventListener("pointermove", (event: PointerEvent) => {
      // Ahead of the `activePointerId` guard below: a scroll in continuous mode
      // moves a pointer the selection bookkeeping may never have claimed, and
      // that still has to call the hold off.
      if (longPress.move(event.pointerId, event.clientX, event.clientY)) cancelLongPress();
      const turn = swipe.move(event.pointerId, event.clientX, event.clientY, performance.now());
      if (turn) {
        mobileTap.reset();
        handleSwipePageTurn(turn);
      }
      if (event.pointerId !== activePointerId || !pointerStart) return;
      if (Math.hypot(event.clientX - pointerStart.x, event.clientY - pointerStart.y) >= 5) {
        pointerMoved = true;
      }
    });
    doc.addEventListener("pointerup", (event: PointerEvent) => {
      cancelLongPress();
      swipe.cancel(event.pointerId);
      finalizePointerSelection(event.pointerId);
    });
    doc.addEventListener("pointercancel", (event: PointerEvent) => {
      cancelLongPress();
      swipe.cancel(event.pointerId);
      finalizePointerSelection(event.pointerId, false);
    });
    const contentWindow = doc.defaultView;
    const handleContentPointerUp = (event: PointerEvent) => {
      cancelLongPress();
      swipe.cancel(event.pointerId);
      finalizePointerSelection(event.pointerId);
    };
    const handleContentPointerCancel = (event: PointerEvent) => {
      cancelLongPress();
      swipe.cancel(event.pointerId);
      finalizePointerSelection(event.pointerId, false);
    };
    const handleContentBlur = () => {
      if (window.document.hasFocus()) return;
      cancelLongPress();
      finalizePointerSelection(undefined, false);
    };
    const handleHostPointerUp = () => {
      cancelLongPress();
      swipe.cancel();
      finalizePointerSelection();
    };
    const handleHostPointerCancel = () => {
      cancelLongPress();
      swipe.cancel();
      finalizePointerSelection(undefined, false);
    };
    const handleHostBlur = () => {
      cancelLongPress();
      finalizePointerSelection(undefined, false);
    };
    contentWindow?.addEventListener("pointerup", handleContentPointerUp);
    contentWindow?.addEventListener("pointercancel", handleContentPointerCancel);
    contentWindow?.addEventListener("blur", handleContentBlur);
    if (contentWindow && contentWindow !== window) {
      window.addEventListener("pointerup", handleHostPointerUp);
      window.addEventListener("pointercancel", handleHostPointerCancel);
      window.addEventListener("blur", handleHostBlur);
      contentWindow?.addEventListener("unload", () => {
        mobileTap.reset();
        cancelPendingMediaMenuTap();
        window.removeEventListener("pointerup", handleHostPointerUp);
        window.removeEventListener("pointercancel", handleHostPointerCancel);
        window.removeEventListener("blur", handleHostBlur);
      }, { once: true });
    }
    doc.addEventListener("contextmenu", (event: MouseEvent) => {
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      const interaction = interactionForSelection("selection-menu");
      if (!interaction) {
        if (showMissingPdfTextIntent()) {
          event.preventDefault();
          event.stopPropagation();
        }
        return;
      }
      event.preventDefault();
      openLearningInteraction(interaction);
    });
    const preserveSystemForceClick = () => {
      forceClickSuppressedUntilRef.current = Date.now() + 600;
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
    };
    doc.addEventListener("webkitmouseforcedown", preserveSystemForceClick);

    doc.addEventListener("keydown", (event: KeyboardEvent) => {
      if (handleWindowShortcut(event)) return;
      if ((event.target as Element | null)?.closest("input,textarea,select,[contenteditable='true']")) return;
      if (forwardReaderContextMenuKey(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const trigger = bindingFromKeyboardEvent(event);
      if (trigger) {
        const interaction = interactionForSelection("selection-menu");
        if (!interaction && showMissingPdfTextIntent()) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (handleReaderBinding(trigger, interaction)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }
      const zoomCommand = appZoomCommandFor(event);
      // ⌘[ / Ctrl+[ / Alt+← — the jump-history return (P1.3), matching the
      // window-level shortcut below. Always swallowed on match, whether or
      // not there was anything to return to (nothing else claims this combo).
      const isReturnJumpShortcut = (
        ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "[")
        || (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft")
      );
      // ⌘F / Ctrl+F — opens the book search panel (P1.2), matching the
      // window-level shortcut in Reader.tsx. Always swallowed on match.
      const isSearchShortcut = (
        (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        && (event.key === "f" || event.key === "F")
      );
      const isChapterPaletteShortcut = (
        (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        && (event.key === "k" || event.key === "K")
      );
      if (isReturnJumpShortcut) {
        event.preventDefault();
        onReturnJump();
      } else if (isSearchShortcut) {
        event.preventDefault();
        onOpenSearch();
      } else if (isChapterPaletteShortcut) {
        event.preventDefault();
        onOpenChapterPalette();
      } else if (
        event.key === "Escape" && !event.repeat
        && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
      ) {
        event.preventDefault();
        onEscape();
      } else if (zoomCommand) {
        // The book is its own document, and nothing pressed inside it reaches
        // the window listener that answers these keys everywhere else — so the
        // same two rules are applied here rather than forwarded.
        event.preventDefault();
        if (bookFormat === "pdf") {
          if (zoomCommand === "reset") handleZoomFit();
          else handleZoom(zoomCommand === "in" ? 10 : -10);
        } else {
          persistAppZoom(nextAppZoom(readAppZoom(), zoomCommand));
        }
      } else handlePageTurnKeyDown(event);
    });
    doc.addEventListener("mousedown", (event: MouseEvent) => {
      const range = selectedRange(doc);
      if (range) selectionSnapshot = snapshotSelectionRange(range);
      handlePageTurnMouseDown(event);
    }, true);
    doc.addEventListener("contextmenu", handlePageTurnContextMenu, true);
    // Copy gives clean prose: weave English without hidden Chinese anchors,
    // no invisible soft hyphens (\u00AD), no ruby readings (<rt>/<rp>), and no
    // superscript footnote numbers. When nothing needs stripping, let the
    // browser run its native copy path untouched.
    doc.addEventListener("copy", (event: ClipboardEvent) => {
      const range = selectedRange(doc);
      if (!range || !event.clipboardData) return;
      const { text, modified } = extractCleanCopyText(range);
      if (!modified) return;
      event.clipboardData.setData("text/plain", text);
      event.preventDefault();
    });
    doc.addEventListener("wheel", handlePageTurnWheel, { passive: false });
    // Prevent native image drag from hijacking swipe gestures on full-image pages.
    doc.addEventListener("dragstart", (event: DragEvent) => {
      if (isReaderMediaTapTarget(event.target)) event.preventDefault();
    });

    const resolveHostPoint = (event: MouseEvent) => {
      const frameElement = doc.defaultView?.frameElement ?? null;
      const frameRect = frameElement?.getBoundingClientRect();
      if (!frameRect) {
        return { x: event.clientX, y: event.clientY, hasFrame: false };
      }
      return {
        x: frameClientXToHost(event.clientX, frameRect, frameLayoutWidth(doc, frameElement)),
        y: frameClientYToHost(event.clientY, frameRect, frameLayoutHeight(doc, frameElement)),
        hasFrame: true,
      };
    };

    const resolveReaderBox = () => {
      const box = view.getBoundingClientRect();
      if (box.width > 0) return box;
      const width = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 0;
      return { left: 0, right: width, width };
    };

    const resolveAidLookupAction = (event: MouseEvent): (() => void) | null => {
      // A swapped word or sentence opens its card with the Chinese it replaced as the gloss line.
      const rawTarget = event.target as Node | null;
      const targetElement = rawTarget?.nodeType === 1
        ? rawTarget as Element
        : rawTarget?.parentElement ?? null;
      const weaveTarget = targetElement?.closest?.(`[${WEAVE_DATA_ATTRIBUTE}]`)
        ?? doc.elementFromPoint?.(event.clientX, event.clientY)?.closest?.(`[${WEAVE_DATA_ATTRIBUTE}]`)
        ?? null;
      const weaveData = weaveTarget?.getAttribute(WEAVE_DATA_ATTRIBUTE);
      const weaveEnglish = weaveTarget?.querySelector(`[${WEAVE_EN_ATTRIBUTE}]`);
      if (weaveTarget && weaveData && weaveEnglish && openWeaveCard) {
        const tapped = wordRangeAtPoint(doc, event.clientX, event.clientY, "en");
        const resolved = resolveWeaveTap(doc, weaveTarget, weaveEnglish, tapped);
        const interaction = interactionForRange(resolved.range, resolved.wholeSentence);
        if (interaction) {
          const sentenceInteraction = resolved.sentenceRange
            ? (resolved.wholeSentence ? interaction : interactionForRange(resolved.sentenceRange, true) ?? undefined)
            : undefined;
          return () => openWeaveCard(interaction, weaveData, {
            tappedWord: resolved.tappedWord,
            sentenceInteraction,
            wholeSentence: resolved.wholeSentence,
          });
        }
      }
      const preglossTarget = (event.target as Element | null)?.closest?.("[data-pregloss]");
      const preglossData = preglossTarget?.getAttribute("data-pregloss");
      if (preglossTarget && preglossData && openPreglossCard) {
        const range = doc.createRange();
        range.selectNodeContents(preglossTarget);
        const interaction = interactionForRange(range, false);
        if (interaction) {
          const saved = preglossTarget.getAttribute("data-passive-vocab-kind") === "saved";
          const tappedWord = wordRangeAtPoint(
            doc,
            event.clientX,
            event.clientY,
            doc.documentElement.lang || undefined,
          )?.toString() || undefined;
          return () => openPreglossCard(interaction, preglossData, { saved, tappedWord });
        }
      }
      // A sentence's translation line opens its card, anchored at the line.
      const sentenceLine = (event.target as Element | null)?.closest?.(`[${SENTENCE_GLOSS_ATTRIBUTE}]`);
      const sentenceData = sentenceLine?.getAttribute(SENTENCE_GLOSS_ATTRIBUTE);
      if (sentenceLine && sentenceData && openSentenceGlossCard) {
        let sentence = "";
        try {
          sentence = (JSON.parse(sentenceData) as SentenceGlossCardItem).sentence;
        } catch {
          // An unreadable payload opens nothing.
        }
        const range = sentence ? sentenceRangeAfter(sentenceLine, sentence) : null;
        const interaction = range ? interactionForRange(range, true) : null;
        if (interaction) {
          const lineRange = doc.createRange();
          lineRange.selectNode(sentenceLine);
          const anchoredInteraction = { ...interaction, anchorRect: viewportRectForRange(lineRange) };
          return () => openSentenceGlossCard(anchoredInteraction, sentenceData);
        }
      }
      return null;
    };

    // Strict Overlay-Dismiss Shield (capture phase): runs ahead of Foliate's
    // link handlers, `show-annotation` highlights, and word hit-testing so a
    // tap anywhere on the page while chrome or any card/popover/sheet is open
    // ONLY dismisses it — zero word lookup, zero page turn, zero link jump.
    doc.addEventListener("click", (event: MouseEvent) => {
      if (
        event.button !== 0
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || event.shiftKey
      ) return;
      // Swallow synthetic clicks trailing a long-press or triple-click BEFORE
      // the shield so a gesture that just opened a menu never closes it.
      if (longPress.consumeClick(Date.now())) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.detail === 3 && tripleClickOwnsClick) {
        tripleClickOwnsClick = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (dismissedMenuAtPointerDown) {
        dismissedMenuAtPointerDown = false;
        cancelPendingMediaMenuTap();
        mediaDoubleTap.reset();
        cancelPendingWordClick();
        cancelPendingSelectionMenu();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const overlayWasOpen = Boolean(transientOverlayOpenRef?.current || overlayOpenAtPointerDown);
      overlayOpenAtPointerDown = false;
      const chromeIsOpen = Boolean(chromeOpenRef.current);
      if (!chromeIsOpen && !overlayWasOpen && !mobileTap.hasPendingShieldAbsorb()) return;

      const hostPoint = resolveHostPoint(event);
      const outcome = mobileTap.handleActiveShield({
        x: hostPoint.x,
        y: hostPoint.y,
        now: performance.now(),
        chromeOpen: chromeIsOpen,
        transientOverlayOpen: overlayWasOpen,
        onTapZone,
        onDismissOverlay: () => {
          if (onDismissOverlay) return onDismissOverlay() || overlayWasOpen;
          setContextMenu(null);
          return overlayWasOpen;
        },
      });
      if (outcome) {
        cancelPendingMediaMenuTap();
        mediaDoubleTap.reset();
        cancelPendingWordClick();
        cancelPendingSelectionMenu();
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);

    doc.addEventListener("click", (event: MouseEvent) => {
      touchTapRef.current = null;
      if (annotationClickDocumentRef.current === doc) return;
      if (longPress.consumeClick(Date.now())) return;
      if (event.detail === 3 && tripleClickOwnsClick) {
        tripleClickOwnsClick = false;
        return;
      }
      cancelPendingWordClick();
      if (Date.now() < forceClickSuppressedUntilRef.current) return;
      if (
        event.button !== 0
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || event.shiftKey
      ) return;
      const selection = doc.getSelection?.();
      if (selection && !selection.isCollapsed) return;

      // Mobile touch reader (portrait AND phone landscape via top-level host
      // window dimensions, plus iPad via nativeReaderChrome): `1A` center
      // double-tap menu without word-card flash, immediate single-tap
      // whitespace menu with double-tap absorb, and word-first hit-testing
      // across the entire width so tapping a word near either edge always
      // looks it up while tapping blank space turns the page.
      if (isMobileTouchReaderNow() || nativeReaderChrome) {
        const tap: TouchTap = { answered: false };
        touchTapRef.current = tap;
        const hostPoint = resolveHostPoint(event);
        const box = resolveReaderBox();
        const zone = hostPoint.hasFrame
          ? classifyReaderTapInBox(hostPoint.x, box, oneHandModeRef.current)
          : "menu";
        const edgeZone = hostPoint.hasFrame
          ? classifyEdgePageTurnZone(hostPoint.x, box, oneHandModeRef.current)
          : null;
        const media = bookFormat !== "pdf"
          ? resolveLightboxMediaTarget(event.target)
          : null;
        if (media) {
          if (mediaDoubleTap.tap(media.element, event.clientX, event.clientY, performance.now())) {
            event.preventDefault();
            openLightboxForMedia(media);
            return;
          }
          mobileTap.reset();
          if (zone === "menu") {
            cancelPendingMediaMenuTap();
            pendingMediaMenuTapTimer = window.setTimeout(() => {
              pendingMediaMenuTapTimer = null;
              if (readerInteractionGenerationRef.current !== interactionGeneration) return;
              onTapZone("menu");
            }, LIGHTBOX_DOUBLE_TAP_WINDOW_MS);
            return;
          }
          // Left/right tap zones on full-image plates turn pages immediately (PR #449).
          cancelPendingMediaMenuTap();
          onTapZone(zone);
          return;
        }
        if (isInteractiveReaderTarget(event.target)) {
          mobileTap.cancelPendingWordLookup();
          return;
        }

        let lookupAction: (() => void) | null = null;
        const aidAction = resolveAidLookupAction(event);
        if (aidAction) {
          event.preventDefault();
          lookupAction = aidAction;
        } else if (supportsSelection && !isReaderMediaTapTarget(event.target)) {
          const wordRange = wordRangeAtPoint(
            doc,
            event.clientX,
            event.clientY,
            doc.documentElement.lang || undefined,
          );
          const wordInteraction = wordRange ? interactionForRange(wordRange, false) : null;
          if (wordRange && wordInteraction) {
            // No document selection is painted on touch word taps so iOS
            // never leaves blue grab handles lying on the page.
            lookupAction = () => {
              selectionSnapshot = null;
              openLearningInteraction(wordInteraction);
            };
          }
        }

        cancelPendingMediaMenuTap();
        mediaDoubleTap.reset();
        mobileTap.handleContentTap({
          x: hostPoint.x,
          y: hostPoint.y,
          now: performance.now(),
          zone,
          edgeZone,
          hasWordTarget: Boolean(lookupAction),
          onTapZone,
          onWordLookup: () => {
            lookupAction?.();
          },
          canFireDeferredLookup: () => (
            readerInteractionGenerationRef.current === interactionGeneration
            && !tap.answered
            && !chromeOpenRef.current
            && !transientOverlayOpenRef?.current
          ),
        });
        return;
      }

      setContextMenu(null);
      if (isInteractiveReaderTarget(event.target)) return;
      const aidAction = resolveAidLookupAction(event);
      if (aidAction) {
        event.preventDefault();
        aidAction();
        return;
      }
      if (lastPointerType === "touch" && bookFormat !== "pdf") {
        const media = resolveLightboxMediaTarget(event.target);
        if (media) {
          if (mediaDoubleTap.tap(media.element, event.clientX, event.clientY, performance.now())) {
            event.preventDefault();
            openLightboxForMedia(media);
          }
          return;
        }
      }
      if (!supportsSelection) return;
      if (showMissingPdfTextIntent()) return;
      const selectionRange = rangeFromSelectionSnapshotAtPoint(
        selectionSnapshot,
        event.clientX,
        event.clientY,
      );
      const range = selectionRange ?? wordRangeAtPoint(
        doc,
        event.clientX,
        event.clientY,
        doc.documentElement.lang || undefined,
      );
      if (!range) {
        // A click on blank space is a dismissal: drop the selection instead of
        // reaching for whichever word happens to be nearest.
        selectionSnapshot = null;
        doc.getSelection?.()?.removeAllRanges();
        return;
      }
      replaceDocumentSelection(doc, range);
      selectionSnapshot = snapshotSelectionRange(range);
      const interaction = interactionForRange(range, Boolean(selectionRange));
      if (!interaction) return;
      // Immediate, not deferred behind the double-click grace — the tap is
      // the lookup gesture and the card must answer it. A double- or
      // triple-click that follows repaints the card mid-flight; that flicker
      // is the accepted cost of a first click that never waits.
      openLearningInteraction(interaction);
    });
    doc.addEventListener("dblclick", (event: MouseEvent) => {
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      if (
        bookFormat !== "pdf"
        && !(isMobileTouchReaderNow() || nativeReaderChrome)
        && !isInteractiveReaderTarget(event.target)
        && performance.now() - lastLightboxOpenedAt > 350
      ) {
        const media = resolveLightboxMediaTarget(event.target);
        if (media) {
          event.preventDefault();
          event.stopPropagation();
          openLightboxForMedia(media);
          return;
        }
      }
      // On mobile touch readers, center double-tap toggles the chrome menu in
      // the click handler — dblclick must never reopen a word card on top.
      if (isMobileTouchReaderNow() || nativeReaderChrome) return;
      if (!supportsSelection || isInteractiveReaderTarget(event.target)) return;
      if (showMissingPdfTextIntent()) {
        event.preventDefault();
        return;
      }
      // Quick lookup always targets the word under the cursor. Looking up a
      // whole sentence/phrase is the selection menu's job, so a double-click
      // never consults the selection snapshot — that kept the result dependent
      // on when the browser's native word pick happened to land.
      const range = wordRangeAtPoint(
        doc,
        event.clientX,
        event.clientY,
        doc.documentElement.lang || undefined,
      );
      if (!range) return;
      const text = visibleTextOfRange(range).trim();
      const location = view.getCFI(index, cfiRangeOf(range));
      const normalizedText = normalizeInteractionText(text);
      if (!text || !normalizedText || !location) return;
      const locale = rangeLocale(range, doc.documentElement.lang || undefined);
      const context = contextForRange(range, text);
      const interaction: ReaderInteraction = {
        trigger: "word-quick-lookup",
        kind: classifySelection(text, locale),
        text,
        normalizedText,
        context,
        sentenceContext: sentenceContextForRange(range, context, locale),
        location,
        anchorRect: viewportRectForRange(range),
        source: "foliate",
        format: bookFormat === "pdf" ? "pdf" : "epub",
        locale,
        ...weaveContextOfRange(range),
      };
      if (!doubleClickQuickLookupRef.current) {
        if (handleReaderBinding("mouse:double", interaction)) event.preventDefault();
        return;
      }
      event.preventDefault();
      replaceDocumentSelection(doc, range);
      selectionSnapshot = snapshotSelectionRange(range);
      // Deferred, not immediate: a triple-click arrives as a double-click
      // followed by a third click, so looking the word up here would fire on the
      // way to selecting a sentence — the card would open over a selection the
      // reader never asked about. The third click cancels this the same way a
      // double-click cancels the single-click lookup, and the wait is long
      // enough for a third click the system still counts to arrive first.
      pendingWordClickRef.current = window.setTimeout(() => {
        pendingWordClickRef.current = null;
        openLearningInteraction(interaction);
      }, clickCountGraceMs(2, tripleClickQuickSelectRef.current));
    });

    // Triple-click. The browser would select the whole paragraph, but while
    // reading the useful unit is usually one sentence — and because the
    // paragraph is a single DOM node spanning however many columns, the sentence
    // this picks can cross a page the pointer could never have been dragged
    // across. Which of the two it takes is a setting; the paragraph scope goes
    // through the same code rather than deferring to the browser, so the
    // selection lands on real characters and the menu sees the same snapshot.
    //
    // On mousedown rather than click, because WebKit makes its multi-click
    // selection the moment the third press lands: by the time `click` runs the
    // paragraph has already been selected and painted, and `preventDefault`
    // there cannot undo a selection that already happened — the reader saw the
    // word, then the whole paragraph, then our sentence. Preventing the
    // mousedown default stops the paragraph from ever being drawn, leaving the
    // word→sentence step the gesture actually means.
    doc.addEventListener("mousedown", (event: MouseEvent) => {
      if (event.detail !== 3) return;
      // Before any other guard: the second click of this gesture queued a word
      // lookup, and it has to be called off even when this click resolves to no
      // sentence. Otherwise the card still opens and the gesture half-works.
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      // This gesture's own pointerup must not re-derive what was just decided
      // here — see `tripleClickSelectionHandled`.
      tripleClickSelectionHandled = activePointerId !== null;
      if (!supportsSelection || isInteractiveReaderTarget(event.target)) return;
      const locale = doc.documentElement.lang || undefined;
      const range = tripleClickRangeAtPoint(
        doc,
        event.clientX,
        event.clientY,
        tripleClickScopeRef.current,
        locale,
      );
      // Leave the browser's own selection alone rather than clearing it: an
      // unresolvable point should do nothing, not undo what was already there.
      if (!range || !range.toString().trim()) return;

      if (!tripleClickQuickSelectRef.current) {
        // Turned off, the gesture is free to carry a bound action instead. The
        // range still says what that action applies to, even though the reader
        // never sees it selected.
        const text = visibleTextOfRange(range).trim();
        const normalizedText = normalizeInteractionText(text);
        const location = view.getCFI(index, cfiRangeOf(range));
        const context = contextForRange(range, text);
        const interaction: ReaderInteraction | null = normalizedText && location ? {
          trigger: "selection-menu",
          kind: classifySelection(text, locale),
          text,
          normalizedText,
          context,
          sentenceContext: sentenceContextForRange(range, context, locale),
          location,
          anchorRect: viewportRectForRange(range),
          source: "foliate",
          format: bookFormat === "pdf" ? "pdf" : "epub",
          locale,
          ...weaveContextOfRange(range),
        } : null;
        if (handleReaderBinding("mouse:triple", interaction)) event.preventDefault();
        return;
      }

      event.preventDefault();
      tripleClickOwnsClick = true;
      // Same window `finalizePointerSelection` uses: replacing the selection
      // fires a `selectionchange`, and letting that reschedule the menu would
      // drop back to the word-suppressing default. A pointer held down already
      // makes that listener stand down, so this covers the press whose
      // pointerdown never registered — a capture the surface refused, or a
      // synthetic click.
      selectionNormalizationUntil = Date.now() + 80;
      replaceDocumentSelection(doc, range);
      selectionSnapshot = snapshotSelectionRange(range);
      // Nothing else opens it: this handler called off the menu the second click
      // queued, the replacement `selectionchange` is inside the window above,
      // and this gesture's pointerup stands down. includeWord, because a
      // one-word sentence ("Yes.") is still the sentence the reader asked for.
      scheduleSelectionMenu(30, true);
    });

    doc.addEventListener("mousedown", () => {
      const contents = view.renderer?.getContents?.() ?? [];
      for (const { doc: otherDoc } of contents) {
        if (otherDoc && otherDoc !== doc) {
          otherDoc.defaultView?.getSelection()?.removeAllRanges();
        }
      }
    });

    // Dragging a selection to the edge of the page turns it and keeps going.
    //
    // Paginated columns hide everything but the current one, so a sentence
    // running across a page break has a second half the pointer can never reach.
    // The selection itself was never the limitation — the section is one
    // document, and a range across a column boundary is ordinary — so this only
    // has to bring the rest of it into view.
    let turning = false;
    let turnedAt = 0;
    doc.addEventListener("mousemove", (event: MouseEvent) => {
      // Only while dragging with the primary button, which is what separates
      // extending a selection from moving the pointer past the edge.
      if ((event.buttons & 1) === 0 || !supportsSelection) return;
      const selection = doc.defaultView?.getSelection();
      if (!selection || selection.isCollapsed) return;

      // Same mapping as the tap zones above: in paginated flow the chapter
      // document's edge is pages away from the finger, so the edges that turn
      // the page are the visible box's.
      const frameElement = doc.defaultView?.frameElement ?? null;
      const frameRect = frameElement?.getBoundingClientRect();
      if (!frameRect) return;
      const box = view.getBoundingClientRect();
      if (!(box.width > 0)) return;
      const hostX = frameClientXToHost(event.clientX, frameRect, frameLayoutWidth(doc, frameElement));
      const direction = hostX >= box.right - EDGE_TURN_MARGIN_PX
        ? "next"
        : hostX <= box.left + EDGE_TURN_MARGIN_PX
          ? "previous"
          : null;
      if (!direction) return;

      // Rate-limited rather than continuous: a page per frame would fly past
      // whatever the reader was trying to reach.
      const now = performance.now();
      if (turning || now - turnedAt < EDGE_TURN_INTERVAL_MS) return;
      turning = true;
      turnedAt = now;
      void (direction === "next" ? view.next() : view.prev())
        .catch(() => {})
        .finally(() => {
          turning = false;
        });
    });
  }, [
    annotationClickDocumentRef,
    touchTapRef,
    cancelPendingSelectionMenu,
    cancelPendingWordClick,
    chromeOpenRef,
    nativeReaderChrome,
    transientOverlayOpenRef,
    onDismissOverlay,
    oneHandModeRef,
    onTapZone,
    doubleClickQuickLookupRef,
    tripleClickQuickSelectRef,
    tripleClickScopeRef,
    forceClickSuppressedUntilRef,
    handlePageTurnContextMenu,
    handleReaderBinding,
    handlePageTurnKeyDown,
    handlePageTurnMouseDown,
    handlePageTurnWheel,
    handleSwipePageTurn,
    handleZoom,
    handleZoomFit,
    onReturnJump,
    onOpenSearch,
    onOpenChapterPalette,
    onEscape,
    openLearningInteraction,
    openPreglossCard,
    openSentenceGlossCard,
    openWeaveCard,
    pendingSelectionMenuRef,
    pendingWordClickRef,
    readerInteractionGenerationRef,
    setContextMenu,
    onMissingPdfTextIntent,
    supportsSelection,
  ]);

  return installDocumentInteractions;
}
