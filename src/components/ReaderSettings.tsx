import { useState, useRef, useEffect, useCallback, useLayoutEffect, memo, type ReactNode } from "react";
import { PresenceLayer, usePresence } from "./presence";
import { useTranslation } from "react-i18next";
import {
  Check,
  Keyboard,
  MousePointer2,
  Trash2,
} from "./icons.ts";
import Button from "./ui/Button";
import DisclosureSummary from "./ui/Disclosure";
import Toggle from "./ui/Toggle";
import { useIsNarrow } from "../hooks/useIsNarrow";
import { isPhoneFormFactor } from "../services/platform";
import BottomSheet from "./ui/BottomSheet";
import type { PassiveVocabSettings } from "./passive-vocab";
import Select from "./ui/Select";
import Segmented from "./ui/Segmented";
import { pageTurnAnimationOptions, scrollChapterJoinOptions } from "./reading-mode-options";
import { normalizePageTurnAnimationForDevice } from "../pages/reader/useReaderSettingsSync";
import {
  bindingFromKeyboardEvent,
  bindingFromMouseEvent,
  formatPageTurnBinding,
} from "./reader-bindings";
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  fontSizeStepFor,
  getEffectivePageColumns,
  getReaderFontOptions,
  isSinglePageForFontSize,
  getReaderThemes,
  type ReaderCapabilities,
  type ReaderFont,
  type ReaderBackground,
  type ReaderCustomTheme,
  type ReaderTheme,
} from "./reader-settings";
import { getReaderCjkFontOptions } from "./reader-cjk-font-options";
import { useCustomFonts } from "./custom-fonts";
import {
  AUTO_LINE_SPACING_THUMB,
  isAutoLineSpacing,
  paragraphStyleMode,
  withFirstLineIndent,
  withParagraphSpacing,
  type LineSpacing,
} from "./reader-paragraph-settings";
import {
  isPendingUndoActionable,
  overriddenStateKeys,
  perBookSettingKeys,
  promotableRows,
  promotionToastLabel,
  type PendingReaderSettingsUndo,
  type PerBookReaderSettings,
  type ReaderSettingsPromotionUndo,
  type ReaderSettingsWriteScope,
} from "../pages/reader/reader-settings-scope";
import {
  resolveReaderSettingsPlacement,
  type PlacementRect,
} from "../pages/reader/reader-settings-placement";
import Spinner from "./ui/Spinner";

const sliderClass =
  "w-full h-1 touch:h-9 cursor-pointer appearance-none rounded-full bg-border [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5 touch:[&::-webkit-slider-thumb]:size-5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-bg-surface [&::-webkit-slider-thumb]:border [&::-webkit-slider-thumb]:border-border [&::-webkit-slider-thumb]:shadow-sm";

export type ReadingMode = "scrolling" | "paginated";
export type PageColumns = 1 | 2;
export type PageTurnAnimation = "cover" | "slide" | "curl" | "light";
/** Scrolled flow at a chapter's end: run straight on, or want a firmer push. */
export type ScrollChapterJoin = "continuous" | "pause";
export type ParagraphSpacing = "original" | "none" | "compact" | "comfortable" | "loose";

export interface ReaderSettingsState {
  theme: ReaderTheme;
  customTheme: ReaderCustomTheme;
  /** Global only, and local to this device — see `ReaderBackground`. */
  background: ReaderBackground | null;
  /** 西文字体。中文字符不走它——见 `cjkFont`。 */
  font: ReaderFont;
  /**
   * 中文字体，和西文字体分开选。
   *
   * CSS 的字体匹配是逐字符的：一条 `Georgia, "Songti SC", serif` 的字体链，在
   * 一台没装 Georgia 却装了宋体的机器上，拉丁字母会掉进宋体自带的西文字形，
   * 而不是掉到 `serif`。所以中西文必须各自成链、用 `unicode-range` 隔离，
   * 而不是共用一个下拉。
   *
   * 全局设置，没有 per-book 行：换中文字体不是「这本书要这样」的决定。
   */
  cjkFont: string;
  fontSize: number; // px
  narrowFontShrink: boolean; // shrink the rendered size when the column is too narrow
  readingMode: ReadingMode;
  pageColumns: PageColumns; // 1 = single page, 2 = two pages side by side
  pageTurnAnimation: PageTurnAnimation;
  scrollChapterJoin: ScrollChapterJoin;
  showChapterProgress: boolean;
  showBookProgress: boolean;
  showPageNumbers: boolean;
  previousPageBinding: string;
  nextPageBinding: string;
  /**
   * 行距倍数，`"auto"` 表示按脚本走默认值（中文 1.8 / 西文 1.6，见
   * `reader-paragraph-settings.ts`）。新装默认 `"auto"`。
   */
  lineSpacing: LineSpacing;
  charSpacing: number; // percentage, 0 = normal
  wordSpacing: number; // percentage, 0 = normal
  textJustification: boolean;
  paragraphSpacing: ParagraphSpacing;
  firstLineIndent: boolean;
  margins: number; // percentage of the available reading width
  showLookupMarkers: boolean;
  /** Global only: when on, a lookup mark never thins out, whatever the backend says. */
  lookupMarkersNeverFade: boolean;
  showNewVocabMarkers: boolean;
  showLearningMarkers: boolean;
  chapterEndReviewHint: boolean;
  bookFinishedHint: boolean;
}

/**
 * The panel's two shapes.
 *
 * Wide: the anchored popover it has always been, 320px hanging off the toolbar
 * button, placed around the text column by `resolveReaderSettingsPlacement`.
 *
 * Narrow: the reader's bottom sheet (`BottomSheet` with detents), the same as
 * its four other panels — the page stays visible above it, which is the point
 * of adjusting typography.
 */
interface ReaderSettingsProps {
  open: boolean;
  onClose: () => void;
  anchorRef: React.RefObject<HTMLElement | null>;
  settings: ReaderSettingsState;
  globalSettings: ReaderSettingsState;
  onSettingsChange: (
    settings: ReaderSettingsState,
    options?: { scope?: ReaderSettingsWriteScope },
  ) => void;
  capabilities: ReaderCapabilities;
  onClearLookupMarks?: () => Promise<void>;
  bookId?: string;
  bookOverrides?: PerBookReaderSettings;
  onRestoreBookOverrides?: (keys: string[]) => Promise<Record<string, string>>;
  onUndoRestoreBookOverrides?: (values: Record<string, string>) => Promise<void>;
  /**
   * Promotes this book's overrides. `onUndoAvailable` fires — before the promise
   * settles — with everything the promotion displaced, and only when there is
   * something to put back; it is the sole source of the undo payload, which
   * exists nowhere else once the transaction commits.
   */
  onPromoteBookOverrides?: (
    selectedBookIds: string[],
    onUndoAvailable?: (undo: ReaderSettingsPromotionUndo) => void,
  ) => Promise<Record<string, string>>;
  onUndoPromoteBookOverrides?: (undo: ReaderSettingsPromotionUndo) => Promise<void>;
  passiveVocab?: PassiveVocabSettings;
  passiveVocabAvailable?: boolean;
  onPassiveVocabChange?: (enabled: boolean) => void;
  onOpenPassiveVocabSettings?: () => void;
  /**
   * The bounding box of the text on screen, in window coordinates, or null when
   * nothing measurable is rendered. Called once per open — see
   * `resolveReaderSettingsPlacement` for why it must not be re-read live.
   */
  measureTextRect?: () => PlacementRect | null;
}

export type BindingDirection = "previous" | "next";

export function PageTurnBindingButton({
  direction,
  value,
  active,
  onActivate,
  onChange,
}: {
  direction: BindingDirection;
  value: string;
  active: boolean;
  onActivate: (direction: BindingDirection | null) => void;
  onChange: (value: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const suppressContextMenuUntilRef = useRef(0);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Cancelling the capture is a layer of its own: stop here so the same
        // keypress does not also close the popover or the settings modal that
        // this button is sitting in.
        event.preventDefault();
        event.stopPropagation();
        onActivate(null);
        return;
      }
      const binding = bindingFromKeyboardEvent(event);
      if (!binding) return;
      event.preventDefault();
      event.stopPropagation();
      onChange(binding);
      onActivate(null);
    };
    const onMouseDown = (event: MouseEvent) => {
      const binding = bindingFromMouseEvent(event);
      if (!binding) return;
      if (event.button === 2) suppressContextMenuUntilRef.current = Date.now() + 800;
      event.preventDefault();
      event.stopPropagation();
      onChange(binding);
      onActivate(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [active, onActivate, onChange]);

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      if (!active && Date.now() > suppressContextMenuUntilRef.current) return;
      suppressContextMenuUntilRef.current = 0;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => window.removeEventListener("contextmenu", onContextMenu, true);
  }, [active]);

  // Height and type grow under `touch:`; the 92px width floor does not. A phone
  // shows this row at 390px with the setting's label and hint beside it, and
  // widening the button is what starts squeezing that text.
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => onActivate(active ? null : direction)}
      className={`inline-flex h-8 min-w-[92px] shrink-0 items-center justify-center gap-1.5 rounded-full border px-2 text-caption font-medium transition-colors touch:h-11 touch:text-body ${
        active
          ? "border-accent bg-accent-bg text-accent-text"
          : "border-border bg-bg-input text-text-secondary hover:border-accent/50"
      }`}
    >
      {value.startsWith("mouse:") ? <MousePointer2 size={14} /> : <Keyboard size={14} />}
      <span>{active ? t("readerSettings.pressBinding") : formatPageTurnBinding(value, i18n.language)}</span>
    </button>
  );
}

function ReaderSettings({
  open,
  onClose,
  anchorRef,
  settings,
  onSettingsChange,
  capabilities,
  onClearLookupMarks,
  bookId,
  bookOverrides = {},
  onRestoreBookOverrides,
  onUndoRestoreBookOverrides,
  onPromoteBookOverrides,
  onUndoPromoteBookOverrides,
  passiveVocab,
  passiveVocabAvailable = false,
  onPassiveVocabChange,
  onOpenPassiveVocabSettings,
  measureTextRect,
}: ReaderSettingsProps) {
  const { t } = useTranslation();
  const customFonts = useCustomFonts(open && capabilities.supportsReflowSettings);
  const isNarrow = useIsNarrow();
  const popoverRef = useRef<HTMLDivElement>(null);
  const textRectRef = useRef<PlacementRect | null>(null);
  const [position, setPosition] = useState({ top: 0, right: 8, maxHeight: 0 });
  const [clearLookupConfirm, setClearLookupConfirm] = useState(false);
  const [clearLookupBusy, setClearLookupBusy] = useState(false);
  const [clearLookupError, setClearLookupError] = useState(false);
  const [capturingBinding, setCapturingBinding] = useState<BindingDirection | null>(null);
  const [onlyThisBook, setOnlyThisBook] = useState(false);
  const [scopeBusy, setScopeBusy] = useState(false);
  const [scopeError, setScopeError] = useState(false);
  // One slot for both undoable scope actions — see `PendingReaderSettingsUndo`.
  const [pendingUndo, setPendingUndo] = useState<PendingReaderSettingsUndo | null>(null);
  // A failed undo needs a message of its own beside the toast so it does not
  // disappear silently.
  const [undoError, setUndoError] = useState<string | null>(null);

  useLayoutEffect(() => {
    // Narrow renders the sheet, which is `inset-0` and has nothing to place.
    // Measuring anyway would force a layout of the book's text column on every
    // open for a number nothing reads.
    if (!open || isNarrow) {
      textRectRef.current = null;
      return;
    }
    // Measured once, on open, and held until close. Every typography control in
    // this panel changes the column width, so re-measuring would move the panel
    // out from under the slider the user is dragging.
    textRectRef.current = measureTextRect?.() ?? null;
    const updatePosition = () => {
      const anchor = anchorRef.current
        ? anchorRef.current.getBoundingClientRect()
        : {
          left: Math.max(16, window.innerWidth - 64),
          right: Math.max(60, window.innerWidth - 20),
          top: 56,
          bottom: 100,
          width: 44,
          height: 44,
        };
      const { top, right, maxHeight } = resolveReaderSettingsPlacement({
        anchor,
        text: textRectRef.current,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      setPosition({ top, right, maxHeight });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [open, isNarrow, anchorRef, measureTextRect]);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: PointerEvent) => {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node) &&
        anchorRef.current &&
        !anchorRef.current.contains(e.target as Node)
      ) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", handleClick);
    return () => document.removeEventListener("pointerdown", handleClick);
  }, [open, onClose, anchorRef]);

  // Escape, layered outermost first, so one keypress never collapses two
  // layers. Above this handler and handled by their own owners:
  //   · a modal dialog (settings modal, ConfirmDialog) opened over the popover
  //     — the guard below leaves Escape to it;
  //   · an open `Select` dropdown, which OptionMenu closes and stops;
  //   · a page-turn binding waiting for a key, which PageTurnBindingButton
  //     cancels and stops — the `capturingBinding` check is belt and braces.
  // Then, here: the clear-marks confirmation, the scope sub-views, the popover.
  useEffect(() => {
    if (!open) return;
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Never steal Escape from a dialog layered above us. On the narrow layout
      // this panel *is* such a dialog, so it has to be excluded — matching any
      // modal dialog made Escape a no-op on a phone.
      const layered = Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]'));
      if (layered.some((dialog) => !popoverRef.current?.contains(dialog))) return;
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.isContentEditable)
      ) return;
      if (capturingBinding) return;
      event.preventDefault();
      if (clearLookupConfirm) {
        // Mid-delete the cancel button is disabled; Escape matches it.
        if (clearLookupBusy) return;
        setClearLookupConfirm(false);
        setClearLookupError(false);
        return;
      }
      onClose();
    };
    document.addEventListener("keydown", handleEscape);
    return () => document.removeEventListener("keydown", handleEscape);
  }, [
    open,
    onClose,
    capturingBinding,
    clearLookupConfirm,
    clearLookupBusy,
  ]);

  // Auto-dismiss, same duration as the reader's own toast (`readerToast` in
  // `Reader.tsx`). Paused while `scopeBusy` — an undo in flight must not have
  // its toast (and the error message it might still need to show) vanish out
  // from under it — and restarted once the retry settles. The click-to-undo
  // path clears `pendingUndo` on its own success, at which point this effect's
  // cleanup drops the timer with nothing new to schedule.
  useEffect(() => {
    if (!pendingUndo || !isPendingUndoActionable(pendingUndo) || scopeBusy) return;
    const timer = window.setTimeout(() => setPendingUndo(null), 3500);
    return () => window.clearTimeout(timer);
  }, [pendingUndo, scopeBusy]);

  useEffect(() => {
    if (open) return;
    setClearLookupConfirm(false);
    setClearLookupError(false);
    setCapturingBinding(null);
    setOnlyThisBook(false);
    setScopeError(false);
    setUndoError(null);
  }, [open]);

  useEffect(() => {
    setOnlyThisBook(false);
  }, [bookId]);

  const update = useCallback((partial: Partial<ReaderSettingsState>) => {
    onSettingsChange({ ...settings, ...partial }, { scope: onlyThisBook ? "book" : "global" });
  }, [onSettingsChange, onlyThisBook, settings]);

  const overrideStateKeys = overriddenStateKeys(bookOverrides);
  const promotableKeys = promotableRows(bookOverrides);

  const restoreOverrides = useCallback(async (keys: string[], label: string) => {
    if (!onRestoreBookOverrides || keys.length === 0) return;
    setScopeBusy(true);
    setScopeError(false);
    try {
      const deleted = await onRestoreBookOverrides(keys);
      setUndoError(null);
      // Replaces any pending promote-undo: only the latest action is undoable.
      setPendingUndo({ kind: "restore", label, values: deleted });
    } catch {
      setScopeError(true);
    } finally {
      setScopeBusy(false);
    }
  }, [onRestoreBookOverrides]);

  const promoteOverrides = useCallback(async () => {
    if (!onPromoteBookOverrides || promotableKeys.length === 0) return;
    setScopeBusy(true);
    setScopeError(false);
    // A holder rather than a plain `let`: the callback fires during the await,
    // and this is the only copy of what the promotion displaced.
    const captured: { undo: ReaderSettingsPromotionUndo | null } = { undo: null };
    try {
      await onPromoteBookOverrides([], (undo) => {
        captured.undo = undo;
      });
      setUndoError(null);
      // No payload means nothing to put back, so the toast is dropped rather
      // than shown with a 撤销 that would do nothing. Either way the pending
      // restore-undo goes: it is no longer the last thing that happened.
      setPendingUndo(captured.undo
        ? {
          kind: "promote",
          label: promotionToastLabel(captured.undo, bookId, t),
          undo: captured.undo,
        }
        : null);
    } catch {
      setScopeError(true);
    } finally {
      setScopeBusy(false);
    }
  }, [bookId, onPromoteBookOverrides, promotableKeys.length, t]);

  const runPendingUndo = useCallback(async () => {
    if (!pendingUndo) return;
    setScopeBusy(true);
    setUndoError(null);
    try {
      if (pendingUndo.kind === "restore") {
        if (!onUndoRestoreBookOverrides) return;
        await onUndoRestoreBookOverrides(pendingUndo.values);
      } else {
        if (!onUndoPromoteBookOverrides) return;
        // The panel reads `settings`/`globalSettings`/`bookOverrides` from the
        // reader; this call rewrites all three sources, so the rows repaint
        // with the restored values rather than the promoted ones.
        await onUndoPromoteBookOverrides(pendingUndo.undo);
      }
      setPendingUndo(null);
    } catch {
      // Kept on screen so a retry is still possible.
      setUndoError(pendingUndo.kind === "promote"
        ? t("readerSettings.scope.undoPromoteFailed")
        : t("readerSettings.scope.actionFailed"));
    } finally {
      setScopeBusy(false);
    }
  }, [onUndoPromoteBookOverrides, onUndoRestoreBookOverrides, pendingUndo, t]);

  const themeLabels: Record<string, string> = {
    original: t("readerSettings.themeOriginal"),
    paper: t("readerSettings.themeSepia"),
    quiet: t("readerSettings.themeGray"),
    dark: t("readerSettings.themeDark"),
    "eye-care-green": t("readerSettings.themeEyeCareGreen"),
    custom: t("readerSettings.themeCustom"),
  };

  const isPhone = isPhoneFormFactor();
  const fontSizeStep = fontSizeStepFor(isPhone);
  // 单页/双页 sits under 翻页 only where a second page can actually show:
  // page turning, a renderer that spreads, and a window wide enough (the same
  // rule the reader lays out by). A phone is always one page.
  const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
  const viewportHeight = typeof window === "undefined" ? 0 : window.innerHeight;
  const showPageColumns = !isPhone
    && settings.readingMode === "paginated"
    && capabilities.supportsSpread
    && getEffectivePageColumns({ readingMode: "paginated", pageColumns: 2 }, viewportWidth, viewportHeight) === 2;
  const singlePageForFontSize = capabilities.supportsReflowSettings
    && isSinglePageForFontSize(settings, viewportWidth, viewportHeight);

  // Narrow keeps rendering while closed so the sheet can slide away; it costs
  // nothing on a page turn, since this component is memoized.
  const presence = usePresence(open && !isNarrow);
  if (!presence.mounted && !isNarrow) return null;

  /**
   * Narrow: the reader's bottom sheet, same as its four panels. Inline so it
   * wears the reader theme; `popoverRef` is the sheet's dialog so the Escape
   * handler above still counts it as "this panel" and not a layer over it.
   */
  const narrowSheet = (content: ReactNode, title?: string) => (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={title}
      detents
      inline
      manageFocus={false}
      scroll={false}
      sheetRef={(node) => { popoverRef.current = node; }}
    >
      <div data-reader-settings className="flex min-h-0 flex-1 flex-col pl-safe-left pr-safe-right">{content}</div>
    </BottomSheet>
  );

  const hasScopeActions = overrideStateKeys.length > 0
    && Boolean((promotableKeys.length > 0 && onPromoteBookOverrides) || onRestoreBookOverrides);

  const mainBody = (
    <>
      {bookId && (
        <div
          data-reader-scope-toggle
          className="flex items-center justify-between gap-4 border-b border-border-light px-4 py-3"
        >
          <div className="min-w-0">
            <span className="text-body font-medium text-text-primary">
              {t("readerSettings.scope.onlyThisBook")}
            </span>
            <p className="mt-0.5 text-caption leading-4 text-text-muted">
              {t(onlyThisBook
                ? "readerSettings.scope.onlyThisBookHintOn"
                : "readerSettings.scope.onlyThisBookHintOff")}
            </p>
          </div>
          <Toggle
            label={t("readerSettings.scope.onlyThisBook")}
            checked={onlyThisBook}
            onChange={setOnlyThisBook}
          />
        </div>
      )}

      {/* How the book moves: pages or one long scroll, and under it the
          effect that suits the choice (maple, 2026-12-05: a switch first, a
          dropdown below it). Only where the renderer can scroll at all. */}
      {capabilities.supportsContinuousScroll && (
        <div className="flex flex-col gap-2 border-b border-border-light px-4 py-3">
          <Segmented
            fill
            label={t("settings.layout.readingMode")}
            value={settings.readingMode}
            onChange={(value) => update({ readingMode: value })}
            options={[
              { value: "paginated", label: t("readerSettings.pageTurning") },
              { value: "scrolling", label: t("readerSettings.scrolling") },
            ]}
          />
          {showPageColumns && (
            <Segmented
              fill
              label={t("readerSettings.pageLayout")}
              value={String(settings.pageColumns) as "1" | "2"}
              onChange={(value) => update({ pageColumns: value === "2" ? 2 : 1 })}
              options={[
                { value: "1", label: t("readerSettings.singlePage") },
                { value: "2", label: t("readerSettings.twoPages") },
              ]}
            />
          )}
          {showPageColumns && singlePageForFontSize && (
            <p className="text-caption text-text-muted">{t("readerSettings.singlePageForFontSize")}</p>
          )}
          {settings.readingMode === "paginated" ? (
            <Select
              label={t("readerSettings.pageTurnAnimation")}
              value={normalizePageTurnAnimationForDevice(settings.pageTurnAnimation)}
              onChange={(value) => update({ pageTurnAnimation: value as PageTurnAnimation })}
              options={pageTurnAnimationOptions(t)}
            />
          ) : (
            <Select
              label={t("readerSettings.chapterJoin")}
              value={settings.scrollChapterJoin}
              onChange={(value) => update({ scrollChapterJoin: value as ScrollChapterJoin })}
              options={scrollChapterJoinOptions(t)}
            />
          )}
        </div>
      )}

      {/* Font size toggle */}
      {capabilities.supportsReflowSettings && (<div className="border-b border-border-light px-4 py-2">
        <div className="flex h-[44px] items-center">
        <button
          onClick={() => update({ fontSize: Math.max(FONT_SIZE_MIN, settings.fontSize - fontSizeStep) })}
          className="flex-1 flex items-center justify-center h-7 touch:h-11 border-r border-border cursor-pointer text-text-primary hover:bg-bg-input"
        >
          <span className="text-callout font-medium">A-</span>
        </button>
        <span className="flex-1 flex items-center justify-center text-callout font-medium text-text-primary">
          {settings.fontSize}px
        </span>
        <button
          onClick={() => update({ fontSize: Math.min(FONT_SIZE_MAX, settings.fontSize + fontSizeStep) })}
          className="flex-1 flex items-center justify-center h-9 touch:h-11 border-l border-border cursor-pointer text-text-primary hover:bg-bg-input"
        >
          <span className="text-headline font-medium tracking-[-0.45px]">A+</span>
        </button>
        </div>
      </div>)}

      {/* Theme selector */}
      <div className={`grid grid-cols-6 items-center justify-items-center gap-x-1 h-[78px] ${capabilities.supportsReflowSettings ? "border-b border-border-light" : ""}`}>
        {getReaderThemes().map((theme) => (
          <button
            key={theme.id}
            onClick={() => update({ theme: theme.id })}
            className="flex flex-col items-center gap-1.5 cursor-pointer touch:min-h-11 touch:min-w-10 touch:justify-center"
          >
            <div
              className={`size-8 rounded-full ${theme.color} flex items-center justify-center ${
                settings.theme === theme.id ? "ring-2 ring-accent ring-offset-2 ring-offset-bg-surface" : ""
              }`}
              style={theme.id === "custom" ? { backgroundColor: settings.customTheme.color } : undefined}
            >
              {settings.theme === theme.id && (
                <Check
                  size={14}
                  className={theme.id === "dark" || theme.id === "quiet" ? "text-white" : "text-accent-text"}
                />
              )}
            </div>
            <span className="text-micro font-medium text-text-muted tracking-[0.12px]">
              {themeLabels[theme.id]}
            </span>
          </button>
        ))}
      </div>

      {/* Font family — hidden for PDFs */}
      {capabilities.supportsReflowSettings && (
      <div className="px-4 py-3 border-b border-border-light">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase mb-2">{t("readerSettings.font")}</p>
        <div className="flex flex-col gap-1">
          <span className="text-caption text-text-muted">{t("readerSettings.fontLatin")}</span>
          <Select
            value={settings.font}
            onChange={(v) => update({ font: v as ReaderFont })}
            options={getReaderFontOptions(settings.font, t("readerSettings.fontUnavailable"))}
          />
        </div>
        <div className="mt-3 flex flex-col gap-1">
          <span className="text-caption text-text-muted">{t("readerSettings.fontCjk")}</span>
          <Select
            triggerLabel={t("readerSettings.fontCjk")}
            value={settings.cjkFont}
            onChange={(v) => update({ cjkFont: v })}
            options={getReaderCjkFontOptions(t, settings.cjkFont, customFonts)}
          />
        </div>
      </div>
      )}

      {/* Page layout, progress display and page-turn key bindings live in
          设置 → 阅读 — "set once and forget" rows. Aa keeps what benefits from
          being changed while looking at the actual page; how the page moves
          came back to the top of it on 2026-12-05. */}

      {capabilities.supportsReflowSettings && (<div className="px-4 py-3 flex flex-col gap-4">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.layout")}</p>

        {/* Line Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.lineSpacing")}</span>
            {isAutoLineSpacing(settings.lineSpacing) ? (
              <span className="text-body text-text-muted">{t("readerSettings.lineSpacingAuto")}</span>
            ) : (
              <span className="flex items-center gap-2 text-body text-text-muted">
                {settings.lineSpacing}
                <button
                  type="button"
                  className="text-caption text-accent-text underline underline-offset-2 touch:inline-flex touch:min-h-9 touch:items-center touch:px-2"
                  onClick={() => update({ lineSpacing: "auto" })}
                >
                  {t("readerSettings.lineSpacingAuto")}
                </button>
              </span>
            )}
          </div>
          <input
            type="range"
            min={1}
            max={3}
            step={0.1}
            // 「自动」在滑块上没有真实位置——把滑块停在中西文两个默认值中间，
            // 拖动即视为放弃自动、接管成具体数字。
            value={isAutoLineSpacing(settings.lineSpacing) ? AUTO_LINE_SPACING_THUMB : settings.lineSpacing}
            onChange={(e) => update({ lineSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
          {isAutoLineSpacing(settings.lineSpacing) && (
            <p className="text-caption leading-4 text-text-muted">{t("readerSettings.lineSpacingAutoHint")}</p>
          )}
        </div>

        {/* Character Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.charSpacing")}</span>
            <span className="text-body text-text-muted">{settings.charSpacing}%</span>
          </div>
          <input
            type="range"
            min={-5}
            max={20}
            step={1}
            value={settings.charSpacing}
            onChange={(e) => update({ charSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
        </div>

        {/* Word Spacing */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.wordSpacing")}</span>
            <span className="text-body text-text-muted">{settings.wordSpacing}%</span>
          </div>
          <input
            type="range"
            min={-10}
            max={50}
            step={1}
            value={settings.wordSpacing}
            onChange={(e) => update({ wordSpacing: Number(e.target.value) })}
            className={sliderClass}
          />
        </div>

        <div className="border-t border-border-light pt-4">
          <p className="mb-3 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">{t("readerSettings.paragraph")}</p>
          <div className="flex items-center justify-between gap-4">
            <div>
              <span className="text-body font-medium text-text-primary">{t("readerSettings.justify")}</span>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">{t("readerSettings.justifyHint")}</p>
            </div>
            <Toggle label={t("readerSettings.justify")} checked={settings.textJustification} onChange={(checked) => update({ textJustification: checked })} />
          </div>
          <div className="mt-3">
            <div className="flex items-center justify-between gap-3">
              <span className="text-body font-medium text-text-primary">{t("readerSettings.paragraphSpacing")}</span>
              {settings.paragraphSpacing === "original" && <span className="text-caption text-text-muted">{t("readerSettings.publisherDefault")}</span>}
            </div>
            {/* Three columns over two rows below `md:`, five across above it.
                Five equal columns of a 320px popover is 54px a piece, and
                「舒适」 fits that while "Comfortable" does not — the label ran
                straight out of the control's right edge. Widening the panel is
                not the fix either: the same five labels have to survive a
                language that spells them longer. */}
            <div className="mt-2 grid grid-cols-3 gap-1 rounded-lg bg-bg-input p-1 md:grid-cols-5" role="group" aria-label={t("readerSettings.paragraphSpacing")}>
              {(["original", "none", "compact", "comfortable", "loose"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={settings.paragraphSpacing === value}
                  onClick={() => update(withParagraphSpacing(value, settings))}
                  className={`h-7 min-w-0 truncate rounded-full px-1 text-caption transition-colors touch:h-10 ${settings.paragraphSpacing === value ? "bg-bg-surface font-medium text-text-primary shadow-sm" : "text-text-muted hover:text-text-primary"}`}
                >
                  {t(`readerSettings.paragraphSpacing.${value}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-3 flex items-center justify-between gap-4">
            <div>
              <span className="text-body font-medium text-text-primary">{t("readerSettings.firstLineIndent")}</span>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">{t("readerSettings.firstLineIndentHint")}</p>
            </div>
            <Toggle label={t("readerSettings.firstLineIndent")} checked={settings.firstLineIndent} onChange={(checked) => update(withFirstLineIndent(checked, settings))} />
          </div>
          {paragraphStyleMode(settings) !== "neutral" && (
            <p className="mt-2 text-caption leading-4 text-text-muted">
              {t(paragraphStyleMode(settings) === "indent"
                ? "readerSettings.paragraphExclusive.indent"
                : "readerSettings.paragraphExclusive.spacing")}
            </p>
          )}
        </div>

        {/* Margins */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between">
            <span className="text-body font-medium text-text-primary">{t("readerSettings.margins")}</span>
            <span className="text-body text-text-muted">{settings.margins}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={30}
            step={1}
            value={settings.margins}
            onChange={(e) => update({ margins: Number(e.target.value) })}
            className={sliderClass}
          />
        </div>
      </div>)}

      {capabilities.supportsWordMarkers && (
        <div className="px-4 py-3 border-t border-border-light flex flex-col gap-3">
          <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.wordMarkers")}</p>
          {/* Three switches for four mastery tiers: a mastered word is never
              marked, and a familiar one rides with 「学习中」 — see
              `WORD_MARKER_BY_MASTERY` in `mark-palette.ts`. */}
          {[
            ["showLookupMarkers", "readerSettings.lookupMarkers"],
            ["showNewVocabMarkers", "readerSettings.newVocabMarkers"],
            ["showLearningMarkers", "readerSettings.learningMarkers"],
          ].map(([key, label]) => (
            <div key={key} className="flex items-center justify-between gap-4">
              <span className="text-body text-text-primary">{t(label)}</span>
              <Toggle
                label={t(label)}
                checked={settings[key as keyof Pick<ReaderSettingsState, "showLookupMarkers" | "showNewVocabMarkers" | "showLearningMarkers">]}
                onChange={(checked) => update({ [key]: checked } as Partial<ReaderSettingsState>)}
              />
            </div>
          ))}
        </div>
      )}

      <div className="px-4 py-3 border-t border-border-light flex flex-col gap-3">
        <p className="text-caption font-medium text-text-muted tracking-[0.5px] uppercase">{t("readerSettings.learning")}</p>
        <div>
          <div className="flex items-center justify-between gap-4">
            <div>
              <p className="text-body font-medium text-text-primary">{t("readerSettings.passiveVocab")}</p>
              <p className="mt-0.5 text-caption leading-4 text-text-muted">
                {passiveVocabAvailable ? t("readerSettings.passiveVocabHint") : t("readerSettings.passiveVocabUnavailable")}
              </p>
            </div>
            <Toggle
              label={t("readerSettings.passiveVocab")}
              checked={passiveVocab?.enabled ?? false}
              disabled={!passiveVocabAvailable}
              onChange={onPassiveVocabChange ?? (() => {})}
            />
          </div>
          {passiveVocabAvailable && onOpenPassiveVocabSettings && (
            <button type="button" onClick={onOpenPassiveVocabSettings} className="mt-2 -ml-2 h-7 px-2 rounded-full text-caption text-accent-text hover:bg-accent-bg touch:h-10">
              {t("readerSettings.passiveVocabSettings")}
            </button>
          )}
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <span className="text-body font-medium text-text-primary">{t("readerSettings.chapterEndHint")}</span>
            <p className="mt-0.5 text-caption leading-4 text-text-muted">
              {settings.chapterEndReviewHint
                ? t("readerSettings.chapterEndHintDesc")
                : t("readerSettings.chapterEndHintDescOff")}
            </p>
          </div>
          <Toggle
            label={t("readerSettings.chapterEndHint")}
            checked={settings.chapterEndReviewHint}
            onChange={(checked) => update({ chapterEndReviewHint: checked })}
          />
        </div>
      </div>

      {hasScopeActions && (
        <div className="border-t border-border-light px-4 py-3">
          <details className="group" data-reader-scope-disclosure>
            <DisclosureSummary className="text-caption font-medium text-text-secondary hover:text-text-primary">
              {t("readerSettings.scope.overrideCount", { count: overrideStateKeys.length })}
            </DisclosureSummary>
            <div className="mt-2.5 flex flex-col gap-2">
              <p className="text-caption leading-4 text-text-muted">
                {t("readerSettings.scope.manageHint")}
              </p>
              {promotableKeys.length > 0 && onPromoteBookOverrides && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={scopeBusy}
                  className="w-full justify-center"
                  onClick={() => void promoteOverrides()}
                >
                  {t("readerSettings.scope.promote", { count: promotableKeys.length })}
                </Button>
              )}
              {onRestoreBookOverrides && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={scopeBusy}
                  className="w-full justify-center"
                  onClick={() => void restoreOverrides(
                    overrideStateKeys.map((key) => perBookSettingKeys[key]),
                    t("readerSettings.scope.restoredAll"),
                  )}
                >
                  {t("readerSettings.scope.restoreAll")}
                </Button>
              )}
              {scopeError && (
                <p role="alert" className="text-caption text-danger-text">
                  {t("readerSettings.scope.actionFailed")}
                </p>
              )}
            </div>
          </details>
        </div>
      )}

      {onClearLookupMarks && (
        <div className="px-4 py-3 border-t border-border-light">
          {clearLookupConfirm ? (
            <div className="flex flex-col gap-2">
              <p className="text-caption leading-5 text-text-muted">
                {t("readerSettings.clearLookupMarksConfirm")}
              </p>
              {clearLookupError && (
                <p role="alert" className="text-caption text-danger-text">
                  {t("readerSettings.clearLookupMarksFailed")}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={clearLookupBusy}
                  className="h-8 px-2 rounded-full text-caption text-text-muted hover:bg-bg-input disabled:opacity-50 touch:h-10"
                  onClick={() => {
                    setClearLookupConfirm(false);
                    setClearLookupError(false);
                  }}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  disabled={clearLookupBusy}
                  className="h-8 px-2 rounded-full inline-flex items-center gap-1.5 text-caption text-danger-text hover:bg-danger-bg disabled:opacity-50 touch:h-10"
                  onClick={async () => {
                    setClearLookupBusy(true);
                    setClearLookupError(false);
                    try {
                      await onClearLookupMarks();
                      setClearLookupConfirm(false);
                    } catch {
                      setClearLookupError(true);
                    } finally {
                      setClearLookupBusy(false);
                    }
                  }}
                >
                  {clearLookupBusy ? <Spinner size="sm" fallback={<Trash2 size={14} />} /> : <Trash2 size={14} />}
                  {t("readerSettings.clearLookupMarksAction")}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="h-8 -mx-2 px-2 rounded-full inline-flex items-center gap-2 text-caption text-danger-text hover:bg-danger-bg touch:h-10"
              onClick={() => setClearLookupConfirm(true)}
            >
              <Trash2 size={14} />
              {t("readerSettings.clearLookupMarks")}
            </button>
          )}
        </div>
      )}
      {pendingUndo && isPendingUndoActionable(pendingUndo) && (
        <div className="sticky bottom-2 mx-3 mt-2 flex flex-col gap-1.5">
          {undoError && (
            <p role="alert" className="rounded-lg bg-danger-bg px-3 py-2 text-caption leading-4 text-danger-text">
              {undoError}
            </p>
          )}
          <div role="status" className="flex items-center rounded-lg bg-text-primary px-3 py-2.5 text-caption text-bg-surface shadow-popover">
            <span className="min-w-0 flex-1 truncate">{pendingUndo.label}</span>
            <button
              type="button"
              disabled={scopeBusy}
              className="ml-2 shrink-0 font-medium text-accent-bg hover:underline disabled:opacity-50"
              onClick={() => void runPendingUndo()}
            >
              {t("common.undo")}
            </button>
          </div>
        </div>
      )}
    </>
  );

  if (isNarrow) {
    return narrowSheet(
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{mainBody}</div>,
      t("reader.typography"),
    );
  }

  return (
    <PresenceLayer presence={presence}>
      <div
        ref={popoverRef}
        data-reader-settings
        className="motion-float fixed z-50 flex w-[320px] max-w-[calc(100dvw-16px)] flex-col overflow-y-auto surface-panel bg-bg-surface"
        style={{ top: position.top, right: position.right, maxHeight: position.maxHeight, transformOrigin: "100% 0" }}
      >
        {mainBody}
      </div>
    </PresenceLayer>
  );
}

// Mounted for the whole reading session, open or not — `memo` keeps a page
// turn from re-rendering the entire settings popover.
export default memo(ReaderSettings);
