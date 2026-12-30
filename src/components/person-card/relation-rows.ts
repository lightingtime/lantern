// The saved relationships of one person as the card lists them: one row for
// each other person, the best-founded tie first.

import type { TFunction } from "i18next";

import type { CitedSource } from "../../hooks/useAiChat.ts";
import { otherEnd, wordSeenFrom, type GraphRelation } from "../people-graph/ego-layout.ts";
import { byPlace, standing, toGraph, type SavedPeopleRelations, type SavedPerson, type SavedRelation } from "../people-graph/saved-relations.ts";

export interface Tie {
  saved: SavedRelation;
  /** The same tie in words, as the graph draws it. */
  shown: GraphRelation;
}

export interface RelationRow {
  person: SavedPerson;
  /** The first is the one shown while the row is closed. */
  ties: Tie[];
}

/**
 * One row for each person the picked one is tied to, with their ties in the
 * order of the graph, so that both show the same one. The same tie found many
 * times is shown once.
 */
export function relationRows(t: TFunction, known: SavedPeopleRelations): RelationRow[] {
  const { picked } = known;
  if (!picked) return [];
  const graph = toGraph(t, known);
  const savedById = new Map(known.relations.map((relation) => [relation.id, relation]));
  const byPerson = new Map<string, Tie[]>();
  for (const shown of graph.relations) {
    const saved = savedById.get(shown.id);
    if (!saved || shown.a === shown.b || (shown.a !== picked && shown.b !== picked)) continue;
    const other = otherEnd(shown, picked);
    byPerson.set(other, [...(byPerson.get(other) ?? []), { saved, shown }]);
  }
  const rows: Array<RelationRow & { found: number }> = [];
  for (const [id, found] of byPerson) {
    const person = known.people.find((each) => each.id === id);
    if (!person) continue;
    const ties = new Map<string, Tie>();
    for (const tie of found) {
      const word = wordSeenFrom(tie.shown, picked);
      if (!ties.has(word)) ties.set(word, tie);
    }
    rows.push({ person, ties: [...ties.values()], found: found.length });
  }
  rows.sort(({ ties: [{ saved: l }], found: left }, { ties: [{ saved: r }], found: right }) => (
    standing(l) - standing(r) || right - left || byPlace(l, r)
  ));
  return rows.map(({ person, ties }) => ({ person, ties }));
}

/**
 * `next` in the order already on screen, with people who are new to it at the
 * end: rows arrive while the reader reads, and none may move under their eyes.
 */
export function keepRowOrder(shown: readonly string[], next: readonly RelationRow[]): RelationRow[] {
  const place = (row: RelationRow) => {
    // Two people can turn out to be one, and then one of the two ids is only a name.
    const at = shown.findIndex((id) => id === row.person.id || row.person.names.includes(id));
    return at < 0 ? shown.length : at;
  };
  return [...next].sort((left, right) => place(left) - place(right));
}

/** Relationships listed before 「更多」. */
export const ROWS_SHOWN = 5;
/** A closed row: the name with the tie, and the line of the book it comes from. */
const ROW_PX = 52;
const MORE_PX = 36;

export function rowsHeight(count: number): number {
  return Math.min(ROWS_SHOWN, count) * ROW_PX + (count > ROWS_SHOWN ? MORE_PX : 0);
}

/** Where a tie is written, for the reader's jump to it. */
export function tieSource(tie: SavedRelation): CitedSource {
  return {
    marker: "",
    chunkId: tie.chunkId,
    sectionIndex: tie.sectionIndex,
    sectionHref: tie.sectionHref ?? undefined,
    sectionTitle: tie.sectionTitle ?? undefined,
    snippet: tie.quote,
    charStart: tie.charStart ?? undefined,
    charEnd: tie.charEnd ?? undefined,
  };
}
