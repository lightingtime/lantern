import assert from "node:assert/strict";
import test from "node:test";
import { openingCamera } from "../src/components/people-graph/book-layout.ts";
import type { GraphRelation } from "../src/components/people-graph/ego-layout.ts";
import { layoutTies, NAME_HEIGHT } from "../src/components/people-graph/ties-layout.ts";

const PHONE = { width: 390, height: 500 };
const relation = (a: string, b: string): GraphRelation => ({ id: `${a}-${b}`, a, b, wordFromA: "朋友", wordFromB: "朋友", kind: "stated", sectionTitle: "" });
const people = (...ids: string[]) => ids.map((id) => ({ id, name: `${id}·布恩迪亚` }));
const crowd = (count: number, narrow = false) => {
  const ids = Array.from({ length: count }, (_, index) => `p${index}`);
  return layoutTies(people(...ids), ids.slice(1).map((id, index) => relation(id, `p${Math.floor(index / 4)}`)), () => "朋友", narrow);
};

test("everybody stands on the sheet, and no two names touch", () => {
  for (const [count, narrow] of [[1, false], [2, true], [19, false], [67, true], [67, false], [250, false]] as const) {
    const { spots, sheet, widths } = crowd(count, narrow);
    assert.equal(spots.size, count);
    const all = [...spots].map(([id, spot]) => ({ ...spot, half: widths.get(id)! / 2 }));
    all.forEach((p, index) => {
      assert.ok(Math.abs(p.x) + p.half <= sheet.width / 2 + 1 && Math.abs(p.y) + NAME_HEIGHT / 2 <= sheet.height / 2 + 1);
      for (const q of all.slice(index + 1)) assert.ok(Math.abs(p.x - q.x) >= p.half + q.half || Math.abs(p.y - q.y) >= NAME_HEIGHT);
    });
  }
});

test("the same people and ties give the same sheet", () => {
  assert.deepEqual([...crowd(30).spots], [...crowd(30).spots]);
});

test("every tie between two people here has one line, and a word never covers a name", () => {
  const { relations, words, spots, widths } = layoutTies(people("Jane", "Darcy", "Lizzy"),
    [relation("Jane", "Darcy"), relation("Darcy", "Jane"), relation("Jane", "Secret"), relation("Lizzy", "Lizzy"), relation("Lizzy", "Darcy")], () => "朋友", false);
  assert.deepEqual(relations.map(({ id }) => id), ["Jane-Darcy", "Lizzy-Darcy"]);
  assert.deepEqual([...words.keys()].sort(), ["Jane-Darcy", "Lizzy-Darcy"]);
  for (const word of words.values()) {
    for (const [id, { x, y }] of spots) assert.ok(Math.abs(x - word.x) > widths.get(id)! / 2 || Math.abs(y - word.y) > NAME_HEIGHT / 2);
  }
  assert.equal(layoutTies([], [], () => "", false).spots.size, 0);
});

test("a sheet wider than the panel opens with the person in the middle in view", () => {
  const web = crowd(150, true);
  for (const id of ["p0", "p149"]) {
    const { x, y, zoom } = openingCamera(web, PHONE, id);
    const spot = web.spots.get(id)!;
    assert.ok(Math.abs(spot.x - x) * zoom < PHONE.width / 2 && Math.abs(spot.y - y) * zoom < PHONE.height / 2);
  }
});
