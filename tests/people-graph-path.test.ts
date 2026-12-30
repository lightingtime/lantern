import assert from "node:assert/strict";
import test from "node:test";
import type { GraphRelation, RelationKind } from "../src/components/people-graph/ego-layout.ts";
import { findPath } from "../src/components/people-graph/path.ts";

const relation = (a: string, b: string, kind: RelationKind = "stated", id = `${a}-${b}`): GraphRelation =>
  ({ id, a, b, wordFromA: "", wordFromB: "", kind, sectionTitle: "Chapter 1" });
const people = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const everyone = people("Collins", "Elizabeth", "Jane", "Darcy", "Bingley");
const ids = (chain: ReturnType<typeof findPath>) => chain?.map((step) => step.person.id);

test("the shortest chain wins, whichever way round its relations were written", () => {
  const relations = [relation("Collins", "Elizabeth"), relation("Jane", "Elizabeth"), relation("Jane", "Bingley"),
    relation("Bingley", "Darcy"), relation("Darcy", "Elizabeth")];
  assert.deepEqual(ids(findPath(everyone, relations, "Collins", "Darcy")), ["Elizabeth", "Darcy"]);
  assert.deepEqual(ids(findPath(everyone, relations, "Darcy", "Collins")), ["Elizabeth", "Collins"]);
});

test("what the book states goes before what somebody says", () => {
  const relations = [relation("Jane", "Darcy", "said", "said"), relation("Darcy", "Jane", "stated", "stated")];
  assert.equal(findPath(everyone, relations, "Jane", "Darcy")?.[0].relation.id, "stated");
  assert.equal(findPath(everyone, relations.slice(0, 1), "Jane", "Darcy")?.[0].relation.id, "said");
});

test("of two chains as long as each other, the one with less hearsay wins", () => {
  const relations = [relation("Jane", "Elizabeth"), relation("Jane", "Bingley"), relation("Elizabeth", "Darcy", "said"), relation("Bingley", "Darcy")];
  assert.deepEqual(ids(findPath(everyone, relations, "Jane", "Darcy")), ["Bingley", "Darcy"]);
});

test("an inferred relation never connects two people", () => {
  assert.equal(findPath(everyone, [relation("Jane", "Bingley", "inferred")], "Jane", "Bingley"), null);
});

test("a chain never runs through, or to, someone who was not passed in", () => {
  const relations = [relation("Jane", "Secret"), relation("Secret", "Darcy")];
  assert.equal(findPath(everyone, relations, "Jane", "Darcy"), null);
  assert.equal(findPath(everyone, relations, "Jane", "Secret"), null);
});

test("loops end, and a person is connected to themselves by nothing", () => {
  const relations = [relation("Jane", "Jane"), relation("Jane", "Elizabeth"), relation("Elizabeth", "Jane")];
  assert.equal(findPath(everyone, relations, "Jane", "Darcy"), null);
  assert.deepEqual(findPath(everyone, relations, "Jane", "Jane"), []);
});
