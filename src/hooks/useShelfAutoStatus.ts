import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { useSettings } from "./useSettings.ts";
import { platform } from "../services/platform.ts";
import { backgroundHold, type HoldableModel } from "../utils/backgroundHold.ts";
import type { AiServiceFailure } from "../utils/aiFailure.ts";
import { afterBookReturnMorph, isBookReturnMorphActive } from "../utils/book-return-morph.ts";

/** Mirrors the backend's `AutoState` (`commands/shelf_auto_status.rs`). */
export type ShelfAutoState = "queued" | "running" | "retrying" | "done" | "skipped" | "failed";

/** Mirrors `AutoItem`: one job for one book. */
export interface ShelfAutoItem {
  job: string;
  state: ShelfAutoState;
  /** Units finished and in all: chunks for the passage locators, chapters for a reading aid. */
  done?: number;
  total?: number;
  /** What stopped the job, broke it off, or kept its skipped parts from it, as the backend wrote it. */
  error?: string;
}

/** Mirrors `ChapterStatus` (`shelf_auto_status/chapters/status.rs`). */
export interface ShelfChapters {
  /** The numbers are pages, not chapters. */
  pages: boolean;
  /** 0, and so are the rest, while the book has no index to count by. */
  count: number;
  ready: number;
  /** First and last of each run. */
  readyRanges: [number, number][];
  /** The last order. */
  askedRanges: [number, number][];
  total: number;
  done: number;
  current?: number;
  /** Where 「接着往后」 begins. */
  next?: number;
  error?: string;
}

/** Mirrors `ChapterChoice` (`shelf_auto_status/chapters.rs`). */
export interface ChapterChoice {
  pages: boolean;
  /** 0: the book has no index yet. */
  count: number;
  /** Where 「往后」 begins; none when nothing is left. */
  next: number | null;
}

/** What the reader can do about a book's background work. */
export interface ShelfAutoActions {
  retry: (bookId: string) => void;
  pause: (bookId: string) => void;
  /** 「继续」: the only retry that ends a pause. */
  goOn: (bookId: string) => void;
  /** Rejects when the book has no index; whether there was anything to do. */
  prepareChapters: (bookId: string, first: number, last: number) => Promise<boolean> | "no_background_model";
  prepareWholeBook: (bookId: string) => PrepareWholeBookResult;
}

/** Mirrors `ShelfAutoStatus`. */
export interface ShelfAutoStatus {
  bookId: string;
  state: ShelfAutoState;
  items: ShelfAutoItem[];
  /** True when the book was explicitly queued via 「整理整本书」. */
  wholeBook?: boolean;
  /** The reader paused it: only the reader takes it up again. */
  paused?: boolean;
  /** Only some chapters were asked for: `items` is empty. */
  chapters?: ShelfChapters;
}

/** What a card shows: the book's status, with background work held for the reader folded in. */
export interface ShelfAutoView extends ShelfAutoStatus {
  /** Background work as a whole is held (no balance, a refused key…): why. */
  hold: AiServiceFailure | null;
  /** Items finished. */
  finished: number;
}

export type PrepareWholeBookResult = "queued" | "no_background_model";

const CHAPTER_JOBS = new Set(["pregloss", "sentence_gloss", "weave"]);

/** Translation key variables keep new fallback strings decoupled from en/zh.json merges. */
const PREPARE_WHOLE_BOOK_KEY = "bookMenu.prepareWholeBook";
const WHOLE_BOOK_CLOUD_KEY = "shelfAuto.wholeBookCloudFirst";
const WHOLE_BOOK_MISSING_KEY = "shelfAuto.wholeBookMissingFile";
const WHOLE_BOOK_NO_MODEL_KEY = "shelfAuto.wholeBookNoModel";

type Translator = (key: string, options?: Record<string, unknown>) => string;

function isChineseLocale(language: string | undefined): boolean {
  return (language ?? "").toLowerCase().startsWith("zh");
}

export function prepareWholeBookLabel(t: Translator, language: string | undefined): string {
  return t(PREPARE_WHOLE_BOOK_KEY, {
    defaultValue: isChineseLocale(language) ? "整理整本书" : "Get whole book ready",
  });
}

export function wholeBookUnavailableNotice(t: Translator, language: string | undefined): string {
  return t(WHOLE_BOOK_CLOUD_KEY, {
    defaultValue: isChineseLocale(language)
      ? "这本书还在云端，先打开下载到本机再整理"
      : "This book is still in iCloud. Download it to this device first.",
  });
}

export function wholeBookMissingFileNotice(t: Translator, language: string | undefined): string {
  return t(WHOLE_BOOK_MISSING_KEY, {
    defaultValue: isChineseLocale(language)
      ? "找不到这本书的文件，先检查文件位置再整理"
      : "The book file is missing on this device.",
  });
}

export function wholeBookNoModelNotice(t: Translator, language: string | undefined): string {
  return t(WHOLE_BOOK_NO_MODEL_KEY, {
    defaultValue: isChineseLocale(language)
      ? "先在设置里选一个后台模型，再整理整本书"
      : "Choose a background model in Settings before getting a whole book ready.",
  });
}

function activeChapterJob(view: ShelfAutoView) {
  if (view.state !== "running") return null;
  return view.items.find(
    (item) => CHAPTER_JOBS.has(item.job) && item.state === "running" && typeof item.total === "number" && item.total > 0,
  );
}

/** Active chapter-by-chapter progress when a reading aid is running, else `null`. */
export function chapterProgressOf(view: ShelfAutoView): { done: number; total: number } | null {
  const active = activeChapterJob(view);
  if (!active || typeof active.total !== "number") return null;
  return { done: active.done ?? 0, total: active.total };
}

/** English books count chapters twice. Name the pass so a reset is unambiguous. */
export function formatShelfCardProgress(
  view: ShelfAutoView,
  t: Translator,
  language: string | undefined,
  compact = false,
): string {
  const active = activeChapterJob(view);
  if (active?.job === "pregloss" || active?.job === "sentence_gloss") {
    const key = active.job === "pregloss" ? "shelfAuto.words" : "shelfAuto.sentences";
    return t(compact ? `${key}Short` : key, { done: active.done ?? 0, total: active.total });
  }
  return formatShelfAutoRunningLine(view, t, language, compact);
}

/**
 * Generic progress for a single chapter pass or the remaining items:
 * - While working through chapters: 「整理中 3 / 18 章」 (compact: 「3 / 18 章」;
 *   en: "Getting ready · 3 / 18 chapters").
 * - Otherwise (non-chapter wrap-up jobs or aggregate progress): falls back to
 *   the item count 「整理中 3/5」.
 */
export function formatShelfAutoRunningLine(
  view: ShelfAutoView,
  t: Translator,
  language: string | undefined,
  compact = false,
): string {
  const chapter = chapterProgressOf(view);
  if (chapter) {
    const chaptersText = t("shelfAuto.item.chapters", { done: chapter.done, total: chapter.total });
    if (compact) {
      return isChineseLocale(language)
        ? chaptersText
        : t("shelfAuto.countOnly", { done: chapter.done, total: chapter.total });
    }
    const prefix = t("shelfAuto.state.running");
    return isChineseLocale(language) ? `${prefix} ${chaptersText}` : `${prefix} · ${chaptersText}`;
  }
  const total = view.items.length;
  return compact
    ? t("shelfAuto.countOnly", { done: view.finished, total })
    : t("shelfAuto.running", { done: view.finished, total });
}

/** 「跳过 12 段」, or `null` for a skipped job that has no parts to count. */
export function skippedPartsOf(item: ShelfAutoItem, t: Translator): string | null {
  const count = (item.total ?? 0) - (item.done ?? 0);
  if (item.state !== "skipped" || count <= 0) return null;
  if (item.job === "grounding_context") return t("shelfAuto.item.skippedPassages", { count });
  return CHAPTER_JOBS.has(item.job) ? t("shelfAuto.item.skippedChapters", { count }) : null;
}

/**
 * The line of a finished book: 「整理好了」, and what it goes without when that
 * is one count. Passages and chapters do not add up, so two jobs with gaps
 * say only that some parts were skipped.
 */
export function formatShelfAutoDoneLine(view: ShelfAutoView, t: Translator, compact = false): string {
  const skipped = view.items.filter((item) => item.state === "skipped");
  if (compact || skipped.length === 0) return t("shelfAuto.done");
  const what = skipped.length === 1 ? skippedPartsOf(skipped[0], t) : null;
  return what ? t("shelfAuto.doneSkipped", { what }) : t("shelfAuto.doneSkippedMixed");
}

/** Whether the shelf line should be drawn for this book at all. */
export function showsShelfAutoLine(view: ShelfAutoView | null, everOpened: boolean): view is ShelfAutoView {
  if (!view) return false;
  // A book prepared via 「整理整本书」 keeps 「✓ 整理好了」 visible even after opening.
  if (view.wholeBook || view.chapters) return true;
  // A book being read goes back to its progress the moment it is done.
  return !(view.state === "done" && everOpened);
}

export const SHELF_AUTO_STATUS_EVENT = "shelf-auto-status";

export function listShelfAutoStatus(bookIds?: string[]): Promise<ShelfAutoStatus[]> {
  return invoke<ShelfAutoStatus[]>("list_shelf_auto_status", { bookIds: bookIds ?? null });
}

export function retryShelfAutoStatus(
  bookIds: string[],
  options?: { wholeBook?: boolean },
): Promise<void> {
  if (options?.wholeBook) {
    return invoke<void>("retry_shelf_auto_status", { bookIds, wholeBook: true });
  }
  return invoke<void>("retry_shelf_auto_status", { bookIds });
}

/** Explicitly queue 「整理整本书」 for one book without touching `lib.rs`. */
export function prepareWholeBookCommand(bookId: string): Promise<void> {
  return retryShelfAutoStatus([bookId], { wholeBook: true });
}

/**
 * Quietly start downloading the free open-source ECDICT offline dictionary when
 * it is neither installed nor already downloading, so offline lookups stay fast.
 */
export async function ensureOfflineDictionarySilently(): Promise<boolean> {
  try {
    const status = await invoke<{ ecdict?: { state?: string } }>("offline_dictionary_status");
    if (status?.ecdict?.state === "not_downloaded") {
      await invoke("offline_dictionary_download");
      return true;
    }
  } catch {
    // Best-effort companion; never block or surface errors during whole-book prep.
  }
  return false;
}

/**
 * The reader opened the book: 「整理好了」 has been seen, and with 问整本书 on
 * the book starts getting ready for questions (the backend checks the switch).
 */
export function markShelfAutoStatusSeen(bookId: string): Promise<void> {
  return invoke<void>("mark_shelf_auto_status_seen", { bookId, prepareQuestions: platform.hasEmbeddingIndex });
}

/**
 * The view of one book's status, with a hold applied. A book still working
 * while background work is held reads as stopped, for the hold's reason: it
 * is not going to move until the reader does something.
 */
export function shelfAutoView(status: ShelfAutoStatus, hold: AiServiceFailure | null): ShelfAutoView {
  const finished = status.items.filter((item) => item.state === "done").length;
  const held = hold && status.state !== "done" && !status.paused ? hold : null;
  return { ...status, state: held ? "failed" : status.state, hold: held, finished };
}

/**
 * The shelf's background-work status lines (docs/impls/home-ai-status.md).
 *
 * One call for the whole shelf, then one per book as `shelf-auto-status`
 * says that book moved — never a timer. A new import refreshes the lot.
 * Nothing is said unless the backend follows the book, which it only does
 * once a background model is chosen and a switch is on.
 *
 * When background work was held and is no longer (the reader topped up, or
 * the model answered again), the stopped books are queued again: that is
 * what the hold's own sentence promises.
 */
export function useShelfAutoStatus(): {
  statusOf: (bookId: string) => ShelfAutoView | null;
  actions: ShelfAutoActions;
} {
  const { settings } = useSettings();
  const backgroundId = settings.ai_background_profile_id;
  const [rows, setRows] = useState<Map<string, ShelfAutoStatus>>(new Map());
  const [hold, setHold] = useState<AiServiceFailure | null>(null);
  const rowsRef = useRef(rows);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);

  const reloadAll = useCallback(() => {
    listShelfAutoStatus()
      .then((list) => setRows(new Map(list.map((row) => [row.bookId, row]))))
      .catch(() => {});
  }, []);

  const reloadHold = useCallback(() => {
    if (!backgroundId) {
      setHold(null);
      return;
    }
    invoke<HoldableModel[]>("ai_list_profiles")
      .then((models) => setHold(backgroundHold(models, backgroundId)))
      .catch(() => {});
  }, [backgroundId]);

  useEffect(() => {
    if (!backgroundId) {
      setRows(new Map());
      return;
    }
    if (isBookReturnMorphActive()) {
      return afterBookReturnMorph(() => {
        reloadAll();
        reloadHold();
      });
    }
    reloadAll();
    reloadHold();
  }, [backgroundId, reloadAll, reloadHold]);

  useEffect(() => {
    if (!backgroundId) return;
    let alive = true;
    const moved = listen<{ bookId: string }>(SHELF_AUTO_STATUS_EVENT, (event) => {
      const bookId = event.payload.bookId;
      listShelfAutoStatus([bookId])
        .then((list) => {
          if (!alive) return;
          setRows((current) => {
            const next = new Map(current);
            const row = list.find((item) => item.bookId === bookId);
            if (row) next.set(bookId, row);
            else next.delete(bookId);
            return next;
          });
          // A stop may be the model being held; a run may be it answering again.
          const row = list[0];
          if (!row || row.state !== "queued") reloadHold();
        })
        .catch(() => {});
    });
    const imported = listen("book-imported", () => reloadAll());
    return () => {
      alive = false;
      moved.then((stop) => stop());
      imported.then((stop) => stop());
    };
  }, [backgroundId, reloadAll, reloadHold]);

  // Held, then not: carry on where it stopped.
  const wasHeld = useRef(false);
  useEffect(() => {
    if (hold) {
      wasHeld.current = true;
      return;
    }
    if (!wasHeld.current) return;
    wasHeld.current = false;
    const stopped = [...rowsRef.current.values()].filter((row) => row.state === "failed" || row.state === "retrying").map((row) => row.bookId);
    if (stopped.length > 0) retryShelfAutoStatus(stopped).catch(() => {});
  }, [hold]);

  const statusOf = useCallback(
    (bookId: string) => {
      const row = rows.get(bookId);
      return row ? shelfAutoView(row, hold) : null;
    },
    [rows, hold],
  );

  const retry = useCallback(
    (bookId: string) => {
      reloadHold();
      retryShelfAutoStatus([bookId]).catch(() => {});
    },
    [reloadHold],
  );

  const prepareWholeBook = useCallback(
    (bookId: string): PrepareWholeBookResult => {
      if (!backgroundId) {
        return "no_background_model";
      }
      reloadHold();
      prepareWholeBookCommand(bookId)
        .then(() => listShelfAutoStatus([bookId]))
        .then((list) => {
          const row = list.find((item) => item.bookId === bookId);
          if (!row) return;
          setRows((current) => {
            const next = new Map(current);
            next.set(bookId, row);
            return next;
          });
        })
        .catch(() => {});
      void ensureOfflineDictionarySilently();
      return "queued";
    },
    [backgroundId, reloadHold],
  );

  const actions = useMemo<ShelfAutoActions>(() => ({
    retry,
    prepareWholeBook,
    pause: (bookId) => {
      invoke("pause_shelf_auto_status", { bookId }).catch(() => {});
    },
    goOn: (bookId) => {
      reloadHold();
      invoke("retry_shelf_auto_status", { bookIds: [bookId], goOn: true }).catch(() => {});
    },
    prepareChapters: (bookId, first, last) => {
      if (!backgroundId) return "no_background_model";
      reloadHold();
      return invoke<boolean>("prepare_book_chapters", { bookId, first, last });
    },
  }), [backgroundId, retry, prepareWholeBook, reloadHold]);

  return { statusOf, actions };
}
