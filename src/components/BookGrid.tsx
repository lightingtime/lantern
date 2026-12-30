import { memo, useCallback, useState, useEffect, useRef } from "react";
import ShelfWindow from "./ShelfWindow";
import { Presence } from "./presence";
import { isReadingOnlyBook } from "./reader-settings";
import { AlertCircle } from "./icons.ts";
import type { Book } from "../hooks/useBooks";
import { useBookOpenGate } from "./BookOpenGateProvider";
import { coverShowsState, deleteBook, isPendingPreparation, markFinished, needsPreparation, retryPreparation, updateBookStatus } from "../hooks/useBooks";
import { useNavigate } from "react-router";
import BookContextMenu from "./BookContextMenu";
import EditMetadataModal from "./EditMetadataModal";
import { useTranslation } from "react-i18next";
import { CloudDownload } from "./icons.ts";
import DeleteBookDialog, { type DeleteBookNotePolicy } from "./DeleteBookDialog";
import IndexManagerModal from "./IndexManagerModal";
import LoadMoreSentinel from "./ui/LoadMoreSentinel";
import { useShelfCoverage } from "../hooks/useShelfCoverage";
import {
  showsShelfAutoLine,
  useShelfAutoStatus,
} from "../hooks/useShelfAutoStatus";
import ShelfAutoStatusLine from "./ShelfAutoStatusLine";
import { usePrepareBook } from "../hooks/usePrepareBook";
import PrepareRangeSheet from "./PrepareRangeSheet";
import Toast from "./ui/Toast";
import { useLongPress } from "../hooks/useLongPress";
import { SortableBookItem } from "./BookSort";
import { platform } from "../services/platform";
import { wantsNewWindow } from "../utils/reader-open-mode";
import { nameBookCover } from "../utils/book-transition";
import { bookCoverSrc } from "../utils/book-cover";
import Spinner from "./ui/Spinner";
import type { ChromeRect } from "../services/native-ios-chrome/core";
import { measureElementRect } from "../services/native-ios-chrome/menus";
import { bookCardPropsEqual, type BookCardMemoProps } from "./book-grid-memo";

/** The cover, loaded lazily by address, or the title when there is none yet
 * (or it fails to load). No title when the cover shows a state of its own. */
function CoverImage({ src, alt, title }: { src: string | null; alt: string; title?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <div className="w-full h-full min-w-0 flex items-center justify-center overflow-hidden bg-bg-muted px-4">
        {title && (
          <span className="max-w-full break-words [overflow-wrap:anywhere] line-clamp-4 overflow-hidden text-callout text-text-muted text-center">
            {title}
          </span>
        )}
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      loading="lazy"
      decoding="async"
      className="w-full h-full object-cover group-hover:scale-105 group-data-[located]:scale-105 transition-transform duration-200"
      onError={() => setFailedSrc(src)}
    />
  );
}

const BookCard = memo(function BookCard({
  book, index, staggerEntrance, entranceSize, sortable, located, columns,
  titleClass, authorClass, autoLine, coverage, onOpen, onContextMenu, onLongPress, actions, onPrepare,
}: BookCardMemoProps) {
  const { t } = useTranslation();
  // A virtualized card can mount again during the same shelf visit.
  const [animate] = useState(() => staggerEntrance && !shelfEntranceSpent && index < (entranceSize ?? 0));
  const longPressCover = useRef<HTMLElement | null>(null);
  const longPress = useLongPress((x, y) => onLongPress(book, x, y, longPressCover.current));
  const pending = isPendingPreparation(book);
  return (
    <SortableBookItem id={book.id} enabled={sortable} list={false}>
      <button
        onClick={(event) => onOpen(book, event)}
        onContextMenu={(event) => onContextMenu(event, book)}
        {...longPress}
        onPointerDown={(event) => {
          longPressCover.current = event.currentTarget.querySelector<HTMLElement>("[data-book-cover]");
          longPress.onPointerDown(event);
        }}
        data-press="none"
        data-haptic={book.file_missing || pending ? undefined : "light"}
        data-located={located ? "" : undefined}
        className={`block w-full min-w-0 select-none text-left group ${sortable ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"} ${animate ? "motion-stagger-in" : ""} ${pending ? "cursor-wait" : ""}`}
        style={animate ? ({ "--motion-stagger-index": Math.min(index, STAGGER_CAP) } as React.CSSProperties) : undefined}
      >
        {/* An unavailable book dims its cover, not its title and author. */}
        <div
          data-book-cover={book.id}
          data-cover-source="grid"
          className={`relative bg-border overflow-hidden${book.available === false || book.file_missing ? " opacity-60" : ""} shadow-card aspect-[3/4] rounded-[4px_8px_8px_4px] transition-transform duration-[var(--motion-instant)] ease-[var(--ease-out-soft)] group-hover:-translate-y-[3px] group-data-[located]:-translate-y-[3px] motion-reduce:transition-none motion-reduce:group-hover:translate-y-0 motion-reduce:group-data-[located]:translate-y-0`}
        >
          {/* State covers hide the placeholder title to avoid printing over it. */}
          <CoverImage
            src={bookCoverSrc(book)}
            alt={book.title}
            title={coverShowsState(book) ? undefined : book.title}
          />
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[linear-gradient(90deg,rgba(0,0,0,.22)_0,rgba(0,0,0,.06)_6px,rgba(255,255,255,.08)_8px,transparent_12px)]" />
          {book.available === false && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/30">
              <CloudDownload size={32} className="text-white" />
            </div>
          )}
          {pending && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/45 px-3 text-center">
              {book.preparation_state === "failed" ? <AlertCircle size={24} className="text-white" /> : <Spinner size="lg" className="text-white" />}
              <span className="text-caption font-medium text-white leading-4">
                {book.preparation_state === "failed" ? t("book.preparationFailed") : t("book.preparing")}
              </span>
            </div>
          )}
          {isReadingOnlyBook(book) && !pending && (
            <div
              className="absolute top-2 left-2 rounded-full bg-black/55 px-2 py-1 text-caption font-medium text-white"
              title={t("bookGrid.readingOnlyTitle")}
            >
              {t("bookGrid.readingOnly")}
            </div>
          )}
          {book.file_missing && (
            <div className="absolute bottom-2 left-2 rounded-full bg-black/55 px-2 py-1 text-caption font-medium text-white">
              {t("bookGrid.fileMissing")}
            </div>
          )}
          {/* The top-right corner belongs to 已读完, so the coverage badge sits bottom-left. */}
          {book.available !== false && !book.file_missing && !pending && coverage !== null && (
            <div
              className="absolute bottom-2 left-2 rounded-full bg-black/55 px-2 py-1 text-caption font-medium text-white"
              title={t("shelfCoverage.badgeTitle", { percent: coverage })}
            >
              {t("shelfCoverage.badge", { percent: coverage })}
            </div>
          )}
        </div>
        <h3 className={titleClass}>
          {book.title}
        </h3>
        <p className={authorClass}>{book.author}</p>
        {autoLine ? null : book.status === "finished" ? (
          <p className="mt-1 text-caption font-medium text-success-text">{t("bookGrid.finished")}</p>
        ) : book.progress > 0 ? (
          <div className="mt-1.5 flex items-center gap-1.5">
            <div className="h-0.5 flex-1 overflow-hidden rounded-full bg-bg-input">
              <div className="h-full rounded-full bg-accent" style={{ width: `${Math.min(100, Math.round(book.progress))}%` }} />
            </div>
            <span className="text-micro tabular-nums text-text-muted">{Math.round(book.progress)}%</span>
          </div>
        ) : null}
      </button>
      {autoLine && (
        <ShelfAutoStatusLine
          view={autoLine}
          title={book.title}
          compact={columns === 3}
          actions={actions}
          onPrepare={(chapters) => onPrepare(book, chapters)}
          className="mt-1"
        />
      )}
    </SortableBookItem>
  );
}, bookCardPropsEqual);

/**
 * Whether this launch has already spent its shelf entrance.
 *
 * Module scope on purpose. The entrance is meant to happen once per cold
 * start, and every narrower place to keep the flag would fire it again:
 * component state resets when the grid remounts, and the grid remounts every
 * time the user comes back from the reader or switches collection. Walking
 * back into a shelf you have already seen should be instant.
 *
 * It resets when the page context does — a real app relaunch, or a dev
 * reload — which is exactly the boundary we want.
 */
let shelfEntranceSpent = false;

/**
 * Where the stagger stops growing. Cards past this share the last delay.
 *
 * Past roughly a dozen the rest are below the fold, so letting the delay keep
 * climbing buys an animation nobody sees and a shelf whose tail is still
 * fading in a second after it arrived.
 */
const STAGGER_CAP = 12;

interface BookGridProps {
  books: Book[];
  total: number;
  hasMore?: boolean;
  loadMore?: () => void;
  loadingMore?: boolean;
  activeCollectionId?: string;
  onBooksChanged?: () => void;
  /** A last cell after the books — the desktop shelf's import tile. */
  trailing?: React.ReactNode;
  /**
   * Narrow-screen column count, chosen by the layout button in `Home.tsx`.
   * `undefined` (always the case on a wide screen) keeps the auto-fill grid.
   * Either way the covers are the paper ones — spine, serif title, progress as
   * a line under the author — so a phone's shelf looks like the Mac's; three
   * columns only shrink the type to fit.
   */
  columns?: 2 | 3;
  sortable?: boolean;
  /** Touch: the book menu's 调整顺序, which turns on the shelf's arranging mode. */
  onArrange?: () => void;
  /** A book an import found already on the shelf: it wears its hover look
   *  (`data-located`) while `Home` scrolls to it. */
  locatedBookId?: string | null;
}

export default function BookGrid({ books, total, hasMore, loadMore, loadingMore, activeCollectionId, onBooksChanged, columns, trailing, sortable = false, onArrange, locatedBookId }: BookGridProps) {
  const requestOpen = useBookOpenGate();
  const navigate = useNavigate();
  const coverageOf = useShelfCoverage();
  const autoStatus = useShelfAutoStatus();
  const { prepare, notice, chooser } = usePrepareBook(autoStatus.actions);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    book: Book;
    anchorRect?: ChromeRect;
  } | null>(null);
  const [editBook, setEditBook] = useState<Book | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Book | null>(null);
  const [indexBookId, setIndexBookId] = useState<string | null>(null);

  // The staggered entrance, decided once at mount and never revisited.
  const [staggerEntrance] = useState(() => !shelfEntranceSpent);
  useEffect(() => {
    shelfEntranceSpent = true;
  }, []);

  // How many books the shelf held when it first had any. The grid often mounts
  // empty and fills a tick later, so the count cannot be read at mount; and
  // freezing it once is what keeps "load more" from staggering page two into
  // view under a user who is already scrolling.
  //
  // Set during render rather than in an effect on purpose: an effect runs
  // after the browser has already painted the cards, so the animation would
  // start from a frame in which they were visible. React re-renders in place
  // here, before any commit, and the cards paint once — already animating.
  const [entranceSize, setEntranceSize] = useState<number | null>(null);
  if (staggerEntrance && entranceSize === null && books.length > 0) {
    setEntranceSize(books.length);
  }

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLElement>, book: Book) => {
    e.preventDefault();
    const anchorRect = measureElementRect(
      e.currentTarget.querySelector<HTMLElement>("[data-book-cover]"),
      { x: e.clientX, y: e.clientY },
    );
    setContextMenu({ x: e.clientX, y: e.clientY, book, anchorRect });
  }, []);

  // The finger's spelling of the same gesture. Without it the nine actions in
  // `BookContextMenu` have no entry point at all on a phone.
  const handleLongPress = useCallback((book: Book, x: number, y: number, cover: HTMLElement | null) => {
    const anchorRect = measureElementRect(cover, { x, y });
    setContextMenu({ x, y, book, anchorRect });
  }, []);

  // An unavailable book still opens: the reader owns the iCloud download and
  // shows the waiting screen. Refusing the click here left evicted books dead.
  const openBook = useCallback(async (book: Book, newWindow = false) => {
    if (needsPreparation(book) && book.preparation_state === "failed") {
      await retryPreparation(book);
      onBooksChanged?.();
      return;
    }
    // A book whose file can't be found has nothing for the reader to open,
    // which would only wait on a load that never comes. Its badge says why,
    // and the context menu still offers Delete Book.
    if (book.file_missing) return;
    if (!isPendingPreparation(book)) requestOpen(book, newWindow ? { newWindow: true } : undefined);
  }, [onBooksChanged, requestOpen]);

  // ⌘/Ctrl-click asks for a window of its own; a plain click grows this cover
  // into the reader (`utils/book-transition.ts`).
  const clickBook = useCallback((book: Book, event: React.MouseEvent<HTMLElement>) => {
    const newWindow = platform.hasWindow && wantsNewWindow(event, platform.id === "macos");
    if (!newWindow) nameBookCover(event.currentTarget.querySelector<HTMLElement>("[data-book-cover]"));
    openBook(book, newWindow).catch(() => {});
  }, [openBook]);

  const gridClass =
    columns === 2
      ? "grid grid-cols-2 gap-x-5 gap-y-6"
      : columns === 3
        ? "grid grid-cols-3 gap-x-3.5 gap-y-5"
        : "grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-x-5 gap-y-6";
  // The 「纸灯」 shelf (design v2 §8 step 2): covers with a spine, a serif
  // title, and progress as a line under the author instead of a badge on the
  // cover. The phone's three columns keep the look and only shrink the type.
  const titleClass =
    columns === 3
      ? "mt-2 font-serif text-caption font-semibold leading-snug text-text-primary truncate"
      : "mt-2.5 font-serif text-body font-semibold text-text-primary truncate";
  const authorClass =
    columns === 3
      ? "text-caption text-text-muted truncate"
      : "text-caption text-text-muted truncate";

  return (
    <>
      <ShelfWindow books={books} total={total} className={gridClass} locatedBookId={locatedBookId} trailing={trailing}>
        {(book, index) => {
          // Background work getting a new book ready takes the progress
          // line's place until it is done and the book has been opened.
          const auto = autoStatus.statusOf(book.id);
          const autoLine = showsShelfAutoLine(auto, book.progress > 0 || book.status !== "unread") ? auto : null;
          return <BookCard
            key={book.id}
            book={book}
            index={index}
            staggerEntrance={staggerEntrance}
            entranceSize={entranceSize}
            sortable={sortable}
            located={book.id === locatedBookId}
            columns={columns}
            titleClass={titleClass}
            authorClass={authorClass}
            autoLine={autoLine}
            coverage={coverageOf(book.id)}
            onOpen={clickBook}
            onContextMenu={handleContextMenu}
            onLongPress={handleLongPress}
            actions={autoStatus.actions}
            onPrepare={prepare}
          />;
        }}
      </ShelfWindow>

      <Presence>{contextMenu && (
        <BookContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          bookId={contextMenu.book.id}
          bookStatus={contextMenu.book.status}
          anchorRect={contextMenu.anchorRect}
          coverPath={contextMenu.book.cover_thumb ?? contextMenu.book.cover_data ?? null}
          bookTitle={contextMenu.book.title}
          bookAuthor={contextMenu.book.author}
          activeCollectionId={activeCollectionId}
          onClose={() => setContextMenu(null)}
          onOpenInNewWindow={() => {
            const book = contextMenu.book;
            setContextMenu(null);
            openBook(book, true).catch(() => {});
          }}
          onViewDetails={() => {
            const id = contextMenu.book.id;
            setContextMenu(null);
            navigate(`/book/${id}`);
          }}
          prepare={isPendingPreparation(contextMenu.book) ? undefined : {
            view: autoStatus.statusOf(contextMenu.book.id),
            actions: autoStatus.actions,
            onPrepare: (chapters) => {
              const book = contextMenu.book;
              setContextMenu(null);
              prepare(book, chapters);
            },
            onChoose: (choice) => {
              const book = contextMenu.book;
              setContextMenu(null);
              chooser.ask(book, choice);
            },
          }}
          onMarkFinished={async () => {
            await markFinished(contextMenu.book.id);
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onMarkReading={async () => {
            await updateBookStatus(contextMenu.book.id, "reading");
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onMarkUnread={async () => {
            await updateBookStatus(contextMenu.book.id, "unread");
            setContextMenu(null);
            onBooksChanged?.();
          }}
          onEditInfo={() => {
            setEditBook(contextMenu.book);
            setContextMenu(null);
          }}
          onManageIndex={() => { setIndexBookId(contextMenu.book.id); setContextMenu(null); }}
          onDelete={() => {
            setDeleteTarget(contextMenu.book);
            setContextMenu(null);
          }}
          onBooksChanged={onBooksChanged}
          onArrange={sortable && onArrange ? () => { setContextMenu(null); onArrange(); } : undefined}
        />
      )}</Presence>

      <Presence>{deleteTarget && (
        <DeleteBookDialog
          title={deleteTarget.title}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async (policy: DeleteBookNotePolicy) => {
            await deleteBook(deleteTarget.id, policy === "preserve");
            setDeleteTarget(null);
            onBooksChanged?.();
          }}
        />
      )}</Presence>

      <Presence>{editBook && (
        <EditMetadataModal
          bookId={editBook.id}
          currentTitle={editBook.title}
          currentAuthor={editBook.author}
          currentCover={bookCoverSrc(editBook)}
          onClose={() => setEditBook(null)}
          onSaved={() => {
            setEditBook(null);
            onBooksChanged?.();
          }}
        />
      )}</Presence>
      <Presence>{indexBookId && (
        <IndexManagerModal
          bookId={indexBookId}
          bookTitle={books.find((book) => book.id === indexBookId)?.title}
          onClose={() => setIndexBookId(null)}
        />
      )}</Presence>

      {hasMore && <LoadMoreSentinel loadMore={loadMore} loadingMore={loadingMore} />}

      <PrepareRangeSheet chooser={chooser} />
      <Presence>{notice && (
        <Toast icon={<AlertCircle size={14} className="shrink-0 text-text-muted" />}>
          {notice}
        </Toast>
      )}</Presence>
    </>
  );
}
