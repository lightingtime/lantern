import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, type ReactNode } from "react";
import { motionDuration, motionEasing, prefersReducedMotion } from "./motion";
import SlidingIndicator from "./ui/SlidingIndicator";
import Segmented from "./ui/Segmented";
import { PresenceLayer, usePresence } from "./presence";
import { Presence } from "./presence";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { X, ChevronLeft, ChevronRight, Hand } from "./icons.ts";
import GeneralSettings from "./settings/GeneralSettings";
import ProfileContent from "./ProfileContent";
import ReadingSettings from "./settings/ReadingSettings";
import LearningSettings from "./settings/LearningSettings";
import ServicesSettings from "./settings/ServicesSettings";
import AutoAnalysisSettings from "./settings/AutoAnalysisSettings";
import ToolsSettings, { type ToolsPreviewState } from "./settings/ToolsSettings";
import CardPreview from "./settings/CardPreview";
import PassiveVocabPreview, { type PassiveVocabPreviewState } from "./settings/PassiveVocabPreview";
import LibrarySettings from "./settings/LibrarySettings";
import McpSettings from "./settings/McpSettings";
import AboutSettings from "./settings/AboutSettings";
import FeedbackSettings from "./settings/FeedbackSettings";
import Toast from "./ui/Toast";
import ErrorBoundary from "./ErrorBoundary";
import { LANGUAGE_OPTIONS } from "./settings/languageOptions";
import {
  availableHomes,
  defaultViewOf,
  homeEntry,
  hasPaneList,
  homeOf,
  paneOf,
  SETTINGS_HOME_GROUPS,
  SETTINGS_SIDEBAR_BREAKS,
  type SettingsHome,
  type SettingsHomeId,
  type SettingsPane,
} from "./settings/settings-sections";
import {
  createInactiveStackApi,
  frameKeyOf,
  nextHistory,
  SettingsStackContext,
  STACK_SCROLLER_ATTR,
  standbySubPageRoute,
  subPageExtraAncestors,
  subPageFrameKey,
  subPageLevelKey,
  UNDER_SHIFT,
  type SettingsStackApi,
  type SettingsSubPageEntry,
  type SettingsSubPageRoute,
  type StackEntry,
} from "./settings/settings-stack";
import { isNativeChromeActive } from "../services/native-ios-chrome/core.ts";
import {
  createSettingsSwipeGestureBridge,
  deriveSettingsNavBarPayload,
  HIDDEN_SETTINGS_NAV_BAR_PAYLOAD,
  subscribeNativeSettingsNavAction,
  syncSettingsNavBar,
} from "../services/native-ios-chrome/settings-nav-bar.ts";
import { isServicesViewAvailable, type ServicesView } from "./settings/services-views";
import type { ToolsView } from "./settings/ToolsSettings";
import { useSettings } from "../hooks/useSettings";
import { isNarrowNow, useIsNarrow } from "../hooks/useIsNarrow";
import { useIsMobileShell } from "../hooks/useIsMobileShell";
import { platform } from "../services/platform";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import ConfirmDialog from "./settings/ConfirmDialog";
import { UnsavedFormsContext, waitingForm, type UnsavedForm } from "./settings/unsaved-forms";
import type { SettingsSection, SettingsView } from "./settings-destination";
import { getSettingsDrawer } from "./settings-open";
import { DRAWER_DESK_SCRIM_MAX_OPACITY, isDeepNarrowSettingsLevel } from "./phone-drawer-motion";
import {
  acquireDrawerDragging,
  HorizontalSwipeController,
  SETTINGS_BACK_EDGE_ZONE_PX,
  SWIPE_HORIZONTAL_DOMINANCE,
  type SwipePointInput,
} from "./phone-swipe-engine";
import { runCompositorSpring, type CompositorSpring, type SpringTrack } from "./compositor-spring";
import Block from "./ui/Block";
import SettingsLoadFailed from "./settings/SettingsLoadFailed";

export type { SettingsSection } from "./settings-destination";

const XL_PREVIEW_QUERY = "(min-width: 1280px)";
const SWIPE_BACK_IGNORE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [role="slider"]';
const TOUCH_POINTER_SUPPRESS_MS = 400;
/** The phone page's left gutter (`px-4`): the edge strip covers it and nothing tappable. */
const SETTINGS_BACK_EDGE_STRIP_STYLE = { width: 16 } as const;

/** The settings screen slid right by `fraction` of `travel` (0 = in place). */
function screenSlideTrack(el: HTMLElement, travel: number): SpringTrack {
  return {
    el,
    frame: (fraction) => ({
      transform: fraction > 0 ? `translate3d(${Math.round(fraction * travel * 100) / 100}px, 0, 0)` : "",
    }),
  };
}

/**
 * Animates a phone settings push or pop on the compositor between two live
 * sibling frames (root, home list, pane, or lifted sub-page — zero `cloneNode`).
 */
function runStackLayerSpring({
  screen,
  old,
  host,
  scrim,
  travel,
  isPush,
  onFinish,
}: {
  screen: HTMLElement;
  old: HTMLElement;
  host: HTMLElement;
  scrim: HTMLElement | null;
  travel: number;
  isPush: boolean;
  onFinish: () => void;
}): CompositorSpring {
  delete screen.dataset.place;
  old.style.transition = "none";
  old.style.filter = "";
  host.dataset.place = isPush ? "under" : "over";
  if (scrim) {
    scrim.style.transition = "none";
    scrim.style.zIndex = isPush ? "5" : "15";
  }
  screen.style.transition = "none";
  screen.style.willChange = "transform";
  old.style.willChange = "transform";
  if (isPush) screen.style.boxShadow = "var(--shadow-context)";
  else old.style.boxShadow = "var(--shadow-context)";

  const slide = (p: number) => ({ transform: `translate3d(${Math.round(p * travel * 100) / 100}px, 0, 0)` });
  const under = (p: number) => ({ transform: `translate3d(${Math.round(-UNDER_SHIFT * p * 10000) / 100}%, 0, 0)` });
  const dim = (p: number) => ({ opacity: Math.round(DRAWER_DESK_SCRIM_MAX_OPACITY * p * 10000) / 10000 });
  const tracks: SpringTrack[] = isPush
    ? [{ el: screen, frame: (p) => slide(1 - p) }, { el: old, frame: under }]
    : [{ el: old, frame: slide }, { el: screen, frame: (p) => under(1 - p) }];
  if (scrim) tracks.push({ el: scrim, frame: isPush ? dim : (p) => dim(1 - p) });
  return runCompositorSpring({
    tracks,
    from: 0,
    to: 1,
    onFinish: () => {
      old.style.willChange = "";
      old.style.boxShadow = "";
      onFinish();
    },
  });
}

interface SettingsModalProps {
  open: boolean;
  onClose: (reason?: "back" | "closeToHome") => void;
  /** Undefined is `"root"` — no section was asked for. See `SettingsRoot`. */
  initialSection?: SettingsSection;
  initialView?: SettingsView;
  /** Phone drawer handoff: open straight onto a multi-pane home's list (阅读 / 学习 / AI). */
  initialListHome?: SettingsHomeId;
  /** True when handed off from the phone's push-page settings drawer. */
  fromDrawer?: boolean;
  /** See `connectRequestCount`. */
  connectNonce?: number;
  /** Incremented when opening 通用 from the drawer's reader chip to focus 显示名称. */
  focusDisplayNameNonce?: number;
}

/**
 * Whether this platform has the thing a section configures. Consulted in three
 * places — the nav list, the initial section, and the reopen effect — so that a
 * section the platform lacks cannot be reached by a deep link either.
 */
function isSectionAvailable(id: SettingsSection): boolean {
  if (id === "mcp") return platform.hasMcpIntegration;
  return true;
}

/** A pane is there when its section is, and — for AI's engines — when the platform runs that engine. */
function isPaneAvailable(pane: SettingsPane): boolean {
  if (!isSectionAvailable(pane.section)) return false;
  if (pane.section === "services" && pane.view) return isServicesViewAvailable(pane.view as ServicesView);
  return true;
}

function availableSection(id: SettingsSection): SettingsSection {
  return isSectionAvailable(id) ? id : "general";
}

/**
 * Which level the modal opens on. `null` is the root list, which only the
 * narrow layout has: asked for no section in particular, a desktop window opens
 * 通用 exactly as it always has, and a phone opens the list of sections.
 *
 * Read once, off `isNarrowNow()` rather than the subscribed hook, so that
 * dragging a window across 768px does not throw away the level the reader is on.
 */
function initialLevel(section: SettingsSection | undefined): SettingsSection | null {
  if (section) return availableSection(section);
  return isNarrowNow() ? null : "general";
}

/**
 * The root row, and the button it is. Height follows the input device and not
 * the width — 56px under a finger, 40px under a mouse — because the row *is*
 * the hot zone. That is deliberately the opposite of the leaf rows below it,
 * whose 73px is a density choice and stays put.
 */
const ROOT_ROW_CLASS =
  "flex w-full items-center gap-2.5 border-b border-border-light px-3 text-left text-callout font-medium tracking-[-0.15px] text-text-primary last:border-b-0 h-10 touch:h-14 touch:gap-3 touch:px-3.5 touch:text-subhead";

/**
 * The nav bar's round buttons: 44px under a finger, 28px on a narrow window
 * under a mouse. Block-coloured circles, the same shape as the glass circles
 * on the book and home pages but solid, since the bar is not over content.
 */
const NAV_BUTTON_CLASS =
  "pressable size-7 shrink-0 items-center justify-center rounded-full bg-bg-surface text-text-primary hover:bg-bg-input cursor-pointer touch:size-11";

/** A phone settings screen owned by `SettingsModal` (设置, a home's list, a pane, or a lifted sub-page). */
type StackFrameSpec =
  | { readonly key: "root"; readonly kind: "root" }
  | { readonly key: string; readonly kind: "list"; readonly homeId: SettingsHomeId }
  | {
      readonly key: string;
      readonly kind: "pane";
      readonly section: SettingsSection;
      readonly view: SettingsView | undefined;
      readonly subPageRoute: SettingsSubPageRoute | null;
    };

function initialSubPageRoute(
  section: SettingsSection | undefined,
  view: SettingsView | undefined,
  narrow: boolean,
): SettingsSubPageRoute | null {
  if (narrow && section === "reading" && view === "passiveVocab") {
    return { kind: "passiveVocab" };
  }
  return null;
}

function initialResolvedView(
  section: SettingsSection | undefined,
  view: SettingsView | undefined,
  narrow: boolean,
): SettingsView | undefined {
  if (narrow && section === "reading" && view === "passiveVocab") {
    return "aids";
  }
  return view;
}

function frameSpecOf(
  section: SettingsSection | null,
  view: SettingsView | undefined,
  listHome: SettingsHomeId | null,
  subPageRoute: SettingsSubPageRoute | null,
): StackFrameSpec {
  if (section === null) {
    return listHome
      ? { key: `list:${listHome}`, kind: "list", homeId: listHome }
      : { key: "root", kind: "root" };
  }
  if (section === "advanced") return { key: "list:advanced", kind: "list", homeId: "advanced" };
  const pane = paneOf(section, view);
  const paneKey = `pane:${pane ? `${pane.section}:${pane.view ?? ""}` : `${section}:${view ?? ""}`}`;
  return {
    key: subPageFrameKey(paneKey, subPageRoute),
    kind: "pane",
    section,
    view,
    subPageRoute,
  };
}

/** A resting standby frame underneath the active level: always live-mounted, never cloned. */
function standbyFrameOf(
  activeFrame: StackFrameSpec,
  parentLevelKey: string | null,
  fromDrawer: boolean,
): StackFrameSpec | null {
  if (!parentLevelKey) return null;
  if (fromDrawer && parentLevelKey === "root") return null;

  if (activeFrame.kind === "pane" && activeFrame.subPageRoute) {
    const standbySub = standbySubPageRoute(activeFrame.subPageRoute);
    if (standbySub === "same-frame") return null;
    const paneKey = frameKeyOf(activeFrame.key);
    return {
      key: subPageFrameKey(paneKey, standbySub),
      kind: "pane",
      section: activeFrame.section,
      view: activeFrame.view,
      subPageRoute: standbySub,
    };
  }

  const base = frameKeyOf(parentLevelKey);
  if (base === activeFrame.key) return null;
  if (base === "root") return { key: "root", kind: "root" };
  if (base.startsWith("list:")) {
    const homeId = base.slice(5) as SettingsHomeId;
    return { key: `list:${homeId}`, kind: "list", homeId };
  }
  return null;
}

/**
 * The phone's level, as a key for the stack's history, and the levels above it
 * by structure: 设置 › a home's list (when the home has several panes) › the
 * pane › a lifted sub-page inside it. A deep link to a pane lands with its
 * list and 设置 already under it, so back walks up one level at a time.
 */
function narrowLevelOf(
  section: SettingsSection | null,
  view: SettingsView | undefined,
  listHome: SettingsHomeId | null,
  subPageRoute: SettingsSubPageRoute | null,
  subPage: SettingsSubPageEntry | null,
): { key: string; ancestors: string[] } {
  const root = "root";
  if (section === null) {
    return listHome ? { key: `list:${listHome}`, ancestors: [root] } : { key: root, ancestors: [] };
  }
  if (section === "advanced") return { key: "list:advanced", ancestors: [root] };
  const home = homeOf(section, view);
  const available = availableHomes(isPaneAvailable).find((candidate) => candidate.id === home.id);
  const pane = paneOf(section, view);
  const paneKey = `pane:${pane ? `${pane.section}:${pane.view ?? ""}` : `${section}:${view ?? ""}`}`;
  const above = available && hasPaneList(available) ? [root, `list:${home.id}`] : [root];
  if (subPageRoute) {
    return {
      key: subPageLevelKey(paneKey, subPageRoute),
      ancestors: [...above, ...subPageExtraAncestors(paneKey, subPageRoute)],
    };
  }
  if (subPage) return { key: `${paneKey}/${subPage.id}`, ancestors: [...above, paneKey] };
  return { key: paneKey, ancestors: above };
}

export default function SettingsModal({
  open,
  onClose,
  initialSection,
  initialView,
  initialListHome,
  fromDrawer = false,
  connectNonce = 0,
  focusDisplayNameNonce = 0,
}: SettingsModalProps) {
  const { t, i18n } = useTranslation();
  const isNarrow = useIsNarrow();
  const isMobileShell = useIsMobileShell();
  const useNativeSettingsBar = isNativeChromeActive();
  const [activeSection, setActiveSection] = useState<SettingsSection | null>(() =>
    initialListHome ? null : initialLevel(initialSection),
  );
  const [activeView, setActiveView] = useState<SettingsView | undefined>(() =>
    initialResolvedView(initialSection, initialView, isNarrowNow()),
  );
  // Phone only: lifted sub-page route for 生词辅助 / AI 服务模型 / 自定义语音.
  const [subPageRoute, setSubPageRoute] = useState<SettingsSubPageRoute | null>(() =>
    initialSubPageRoute(initialSection, initialView, isNarrowNow()),
  );
  // Phone only: the home whose list of panes is on screen, while no pane is.
  const [listHome, setListHome] = useState<SettingsHomeId | null>(() => initialListHome ?? null);
  const [drawerCloseInstant, setDrawerCloseInstant] = useState(false);
  const [closingFromDrawer, setClosingFromDrawer] = useState(fromDrawer);
  const openSignature = open
    ? `${initialSection ?? ""}|${initialView ?? ""}|${initialListHome ?? ""}|${fromDrawer ? "1" : "0"}|${connectNonce}`
    : null;
  const [syncedOpenSignature, setSyncedOpenSignature] = useState<string | null>(openSignature);
  if (openSignature !== syncedOpenSignature) {
    setSyncedOpenSignature(openSignature);
    if (open) {
      const narrow = isNarrowNow();
      setActiveSection(initialListHome ? null : initialLevel(initialSection));
      setActiveView(initialResolvedView(initialSection, initialView, narrow));
      setSubPageRoute(initialSubPageRoute(initialSection, initialView, narrow));
      setListHome(initialListHome ?? null);
      setDrawerCloseInstant(false);
      setClosingFromDrawer(fromDrawer);
    }
  }
  const effectiveFromDrawer = open ? fromDrawer : closingFromDrawer;
  const fromDrawerRef = useRef(fromDrawer);
  const isAtDrawerChildRef = useRef(false);
  const drawerSwipeActiveRef = useRef(false);
  const drawerSwipeRoundedRef = useRef(false);
  const exitingToDrawerRef = useRef(false);
  const lastFocusNonceRef = useRef(0);
  const focusDisplayNamePendingRef = useRef(false);
  // Phone only: sub-page title & back callback as reported by `SettingsSubPageHeader`.
  const [subPage, setSubPageEntry] = useState<SettingsSubPageEntry | null>(null);
  const [settingsSwipeBridge] = useState(() => createSettingsSwipeGestureBridge());
  const [titleByKey, setTitleByKey] = useState<Record<string, string>>({});
  const screenRef = useRef<HTMLDivElement | null>(null);
  const secondaryFrameRef = useRef<HTMLDivElement | null>(null);
  const secondaryScrollerRef = useRef<HTMLDivElement | null>(null);
  const edgeStripRef = useRef<HTMLDivElement>(null);
  // The screen's width, measured when a swipe back starts, so its frames never read layout.
  const swipeTravelRef = useRef(0);
  const [swipeHostNode, setSwipeHostNode] = useState<HTMLDivElement | null>(null);
  const underlayScrimRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  // Phone-only: frame currently leaving during a cross-frame push/pop animation.
  const [leavingFrame, setLeavingFrame] = useState<StackFrameSpec | null>(null);
  const leavingFrameRef = useRef<StackFrameSpec | null>(null);
  // The stack's history and per-level scroll positions (zero `cloneNode` snapshots).
  const historyRef = useRef<StackEntry[]>([]);
  const scrollTopMapRef = useRef(new Map<string, number>());
  const pendingTapRef = useRef<{ at: number } | null>(null);
  const swipedBackRef = useRef(false);
  const dragUnderRef = useRef<HTMLElement | null>(null);
  const openedWithRef = useRef<string | null>(null);
  // Compositor settles (compositor-spring.ts): a tap-driven push, pop or
  // return to the drawer, and the end of a swipe back.
  const stackSettleRef = useRef<CompositorSpring | null>(null);
  const swipeSettleRef = useRef<CompositorSpring | null>(null);
  const liveSwipeFractionRef = useRef(0);
  const releaseStackDraggingRef = useRef<(() => void) | null>(null);
  const [swipeBackCtrl] = useState(() => new HorizontalSwipeController({ width: () => 1 }));
  const holdStackDragging = useCallback(() => {
    if (!releaseStackDraggingRef.current) {
      releaseStackDraggingRef.current = acquireDrawerDragging();
    }
  }, []);
  const releaseStackDragging = useCallback(() => {
    const release = releaseStackDraggingRef.current;
    if (release) {
      releaseStackDraggingRef.current = null;
      release();
    }
  }, []);
  const cancelPhoneSprings = useCallback(() => {
    stackSettleRef.current?.stop();
    stackSettleRef.current = null;
    swipeSettleRef.current?.stop();
    swipeSettleRef.current = null;
  }, []);
  const resetPhoneLayers = useCallback((options?: { keepScreenParked?: boolean }) => {
    const screen = screenRef.current;
    const secondary = secondaryFrameRef.current;
    const scrim = underlayScrimRef.current;
    drawerSwipeActiveRef.current = false;
    drawerSwipeRoundedRef.current = false;
    liveSwipeFractionRef.current = 0;
    dragUnderRef.current = null;
    if (screen) {
      delete screen.dataset.place;
      if (options?.keepScreenParked) {
        // Keep the outgoing screen hidden off-screen until React unmounts the
        // modal so clearing `transform` never snaps it back to x=0 for a frame.
        screen.style.visibility = "hidden";
        screen.style.willChange = "";
      } else {
        screen.style.visibility = "";
        screen.style.transition = "";
        screen.style.transform = "";
        screen.style.willChange = "";
        screen.style.boxShadow = "";
        screen.style.borderTopLeftRadius = "";
        screen.style.borderBottomLeftRadius = "";
      }
    }
    if (secondary) {
      delete secondary.dataset.place;
      secondary.style.transition = "";
      secondary.style.transform = "";
      secondary.style.willChange = "";
      secondary.style.boxShadow = "";
      secondary.style.filter = "";
    }
    if (scrim) {
      scrim.style.transition = "";
      scrim.style.opacity = "0";
      scrim.style.zIndex = "";
    }
    releaseStackDragging();
  }, [releaseStackDragging]);
  useEffect(() => () => {
    cancelPhoneSprings();
    releaseStackDragging();
    if (isNativeChromeActive()) {
      settingsSwipeBridge.cancel(0);
      void syncSettingsNavBar(HIDDEN_SETTINGS_NAV_BAR_PAYLOAD);
    }
  }, [cancelPhoneSprings, releaseStackDragging, settingsSwipeBridge]);
  const [toolsPreview, setToolsPreview] = useState<ToolsPreviewState | null>(null);
  const [passiveVocabPreview, setPassiveVocabPreview] = useState<PassiveVocabPreviewState | null>(null);
  const { settings, loading, loaded, failed, refresh, save, saveBulk } = useSettings();
  // A failed read is also tried again each time settings are opened.
  useEffect(() => {
    if (open && !loading && !loaded) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per opening
  }, [open]);
  const modalRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const previewRef = useRef<HTMLElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  const previewPreviousFocusRef = useRef<HTMLElement | null>(null);
  const previewDismissRef = useRef<(() => void) | null>(null);
  const overlayPreviewRef = useRef(false);
  const subPageBackRef = useRef<(() => void) | null>(null);
  const levelBackRef = useRef<(() => void) | null>(null);
  const toolsNavigationGuardRef = useRef<((action: () => void) => void) | null>(null);
  const onCloseRef = useRef(onClose);
  const [isXlViewport, setIsXlViewport] = useState(() => window.matchMedia(XL_PREVIEW_QUERY).matches);
  // One docked pane, whichever section raised it: a third column at xl, an
  // overlay below that.
  const previewOpen = toolsPreview !== null || passiveVocabPreview !== null;
  const dismissPreview = toolsPreview?.onDismiss ?? passiveVocabPreview?.onDismiss ?? null;
  // The phone's settings draw no preview pane (each page shows its own), so
  // there is no overlay there for Escape or back to close first.
  const overlayPreviewOpen = previewOpen && !isXlViewport && !isNarrow;
  // Which preview, if any, Escape belongs to. Below xl the pane covers the page
  // and is a genuine overlay, so it always goes first. Docked at xl it is page
  // content: the card designer's preview is opt-in and still claims Escape, but
  // a preview a sub-page opened by itself must not swallow the way out.
  const escapePreviewDismiss = isNarrow ? null : overlayPreviewOpen ? dismissPreview : toolsPreview?.onDismiss ?? null;
  const setSubPageBack = useCallback((back: (() => void) | null) => {
    subPageBackRef.current = back;
  }, []);
  const setToolsNavigationGuard = useCallback((guard: ((action: () => void) => void) | null) => {
    toolsNavigationGuardRef.current = guard;
  }, []);
  // A form that only counts once saved, holding something half filled in
  // (`settings/unsaved-forms.ts`): leaving asks first.
  const unsavedFormsRef = useRef(new Map<string, UnsavedForm>());
  const inactiveUnsavedFormsRef = useRef(new Map<string, UnsavedForm>());
  const [formGuard, setFormGuard] = useState<{ form: UnsavedForm; action: () => void } | null>(null);
  const guarded = useCallback((action: () => void) => {
    if (toolsNavigationGuardRef.current) {
      toolsNavigationGuardRef.current(action);
      return;
    }
    const form = waitingForm(unsavedFormsRef);
    if (form) setFormGuard({ form, action });
    else action();
  }, []);
  const requestCloseToHome = useCallback(() => {
    guarded(() => {
      cancelPhoneSprings();
      resetPhoneLayers();
      exitingToDrawerRef.current = false;
      setDrawerCloseInstant(false);
      onCloseRef.current("closeToHome");
    });
  }, [cancelPhoneSprings, guarded, resetPhoneLayers]);
  const requestClose = useCallback(() => {
    guarded(() => {
      if (fromDrawerRef.current && isNarrowNow()) {
        const swipedBack = swipedBackRef.current;
        swipedBackRef.current = false;
        if (swipedBack || prefersReducedMotion()) {
          cancelPhoneSprings();
          resetPhoneLayers({ keepScreenParked: swipedBack });
          setDrawerCloseInstant(true);
          getSettingsDrawer()?.setRelay({ mode: "idle" });
          onCloseRef.current("back");
          return;
        }
        if (exitingToDrawerRef.current) return;
        const screen = screenRef.current;
        if (!screen) {
          cancelPhoneSprings();
          resetPhoneLayers();
          setDrawerCloseInstant(true);
          getSettingsDrawer()?.setRelay({ mode: "idle" });
          onCloseRef.current("back");
          return;
        }
        cancelPhoneSprings();
        holdStackDragging();
        exitingToDrawerRef.current = true;
        setDrawerCloseInstant(true);
        const travel = screen.offsetWidth || window.innerWidth || 393;
        screen.style.transition = "none";
        screen.style.willChange = "transform";
        screen.style.borderTopLeftRadius = "var(--radius-dialog)";
        screen.style.borderBottomLeftRadius = "var(--radius-dialog)";
        screen.style.boxShadow = "var(--shadow-context)";

        const drawer = getSettingsDrawer();
        drawer?.setRelay({ mode: "dragging", fraction: 0 });
        if (useNativeSettingsBar) {
          settingsSwipeBridge.settle(0, 1, 0, false);
        }
        const settle = runCompositorSpring({
          tracks: [screenSlideTrack(screen, travel), ...(drawer?.relayTracks() ?? [])],
          from: 0,
          to: 1,
          onFinish: () => {
            stackSettleRef.current = null;
            exitingToDrawerRef.current = false;
            resetPhoneLayers({ keepScreenParked: true });
            getSettingsDrawer()?.setRelay({ mode: "idle" });
            onCloseRef.current("back");
          },
        });
        stackSettleRef.current = settle.running() ? settle : null;
        return;
      }
      setDrawerCloseInstant(false);
      onCloseRef.current("back");
    });
  }, [cancelPhoneSprings, guarded, holdStackDragging, resetPhoneLayers, settingsSwipeBridge, useNativeSettingsBar]);
  /**
   * One level back, the same from every way of asking — the nav bar's round
   * button, Escape, the left-edge swipe and Android's back key (which replays
   * Escape): an overlay preview first, then a page inside a pane, then the
   * stack's own levels (page › list › 设置), then the modal itself. Every step
   * past the first goes through the unsaved-changes guard.
   */
  const subPageRef = useRef<SettingsSubPageEntry | null>(null);
  const narrowKeyRef = useRef("root");
  const activeFrameRef = useRef<StackFrameSpec>({ key: "root", kind: "root" });
  useEffect(() => {
    subPageRef.current = subPage;
  }, [subPage]);
  /** Record the live frame leaving on a stack level change (zero `cloneNode`). */
  const prepareFrameTransition = useCallback((animate = true) => {
    if (!isNarrowNow()) return;
    const scroller = scrollerRef.current;
    if (scroller) scrollTopMapRef.current.set(narrowKeyRef.current, scroller.scrollTop);
    pendingTapRef.current = animate ? { at: performance.now() } : null;
    if (animate && !swipedBackRef.current && !prefersReducedMotion()) {
      setLeavingFrame(activeFrameRef.current);
    }
  }, []);
  const navigateSubPage = useCallback((next: SettingsSubPageRoute | null, options?: { animate?: boolean }) => {
    guarded(() => {
      prepareFrameTransition(options?.animate ?? true);
      setSubPageRoute(next);
      if (next === null) setSubPageEntry(null);
    });
  }, [guarded, prepareFrameTransition]);
  const replaceSubPage = useCallback((next: SettingsSubPageRoute | null) => {
    setSubPageRoute(next);
    if (next === null) setSubPageEntry(null);
  }, []);
  const stepBack = useCallback(() => {
    const dismiss = previewDismissRef.current;
    const back = subPageBackRef.current ?? subPageRef.current?.onBack ?? null;
    const popLevel = levelBackRef.current;
    if (dismiss) {
      dismiss();
    } else if (back) {
      back();
    } else if (popLevel) {
      popLevel();
    } else {
      requestClose();
    }
  }, [requestClose]);

  // 120Hz Left-Edge Swipe-Back on the phone settings stack:
  // - Uses `HorizontalSwipeController` (`IDLE -> PENDING -> HORIZONTAL | VERTICAL`)
  //   with a passive `touchmove` on `swipeHostNode`; a `{ passive: false }` one
  //   sits, from mount, on the static left-edge strip (`touch-action: none`).
  // - Compensates 8px slop (`originX = clientX`) for a 0.0px first-frame glide,
  //   supports mid-flight catch, and drives ONLY GPU `translate3d` + scrim
  //   `opacity` (zero `filter: brightness(...)`, zero `box-shadow` transition).
  //   After release the spring runs on the compositor (`compositor-spring.ts`).
  // - Accepts synthetic PointerEvents so headless E2E tests exercise the exact
  //   same state machine and spring.
  const paintSwipeBackFrame = useCallback((fraction: number, moving: boolean) => {
    const screen = screenRef.current;
    if (!screen) return;
    const travel = swipeTravelRef.current || window.innerWidth || 393;
    const clamped = fraction < 0 ? 0 : fraction > 1 ? 1 : fraction;
    liveSwipeFractionRef.current = clamped;

    screen.style.transition = "none";
    screen.style.willChange = moving ? "transform" : "";
    screen.style.transform = clamped > 0 ? `translate3d(${Math.round(clamped * travel * 100) / 100}px, 0, 0)` : "";
    screen.style.boxShadow = clamped > 0 ? "var(--shadow-context)" : "";

    if (isAtDrawerChildRef.current) {
      const shouldRound = clamped > 0;
      if (drawerSwipeRoundedRef.current !== shouldRound) {
        drawerSwipeRoundedRef.current = shouldRound;
        const radius = shouldRound ? "var(--radius-dialog)" : "";
        screen.style.borderTopLeftRadius = radius;
        screen.style.borderBottomLeftRadius = radius;
      }
      drawerSwipeActiveRef.current = true;
      getSettingsDrawer()?.setRelay({ mode: "dragging", fraction: clamped });
      return;
    }

    const secondary = secondaryFrameRef.current;
    const scrim = underlayScrimRef.current;
    if (clamped <= 0 && !moving) {
      dragUnderRef.current = null;
      if (secondary) {
        delete secondary.dataset.place;
        secondary.style.transform = "";
        secondary.style.willChange = "";
        secondary.style.transition = "";
      }
      if (scrim) {
        scrim.style.opacity = "0";
        scrim.style.zIndex = "";
      }
      return;
    }
    if (!dragUnderRef.current) {
      const history = historyRef.current;
      const belowEntry = history.length > 1 ? history[history.length - 2] : null;
      if (!secondary) return;
      secondary.dataset.place = "under";
      const secScroller = secondaryScrollerRef.current;
      if (secScroller && belowEntry) secScroller.scrollTop = scrollTopMapRef.current.get(belowEntry.key) ?? 0;
      dragUnderRef.current = secondary;
    }
    const underShift = -UNDER_SHIFT * (1 - clamped) * 100;
    dragUnderRef.current.style.transition = "none";
    dragUnderRef.current.style.willChange = moving ? "transform" : "";
    dragUnderRef.current.style.filter = "";
    dragUnderRef.current.style.transform = `translate3d(${Math.round(underShift * 100) / 100}%, 0, 0)`;
    if (scrim) {
      scrim.style.zIndex = "5";
      scrim.style.transition = "none";
      scrim.style.opacity = String(Math.round(DRAWER_DESK_SCRIM_MAX_OPACITY * (1 - clamped) * 10000) / 10000);
    }
  }, []);

  const stepBackRef = useRef(stepBack);
  useEffect(() => {
    stepBackRef.current = stepBack;
  }, [stepBack]);

  const swipeBackEnabled = open && isNarrow && !overlayPreviewOpen;

  useLayoutEffect(() => {
    if (!swipeBackEnabled || !swipeHostNode) return;
    const swipe = swipeBackCtrl;

    const measureWidth = () => {
      swipeTravelRef.current = screenRef.current?.offsetWidth || swipeHostNode.offsetWidth || window.innerWidth || 393;
    };
    measureWidth();
    swipe.configure({ width: () => swipeTravelRef.current });

    let activeTouchId: number | null = null;
    let touchActive = false;
    let lastTouchEndAt = 0;
    let swallowClickUntil = 0;
    let pendingBackFinish: (() => void) | null = null;
    let swipePointerTrusted = true;
    let nativeSwipeLocked = false;

    const startSwipeSettle = (targetBack: boolean, releaseVelocityPxPerSec: number) => {
      swipeSettleRef.current?.stop();
      swipeSettleRef.current = null;
      nativeSwipeLocked = false;
      const target = targetBack ? 1 : 0;
      const finish = () => {
        pendingBackFinish = null;
        if (targetBack) {
          swipedBackRef.current = true;
          const atDrawer = isAtDrawerChildRef.current;
          if (atDrawer) {
            resetPhoneLayers({ keepScreenParked: true });
            getSettingsDrawer()?.setRelay({ mode: "idle" });
          } else {
            // Defer clearing transforms until the stack `useLayoutEffect` runs
            // after React swaps the parent frame into `screenRef`, preventing
            // the leaving screen from snapping back to x=0 before the swap.
            releaseStackDragging();
          }
          if (leavingFrameRef.current) setLeavingFrame(null);
          stepBackRef.current();
        } else {
          const atDrawer = isAtDrawerChildRef.current;
          resetPhoneLayers();
          if (leavingFrameRef.current) setLeavingFrame(null);
          if (atDrawer) getSettingsDrawer()?.setRelay({ mode: "pushed", animate: false });
        }
      };

      const pos = liveSwipeFractionRef.current;
      const travelWidth = swipeTravelRef.current || window.innerWidth || 393;
      const vel = releaseVelocityPxPerSec / Math.max(1, travelWidth);

      if (prefersReducedMotion()) {
        if (useNativeSettingsBar) {
          settingsSwipeBridge.settle(pos, target, vel, true);
        }
        finish();
        return;
      }

      holdStackDragging();
      if (targetBack) pendingBackFinish = finish;
      if (useNativeSettingsBar) {
        settingsSwipeBridge.settle(pos, target, vel, false);
      }

      // Sets up the layers (rounded edge and relay, or the page underneath) at
      // the release point; the compositor animates them from there.
      paintSwipeBackFrame(pos, true);
      const tracks: SpringTrack[] = [];
      if (screenRef.current) tracks.push(screenSlideTrack(screenRef.current, travelWidth));
      if (isAtDrawerChildRef.current) {
        tracks.push(...(getSettingsDrawer()?.relayTracks() ?? []));
      } else {
        const under = dragUnderRef.current;
        const scrim = underlayScrimRef.current;
        if (under) {
          tracks.push({
            el: under,
            frame: (f) => ({ transform: `translate3d(${Math.round(-UNDER_SHIFT * (1 - f) * 10000) / 100}%, 0, 0)` }),
          });
        }
        if (under && scrim) {
          tracks.push({
            el: scrim,
            frame: (f) => ({ opacity: Math.round(DRAWER_DESK_SCRIM_MAX_OPACITY * (1 - f) * 10000) / 10000 }),
          });
        }
      }
      const settle = runCompositorSpring({
        tracks,
        from: pos,
        to: target,
        velocity: vel,
        reducedMotion: false,
        onFinish: () => {
          swipeSettleRef.current = null;
          paintSwipeBackFrame(target, false);
          finish();
        },
      });
      swipeSettleRef.current = settle.running() ? settle : null;
    };

    const canStartSwipeBack = (input: SwipePointInput, target: EventTarget | null, isTrusted: boolean): boolean => {
      swallowClickUntil = 0;
      swipePointerTrusted = isTrusted;
      nativeSwipeLocked = false;
      if (target instanceof Element) {
        if (target.closest(SWIPE_BACK_IGNORE_SELECTOR)) return false;
        if (!screenRef.current?.contains(target) && target !== edgeStripRef.current) return false;
      }

      // Mid-flight catch of a swipe-back settle (either returning to 0 or heading to 1).
      const settle = swipeSettleRef.current;
      const settlePosition = settle?.running() ? settle.position() : -1;
      if (settle && settlePosition > 0 && settlePosition < 1) {
        swipeSettleRef.current = null;
        liveSwipeFractionRef.current = settle.stop();
        if (pendingBackFinish && liveSwipeFractionRef.current >= 0.85) {
          pendingBackFinish();
          return false;
        }
        pendingBackFinish = null;
        measureWidth();
        const accepted = swipe.begin(input, {
          baseFraction: liveSwipeFractionRef.current,
          allowBothDirections: true,
          rightOnly: true,
          horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
        });
        if (accepted && useNativeSettingsBar) {
          nativeSwipeLocked = true;
          settingsSwipeBridge.lock(
            liveSwipeFractionRef.current,
            input.x,
            swipeTravelRef.current || window.innerWidth || 393,
            isTrusted,
          );
        }
        return accepted;
      }

      if (input.x >= SETTINGS_BACK_EDGE_ZONE_PX) return false;
      measureWidth();
      return swipe.begin(input, {
        baseFraction: 0,
        rightOnly: true,
        horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
      });
    };

    const applyMove = (input: SwipePointInput): boolean => {
      const result = swipe.move(input);
      if (result.phase !== "HORIZONTAL") return false;
      swallowClickUntil = performance.now() + 80;
      if (stackSettleRef.current) {
        stackSettleRef.current.stop();
        stackSettleRef.current = null;
        if (isAtDrawerChildRef.current) {
          const secondary = secondaryFrameRef.current;
          if (secondary) {
            delete secondary.dataset.place;
            secondary.style.transform = "";
            secondary.style.willChange = "";
          }
          if (leavingFrameRef.current) setLeavingFrame(null);
        }
      }
      holdStackDragging();
      if (useNativeSettingsBar) {
        if (!nativeSwipeLocked) {
          nativeSwipeLocked = true;
          settingsSwipeBridge.lock(
            result.fraction,
            input.x,
            swipeTravelRef.current || window.innerWidth || 393,
            swipePointerTrusted,
          );
        } else {
          settingsSwipeBridge.progress(result.fraction);
        }
      }
      paintSwipeBackFrame(result.fraction, true);
      return true;
    };

    const finishSwipe = (result: ReturnType<HorizontalSwipeController["end"]>) => {
      if (!result) return;
      if (result.wasHorizontal) swallowClickUntil = performance.now() + 80;
      if (!result.wasHorizontal && !result.wasInterruptedCatch) return;
      liveSwipeFractionRef.current = result.fraction;
      startSwipeSettle(result.target === 1, result.velocityPxPerSec);
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    // Moves are read by a passive listener on the screen, so scrolling the
    // settings never waits on JS. The non-passive one lives on the left-edge
    // strip from mount: WebKit decides at touchstart, from the listener regions
    // under the finger, whether a touch's moves wait for JS, so a listener
    // added once the touch is down would come too late. A touch that starts on
    // the strip can `preventDefault()` once the swipe locks horizontal.
    let movedEvent: TouchEvent | null = null;
    let movedHorizontal = false;
    const readMove = (event: TouchEvent): boolean => {
      if (event === movedEvent) return movedHorizontal;
      movedEvent = event;
      movedHorizontal = false;
      if (activeTouchId === null) return false;
      if (swipe.getPhase() === "VERTICAL") return false;
      const touch = findTouch(event.touches, activeTouchId);
      if (!touch) return false;
      movedHorizontal = applyMove({ id: activeTouchId, x: touch.clientX, y: touch.clientY });
      return movedHorizontal;
    };
    const onTouchMove = (event: TouchEvent) => {
      readMove(event);
    };
    const onEdgeTouchMove = (event: TouchEvent) => {
      if (readMove(event) && event.cancelable) event.preventDefault();
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || activeTouchId !== null) return;
      const touch = event.touches[0];
      const accepted = canStartSwipeBack(
        { id: touch.identifier, x: touch.clientX, y: touch.clientY },
        event.target,
        event.isTrusted,
      );
      if (!accepted) return;
      activeTouchId = touch.identifier;
      touchActive = true;
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      if (!touch) return;
      const id = activeTouchId;
      activeTouchId = null;
      touchActive = false;
      lastTouchEndAt = performance.now();
      finishSwipe(swipe.end({ id, x: touch.clientX, y: touch.clientY }));
    };

    const onTouchCancel = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      const id = activeTouchId;
      activeTouchId = null;
      touchActive = false;
      lastTouchEndAt = performance.now();
      finishSwipe(swipe.cancel(touch ? touch.identifier : id));
    };

    const shouldSkipPointer = (event: PointerEvent) =>
      touchActive || (event.pointerType === "touch" && performance.now() - lastTouchEndAt < TOUCH_POINTER_SUPPRESS_MS);

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || shouldSkipPointer(event)) return;
      canStartSwipeBack({ id: event.pointerId, x: event.clientX, y: event.clientY }, event.target, event.isTrusted);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || swipe.getActiveId() !== event.pointerId) return;
      applyMove({ id: event.pointerId, x: event.clientX, y: event.clientY });
    };
    const onPointerUp = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || swipe.getActiveId() !== event.pointerId) return;
      finishSwipe(swipe.end({ id: event.pointerId, x: event.clientX, y: event.clientY }));
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || swipe.getActiveId() !== event.pointerId) return;
      finishSwipe(swipe.cancel(event.pointerId));
    };
    const onClickCapture = (event: MouseEvent) => {
      if (swallowClickUntil === 0) return;
      const now = performance.now();
      const shouldSwallow = now <= swallowClickUntil;
      swallowClickUntil = 0;
      if (!shouldSwallow) return;
      event.stopPropagation();
      event.preventDefault();
    };

    swipeHostNode.addEventListener("touchstart", onTouchStart, { passive: true });
    swipeHostNode.addEventListener("touchmove", onTouchMove, { passive: true });
    const edgeStrip = edgeStripRef.current;
    edgeStrip?.addEventListener("touchmove", onEdgeTouchMove, { passive: false });
    swipeHostNode.addEventListener("touchend", onTouchEnd, { passive: true });
    swipeHostNode.addEventListener("touchcancel", onTouchCancel, { passive: true });
    swipeHostNode.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    swipeHostNode.addEventListener("click", onClickCapture, true);
    window.addEventListener("resize", measureWidth);

    return () => {
      swipe.reset();
      swipeSettleRef.current?.stop();
      swipeSettleRef.current = null;
      swipeHostNode.removeEventListener("touchstart", onTouchStart);
      swipeHostNode.removeEventListener("touchmove", onTouchMove);
      edgeStrip?.removeEventListener("touchmove", onEdgeTouchMove);
      swipeHostNode.removeEventListener("touchend", onTouchEnd);
      swipeHostNode.removeEventListener("touchcancel", onTouchCancel);
      swipeHostNode.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      swipeHostNode.removeEventListener("click", onClickCapture, true);
      window.removeEventListener("resize", measureWidth);
      resetPhoneLayers();
    };
  }, [holdStackDragging, paintSwipeBackFrame, releaseStackDragging, resetPhoneLayers, settingsSwipeBridge, swipeBackCtrl, swipeBackEnabled, swipeHostNode, useNativeSettingsBar]);

  const narrowModalRef = useCallback((node: HTMLDivElement | null) => {
    modalRef.current = node;
    setSwipeHostNode(node);
  }, []);
  /** Open a pane — a home's entry, a tab, a row of 高级. Guarded like any other navigation. */
  const requestPane = (target: { section: SettingsSection; view?: SettingsView }) => {
    if (
      !subPageRoute
      && target.section === activeSection
      && (target.view ?? defaultViewOf(target.section)) === (activeView ?? defaultViewOf(target.section))
    ) return;
    guarded(() => {
      prepareFrameTransition();
      setActiveSection(target.section);
      setActiveView(target.view);
      setSubPageRoute(null);
      setSubPageEntry(null);
      setListHome(null);
    });
  };
  /** Pop back to the root list — the same guard the close button goes through. */
  const requestRoot = useCallback(() => {
    guarded(() => {
      prepareFrameTransition();
      setActiveSection(null);
      setActiveView(undefined);
      setSubPageRoute(null);
      setSubPageEntry(null);
      setListHome(null);
    });
  }, [guarded, prepareFrameTransition]);

  /** Phone: a home's list of panes (阅读, 学习, AI). 高级's list is its own section, as on the desktop. */
  const requestList = useCallback((home: SettingsHomeId) => {
    guarded(() => {
      prepareFrameTransition();
      if (home === "advanced") {
        setActiveSection("advanced");
      } else {
        setActiveSection(null);
        setListHome(home);
      }
      setActiveView(undefined);
      setSubPageRoute(null);
      setSubPageEntry(null);
    });
  }, [guarded, prepareFrameTransition]);

  /** Back to 高级's list from one of its panes. */
  const requestAdvanced = useCallback(() => {
    guarded(() => {
      prepareFrameTransition();
      setActiveSection("advanced");
      setActiveView(undefined);
      setSubPageRoute(null);
      setSubPageEntry(null);
    });
  }, [guarded, prepareFrameTransition]);

  // Toast state (`null` resolves to `t("settings.saved")` at render time so
  // switching interface language immediately shows the toast in the new locale).
  const [showToast, setShowToast] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showSavedToast = useCallback((msg?: string) => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
    setToastMessage(msg ?? null);
    setShowToast(true);
    toastTimeout.current = setTimeout(() => setShowToast(false), 1500);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    setSubPageEntry(null);
    setLeavingFrame(null);
    exitingToDrawerRef.current = false;
  }, [open, initialSection, initialView, initialListHome]);

  useEffect(() => {
    if (!open || activeSection !== "tools") setToolsPreview(null);
  }, [activeSection, open]);

  useEffect(() => {
    if (!open || activeSection !== "reading") setPassiveVocabPreview(null);
  }, [activeSection, open]);

  useEffect(() => {
    const query = window.matchMedia(XL_PREVIEW_QUERY);
    const handleChange = (event: MediaQueryListEvent) => setIsXlViewport(event.matches);
    setIsXlViewport(query.matches);
    query.addEventListener("change", handleChange);
    return () => query.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    fromDrawerRef.current = fromDrawer;
  }, [fromDrawer]);

  useEffect(() => {
    previewDismissRef.current = escapePreviewDismiss;
    overlayPreviewRef.current = overlayPreviewOpen;
  }, [escapePreviewDismiss, overlayPreviewOpen]);

  useEffect(() => {
    // A pane opened from 高级's list steps back to that list first, on either
    // layout. On a phone every home with several panes works the same way
    // (page › its home's list › 设置); a one-pane home and a list go to 设置.
    const home = activeSection !== null && activeSection !== "advanced" ? homeOf(activeSection, activeView) : null;
    if (!isNarrow) {
      levelBackRef.current = home?.layout === "list" ? requestAdvanced : null;
      return;
    }
    const available = home ? availableHomes(isPaneAvailable).find((candidate) => candidate.id === home.id) : undefined;
    levelBackRef.current = available && hasPaneList(available)
      ? () => requestList(available.id)
      : fromDrawer
        ? null
        : activeSection !== null || listHome !== null ? requestRoot : null;
  }, [isNarrow, fromDrawer, activeSection, activeView, listHome, requestRoot, requestAdvanced, requestList]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const modal = modalRef.current;
    window.requestAnimationFrame(() => {
      if (!focusDisplayNamePendingRef.current) focusFirstElement(modal);
    });
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Layered, outermost first: an overlay preview, then a settings
        // sub-page, then a pushed section on the narrow layout, then the
        // modal itself. Every step past the first goes through the
        // unsaved-changes guard, which is why none of them call setState here.
        stepBack();
        return;
      }
      if (e.key !== "Tab" || !modal) return;
      // An overlay preview is a layer on top of the modal, so the ring narrows
      // to it while it is up.
      trapTabKey(e, overlayPreviewRef.current ? previewRef.current : modal, { parkWhenEmpty: true });
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      previousFocusRef.current?.focus({ preventScroll: true });
      previousFocusRef.current = null;
    };
  }, [open, stepBack]);

  useEffect(() => {
    if (!overlayPreviewOpen) return;
    previewPreviousFocusRef.current = document.activeElement as HTMLElement | null;
    const animationFrame = window.requestAnimationFrame(() => previewCloseRef.current?.focus({ preventScroll: true }));
    return () => {
      window.cancelAnimationFrame(animationFrame);
      const previousFocus = previewPreviousFocusRef.current;
      previewPreviousFocusRef.current = null;
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, [overlayPreviewOpen]);

  // AI save state (must be before early return)

  // The two root-list values that are not in `settings`: whether a model is
  // set up, and whether iCloud sync is on. Asked each time the list shows, so
  // coming back from 对话模型 after adding one shows it at once.
  const atNarrowRoot = open && isNarrow && activeSection === null;
  const [modelsReady, setModelsReady] = useState<boolean | null>(null);
  const [syncOn, setSyncOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!atNarrowRoot) return;
    let live = true;
    invoke<{ enabled: boolean }[]>("ai_list_profiles")
      .then((profiles) => { if (live) setModelsReady(profiles.some((profile) => profile.enabled)); })
      .catch(() => {});
    if (platform.syncMethod !== "none") {
      invoke<{ sync_enabled: boolean }>("sync_status")
        .then((status) => { if (live) setSyncOn(status.sync_enabled); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [atNarrowRoot]);

  // Switching section: the new pane rises (or drops) 10px into place, by
  // whether its entry sits below or above the last one in the sidebar.
  const paneIndex = availableHomes(isPaneAvailable).findIndex((home) => home.id === (activeSection ? homeOf(activeSection, activeView).id : "general"));
  const lastPaneIndex = useRef(paneIndex);
  useLayoutEffect(() => {
    const previous = lastPaneIndex.current;
    lastPaneIndex.current = paneIndex;
    const pane = paneRef.current;
    if (!pane || previous === paneIndex || previous < 0 || paneIndex < 0 || prefersReducedMotion()) return;
    const offset = paneIndex > previous ? 10 : -10;
    pane.animate(
      [{ opacity: 0, transform: `translateY(${offset}px)` }, { opacity: 1, transform: "none" }],
      { duration: 240, easing: motionEasing("spring-smooth") },
    );
  }, [paneIndex]);

  // When opened from the drawer's top reader chip, focus and select Display Name
  // once GeneralSettings has painted its loaded value.
  useLayoutEffect(() => {
    if (open && focusDisplayNameNonce > 0 && focusDisplayNameNonce !== lastFocusNonceRef.current) {
      lastFocusNonceRef.current = focusDisplayNameNonce;
      focusDisplayNamePendingRef.current = true;
    }
  }, [open, focusDisplayNameNonce]);

  useEffect(() => {
    if (!open || activeSection !== "general" || loading || !focusDisplayNamePendingRef.current) return;
    const frame = window.requestAnimationFrame(() => {
      const input = modalRef.current?.querySelector<HTMLInputElement>(
        "input:not([type='hidden']):not([type='checkbox']):not([type='radio'])",
      );
      if (!input) return;
      focusDisplayNamePendingRef.current = false;
      const scroller = scrollerRef.current;
      if (scroller) {
        const scrollerRect = scroller.getBoundingClientRect();
        const inputRect = input.getBoundingClientRect();
        const targetTop =
          scroller.scrollTop + (inputRect.top - scrollerRect.top) - (scrollerRect.height - inputRect.height) / 2;
        scroller.scrollTo({
          top: Math.max(0, targetTop),
          behavior: prefersReducedMotion() ? "auto" : "smooth",
        });
      } else {
        input.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
      input.focus({ preventScroll: true });
      input.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, activeSection, loading, focusDisplayNameNonce]);

  // The phone's stack: which level is on screen, named so that the history
  // can tell a step forward from a step back (settings-stack.ts).
  const narrowLevel = narrowLevelOf(activeSection, activeView, listHome, subPageRoute, subPage);
  const narrowKey = narrowLevel.key;
  const narrowAncestors = narrowLevel.ancestors;
  const isDeepSubPage = isDeepNarrowSettingsLevel(narrowAncestors);
  const activeFrame = frameSpecOf(activeSection, activeView, listHome, subPageRoute);
  const parentLevelKey = narrowAncestors.length > 0 ? narrowAncestors[narrowAncestors.length - 1] : null;
  const standbyFrame = standbyFrameOf(activeFrame, parentLevelKey, fromDrawer);
  const secondaryFrame =
    leavingFrame && leavingFrame.key !== activeFrame.key ? leavingFrame : standbyFrame;

  const activeFrameKeyRef = useRef(activeFrame.key);
  const activeFrameSubPage = activeFrame.kind === "pane" ? activeFrame.subPageRoute : null;
  const activeStackApi = useMemo<SettingsStackApi>(() => {
    const ownedKey = activeFrame.key;
    return {
      isActive: true,
      subPageRoute: activeFrameSubPage,
      navigateSubPage,
      replaceSubPage,
      setSubPage: (entry) => {
        if (activeFrameKeyRef.current !== ownedKey) return;
        setSubPageEntry(entry);
      },
    };
  }, [activeFrame.key, activeFrameSubPage, navigateSubPage, replaceSubPage]);

  const secondaryFrameSubPage = secondaryFrame?.kind === "pane" ? secondaryFrame.subPageRoute : null;
  const secondaryStackApi = createInactiveStackApi(secondaryFrameSubPage);

  // Derive localized titles before the presence early-return so the native
  // Settings nav bar stays in sync on open, close, and every stack transition.
  const homes = availableHomes(isPaneAvailable);
  const isMobileTouchBindingsPane = (pane: SettingsPane): boolean =>
    isMobileShell && pane.section === "tools" && pane.view === "bindings";
  const paneLabel = (pane: SettingsPane): string => {
    if (isMobileTouchBindingsPane(pane)) {
      return i18n.language.toLowerCase().startsWith("zh") ? "触控与手势" : "Touch & gestures";
    }
    return t(pane.labelKey);
  };
  const titleOfFrameSpec = (spec: StackFrameSpec): string => {
    if (spec.kind === "root") return t("settings.title");
    if (spec.kind === "list") {
      const listOf = homes.find((home) => home.id === spec.homeId) ?? null;
      return listOf ? t(listOf.labelKey) : t("settings.title");
    }
    if (spec.subPageRoute) {
      switch (spec.subPageRoute.kind) {
        case "passiveVocab":
          return t("settings.passiveVocab.title");
        case "speechCustom":
          return t("settings.speech.custom.section");
        case "aiService":
          return spec.subPageRoute.title ?? titleByKey[spec.key] ?? t("settings.services.views.models");
        case "aiModel":
          return spec.subPageRoute.title ?? titleByKey[spec.key] ?? t("settings.ai.modelNotSet");
        case "aiConnect":
          return titleByKey[spec.key] ?? t("settings.models.addService");
      }
    }
    const paneHome = homes.find((home) => home.id === homeOf(spec.section, spec.view).id) ?? null;
    const framePane = paneOf(spec.section, spec.view);
    return paneHome
      ? hasPaneList(paneHome) && framePane ? paneLabel(framePane) : t(paneHome.labelKey)
      : t("settings.title");
  };

  const activeFrameTitle = subPage ? subPage.title : titleOfFrameSpec(activeFrame);
  const previousFrameTitle: string | null = (() => {
    if (!parentLevelKey) return null;
    if (standbyFrame) return titleOfFrameSpec(standbyFrame);
    const cached = titleByKey[parentLevelKey];
    if (cached) return cached;
    if (parentLevelKey === "root") return t("settings.title");
    if (parentLevelKey.startsWith("list:")) {
      const home = homes.find((candidate) => candidate.id === parentLevelKey.slice(5));
      return home ? t(home.labelKey) : t("settings.title");
    }
    return null;
  })();

  useLayoutEffect(() => {
    activeFrameKeyRef.current = activeFrame.key;
    narrowKeyRef.current = narrowKey;
    activeFrameRef.current = activeFrame;
    leavingFrameRef.current = leavingFrame;
  });
  useLayoutEffect(() => {
    if (!open || !isNarrow || !activeFrameTitle) return;
    setTitleByKey((current) => (
      current[narrowKey] === activeFrameTitle
        ? current
        : { ...current, [narrowKey]: activeFrameTitle }
    ));
  }, [activeFrameTitle, isNarrow, narrowKey, open]);
  useLayoutEffect(() => {
    const atDrawerChild = open && isNarrow && fromDrawer && narrowAncestors.length === 1 && !subPage && !subPageRoute;
    isAtDrawerChildRef.current = atDrawerChild;
    if (!atDrawerChild) drawerSwipeActiveRef.current = false;
  }, [open, isNarrow, fromDrawer, narrowAncestors.length, subPage, subPageRoute]);

  // N8: Keep the native iOS Settings Liquid Glass top bar synced across all
  // stack levels and handle native Back / Close-to-Home button taps.
  const narrowAncestorCount = narrowAncestors.length;
  const hasActiveSubPage = Boolean(subPage || subPageRoute);
  useLayoutEffect(() => {
    if (!useNativeSettingsBar) return;
    const payload = deriveSettingsNavBarPayload({
      open,
      isNarrow,
      fromDrawer,
      currentTitle: activeFrameTitle,
      previousTitle: previousFrameTitle,
      ancestorCount: narrowAncestorCount,
      hasSubPage: hasActiveSubPage,
    });
    void syncSettingsNavBar(payload);
    if (!payload.visible) {
      // Keep a drawer-backed bar at progress=1 (opacity 0) while the async
      // hide IPC lands so `cancel(0)` never flashes the bar back to opacity 1.
      settingsSwipeBridge.cancel(effectiveFromDrawer ? 1 : 0);
    }
  }, [
    activeFrameTitle,
    effectiveFromDrawer,
    fromDrawer,
    hasActiveSubPage,
    isNarrow,
    narrowAncestorCount,
    open,
    previousFrameTitle,
    settingsSwipeBridge,
    useNativeSettingsBar,
  ]);

  const atNarrowRootRef = useRef(false);
  const requestCloseRef = useRef(requestClose);
  const requestCloseToHomeRef = useRef(requestCloseToHome);
  useLayoutEffect(() => {
    atNarrowRootRef.current = activeSection === null && listHome === null && !subPageRoute && !subPage;
    requestCloseRef.current = requestClose;
    requestCloseToHomeRef.current = requestCloseToHome;
  });
  useEffect(() => {
    if (!useNativeSettingsBar || !open || !isNarrow) return;
    return subscribeNativeSettingsNavAction((event) => {
      if (event.action === "closeToHome") {
        requestCloseToHomeRef.current();
      } else if (atNarrowRootRef.current) {
        requestCloseRef.current();
      } else {
        stepBackRef.current();
      }
    });
  }, [isNarrow, open, useNativeSettingsBar]);

  // If a swipe-back was blocked by `UnsavedFormsContext`, restore parked layers
  // and snap the native bar cleanly back to the current screen's title.
  useEffect(() => {
    if (formGuard) {
      resetPhoneLayers();
    }
    if (useNativeSettingsBar && formGuard) {
      settingsSwipeBridge.cancel(0);
    }
  }, [formGuard, resetPhoneLayers, settingsSwipeBridge, useNativeSettingsBar]);

  useLayoutEffect(() => {
    if (!open || !isNarrow || !fromDrawer) return;
    const screen = screenRef.current;
    cancelPhoneSprings();
    if (!screen) {
      getSettingsDrawer()?.setRelay({ mode: "pushed", animate: false });
      return;
    }
    if (typeof screen.getAnimations === "function") {
      for (const animation of screen.getAnimations()) animation.cancel();
    }
    screen.style.visibility = "";
    screen.style.borderTopLeftRadius = "";
    screen.style.borderBottomLeftRadius = "";
    if (prefersReducedMotion()) {
      getSettingsDrawer()?.setRelay({ mode: "pushed", animate: false });
      if (typeof screen.animate === "function") {
        screen.animate([{ opacity: 0 }, { opacity: 1 }], {
          duration: motionDuration("instant"),
          easing: "linear",
          fill: "backwards",
        });
      }
      return;
    }
    // One compositor spring drives BOTH the incoming sub-page and PhoneDrawer's
    // background relay on the same timing.
    holdStackDragging();
    const travel = screen.offsetWidth || window.innerWidth || 393;
    swipeTravelRef.current = travel;
    screen.style.transition = "none";
    screen.style.willChange = "transform";
    screen.style.boxShadow = "var(--shadow-context)";
    const drawer = getSettingsDrawer();
    drawer?.setRelay({ mode: "dragging", fraction: 1 });
    if (useNativeSettingsBar) {
      settingsSwipeBridge.settle(1, 0, 0, false);
    }
    const settle = runCompositorSpring({
      tracks: [screenSlideTrack(screen, travel), ...(drawer?.relayTracks() ?? [])],
      from: 1,
      to: 0,
      onFinish: () => {
        stackSettleRef.current = null;
        screen.style.transform = "";
        screen.style.willChange = "";
        screen.style.boxShadow = "";
        screen.style.transition = "";
        getSettingsDrawer()?.setRelay({ mode: "pushed", animate: false });
        releaseStackDragging();
      },
    });
    stackSettleRef.current = settle.running() ? settle : null;
    return () => {
      if (stackSettleRef.current === settle) {
        settle.stop();
        stackSettleRef.current = null;
      }
      releaseStackDragging();
    };
  }, [cancelPhoneSprings, holdStackDragging, open, isNarrow, fromDrawer, initialSection, initialView, initialListHome, releaseStackDragging, settingsSwipeBridge, useNativeSettingsBar]);
  useLayoutEffect(() => {
    if (!open || !isNarrow) {
      openedWithRef.current = null;
      pendingTapRef.current = null;
      scrollTopMapRef.current.clear();
      setTitleByKey((current) => (Object.keys(current).length === 0 ? current : {}));
      if (leavingFrameRef.current) setLeavingFrame(null);
      return;
    }
    const now = performance.now();
    const pendingTap = pendingTapRef.current;
    pendingTapRef.current = null;
    const swiped = swipedBackRef.current;
    swipedBackRef.current = false;
    const freshTap = pendingTap !== null && now - pendingTap.at < 1500;
    // A new way in (opening, or a link while open): the stack starts again
    // from where it lands.
    const way = `${initialSection ?? ""}|${initialView ?? ""}|${initialListHome ?? ""}`;
    if (openedWithRef.current !== way) {
      openedWithRef.current = way;
      historyRef.current = [];
      scrollTopMapRef.current.clear();
      if (leavingFrameRef.current) setLeavingFrame(null);
    }
    const before = historyRef.current;
    const prevKey = before.length > 0 ? before[before.length - 1].key : null;
    const { history, direction } = nextHistory(before, narrowKey, narrowAncestors, freshTap || swiped);
    historyRef.current = history;
    // A page pushed starts at its top; a page come back to is where it was left.
    const top = history[history.length - 1];
    const cameBack = before.some((entry) => entry.key === top.key);
    const scroller = scrollerRef.current;
    if (scroller) {
      const targetTop = cameBack ? scrollTopMapRef.current.get(top.key) ?? 0 : 0;
      scroller.scrollTop = targetTop;
      scrollTopMapRef.current.set(top.key, targetTop);
    }
    const screen = screenRef.current;
    const secondary = secondaryFrameRef.current;
    const scrim = underlayScrimRef.current;
    // Moving a keyed frame in the DOM (pop/push reorder) resets its scrollTop; restore it before paint.
    if (secondary && prevKey) {
      const secScroller = secondaryScrollerRef.current;
      if (secScroller) secScroller.scrollTop = scrollTopMapRef.current.get(prevKey) ?? 0;
    }
    if (direction && !swiped && screen && !prefersReducedMotion() && freshTap && secondary) {
      const isPush = direction === "push";
      cancelPhoneSprings();
      holdStackDragging();
      const travel = screen.offsetWidth || window.innerWidth || 393;
      swipeTravelRef.current = travel;
      const settle = runStackLayerSpring({
        screen,
        old: secondary,
        host: secondary,
        scrim,
        travel,
        isPush,
        onFinish: () => {
          stackSettleRef.current = null;
          resetPhoneLayers();
          setLeavingFrame(null);
        },
      });
      stackSettleRef.current = settle.running() ? settle : null;
      return;
    }
    if (swiped) {
      resetPhoneLayers();
    }
    if (leavingFrameRef.current) setLeavingFrame(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the level; the ancestors follow from it
  }, [narrowKey, open, isNarrow, initialSection, initialView, initialListHome]);

  const presence = usePresence(open);
  if (!presence.mounted || (!open && drawerCloseInstant)) return null;

  // Above `md:` there is always a pane; the root list is the narrow layout's
  // alone, so the desktop dialog keeps opening on 通用 with nothing asked for.
  const desktopSection: SettingsSection = activeSection ?? "general";
  const currentSection = isNarrow ? activeSection : desktopSection;
  const currentHome: SettingsHome | null = currentSection
    ? homes.find((home) => home.id === homeOf(currentSection, activeView).id) ?? null
    : null;
  const currentPane = currentSection ? paneOf(currentSection, activeView) : undefined;
  /** Inside 高级, on one of its rows (not the list itself). */
  const inListPane = currentHome?.layout === "list" && currentSection !== "advanced";

  // A home's panes are tabs, and tabs are a segmented control (S1/S5): tone
  // alone marks the one on screen, the same as every other single choice.
  const paneKey = (pane: SettingsPane) => `${pane.section}:${pane.view ?? ""}`;
  // Desktop only: on a phone each pane is a row of its home's list instead.
  const paneTabs = !isNarrow && currentHome?.layout === "tabs" && currentHome.panes.length > 1 ? (
    <Segmented
      label={t(currentHome.labelKey)}
      className="mb-4"
      value={currentPane ? paneKey(currentPane) : ""}
      onChange={(key) => {
        const pane = currentHome.panes.find((candidate) => paneKey(candidate) === key);
        if (pane) requestPane(pane);
      }}
      options={currentHome.panes.map((pane) => ({ value: paneKey(pane), label: t(pane.labelKey) }))}
    />
  ) : null;

  const paneSubtitle = (pane: SettingsPane): string | null => {
    if (isMobileTouchBindingsPane(pane)) {
      return t("settings.advanced.touchGesturesSubtitle");
    }
    return pane.subtitleKey ? t(pane.subtitleKey) : null;
  };

  /**
   * A home's panes as a list, one row each: a name, the line under it, and a
   * chevron. 高级's page on both layouts; on a phone also 阅读, 学习 and AI,
   * whose panes are tabs on the desktop.
   */
  const paneList = (home: SettingsHome, interactive = true): ReactNode => (
    // A group block like every other pane's rows (S4), not a white outlined card.
    <Block className={isNarrow ? "mb-4 px-1 touch:mb-6" : "mt-3 px-1"}>
      {home.panes.map((pane) => {
        const Icon = isMobileTouchBindingsPane(pane) ? Hand : pane.icon;
        const subtitle = paneSubtitle(pane);
        return (
          <button
            key={`${pane.section}:${pane.view ?? ""}`}
            type="button"
            onClick={interactive ? () => requestPane(pane) : undefined}
            data-settings-pane={interactive ? `${pane.section}:${pane.view ?? ""}` : undefined}
            data-haptic="light"
            data-press="none"
            className="flex w-full cursor-pointer items-center gap-3 border-b border-border-light px-3 py-2.5 text-left last:border-b-0 hover:bg-bg-input active:bg-bg-input touch:py-3"
          >
            <Icon className="size-4 shrink-0 text-text-muted touch:size-[18px]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-callout font-medium text-text-primary touch:text-subhead">{paneLabel(pane)}</span>
              {subtitle && (
                <span className="block truncate text-caption text-text-muted touch:text-body">{subtitle}</span>
              )}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-text-muted/55 touch:size-4" />
          </button>
        );
      })}
    </Block>
  );
  const advancedHome = homes.find((home) => home.id === "advanced");
  const advancedList = advancedHome ? paneList(advancedHome) : null;

  const settingsProps = { settings, loading, refresh, save, saveBulk, showSavedToast };

  /**
   * Wrapped per section rather than once around the modal: the sidebar, the
   * close button and the whole app behind them stay usable when one panel
   * dies, and the section id as the reset key means picking another section
   * clears the failure without the user pressing anything.
   */
  const renderContent = (section: SettingsSection, view: SettingsView | undefined, isActive: boolean): ReactNode => (
    <ErrorBoundary
      scope="region"
      resetKey={section}
      onDismiss={requestClose}
      dismissLabel={t("errorBoundary.closeSettings")}
    >
      <UnsavedFormsContext.Provider value={isActive ? unsavedFormsRef : inactiveUnsavedFormsRef}>
        {renderSection(section, view, isActive)}
      </UnsavedFormsContext.Provider>
    </ErrorBoundary>
  );

  const finishFormGuard = (action: () => void) => {
    setFormGuard(null);
    action();
  };
  const formGuardDialog = (
    <Presence>{formGuard && (
      <ConfirmDialog
        title={t("settings.unsaved.title", { name: formGuard.form.name })}
        description={t("settings.unsaved.description")}
        primaryLabel={formGuard.form.saveLabel ?? t("common.save")}
        primaryDisabled={!formGuard.form.canSave}
        onPrimary={() => {
          void Promise.resolve(formGuard.form.save()).then((saved) => {
            if (saved) finishFormGuard(formGuard.action);
            else setFormGuard(null);
          });
        }}
        secondaryLabel={t("settings.unsaved.discard")}
        onSecondary={() => {
          formGuard.form.discard();
          finishFormGuard(formGuard.action);
        }}
        tertiaryLabel={t("settings.unsaved.keepEditing")}
        onTertiary={() => setFormGuard(null)}
      />
    )}</Presence>
  );

  const renderSection = (section: SettingsSection, view: SettingsView | undefined, isActive: boolean): ReactNode => {
    // Until the stored settings are read, a row could only show a default as if
    // it were the reader's choice, and −/+ would step from it and save.
    if (!loaded && section !== "advanced" && section !== "feedback" && section !== "about") {
      return failed ? <SettingsLoadFailed busy={loading} onRetry={() => void refresh()} /> : null;
    }
    switch (section) {
      case "general": return <GeneralSettings {...settingsProps} />;
      // 用户画像, a tab of AI. Renders the same full-page component it always
      // has (docs/impls/archive/home-ia-consolidation.md step 2), header included.
      case "personal": return <ProfileContent embedded />;
      case "reading": return (
        <ReadingSettings
          {...settingsProps}
          initialView={view}
          onConfigureAi={isActive ? () => requestPane({ section: "services", view: "models" }) : undefined}
          onPassiveVocabPreviewChange={isActive ? setPassiveVocabPreview : undefined}
          onSubPageChange={isActive ? setSubPageBack : undefined}
        />
      );
      case "learning": return <LearningSettings {...settingsProps} />;
      case "services": return (
        <ServicesSettings
          {...settingsProps}
          initialView={view}
          onSubPageChange={isActive ? setSubPageBack : undefined}
        />
      );
      case "autoAnalysis": return <AutoAnalysisSettings />;
      case "tools": return (
        <ToolsSettings
          {...settingsProps}
          view={(view ?? defaultViewOf("tools")) as ToolsView}
          onPreviewChange={isActive ? setToolsPreview : undefined}
          onNavigationGuardChange={isActive ? setToolsNavigationGuard : undefined}
        />
      );
      case "library": return <LibrarySettings {...settingsProps} />;
      case "mcp": return <McpSettings {...settingsProps} />;
      case "feedback": return <FeedbackSettings />;
      case "about": return <AboutSettings />;
      case "advanced": return advancedHome ? paneList(advancedHome, isActive) : advancedList;
    }
  };


  if (isNarrow) {
    const rootGroups = SETTINGS_HOME_GROUPS
      .map((ids) => homes.filter((home) => ids.includes(home.id)))
      .filter((group) => group.length > 0);
    // Only the summaries already sitting in `settings` — the asynchronous ones
    // (last sync, source count, provider status) arrive with their own stages.
    const rowValue = (home: SettingsHome): string | undefined => {
      if (home.id === "general") {
        const language = settings.language || i18n.language;
        return LANGUAGE_OPTIONS.find((option) => option.value === language)?.label;
      }
      if (home.id === "learning") return settings.cefr_level || undefined;
      if (home.id === "ai" && modelsReady !== null) {
        return t(modelsReady ? "settings.rootValue.modelsConnected" : "settings.rootValue.modelsNone");
      }
      if (home.id === "library" && syncOn !== null) {
        return t(syncOn ? "settings.rootValue.syncOn" : "settings.rootValue.syncOff");
      }
      return undefined;
    };

    const homeRow = (home: SettingsHome, interactive: boolean) => {
      // The skeleton is the finished layout with the words
      // taken out, so nothing moves when SQLite answers.
      if (loading) {
        return (
          <div key={home.id} className={ROOT_ROW_CLASS} aria-hidden="true">
            <span
              className="h-3 rounded-md bg-bg-input"
              style={{ width: home.skeletonWidth }}
            />
          </div>
        );
      }
      const Icon = home.icon;
      const value = rowValue(home);
      return (
        <button
          key={home.id}
          type="button"
          onClick={interactive ? () => (hasPaneList(home) ? requestList(home.id) : requestPane(homeEntry(home))) : undefined}
          data-haptic="light"
          data-press="none"
          data-settings-home={interactive ? home.id : undefined}
          className={`${ROOT_ROW_CLASS} cursor-pointer hover:bg-bg-input active:bg-bg-input`}
        >
          {/* Exception to the shape scale: a coloured icon tile, cornered like
              the app-icon squares in System Settings, not like a control. */}
          <span
            aria-hidden="true"
            className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-white touch:size-[30px] touch:rounded-[8px]"
            style={{ backgroundColor: home.tile }}
          >
            <Icon className="size-3.5 touch:size-[18px]" strokeWidth={2.1} />
          </span>
          <span className="truncate">{t(home.labelKey)}</span>
          <span className="ml-auto max-w-[150px] truncate pl-2 text-body font-normal text-text-muted touch:text-callout">
            {value}
          </span>
          <ChevronRight className="size-3.5 shrink-0 text-text-muted/55 touch:size-4" />
        </button>
      );
    };

    const renderPhoneFrame = (spec: StackFrameSpec, isActive: boolean): ReactNode => {
      const listOf: SettingsHome | null = spec.kind === "list"
        ? homes.find((home) => home.id === spec.homeId) ?? null
        : null;
      const atRoot = spec.kind === "root";
      const paneHome = spec.kind === "pane"
        ? homes.find((home) => home.id === homeOf(spec.section, spec.view).id) ?? null
        : null;
      const frameTitle = isActive ? activeFrameTitle : titleOfFrameSpec(spec);
      const frameDeep = isActive
        ? isDeepSubPage
        : Boolean(
            spec.kind === "pane"
            && (spec.subPageRoute !== null || (paneHome && hasPaneList(paneHome))),
          );

      return (
        <div
          key={spec.key}
          ref={isActive ? screenRef : secondaryFrameRef}
          aria-hidden={isActive ? undefined : true}
          inert={isActive ? undefined : true}
          className={
            isActive
              ? "phone-drawer-settings-screen relative z-10 flex min-h-0 flex-1 touch-pan-y flex-col bg-bg-page"
              : "phone-drawer-settings-underlay pointer-events-none invisible absolute inset-0 z-0 flex flex-col overflow-hidden bg-bg-page pl-safe-left pr-safe-right data-[place=under]:visible data-[place=over]:visible data-[place=over]:z-20"
          }
        >
          <SettingsStackContext.Provider value={isActive ? activeStackApi : secondaryStackApi}>
            {/* Web nav bar: hidden on iOS where N8 renders the fixed native Liquid Glass top bar. */}
            {!useNativeSettingsBar && (
              <div className={`relative z-10 shrink-0 ${platform.hasTitleBarInset ? "pt-titlebar" : "pt-safe-top"}`}>
                <div className="flex items-center gap-2 px-3 pb-2.5 pt-1">
                  <button
                    type="button"
                    data-haptic="select"
                    onClick={isActive ? (atRoot ? requestClose : stepBack) : undefined}
                    aria-label={atRoot ? t("common.close") : t("common.back")}
                    title={atRoot ? t("common.close") : t("common.back")}
                    data-settings-back={isActive ? "" : undefined}
                    className={`${NAV_BUTTON_CLASS} ${atRoot ? "hidden touch:flex" : "flex"}`}
                  >
                    <ChevronLeft className="size-4 touch:size-[22px]" />
                  </button>
                  <h2 className="min-w-0 flex-1 truncate pl-1 text-title font-semibold tracking-[-0.3px] text-text-primary touch:text-headline">
                    {frameTitle}
                  </h2>
                  <button
                    type="button"
                    data-haptic="select"
                    onClick={isActive ? requestCloseToHome : undefined}
                    aria-label={t("common.close")}
                    title={t("common.close")}
                    data-settings-close-home={isActive && frameDeep ? "" : undefined}
                    className={`${NAV_BUTTON_CLASS} flex ${frameDeep ? "" : "touch:hidden"}`}
                  >
                    <X className="size-4 touch:size-5" />
                  </button>
                </div>
              </div>
            )}

            {/* `touch-pan-y` (here and on the screen) leaves sideways drags to
                the edge swipe: left to the browser, a drag that starts with a
                little vertical wobble is taken as a pan and the swipe is
                cancelled under the finger (the book page does the same). */}
            {/* `overflow-x-hidden` is not decoration: a scroller that only asks
                for vertical scrolling still computes `overflow-x: auto`, so any
                panel that misjudges the shell's padding by a few pixels turns
                the whole settings page into a sideways-scrolling web page. */}
            {/* The inset alone leaves the last row of every page ending exactly
                on the home-indicator strip — legible, but it reads as a page that
                got cut off rather than one that finished. A gutter past the inset
                is what makes "this is the end" visible. */}
            <div
              ref={isActive ? scrollerRef : secondaryScrollerRef}
              {...{ [STACK_SCROLLER_ATTR]: "" }}
              onScroll={
                isActive
                  ? (event) => { scrollTopMapRef.current.set(narrowKey, event.currentTarget.scrollTop); }
                  : undefined
              }
              className={`min-h-0 flex-1 touch-pan-y overflow-y-auto overflow-x-hidden pb-[calc(var(--spacing-safe-bottom)+1.5rem)] ${
                useNativeSettingsBar
                  ? "pt-[max(var(--native-settings-topbar-clearance,0px),calc(var(--spacing-safe-top)+3.25rem))]"
                  : ""
              }`}
            >
              {atRoot ? (
                <div className="px-4 pt-3.5">
                  {rootGroups.map((group) => (
                    <Block key={group[0].id} className="mb-4 touch:mb-6">
                      {group.map((home) => homeRow(home, isActive))}
                    </Block>
                  ))}
                </div>
              ) : listOf ? (
                <div className="px-4 pt-3.5">{paneList(listOf, isActive)}</div>
              ) : spec.kind === "pane" ? (
                <div className="settings-pane px-4">
                  {renderContent(spec.section, spec.view, isActive)}
                </div>
              ) : null}
            </div>
          </SettingsStackContext.Provider>
        </div>
      );
    };

    // Active frame always comes first in DOM order so queries, focus, and E2E
    // selectors hit it first; the standby/leaving live frame follows behind it.
    const phoneFrames: readonly { readonly spec: StackFrameSpec; readonly active: boolean }[] = secondaryFrame
      ? [{ spec: activeFrame, active: true }, { spec: secondaryFrame, active: false }]
      : [{ spec: activeFrame, active: true }];

    return (
      <PresenceLayer presence={presence}>
        <div
          ref={narrowModalRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.title")}
          tabIndex={-1}
          data-exit={drawerCloseInstant ? "none" : undefined}
          className={`settings-scope ${effectiveFromDrawer ? "bg-transparent" : "motion-scrim bg-bg-page"} overflow-clip-safe fixed inset-0 z-(--layer-screen) flex flex-col pl-safe-left pr-safe-right`}
        >
          {/* Live frames: active first, then the standby or leaving frame. */}
          {phoneFrames.map(({ spec, active }) => renderPhoneFrame(spec, active))}

          {/* Static left-edge strip that owns swipe-back: covers only the page's
              left gutter below the nav bar, so it never takes a tap or remounts
              across level changes. */}
          <div
            ref={edgeStripRef}
            aria-hidden="true"
            style={SETTINGS_BACK_EDGE_STRIP_STYLE}
            className="absolute bottom-0 left-0 top-[calc(var(--spacing-safe-top)+3.5rem)] z-10 hidden touch-none touch:block"
          />

          {/* Compositor-only dimming scrim for stack push/pop/swipe-back (zero `filter: brightness`). */}
          <div
            ref={underlayScrimRef}
            aria-hidden="true"
            style={{ opacity: 0 }}
            className="phone-drawer-desk-scrim pointer-events-none absolute inset-0 z-0"
          />

          <Presence>{showToast && <Toast>{toastMessage ?? t("settings.saved")}</Toast>}</Presence>
          {formGuardDialog}
        </div>
      </PresenceLayer>
    );
  }

  return (
    <PresenceLayer presence={presence}>
      <div
        className="motion-scrim fixed inset-0 z-(--layer-screen) flex items-center justify-center bg-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget) requestClose();
        }}
      >
        <div
          ref={modalRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.title")}
          tabIndex={-1}
          className={`settings-scope motion-dialog surface-dialog relative flex bg-bg-page max-h-[min(760px,calc(var(--app-viewport-height,100dvh)-32px))] overflow-hidden ${
            previewOpen
              ? "w-[min(780px,calc(100vw_-_32px))] xl:w-[min(1400px,calc(100vw_-_32px))]"
              : "w-[min(780px,calc(100vw_-_32px))]"
          }`}
          style={{
            height: "min(80dvh, 760px)",
            minHeight: "min(480px, calc(var(--app-viewport-height, 100dvh) - 32px))",
          }}
        >
          <div
            inert={overlayPreviewOpen ? true : undefined}
            aria-hidden={overlayPreviewOpen ? true : undefined}
            className="flex shrink-0 flex-col overflow-hidden sm:flex-row"
            style={{ width: "min(780px, calc(100vw - 32px))" }}
          >
            {/* Sidebar */}
            <div className="max-h-[148px] shrink-0 overflow-y-auto bg-bg-muted sm:m-2 sm:max-h-none sm:w-[224px] sm:rounded-[var(--radius-card)]">
              <p className="text-body font-semibold text-text-primary px-4 pt-4 pb-2">
                {t("settings.title")}
              </p>
              <nav className="relative grid grid-cols-2 gap-0.5 px-2 pb-2 sm:flex sm:flex-col sm:pb-0">
                <SlidingIndicator
                  activeSelector='[aria-current="page"]'
                  watch={currentHome?.id}
                  className="rounded-[var(--radius-item)] bg-accent-bg"
                />
                {homes.map((home) => {
                  const Icon = home.icon;
                  const isActive = currentHome?.id === home.id;
                  // A rule above 高级, as on the desktop since 12-01 (the phone list has three blocks).
                  const startsGroup = SETTINGS_SIDEBAR_BREAKS.includes(home.id);
                  return (
                    <div key={home.id} className="contents">
                      {startsGroup && (
                        <div aria-hidden="true" className="col-span-2 mx-2 my-2 h-px bg-border sm:mx-3" />
                      )}
                      <button
                        onClick={() => requestPane(homeEntry(home))}
                        aria-current={isActive ? "page" : undefined}
                        className={`relative flex h-[44px] w-full cursor-pointer items-center gap-2 rounded-[var(--radius-item)] px-2 text-left transition-colors sm:h-[56px] sm:gap-3 sm:px-3 ${
                          isActive ? "" : "hover:bg-bg-input"
                        }`}
                      >
                        <Icon
                          size={16}
                          className={`shrink-0 ${isActive ? "text-accent-text" : "text-text-muted"}`}
                        />
                        <div className="flex-1 min-w-0">
                          <p className={`text-callout font-medium leading-[20px] tracking-[-0.15px] ${
                            isActive ? "text-accent-text" : "text-text-secondary"
                          }`}>
                            {t(home.labelKey)}
                          </p>
                          <p className={`hidden text-caption font-medium leading-[16px] tracking-[0.06px] truncate sm:block ${
                            isActive ? "text-accent-text/60" : "text-text-muted"
                          }`}>
                            {t(home.subtitleKey)}
                          </p>
                        </div>
                        <ChevronRight
                          size={14}
                          className={`shrink-0 ${isActive ? "text-accent-text" : "text-text-muted/40"}`}
                        />
                      </button>
                    </div>
                  );
                })}
              </nav>
            </div>

            {/* Content */}
            <div className="flex min-w-0 flex-1 flex-col">
              {/* Header actions */}
              <div className="flex items-center justify-end gap-2 pr-3 pt-3">
                <button
                  onClick={requestClose}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="size-7 flex items-center justify-center rounded-full bg-bg-input hover:bg-border cursor-pointer"
                >
                  <X size={16} className="text-text-muted" />
                </button>
              </div>

              {/* Scrollable content */}
              <div
                ref={paneRef}
                className="settings-pane flex-1 overflow-y-scroll px-6 pb-4"
                style={{ scrollbarGutter: "stable" }}
              >
                {/* Pane header — the title and a little room, no rule:
                    the grouped rows below set themselves apart. Suppressed for
                    About, which leads with its centered identity card. A row of
                    高级 is titled with its own name and a way back to the list;
                    a home with tabs carries them under the title. */}
                {desktopSection !== "about" && currentHome && (
                  <div className="flex flex-col gap-1">
                    {inListPane && (
                      <button
                        type="button"
                        onClick={requestAdvanced}
                        className="-ml-1 mb-1 flex w-fit cursor-pointer items-center gap-0.5 rounded-md px-1 py-0.5 text-caption font-medium text-text-muted hover:bg-bg-input hover:text-text-primary"
                      >
                        <ChevronLeft size={14} />
                        {t(currentHome.labelKey)}
                      </button>
                    )}
                    {/* No subtitle: the sidebar already says it (S5). */}
                    <h3 className="text-title font-semibold text-text-primary">
                      {inListPane && currentPane ? t(currentPane.labelKey) : t(currentHome.labelKey)}
                    </h3>
                    <div className={paneTabs ? "mt-2" : "mt-1"} />
                  </div>
                )}
                {paneTabs}

                {renderContent(desktopSection, activeView, true)}
              </div>
            </div>
          </div>

          {previewOpen && (
            <aside
              ref={previewRef}
              role={overlayPreviewOpen ? "dialog" : undefined}
              aria-modal={overlayPreviewOpen ? true : undefined}
              aria-label={toolsPreview ? t("settings.tools.preview") : t("settings.passiveVocab.preview")}
              tabIndex={overlayPreviewOpen ? -1 : undefined}
              className="absolute inset-y-0 left-0 right-0 z-20 flex min-h-0 flex-col overflow-hidden border-l border-border bg-bg-page p-4 shadow-[-12px_0_30px_rgba(60,45,20,0.12)] md:left-auto md:w-[min(680px,calc(100vw_-_260px))] xl:static xl:z-auto xl:min-w-[420px] xl:flex-1 xl:shadow-none"
              style={{ scrollbarGutter: "stable" }}
            >
              <div className="mb-2 flex shrink-0 justify-end">
                <button
                  ref={previewCloseRef}
                  type="button"
                  onClick={() => dismissPreview?.()}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-bg-input"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {toolsPreview ? (
                  <CardPreview
                    kind={toolsPreview.kind}
                    config={toolsPreview.config}
                    explanationLanguage={toolsPreview.explanationLanguage}
                    targetLanguage={toolsPreview.targetLanguage}
                    learnerLevel={toolsPreview.learnerLevel}
                    explanationMode={toolsPreview.explanationMode}
                    showMenu={toolsPreview.showMenu}
                    lastTouched={toolsPreview.lastTouched}
                    testText={toolsPreview.testText}
                    testNonce={toolsPreview.testNonce}
                    customActionTest={toolsPreview.customActionTest}
                  />
                ) : passiveVocabPreview ? (
                  <PassiveVocabPreview style={passiveVocabPreview.style} limit={passiveVocabPreview.limit} />
                ) : null}
              </div>
            </aside>
          )}
        </div>

        {/* Toast */}
        <Presence>{showToast && (
          <Toast>{toastMessage ?? t("settings.saved")}</Toast>
        )}</Presence>
        {formGuardDialog}
      </div>
    </PresenceLayer>
  );
}
