import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  BookmarkPlus,
  Check,
  CircleHelp,
  Copy,
  Highlighter,
  Languages,
  MessageCircleQuestion,
  AiMark,
  Share,
  StickyNote,
  MoreHorizontal,
} from "./icons.ts";
import { useTranslation } from "react-i18next";
import {
  READER_CONTEXT_MENU_KEY_EVENT,
  readerMenuActivationIndex,
  readerMenuFocusIndex,
  type ReaderContextMenuKeyDetail,
  type InteractionKind,
  type SerializableRect,
} from "./reader-interaction";
import DictionaryCard, { type DictionaryEntry } from "./DictionaryCard";
import {
  OFFLINE_PROMPT_DISMISSED_KEY,
  dictionaryFailureOf,
  type DictionaryFailure,
} from "./dictionary-failure";
import { useAnchoredPlacement } from "./use-anchored-placement";
import { useKeyLayer } from "./use-key-layer";
import { presencePortal } from "./presence";
import { SheetHostContext } from "./ui/sheet-recede";
import { isNodeInside, useOutsideDismiss } from "./outside-dismiss";
import {
  clickSpendsGlance,
  glanceCounts,
  glanceDefinition,
  newGlanceAttempt,
  GLANCE_DWELL_MS,
  GLANCE_SAFE_ATTR,
  type GlanceClickNode,
} from "./dictionary-glance";
import SpeakMenuRow from "./speech/SpeakMenuRow";
import { playbackDetaches } from "./speech/routing";
import {
  menuShortcut,
  readerMenuRows,
  reservedCopyShortcut,
  wordMenuLayout,
  type ReaderActionBinding,
  type ReaderMenuAction,
} from "./reader-bindings";
import { useSettings } from "../hooks/useSettings";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useIsNarrow } from "../hooks/useIsNarrow";

export type { ReaderMenuAction };

/**
 * One menu row. 36px under a mouse, 44px under a finger — the same floor every
 * other touch surface in the app uses, and the reason this menu needed the
 * `touch:` variant at all: a long press now opens it (see `long-press.ts`), so
 * it is a control a thumb has to hit rather than one a cursor points at.
 */
const MENU_ROW_CLASS = "flex h-[30px] touch:h-11 w-full items-center gap-3 rounded-[var(--radius-item)] px-3 text-left text-body touch:text-subhead font-medium text-text-primary hover:bg-accent-bg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** A button in the word menu's quick bar: icon plus a one-word label. */
const QUICK_ICON_CLASS = "flex h-8 touch:h-11 shrink-0 items-center justify-center gap-1 rounded-sm px-1.5 touch:px-2 text-caption touch:text-callout font-medium text-text-muted hover:bg-accent-bg hover:text-accent-text disabled:opacity-50 disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

interface ReaderContextMenuProps {
  anchorRect: SerializableRect;
  text: string;
  kind: InteractionKind;
  marked?: boolean;
  /**
   * The word is already in the vocabulary list, so the save row says so and
   * stops offering the action. Only the callers that know the answer before the
   * menu opens pass it — the reader's own menu does not ask.
   */
  saved?: boolean;
  hasBookWordMark?: boolean;
  markStateLoading?: boolean;
  showTranslate?: boolean;
  order?: ReaderMenuAction[];
  /** Read to print each row's shortcut. Empty means no row shows one. */
  bindings?: ReaderActionBinding[];
  /** Off hides every hint, including the ⌘C the copy row never had to earn. */
  showShortcuts?: boolean;
  onClose: () => void;
  onCopy: () => void;
  onShare?: () => void;
  onExplain: () => void;
  onQuote: () => void;
  onLookup: () => void;
  onNote?: () => void;
  onXray?: () => void;
  onTranslate: () => void;
  onSave: () => void;
  onToggleMark?: () => void;
  onRemoveBookWordMark?: () => void;
  /**
   * The reader read the dictionary entry and did nothing else — see
   * `dictionary-glance.ts` for the three conditions. Fired once per word, at
   * the moment the menu closes on it (or the reader clicks a second word).
   * Omitted by the reader for menus a glance cannot come from, e.g. a word
   * reached by dragging a selection rather than by a single click.
   */
  onGlance?: (definition: string) => void;
  customActions?: Array<{ id: `custom_${string}`; name: string }>;
  onCustomAction?: (id: `custom_${string}`) => void;
  /**
   * A tapped pregloss word: its in-sentence meaning, shown as one line under
   * the dictionary. `saved` is a vocabulary-list word, labelled 生词本 and
   * with no 「我会了」. `onKnow` says the reader knows it. `original` labels
   * the line as the Chinese a swap (中文替换) replaced. `sentence` switches to
   * the swapped-sentence layout (with optional 「讲整句」 and 「这句我会了」);
   * `wholeSentence` marks a whitespace/punctuation fallback targeting the
   * whole sentence rather than a single word.
   */
  gloss?: {
    text: string;
    saved: boolean;
    original?: boolean;
    sentence?: boolean;
    wholeSentence?: boolean;
    onExplainSentence?: () => void;
    onKnow?: () => void;
  };
  /** Looked up when `text` (an idiom) is not in the dictionary: the tapped word. */
  dictionaryFallback?: string;
}

export default function ReaderContextMenu({
  anchorRect,
  text,
  kind,
  marked = false,
  saved = false,
  hasBookWordMark = false,
  markStateLoading = false,
  showTranslate = false,
  order = ["primary", "ask-ai", "save", "highlight", "copy"],
  bindings = [],
  showShortcuts = true,
  onClose,
  onCopy,
  onShare,
  onExplain,
  onQuote,
  onLookup,
  onNote,
  onXray,
  onTranslate,
  onSave,
  onToggleMark,
  onRemoveBookWordMark,
  onGlance,
  customActions = [],
  onCustomAction,
  gloss,
  dictionaryFallback,
}: ReaderContextMenuProps) {
  const { t, i18n } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);
  // Every standalone component that needs a setting reads it this way — the
  // reader's own `useReaderSettingsSync` is out of reach from a component
  // this self-contained, and a generic key-value fetch here is cheap.
  const { settings: dictionarySettings, save: saveDictionarySetting } = useSettings();
  const isNarrow = useIsNarrow();
  const dictionaryEnabled = dictionarySettings.dictionary_lookup_enabled !== "false";
  // The card's closing line tells the reader to double-click. It may only say
  // so while double-click actually looks the word up — the same key
  // `TextBookReader` and `useReaderInteractions` gate the gesture on. Below the
  // breakpoint that setting is beside the point: there is no double-click to
  // switch off, and the line points at this menu's own 「Explain in context」
  // row instead, which is there whatever the setting says.
  const doubleClickLooksUp =
    isNarrow || dictionarySettings.double_click_quick_lookup !== "false";
  const [dictionaryEntry, setDictionaryEntry] = useState<DictionaryEntry | null>(null);
  const [dictionaryLoading, setDictionaryLoading] = useState(false);
  const [dictionaryFailure, setDictionaryFailure] = useState<DictionaryFailure | null>(null);
  const [offlineQueued, setOfflineQueued] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRowsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!moreOpen) return;
    // The card is placed again, and may be cut short, in the frame the rows
    // appear in; bring them into view in the one after.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => moreRowsRef.current?.scrollIntoView({ block: "nearest" }));
    });
    return () => cancelAnimationFrame(frame);
  }, [moreOpen]);
  // A new word starts folded, whatever the last one was left at.
  const [moreFor, setMoreFor] = useState(text);
  if (moreFor !== text) {
    setMoreFor(text);
    setMoreOpen(false);
  }
  // The quick bar keeps its one-word labels while they fit. When they do not
  // (a narrow phone, a large text size, a longer language) it drops to icons
  // only — names stay in title/aria-label — rather than widen the card or
  // spill past it. Measured, not keyed to a device. The width the labels need
  // is remembered, so showing icons only does not flip straight back.
  const quickBarRef = useRef<HTMLDivElement>(null);
  const labeledWidthRef = useRef(0);
  const [quickIconsOnly, setQuickIconsOnly] = useState(false);
  useLayoutEffect(() => {
    const bar = quickBarRef.current;
    if (!bar) return;
    const check = () => {
      if (!quickIconsOnly) labeledWidthRef.current = bar.scrollWidth;
      const next = labeledWidthRef.current > bar.clientWidth + 1;
      setQuickIconsOnly((current) => current === next ? current : next);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(bar);
    return () => observer.disconnect();
  });
  const offlinePromptDismissed =
    dictionarySettings[OFFLINE_PROMPT_DISMISSED_KEY] === "true";
  // Single click already opens this menu after the double-click grace period
  // (`cancelPendingWordClick` in useReaderInteractions.ts) has passed, so no
  // new gesture is introduced — this is one more row on a toolbar that was
  // already going to appear.
  const dictionaryQuery = !gloss?.wholeSentence && (kind === "word" || Boolean(gloss)) && dictionaryEnabled
    ? text
    : null;
  const fallbackQuery = dictionaryQuery && dictionaryFallback
    && dictionaryFallback.toLowerCase() !== dictionaryQuery.toLowerCase()
    ? dictionaryFallback
    : null;

  useEffect(() => {
    setDictionaryEntry(null);
    setDictionaryFailure(null);
    setOfflineQueued(false);
    setDictionaryLoading(Boolean(dictionaryQuery));
    if (!dictionaryQuery) return;
    let cancelled = false;
    // An idiom is tried whole first, then as the word under the finger.
    invoke<DictionaryEntry>("dictionary_lookup_word", { word: dictionaryQuery })
      .catch((error: unknown) => {
        if (!fallbackQuery) throw error;
        return invoke<DictionaryEntry>("dictionary_lookup_word", { word: fallbackQuery });
      })
      .then((entry) => {
        if (!cancelled) setDictionaryEntry(entry);
      })
      .catch((error: unknown) => {
        // A genuine not-found, or a failure with no usable fallback. The card
        // stays and says so: collapsing it here would move the whole menu a
        // second time, which is the jump the skeleton exists to avoid.
        if (cancelled) return;
        setDictionaryEntry(null);
        setDictionaryFailure(dictionaryFailureOf(error, navigator.onLine));
      })
      .finally(() => {
        if (!cancelled) setDictionaryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dictionaryQuery, fallbackQuery]);

  // The running account for the word currently on the card. Mutated by the
  // three effects below rather than held in state: nothing here is rendered,
  // and a re-render per timer tick would re-measure and re-position the menu.
  const glanceRef = useRef(newGlanceAttempt());
  const onGlanceRef = useRef(onGlance);
  useEffect(() => {
    onGlanceRef.current = onGlance;
  });

  // Settlement. Runs when the menu unmounts and when the reader clicks a
  // second word without closing the first — both are "the menu closed on this
  // word" as far as the account is concerned. Declared before the two effects
  // that write to the account so that on a word change React resets it here
  // before either of them touches the new one.
  useEffect(() => {
    if (!dictionaryQuery) return;
    const attempt = (glanceRef.current = newGlanceAttempt());
    return () => {
      if (glanceCounts(attempt)) onGlanceRef.current?.(attempt.definition);
    };
  }, [dictionaryQuery]);

  // The dwell clock. Starts only once a real entry is on screen — the skeleton
  // is not a definition, and neither is 词典里没有这个词.
  useEffect(() => {
    if (dictionaryLoading || !dictionaryEntry) return;
    const attempt = glanceRef.current;
    attempt.definition = glanceDefinition(dictionaryEntry);
    const timer = window.setTimeout(() => {
      attempt.dwelt = true;
    }, GLANCE_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [dictionaryEntry, dictionaryLoading]);

  // Did the reader go on to do something else? Listened for in the capture
  // phase, because the row's own handler closes the menu and the account has
  // to be marked before it does. Keyboard activation arrives here too — the
  // menu's shortcut handling clicks the row rather than calling it.
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || !dictionaryQuery) return;
    const noteAction = (event: MouseEvent) => {
      const path: GlanceClickNode[] = [];
      for (let node = event.target as Element | null; node && node !== menu; node = node.parentElement) {
        path.push({
          isMenuItem: node.getAttribute("role") === "menuitem",
          glanceSafe: node.hasAttribute(GLANCE_SAFE_ATTR),
        });
      }
      if (clickSpendsGlance(path)) glanceRef.current.spent = true;
    };
    menu.addEventListener("click", noteAction, true);
    return () => menu.removeEventListener("click", noteAction, true);
  }, [dictionaryQuery]);

  const sheetHost = useContext(SheetHostContext);
  const customActionIds = customActions.map((action) => action.id);
  const customActionKey = customActionIds.join(",");
  const actions = useMemo(
    () => readerMenuRows(order, {
      showTranslate,
      canToggleMark: Boolean(onToggleMark),
      canShare: Boolean(onShare),
      customActionIds: customActionKey ? customActionKey.split(",") : [],
    }),
    [customActionKey, onShare, onToggleMark, order, showTranslate],
  );

  useOutsideDismiss({
    open: true,
    contains: (target) => isNodeInside(menuRef.current, target),
    onDismiss: onClose,
  });

  useKeyLayer(true, { onEscape: onClose });

  useEffect(() => {
    // Moving focus on mount hides WebKit's native reader selection.
    const handleMenuKey = (key: string, shiftKey = false, modified = false) => {
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("[role='menuitem']:not(:disabled)") ?? []);
      if (key === "Escape") {
        onClose();
        return true;
      }
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const activation = readerMenuActivationIndex(key, current, items.length, modified);
      if (activation !== null) {
        // Enter with nothing focused runs the menu's default row — the word
        // menu's AI explanation, which sits under its quick-action icons.
        const preferred = menuRef.current?.querySelector<HTMLButtonElement>("[data-menu-default]:not(:disabled)");
        (preferred ?? items[activation])?.click();
        return true;
      }
      const next = readerMenuFocusIndex(key, current, items.length, shiftKey, modified);
      if (next === null) return false;
      items[next]?.focus();
      return true;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!handleMenuKey(
        event.key,
        event.shiftKey,
        event.altKey || event.ctrlKey || event.metaKey,
      )) return;
      event.preventDefault();
    };
    const handleReaderKey = (event: Event) => {
      const detail = (event as CustomEvent<ReaderContextMenuKeyDetail>).detail;
      if (handleMenuKey(detail.key, detail.shiftKey, detail.modified)) detail.handled = true;
    };
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener(READER_CONTEXT_MENU_KEY_EVENT, handleReaderKey);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener(READER_CONTEXT_MENU_KEY_EVENT, handleReaderKey);
    };
  }, [onClose]);

  // Beside the selection when there is room on either side, under or over it
  // when there is not — and never under the window's own chrome: the iPhone
  // status bar and home indicator, the macOS traffic lights. The rule is the
  // shared one every text-anchored card uses (`anchored-placement.ts`).
  // A fingertip's selection has a handle at each end, outside the text's box.
  const coarsePointer = useCoarsePointer();
  useAnchoredPlacement(menuRef, anchorRect, {
    side: "right",
    gap: coarsePointer ? 20 : undefined,
    growFromAnchor: true,
    keepClear: true,
  });

  const primaryIsLookup = kind !== "passage";
  const definitions: Record<string, { label: string; icon: typeof AiMark; run: () => void }> = {
    primary: {
      // One label for all three kinds now: word/phrase/passage used to say
      // 查词/释义/解读, which read as three different actions. They were
      // always the same AI call (`onLookup`/`onExplain` differ only in
      // whether the reader has a selection) — 查词 itself now names the new,
      // free, single-click dictionary layer below instead.
      label: t("contextMenu.explain", { defaultValue: "解释" }),
      icon: AiMark,
      run: primaryIsLookup ? onLookup : onExplain,
    },
    "ask-ai": {
      label: t("contextMenu.askAi", { defaultValue: "讨论这句" }),
      icon: MessageCircleQuestion,
      run: onQuote,
    },
    save: {
      label: saved
        ? t("contextMenu.saved", { defaultValue: "已在生词本" })
        : t("contextMenu.save", { defaultValue: "加入生词本" }),
      icon: saved ? Check : BookmarkPlus,
      run: onSave,
    },
    highlight: {
      label: marked
        ? kind === "word"
          ? t("contextMenu.removeCurrentMark", { defaultValue: "取消当前标记" })
          : t("contextMenu.removeHighlight", { defaultValue: "取消划线" })
        : t("contextMenu.mark", { defaultValue: "划线" }),
      icon: Highlighter,
      run: onToggleMark ?? (() => {}),
    },
    translate: {
      label: t("contextMenu.translateOnly", { defaultValue: "仅翻译" }),
      icon: Languages,
      run: onTranslate,
    },
    copy: {
      label: t("contextMenu.copy"),
      icon: Copy,
      run: onCopy,
    },
    share: {
      label: t("contextMenu.share"),
      icon: Share,
      run: onShare ?? (() => {}),
    },
    ...Object.fromEntries(customActions.map((action) => [action.id, {
      label: action.name,
      icon: AiMark,
      run: () => onCustomAction?.(action.id),
    }])),
  };

  // Driven by the query, not by its result: the card is up before the lookup
  // resolves, so the menu never changes width or position mid-flight.
  const showDictionary = dictionaryQuery !== null;
  // The card carries its own pronounce button beside the word, so the row
  // below would be a duplicate.
  const speakInCard = showDictionary && actions.includes("speak");
  // A looked-up word gets the short menu: the card answers the question, one
  // row offers the AI explanation, three icons cover what people do next, and
  // the rest waits behind 「更多」. A phrase or passage keeps the full list.
  const layout = showDictionary ? wordMenuLayout(actions) : null;

  const shortcutFor = (action: ReaderMenuAction) => {
    const shortcut = showShortcuts ? menuShortcut(bindings, action, kind, i18n.language) : null;
    // A binding wins over ⌘C. Both really do copy, but the one the reader
    // chose is the more useful of the two to print — and ⌘C is reserved, so
    // it can never turn out to belong to some other row.
    return shortcut
      ?? (showShortcuts && action === "copy" ? reservedCopyShortcut(i18n.language) : null);
  };
  // The bar has room for a word each, not a phrase: 加入生词本 says 生词本.
  const quickLabel = (action: ReaderMenuAction, full: string) => {
    if (action === "save") return saved ? t("contextMenu.quick.saved") : t("contextMenu.quick.save");
    if (action === "ask-ai") return t("contextMenu.quick.discuss");
    return full;
  };
  const rowDisabled = (action: ReaderMenuAction) =>
    (action === "highlight" && markStateLoading) || (action === "save" && saved);
  const showRemoveBookWordMark = kind === "word" && marked && hasBookWordMark && Boolean(onRemoveBookWordMark);

  const removeBookWordMarkRow = (
    <button
      key="remove-book-word-mark"
      type="button"
      role="menuitem"
      onClick={onRemoveBookWordMark}
      className={MENU_ROW_CLASS}
    >
      <Highlighter size={16} className="shrink-0 text-text-muted" />
      <span className="min-w-0 flex-1 truncate">
        {t("contextMenu.removeBookWordMark", { defaultValue: "取消全书同词标记" })}
      </span>
    </button>
  );

  const renderRow = (action: ReaderMenuAction, options: { isDefault?: boolean; withBookWordMark?: boolean } = {}) => {
    const hint = shortcutFor(action);
    // Owns its own playback and accent toggle, so it needs no wiring from
    // the reader and does not dismiss the menu when used.
    if (action === "speak") {
      if (speakInCard) return null;
      return (
        <SpeakMenuRow
          key={action}
          text={text}
          kind={kind}
          shortcut={hint}
          // Same rule the player uses to decide whether this row may still
          // cancel the audio, so the menu never closes on a playback that
          // dies with it.
          onHandOff={playbackDetaches(kind) ? onClose : undefined}
        />
      );
    }
    const definition = definitions[action];
    if (!definition) return null;
    const Icon = definition.icon;
    return (
      <div key={action}>
        <button
          type="button"
          role="menuitem"
          onClick={definition.run}
          data-menu-default={options.isDefault ? "" : undefined}
          disabled={rowDisabled(action)}
          aria-busy={action === "highlight" && markStateLoading ? true : undefined}
          className={`${MENU_ROW_CLASS} disabled:opacity-50 ${
            action === "save" && saved ? "disabled:cursor-default" : "disabled:cursor-wait"
          }`}
        >
          <Icon size={16} className="shrink-0 text-text-muted" />
          <span className="min-w-0 flex-1 truncate">{definition.label}</span>
          {hint ? <span className="shrink-0 text-caption text-text-muted">{hint}</span> : null}
        </button>
        {options.withBookWordMark && action === "highlight" && showRemoveBookWordMark && removeBookWordMarkRow}
      </div>
    );
  };

  const noteRow = onNote ? (
    <button
      key="note"
      type="button"
      role="menuitem"
      onClick={onNote}
      className={MENU_ROW_CLASS}
    >
      <StickyNote size={16} className="shrink-0 text-text-muted" />
      <span className="min-w-0 flex-1 truncate">{t("readerNotes.menuAction")}</span>
    </button>
  ) : null;
  const xrayRow = onXray ? (
    <button
      key="xray"
      type="button"
      role="menuitem"
      onClick={onXray}
      className={MENU_ROW_CLASS}
    >
      <CircleHelp size={16} className="shrink-0 text-text-muted" />
      <span className="min-w-0 flex-1 truncate">{t("readerXray.menuAction")}</span>
    </button>
  ) : null;

  const hasMore = layout !== null && (
    layout.more.some((action) => action !== "speak" || !speakInCard)
    || noteRow !== null
    || xrayRow !== null
    || showRemoveBookWordMark
  );

  // The width cap below is a `max-w`, not a narrower fixed width under
  // `touch:`: 300px already fits a 390px phone, and only the smallest viewports
  // have to give any of it back. The positioner measures `offsetWidth`, so a
  // menu the cap has shrunk is still placed against its real box.
  const menu = (
    <div
      ref={menuRef}
      role="menu"
      aria-label={text}
      className={`motion-pop surface-menu fixed flex flex-col z-(--layer-popover) max-h-[calc(100dvh-var(--spacing-safe-top)-var(--spacing-safe-bottom)-16px)] max-w-[calc(100vw-16px)] overflow-y-auto ${showDictionary || gloss?.wholeSentence ? "w-[300px]" : "w-[220px]"}`}
      style={{ left: anchorRect.right, top: anchorRect.bottom + 8 }}
    >
      {/* Cut short on a small phone, the card scrolls what the word means and
          keeps its buttons in reach; with a longer list it scrolls as one
          (`.menu-body` in index.css). */}
      <div className="menu-body min-h-0" data-pinned={layout && !moreOpen ? "" : undefined}>
      <div>
      {showDictionary ? (
        <DictionaryCard
          word={text}
          loading={dictionaryLoading}
          entry={dictionaryEntry}
          showSpeak={speakInCard}
          showAiHint={doubleClickLooksUp && (!isNarrow || layout?.lead === "primary")}
          failure={dictionaryFailure}
          offlineOffer={
            dictionaryFailure?.offerDownload && !offlinePromptDismissed
              ? {
                  queued: offlineQueued,
                  onDownload: () => {
                    setOfflineQueued(true);
                    void invoke("offline_dictionary_download").catch(() => setOfflineQueued(false));
                  },
                  onDismiss: () => {
                    void saveDictionarySetting(OFFLINE_PROMPT_DISMISSED_KEY, "true").catch(() => {});
                  },
                }
              : null
          }
        />
      ) : null}
      {gloss ? (
        gloss.sentence ? (
          <div data-menu-gloss="" className="mx-2 mb-1 rounded-item bg-bg-input px-2.5 py-1.5">
            <div className="flex items-start gap-2">
              <span className="shrink-0 pt-px text-caption text-text-muted">
                {t("contextMenu.gloss.original")}
              </span>
              <span className="min-w-0 flex-1 text-callout leading-5 text-text-primary">{gloss.text}</span>
            </div>
            {(gloss.onExplainSentence || (!gloss.saved && gloss.onKnow)) ? (
              <div className="mt-1.5 flex flex-wrap items-center gap-1 border-t border-border-light pt-1.5">
                {gloss.onExplainSentence ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-weave-sentence-explain=""
                    onClick={gloss.onExplainSentence}
                    className="flex h-7 touch:h-11 shrink-0 items-center gap-1 rounded-sm px-1.5 touch:px-2 text-caption touch:text-body font-medium text-text-muted hover:bg-accent-bg hover:text-accent-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <AiMark size={14} className="shrink-0" />
                    {t("contextMenu.gloss.explainSentence")}
                  </button>
                ) : null}
                {!gloss.saved && gloss.onKnow ? (
                  <button
                    type="button"
                    role="menuitem"
                    data-weave-sentence-know=""
                    onClick={gloss.onKnow}
                    className="ml-auto flex h-7 touch:h-11 shrink-0 items-center gap-1 rounded-sm px-1.5 touch:px-2 text-caption touch:text-body font-medium text-text-muted hover:bg-accent-bg hover:text-accent-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  >
                    <Check size={14} className="shrink-0" />
                    {t("contextMenu.gloss.knowSentence")}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : (
          <div data-menu-gloss="" className="mx-2 mb-1 flex items-start gap-2 rounded-[var(--radius-item)] bg-bg-input px-2.5 py-1.5">
            <span className="shrink-0 pt-px text-caption text-text-muted">
              {gloss.saved
                ? t("contextMenu.gloss.saved")
                : gloss.original ? t("contextMenu.gloss.original") : t("contextMenu.gloss.inSentence")}
            </span>
            <span className="min-w-0 flex-1 text-callout leading-5 text-text-primary">{gloss.text}</span>
            {!gloss.saved && gloss.onKnow ? (
              <button
                type="button"
                role="menuitem"
                onClick={gloss.onKnow}
                className="flex shrink-0 items-center gap-1 rounded-sm px-1.5 text-caption font-medium text-text-muted hover:bg-accent-bg hover:text-accent-text"
              >
                <Check size={14} className="shrink-0" />
                {t("contextMenu.gloss.know")}
              </button>
            ) : null}
          </div>
        )
      ) : null}
      </div>
      <div>
      {layout ? (
        <>
          {layout.lead ? renderRow(layout.lead, { isDefault: true }) : null}
          {layout.quick.length > 0 || hasMore ? (
            <div ref={quickBarRef} data-quick-bar="" className="mx-1 flex items-center gap-0.5 px-1 pt-0.5">
              {layout.quick.map((action) => {
                const definition = definitions[action];
                const Icon = definition.icon;
                const hint = shortcutFor(action);
                const title = hint ? `${definition.label} (${hint})` : definition.label;
                return (
                  <button
                    key={action}
                    type="button"
                    role="menuitem"
                    onClick={definition.run}
                    disabled={rowDisabled(action)}
                    aria-busy={action === "highlight" && markStateLoading ? true : undefined}
                    aria-label={definition.label}
                    title={title}
                    className={QUICK_ICON_CLASS}
                  >
                    <Icon size={16} className="shrink-0" />
                    {quickIconsOnly ? null : <span>{quickLabel(action, definition.label)}</span>}
                  </button>
                );
              })}
              {hasMore ? (
                <button
                  type="button"
                  role="menuitem"
                  aria-expanded={moreOpen}
                  aria-label={t("contextMenu.more")}
                  title={t("contextMenu.more")}
                  onClick={() => setMoreOpen((open) => !open)}
                  {...{ [GLANCE_SAFE_ATTR]: "" }}
                  className={`${QUICK_ICON_CLASS} ml-auto`}
                >
                  <MoreHorizontal size={16} className="shrink-0" />
                </button>
              ) : null}
            </div>
          ) : null}
          {moreOpen ? (
            <div ref={moreRowsRef} className="mt-1 border-t border-border-light pt-1">
              {noteRow}
              {xrayRow}
              {layout.more.map((action) => renderRow(action))}
              {showRemoveBookWordMark ? removeBookWordMarkRow : null}
            </div>
          ) : null}
        </>
      ) : (
        <>
          {noteRow}
          {xrayRow}
          {actions.map((action) => renderRow(action, { withBookWordMark: true }))}
        </>
      )}
      </div>
      </div>
    </div>
  );
  // Text in a popover or a sheet opens this menu too, and both are on its own
  // layer: whichever comes later in the document is on top. The box the sheets
  // go into is last, so the menu joins them there.
  return sheetHost ? presencePortal(menu, sheetHost) : menu;
}
