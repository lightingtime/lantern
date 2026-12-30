import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronUp, Search, SearchX } from "./icons.ts";
import { useHighlights } from "../hooks/useBookmarks";
import { useDictionary } from "../hooks/useDictionary";
import { logIgnoredError } from "../utils/logIgnoredError";
import {
  countHits,
  createSearchFilter,
  isSearchableQuery,
  normalizeExcerpt,
  searchHitPosition,
  stepSearchHit,
  type BookSearchScope,
  type CfiModule,
  type SearchChapterGroup,
} from "../pages/reader/book-search";
import type { FoliateSearchYield, FoliateView } from "../pages/reader/foliate-types";
import { loadFoliateModules } from "../pages/reader/foliate-modules";
import { parseTextLocation } from "./text-book-location";
import type { TextBookSearchSource } from "./TextBookReader";
import ProgressBar from "./ui/ProgressBar";

interface BookSearchPanelProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  viewRef: MutableRefObject<FoliateView | null>;
  /** Search source for TXT/Markdown books (which do not mount a FoliateView). */
  textSearchRef?: MutableRefObject<TextBookSearchSource | null>;
  /** Bumped by the reader on every ⌘F, even while already open, so the input re-focuses/re-selects. */
  focusToken: number;
  onNavigateToCfi: (cfi: string) => void;
  /** `card`: inside the reader's 「浮笺」 card, which draws the surface and the title. See `TableOfContents`. */
  variant?: "column" | "card";
}

/** How long typing pauses before a query actually runs — searching a whole book is expensive. */
const SEARCH_DEBOUNCE_MS = 400;

const SCOPES: BookSearchScope[] = ["book", "highlights", "vocab"];

export interface CancellableBookSearchCallbacks {
  onProgress: (progress: number) => void;
  onGroup: (group: SearchChapterGroup) => void;
  onDone: () => void;
  onError: (error: unknown) => void;
}

function abortSearchIterator(iterator: AsyncIterator<FoliateSearchYield> | null): void {
  if (!iterator) return;
  try {
    void Promise.resolve(iterator.return?.()).catch(() => {});
  } catch {
    // Ignore synchronous teardown failures on a superseded search generator.
  }
}

/**
 * Consumes a `view.search()` async generator and returns a cancel handle that
 * marks the run cancelled and immediately invokes `iterator.return?.()` so the
 * engine stops walking remaining chapters instead of burning CPU/battery.
 */
// eslint-disable-next-line react-refresh/only-export-components
export function startCancellableBookSearch(
  iterator: AsyncIterator<FoliateSearchYield>,
  callbacks: CancellableBookSearchCallbacks,
): () => void {
  let cancelled = false;
  let returned = false;
  const stopIterator = () => {
    if (returned) return;
    returned = true;
    abortSearchIterator(iterator);
  };

  (async () => {
    try {
      while (!cancelled) {
        const step = await iterator.next();
        if (cancelled) {
          stopIterator();
          return;
        }
        if (step.done) {
          callbacks.onDone();
          return;
        }
        const result = step.value;
        if (result === "done") {
          callbacks.onDone();
          stopIterator();
          return;
        }
        if ("progress" in result) {
          callbacks.onProgress(result.progress);
        } else {
          callbacks.onGroup({ label: result.label, hits: result.subitems });
        }
      }
    } catch (error: unknown) {
      if (!cancelled) {
        callbacks.onError(error);
      }
    }
  })();

  return () => {
    if (cancelled) return;
    cancelled = true;
    stopIterator();
  };
}

/** Whether a TXT search hit (`textloc:v2:...`) overlaps a vocab location. */
// eslint-disable-next-line react-refresh/only-export-components
export function textLocationFallsWithin(hitLocation: string, scopeLocation: string): boolean {
  const hit = parseTextLocation(hitLocation);
  const scope = parseTextLocation(scopeLocation);
  if (!hit || !scope) return false;
  if (scope.start === scope.end) {
    return scope.start >= hit.start && scope.start <= hit.end;
  }
  return hit.start <= scope.end && hit.end >= scope.start;
}

// eslint-disable-next-line react-refresh/only-export-components
export { filterTextGroupsByScope } from "../pages/reader/book-search";

export default function BookSearchPanel({
  open,
  onClose,
  bookId,
  viewRef,
  textSearchRef,
  focusToken,
  onNavigateToCfi,
  variant = "column",
}: BookSearchPanelProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [scope, setScope] = useState<BookSearchScope>("book");
  const [rawGroups, setRawGroups] = useState<SearchChapterGroup[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchProgress, setSearchProgress] = useState<number | null>(null);
  const [cfiModule, setCfiModule] = useState<CfiModule | null>(null);
  const [lastClickedCfi, setLastClickedCfi] = useState<string | null>(null);
  const searchGenerationRef = useRef(0);
  const activeSearchIteratorRef = useRef<AsyncIterator<FoliateSearchYield> | null>(null);
  /**
   * The last search that ran to the end, so reopening the panel on the same
   * query shows it again instead of walking the whole book a second time.
   */
  const finishedSearchRef = useRef<{ bookId: string; query: string; groups: SearchChapterGroup[] } | null>(null);
  const lastClickedCfiRef = useRef<string | null>(null);
  useEffect(() => { lastClickedCfiRef.current = lastClickedCfi; }, [lastClickedCfi]);
  /** Enter pressed before the typed query ran: go to that query's first hit once one arrives. */
  const pendingFirstHitRef = useRef<string | null>(null);
  /** Which query `rawGroups` belong to, and whether its search has finished. */
  const [resultsFor, setResultsFor] = useState<{ query: string; done: boolean } | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  const { highlights } = useHighlights(bookId);
  const { words } = useDictionary(bookId);

  // Esc closes, same as the other reader panels (AiPanel, FootnotePopover, …).
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Focus (and select any existing text in) the input whenever the reader
  // asks — on first open, and again on every subsequent ⌘F.
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, focusToken]);

  // A fresh book means a fresh query — the last book's results/CFIs mean
  // nothing here.
  useEffect(() => {
    setQuery("");
    setActiveQuery("");
    setRawGroups([]);
    setLastClickedCfi(null);
    setResultsFor(null);
    finishedSearchRef.current = null;
    pendingFirstHitRef.current = null;
  }, [bookId]);

  // epubcfi.js lives in /public, so it comes in through the module bridge the
  // reader already uses elsewhere (highlight-ranges.ts) rather than a direct
  // dynamic import, which Vite's dev server refuses to serve.
  useEffect(() => {
    let cancelled = false;
    loadFoliateModules()
      .then((modules) => {
        if (!cancelled) setCfiModule(modules.epubcfi);
      })
      .catch((error: unknown) => logIgnoredError("reader.book-search-cfi", error));
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounce: typing pauses before the (expensive, whole-book) search fires.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => setActiveQuery(query), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, open]);

  // Runs (and cleanly supersedes) the engine search for `activeQuery`. Both a
  // generation token and the active async iterator are tracked so typing a new
  // query, closing the panel, or unmounting marks the run cancelled and calls
  // `iterator.return?.()` right away, terminating the background chapter walk.
  useEffect(() => {
    const searchEngine = viewRef.current ?? textSearchRef?.current ?? null;
    const generation = ++searchGenerationRef.current;
    const previousIterator = activeSearchIteratorRef.current;
    activeSearchIteratorRef.current = null;
    abortSearchIterator(previousIterator);
    setSearchProgress(null);
    setIsSearching(false);
    // Closing keeps what the panel shows: the reader clears the marks in the
    // text, and reopening puts them back (below) or searches again.
    if (!open) return;
    // An Enter for a query the reader has since typed past no longer stands.
    if (pendingFirstHitRef.current !== activeQuery) pendingFirstHitRef.current = null;
    const finished = finishedSearchRef.current;
    if (finished && finished.bookId === bookId && finished.query === activeQuery && isSearchableQuery(activeQuery)) {
      setRawGroups(finished.groups);
      setResultsFor({ query: activeQuery, done: true });
      if (searchEngine) {
        searchEngine.restoreSearch?.(finished.groups.flatMap((group) => group.hits.map((hit) => hit.cfi)));
        searchEngine.setActiveSearch(lastClickedCfiRef.current);
      }
      return;
    }
    setRawGroups([]);
    setLastClickedCfi(null);
    setResultsFor(null);
    if (!searchEngine) return;
    if (!isSearchableQuery(activeQuery)) {
      // Nothing left to show — and nothing left to show it in, either: drop
      // whatever matches the previous query annotated in the text.
      searchEngine.clearSearch();
      return;
    }
    finishedSearchRef.current = null;
    const collected: SearchChapterGroup[] = [];
    setResultsFor({ query: activeQuery, done: false });
    setIsSearching(true);
    const iterator = searchEngine.search({ query: activeQuery });
    activeSearchIteratorRef.current = iterator;
    const cancel = startCancellableBookSearch(iterator, {
      onProgress: (progress) => {
        if (searchGenerationRef.current !== generation) return;
        setSearchProgress(progress);
      },
      onGroup: (group) => {
        if (searchGenerationRef.current !== generation) return;
        collected.push(group);
        setRawGroups((prev) => [...prev, group]);
      },
      onDone: () => {
        if (activeSearchIteratorRef.current === iterator) {
          activeSearchIteratorRef.current = null;
        }
        if (searchGenerationRef.current !== generation) return;
        finishedSearchRef.current = { bookId, query: activeQuery, groups: collected };
        setResultsFor({ query: activeQuery, done: true });
        setIsSearching(false);
        setSearchProgress(null);
      },
      onError: (error) => {
        if (activeSearchIteratorRef.current === iterator) {
          activeSearchIteratorRef.current = null;
        }
        if (searchGenerationRef.current === generation) {
          setResultsFor({ query: activeQuery, done: true });
          setIsSearching(false);
          setSearchProgress(null);
        }
        logIgnoredError("reader.book-search", error);
      },
    });
    return () => {
      if (activeSearchIteratorRef.current === iterator) {
        activeSearchIteratorRef.current = null;
      }
      cancel();
    };
  }, [activeQuery, bookId, open, textSearchRef, viewRef]);

  const scopeLocations = useMemo(() => {
    if (scope === "highlights") return highlights.map((highlight) => highlight.cfi_range);
    if (scope === "vocab") {
      return words
        .map((word) => word.cfi)
        .filter((cfi): cfi is string => Boolean(cfi));
    }
    return [];
  }, [scope, highlights, words]);

  const filterGroups = useMemo(() => createSearchFilter(scope, scopeLocations, cfiModule),
    [scope, scopeLocations, cfiModule]);
  const displayGroups = useMemo(() => filterGroups(rawGroups), [filterGroups, rawGroups]);

  const resultCount = countHits(displayGroups);
  const resultPosition = searchHitPosition(displayGroups, lastClickedCfi);
  const hasQuery = isSearchableQuery(query);

  const goToHit = (cfi: string) => {
    setLastClickedCfi(cfi);
    (viewRef.current ?? textSearchRef?.current)?.setActiveSearch(cfi);
    onNavigateToCfi(cfi);
  };
  const goToHitRef = useRef(goToHit);
  useEffect(() => { goToHitRef.current = goToHit; });

  const stepHit = (step: 1 | -1) => {
    const target = stepSearchHit(displayGroups, lastClickedCfi, step);
    if (target) goToHit(target);
  };

  // Enter on a query that had not run yet: the first hit, as soon as it is found.
  // Only results of that query count: until its search starts, `rawGroups`
  // still hold the previous query's.
  useEffect(() => {
    const pending = pendingFirstHitRef.current;
    if (pending === null || resultsFor?.query !== pending) return;
    const first = stepSearchHit(displayGroups, null, 1);
    if (first) {
      pendingFirstHitRef.current = null;
      goToHitRef.current(first);
    } else if (resultsFor.done) {
      pendingFirstHitRef.current = null;
    }
  }, [displayGroups, resultsFor]);

  // Keep the current hit in sight in the list as 上一个 / 下一个 walk past it.
  useEffect(() => {
    if (!open || !lastClickedCfi) return;
    resultsRef.current
      ?.querySelector<HTMLElement>("[data-search-hit-current]")
      ?.scrollIntoView?.({ block: "nearest" });
  }, [open, lastClickedCfi]);

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      // A search field empties itself on Esc. Here Esc closes the panel, and
      // the query and its results stay for the next time it opens.
      event.preventDefault();
      return;
    }
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (query !== activeQuery) {
      // Skip the rest of the pause: Enter means "search now".
      pendingFirstHitRef.current = isSearchableQuery(query) ? query : null;
      setActiveQuery(query);
      return;
    }
    stepHit(event.shiftKey ? -1 : 1);
  };

  // Literal `t()` calls so the i18n key-usage scan (tests/i18n-keys.test.ts)
  // can see them — a key built from a template string would be invisible to it.
  const scopeLabels: Record<BookSearchScope, string> = {
    book: t("reader.search.scope.book"),
    highlights: t("reader.search.scope.highlights"),
    vocab: t("reader.search.scope.vocab"),
  };

  if (!open) return null;

  return (
    // Width and docking belong to the reader, not here — see the same note in
    // `TableOfContents`.
    <aside
      aria-label={t("reader.search.title")}
      className={variant === "card"
        ? "flex h-full min-h-0 w-full flex-col"
        : "flex h-full min-h-0 w-full flex-col md:bg-bg-muted md:border-r md:border-border"}
    >
      <div className={variant === "card"
        ? "shrink-0 px-4 pb-2 flex flex-col gap-2"
        : "shrink-0 px-4 pb-2 flex flex-col gap-2 md:border-b md:border-border md:px-5 md:py-3 md:bg-bg-surface"}>
        {/* Below the breakpoint this panel rises in the reader's bottom sheet,
            which already names it — see `narrowSheetProps`. Two identical
            titles stacked one on the other read as a bug. */}
        <h2 className={variant === "card" ? "sr-only" : "hidden md:block text-subhead font-semibold text-text-primary leading-5"}>
          {t("reader.search.title")}
        </h2>
        <div className="flex items-center gap-1.5 h-[30px] touch:h-11 px-2 rounded-lg bg-bg-input border border-border">
          <Search size={14} className="text-text-muted shrink-0" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={t("reader.search.placeholder")}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="flex-1 min-w-0 text-body text-text-primary bg-transparent outline-none placeholder:text-text-placeholder [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <div className="flex gap-1">
          {SCOPES.map((candidate) => (
            <button
              key={candidate}
              type="button"
              onClick={() => setScope(candidate)}
              className={`flex-1 h-[26px] touch:h-9 rounded-full text-caption font-medium cursor-pointer transition-colors ${
                scope === candidate
                  ? "bg-accent-bg text-accent-text"
                  : "text-text-muted hover:bg-bg-input"
              }`}
            >
              {scopeLabels[candidate]}
            </button>
          ))}
        </div>
        {hasQuery && (
          <div className="flex items-center gap-1">
            <p className="flex-1 min-w-0 truncate text-caption text-text-muted leading-4" aria-live="polite">
              {isSearching
                ? t("reader.search.progress", { percent: Math.round((searchProgress ?? 0) * 100) })
                : resultPosition > 0
                  ? t("reader.search.resultPosition", { current: resultPosition, total: resultCount })
                  : t("reader.search.resultCount", { count: resultCount })}
            </p>
            {resultCount > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => stepHit(-1)}
                  aria-label={t("reader.search.previous")}
                  title={t("reader.search.previous")}
                  className="size-[26px] touch:size-9 shrink-0 flex items-center justify-center rounded-full text-text-muted hover:bg-bg-input cursor-pointer transition-colors"
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => stepHit(1)}
                  aria-label={t("reader.search.next")}
                  title={t("reader.search.next")}
                  className="size-[26px] touch:size-9 shrink-0 flex items-center justify-center rounded-full text-text-muted hover:bg-bg-input cursor-pointer transition-colors"
                >
                  <ChevronDown size={14} />
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {isSearching && (
        <div className="shrink-0 px-5 pt-2">
          <ProgressBar
            className="w-full"
            value={searchProgress ?? 0}
            label={t("reader.search.progress", { percent: Math.round((searchProgress ?? 0) * 100) })}
          />
        </div>
      )}

      <div ref={resultsRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
        {!hasQuery ? (
          <div className="empty-state px-4">
            <div className="size-12 rounded-full bg-bg-input flex items-center justify-center mb-3">
              <Search size={20} className="text-text-muted" />
            </div>
            <p className="text-callout text-text-muted">{t("reader.search.empty")}</p>
          </div>
        ) : displayGroups.length === 0 && !isSearching ? (
          <div className="empty-state px-4">
            <div className="size-12 rounded-full bg-bg-input flex items-center justify-center mb-3">
              <SearchX size={20} className="text-text-muted" />
            </div>
            <p className="text-callout text-text-muted">
              {t("reader.search.noResults", { query: activeQuery })}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {displayGroups.map((group, groupIndex) => (
              <div key={`${group.label}-${groupIndex}`}>
                {group.label && (
                  <h3 className="px-1 pb-1 text-caption font-semibold uppercase tracking-wide text-text-muted">
                    {group.label}
                  </h3>
                )}
                <div className="flex flex-col gap-0.5">
                  {group.hits.map((hit) => {
                    const parts = normalizeExcerpt(hit.excerpt);
                    const isActive = lastClickedCfi === hit.cfi;
                    return (
                      <button
                        key={hit.cfi}
                        type="button"
                        data-search-hit-current={isActive ? "" : undefined}
                        aria-current={isActive ? "true" : undefined}
                        onClick={() => goToHit(hit.cfi)}
                        className={`block w-full text-left rounded-[var(--radius-item)] px-2 py-1.5 transition-colors ${
                          isActive ? "bg-accent-bg" : "hover:bg-bg-input"
                        }`}
                      >
                        <span className="text-body leading-5 text-text-secondary break-words">
                          {parts.pre}
                          <mark className="bg-transparent text-accent-text font-semibold">
                            {parts.match}
                          </mark>
                          {parts.post}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
