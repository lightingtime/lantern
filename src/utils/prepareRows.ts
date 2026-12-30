import { prepareWholeBookLabel, type ChapterChoice, type ShelfAutoActions, type ShelfAutoView } from "../hooks/useShelfAutoStatus.ts";
import { chapterUnit, formatRuns, nextRun } from "./shelfChapters.ts";

type Run = [number, number];
type Translator = (key: string, options?: Record<string, unknown>) => string;

/** One line of 「整理这本书」. Its `id` says all it does: see `actOnPrepareRow`. */
export interface PrepareRow {
  id: string;
  label: string;
  hint?: string;
}

const PREFIX = "prepare:";

/** The lines of 「整理这本书」 for a book as it stands, in groups. */
export function prepareRows(
  view: ShelfAutoView | null,
  choice: ChapterChoice | null,
  t: Translator,
  language: string | undefined,
): PrepareRow[][] {
  const chapters = view?.chapters;
  const unit = chapterUnit({ pages: choice?.pages ?? false }, t);
  const numbers = (run: Run) => t("shelfAuto.range.numbers", { ranges: formatRuns([run], t), unit });
  const groups: PrepareRow[][] = [];

  if (view?.paused) {
    groups.push([{
      id: `${PREFIX}goOn`,
      label: t("shelfAuto.goOn"),
      hint: chapters && chapters.count > 0
        ? t("shelfAuto.range.line.paused", { done: chapters.done, total: chapters.total, unit })
        : t("shelfAuto.paused"),
    }]);
  } else if (view && ["running", "queued", "retrying"].includes(view.state)) {
    groups.push([{
      id: `${PREFIX}pause`,
      label: t("shelfAuto.pause"),
      hint: chapters?.current === undefined ? undefined : t("shelfAuto.range.current", { number: chapters.current, unit }),
    }]);
  }

  const canChoose = choice !== null && choice.count > 1;
  const orders: PrepareRow[] = [{
    id: `${PREFIX}all`,
    label: prepareWholeBookLabel(t, language),
    hint: canChoose ? numbers([1, choice.count]) : undefined,
  }];
  groups.push(orders);
  // Every chapter is part of the whole book, unless that rests.
  if (!canChoose || (view?.wholeBook === true && !view.paused)) return groups;

  const ends = new Set<number>();
  for (const howMany of [20, 50]) {
    const run = nextRun(choice, howMany);
    if (!run || ends.has(run[1])) continue;
    ends.add(run[1]);
    orders.push({
      id: `${PREFIX}${run[0]}-${run[1]}`,
      label: t(chapters ? "shelfAuto.range.next" : "shelfAuto.range.ahead", { amount: run[1] - run[0] + 1, unit }),
      hint: numbers(run),
    });
  }
  groups.push([{
    id: `${PREFIX}choose`,
    label: `${t(choice.pages ? "bookMenu.choosePages" : "bookMenu.chooseChapters")}…`,
  }]);
  return groups;
}

/** Whether a chosen menu line is one of these. */
export function isPrepareRow(id: string): boolean {
  return id.startsWith(PREFIX);
}

/** Do what a line says. The numbers are the ones the reader saw. */
export function actOnPrepareRow(id: string, does: {
  pause: () => void;
  goOn: () => void;
  choose: () => void;
  prepare: (chapters: Run | null) => void;
}): void {
  const what = id.slice(PREFIX.length);
  if (what === "pause" || what === "goOn" || what === "choose") return does[what]();
  if (what === "all") return does.prepare(null);
  const run = /^(\d+)-(\d+)$/.exec(what);
  if (run) does.prepare([Number(run[1]), Number(run[2])]);
}

/** What 「整理这本书」 needs to know and do for one book. */
export interface PrepareMenu {
  view: ShelfAutoView | null;
  actions: ShelfAutoActions;
  /** Some chapters, or the whole book (`null`). */
  onPrepare: (chapters: Run | null) => void;
  /** 「选择章节…」 where the two numbers don't fit in the menu. */
  onChoose: (choice: ChapterChoice) => void;
}

/** Do what a line of 「整理这本书」 says, and leave the menu it was in. */
export function choosePrepareRow(id: string, bookId: string, menu: PrepareMenu, choice: ChapterChoice | null, onClose: () => void) {
  actOnPrepareRow(id, {
    pause: () => { onClose(); menu.actions.pause(bookId); },
    goOn: () => { onClose(); menu.actions.goOn(bookId); },
    choose: () => { if (choice) menu.onChoose(choice); },
    prepare: menu.onPrepare,
  });
}
