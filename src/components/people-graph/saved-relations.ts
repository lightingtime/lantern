import type { TFunction } from "i18next";
import type { GraphPerson, GraphRelation, RelationKind } from "./ego-layout";

/** The setting that shows the graph. On unless the reader switched it off. */
export const PEOPLE_GRAPH_KEY = "people_graph";

export interface SavedPerson extends GraphPerson {
  /** Every name the reader has seen to be this person's. */
  names: string[];
}

/** One tie: `a` is the `type` of `b`. */
export interface SavedRelation {
  id: string;
  a: string;
  b: string;
  type: string;
  /** The book's own word for it, or "". */
  tieWord: string;
  kind: RelationKind;
  speaker: string | null;
  note: string | null;
  quote: string;
  chunkId: string;
  sectionIndex: number;
  chunkIndex: number;
  charStart: number | null;
  charEnd: number | null;
  sectionTitle: string | null;
  sectionHref: string | null;
  /** What the story says of it later on, as far as the reader has got. */
  change: { status: "doubted" | "false" | "ended" | "changed"; quote: string; speaker: string | null } | null;
}

/** The answer of `book_people_relations`, already cut at the reading position. */
export interface SavedPeopleRelations {
  people: SavedPerson[];
  relations: SavedRelation[];
  /** The person named by the text the reader pressed. */
  picked: string | null;
  /** The ids of those the text could mean, when it isn't certain who. */
  couldBe: string[];
  scope: "safe" | "wholeBook";
  /** Part of what the reader has read is still to be looked through. */
  unread: boolean;
  collecting: boolean;
}

/** What each side of a tie is to the other, or null for a type this version doesn't know. */
export function tieWords(t: TFunction, type: string): { a: string; b: string } | null {
  const both = (word: string) => ({ a: word, b: word });
  switch (type) {
    case "parent": return { a: t("peopleGraph.tie.parent"), b: t("peopleGraph.tie.child") };
    case "grandparent": return { a: t("peopleGraph.tie.grandparent"), b: t("peopleGraph.tie.grandchild") };
    case "teacher": return { a: t("peopleGraph.tie.teacher"), b: t("peopleGraph.tie.student") };
    case "master": return { a: t("peopleGraph.tie.master"), b: t("peopleGraph.tie.servant") };
    case "love": return { a: t("peopleGraph.tie.admirer"), b: t("peopleGraph.tie.loved") };
    case "spouse": return both(t("peopleGraph.tie.spouse"));
    case "sibling": return both(t("peopleGraph.tie.sibling"));
    case "relative": return both(t("peopleGraph.tie.relative"));
    case "friend": return both(t("peopleGraph.tie.friend"));
    case "enemy": return both(t("peopleGraph.tie.enemy"));
    default: return null;
  }
}

/**
 * The person an id stands for now. Two people can turn out to be one while passages come in, and then
 * one of the two ids is gone, but it is still one of that person's names. Nobody when two have it: a
 * name can also turn out to be two people's.
 */
export function personNow(people: readonly SavedPerson[], id: string): SavedPerson | undefined {
  const same = people.find((person) => person.id === id);
  if (same) return same;
  const named = people.filter((person) => person.names.includes(id));
  return named.length === 1 ? named[0] : undefined;
}

/** What opens the card of this very person: the name, or the id where somebody else goes by that name too. */
export function cardEntity(people: readonly SavedPerson[], person: SavedPerson): string {
  return people.some(({ id, names }) => id !== person.id && names.includes(person.name)) ? person.id : person.name;
}

/** How well a tie stands, best first: what holds now, then what is in doubt, then what is over, each the plainest first. */
export const standing = ({ change, kind }: SavedRelation) =>
  (change?.status === "ended" ? 6 : change ? 3 : 0) + ["stated", "said", "inferred"].indexOf(kind);

export const byPlace = (left: SavedRelation, right: SavedRelation) =>
  left.chunkIndex - right.chunkIndex || (left.charStart ?? 0) - (right.charStart ?? 0);

/**
 * The ties of two people, the one to show first. The graph's line and the card's closed row both show that
 * one. A tie found many times goes by its best-founded and earliest quote; of two that stand equally well,
 * the one that came up later is the current one.
 */
function currentFirst(ties: readonly SavedRelation[]): SavedRelation[] {
  const sameTie = ({ a, b, type, change }: SavedRelation) =>
    [type, change?.status === "ended", PAIRED.has(type) ? a : [a, b].sort()[0]].join("\u0000");
  const best = [...ties].sort((one, other) => standing(one) - standing(other) || byPlace(one, other));
  const lead = new Map<string, SavedRelation>();
  for (const tie of best) if (!lead.has(sameTie(tie))) lead.set(sameTie(tie), tie);
  const leadOf = (tie: SavedRelation) => lead.get(sameTie(tie))!;
  return best.sort((one, other) => standing(leadOf(one)) - standing(leadOf(other)) || byPlace(leadOf(other), leadOf(one)));
}

/** The saved relationships as the graph draws them: one line for two people, the first one here. */
export function toGraph(t: TFunction, saved: Pick<SavedPeopleRelations, "people" | "relations">): { people: GraphPerson[]; relations: GraphRelation[] } {
  // Around somebody there is room for a dozen people. The more passages tell of two people, the sooner they come.
  const pair = ({ a, b }: SavedRelation) => [a, b].sort().join("\u0000");
  const told = new Map<string, number>();
  for (const relation of saved.relations) told.set(pair(relation), (told.get(pair(relation)) ?? 0) + 1);
  const often = (relation: SavedRelation) => told.get(pair(relation))!;
  // Not true after all, or replaced by another tie that has a row of its own.
  const holds = ({ change }: SavedRelation) => change?.status !== "false" && change?.status !== "changed";
  const pairs = new Map<string, SavedRelation[]>();
  for (const relation of saved.relations.filter(holds).sort((one, other) => often(other) - often(one) || standing(one) - standing(other))) {
    pairs.set(pair(relation), [...(pairs.get(pair(relation)) ?? []), relation]);
  }
  const relations = [...pairs.values()].flatMap(currentFirst).flatMap((relation): GraphRelation[] => {
    const words = tieWords(t, relation.type);
    const status = relation.change?.status;
    if (!words) return [];
    const past = (word: string) => (status === "ended" ? t("peopleGraph.past", { word }) : word);
    return [{
      id: relation.id,
      a: relation.a,
      b: relation.b,
      type: relation.type,
      ...(status === "ended" ? { past: true } : {}),
      wordFromA: past(words.b),
      wordFromB: past(words.a),
      // What the story casts doubt on is no longer plainly so.
      kind: status === "doubted" && relation.kind === "stated" ? "inferred" : relation.kind,
      speaker: relation.speaker ?? undefined,
      sectionTitle: relation.sectionTitle ?? "",
      quote: relation.quote,
    }];
  });
  const tied = new Set(relations.flatMap((relation) => [relation.a, relation.b]));
  const people = saved.people.filter((person) => tied.has(person.id)).map(({ id, name }) => ({ id, name }));
  return { people, relations };
}

/** The types whose two ends go by different words. */
const PAIRED = new Set(["parent", "grandparent", "teacher", "master", "love"]);

/** Seen from neither of the two: a parent and a child have one word between them. */
export function wordOnLine(t: TFunction, relation: GraphRelation): string {
  if (relation.type === undefined || !PAIRED.has(relation.type)) return relation.wordFromA;
  const word = t(`peopleGraph.pair.${relation.type}`);
  return relation.past ? t("peopleGraph.past", { word }) : word;
}
