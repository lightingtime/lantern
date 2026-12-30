import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import i18n from "../i18n";
import { withCoverThumbs } from "../utils/book-cover";
import { useCoverThumbsReady } from "./useCoverThumbsReady";

export interface Book {
  id: string;
  title: string;
  author: string;
  description: string | null;
  cover_path: string | null;
  file_path: string;
  // Text-like source files are prepared into a local reader document. Native
  // formats retain their source extension for Foliate's parser selection.
  format: "epub" | "pdf" | "text" | "mobi" | "azw" | "azw3" | "fb2" | "fbz" | "cbz";
  source_format: string | null;
  source_sha256?: string | null;
  render_format: string | null;
  preparation_state: "pending" | "preparing" | "ready" | "failed";
  preparation_error: string | null;
  /** As the file names it ("en-GB", "zh"), or found in its text; null while neither is known. */
  language?: string | null;
  genre: string | null;
  pages: number | null;
  status: "reading" | "finished" | "unread";
  progress: number;
  current_cfi: string | null;
  created_at: number;
  updated_at: number;
  available: boolean;
  /** The stored file path can't be resolved: listed as "file not found". */
  file_missing?: boolean;
  /** The book has a cover; its thumbnail may still be on the way. */
  has_cover?: boolean;
  /** Absolute path of the cover's local thumbnail. Load it with `bookCoverSrc`. */
  cover_thumb?: string | null;
  /** Full cover as a data URI — only when asked for with `fullCover` (fallback). */
  cover_data?: string | null;
}

export type BookAvailabilityStatus =
  | "available"
  | "converting"
  | "conversion_failed"
  | "icloud_placeholder"
  // On the cloud drive and coming down (a phone keeps books there until one
  // is opened). Waited for like an iCloud placeholder.
  | "cloud_drive"
  // The last download from the drive failed (offline, the server); asking
  // again starts another.
  | "cloud_drive_failed"
  | "missing"
  // Only `diagnoseBookFile` can return this: the file is where it should be and
  // still cannot be read. `checkBookAvailable` never looks that closely.
  | "unreadable";

export interface BookAvailability {
  status: BookAvailabilityStatus;
  available: boolean;
}

interface BookPage {
  books: Book[];
  next_cursor: string | null;
  total: number;
}

export function useBooks(
  filter?: string,
  search?: string,
  collectionId?: string,
  sort?: "recent" | "manual",
  options?: { deferCachedRefresh?: boolean },
) {
  // Stale-while-revalidate cache attached to the hook itself (so single-window
  // returns from `/reader/:id` render the shelf and target cover on the very
  // first commit instead of freezing `book-close` behind an async `list_books`
  // round-trip, while keeping VM-isolated unit tests self-contained).
  // `stale`: a refresh was asked for and has not succeeded since, so the order
  // behind this prefix may have moved and its cursor can't be paged from.
  const queryKey = JSON.stringify([filter || null, search || null, collectionId || null, sort || "recent"]);
  const [cache] = useState((useBooks as unknown as { _cache?: Map<string, BookPage & { stale?: boolean }> })._cache ??= new Map());
  const cached = cache.get(queryKey);
  // The published shelf: books, total and cursor always belong to one query
  // and change together.
  const [view, setView] = useState<{ query: string | null; books: Book[]; total: number; cursor: string | null }>({
    query: cached ? queryKey : null,
    books: cached?.books ?? [],
    total: cached?.total ?? 0,
    cursor: cached?.next_cursor ?? null,
  });
  const [loading, setLoading] = useState(!cached);
  // The first page could not be read. Without it an unreadable library and an
  // empty one look the same, and the shelf invites the reader to import a book.
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Gives `loadMore` a new identity so the sentinel rechecks a visible tail.
  const [recheck, setRecheck] = useState(0);
  const generationRef = useRef(0);
  const refreshingRef = useRef(0);
  const loadingCursorRef = useRef<string | null>(null);

  const load = useCallback(async (fromTail: boolean) => {
    const generation = ++generationRef.current;
    refreshingRef.current = generation;
    loadingCursorRef.current = null;
    setLoadingMore(false);
    setRefreshing(true);
    const before = cache.get(queryKey);
    if (before) cache.set(queryKey, { ...before, stale: true });
    else setLoading(true);
    let succeeded = false;
    try {
      // Replace the loaded prefix atomically. Publishing page one first
      // would clamp the restored scroll position on return from a reader.
      const depth = before?.books.length ?? 0;
      const page: BookPage = { books: [], next_cursor: null, total: 0 };
      do {
        const batch = await invoke<BookPage>("list_books", {
          filter: filter || null,
          search: search || null,
          collectionId: collectionId || null,
          cursor: page.next_cursor,
          // The backend caps large refreshes and supplies the next cursor.
          limit: depth > 20 ? depth - page.books.length : null,
          sort: sort || "recent",
        });
        if (generation !== generationRef.current) return;
        if (batch.next_cursor && (!batch.books.length || batch.next_cursor === page.next_cursor)) {
          throw new Error("Book pagination did not advance");
        }
        page.books.push(...batch.books);
        page.total = batch.total;
        page.next_cursor = batch.next_cursor;
      } while (page.next_cursor && page.books.length < depth);
      cache.set(queryKey, page);
      setView({ query: queryKey, books: page.books, total: page.total, cursor: page.next_cursor });
      setFailed(false);
      succeeded = true;
    } catch (err) {
      if (generation !== generationRef.current) return;
      console.error("Failed to load books:", err);
      // Never leave another query's books on screen: show this query's own
      // cached prefix, or nothing with the way to retry.
      const entry = cache.get(queryKey);
      setView((current) => current.query === queryKey ? current : {
        query: queryKey,
        books: entry?.books ?? [],
        total: entry?.total ?? 0,
        cursor: entry?.next_cursor ?? null,
      });
      setFailed(true);
    } finally {
      if (generation === generationRef.current) {
        refreshingRef.current = 0;
        setRefreshing(false);
        setLoading(false);
        // A failed retry from the tail waits for the tail to come into view
        // again; rechecking here would resend it forever.
        if (succeeded || !fromTail) setRecheck((n) => n + 1);
      }
    }
  }, [filter, search, collectionId, sort, queryKey, cache]);

  const refresh = useCallback(() => load(false), [load]);

  /** True when a next-page request went out. */
  const loadMore = useCallback(() => {
    // Dependencies for its identity only: a settled refresh or a rendered page.
    void recheck;
    void view.cursor;
    if (loading || loadingCursorRef.current || view.query !== queryKey ||
        (refreshingRef.current && refreshingRef.current === generationRef.current)) return false;
    // Put the prefix right first; paging resumes once it is published.
    if (cache.get(queryKey)?.stale) {
      void load(true);
      return false;
    }
    // The cache is ahead of `view` until a new page renders.
    const cursor = cache.get(queryKey)?.next_cursor;
    if (!cursor) return false;
    const generation = generationRef.current;
    loadingCursorRef.current = cursor;
    setLoadingMore(true);
    void (async () => {
      try {
        const page = await invoke<BookPage>("list_books", {
          filter: filter || null,
          search: search || null,
          collectionId: collectionId || null,
          cursor,
          limit: null,
          sort: sort || "recent",
        });
        if (generation !== generationRef.current || loadingCursorRef.current !== cursor) return;
        // Written now, not in a state updater: a call or a refresh can come
        // before the render.
        const books = [...(cache.get(queryKey)?.books ?? []), ...page.books];
        cache.set(queryKey, { ...page, books });
        setView({ query: queryKey, books, total: page.total, cursor: page.next_cursor });
      } catch (err) {
        if (generation === generationRef.current) console.error("Failed to load more books:", err);
      } finally {
        if (generation === generationRef.current && loadingCursorRef.current === cursor) {
          loadingCursorRef.current = null;
          setLoadingMore(false);
        }
      }
    })();
    return true;
  }, [view.query, view.cursor, filter, search, collectionId, sort, loading, queryKey, recheck, load, cache]);

  const reorderVisible = useCallback((from: number, to: number) => {
    setView((current) => {
      const books = [...current.books];
      books.splice(to, 0, books.splice(from, 1)[0]);
      const entry = current.query ? cache.get(current.query) : undefined;
      if (current.query && entry) cache.set(current.query, { ...entry, books });
      return { ...current, books };
    });
  }, [cache]);

  const deferCachedRefresh = Boolean(options?.deferCachedRefresh);
  useEffect(() => {
    if (deferCachedRefresh && cache.has(queryKey)) return;
    void refresh();
  }, [refresh, deferCachedRefresh, queryKey, cache]);

  useCoverThumbsReady((ready) => {
    // The cache first, for the same reason: the next page is appended to it.
    for (const [key, entry] of cache) {
      const books = withCoverThumbs(entry.books, ready);
      if (books !== entry.books) cache.set(key, { ...entry, books });
    }
    // The view takes the cache's own array: the shelf finds its saved layout by
    // that identity when the reader comes back.
    setView((current) => {
      const entry = current.query ? cache.get(current.query) : undefined;
      return !entry || entry.books === current.books ? current
        : { ...current, books: entry.books, total: entry.total, cursor: entry.next_cursor };
    });
  });

  useLayoutEffect(() => () => {
    generationRef.current += 1;
    loadingCursorRef.current = null;
  }, [refresh]);

  return {
    books: view.books, total: view.total, loading, failed, loadingMore, refreshing,
    hasMore: view.cursor !== null, loadMore, refresh, reorderVisible,
  };
}

export async function moveBook(bookId: string, targetId: string, after: boolean, fromRecent: boolean): Promise<void> {
  await invoke("move_book", { bookId, targetId, after, fromRecent });
}

/** One file's failure inside a dialog import batch — kept alongside
 * `imported` so a bad file can be reported without the rest of the
 * selection aborting. Mirrors the backend's `ImportFailure`. */
export interface ImportFailure {
  file_name: string;
  error: string;
}

/** Result of `import_book_from_dialog`, which now always resolves the whole
 * file picker selection (one file or many) rather than a single `Book`.
 * All empty means the user cancelled the picker. */
export interface ImportBatchResult {
  imported: Book[];
  failures: ImportFailure[];
  /** Books the picked files had already made: the same file is never
   * imported twice, so these are left as they are on the shelf. */
  on_shelf: Book[];
}

/** `book-import-finished`, the end of a drop or of books opened from the
 * file manager: what failed, and the books that were on the shelf already
 * (none when the one book they came to is being opened instead). */
export interface ImportFinished {
  failures: ImportFailure[];
  on_shelf: Book[];
}

async function importFiles(): Promise<ImportBatchResult> {
  return invoke<ImportBatchResult>("import_book_from_dialog");
}

export const importBookDialog = { importFiles };

/** Healthy imports finish in 1-5s; past this, either pdf.js is stalled
 * (PDF_METADATA_TIMEOUT_MS) or the Rust EPUB path is grinding on a large
 * file. Shared so every "still working" hint agrees on the threshold. */
export const IMPORT_SLOW_HINT_MS = 5000;

/** Synchronous lookup in the shelf SWR cache so opening a book skips the loading flash. */
export function getCachedBook(bookId: string | undefined): Book | null {
  if (!bookId) return null;
  const byId = (getBook as unknown as { _cache?: Map<string, Book> })._cache;
  const direct = byId?.get(bookId);
  if (direct) return direct;
  const pages = (useBooks as unknown as { _cache?: Map<string, BookPage> })._cache;
  if (!pages) return null;
  for (const page of pages.values()) {
    const match = page.books.find((item) => item.id === bookId);
    if (match) return match;
  }
  return null;
}

export async function getBook(id: string): Promise<Book> {
  const book = await invoke<Book>("get_book", { id });
  ((getBook as unknown as { _cache?: Map<string, Book> })._cache ??= new Map()).set(id, book);
  return book;
}

export async function deleteBook(id: string, preserveNotes = false): Promise<void> {
  await invoke("delete_book", { id, preserveNotes });
  (getBook as unknown as { _cache?: Map<string, Book> })._cache?.delete(id);
}

/**
 * The `reading_review` job's trigger, shared by every path that can land a
 * book on "finished" — the manual `markFinished` below, and the §2.2
 * auto-finish gate in `updateReadingProgress`. Kept as its own function
 * rather than folded into either caller so the two context bits only the
 * webview knows — the reader's interface language and timezone — travel with
 * it exactly once, regardless of which path produced the finish. The gate,
 * the spend tag and the silence all live in Rust; this side only says "a book
 * was finished, here is where you are".
 *
 * Deliberately not awaited by callers: marking a book finished must not wait
 * on a provider round-trip, and there is nothing to report either way. The
 * catch exists only for the case where the command itself is missing.
 */
function triggerBookFinishedAnalysis(id: string): void {
  void invoke("run_book_finished_analysis", {
    bookId: id,
    language: i18n.language?.startsWith("zh") ? "zh" : "en",
    timezoneOffsetMinutes: new Date().getTimezoneOffset(),
  }).catch(() => {});
}

/**
 * The §2.2 auto-finish gate's coverage denominator (how many screens the
 * whole book takes) is computed on the backend from this book's own reading
 * history (`reading_behavior::estimate_total_book_screens`), not passed in
 * from here — see that function's doc comment for the derivation, and for
 * why it returns "skip the check" rather than any fallback number whenever
 * the evidence isn't trustworthy yet, per "宁可漏标，不可错标". When the
 * gate does clear, the backend finishes the book through the same event
 * shape `markFinished` produces and reports it back here, so the caller can
 * run the same finished-book analysis a manual finish would have. Returns
 * that same flag so a caller with local book state (the reader's own
 * `book.status`) can reflect it without waiting for a refetch.
 */
export async function updateReadingProgress(
  id: string,
  progress: number,
  cfi?: string,
): Promise<boolean> {
  const autoFinished = await invoke<boolean>("update_reading_progress", {
    id,
    progress,
    cfi: cfi || null,
  });
  if (autoFinished) triggerBookFinishedAnalysis(id);
  return autoFinished;
}

export async function markFinished(id: string): Promise<void> {
  await invoke("mark_finished", { id });
  triggerBookFinishedAnalysis(id);
}

export async function updateBookStatus(id: string, status: "reading" | "finished" | "unread"): Promise<void> {
  return invoke("update_book_status", { id, status });
}

export async function updateBookMetadata(
  id: string,
  title: string,
  author: string
): Promise<void> {
  return invoke("update_book_metadata", { id, title, author });
}

/** The picked file converted the way `updateBookCover` stores it (HEIC becomes JPEG). */
export async function coverImagePreview(imagePath: string): Promise<ArrayBuffer> {
  return invoke("cover_image_preview", { imagePath });
}

/** The title the book came with, or null when the shelf still shows it. */
export async function originalBookTitle(bookId: string): Promise<string | null> {
  return invoke("original_book_title", { bookId });
}

/** A shorter title for a book whose own may have been edited, so it was only suggested. */
export async function suggestedBookTitle(bookId: string): Promise<string | null> {
  return invoke("suggested_book_title", { bookId });
}

export async function updateBookCover(id: string, imagePath: string): Promise<void> {
  return invoke("update_book_cover", { id, imagePath });
}

export async function checkBookAvailable(id: string): Promise<BookAvailability> {
  return invoke<BookAvailability>("check_book_available", { id });
}

/**
 * The deep probe, for use once at a failure point — it reads from the file
 * rather than asking the filesystem whether the name resolves. Never put this
 * on a poll; `checkBookAvailable` is the one built for that.
 *
 * `requestId` is what turns an evicted book into a download the caller can
 * watch on `book-download-<requestId>` (D-013) — pass one when a screen is
 * waiting on this book, omit it for a background nudge. Either way an
 * evicted book on cellular is refused with {@link isCellularConsentError}
 * until D-016's question has an answer, as `checkBookAvailable` is.
 */
export async function diagnoseBookFile(id: string, requestId?: string): Promise<BookAvailability> {
  return invoke<BookAvailability>("diagnose_book_file", { id, requestId: requestId ?? null });
}

// D-013's channel name and event shape live in `book-download.ts` (pure, no
// i18n import) for the same reason `cellular-consent.ts` does — see that file.
export {
  bookDownloadEventName,
  type BookDownloadPhase,
  type BookDownloadProgress,
} from "./book-download";

// D-016's error code, settings key, and consent predicate live in
// `cellular-consent.ts` (pure, no i18n import) — see that file's doc comment
// for why. Re-exported here so existing callers keep one import site.
export {
  CELLULAR_CONSENT_ERROR,
  CELLULAR_CONSENT_SETTING_KEY,
  isCellularConsentError,
  type CellularDownloadConsent,
} from "./cellular-consent";

/**
 * Retry `diagnoseBookFile` once after the caller has recorded the user's
 * cellular-download answer.
 *
 * Deliberately does not write the setting itself — `save`/`set_setting` is
 * how every other settings row writes, and callers that already hold a
 * `SettingsProps.save` (or an equivalent `set_setting` invoke) should keep
 * using it rather than have this function open a second path to the same
 * row. This only re-runs the probe, which is the part that is easy to get
 * wrong (retrying the *unwatched* probe would silently drop the request id).
 */
export async function retryDiagnoseBookFileAfterConsent(
  id: string,
  requestId: string,
): Promise<BookAvailability> {
  return diagnoseBookFile(id, requestId);
}

export async function retryTextBookPreparation(id: string): Promise<void> {
  return invoke("retry_text_book_preparation", { bookId: id });
}

export async function retryBookConversion(id: string): Promise<void> {
  return invoke("retry_book_conversion", { bookId: id });
}

/** A book whose reader format is EPUB but whose source is a different format
 * (MOBI/AZW3, later scanned PDF) — it is served from a locally converted EPUB. */
export function isConversionBook(book: Book): boolean {
  return (
    book.render_format === "epub" &&
    book.source_format !== null &&
    book.source_format !== "epub"
  );
}

/** Books that must finish background preparation (text conversion or
 * source→EPUB conversion) before the reader can open them. */
export function needsPreparation(book: Book): boolean {
  return book.render_format === "text" || isConversionBook(book);
}

/** True while such a book is not yet ready to open. */
export function isPendingPreparation(book: Book): boolean {
  return needsPreparation(book) && book.preparation_state !== "ready";
}

/**
 * True when a shelf cover shows a state over itself: the book is on another
 * device (cloud), or it is still being prepared or failed to be.
 */
export function coverShowsState(book: Book): boolean {
  return book.available === false || isPendingPreparation(book);
}

/** Dispatch a preparation retry to the right backend command by book kind. */
export async function retryPreparation(book: Book): Promise<void> {
  if (isConversionBook(book)) return retryBookConversion(book.id);
  return retryTextBookPreparation(book.id);
}
