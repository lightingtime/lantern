import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Presence, usePresenceState } from "./presence";
import {
  AppWindow,
  ArrowUpDown,
  BookMarked,
  BookOpen,
  CheckCircle2,
  CircleDashed,
  FolderPlus,
  FolderMinus,
  Pencil,
  Database,
  Info,
  Trash2,
  ChevronRight,
  Plus,
  Check,
} from "./icons.ts";
import { invoke } from "@tauri-apps/api/core";
import { useCollections, type Collection } from "../hooks/useCollections";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import { useTranslation } from "react-i18next";
import { deriveBookIndexState, type BookIndexState, type IndexDetails } from "./index-state";
import { anchorTransformOrigin } from "./motion";
import { isPaletteRowActivation } from "./command-palette/palette-model";
import { platform } from "../services/platform";
import type { ChapterChoice } from "../hooks/useShelfAutoStatus";
import { useChapterChoice } from "../hooks/usePrepareBook";
import { choosePrepareRow, prepareRows, type PrepareMenu } from "../utils/prepareRows";
import PrepareBookSubmenu, { PREPARE_SUBMENU_WIDTH } from "./PrepareBookSubmenu";
import type { ChromeRect } from "../services/native-ios-chrome/core";
import {
  buildBookContextMenuNodes,
  dispatchBookContextMenuAction,
  presentNativeContextMenu,
  promptNewCollectionName,
  shouldUseNativeMenus,
} from "../services/native-ios-chrome/menus";

type Submenu = "collections" | "prepare";

/** Fixed widths of the submenus — set on the elements too. */
const SUBMENU_WIDTH: Record<Submenu, number> = { collections: 200, prepare: PREPARE_SUBMENU_WIDTH };

/** How close to the viewport edge the clamped submenu is allowed to sit. */
const SUBMENU_EDGE_GAP = 8;

/** The row a submenu comes out of: hover under a cursor, tap under a finger. */
function SubmenuTrigger({ which, open, onPress, onEnter, onLeave, children }: {
  which: Submenu;
  open: boolean;
  onPress: () => void;
  onEnter?: () => void;
  onLeave?: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      data-submenu-trigger={which}
      aria-expanded={open}
      onClick={onPress}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      className={`flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer transition-colors ${open ? "bg-accent-bg" : "hover:bg-accent-bg"}`}
    >
      {children}
    </button>
  );
}

interface BookContextMenuProps {
  x: number;
  y: number;
  bookId: string;
  bookStatus: string;
  /** Static viewport rect of the book cover for native iOS lift preview. */
  anchorRect?: ChromeRect;
  /** Local cover path or data URI for native iOS P5-1 cover lift preview. */
  coverPath?: string | null;
  bookTitle?: string;
  bookAuthor?: string;
  activeCollectionId?: string;
  onClose: () => void;
  /** Shown only where a second window can exist. */
  onOpenInNewWindow?: () => void;
  onViewDetails: () => void;
  /** 「整理这本书」: the whole book, or some of its chapters. */
  prepare?: PrepareMenu;
  onMarkFinished: () => void;
  onMarkReading: () => void;
  onMarkUnread: () => void;
  onEditInfo: () => void;
  onManageIndex: () => void;
  onDelete: () => void;
  onBooksChanged?: () => void;
  /**
   * Enter the shelf's arranging mode. Touch only: a mouse drags a book where
   * it is, a finger cannot (the press is already the long-press that opened
   * this menu), so the menu is the way in.
   */
  onArrange?: () => void;
}

export default function BookContextMenu({
  x,
  y,
  bookId,
  bookStatus,
  anchorRect,
  coverPath,
  bookTitle,
  bookAuthor,
  activeCollectionId,
  onClose,
  onOpenInNewWindow,
  onViewDetails,
  prepare,
  onMarkFinished,
  onMarkReading,
  onMarkUnread,
  onEditInfo,
  onManageIndex,
  onDelete,
  onBooksChanged,
  onArrange,
}: BookContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [submenu, setSubmenu] = useState<Submenu | null>(null);
  const [newName, setNewName] = useState("");
  const [creatingNew, setCreatingNew] = useState(false);
  const { collections, create, addBook, removeBook } = useCollections();
  const { t, i18n } = useTranslation();
  const useNative = shouldUseNativeMenus();
  const presenceState = usePresenceState();
  // A finger has no hover, so the collections row cannot be a hover trigger on
  // a phone — and it cannot be *both* either: WebKit's post-tap compatibility
  // burst fires `mouseover` and `click` at the same element, so a row that
  // opened on hover and toggled on click would open and close on one tap.
  // Each pointer kind therefore gets exactly one of the two.
  const coarsePointer = useCoarsePointer();
  const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  // One each: while one submenu leaves, the other is there already.
  const submenuRefs = useRef<Record<Submenu, HTMLDivElement | null>>({ collections: null, prepare: null });
  const inSubmenu = (node: Node | null) =>
    Object.values(submenuRefs.current).some((element) => element?.contains(node));
  // Where the clamp above actually put the menu. Kept rather than re-measured
  // so the submenu can be placed against it without a `getBoundingClientRect`,
  // which would read the menu mid-entry-animation if the pointer reaches the
  // collections row inside the first frames.
  const placement = useRef({ left: x, top: y });
  // The same reading the index modal opens on, so the menu can say whether
  // it's worth opening at all. Until it arrives the item keeps its plain
  // label rather than flashing a state it hasn't checked.
  const [indexState, setIndexState] = useState<BookIndexState | null>(null);

  useEffect(() => {
    // The row this feeds is hidden entirely when the platform can't configure
    // an index (see the button below) — no point reading its state.
    if (!platform.hasEmbeddingIndex) return;
    let disposed = false;
    invoke<IndexDetails>("ai_index_details", { bookId })
      .then((details) => { if (!disposed) setIndexState(deriveBookIndexState(details)); })
      .catch(() => {});
    return () => { disposed = true; };
  }, [bookId]);

  const choice = useChapterChoice(prepare && !useNative ? bookId : null);

  useEffect(() => {
    if (useNative) return;
    // `pointerdown`, not `mousedown`, and the difference is the whole gesture
    // on a phone. This menu opens from a long press while the finger is still
    // down; the press ends with a `touchend`, and WebKit answers that with a
    // synthetic `mouseover → mousedown → mouseup → click` burst aimed at the
    // cover underneath. A `mousedown` listener reads that burst as "pressed
    // outside" and closes the menu in the same frame the finger lifts —
    // deterministically, not now and then. Pointer events are generated from
    // the touch itself and have no compatibility burst, so the only
    // `pointerdown` this ever sees is a real second press.
    const handlePressOutside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (Object.values(submenuRefs.current).some((element) => element?.contains(target))) return;
      onClose();
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("pointerdown", handlePressOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("pointerdown", handlePressOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [onClose, useNative]);

  // Clamp main menu position to viewport, then grow it out of the cursor.
  // Layout size rather than the rendered rect: the menu is mid-scale on the
  // frame this runs, and a rect would measure the smaller, in-flight box.
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const left = x + width > window.innerWidth ? x - width : x;
    const top = y + height > window.innerHeight ? y - height : y;
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
    placement.current = { left, top };
    anchorTransformOrigin(element, { x, y }, { left, top });
  }, [x, y]);

  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
    };
  }, []);

  const statusLabel =
    bookStatus === "reading"
      ? t("bookMenu.currentlyReading")
      : bookStatus === "finished"
        ? t("bookMenu.finished")
        : t("bookMenu.notStarted");

  const nativeDepsRef = useRef({
    x,
    y,
    bookId,
    bookStatus,
    statusLabel,
    anchorRect,
    coverPath,
    bookTitle,
    bookAuthor,
    activeCollectionId,
    collections,
    indexState,
    t,
    language: i18n.language,
    onClose,
    onOpenInNewWindow,
    onViewDetails,
    prepare,
    onMarkFinished,
    onMarkReading,
    onMarkUnread,
    onEditInfo,
    onManageIndex,
    onDelete,
    onBooksChanged,
    onArrange,
    create,
    addBook,
    removeBook,
  });
  useLayoutEffect(() => {
    nativeDepsRef.current = {
      x,
      y,
      bookId,
      bookStatus,
      statusLabel,
      anchorRect,
      coverPath,
      bookTitle,
      bookAuthor,
      activeCollectionId,
      collections,
      indexState,
      t,
      language: i18n.language,
      onClose,
      onOpenInNewWindow,
      onViewDetails,
      prepare,
      onMarkFinished,
      onMarkReading,
      onMarkUnread,
      onEditInfo,
      onManageIndex,
      onDelete,
      onBooksChanged,
      onArrange,
      create,
      addBook,
      removeBook,
    };
  });

  useEffect(() => {
    if (!useNative || presenceState === "closing") return;
    let disposed = false;

    void (async () => {
      const current = nativeDepsRef.current;
      let activeCollections = current.collections;
      if (activeCollections.length === 0) {
        try {
          activeCollections = await invoke<Collection[]>("list_collections");
        } catch {
          activeCollections = [];
        }
      }
      // The menu does not wait long for the numbers; without them it still
      // has the whole book.
      const chapterChoice = current.prepare
        ? await Promise.race([
          invoke<ChapterChoice>("get_book_chapter_choice", { bookId: current.bookId }).catch(() => null),
          new Promise<null>((resolve) => { setTimeout(() => resolve(null), 400); }),
        ])
        : null;
      if (disposed) return;

      const nodes = buildBookContextMenuNodes({
        bookStatus: current.bookStatus,
        statusLabel: current.statusLabel,
        collections: activeCollections,
        activeCollectionId: current.activeCollectionId,
        hasOpenInNewWindow: Boolean(platform.hasWindow && current.onOpenInNewWindow),
        prepareRows: current.prepare
          ? prepareRows(current.prepare.view, chapterChoice, current.t, current.language)
          : [],
        hasArrange: Boolean(current.onArrange),
        hasEmbeddingIndex: platform.hasEmbeddingIndex,
        labels: {
          openInNewWindow: current.t("bookMenu.openInNewWindow"),
          viewDetails: current.t("bookMenu.viewDetails"),
          prepareBook: current.t("bookMenu.prepareBook"),
          arrange: current.t("bookMenu.arrange"),
          currentlyReading: current.t("bookMenu.currentlyReading"),
          markFinished: current.t("bookMenu.markFinished"),
          markUnread: current.t("bookMenu.markUnread"),
          editInfo: current.t("bookMenu.editInfo"),
          aiIndex: current.indexState
            ? current.t("bookMenu.aiIndexWithState", {
                state: current.t(`indexManager.stateShort.${current.indexState}`),
              })
            : current.t("bookMenu.aiIndex"),
          addToCollection: current.t("bookMenu.addToCollection"),
          noCollections: current.t("bookMenu.noCollections"),
          newCollection: current.t("bookMenu.newCollection"),
          removeFromCollection: current.t("bookMenu.removeFromCollection"),
          deleteBook: current.t("bookMenu.deleteBook"),
        },
      });

      const result = await presentNativeContextMenu({
        anchorRect: current.anchorRect ?? { x: current.x, y: current.y, width: 1, height: 1 },
        coverPath: current.coverPath ?? null,
        title: current.bookTitle,
        author: current.bookAuthor,
        nodes,
      });
      if (disposed) return;

      const latest = nativeDepsRef.current;
      await dispatchBookContextMenuAction(result.actionId, {
        onClose: latest.onClose,
        onOpenInNewWindow: latest.onOpenInNewWindow,
        onViewDetails: latest.onViewDetails,
        onPrepareRow: (id) => {
          if (latest.prepare) choosePrepareRow(id, latest.bookId, latest.prepare, chapterChoice, latest.onClose);
        },
        onArrange: latest.onArrange,
        onMarkReading: latest.onMarkReading,
        onMarkFinished: latest.onMarkFinished,
        onMarkUnread: latest.onMarkUnread,
        onEditInfo: latest.onEditInfo,
        onManageIndex: latest.onManageIndex,
        onAddToCollection: async (collectionId) => {
          await latest.addBook(collectionId, latest.bookId);
          latest.onBooksChanged?.();
          latest.onClose();
        },
        onCreateCollection: async (name) => {
          const collection = await latest.create(name);
          await latest.addBook(collection.id, latest.bookId);
          latest.onBooksChanged?.();
          latest.onClose();
        },
        onRemoveFromCollection: async () => {
          if (!latest.activeCollectionId) {
            latest.onClose();
            return;
          }
          await latest.removeBook(latest.activeCollectionId, latest.bookId);
          latest.onBooksChanged?.();
          latest.onClose();
        },
        onDelete: latest.onDelete,
        promptNewCollection: () =>
          promptNewCollectionName({
            title: latest.t("bookMenu.newCollection"),
            placeholder: latest.t("bookMenu.collectionPlaceholder"),
            cancel: latest.t("common.cancel"),
            confirm: latest.t("common.confirm"),
          }),
      });
    })();

    return () => {
      disposed = true;
    };
  }, [useNative, presenceState, bookId, x, y]);

  const handleAddToCollection = async (collectionId: string) => {
    await addBook(collectionId, bookId);
    onBooksChanged?.();
    onClose();
  };

  const handleRemoveFromCollection = async () => {
    if (!activeCollectionId) return;
    await removeBook(activeCollectionId, bookId);
    onBooksChanged?.();
    onClose();
  };

  const handleCreateAndAdd = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const collection = await create(trimmed);
    await addBook(collection.id, bookId);
    onBooksChanged?.();
    onClose();
  };

  // A pointer that drifts off while the reader types must not take the
  // field away: then only a press outside or Escape closes.
  const typing = () => inSubmenu(document.activeElement) && document.activeElement instanceof HTMLInputElement;
  const keepSubmenu = () => {
    if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
  };
  const leaveSubmenu = () => {
    keepSubmenu();
    hoverTimeoutRef.current = setTimeout(() => { if (!typing()) setSubmenu(null); }, 150);
  };
  const openSubmenu = (which: Submenu) => {
    keepSubmenu();
    if (!typing()) setSubmenu(which);
  };

  // Compute submenu position
  const [submenuStyle, setSubmenuStyle] = useState<React.CSSProperties>({ left: x, top: y });
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!submenu || !element) return;
    const width = SUBMENU_WIDTH[submenu];
    const { left, top: menuTop } = placement.current;
    const right = left + element.offsetWidth;
    // `offsetTop` is measured inside the menu, which is the row's offset
    // parent — the same reason it survives the entry animation that a
    // viewport-relative rect would not.
    const trigger = element.querySelector<HTMLElement>(`[data-submenu-trigger=${submenu}]`);
    // The first row beside the row it came out of (6 is the menu's padding).
    const top = menuTop + (trigger?.offsetTop ?? 0) - (submenu === "prepare" ? 6 : 0);
    const height = submenuRefs.current[submenu]?.offsetHeight ?? 0;
    const opensLeft = right + width > window.innerWidth;
    // Clamped, because on a phone neither side fits: a 220px menu opened under
    // a finger near the left edge leaves less than 200px to its right, and
    // flipping it left puts it off the screen entirely. A desktop window is
    // always wide enough for one side or the other, so the clamp never bites
    // there.
    const unclampedLeft = opensLeft ? left - width : right;
    setSubmenuStyle({
      left: Math.max(SUBMENU_EDGE_GAP, Math.min(unclampedLeft, window.innerWidth - width - SUBMENU_EDGE_GAP)),
      top: Math.max(SUBMENU_EDGE_GAP, Math.min(top, window.innerHeight - height - SUBMENU_EDGE_GAP)),
      width,
      // Unfolds from the edge it is attached to, so it reads as coming out of
      // the parent menu rather than appearing beside it.
      transformOrigin: opensLeft ? "right top" : "left top",
    });
  }, [submenu, choice, x, y]);

  if (useNative) return null;

  return (
    <>
      <div
        ref={menuRef}
        className="motion-pop surface-menu menu-dense fixed z-50 w-[220px]"
        style={{ left: x, top: y }}
      >
        {/* Status indicator */}
        <button
          className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-default"
        >
          <BookOpen size={16} className="text-text-muted" />
          <span className="flex-1 text-body font-medium text-text-muted tracking-[-0.08px]">
            {statusLabel}
          </span>
        </button>

        {/* Details. First actionable item, because it is the only one that
            opens something rather than changing something — and because the
            left click on a book goes straight to the reader, which leaves the
            right click as the only way in. */}
        {/* The reader opens in this window; a window of its own is the
            exception, asked for here or with ⌘/Ctrl-click. */}
        {platform.hasWindow && onOpenInNewWindow && (
          <button
            onClick={onOpenInNewWindow}
            className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <AppWindow size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.openInNewWindow")}
            </span>
          </button>
        )}
        <button
          onClick={onViewDetails}
          className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
        >
          <Info size={16} className="text-text-muted" />
          <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
            {t("bookMenu.viewDetails")}
          </span>
        </button>
        {prepare && (
          <SubmenuTrigger
            which="prepare"
            open={submenu === "prepare"}
            onPress={() => setSubmenu((open) => (coarsePointer && open === "prepare" ? null : "prepare"))}
            onEnter={coarsePointer ? undefined : () => openSubmenu("prepare")}
            onLeave={coarsePointer ? undefined : leaveSubmenu}
          >
            <BookMarked size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.prepareBook")}
            </span>
            <ChevronRight size={12} className="text-text-muted" />
          </SubmenuTrigger>
        )}

        {onArrange && (
          <button
            onClick={onArrange}
            className="hidden touch:flex items-center gap-3 w-full px-3 h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <ArrowUpDown size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.arrange")}
            </span>
          </button>
        )}

        <div className="mx-3 my-1 h-px bg-border/80" />

        {/* Status actions — show all transitions except the current status */}
        {bookStatus !== "reading" && (
          <button
            onClick={onMarkReading}
            className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <BookOpen size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.currentlyReading")}
            </span>
          </button>
        )}
        {bookStatus !== "finished" && (
          <button
            onClick={onMarkFinished}
            className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <CheckCircle2 size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.markFinished")}
            </span>
          </button>
        )}
        {bookStatus !== "unread" && (
          <button
            onClick={onMarkUnread}
            className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <CircleDashed size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
              {t("bookMenu.markUnread")}
            </span>
          </button>
        )}

        <div className="mx-3 my-1 h-px bg-border/80" />

        {/* Edit Info */}
        <button
          onClick={onEditInfo}
          className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
        >
          <Pencil size={16} className="text-text-muted" />
          <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
            {t("bookMenu.editInfo")}
          </span>
        </button>
        {platform.hasEmbeddingIndex && (
          <button
            onClick={onManageIndex}
            className="flex h-[30px] w-full items-center gap-3 rounded-[var(--radius-item)] px-3 text-left hover:bg-accent-bg"
          >
            <Database size={16} className="text-text-muted" />
            <span className="flex-1 truncate text-body font-medium text-text-primary">
              {indexState
                ? t("bookMenu.aiIndexWithState", { state: t(`indexManager.stateShort.${indexState}`) })
                : t("bookMenu.aiIndex")}
            </span>
          </button>
        )}

        <div className="mx-3 my-1 h-px bg-border/80" />

        {/* Add to Collection — hover under a cursor, tap under a finger */}
        <SubmenuTrigger
          which="collections"
          open={submenu === "collections"}
          onPress={() => setSubmenu((open) => (coarsePointer && open === "collections" ? null : "collections"))}
          onEnter={coarsePointer ? undefined : () => openSubmenu("collections")}
          onLeave={coarsePointer ? undefined : leaveSubmenu}
        >
          <FolderPlus size={16} className="text-text-muted" />
          <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
            {t("bookMenu.addToCollection")}
          </span>
          <ChevronRight size={12} className="text-text-muted" />
        </SubmenuTrigger>

        {/* Remove from Collection (only when viewing a collection) */}
        {activeCollectionId && (
          <button
            onClick={handleRemoveFromCollection}
            className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
          >
            <FolderMinus size={16} className="text-text-muted" />
            <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px] whitespace-nowrap">
              {t("bookMenu.removeFromCollection")}
            </span>
          </button>
        )}

        <div className="mx-3 my-1 h-px bg-border/80" />

        {/* Delete Book */}
        <button
          onClick={onDelete}
          className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
        >
          <Trash2 size={16} className="text-red-400" />
          <span className="flex-1 text-body font-medium text-red-400 tracking-[-0.08px]">
            {t("bookMenu.deleteBook")}
          </span>
        </button>
      </div>

      <Presence>{submenu === "prepare" && prepare && (
        <div
          ref={(node) => { submenuRefs.current.prepare = node; }}
          className="motion-pop surface-menu menu-dense fixed z-(--layer-popover)"
          style={submenuStyle}
          onMouseEnter={coarsePointer ? undefined : keepSubmenu}
          onMouseLeave={coarsePointer ? undefined : leaveSubmenu}
        >
          <PrepareBookSubmenu bookId={bookId} menu={prepare} choice={choice} touch={coarsePointer} onClose={onClose} />
        </div>
      )}</Presence>

      {/* Collection submenu */}
      <Presence>{submenu === "collections" && (
        <div
          ref={(node) => { submenuRefs.current.collections = node; }}
          className="motion-pop surface-menu menu-dense fixed z-(--layer-popover)"
          style={submenuStyle}
          onMouseEnter={coarsePointer ? undefined : keepSubmenu}
          onMouseLeave={coarsePointer ? undefined : leaveSubmenu}
        >
          {collections.length === 0 && !creatingNew && (
            <div className="px-4 py-2 text-caption text-text-muted">
              {t("bookMenu.noCollections")}
            </div>
          )}
          {collections.map((c) => (
            <button
              key={c.id}
              onClick={() => handleAddToCollection(c.id)}
              className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
            >
              <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px] truncate">
                {c.name}
              </span>
            </button>
          ))}

          <div className="mx-3 my-1 h-px bg-border/80" />

          {/* Create new collection */}
          {creatingNew ? (
            <div className="flex items-center gap-1 mx-1 px-2 h-[31.5px]">
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (isPaletteRowActivation(e.nativeEvent)) handleCreateAndAdd();
                  if (e.key === "Escape") setCreatingNew(false);
                }}
                placeholder={t("bookMenu.collectionPlaceholder")}
                className="flex-1 min-w-0 text-body bg-transparent outline-none placeholder:text-text-muted"
              />
              <button
                onClick={handleCreateAndAdd}
                className="p-1 rounded hover:bg-accent-bg transition-colors"
              >
                <Check size={14} className="text-text-muted" />
              </button>
            </div>
          ) : (
            <button
              onClick={() => setCreatingNew(true)}
              className="flex items-center gap-3 w-full px-3 h-[30px] touch:h-11 rounded-[var(--radius-item)] text-left cursor-pointer hover:bg-accent-bg transition-colors"
            >
              <Plus size={16} className="text-text-muted" />
              <span className="flex-1 text-body font-medium text-text-primary tracking-[-0.08px]">
                {t("bookMenu.newCollection")}
              </span>
            </button>
          )}
        </div>
      )}</Presence>
    </>
  );
}
