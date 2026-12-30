/**
 * Headless React bridge components that drive Swift's native iOS/iPadOS TOC
 * sheet (`NativeReaderTocSheetVC`) and Aa typography sheet
 * (`NativeReaderTypographySheetVC`) when `useNativeReaderChrome` is active.
 *
 * Isolated in `memo` leaves subscribed to `liveStore` only while open, so page
 * turns cost zero React re-renders.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { saveBookSettingsBulk } from "../../hooks/useSettings";
import type {
  PageTurnAnimation,
  ParagraphSpacing,
  ReaderSettingsState,
  ScrollChapterJoin,
} from "../../components/ReaderSettings";
import {
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  fontSizeStepFor,
  getEffectivePageColumns,
  getReaderFontOptions,
  getReaderThemes,
  getThemeStyles,
  isSinglePageForFontSize,
  type ReaderCapabilities,
  type ReaderFont,
  type ReaderTheme,
} from "../../components/reader-settings";
import { getReaderCjkFontOptions } from "../../components/reader-cjk-font-options";
import { useCustomFonts } from "../../components/custom-fonts";
import {
  AUTO_LINE_SPACING_THUMB,
  isAutoLineSpacing,
  paragraphStyleMode,
  withFirstLineIndent,
  withParagraphSpacing,
} from "../../components/reader-paragraph-settings";
import {
  pageTurnAnimationOptions,
  scrollChapterJoinOptions,
} from "../../components/reading-mode-options";
import { normalizePageTurnAnimationForDevice } from "./useReaderSettingsSync";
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
} from "./reader-settings-scope";
import type { PassiveVocabSettings } from "../../components/passive-vocab";
import {
  mergeExpandedPages,
  serializeExpandedPages,
  tocStateSettingKeys,
  type TocSavedState,
} from "../../components/toc-state";
import { isPhoneFormFactor } from "../../services/platform";
import {
  useReaderLiveSelector,
  type ReaderLiveStore,
} from "./reader-live-store";
import {
  useLiveProgressReadout,
  type ProgressReadoutSettingsFlags,
  type ProgressReadoutStore,
} from "./useProgressReadout";
import {
  buildNativeTocSheetPayload,
  subscribeNativeReaderSettingsAction,
  subscribeNativeReaderTocAction,
  syncNativeReaderTocSheet,
  syncNativeReaderTypographySheet,
  type NativeTocChapterInput,
} from "../../services/native-ios-chrome/reader-panels.ts";
import { logIgnoredError } from "../../utils/logIgnoredError";

// ── Native TOC Sheet Bridge ──────────────────────────────────────────────

export interface NativeReaderTocBridgeProps {
  open: boolean;
  onClose: () => void;
  chapters: readonly NativeTocChapterInput[];
  currentPage: number;
  onNavigate: (page: number) => void;
  bookId?: string;
  bookTitle: string;
  currentChapterTitle: string | null;
  savedState?: TocSavedState;
  liveStore: ReaderLiveStore;
  readoutStore: ProgressReadoutStore;
  supportsScrubber: boolean;
  readerSettingsFlags: ProgressReadoutSettingsFlags;
  totalChars?: number;
}

export const NativeReaderTocBridge = memo(function NativeReaderTocBridge({
  open,
  onClose,
  chapters,
  currentPage,
  onNavigate,
  bookId,
  bookTitle,
  currentChapterTitle,
  savedState,
  liveStore,
  readoutStore,
  supportsScrubber,
  readerSettingsFlags,
  totalChars,
}: NativeReaderTocBridgeProps) {
  const { t } = useTranslation();
  const [expandedPages, setExpandedPages] = useState<Set<number>>(() => new Set());
  const progress = useReaderLiveSelector(liveStore, (s) => s.progress, open);
  const { progressReadoutText } = useLiveProgressReadout({
    liveStore,
    readoutStore,
    readerSettings: readerSettingsFlags,
    totalChars,
    enabled: open,
  });

  // Compute ancestor path of active chapter so opening TOC always reveals it.
  const activePathPages = useMemo(() => {
    const stack: Array<{ page: number; depth: number; parentPage?: number }> = [];
    const byPage = new Map<number, { page: number; depth: number; parentPage?: number }>();
    for (const ch of chapters) {
      while (stack.length > 0 && stack[stack.length - 1].depth >= ch.depth) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      const entry = { page: ch.page, depth: ch.depth, parentPage: parent?.page };
      byPage.set(ch.page, entry);
      stack.push(entry);
    }
    const path: number[] = [];
    let cursor = byPage.get(currentPage);
    while (cursor) {
      path.push(cursor.page);
      cursor = cursor.parentPage !== undefined ? byPage.get(cursor.parentPage) : undefined;
    }
    return path;
  }, [chapters, currentPage]);

  useEffect(() => {
    setExpandedPages(new Set());
  }, [bookId]);

  useEffect(() => {
    if (!savedState) return;
    setExpandedPages((prev) => mergeExpandedPages(prev, savedState.expandedPages));
  }, [savedState]);

  useEffect(() => {
    if (!open) return;
    setExpandedPages((prev) => {
      const next = mergeExpandedPages(prev, activePathPages);
      return next.size === prev.size ? prev : next;
    });
  }, [activePathPages, open]);

  const persistExpanded = useCallback((next: Set<number>) => {
    if (!bookId) return;
    saveBookSettingsBulk(bookId, {
      [tocStateSettingKeys.expanded]: serializeExpandedPages(next),
    }).catch((error: unknown) => {
      logIgnoredError("reader.native-toc-state-save", error);
    });
  }, [bookId]);

  const handlersRef = useRef({ onNavigate, onClose, persistExpanded });
  useEffect(() => {
    handlersRef.current = { onNavigate, onClose, persistExpanded };
  });

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void subscribeNativeReaderTocAction((event) => {
      if (disposed) return;
      if (event.kind === "navigate" && typeof event.page === "number") {
        handlersRef.current.onNavigate(event.page);
        return;
      }
      if (event.kind === "toggleExpand" && typeof event.page === "number") {
        const page = event.page;
        setExpandedPages((prev) => {
          const next = new Set(prev);
          if (next.has(page)) next.delete(page);
          else next.add(page);
          handlersRef.current.persistExpanded(next);
          return next;
        });
        return;
      }
      if (event.kind === "dismiss") {
        handlersRef.current.onClose();
      }
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  useEffect(() => {
    const payload = buildNativeTocSheetPayload({
      open,
      title: t("reader.tocTitle"),
      countLabel: chapters.length > 0 ? t("reader.side.chapterCount", { count: chapters.length }) : "",
      bookTitle,
      chapterTitle: currentChapterTitle ?? "",
      progressText: supportsScrubber ? (progressReadoutText ?? "") : "",
      progressFraction: supportsScrubber ? progress / 100 : 0,
      currentPage,
      chapters,
      expandedPages,
      closeLabel: t("common.close"),
      emptyLabel: "",
    });
    void syncNativeReaderTocSheet(payload);
  }, [
    bookTitle,
    chapters,
    currentChapterTitle,
    currentPage,
    expandedPages,
    open,
    progress,
    progressReadoutText,
    supportsScrubber,
    t,
  ]);

  return null;
});

// ── Native Aa Typography Sheet Bridge ────────────────────────────────────

export interface NativeReaderTypographyBridgeProps {
  open: boolean;
  onClose: () => void;
  settings: ReaderSettingsState;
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
  onPromoteBookOverrides?: (
    selectedBookIds: string[],
    onUndoAvailable?: (undo: ReaderSettingsPromotionUndo) => void,
  ) => Promise<Record<string, string>>;
  onUndoPromoteBookOverrides?: (undo: ReaderSettingsPromotionUndo) => Promise<void>;
  passiveVocab?: PassiveVocabSettings;
  passiveVocabAvailable?: boolean;
  onPassiveVocabChange?: (enabled: boolean) => void;
  onOpenPassiveVocabSettings?: () => void;
}

const PARAGRAPH_SPACING_VALUES: readonly ParagraphSpacing[] = [
  "original",
  "none",
  "compact",
  "comfortable",
  "loose",
];

export const NativeReaderTypographyBridge = memo(function NativeReaderTypographyBridge({
  open,
  onClose,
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
}: NativeReaderTypographyBridgeProps) {
  const { t } = useTranslation();
  const customFonts = useCustomFonts(open && capabilities.supportsReflowSettings);
  const [onlyThisBook, setOnlyThisBook] = useState(false);
  const [scopeBusy, setScopeBusy] = useState(false);
  const [pendingUndo, setPendingUndo] = useState<PendingReaderSettingsUndo | null>(null);

  useEffect(() => {
    if (!open) setOnlyThisBook(false);
  }, [open]);

  useEffect(() => {
    setOnlyThisBook(false);
  }, [bookId]);

  useEffect(() => {
    if (!pendingUndo || !isPendingUndoActionable(pendingUndo) || scopeBusy) return;
    const timer = window.setTimeout(() => setPendingUndo(null), 3500);
    return () => window.clearTimeout(timer);
  }, [pendingUndo, scopeBusy]);

  const update = useCallback((partial: Partial<ReaderSettingsState>) => {
    onSettingsChange({ ...settings, ...partial }, { scope: onlyThisBook ? "book" : "global" });
  }, [onSettingsChange, onlyThisBook, settings]);

  const overrideStateKeys = overriddenStateKeys(bookOverrides);
  const promotableKeys = promotableRows(bookOverrides);

  const restoreOverrides = useCallback(async () => {
    if (!onRestoreBookOverrides || overrideStateKeys.length === 0) return;
    setScopeBusy(true);
    try {
      const deleted = await onRestoreBookOverrides(
        overrideStateKeys.map((key) => perBookSettingKeys[key]),
      );
      setPendingUndo({
        kind: "restore",
        label: t("readerSettings.scope.restoredAll"),
        values: deleted,
      });
    } catch {
      // Non-fatal
    } finally {
      setScopeBusy(false);
    }
  }, [onRestoreBookOverrides, overrideStateKeys, t]);

  const promoteOverrides = useCallback(async () => {
    if (!onPromoteBookOverrides || promotableKeys.length === 0) return;
    setScopeBusy(true);
    const captured: { undo: ReaderSettingsPromotionUndo | null } = { undo: null };
    try {
      await onPromoteBookOverrides([], (undo) => {
        captured.undo = undo;
      });
      setPendingUndo(
        captured.undo
          ? {
            kind: "promote",
            label: promotionToastLabel(captured.undo, bookId, t),
            undo: captured.undo,
          }
          : null,
      );
    } catch {
      // Non-fatal
    } finally {
      setScopeBusy(false);
    }
  }, [bookId, onPromoteBookOverrides, promotableKeys.length, t]);

  const runPendingUndo = useCallback(async () => {
    if (!pendingUndo) return;
    setScopeBusy(true);
    try {
      if (pendingUndo.kind === "restore") {
        if (!onUndoRestoreBookOverrides) return;
        await onUndoRestoreBookOverrides(pendingUndo.values);
      } else {
        if (!onUndoPromoteBookOverrides) return;
        await onUndoPromoteBookOverrides(pendingUndo.undo);
      }
      setPendingUndo(null);
    } catch {
      // Keep banner so user can retry.
    } finally {
      setScopeBusy(false);
    }
  }, [onUndoPromoteBookOverrides, onUndoRestoreBookOverrides, pendingUndo]);

  const handlersRef = useRef({
    settings,
    update,
    onClose,
    onPassiveVocabChange,
    onOpenPassiveVocabSettings,
    promoteOverrides,
    restoreOverrides,
    runPendingUndo,
    onClearLookupMarks,
  });
  useEffect(() => {
    handlersRef.current = {
      settings,
      update,
      onClose,
      onPassiveVocabChange,
      onOpenPassiveVocabSettings,
      promoteOverrides,
      restoreOverrides,
      runPendingUndo,
      onClearLookupMarks,
    };
  });

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void subscribeNativeReaderSettingsAction((event) => {
      if (disposed) return;
      const h = handlersRef.current;
      switch (event.kind) {
        case "dismiss":
          h.onClose();
          return;
        case "toggleScope":
          setOnlyThisBook(Boolean(event.boolValue));
          return;
        case "passiveVocab":
          h.onPassiveVocabChange?.(Boolean(event.boolValue));
          return;
        case "openPassiveVocabSettings":
          h.onClose();
          h.onOpenPassiveVocabSettings?.();
          return;
        case "promoteOverrides":
          void h.promoteOverrides();
          return;
        case "restoreOverrides":
          void h.restoreOverrides();
          return;
        case "undoScope":
          void h.runPendingUndo();
          return;
        case "clearLookupMarks":
          void h.onClearLookupMarks?.();
          return;
        case "patch": {
          const key = event.key;
          if (!key) return;
          switch (key) {
            case "readingMode":
              if (event.stringValue === "paginated" || event.stringValue === "scrolling") {
                h.update({ readingMode: event.stringValue });
              }
              return;
            case "pageColumns":
              h.update({ pageColumns: event.numberValue === 2 ? 2 : 1 });
              return;
            case "pageTurnAnimation":
              if (event.stringValue) {
                h.update({ pageTurnAnimation: event.stringValue as PageTurnAnimation });
              }
              return;
            case "scrollChapterJoin":
              if (event.stringValue === "continuous" || event.stringValue === "pause") {
                h.update({ scrollChapterJoin: event.stringValue as ScrollChapterJoin });
              }
              return;
            case "fontSize":
              if (typeof event.numberValue === "number") {
                const clamped = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, Math.round(event.numberValue)));
                h.update({ fontSize: clamped });
              }
              return;
            case "theme":
              if (event.stringValue) {
                h.update({ theme: event.stringValue as ReaderTheme });
              }
              return;
            case "font":
              if (event.stringValue) {
                h.update({ font: event.stringValue as ReaderFont });
              }
              return;
            case "cjkFont":
              if (event.stringValue) {
                h.update({ cjkFont: event.stringValue });
              }
              return;
            case "lineSpacing":
              if (event.stringValue === "auto") {
                h.update({ lineSpacing: "auto" });
              } else if (typeof event.numberValue === "number") {
                const clamped = Math.round(Math.max(1, Math.min(3, event.numberValue)) * 10) / 10;
                h.update({ lineSpacing: clamped });
              }
              return;
            case "charSpacing":
              if (typeof event.numberValue === "number") {
                h.update({ charSpacing: Math.max(-5, Math.min(20, Math.round(event.numberValue))) });
              }
              return;
            case "wordSpacing":
              if (typeof event.numberValue === "number") {
                h.update({ wordSpacing: Math.max(-10, Math.min(50, Math.round(event.numberValue))) });
              }
              return;
            case "margins":
              if (typeof event.numberValue === "number") {
                h.update({ margins: Math.max(0, Math.min(30, Math.round(event.numberValue))) });
              }
              return;
            case "textJustification":
              h.update({ textJustification: Boolean(event.boolValue) });
              return;
            case "paragraphSpacing":
              if (event.stringValue && PARAGRAPH_SPACING_VALUES.includes(event.stringValue as ParagraphSpacing)) {
                h.update(withParagraphSpacing(event.stringValue as ParagraphSpacing, h.settings));
              }
              return;
            case "firstLineIndent":
              h.update(withFirstLineIndent(Boolean(event.boolValue), h.settings));
              return;
            case "showLookupMarkers":
              h.update({ showLookupMarkers: Boolean(event.boolValue) });
              return;
            case "showNewVocabMarkers":
              h.update({ showNewVocabMarkers: Boolean(event.boolValue) });
              return;
            case "showLearningMarkers":
              h.update({ showLearningMarkers: Boolean(event.boolValue) });
              return;
            case "chapterEndReviewHint":
              h.update({ chapterEndReviewHint: Boolean(event.boolValue) });
              return;
          }
        }
      }
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  useEffect(() => {
    const isPhone = isPhoneFormFactor();
    const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
    const viewportHeight = typeof window === "undefined" ? 0 : window.innerHeight;
    const showPageColumns = !isPhone
      && settings.readingMode === "paginated"
      && capabilities.supportsSpread
      && getEffectivePageColumns({ readingMode: "paginated", pageColumns: 2 }, viewportWidth, viewportHeight) === 2;
    const singlePageForFontSize = capabilities.supportsReflowSettings
      && isSinglePageForFontSize(settings, viewportWidth, viewportHeight);

    const themeLabels: Record<string, string> = {
      original: t("readerSettings.themeOriginal"),
      paper: t("readerSettings.themeSepia"),
      quiet: t("readerSettings.themeGray"),
      dark: t("readerSettings.themeDark"),
      "eye-care-green": t("readerSettings.themeEyeCareGreen"),
      custom: t("readerSettings.themeCustom"),
    };

    const themes = open
      ? getReaderThemes().map((item) => {
        const colors = getThemeStyles(item.id, settings.customTheme);
        return {
          id: item.id,
          label: themeLabels[item.id] ?? item.id,
          fillHex: colors.body,
          isDark: item.id === "dark" || item.id === "quiet",
        };
      })
      : [];

    const paraMode = paragraphStyleMode(settings);
    const paraExclusiveHint = paraMode === "neutral"
      ? ""
      : t(
        paraMode === "indent"
          ? "readerSettings.paragraphExclusive.indent"
          : "readerSettings.paragraphExclusive.spacing",
      );

    void syncNativeReaderTypographySheet({
      open,
      title: t("reader.typography"),
      closeLabel: t("common.close"),
      hasBookId: Boolean(bookId),
      onlyThisBook,
      onlyThisBookLabel: t("readerSettings.scope.onlyThisBook"),
      onlyThisBookHint: t(
        onlyThisBook
          ? "readerSettings.scope.onlyThisBookHintOn"
          : "readerSettings.scope.onlyThisBookHintOff",
      ),
      supportsContinuousScroll: capabilities.supportsContinuousScroll,
      supportsReflowSettings: capabilities.supportsReflowSettings,
      supportsWordMarkers: capabilities.supportsWordMarkers,
      readingMode: settings.readingMode,
      readingModeLabel: t("settings.layout.readingMode"),
      pageTurningLabel: t("readerSettings.pageTurning"),
      scrollingLabel: t("readerSettings.scrolling"),
      showPageColumns,
      pageColumns: settings.pageColumns,
      pageLayoutLabel: t("readerSettings.pageLayout"),
      singlePageLabel: t("readerSettings.singlePage"),
      twoPagesLabel: t("readerSettings.twoPages"),
      singlePageHint: showPageColumns && singlePageForFontSize ? t("readerSettings.singlePageForFontSize") : "",
      flowMenuLabel: settings.readingMode === "paginated"
        ? t("readerSettings.pageTurnAnimation")
        : t("readerSettings.chapterJoin"),
      flowMenuValue: settings.readingMode === "paginated"
        ? normalizePageTurnAnimationForDevice(settings.pageTurnAnimation)
        : settings.scrollChapterJoin,
      flowMenuOptions: open
        ? (settings.readingMode === "paginated"
          ? pageTurnAnimationOptions(t)
          : scrollChapterJoinOptions(t)
        ).map((opt) => ({ value: opt.value, label: opt.label }))
        : [],
      fontSize: settings.fontSize,
      fontSizeMin: FONT_SIZE_MIN,
      fontSizeMax: FONT_SIZE_MAX,
      fontSizeStep: fontSizeStepFor(isPhone),
      theme: settings.theme,
      themes,
      fontSectionLabel: t("readerSettings.font"),
      latinFontLabel: t("readerSettings.fontLatin"),
      latinFont: settings.font,
      latinFontOptions: open
        ? getReaderFontOptions(settings.font, t("readerSettings.fontUnavailable")).map((opt) => ({
          value: opt.value,
          label: opt.label,
        }))
        : [],
      cjkFontLabel: t("readerSettings.fontCjk"),
      cjkFont: settings.cjkFont,
      cjkFontOptions: open ? getReaderCjkFontOptions(t, settings.cjkFont, customFonts) : [],
      layoutSectionLabel: t("readerSettings.layout"),
      lineSpacingLabel: t("readerSettings.lineSpacing"),
      lineSpacingAuto: isAutoLineSpacing(settings.lineSpacing),
      lineSpacingValue: isAutoLineSpacing(settings.lineSpacing)
        ? AUTO_LINE_SPACING_THUMB
        : settings.lineSpacing,
      lineSpacingAutoLabel: t("readerSettings.lineSpacingAuto"),
      lineSpacingAutoHint: t("readerSettings.lineSpacingAutoHint"),
      charSpacingLabel: t("readerSettings.charSpacing"),
      charSpacing: settings.charSpacing,
      wordSpacingLabel: t("readerSettings.wordSpacing"),
      wordSpacing: settings.wordSpacing,
      marginsLabel: t("readerSettings.margins"),
      margins: settings.margins,
      paragraphSectionLabel: t("readerSettings.paragraph"),
      justifyLabel: t("readerSettings.justify"),
      justifyHint: t("readerSettings.justifyHint"),
      textJustification: settings.textJustification,
      paragraphSpacingLabel: t("readerSettings.paragraphSpacing"),
      paragraphSpacing: settings.paragraphSpacing,
      paragraphSpacingOptions: open
        ? PARAGRAPH_SPACING_VALUES.map((value) => ({
          value,
          label: t(`readerSettings.paragraphSpacing.${value}`),
        }))
        : [],
      firstLineIndentLabel: t("readerSettings.firstLineIndent"),
      firstLineIndentHint: t("readerSettings.firstLineIndentHint"),
      firstLineIndent: settings.firstLineIndent,
      paragraphExclusiveHint: paraExclusiveHint,
      wordMarkersSectionLabel: t("readerSettings.wordMarkers"),
      lookupMarkersLabel: t("readerSettings.lookupMarkers"),
      showLookupMarkers: settings.showLookupMarkers,
      newVocabMarkersLabel: t("readerSettings.newVocabMarkers"),
      showNewVocabMarkers: settings.showNewVocabMarkers,
      learningMarkersLabel: t("readerSettings.learningMarkers"),
      showLearningMarkers: settings.showLearningMarkers,
      learningSectionLabel: t("readerSettings.learning"),
      passiveVocabLabel: t("readerSettings.passiveVocab"),
      passiveVocabHint: passiveVocabAvailable
        ? t("readerSettings.passiveVocabHint")
        : t("readerSettings.passiveVocabUnavailable"),
      passiveVocabEnabled: passiveVocab?.enabled ?? false,
      passiveVocabAvailable,
      passiveVocabSettingsLabel: passiveVocabAvailable && onOpenPassiveVocabSettings
        ? t("readerSettings.passiveVocabSettings")
        : "",
      chapterEndHintLabel: t("readerSettings.chapterEndHint"),
      chapterEndHintDesc: settings.chapterEndReviewHint
        ? t("readerSettings.chapterEndHintDesc")
        : t("readerSettings.chapterEndHintDescOff"),
      chapterEndReviewHint: settings.chapterEndReviewHint,
      overrideCount: overrideStateKeys.length,
      overrideSectionLabel: t("readerSettings.scope.overrideCount", { count: overrideStateKeys.length }),
      overrideManageHint: t("readerSettings.scope.manageHint"),
      promoteLabel: t("readerSettings.scope.promote", { count: promotableKeys.length }),
      canPromote: Boolean(promotableKeys.length > 0 && onPromoteBookOverrides),
      restoreAllLabel: t("readerSettings.scope.restoreAll"),
      canRestore: Boolean(overrideStateKeys.length > 0 && onRestoreBookOverrides),
      scopeBusy,
      undoLabel: pendingUndo && isPendingUndoActionable(pendingUndo) ? pendingUndo.label : "",
      undoButtonLabel: t("common.undo"),
      canClearLookupMarks: Boolean(onClearLookupMarks),
      clearLookupMarksLabel: t("readerSettings.clearLookupMarks"),
      clearLookupMarksConfirm: t("readerSettings.clearLookupMarksConfirm"),
      clearLookupMarksActionLabel: t("readerSettings.clearLookupMarksAction"),
      cancelLabel: t("common.cancel"),
    });
  }, [
    bookId,
    capabilities,
    customFonts,
    onClearLookupMarks,
    onOpenPassiveVocabSettings,
    onPromoteBookOverrides,
    onRestoreBookOverrides,
    onlyThisBook,
    open,
    overrideStateKeys.length,
    passiveVocab?.enabled,
    passiveVocabAvailable,
    pendingUndo,
    promotableKeys.length,
    scopeBusy,
    settings,
    t,
  ]);

  return null;
});
