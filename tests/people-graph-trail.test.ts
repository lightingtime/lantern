import assert from "node:assert/strict";
import { test } from "node:test";
import { stepTo, trailNow } from "../src/components/people-graph/trail.ts";

const person = (id: string, ...names: string[]) => ({ id, name: id, names: [id, ...names] });

test("going back to where the reader came from shortens the trail", () => {
  assert.deepEqual(stepTo(["A", "B"], "C"), ["A", "B", "C"]);
  assert.deepEqual(stepTo(["A", "B"], "B"), ["A", "B"]);
  assert.deepEqual(stepTo(["A", "B"], "A"), ["A"]);
});

test("two people on the trail who turn out to be one leave a way back", () => {
  assert.deepEqual(trailNow([person("A"), person("Y", "X")], ["A", "X", "Y"]), ["A", "Y"]);
});

test("a new id for somebody on the trail is still the way back", () => {
  const trail = trailNow([person("A"), person("X2", "X"), person("B")], ["A", "X", "B"]);
  assert.deepEqual(stepTo(trail, "X2"), ["A", "X2"]);
});

test("somebody no longer there is left out", () => {
  assert.deepEqual(trailNow([person("A"), person("B")], ["A", "Gone", "B"]), ["A", "B"]);
});
