import { useTranslation } from "react-i18next";
import type { GraphPerson, GraphRelation } from "./ego-layout";
import { findPath } from "./path";
import { useRelationWords } from "./relation-words";

interface PeoplePathProps {
  fromId: string;
  toId: string;
  /** Already cut at the reading position, like everything the graph is given. */
  people: readonly GraphPerson[];
  relations: readonly GraphRelation[];
  onOpenPerson: (id: string) => void;
  onOpenRelation: (id: string) => void;
}

/**
 * How two people are connected, one relation at a time, top to bottom. With no
 * chain it always says the same sentence, so the answer never hints that one is coming.
 */
export function PeoplePath({ fromId, toId, people, relations, onOpenPerson, onOpenRelation }: PeoplePathProps) {
  const { t } = useTranslation();
  const { words, source } = useRelationWords();
  const chain = findPath(people, relations, fromId, toId);
  const from = people.find((person) => person.id === fromId);
  const to = people.find((person) => person.id === toId);
  if (!chain || !from || !to) return <p className="p-4 text-body text-text-muted">{t("peopleGraph.noPath")}</p>;

  const name = (person: GraphPerson) => (
    <button
      type="button"
      className={`min-h-12 w-full rounded-menu border px-4 py-2 text-body font-semibold ${person.id === fromId ? "border-transparent bg-accent-bg text-accent-text" : "border-border bg-bg-surface text-text-primary hover:bg-bg-input"}`}
      onClick={() => onOpenPerson(person.id)}
    >
      <span className="break-words">{person.name}</span>
    </button>
  );
  return (
    <ol aria-label={t("peopleGraph.pathLabel", { from: from.name, to: to.name })} className="w-full max-w-sm p-4">
      <li>{name(from)}</li>
      {chain.map(({ relation, person }, index) => (
        <li key={person.id}>
          <button
            type="button"
            className={`ml-8 block border-l-2 border-text-muted px-4 py-3 text-left text-body text-text-primary hover:text-accent-text ${relation.kind === "said" ? "border-dashed" : ""}`}
            onClick={() => onOpenRelation(relation.id)}
          >
            {words(relation, index === 0 ? fromId : chain[index - 1].person.id)}
            <span className="block text-caption text-text-muted">{source(relation)}</span>
            {relation.quote ? <q lang="en" className="block text-caption text-text-secondary">{relation.quote}</q> : null}
          </button>
          {name(person)}
        </li>
      ))}
    </ol>
  );
}
