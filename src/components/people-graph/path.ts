import { otherEnd, type GraphPerson, type GraphRelation } from "./ego-layout.ts";

export interface PathStep {
  relation: GraphRelation;
  person: GraphPerson;
}

/**
 * The shortest chain of relations between two people, or null when the text
 * read so far does not connect them. An inferred relation is never a link: a
 * chain is only as sure as its weakest step. Among equally short chains the
 * one with the least hearsay wins, then the caller's order.
 */
export function findPath(
  people: readonly GraphPerson[],
  relations: readonly GraphRelation[],
  fromId: string,
  toId: string,
): PathStep[] | null {
  const known = new Map(people.map((person) => [person.id, person]));
  if (!known.has(fromId) || !known.has(toId)) return null;
  const said = (chain: PathStep[]) => chain.filter(({ relation }) => relation.kind === "said").length;
  const chains = new Map<string, PathStep[]>([[fromId, []]]);
  // One step further out each round, so that all chains of one length are compared before any is kept.
  for (let reached = [fromId]; reached.length > 0 && !chains.has(toId);) {
    const next = new Map<string, PathStep[]>();
    for (const id of reached) {
      for (const relation of relations) {
        if (relation.kind === "inferred" || (relation.a !== id && relation.b !== id)) continue;
        const person = known.get(otherEnd(relation, id));
        if (!person || chains.has(person.id)) continue;
        const chain = [...chains.get(id)!, { relation, person }];
        const other = next.get(person.id);
        if (!other || said(chain) < said(other)) next.set(person.id, chain);
      }
    }
    for (const [id, chain] of next) chains.set(id, chain);
    reached = [...next.keys()];
  }
  return chains.get(toId) ?? null;
}
