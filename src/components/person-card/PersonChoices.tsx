import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { useRelationWords } from "../people-graph/relation-words";
import type { SavedPeopleRelations, SavedPerson } from "../people-graph/saved-relations";
import { relationRows } from "./relation-rows";

/** Whom a name could mean, each told apart by the tie that stands best. */
export default function PersonChoices({ known, textAbout, link }: {
  known: SavedPeopleRelations;
  /** What a selected statement is about, for the selection menu. */
  textAbout(subject: string): Record<string, string>;
  link(person: SavedPerson, className: string): ReactNode;
}) {
  const { t } = useTranslation();
  const { words } = useRelationWords();
  return (
    <>
      <p className="text-caption leading-5 text-text-muted">{t("readerXray.whichPerson")}</p>
      <ul>
        {known.people.filter(({ id }) => known.couldBe.includes(id)).map((person) => {
          const first = relationRows(t, { ...known, picked: person.id })[0];
          return (
            <li key={person.id} className="border-t border-border-light first:border-t-0">
              <div {...textAbout(`${t("readerXray.relations")}: ${person.name}`)} className="flex h-9 items-center gap-2 text-body leading-5">
                {link(person, "min-w-0 truncate font-semibold")}
                {first ? <span className="min-w-0 truncate text-caption text-text-secondary">{`${words(first.ties[0].shown, person.id)} · ${first.person.name}`}</span> : null}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}
