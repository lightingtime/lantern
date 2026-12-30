/**
 * Core JS <-> Swift bridge for `tauri-plugin-lantern-ios` (M2 N1–N9).
 *
 * Dual-channel design:
 * - Control channel: `invoke("plugin:lantern-ios|<cmd>")` & `addPluginListener`
 *   for discrete state transitions (route mode, theme, insets, native bars).
 * - High-frequency 120 Hz gesture channel: direct WebKit script message handler
 *   `window.webkit.messageHandlers.lanternDrawer.postMessage(...)`, bypassing
 *   Rust / Serde / Tauri's IPC queue.
 *
 * Completely inert outside iOS (`platform.hasNativeChrome === false`).
 */

import { addPluginListener, invoke, type PluginListener } from "@tauri-apps/api/core";
import { platform } from "../platform.ts";
import { invalidateSafeInsets } from "../../utils/safe-inset.ts";

export const NATIVE_IOS_PLUGIN_NAME = "lantern-ios";

// ── Frozen N1–N9 Wire Types ──────────────────────────────────────────────

export type ChromeMode = "home" | "details" | "flashcards" | "settings" | "reader";
export type NativeColorScheme = "light" | "dark";
export type NativeSizeClass = "compact" | "regular";
export type NativeGlassTier = "liquidGlass" | "systemMaterial" | "opaque" | string;

export interface ChromeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ChromeBarSnapshot {
  visible: boolean;
  alpha: number;
  height: number;
  frame: ChromeRect;
}

export interface ChromeMetrics {
  safeTop: number;
  safeRight: number;
  safeBottom: number;
  safeLeft: number;
  topBarClearance: number;
  tabBarClearance: number;
  toolbarClearance: number;
  ipadTopBarClearance: number;
  settingsTopBarClearance: number;
  keyboardHeight: number;
  sizeClass: NativeSizeClass;
  liquidGlassActive?: boolean;
  reduceTransparency?: boolean;
  glassTier?: NativeGlassTier;
}

export interface NativeChromeInspection {
  mode: ChromeMode;
  loadCount: number;
  liquidGlassActive: boolean;
  reduceTransparency: boolean;
  glassTier: NativeGlassTier;
  sizeClass: NativeSizeClass;
  pinchEnabled: boolean;
  overlaySuppressedTop: boolean;
  overlaySuppressedBottom: boolean;
  overlaySuppressedTabs: boolean;
  overlayReason?: string | null;
  loadedModules: string[];
  metrics: ChromeMetrics;
  tabBar: ChromeBarSnapshot;
  navBar: ChromeBarSnapshot;
  toolbar: ChromeBarSnapshot;
  settingsNavBar: ChromeBarSnapshot;
  ipadAccessory: ChromeBarSnapshot;
  readerChromeVisible?: boolean;
  readerTopBar?: ChromeBarSnapshot;
  readerBottomBar?: ChromeBarSnapshot;
  readerSheetVisible?: boolean;
  readerZeroGlassEnforced: boolean;
}

export interface SetChromeModePayload {
  mode: ChromeMode;
  animated?: boolean;
}

export interface SetThemePayload {
  scheme: NativeColorScheme;
  accentHex: string;
  surfaceHex: string;
  textPrimaryHex: string;
}

export interface SetOverlaySuppressionPayload {
  suppressedTop: boolean;
  suppressedBottom: boolean;
  suppressedTabs: boolean;
  reason?: string | null;
}

export interface TabBarItemPayload {
  id: string;
  title: string;
  sfSymbol: string;
  badgeDot?: boolean;
  badgeCount?: number | null;
}

export interface SyncTabBarPayload {
  visible: boolean;
  activeId: string;
  items: TabBarItemPayload[];
  searchTitle?: string;
  searchPlaceholder?: string;
  minimizeOnScroll?: boolean;
}

export interface MenuNodePayload {
  id: string;
  title: string;
  subtitle?: string;
  sfSymbol?: string;
  destructive?: boolean;
  checked?: boolean;
  disabled?: boolean;
  inline?: boolean;
  children?: MenuNodePayload[];
}

export interface PresentContextMenuPayload {
  requestId: string;
  anchorRect: ChromeRect;
  coverPath?: string | null;
  title?: string;
  author?: string;
  nodes: MenuNodePayload[];
}

export interface AlertActionPayload {
  id: string;
  title: string;
  style: "default" | "cancel" | "destructive";
}

export interface AlertTextFieldPayload {
  placeholder?: string;
  defaultValue?: string;
  submitActionId?: string;
}

export interface PresentAlertPayload {
  requestId: string;
  title: string;
  message?: string;
  actions: AlertActionPayload[];
  textField?: AlertTextFieldPayload;
}

export interface NavItemPayload {
  id: string;
  title?: string;
  sfSymbol?: string;
  badgeDot?: boolean;
  disabled?: boolean;
  prominent?: boolean;
  menu?: MenuNodePayload[];
  accessibilityLabel?: string;
}

export interface SyncNavBarPayload {
  visible: boolean;
  collapsed: boolean;
  title: string;
  subtitle?: string;
  leading?: NavItemPayload[];
  trailing?: NavItemPayload[];
}

export interface SyncBottomToolbarPayload {
  visible: boolean;
  kind: "prominentCta" | "arrangeBar";
  label: string;
  sfSymbol?: string;
  disabled?: boolean;
}

export interface SearchRowPayload {
  id: string;
  group: string;
  sfSymbol: string;
  title: string;
  matchStart?: number;
  matchLen?: number;
  subtitle?: string;
  isSerif?: boolean;
}

export interface SearchSectionPayload {
  id: string;
  title: string;
  rows: SearchRowPayload[];
}

export interface SyncSearchResultsPayload {
  query: string;
  sections: SearchSectionPayload[];
  emptyText?: string;
  footerText?: string;
}

export interface SyncSettingsNavBarPayload {
  visible: boolean;
  currentTitle: string;
  previousTitle?: string | null;
  showBack: boolean;
  showCloseToHome: boolean;
  previousShowCloseToHome?: boolean;
  isFromDrawerFirstLevel?: boolean;
}

export interface SyncIpadChromePayload {
  visible: boolean;
  syncState: "idle" | "syncing" | "ok" | "failed";
  showSync: boolean;
  avatarInitials: string;
  sortViewMenu?: MenuNodePayload[];
  showImport: boolean;
}

export interface ReaderScrubberTickPayload {
  fraction: number;
  label: string;
}

export interface ReaderChromeActionPayload {
  id: string;
  label: string;
  sfSymbol: string;
  active?: boolean;
  disabled?: boolean;
}

export interface ReaderPdfZoomPayload {
  label: string;
  isFit?: boolean;
}

export interface SyncReaderChromePayload {
  visible: boolean;
  animated?: boolean;
  bookTitle: string;
  locationLabel: string;
  backLabel: string;
  aiLabel: string;
  aiActive: boolean;
  supportsScrubber: boolean;
  progress: number;
  readoutText: string;
  readoutInteractive: boolean;
  readoutAccessibilityLabel: string;
  scrubberTicks: ReaderScrubberTickPayload[];
  pdfZoom?: ReaderPdfZoomPayload | null;
  actions: ReaderChromeActionPayload[];
}

export interface ReaderTocItemPayload {
  title: string;
  page: number;
  depth: number;
  disabled?: boolean;
  hasChildren?: boolean;
  expanded?: boolean;
}

export interface SyncReaderTocSheetPayload {
  open: boolean;
  title: string;
  countLabel: string;
  bookTitle: string;
  chapterTitle: string;
  progressText: string;
  progressFraction: number;
  currentPage: number;
  items: ReaderTocItemPayload[];
  closeLabel: string;
  emptyLabel: string;
}

export interface ReaderSelectOptionPayload {
  value: string;
  label: string;
  group?: string;
  disabled?: boolean;
}

export interface ReaderThemeOptionPayload {
  id: string;
  label: string;
  fillHex: string;
  isDark?: boolean;
}

export interface SyncReaderTypographySheetPayload {
  open: boolean;
  title: string;
  closeLabel: string;
  hasBookId: boolean;
  onlyThisBook: boolean;
  onlyThisBookLabel: string;
  onlyThisBookHint: string;
  supportsContinuousScroll: boolean;
  supportsReflowSettings: boolean;
  supportsWordMarkers: boolean;
  readingMode: "paginated" | "scrolling";
  readingModeLabel: string;
  pageTurningLabel: string;
  scrollingLabel: string;
  showPageColumns: boolean;
  pageColumns: 1 | 2;
  pageLayoutLabel: string;
  singlePageLabel: string;
  twoPagesLabel: string;
  singlePageHint: string;
  flowMenuLabel: string;
  flowMenuValue: string;
  flowMenuOptions: ReaderSelectOptionPayload[];
  fontSize: number;
  fontSizeMin: number;
  fontSizeMax: number;
  fontSizeStep: number;
  theme: string;
  themes: ReaderThemeOptionPayload[];
  fontSectionLabel: string;
  latinFontLabel: string;
  latinFont: string;
  latinFontOptions: ReaderSelectOptionPayload[];
  cjkFontLabel: string;
  cjkFont: string;
  cjkFontOptions: ReaderSelectOptionPayload[];
  layoutSectionLabel: string;
  lineSpacingLabel: string;
  lineSpacingAuto: boolean;
  lineSpacingValue: number;
  lineSpacingAutoLabel: string;
  lineSpacingAutoHint: string;
  charSpacingLabel: string;
  charSpacing: number;
  wordSpacingLabel: string;
  wordSpacing: number;
  marginsLabel: string;
  margins: number;
  paragraphSectionLabel: string;
  justifyLabel: string;
  justifyHint: string;
  textJustification: boolean;
  paragraphSpacingLabel: string;
  paragraphSpacing: string;
  paragraphSpacingOptions: ReaderSelectOptionPayload[];
  firstLineIndentLabel: string;
  firstLineIndentHint: string;
  firstLineIndent: boolean;
  paragraphExclusiveHint: string;
  wordMarkersSectionLabel: string;
  lookupMarkersLabel: string;
  showLookupMarkers: boolean;
  newVocabMarkersLabel: string;
  showNewVocabMarkers: boolean;
  learningMarkersLabel: string;
  showLearningMarkers: boolean;
  learningSectionLabel: string;
  passiveVocabLabel: string;
  passiveVocabHint: string;
  passiveVocabEnabled: boolean;
  passiveVocabAvailable: boolean;
  passiveVocabSettingsLabel: string;
  chapterEndHintLabel: string;
  chapterEndHintDesc: string;
  chapterEndReviewHint: boolean;
  overrideCount: number;
  overrideSectionLabel: string;
  overrideManageHint: string;
  promoteLabel: string;
  canPromote: boolean;
  restoreAllLabel: string;
  canRestore: boolean;
  scopeBusy: boolean;
  undoLabel: string;
  undoButtonLabel: string;
  canClearLookupMarks: boolean;
  clearLookupMarksLabel: string;
  clearLookupMarksConfirm: string;
  clearLookupMarksActionLabel: string;
  cancelLabel: string;
}

export interface ReaderAiChatItemPayload {
  id: string;
  title: string;
  subtitle?: string;
  active?: boolean;
}

export interface SyncReaderAiHeaderPayload {
  open: boolean;
  title: string;
  titling: boolean;
  titlingLabel: string;
  newChatLabel: string;
  moreLabel: string;
  closeLabel: string;
  chats: ReaderAiChatItemPayload[];
  noChatsLabel: string;
  deleteChatLabel: string;
  canRename: boolean;
  renameLabel: string;
  renameConfirmLabel: string;
  cancelLabel: string;
  scope: string;
  scopeLabel: string;
  scopeOptions: ReaderSelectOptionPayload[];
  spoilerGuardLabel: string;
  spoilerGuardEnabled: boolean;
  canPrepareOverview: boolean;
  prepareOverviewLabel: string;
  prepareOverviewDisabled: boolean;
  indexManagerLabel: string;
  canOpenIndex: boolean;
  showCloseButton: boolean;
}

export interface ReaderTocActionEvent {
  kind: "navigate" | "toggleExpand" | "dismiss";
  page?: number | null;
}

export interface ReaderSettingsActionEvent {
  kind:
    | "patch"
    | "toggleScope"
    | "passiveVocab"
    | "openPassiveVocabSettings"
    | "promoteOverrides"
    | "restoreOverrides"
    | "undoScope"
    | "clearLookupMarks"
    | "dismiss";
  key?: string | null;
  stringValue?: string | null;
  numberValue?: number | null;
  boolValue?: boolean | null;
}

export interface ReaderAiHeaderActionEvent {
  kind:
    | "selectChat"
    | "deleteChat"
    | "newChat"
    | "renameChat"
    | "setScope"
    | "toggleSpoilerGuard"
    | "prepareOverview"
    | "openIndex"
    | "close";
  chatId?: string | null;
  value?: string | null;
}

export interface ReaderSearchActionEvent {
  kind: "setQuery" | "setScope" | "select" | "preview" | "dismiss";
  value?: string | null;
}

export interface NativeReaderSheetFrameMessage {
  id: "ai";
  visible: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  alpha?: number;
}

// ── Native -> JS Events ──────────────────────────────────────────────────

export interface NativeChromeEventMap {
  insetsChange: ChromeMetrics;
  tabSelect: { id: string };
  searchStateChange: { active: boolean; query: string };
  searchRowSelect: { id: string };
  navAction: { actionId: string; menuItemId?: string };
  settingsNavAction: { action: "back" | "closeToHome" };
  menuResult: { requestId: string; actionId: string | null; inputText?: string };
  toolbarAction: { kind: string };
  readerChromeAction: { actionId: string };
  readerScrubberCommit: { fraction: number };
  readerTocAction: ReaderTocActionEvent;
  readerSettingsAction: ReaderSettingsActionEvent;
  readerAiHeaderAction: ReaderAiHeaderActionEvent;
  readerSearchAction: ReaderSearchActionEvent;
}

// ── High-Frequency 120 Hz Gesture Channel ────────────────────────────────

export type GestureChannel = "drawer" | "edgeBack" | "settingsSwipe";

export type DrawerGestureMessage =
  | { channel: GestureChannel; t: "lock"; base: number; originX: number; travel: number }
  | { channel: GestureChannel; t: "progress"; value: number }
  | {
      channel: GestureChannel;
      t: "settle";
      from: number;
      to: number;
      velocity: number;
      omega?: number;
      reducedMotion?: boolean;
    }
  | { channel: GestureChannel; t: "cancel"; to: number }
  | { channel: "drawer"; t: "state"; open: boolean };

interface WebKitMessageHandler {
  postMessage(message: unknown): void;
}

interface WebKitWindow extends Window {
  webkit?: {
    messageHandlers?: {
      lanternDrawer?: WebKitMessageHandler;
    };
  };
  __TAURI_INTERNALS__?: unknown;
}

/** True only inside an iOS Tauri WebView where `tauri-plugin-lantern-ios` is registered. */
export function isNativeChromeActive(): boolean {
  if (!platform.hasNativeChrome) return false;
  if (typeof window === "undefined") return false;
  return Boolean((window as WebKitWindow).__TAURI_INTERNALS__);
}

export async function invokeNativeChrome<T = void>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T | null> {
  if (!isNativeChromeActive()) return null;
  return invoke<T>(`plugin:${NATIVE_IOS_PLUGIN_NAME}|${command}`, args);
}

export async function addNativeChromeListener<K extends keyof NativeChromeEventMap>(
  event: K,
  handler: (payload: NativeChromeEventMap[K]) => void,
): Promise<() => void> {
  if (!isNativeChromeActive()) return () => {};
  let listener: PluginListener | null = null;
  let cancelled = false;
  try {
    listener = await addPluginListener<NativeChromeEventMap[K]>(
      NATIVE_IOS_PLUGIN_NAME,
      event,
      (payload) => {
        if (!cancelled) handler(payload);
      },
    );
    if (cancelled) {
      void listener.unregister().catch(() => {});
      return () => {};
    }
  } catch {
    return () => {};
  }
  return () => {
    cancelled = true;
    void listener?.unregister().catch(() => {});
  };
}

/** Sends a single main-thread message directly to `DrawerGestureBridge.swift`. */
export function sendDrawerGestureMessage(
  message: DrawerGestureMessage,
  targetWindow?: WebKitWindow | null,
): boolean {
  const win = targetWindow ?? (typeof window !== "undefined" ? (window as WebKitWindow) : null);
  const handler = win?.webkit?.messageHandlers?.lanternDrawer;
  if (!handler || typeof handler.postMessage !== "function") return false;
  try {
    handler.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

// ── Deduplicated N1 Control Commands ─────────────────────────────────────

let lastMode: ChromeMode | null = null;
let lastThemeKey = "";
let lastSuppressionKey = "";
let lastPinch: boolean | null = null;

export async function setChromeMode(mode: ChromeMode, animated = false): Promise<void> {
  if (!isNativeChromeActive()) return;
  // Always forward `"reader"` even if cached, guaranteeing zero glass on `/reader/*`.
  if (mode !== "reader" && lastMode === mode) return;
  lastMode = mode;
  await invokeNativeChrome("set_chrome_mode", { mode, animated }).catch(() => {});
}

export async function setNativeTheme(payload: SetThemePayload): Promise<void> {
  if (!isNativeChromeActive()) return;
  const key = `${payload.scheme}|${payload.accentHex}|${payload.surfaceHex}|${payload.textPrimaryHex}`;
  if (key === lastThemeKey) return;
  lastThemeKey = key;
  await invokeNativeChrome("set_theme", {
    scheme: payload.scheme,
    accentHex: payload.accentHex,
    surfaceHex: payload.surfaceHex,
    textPrimaryHex: payload.textPrimaryHex,
  }).catch(() => {});
}

export async function setOverlaySuppression(payload: SetOverlaySuppressionPayload): Promise<void> {
  if (!isNativeChromeActive()) return;
  const key = `${payload.suppressedTop}|${payload.suppressedBottom}|${payload.suppressedTabs}|${payload.reason ?? ""}`;
  if (key === lastSuppressionKey) return;
  lastSuppressionKey = key;
  await invokeNativeChrome("set_overlay_suppression", {
    suppressedTop: payload.suppressedTop,
    suppressedBottom: payload.suppressedBottom,
    suppressedTabs: payload.suppressedTabs,
    reason: payload.reason ?? null,
  }).catch(() => {});
}

export async function setPinchEnabled(enabled: boolean): Promise<void> {
  if (!isNativeChromeActive()) return;
  if (lastPinch === enabled) return;
  lastPinch = enabled;
  await invokeNativeChrome("set_pinch_enabled", { enabled }).catch(() => {});
}

export async function getChromeMetrics(): Promise<ChromeMetrics | null> {
  return invokeNativeChrome<ChromeMetrics>("get_chrome_metrics").catch(() => null);
}

export async function inspectNativeChrome(): Promise<NativeChromeInspection | null> {
  return invokeNativeChrome<NativeChromeInspection>("inspect_native_chrome").catch(() => null);
}

// ── Safe Area & Clearances -> CSS Custom Properties ──────────────────────

const writtenCssVars = new WeakMap<HTMLElement, Map<string, string>>();
let lastMetrics: ChromeMetrics | null = null;
const metricsSubscribers = new Set<(metrics: ChromeMetrics) => void>();

function px(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : 0;
  return `${safe}px`;
}

function writeVarIfChanged(root: HTMLElement, name: string, value: string): boolean {
  let cache = writtenCssVars.get(root);
  if (!cache) {
    cache = new Map();
    writtenCssVars.set(root, cache);
  }
  if (cache.get(name) === value) return false;
  cache.set(name, value);
  root.style.setProperty(name, value);
  return true;
}

/**
 * Writes native safe-area insets and measured bar clearances to `:root` CSS
 * variables (compatible with `src/index.css` `--spacing-safe-*` and
 * `keyboard-viewport.ts`). Returns true if any CSS variable changed.
 */
export function applyNativeInsetsToRoot(
  metrics: ChromeMetrics,
  rootElement?: HTMLElement | null,
): boolean {
  const root = rootElement ?? (typeof document !== "undefined" ? document.documentElement : null);
  if (!root) return false;

  root.dataset.nativeInsets = "true";
  root.dataset.nativeChrome = "true";
  root.dataset.sizeClass = metrics.sizeClass;
  if (metrics.liquidGlassActive !== undefined) {
    root.dataset.liquidGlass = metrics.liquidGlassActive ? "true" : "false";
  }

  let changed = false;
  const entries: readonly [string, string][] = [
    ["--native-safe-top", px(metrics.safeTop)],
    ["--native-safe-right", px(metrics.safeRight)],
    ["--native-safe-bottom", px(metrics.safeBottom)],
    ["--native-safe-left", px(metrics.safeLeft)],
    ["--native-topbar-clearance", px(metrics.topBarClearance)],
    ["--native-tabbar-clearance", px(metrics.tabBarClearance)],
    ["--native-toolbar-clearance", px(metrics.toolbarClearance)],
    ["--native-ipad-topbar-clearance", px(metrics.ipadTopBarClearance)],
    ["--native-settings-topbar-clearance", px(metrics.settingsTopBarClearance)],
    ["--native-keyboard-height", px(metrics.keyboardHeight)],
  ];
  for (const [name, value] of entries) {
    if (writeVarIfChanged(root, name, value)) changed = true;
  }

  lastMetrics = metrics;
  if (changed) {
    invalidateSafeInsets();
  }
  for (const listener of [...metricsSubscribers]) {
    listener(metrics);
  }
  return changed;
}

export function getLastChromeMetrics(): ChromeMetrics | null {
  return lastMetrics;
}

export function subscribeChromeMetrics(listener: (metrics: ChromeMetrics) => void): () => void {
  metricsSubscribers.add(listener);
  if (lastMetrics) listener(lastMetrics);
  return () => {
    metricsSubscribers.delete(listener);
  };
}

// ── Singleton Boot ───────────────────────────────────────────────────────

let installed = false;

/**
 * Installs the native iOS insets listener and pulls the initial metrics
 * snapshot once per page lifetime. Safe and idempotent on every platform.
 */
export function installNativeIosChrome(): void {
  if (installed || !isNativeChromeActive()) return;
  installed = true;

  void addNativeChromeListener("insetsChange", (metrics) => {
    applyNativeInsetsToRoot(metrics);
  });

  void getChromeMetrics().then((metrics) => {
    if (metrics) applyNativeInsetsToRoot(metrics);
  });
}

/** Resets cached deduplication state (unit tests only). */
export function resetNativeChromeCoreStateForTests(): void {
  lastMode = null;
  lastThemeKey = "";
  lastSuppressionKey = "";
  lastPinch = null;
  lastMetrics = null;
  installed = false;
}
