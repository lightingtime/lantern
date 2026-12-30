import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { ChevronDown } from "../icons.ts";
import SelectablePress from "../SelectablePress";
import { useRelationWords } from "../people-graph/relation-words";
import type { SavedPerson, SavedRelation } from "../people-graph/saved-relations";
import { ROWS_SHOWN, type RelationRow, type Tie } from "./relation-rows";

interface PersonRelationsProps {
  personId: string;
  rows: readonly RelationRow[];
  /** What a selected statement is about, for the selection menu. */
  textAbout(subject: string): Record<string, string>;
  link(person: SavedPerson, className: string): ReactNode;
  busyKey: string | null;
  onJump(relation: SavedRelation): void;
}

export default function PersonRelations(props: PersonRelationsProps) {
  const { t } = useTranslation();
  const [all, setAll] = useState(false);
  const moreId = useId();
  const { rows } = props;
  const rest = rows.slice(ROWS_SHOWN);
  return (
    <>
      <ul>{rows.slice(0, ROWS_SHOWN).map((row) => <Row key={row.person.id} row={row} {...props} />)}</ul>
      {rest.length > 0 ? (
        <>
          <div id={moreId} className="motion-collapse" data-open={all} inert={!all}>
            <ul>{rest.map((row) => <Row key={row.person.id} row={row} {...props} />)}</ul>
          </div>
          <button
            type="button"
            aria-expanded={all}
            aria-controls={moreId}
            className="tap-44 flex h-9 cursor-pointer items-center text-caption text-accent-text hover:underline"
            onClick={() => setAll(!all)}
          >
            {all ? t("readerXray.lessRelations") : t("readerXray.moreRelations", { count: rest.length })}
          </button>
        </>
      ) : null}
    </>
  );
}

function Row({ row, personId, textAbout, link, busyKey, onJump }: PersonRelationsProps & { row: RelationRow }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const { words, source } = useRelationWords();
  // With the book's own word after it, where that says more: 「亲戚 · godfather」.
  const inWords = ({ saved, shown }: Tie) => {
    const word = words(shown, personId);
    return !saved.tieWord || word.toLowerCase().includes(saved.tieWord.toLowerCase()) ? word : `${word} · ${saved.tieWord}`;
  };
  const { person, ties } = row;
  const quoteHint = t(open ? "readerXray.hideQuote" : "readerXray.showQuote", { name: person.name });
  return (
    <li className="border-t border-border-light first:border-t-0">
      <div className="flex h-[52px] items-center gap-1">
        <div className="min-w-0 flex-1">
          <div {...textAbout(`${t("readerXray.relations")}: ${person.name}`)} className="flex items-baseline gap-2 text-body leading-5">
            {link(person, "min-w-0 truncate font-semibold")}
            <span className="min-w-0 truncate text-caption text-text-secondary">{inWords(ties[0])}</span>
          </div>
          <SelectablePress hint={quoteHint} className="block w-full truncate text-caption leading-5 text-text-muted hover:text-text-primary" onPress={() => setOpen(!open)}>
            <span data-ai-surface="book">{ties[0].saved.quote}</span>
          </SelectablePress>
        </div>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailId}
          title={quoteHint}
          aria-label={t("readerXray.showQuote", { name: person.name })}
          className="tap-44 grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
          onClick={() => setOpen(!open)}
        >
          <ChevronDown size={14} className={`transition-transform duration-[var(--motion-fast)] motion-reduce:transition-none ${open ? "rotate-180" : ""}`} />
        </button>
      </div>
      <div id={detailId} className="motion-collapse" data-open={open} inert={!open}>
        <div>
          <div className="grid gap-1.5 pb-2.5">
            {ties.map((tie) => (
              <SelectablePress
                key={tie.saved.id}
                disabled={busyKey !== null}
                busy={busyKey === tie.saved.id}
                className="rounded-item bg-bg-input px-2.5 py-2 text-left text-caption leading-5 text-text-secondary hover:bg-accent-bg"
                onPress={() => onJump(tie.saved)}
              >
                <span className="mb-0.5 flex select-none gap-2 text-text-muted">
                  <strong className="min-w-0 truncate">{[inWords(tie), source(tie.shown)].filter(Boolean).join(" · ")}</strong>
                  <span className="ml-auto shrink-0 text-accent-text">{t("readerXray.goToQuote")}</span>
                </span>
                <p data-ai-surface="book" className="break-words">{tie.saved.quote}</p>
              </SelectablePress>
            ))}
          </div>
        </div>
      </div>
    </li>
  );
}
