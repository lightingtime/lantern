import { Fragment, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { isPaletteRowActivation } from "./command-palette/palette-model";
import Button from "./ui/Button";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import type { ChapterChoice } from "../hooks/useShelfAutoStatus";
import type { OnPrepare } from "./ShelfChapterDetails";
import { choosePrepareRow, prepareRows, type PrepareMenu } from "../utils/prepareRows";
import { chapterDigits, chapterUnit, typedRun } from "../utils/shelfChapters";

export const PREPARE_SUBMENU_WIDTH = 272;

/** The inside of the submenu; its place and its hover belong to the menu. */
export default function PrepareBookSubmenu({ bookId, menu, choice, touch, onClose }: {
  bookId: string;
  menu: PrepareMenu;
  choice: ChapterChoice | null;
  /** A finger types in a sheet, clear of the keyboard. */
  touch: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  return prepareRows(menu.view, choice, t, i18n.language).map((rows, index) => (
    <Fragment key={rows[0].id}>
      {index > 0 && <div className="mx-3 my-1.5 h-px bg-border/80" />}
      {rows.map(({ id, label, hint }) => (id === "prepare:choose" && choice && !touch ? (
        <TypedRange key={id} choice={choice} onPrepare={menu.onPrepare} />
      ) : (
        <button
          key={id}
          type="button"
          className="flex h-8 touch:h-11 w-full items-center justify-between gap-3 rounded-[var(--radius-item)] px-3 text-left cursor-pointer hover:bg-accent-bg transition-colors"
          onClick={() => choosePrepareRow(id, bookId, menu, choice, onClose)}
        >
          <span className="shrink-0 text-body font-medium text-text-primary">{label}</span>
          {hint && <span className="truncate text-body tabular-nums text-text-secondary">{hint}</span>}
        </button>
      )))}
    </Fragment>
  ));
}

/** Two numbers and 「开始」. In a sheet, the sheet has the title. */
export function TypedRange({ choice, onPrepare, inSheet = false }: {
  choice: ChapterChoice;
  onPrepare: OnPrepare;
  inSheet?: boolean;
}) {
  const { t } = useTranslation();
  const unit = chapterUnit(choice, t);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [typing, setTyping] = useState(false);
  const problemId = useId();
  // The sheet is all about these numbers, so a keyboard can type at once. A
  // finger's keyboard comes when a box is tapped, not over the rising sheet.
  const firstBox = useRef<HTMLInputElement>(null);
  const ready = !useCoarsePointer() && inSheet;
  useEffect(() => {
    if (ready) firstBox.current?.focus({ preventScroll: true });
  }, [ready]);
  const { run, problem } = typedRun(first, last, choice.count, typing);
  const start = () => {
    setTyping(false);
    if (run) onPrepare(run);
  };
  const wrong = {
    first: problem === "fromOne" ? Number(first || 1) === 0 : problem === "pastEnd" && Number(first) > choice.count,
    last: problem === "swapped" || (problem === "fromOne" ? Number(last || 1) === 0 : problem === "pastEnd" && Number(last) > choice.count),
  };
  const box = (which: "first" | "last") => (
    <input
      ref={which === "first" ? firstBox : undefined}
      value={which === "first" ? first : last}
      onChange={(event) => {
        (which === "first" ? setFirst : setLast)(chapterDigits(event.target.value));
        setTyping(true);
      }}
      onBlur={() => setTyping(false)}
      onKeyDown={(event) => {
        if (!isPaletteRowActivation(event.nativeEvent)) return;
        // Or this Enter would press the button that gets the focus back.
        event.preventDefault();
        start();
      }}
      inputMode="numeric"
      autoComplete="off"
      aria-label={t(which === "first" ? "bookMenu.firstNumber" : "bookMenu.lastNumber")}
      aria-invalid={wrong[which]}
      aria-describedby={problem ? problemId : undefined}
      placeholder={t(which === "first" ? "bookMenu.firstNumber" : "bookMenu.lastNumber")}
      className={`${inSheet ? "h-11 flex-1 text-title" : "h-8 w-[74px] text-body"} min-w-0 rounded-field bg-bg-input text-center tabular-nums text-text-primary outline-none placeholder:text-text-muted focus:ring-[1.5px] focus:ring-inset ${wrong[which] ? "ring-[1.5px] ring-inset ring-danger focus:ring-danger" : "focus:ring-accent"}`}
    />
  );
  return (
    <div className={inSheet ? "px-4.5 pb-3 pt-2.5" : "px-3 pb-2.5 pt-1.5"}>
      {!inSheet && (
        <p className="mb-2 text-body font-medium text-text-primary">
          {t(choice.pages ? "bookMenu.choosePages" : "bookMenu.chooseChapters")}
        </p>
      )}
      <div className="flex items-center">
        {box("first")}
        <span aria-hidden="true" className="w-[22px] text-center text-body text-text-secondary">–</span>
        {box("last")}
        <Button
          type="button"
          size="sm"
          variant={run ? "primary" : "ghost"}
          disabled={!run}
          onClick={start}
          className={`rounded-field! ${inSheet ? "ml-3 h-11 w-[76px] justify-center text-subhead!" : "ml-auto"}`}
        >
          {t("bookMenu.startRange")}
        </Button>
      </div>
      {problem && (
        <p id={problemId} role="alert" className={`mt-2 text-danger-text ${inSheet ? "text-callout" : "text-caption"}`}>
          {t(`shelfAuto.range.problem.${problem}`, { amount: choice.count, unit })}
        </p>
      )}
    </div>
  );
}
