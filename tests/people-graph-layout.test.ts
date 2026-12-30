import assert from "node:assert/strict";
import test from "node:test";
import {
  capacity,
  layoutAround,
  layoutSelection,
  personToward,
  pillWidth,
  PILL_HEIGHT,
  type EgoLayout,
  type GraphRelation,
  type Spot,
} from "../src/components/people-graph/ego-layout.ts";

const MAC = { width: 870, height: 640 };
const PHONE = { width: 390, height: 440 };
const relation = (a: string, b: string, id = `${a}-${b}`): GraphRelation =>
  ({ id, a, b, wordFromA: "朋友", wordFromB: "朋友", kind: "stated", sectionTitle: "Chapter 1" });
const people = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
const crowd = (count: number) => Array.from({ length: count }, (_, index) => `p${index}`);
const star = (count: number, size = MAC) =>
  layoutAround("Darcy", people("Darcy", ...crowd(count)), crowd(count).map((id) => relation("Darcy", id)), size);

function assertClear(layout: EgoLayout) {
  const width = pillWidth(layout.size.width);
  const spots = [...layout.spots.values()];
  spots.forEach((p, i) => {
    assert.ok(p.x >= width / 2 && p.x <= layout.size.width - width / 2, "inside the panel sideways");
    assert.ok(p.y >= PILL_HEIGHT / 2 && p.y <= layout.size.height - PILL_HEIGHT / 2, "inside the panel upright");
    for (const q of spots.slice(i + 1)) {
      assert.ok(Math.abs(p.x - q.x) >= width || Math.abs(p.y - q.y) >= PILL_HEIGHT, "no name on another");
    }
  });
}

test("names never overlap, for any number of people in any panel", () => {
  for (const width of [280, 320, 390, 639, 640, 760, 870, 1300]) {
    for (const height of [200, 320, 440, 640, 900]) {
      for (let count = 0; count <= 13; count += 1) assertClear(star(count, { width, height }));
    }
  }
});

test("12 people on the Mac and 8 on a phone; the rest are counted, not dropped in silence", () => {
  assert.equal(capacity(MAC), 12);
  assert.equal(capacity(PHONE), 8);
  assert.deepEqual([star(12).near.length, star(12).hidden], [12, 0]);
  assert.deepEqual([star(13).near.length, star(13).hidden], [12, 1]);
  assert.deepEqual([star(13, PHONE).near.length, star(13, PHONE).hidden], [8, 5]);
});

test("a panel too short for the full circle holds fewer people and counts the rest", () => {
  const layout = star(3, { width: 390, height: 60 });
  assert.equal(layout.spots.has("Darcy"), true);
  assert.deepEqual([layout.near.length, layout.hidden], [2, 1]);
});

test("a person with no relations stands alone; an unknown centre draws nothing", () => {
  assert.deepEqual([...star(0).spots], [["Darcy", { x: 435, y: 320 }]]);
  const unknown = layoutAround("nobody", people("Darcy"), [relation("nobody", "Darcy")], MAC);
  assert.deepEqual([unknown.spots.size, unknown.hidden], [0, 0]);
});

test("someone missing from people is neither drawn nor counted", () => {
  const layout = layoutAround("Darcy", people("Darcy", "Jane"), [relation("Darcy", "Jane"), relation("Darcy", "Lydia"), relation("Lydia", "Jane")], MAC);
  assert.deepEqual([...layout.spots.keys()].sort(), ["Darcy", "Jane"]);
  assert.deepEqual([layout.hidden, layout.between.length], [0, 0]);
});

test("the first relation of a pair is the one drawn, and a relation with oneself is ignored", () => {
  const layout = layoutAround("Darcy", people("Darcy", "Jane", "Bingley"), [
    relation("Darcy", "Darcy"), relation("Jane", "Darcy", "first"), relation("Darcy", "Jane", "second"),
    relation("Darcy", "Bingley"), relation("Jane", "Bingley", "pair"), relation("Bingley", "Jane", "again"),
  ], MAC);
  assert.deepEqual(layout.near.map((item) => item.relation.id), ["first", "Darcy-Bingley"]);
  assert.deepEqual(layout.between.map((item) => item.relation.id), ["pair"]);
});

test("on a small phone the lines from the middle are long enough to tell dashes from dots", () => {
  for (const size of [{ width: 375, height: 453 }, { width: 320, height: 360 }, PHONE]) {
    // 320 points has no room for a line beside the middle, which only 7 or 8 people need.
    for (let count = 1; count <= (size.width < 375 ? 6 : 8); count += 1) {
      const layout = star(count, size);
      assert.equal(layout.near.length, count);
      const centre = layout.spots.get("Darcy")!;
      for (const { person } of layout.near) {
        const end = layout.spots.get(person.id)!;
        const [x, y] = [Math.abs(end.x - centre.x), Math.abs(end.y - centre.y)];
        const hidden = Math.min(pillWidth(size.width) / 2 / x, PILL_HEIGHT / 2 / y);
        assert.ok((1 - 2 * hidden) * Math.hypot(x, y) >= 24, `${count} people, ${size.width} wide`);
      }
    }
  }
});

test("on a small phone six people leave room for a line between any two of them", () => {
  for (const size of [{ width: 375, height: 453 }, PHONE]) {
    const spots = [...star(6, size).spots.values()];
    spots.forEach((from, index) => spots.slice(index + 1).forEach((to) => {
      const [x, y] = [Math.abs(from.x - to.x), Math.abs(from.y - to.y)];
      const hidden = Math.min(pillWidth(size.width) / 2 / x, PILL_HEIGHT / 2 / y);
      assert.ok((1 - 2 * hidden) * Math.hypot(x, y) >= 24, `${size.width} wide`);
    }));
  }
});

test("on a phone no line from the middle runs behind another name", () => {
  for (const size of [PHONE, { width: 375, height: 453 }, { width: 320, height: 208 }, { width: 430, height: 560 }]) for (let count = 1; count <= 8; count += 1) {
    const layout = star(count, size);
    const centre = layout.spots.get("Darcy")!;
    for (const { person } of layout.near) {
      const end = layout.spots.get(person.id)!;
      for (const [id, spot] of layout.spots) {
        if (id === person.id || id === "Darcy") continue;
        for (let step = 0; step <= 40; step += 1) {
          const x = centre.x + ((end.x - centre.x) * step) / 40;
          const y = centre.y + ((end.y - centre.y) * step) / 40;
          assert.ok(Math.abs(x - spot.x) > pillWidth(size.width) / 2 || Math.abs(y - spot.y) > PILL_HEIGHT / 2);
        }
      }
    }
  }
});

test("stepping to a neighbour: shared people stay put, the last centre keeps its side", () => {
  const ids = crowd(6);
  const everyone = people("Darcy", ...ids);
  const relations = [...ids.map((id) => relation("Darcy", id)), ...ids.slice(1).map((id) => relation("p0", id))];
  const before = layoutAround("Darcy", everyone, relations, MAC);
  const after = layoutAround("p0", everyone, relations, MAC, before);
  const stayed = ids.slice(1).filter((id) => {
    const [p, q] = [before.spots.get(id)!, after.spots.get(id)!];
    return Math.hypot(p.x - q.x, p.y - q.y) < 1;
  });
  assert.ok(stayed.length >= 4, `${stayed.length} of 5 stayed`);
  const was = { x: before.spots.get("Darcy")!.x - before.spots.get("p0")!.x, y: before.spots.get("Darcy")!.y - before.spots.get("p0")!.y };
  const is = { x: after.spots.get("Darcy")!.x - after.spots.get("p0")!.x, y: after.spots.get("Darcy")!.y - after.spots.get("p0")!.y };
  assert.ok(was.x * is.x + was.y * is.y > 0);
});

test("a resize keeps everyone in the same place around the middle", () => {
  const before = star(9);
  const after = layoutAround("Darcy", people("Darcy", ...crowd(9)), crowd(9).map((id) => relation("Darcy", id)), { width: 1000, height: 700 }, before);
  for (const [id, spot] of before.spots) {
    const now = after.spots.get(id)!;
    assert.ok((spot.x - 435) * (now.x - 500) >= -1 && (spot.y - 320) * (now.y - 350) >= -1, id);
  }
});

test("arrow keys go to the nearest person that way and can reach everyone", () => {
  const { spots } = star(12);
  const reached = new Set(["Darcy"]);
  for (const id of reached) {
    for (const key of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
      const next = personToward(spots, id, key);
      if (next) reached.add(next);
    }
  }
  assert.equal(reached.size, 13);
  assert.equal(personToward(spots, "Darcy", "Enter"), undefined);
  assert.equal(personToward(star(0).spots, "Darcy", "ArrowUp"), undefined);
});

test("「查看详情」 beside a selected person is small, stays inside, and leaves that person uncovered", () => {
  for (const size of [MAC, PHONE, { width: 390, height: 300 }, { width: 390, height: 130 }]) {
    for (const count of [1, 5, 8, 12]) {
      const layout = star(count, size);
      for (const [id, spot] of layout.spots) {
        const { left, top, width, height } = layoutSelection(layout, id, []).details;
        assert.deepEqual([width, height], [76, 28]);
        assert.ok(left >= 0 && left + width <= size.width && top >= 0 && top + height <= size.height, `${id} ${left} ${top}`);
        assert.ok(Math.abs(left + width / 2 - spot.x) >= (width + pillWidth(size.width)) / 2
          || Math.abs(top + height / 2 - spot.y) >= (height + PILL_HEIGHT) / 2, id);
      }
    }
  }
});

test("a word sits on its line clear of names, or is handed back when there is no room", () => {
  const ids = crowd(8);
  const relations = [...ids.map((id) => relation("Darcy", id)), ...ids.slice(1).map((id) => relation("p0", id))];
  const layout = layoutAround("Darcy", people("Darcy", ...ids), relations, PHONE);
  const lines = layout.between.map((item) => ({ relation: item.relation, word: "一见面都变了脸色" }));
  const { words } = layoutSelection(layout, "p0", lines);
  assert.equal(words.length, 7);
  assert.ok(words.some((word) => word !== null) && words.some((word) => word === null));
  for (const word of words) {
    if (!word) continue;
    for (const spot of layout.spots.values()) {
      assert.ok(Math.abs(word.x - spot.x) >= pillWidth(390) / 2 || Math.abs(word.y - spot.y) >= PILL_HEIGHT / 2 + 10);
    }
  }
});

test("the same people in new arrays, or in a new size, keep their seats however tied together they are", () => {
  const ids = crowd(12);
  const around = ids.map((id) => relation("Darcy", id));
  const all = [...around, ...ids.flatMap((a, i) => ids.filter((_, j) => j > i && (i * 7 + j * 5) % 3 === 0).map((b) => relation(a, b)))];
  const before = layoutAround("Darcy", people("Darcy", ...ids), around, MAC);
  const again = layoutAround("Darcy", people("Darcy", ...ids), [...all].reverse(), MAC, before);
  for (const [id, spot] of before.spots) assert.deepEqual(again.spots.get(id), spot, id);
  const wider = layoutAround("Darcy", people("Darcy", ...ids), all, { width: 1300, height: 660 }, before);
  for (const [id, spot] of before.spots) {
    const now = wider.spots.get(id)!;
    assert.equal(Math.sign(Math.round(now.x - 650)), Math.sign(Math.round(spot.x - MAC.width / 2)), id);
    assert.equal(Math.sign(Math.round(now.y - 330)), Math.sign(Math.round(spot.y - MAC.height / 2)), id);
  }
});

test("a selected person's word keeps to the other person's half, or to where the line leaves the panel", () => {
  const size = { width: 800, height: 600 };
  const line = { relation: relation("Jane", "Bennet"), word: "husband" };
  const word = (jane: Spot, bennet: Spot) =>
    layoutSelection({ size, spots: new Map([["Jane", jane], ["Bennet", bennet]]) }, "Jane", [line]).words[0];
  const near = word({ x: 150, y: 300 }, { x: 700, y: 300 })!;
  assert.ok(near.x >= 425);
  // Both at the same edge: there is no room on the line, and the other side of Jane is not an answer.
  assert.equal(word({ x: 20, y: 300 }, { x: -80, y: 500 }), null);
  // Steep and close to the side: the word's width leaves no place far enough from Jane.
  assert.equal(word({ x: 730, y: 300 }, { x: 790, y: -50 }), null);
  // The start of the line is hidden by Jane's own name, so half of what shows is further out.
  const short = word({ x: 700, y: 100 }, { x: 880, y: -100 });
  assert.ok(short === null || short.x >= 757);
  // A name half outside: the line ends at the name, not at the edge of the panel.
  const phone = { size: { width: 390, height: 440 }, spots: new Map([["Jane", { x: 195, y: 220 }], ["Bennet", { x: 391, y: 220 }]]) };
  assert.ok(layoutSelection(phone, "Jane", [{ ...line, word: "父亲" }]).words[0]);
  const leaving = word({ x: 300, y: 300 }, { x: 1600, y: 300 })!;
  assert.ok(leaving.x > 600 && leaving.x < 800);
});
