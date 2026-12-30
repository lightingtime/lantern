import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type { ReaderSettingsState } from "../../components/ReaderSettings";
import {
  getEffectivePageColumns,
  getReaderCapabilities,
  getReaderMeasure,
  getThemeStyles,
  type ReaderCapabilities,
} from "../../components/reader-settings";
import {
  annotationClickShouldNavigate,
  cfiRangeOf,
  classifySelection,
  contextForRange,
  sentenceContextForRange,
  normalizeInteractionText,
  type ReaderInteraction,
} from "../../components/reader-interaction";
import { installCustomFontFacesInDocument } from "../../components/custom-fonts";
import { installBuiltinFontFacesInDocument, installCjkFontFacesInDocument } from "../../components/builtin-fonts";
import { ENHANCED_FONT_FACE_EVENT, installEnhancedFontFaceInChapter } from "../../components/enhanced-fonts";
import { expandWordForms } from "../../components/word-forms";
import { isNarrowPassiveVocabViewport } from "../../components/passive-vocab";
import type { Highlight } from "../../hooks/useBookmarks";
import type { Book } from "../../hooks/useBooks";
import { logIgnoredError } from "../../utils/logIgnoredError";
import { loadFoliateModules } from "./foliate-modules";
import { disposeFoliateViewAfterInitialization } from "./foliate-view-lifecycle";
import {
  logReaderDiagnostic,
  readerEnvironmentSnapshot,
  recordReflowTiming,
  setDiagnosticContext,
} from "../../utils/readerDiagnostics";
import {
  createLazyChapterPaginationMarker,
  type LazyChapterPaginationMarker,
} from "./chapter-pagination";
import { openRemoteBookFile } from "./remote-range-file";
import {
  applyPdfLayout,
  applyReflowLayout,
  getFootnoteCSS,
  getReaderCSS,
} from "./reader-theme";
import { applyDarkMediaGuard, isDarkReaderTheme } from "./dark-media-guard";
import { isAnchorOffPage } from "./answer-fold";
import { placeOnPage } from "./foliate-continuous-source";
import { movedDuringReflow, reflowAnchor, type ReflowHold } from "./reader-reflow-anchor";
import {
  buildFootnoteContentHost,
  clampFootnoteHeight,
  FOOTNOTE_CONTENT_WIDTH,
  FOOTNOTE_POPOVER_MAX_HEIGHT,
  type FootnotePopoverData,
} from "../../components/FootnotePopover";
import {
  drawFoliateAnnotation,
  type FoliateMarker,
  type WordMarkException,
  type WordMarkRule,
} from "./useFoliateAnnotations";
import type {
  FoliateTocItem,
  FoliateView,
  ReaderPageInfo,
  TocChapter,
} from "./foliate-types";
import { paceScreenPosition, type PacePosition } from "./reading-pace";
import { fractionToProgressPercent, sanitizeProgressPercent } from "./progress-readout";
import { readerOpenKey } from "./reader-open-key";
import { restorableLocation } from "./restorable-location";
import type { TouchTap } from "./useReaderInteractions";
import { toReaderOpenError, type ReaderOpenError } from "./reader-open-error";
import {
  markTypographyIndentExceptions,
  markTypographyMediaParagraphs,
  stampPublisherTypography,
} from "./reader-typography";
import { isPhoneFormFactor, platform } from "../../services/platform";
import type { SidePanel, TracesTab } from "./side-panel";

/**
 * Mobile reader page-turn engine selector.
 * - iPhone (`platform.isIOS && isPhoneFormFactor()`) defaults to `"scroll-snap"`
 *   (native UI-process CSS scroll-snap pagination, adaptive 60/120 Hz).
 * - iPad, Android, and desktop stay on `"default"`.
 * - No user-facing Settings UI: internal fallback/override is controlled solely
 *   via `localStorage["lantern-exp-reader-page-turn-engine"]` (explicit `"default"`
 *   disables scroll-snap on iPhone) or `window.__lanternReaderPageTurnEngine(...)`.
 *
 * Backward compatible with Day 5's `lantern-exp-reader-scroll-snap` key.
 */
export type ReaderPageTurnEngine = "default" | "scroll-snap";

export const READER_PAGE_TURN_ENGINE_STORAGE_KEY = "lantern-exp-reader-page-turn-engine";
export const READER_PAGE_TURN_ENGINE_EVENT = "lantern-reader-page-turn-engine-change";
export const READER_SCROLL_SNAP_STORAGE_KEY = "lantern-exp-reader-scroll-snap";
export const READER_SCROLL_SNAP_EVENT = "lantern-reader-scroll-snap-change";

const TRUTHY_FLAG_VALUES = new Set(["1", "true", "on"]);
const FALSY_FLAG_VALUES = new Set(["0", "false", "off"]);

export function getDefaultReaderPageTurnEngine(
  isMobile: boolean = platform.isMobile,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): ReaderPageTurnEngine {
  return isMobile && isIOS && isPhone ? "scroll-snap" : "default";
}

function resolveDefaultStorage(
  storage?: Pick<Storage, "getItem"> | null,
): Pick<Storage, "getItem"> | null {
  if (storage !== undefined) return storage;
  return typeof globalThis !== "undefined" && "localStorage" in globalThis
    ? globalThis.localStorage
    : null;
}

function resolveWritableStorage(
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  if (storage !== undefined) return storage;
  return typeof globalThis !== "undefined" && "localStorage" in globalThis
    ? globalThis.localStorage
    : null;
}

export function getReaderPageTurnEngine(
  isMobile: boolean = platform.isMobile,
  storage?: Pick<Storage, "getItem"> | null,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): ReaderPageTurnEngine {
  if (!isMobile) return "default";
  const fallbackDefault = getDefaultReaderPageTurnEngine(isMobile, isIOS, isPhone);
  try {
    const store = resolveDefaultStorage(storage);
    const unifiedRaw = store?.getItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY);
    if (typeof unifiedRaw === "string") {
      const normalized = unifiedRaw.trim().toLowerCase();
      if (normalized === "scroll-snap" || normalized === "default") {
        return normalized;
      }
    }
    const legacyRaw = store?.getItem(READER_SCROLL_SNAP_STORAGE_KEY);
    if (typeof legacyRaw === "string") {
      const normalized = legacyRaw.trim().toLowerCase();
      if (TRUTHY_FLAG_VALUES.has(normalized)) return "scroll-snap";
      if (FALSY_FLAG_VALUES.has(normalized)) return "default";
    }
    return fallbackDefault;
  } catch {
    return fallbackDefault;
  }
}

export function setReaderPageTurnEngine(
  engine: ReaderPageTurnEngine,
  isMobile: boolean = platform.isMobile,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): ReaderPageTurnEngine {
  const defaultEngine = getDefaultReaderPageTurnEngine(isMobile, isIOS, isPhone);
  try {
    const store = resolveWritableStorage(storage);
    if (engine === "default") {
      store?.removeItem(READER_SCROLL_SNAP_STORAGE_KEY);
      if (defaultEngine !== "default") {
        // Persist explicit `"default"` on iPhone so the hidden fallback switch
        // does not bounce back to the platform default (`"scroll-snap"`).
        store?.setItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY, "default");
      } else {
        store?.removeItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY);
      }
    } else if (engine === "scroll-snap") {
      store?.setItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY, "scroll-snap");
      store?.setItem(READER_SCROLL_SNAP_STORAGE_KEY, "1");
    }
  } catch {
    // Ignore restricted storage errors.
  }
  const active = getReaderPageTurnEngine(isMobile, storage, isIOS, isPhone);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent(READER_PAGE_TURN_ENGINE_EVENT, { detail: { engine: active } }),
      );
      window.dispatchEvent(
        new CustomEvent(READER_SCROLL_SNAP_EVENT, { detail: { enabled: active === "scroll-snap" } }),
      );
    } catch {
      // Ignore synthetic environments without CustomEvent.
    }
  }
  return active;
}

export function resetReaderPageTurnEngine(
  isMobile: boolean = platform.isMobile,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): ReaderPageTurnEngine {
  try {
    const store = resolveWritableStorage(storage);
    store?.removeItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY);
    store?.removeItem(READER_SCROLL_SNAP_STORAGE_KEY);
  } catch {
    // Ignore restricted storage errors.
  }
  const active = getReaderPageTurnEngine(isMobile, storage, isIOS, isPhone);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent(READER_PAGE_TURN_ENGINE_EVENT, { detail: { engine: active } }),
      );
      window.dispatchEvent(
        new CustomEvent(READER_SCROLL_SNAP_EVENT, { detail: { enabled: active === "scroll-snap" } }),
      );
    } catch {
      // Ignore synthetic environments without CustomEvent.
    }
  }
  return active;
}

export function isReaderScrollSnapEnabled(
  isMobile: boolean = platform.isMobile,
  storage?: Pick<Storage, "getItem"> | null,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): boolean {
  return getReaderPageTurnEngine(isMobile, storage, isIOS, isPhone) === "scroll-snap";
}

export function setReaderScrollSnapEnabled(
  enabled: boolean,
  isMobile: boolean = platform.isMobile,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
  isIOS: boolean = platform.isIOS,
  isPhone: boolean = isPhoneFormFactor(),
): boolean {
  const defaultEngine = getDefaultReaderPageTurnEngine(isMobile, isIOS, isPhone);
  try {
    const store = resolveWritableStorage(storage);
    if (enabled) {
      // Preserve legacy Day 5 storage semantics so direct writes to the legacy
      // key remain authoritative when toggled via this helper.
      store?.removeItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY);
      store?.setItem(READER_SCROLL_SNAP_STORAGE_KEY, "1");
    } else {
      store?.removeItem(READER_SCROLL_SNAP_STORAGE_KEY);
      if (defaultEngine === "scroll-snap") {
        store?.setItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY, "default");
      } else if (store?.getItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY) === "scroll-snap") {
        store?.removeItem(READER_PAGE_TURN_ENGINE_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore restricted storage errors.
  }
  const active = isReaderScrollSnapEnabled(isMobile, storage, isIOS, isPhone);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent(READER_SCROLL_SNAP_EVENT, { detail: { enabled: active } }),
      );
      window.dispatchEvent(
        new CustomEvent(READER_PAGE_TURN_ENGINE_EVENT, {
          detail: { engine: getReaderPageTurnEngine(isMobile, storage, isIOS, isPhone) },
        }),
      );
    } catch {
      // Ignore synthetic environments without CustomEvent.
    }
  }
  return active;
}

export function syncRendererScrollSnap(
  renderer: { toggleAttribute?(name: string, force?: boolean): boolean } | null | undefined,
  enabled: boolean = isReaderScrollSnapEnabled(),
): boolean {
  if (!renderer || typeof renderer.toggleAttribute !== "function") return false;
  return renderer.toggleAttribute("scroll-snap", Boolean(enabled));
}

export interface ReflowAnchorState {
  hold: ReflowHold | null;
  /** Inside the synchronous relayout itself. */
  reflowing?: boolean;
  restoring: boolean;
  restoreToken: number;
}

/**
 * The ends of a selection, held as plain values: this follows every step of a
 * drag, and a held `Range` slows each later change to the chapter.
 */
interface KeptSelection {
  index: number;
  startContainer: Node;
  startOffset: number;
  endContainer: Node;
  endOffset: number;
  cfi?: string;
}

/** Shorter than reaching for the menu, longer than a step of a drag. */
const KEPT_SELECTION_SETTLE_MS = 60;

function keptSelectionCfi(view: FoliateView, kept: KeptSelection): string | undefined {
  try {
    const range = kept.startContainer.ownerDocument!.createRange();
    range.setStart(kept.startContainer, kept.startOffset);
    range.setEnd(kept.endContainer, kept.endOffset);
    return range.collapsed ? undefined : view.getCFI(kept.index, cfiRangeOf(range));
  } catch {
    // The marks under it were rebuilt since: there is nothing to go back to.
    return undefined;
  }
}

/**
 * Whether a `relocate` came from laying the page out again, not from the reader
 * moving: the paginator re-anchoring itself, or our own return to the anchor.
 */
export function relocatedByLayout(
  reason: string | undefined,
  state: Pick<ReflowAnchorState, "reflowing" | "restoring">,
): boolean {
  return reason === "anchor" || (reason === "navigation" && Boolean(state.reflowing || state.restoring));
}

/**
 * Runs a synchronous reflow (`setStyles` and/or `applyReflowLayout`) while
 * keeping the reader's original reading anchor locked across consecutive
 * typography or resize relayouts (B-P0-2).
 *
 * Holding `state.hold.anchor` while a previous `goTo(anchor)` restore is still
 * in flight ensures rapid consecutive `A+`/`A-` clicks never mistake an
 * intermediate settled CFI for a user page turn and walk backwards toward the
 * chapter start.
 *
 * `keepVisible` runs once the page is back on the anchor. It brings what the
 * reader selected onto the page when the new, shorter page left it out, and
 * returns nothing when it was there already. The anchor stays the page they
 * were on, so the wider page comes back as it was.
 */
export function runReflowWithAnchorRestore(options: {
  state: ReflowAnchorState;
  enabled: boolean;
  getCurrentCfi: () => string | null | undefined;
  performReflow: () => void;
  goToAnchor: ((anchor: string) => unknown) | undefined;
  keepVisible?: () => Promise<unknown> | undefined;
}): Promise<void> {
  const { state, enabled, getCurrentCfi, performReflow, goToAnchor, keepVisible } = options;
  const anchor = enabled
    ? (state.restoring && state.hold
      ? state.hold.anchor
      : reflowAnchor(state.hold, getCurrentCfi()))
    : null;
  state.reflowing = true;
  try {
    performReflow();
  } finally {
    state.reflowing = false;
  }
  if (!enabled || !anchor) return Promise.resolve();
  const after = getCurrentCfi();
  const hold: ReflowHold = { anchor, settled: after ?? anchor };
  state.hold = hold;
  const token = ++state.restoreToken;
  state.restoring = true;
  const settle = () => {
    if (state.restoreToken === token) state.restoring = false;
    const settled = getCurrentCfi();
    if (state.hold === hold && settled) hold.settled = settled;
  };
  const release = () => {
    if (state.restoreToken === token) state.restoring = false;
  };
  const keep = () => (state.restoreToken === token ? keepVisible?.() : undefined);
  if (movedDuringReflow(anchor, after)) {
    return Promise.resolve(goToAnchor?.(anchor)).then(keep).then(settle).catch(release);
  }
  const kept = keep();
  if (kept) return Promise.resolve(kept).then(settle).catch(release);
  settle();
  return Promise.resolve();
}

function getPdfStartCfi(
  progress: number,
  pageCount: number | null | undefined,
): string | undefined {
  if (!Number.isFinite(progress) || progress <= 0 || !pageCount || pageCount <= 0) return undefined;
  const index = Math.min(
    pageCount - 1,
    Math.max(0, Math.ceil((progress / 100) * pageCount) - 1),
  );
  return `epubcfi(/6/${(index + 1) * 2})`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(code)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface FootnoteLinkEventDetail {
  a: HTMLAnchorElement;
  href: string;
}

interface FootnoteRenderEventDetail {
  view: FoliateView;
  href: string;
  type: string | null;
  hidden: boolean;
  target: Element | null;
}

interface FootnoteHandlerLike extends EventTarget {
  detectFootnotes: boolean;
  // Returns undefined when `a` isn't a footnote reference (default link
  // navigation proceeds as usual). Otherwise it has already called
  // event.preventDefault() and returns a promise that resolves once the
  // nested view's 'render' event has fired.
  handle(
    book: unknown,
    event: CustomEvent<FootnoteLinkEventDetail>,
  ): Promise<void> | undefined;
}

// footnotes.js ships alongside view.js in public/foliate-js (see its
// LANTERN.md), so it comes in through the module bridge rather than a direct
// dynamic import — see `loadFoliateModules`.
function loadFootnoteHandlerCtor(): Promise<new () => FootnoteHandlerLike> {
  return loadFoliateModules()
    .then((modules) => modules.FootnoteHandler as new () => FootnoteHandlerLike);
}

// Tracks the click that is currently waiting on the FootnoteHandler's
// 'before-render'/'render' events, which fire on a single shared handler
// instance rather than per-request. `token` lets a stale pair — from a click
// the user has already superseded by clicking another reference — recognize
// itself and discard its nested view instead of popping up late.
interface PendingFootnote {
  token: number;
  x: number;
  y: number;
  marker: string;
  href: string;
  nestedView: FoliateView | null;
}

interface InstallDocumentInteractionsOptions {
  doc: Document;
  index: number;
  view: FoliateView;
  bookFormat: string;
  interactionGeneration: number;
}

interface UseFoliateViewOptions {
  book: Book | null;
  bookId?: string;
  bookReady: boolean;
  isTextBook: boolean;
  readerRetry: number;
  /**
   * False until this book's settings have been read from the DB. The open
   * sequence bakes in reader settings (PDF scroll mode picks the renderer,
   * font size sizes the first columnize pass), so opening before they land
   * meant opening twice — once with defaults, once for real.
   */
  settingsReady: boolean;
  /**
   * The global `skip_front_matter` choice, read with the rest of the settings
   * for this open (so it is current once `settingsReady` is true).
   */
  skipFrontMatterRef: MutableRefObject<boolean>;
  readerSettings: ReaderSettingsState;
  readerSettingsRef: MutableRefObject<ReaderSettingsState>;
  initialCapabilities: ReaderCapabilities;
  capabilities: ReaderCapabilities;
  onRenditionLayout(layout: string | undefined): void;
  viewRef: MutableRefObject<FoliateView | null>;
  viewerRef: MutableRefObject<HTMLDivElement | null>;
  flushReflowRef?: MutableRefObject<(() => Promise<void>) | null>;
  currentCfiRef: MutableRefObject<string | null>;
  chaptersRef: MutableRefObject<TocChapter[]>;
  readerInteractionGenerationRef: MutableRefObject<number>;
  pendingWordClickRef: MutableRefObject<number | null>;
  annotationClickDocumentRef: MutableRefObject<Document | null>;
  touchTapRef: MutableRefObject<TouchTap | null>;
  contextMenuRequestRef: MutableRefObject<number>;
  zoomRef: MutableRefObject<number | "fit">;
  fitPctRef: MutableRefObject<number>;
  markerStyleRef: MutableRefObject<Parameters<typeof drawFoliateAnnotation>[1]>;
  wordMarkWordsRef: MutableRefObject<string[]>;
  wordMarkExceptionsRef: MutableRefObject<Set<string>>;
  /** The reader's mark lists, read once for the whole open (`useFoliateAnnotations`). */
  ensureMarksLoaded(): Promise<{ rules: WordMarkRule[]; exceptions: WordMarkException[] } | null>;
  autoMarkersRef: MutableRefObject<Map<string, FoliateMarker>>;
  applyAnnotations(reapplyVisible?: boolean): Promise<void>;
  applyPassiveVocabAnnotations(loaded?: { doc: Document; index: number }): void;
  applyFoliateMarkerStyles(): void;
  installDocumentInteractions(options: InstallDocumentInteractionsOptions): void;
  queueReadingProgress(bookId: string, progress: number, cfi: string): void;
  cancelPendingWordClick(): void;
  cancelPendingSelectionMenu(): void;
  openLearningInteraction(interaction: ReaderInteraction): void;
  setBookReady: Dispatch<SetStateAction<boolean>>;
  setReaderError: Dispatch<SetStateAction<ReaderOpenError | null>>;
  /** Jump-history push/fade hooks (P1.3) — see `useJumpHistory`. */
  pushJump: (location: string | null | undefined, label: string) => void;
  getCurrentLabel: () => string;
  notifyLocationChanged: () => void;
  setChapters: Dispatch<SetStateAction<TocChapter[]>>;
  setCurrentChapterIndex: Dispatch<SetStateAction<number>>;
  setCurrentSectionIndex: Dispatch<SetStateAction<number>>;
  setProgress: Dispatch<SetStateAction<number>>;
  setChapterProgress: Dispatch<SetStateAction<number>>;
  setPageInfo: Dispatch<SetStateAction<ReaderPageInfo | null>>;
  setPacePosition: Dispatch<SetStateAction<PacePosition | null>>;
  setActiveVocabCfi: Dispatch<SetStateAction<string | null>>;
  setTracesTab: Dispatch<SetStateAction<TracesTab>>;
  setSidePanel: Dispatch<SetStateAction<SidePanel>>;
  setContextMenu: Dispatch<SetStateAction<ReaderInteraction | null>>;
  setFootnote: Dispatch<SetStateAction<FootnotePopoverData | null>>;
}

function flattenToc(items: unknown[], depth = 0): TocChapter[] {
  const tocHref = (item: Record<string, unknown>): string | undefined => (
    typeof item.href === "string" && item.href !== "" && item.href !== "null"
      ? item.href
      : undefined
  );
  const firstHref = (item: Record<string, unknown>): string | undefined => {
    const href = tocHref(item);
    if (href) return href;
    return Array.isArray(item.subitems)
      ? item.subitems
        .map((child) => firstHref(child as Record<string, unknown>))
        .find((value): value is string => Boolean(value))
      : undefined;
  };
  return items.flatMap((value) => {
    const item = value as Record<string, unknown>;
    const label = item.label;
    return [
      {
        title: typeof label === "string" ? label.trim() : "",
        href: tocHref(item),
        targetHref: firstHref(item),
        depth,
        // `TOCProgress.assignIDs()` (progress.js) stamps this onto `book.toc` during `view.open()`.
        id: typeof item.id === "number" ? item.id : undefined,
      },
      ...(Array.isArray(item.subitems) ? flattenToc(item.subitems, depth + 1) : []),
    ];
  });
}

/**
 * Matches the engine's reported current TOC item (from the `relocate` event,
 * or `getTOCItemOf`) against the flattened chapter list. Prefers the stable
 * `id` foliate-js assigns to every TOC node (`assignIDs()` in progress.js),
 * falling back to href matching for formats or engine versions where no id
 * is available.
 */
function findCurrentChapterIndex(
  chapters: TocChapter[],
  tocItem: FoliateTocItem | undefined,
): number {
  if (!tocItem) return -1;
  if (typeof tocItem.id === "number") {
    const byId = chapters.findIndex((chapter) => chapter.id === tocItem.id);
    if (byId !== -1) return byId;
  }
  if (!tocItem.href) return -1;
  const byHref = chapters.findIndex((chapter) => chapter.href === tocItem.href);
  if (byHref !== -1) return byHref;
  return chapters.findIndex((chapter) => chapter.targetHref === tocItem.href);
}

async function resolveTocSectionIndex(
  book: { resolveHref?: (href: string) => unknown | Promise<unknown> },
  href?: string,
): Promise<number | undefined> {
  if (!href || typeof book.resolveHref !== "function") return undefined;
        try {
    const target = await withTimeout(
      Promise.resolve(book.resolveHref(href)),
      1_500,
      "READER_TOC_RANGE_TIMEOUT",
    );
    const index = target && typeof target === "object"
      ? (target as { index?: unknown }).index
      : undefined;
    return typeof index === "number" && Number.isInteger(index) && index >= 0
      ? index
      : undefined;
  } catch {
    return undefined;
  }
}

async function enrichChaptersWithSectionIndex(
  book: { resolveHref?: (href: string) => unknown | Promise<unknown> },
  chapters: readonly TocChapter[],
  isCancelled: () => boolean,
  batchSize = 16,
): Promise<TocChapter[] | null> {
  const resolved: TocChapter[] = new Array(chapters.length);
  for (let start = 0; start < chapters.length; start += batchSize) {
    if (isCancelled()) return null;
    const end = Math.min(chapters.length, start + batchSize);
    const slice = chapters.slice(start, end);
    const batch = await Promise.all(slice.map(async (chapter) => ({
      ...chapter,
      sectionIndex: await resolveTocSectionIndex(
        book,
        chapter.targetHref ?? chapter.href,
      ),
      sectionFragment: (chapter.targetHref ?? chapter.href)?.split("#")[1] || undefined,
    })));
    for (let i = 0; i < batch.length; i += 1) {
      resolved[start + i] = batch[i];
    }
    if (end < chapters.length && !isCancelled()) {
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 0);
      });
    }
  }
  return isCancelled() ? null : resolved;
}

export function useFoliateView({
  book,
  bookId,
  bookReady,
  isTextBook,
  readerRetry,
  settingsReady,
  skipFrontMatterRef,
  readerSettings,
  readerSettingsRef,
  initialCapabilities,
  capabilities,
  onRenditionLayout,
  viewRef,
  viewerRef,
  flushReflowRef,
  currentCfiRef,
  chaptersRef,
  readerInteractionGenerationRef,
  pendingWordClickRef,
  annotationClickDocumentRef,
  touchTapRef,
  contextMenuRequestRef,
  zoomRef,
  fitPctRef,
  markerStyleRef,
  wordMarkWordsRef,
  wordMarkExceptionsRef,
  ensureMarksLoaded,
  autoMarkersRef,
  applyAnnotations,
  applyPassiveVocabAnnotations,
  applyFoliateMarkerStyles,
  installDocumentInteractions,
  queueReadingProgress,
  cancelPendingWordClick,
  cancelPendingSelectionMenu,
  openLearningInteraction,
  setBookReady,
  setReaderError,
  pushJump,
  getCurrentLabel,
  notifyLocationChanged,
  setChapters,
  setCurrentChapterIndex,
  setCurrentSectionIndex,
  setProgress,
  setChapterProgress,
  setPageInfo,
  setPacePosition,
  setActiveVocabCfi,
  setTracesTab,
  setSidePanel,
  setContextMenu,
  setFootnote,
}: UseFoliateViewOptions) {
  const loadedInteractionDocumentsRef = useRef(new WeakSet<Document>());
  const footnoteRequestRef = useRef(0);
  const applyFoliateMarkerStylesRef = useRef(applyFoliateMarkerStyles);
  const applyPassiveVocabAnnotationsRef = useRef(applyPassiveVocabAnnotations);
  useEffect(() => {
    applyFoliateMarkerStylesRef.current = applyFoliateMarkerStyles;
  }, [applyFoliateMarkerStyles]);
  useEffect(() => {
    applyPassiveVocabAnnotationsRef.current = applyPassiveVocabAnnotations;
  }, [applyPassiveVocabAnnotations]);
  // Chapter documents get the enhanced-pack face at load. Installing or
  // removing the pack mid-read has to reach the chapters already on screen too,
  // or the reader sees nothing change until they navigate twice.
  useEffect(() => {
    const reinstall = () => {
      for (const { doc } of viewRef.current?.renderer?.getContents?.() ?? []) {
        if (doc) installEnhancedFontFaceInChapter(doc);
      }
    };
    window.addEventListener(ENHANCED_FONT_FACE_EVENT, reinstall);
    return () => window.removeEventListener(ENHANCED_FONT_FACE_EVENT, reinstall);
  }, [viewRef]);
  // The rest of the callbacks the opened view calls back into. All of them are
  // invoked from foliate event listeners or from post-open code, never during
  // the open itself, so a ref is enough — and it keeps their identity out of
  // the open effect's dependencies, where it used to force a full re-open.
  const applyAnnotationsRef = useRef(applyAnnotations);
  const installDocumentInteractionsRef = useRef(installDocumentInteractions);
  const queueReadingProgressRef = useRef(queueReadingProgress);
  const onRenditionLayoutRef = useRef(onRenditionLayout);
  useEffect(() => {
    applyAnnotationsRef.current = applyAnnotations;
    installDocumentInteractionsRef.current = installDocumentInteractions;
    queueReadingProgressRef.current = queueReadingProgress;
    onRenditionLayoutRef.current = onRenditionLayout;
  }, [applyAnnotations, installDocumentInteractions, onRenditionLayout, queueReadingProgress]);
  // Size the reader stylesheet was last written with. Tracked because the
  // narrow-viewport shrink can change it on resize alone.
  const appliedFontSizeRef = useRef(readerSettings.fontSize);
  // The location repeated reflows hold to (shared by settings and resize reflows).
  const reflowAnchorStateRef = useRef<ReflowAnchorState>({
    hold: null,
    restoring: false,
    restoreToken: 0,
  });
  // What the reader last selected on this page. Asking about it drops the
  // selection just before the side panel narrows the page.
  const keptSelectionRef = useRef<KeptSelection | null>(null);
  const nameKeptSelection = useCallback(() => {
    const view = viewRef.current;
    const kept = keptSelectionRef.current;
    if (view && kept) kept.cfi ??= keptSelectionCfi(view, kept);
  }, [viewRef]);
  const keepSelectionVisible = useCallback(() => {
    const view = viewRef.current;
    const kept = keptSelectionRef.current;
    if (!view || !kept?.cfi) return undefined;
    if (!isAnchorOffPage(placeOnPage(view, kept.cfi))) return undefined;
    return view.goTo(kept.cfi, { history: false });
  }, [viewRef]);
  // Which passive-vocab presentation the loaded documents were installed with.
  const appliedNarrowViewportRef = useRef(
    isNarrowPassiveVocabViewport(typeof window === "undefined" ? 0 : window.innerWidth),
  );
  const pdfReadingMode = book?.format === "pdf" ? readerSettings.readingMode : null;

  // The file can become available one render before the checking screen
  // gives way to the viewer. A ref write alone would not restart the open.
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const attachViewer = useCallback((node: HTMLDivElement | null) => {
    viewerRef.current = node;
    setContainer(node);
  }, [viewerRef]);

  const openKey = readerOpenKey({
    book,
    isTextBook,
    settingsReady,
    pdfReadingMode,
    readerRetry,
  });

  useEffect(() => {
    if (!openKey || !book || !container || container !== viewerRef.current) return;

    const interactionGeneration = ++readerInteractionGenerationRef.current;
    container.replaceChildren();
    loadedInteractionDocumentsRef.current = new WeakSet<Document>();
    reflowAnchorStateRef.current.hold = null;
    reflowAnchorStateRef.current.restoring = false;
    reflowAnchorStateRef.current.restoreToken += 1;
    setBookReady(false);
    // A retry recreates Foliate without changing the book id. Clear the
    // previous section until the new view emits its first relocate event.
    setCurrentSectionIndex(-1);
    setReaderError(null);
    let cancelled = false;
    // Drops the in-flight transfer the moment this open is superseded, rather
    // than letting a whole book file finish downloading for a view nobody will
    // ever see.
    const fetchAbort = new AbortController();
    let activeView: FoliateView | null = null;
    let activeChapterMarker: LazyChapterPaginationMarker | null = null;
    let firstSectionLoaded = false;
    let lastValidProgress = sanitizeProgressPercent(book.progress, 0);
    let footnoteStagingHost: HTMLDivElement | null = null;
    let openedCapabilities = initialCapabilities;

    const initFoliate = async () => {
      logReaderDiagnostic(
        "reader.open.start",
        `format=${book.format} render=${book.render_format ?? "-"}`,
      );
      logReaderDiagnostic("reader.env", JSON.stringify(readerEnvironmentSnapshot()));
      if (openedCapabilities.supportsWordMarkers && bookId) {
        // The mark store's first read, which the first paint then reuses:
        // the lists are read once per open.
        const marks = await ensureMarksLoaded().catch((error) => {
          logIgnoredError("reader.load-word-marks", error);
          return null;
        });
        const rules = marks?.rules ?? [];
        const exceptions = marks?.exceptions ?? [];
        const ruleWords = rules
          .filter((rule) => rule.enabled)
          .map((rule) => rule.normalized_word);
        wordMarkWordsRef.current = await expandWordForms(
          ruleWords,
          markerStyleRef.current.wordMatchScope === "forms",
        );
        wordMarkExceptionsRef.current = new Set(exceptions
          .filter((exception) => exception.excluded)
          .map((exception) => `${exception.normalized_word}\0${exception.location}`));
      } else {
        wordMarkWordsRef.current = [];
        wordMarkExceptionsRef.current.clear();
      }

      if (!customElements.get("foliate-view")) {
        logReaderDiagnostic("reader.open.script-load-start");
        await withTimeout(new Promise<void>((resolve, reject) => {
          const script = document.createElement("script");
          script.type = "module";
          script.src = "/foliate-js/view.js";
          script.onload = () => resolve();
          script.onerror = () => reject(new Error("Failed to load foliate-js"));
          document.head.appendChild(script);
        }), 15_000, "READER_SCRIPT_TIMEOUT");
        await withTimeout(
          customElements.whenDefined("foliate-view"),
          15_000,
          "READER_ELEMENT_TIMEOUT",
        );
        logReaderDiagnostic("reader.open.script-loaded");
      }
      if (cancelled) return;

      // A footnote handler that won't load costs the popover, not the book:
      // link clicks fall through to the ordinary in-book jump below, which is
      // what they did before footnote support existed.
      let FootnoteHandlerCtor: (new () => FootnoteHandlerLike) | null = null;
      try {
        FootnoteHandlerCtor = await loadFootnoteHandlerCtor();
      } catch (error) {
        logReaderDiagnostic("reader.open.footnotes-unavailable");
        logIgnoredError("reader.footnote-handler-load", error);
      }
      if (cancelled) return;
      const footnoteHandler: FootnoteHandlerLike | null = FootnoteHandlerCtor
        ? new FootnoteHandlerCtor()
        : null;
      // Kept permanently off-screen rather than created per-click:
      // FootnoteHandler loads the chapter section into a temporary nested
      // `<foliate-view>` here, extracts the target footnote into `doc.body`,
      // and then we materialize that extracted DOM into an iframe-free Shadow
      // DOM host so mounting into FootnotePopover never reparents a live
      // `<iframe>` (which reloads the full chapter in Chromium and WebKit).
      footnoteStagingHost = document.createElement("div");
      footnoteStagingHost.style.cssText = "position:fixed; top:0; left:-99999px; "
        + `width:${FOOTNOTE_CONTENT_WIDTH}px; `
        + "visibility:hidden; pointer-events:none;";
      document.body.appendChild(footnoteStagingHost);
      const stagingHost = footnoteStagingHost;

      let pendingFootnote: PendingFootnote | null = null;

      footnoteHandler?.addEventListener("before-render", ((event: CustomEvent<{ view: FoliateView }>) => {
        if (cancelled || !pendingFootnote) return;
        const nestedView = event.detail.view;
        pendingFootnote.nestedView = nestedView;
        nestedView.style.display = "block";
        nestedView.style.width = `${FOOTNOTE_CONTENT_WIDTH}px`;
        nestedView.style.height = `${FOOTNOTE_POPOVER_MAX_HEIGHT}px`;
        stagingHost.appendChild(nestedView);
        // `view.open(book)` (awaited inside FootnoteHandler just before this
        // event) has already resolved, so the renderer exists and is fully
        // opened — safe to configure before goTo() loads the fragment into it.
        // Non-rendering attributes first, `flow` last, so only one reflow
        // happens (mirrors applyReflowLayout's ordering, see reader-theme.ts).
        nestedView.renderer?.setAttribute("gap", "0%");
        nestedView.renderer?.setAttribute("margin", "0%");
        nestedView.renderer?.setStyles?.(getFootnoteCSS(readerSettingsRef.current));
        nestedView.renderer?.setAttribute("flow", "scrolled");
      }) as EventListener);

      footnoteHandler?.addEventListener("render", ((event: CustomEvent<FootnoteRenderEventDetail>) => {
        const { view: nestedView, hidden, target } = event.detail;
        if (!pendingFootnote || pendingFootnote.nestedView !== nestedView) return;
        const current = pendingFootnote;
        pendingFootnote = null;
        // Detach the temporary staging `<foliate-view>` after paginator's
        // synchronous `View#load` continuation completes (removing it inline
        // would null `doc.defaultView` before `getDirection(doc)` runs). Never
        // `.close()` it: it shares the main view's `book` instance.
        const disposeNestedView = () => {
          window.setTimeout(() => nestedView.remove(), 0);
        };
        if (cancelled || footnoteRequestRef.current !== current.token) {
          disposeNestedView();
          return;
        }
        const contents = (nestedView.renderer?.getContents?.() ?? []) as Array<{ doc?: Document }>;
        const doc = contents[0]?.doc;
        const footnoteCss = getFootnoteCSS(readerSettingsRef.current);
        const contentHost = buildFootnoteContentHost(doc, footnoteCss, { hidden, target });
        // Measure the iframe-free Shadow DOM host at the popover's content
        // width (unlike `nestedView`'s iframe, which is still `display: none`
        // during `afterLoad` and always measured 0px).
        stagingHost.appendChild(contentHost);
        const measured = Math.max(
          contentHost.getBoundingClientRect().height,
          contentHost.scrollHeight,
        );
        contentHost.remove();
        disposeNestedView();
        const height = clampFootnoteHeight(measured);
        setFootnote({
          x: current.x,
          y: current.y,
          marker: current.marker,
          href: current.href,
          contentHost,
          contentHeight: height,
        });
      }) as EventListener);

      const view = document.createElement("foliate-view") as FoliateView;
      activeView = view;
      view.style.display = "block";
      view.style.width = "100%";
      view.style.height = "100%";
      if (book.format === "pdf" && readerSettings.readingMode === "scrolling") {
        view.setAttribute("pdf-mode", "scroll");
      }
      container.appendChild(view);
      viewRef.current = view;

      const extension = (book.render_format || book.format || "epub").toLowerCase();
      const mime = {
        epub: "application/epub+zip",
        pdf: "application/pdf",
        mobi: "application/x-mobipocket-ebook",
        azw: "application/x-mobipocket-ebook",
        azw3: "application/x-mobipocket-ebook",
        fb2: "application/x-fictionbook+xml",
        fbz: "application/x-zip-compressed-fb2",
        cbz: "application/vnd.comicbook+zip",
      }[extension] || "application/octet-stream";

      logReaderDiagnostic("reader.open.fetch-start");
      const openedFile = await openRemoteBookFile({
        url: convertFileSrc(book.file_path),
        extension,
        mime,
        fileName: `book.${extension}`,
        signal: fetchAbort.signal,
        fetchTimeoutMs: 30_000,
        readTimeoutMs: 30_000,
        onFetchDone: (status, phase) => {
          logReaderDiagnostic("reader.open.fetch-done", `status=${status} phase=${phase}`);
        },
      });
      // Superseded while the file was on the wire. Everything past here is the
      // expensive half of the open — handing it to foliate's `makeBook` — and
      // it is exactly the half that used to run concurrently with the
      // replacement open and race it.
      if (cancelled) {
        logReaderDiagnostic("reader.open.superseded", "at=file-read");
        return;
      }
      const file = openedFile.file;
      logReaderDiagnostic(
        "reader.open.view-open-start",
        `bytes=${file.size} mime=${mime} mode=${openedFile.mode}`,
      );
      await withTimeout(view.open(file), 45_000, "READER_OPEN_TIMEOUT");
      if (cancelled) return;
      logReaderDiagnostic("reader.open.view-open-done");
      const renditionLayout = typeof view.book?.rendition?.layout === "string"
        ? view.book.rendition.layout
        : undefined;
      openedCapabilities = getReaderCapabilities(extension, renditionLayout);
      onRenditionLayoutRef.current(renditionLayout);

      // Build the chapter-start marker lazily without blocking first paint:
      // `load` resolves only the opening section's TOC entries on demand, while
      // the remaining TOC entries resolve progressively after `setBookReady`.
      let markChapterStarts: (doc: Document, index: number) => number;
      if (!openedCapabilities.supportsReflowSettings) {
        // Fixed-layout books (PDF, pre-paginated EPUB) have no columns for a
        // chapter-start break to act on, so the markers would change nothing
        // on screen.
        logReaderDiagnostic("reader.open.chapter-marker-skipped", "fixed-layout");
        markChapterStarts = () => 0;
      } else {
        const lazyMarker = createLazyChapterPaginationMarker(view.book, {
          onProgress: (done, total) => {
            setDiagnosticContext("chapter.resolve", `${done}/${total}`);
          },
        });
        activeChapterMarker = lazyMarker;
        markChapterStarts = (doc, index) => lazyMarker.mark(doc, index);
      }
      if (cancelled) return;
      if (openedCapabilities.supportsReflowSettings) {
        appliedFontSizeRef.current = applyReflowLayout(
          view,
          readerSettings,
          container.clientWidth,
          container.clientHeight,
        ).fontSize;
        syncRendererScrollSnap(view.renderer);
      } else if (openedCapabilities.supportsSpread) {
        if (book.format === "pdf") {
          applyPdfLayout(view, readerSettings, container.clientWidth, container.clientHeight);
        } else {
          const effectiveColumns = getEffectivePageColumns(
            readerSettings,
            container.clientWidth,
            container.clientHeight,
          );
          view.renderer.setAttribute("max-column-count", String(effectiveColumns));
        }
      }
      if (openedCapabilities.supportsZoom && book.format === "pdf") {
        const savedZoom = localStorage.getItem(`reader-zoom-${bookId}`);
        let zoomAttr = "fit-width";
        if (savedZoom && savedZoom !== "fit") {
          const value = parseInt(savedZoom, 10);
          if (Number.isFinite(value) && value >= 50 && value <= 300) {
            zoomAttr = String(value / 100);
          }
        }
        view.renderer.setAttribute("zoom", zoomAttr);
      }
      if (openedCapabilities.supportsReflowSettings) {
        view.renderer.setStyles?.(getReaderCSS(readerSettings, appliedFontSizeRef.current));
      }

      let initialChapters: TocChapter[] | null = null;
      if (Array.isArray(view.book.toc)) {
        initialChapters = flattenToc(view.book.toc);
        chaptersRef.current = initialChapters;
        setChapters(initialChapters);
      }

      // A location that names nodes its section no longer has (the book's
      // file changed under it) opens that section at its start instead of
      // failing (paginator.js `anchorTarget`); the relocation that follows
      // saves over it. Recorded so a report shows why the reader moved.
      view.renderer?.addEventListener?.("stale-anchor", ((event: CustomEvent) => {
        const { index, error } = event.detail ?? {};
        logReaderDiagnostic(
          "reader.stale-location",
          `section=${index} ${error instanceof Error ? error.message : String(error)}`,
        );
      }) as EventListener);

      view.addEventListener("relocate", ((event: CustomEvent) => {
        const { fraction, section, cfi } = event.detail;
        const tocItem = event.detail.tocItem as FoliateTocItem | undefined;
        // A relayout re-pages the same text: the reader has not read on or
        // back, so neither the progress shown nor the one saved moves.
        const layoutOnly = relocatedByLayout(event.detail.reason, reflowAnchorStateRef.current);
        const nextProgress = fractionToProgressPercent(fraction, lastValidProgress);
        if (!layoutOnly) {
          keptSelectionRef.current = null;
          if (typeof fraction === "number" && Number.isFinite(fraction)) {
            lastValidProgress = nextProgress;
          }
          setProgress(nextProgress);
        }
        const sectionIndex = typeof section?.current === "number" ? section.current : -1;
        if (sectionIndex >= 0) {
          setCurrentSectionIndex(sectionIndex);
        }
        const sectionFractions = view.getSectionFractions?.() ?? [];
        const sectionStart = sectionFractions[sectionIndex];
        const sectionEnd = sectionFractions[sectionIndex + 1];
        const sectionProgress = Number.isFinite(sectionStart)
          && Number.isFinite(sectionEnd)
          && sectionEnd > sectionStart
          && typeof fraction === "number"
          && Number.isFinite(fraction)
          ? (fraction - sectionStart) / (sectionEnd - sectionStart)
          : 0;
        if (!layoutOnly) setChapterProgress(fractionToProgressPercent(sectionProgress, 0));
        currentCfiRef.current = cfi;

        const activeSettings = readerSettingsRef.current;
        // The reading-pace estimate's yardstick: the unrounded position, where
        // this section ends, and how much of the book one screen shows. All
        // three exist in every layout — paginated, scrolled, fixed-layout —
        // so the time-left readouts work in all of them.
        setPacePosition(paceScreenPosition({
          fraction,
          sectionStart,
          sectionEnd,
          renderer: view.renderer,
          reflowable: openedCapabilities.supportsReflowSettings,
          scrolled: activeSettings.readingMode !== "paginated",
        }));
        if (openedCapabilities.supportsReflowSettings && activeSettings.readingMode === "paginated") {
          const current = Number(view.renderer?.page);
          // `view.renderer.pages` is foliate's *current-chapter* page count —
          // it is rebuilt by the paginator on every chapter load, so it is
          // only ever "how many screens the chapter now open takes", never
          // the whole book. Fine for the page-number readout below, which is
          // explicitly chapter-scoped (see `useProgressReadout.ts`'s
          // in-chapter remaining-pages math for the same convention). Wrong
          // as a §2.2 auto-finish denominator, which used to be sourced from
          // this same value — see
          // `reading_behavior::estimate_total_book_screens` on the backend
          // for where that denominator comes from now.
          const total = Math.max(1, Number(view.renderer?.pages) - 2);
          setPageInfo(Number.isFinite(current) && Number.isFinite(total) ? {
            current: Math.max(1, Math.min(total, current)),
            total,
          } : null);
        } else if (book.format === "pdf" && sectionIndex >= 0 && section?.total > 0) {
          const current = sectionIndex + 1;
          const effectiveColumns = getEffectivePageColumns(
            activeSettings,
            container.clientWidth,
            container.clientHeight,
          );
          setPageInfo({
            current,
            visibleEnd: effectiveColumns === 2
              ? Math.min(section.total, current + 1)
              : current,
            total: section.total,
          });
        } else {
          setPageInfo(null);
        }
        // `tocItem` here is the same `TOCProgress.getProgress()` result `getTOCItemOf()` would
        // return, delivered for free on every relocate — no need to call the engine method
        // itself, which re-parses the section document.
        const chapterIndex = findCurrentChapterIndex(chaptersRef.current, tocItem);
        setCurrentChapterIndex(chapterIndex);
        if (bookId && cfi && !layoutOnly) queueReadingProgressRef.current(bookId, nextProgress, cfi);
        // Fires for both jumps and ordinary page turns — the return pill's
        // fade counter (P1.3) only needs to know a location changed, not why.
        notifyLocationChanged();
      }) as EventListener);

      // FootnoteHandler.handle() calls event.preventDefault() itself, and
      // only when it recognizes `a` as a footnote/biblioref/glossref
      // reference (by epub:type, role, or the "superscript near a backlink"
      // heuristic) — every other internal link is untouched and falls
      // through to Foliate's own default #handleLinks jump, exactly as today.
      view.addEventListener("link", ((event: CustomEvent<FootnoteLinkEventDetail>) => {
        const handled = footnoteHandler?.handle(view.book, event);
        if (!handled) {
          // Not a footnote — an ordinary in-book cross-reference link, which
          // Foliate now sends on to its own default `goTo`. That's a real
          // jump away from here, so push before it lands (P1.3).
          pushJump(currentCfiRef.current, getCurrentLabel());
          return;
        }
        const { a, href } = event.detail;
        const rect = a.getBoundingClientRect();
        const frame = a.ownerDocument?.defaultView?.frameElement as HTMLElement | null;
        const frameRect = frame?.getBoundingClientRect();
        const token = ++footnoteRequestRef.current;
        pendingFootnote = {
          token,
          x: rect.left + (frameRect?.left ?? 0),
          y: rect.bottom + (frameRect?.top ?? 0) + 6,
          marker: a.textContent?.trim() ?? "",
          href,
          nestedView: null,
        };
        setFootnote(null);
        handled.catch((error) => {
          logIgnoredError("reader.footnote-render-failed", error);
          if (cancelled || footnoteRequestRef.current !== token) return;
          pendingFootnote = null;
          // The popover itself failed to render, so this falls back to an
          // actual navigation (same as the popover's own "jump to source") —
          // push before it, same as any other jump.
          pushJump(currentCfiRef.current, getCurrentLabel());
          view.goTo(href).catch(() => {});
        });
      }) as EventListener);

      view.addEventListener("load", ((event: CustomEvent) => {
        const { doc, index } = event.detail as { doc: Document; index: number };
        if (!firstSectionLoaded) {
          firstSectionLoaded = true;
          logReaderDiagnostic("reader.open.first-section-loaded", `index=${index}`);
        }
        markChapterStarts(doc, index);
        markTypographyMediaParagraphs(doc);
        markTypographyIndentExceptions(doc);
        stampPublisherTypography(doc);
        installBuiltinFontFacesInDocument(doc);
        // Each chapter is its own document, so every face the reading chain
        // names has to be declared again here — the bundled Latin faces above,
        // the CJK wrappers `CJK_SERIF` / `CJK_SANS` resolve through, the
        // downloadable Chinese pack, and any imported custom font.
        installCjkFontFacesInDocument(doc);
        installEnhancedFontFaceInChapter(doc);
        installCustomFontFacesInDocument(doc);
        applyDarkMediaGuard(
          doc,
          isDarkReaderTheme(readerSettingsRef.current.theme, readerSettingsRef.current.customTheme),
        );
        if (loadedInteractionDocumentsRef.current.has(doc)) return;
        loadedInteractionDocumentsRef.current.add(doc);
        window.requestAnimationFrame(() => {
          applyFoliateMarkerStylesRef.current();
          applyPassiveVocabAnnotationsRef.current({ doc, index });
        });
        let keptSelectionTimer = 0;
        doc.addEventListener("selectionchange", () => {
          const selection = doc.getSelection();
          if (!selection?.rangeCount || selection.isCollapsed) return;
          const { startContainer, startOffset, endContainer, endOffset } = selection.getRangeAt(0);
          const kept: KeptSelection = { index, startContainer, startOffset, endContainer, endOffset };
          keptSelectionRef.current = kept;
          // Glosses and marks repaint by rebuilding these nodes, so name the
          // place as soon as the selection holds still.
          window.clearTimeout(keptSelectionTimer);
          keptSelectionTimer = window.setTimeout(() => {
            if (keptSelectionRef.current === kept) kept.cfi ??= keptSelectionCfi(view, kept);
          }, KEPT_SELECTION_SETTLE_MS);
        });
        // A click that leaves nothing selected lets the old selection go. Not
        // the press itself: a right-click opens the menu on the same selection.
        doc.addEventListener("click", () => {
          if (doc.getSelection()?.isCollapsed ?? true) keptSelectionRef.current = null;
        }, true);
        installDocumentInteractionsRef.current({
          doc,
          index,
          view,
          bookFormat: book.format,
          interactionGeneration,
        });
      }) as EventListener);

      view.addEventListener("create-overlay", (() => {
        if (bookId && openedCapabilities.supportsManualAnnotations) {
          applyAnnotationsRef.current(true).catch(() => {});
        }
      }) as EventListener);
      view.addEventListener("draw-annotation", ((event: CustomEvent) => {
        drawFoliateAnnotation(
          event.detail,
          markerStyleRef.current,
          book.format === "pdf",
          () => {
            const { theme, customTheme } = readerSettingsRef.current;
            return getThemeStyles(theme, customTheme).body;
          },
        );
      }) as EventListener);
      view.addEventListener("show-annotation", ((event: CustomEvent) => {
        cancelPendingWordClick();
        const { value, range } = event.detail;
        const ownerDocument = range?.startContainer?.ownerDocument ?? null;
        annotationClickDocumentRef.current = ownerDocument;
        queueMicrotask(() => {
          if (annotationClickDocumentRef.current === ownerDocument) {
            annotationClickDocumentRef.current = null;
          }
        });
        const marker = autoMarkersRef.current.get(value);
        if (marker?.kind === "vocab" && !marker.tapsThrough) {
          if (!annotationClickShouldNavigate(ownerDocument?.getSelection() ?? null)) return;
          // A touch reached the word first and opened its card, or is about to:
          // the list is this word's answer, so only it stays.
          if (touchTapRef.current) {
            touchTapRef.current.answered = true;
            setContextMenu(null);
          }
          setActiveVocabCfi(marker.sourceLocation ?? value);
          setTracesTab("vocab");
          setSidePanel("traces");
          return;
        }
        if (marker?.kind === "lookup" && range) {
          const rect = range.getBoundingClientRect();
          const iframe = range.startContainer?.ownerDocument?.defaultView?.frameElement as HTMLElement | null;
          const iframeRect = iframe?.getBoundingClientRect();
          const text = range.toString().trim();
          if (!text) return;
          const locale = range.startContainer.ownerDocument?.documentElement.lang || undefined;
          const context = contextForRange(range, text);
          openLearningInteraction({
            trigger: "selection-menu",
            kind: "word",
            text,
            normalizedText: normalizeInteractionText(text),
            context,
            sentenceContext: sentenceContextForRange(range, context, locale),
            location: value,
            anchorRect: {
              left: rect.left + (iframeRect?.left ?? 0),
              top: rect.top + (iframeRect?.top ?? 0),
              right: rect.right + (iframeRect?.left ?? 0),
              bottom: rect.bottom + (iframeRect?.top ?? 0),
              width: rect.width,
              height: rect.height,
            },
            source: "foliate",
            format: book.format === "pdf" ? "pdf" : "epub",
            locale,
          });
          return;
        }
        if (bookId && range) {
          const requestToken = ++contextMenuRequestRef.current;
          setContextMenu(null);
          pendingWordClickRef.current = window.setTimeout(() => {
            pendingWordClickRef.current = null;
            invoke<Highlight[]>("list_highlights", { bookId }).then((highlights) => {
              if (contextMenuRequestRef.current !== requestToken) return;
              const highlight = highlights.find((item) => item.cfi_range === value);
              if (!highlight) return;
              const rect = range.getBoundingClientRect();
              const iframe = range.startContainer?.ownerDocument?.defaultView?.frameElement as HTMLElement | null;
              const iframeRect = iframe?.getBoundingClientRect();
              const text = highlight.text_content?.trim() || range.toString().trim();
              if (!text || contextMenuRequestRef.current !== requestToken) return;
              const locale = range.startContainer.ownerDocument?.documentElement.lang || undefined;
              const context = contextForRange(range, text);
              openLearningInteraction({
                trigger: "selection-menu",
                kind: classifySelection(text, locale),
                text,
                normalizedText: normalizeInteractionText(text),
                context,
                sentenceContext: sentenceContextForRange(range, context, locale),
                location: highlight.cfi_range,
                anchorRect: {
                  left: rect.left + (iframeRect?.left ?? 0),
                  top: rect.top + (iframeRect?.top ?? 0),
                  right: rect.right + (iframeRect?.left ?? 0),
                  bottom: rect.bottom + (iframeRect?.top ?? 0),
                  width: rect.width,
                  height: rect.height,
                },
                source: "foliate",
                format: book.format === "pdf" ? "pdf" : "epub",
                locale,
              });
            }).catch(() => {});
          }, 240);
        }
      }) as EventListener);

      const savedLocation = currentCfiRef.current || book.current_cfi;
      let startLocation: string | undefined = savedLocation || undefined;
      if (!startLocation && book.format === "pdf") {
        startLocation = getPdfStartCfi(
          book.progress,
          view.book?.sections?.length ?? book.pages,
        );
      }
      // A saved position whose section is not in this file would leave a
      // blank page (see restorable-location.ts): drop it and open at the text
      // start below. The first relocation then saves over it.
      if (startLocation && !restorableLocation(
        startLocation,
        (target) => view.resolveNavigation(target),
        view.book?.sections?.length ?? 0,
      )) {
        logReaderDiagnostic("reader.open.saved-location-dropped", startLocation);
        startLocation = undefined;
        currentCfiRef.current = null;
      }
      // On a first open (no saved position), foliate's `showTextStart` jumps to
      // the EPUB `bodymatter`/`text` landmark, skipping front matter (cover,
      // contents, acclaim, foreword…). Most e-readers do this, so it stays the
      // default; users who want to start at the very first section can turn it
      // off via the `skip_front_matter` setting. It comes with the settings
      // this open already read, so the choice takes effect on the next book
      // open. A reader who had a place in this book is past its front matter,
      // so a saved position that cannot be used starts at the text either way.
      const skipFrontMatter = savedLocation ? true : skipFrontMatterRef.current;
      logReaderDiagnostic("reader.open.init-start", `startLocation=${startLocation ?? "-"}`);
      try {
        await withTimeout(
          view.init({ lastLocation: startLocation, showTextStart: !startLocation && skipFrontMatter }),
          45_000,
          "READER_INIT_TIMEOUT",
        );
      } catch (error) {
        // A saved position can still fail while foliate restores it (a
        // restore navigation that hangs until READER_INIT_TIMEOUT, a section
        // that will not load), and a retry would hit the same position again.
        // The book itself may be fine, so open it once at the text start; the
        // first relocation saves over the bad CFI. `showTextStart` navigates
        // explicitly, so a half-finished restore cannot leave it turning a
        // page of the wrong section the way `next()` would.
        if (cancelled || !startLocation) throw error;
        const isTimeout = error instanceof Error && error.message === "READER_INIT_TIMEOUT";
        logIgnoredError(isTimeout ? "reader.init-timeout-retry" : "reader.init-saved-location-retry", error);
        currentCfiRef.current = null;
        await withTimeout(
          view.init({ lastLocation: undefined, showTextStart: true }),
          45_000,
          "READER_INIT_TIMEOUT",
        );
      }
      if (cancelled) return;
      // An out-of-spine target can resolve without loading a document.
      if (extension === "epub" && openedCapabilities.supportsReflowSettings && !firstSectionLoaded) {
        throw new Error("READER_NO_FIRST_SECTION");
      }
      logReaderDiagnostic("reader.open.init-done");
      setBookReady(true);
      logReaderDiagnostic("reader.open.ready");

      // Finish whole-book TOC chapter-marker resolution and TOC sectionIndex
      // enrichment after first paint so large books open without waiting on
      // hundreds of chapters; both abort immediately when the book closes.
      if (activeChapterMarker) {
        const marker = activeChapterMarker;
        logReaderDiagnostic("reader.open.chapter-marker-bg-start");
        void marker.startBackground().then(() => {
          if (!cancelled) logReaderDiagnostic("reader.open.chapter-marker-bg-done");
        });
      }
      if (initialChapters && initialChapters.length > 0) {
        const chaptersToEnrich = initialChapters;
        void enrichChaptersWithSectionIndex(
          view.book,
          chaptersToEnrich,
          () => cancelled,
        ).then((resolved) => {
          if (cancelled || !resolved) return;
          chaptersRef.current = resolved;
          setChapters(resolved);
        });
      }
    };

    const initialization = initFoliate();
    initialization.catch((error) => {
      activeChapterMarker?.cancel();
      if (cancelled) return;
      console.error("Failed to initialize foliate-js:", error);
      logReaderDiagnostic("reader.open.failed", error);
      if (activeView) {
        activeView.remove();
        try {
          activeView.close();
        } catch (closeError) {
          logIgnoredError("reader.close-after-open-failure", closeError);
        }
      }
      if (viewRef.current === activeView) viewRef.current = null;
      setReaderError(toReaderOpenError(error, book.render_format || book.format));
      setBookReady(false);
    });

    return () => {
      cancelled = true;
      fetchAbort.abort();
      activeChapterMarker?.cancel();
      readerInteractionGenerationRef.current += 1;
      cancelPendingWordClick();
      cancelPendingSelectionMenu();
      annotationClickDocumentRef.current = null;
      if (activeView) {
        disposeFoliateViewAfterInitialization(
          activeView,
          initialization,
          (error) => logIgnoredError("reader.close-after-cancel", error),
        );
        if (viewRef.current === activeView) viewRef.current = null;
      }
      // Only `.remove()`, never `.close()` — the staging host's nested view(s)
      // share the main view's `book` instance, and closing one closes it for
      // both (see View.close() in view.js).
      footnoteStagingHost?.remove();
      setFootnote(null);
    };
    // Only a new host or file key should reopen the book. Settings and
    // callback identity changes must not restart an in-flight open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openKey, container]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view?.renderer) return;
    if (capabilities.supportsReflowSettings) {
      const viewport = viewerRef.current ?? view;
      if (readerSettings.readingMode === "paginated") {
        view.renderer.snapToAlignedPage?.();
      }
      // Hold the reading anchor across settings-driven reflows (font size,
      // spacing, margins, columns) just like viewport resizes, so repeated A+
      // / A- clicks keep the active sentence in view instead of walking back
      // toward the chapter start.
      runReflowWithAnchorRestore({
        state: reflowAnchorStateRef.current,
        enabled: bookReady,
        getCurrentCfi: () => currentCfiRef.current,
        performReflow: () => {
          nameKeptSelection();
          // Styles first, layout second: the columnize pass inside
          // applyReflowLayout has to measure the document at its final font size.
          const measure = getReaderMeasure(readerSettings, viewport.clientWidth, viewport.clientHeight);
          appliedFontSizeRef.current = measure.fontSize;
          view.renderer.setStyles?.(getReaderCSS(readerSettings, measure.fontSize));
          applyReflowLayout(view, readerSettings, viewport.clientWidth, viewport.clientHeight);
          syncRendererScrollSnap(view.renderer);
          const dark = isDarkReaderTheme(readerSettings.theme, readerSettings.customTheme);
          for (const { doc } of view.renderer.getContents?.() ?? []) {
            if (doc) applyDarkMediaGuard(doc, dark);
          }
        },
        goToAnchor: (anchor) => view.goTo?.(anchor, { history: false }),
        keepVisible: keepSelectionVisible,
      });
    } else if (capabilities.supportsSpread) {
      if (book?.format === "pdf") {
        const viewport = viewerRef.current ?? view;
        applyPdfLayout(view, readerSettings, viewport.clientWidth, viewport.clientHeight);
      } else {
        const viewport = viewerRef.current ?? view;
        const effectiveColumns = getEffectivePageColumns(
          readerSettings,
          viewport.clientWidth,
          viewport.clientHeight,
        );
        view.renderer.setAttribute("max-column-count", String(effectiveColumns));
      }
    }
  }, [book?.format, bookReady, capabilities, currentCfiRef, keepSelectionVisible, nameKeptSelection, readerSettings, viewRef, viewerRef]);

  useEffect(() => {
    if (!bookReady || !capabilities.supportsReflowSettings || !viewerRef.current) return;
    let frame = 0;
    const viewer = viewerRef.current;
    let lastAppliedSize: { width: number; height: number } | null = null;
    const applyCurrentLayout = (): Promise<void> => {
      const view = viewRef.current;
      if (!view?.renderer) return Promise.resolve();
      if (readerSettingsRef.current.readingMode === "paginated") {
        view.renderer.snapToAlignedPage?.();
      }
      lastAppliedSize = { width: viewer.clientWidth, height: viewer.clientHeight };
      // Foliate re-columnizes synchronously inside these setAttribute calls,
      // so this delta is the real cost of the reflow the user feels on drag.
      const started = performance.now();
      // Hold the location across the relayout using the same anchor-hold
      // controller as settings-driven reflows so resize and typography
      // changes never walk the reader backwards a page at a time.
      const settled = runReflowWithAnchorRestore({
        state: reflowAnchorStateRef.current,
        enabled: true,
        getCurrentCfi: () => currentCfiRef.current,
        performReflow: () => {
          nameKeptSelection();
          // A resize can cross the narrow-viewport threshold, which changes
          // the size the text renders at. Rewriting the stylesheet costs a
          // reflow, so only do it when that resolved size actually moved —
          // and do it before the columnize pass, which has to measure the
          // final size.
          const measure = getReaderMeasure(
            readerSettingsRef.current,
            viewer.clientWidth,
            viewer.clientHeight,
          );
          if (measure.fontSize !== appliedFontSizeRef.current) {
            appliedFontSizeRef.current = measure.fontSize;
            view.renderer.setStyles?.(getReaderCSS(readerSettingsRef.current, measure.fontSize));
          }
          applyReflowLayout(
            view,
            readerSettingsRef.current,
            viewer.clientWidth,
            viewer.clientHeight,
          );
          syncRendererScrollSnap(view.renderer);
          recordReflowTiming(performance.now() - started);
        },
        goToAnchor: (anchor) => view.goTo?.(anchor, { history: false }),
        keepVisible: keepSelectionVisible,
      });
      // Re-sync passive-vocab glosses after any viewer reflow (crossing the
      // narrow-viewport line or resizing columns when toggling a side panel).
      // `installPassiveVocabLayers` memoizes on `screenSize`, column count and
      // narrow-viewport state, so unchanged layouts exit immediately.
      const narrow = isNarrowPassiveVocabViewport(window.innerWidth);
      if (narrow !== appliedNarrowViewportRef.current) {
        appliedNarrowViewportRef.current = narrow;
      }
      applyPassiveVocabAnnotationsRef.current();
      return settled;
    };
    const scheduleLayout = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        void applyCurrentLayout();
      });
    };
    if (flushReflowRef) {
      flushReflowRef.current = () => {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        return applyCurrentLayout();
      };
    }
    const resize = () => {
      if (readerSettingsRef.current.readingMode === "paginated") {
        viewRef.current?.renderer?.snapToAlignedPage?.();
      }
      // While the side panel is dragged the viewer resizes every frame. Skip
      // those intermediate reflows — dragObserver relayouts once when the drag
      // ends (see below), so we never pay for the expensive columnize mid-drag.
      if (viewRef.current?.renderer?.hasAttribute("resize-dragging")) return;
      if (
        lastAppliedSize
        && lastAppliedSize.width === viewer.clientWidth
        && lastAppliedSize.height === viewer.clientHeight
      ) {
        return;
      }
      scheduleLayout();
    };
    const onReducedMotionChange = () => {
      lastAppliedSize = null;
      resize();
    };
    const observer = new ResizeObserver(resize);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    observer.observe(viewer);
    reducedMotion.addEventListener("change", onReducedMotionChange);

    // Relayout the instant the drag ends. Foliate's paginator already
    // re-renders synchronously when `resize-dragging` is removed, but it uses
    // the pre-drag column width; scheduling our own reflow in the same frame
    // overwrites that stale render before it paints — no flash, no 200ms lag.
    const renderer = viewRef.current?.renderer as Element | undefined;
    let dragObserver: MutationObserver | undefined;
    if (renderer) {
      dragObserver = new MutationObserver(() => {
        if (!renderer.hasAttribute("resize-dragging")) {
          lastAppliedSize = null;
          scheduleLayout();
        }
      });
      dragObserver.observe(renderer, {
        attributes: true,
        attributeFilter: ["resize-dragging"],
      });
    }

    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (flushReflowRef) flushReflowRef.current = null;
      observer.disconnect();
      dragObserver?.disconnect();
      reducedMotion.removeEventListener("change", onReducedMotionChange);
    };
  }, [bookReady, capabilities.supportsReflowSettings, currentCfiRef, flushReflowRef, keepSelectionVisible, nameKeptSelection, readerSettingsRef, viewRef, viewerRef]);

  useEffect(() => {
    if (!bookReady || !capabilities.supportsReflowSettings) return;
    const sync = () => {
      syncRendererScrollSnap(viewRef.current?.renderer);
    };
    sync();
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === null
        || event.key === READER_SCROLL_SNAP_STORAGE_KEY
        || event.key === READER_PAGE_TURN_ENGINE_STORAGE_KEY
      ) {
        sync();
      }
    };
    const hostWindow = window as Window & {
      __lanternReaderScrollSnap?: (enabled?: boolean) => boolean;
      __lanternReaderPageTurnEngine?: (engine?: ReaderPageTurnEngine | null) => ReaderPageTurnEngine;
    };
    const devToggle = (enabled?: boolean) => (
      typeof enabled === "boolean"
        ? setReaderScrollSnapEnabled(enabled)
        : isReaderScrollSnapEnabled()
    );
    const devEngineToggle = (engine?: ReaderPageTurnEngine | null) => (
      engine === null
        ? resetReaderPageTurnEngine()
        : engine === "default" || engine === "scroll-snap"
          ? setReaderPageTurnEngine(engine)
          : getReaderPageTurnEngine()
    );
    hostWindow.__lanternReaderScrollSnap = devToggle;
    hostWindow.__lanternReaderPageTurnEngine = devEngineToggle;
    window.addEventListener("storage", onStorage);
    window.addEventListener(READER_SCROLL_SNAP_EVENT, sync);
    window.addEventListener(READER_PAGE_TURN_ENGINE_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(READER_SCROLL_SNAP_EVENT, sync);
      window.removeEventListener(READER_PAGE_TURN_ENGINE_EVENT, sync);
      if (hostWindow.__lanternReaderScrollSnap === devToggle) {
        delete hostWindow.__lanternReaderScrollSnap;
      }
      if (hostWindow.__lanternReaderPageTurnEngine === devEngineToggle) {
        delete hostWindow.__lanternReaderPageTurnEngine;
      }
    };
  }, [bookReady, capabilities.supportsReflowSettings, viewRef]);

  useEffect(() => {
    if (!bookReady || book?.format !== "pdf") return;
    const renderer = viewRef.current?.renderer;
    const foliateBook = viewRef.current?.book;
    if (!renderer || !foliateBook?.getPageSize) return;
    let cancelled = false;
    const update = async () => {
      try {
        const effectiveColumns = getEffectivePageColumns(
          readerSettingsRef.current,
          renderer.clientWidth,
          renderer.clientHeight,
        );
        const first = await foliateBook.getPageSize(0);
        const second = effectiveColumns === 2
          ? await foliateBook.getPageSize(1).catch(() => null)
          : null;
        if (cancelled || !first?.width) return;
        const rowWidth = first.width + (second?.width ?? 0);
        fitPctRef.current = Math.round(
          (Math.max(renderer.clientWidth - 24, 1) / rowWidth) * 100,
        );
      } catch {
        // The book can close while an async page-size read is in flight.
      }
    };
    void update();
    const observer = new ResizeObserver(update);
    observer.observe(renderer);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [
    book?.format,
    bookReady,
    fitPctRef,
    readerSettings.pageColumns,
    readerSettings.readingMode,
    readerSettingsRef,
    viewRef,
  ]);

  useEffect(() => {
    if (!bookReady || book?.format !== "pdf" || !viewerRef.current) return;
    let frame = 0;
    let trailingTimer: number | null = null;
    const viewer = viewerRef.current;
    const relayoutPdf = () => {
      const renderer = viewRef.current?.renderer as (HTMLElement & {
        relayout?: () => void;
      }) | undefined;
      if (!renderer) return;
      const view = viewRef.current;
      if (view) {
        applyPdfLayout(
          view,
          readerSettingsRef.current,
          viewer.clientWidth,
          viewer.clientHeight,
        );
      }
      if (typeof renderer.relayout === "function") {
        renderer.relayout();
        return;
      }
      const zoom = zoomRef.current;
      renderer.setAttribute("zoom", zoom === "fit" ? "fit-width" : String(zoom / 100));
    };
    const observer = new ResizeObserver(() => {
      const renderer = viewRef.current?.renderer;
      if (renderer?.hasAttribute("resize-dragging")) {
        if (frame) {
          cancelAnimationFrame(frame);
          frame = 0;
        }
        if (trailingTimer !== null) window.clearTimeout(trailingTimer);
        const runAfterDrag = () => {
          trailingTimer = null;
          if (viewRef.current?.renderer?.hasAttribute("resize-dragging")) {
            trailingTimer = window.setTimeout(runAfterDrag, 200);
            return;
          }
          relayoutPdf();
        };
        trailingTimer = window.setTimeout(runAfterDrag, 200);
        return;
      }
      if (trailingTimer !== null) {
        window.clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        relayoutPdf();
      });
    });
    observer.observe(viewer);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (trailingTimer !== null) window.clearTimeout(trailingTimer);
      observer.disconnect();
    };
  }, [book?.format, bookReady, readerSettingsRef, viewRef, viewerRef, zoomRef]);

  return attachViewer;
}
