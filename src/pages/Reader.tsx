import { memo, useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, lazy, Suspense } from "react";
import { Presence, PresenceGroup } from "../components/presence";
import type { ComponentProps, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import type DictionaryPanel from "../components/DictionaryPanel";
import type ReaderNotesPanel from "../components/ReaderNotesPanel";
import { useParams, useNavigate, useLocation } from "react-router";
import { stepsOutOfReader } from "../utils/reader-exit";
import { useTranslation } from "react-i18next";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  ArrowLeft,
  BookOpen,
  List,
  AiMark,
  Layers,
  Minus,
  Plus,
  FileWarning,
  Search,
  Type,
  Volume2,
} from "../components/icons.ts";
import BottomSheet from "../components/ui/BottomSheet";
import {
  shouldDismissSheetOnScrimEvent,
  shouldShowSheetCloseShield,
} from "../components/ui/bottom-sheet-drag";
import { SheetHostContext } from "../components/ui/sheet-recede";
import Button from "../components/ui/Button";
import Toast from "../components/ui/Toast";
import AiPanel from "../components/AiPanel";
import ReaderTracesPanel from "../components/ReaderTracesPanel";
import { ReaderPeopleGraph, type GraphSubject } from "../components/people-graph/ReaderPeopleGraph";
import { mayNamePerson } from "../components/xray-card";
import ReaderSettings from "../components/ReaderSettings";
import { openSettings } from "../components/settings-open";
import { listenForSettingsChanged, notifySettingsChanged } from "../components/settings-events";
import {
  getThemeStyles,
  getReaderCapabilities,
  getReaderMeasure,
} from "../components/reader-settings";
import { motionDuration, prefersReducedMotion } from "../components/motion";
import ReaderContextMenu from "../components/ReaderContextMenu";
import OcrReaderHud from "../components/OcrReaderHud";
import TranslationPopover from "../components/TranslationPopover";
import FootnotePopover, { type FootnotePopoverData } from "../components/FootnotePopover";
import TableOfContents from "../components/TableOfContents";
import ReaderChapterPalette from "../components/command-palette/ReaderChapterPalette";
import BookSearchPanel from "../components/BookSearchPanel";
import { parseTocSavedState, type TocSavedState } from "../components/toc-state";
import TextBookReader, {
  type TextBookProgressDetails,
  type TextBookReaderHandle,
} from "../components/TextBookReader";
import ReaderZoneGuide from "../components/ReaderZoneGuide";
import { shouldShowZoneGuide, ZONE_GUIDE_SHOWN_KEY } from "./reader/zone-guide";
import { textLocation, type TextBookDocument } from "../components/text-book-location";
import { citationSearchProbes, type AnchorOutcome, type AnchorTarget } from "./reader/citationNavigation";
import { anchorQuoteCfi } from "./reader/quoteAnchoring";
import {
  parseBookArrival,
  quoteRoute,
  quoteTarget,
  returnRoute,
  type BookOrigin,
} from "./reader/crossBookJump";
import type { CitedSource, QuotedSource } from "../hooks/useAiChat";
import {
  classifySelection,
  detachedInteraction,
  extractSentenceContext,
  isInteractiveReaderTarget,
  normalizeInteractionText,
  selectedRange,
  selectionSentenceContextOf,
  visibleTextOfRange,
  cfiRangeOf,
  rangeLocale,
  sentenceContextForRange,
  serializableRect,
  weaveContextOfRange,
  withInheritedContext,
  wordRangeAtPoint,
  type ReaderInteraction,
  type SelectionSentenceContext,
  type SerializableRect,
} from "../components/reader-interaction";
import { focusWordFor } from "../components/focus-word";
import { type HighlightMutationPlan } from "../components/highlight-ranges";
import { useReadingAssistanceSettings } from "./reader/useReadingAssistanceSettings";
import { useContextMarkState } from "./reader/useContextMarkState";
import { highlightMutationPlan, highlightRemovalPlan } from "./reader/highlight-plans";
import { useLearningCards } from "./reader/useLearningCards";
import { readerMenuAction } from "./reader/menu-actions";
import { getBook, getCachedBook, markFinished, needsPreparation, retryPreparation, type Book } from "../hooks/useBooks";
import { getAllSettings, getBookSettings, saveSetting } from "../hooks/useSettings";
import type { Highlight } from "../hooks/useBookmarks";
import { LearningCardController } from "../components/learning-card";
import { customFontsLoaded } from "../components/custom-fonts";
import { notifyReadingAssistanceSettingsChanged } from "../components/reading-assistance-events";
import { type ReaderActionId } from "../components/reader-bindings";
import {
  runPageTurnTransition,
} from "../components/page-turn-transition";
import {
  getPdfOverlays,
  getReaderThemeVars,
  readerColorScheme,
} from "./reader/reader-theme";
import { ReadingProgressWriter } from "./reader/reading-progress-writer";
import { usePeerProgress } from "./reader/usePeerProgress";
import PeerProgressNotice from "./reader/PeerProgressNotice";
import { flushBookProgress, retainReadingProgress } from "./reader/reader-exit";
import { notifyBookOpenReady, syncBookOpenBackground } from "../utils/book-open-morph";
import { enqueueByKey, highlightsQueueKey, wordMarksQueueKey } from "../utils/write-queue";
import { useBookAvailability } from "./reader/useBookAvailability";
import { useCellularDownloadConsent } from "../hooks/useCellularDownloadConsent";
import { usePageTurnInput } from "./reader/usePageTurnInput";
import { useReaderInteractions, type TouchTap } from "./reader/useReaderInteractions";
import { useSpeech } from "../hooks/useSpeech";
import { READING_ACTIVITY_EVENT, useReadingSessionTracker } from "../hooks/useReadingSessionTracker";
import { useReadingBehaviorTracking } from "./reader/useReadingBehaviorTracking";
import type { FinalizedScreen } from "./reader/reading-behavior";
import { collectWord, saveVocabWord } from "../components/vocab/collect";
import {
  PREGLOSS_CHANGED_EVENT,
  PREGLOSS_DATA_ATTRIBUTE,
  type PreglossItemPayload,
  type PreglossTap,
} from "../components/pregloss";
import SentenceGlossCard, { type SentenceGlossCardAction } from "../components/learning-card/SentenceGlossCard";
import {
  SENTENCE_GLOSS_CHANGED_EVENT,
  isSentenceLookup,
  type SentenceGlossCardItem,
} from "../components/sentence-gloss";
import { WEAVE_CHANGED_EVENT, type WeaveCardItem, type WeaveTapContext } from "../components/weave";
import { useReaderOcr } from "./reader/useReaderOcr";
import {
  useReaderSettingsSync,
} from "./reader/useReaderSettingsSync";
import { measureRenderedTextRect } from "./reader/reader-settings-placement";
import { useWindowFramePersistence } from "./reader/useWindowFramePersistence";
import { useSidePanelResize } from "./reader/useSidePanelResize";
import {
  useFoliateAnnotations,
  type WordMarkRule,
} from "./reader/useFoliateAnnotations";
import { useReadingHighlight } from "./reader/useReadingHighlight";
import ReadingPlaybackBar from "../components/speech/ReadingPlaybackBar";
import { cancelSpeech } from "../components/speech/player";
import type {
  FoliateView,
  TocChapter,
} from "./reader/foliate-types";
import { useFoliateView } from "./reader/useFoliateView";
import { tocUnitKind } from "./reader/chapter-pagination";
import { useReaderNavigation } from "./reader/useReaderNavigation";
import { useJumpHistory } from "./reader/useJumpHistory";
import { toggleSidePanel, type TracesTab } from "./reader/side-panel";
import { useReaderSides } from "./reader/useReaderSides";
import { useDockTransition } from "./reader/useDockTransition";
import {
  createSpreadReflowController,
  shouldRunSpreadReflowTransition,
  type SpreadReflowController,
  type SpreadTransitionSide,
} from "./reader/spread-reflow-transition";
import { useDockMorph } from "./reader/useDockMorph";
import { CARD_INSET, LEFT_CARD_WIDTH, RIGHT_CARD_WIDTH, slotWidth } from "./reader/reader-sides";
import { placeRightCard, type RightCardPlacement } from "./reader/right-card-placement";
import { useLingering } from "./reader/useLingering";
import ReaderRightSide from "./reader/ReaderRightSide";
import { spineSegments } from "./reader/reader-spine";
import ReaderLeftSide from "./reader/ReaderLeftSide";
import { pagesLeftInSection, sanitizeProgressPercent } from "./reader/progress-readout";
import ReaderBookmarkEar from "./reader/ReaderBookmarkEar";
import { canFoldWithPage, foldedEar, isAnchorOffPage } from "./reader/answer-fold";
import { recordArrival, recordJumpBetween } from "../services/reading-trail";
import { clearStashedSelection } from "./reader/stashed-selection";
import {
  chatViewportWithPosition,
  type ChatViewport,
  composerQuoteFromHandoff,
  handoffFromInteraction,
  handoffFromStashedSelection,
  type AiHandoffExtra,
  type AiHandoffPayload,
  type AiHandoffSource,
  type ComposerQuote,
} from "../services/aiHandoff";
import { placeOnPage } from "./reader/foliate-continuous-source";
import { confirmsLeave, escapeStep } from "./reader/reader-escape";
import { isSystemBack } from "../services/android-shell";
import { useChromeFade } from "./reader/useChromeFade";
import { closesOnNavigate, narrowPanel, type ReaderPanelId } from "./reader/narrow-panels";
import {
  isMobileTouchReaderNow,
  resolveNarrowHostTapZone,
  type TapZone,
} from "./reader/tap-zones";
import { isNarrowNow, useIsNarrow } from "../hooks/useIsNarrow";
import { isCoarsePointer, useCoarsePointer } from "../hooks/useCoarsePointer";
import { PanelSelectionContext, type PanelSelectionSource } from "../hooks/usePanelTextSelection";
import {
  fileStatusExplainsFailure,
  isAwaitingRoutedBook,
  toReaderOpenError,
  type ReaderOpenError,
} from "./reader/reader-open-error";
import { parseArrivalPage } from "./reader/arrival-page";
import { useReaderFileDiagnosis } from "./reader/useReaderFileDiagnosis";
import ReaderDiagnosticsPanel from "../components/ReaderDiagnosticsPanel";
import { logIgnoredError } from "../utils/logIgnoredError";
import { copyToClipboard } from "../utils/clipboard";
import { useReaderZoom } from "./reader/useReaderZoom";
import {
  createProgressReadoutStore,
  isMostlyCjkText,
  useLiveProgressReadout,
  type ProgressReadoutSettingsFlags,
  type ProgressReadoutStore,
} from "./reader/useProgressReadout";
import {
  createReaderLiveStore,
  useReaderChromeOpen,
  useReaderLiveSelector,
  useReaderLiveState,
  type ReaderLiveStore,
  type StoreSetStateAction,
} from "./reader/reader-live-store";
import { chaptersToTicks, type ScrubberTick } from "./reader/progress-scrubber-math";
import ProgressScrubber from "../components/ProgressScrubber";
import ReaderExportDialog from "../components/ReaderExportDialog";
import { type ReaderNoteAnchor } from "../components/ReaderNotesPanel";
import { ReaderMarkStoreContext } from "./reader/mark-store-context";
import ContinuousReadAloudToolbar from "../components/ContinuousReadAloudToolbar";
import { useContinuousReadAloud } from "../hooks/useContinuousReadAloud";
import { supportsContinuousReadAloud } from "../components/continuous-read-aloud";
import { platform } from "../services/platform";
import {
  buildNativeReaderChromePayload,
  closeAllNativeReaderPanelsImmediate,
  closeNativeReaderSearchSheetImmediate,
  cssColorToHex,
  hideNativeReaderChromeImmediate,
  isNativeChromeActive,
  presentNativeShareSheet,
  setNativeReaderTheme,
  subscribeNativeReaderChromeAction,
  subscribeNativeReaderScrubberCommit,
  supportsNativeTextShare,
  syncNativeReaderChrome,
} from "../services/native-ios-chrome";
import {
  NativeReaderTocBridge,
  NativeReaderTypographyBridge,
} from "./reader/NativeReaderPanelBridges";
import { NativeReaderSearchBridge } from "./reader/NativeReaderSearchBridge";
import { resolveWideReaderHeaderBoxClass, TOP_INSET_SLIM as TOP_INSET } from "../utils/top-inset";
import Spinner from "../components/ui/Spinner";
import LoadingNote from "../components/ui/LoadingNote";
import { markShelfAutoStatusSeen } from "../hooks/useShelfAutoStatus";

// The reader header reserves room for whatever the OS puts above it. On macOS
// that is the traffic lights, and the reserve doubles as the drag region. On a
// phone it is the status bar and the notch, which `pt-safe-top` reads off the
// viewport rather than guessing at. Same ternary as `Home.tsx` and
// `Sidebar.tsx` — the reader was simply the one surface that never got
// converted, which is why on Windows it alone still reserved 32px for a title
// bar that isn't there.

// Opened only on an explicit "explain" action, never on first paint of the
// reader — so the markdown renderer it needs waits for that action too.
const ExplainPopover = lazy(() => import("../components/ExplainPopover"));

/**
 * Whether a reader viewport resize or orientation change reflows the page
 * enough that pixel-anchored word/gloss popovers would hover over unrelated text.
 */
function shouldDismissAnchoredOverlaysOnResize(
  prev: { width: number; height: number } | null,
  next: { width: number; height: number },
): boolean {
  if (!prev || prev.width <= 0 || prev.height <= 0 || next.width <= 0 || next.height <= 0) {
    return false;
  }
  const orientationFlipped = (prev.width > prev.height) !== (next.width > next.height);
  if (orientationFlipped) return true;
  return Math.abs(next.width - prev.width) >= 48 || Math.abs(next.height - prev.height) >= 80;
}

/**
 * Count the actual navigable leaf chapters in a possibly nested TOC, so books
 * grouped under Part containers (e.g. 2 Parts containing 6 Chapters) report 6
 * instead of 2.
 */
function countTocChapters(
  chapters: readonly Pick<TocChapter, "depth" | "href" | "targetHref">[],
): number {
  if (chapters.length === 0) return 0;
  let navigableLeaves = 0;
  let totalLeaves = 0;
  for (let i = 0; i < chapters.length; i += 1) {
    const hasChildren = i + 1 < chapters.length && chapters[i + 1].depth > chapters[i].depth;
    if (hasChildren) continue;
    totalLeaves += 1;
    if (chapters[i].targetHref || chapters[i].href) navigableLeaves += 1;
  }
  if (navigableLeaves > 0) return navigableLeaves;
  if (totalLeaves > 0) return totalLeaves;
  return chapters.length;
}

function tocKind(chapter: TocChapter) {
  return tocUnitKind({ label: chapter.title });
}

/** Map a nested TOC section back to its nearest non-section reading unit. */
function logicalScopeAnchor(chapters: readonly TocChapter[], index: number): number {
  const current = chapters[index];
  if (!current) return index;
  const currentKind = tocKind(current);
  if (currentKind !== "section" && currentKind !== "unknown") return index;
  for (let candidate = index - 1; candidate >= 0; candidate -= 1) {
    const item = chapters[candidate];
    if (item.depth >= current.depth) continue;
    const kind = tocKind(item);
    if (kind === "structural" || kind === "chapter" || (currentKind === "section" && kind !== "section")) {
      return candidate;
    }
  }
  return index;
}

const appWindow = getCurrentWebviewWindow();
const isStandaloneWindow = appWindow.label.startsWith("reader-");

/**
 * The one line a word menu shows under the dictionary for a word the page
 * already explained: a pregloss meaning, or the Chinese a swap replaced.
 */
interface MenuGloss {
  interaction: ReaderInteraction;
  text: string;
  /** A vocabulary-list word: labelled 生词本, no 「我会了」. */
  saved: boolean;
  /** The line is a swap's original Chinese (labelled 原文). */
  original?: boolean;
  /** A whole swapped English sentence in a Chinese book. */
  sentence?: boolean;
  /** True when tapping whitespace/punctuation inside a swapped sentence opened the whole-sentence menu. */
  wholeSentence?: boolean;
  /** The word under the pointer, looked up when the whole phrase is not in the dictionary. */
  tappedWord?: string;
  /** The meaning 收词 saves with; null saves the way an ordinary word does. */
  saveGloss: string | null;
  /** Save with the sentence the word sits in, not the whole paragraph. */
  saveSentence?: boolean;
  /** Tells the backend whether the reader knows the menu's primary target. */
  feedback: ((known: boolean, source: "know_button" | "lookup") => Promise<unknown>) | null;
  /** Marks a swapped English sentence known ("这句我会了"), independent of tapped-word actions. */
  knowSentence?: () => Promise<unknown>;
  /** Explains the whole swapped English sentence ("讲整句") from a tapped word's dictionary card. */
  explainSentence?: () => void;
}

export default function Reader() {
  const { bookId } = useParams();
  return <ReaderSession key={bookId} bookId={bookId} />;
}

// A route change must replace every transient interaction before children can
// observe the destination book, including cards whose effects write notes.
function ReaderSession({ bookId }: { bookId?: string }) {
  // The cover → reader transition captures whatever this first commit paints.
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();
  /**
   * Leaving the reader means going back where you came from, not going to the
   * library. On a desktop the difference is invisible — the sidebar is always
   * there, and one click puts you back in Q&A or Notes. On a phone the sidebar
   * is a drawer, so a hardcoded `navigate("/")` costs three taps to return to a
   * list you were halfway down, and loses your scroll position on the way.
   *
   * `history.state.idx` is the router's own count of entries it has pushed;
   * anything above zero means there is an in-app page underneath this one to
   * pop back to. A cold launch straight into a book — a deep link, a restored
   * session — has no such entry and still lands on the shelf.
   */
  const leaveReader = useCallback(() => {
    hideNativeReaderChromeImmediate();
    closeAllNativeReaderPanelsImmediate();
    closeNativeReaderSearchSheetImmediate();
    const idx = (window.history.state as { idx?: number } | null)?.idx;
    // Over every book a jump stacked on top, not back into the last one.
    const steps = typeof idx === "number" ? stepsOutOfReader(idx) : null;
    if (steps) void navigate(-steps);
    else void navigate("/");
  }, [navigate]);
  const openMainLibrary = useCallback(() => {
    void invoke("open_library_on_main", { filter: "all" }).catch((error) => {
      console.error("Failed to open the main library:", error);
    });
  }, []);
  const [book, setBook] = useState<Book | null>(() => getCachedBook(bookId));
  // The shelf's 「整理好了」 has done its job once the book is open.
  const openedBookId = book?.id;
  useEffect(() => {
    if (openedBookId) markShelfAutoStatusSeen(openedBookId).catch(() => {});
  }, [openedBookId]);
  const [bookTrail, setBookTrail] = useState<BookOrigin[]>([]);
  const previousBook = bookTrail[bookTrail.length - 1];
  const [showQuoteHint, setShowQuoteHint] = useState(false);
  const quoteRequest = useRef(0);
  const [quoteAnchorMissed, setQuoteAnchorMissed] = useState(false);
  const [quoteJumpUnavailable, setQuoteJumpUnavailable] = useState<string | null>(null);
  const isTextBook = book?.render_format === "text";
  const readerFormat = book?.render_format || book?.format;
  const initialCapabilities = useMemo(
    () => getReaderCapabilities(readerFormat),
    [readerFormat],
  );
  const [openedRendition, setOpenedRendition] = useState<{
    bookId?: string;
    layout?: string;
  }>({});
  const capabilities = useMemo(
    () => getReaderCapabilities(
      readerFormat,
      openedRendition.bookId === bookId ? openedRendition.layout : undefined,
    ),
    [bookId, openedRendition, readerFormat],
  );
  const handleRenditionLayout = useCallback((layout: string | undefined) => {
    setOpenedRendition({ bookId, layout });
  }, [bookId]);
  const supportsSelection = capabilities.supportsSelection;
  const supportsManualAnnotations = capabilities.supportsManualAnnotations;
  const supportsWordMarkers = capabilities.supportsWordMarkers;
  const passiveVocabAvailable = readerFormat?.toLowerCase() === "epub"
    && capabilities.supportsReflowSettings
    && supportsWordMarkers;
  const continuousReadAloudAvailable = supportsContinuousReadAloud(
    readerFormat,
    capabilities.supportsReflowSettings,
  );
  const supportsCfiNavigation = capabilities.supportsCfiNavigation;
  const [loading, setLoading] = useState(true);
  // The routed book whose metadata lookup failed (or found nothing), so the
  // reader stops waiting for it and says it can't be found.
  const [failedBookId, setFailedBookId] = useState<string | null>(null);
  // Width, not input type. A 900px iPad still has room to dock a panel beside
  // the page; a macOS window dragged to phone width does not. `useIsNarrow`
  // asks the same `min-width: 48rem` question `md:` asks, so the JavaScript
  // decisions below and the breakpoint-gated classes can never disagree about
  // where the reader changes shape.
  const isNarrow = useIsNarrow();
  // Native iOS & iPadOS Liquid Glass reader chrome (replaces Web raised bars
  // on iPhone and the desktop Web header on iPad wide / Split View).
  const useNativeReaderChrome = isNativeChromeActive();
  // Both sides of the page, as the 「浮笺」 cards see them; `tocOpen`,
  // `searchOpen` and `sidePanel` are derived from it. See `useReaderSides`.
  const {
    sides,
    sidePanel,
    tocOpen,
    searchOpen,
    setSidePanel,
    setTocOpen,
    setSearchOpen,
    peek: peekLeftSide,
    unpeek: endLeftPeek,
    dismissFloating,
    pin: pinSide,
  } = useReaderSides();
  const [tracesTab, setTracesTab] = useState<TracesTab>("chapter");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  /**
   * Whether the phone's chrome is raised over the page.
   *
   * Silent by default: a 40pt top strip and a 24pt readout, both in flow and
   * both a fixed height, and nothing else. Tapping the middle third raises two
   * floating bars carrying everything the header used to hold. They float
   * rather than sit in flow because `<main>` is their flex sibling — growing
   * the header would change the viewport's box, and foliate re-columnizes the
   * whole chapter on a width or height change. See the two bars' own comment.
   */
  const [liveStore] = useState(() => createReaderLiveStore());
  const chromeOpenRef = useRef(false);
  const setChromeOpen = useCallback((action: StoreSetStateAction<boolean>) => {
    liveStore.setChromeOpen(action);
    chromeOpenRef.current = liveStore.getChromeOpen();
  }, [liveStore]);
  // One-handed mode ("both margins advance"). Global, loaded with the rest of
  // the settings below. Two copies of one fact: the ref feeds the tap-zone
  // classifier, which lives in listeners installed once per chapter document
  // and must not re-install on a toggle; the state feeds the one-time zone
  // guide's render, where reading a ref is not allowed.
  const [progressWriter] = useState(() => new ReadingProgressWriter((finishedId) => {
    setBook((current) => current && current.id === finishedId
      ? { ...current, status: "finished", progress: 100 }
      : current);
  }, false));
  const autoSaveRevisionRef = useRef(0);
  const oneHandModeRef = useRef(false);
  // The global `skip_front_matter` choice for this open (see useFoliateView).
  const skipFrontMatterRef = useRef(true);
  const [oneHandMode, setOneHandMode] = useState(false);
  const [edgePeek, setEdgePeek] = useState(true);
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listenForSettingsChanged((values) => {
      if (disposed) return;
      if (values.auto_save !== undefined) {
        autoSaveRevisionRef.current += 1;
        progressWriter.setAutoSave(values.auto_save !== "false");
      }
      // `null` is a deleted row (restore defaults), which means "off".
      if (values.one_hand_mode !== undefined) {
        oneHandModeRef.current = values.one_hand_mode === "true";
        setOneHandMode(values.one_hand_mode === "true");
      }
      if (values.reader_edge_peek !== undefined) setEdgePeek(values.reader_edge_peek !== "false");
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [progressWriter]);
  // `chromeOpenRef` is updated synchronously inside `setChromeOpen`.
  // The one-time tap-zone guide's stored flag. Starts as "true" (= already
  // shown) so nothing flashes before the settings load below reports the real
  // value; `shouldShowZoneGuide` folds in the live conditions at render.
  const [zoneGuideShownFlag, setZoneGuideShownFlag] = useState<string | undefined>("true");
  const dismissZoneGuide = useCallback(() => {
    setZoneGuideShownFlag("true");
    void invoke("set_setting", { key: ZONE_GUIDE_SHOWN_KEY, value: "true" })
      .then(() => notifySettingsChanged({ [ZONE_GUIDE_SHOWN_KEY]: "true" }))
      .catch(() => {});
  }, []);
  // A window dragged past the breakpoint gets the desktop header back, which
  // already carries every one of these controls — leaving the flag set would
  // mean the bars reappear the next time it is dragged narrow, over a page the
  // reader never asked them for. On iOS/iPadOS with native reader chrome, wide
  // iPad viewports share the same summoned chrome state, so keep it intact.
  useEffect(() => {
    if (!isNarrow && !useNativeReaderChrome) setChromeOpen(false);
  }, [isNarrow, setChromeOpen, useNativeReaderChrome]);
  const [xrayInteraction, setXrayInteraction] = useState<ReaderInteraction | null>(null);
  const [graphSubject, setGraphSubject] = useState<GraphSubject | null>(null);
  const closeGraph = useCallback(() => setGraphSubject(null), []);
  const setGraphScope = useCallback((wholeBook: boolean) => {
    setGraphSubject((now) => (now && now.wholeBook !== wholeBook ? { ...now, wholeBook } : now));
  }, []);
  const [graphPick, setGraphPick] = useState<{ name: string } | null>(null);
  useEffect(() => {
    setTracesTab("chapter");
    setXrayInteraction(null);
    setGraphSubject(null);
  }, [bookId]);
  // Bumped on every ⌘F, even while the panel is already open, so it re-focuses/re-selects the input.
  const [searchFocusToken, setSearchFocusToken] = useState(0);

  // One screen, one panel.
  //
  // A wide reader docks the TOC on the left and the AI panel on the right at
  // the same time, so their open state is three independent flags written by a
  // dozen entry points — the toolbar, ⌘F, the selection menu, a vocab marker,
  // router state arriving from another page. A narrow reader has room for one,
  // and asking each of those entry points to also close the other two would
  // mean every future one has to remember. These two effects collapse whatever
  // the callers produced instead, so a caller only ever writes its own flag.
  //
  // They cannot ping-pong: each watches only the flags it does not write, so a
  // steady state re-runs at most one of them and it writes a value already in
  // place, which React drops without a re-render.
  useEffect(() => {
    if (!isNarrow || !sidePanel) return;
    setTocOpen(false);
    setSearchOpen(false);
  }, [isNarrow, sidePanel, setSearchOpen, setTocOpen]);

  useEffect(() => {
    if (!isNarrow || (!tocOpen && !searchOpen)) return;
    setSidePanel(null);
  }, [isNarrow, tocOpen, searchOpen, setSidePanel]);

  // Which of the two right-hand views the narrow sheet last showed, so a
  // sheet sliding away keeps its content instead of emptying mid-fall.
  const [sheetRightView, setSheetRightView] = useState<"ai" | "traces">("ai");
  useEffect(() => {
    if (isNarrow && sidePanel) setSheetRightView(sidePanel);
  }, [isNarrow, sidePanel]);
  const [tocSavedState, setTocSavedState] = useState<TocSavedState | undefined>(undefined);
  const [chapters, setChapters] = useState<TocChapter[]>([]);
  // Chapter/section indices only change across chapter boundaries; ordinary
  // in-chapter page turns keep identical primitive values so `ReaderSession`
  // skips re-rendering while leaf controls read `liveStore` directly.
  const currentChapterIndex = useReaderLiveSelector(liveStore, (s) => s.currentChapterIndex);
  const currentSectionIndex = useReaderLiveSelector(liveStore, (s) => s.currentSectionIndex);
  const [chapterPaletteOpen, setChapterPaletteOpen] = useState(false);
  const currentCfiRef = useRef<string | null>(null);
  // P1.5/P1.6 (click-cycle readout + scrubber) and P1.2 whole-book search cover
  // both EPUBs (via Foliate) and TXT/Markdown books (via TextBookReaderHandle);
  // PDF keeps its own page/zoom readout.
  const supportsScrubber = (book?.render_format || book?.format) === "epub" || isTextBook;
  const supportsSearch = (book?.render_format || book?.format) === "epub" || isTextBook;
  const {
    pushJump,
    popJump,
    notifyLocationChanged,
    visible: jumpHistoryVisible,
    label: jumpHistoryLabel,
  } = useJumpHistory(bookId);
  const [bookReady, setBookReady] = useState(false);
  const [readerError, setReaderError] = useState<ReaderOpenError | null>(null);
  const [readerRetry, setReaderRetry] = useState(0);
  const [textInitialLocation, setTextInitialLocation] = useState<string | null>(null);
  const [textTotalSourceLength, setTextTotalSourceLength] = useState(0);
  // Which book's settings read has finished — success or failure, since a
  // failed read just means the reader opens on defaults. `dbSettingsLoadedRef`
  // deliberately tracks only the success case (it gates per-book override
  // writes); this one gates the foliate open, which must happen either way.
  const [settingsSettledBookId, setSettingsSettledBookId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ReaderInteraction | null>(null);
  // The word menu takes the raised chrome's place. The native bars draw above
  // the page, so a card reaching under them would lose its buttons.
  useEffect(() => {
    if (contextMenu) setChromeOpen(false);
  }, [contextMenu, setChromeOpen]);
  const [selectedNoteAnchor, setSelectedNoteAnchor] = useState<ReaderNoteAnchor | null>(null);
  const passiveVocabToggleRevisionRef = useRef(0);
  const [readerToast, setReaderToast] = useState<string | null>(null);
  /** Where the phone's sheets render: beside the page that recedes, not inside it. */
  const [sheetHost, setSheetHost] = useState<HTMLDivElement | null>(null);
  const [diagnosticsPanelOpen, setDiagnosticsPanelOpen] = useState(false);
  const [showStuckHint, setShowStuckHint] = useState(false);
  const [readerRect, setReaderRect] = useState<SerializableRect | null>(null);
  // What the AI panel is handed: always built by `services/aiHandoff.ts`.
  const [aiContext, setAiQuote] = useState<ComposerQuote | undefined>();
  const [initialChatId, setInitialChatId] = useState<string | undefined>();
  const [aiStreaming, setAiStreaming] = useState(false);
  const [activeVocabCfi, setActiveVocabCfi] = useState<string | null>(null);
  const [translation, setTranslation] = useState<{
    x: number;
    y: number;
    text: string;
    context?: string;
    sentenceContext?: SelectionSentenceContext;
    cfi?: string;
    weaveQuote?: string;
    weaveReplacements?: ReaderInteraction["weaveReplacements"];
    aiSurface?: ReaderInteraction["aiSurface"];
    aiAbout?: string;
    footnote?: string;
  } | null>(null);
  const [customAction, setCustomAction] = useState<{
    interaction: ReaderInteraction;
    action: { name: string; prompt: string };
  } | null>(null);
  /** A new popover for every translation or explanation, so nothing the last
   *  one learned (already saved, a late answer) lands on the next. */
  const [glossSequence, setGlossSequence] = useState(0);
  const [footnote, setFootnote] = useState<FootnotePopoverData | null>(null);
  const {
    readerSettings,
    globalReaderSettings,
    setReaderSettings,
    readerSettingsRef,
    settingsLoadedBookRef: dbSettingsLoadedRef,
    bookOverrides,
    loadReaderSettingsSources,
    handleReaderSettingsChange,
    restoreBookOverrides,
    undoRestoreBookOverrides,
    promoteBookOverrides,
    undoPromoteBookOverrides,
  } = useReaderSettingsSync(bookId);
  const {
    adoptReadingAssistanceSettings,
    autoHighlightLookupsRef,
    doubleClickQuickLookup,
    doubleClickQuickLookupRef,
    learningCardConfig,
    markMatchingWordsRef,
    markerStyle,
    markerStyleRef,
    passiveVocab,
    preglossEnabled,
    weaveEnabled,
    weaveMode,
    weavePercent,
    weavePercentExplicit,
    weaveStyle,
    readerBindings,
    readerBindingsRef,
    sentenceGlossEnabled,
    setMarkerStyle,
    setPassiveVocab,
    showMenuShortcuts,
    tripleClickQuickSelectRef,
    tripleClickScopeRef,
  } = useReadingAssistanceSettings();
  const {
    learningCards,
    topLearningCardId,
    setTopLearningCardId,
    openLearningCard,
    closeLearningCard,
    foldLearningCards,
    unfoldLearningCards,
    setLearningCardLoading,
    selectionMenuRowCount,
  } = useLearningCards({ learningCardConfig, supportsManualAnnotations, onToast: setReaderToast });
  // Below the breakpoint there is no ear, so nothing folds there.
  const foldedCards = foldedEar(isNarrow ? [] : learningCards);
  const earHoldsCards = foldedCards.count > 0;
  const [bindingHud, setBindingHud] = useState<string | null>(null);
  const dismissBindingHud = useCallback(() => setBindingHud(null), []);
  const bindingHudTimerRef = useRef<number | null>(null);
  const lastBindingHudRef = useRef({ message: "", shownAt: 0 });
  useEffect(() => () => {
    if (bindingHudTimerRef.current !== null) window.clearTimeout(bindingHudTimerRef.current);
  }, []);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listen<{ id: string; title: string; author: string }>("book-metadata-changed", (event) => {
      if (event.payload.id !== bookId) return;
      setBook((current) => current ? {
        ...current,
        title: event.payload.title,
        author: event.payload.author,
      } : current);
      if (isStandaloneWindow) appWindow.setTitle(event.payload.title).catch(() => {});
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [bookId]);

  const settingsAnchorRef = useRef<HTMLButtonElement>(null);
  const silentHeaderRef = useRef<HTMLDivElement>(null);
  const silentFooterRef = useRef<HTMLElement>(null);
  const [silentFooterEl, setSilentFooterEl] = useState<HTMLElement | null>(null);
  const attachSilentFooter = useCallback((node: HTMLElement | null) => {
    silentFooterRef.current = node;
    setSilentFooterEl(node);
  }, []);
  const viewerRef = useRef<HTMLDivElement>(null);
  const readerViewportRef = useRef<HTMLElement>(null);
  // The same node as `readerViewportRef`, kept in state so effects can wait for
  // it. A plain ref is not enough: <main> does not exist during the loading
  // return above, so a mount-time effect would find `null` and never look
  // again — which left `readerRect` null for the whole session and made the
  // learning card measure itself against the window instead of the page.
  const [readerViewportEl, setReaderViewportEl] = useState<HTMLElement | null>(null);
  const attachReaderViewport = useCallback((node: HTMLElement | null) => {
    readerViewportRef.current = node;
    setReaderViewportEl(node);
  }, []);
  const viewRef = useRef<FoliateView | null>(null);
  const textBookReaderRef = useRef<TextBookReaderHandle | null>(null);
  // What the selection said just before a finger's selection had to be dropped
  // (see `clearReaderSelection`). The quote survives the highlight so the AI
  // composer can still offer it, until the reader changes chapter. Not on every
  // relocate: docking the AI panel on a wide touch screen reflows the page and
  // fires one, which would drop the quote the moment the composer opens.
  const stashedSelectionRef = useRef<ComposerQuote | undefined>(undefined);
  // Every relocate: flush staged progress atomically into one commit, advance
  // the jump pill's fade count, and let the bookmark ear collect a learning
  // card whose sentence the page turn took away (`answer-fold.ts`).
  const handleLocationChanged = useCallback(() => {
    liveStore.flushRelocate();
    notifyLocationChanged();
    const view = viewRef.current;
    if (!view) return;
    foldLearningCards((interaction) => (
      canFoldWithPage(interaction) && isAnchorOffPage(placeOnPage(view, interaction.location))
    ));
  }, [liveStore, notifyLocationChanged, foldLearningCards]);
  const searchNavigationClosingRef = useRef(false);
  useEffect(() => {
    if (!supportsSearch || !bookReady) return;
    const accent = getReaderThemeVars(readerSettings.theme, readerSettings.customTheme)?.["--color-accent"] ?? "#b4561f";
    viewRef.current?.setSearchAccent(accent);
  }, [bookReady, readerSettings.theme, readerSettings.customTheme, supportsSearch]);
  useEffect(() => {
    if (searchOpen) return;
    if (searchNavigationClosingRef.current) {
      searchNavigationClosingRef.current = false;
      const view = viewRef.current;
      const textReader = textBookReaderRef.current;
      const timer = window.setTimeout(() => {
        if (viewRef.current === view) view?.clearSearch();
        if (textBookReaderRef.current === textReader) textReader?.clearSearch();
      }, 3000);
      return () => window.clearTimeout(timer);
    }
    viewRef.current?.clearSearch();
    textBookReaderRef.current?.clearSearch();
  }, [bookId, searchOpen]);
  // Raw dwell/exposure collection for the future mastery/review engine
  // (docs/impls/archive/reading-driven-mastery-and-review.md) — collection and
  // persistence only, no scoring happens here. See
  // src-tauri/migrations/037_reading_behavior.sql for the schema and
  // src/pages/reader/reading-behavior.ts for the batching logic. Declared
  // early, alongside viewRef, because openLearningInteraction/
  // handleLookupSuccess below need recordReadingOperation.
  const flushReadingBehavior = useCallback(async (screens: FinalizedScreen[]) => {
    await invoke("record_reading_behavior_batch", { screens });
  }, []);
  const currentChapterTitle = currentChapterIndex >= 0 && currentChapterIndex < chapters.length
    ? chapters[currentChapterIndex].title
    : null;
  const {
    recordOperation: recordReadingOperation,
    noteRelocate: noteReadingRelocate,
  } = useReadingBehaviorTracking({
    bookId: bookId ?? null,
    enabled: true,
    readerReady: bookReady,
    chapter: currentChapterTitle,
    viewRef,
    flush: flushReadingBehavior,
  });
  const continuousReadAloudLabels = useMemo(() => ({
    reading: t("reader.continuousReadAloud.reading"),
    paused: t("reader.continuousReadAloud.paused"),
    finished: t("reader.continuousReadAloud.finished"),
    failed: t("reader.continuousReadAloud.failed"),
    retry: t("reader.continuousReadAloud.retry"),
    restart: t("reader.continuousReadAloud.restart"),
    leaveAtEnd: t("reader.continuousReadAloud.leaveAtEnd"),
    previous: t("reader.continuousReadAloud.previous"),
    next: t("reader.continuousReadAloud.next"),
    pause: t("reader.continuousReadAloud.pause"),
    resume: t("reader.continuousReadAloud.resume"),
    stop: t("reader.continuousReadAloud.stop"),
    collapse: t("reader.continuousReadAloud.collapse"),
    expand: t("reader.continuousReadAloud.expand"),
    preparing: t("reader.continuousReadAloud.preparing"),
    lastSentence: t("reader.continuousReadAloud.lastSentence"),
    chapterProgress: t("reader.continuousReadAloud.chapterProgress"),
    position: (index: number, total: number) => t("reader.continuousReadAloud.position", { index, total }),
    timeLeft: (minutes: number) => t("reader.continuousReadAloud.timeLeft", { minutes }),
    speed: (rate: number) => t("reader.continuousReadAloud.speed", { rate }),
  }), [t]);
  const resolveExportChapter = useCallback(async (cfi: string) => (await viewRef.current?.getTOCItemOf(cfi))?.label, []);
  // Text currently visible in the reader: foliate reports the visible Range
  // with every relocate, and TextBookReader computes visible text via its
  // imperative handle. Captured lazily at AI send time and for pace/exposure
  // calibration; PDFs and unloaded views simply yield nothing.
  const getViewportText = useCallback((): string | undefined => {
    try {
      if (isTextBook) {
        const text = textBookReaderRef.current?.getViewportText()?.trim() ?? "";
        return text || undefined;
      }
      const range = viewRef.current?.lastLocation?.range as Range | undefined;
      const text = range ? visibleTextOfRange(range).trim() : "";
      return text || undefined;
    } catch {
      return undefined;
    }
  }, [isTextBook]);
  const getChatViewport = useCallback((): ChatViewport | undefined => {
    try {
      if (isTextBook) {
        const display = getViewportText();
        return display ? { display } : undefined;
      }
      const range = viewRef.current?.lastLocation?.range as Range | undefined;
      return range ? chatViewportWithPosition(range) : undefined;
    } catch {
      return undefined;
    }
  }, [getViewportText, isTextBook]);
  // 「本章」's people list reads the same live position the AI's unread-pages
  // guard does, so nobody shows before the page that names them.
  const readPeoplePosition = useCallback(() => ({
    location: currentCfiRef.current,
    viewportText: getViewportText()?.slice(0, 2000),
  }), [getViewportText]);
  // Every quote the reader hands the AI panel goes through the factories in
  // `services/aiHandoff.ts`; this adds where the reader is now.
  // Read through a ref so the hand-off stays one function for the reader's
  // life, and the key bindings holding it never rebind on a page turn.
  const handoffPlaceRef = useRef<{ chapter?: string; sectionIndex?: number }>({});
  useEffect(() => {
    handoffPlaceRef.current = {
      chapter: currentChapterTitle ?? undefined,
      sectionIndex: currentSectionIndex >= 0 ? currentSectionIndex : undefined,
    };
  }, [currentChapterTitle, currentSectionIndex]);
  const handOffToAi = useCallback((payload: AiHandoffPayload) => {
    const place = handoffPlaceRef.current;
    setAiQuote(composerQuoteFromHandoff({
      ...payload,
      chapter: payload.chapter ?? place.chapter,
      sectionIndex: payload.sectionIndex ?? place.sectionIndex,
    }));
  }, []);
  /** A hand-off straight from a reader interaction. `focusWord` is the word the
   *  surface is about, when that is not the selection itself; the factory
   *  still decides whether it is word-shaped. */
  const setAiContext = useCallback(({ source, interaction, focusWord, ...extra }: {
    source: AiHandoffSource;
    interaction: ReaderInteraction;
    focusWord?: string;
  } & Omit<AiHandoffExtra, "focusWordFrom">) => {
    handOffToAi(handoffFromInteraction(interaction, source, { ...extra, focusWordFrom: focusWord }));
  }, [handOffToAi]);
  // The reader's live selection, for the AI composer to attach on its own.
  // Without this a selected sentence reached the model only if the reader
  // explicitly quoted it; a plain selection fell through to the whole viewport,
  // and the answer could not tell which sentence was being asked about.
  const getSelectionQuote = useCallback((): ComposerQuote | undefined => {
    try {
      const view = viewRef.current;
      for (const content of view?.renderer?.getContents?.() ?? []) {
        const doc = content?.doc as Document | undefined;
        const range = doc ? selectedRange(doc) : null;
        const text = range ? visibleTextOfRange(range).trim() : "";
        if (!range || !text) continue;
        const locale = rangeLocale(range, doc?.documentElement.lang || undefined);
        const sentenceContext = sentenceContextForRange(range, text, locale);
        return composerQuoteFromHandoff(handoffFromStashedSelection({
          text,
          cfi: view?.getCFI(content.index, cfiRangeOf(range)) || undefined,
          ...weaveContextOfRange(range),
          ...sentenceContext,
        }, "auto_selection"));
      }
      // Text books render directly inside the main document rather than a
      // foliate iframe, so pick up any active selection inside `.text-book-reader`.
      const textBookRoot = document.querySelector(".text-book-reader");
      const textRange = textBookRoot ? selectedRange(document) : null;
      const textSelection = textRange && textBookRoot?.contains(textRange.commonAncestorContainer)
        ? visibleTextOfRange(textRange).trim()
        : "";
      if (textRange && textSelection) {
        const locale = document.documentElement.lang || undefined;
        const sentenceContext = sentenceContextForRange(textRange, textSelection, locale);
        return composerQuoteFromHandoff(handoffFromStashedSelection({
          text: textSelection,
          ...weaveContextOfRange(textRange),
          ...sentenceContext,
        }, "auto_selection"));
      }
    } catch {
      // A torn-down frame simply yields no selection.
    }
    return stashedSelectionRef.current;
  }, []);
  /**
   * iOS draws the selection highlight and its two round handles in a system
   * layer above the page, so nothing rendered by the app can cover them: the
   * selection menu closes and the highlight stays sitting on top of whatever
   * opened in its place — the AI panel, most visibly. Dropping the selection is
   * the only way to take that layer back. A mouse has no such layer and a
   * lingering highlight there is ordinary, so this is a finger-only measure.
   */
  const clearReaderSelection = useCallback(() => {
    if (!isCoarsePointer()) return;
    stashedSelectionRef.current = getSelectionQuote();
    for (const content of viewRef.current?.renderer?.getContents?.() ?? []) {
      (content?.doc as Document | undefined)?.defaultView?.getSelection()?.removeAllRanges();
    }
  }, [getSelectionQuote]);
  // The selection outlives the menu it opened, so the menu closing is when to
  // drop it — whether it closed on a tap outside, on an action, or because
  // something else took the screen. A menu opening means a fresh selection,
  // which retires the quote stashed from the previous one.
  const menuWasOpenRef = useRef(false);
  useEffect(() => {
    const open = contextMenu !== null;
    if (open) clearStashedSelection(stashedSelectionRef);
    else if (menuWasOpenRef.current) clearReaderSelection();
    menuWasOpenRef.current = open;
  }, [contextMenu, clearReaderSelection]);
  useEffect(() => {
    clearStashedSelection(stashedSelectionRef);
  }, [bookId, currentSectionIndex, currentChapterIndex]);
  const rightSlotRef = useRef<HTMLDivElement>(null);
  const readerBodyRowRef = useRef<HTMLDivElement>(null);
  const flushFoliateReflowRef = useRef<(() => Promise<void>) | null>(null);
  const spreadReflowRef = useRef<SpreadReflowController | null>(null);
  const {
    handlePanelResizePointerDown,
    panelRef,
    panelWidth,
    consumeDraggedSlotWidth,
  } = useSidePanelResize(viewRef, viewerRef, !isNarrow, rightSlotRef);
  useEffect(() => () => {
    spreadReflowRef.current?.cancel();
    spreadReflowRef.current = null;
  }, []);
  // 「停靠」: an answer card moving into the right card (`dock-morph.ts`).
  const prepareDockMorph = useDockMorph(panelRef, isNarrow);
  // Pinning or unpinning a card is the one thing that changes the page's
  // width, and it does so in one transition: hold the page still through it
  // and reflow once at the end. Before paint, so the freeze reads the width
  // the page had before the slot started to move.
  const dock = useDockTransition(viewRef, viewerRef);
  // `--motion-base`, the cards' slide.
  const leftCardLingering = useLingering(sides.left.mode !== "closed", 220);
  const rightCardLingering = useLingering(sides.right.mode !== "closed", 220);
  const leftSlotRef = useRef<HTMLDivElement>(null);
  // Where the right card floats: measured each time it opens floating (see
  // `placeRightCard`). A float with no room beside the text is laid out pinned
  // — "seated" — without becoming the reader's pin preference.
  const [rightFit, setRightFit] = useState<RightCardPlacement | null>(null);
  // The left card showing search must not cover the hits the reader walks
  // through: while it floats it is laid out pinned — "seated" — the way a
  // right card with no room is, without becoming the pin preference. Nothing
  // is measured, so the other side opening or closing cannot leave it over
  // the text.
  const leftSeated = !isNarrow && !useNativeReaderChrome
    && sides.left.mode === "float" && sides.left.view === "search";
  // `rightFit` was measured for the page as it was when the right card opened;
  // a seated left card narrows it. A floating right card sits down too then,
  // rather than float or shift by that stale measurement.
  const rightSeated = !isNarrow && sides.right.mode === "float" && (rightFit?.mode === "pinned" || leftSeated);
  const rightShift = !isNarrow && sides.right.mode === "float" && rightFit?.mode === "float" && !leftSeated
    ? rightFit.shift
    : 0;
  const rightLayoutMode = rightSeated ? "pinned" : sides.right.mode;
  const leftSlot = slotWidth(leftSeated ? { ...sides.left, mode: "pinned" } : sides.left, LEFT_CARD_WIDTH, isNarrow);
  const rightSlot = slotWidth({ ...sides.right, mode: rightLayoutMode }, panelWidth ?? RIGHT_CARD_WIDTH, isNarrow);
  const previousSlotsRef = useRef({ left: leftSlot, right: rightSlot });
  useLayoutEffect(() => {
    const previous = previousSlotsRef.current;
    previousSlotsRef.current = { left: leftSlot, right: rightSlot };
    const leftChanged = previous.left !== leftSlot;
    const rightChanged = previous.right !== rightSlot;
    if (!leftChanged && !rightChanged) return;
    // A drag on a pinned right card has already moved the slot to its final
    // width (`useSidePanelResize`), and released its own freeze: nothing to hold.
    const draggedByUser = rightChanged && !leftChanged && consumeDraggedSlotWidth(rightSlot);
    const primarySide: SpreadTransitionSide = leftChanged && !rightChanged ? "left" : "right";
    const previousSlot = primarySide === "left" ? previous.left : previous.right;
    const nextSlot = primarySide === "left" ? leftSlot : rightSlot;
    const leftDelta = leftSlot - previous.left;
    const rightDelta = rightSlot - previous.right;
    if (shouldRunSpreadReflowTransition({
      isNarrow,
      hasWindow: platform.hasWindow,
      previousSlot,
      nextSlot,
      draggedByUser,
    })) {
      const mainEl = readerViewportRef.current;
      const newWidth = mainEl?.clientWidth ?? 0;
      const height = mainEl?.clientHeight ?? 0;
      const oldWidth = Math.max(1, newWidth + leftDelta + rightDelta);
      const beforeColumns = getReaderMeasure(readerSettingsRef.current, oldWidth, height).columns;
      const afterColumns = getReaderMeasure(readerSettingsRef.current, Math.max(1, newWidth), height).columns;
      if (!spreadReflowRef.current) {
        spreadReflowRef.current = createSpreadReflowController();
      }
      spreadReflowRef.current.start({
        host: viewRef.current,
        viewer: viewerRef.current,
        bodyRow: readerBodyRowRef.current,
        mainEl,
        side: primarySide,
        previousSlot,
        nextSlot,
        leftDelta,
        rightDelta,
        beforeColumns,
        afterColumns,
        reducedMotion: prefersReducedMotion(),
        flushReflow: () => flushFoliateReflowRef.current?.() ?? Promise.resolve(),
      });
      return;
    }
    if (draggedByUser) return;
    const slot = primarySide === "left" ? leftSlotRef.current : rightSlotRef.current;
    if (slot && Math.round(slot.getBoundingClientRect().width) === nextSlot) return;
    dock(slot);
  }, [leftSlot, rightSlot, dock, isNarrow, consumeDraggedSlotWidth, readerSettingsRef]);
  const {
    zoom,
    zoomRef,
    fitPctRef,
    handleZoom,
    handleZoomFit,
    restoreSavedZoom,
  } = useReaderZoom({
    bookId,
    bookFormat: book?.format,
    viewRef,
    settingsLoadedBookRef: dbSettingsLoadedRef,
  });
  const ocrPageInfo = useReaderLiveSelector(
    liveStore,
    (s) => (platform.hasOcr && book?.format === "pdf" ? s.pageInfo : null),
  );
  const {
    ocrAvailable,
    ocrHudOpen,
    setOcrHudOpen,
    ocrPackage,
    ocrJob,
    onMissingPdfTextIntent,
    openOcrSettings,
    startOcr,
    retryOcr,
  } = useReaderOcr({
    book,
    bookId,
    bookReady,
    pageInfo: ocrPageInfo,
    setBook,
    currentCfiRef,
    viewRef,
    dismissBindingHud,
    onToast: setReaderToast,
  });

  const fallbackIsCjk = isMostlyCjkText(book?.title) ?? false;
  const readoutTotalChars = isTextBook && textTotalSourceLength > 0 ? textTotalSourceLength : undefined;
  const [readoutStore] = useState(() => createProgressReadoutStore());
  const progressReadoutSettings = useMemo<ProgressReadoutSettingsFlags>(() => ({
    showChapterProgress: readerSettings.showChapterProgress,
    showBookProgress: readerSettings.showBookProgress,
    showPageNumbers: readerSettings.showPageNumbers,
  }), [
    readerSettings.showBookProgress,
    readerSettings.showChapterProgress,
    readerSettings.showPageNumbers,
  ]);
  const resetProgressReadout = useCallback(() => {
    readoutStore.reset(fallbackIsCjk);
  }, [fallbackIsCjk, readoutStore]);
  const restoreProgressReadout = useCallback((bookSettings: Record<string, string>) => {
    readoutStore.restore(bookSettings);
  }, [readoutStore]);
  const cycleProgressReadoutMode = useCallback((current: Parameters<ProgressReadoutStore["cycle"]>[1]) => {
    readoutStore.cycle(bookId, current);
  }, [bookId, readoutStore]);
  const relocateMetaRef = useRef({
    supportsScrubber,
    bookReady,
    isCjk: fallbackIsCjk,
    totalChars: readoutTotalChars,
    getViewportText,
  });
  useLayoutEffect(() => {
    relocateMetaRef.current = {
      supportsScrubber,
      bookReady,
      isCjk: fallbackIsCjk,
      totalChars: readoutTotalChars,
      getViewportText,
    };
  }, [bookReady, fallbackIsCjk, getViewportText, readoutTotalChars, supportsScrubber]);
  useLayoutEffect(() => {
    liveStore.setBeforeRelocateEmit((nextState) => {
      const meta = relocateMetaRef.current;
      if (meta.bookReady) {
        window.dispatchEvent(new Event(READING_ACTIVITY_EVENT));
      }
      readoutStore.recordPace({
        supportsScrubber: meta.supportsScrubber,
        bookReady: meta.bookReady,
        pacePosition: nextState.pacePosition,
        isCjk: meta.isCjk,
        totalChars: meta.totalChars,
        sampleText: meta.getViewportText(),
        silent: true,
      });
    });
    return () => liveStore.setBeforeRelocateEmit(null);
  }, [liveStore, readoutStore]);
  useEffect(() => {
    readoutStore.setFallbackIsCjk(fallbackIsCjk);
  }, [fallbackIsCjk, readoutStore]);
  useEffect(() => {
    if (!supportsScrubber || !bookReady) return;
    const { pacePosition } = liveStore.getState();
    if (!pacePosition) return;
    readoutStore.recordPace({
      supportsScrubber,
      bookReady,
      pacePosition,
      isCjk: fallbackIsCjk,
      totalChars: readoutTotalChars,
      sampleText: getViewportText(),
      silent: false,
    });
  }, [bookReady, fallbackIsCjk, getViewportText, liveStore, readoutStore, readoutTotalChars, supportsScrubber]);
  const textReaderNavigateRef = useRef<((location: string, flash?: boolean) => boolean) | null>(null);

  // A short human-readable description of "here", for the jump-history entry
  // (P1.3) a push records. Kept behind a stable-identity ref wrapper because
  // it's called from long-lived closures (the foliate view's own event
  // listeners) that must not be recreated every time the chapter changes.
  const getCurrentJumpLabel = useCallback(
    () => (
      currentChapterIndex >= 0 && currentChapterIndex < chapters.length
        ? chapters[currentChapterIndex].title
        : t("reader.jumpHistory.here")
    ),
    [chapters, currentChapterIndex, t],
  );
  const getCurrentJumpLabelRef = useRef(getCurrentJumpLabel);
  useEffect(() => {
    getCurrentJumpLabelRef.current = getCurrentJumpLabel;
  }, [getCurrentJumpLabel]);
  const getCurrentLabel = useCallback(() => getCurrentJumpLabelRef.current(), []);

  // The bare navigate, with no history push — used both by `navigateToCfi`/
  // `navigateToChapter` below (which do push) and by the "return" action
  // itself (which must not push a new entry for the pop it just performed).
  const goToLocation = useCallback((location: string) => {
    if (isTextBook) textReaderNavigateRef.current?.(location);
    else viewRef.current?.goTo(location).catch((error: unknown) => {
      logIgnoredError("reader.goto-location", error);
    });
  }, [isTextBook]);

  const navigateToChapter = useCallback((href: string) => {
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    goToLocation(href);
  }, [getCurrentJumpLabel, goToLocation, pushJump]);

  const navigateToCfi = useCallback((cfi: string) => {
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    goToLocation(cfi);
  }, [getCurrentJumpLabel, goToLocation, pushJump]);

  // Another device read further while this book was open: offer the jump and
  // keep this older page from overwriting that progress (`usePeerProgress`).
  const readerPosition = useCallback(() => {
    const cfi = currentCfiRef.current;
    return cfi ? { progress: liveStore.getState().progress, cfi } : null;
  }, [liveStore]);
  const peerProgress = usePeerProgress({
    bookId,
    writer: progressWriter,
    openedCfi: book && book.id === bookId ? book.current_cfi : undefined,
    currentPosition: readerPosition,
    ready: bookReady,
    navigate: navigateToCfi,
  });

  /**
   * The P1.6 scrubber's commit — fired once, on pointer release (or a
   * discrete keyboard step), never while dragging. Pushes the jump-history
   * entry first, exactly like every other jump entry point, then navigates by
   * whole-book fraction (the unit the scrubber itself works in).
   */
  const handleScrubberCommit = useCallback((fraction: number) => {
    if (!bookReady) return;
    if (isTextBook) {
      const textReader = textBookReaderRef.current;
      if (!textReader) return;
      pushJump(currentCfiRef.current, getCurrentJumpLabel());
      textReader.goToFraction(fraction);
      return;
    }
    const view = viewRef.current;
    if (!view) return;
    pushJump(currentCfiRef.current, getCurrentJumpLabel());
    view.goToFraction(fraction).catch((error: unknown) => {
      logIgnoredError("reader.scrubber-navigate", error);
    });
  }, [bookReady, getCurrentJumpLabel, isTextBook, pushJump]);

  // Ignore late lookups (including a second click racing the first) and
  // never leave the current reader for a deleted book.
  useEffect(() => () => { quoteRequest.current++; }, []);

  const openQuoteBook = useCallback(async (
    target: BookOrigin,
    state: ReturnType<typeof quoteRoute> | NonNullable<ReturnType<typeof returnRoute>>,
  ) => {
    const request = ++quoteRequest.current;
    while (request === quoteRequest.current) {
      const destination = await getBook(target.bookId).catch(() => null);
      if (request !== quoteRequest.current) return;
      if (destination) {
        // The reader handles cloud placeholders, consent and conversion.
        navigate(`/reader/${target.bookId}`, { state });
        return;
      }
      // A failed lookup alone doesn't prove deletion. Only discard a return
      // layer when the library confirms the row is absent.
      const rows = await invoke<{ id: string }[]>("get_books_metadata", {
        ids: [target.bookId],
      }).catch(() => null);
      if (request !== quoteRequest.current) return;
      if (!rows || rows.length) {
        setReaderToast(t("reader.initializationFailed"));
        return;
      }
      if ("crossBookReturn" in state) {
        const remaining = state.crossBookReturn.trail;
        setBookTrail(remaining);
        const next = returnRoute(remaining);
        if (next) {
          state = next;
          target = next.crossBookReturn.from;
          continue;
        }
      }
      setQuoteJumpUnavailable(target.title);
      return;
    }
  }, [navigate, t]);

  const returnToBook = useCallback(() => {
    const state = returnRoute(bookTrail);
    if (!state) return false;
    void openQuoteBook(state.crossBookReturn.from, state);
    return true;
  }, [bookTrail, openQuoteBook]);

  /**
   * The return pill / ⌘[ / Alt+← action: pop the last jump and land back on
   * it. Returns whether there was anything to return to, so keyboard handlers
   * know whether to swallow the keystroke (P1.3).
   */
  const handleJumpBack = useCallback((): boolean => {
    const entry = popJump();
    if (!entry) return returnToBook();
    goToLocation(entry.location);
    return true;
  }, [goToLocation, popJump, returnToBook]);

  // A chapter document keeps the listener installed before the arrival
  // effect has populated the trail, sometimes for the whole visit.
  const jumpBackRef = useRef(handleJumpBack);
  useLayoutEffect(() => { jumpBackRef.current = handleJumpBack; }, [handleJumpBack]);
  const onChapterJumpBack = useCallback(() => jumpBackRef.current(), []);

  const textReaderPageNavigationRef = useRef<{ prev: () => void; next: () => void } | null>(null);
  const [textNavigationRegistration, setTextNavigationRegistration] = useState(0);
  const chaptersRef = useRef<TocChapter[]>([]);
  const pendingWordClickRef = useRef<number | null>(null);
  const pendingSelectionMenuRef = useRef<number | null>(null);
  const readerInteractionGenerationRef = useRef(0);
  const forceClickSuppressedUntilRef = useRef(0);
  /** A panel word lookup just answered this gesture — see `lookupWordInPanel`. */
  const panelLookupSuppressUntilRef = useRef(0);
  const annotationClickDocumentRef = useRef<Document | null>(null);
  const touchTapRef = useRef<TouchTap | null>(null);
  const {
    markState,
    contextMenuRequestRef,
    bumpContextMenuRequest,
    resetMarkState,
    dismissMarkState,
    loadMarkState,
  } = useContextMarkState(bookId, markerStyleRef);

  const handleTextBookReady = useCallback((document: TextBookDocument) => {
    const textChapters = document.toc.map((entry, sectionIndex) => ({
      title: entry.title,
      href: textLocation(entry.source_offset),
      targetHref: textLocation(entry.source_offset),
      depth: entry.depth,
      sectionIndex,
    }));
    const lastChunk = document.chunks[document.chunks.length - 1];
    const lastBlock = lastChunk?.blocks[lastChunk.blocks.length - 1];
    setTextTotalSourceLength(lastBlock?.source_end ?? 0);
    chaptersRef.current = textChapters;
    setChapters(textChapters);
    const current = liveStore.getState().currentChapterIndex;
    if (current < 0) liveStore.commitLocationPatch({ currentChapterIndex: 0 });
    setBookReady(true);
    setReaderError(null);
  }, [liveStore]);

  const queueReadingProgress = useCallback((
    targetBookId: string,
    nextProgress: number,
    cfi: string,
  ) => {
    progressWriter.queue(targetBookId, nextProgress, cfi);
    liveStore.stageLiveLocation(cfi);
  }, [liveStore, progressWriter]);

  // The book-finished hint's own action (docs/impls/archive/reading-flow-decisions-2026-08-06.md
  // §2.2's fallback): the exact same command a manual "mark as finished" from
  // the shelf's context menu runs. Optimistic locally for the same reason the
  // auto-finish path above is — waiting on a refetch would leave the hint
  // sitting on screen for another render or two after the click that was
  // supposed to remove it.
  const markReaderBookFinished = useCallback(() => {
    if (!bookId) return;
    setBook((current) => current && current.id === bookId
      ? { ...current, status: "finished", progress: 100 }
      : current);
    void markFinished(bookId);
  }, [bookId]);

  useEffect(() => retainReadingProgress(progressWriter, () => {
    setReaderToast(t("notes.saveFailed"));
  }, bookId), [bookId, progressWriter, t]);

  const handleTextBookProgress = useCallback((
    nextProgress: number,
    textLocationValue: string,
    chapterIndex: number,
    details?: TextBookProgressDetails,
  ) => {
    const safeProgress = sanitizeProgressPercent(nextProgress);
    const safeChapterProgress = sanitizeProgressPercent(details?.chapterProgress, safeProgress);
    currentCfiRef.current = textLocationValue;
    const shouldPersist = Boolean(bookId && !details?.skipPersist);
    if (shouldPersist && bookId) {
      progressWriter.queue(bookId, safeProgress, textLocationValue);
    }
    liveStore.commitRelocate({
      progress: safeProgress,
      chapterProgress: safeChapterProgress,
      pageInfo: details?.page ?? null,
      pacePosition: details?.pacePosition ?? null,
      currentChapterIndex: chapterIndex,
      currentSectionIndex: chapterIndex,
      ...(shouldPersist ? { liveLocation: textLocationValue } : undefined),
    });
    // The text-book equivalent of foliate's `relocate` — drives jump-pill fade
    // (P1.3) and screen-exposure tracking (passive mastery, fade-out, completion).
    notifyLocationChanged();
    const visibleText = details?.visibleText ?? textBookReaderRef.current?.getViewportText() ?? "";
    if (visibleText) {
      const chapterTitle = chapterIndex >= 0 && chapterIndex < chaptersRef.current.length
        ? chaptersRef.current[chapterIndex].title
        : null;
      noteReadingRelocate({
        chapter: chapterTitle,
        cfi: textLocationValue,
        visibleText,
      });
    }
  }, [bookId, liveStore, noteReadingRelocate, notifyLocationChanged, progressWriter]);

  const cancelPendingWordClick = useCallback(() => {
    if (pendingWordClickRef.current !== null) {
      window.clearTimeout(pendingWordClickRef.current);
      pendingWordClickRef.current = null;
    }
  }, []);

  const cancelPendingSelectionMenu = useCallback(() => {
    if (pendingSelectionMenuRef.current !== null) {
      window.clearTimeout(pendingSelectionMenuRef.current);
      pendingSelectionMenuRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!readerToast) return;
    const timer = window.setTimeout(() => setReaderToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [readerToast]);

  // Surface a diagnostics escape hatch when a book sits on "Preparing book…"
  // for too long — the hang case that never reaches the error screen.
  useEffect(() => {
    setShowStuckHint(false);
    if (bookReady || !bookId) return;
    const timer = window.setTimeout(() => setShowStuckHint(true), 8000);
    return () => window.clearTimeout(timer);
  }, [bookReady, bookId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && (event.key === "D" || event.key === "d")) {
        event.preventDefault();
        setDiagnosticsPanelOpen((value) => !value);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ⌘[ / Ctrl+[ / Alt+← — the jump-history return (P1.3). Window-level so it
  // also covers TextBookReader, which renders directly in the main document
  // rather than an iframe; EPUB/PDF chapter documents get their own copy of
  // this same combo in useReaderInteractions.ts, since a doc-level listener
  // is the only way to catch it inside a foliate chapter's iframe.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const isReturnJumpShortcut = (
        ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "[")
        || (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "ArrowLeft")
      );
      if (!isReturnJumpShortcut) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      handleJumpBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleJumpBack]);

  // ⌘F / Ctrl+F — opens the book search panel (P1.2) and focuses its input.
  // Window-level so it also covers TextBookReader; EPUB/PDF chapter documents
  // get their own copy of this same combo in useReaderInteractions.ts, since a
  // doc-level listener is the only way to catch it inside a foliate chapter's
  // iframe.
  useEffect(() => {
    if (!supportsSearch) return;
    const onKey = (event: KeyboardEvent) => {
      const isSearchShortcut = (
        (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
        && (event.key === "f" || event.key === "F")
      );
      if (!isSearchShortcut) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      event.preventDefault();
      setSearchOpen(true);
      setTocOpen(false);
      setSettingsOpen(false);
      setSearchFocusToken((token) => token + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [supportsSearch, setSearchOpen, setTocOpen]);

  // Esc, one layer per press (`reader-escape.ts`). A popover, a menu, a
  // dialog or a slide card answers its own Esc; this only acts when none is
  // up. A standalone reader window has no shelf behind it, so its bare page
  // keeps Esc to itself.
  const escapeOverlayOpen = Boolean(
    settingsOpen || exportOpen || contextMenu || translation || customAction || footnote
    || learningCards.length > foldedCards.count || diagnosticsPanelOpen,
  );
  const leaveArmedAtRef = useRef<number | null>(null);
  const handleEscape = useCallback((): boolean => {
    // Another layer above the page answers its own Esc. Not the reader's own
    // phone panels: their sheets are modal dialogs too (`narrowSheetProps`,
    // manageFocus off), and they wait on the "panels" step below to close —
    // bailing here left a system back press unanswered, and it left the book.
    const ownSheetOpen = isNarrow && Boolean(tocOpen || searchOpen || sidePanel);
    const blocking = [...document.querySelectorAll('[role="dialog"][aria-modal="true"], [role="menu"]')]
      .filter((el) => !(ownSheetOpen && el.hasAttribute("data-sheet-detent") && el.getClientRects().length > 0));
    if (blocking.length > 0) return false;
    const step = escapeStep({
      overlayOpen: escapeOverlayOpen,
      chromeOpen: liveStore.getChromeOpen(),
      narrow: isNarrow,
      narrowPanelOpen: Boolean(tocOpen || searchOpen || sidePanel),
      sides,
    });
    if (step === "chrome") {
      setChromeOpen(false);
    } else if (step === "panels") {
      setTocOpen(false);
      setSearchOpen(false);
      setSidePanel(null);
    } else if (step === "left" || step === "right") {
      dismissFloating(step);
    } else if (step === "leave" && !isStandaloneWindow) {
      const now = Date.now();
      // The back button already means "leave"; only a key needs the second press.
      if (isSystemBack() || confirmsLeave(leaveArmedAtRef.current, now)) {
        leaveArmedAtRef.current = null;
        setReaderToast(null);
        leaveReader();
      } else {
        leaveArmedAtRef.current = now;
        setReaderToast(t("reader.escapeAgainToLeave"));
      }
      return true;
    } else {
      return false;
    }
    leaveArmedAtRef.current = null;
    return true;
  }, [escapeOverlayOpen, liveStore, isNarrow, tocOpen, searchOpen, sidePanel, sides, setChromeOpen, setTocOpen, setSearchOpen, setSidePanel, dismissFloating, leaveReader, t]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const target = event.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return;
      if (handleEscape()) event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleEscape]);
  // A bare Esc inside a chapter document is replayed on this one, so the
  // popovers' own listeners and the dispatcher above answer it as they would
  // a press anywhere else.
  const forwardEscape = useCallback(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  }, []);

  // Cards and AI answers are lookup surfaces of their own: the same
  // double-click and selection gestures work inside them, one level deeper.
  const lookupWordInPanel = useCallback((
    event: ReactMouseEvent<HTMLElement>,
    origin?: ReaderInteraction,
  ) => {
    cancelPendingSelectionMenu();
    if (isInteractiveReaderTarget(event.target)) return;
    const interaction = detachedInteraction(
      wordRangeAtPoint(document, event.clientX, event.clientY),
      event.currentTarget,
      "word-quick-lookup",
    );
    if (!interaction) return;
    event.preventDefault();
    setContextMenu(null);
    // A double-tap selects the word as well as reporting itself as a
    // double-click, so the touch selection path is about to see a settled
    // selection and ask for a menu over the card this just opened. Under a
    // mouse the ordering settles it — `mouseup` schedules, `dblclick` arrives
    // after and cancels — but the touch path's own settle delay puts it last,
    // so it needs telling. Long enough to cover that delay and the opener's
    // debounce, far short of the 500 ms a deliberate long press takes to
    // start a new selection.
    panelLookupSuppressUntilRef.current = Date.now() + 400;
    openLearningCard(withInheritedContext(interaction, origin));
  }, [cancelPendingSelectionMenu, openLearningCard]);

  // Takes only the element the gesture belongs to, not a full mouse event:
  // under a finger there is no mouse event to take. `usePanelTextSelection`
  // calls this from `selectionchange` with the surface it watches, and a real
  // `MouseEvent` from the desktop path still satisfies the same shape.
  const openPanelSelectionMenu = useCallback((
    source: PanelSelectionSource,
    origin?: ReaderInteraction,
  ) => {
    if (Date.now() < panelLookupSuppressUntilRef.current) return;
    const root = source.currentTarget;
    cancelPendingSelectionMenu();
    pendingSelectionMenuRef.current = window.setTimeout(() => {
      pendingSelectionMenuRef.current = null;
      const range = source.readRange ? source.readRange() : selectedRange(document);
      const scope = source.readRange && range ? range.commonAncestorContainer : root;
      const found = detachedInteraction(range, scope, "selection-menu");
      if (!found) return;
      const interaction = withInheritedContext({ ...found, footnote: root.dataset.footnote }, origin);
      // Nothing to show beats an empty bordered box. Selecting text is a
      // constant gesture, so this stays silent — no toast (see 5.3 of the spec).
      if (selectionMenuRowCount(interaction) === 0) return;
      resetMarkState();
      setContextMenu(interaction);
    }, 220);
  }, [cancelPendingSelectionMenu, resetMarkState, selectionMenuRowCount]);

  // A footnote closed right after a selection takes the menu still due with it.
  useEffect(() => {
    if (!footnote) cancelPendingSelectionMenu();
  }, [footnote, cancelPendingSelectionMenu]);

  // The menu can now open over a translation, an explanation or a footnote. Whatever it
  // opens next takes that popover's place rather than landing underneath it.
  const closeGlosses = () => {
    setGlossSequence((value) => value + 1);
    setTranslation(null);
    setCustomAction(null);
    setFootnote(null);
  };

  const openLearningInteraction = useCallback((interaction: ReaderInteraction) => {
    // A word/phrase/passage selection is itself reading engagement, whether
    // or not it goes on to open a menu or a lookup — see reading-behavior.ts.
    recordReadingOperation("selection");
    cancelPendingWordClick();
    cancelPendingSelectionMenu();
    if (interaction.trigger !== "word-quick-lookup") {
      // Same silent skip as the panel menu: an emptied action list means no menu,
      // not an empty one. Double-click lookup goes on working — it is the branch
      // below, and it never asked the menu for permission.
      if (selectionMenuRowCount(interaction) === 0) return;
      loadMarkState(interaction);
      setContextMenu(interaction);
      return;
    }
    dismissMarkState();
    setContextMenu(null);
    openLearningCard(interaction);
  }, [
    cancelPendingSelectionMenu,
    cancelPendingWordClick,
    dismissMarkState,
    loadMarkState,
    openLearningCard,
    recordReadingOperation,
    selectionMenuRowCount,
  ]);

  // Footnote popovers dispatch `"lantern:footnote-word-lookup"` when the reader
  // taps an unfamiliar word inside a footnote; route it into Lantern's normal
  // word-tap lookup card anchored at the tapped word's viewport rect.
  useEffect(() => {
    const onFootnoteWordLookup = (event: Event) => {
      const detail = (event as CustomEvent<{
        word?: string;
        sentence?: string;
        rect?: SerializableRect;
      }>).detail;
      const word = detail?.word?.trim();
      const normalizedText = word ? normalizeInteractionText(word) : "";
      if (!word || !normalizedText || !detail?.rect) return;
      const context = detail.sentence?.trim() || word;
      openLearningInteraction({
        trigger: "word-menu",
        kind: "word",
        text: word,
        normalizedText,
        context,
        sentenceContext: detail.sentence ? extractSentenceContext(word, detail.sentence) : undefined,
        location: "",
        anchorRect: {
          left: detail.rect.left,
          top: detail.rect.top,
          right: detail.rect.right,
          bottom: detail.rect.bottom,
          width: detail.rect.width,
          height: detail.rect.height,
        },
        source: "text",
        format: book?.format === "pdf" ? "pdf" : isTextBook ? "text" : "epub",
      });
    };
    window.addEventListener("lantern:footnote-word-lookup", onFootnoteWordLookup);
    return () => window.removeEventListener("lantern:footnote-word-lookup", onFootnoteWordLookup);
  }, [book?.format, isTextBook, openLearningInteraction]);

  // A tap on a pregloss word opens the ordinary word menu — dictionary,
  // pronunciation, quick actions — with the in-sentence meaning as one line
  // under the dictionary (maple, 2026-12-08, 1B). Tied to the interaction it
  // came with, so any other menu shows without it.
  //
  // A tap on a swap's English (中文替换) opens the same menu, with the Chinese
  // it replaced as that line (maple, 2026-12-09, PR-4).
  const [menuGloss, setMenuGloss] = useState<MenuGloss | null>(null);
  const menuGlossRef = useRef<MenuGloss | null>(null);
  useEffect(() => {
    menuGlossRef.current = menuGloss;
  }, [menuGloss]);
  const sendPreglossFeedback = useCallback((item: PreglossItemPayload, known: boolean, source: "know_button" | "lookup") => (
    invoke("pregloss_feedback", {
      input: { lemma: item.lemma, kind: item.kind, level: item.level, known, source, bookId: bookId ?? null },
    }).then(() => window.dispatchEvent(new Event(PREGLOSS_CHANGED_EVENT)))
  ), [bookId]);
  const sendWeaveFeedback = useCallback((item: WeaveCardItem, known: boolean, source: "know_button" | "lookup") => (
    invoke("pregloss_feedback", {
      input: { lemma: item.lemma, kind: "new_word", level: item.level, known, source, bookId: bookId ?? null },
    }).then(() => {
      // Knowing it takes the swap off the page; not knowing it changes nothing there.
      if (known) window.dispatchEvent(new Event(WEAVE_CHANGED_EVENT));
    })
  ), [bookId]);
  const sendWeaveSentenceFeedback = useCallback((item: WeaveCardItem, known: boolean, source: "know_button" | "lookup") => (
    invoke("sentence_gloss_feedback", {
      input: {
        sentence: item.english,
        level: item.level || null,
        known,
        source,
        bookId: bookId ?? null,
      },
    }).then(() => {
      if (known) window.dispatchEvent(new Event(WEAVE_CHANGED_EVENT));
    })
  ), [bookId]);
  const showMenuGloss = useCallback((gloss: MenuGloss) => {
    cancelPendingWordClick();
    cancelPendingSelectionMenu();
    setMenuGloss(gloss);
    loadMarkState(gloss.interaction);
    setContextMenu(gloss.interaction);
  }, [cancelPendingSelectionMenu, cancelPendingWordClick, loadMarkState]);
  const openPreglossCard = useCallback((interaction: ReaderInteraction, data: string, tap?: PreglossTap) => {
    try {
      const item = JSON.parse(data) as PreglossItemPayload;
      if (item && typeof item.lemma === "string" && typeof item.gloss === "string") {
        showMenuGloss({
          interaction,
          text: item.gloss,
          saved: Boolean(tap?.saved),
          tappedWord: tap?.tappedWord,
          saveGloss: item.gloss,
          feedback: (known, source) => sendPreglossFeedback(item, known, source),
        });
      }
    } catch {
      // A wrapper whose payload does not parse is just a word.
    }
  }, [sendPreglossFeedback, showMenuGloss]);
  // Opening the menu is not itself a "don't know": a dictionary glance counts
  // as one (handleDictionaryGlance), and 解释 / 收词 / 我会了 say the rest.
  const openWeaveCard = useCallback((interaction: ReaderInteraction, data: string, tap?: WeaveTapContext) => {
    try {
      const item = JSON.parse(data) as WeaveCardItem;
      if (item && typeof item.lemma === "string" && typeof item.english === "string" && typeof item.quote === "string") {
        if (item.sentence) {
          const wholeSentence = Boolean(tap?.wholeSentence);
          const sentenceInteraction: ReaderInteraction = {
            ...(tap?.sentenceInteraction ?? (wholeSentence ? interaction : {
              ...interaction,
              trigger: "selection-menu",
              kind: classifySelection(item.english, "en"),
              text: item.english,
              normalizedText: normalizeInteractionText(item.english),
              locale: "en",
            })),
            weaveQuote: item.quote,
          };
          showMenuGloss({
            interaction: { ...interaction, weaveQuote: item.quote },
            text: item.quote,
            saved: false,
            original: true,
            sentence: true,
            wholeSentence,
            tappedWord: tap?.tappedWord,
            saveGloss: null,
            saveSentence: true,
            feedback: wholeSentence
              ? (known, source) => sendWeaveSentenceFeedback(item, known, source)
              : null,
            knowSentence: () => sendWeaveSentenceFeedback(item, true, "know_button"),
            explainSentence: wholeSentence ? undefined : () => {
              void sendWeaveSentenceFeedback(item, false, "lookup").catch(() => {});
              openLearningCard({ ...sentenceInteraction, trigger: "selection-menu" });
              setContextMenu(null);
            },
          });
          return;
        }
        showMenuGloss({
          interaction: { ...interaction, weaveQuote: item.quote },
          text: item.quote,
          saved: item.inVocab,
          original: true,
          tappedWord: tap?.tappedWord,
          saveGloss: item.quote,
          saveSentence: true,
          feedback: (known, source) => sendWeaveFeedback(item, known, source),
        });
      }
    } catch {
      // A wrapper whose payload does not parse is just a word.
    }
  }, [openLearningCard, sendWeaveFeedback, sendWeaveSentenceFeedback, showMenuGloss]);
  const activeGloss = menuGloss && menuGloss.interaction === contextMenu ? menuGloss : null;

  // A tap on a sentence's translation line. Like the pregloss card, local
  // and instant; 详细讲讲 hands the sentence to the ordinary lookup card.
  const [sentenceGlossCard, setSentenceGlossCard] = useState<{ interaction: ReaderInteraction; item: SentenceGlossCardItem } | null>(null);
  const openSentenceGlossCard = useCallback((interaction: ReaderInteraction, data: string) => {
    try {
      const item = JSON.parse(data) as SentenceGlossCardItem;
      if (item && typeof item.key === "string" && typeof item.translation === "string") {
        setContextMenu(null);
        setSentenceGlossCard({ interaction, item });
      }
    } catch {
      // A line whose payload does not parse opens nothing.
    }
  }, []);
  const closeSentenceGlossCard = useCallback(() => setSentenceGlossCard(null), []);
  const sentenceGlossFeedback = useCallback((sentence: string, level: string | null, known: boolean, source: "know_button" | "lookup") => invoke("sentence_gloss_feedback", {
    input: { sentence, level, known, source, bookId: bookId ?? null },
  }).then(() => window.dispatchEvent(new Event(SENTENCE_GLOSS_CHANGED_EVENT))), [bookId]);
  const handleSentenceGlossAction = useCallback(async (action: SentenceGlossCardAction) => {
    if (!sentenceGlossCard) return;
    const { interaction, item } = sentenceGlossCard;
    try {
      if (action === "know") {
        await sentenceGlossFeedback(item.sentence, item.level, true, "know_button");
      } else {
        void sentenceGlossFeedback(item.sentence, item.level, false, "lookup").catch(() => {});
        openLearningCard({ ...interaction, trigger: "selection-menu" });
      }
      setSentenceGlossCard(null);
    } catch (error) {
      console.error("Sentence translation card action failed:", error);
      setReaderToast(t("learningCard.sentenceGloss.failed"));
    }
  }, [openLearningCard, sentenceGlossCard, sentenceGlossFeedback, t]);
  // Translating a whole sentence by hand says sentences like it are hard
  // for this reader, so the threshold comes down a little.
  useEffect(() => {
    if (!translation || !sentenceGlossEnabled || !isSentenceLookup(translation.text)) return;
    void sentenceGlossFeedback(translation.text, null, false, "lookup").catch(() => {});
  }, [sentenceGlossEnabled, sentenceGlossFeedback, translation]);
  const reportUnglossedWordLookup = useCallback((interaction: ReaderInteraction) => {
    if (interaction.kind !== "word" || interaction.weaveQuote) return;
    const lemma = (interaction.normalizedText || normalizeInteractionText(interaction.text))
      .replace(/’/g, "'")
      .trim()
      .toLowerCase();
    if (!lemma || lemma.length > 64 || !/^[a-z]+(?:['-][a-z]+)*$/.test(lemma)) return;
    const currentGloss = menuGlossRef.current;
    if (currentGloss && currentGloss.interaction === interaction && !currentGloss.original) return;
    const docs: Array<Document | null | undefined> = isTextBook
      ? [document]
      : ((viewRef.current?.renderer?.getContents?.() ?? []) as Array<{ doc?: Document }>).map((content) => content.doc);
    for (const doc of docs) {
      if (!doc) continue;
      const nodes = doc.querySelectorAll(`[${PREGLOSS_DATA_ATTRIBUTE}]`);
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (normalizeInteractionText(node.textContent ?? "").replace(/’/g, "'") === lemma) return;
        const raw = node.getAttribute(PREGLOSS_DATA_ATTRIBUTE);
        if (!raw) continue;
        try {
          const payload = JSON.parse(raw) as Partial<PreglossItemPayload>;
          if (typeof payload.lemma === "string" && payload.lemma.replace(/’/g, "'").trim().toLowerCase() === lemma) {
            return;
          }
        } catch {
          // Ignore malformed payload and keep checking remaining wrappers.
        }
      }
    }
    void invoke("pregloss_feedback", {
      input: {
        lemma,
        kind: "new_word",
        level: null,
        known: false,
        source: "lookup",
        bookId: bookId ?? null,
      },
    }).then(() => {
      if (preglossEnabled) window.dispatchEvent(new Event(PREGLOSS_CHANGED_EVENT));
    }).catch(() => {});
  }, [bookId, isTextBook, preglossEnabled]);

  const handleLookupSuccess = useCallback((interaction: ReaderInteraction) => {
    // A completed lookup is the strongest engagement signal, and also the
    // §2.1/§2.4 trigger that upweights the OTHER words on this screen — see
    // reading-behavior.ts. Recorded unconditionally, ahead of the
    // auto-highlight-only logic below.
    recordReadingOperation("lookup", interaction.normalizedText || undefined);
    reportUnglossedWordLookup(interaction);
    if (!bookId
      || interaction.kind !== "word"
      || !interaction.location
      || !autoHighlightLookupsRef.current) return;

    if (markMatchingWordsRef.current && supportsWordMarkers) {
      // Looking a word up again — often another form of one already marked —
      // must not add a second, overlapping rule. The backend answers with the
      // rule now in force and whether it wrote anything; a no-op needs no
      // repaint.
      invoke<WordMarkRule & { changed: boolean }>("ensure_word_mark_rule", {
        bookId,
        word: interaction.text,
        color: "lookup",
        matchForms: markerStyleRef.current.wordMatchScope === "forms",
      })
        .then((result) => {
          if (!result.changed) return;
          window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: result.normalized_word } }));
        })
        .catch(() => {});
      return;
    }

    if (!supportsManualAnnotations) return;
    enqueueByKey(wordMarksQueueKey(bookId), () =>
      invoke("ensure_lookup_occurrence_mark", {
        bookId,
        word: interaction.text,
        location: interaction.location,
      }),
    ).then(() => {
      window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: interaction.text } }));
    }).catch(() => {});
  }, [
    autoHighlightLookupsRef,
    bookId,
    markMatchingWordsRef,
    markerStyleRef,
    recordReadingOperation,
    reportUnglossedWordLookup,
    supportsManualAnnotations,
    supportsWordMarkers,
  ]);

  const handleDictionaryGlance = useCallback((interaction: ReaderInteraction, definition: string) => {
    if (!bookId) return;
    // The same screen-level signal a card lookup emits, at full strength: the
    // 1.5× boost the OTHER words on this screen get is justified by "the
    // reader is working through this screen word by word", which a dictionary
    // check proves exactly as well as an AI card does. The glanced word itself
    // lands in `lookedUpWords` and so collects no boost of its own.
    recordReadingOperation("lookup", interaction.normalizedText || undefined);
    reportUnglossedWordLookup(interaction);
    // Half a lookup's worth of demotion, plus a lifetime tally that files the
    // word into the watchlist on its fourth glance — see
    // docs/impls/archive/dictionary-glance-mastery.md.
    invoke<{ entered_watchlist: boolean }>("record_dictionary_glance", {
      input: {
        bookId,
        word: interaction.text,
        definition,
        contextSentence: interaction.context || null,
        cfi: interaction.location || null,
      },
    }).then((outcome) => {
      if (!outcome.entered_watchlist) return;
      window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
    }).catch(() => {
      // A glance is a background signal; a failed one is not worth a toast.
    });
  }, [bookId, recordReadingOperation, reportUnglossedWordLookup]);

  const handleTextBookError = useCallback((error: string) => {
    setReaderError(toReaderOpenError(error, "text"));
    setBookReady(false);
  }, []);

  const registerTextBookNavigation = useCallback((navigateText: (location: string, flash?: boolean) => boolean) => {
    textReaderNavigateRef.current = navigateText;
    setTextNavigationRegistration((value) => value + 1);
  }, []);

  const registerTextBookPageNavigation = useCallback((navigation: { prev: () => void; next: () => void }) => {
    textReaderPageNavigationRef.current = navigation;
  }, []);

  const handleTextHighlightClick = useCallback((highlight: Highlight, rect: DOMRect, fallbackText?: string) => {
    const text = highlight.text_content?.trim() || fallbackText?.trim();
    if (!text) return;
    const highlightContext = textBookReaderRef.current?.getHighlightContext(highlight.cfi_range, text);
    cancelPendingWordClick();
    pendingWordClickRef.current = window.setTimeout(() => {
      pendingWordClickRef.current = null;
      openLearningInteraction({
        trigger: "selection-menu",
        kind: classifySelection(text),
        text,
        normalizedText: normalizeInteractionText(text),
        context: highlightContext?.context || text,
        sentenceContext: highlightContext?.sentenceContext,
        location: highlight.cfi_range,
        anchorRect: serializableRect(rect),
        source: "text",
        format: "text",
      });
    }, 240);
  }, [cancelPendingWordClick, openLearningInteraction]);

  // The wide top bar fades after two page turns (`chrome-fade.ts`). Settings
  // hang from it and a floating card is a moment of looking around, so either
  // holds it up; a pinned card is part of the page and does not.
  const {
    faded: chromeFaded,
    noteTurn: noteChromeTurn,
    noteSheetTurn: noteChromeSheetTurn,
    hoverHandlers: chromeHoverHandlers,
  } = useChromeFade(
    isNarrow || settingsOpen || exportOpen
    || sides.left.mode === "peek" || sides.left.mode === "float" || sides.right.mode === "float",
  );

  useEffect(() => {
    if (!platform.hasTitleBarInset || !chromeFaded) return;
    const hideLights = (hidden: boolean) => {
      void invoke("set_traffic_lights_hidden", { hidden }).catch((error) => {
        console.warn("Could not update reader window controls", error);
      });
    };
    hideLights(true);
    return () => hideLights(false);
  }, [chromeFaded]);

  const turnReaderPage = useCallback((direction: "previous" | "next") => {
    setContextMenu(null);
    noteChromeTurn();
    const performTurn = async () => {
      if (isTextBook) {
        textReaderPageNavigationRef.current?.[direction === "previous" ? "prev" : "next"]();
        return;
      }
      const view = viewRef.current;
      if (!view) return;
      await (direction === "previous" ? view.prev() : view.next());
    };
    const settings = readerSettingsRef.current;
    return runPageTurnTransition({
      animation: settings.readingMode === "paginated" ? settings.pageTurnAnimation : "none",
      direction,
      viewport: readerViewportRef.current,
      turn: performTurn,
    });
  }, [isTextBook, readerSettingsRef, noteChromeTurn]);

  const learningCardsRef = useRef(learningCards);
  useLayoutEffect(() => {
    learningCardsRef.current = learningCards;
  }, [learningCards]);

  // Authoritative transient-overlay flag for the strict overlay-dismiss shield.
  // On narrow/mobile touch viewports, learning cards and covering sheets also
  // count as transient overlays; on wide desktop screens, learning cards dock
  // beside the page so readers can keep them open while reading.
  // Keep Swift's native reader chrome appearance aligned with the book's
  // reading theme (original, sepia, dark, eye-care green, custom), and restore
  // the app-level `:root` theme when leaving the reader.
  useEffect(() => {
    if (!useNativeReaderChrome || typeof document === "undefined") return;
    const themeVars = getReaderThemeVars(readerSettings.theme, readerSettings.customTheme);
    const colors = getThemeStyles(readerSettings.theme, readerSettings.customTheme);
    const scheme = readerColorScheme(readerSettings.theme, readerSettings.customTheme);
    setNativeReaderTheme((rootTheme) => ({
      scheme: scheme ?? rootTheme.scheme,
      accentHex: cssColorToHex(themeVars?.["--color-accent"] ?? "", rootTheme.accentHex),
      surfaceHex: cssColorToHex(themeVars?.["--color-bg-surface"] ?? colors.body, rootTheme.surfaceHex),
      textPrimaryHex: cssColorToHex(themeVars?.["--color-text-primary"] ?? colors.text, rootTheme.textPrimaryHex),
    }));
  }, [readerSettings.customTheme, readerSettings.theme, useNativeReaderChrome]);

  useEffect(() => {
    if (!useNativeReaderChrome || typeof document === "undefined") return;
    return () => {
      hideNativeReaderChromeImmediate();
      setNativeReaderTheme(null);
    };
  }, [useNativeReaderChrome]);

  const hasTransientOverlay = Boolean(
    contextMenu
    || sentenceGlossCard
    || translation
    || customAction
    || footnote
    || settingsOpen
    || chapterPaletteOpen
    || exportOpen
    || diagnosticsPanelOpen
    || ((isNarrow || isMobileTouchReaderNow()) && Boolean(
      learningCards.length > 0 || tocOpen || searchOpen || sidePanel,
    ))
    || (useNativeReaderChrome && !isNarrow && (
      sides.left.mode === "float" || sides.right.mode === "float"
    )),
  );
  const transientOverlayOpenRef = useRef(hasTransientOverlay);
  useLayoutEffect(() => {
    transientOverlayOpenRef.current = hasTransientOverlay;
  }, [hasTransientOverlay]);

  // Capture whether any transient overlay was open when a pointer press began
  // inside the book surface (`<main>`). Popovers such as ReaderContextMenu and
  // SentenceGlossCard close on outside `pointerdown` before `click` fires, so
  // this latch ensures the trailing `click` is still absorbed as a dismiss tap
  // and never retriggers a new word lookup or page turn.
  const dismissedOverlayOnPointerDownRef = useRef(false);
  useEffect(() => {
    const onPointerDownCapture = (event: PointerEvent) => {
      if (event.button !== 0) {
        dismissedOverlayOnPointerDownRef.current = false;
        return;
      }
      const target = event.target as Node | null;
      const onReaderSurface = Boolean(target && readerViewportRef.current?.contains(target));
      dismissedOverlayOnPointerDownRef.current = onReaderSurface && transientOverlayOpenRef.current;
    };
    window.addEventListener("pointerdown", onPointerDownCapture, true);
    return () => window.removeEventListener("pointerdown", onPointerDownCapture, true);
  }, []);

  const dismissTransientOverlay = useCallback((): boolean => {
    const wasDismissedOnPointerDown = dismissedOverlayOnPointerDownRef.current;
    dismissedOverlayOnPointerDownRef.current = false;
    if (!transientOverlayOpenRef.current && !wasDismissedOnPointerDown) return false;
    transientOverlayOpenRef.current = false;
    bumpContextMenuRequest();
    setContextMenu(null);
    setMenuGloss(null);
    setSentenceGlossCard(null);
    setTranslation(null);
    setCustomAction(null);
    setFootnote(null);
    setSettingsOpen(false);
    setChapterPaletteOpen(false);
    setExportOpen(false);
    setDiagnosticsPanelOpen(false);
    if (isNarrowNow() || isMobileTouchReaderNow()) {
      for (const card of learningCardsRef.current) {
        closeLearningCard(card.id);
      }
      setTocOpen(false);
      setSearchOpen(false);
      setSidePanel(null);
    } else if (useNativeReaderChrome) {
      dismissFloating("left");
      dismissFloating("right");
    }
    clearReaderSelection();
    return true;
  }, [bumpContextMenuRequest, clearReaderSelection, closeLearningCard, dismissFloating, setSearchOpen, setSidePanel, setTocOpen, useNativeReaderChrome]);

  const {
    blockPageTurnKeyboard,
    handlePageTurnContextMenu,
    handlePageTurnKeyDown,
    handlePageTurnMouseDown,
    handlePageTurnWheel,
    handleSwipePageTurn,
  } = usePageTurnInput({
    bookFormat: book?.format,
    settingsRef: readerSettingsRef,
    readerViewportRef,
    panelRef,
    // Cards stay open while reading on desktop; on mobile they are modal sheets.
    overlayOpen: Boolean(
      settingsOpen
      || contextMenu
      || sentenceGlossCard
      || translation
      || customAction
      || footnote
      || chapterPaletteOpen
      || ((isNarrow || isMobileTouchReaderNow()) && learningCards.length > 0),
    ),
    sidePanelOpen: Boolean(sidePanel),
    turnPage: turnReaderPage,
    onPdfZoom: handleZoom,
    onPdfZoomFit: handleZoomFit,
  });

  /**
   * What a tap on the page does on mobile touch viewports (`tap-zones.ts`
   * decides which zone it landed in, including phone landscape).
   *
   * The two paging zones go through `handleSwipePageTurn`, not through
   * `turnReaderPage` directly, so a tap inherits everything the swipe already
   * has: the dispatcher's coalescing, "no page turn while an overlay is open",
   * and the paginated-flow gate — in continuous flow there is no page to turn
   * and the outer zones simply do nothing, while the middle one still raises
   * the chrome.
   */
  const handleTapZone = useCallback((zone: TapZone) => {
    if (zone === "menu") {
      setChromeOpen((open) => !open);
      return;
    }
    handleSwipePageTurn(zone);
  }, [handleSwipePageTurn, setChromeOpen]);

  const handleViewerHostClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (
      event.button === 0
      && !event.metaKey
      && !event.ctrlKey
      && !event.altKey
      && !event.shiftKey
      && dismissTransientOverlay()
    ) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const view = viewRef.current;
    const contents = (view?.renderer?.getContents?.() ?? []) as Array<{ doc?: Document }>;
    const hasActiveSelection = contents.some(({ doc }) => {
      const sel = doc?.getSelection?.();
      return Boolean(sel && !sel.isCollapsed);
    });
    const zone = resolveNarrowHostTapZone({
      narrow: isMobileTouchReaderNow() || useNativeReaderChrome,
      bookReady,
      chromeOpen: chromeOpenRef.current,
      hasActiveSelection,
      hasOpenOverlay: transientOverlayOpenRef.current,
      button: event.button,
      hasModifierKey: event.metaKey || event.ctrlKey || event.altKey || event.shiftKey,
      defaultPrevented: event.defaultPrevented,
      interactiveTarget: isInteractiveReaderTarget(event.target),
      clientX: event.clientX,
      box: view?.getBoundingClientRect() ?? viewerRef.current?.getBoundingClientRect(),
      oneHand: oneHandModeRef.current,
    });
    if (zone) handleTapZone(zone);
  }, [bookReady, dismissTransientOverlay, handleTapZone, useNativeReaderChrome]);

  const tocChapters = useMemo(() => chapters.map((chapter, i) => ({
    title: chapter.title,
    page: i + 1,
    depth: chapter.depth,
    disabled: !chapter.targetHref,
  })), [chapters]);

  // P1.6's chapter tick marks: TOC chapters mapped onto whole-book fractions
  // via the raw section start fractions foliate-js already tracks. Guarded to
  // paginated EPUBs and to a book that's actually ready, since `chapters` is
  // briefly stale (last book's) during the load transition. Computed in an
  // effect rather than a memo because it reads `viewRef.current` — a ref
  // read has to happen outside render.
  // Where the lines sit inside the page viewport, so the spine can span the
  // text and nothing else. A paginated EPUB keeps foliate's own top and bottom
  // margin (48px, `--_margin` in `paginator.js`) and caps the text block at
  // 1440px (`--_max-block-size`); every other layout fills the viewport.
  const isFullscreenCurlSheet = !isTextBook
    && capabilities.supportsReflowSettings
    && readerSettings.readingMode === "paginated"
    && readerSettings.pageTurnAnimation === "curl";
  const isFullscreenCurlHeaderOverlay = isFullscreenCurlSheet && isNarrow;

  // Keep layout, overlays and foliate's orientation query below the toolbar.
  // Only the sheet paints into the title bar. Its added height is blank margin.
  const extendCurlUnderTitleBar = isFullscreenCurlSheet && !isNarrow && platform.hasTitleBarInset;
  useLayoutEffect(() => {
    const header = silentHeaderRef.current;
    const view = viewRef.current;
    const renderer = view?.renderer;
    if (!extendCurlUnderTitleBar || !bookReady || !header || !view || !(renderer instanceof HTMLElement)) return;
    const measure = () => view.style.setProperty("--reader-header-height", `${header.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    // The paginator normally queries its own orientation. Use the unextended
    // view instead so a nearly square spread keeps both columns.
    view.style.setProperty("container-type", "size");
    renderer.style.setProperty("container-type", "normal");
    renderer.style.setProperty("top", "calc(-1 * var(--reader-header-height))");
    renderer.style.setProperty("height", "calc(100% + var(--reader-header-height))");
    renderer.style.setProperty("--lantern-sheet-inset-top", "calc(var(--reader-header-height) + 48px)");
    return () => {
      observer.disconnect();
      view.style.removeProperty("--reader-header-height");
      view.style.removeProperty("container-type");
      for (const name of ["container-type", "top", "height", "--lantern-sheet-inset-top"]) {
        renderer.style.removeProperty(name);
      }
    };
  }, [bookReady, extendCurlUnderTitleBar]);

  const spineTextBox = useMemo(
    () => (supportsScrubber && readerSettings.readingMode === "paginated"
      ? { margin: 48, maxHeight: 1440 }
      : { margin: 16 }),
    [supportsScrubber, readerSettings.readingMode],
  );
  const [scrubberTicks, setScrubberTicks] = useState<ScrubberTick[]>([]);
  // Keyed to `supportsScrubber`: the phone's raised chrome carries the
  // scrubber whether or not the resting readout shows progress, and one with no
  // chapter ticks would be a bare track. The desktop has no scrubber: the left
  // spine shows where you are and its TOC card is how you move.
  useEffect(() => {
    if (!supportsScrubber || !bookReady) {
      setScrubberTicks([]);
      return;
    }
    try {
      const fractions = isTextBook
        ? (textBookReaderRef.current?.getSectionFractions() ?? [])
        : (viewRef.current?.getSectionFractions?.() ?? []);
      setScrubberTicks(chaptersToTicks(chapters, fractions));
    } catch {
      setScrubberTicks([]);
    }
  }, [supportsScrubber, bookReady, chapters, isTextBook]);

  // The left spine's chapter boundaries. Any format that reports section starts
  // (EPUB via Foliate, TXT/Markdown via TextBookReaderHandle); the rest get one
  // segment for the whole book.
  const [sectionFractions, setSectionFractions] = useState<number[]>([]);
  useEffect(() => {
    if (!bookReady) {
      setSectionFractions([]);
      return;
    }
    try {
      setSectionFractions(
        isTextBook
          ? (textBookReaderRef.current?.getSectionFractions() ?? [])
          : (viewRef.current?.getSectionFractions?.() ?? []),
      );
    } catch {
      setSectionFractions([]);
    }
  }, [bookReady, chapters, isTextBook]);
  const tocChapterCount = useMemo(() => countTocChapters(chapters), [chapters]);


  const currentScope = useMemo(() => {
    const anchorIndex = currentChapterIndex >= 0
      ? logicalScopeAnchor(chapters, currentChapterIndex)
      : -1;
    const current = anchorIndex >= 0 ? chapters[anchorIndex] : undefined;
    const fallback = currentSectionIndex >= 0 ? currentSectionIndex : undefined;
    const start = current?.sectionIndex ?? fallback;
    if (start === undefined || !current) {
      return { start, end: start, ambiguous: false };
    }
    // If the TOC target could not be resolved, the live Foliate section is the
    // only trustworthy scope. Do not interpret an unknown boundary as "to the
    // end of the book"; that fallback is reserved for a resolved last unit.
    if (current.sectionIndex === undefined) {
      return { start, end: start, ambiguous: false };
    }
    // Foliate's raw section index identifies an XHTML spine item, not a
    // fragment within it. If this reading unit shares that index with another
    // distinct TOC fragment, an integer range cannot isolate the requested
    // chapter safely; let the backend ask for a selection instead of sending
    // the entire XHTML file as if it were one chapter.
    const currentTarget = current.targetHref ?? current.href;
    const ambiguous = Boolean(currentTarget && chapters.some((chapter, index) => {
      if (index === anchorIndex || chapter.sectionIndex !== start) return false;
      const target = chapter.targetHref ?? chapter.href;
      // A nested fragment belongs to the same logical chapter. A distinct
      // fragment at the same or shallower TOC depth means one raw XHTML item
      // contains multiple peer reading units and cannot be isolated by an
      // integer section range.
      return Boolean(target)
        && target !== currentTarget
        && tocKind(chapter) !== "section"
        && chapter.depth <= current.depth;
    }));
    const unresolvedBoundary = chapters
      .slice(anchorIndex + 1)
      .some((chapter) => (
        chapter.depth <= current.depth
        && Boolean(chapter.targetHref ?? chapter.href)
        && chapter.sectionIndex === undefined
      ));
    // A TOC item owns the range up to the next item at the same or shallower
    // depth. Nested entries therefore stay inside their parent chapter. A
    // resolved final item has no end and therefore extends to the end of the
    // indexed book; unresolved targets were handled by the conservative
    // single-section fallback above.
    const next = chapters.slice(anchorIndex + 1).find((chapter) => (
      chapter.sectionIndex !== undefined
      && chapter.sectionIndex > start
      && chapter.depth <= current.depth
    ));
    return {
      start,
      end: next?.sectionIndex !== undefined ? next.sectionIndex - 1 : undefined,
      ambiguous: ambiguous || unresolvedBoundary,
    };
  }, [chapters, currentChapterIndex, currentSectionIndex]);

  const {
    applyAnnotations,
    applyPassiveVocabAnnotations,
    applyFoliateMarkerStyles,
    autoMarkersRef,
    clearContinuousReadingHighlight,
    clearReadingHighlight,
    ensureMarksLoaded,
    flashNavigationTarget,
    markSource,
    notifyMarkChange,
    refreshAnnotations,
    resetAnnotationState,
    showContinuousReadingHighlight,
    showReadingHighlight,
    wordMarkExceptionsRef,
    wordMarkWordsRef,
  } = useFoliateAnnotations({
    bookId,
    bookReady,
    isTextBook,
    isFinished: book?.status === "finished",
    supportsManualAnnotations,
    supportsWordMarkers,
    supportsCfiNavigation,
    supportsReflowSettings: capabilities.supportsReflowSettings,
    readerSettings,
    passiveVocab,
    preglossEnabled,
    sentenceGlossEnabled,
    weaveEnabled,
    weaveMode,
    weavePercent,
    weavePercentExplicit,
    weaveStyle,
    readerSettingsRef,
    viewRef,
    markerStyle,
    markerStyleRef,
    markMatchingWordsRef,
    setMarkerStyle,
    setReaderSettings,
    textReaderNavigateRef,
    currentCfiRef,
    pushJump,
    getCurrentLabel,
    onMarkBookFinished: markReaderBookFinished,
    bookFormat: book?.format ?? "",
    openLearningCard,
    onToast: setReaderToast,
  });

  const continuousReadAloud = useContinuousReadAloud({
    bookId: continuousReadAloudAvailable ? bookId : undefined,
    viewRef,
    currentCfiRef,
    showHighlight: showContinuousReadingHighlight,
    clearHighlight: clearContinuousReadingHighlight,
    clearLegacyHighlight: clearReadingHighlight,
  });
  const continuousReadAloudActive = continuousReadAloud.state.status === "loading"
    || continuousReadAloud.state.status === "playing"
    || continuousReadAloud.state.status === "paused";

  // A player collapsed while the window was wide loses its home the moment the
  // window narrows past the breakpoint: the capsule lives in the header
  // cluster, and that cluster stops rendering. Expanding on the way down is
  // what keeps pause and stop reachable — the alternative is audio playing
  // with no control anywhere on screen.
  const collapsedReadAloud = continuousReadAloud.state.collapsed;
  const setReadAloudCollapsed = continuousReadAloud.setCollapsed;
  useEffect(() => {
    if (!isNarrow || !collapsedReadAloud) return;
    setReadAloudCollapsed(false);
  }, [isNarrow, collapsedReadAloud, setReadAloudCollapsed]);

  const recordReadingSession = useCallback(async (input: {
    bookId: string;
    startedAt: number;
    endedAt: number;
    activeSeconds: number;
  }) => {
    await invoke("record_reading_session", {
      input,
    });
  }, []);
  useReadingSessionTracker({
    bookId: bookId ?? null,
    enabled: true,
    readerReady: bookReady,
    record: recordReadingSession,
  });
  useEffect(() => {
    if (!bookReady) return;
    window.dispatchEvent(new Event(READING_ACTIVITY_EVENT));
  }, [bookReady]);

  useReadingHighlight({ viewRef, showReadingHighlight, clearReadingHighlight });

  // Reading aloud is anchored to this book's text — it paints a highlight into
  // the page and follows the audio through it — so leaving the reader ends it.
  // Nothing else does now that a dismissed card no longer cancels playback.
  useEffect(() => () => cancelSpeech(), []);

  // The X-Ray card only dismisses itself once the reader has actually landed on
  // the occurrence, so this must report the real outcome rather than "we tried".
  // `flashNavigationTarget` already returns false for an unresolvable location
  // or a block that never rendered.
  const navigateToCurrentXrayOccurrence = useCallback(
    (location: string): Promise<boolean> => flashNavigationTarget(location),
    [flashNavigationTarget],
  );

  const navigateToSource = useCallback(async (
    source: AnchorTarget, recordJump = true, request?: number,
  ): Promise<AnchorOutcome> => {
    if (isTextBook && source.charStart != null) {
      return await flashNavigationTarget(
        textLocation(source.charStart, source.charEnd ?? source.charStart),
        recordJump,
      ) ? "anchored" : false;
    }
    if (book?.format === "pdf" && viewRef.current) {
      if (recordJump) pushJump(currentCfiRef.current, getCurrentJumpLabel());
      await viewRef.current.goTo(source.sectionIndex);
      // A PDF page is the finest address the format offers, so arriving on it
      // is as anchored as a PDF citation ever gets.
      return "anchored";
    }
    const view = viewRef.current;
    if (!view) return false;
    const isCurrent = () => viewRef.current === view
      && (request == null || request === quoteRequest.current);
    if (Number.isInteger(source.sectionIndex)) {
      for (const probe of citationSearchProbes(source)) {
        try {
          let cfi: string | undefined;
          for await (const result of view.search({ query: probe, index: source.sectionIndex })) {
            if (result === "done") break;
            if (result.cfi) {
              cfi = result.cfi;
              break;
            }
          }
          if (!isCurrent()) return false;
          view.clearSearch();
          if (cfi) {
            await flashNavigationTarget(cfi, recordJump);
            return "anchored";
          }
        } catch {
          if (!isCurrent()) return false;
          view.clearSearch();
        }
      }
      // Nothing matched character for character. A citation lifted off the page
      // mid-session always does; a sentence that came back out of the search
      // index often does not, because the extracted text and the rendered
      // markup disagree over punctuation, footnote markers, and soft hyphens.
      // Locate it by approximate match instead before giving up on the line.
      const anchored = await anchorQuoteCfi(view, source.sectionIndex, {
        exact: source.snippet,
        prefix: source.prefix,
        suffix: source.suffix,
        // No position hint: EPUB chunks carry no character offset at all, and
        // for the formats that do, the exact path above has already answered.
      });
      if (anchored) {
        if (!isCurrent()) return false;
        await flashNavigationTarget(anchored, recordJump);
        return "anchored";
      }
    }
    if (!isCurrent()) return false;
    if (source.sectionHref) {
      if (recordJump) pushJump(currentCfiRef.current, getCurrentJumpLabel());
      await view.goTo(source.sectionHref);
      return "section";
    }
    return false;
  }, [book?.format, flashNavigationTarget, getCurrentJumpLabel, isTextBook, pushJump, viewRef]);

  /** Follow a sentence of this book, and remember it for the next question. */
  const followSentence = useCallback(async (
    source: Parameters<typeof navigateToSource>[0],
    chapter?: string,
    ...rest: [recordJump?: boolean, request?: number]
  ) => {
    const from = chapters[currentChapterIndex]?.title;
    const outcome = await navigateToSource(source, ...rest).catch(() => false as const);
    if (outcome === false) return false;
    if (book) {
      const here = { bookId: book.id, title: book.title };
      // Only a line that was found and shown counts as one the reader saw.
      const text = outcome === "anchored" ? source.snippet : undefined;
      recordJumpBetween({ ...here, chapter: from }, { ...here, chapter, text });
    }
    return true;
  }, [book, chapters, currentChapterIndex, navigateToSource]);

  // Load book metadata and default settings from DB
  useEffect(() => {
    if (!bookId) return;
    let cancelled = false;
    dbSettingsLoadedRef.current = null;
    skipFrontMatterRef.current = true;
    setSettingsSettledBookId(null);
    setOpenedRendition({});
    const cachedBook = getCachedBook(bookId);
    setLoading(true);
    setFailedBookId(null);
    setReaderError(null);
    setBook(cachedBook);
    resetAnnotationState();
    currentCfiRef.current = null;
    chaptersRef.current = [];
    setChapters([]);
    setTocSavedState(undefined);
    liveStore.resetLocation();
    setBookReady(false);
    setTextInitialLocation(null);
    setTextTotalSourceLength(0);
    resetProgressReadout();
    flushBookProgress(bookId).then((saved) => {
      if (cancelled) return null;
      if (!saved) {
        setReaderError({ kind: "generic", detail: t("notes.saveFailed") });
        return null;
      }
      return getBook(bookId);
    }).then((b) => {
        if (cancelled || !b) return;
        currentCfiRef.current = b.current_cfi;
        setTextInitialLocation(b.current_cfi);
        setBook(b);
        if (isStandaloneWindow && b) {
          appWindow.setTitle(b.title);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setBook(null);
        setFailedBookId(bookId);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const autoSaveRevision = autoSaveRevisionRef.current;
    const globalSettingsPromise = getAllSettings().then((settings) => {
      if (!cancelled && autoSaveRevision === autoSaveRevisionRef.current) {
        progressWriter.setAutoSave(settings.auto_save !== "false");
      }
      return settings;
    }, (error: unknown) => {
      if (!cancelled && autoSaveRevision === autoSaveRevisionRef.current) progressWriter.setAutoSave(true);
      throw error;
    });
    Promise.all([
      globalSettingsPromise,
      customFontsLoaded(),
      // Per-book overrides — one row per key, the row's existence *is* the
      // override, and the only per-book store the reader has. Failing to read
      // them must not abort the load, so a book with unreadable rows simply
      // follows the global settings.
      getBookSettings(bookId).catch(() => ({} as Record<string, string>)),
      // The format shifts a default or two (a PDF scrolls; see
      // `globalsForFormat`), so the settings read it with the rest rather than
      // resolve once without it and flip the reader after it opened. Only the
      // format is taken from this read; the position comes from the one above,
      // after the progress flush.
      getBook(bookId).then((b) => b?.format ?? null, () => null),
    ]).then(([globalSettings, , perBookSettings, bookFormat]) => {
      if (cancelled) return;
      const g = globalSettings;
      skipFrontMatterRef.current = g.skip_front_matter !== "false";
      oneHandModeRef.current = g.one_hand_mode === "true";
      setOneHandMode(g.one_hand_mode === "true");
      setEdgePeek(g.reader_edge_peek !== "false");
      setZoneGuideShownFlag(g[ZONE_GUIDE_SHOWN_KEY]);
      adoptReadingAssistanceSettings(g);
      loadReaderSettingsSources(g, perBookSettings, bookFormat);
      setTocSavedState(parseTocSavedState(perBookSettings));
      restoreProgressReadout(perBookSettings);
      restoreSavedZoom();
      dbSettingsLoadedRef.current = bookId;
    }).catch(() => {}).finally(() => {
      // Releases the foliate open (see `settingsReady` in useFoliateView). The
      // open bakes these settings in, so letting it start first meant opening
      // the book once on defaults and again the moment this landed.
      if (!cancelled) setSettingsSettledBookId(bookId);
    });
    return () => {
      cancelled = true;
    };
  }, [
    adoptReadingAssistanceSettings,
    bookId,
    dbSettingsLoadedRef,
    loadReaderSettingsSources,
    readerSettingsRef,
    readerRetry,
    t,
    progressWriter,
    liveStore,
    resetAnnotationState,
    resetProgressReadout,
    restoreProgressReadout,
    restoreSavedZoom,
    setReaderSettings,
  ]);

  useWindowFramePersistence(bookId, isStandaloneWindow);
  const { dialog: cellularConsentDialog, requestConsent: requestCellularConsent } =
    useCellularDownloadConsent();
  const { availabilityState, retryAvailability } = useBookAvailability(book, setBook, requestCellularConsent);
  // The Retry button's own handler, minus the preparation branch — a book that
  // was waiting on iCloud has nothing to convert, it only ever needed its
  // bytes. Shared so an arriving download and a pressed button take the same
  // path back into the reader instead of two that can drift apart.
  const reopenBook = useCallback(() => {
    setReaderError(null);
    liveStore.commitLocationPatch({ currentSectionIndex: -1 });
    setReaderRetry((value) => value + 1);
  }, [liveStore, setReaderError, setReaderRetry]);
  const { download: bookDownload } = useReaderFileDiagnosis(
    book ? bookId : undefined,
    readerError,
    setReaderError,
    requestCellularConsent,
    reopenBook,
  );
  // Bound key/mouse triggers speak without opening any card, so the reader owns
  // its own playback slot alongside the cards and the selection menu.
  const { speak: speakSelection } = useSpeech();
  const readerActionLabel = useCallback((actionId: ReaderActionId) => {
    if (actionId.startsWith("custom_")) {
      const item = Object.values(learningCardConfig.selectionMenus)
        .flat()
        .find((candidate) => candidate.id === actionId);
      return item?.name ?? t("settings.tools.bindings.actions.custom");
    }
    return t(`settings.tools.bindings.actions.${actionId}`);
  }, [learningCardConfig.selectionMenus, t]);

  const handleReaderBinding = useCallback((trigger: string, interaction: ReaderInteraction | null) => {
    const binding = readerBindingsRef.current.find((item) => item.trigger === trigger);
    if (!binding) return false;
    if (!interaction) {
      const message = t("reader.bindingNeedsSelection", { action: readerActionLabel(binding.actionId) });
      const now = Date.now();
      if (lastBindingHudRef.current.message !== message || now - lastBindingHudRef.current.shownAt >= 3_000) {
        lastBindingHudRef.current = { message, shownAt: now };
        setBindingHud(message);
        if (bindingHudTimerRef.current !== null) window.clearTimeout(bindingHudTimerRef.current);
        bindingHudTimerRef.current = window.setTimeout(() => {
          bindingHudTimerRef.current = null;
          setBindingHud(null);
        }, 1_500);
      }
      return true;
    }
    const actionId = binding.actionId;
    if (actionId === "lookup" || actionId === "explain") {
      openLearningCard({ ...interaction, trigger: "word-quick-lookup" });
    } else if (actionId === "translate") {
      setTranslation({
        x: interaction.anchorRect.right,
        y: interaction.anchorRect.top,
        text: interaction.text,
        context: interaction.context,
        sentenceContext: selectionSentenceContextOf(interaction),
        cfi: interaction.location,
        weaveQuote: interaction.weaveQuote,
        weaveReplacements: interaction.weaveReplacements,
      });
    } else if (actionId === "speak") {
      speakSelection(interaction.text, interaction.kind);
    } else if (actionId === "copy") {
      void copyToClipboard(interaction.text);
    } else if (actionId === "ask_ai") {
      setAiContext({
        source: "context_menu",
        interaction,
        sentenceContext: selectionSentenceContextOf(interaction),
      });
      setSidePanel("ai");
    } else if (actionId === "collect" && bookId) {
      void collectWord({
        bookId,
        word: interaction.text,
        contextSentence: interaction.context,
        cfi: interaction.location,
      }).then(() => {
        window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
      });
    } else if (actionId === "highlight" && bookId && interaction.location) {
      void (async () => {
        if (interaction.kind === "word" && supportsWordMarkers && markMatchingWordsRef.current) {
          await enqueueByKey(wordMarksQueueKey(bookId), () =>
            invoke("set_word_mark_rule_enabled", {
              bookId,
              word: interaction.text,
              enabled: true,
              color: "lookup",
            }),
          );
          window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
        } else {
          await enqueueByKey(highlightsQueueKey(bookId), async () => {
            const highlights = await invoke<Highlight[]>("list_highlights", { bookId });
            const plan = await highlightMutationPlan(interaction, highlights);
            if (plan) await invoke("replace_highlights", {
              bookId,
              removeIds: plan.removeIds,
              additions: plan.additions,
            });
          });
          window.dispatchEvent(new CustomEvent("highlight-changed", { detail: { bookId } }));
        }
        await refreshAnnotations();
      })().catch((error) => console.error("Failed to run bound highlight action:", error));
    } else if (actionId.startsWith("custom_")) {
      const item = Object.values(learningCardConfig.selectionMenus)
        .flat()
        .find((candidate) => candidate.id === actionId && candidate.name && candidate.prompt);
      if (item?.name && item.prompt) {
        setCustomAction({ interaction, action: { name: item.name, prompt: item.prompt } });
      }
    }
    setContextMenu(null);
    return true;
  }, [
    bookId,
    learningCardConfig.selectionMenus,
    markMatchingWordsRef,
    openLearningCard,
    readerActionLabel,
    readerBindingsRef,
    refreshAnnotations,
    speakSelection,
    supportsWordMarkers,
    t,
    setSidePanel,
    setAiContext,
  ]);
  const handleOpenSearch = useCallback(() => {
    if (!supportsSearch) return;
    setSearchOpen(true);
    setTocOpen(false);
    setSettingsOpen(false);
    setSearchFocusToken((token) => token + 1);
  }, [supportsSearch, setSearchOpen, setTocOpen]);
  // ⌘K / Ctrl+K — chapter jumps. Toggles, like the library palette; a book
  // with no navigable chapter has nothing to offer, so the key stays inert.
  const handleToggleChapterPalette = useCallback(() => {
    // The ref, not the state: this handler is bound into every chapter
    // document, and a changing identity would re-bind them.
    if (!chaptersRef.current.some((chapter) => chapter.targetHref)) return;
    setChapterPaletteOpen((open) => !open);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || event.shiftKey || event.altKey) return;
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      handleToggleChapterPalette();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleToggleChapterPalette]);
  const installDocumentInteractions = useReaderInteractions({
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
    nativeReaderChrome: useNativeReaderChrome,
    transientOverlayOpenRef,
    onDismissOverlay: dismissTransientOverlay,
    oneHandModeRef,
    onTapZone: handleTapZone,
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
    onReturnJump: onChapterJumpBack,
    onOpenSearch: handleOpenSearch,
    onOpenChapterPalette: handleToggleChapterPalette,
    onEscape: forwardEscape,
  });

  const settingsReady =
    settingsSettledBookId !== null
    && settingsSettledBookId === bookId
    && !loading;

  const attachViewer = useFoliateView({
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
    onRenditionLayout: handleRenditionLayout,
    viewRef,
    viewerRef,
    flushReflowRef: flushFoliateReflowRef,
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
    notifyLocationChanged: handleLocationChanged,
    setChapters,
    setCurrentChapterIndex: liveStore.stageCurrentChapterIndex,
    setCurrentSectionIndex: liveStore.stageCurrentSectionIndex,
    setProgress: liveStore.stageProgress,
    setChapterProgress: liveStore.stageChapterProgress,
    setPageInfo: liveStore.stagePageInfo,
    setPacePosition: liveStore.stagePacePosition,
    setActiveVocabCfi,
    setTracesTab,
    setSidePanel,
    setContextMenu,
    setFootnote,
  });

  useReaderNavigation({
    bookId,
    bookReady,
    isTextBook,
    supportsCfiNavigation,
    textNavigationRegistration,
    viewRef,
    textReaderNavigateRef,
    notifyMarkChange,
    flashNavigationTarget,
    pushJump,
    getCurrentLabel,
    currentCfiRef,
    setSidePanel,
    setTracesTab,
    setInitialChatId,
  });

  const anchorViewportSizeRef = useRef<{ width: number; height: number } | null>(null);
  const hasAnchoredOverlay = Boolean(
    contextMenu || sentenceGlossCard || translation || customAction || footnote,
  );
  const hasAnchoredOverlayRef = useRef(hasAnchoredOverlay);
  useEffect(() => {
    hasAnchoredOverlayRef.current = hasAnchoredOverlay;
  }, [hasAnchoredOverlay]);

  useEffect(() => {
    const element = readerViewportEl;
    if (!element) return;
    let frame = 0;
    const update = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const nextRect = serializableRect(element.getBoundingClientRect());
        setReaderRect(nextRect);
        if (nextRect.width > 0 && nextRect.height > 0) {
          const nextSize = { width: nextRect.width, height: nextRect.height };
          if (shouldDismissAnchoredOverlaysOnResize(anchorViewportSizeRef.current, nextSize)) {
            anchorViewportSizeRef.current = nextSize;
            setContextMenu(null);
            setMenuGloss(null);
            setSentenceGlossCard(null);
            setTranslation(null);
            setCustomAction(null);
            setFootnote(null);
          } else if (!anchorViewportSizeRef.current || !hasAnchoredOverlayRef.current) {
            anchorViewportSizeRef.current = nextSize;
          }
        }
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
  }, [readerViewportEl]);

  // Toolbar buttons toggle their own panel open/closed. Traces reopens on
  // whichever of its tabs was last active (tracesTab persists across
  // close/reopen); the AI panel has only the conversation to reopen on.
  const toggleTracesPanel = () => {
    // Wide, the toolbar's way in lands on 「本章」 (design §12).
    if (!isNarrow && sidePanel !== "traces") setTracesTab("chapter");
    setSidePanel((prev) => toggleSidePanel(prev, "traces"));
  };

  const toggleAiPanel = () => {
    setSidePanel((prev) => toggleSidePanel(prev, "ai"));
  };

  /** Forces the traces panel open on a specific tab — used by non-toolbar entry points (a vocab marker click, "add note" from the selection menu). */
  const openTraces = (tab: TracesTab) => {
    setTracesTab(tab);
    setSidePanel("traces");
  };

  /** Forces the AI panel open — used by every "ask AI" entry point outside the toolbar. */
  const openAiChat = () => {
    setSidePanel("ai");
  };

  // The query string this reader arrived with, read once at mount.
  //
  // It used to be re-read from `window.location.search` inside each effect
  // below, and the first of them clears the URL — so on a phone, where the
  // reader is the main window and that clear actually runs, `cfi` was gone
  // before the effect that jumps to it ever looked. Every "open in reader"
  // that carried both a chat and a sentence therefore landed on whatever page
  // was last read. Snapshotting takes effect ordering out of it entirely.
  const [arrivalQuery] = useState(() => new URLSearchParams(window.location.search));
  // ...and each half of it is spent once. The snapshot outlives the URL, so
  // without this an unrelated later render would replay the arrival — jumping
  // the reader away from wherever they had since moved to.
  const arrivalSpent = useRef({ chat: false, source: false });

  // Handle navigation state from ChatsPage ("Open in Reader")
  // Supports both location.state (main window) and URL search params (standalone window)
  useEffect(() => {
    const state = location.state as { openChat?: boolean; chatId?: string } | null;
    const fromQuery = !arrivalSpent.current.chat && arrivalQuery.get("openChat") === "true";
    const openChat = state?.openChat || fromQuery;
    const chatId = state?.chatId || (fromQuery ? arrivalQuery.get("chatId") : null) || undefined;
    if (!openChat || !bookReady) return;
    arrivalSpent.current.chat = true;
    // Narrow keeps the page. The AI panel covers the whole screen on a phone
    // (`narrowPanel`), and its header reads「AI 助手」— so forcing it open on
    // arrival landed the reader on a screen indistinguishable from the one
    // they pressed "open in reader" to leave, and the book they asked for was
    // behind it. Every jump *inside* the reader already hands the screen back
    // this way (`closesOnNavigate`); an arrival from outside is the same
    // promise. The conversation is still selected, so opening the panel by
    // hand lands on it.
    if (!isNarrowNow()) setSidePanel("ai");
    if (chatId) setInitialChatId(chatId);
    if (!isStandaloneWindow) navigate(location.pathname, { replace: true });
  }, [arrivalQuery, bookReady, location.state, location.pathname, navigate, setSidePanel]);

  // Spend each arrival once, including in a standalone reader window.
  const spentQuoteKey = useRef<string | null>(null);
  useEffect(() => {
    if (!bookReady || !bookId || spentQuoteKey.current === location.key) return;
    const arrival = parseBookArrival(location.state, bookId);
    if (!arrival) return;
    spentQuoteKey.current = location.key;
    navigate(location.pathname, { replace: true });
    setBookTrail(arrival.trail);
    setShowQuoteHint(!!arrival.quote);
    setQuoteAnchorMissed(false);
    if (arrival.quote) {
      const request = quoteRequest.current;
      const { quote } = arrival;
      const from = arrival.trail[arrival.trail.length - 1];
      void navigateToSource(quoteTarget(quote), false, request).catch(() => false as const).then(outcome => {
        if (request !== quoteRequest.current) return;
        if (outcome !== "anchored") setQuoteAnchorMissed(true);
        if (from) recordArrival(from, quote, outcome);
      });
    } else if (arrival.restore.page != null && book?.format === "pdf") {
      viewRef.current?.goTo(arrival.restore.page).catch(() => {});
    } else if (arrival.restore.cfi) {
      void flashNavigationTarget(arrival.restore.cfi, false).catch(() => {});
    }
  }, [
    bookReady, bookId, book?.format, location.key, location.state, location.pathname,
    navigate, navigateToSource, flashNavigationTarget, viewRef,
  ]);

  // Handle source navigation and the optional vocabulary side panel.
  // Supports both location.state (main window) and URL search params (standalone window).
  useEffect(() => {
    const state = location.state as { openVocab?: boolean; cfi?: string; page?: number } | null;
    const fromQuery = !arrivalSpent.current.source;
    const openVocab = state?.openVocab || (fromQuery && arrivalQuery.get("openVocab") === "true");
    const cfi = state?.cfi || (fromQuery ? arrivalQuery.get("cfi") : null) || undefined;
    const page = parseArrivalPage(state?.page, fromQuery ? arrivalQuery.get("page") : null);
    if (!bookReady || (!openVocab && !cfi && page == null)) return;
    arrivalSpent.current.source = true;
    if (openVocab) {
      setTracesTab("vocab");
      // Same reason as the AI panel above: full-screen on a phone, and the
      // whole point of this arrival is the line it jumps to.
      if (!isNarrowNow()) setSidePanel("traces");
    }
    if (cfi && supportsCfiNavigation) flashNavigationTarget(cfi).catch(() => {});
    if (page != null && book?.format === "pdf") {
      pushJump(currentCfiRef.current, getCurrentJumpLabel());
      viewRef.current?.goTo(page).catch(() => {});
    }
    // Clear the state so it doesn't re-trigger
    if (!isStandaloneWindow) navigate(location.pathname, { replace: true });
  }, [
    arrivalQuery,
    book?.format,
    bookReady,
    flashNavigationTarget,
    getCurrentJumpLabel,
    location.state,
    location.pathname,
    navigate,
    pushJump,
    supportsCfiNavigation,
    viewRef,
    setSidePanel,
  ]);

  // The three panels below (TOC, settings, AI) stay mounted while closed —
  // they only hide with CSS — so they re-render on every relocate along with
  // the reader. `memo` on the components only bites if every prop keeps its
  // identity between renders, which is why these are `useCallback` rather than
  // inline arrows.
  /**
   * Hands the screen back to the page once the reader has picked a destination
   * out of a panel. A no-op wide, where the panel is docked beside the page and
   * closing it would throw away the list being worked through — see
   * `closesOnNavigate`.
   *
   * Reads the breakpoint with the unsubscribed `isNarrowNow()` rather than the
   * `isNarrow` already in scope so this keeps one identity for the life of the
   * reader. Everything it is threaded into is memoized precisely so the panels'
   * `memo` bites, and a callback that changed on a window resize would undo
   * that for every page turn afterwards.
   */
  const closeNarrowPanels = useCallback(() => {
    if (!closesOnNavigate(isNarrowNow())) return;
    setTocOpen(false);
    setSearchOpen(false);
    setSidePanel(null);
  }, [setSearchOpen, setSidePanel, setTocOpen]);

  const handleTocNavigate = useCallback((page: number) => {
    const chapter = chapters[page - 1];
    if (!chapter?.targetHref) return;
    // Refuse — with the panel kept up so the tap isn't silently consumed —
    // when the engine can't navigate yet; closing the panel around a no-op
    // reads as "tapped, nothing happened".
    if (isTextBook ? !textReaderNavigateRef.current : !viewRef.current) return;
    navigateToChapter(chapter.targetHref);
    closeNarrowPanels();
    // A card that was only floating has done its job; a pinned one stays.
    if (!isNarrowNow()) dismissFloating("left");
  }, [chapters, closeNarrowPanels, dismissFloating, isTextBook, navigateToChapter]);

  const closeReaderSettings = useCallback(() => setSettingsOpen(false), []);

  // Read once per open, by the popover itself. Stable identity so the memoized
  // panel doesn't re-render on every relocate along with everything else here.
  const measureReaderTextRect = useCallback(
    () => measureRenderedTextRect({ view: viewRef.current, viewport: readerViewportRef.current }),
    [],
  );

  // Measured once, as the right card opens floating — before paint, so a card
  // that has to sit down never shows over the text first. Later widths do not
  // re-measure: the text is translated or the page is narrower by then, and
  // neither is the geometry the decision is about.
  const rightCardWidthRef = useRef(RIGHT_CARD_WIDTH);
  // The graph stands beside the person card and leaves with it.
  useEffect(() => { if (sidePanel !== "traces") closeGraph(); }, [closeGraph, sidePanel]);
  useEffect(() => { rightCardWidthRef.current = panelWidth ?? RIGHT_CARD_WIDTH; }, [panelWidth]);
  const rightOpensFloating = !isNarrow && sides.right.mode === "float";
  useLayoutEffect(() => {
    if (!rightOpensFloating) {
      setRightFit(null);
      return;
    }
    const bounds = readerViewportRef.current?.getBoundingClientRect();
    const text = measureReaderTextRect();
    setRightFit(placeRightCard(
      bounds?.width ?? 0,
      text && bounds ? { left: text.left - bounds.left, right: text.right - bounds.left } : null,
      rightCardWidthRef.current,
    ));
  }, [rightOpensFloating, measureReaderTextRect]);

  const handlePassiveVocabChange = useCallback((enabled: boolean) => {
    const previous = passiveVocab;
    const request = ++passiveVocabToggleRevisionRef.current;
    setPassiveVocab({ ...previous, enabled });
    void saveSetting("passive_vocab_enabled", String(enabled))
      .then(() => {
        void notifyReadingAssistanceSettingsChanged(["passive_vocab_enabled"]).catch((error) => {
          console.error("Failed to notify passive vocabulary settings change:", error);
        });
      })
      .catch(() => {
        if (passiveVocabToggleRevisionRef.current !== request) return;
        setPassiveVocab((current) => current.enabled === enabled ? previous : current);
        setReaderToast(t("readerSettings.passiveVocabSaveFailed"));
      });
  }, [passiveVocab, setPassiveVocab, t]);

  const openPassiveVocabSettings = useCallback(() => openSettings({ section: "reading", view: "passiveVocab" }), []);

  // Only ever reached through the `bookId ? … : undefined` guard at the call
  // site; the check inside is what lets the callback itself stay stable.
  const clearLookupMarks = useCallback(async () => {
    if (!bookId) return;
    await enqueueByKey(wordMarksQueueKey(bookId), () =>
      invoke("clear_lookup_marks_for_book", { bookId }),
    );
    window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId } }));
    window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId } }));
    await refreshAnnotations();
  }, [bookId, refreshAnnotations]);

  const consumeAiContext = useCallback(() => setAiQuote(undefined), []);

  // Tapping a citation in an answer means "show me that passage", which on a
  // narrow screen it cannot do while the conversation is covering it. Nothing
  // is lost by closing: the panel is hidden rather than unmounted, so the
  // conversation is exactly where it was when the reader taps ✨ again.
  const navigateToCitedCfi = useCallback((cfi: string) => {
    flashNavigationTarget(cfi).catch(() => {});
    closeNarrowPanels();
  }, [closeNarrowPanels, flashNavigationTarget]);

  const navigateToCitedSource = useCallback((source: CitedSource) => {
    void followSentence(source, source.sectionTitle);
    closeNarrowPanels();
  }, [closeNarrowPanels, followSentence]);

  const navigateToQuote = useCallback((quote: QuotedSource) => {
    if (!book || book.id !== bookId) return;
    if (quote.bookId === book.id) {
      const request = ++quoteRequest.current;
      void followSentence(quoteTarget(quote), undefined, true, request);
      return;
    }
    // Capture before the asynchronous availability check, even on page zero.
    const page = liveStore.getState().currentSectionIndex;
    const from = {
      bookId: book.id,
      title: book.title,
      chapter: chapters[currentChapterIndex]?.title,
      ...(book.format === "pdf" && page >= 0 ? { page } : { cfi: currentCfiRef.current ?? undefined }),
    };
    void openQuoteBook({ bookId: quote.bookId, title: quote.bookTitle }, quoteRoute(quote, from, bookTrail));
  }, [book, bookId, bookTrail, chapters, currentChapterIndex, followSentence, liveStore, openQuoteBook]);

  const navigateToQuotedSource = useCallback((quote: QuotedSource) => {
    closeNarrowPanels();
    navigateToQuote(quote);
  }, [closeNarrowPanels, navigateToQuote]);

  // The two whole-book lists in the traces panel do not depend on where the
  // reader is, so their props hold still across page turns and their `memo`
  // skips the re-render — a book with a few hundred saved words otherwise
  // re-rendered every row on every turn. (语境 and 本章 do follow the page.)
  const openExport = useCallback(() => setExportOpen(true), []);
  const tracesVocabProps = useMemo<ComponentProps<typeof DictionaryPanel>>(() => ({
    bookId: bookId ?? "",
    bookTitle: book?.title,
    onNavigate: (cfi) => {
      flashNavigationTarget(cfi).catch(() => {});
      closeNarrowPanels();
    },
    initialWordCfi: activeVocabCfi,
    onWordDetailClosed: () => setActiveVocabCfi(null),
    onExport: openExport,
  }), [activeVocabCfi, book?.title, bookId, closeNarrowPanels, flashNavigationTarget, openExport]);
  const tracesNotesProps = useMemo<ComponentProps<typeof ReaderNotesPanel>>(() => ({
    bookId: bookId ?? "",
    currentCfi: () => currentCfiRef.current,
    onNavigate: (cfi) => {
      navigateToCfi(cfi);
      closeNarrowPanels();
    },
    selectedAnchor: selectedNoteAnchor,
    onSelectedAnchorHandled: () => {
      setSelectedNoteAnchor(null);
      viewRef.current?.deselect();
    },
    resolveChapter: resolveExportChapter,
    onExport: openExport,
  }), [bookId, closeNarrowPanels, navigateToCfi, openExport, resolveExportChapter, selectedNoteAnchor]);

  // Full-screen sheet curl synchronization: hide the static interactive outer
  // chrome synchronously on frame 0 of any curl drag/turn (avoiding React
  // re-render latency or double-rendered text). On narrow phones both the
  // overlaid silent top strip and bottom readout hand off to the sheet. On a
  // wide screen the bottom footer hands off the same way, and the left spine
  // steps back for the turn so nothing stands still over the turning paper.
  // On macOS the sheet also runs under the toolbar (`extendCurlUnderTitleBar`),
  // so the toolbar fades as the turn starts — the whole window turns as one
  // page, as on the phone. A pointer on the toolbar still holds it up.
  useEffect(() => {
    const setOuterChromeHidden = (active: boolean) => {
      if (silentHeaderRef.current) {
        silentHeaderRef.current.style.visibility = isFullscreenCurlHeaderOverlay && active ? "hidden" : "";
      }
      if (silentFooterRef.current) {
        silentFooterRef.current.style.visibility = active ? "hidden" : "";
      }
      const spine = readerBodyRowRef.current?.querySelector<HTMLElement>("[data-reader-spine]");
      if (spine) spine.style.opacity = active && !isNarrow ? "0" : "";
      if (active && extendCurlUnderTitleBar) noteChromeSheetTurn();
    };
    if (!bookReady || !isFullscreenCurlSheet) {
      setOuterChromeHidden(false);
      return;
    }
    const renderer = viewRef.current?.renderer as EventTarget | undefined;
    if (!renderer || typeof renderer.addEventListener !== "function") return;
    const onCurlState = (event: Event) => {
      const active = Boolean((event as CustomEvent<{ active?: boolean }>).detail?.active);
      setOuterChromeHidden(active);
    };
    renderer.addEventListener("curl-state", onCurlState);
    return () => {
      renderer.removeEventListener("curl-state", onCurlState);
      setOuterChromeHidden(false);
    };
  }, [
    bookReady,
    extendCurlUnderTitleBar,
    isFullscreenCurlHeaderOverlay,
    isFullscreenCurlSheet,
    isNarrow,
    noteChromeSheetTurn,
  ]);

  const curlReadAloudBarVisible = continuousReadAloudAvailable
    && continuousReadAloud.state.status !== "idle"
    && !continuousReadAloud.state.collapsed;

  // A card that is closing keeps its content until it has slid away, or it
  // would leave as an empty frame.
  const tocCardOpen = !isNarrow && sides.left.view === "toc" && leftCardLingering;
  const searchCardOpen = !isNarrow && sides.left.view === "search" && leftCardLingering;
  const tocPositionCard = useMemo(
    () => (currentChapterTitle ? (
      <TocPositionCard
        liveStore={liveStore}
        currentChapterTitle={currentChapterTitle}
        supportsScrubber={supportsScrubber}
        active={tocCardOpen}
      />
    ) : null),
    [currentChapterTitle, liveStore, supportsScrubber, tocCardOpen],
  );

  const awaitingRoutedBook = isAwaitingRoutedBook(
    loading && book?.id !== bookId,
    bookId,
    book?.id,
    failedBookId,
  );
  const resolvedReaderPaperBg = getThemeStyles(readerSettings.theme, readerSettings.customTheme).body;
  // Keep `book-open-morph`'s veil aligned with this book's actual paper colour
  // (including per-book overrides) and cache it for subsequent opens from Home.
  useEffect(() => {
    if (!bookId || settingsSettledBookId !== bookId) return;
    syncBookOpenBackground(bookId, resolvedReaderPaperBg);
  }, [bookId, resolvedReaderPaperBg, settingsSettledBookId]);

  // Signal `book-open-morph` only after the first page has genuinely rendered
  // and painted (or the reader settled on an error/download screen), so the
  // cover never fades out onto a spinner or mid-layout main-thread stall.
  const openVisualReady = Boolean(
    bookId && (
      bookReady
      || readerError
      || availabilityState
      || (!awaitingRoutedBook && !book)
    ),
  );
  useEffect(() => {
    if (!bookId || !openVisualReady) return;
    let cancelled = false;
    let innerFrame = 0;
    const outerFrame = window.requestAnimationFrame(() => {
      innerFrame = window.requestAnimationFrame(() => {
        if (cancelled) return;
        notifyBookOpenReady(bookId, {
          backgroundColor: settingsSettledBookId === bookId ? resolvedReaderPaperBg : undefined,
        });
      });
    });
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(outerFrame);
      if (innerFrame) window.cancelAnimationFrame(innerFrame);
    };
  }, [bookId, openVisualReady, resolvedReaderPaperBg, settingsSettledBookId]);

  if (awaitingRoutedBook) {
    return (
      <div className="flex flex-col items-center justify-center h-screen gap-3">
        <Spinner size="lg" className="text-text-muted" />
        <p className="text-text-muted text-callout">{t("reader.loading")}</p>
      </div>
    );
  }


  const returnToLibrary = () => {
    if (isStandaloneWindow) {
      appWindow.close().catch(() => navigate("/"));
    } else {
      leaveReader();
    }
  };

  const layingOutEpub = !bookReady && readerFormat === "epub"
    && capabilities.supportsReflowSettings && openedRendition.bookId === bookId && !!bookId;
  if (readerError) {
    // A parser error describes what the reader could not make of the bytes; if
    // the bytes were never there, that description is a red herring, so the
    // file's own verdict outranks it — including "damaged PDF", which is what
    // an unreadable file looks like from inside the parser.
    const fileProblem = fileStatusExplainsFailure(readerError.fileStatus);
    const invalidPdf = readerError.kind === "invalid-pdf" && !fileProblem;
    // The file is in iCloud and the backend is fetching it (D-013). Until that
    // watch ends, this is a wait, not a failure — the parser error underneath
    // is describing bytes that had not arrived yet, and putting a red icon and
    // "could not open" in front of a download in progress is exactly the thing
    // P5 asked to stop doing. It becomes a failure again only when the
    // download itself says so.
    const downloadEnded = bookDownload?.phase === "failed" || bookDownload?.phase === "cancelled";
    const fromDrive = readerError.fileStatus === "cloud_drive";
    const waitingOnDownload = (readerError.fileStatus === "icloud_placeholder" || fromDrive) && !downloadEnded;
    const fileMessage = readerError.fileStatus === "missing"
      ? t("reader.fileUnavailable")
      : readerError.fileStatus === "cloud_drive_failed"
        ? t("reader.downloadFromDriveFailed")
      : fromDrive
        ? (downloadEnded ? t("reader.downloadFromDriveFailed") : t("reader.downloadingFromDrive"))
      : readerError.fileStatus === "icloud_placeholder"
        ? (downloadEnded ? t("reader.downloadFailed") : t("reader.downloadingFromICloud"))
        : t("reader.fileUnreadable");

    if (waitingOnDownload) {
      // iCloud reports no percentage for a great many downloads, so the number
      // is shown when there is one and the spinner carries the wait when there
      // is not — never a 0% that would look stalled.
      const percent = bookDownload?.percent;
      return (
        <>
        <div role="status" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
          <Spinner size="lg" className="text-text-muted" />
          <p className="max-w-[420px] text-callout text-text-muted">
            {fromDrive
              ? t("reader.downloadingFromDrive")
              : percent === undefined
              ? t("reader.downloadingFromICloud")
              : t("reader.downloadingFromICloudPercent", { percent: Math.round(percent) })}
          </p>
          <Button variant="ghost" size="sm" onClick={returnToLibrary}>
            <ArrowLeft size={14} />
            {t("reader.returnToLibrary")}
          </Button>
        </div>
        {cellularConsentDialog}
        </>
      );
    }
    // Retry is worth offering whenever the file might be different next time —
    // an iCloud download finishing, a volume coming back — but not for a PDF
    // whose structure is broken, where it would fail identically.
    const showRetry = !invalidPdf;
    return (
      <>
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        {(invalidPdf || fileProblem) && (
          <div className="flex size-10 items-center justify-center rounded-md bg-danger-bg text-danger-text">
            <FileWarning size={20} aria-hidden="true" />
          </div>
        )}
        <div className="max-w-[560px]">
          <p className="text-text-primary text-subhead font-medium">
            {t(invalidPdf ? "reader.pdfInvalidTitle" : "reader.initializationFailed")}
          </p>
          <p className="mt-2 text-body leading-5 text-text-muted break-words">
            {fileProblem ? fileMessage : invalidPdf ? t("reader.pdfInvalidDescription")
              : layingOutEpub ? t("reader.firstPageFailed") : readerError.detail}
          </p>
          {/* The structure names above the raw parser message: enough to act on
              (repair and re-export rebuilds them) without putting three PDF
              internals in front of someone who only wanted to read a book.
              A file problem gets the same disclosure, but only the raw message
              — the structure explanation is about a PDF's insides, and the file
              never got far enough to have any. */}
          {(invalidPdf || ((fileProblem || layingOutEpub) && readerError.detail)) && (
            <details className="mx-auto mt-3 max-w-[520px] text-left">
              <summary className="cursor-pointer text-center text-caption text-text-secondary">
                {t("reader.errorDetails")}
              </summary>
              {invalidPdf && (
                <p className="mt-2 text-caption leading-5 text-text-muted">
                  {t("reader.pdfInvalidTechnical")}
                </p>
              )}
              {readerError.detail && (
                <p className="mt-2 rounded-md bg-bg-input px-3 py-2 font-mono text-caption leading-5 text-text-muted break-words">
                  {readerError.detail}
                </p>
              )}
            </details>
          )}
        </div>
        <div className="flex items-center gap-2">
          {showRetry && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                if (book && needsPreparation(book) && bookId) {
                  retryPreparation(book)
                    .then(() => getBook(bookId))
                    .then((updated) => {
                      setBook(updated);
                      setReaderError(null);
                      liveStore.commitLocationPatch({ currentSectionIndex: -1 });
                      setReaderRetry((value) => value + 1);
                    })
                    .catch((error) => setReaderError(
                      toReaderOpenError(error, book.render_format || book.format),
                    ));
                  return;
                }
                reopenBook();
              }}
            >
              {t("reader.retry")}
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={returnToLibrary}>
            <ArrowLeft size={14} />
            {t("reader.returnToLibrary")}
          </Button>
          {showRetry && (
            <Button variant="ghost" size="sm" onClick={() => setDiagnosticsPanelOpen(true)}>
              {t("reader.diagnosticDetails")}
            </Button>
          )}
        </div>
      </div>
      <ReaderDiagnosticsPanel
        open={diagnosticsPanelOpen}
        onClose={() => setDiagnosticsPanelOpen(false)}
      />
      {cellularConsentDialog}
      </>
    );
  }

  if (!book) {
    return (
      <div role="alert" className="flex h-screen flex-col items-center justify-center gap-4 px-6 text-center">
        <p className="max-w-[420px] text-callout text-text-muted">{t("reader.bookNotFound")}</p>
        <Button variant="ghost" size="sm" onClick={returnToLibrary}>
          <ArrowLeft size={14} />
          {t("reader.returnToLibrary")}
        </Button>
      </div>
    );
  }

  if (availabilityState) {
    const waitingForCloud = availabilityState === "converting" || availabilityState === "checking" || availabilityState === "icloud_placeholder" || availabilityState === "cloud_drive";
    const message = availabilityState === "converting"
      ? t("reader.preparingBook")
      : availabilityState === "conversion_failed"
      ? t("book.preparationFailed")
      : availabilityState === "missing"
      ? t("reader.fileUnavailable")
      : availabilityState === "error"
        ? t("reader.fileCheckFailed")
        : availabilityState === "timeout"
          ? t("reader.downloadTimeout")
          : availabilityState === "cellular_denied"
            ? t("reader.cellularDownloadDeclined")
          : availabilityState === "cloud_drive_failed"
            ? t("reader.downloadFromDriveFailed")
          : availabilityState === "cloud_drive"
            ? t("reader.downloadingFromDrive")
          : waitingForCloud
            ? t("reader.downloadingFromICloud")
            : t("reader.fileCheckFailed");
    return (
      <div className="flex flex-col items-center justify-center h-screen gap-4 px-6 text-center">
        {waitingForCloud && <Spinner size="lg" className="text-text-muted" />}
        <p className="text-text-muted text-callout max-w-[420px]">{message}</p>
        {!waitingForCloud && (
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => {
              if (availabilityState === "conversion_failed") {
                void retryPreparation(book).then(retryAvailability, retryAvailability);
              } else retryAvailability();
            }}>
              {t("reader.retry")}
            </Button>
            <Button variant="ghost" size="sm" onClick={returnToLibrary}>
              <ArrowLeft size={14} />
              {t("reader.returnToLibrary")}
            </Button>
          </div>
        )}
        {cellularConsentDialog}
      </div>
    );
  }

  const toggleTocPanel = () => {
    setTocOpen((open) => !open);
    setSettingsOpen(false);
    setSearchOpen(false);
  };

  const toggleSearchPanel = () => {
    setSearchOpen((open) => !open);
    setSettingsOpen(false);
    setTocOpen(false);
    setSearchFocusToken((token) => token + 1);
  };

  /**
   * The panel a narrow reader is showing over the page, and null on a wide one
   * — where the panels dock beside the page and nothing covers it.
   */
  const coveringPanel: ReaderPanelId | null = isNarrow
    ? narrowPanel({ tocOpen, searchOpen, sidePanel })
    : null;

  /**
   * The one heading a covering panel carries, and the one thing its ⟨ button
   * is labelled to leave. Literal `t()` calls per branch so the i18n key scan
   * (tests/i18n-keys.test.ts) can see them.
   */
  const coveringPanelTitle = (panel: ReaderPanelId): string => {
    if (panel === "toc") return t("reader.tocTitle");
    if (panel === "search") return t("reader.search.title");
    if (panel === "traces") return t("reader.traces.title");
    return t("reader.aiAssistant");
  };

  /** The one way out of a panel that has taken over the screen. */
  const closeAllPanels = () => {
    setTocOpen(false);
    setSearchOpen(false);
    setSidePanel(null);
  };

  const tocPanel = (variant: "column" | "card") => (
    <TableOfContents
      open={variant === "card" ? tocCardOpen : tocOpen}
      chapters={tocChapters}
      currentPage={currentChapterIndex + 1}
      onNavigate={handleTocNavigate}
      bookId={bookId}
      savedState={tocSavedState}
      variant={variant}
      lead={variant === "card" ? tocPositionCard : undefined}
    />
  );

  const searchPanel = (variant: "column" | "card", id: string) => (
    <BookSearchPanel
      open={variant === "card" ? searchCardOpen : searchOpen}
      onClose={() => setSearchOpen(false)}
      bookId={id}
      viewRef={viewRef}
      textSearchRef={textBookReaderRef}
      focusToken={searchFocusToken}
      variant={variant}
      onNavigateToCfi={(cfi) => {
        if (closesOnNavigate(isNarrowNow())) searchNavigationClosingRef.current = true;
        navigateToCfi(cfi);
        closeNarrowPanels();
      }}
    />
  );

  /**
   * What the right card shows: the open view, or while it slides away, the one
   * it was showing.
   */
  const rightShown = sidePanel ?? (isNarrow ? sheetRightView : rightCardLingering ? sides.right.view : null);

  /**
   * The right side's frame. Narrow, the panel rises in a bottom sheet (see
   * `narrowSheetProps`). Wide, it goes inside the 「浮笺」 card, which carries the views,
   * the pin and the drag edge — and is the element a drag resizes.
   */
  const wrapRightSide = (panel: ReactNode) => isNarrow ? (
    <BottomSheet {...narrowSheetProps(rightShown === "traces" ? "traces" : "ai")} open={coveringPanel === "ai" || coveringPanel === "traces"}>
      {panel}
    </BottomSheet>
  ) : (
    <ReaderRightSide
      side={sides.right}
      layoutMode={rightLayoutMode}
      seated={rightSeated}
      width={panelWidth ?? RIGHT_CARD_WIDTH}
      slotWidth={rightSlot}
      slotRef={rightSlotRef}
      cardRef={panelRef}
      canShowTraces={supportsCfiNavigation && Boolean(bookId)}
      onShowView={(view) => {
        if (view === "traces") setTracesTab("chapter");
        setSidePanel(view);
      }}
      onPin={() => pinSide("right")}
      onClose={() => setSidePanel(null)}
      onResizePointerDown={handlePanelResizePointerDown}
      frosted={useNativeReaderChrome}
      instantSlot={!isNarrow && platform.hasWindow}
    >
      {panel}
    </ReaderRightSide>
  );

  /**
   * The sheet a narrow panel rises in. One shape for all four, so a reader
   * learns one gesture: half the screen with the page still showing above,
   * the grabber to pull it taller or down and away.
   *
   * Inline rather than portaled, so the sheet keeps the reader theme's colours
   * (they are CSS variables on the shell), and kept mounted while closed, so
   * a scroll position, a search or a half-typed question survives a look at
   * the page — as it did when these were covering panels.
   *
   * The assistant takes no title: its own header (the conversation picker)
   * is the only bar it needs, and a second one above it was the doubled
   * header this replaced.
   */
  const narrowSheetProps = (panel: ReaderPanelId) => ({
    open: coveringPanel === panel,
    onClose: closeAllPanels,
    title: panel === "ai" ? undefined : coveringPanelTitle(panel),
    detents: true,
    inline: true,
    keepMounted: true,
    manageFocus: false,
    scroll: false,
  });

  /** X-Ray's primary entry point: the selection menu's "查看语境解释". Opens the traces panel on its 语境 tab with the interaction that seeds the answer. */
  const openXray = (interaction: ReaderInteraction) => {
    setContextMenu(null);
    setXrayInteraction(interaction);
    setTracesTab("xray");
    setSidePanel("traces");
  };

  /**
   * The read-aloud bar covers the bottom of the page on a phone, and it carries
   * its own chapter readout — so the silent strip underneath it would be saying
   * the same thing twice, in a place the reader cannot see anyway.
   */
  const readAloudBarVisible = continuousReadAloudAvailable
    && continuousReadAloud.state.status !== "idle"
    && !continuousReadAloud.state.collapsed;

  /**
   * The progress readout, in the two boxes that carry it.
   *
   * `compact` is the phone's 24pt strip, whose height the layout fixed in
   * advance: the desktop row grows to 44px under `touch:` and that is exactly
   * what a fixed-height strip must not do. Same state, same handler, same text
   * in both — only the box differs.
   */
  const progressReadout = (compact: boolean, enabled = true) => bookReady && (
    <ReaderProgressReadoutControl
      liveStore={liveStore}
      readoutStore={readoutStore}
      supportsScrubber={supportsScrubber}
      bookFormat={book.format}
      readingMode={readerSettings.readingMode}
      readerSettingsFlags={progressReadoutSettings}
      totalChars={readoutTotalChars}
      compact={compact}
      enabled={enabled}
      onCycle={cycleProgressReadoutMode}
    />
  );

  /** A PDF's zoom controls, which the phone moves out of the silent strip and into the raised chrome. */
  const pdfZoomControls = (
    <div className="flex items-center gap-1">
      <Button variant="icon" size="sm" onClick={() => handleZoom(-10)}>
        <Minus size={12} />
      </Button>
      <button
        type="button"
        onClick={handleZoomFit}
        title={t("reader.zoom.fitTooltip")}
        className={`text-caption font-medium min-w-[36px] px-1 text-center tabular-nums hover:opacity-100 touch:inline-flex touch:min-h-11 touch:min-w-11 touch:items-center touch:justify-center ${isStandaloneWindow ? "opacity-60" : "text-text-muted"} ${zoom === "fit" ? "" : "cursor-pointer"}`}
      >
        {zoom === "fit" ? t("reader.zoom.fit") : `${zoom}%`}
      </button>
      <Button variant="icon" size="sm" onClick={() => handleZoom(10)}>
        <Plus size={12} />
      </Button>
    </div>
  );

  /**
   * The raised chrome's function row.
   *
   * Every key puts the chrome away before it acts. The panel it opens covers
   * the page (z-50, above these bars at z-30), so leaving them up would only
   * mean finding them still there on the way back — and the typography sheet
   * would open with the bars showing through underneath it.
   *
   * Unavailable keys grey out rather than disappear: which five controls a book
   * offers is not something a reader should have to re-learn per format, and a
   * row that changes length between books is a row nobody builds muscle memory
   * for.
   */
  const chromeActions: Array<{
    id: string;
    label: string;
    icon: typeof List;
    active: boolean;
    disabled: boolean;
    run: () => void;
  }> = [
    {
      id: "contents",
      label: t("reader.chrome.contents"),
      icon: List,
      active: tocOpen,
      disabled: chapters.length === 0,
      run: toggleTocPanel,
    },
    {
      id: "search",
      label: t("reader.chrome.search"),
      icon: Search,
      active: searchOpen,
      disabled: !supportsSearch,
      run: toggleSearchPanel,
    },
    {
      id: "traces",
      label: t("reader.chrome.traces"),
      icon: Layers,
      active: sidePanel === "traces",
      disabled: !supportsCfiNavigation,
      run: toggleTracesPanel,
    },
    {
      id: "readAloud",
      label: t("reader.chrome.readAloud"),
      icon: Volume2,
      active: continuousReadAloud.state.status !== "idle",
      disabled: !continuousReadAloudAvailable || !bookReady,
      // Always ends with a transport on screen. Idle starts one (and `start()`
      // publishes `collapsed: false` itself); anything else is already running,
      // so the only thing between the reader and the controls is the collapse a
      // wide window let them make, and the chrome that this key closes.
      run: () => {
        if (continuousReadAloud.state.status === "idle") void continuousReadAloud.start();
        else continuousReadAloud.setCollapsed(false);
      },
    },
    {
      id: "typography",
      label: t("reader.chrome.typography"),
      icon: Type,
      active: settingsOpen,
      disabled: false,
      run: () => setSettingsOpen(true),
    },
  ];

  const themeColors = getThemeStyles(readerSettings.theme, readerSettings.customTheme);
  const readerScheme = readerColorScheme(readerSettings.theme, readerSettings.customTheme);
  const backgroundPicture = readerSettings.background;
  // With a picture behind the page, every in-flow layer between it and the
  // text has to be see-through: the shell paints the theme color once, the
  // picture sits on that at its own opacity, and the header, body, page and
  // footer stop painting over it. The raised bars and cards stay opaque —
  // they sit over the text and need a solid ground of their own.
  const pageColor = backgroundPicture ? "transparent" : themeColors.body;
  const inFlowChromeClass = isStandaloneWindow || platform.hasTitleBarInset
    ? ""
    : backgroundPicture ? "" : "bg-bg-surface";
  // The wide top row. In the library window on macOS it is the window's own
  // row: as tall as the lights' row and clear of them on the left, the way
  // the library pages put their tools level with the lights. A standalone
  // reader keeps the system's default lights and its slimmer strip.
  const wideHeaderBox = resolveWideReaderHeaderBoxClass(platform, isStandaloneWindow);
  const toolSize = isStandaloneWindow ? "md" : "toolbar";

  // Keep the Mac popover above the scrim even when the curl toolbar creates
  // a stacking context. Switching animations must not remount an open panel.
  const separateSettings = platform.hasTitleBarInset && !isNarrow;
  const settingsPanel = (
    <ReaderSettings
      open={settingsOpen}
      onClose={closeReaderSettings}
      anchorRef={settingsAnchorRef}
      measureTextRect={measureReaderTextRect}
      settings={readerSettings}
      globalSettings={globalReaderSettings}
      onSettingsChange={handleReaderSettingsChange}
      capabilities={capabilities}
      passiveVocab={passiveVocab}
      passiveVocabAvailable={passiveVocabAvailable}
      onPassiveVocabChange={handlePassiveVocabChange}
      onOpenPassiveVocabSettings={openPassiveVocabSettings}
      bookId={bookId}
      bookOverrides={bookOverrides}
      onRestoreBookOverrides={restoreBookOverrides}
      onUndoRestoreBookOverrides={undoRestoreBookOverrides}
      onPromoteBookOverrides={promoteBookOverrides}
      onUndoPromoteBookOverrides={undoPromoteBookOverrides}
      onClearLookupMarks={bookId ? clearLookupMarks : undefined}
    />
  );


  // `relative` on the shell is the containing block for the raised chrome. The
  // two bars are absolute children of this box rather than flex siblings of
  // <main>, so opening and closing them costs no reflow inside the chapter.
  return (
    <ReaderMarkStoreContext.Provider value={markSource}>
    <PanelSelectionContext.Provider value={openPanelSelectionMenu}>
    <div
      data-reader-shell
      className={`relative flex flex-col h-screen ${backgroundPicture ? "isolate" : "bg-bg-page"}${readerScheme ? ` scheme-${readerScheme}` : ""}`}
      style={{
        ...getReaderThemeVars(readerSettings.theme, readerSettings.customTheme),
        ...(backgroundPicture || platform.hasTitleBarInset ? { backgroundColor: themeColors.body } : null),
      } as React.CSSProperties}
    >
      <SheetHostContext.Provider value={sheetHost}>
      {/* Everything but the phone's sheets: the screen that steps back while
          one is up (`.motion-recede`). The sheets render into the host after
          it, still inside the shell so they wear the reader theme, but not
          inside the box that scales. Same size as the shell, and positioned,
          so the raised chrome's absolute bars measure against the same box. */}
      <div
        data-reader-stage
        className="motion-recede relative flex min-h-0 flex-1 flex-col"
        style={extendCurlUnderTitleBar ? { overflow: "hidden" } : undefined}
      >
      {backgroundPicture && (
        <div
          aria-hidden
          data-reader-background
          className="pointer-events-none absolute inset-0 -z-10 bg-cover bg-center"
          style={{
            backgroundImage: `url("${convertFileSrc(backgroundPicture.path)}")`,
            opacity: backgroundPicture.opacity / 100,
          }}
        />
      )}
      {/* Invisible overlay to close Aa settings when tapping outside.
          On iOS native Aa sheet and coarse-pointer wide touch screens (e.g.
          Android tablets), commit dismissal on `click` and keep a brief close
          shield through the popover exit so taps never fall through to prose. */}
      <ReaderSettingsScrim
        open={settingsOpen}
        nativeChrome={useNativeReaderChrome}
        onDismiss={closeReaderSettings}
      />
      {/* Header */}
      {/* Below the breakpoint this is the silent strip: 40pt, three controls,
          and a height the layout can count on. Its height is load-bearing —
          <main> is its flex sibling, so anything that changes it changes the
          viewport's box and makes foliate re-columnize the whole chapter. That
          is why the rest of the toolbar moved into a floating bar rather than
          into a taller header. */}
      {/* Wide, the bar fades and goes inert after two page turns but keeps its
          height. Its pointer events then land on this wrapper, which brings
          it back. */}
      <div
        ref={silentHeaderRef}
        className={isFullscreenCurlHeaderOverlay
          ? "pointer-events-none absolute inset-x-0 top-0 z-20"
          : extendCurlUnderTitleBar ? "relative z-20 shrink-0" : "shrink-0"}
        {...chromeHoverHandlers}
      >
      <header
        className={isNarrow
          // Narrow, the strip is part of the page: its colour, no rule under
          // it. The controls that need a surface float above it in glass.
          ? `flex shrink-0 relative select-none ${TOP_INSET}`
          : useNativeReaderChrome
            // iPad wide with native iOS reader chrome: keep a zero-glass quiet
            // paper header that clears the status bar and yields silently to
            // the native Liquid Glass top bar when chrome is summoned.
            ? "flex shrink-0 relative select-none pt-[max(0.5rem,var(--spacing-safe-top))] pl-[max(var(--spacing-section),var(--spacing-safe-left))] pr-[max(var(--spacing-section),var(--spacing-safe-right))]"
            : `flex items-center justify-between gap-1 ${wideHeaderBox} shrink-0 relative select-none transition-opacity duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${chromeFaded ? "opacity-0" : ""} ${inFlowChromeClass}`}
        inert={!useNativeReaderChrome && chromeFaded}
        style={isFullscreenCurlHeaderOverlay || extendCurlUnderTitleBar ? {
          backgroundColor: "transparent",
          ...(isStandaloneWindow ? { color: themeColors.text } : null),
        } : isStandaloneWindow ? {
          backgroundColor: pageColor,
          color: themeColors.text,
        } : (isNarrow || useNativeReaderChrome) ? { backgroundColor: pageColor } : undefined}
      >
        {platform.hasTitleBarInset && (
          <div data-tauri-drag-region className={`absolute top-0 left-0 right-0 ${isStandaloneWindow || isNarrow ? "h-titlebar-slim" : "h-titlebar"}`} />
        )}

        {isNarrow || useNativeReaderChrome ? (
          <NarrowSilentHeader
            liveStore={liveStore}
            bookFormat={book.format}
            currentChapterTitle={currentChapterTitle}
            coveringPanel={coveringPanel}
            sidePanel={sidePanel}
            isFullscreenCurlHeaderOverlay={isFullscreenCurlHeaderOverlay}
            openMainLibrary={openMainLibrary}
            onCloseAllPanels={closeAllPanels}
            onLeaveReader={leaveReader}
            onOpenChrome={() => setChromeOpen(true)}
            onToggleAiPanel={toggleAiPanel}
          />
        ) : (
          <>
        {/* Left section */}
        <div className="flex min-w-0 items-center gap-2 md:gap-3">
          {isStandaloneWindow ? (
            <button
              type="button"
              onClick={openMainLibrary}
              aria-label={t("reader.returnToLibrary")}
              className="hidden size-10 cursor-pointer items-center justify-center rounded-full bg-accent md:flex"
            >
              <BookOpen size={20} className="text-on-accent" />
            </button>
          ) : (
            <>
              {/* 「← 书架」: the way out names where it goes. Button's own
                  `touch:` sizes take it to 44px on a coarse pointer. */}
              <div className="toolbar-group">
                <Button
                  variant="ghost"
                  size="toolbar"
                  className="text-text-secondary"
                  title={t("reader.returnToLibrary")}
                  onClick={() => leaveReader()}
                >
                  <ArrowLeft size={16} />
                  {t("reader.backToShelf")}
                </Button>
              </div>
            </>
          )}

          {isStandaloneWindow ? (
            <>
              {/* TOC on left in standalone window */}
              <div className="w-px h-6 bg-current opacity-15" />
              <Button
                variant="icon"
                size="md"
                active={tocOpen}
                className={`touch:size-11 ${tocOpen ? "bg-accent-bg" : ""}`}
                aria-label={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                aria-expanded={tocOpen}
                title={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                onClick={toggleTocPanel}
              >
                <List size={16} />
              </Button>
              {supportsSearch && (
                <Button
                  variant="icon"
                  size="md"
                  active={searchOpen}
                  className={`touch:size-11 ${searchOpen ? "bg-accent-bg" : ""}`}
                  aria-label={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  aria-expanded={searchOpen}
                  title={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  onClick={toggleSearchPanel}
                >
                  <Search size={16} />
                </Button>
              )}
            </>
          ) : (
            <>
              {/* One line in the main window, straight after 「← 书架」: the
                  chapter, at the button's size and a step quieter, on the same
                  centre line as the tools on the right. The book's name stays
                  the page heading for assistive tech. */}
              <h1 className="sr-only">{book.title}</h1>
              <DesktopHeaderLocationLabel
                liveStore={liveStore}
                bookFormat={book.format}
                bookTitle={book.title}
                currentChapterTitle={currentChapterTitle}
                className="min-w-0 truncate text-body leading-5 text-text-muted"
                showTitle
              />
            </>
          )}
        </div>

        {/* Center — the same one line in a standalone window. Absolutely
            centred, so it has no flex box to be squeezed by and would sit
            straight on top of the buttons at phone width; capped rather than
            hidden. The window title (set when the book loads) names the book. */}
        {isStandaloneWindow && (
          <div className="absolute left-1/2 max-w-[45%] -translate-x-1/2 pointer-events-none">
            <h1 className="sr-only">{book.title}</h1>
            <DesktopHeaderLocationLabel
              liveStore={liveStore}
              bookFormat={book.format}
              bookTitle={book.title}
              currentChapterTitle={currentChapterTitle}
              className="truncate text-body leading-5 opacity-60"
              style={{ color: "inherit" }}
            />
          </div>
        )}

        {/* Right section */}
        <div className={isStandaloneWindow ? "flex shrink-0 items-center" : "toolbar-group shrink-0"}>
          {/* TOC button in main window */}
          {!isStandaloneWindow && (
            <>
              <Button
                variant="icon"
                size={toolSize}
                active={tocOpen}
                className={`touch:size-11 ${tocOpen ? "bg-accent-bg" : ""}`}
                aria-label={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                aria-expanded={tocOpen}
                title={t(tocOpen ? "reader.tocClose" : "reader.tocOpen")}
                onClick={toggleTocPanel}
              >
                <List size={16} />
              </Button>
              {supportsSearch && (
                <Button
                  variant="icon"
                  size={toolSize}
                  active={searchOpen}
                  className={`touch:size-11 ${searchOpen ? "bg-accent-bg" : ""}`}
                  aria-label={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  aria-expanded={searchOpen}
                  title={t(searchOpen ? "reader.search.close" : "reader.search.open")}
                  onClick={toggleSearchPanel}
                >
                  <Search size={16} />
                </Button>
              )}
            </>
          )}

          {/* Read-aloud keeps its whole cluster or nothing: the collapsed
              transport is five controls in a row, which is the entire phone
              strip on its own. Below the breakpoint it lives in the raised
              chrome's function row, and once playing it has the floating bar
              over the page. */}
          {continuousReadAloudAvailable && (
            continuousReadAloud.state.collapsed && continuousReadAloud.state.status !== "idle" ? (
              <ContinuousReadAloudToolbar
                state={continuousReadAloud.state}
                labels={continuousReadAloudLabels}
                onStart={() => { void continuousReadAloud.start(continuousReadAloud.state.status === "finished"); }}
                onPause={continuousReadAloud.pause}
                onResume={continuousReadAloud.resume}
                onStop={continuousReadAloud.stop}
                onPrevious={() => { void continuousReadAloud.previous(); }}
                onNext={() => { void continuousReadAloud.next(); }}
                onRateChange={continuousReadAloud.setRate}
                onCollapsedChange={continuousReadAloud.setCollapsed}
              />
            ) : (
              <Button
                variant="icon"
                size={toolSize}
                active={continuousReadAloud.state.status !== "idle"}
                className="touch:size-11"
                disabled={!bookReady}
                aria-label={t("reader.continuousReadAloud.start")}
                title={t("reader.continuousReadAloud.start")}
                onClick={() => {
                  if (continuousReadAloud.state.status === "idle") void continuousReadAloud.start();
                  else continuousReadAloud.setCollapsed(true);
                }}
              >
                <Volume2 size={16} />
              </Button>
            )
          )}

          <button
            // `ReaderSettings` measures its popover against this button. Below
            // the breakpoint neither exists: the header is the phone strip, and
            // the settings render as a full-screen sheet that has nothing to
            // anchor to and skips the measurement entirely.
            ref={settingsAnchorRef}
            onClick={() => {
              setSettingsOpen((open) => !open);
              setTocOpen(false);
              setSearchOpen(false);
            }}
            aria-label={t("reader.typography")}
            title={t("reader.typography")}
            className={`hidden md:flex items-center justify-center gap-1 ${isStandaloneWindow ? "size-9" : "size-7"} touch:size-11 rounded-full cursor-pointer transition-colors ${
              settingsOpen ? "text-accent-text" : isStandaloneWindow ? "opacity-60 hover:opacity-100" : "text-text-muted hover:bg-bg-input"
            }`}
          >
            <span className="text-subhead font-semibold leading-6">A</span>
            <span className="text-caption font-semibold leading-4">A</span>
          </button>

          {supportsCfiNavigation && (
            <Button
              variant="icon"
              size={toolSize}
              active={sidePanel === "traces"}
              className="touch:size-11"
              aria-label={t("reader.side.chapter")}
              title={t("reader.side.chapter")}
              onClick={toggleTracesPanel}
            >
              <Layers size={16} />
            </Button>
          )}

          <Button
            variant="icon"
            size={toolSize}
            active={sidePanel === "ai"}
            className="touch:size-11"
            aria-label={t("reader.aiAssistant")}
            title={t("reader.aiAssistant")}
            onClick={toggleAiPanel}
          >
            <AiMark size={16} />
          </Button>
        </div>
          </>
        )}

        {/* Outside the width branch on purpose. Below the breakpoint the
            typography controls are a full-screen sheet reached from the raised
            chrome, so they have to stay mounted even though the toolbar that
            anchors them on desktop is not rendered. On iOS/iPadOS with native
            reader chrome, Swift presents the native Liquid Glass Aa sheet. */}
        {useNativeReaderChrome ? (
          <NativeReaderTypographyBridge
            open={settingsOpen}
            onClose={closeReaderSettings}
            settings={readerSettings}
            onSettingsChange={handleReaderSettingsChange}
            capabilities={capabilities}
            passiveVocab={passiveVocab}
            passiveVocabAvailable={passiveVocabAvailable}
            onPassiveVocabChange={handlePassiveVocabChange}
            onOpenPassiveVocabSettings={openPassiveVocabSettings}
            bookId={bookId}
            bookOverrides={bookOverrides}
            onRestoreBookOverrides={restoreBookOverrides}
            onUndoRestoreBookOverrides={undoRestoreBookOverrides}
            onPromoteBookOverrides={promoteBookOverrides}
            onUndoPromoteBookOverrides={undoPromoteBookOverrides}
            onClearLookupMarks={bookId ? clearLookupMarks : undefined}
          />
        ) : (
          !separateSettings && settingsPanel
        )}
      </header>
      </div>

      {separateSettings && settingsPanel}

      {/* Body */}
      {/* `relative` is what the narrow panels position against — see `panelShellClass`. */}
      <div
        ref={readerBodyRowRef}
        className={extendCurlUnderTitleBar ? "relative flex min-h-0 flex-1" : "relative flex flex-1 overflow-hidden"}
        style={{ backgroundColor: pageColor }}
      >
        {!isNarrow && (earHoldsCards || (aiStreaming && sidePanel !== "ai")) && (
          <ReaderBookmarkEar
            holds={earHoldsCards ? "cards" : "conversation"}
            chip={foldedCards.chip}
            writing={earHoldsCards ? foldedCards.writing : true}
            // Folded cards come back first: they are what the page turn took
            // away. A conversation still answering keeps the ear after that.
            onOpen={() => (earHoldsCards ? unfoldLearningCards() : setSidePanel("ai"))}
          />
        )}
        {isNarrow ? (
          <>
            {!useNativeReaderChrome && (
              <BottomSheet {...narrowSheetProps("toc")}>
                <div className="min-h-0 flex-1">{tocPanel("column")}</div>
              </BottomSheet>
            )}
            {!useNativeReaderChrome && supportsSearch && bookId && (
              <BottomSheet {...narrowSheetProps("search")}>
                <div className="min-h-0 flex-1">{searchPanel("column", bookId)}</div>
              </BottomSheet>
            )}
          </>
        ) : (
          <ReaderLeftSideWithSpine
            liveStore={liveStore}
            chapters={chapters}
            sectionFractions={sectionFractions}
            side={useNativeReaderChrome
              ? { mode: "closed", view: "search" }
              : sides.left}
            textArea={readerViewportEl}
            footerArea={silentFooterEl}
            textBox={spineTextBox}
            slotWidth={useNativeReaderChrome ? 0 : leftSlot}
            slotRef={leftSlotRef}
            chapterCount={tocChapterCount}
            canSearch={Boolean(supportsSearch && bookId)}
            peekOnHover={edgePeek}
            frosted={useNativeReaderChrome}
            instantSlot={!isNarrow && platform.hasWindow}
            onPeek={peekLeftSide}
            onEndPeek={endLeftPeek}
            onPin={() => pinSide("left")}
            onShowView={(view) => {
              if (view === "toc") {
                setTocOpen(true);
                return;
              }
              setSearchOpen(true);
              setSearchFocusToken((token) => token + 1);
            }}
          >
            {/* Both stay mounted, so a search survives a look at the TOC. */}
            {!useNativeReaderChrome && (
              <div className={tocCardOpen ? "h-full" : "hidden"}>{tocPanel("card")}</div>
            )}
            {!useNativeReaderChrome && supportsSearch && bookId && (
              <div className={searchCardOpen ? "h-full" : "hidden"}>{searchPanel("card", bookId)}</div>
            )}
          </ReaderLeftSideWithSpine>
        )}
        <div
          className="relative flex-1 flex flex-col min-w-0 transition-[translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none"
          style={{
            backgroundColor: pageColor,
            // The text stepping aside for a floating right card: a translation,
            // never a reflow. See `placeRightCard`.
            translate: rightShift ? `${-rightShift}px 0` : undefined,
          }}
        >
          <main
            ref={attachReaderViewport}
            data-reader-fullscreen-sheet={isFullscreenCurlSheet ? "true" : undefined}
            className="reader-page-viewport flex-1 relative overflow-hidden"
            style={{
              backgroundColor: pageColor,
              ...(extendCurlUnderTitleBar ? { overflow: "visible" } : null),
              ...(isFullscreenCurlSheet ? {
                "--lantern-sheet-inset-top": isNarrow
                  ? (platform.hasTitleBarInset
                    ? "calc(var(--spacing-titlebar-slim) + 56px)"
                    : "calc(var(--spacing-safe-top) + 56px)")
                  : "48px",
                "--lantern-sheet-inset-bottom": isNarrow
                  ? "calc(max(0.5rem, var(--spacing-safe-bottom)) + 40px)"
                  : "max(56px, calc(max(0.5rem, var(--spacing-safe-bottom)) + 48px))",
              } : null),
            } as React.CSSProperties}
            onClick={() => {
              setSettingsOpen(false);
              // Clicks inside the iframe (text content) don't bubble out
              // through the sandbox boundary, so this fires only for clicks
              // on the margins/white space around the page — i.e. "anywhere
              // else" from the reader's perspective. Drop the in-iframe text
              // selection so the highlight doesn't linger.
              viewRef.current?.deselect?.();
            }}
          >
            {isTextBook ? (
              settingsReady ? (
                <TextBookReader
                  ref={textBookReaderRef}
                  key={`${book.id}:${readerRetry}`}
                  bookId={book.id}
                  initialLocation={textInitialLocation}
                  settings={readerSettings}
                  onReady={handleTextBookReady}
                  onProgress={handleTextBookProgress}
                  onInteraction={openLearningInteraction}
                  onError={handleTextBookError}
                  onRegisterNavigation={registerTextBookNavigation}
                  onRegisterPageNavigation={registerTextBookPageNavigation}
                  onHighlightClick={handleTextHighlightClick}
                  doubleClickQuickLookup={doubleClickQuickLookup}
                  markerStyle={markerStyle}
                  onReaderBinding={handleReaderBinding}
                  // The same handler the foliate tap-zone loop calls. Text books
                  // never get that loop — `readerOpenKey()` returns null for them,
                  // and they have no chapter iframe to attach listeners to — so
                  // the phone's three zones have to come in through the component.
                  onTapZone={handleTapZone}
                  chromeOpenRef={chromeOpenRef}
                  nativeReaderChrome={useNativeReaderChrome}
                  transientOverlayOpenRef={transientOverlayOpenRef}
                  onDismissOverlay={dismissTransientOverlay}
                  oneHandModeRef={oneHandModeRef}
                  preglossEnabled={preglossEnabled}
                  onPreglossTap={openPreglossCard}
                  sentenceGlossEnabled={sentenceGlossEnabled}
                  onSentenceGlossTap={openSentenceGlossCard}
                  weaveEnabled={weaveEnabled}
                  weaveMode={weaveMode}
                  weavePercent={weavePercent}
                  weavePercentExplicit={weavePercentExplicit}
                  weaveStyle={weaveStyle}
                  onWeaveTap={openWeaveCard}
                />
              ) : null
            ) : (
              <div
                ref={attachViewer}
                className="w-full h-full"
                style={book.format === "pdf" ? { backgroundColor: "#ffffff" } : undefined}
                onClick={handleViewerHostClick}
              />
            )}
            {book.format === "pdf" && (() => {
              const overlay = getPdfOverlays(readerSettings.theme, readerSettings.customTheme);
              if (!overlay) return null;
              return overlay.layers.map((style, i) => (
                <div
                  key={i}
                  className="z-10 pointer-events-none absolute inset-0"
                  style={style}
                />
              ));
            })()}
            {(ocrAvailable && ocrHudOpen) || bindingHud ? (
              <div className="pointer-events-none absolute bottom-5 left-1/2 z-40 flex w-full -translate-x-1/2 justify-center px-3">
                {ocrAvailable && ocrHudOpen ? (
                  <OcrReaderHud
                    packageStatus={ocrPackage.status}
                    packageError={ocrPackage.errorCode}
                    job={ocrJob.job}
                    jobError={ocrJob.errorCode}
                    busyAction={ocrJob.action}
                    onOpenSettings={() => void openOcrSettings()}
                    onStart={startOcr}
                    onCancel={() => void ocrJob.cancel().catch(() => {})}
                    onRetry={retryOcr}
                    onDismiss={() => setOcrHudOpen(false)}
                  />
                ) : (
                  <div
                    role="status"
                    className="max-w-[min(520px,calc(100%_-_24px))] rounded-md bg-[#18181B]/90 px-3 py-2 text-center text-caption leading-5 text-white shadow-popover"
                  >
                    {bindingHud}
                  </div>
                )}
              </div>
            ) : null}
            {!bookReady && (
              <div role="status" aria-busy="true" className="absolute inset-0 z-20 bg-bg-surface flex items-center justify-center">
                <div className="flex flex-col items-center gap-3">
                  <Spinner size="lg" className="text-text-muted" />
                  <LoadingNote className="text-callout text-text-muted">
                    {t(layingOutEpub ? "reader.layingOutPage" : "reader.preparingBook")}
                  </LoadingNote>
                  {showStuckHint && (
                    <button
                      type="button"
                      className="mt-1 cursor-pointer text-caption text-accent-text underline-offset-2 hover:underline"
                      onClick={() => setDiagnosticsPanelOpen(true)}
                    >
                      {t("reader.diagnostics.stuckHint")}
                    </button>
                  )}
                </div>
              </div>
            )}
            {/* Arriving in a book the reader did not choose to open needs an
                explanation and a way out, both in the same strip. It stays put
                until dismissed rather than fading like the in-book return pill:
                that pill offers to undo a jump inside a book the reader knows
                they are in, and this one is the only thing saying why they are
                somewhere else. */}
            {showQuoteHint && previousBook && (
              <div
                role="status"
                className="absolute inset-x-0 top-0 z-20 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b border-border bg-bg-surface/95 px-4 py-2 text-caption text-text-muted backdrop-blur"
              >
                <span>
                  {quoteAnchorMissed
                    ? t("reader.crossBookJump.arrivedAtChapter", { book: previousBook.title })
                    : t("reader.crossBookJump.arrived", { book: previousBook.title })}
                </span>
                <button
                  type="button"
                  className="cursor-pointer font-medium text-accent-text hover:opacity-70"
                  onClick={returnToBook}
                >
                  {t("reader.crossBookJump.return", { book: previousBook.title })}
                </button>
                <button
                  type="button"
                  className="cursor-pointer hover:text-text-primary"
                  onClick={() => {
                    setShowQuoteHint(false);
                    setQuoteAnchorMissed(false);
                  }}
                >
                  {t("reader.crossBookJump.dismiss")}
                </button>
              </div>
            )}
            {quoteJumpUnavailable && (
              <div
                role="status"
                className="absolute inset-x-0 bottom-20 z-30 flex justify-center px-4"
              >
                <button
                  type="button"
                  onClick={() => setQuoteJumpUnavailable(null)}
                  className="max-w-[min(520px,calc(100%_-_24px))] cursor-pointer rounded-md bg-[#18181B]/90 px-3 py-2 text-center text-caption leading-5 text-white shadow-popover"
                >
                  {t("reader.crossBookJump.unavailable", { book: quoteJumpUnavailable })}
                </button>
              </div>
            )}
            <ReaderMainReadAloudAndJumpOverlays
              liveStore={liveStore}
              isNarrow={isNarrow}
              jumpHistoryLabel={jumpHistoryLabel ?? previousBook?.title ?? null}
              jumpHistoryVisible={jumpHistoryLabel != null ? jumpHistoryVisible : !!previousBook}
              onJumpBack={handleJumpBack}
              readAloudBarVisible={readAloudBarVisible}
              continuousReadAloud={continuousReadAloud}
              continuousReadAloudLabels={continuousReadAloudLabels}
            />
            {!continuousReadAloudActive && <ReadingPlaybackBar />}
          </main>

          {/* Bottom progress bar */}
          <footer
            ref={attachSilentFooter}
            data-reader-footer=""
            // The 8px bottom gutter is a floor, not the value. This footer is
            // the last thing on the screen, so on a phone its 8px lands inside
            // the home indicator's 34pt and the progress readout sits under the
            // bar — and because it is a `shrink-0` sibling of <main>, whatever
            // it fails to reserve is room the text above it keeps and then has
            // clipped. `max()` so desktop is untouched: no inset, no change.
            className={`${isNarrow ? "" : "px-page"} pb-[max(0.5rem,var(--spacing-safe-bottom))] pt-0 ${
              isFullscreenCurlSheet
                ? "pointer-events-none absolute inset-x-0 bottom-0 z-20"
                : `shrink-0 ${isStandaloneWindow || backgroundPicture || isNarrow || useNativeReaderChrome ? "" : "bg-bg-surface"}`
            }`}
            style={isFullscreenCurlSheet ? {
              backgroundColor: "transparent",
              ...(isStandaloneWindow ? { color: themeColors.text } : null),
            } : isStandaloneWindow ? {
              backgroundColor: pageColor,
              color: themeColors.text,
            } : (isNarrow || useNativeReaderChrome) ? { backgroundColor: pageColor } : undefined}
          >
            {isNarrow ? (
              // The silent strip: 24pt, one readout, no track. The scrubber and
              // the function keys live in the raised chrome now, so nothing here
              // needs a finger-sized target and the strip can stay this thin.
              //
              // While the read-aloud bar is up the strip keeps its box and drops
              // its contents. Emptying the box instead would change <main>'s
              // height and re-columnize the chapter on every play and stop.
              <div
                className={`flex h-6 items-center justify-start gap-2 text-caption tabular-nums ${
                  // The EPUB readout is a button that carries its own px-4 —
                  // its tap target has to reach the edge of the strip even
                  // though its text does not. The static spans (PDF, text
                  // books) are not tappable and would otherwise start at x=0,
                  // touching the bezel. Padding them here rather than there
                  // keeps the two readouts from being padded twice.
                  supportsScrubber
                    ? ""
                    : "pl-[max(var(--spacing-page),var(--spacing-safe-left))] pr-[max(var(--spacing-page),var(--spacing-safe-right))]"
                } ${isStandaloneWindow ? "opacity-60" : "text-text-muted"}`}
              >
                <NarrowSilentFooterContent
                  liveStore={liveStore}
                  readAloudBarVisible={readAloudBarVisible}
                >
                  {progressReadout(true)}
                </NarrowSilentFooterContent>
              </div>
            ) : (
            // No track at all: the spine already shows the whole book and its
            // TOC card is how you move through it. A second, horizontal
            // progress bar here only repeated the spine — and floating it up on
            // hover covered the very readout the pointer had come to click.
            // The footer is one line of small type.
            //
            // The footer's height is set here, not by its contents, so it has
            // to be told about the finger: `Button` grows to 44px under
            // `touch:` and a 32px row would let the PDF zoom controls hang out
            // over the progress readout.
            <div className="flex items-center justify-between h-8 touch:h-11">
              {useNativeReaderChrome ? (
                <NarrowSilentFooterContent
                  liveStore={liveStore}
                  readAloudBarVisible={readAloudBarVisible}
                >
                  <div className={`flex min-w-0 items-center gap-2 text-caption tabular-nums ${isStandaloneWindow ? "opacity-60" : "text-text-muted"}`}>
                    {progressReadout(false)}
                  </div>
                  {book.format === "pdf" && pdfZoomControls}
                  <span className="w-8 touch:w-11" aria-hidden="true" />
                </NarrowSilentFooterContent>
              ) : (
                <>
                  <div className={`flex min-w-0 items-center gap-2 text-caption tabular-nums ${isStandaloneWindow ? "opacity-60" : "text-text-muted"}`}>
                    {progressReadout(false)}
                  </div>
                  {book.format === "pdf" && pdfZoomControls}
                  <span className="w-8 touch:w-11" aria-hidden="true" />
                </>
              )}
            </div>
            )}
          </footer>
        </div>

        {wrapRightSide(
        <div
          ref={(node) => {
            // Wide, the card is what a drag resizes; see `wrapRightSide`.
            if (isNarrow) panelRef.current = node;
          }}
          className={isNarrow || rightShown ? "flex min-h-0 flex-1 flex-col" : "hidden"}
          onPointerDownCapture={blockPageTurnKeyboard}
        >
          {/* No tab bar: X-Ray moved to the traces panel, so the conversation is
              the only thing in here and a one-tab switcher would be a label
              pretending to be a control. The panel gains back its 45px. */}
          <div className={rightShown === "ai" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
            <div className="relative flex-1 min-h-0">
              <div className="h-full">
                <ReaderAiPanelSlot
                  liveStore={liveStore}
                  active={sidePanel === "ai"}
                  book={book}
                  bookId={bookId}
                  currentChapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length ? chapters[currentChapterIndex].title : undefined}
                  currentSectionIndex={currentSectionIndex >= 0 ? currentSectionIndex : undefined}
                  currentScopeStartIndex={currentScope.start}
                  currentScopeEndIndex={currentScope.end}
                  currentScopeAmbiguous={currentScope.ambiguous}
                  getViewportText={getChatViewport}
                  getSelectionQuote={getSelectionQuote}
                  context={aiContext}
                  initialChatId={initialChatId}
                  onContextConsumed={consumeAiContext}
                  onNavigateToCfi={navigateToCitedCfi}
                  onNavigateToSource={navigateToCitedSource}
                  onNavigateToQuote={navigateToQuotedSource}
                  onLookupWord={lookupWordInPanel}
                  onSelectText={openPanelSelectionMenu}
                  onStreamingChange={setAiStreaming}
                  nativeHeader={useNativeReaderChrome}
                  showNativeCloseButton={isNarrow}
                  onNativeClose={() => setSidePanel(null)}
                />
              </div>
            </div>
          </div>
          {supportsCfiNavigation && rightShown === "traces" && bookId && (
            <div className="min-h-0 flex-1">
            <ReaderTracesPanelSlot
              liveStore={liveStore}
              tab={isNarrow && tracesTab === "chapter" ? "notes" : tracesTab}
              onTabChange={setTracesTab}
              isNarrow={isNarrow}
              bookId={bookId}
              currentChapterTitle={currentChapterTitle}
              currentScope={currentScope}
              readPeoplePosition={readPeoplePosition}
              onNavigateCfi={navigateToCfi}
              onOpenChat={(chatId) => {
                setInitialChatId(chatId);
                setSidePanel("ai");
              }}
              onShowWholeBook={setTracesTab}
              vocabProps={tracesVocabProps}
              notesProps={tracesNotesProps}
              xrayInteraction={xrayInteraction}
              getCurrentLocation={() => currentCfiRef.current}
              onClearXray={() => setXrayInteraction(null)}
              onOpenGraph={(personId, wholeBook) => setGraphSubject({ personId, wholeBook })}
              onCloseGraph={closeGraph}
              onGraphScope={setGraphScope}
              graphPick={graphPick}
              onNavigateSource={async (source) => {
                const arrived = await followSentence(source);
                if (arrived) closeNarrowPanels();
                return arrived;
              }}
              onNavigateCurrent={async (location) => {
                const arrived = await navigateToCurrentXrayOccurrence(location);
                if (arrived) closeNarrowPanels();
                return arrived;
              }}
            />
            </div>
          )}
        </div>,
        )}
        {bookId && (
          <ReaderPeopleGraph
            bookId={bookId}
            subject={graphSubject}
            cardWidth={(panelWidth ?? RIGHT_CARD_WIDTH) + CARD_INSET}
            readPosition={readPeoplePosition}
            onPointerDownCapture={blockPageTurnKeyboard}
            onClose={closeGraph}
            onOpenPerson={(name) => {
              setGraphPick({ name });
              if (isNarrow) closeGraph();
            }}
            onShowSentence={async (source) => {
              if (!await followSentence(source)) return false;
              closeGraph();
              closeNarrowPanels();
              return true;
            }}
          />
        )}
      </div>

      {bookReady && isFullscreenCurlSheet && (
        <FullscreenCurlMarginalsBridge
          liveStore={liveStore}
          readoutStore={readoutStore}
          viewRef={viewRef}
          isNarrow={isNarrow}
          useNativeReaderChrome={useNativeReaderChrome}
          curlReadAloudBarVisible={curlReadAloudBarVisible}
          currentChapterTitle={currentChapterTitle}
          supportsScrubber={supportsScrubber}
          readerSettingsFlags={progressReadoutSettings}
          totalChars={readoutTotalChars}
          theme={readerSettings.theme}
          customTheme={readerSettings.customTheme}
          sidePanel={sidePanel}
        />
      )}

      {useNativeReaderChrome ? (
        <>
          <NativeReaderChromeBridge
            bookReady={bookReady}
            liveStore={liveStore}
            readoutStore={readoutStore}
            bookTitle={book.title}
            bookFormat={book.format}
            currentChapterTitle={currentChapterTitle}
            sidePanel={sidePanel}
            supportsScrubber={supportsScrubber}
            scrubberTicks={scrubberTicks}
            onScrubberCommit={handleScrubberCommit}
            readingMode={readerSettings.readingMode}
            readerSettingsFlags={progressReadoutSettings}
            totalChars={readoutTotalChars}
            onCycleProgressReadout={cycleProgressReadoutMode}
            zoom={zoom}
            onZoomIn={() => handleZoom(10)}
            onZoomOut={() => handleZoom(-10)}
            onZoomFit={handleZoomFit}
            chromeActions={chromeActions}
            openMainLibrary={openMainLibrary}
            onLeaveReader={leaveReader}
            onCloseChrome={() => setChromeOpen(false)}
            onToggleAiPanel={toggleAiPanel}
          />
          <NativeReaderTocBridge
            open={tocOpen}
            onClose={() => setTocOpen(false)}
            chapters={tocChapters}
            currentPage={currentChapterIndex + 1}
            onNavigate={handleTocNavigate}
            bookId={bookId}
            bookTitle={book.title}
            currentChapterTitle={currentChapterTitle}
            savedState={tocSavedState}
            liveStore={liveStore}
            readoutStore={readoutStore}
            supportsScrubber={supportsScrubber}
            readerSettingsFlags={progressReadoutSettings}
            totalChars={readoutTotalChars}
          />
          {supportsSearch && bookId && (
            <NativeReaderSearchBridge
              open={searchOpen}
              onClose={() => setSearchOpen(false)}
              bookId={bookId}
              viewRef={viewRef}
              textSearchRef={textBookReaderRef}
              focusToken={searchFocusToken}
              onNavigateToCfi={(cfi, close) => {
                if (close) searchNavigationClosingRef.current = true;
                navigateToCfi(cfi);
                if (close) setSearchOpen(false);
              }}
            />
          )}
        </>
      ) : isNarrow ? (
        <NarrowRaisedChrome
          bookReady={bookReady}
          liveStore={liveStore}
          readoutStore={readoutStore}
          bookTitle={book.title}
          bookFormat={book.format}
          currentChapterTitle={currentChapterTitle}
          sidePanel={sidePanel}
          supportsScrubber={supportsScrubber}
          scrubberTicks={scrubberTicks}
          onScrubberCommit={handleScrubberCommit}
          readingMode={readerSettings.readingMode}
          readerSettingsFlags={progressReadoutSettings}
          totalChars={readoutTotalChars}
          onCycleProgressReadout={cycleProgressReadoutMode}
          pdfZoomControls={pdfZoomControls}
          chromeActions={chromeActions}
          openMainLibrary={openMainLibrary}
          onLeaveReader={leaveReader}
          onCloseChrome={() => setChromeOpen(false)}
          onToggleAiPanel={toggleAiPanel}
        />
      ) : null}

      {/* The one-time tap-zone guide, over everything including the raised
          bars (it portals to <body>). */}
      {shouldShowZoneGuide({
        narrow: isNarrow,
        readingMode: readerSettings.readingMode,
        bookReady,
        shownFlag: zoneGuideShownFlag,
      }) && (
        <ReaderZoneGuide oneHand={oneHandMode} onDismiss={dismissZoneGuide} />
      )}

      <ReaderChapterPalette
        open={chapterPaletteOpen}
        chapters={tocChapters}
        currentPage={currentChapterIndex + 1}
        onJump={handleTocNavigate}
        onClose={() => setChapterPaletteOpen(false)}
      />

      {bookId && book && <ReaderExportDialog
        open={exportOpen}
        bookId={bookId}
        bookTitle={book.title}
        onClose={() => setExportOpen(false)}
        resolveChapter={resolveExportChapter}
      />}

      {/* Context Menu */}
      <Presence>{contextMenu && (
        <ReaderContextMenu
          anchorRect={contextMenu.anchorRect}
          text={contextMenu.text}
          kind={contextMenu.kind}
          marked={markState.selectionFullyMarked}
          hasBookWordMark={markState.hasBookWordMark}
          markStateLoading={markState.loading}
          bindings={readerBindings}
          showShortcuts={showMenuShortcuts}
          order={learningCardConfig.selectionMenus[contextMenu.kind]
            .filter((item) => item.enabled)
            .map((item) => readerMenuAction(item.id))}
          customActions={learningCardConfig.selectionMenus[contextMenu.kind]
            .filter((item) => item.enabled && item.id.startsWith("custom_") && item.name && item.prompt)
            .map((item) => ({ id: item.id as `custom_${string}`, name: item.name! }))}
          onCustomAction={(id) => {
            const item = learningCardConfig.selectionMenus[contextMenu.kind].find((entry) => entry.id === id);
            if (!item?.name || !item.prompt) return;
            closeGlosses();
            setCustomAction({ interaction: contextMenu, action: { name: item.name, prompt: item.prompt } });
            setContextMenu(null);
          }}
          onClose={() => {
            bumpContextMenuRequest();
            setContextMenu(null);
          }}
          onCopy={() => {
            void copyToClipboard(contextMenu.text);
            setContextMenu(null);
          }}
          onShare={supportsNativeTextShare() ? () => {
            const shareText = contextMenu.text;
            const rect = contextMenu.anchorRect;
            setContextMenu(null);
            void presentNativeShareSheet({
              text: shareText,
              anchorRect: {
                x: rect.left,
                y: rect.top,
                width: rect.width,
                height: rect.height,
              },
            }).catch((error) => {
              logIgnoredError("presentNativeShareSheet", error);
            });
          } : undefined}
          gloss={activeGloss ? {
            text: activeGloss.text,
            saved: activeGloss.saved,
            original: activeGloss.original,
            sentence: activeGloss.sentence,
            wholeSentence: activeGloss.wholeSentence,
            onExplainSentence: activeGloss.explainSentence,
            onKnow: activeGloss.saved || !(activeGloss.knowSentence ?? activeGloss.feedback) ? undefined : () => {
              const runKnow = activeGloss.knowSentence
                ? () => activeGloss.knowSentence!()
                : () => activeGloss.feedback!(true, "know_button");
              const failedKey = activeGloss.original ? "learningCard.weave.failed" : "learningCard.pregloss.failed";
              setContextMenu(null);
              runKnow().catch((error) => {
                console.error("Gloss feedback failed:", error);
                setReaderToast(t(failedKey));
              });
            },
          } : undefined}
          dictionaryFallback={activeGloss?.tappedWord}
          onExplain={() => {
            if (activeGloss?.feedback && !activeGloss.saved) void activeGloss.feedback(false, "lookup").catch(() => {});
            openLearningCard({ ...contextMenu, trigger: "word-quick-lookup" });
            setContextMenu(null);
            closeGlosses();
          }}
          onQuote={() => {
            setAiContext({
              source: "context_menu",
              interaction: contextMenu,
              sentenceContext: selectionSentenceContextOf(contextMenu),
            });
            openAiChat();
            setContextMenu(null);
            closeGlosses();
          }}
          onXray={contextMenu.location && mayNamePerson(contextMenu.text) ? () => openXray(contextMenu) : undefined}
          // Only a single click on a word can end as a glance. A word reached
          // by dragging a selection gets the same card, but the gesture no
          // longer says "I stopped on this word" — and under-counting is the
          // side to err on for something that costs mastery.
          onGlance={bookId && contextMenu.trigger === "word-menu"
            ? (definition) => handleDictionaryGlance(contextMenu, definition)
            : undefined}
          onLookup={() => {
            if (activeGloss?.feedback && !activeGloss.saved) void activeGloss.feedback(false, "lookup").catch(() => {});
            openLearningCard({ ...contextMenu, trigger: "word-quick-lookup" });
            setContextMenu(null);
            closeGlosses();
          }}
          onNote={contextMenu.location ? (() => {
            setSelectedNoteAnchor({
              anchorKind: "selection",
              scope: "book",
              location: contextMenu.location,
              selectedText: contextMenu.text,
            });
            openTraces("notes");
            setContextMenu(null);
          }) : undefined}
          onTranslate={() => {
            closeGlosses();
            setTranslation({
              x: contextMenu.anchorRect.right,
              y: contextMenu.anchorRect.top,
              text: contextMenu.text,
              context: contextMenu.context,
              sentenceContext: selectionSentenceContextOf(contextMenu),
              cfi: contextMenu.location || undefined,
              weaveQuote: contextMenu.weaveQuote,
              weaveReplacements: contextMenu.weaveReplacements,
              aiSurface: contextMenu.aiSurface,
              aiAbout: contextMenu.aiAbout,
              footnote: contextMenu.footnote,
            });
            setContextMenu(null);
          }}
          onSave={() => {
            if (!bookId) return;
            // A swap's word is saved with the sentence as the page shows it
            // (English, or Chinese with the English in it).
            const contextSentence = activeGloss?.saveSentence
              ? selectionSentenceContextOf(contextMenu)?.sentence ?? contextMenu.context
              : contextMenu.context;
            // Saving a swapped word says the reader did not know it.
            if (activeGloss?.original && activeGloss.feedback && !activeGloss.saved) {
              void activeGloss.feedback(false, "lookup").catch(() => {});
            }
            if (activeGloss?.saveGloss) {
              // Saved with the meaning it had in this sentence, as the old
              // pregloss card did.
              const original = activeGloss.original;
              saveVocabWord({
                bookId,
                word: contextMenu.text,
                gloss: activeGloss.saveGloss,
                contextSentence: contextSentence || null,
                cfi: contextMenu.location || null,
              }).then(() => {
                window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: contextMenu.location, word: contextMenu.text } }));
                if (original) window.dispatchEvent(new Event(WEAVE_CHANGED_EVENT));
              }).catch((error) => {
                console.error("Failed to save pregloss word:", error);
                setReaderToast(t("learningCard.pregloss.failed"));
              });
              setContextMenu(null);
              return;
            }
            collectWord({
              bookId,
              word: contextMenu.text,
              contextSentence,
              cfi: contextMenu.location,
            }).then(() => {
              window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: contextMenu.location, word: contextMenu.text } }));
            }).catch((error) => console.error("Failed to save selection:", error));
            setContextMenu(null);
          }}
          onToggleMark={supportsManualAnnotations && contextMenu.location ? (() => {
            const interaction = contextMenu;
            const manualFullyMarked = markState.manualSelectionFullyMarked;
            const hasManualSelectionMark = markState.hasManualSelectionMark;
            const hasLookupOccurrence = markState.hasLookupOccurrenceMark;
            const hasBookRule = markState.hasBookWordMark;
            const bookRuleExcluded = markState.bookWordMarkExcluded;
            bumpContextMenuRequest();
            setContextMenu(null);
            if (!interaction.location || !bookId) return;
            const mutateManualMarks = async (
              planFor: (highlights: Highlight[]) => Promise<HighlightMutationPlan | null>,
            ) => {
              const changed = await enqueueByKey(highlightsQueueKey(bookId), async () => {
                const highlights = await invoke<Highlight[]>("list_highlights", { bookId });
                const plan = await planFor(highlights);
                if (!plan || (plan.removeIds.length === 0 && plan.additions.length === 0)) return false;
                await invoke<Highlight[]>("replace_highlights", {
                  bookId,
                  removeIds: plan.removeIds,
                  additions: plan.additions,
                });
                return true;
              });
              if (changed) {
                window.dispatchEvent(new CustomEvent("highlight-changed", { detail: { bookId } }));
              }
            };
            (async () => {
              if (interaction.kind === "word" && markState.selectionFullyMarked) {
                if (hasLookupOccurrence) {
                  await enqueueByKey(wordMarksQueueKey(bookId), () =>
                    invoke("set_lookup_occurrence_mark_enabled", {
                      bookId,
                      word: interaction.text,
                      location: interaction.location,
                      enabled: false,
                    }),
                  );
                  window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: interaction.text } }));
                }
                if (hasManualSelectionMark) {
                  await mutateManualMarks((highlights) => highlightRemovalPlan(interaction, highlights));
                }
                if (hasBookRule && !bookRuleExcluded) {
                  await enqueueByKey(wordMarksQueueKey(bookId), () =>
                    invoke("set_word_mark_exception", {
                      bookId,
                      word: interaction.text,
                      location: interaction.location,
                      excluded: true,
                      matchForms: markerStyleRef.current.wordMatchScope === "forms",
                    }),
                  );
                  window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
                }
              } else if (interaction.kind === "word" && hasBookRule) {
                if (bookRuleExcluded) {
                  await enqueueByKey(wordMarksQueueKey(bookId), () =>
                    invoke("set_word_mark_exception", {
                      bookId,
                      word: interaction.text,
                      location: interaction.location,
                      excluded: false,
                      matchForms: markerStyleRef.current.wordMatchScope === "forms",
                    }),
                  );
                  window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
                } else {
                  // The fully-marked branch above owns removal. This path is
                  // retained for defensive state refreshes only.
                  return;
                }
              } else if (interaction.kind === "word"
                && !manualFullyMarked
                && supportsWordMarkers
                && markMatchingWordsRef.current) {
                await enqueueByKey(wordMarksQueueKey(bookId), () =>
                  invoke("set_word_mark_rule_enabled", {
                    bookId,
                    word: interaction.text,
                    enabled: true,
                    color: "lookup",
                  }),
                );
                window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: interaction.text } }));
              } else if (interaction.kind === "word") {
                await mutateManualMarks((highlights) => highlightMutationPlan(interaction, highlights));
              } else {
                await mutateManualMarks((highlights) => (
                  manualFullyMarked
                    ? highlightRemovalPlan(interaction, highlights)
                    : highlightMutationPlan(interaction, highlights)
                ));
              }
              await refreshAnnotations();
            })().catch((err) => console.error("Failed to toggle mark:", err));
          }) : undefined}
          onRemoveBookWordMark={contextMenu.kind === "word" && markState.hasBookWordMark ? (() => {
            const interaction = contextMenu;
            // Remove the rule that is actually marking this occurrence, which
            // under form matching may be a rule on another form of the word.
            const ruleWord = markState.bookWordMarkWord ?? interaction.text;
            bumpContextMenuRequest();
            setContextMenu(null);
            if (!bookId) return;
            enqueueByKey(wordMarksQueueKey(bookId), () =>
              invoke("remove_word_mark", { bookId, word: ruleWord }),
            )
              .then(async () => {
                window.dispatchEvent(new CustomEvent("word-mark-changed", { detail: { bookId, word: ruleWord } }));
                window.dispatchEvent(new CustomEvent("lookup-mark-changed", { detail: { bookId, word: ruleWord } }));
                await refreshAnnotations();
              })
              .catch((error) => console.error("Failed to remove book word mark:", error));
          }) : undefined}
        />
      )}</Presence>

      <PresenceGroup>{bookId && learningCards.map((card, index) => (
        <LearningCardController
          key={card.id}
          interaction={card.interaction}
          bookId={bookId}
          bookTitle={book?.title}
          bookAuthor={book?.author}
          chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
            ? chapters[currentChapterIndex].title
            : undefined}
          config={learningCardConfig}
          readerRect={readerRect}
          viewRef={viewRef}
          stackIndex={index}
          elevated={card.id === topLearningCardId}
          folded={Boolean(card.folded) && !isNarrow}
          onLoadingChange={(loading, chip) => setLearningCardLoading(card.id, loading, chip)}
          onLookupWord={(event) => lookupWordInPanel(event, card.interaction)}
          onSelectText={(event) => openPanelSelectionMenu(event, card.interaction)}
          onClose={() => closeLearningCard(card.id)}
          onFocus={() => setTopLearningCardId(card.id)}
          onAskAi={(quote, cfi, analysis, source, sentenceContext, focusWord) => {
            // The card becomes the right card, so it goes as the right card
            // comes: read where it stands first, then let it go.
            prepareDockMorph(source, sidePanel !== null);
            closeLearningCard(card.id);
            setAiContext({
              source: "learning_card",
              interaction: { ...card.interaction, text: quote },
              cfi,
              priorAnalysis: { kind: "learning_card", summary: analysis },
              focusWord: focusWord ?? focusWordFor(quote),
              sentenceContext: sentenceContext ?? selectionSentenceContextOf(card.interaction),
            });
            openAiChat();
          }}
          onViewAllNotes={() => {
            // Only a standalone reader has a library window to hand off to;
            // in the library's own window the library is a route away.
            if (isStandaloneWindow) invoke("open_library_on_main", { filter: "notes" }).catch(() => {});
            else void navigate("/", { state: { openFilter: "notes" } });
          }}
          onLookupSuccess={handleLookupSuccess}
        />
      ))}</PresenceGroup>

      {sentenceGlossCard && bookId && (
        <SentenceGlossCard
          key={`${sentenceGlossCard.interaction.location}:${sentenceGlossCard.item.key}`}
          interaction={sentenceGlossCard.interaction}
          item={sentenceGlossCard.item}
          onAction={handleSentenceGlossAction}
          onClose={closeSentenceGlossCard}
        />
      )}
      <Presence>{customAction && bookId && (
        <Suspense fallback={null}>
          <ExplainPopover
            key={`${glossSequence}:${customAction.interaction.location}:${customAction.action.name}`}
            x={customAction.interaction.anchorRect.right}
            y={customAction.interaction.anchorRect.top}
            text={customAction.interaction.text}
            sentence={customAction.interaction.context}
            sentenceContext={selectionSentenceContextOf(customAction.interaction)}
            bookTitle={book?.title}
            chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
              ? chapters[currentChapterIndex].title
              : undefined}
            bookId={bookId}
            cfi={customAction.interaction.location}
            customAction={customAction.action}
            onClose={() => setCustomAction(null)}
            weaveQuote={customAction.interaction.weaveQuote}
            weaveReplacements={customAction.interaction.weaveReplacements}
            aiSurface={customAction.interaction.aiSurface}
            aiAbout={customAction.interaction.aiAbout}
            footnote={customAction.interaction.footnote}
            onAskFollowUp={(payload) => {
              handOffToAi(payload);
              openAiChat();
            }}
          />
        </Suspense>
      )}</Presence>

      <Presence>{translation && (
        <TranslationPopover
          key={glossSequence}
          x={translation.x}
          y={translation.y}
          text={translation.text}
          context={translation.context}
          sentenceContext={translation.sentenceContext}
          bookId={bookId!}
          bookTitle={book?.title}
          bookAuthor={book?.author}
          chapter={currentChapterIndex >= 0 && currentChapterIndex < chapters.length
            ? chapters[currentChapterIndex].title
            : undefined}
          cfi={translation.cfi}
          onClose={() => setTranslation(null)}
          weaveQuote={translation.weaveQuote}
          weaveReplacements={translation.weaveReplacements}
          aiSurface={translation.aiSurface}
          aiAbout={translation.aiAbout}
          footnote={translation.footnote}
          onAskFollowUp={(payload) => {
            handOffToAi(payload);
            openAiChat();
          }}
        />
      )}</Presence>

      <Presence>{footnote && (
        <FootnotePopover
          x={footnote.x}
          y={footnote.y}
          marker={footnote.marker}
          href={footnote.href}
          contentHost={footnote.contentHost}
          contentHeight={footnote.contentHeight}
          onClose={() => setFootnote(null)}
          onJumpToSource={() => {
            // The popover itself never navigates and never pushes — only this
            // explicit "jump to source" click is a real jump (P1.3).
            pushJump(currentCfiRef.current, getCurrentJumpLabel());
            viewRef.current?.goTo(footnote.href).catch(() => {});
            setFootnote(null);
          }}
        />
      )}</Presence>

      <Presence>{readerToast && <Toast>{readerToast}</Toast>}</Presence>
      <PeerProgressNotice peer={peerProgress.peer} onJump={peerProgress.jump} onStay={peerProgress.stay} />
      <ReaderDiagnosticsPanel
        open={diagnosticsPanelOpen}
        onClose={() => setDiagnosticsPanelOpen(false)}
      />

      </div>
      <div data-sheet-host ref={setSheetHost} />
      </SheetHostContext.Provider>
    </div>
    </PanelSelectionContext.Provider>
    </ReaderMarkStoreContext.Provider>
  );
}

function useLocationLabelText(
  liveStore: ReaderLiveStore,
  bookFormat: string,
  currentChapterTitle: string | null,
  enabled = true,
): string {
  const { t } = useTranslation();
  const needsPdfPage = enabled && bookFormat === "pdf" && !currentChapterTitle;
  const pageInfo = useReaderLiveSelector(
    liveStore,
    (s) => (needsPdfPage ? s.pageInfo : null),
    needsPdfPage,
  );
  return currentChapterTitle
    ?? (bookFormat === "pdf" && pageInfo
      ? t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })
      : "");
}

const DesktopHeaderLocationLabel = memo(function DesktopHeaderLocationLabel({
  liveStore,
  bookFormat,
  bookTitle,
  currentChapterTitle,
  className,
  style,
  showTitle,
}: {
  liveStore: ReaderLiveStore;
  bookFormat: string;
  bookTitle: string;
  currentChapterTitle: string | null;
  className: string;
  style?: React.CSSProperties;
  showTitle?: boolean;
}) {
  const locationLabel = useLocationLabelText(liveStore, bookFormat, currentChapterTitle) || bookTitle;
  return (
    <p className={className} style={style} title={showTitle ? locationLabel : undefined}>
      {locationLabel}
    </p>
  );
});

const NarrowSilentHeader = memo(function NarrowSilentHeader({
  liveStore,
  bookFormat,
  currentChapterTitle,
  coveringPanel,
  sidePanel,
  isFullscreenCurlHeaderOverlay,
  openMainLibrary,
  onCloseAllPanels,
  onLeaveReader,
  onOpenChrome,
  onToggleAiPanel,
}: {
  liveStore: ReaderLiveStore;
  bookFormat: string;
  currentChapterTitle: string | null;
  coveringPanel: ReaderPanelId | null;
  sidePanel: "ai" | "traces" | null;
  isFullscreenCurlHeaderOverlay: boolean;
  openMainLibrary: () => void;
  onCloseAllPanels: () => void;
  onLeaveReader: () => void;
  onOpenChrome: () => void;
  onToggleAiPanel: () => void;
}) {
  const { t } = useTranslation();
  const chromeOpen = useReaderChromeOpen(liveStore);
  const narrowLocationLabel = useLocationLabelText(liveStore, bookFormat, currentChapterTitle, !chromeOpen);

  // Its controls step aside while the raised capsules sit over them —
  // glass shows what is underneath, and two back arrows a few points
  // apart read as a rendering fault. The box keeps its height.
  return (
    <div className={`flex h-10 min-w-0 flex-1 items-center gap-1 px-1 ${chromeOpen ? "invisible" : isFullscreenCurlHeaderOverlay ? "pointer-events-auto" : ""}`}>
      {/* A standalone reader cannot route to its own shelf without
          replacing the book, so the book mark reveals the main window's
          library instead. */}
      {isStandaloneWindow ? (
        <button
          type="button"
          onClick={openMainLibrary}
          aria-label={t("reader.returnToLibrary")}
          className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-full bg-accent"
        >
          <BookOpen size={20} className="text-on-accent" />
        </button>
      ) : (
        <button
          type="button"
          // One level at a time. The covering panels sit in the body
          // below this strip, so with one open the screen shows two
          // back-ish arrows stacked at the top-left — and the topmost
          // exiting the whole book while the one under it means "close
          // the panel" is exactly the trap it looks like.
          onClick={() => {
            if (coveringPanel) {
              onCloseAllPanels();
              return;
            }
            onLeaveReader();
          }}
          aria-label={coveringPanel ? t("reader.panelBack") : t("reader.returnToLibrary")}
          className="grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-text-muted"
        >
          <ArrowLeft size={20} />
        </button>
      )}
      {/* Centred by giving the two buttons equal, fixed widths rather than
          by absolute positioning: a long chapter name then truncates
          against the buttons instead of running underneath them.

          It is also the dependable way to raise the controls. The body's
          middle tap zone still answers, but it loses every tap that lands
          on a word to the lookup — and on a full page of text most taps
          do, so aiming for the controls there is a coin flip. This strip
          is always on screen and has nothing on it to look up. */}
      <button
        type="button"
        onClick={onOpenChrome}
        aria-label={t("reader.showControls")}
        className="h-10 min-w-0 flex-1 cursor-pointer truncate px-1 text-center text-caption leading-4 text-text-muted"
      >
        {narrowLocationLabel}
      </button>
      <button
        type="button"
        onClick={onToggleAiPanel}
        aria-label={t("reader.aiAssistant")}
        className={`grid size-10 shrink-0 cursor-pointer place-items-center rounded-full ${
          sidePanel === "ai" ? "text-accent-text" : "text-text-muted"
        }`}
      >
        <AiMark size={20} />
      </button>
    </div>
  );
});

const ReaderProgressReadoutControl = memo(function ReaderProgressReadoutControl({
  liveStore,
  readoutStore,
  supportsScrubber,
  bookFormat,
  readingMode,
  readerSettingsFlags,
  totalChars,
  compact,
  enabled = true,
  onCycle,
}: {
  liveStore: ReaderLiveStore;
  readoutStore: ProgressReadoutStore;
  supportsScrubber: boolean;
  bookFormat: string;
  readingMode: string;
  readerSettingsFlags: ProgressReadoutSettingsFlags;
  totalChars?: number;
  compact: boolean;
  enabled?: boolean;
  onCycle: (current: Parameters<ProgressReadoutStore["cycle"]>[1]) => void;
}) {
  const { t } = useTranslation();
  const {
    effectiveProgressReadoutMode,
    progressReadoutText,
    progress,
    chapterProgress,
    pageInfo,
  } = useLiveProgressReadout({
    liveStore,
    readoutStore,
    readerSettings: readerSettingsFlags,
    totalChars,
    enabled,
  });

  if (supportsScrubber) {
    // P1.5's click-cycle readout. The button stays in the DOM even in
    // "hidden" mode has no visible text, but keeps a usable click target
    // where the readout was so it can cycle back without opening settings.
    return (
      <button
        type="button"
        onClick={() => onCycle(effectiveProgressReadoutMode)}
        title={t("reader.progressReadout.toggleLabel")}
        aria-label={progressReadoutText ? undefined : t("reader.progressReadout.toggleLabel")}
        className={compact
          ? `pointer-events-auto inline-flex h-6 cursor-pointer items-center justify-center px-4 ${progressReadoutText ? "" : "min-w-11"}`
          : `pointer-events-auto inline-flex h-8 cursor-pointer items-center text-left hover:opacity-100 touch:h-11 ${progressReadoutText ? "" : "min-w-16"}`}
      >
        {progressReadoutText}
      </button>
    );
  }

  return (
    <>
      {bookFormat === "pdf" && pageInfo ? (
        <span>{t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })}</span>
      ) : readerSettingsFlags.showChapterProgress ? (
        <span>{t("reader.chapterProgress", { progress: sanitizeProgressPercent(chapterProgress) })}</span>
      ) : null}
      {readerSettingsFlags.showBookProgress && bookFormat !== "pdf" && (
        <span className="border-l border-current/20 pl-2">
          {t("reader.bookProgress", { progress: sanitizeProgressPercent(progress) })}
        </span>
      )}
      {readingMode === "paginated" && readerSettingsFlags.showPageNumbers && pageInfo && bookFormat !== "pdf" && (
        <span className="border-l border-current/20 pl-2">
          {pageInfo.visibleEnd && pageInfo.visibleEnd > pageInfo.current
            ? t("reader.pageRangeOf", { current: pageInfo.current, end: pageInfo.visibleEnd, total: pageInfo.total })
            : t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total })}
        </span>
      )}
    </>
  );
});

const NarrowSilentFooterContent = memo(function NarrowSilentFooterContent({
  liveStore,
  readAloudBarVisible,
  children,
}: {
  liveStore: ReaderLiveStore;
  readAloudBarVisible: boolean;
  children: ReactNode;
}) {
  const chromeOpen = useReaderChromeOpen(liveStore);
  if (readAloudBarVisible || chromeOpen) return null;
  return <>{children}</>;
});

/**
 * The TOC card's 「当前位置」: the chapter, how far through it, and pages
 * left where the paginator counts them (an EPUB's pages are per section,
 * which is the chapter the reader is in; a PDF's are the whole book's).
 */
const TocPositionCard = memo(function TocPositionCard({
  liveStore,
  currentChapterTitle,
  supportsScrubber,
  active,
}: {
  liveStore: ReaderLiveStore;
  currentChapterTitle: string;
  supportsScrubber: boolean;
  active: boolean;
}) {
  const { t } = useTranslation();
  const { chapterProgress, pageInfo } = useReaderLiveState(liveStore, active);
  const pagesLeft = supportsScrubber && pageInfo
    ? Math.max(0, pageInfo.total - (pageInfo.visibleEnd ?? pageInfo.current))
    : null;
  return (
    <div className="mx-2 mb-2 rounded-[var(--radius-field)] bg-accent-bg px-3 py-2.5">
      <p className="text-caption font-medium leading-4 text-text-muted">{t("reader.side.position")}</p>
      <p className="mt-0.5 truncate text-body font-semibold leading-5 text-text-primary" title={currentChapterTitle}>
        {currentChapterTitle}
      </p>
      <div className="mt-2 flex items-center gap-2">
        <div className="h-1 flex-1 overflow-hidden rounded-full bg-border">
          <div className="h-full rounded-full bg-accent" style={{ width: `${chapterProgress}%` }} />
        </div>
        <span className="shrink-0 text-caption tabular-nums leading-4 text-text-muted">
          {pagesLeft !== null
            ? t("reader.side.pagesLeft", { count: pagesLeft })
            : t("reader.side.chapterPercent", { progress: chapterProgress })}
        </span>
      </div>
    </div>
  );
});

const ReaderLeftSideWithSpine = memo(function ReaderLeftSideWithSpine({
  liveStore,
  chapters,
  sectionFractions,
  ...leftProps
}: Omit<ComponentProps<typeof ReaderLeftSide>, "segments"> & {
  liveStore: ReaderLiveStore;
  chapters: TocChapter[];
  sectionFractions: number[];
}) {
  const progress = useReaderLiveSelector(liveStore, (s) => s.progress);
  const spine = useMemo(
    () => spineSegments(chapters, sectionFractions, progress),
    [chapters, sectionFractions, progress],
  );
  return <ReaderLeftSide {...leftProps} segments={spine} />;
});

const ReaderMainReadAloudAndJumpOverlays = memo(function ReaderMainReadAloudAndJumpOverlays({
  liveStore,
  isNarrow,
  jumpHistoryLabel,
  jumpHistoryVisible,
  onJumpBack,
  readAloudBarVisible,
  continuousReadAloud,
  continuousReadAloudLabels,
}: {
  liveStore: ReaderLiveStore;
  isNarrow: boolean;
  jumpHistoryLabel: string | null;
  jumpHistoryVisible: boolean;
  onJumpBack: () => void;
  readAloudBarVisible: boolean;
  continuousReadAloud: ReturnType<typeof useContinuousReadAloud>;
  continuousReadAloudLabels: ComponentProps<typeof ContinuousReadAloudToolbar>["labels"];
}) {
  const { t } = useTranslation();
  const chromeOpen = useReaderChromeOpen(liveStore, isNarrow && readAloudBarVisible);
  /**
   * ...and whether it is actually on screen. The raised chrome owns the bottom
   * of a phone while it is up: both surfaces are z-30 and the chrome, later in
   * the DOM, paints straight over the transport. Rendering a control nobody can
   * see or press is worse than not rendering it — the reader taps at buttons
   * that are not there. The 朗读 key puts the chrome away, which brings the
   * transport back in the same frame.
   *
   * Kept separate from `readAloudBarVisible` on purpose: the silent strip stays
   * keyed to the state, not to this, so its contents do not flicker back in
   * underneath a bar that is about to cover them again.
   */
  const readAloudBarOnScreen = readAloudBarVisible && !(isNarrow && chromeOpen);

  return (
    <>
      {jumpHistoryLabel && (
        <button
          type="button"
          onClick={onJumpBack}
          aria-hidden={!jumpHistoryVisible}
          tabIndex={jumpHistoryVisible ? 0 : -1}
          // The pill is z-20 and the read-aloud bar z-30, so on a phone —
          // where that bar moved to the bottom — the pill would sit
          // underneath it and the one way back from a footnote jump would
          // be invisible for as long as the book is being read aloud.
          // 62px is the bar's min-height; the pill keeps its own 1rem
          // gutter on top of it. Desktop keeps the bar at the top and is
          // untouched.
          className={`absolute ${
            isNarrow && readAloudBarOnScreen ? "bottom-[calc(62px+1rem)]" : "bottom-4"
          } left-6 z-20 flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-accent-bg text-accent-text shadow-sm cursor-pointer transition-opacity duration-300 motion-reduce:transition-none hover:opacity-80 ${
            jumpHistoryVisible ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
        >
          <ArrowLeft size={14} />
          <span className="text-body font-medium">
            {t("reader.jumpHistory.return", { label: jumpHistoryLabel })}
          </span>
        </button>
      )}
      {/* Read-aloud bar, floating over the page rather than above it.
          In flow it reserved ~62px, so every open and close resized the
          viewport and made the paginator re-columnize — the reader
          watched the text re-wrap for a control they open for a few
          minutes. As an overlay it costs no relayout at all. It does hide
          whatever is under it, sometimes the sentence being spoken; that
          is accepted, because the bar shows that sentence itself.

          Click is stopped here so the toolbar keeps behaving as it did
          outside <main>: bubbling would reach the viewport handler and
          deselect the reader's selection on every transport press. */}
      {readAloudBarOnScreen && (
        <div
          // Bottom on a phone: the transport is a thumb control, and at
          // the top of the page it sat under the reading hand's reach
          // and over the first line of text. It needs no safe-area
          // padding down there — the silent strip is a flex sibling
          // below <main> and already holds that inset open.
          className={`absolute inset-x-0 z-30 ${isNarrow ? "bottom-0" : "top-0"}`}
          onClick={(event) => event.stopPropagation()}
        >
          <ContinuousReadAloudToolbar
            state={continuousReadAloud.state}
            labels={continuousReadAloudLabels}
            onStart={() => { void continuousReadAloud.start(continuousReadAloud.state.status === "finished"); }}
            onPause={continuousReadAloud.pause}
            onResume={continuousReadAloud.resume}
            onStop={continuousReadAloud.stop}
            onPrevious={() => { void continuousReadAloud.previous(); }}
            onNext={() => { void continuousReadAloud.next(); }}
            onRateChange={continuousReadAloud.setRate}
            // Under narrow the collapsed capsule's home is the header
            // cluster, which is not rendered below the breakpoint —
            // collapsing there would keep the audio playing with no
            // transport anywhere on screen. So this bar does not offer
            // it, rather than offering a way out that leads nowhere.
            onCollapsedChange={isNarrow ? undefined : continuousReadAloud.setCollapsed}
            placement={isNarrow ? "bottom" : "top"}
          />
        </div>
      )}
    </>
  );
});

const ReaderAiPanelSlot = memo(function ReaderAiPanelSlot({
  liveStore,
  active,
  book,
  bookId,
  currentChapter,
  currentSectionIndex,
  currentScopeStartIndex,
  currentScopeEndIndex,
  currentScopeAmbiguous,
  getViewportText,
  getSelectionQuote,
  context,
  initialChatId,
  onContextConsumed,
  onNavigateToCfi,
  onNavigateToSource,
  onNavigateToQuote,
  onLookupWord,
  onSelectText,
  onStreamingChange,
  nativeHeader = false,
  showNativeCloseButton = true,
  onNativeClose,
}: {
  liveStore: ReaderLiveStore;
  active: boolean;
  book: Book;
  bookId?: string;
  currentChapter?: string;
  currentSectionIndex?: number;
  currentScopeStartIndex?: number;
  currentScopeEndIndex?: number;
  currentScopeAmbiguous?: boolean;
  getViewportText: () => ChatViewport | undefined;
  getSelectionQuote: () => ComposerQuote | undefined;
  context?: ComposerQuote;
  initialChatId?: string;
  onContextConsumed: () => void;
  onNavigateToCfi: (cfi: string) => void;
  onNavigateToSource: (source: CitedSource) => void;
  onNavigateToQuote: (quote: QuotedSource) => void;
  onLookupWord: (event: ReactMouseEvent<HTMLElement>) => void;
  onSelectText: (source: PanelSelectionSource) => void;
  onStreamingChange: (streaming: boolean) => void;
  nativeHeader?: boolean;
  showNativeCloseButton?: boolean;
  onNativeClose?: () => void;
}) {
  // While the AI panel is hidden, skip subscribing to per-page location ticks
  // so page turns never re-render the panel; opening it immediately reads the
  // latest live snapshot on frame 0.
  const liveLocation = useReaderLiveSelector(liveStore, (s) => s.liveLocation, active);
  const atChapterEnd = useReaderLiveSelector(
    liveStore,
    (s) => book.format !== "pdf" && !!s.pageInfo && s.pageInfo.total > 1 && pagesLeftInSection(s.pageInfo) === 0,
    active,
  );

  return (
    <AiPanel
      active={active}
      bookId={bookId}
      bookTitle={book.title}
      bookAuthor={book.author}
      currentChapter={currentChapter}
      currentSectionIndex={currentSectionIndex}
      currentScopeStartIndex={currentScopeStartIndex}
      currentScopeEndIndex={currentScopeEndIndex}
      currentScopeAmbiguous={currentScopeAmbiguous}
      currentCfi={liveLocation ?? book.current_cfi ?? undefined}
      getViewportText={getViewportText}
      getSelectionQuote={getSelectionQuote}
      context={context}
      initialChatId={initialChatId}
      onContextConsumed={onContextConsumed}
      onNavigateToCfi={onNavigateToCfi}
      onNavigateToSource={onNavigateToSource}
      // A cross-book quote changes the route param but not this
      // component instance, and the bookId reset effect does not
      // touch `sidePanel` — so without this the other book opens
      // underneath a full-screen AI panel, hiding both the passage
      // and the offer to go back.
      onNavigateToQuote={onNavigateToQuote}
      onLookupWord={onLookupWord}
      onSelectText={onSelectText}
      onStreamingChange={onStreamingChange}
      // Last page of a chapter (pages count from 1; a one-page
      // section such as a cover is not a chapter's end).
      atChapterEnd={atChapterEnd}
      nativeHeader={nativeHeader}
      showNativeCloseButton={showNativeCloseButton}
      onNativeClose={onNativeClose}
    />
  );
});

const ReaderTracesPanelSlot = memo(function ReaderTracesPanelSlot({
  liveStore,
  tab,
  onTabChange,
  isNarrow,
  bookId,
  currentChapterTitle,
  currentScope,
  readPeoplePosition,
  onNavigateCfi,
  onOpenChat,
  onShowWholeBook,
  vocabProps,
  notesProps,
  xrayInteraction,
  getCurrentLocation,
  onClearXray,
  onOpenGraph,
  onCloseGraph,
  onGraphScope,
  graphPick,
  onNavigateSource,
  onNavigateCurrent,
}: {
  liveStore: ReaderLiveStore;
  tab: TracesTab;
  onTabChange: (tab: TracesTab) => void;
  isNarrow: boolean;
  bookId: string;
  currentChapterTitle: string | null;
  currentScope: { start?: number; end?: number; ambiguous: boolean };
  readPeoplePosition: () => { location: string | null; viewportText: string | undefined };
  onNavigateCfi: (cfi: string) => void;
  onOpenChat: (chatId: string) => void;
  onShowWholeBook: (tab: TracesTab) => void;
  vocabProps: ComponentProps<typeof DictionaryPanel>;
  notesProps: ComponentProps<typeof ReaderNotesPanel>;
  xrayInteraction: ReaderInteraction | null;
  getCurrentLocation: () => string | null;
  onClearXray: () => void;
  onOpenGraph: (personId: string, wholeBook: boolean) => void;
  onCloseGraph: () => void;
  onGraphScope: (wholeBook: boolean) => void;
  graphPick: { name: string } | null;
  onNavigateSource: (source: AnchorTarget) => Promise<boolean>;
  onNavigateCurrent: (location: string) => Promise<boolean>;
}) {
  const liveLocation = useReaderLiveSelector(liveStore, (s) => s.liveLocation);
  const progress = useReaderLiveSelector(liveStore, (s) => s.progress);

  return (
    <ReaderTracesPanel
      tab={tab}
      onTabChange={onTabChange}
      chapterProps={isNarrow ? undefined : {
        bookId,
        chapterTitle: currentChapterTitle ?? undefined,
        scope: currentScope,
        readPosition: readPeoplePosition,
        positionKey: liveLocation ?? undefined,
        onNavigate: (cfi) => { onNavigateCfi(cfi); },
        onOpenChat,
        onShowWholeBook,
      }}
      vocabProps={vocabProps}
      notesProps={notesProps}
      xrayProps={{
        bookId,
        interaction: xrayInteraction,
        getCurrentLocation,
        progress,
        onClear: onClearXray,
        onOpenGraph,
        onCloseGraph,
        onGraphScope,
        turnTo: graphPick,
        // Only a jump that actually landed hands the screen back — a
        // failed one would close the panel and leave the reader looking
        // at the same page with nothing to say why.
        onNavigate: onNavigateSource,
        // Sits next to `onNavigate` in the same list and means the same
        // thing to a reader — "take me to that page" — so it hands the
        // screen back the same way.
        onNavigateCurrent,
      }}
    />
  );
});

const FullscreenCurlMarginalsBridge = memo(function FullscreenCurlMarginalsBridge({
  liveStore,
  readoutStore,
  viewRef,
  isNarrow,
  useNativeReaderChrome,
  curlReadAloudBarVisible,
  currentChapterTitle,
  supportsScrubber,
  readerSettingsFlags,
  totalChars,
  theme,
  customTheme,
  sidePanel,
}: {
  liveStore: ReaderLiveStore;
  readoutStore: ProgressReadoutStore;
  viewRef: React.RefObject<FoliateView | null>;
  isNarrow: boolean;
  useNativeReaderChrome: boolean;
  curlReadAloudBarVisible: boolean;
  currentChapterTitle: string | null;
  supportsScrubber: boolean;
  readerSettingsFlags: ProgressReadoutSettingsFlags;
  totalChars?: number;
  theme: ComponentProps<typeof ReaderSettings>["settings"]["theme"];
  customTheme: ComponentProps<typeof ReaderSettings>["settings"]["customTheme"];
  sidePanel: "ai" | "traces" | null;
}) {
  const chromeOpen = useReaderChromeOpen(liveStore, isNarrow || useNativeReaderChrome);
  const {
    progressReadoutText,
    nextProgressReadoutText,
    prevProgressReadoutText,
    pageInfo,
    relocateRevision,
  } = useLiveProgressReadout({
    liveStore,
    readoutStore,
    readerSettings: readerSettingsFlags,
    totalChars,
  });

  useEffect(() => {
    const renderer = viewRef.current?.renderer as {
      setSheetMarginals?: (config: {
        header?: string;
        footerCurrent?: string;
        footerNext?: string;
        footerPrev?: string;
        narrow?: boolean;
        showIcons?: boolean;
        leftIconKind?: "arrow" | "book";
        aiActive?: boolean;
        accentColor?: string;
        accentBgColor?: string;
        onAccentColor?: string;
        topSafe?: string;
        bottomSafe?: string;
        textColor?: string;
        hidden?: boolean;
      }) => void;
    } | undefined;
    if (!renderer || typeof renderer.setSheetMarginals !== "function") return;

    const headerText = isNarrow
      ? (chromeOpen ? "" : (currentChapterTitle ?? ""))
      : "";

    // Re-sync after every relocate so paginator releases #curlMarginalHold
    // immediately even when the formatted readout string did not change.
    void pageInfo;
    void relocateRevision;
    const hideFooter = (isNarrow || useNativeReaderChrome) && (chromeOpen || curlReadAloudBarVisible);
    const showFooter = !hideFooter && supportsScrubber && Boolean(progressReadoutText);
    const footerCurrent = showFooter ? (progressReadoutText ?? "") : "";
    const footerNext = showFooter ? (nextProgressReadoutText ?? footerCurrent) : "";
    const footerPrev = showFooter ? (prevProgressReadoutText ?? footerCurrent) : "";

    const themeVars = getReaderThemeVars(theme, customTheme);
    const topSafe = isNarrow
      ? (platform.hasTitleBarInset ? "var(--spacing-titlebar-slim)" : "var(--spacing-safe-top)")
      : "0px";
    const bottomSafe = "max(0.5rem, var(--spacing-safe-bottom))";

    renderer.setSheetMarginals({
      header: headerText,
      footerCurrent,
      footerNext,
      footerPrev,
      narrow: isNarrow,
      showIcons: isNarrow && !chromeOpen,
      leftIconKind: isStandaloneWindow ? "book" : "arrow",
      aiActive: sidePanel === "ai",
      accentColor: themeVars?.["--color-accent-text"] ?? "var(--color-accent-text)",
      accentBgColor: themeVars?.["--color-accent"] ?? "var(--color-accent)",
      onAccentColor: themeVars?.["--color-on-accent"] ?? "var(--color-on-accent)",
      topSafe,
      bottomSafe,
      textColor: themeVars?.["--color-text-muted"] ?? "",
      hidden: (isNarrow || useNativeReaderChrome) && chromeOpen,
    });
  }, [
    chromeOpen,
    curlReadAloudBarVisible,
    currentChapterTitle,
    customTheme,
    isNarrow,
    nextProgressReadoutText,
    pageInfo,
    prevProgressReadoutText,
    progressReadoutText,
    relocateRevision,
    sidePanel,
    supportsScrubber,
    theme,
    useNativeReaderChrome,
    viewRef,
  ]);

  return null;
});

const NarrowRaisedChrome = memo(function NarrowRaisedChrome({
  bookReady,
  liveStore,
  readoutStore,
  bookTitle,
  bookFormat,
  currentChapterTitle,
  sidePanel,
  supportsScrubber,
  scrubberTicks,
  onScrubberCommit,
  readingMode,
  readerSettingsFlags,
  totalChars,
  onCycleProgressReadout,
  pdfZoomControls,
  chromeActions,
  openMainLibrary,
  onLeaveReader,
  onCloseChrome,
  onToggleAiPanel,
}: {
  bookReady: boolean;
  liveStore: ReaderLiveStore;
  readoutStore: ProgressReadoutStore;
  bookTitle: string;
  bookFormat: string;
  currentChapterTitle: string | null;
  sidePanel: "ai" | "traces" | null;
  supportsScrubber: boolean;
  scrubberTicks: ScrubberTick[];
  onScrubberCommit: (fraction: number) => void;
  readingMode: string;
  readerSettingsFlags: ProgressReadoutSettingsFlags;
  totalChars?: number;
  onCycleProgressReadout: (current: Parameters<ProgressReadoutStore["cycle"]>[1]) => void;
  pdfZoomControls: ReactNode;
  chromeActions: Array<{
    id: string;
    label: string;
    icon: typeof List;
    active: boolean;
    disabled: boolean;
    run: () => void;
  }>;
  openMainLibrary: () => void;
  onLeaveReader: () => void;
  onCloseChrome: () => void;
  onToggleAiPanel: () => void;
}) {
  const { t } = useTranslation();
  const chromeOpen = useReaderChromeOpen(liveStore);
  // While the raised chrome is hidden (`inert` + `opacity-0`), skip per-page
  // progress re-renders; opening it reads the latest snapshot on frame 0.
  const progress = useReaderLiveSelector(liveStore, (s) => s.progress, chromeOpen);
  const narrowLocationLabel = useLocationLabelText(liveStore, bookFormat, currentChapterTitle, chromeOpen);

  /* The raised chrome: three capsules along the top (back, where you
     are, the assistant) and one tray along the bottom, floating on the
     page in the floating-bar glass.
     Absolutely positioned over the shell rather than expanded into the
     flex column: an in-flow bar would change <main>'s height and make
     foliate re-columnize the chapter every time the reader tapped the
     middle of the page.
     Always mounted below the breakpoint so it can fade and drift in and
     out; hidden, it is `inert` and lets every touch through. Up, only the
     capsules and the tray take touches — the rows that hold them do not,
     so a tap between two capsules still lands on the page (and puts the
     chrome away, see `useReaderInteractions`).
     z-30 puts it over the page and under the sheets (z-80). Clicks on a
     control stop there so they do not reach the viewport handler that
     clears the reader's selection. */
  return (
    <div
      data-reader-chrome="narrow"
      inert={!chromeOpen}
      aria-hidden={!chromeOpen || undefined}
      className="pointer-events-none absolute inset-0 z-30"
    >
      <div
        className={`absolute inset-x-0 top-0 flex items-center gap-2 pl-[max(12px,var(--spacing-safe-left))] pr-[max(12px,var(--spacing-safe-right))] ${TOP_INSET}`}
      >
        {/* Same handoff as the silent strip below: reveal the library in
            the main window without replacing this reader window. */}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            if (isStandaloneWindow) openMainLibrary();
            else onLeaveReader();
          }}
          aria-label={t("reader.returnToLibrary")}
          className={`glass-bar mt-1 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-text-primary transition-[opacity,translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
            chromeOpen ? "pointer-events-auto translate-y-0 opacity-100" : "pointer-events-none -translate-y-2 opacity-0"
          }`}
        >
          {isStandaloneWindow ? <BookOpen size={20} /> : <ArrowLeft size={20} />}
        </button>
        {/* Two lines: the strip underneath says where you are; the raised
            capsule has room to also say what you are in, which is the
            question a reader who just opened the controls is most likely
            asking. */}
        <div
          className={`glass-bar mt-1 flex h-11 min-w-0 flex-1 flex-col items-center justify-center rounded-full px-4 transition-[opacity,translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
            chromeOpen ? "pointer-events-auto translate-y-0 opacity-100" : "pointer-events-none -translate-y-2 opacity-0"
          }`}
          onClick={(event) => event.stopPropagation()}
        >
          <span className="w-full truncate text-center text-body font-semibold leading-[18px] text-text-primary">
            {bookTitle}
          </span>
          <span className="w-full truncate text-center text-caption leading-[14px] text-text-secondary">
            {narrowLocationLabel}
          </span>
        </div>
        <button
          type="button"
          data-haptic="light"
          onClick={(event) => { event.stopPropagation(); onCloseChrome(); onToggleAiPanel(); }}
          aria-label={t("reader.aiAssistant")}
          className={`glass-bar mt-1 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full transition-[opacity,translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
            sidePanel === "ai" ? "text-accent-text" : "text-text-primary"
          } ${
            chromeOpen ? "pointer-events-auto translate-y-0 opacity-100" : "pointer-events-none -translate-y-2 opacity-0"
          }`}
        >
          <AiMark size={20} />
        </button>
      </div>

      <div
        className="absolute inset-x-0 bottom-0 pl-[max(12px,var(--spacing-safe-left))] pr-[max(12px,var(--spacing-safe-right))] pb-[max(12px,var(--spacing-safe-bottom))]"
      >
        <div
          data-reader-chrome-tray=""
          className={`glass-bar bg-bg-surface/88 rounded-[26px] px-1 pb-1 transition-[opacity,translate] duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none ${
            chromeOpen ? "pointer-events-auto translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0"
          }`}
          onClick={(event) => event.stopPropagation()}
        >
          {/* Reserve the track's height while the first page is laid out. */}
          {supportsScrubber && (
            <div inert={!bookReady} className={`px-4 pt-3.5 ${bookReady ? "" : "invisible"}`}>
              <ProgressScrubber
                raised
                progress={progress}
                ticks={scrubberTicks}
                onCommit={onScrubberCommit}
              />
            </div>
          )}
          {/* Zoom is absolutely placed so the readout stays centred on the
              tray's midline whether or not the book is a PDF — the readout
              is the same control as the one in the silent strip, and it
              should not move when the chrome comes up. */}
          <div className="relative flex min-h-10 items-center justify-center gap-2 px-3 text-caption tabular-nums text-text-secondary">
            {bookReady && <ReaderProgressReadoutControl
              liveStore={liveStore}
              readoutStore={readoutStore}
              supportsScrubber={supportsScrubber}
              bookFormat={bookFormat}
              readingMode={readingMode}
              readerSettingsFlags={readerSettingsFlags}
              totalChars={totalChars}
              compact={false}
              enabled={chromeOpen}
              onCycle={onCycleProgressReadout}
            />}
            {bookFormat === "pdf" && (
              <div className="absolute right-2 top-1/2 -translate-y-1/2">{pdfZoomControls}</div>
            )}
          </div>
          <div className="flex items-stretch gap-0.5">
            {chromeActions.map((action) => {
              const Icon = action.icon;
              return (
                <button
                  key={action.id}
                  type="button"
                  data-haptic="select"
                  disabled={action.disabled}
                  aria-disabled={action.disabled || undefined}
                  title={action.label}
                  onClick={() => { onCloseChrome(); action.run(); }}
                  className={`flex min-h-13 flex-1 cursor-pointer flex-col items-center justify-center gap-1 rounded-[20px] disabled:cursor-default disabled:opacity-35 ${
                    action.active ? "text-accent-text" : "text-text-primary"
                  }`}
                >
                  <Icon size={20} />
                  <span className="line-clamp-2 max-w-full text-center text-micro leading-3">{action.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

const NativeReaderChromeBridge = memo(function NativeReaderChromeBridge({
  bookReady,
  liveStore,
  readoutStore,
  bookTitle,
  bookFormat,
  currentChapterTitle,
  sidePanel,
  supportsScrubber,
  scrubberTicks,
  onScrubberCommit,
  readingMode,
  readerSettingsFlags,
  totalChars,
  onCycleProgressReadout,
  zoom,
  onZoomIn,
  onZoomOut,
  onZoomFit,
  chromeActions,
  openMainLibrary,
  onLeaveReader,
  onCloseChrome,
  onToggleAiPanel,
}: {
  bookReady: boolean;
  liveStore: ReaderLiveStore;
  readoutStore: ProgressReadoutStore;
  bookTitle: string;
  bookFormat: string;
  currentChapterTitle: string | null;
  sidePanel: "ai" | "traces" | null;
  supportsScrubber: boolean;
  scrubberTicks: ScrubberTick[];
  onScrubberCommit: (fraction: number) => void;
  readingMode: string;
  readerSettingsFlags: ProgressReadoutSettingsFlags;
  totalChars?: number;
  onCycleProgressReadout: (current: Parameters<ProgressReadoutStore["cycle"]>[1]) => void;
  zoom: number | "fit";
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomFit: () => void;
  chromeActions: Array<{
    id: string;
    label: string;
    icon: typeof List;
    active: boolean;
    disabled: boolean;
    run: () => void;
  }>;
  openMainLibrary: () => void;
  onLeaveReader: () => void;
  onCloseChrome: () => void;
  onToggleAiPanel: () => void;
}) {
  const { t } = useTranslation();
  const chromeOpen = useReaderChromeOpen(liveStore);
  const progress = useReaderLiveSelector(liveStore, (s) => s.progress, chromeOpen);
  const narrowLocationLabel = useLocationLabelText(liveStore, bookFormat, currentChapterTitle, chromeOpen);
  const {
    effectiveProgressReadoutMode,
    progressReadoutText,
    chapterProgress,
    pageInfo,
  } = useLiveProgressReadout({
    liveStore,
    readoutStore,
    readerSettings: readerSettingsFlags,
    totalChars,
    enabled: chromeOpen,
  });

  let readoutText = "";
  if (supportsScrubber) {
    readoutText = progressReadoutText ?? "";
  } else if (bookFormat === "pdf" && pageInfo) {
    readoutText = t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total });
  } else {
    const parts: string[] = [];
    if (readerSettingsFlags.showChapterProgress) {
      parts.push(t("reader.chapterProgress", { progress: sanitizeProgressPercent(chapterProgress) }));
    }
    if (readerSettingsFlags.showBookProgress && bookFormat !== "pdf") {
      parts.push(t("reader.bookProgress", { progress: sanitizeProgressPercent(progress) }));
    }
    if (readingMode === "paginated" && readerSettingsFlags.showPageNumbers && pageInfo && bookFormat !== "pdf") {
      parts.push(
        pageInfo.visibleEnd && pageInfo.visibleEnd > pageInfo.current
          ? t("reader.pageRangeOf", { current: pageInfo.current, end: pageInfo.visibleEnd, total: pageInfo.total })
          : t("reader.pageOf", { current: pageInfo.current, total: pageInfo.total }),
      );
    }
    readoutText = parts.join(" · ");
  }

  const handlersRef = useRef({
    chromeActions,
    effectiveProgressReadoutMode,
    onCloseChrome,
    onCycleProgressReadout,
    onLeaveReader,
    onScrubberCommit,
    onToggleAiPanel,
    onZoomFit,
    onZoomIn,
    onZoomOut,
    openMainLibrary,
  });
  useLayoutEffect(() => {
    handlersRef.current = {
      chromeActions,
      effectiveProgressReadoutMode,
      onCloseChrome,
      onCycleProgressReadout,
      onLeaveReader,
      onScrubberCommit,
      onToggleAiPanel,
      onZoomFit,
      onZoomIn,
      onZoomOut,
      openMainLibrary,
    };
  });

  useEffect(() => {
    let disposed = false;
    let stopAction: (() => void) | undefined;
    let stopScrubber: (() => void) | undefined;

    void subscribeNativeReaderChromeAction(({ actionId }) => {
      const h = handlersRef.current;
      if (actionId === "back") {
        h.onCloseChrome();
        if (isStandaloneWindow) h.openMainLibrary();
        else h.onLeaveReader();
        return;
      }
      if (actionId === "ai") {
        h.onCloseChrome();
        h.onToggleAiPanel();
        return;
      }
      if (actionId === "cycleReadout") {
        h.onCycleProgressReadout(h.effectiveProgressReadoutMode);
        return;
      }
      if (actionId === "pdfZoomIn") {
        h.onZoomIn();
        return;
      }
      if (actionId === "pdfZoomOut") {
        h.onZoomOut();
        return;
      }
      if (actionId === "pdfZoomFit") {
        h.onZoomFit();
        return;
      }
      const action = h.chromeActions.find((item) => item.id === actionId);
      if (action && !action.disabled) {
        h.onCloseChrome();
        action.run();
      }
    }).then((stop) => {
      if (disposed) stop();
      else stopAction = stop;
    });

    void subscribeNativeReaderScrubberCommit(({ fraction }) => {
      handlersRef.current.onScrubberCommit(fraction);
    }).then((stop) => {
      if (disposed) stop();
      else stopScrubber = stop;
    });

    return () => {
      disposed = true;
      stopAction?.();
      stopScrubber?.();
      hideNativeReaderChromeImmediate();
      closeAllNativeReaderPanelsImmediate();
      closeNativeReaderSearchSheetImmediate();
    };
  }, []);

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = chromeOpen;
    const payload = buildNativeReaderChromePayload({
      visible: chromeOpen,
      animated: chromeOpen || wasOpen,
      bookTitle,
      locationLabel: narrowLocationLabel,
      backLabel: t("reader.returnToLibrary"),
      aiLabel: t("reader.aiAssistant"),
      aiActive: sidePanel === "ai",
      supportsScrubber: bookReady && supportsScrubber,
      progress,
      readoutText: bookReady ? readoutText : "",
      readoutInteractive: bookReady && supportsScrubber,
      readoutAccessibilityLabel: bookReady ? t("reader.progressReadout.toggleLabel") : "",
      scrubberTicks,
      pdfZoom: bookFormat === "pdf"
        ? { label: zoom === "fit" ? t("reader.zoom.fit") : `${zoom}%`, isFit: zoom === "fit" }
        : null,
      actions: chromeActions.map((a) => ({
        id: a.id,
        label: a.label,
        active: a.active,
        disabled: a.disabled,
      })),
    });
    void syncNativeReaderChrome(payload);
  }, [
    bookFormat,
    bookReady,
    bookTitle,
    chromeActions,
    chromeOpen,
    narrowLocationLabel,
    progress,
    readoutText,
    scrubberTicks,
    sidePanel,
    supportsScrubber,
    t,
    zoom,
  ]);

  return null;
});

const ReaderSettingsScrim = memo(function ReaderSettingsScrim({
  open,
  nativeChrome,
  onDismiss,
}: {
  open: boolean;
  nativeChrome: boolean;
  onDismiss: () => void;
}) {
  const coarsePointer = useCoarsePointer();
  const commitOnClick = nativeChrome || coarsePointer;
  const [present, setPresent] = useState(open);
  if (open && !present) setPresent(true);
  const [holding, setHolding] = useState(false);
  const exitTimerRef = useRef<number | null>(null);
  const holdTimerRef = useRef<number | null>(null);

  const clearTimer = (ref: { current: number | null }) => {
    if (ref.current !== null) {
      window.clearTimeout(ref.current);
      ref.current = null;
    }
  };
  const clearAllTimers = useCallback(() => {
    clearTimer(exitTimerRef);
    clearTimer(holdTimerRef);
  }, []);
  const scheduleHoldRelease = useCallback((delayMs: number) => {
    clearTimer(holdTimerRef);
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      setHolding(false);
    }, delayMs);
  }, []);

  useLayoutEffect(() => {
    if (open) {
      clearAllTimers();
      setHolding(false);
      return;
    }
    if (!present) return;
    if (!commitOnClick || prefersReducedMotion()) {
      clearAllTimers();
      setPresent(false);
      return;
    }
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setPresent(false);
    }, motionDuration("exit"));
    return () => clearTimer(exitTimerRef);
  }, [open, present, commitOnClick, clearAllTimers]);

  useEffect(() => clearAllTimers, [clearAllTimers]);

  const closing = !open && present && !prefersReducedMotion();
  const showCloseShield = shouldShowSheetCloseShield({
    coarsePointer: commitOnClick,
    closing,
    shieldHolding: holding,
  });
  if (!open && !showCloseShield) return null;

  const swallowingExit = !open;
  const dismissOn = (phase: "pointerdown" | "click") =>
    shouldDismissSheetOnScrimEvent({
      phase,
      coarsePointer: commitOnClick,
      open,
      onScrim: true,
      startedInsideSheet: false,
    });

  return (
    <div
      aria-hidden={swallowingExit || undefined}
      data-settings-close-shield={swallowingExit ? "" : undefined}
      className={`fixed inset-0 z-40${commitOnClick ? " cursor-pointer" : ""}${swallowingExit ? " touch-none" : ""}`}
      onTouchStart={swallowingExit ? (e) => e.stopPropagation() : undefined}
      onTouchEnd={swallowingExit ? (e) => e.stopPropagation() : undefined}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (swallowingExit) {
          setHolding(true);
          scheduleHoldRelease(400);
        } else if (dismissOn("pointerdown")) {
          onDismiss();
        }
      }}
      onPointerUp={swallowingExit ? (e) => { e.preventDefault(); e.stopPropagation(); scheduleHoldRelease(80); } : undefined}
      onPointerCancel={swallowingExit ? (e) => { e.preventDefault(); e.stopPropagation(); scheduleHoldRelease(0); } : undefined}
      onClick={swallowingExit ? (e) => {
        e.preventDefault();
        e.stopPropagation();
        clearTimer(holdTimerRef);
        setHolding(false);
      } : commitOnClick ? (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (dismissOn("click")) onDismiss();
      } : undefined}
    />
  );
});
