import { otherEnd, type GraphRelation } from "./ego-layout.ts";

/** What somebody is to the person in the middle, in the order of the key. */
export const GROUPS = ["elder", "peer", "younger", "partner", "friend", "foe"] as const;
export type PersonGroup = (typeof GROUPS)[number];

/** Generations from `a` down to `b`, for the ties of one blood; `a` is the `type` of `b`. */
const DOWN: Record<string, number> = { parent: 1, grandparent: 2, sibling: 0, relative: 0 };
const isKin = ({ type }: GraphRelation) => type !== undefined && type in DOWN;
const isMarriage = ({ type, kind }: GraphRelation) => type === "spouse" && kind !== "inferred";

type Ties = ReadonlyMap<string, readonly GraphRelation[]>;

/**
 * One person's relatives and how many generations below them each one stands.
 * It climbs first and only then goes down: a child's other parent is no
 * relative. Guesses are left out, because each one would bring others along,
 * and a plain "relative" leads no further.
 */
function relativesOf(id: string, ties: Ties): Map<string, number> {
  const found = new Map([[id, 0]]);
  const seen = new Set([`${id} up`]);
  const queue = [{ id, generation: 0, climbing: true }];
  for (const step of queue) {
    for (const relation of ties.get(step.id) ?? []) {
      if (!isKin(relation) || relation.kind === "inferred") continue;
      const down = relation.a === step.id ? DOWN[relation.type!] : -DOWN[relation.type!];
      if (down < 0 && !step.climbing) continue;
      const other = otherEnd(relation, step.id);
      if (relation.type === "relative") {
        // Their own family can be anybody's generation. A plainer tie may still lead to them.
        if (!found.has(other)) found.set(other, step.generation);
        continue;
      }
      const climbing = step.climbing && down < 0;
      const key = climbing ? `${other} up` : other;
      if (seen.has(key)) continue;
      seen.add(key);
      const generation = step.generation + down;
      if (!found.has(other)) found.set(other, generation);
      queue.push({ id: other, generation, climbing });
    }
  }
  found.delete(id);
  return found;
}

const ofGeneration = (generation: number): PersonGroup => (generation < 0 ? "elder" : generation > 0 ? "younger" : "peer");

/** What the other end of one tie is to the person at this end. */
function groupByTie(relation: GraphRelation, id: string): PersonGroup {
  if (isKin(relation)) return ofGeneration(relation.a === id ? DOWN[relation.type!] : -DOWN[relation.type!]);
  if (relation.type === "spouse" || relation.type === "love") return "partner";
  return relation.type === "enemy" ? "foe" : "friend";
}

/**
 * Everyone's group as seen from one person. The person's own ties come first,
 * and of several with the same person the first one counts, whose word also
 * stands under the name. Relatives are followed as far as they go, in-laws
 * only through a marriage the book tells of. Who has no such tie is left out.
 * It says nothing that the relations passed in don't.
 */
export function groupsAround(centreId: string, relations: readonly GraphRelation[]): Map<string, PersonGroup> {
  const ties = new Map<string, GraphRelation[]>();
  for (const relation of relations) {
    if (relation.a === relation.b) continue;
    for (const id of [relation.a, relation.b]) ties.set(id, [...ties.get(id) ?? [], relation]);
  }
  const groups = new Map<string, PersonGroup>();
  const add = (id: string, group: PersonGroup) => {
    if (id !== centreId && !groups.has(id)) groups.set(id, group);
  };
  const spousesOf = (id: string) => (ties.get(id) ?? []).filter(isMarriage).map((relation) => otherEnd(relation, id));
  for (const relation of ties.get(centreId) ?? []) add(otherEnd(relation, centreId), groupByTie(relation, centreId));
  const relatives = relativesOf(centreId, ties);
  for (const [id, generation] of relatives) add(id, ofGeneration(generation));
  for (const id of spousesOf(centreId)) for (const inLaw of relativesOf(id, ties).keys()) add(inLaw, "partner");
  for (const id of relatives.keys()) for (const inLaw of spousesOf(id)) add(inLaw, "partner");
  return groups;
}
