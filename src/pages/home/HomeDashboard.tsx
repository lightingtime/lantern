import type { StartImport } from "./useDriveImport";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { invoke } from "@tauri-apps/api/core";
import { BarChart3, BookA, ChevronRight, GraduationCap, Plus, Search, AiMark } from "../../components/icons.ts";
import type { Book } from "../../hooks/useBooks";
import type { LookupRecord } from "../../hooks/useDictionary";
import { useOpenBook } from "../../hooks/useOpenBook";
import { useReadingPace } from "../../hooks/useOpenCardData";
import { useBookDifficulty } from "../../hooks/useBookDifficulty";
import { openCommandPalette } from "../../components/library-actions";
import TitlebarActions from "../../components/TitlebarActions";
import GlassCircleButton from "../../components/ui/GlassCircleButton";
import {
  SyncStatusCircleButton,
  SyncStatusSheet,
  useSyncButtonState,
} from "../../components/SyncStatus";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import { platform } from "../../services/platform";
import { isNativeChromeActive, type MenuNodePayload, type NavItemPayload } from "../../services/native-ios-chrome/core";
import {
  buildSyncNavItem,
  setHomeDashboardTrailingItems,
  subscribeNativeNavAction,
  useNativeHomeTrailingWidth,
} from "../../services/native-ios-chrome/nav-bar";
import { openSettings } from "../../components/settings-open";
import { avatarInitials } from "../../utils/avatar-initials";
import { nameBookCover } from "../../utils/book-transition";
import { bookCoverSrc, withCoverThumbs } from "../../utils/book-cover";
import { useCoverThumbsReady } from "../../hooks/useCoverThumbsReady";
import {
  chapterLookups,
  greetingFor,
  lastReadOf,
  lastSevenDays,
  minutesLeft,
  secondsPerDay,
  splitDuration,
} from "./home-dashboard-model";

interface HomeDashboardProps {
  userName: string;
  dueForReviewCount: number;
  /** Bumped by the page whenever the library changes, so the hero re-reads. */
  refreshKey: number;
  /** Defers background IPC revalidation while a book-cover return morph is flying. */
  deferRefresh?: boolean;
  onImport: StartImport;
  /** The two sources behind the native `+`, once a drive is connected. */
  importMenu?: MenuNodePayload[];
  onImportFrom: (source: string) => void;
  onReview: () => void;
  onOpenFilter: (filter: string) => void;
}

interface WeekNumbers {
  perDay: number[];
  totalSeconds: number;
  newWords: number;
  lookups: number;
}

let cachedContinueBook: Book | null = null;
let cachedWeekNumbers: WeekNumbers | null = null;
interface ChapterWords { chapter: string; words: string[] }
const cachedChapterWords = new Map<string, ChapterWords | null>();
const cachedLeftMinutes = new Map<string, number | null>();

/**
 * The top of the library: a greeting, the book you were reading, and today
 * (design v2 §5, 「首页 = 接着读」; canvas board 「v2 首页」). Everything below
 * it is the shelf, which `Home` still owns.
 *
 * One component at every width. A phone stacks the date over a larger
 * greeting, swaps the search field and the labelled import button for a round
 * 「+」 and the avatar (the rail's settings door, which a phone has no rail
 * for), tucks the chapter's words out of the 接着读 card, and stands the three
 * 今日 tiles on end so they fit one row.
 */
const HomeDashboard = memo(function HomeDashboard({ userName, dueForReviewCount, refreshKey, deferRefresh = false, onImport, importMenu, onImportFrom, onReview, onOpenFilter }: HomeDashboardProps) {
  const { t, i18n } = useTranslation();
  const [now] = useState(() => new Date());
  const [book, setBook] = useState<Book | null>(() => cachedContinueBook);
  const [week, setWeek] = useState<WeekNumbers | null>(() => cachedWeekNumbers);

  useEffect(() => {
    if (deferRefresh) return;
    let alive = true;
    invoke<{ books: Book[] }>("list_books", {
      filter: "reading",
      search: null,
      collectionId: null,
      cursor: null,
      limit: 1,
      sort: "recent",
    })
      .then((page) => {
        if (!alive) return;
        const next = page.books[0] ?? null;
        cachedContinueBook = next;
        setBook(next);
      })
      .catch(() => { if (alive) setBook(null); });
    return () => { alive = false; };
  }, [refreshKey, deferRefresh]);
  useCoverThumbsReady((ready) => setBook((current) => {
    const next = current ? withCoverThumbs([current], ready)[0] : current;
    if (next) cachedContinueBook = next;
    return next;
  }));

  useEffect(() => {
    if (deferRefresh) return;
    let alive = true;
    const { start, end, days } = lastSevenDays(new Date());
    const query = { periodStart: start, periodEnd: end, scopeBookId: null, timezoneOffsetMinutes: new Date().getTimezoneOffset() };
    Promise.all([
      invoke<{ calendar: Array<{ date: string; activeSeconds: number }>; overview: { totalActiveSeconds: number } }>("get_reading_stats_dashboard", { query }),
      invoke<{ newWordsCount: number; lookupCount: number }>("get_vocab_learning_dashboard", { query }).catch(() => null),
    ])
      .then(([reading, learning]) => {
        if (!alive) return;
        const perDay = secondsPerDay(reading.calendar ?? [], days);
        const nextWeek = {
          perDay,
          totalSeconds: perDay.reduce((sum, s) => sum + s, 0),
          newWords: learning?.newWordsCount ?? 0,
          lookups: learning?.lookupCount ?? 0,
        };
        cachedWeekNumbers = nextWeek;
        setWeek(nextWeek);
      })
      .catch(() => { if (alive) setWeek(null); });
    return () => { alive = false; };
  }, [refreshKey, deferRefresh]);

  const isNarrow = useIsNarrow();
  const nativeChrome = isNativeChromeActive();
  const nativeTrailingWidth = useNativeHomeTrailingWidth();
  const greeting = t(`home.greeting.${greetingFor(now.getHours())}`);
  const date = new Intl.DateTimeFormat(i18n.language, { month: "long", day: "numeric", weekday: "short" }).format(now);
  const reserveNativeTrailing = nativeChrome && isNarrow && nativeTrailingWidth > 0;

  return (
    <div className="flex flex-col gap-5 pb-8 pt-3 md:pt-0">
      <header className="flex items-end justify-between gap-3 md:flex-wrap md:items-center">
        <div
          className="flex min-w-0 flex-1 flex-col-reverse gap-0.5 md:flex-none md:flex-row md:items-baseline md:gap-2.5"
          style={reserveNativeTrailing ? { paddingRight: nativeTrailingWidth } : undefined}
        >
          <h1 data-large-title className="truncate font-serif text-display font-semibold leading-tight tracking-[0.01em] text-text-primary md:text-display">
            {userName ? t("home.greeting.withName", { greeting, name: userName }) : greeting}
          </h1>
          <span className="shrink-0 text-body font-medium text-text-muted md:font-normal">{date}</span>
        </div>
        <TitlebarActions className="flex shrink-0 items-center gap-2">
          {!nativeChrome && (
            <button
              type="button"
              onClick={openCommandPalette}
              className="toolbar-search hidden w-[260px] cursor-pointer md:flex text-left text-body text-text-muted"
            >
              <Search size={14} className="shrink-0" />
              <span className="flex-1 truncate">{t("palette.placeholder")}</span>
              <kbd className="rounded border border-border bg-bg-page px-1.5 font-sans text-micro text-text-muted">
                {platform.id === "macos" ? "⌘K" : "Ctrl K"}
              </kbd>
            </button>
          )}
          {isNarrow ? (
            nativeChrome ? (
              <NativeHomeNavBarSync userName={userName} onImport={onImport} importMenu={importMenu} onImportFrom={onImportFrom} />
            ) : (
              <>
                <SyncStatusCircleButton />
                <GlassCircleButton
                  data-haptic="light"
                  onClick={onImport}
                  label={t("home.import")}
                  icon={<Plus size={20} strokeWidth={2} aria-hidden="true" />}
                />
                <GlassCircleButton
                  data-haptic="light"
                  onClick={() => openSettings()}
                  label={t("settings.title")}
                  icon={<span aria-hidden="true" className="font-serif text-callout font-semibold leading-none">{avatarInitials(userName || t("settings.general.displayNameDefault"))}</span>}
                />
              </>
            )
          ) : (
            <button
              type="button"
              onClick={onImport}
              className="flex h-9 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-accent px-4 text-body font-semibold text-on-accent shadow-sm transition-colors duration-[var(--motion-instant)] hover:bg-accent-hover"
            >
              <Plus size={14} strokeWidth={2.4} />
              <span>{t("home.import")}</span>
            </button>
          )}
        </TitlebarActions>
      </header>

      {book && <ContinueCard book={book} now={now} refreshKey={refreshKey} deferRefresh={deferRefresh} />}

      <section aria-label={t("home.today.label")} className="flex flex-col gap-2">
        {nativeChrome && isNarrow && (
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-subhead font-semibold text-text-primary">
              {t("home.today.label")}
            </h2>
            <button
              type="button"
              data-haptic="light"
              data-native-stats-entry
              onClick={() => onOpenFilter("stats")}
              className="tap-44 inline-flex cursor-pointer items-center gap-0.5 text-body font-medium text-accent-text transition-opacity duration-[var(--motion-instant)] active:opacity-60"
            >
              <span>{t("nav.stats")}</span>
              <ChevronRight size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}
        <div className="grid grid-cols-3 gap-2 md:gap-3">
          <TodayTile
            icon={<GraduationCap size={16} />}
            onClick={onReview}
            title={dueForReviewCount > 0 ? t("home.today.due", { count: dueForReviewCount }) : t("home.today.noneDue")}
            detail={dueForReviewCount > 0 ? t("home.today.dueAction") : t("home.today.noneDueDetail")}
            accent={dueForReviewCount > 0}
          />
          <TodayTile
            icon={<BarChart3 size={16} />}
            onClick={() => onOpenFilter("stats")}
            title={week ? weekTitle(t, week.totalSeconds) : "—"}
            detail={week ? <WeekBars perDay={week.perDay} label={t("home.today.weekBars")} /> : null}
          />
          <TodayTile
            icon={<BookA size={16} />}
            onClick={() => onOpenFilter("vocab")}
            title={week ? t("home.today.words", { count: week.newWords }) : "—"}
            detail={week ? t("home.today.lookups", { count: week.lookups }) : null}
          />
        </div>
      </section>
    </div>
  );
});

export default HomeDashboard;

/**
 * Headless bridge mounted only on compact iOS (`isNativeChromeActive() && isNarrow`):
 * mirrors sync / import / avatar actions into `NativeNavBarModule`'s top-right
 * Liquid Glass circle buttons and opens the Web sync sheet when tapped.
 * Unmounting (or `<Activity mode="hidden">` on workspace switch) clears them.
 */
function NativeHomeNavBarSync({
  userName,
  onImport,
  importMenu,
  onImportFrom,
}: {
  userName: string;
  onImport: () => void;
  importMenu?: MenuNodePayload[];
  onImportFrom: (source: string) => void;
}) {
  const { t } = useTranslation();
  const sync = useSyncButtonState();
  const [syncSheetOpen, setSyncSheetOpen] = useState(false);
  const onImportRef = useRef(onImport);
  const onImportFromRef = useRef(onImportFrom);

  useEffect(() => {
    onImportRef.current = onImport;
    onImportFromRef.current = onImportFrom;
  }, [onImport, onImportFrom]);

  const initials = avatarInitials(userName || t("settings.general.displayNameDefault"));
  const importLabel = t("home.import");
  const settingsLabel = t("settings.title");

  const trailingItems = useMemo<NavItemPayload[]>(() => {
    const items: NavItemPayload[] = [];
    if (sync.visible) {
      items.push(buildSyncNavItem(sync.state, sync.label));
    }
    items.push({
      id: "import",
      sfSymbol: "plus",
      accessibilityLabel: importLabel,
      ...(importMenu && { menu: importMenu }),
    });
    items.push({
      id: "avatar",
      title: initials,
      accessibilityLabel: settingsLabel,
    });
    return items;
  }, [sync.visible, sync.state, sync.label, importLabel, importMenu, initials, settingsLabel]);

  useEffect(() => {
    setHomeDashboardTrailingItems(trailingItems);
  }, [trailingItems]);

  useEffect(() => {
    return () => {
      setHomeDashboardTrailingItems([]);
    };
  }, []);

  useEffect(() => {
    return subscribeNativeNavAction(({ actionId, menuItemId }) => {
      if (actionId === "sync") setSyncSheetOpen(true);
      else if (actionId === "import" && menuItemId) onImportFromRef.current(menuItemId);
      else if (actionId === "import") onImportRef.current();
      else if (actionId === "avatar") openSettings();
    });
  }, []);

  if (!sync.visible) return null;
  return (
    <SyncStatusSheet
      activity={sync.activity}
      open={syncSheetOpen}
      onClose={() => setSyncSheetOpen(false)}
    />
  );
}

function weekTitle(t: (key: string, options?: Record<string, unknown>) => string, seconds: number): string {
  const { hours, minutes } = splitDuration(seconds);
  if (hours === 0 && minutes === 0) return t("home.today.weekNone");
  if (hours === 0) return t("home.today.weekMinutes", { minutes });
  return minutes === 0 ? t("home.today.weekHoursOnly", { hours }) : t("home.today.weekHours", { hours, minutes });
}

function ContinueCard({ book, now, refreshKey, deferRefresh = false }: { book: Book; now: Date; refreshKey: HomeDashboardProps["refreshKey"]; deferRefresh?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const openInReader = useOpenBook();
  const pace = useReadingPace(deferRefresh ? null : book.id);
  const { difficulty } = useBookDifficulty(deferRefresh ? undefined : book.id);
  const [chapterWords, setChapterWords] = useState<ChapterWords | null>(() => cachedChapterWords.get(book.id) ?? null);

  useEffect(() => {
    if (deferRefresh) return;
    let alive = true;
    invoke<{ chapter: string; lookups: LookupRecord[] } | null>("current_chapter", { bookId: book.id })
      .then((found) => found && { chapter: found.chapter, words: chapterLookups(found.lookups, found.chapter) })
      .then((next) => {
        if (!alive) return;
        cachedChapterWords.set(book.id, next);
        setChapterWords(next);
      })
      .catch(() => { if (alive) setChapterWords(null); });
    return () => { alive = false; };
  }, [book.id, book.current_cfi, refreshKey, deferRefresh]);

  const progress = Math.round(book.progress);
  const liveLeft = minutesLeft(
    difficulty?.totalTokens,
    book.progress,
    pace.value?.bookWordsPerMinute ?? pace.value?.overallWordsPerMinute,
  );
  useEffect(() => {
    if (!deferRefresh && liveLeft !== null) cachedLeftMinutes.set(book.id, liveLeft);
  }, [book.id, deferRefresh, liveLeft]);
  const left = deferRefresh ? (cachedLeftMinutes.get(book.id) ?? null) : liveLeft;
  const leftLabel = left === null
    ? null
    : left >= 60
      ? t("home.continue.leftHours", { hours: Math.floor(left / 60), minutes: left % 60 })
      : t("home.continue.leftMinutes", { minutes: left });
  const lastRead = lastReadOf(book.updated_at, now);
  const lastReadLabel = lastRead.kind === "daysAgo"
    ? t("home.continue.daysAgo", { count: lastRead.days })
    : t(`home.continue.${lastRead.kind}`);
  const coverRef = useRef<HTMLButtonElement>(null);
  const resume = () => {
    nameBookCover(coverRef.current);
    // No `cfi`: the reader already reopens a book where it was left
    // (`useFoliateView` restores `current_cfi`). A `?cfi=` arrival is a jump
    // instead, which flashes its target and offers "Back" — and the saved
    // position is the whole visible range, so the flash painted the first
    // screen purple (2026-12-08).
    openInReader(book.id);
  };

  return (
    <section
      aria-label={t("home.continue.label")}
      className="content-block flex"
    >
      <div className="flex min-w-0 flex-1 items-center gap-4 px-4 py-4 md:gap-5 md:px-6 md:py-5">
        <button
          type="button"
          ref={coverRef}
          data-book-cover={book.id}
          data-cover-source="continue"
          data-haptic="light"
          onClick={resume}
          aria-label={t("home.continue.resumeBook", { title: book.title })}
          className="book-cover relative h-[106px] w-[76px] shrink-0 md:h-[134px] md:w-[96px] cursor-pointer overflow-hidden rounded-[3px_8px_8px_3px] bg-bg-muted shadow-card"
        >
          {bookCoverSrc(book) ? (
            <img src={bookCoverSrc(book) ?? undefined} alt="" className="h-full w-full object-cover" />
          ) : (
            <span className="flex h-full items-end p-2.5 text-left font-serif text-caption leading-tight text-text-secondary">{book.title}</span>
          )}
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="text-caption font-semibold tracking-[0.08em] text-accent-text">
            {t("home.continue.eyebrow", { when: lastReadLabel })}
          </div>
          <div className="truncate font-serif text-title font-semibold leading-tight text-text-primary md:text-headline">{book.title}</div>
          <div className="truncate text-body text-text-secondary">
            {[book.author, chapterWords?.chapter].filter(Boolean).join(" · ")}
          </div>
          <div className="mt-0.5 flex items-center gap-2.5">
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-bg-input">
              <div className="h-full rounded-full bg-accent transition-[width] duration-[var(--motion-base)]" style={{ width: `${progress}%` }} />
            </div>
            <span className="shrink-0 text-caption tabular-nums text-text-secondary">
              {leftLabel ? `${progress}% · ${leftLabel}` : `${progress}%`}
            </span>
          </div>
          <div className="mt-1.5 flex gap-2">
            <button
              type="button"
              data-haptic="light"
              onClick={resume}
              className="h-[34px] cursor-pointer rounded-[9px] bg-text-primary px-4 text-body font-semibold text-bg-page transition-opacity duration-[var(--motion-instant)] hover:opacity-90"
            >
              {t("home.continue.resume")}
            </button>
            <button
              type="button"
              onClick={() => navigate(`/book/${book.id}`)}
              className="h-[34px] cursor-pointer rounded-[9px] border border-border px-3.5 text-body text-text-secondary transition-colors duration-[var(--motion-instant)] hover:bg-bg-input"
            >
              {t("home.continue.bookPage")}
            </button>
          </div>
        </div>
      </div>
      {chapterWords && chapterWords.words.length > 0 && (
        <aside
          aria-label={t("home.continue.chapterLabel")}
          className="hidden w-[320px] shrink-0 flex-col gap-2 bg-bg-input px-5 py-5 md:flex"
        >
          <div className="flex items-center gap-1.5 text-caption font-semibold tracking-[0.06em] text-text-muted">
            <AiMark size={12} className="text-accent-text" />
            {t("home.continue.chapterLabel")}
          </div>
          <p className="line-clamp-2 font-serif text-callout leading-snug text-text-primary">{chapterWords.chapter}</p>
          <div className="mt-auto flex flex-wrap gap-1.5">
            {chapterWords.words.map((word) => (
              <span key={word} className="rounded-full bg-bg-surface px-2 py-0.5 font-serif text-caption text-text-secondary">
                {word}
              </span>
            ))}
          </div>
        </aside>
      )}
    </section>
  );
}

function TodayTile({ icon, title, detail, onClick, accent = false }: {
  icon: React.ReactNode;
  title: string;
  detail: React.ReactNode;
  onClick: () => void;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-w-0 cursor-pointer flex-col items-start gap-2 content-block rounded-xl px-3 py-3 text-left md:flex-row md:items-center md:gap-3 md:px-4 md:py-3.5 transition-colors duration-[var(--motion-instant)] hover:bg-bg-input"
    >
      <span className={`flex size-8 shrink-0 items-center justify-center rounded-lg ${accent ? "bg-accent-bg text-accent-text" : "bg-bg-input text-text-muted"}`}>
        {icon}
      </span>
      <span className="flex w-full min-w-0 flex-1 flex-col gap-1">
        <span className="line-clamp-2 break-keep wrap-anywhere text-body font-semibold leading-snug text-text-primary md:truncate md:text-body md:leading-normal">{title}</span>
        {typeof detail === "string" ? <span className="truncate text-caption text-text-muted">{detail}</span> : detail}
      </span>
    </button>
  );
}

function WeekBars({ perDay, label }: { perDay: number[]; label: string }) {
  const max = Math.max(...perDay, 1);
  return (
    <span role="img" aria-label={label} className="flex h-5 items-end gap-[3px]">
      {perDay.map((seconds, index) => (
        <span
          key={index}
          className={`w-2 rounded-[2px] ${index === perDay.length - 1 ? "bg-accent" : "bg-text-muted/35"}`}
          style={{ height: `${Math.max(2, Math.round((seconds / max) * 20))}px` }}
        />
      ))}
    </span>
  );
}
