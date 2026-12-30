import assert from "node:assert/strict";
import test from "node:test";
import { groupsAround } from "../src/components/people-graph/groups.ts";
import type { GraphRelation, RelationKind } from "../src/components/people-graph/ego-layout.ts";

/** "Ann parent Bob": Ann is Bob's parent. */
const ties = (...lines: string[]): GraphRelation[] => lines.map((line) => {
  const [a, type, b, kind = "stated"] = line.split(" ");
  return { id: line, a, b, type, kind: kind as RelationKind, wordFromA: "", wordFromB: "", sectionTitle: "" };
});
const around = (id: string, relations: GraphRelation[]) => Object.fromEntries(groupsAround(id, relations));

const FAMILY = ties(
  "Gran parent Mum", "Mum parent Ann", "Dad parent Ann", "Mum parent Bob", "Mum sibling Aunt", "Aunt parent Cousin",
  "Ann parent Kid", "Tom parent Kid", "Ann spouse Tom", "TomsMum parent Tom", "Bob spouse Sue", "Sam parent Sue",
  "Ann friend Fay", "Fay friend Far", "Ann enemy Foe", "Ann master Maid",
);

test("everyone is grouped by what they are to the person in the middle", () => {
  assert.deepEqual(around("Ann", FAMILY), {
    Gran: "elder", Mum: "elder", Dad: "elder", Aunt: "elder", Bob: "peer", Cousin: "peer", Kid: "younger",
    Tom: "partner", TomsMum: "partner", Sue: "partner", Fay: "friend", Maid: "friend", Foe: "foe",
  });
});

test("somebody else in the middle means other groups", () => {
  const groups = around("Kid", FAMILY);
  assert.deepEqual([groups.Ann, groups.Tom, groups.Bob, groups.Cousin, groups.TomsMum], ["elder", "elder", "elder", "elder", "elder"]);
  assert.equal(groups.Fay, undefined);
});

test("a child's other parent is no relative", () => {
  assert.deepEqual(around("Ann", ties("Ann parent Kid", "Rob parent Kid", "RobsMum parent Rob")), { Kid: "younger" });
});

test("a guess groups the two it is about, and nobody beyond", () => {
  assert.deepEqual(around("Ann", ties("Mum parent Ann inferred", "Gran parent Mum")), { Mum: "elder" });
  assert.deepEqual(around("Ann", ties("Mum parent Ann", "Gran parent Mum inferred")), { Mum: "elder" });
});

test("in-laws come only through a marriage the book tells of", () => {
  const family = ["TomsMum parent Tom", "Tom sibling Tim"];
  assert.deepEqual(around("Ann", ties("Ann spouse Tom", ...family)), { Tom: "partner", TomsMum: "partner", Tim: "partner" });
  assert.deepEqual(around("Ann", ties("Ann love Tom", ...family)), { Tom: "partner" });
  assert.deepEqual(around("Ann", ties("Ann spouse Tom inferred", ...family)), { Tom: "partner" });
  assert.deepEqual(around("Ann", ties("Ann spouse Tom", "TomsMum parent Tom inferred")), { Tom: "partner" });
  assert.deepEqual(around("Ann", ties("Ann sibling Bob inferred", "Bob spouse Sue")), { Bob: "peer" });
});

test("of several ties with the person in the middle the first one counts, as in the word under the name", () => {
  assert.deepEqual(around("Ann", ties("Ann enemy Bob", "Ann sibling Bob")), { Bob: "foe" });
  assert.deepEqual(around("Ann", ties("Ann friend Kid", "Ann parent Kid", "Kid parent Baby")), { Kid: "friend", Baby: "younger" });
});

test("somebody called only a relative brings nobody along", () => {
  assert.deepEqual(around("Ann", ties("Mum parent Ann", "Uncle relative Ann", "UnclesDad parent Uncle", "GreatAunt relative Mum", "GreatAunt parent Rob")),
    { Mum: "elder", Uncle: "peer", GreatAunt: "elder" });
  // Unless a plainer tie leads to them as well.
  assert.equal(around("Ann", ties("Uncle relative Ann", "Mum parent Ann", "Uncle sibling Mum", "Uncle parent Cousin")).Cousin, "peer");
});

test("a circle of ties, a tie to oneself and an unknown type do no harm", () => {
  assert.deepEqual(around("Ann", ties("Ann parent Bob", "Bob parent Ann", "Ann sibling Ann", "Ann parent Ann")), { Bob: "younger" });
  assert.deepEqual(around("Ann", []), {});
});
