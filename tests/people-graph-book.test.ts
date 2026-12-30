import assert from "node:assert/strict";
import test from "node:test";
import { bringIn, cameraOnAll, carriedOver, layoutBook, movedBy, onScreen, openingCamera, zoomedAt } from "../src/components/people-graph/book-layout.ts";
import { PILL_HEIGHT, pillWidth, type GraphRelation, type GraphSize } from "../src/components/people-graph/ego-layout.ts";
import { GROUPS, type PersonGroup } from "../src/components/people-graph/groups.ts";

const MAC = { width: 760, height: 560 };
const PHONE = { width: 390, height: 440 };
const relation = (a: string, b: string): GraphRelation => ({ id: `${a}-${b}`, a, b, wordFromA: "", wordFromB: "", kind: "stated", sectionTitle: "" });
const people = (...ids: string[]) => ids.map((id) => ({ id, name: id }));
/** "p0" in the middle, everybody else dealt out over the groups and the rest. */
const crowd = (count: number, size: GraphSize) => {
  const ids = Array.from({ length: count }, (_, index) => `p${index}`);
  const kinds: (PersonGroup | undefined)[] = [...GROUPS, undefined];
  const groups = new Map(ids.slice(1).flatMap((id, index) => (kinds[index % 7] ? [[id, kinds[index % 7]!] as const] : [])));
  return layoutBook("p0", people(...ids), ids.slice(1).map((id, index) => relation(id, `p${Math.floor(index / 3)}`)), groups, size);
};

test("everybody has a place, and no two names touch", () => {
  for (const size of [MAC, PHONE]) {
    for (const count of [1, 2, 19, 67, 300]) {
      const { spots, sheet } = crowd(count, size);
      assert.equal(spots.size, count);
      const all = [...spots.values()];
      const [halfWidth, halfHeight] = [pillWidth(size.width) / 2, PILL_HEIGHT / 2];
      all.forEach((p, i) => {
        assert.ok(Math.abs(p.x) + halfWidth <= sheet.width / 2 && Math.abs(p.y) + halfHeight <= sheet.height / 2);
        for (const q of all.slice(i + 1)) assert.ok(Math.abs(p.x - q.x) >= 2 * halfWidth || Math.abs(p.y - q.y) >= PILL_HEIGHT);
      });
    }
  }
});

test("each group stands on its own ground, the older above and the younger below the person in the middle", () => {
  const groups = new Map<string, PersonGroup>([["Mum", "elder"], ["Dad", "elder"], ["Kid", "younger"], ["Jane", "peer"], ["Darcy", "partner"]]);
  const cast = people("Lizzy", "Mum", "Dad", "Kid", "Jane", "Darcy", "Denny");
  for (const size of [MAC, PHONE]) {
    const { spots, blocks } = layoutBook("Lizzy", cast, [], groups, size);
    assert.deepEqual(blocks.map(({ kind }) => kind).sort(), ["elder", "other", "partner", "peer", "younger"]);
    for (const [id, { x, y }] of spots) {
      const on = blocks.filter(({ left, top, width, height }) => x > left && x < left + width && y > top && y < top + height).map(({ kind }) => kind);
      assert.deepEqual(on, id === "Lizzy" ? [] : [groups.get(id) ?? "other"]);
    }
    assert.ok(spots.get("Mum")!.y < spots.get("Lizzy")!.y && spots.get("Kid")!.y > spots.get("Lizzy")!.y);
  }
});

test("in a block those tied to the middle come first, then the best connected", () => {
  const { spots } = layoutBook("Lizzy", people("Lizzy", "A", "B", "C"),
    [relation("B", "C"), relation("Lizzy", "C"), relation("A", "A")], new Map(), { width: 1200, height: 560 });
  assert.deepEqual([...spots.keys()].filter((id) => id !== "Lizzy"), ["C", "B", "A"]);
});

test("nobody is drawn who was not passed in, and one line stands for a pair", () => {
  const { spots, relations } = layoutBook("Jane", people("Jane", "Darcy"),
    [relation("Jane", "Darcy"), relation("Darcy", "Jane"), relation("Jane", "Secret"), relation("Jane", "Jane")], new Map(), MAC);
  assert.deepEqual([...spots.keys()].sort(), ["Darcy", "Jane"]);
  assert.deepEqual(relations.map(({ id }) => id), ["Jane-Darcy"]);
  assert.equal(layoutBook("Jane", [], [], new Map(), MAC).spots.size, 0);
});

test("a normal cast opens as a whole; a big one keeps its names readable, with the person in the middle in view", () => {
  const small = crowd(12, MAC);
  assert.deepEqual(openingCamera(small, MAC, "p0"), cameraOnAll(small, MAC));
  for (const size of [MAC, PHONE]) {
    const big = crowd(150, size);
    const camera = openingCamera(big, size, "p0");
    assert.ok(camera.zoom >= 0.8 && camera.zoom > cameraOnAll(big, size).zoom);
    const { x, y } = onScreen(big.spots.get("p0")!, camera, size);
    assert.ok(x > 0 && x < size.width && y > 0 && y < size.height);
    // Only up and down is there more to see.
    assert.ok(big.sheet.width * camera.zoom <= size.width);
  }
});

test("zooming keeps the point under the fingers, and stops at both ends", () => {
  const camera = { x: 100, y: -40, zoom: 1 };
  const point = { x: 700, y: 90 };
  const under = { x: 100 + 700 - 380, y: -40 + 90 - 280 };
  const closer = zoomedAt(camera, 1.6, point, MAC, 0.3);
  const now = onScreen(under, closer, MAC);
  assert.ok(Math.hypot(now.x - point.x, now.y - point.y) < 1e-6);
  assert.equal(zoomedAt(camera, 100, point, MAC, 0.3).zoom, 2.5);
  assert.equal(zoomedAt(camera, 0.001, point, MAC, 0.3).zoom, 0.3);
});

test("the sheet cannot be dragged away from its people", () => {
  const book = crowd(20, MAC);
  const far = movedBy({ x: 0, y: 0, zoom: 1 }, -1e6, 1e6, book);
  assert.deepEqual([far.x, far.y], [book.sheet.width / 2, -book.sheet.height / 2]);
});

test("a name half off the panel comes in whole, and one that is on it moves nothing", () => {
  const camera = { x: 0, y: 0, zoom: 0.8 };
  assert.equal(bringIn(camera, { x: 100, y: 50 }, PHONE), camera);
  const spot = { x: 230, y: -270 };
  const { x, y } = onScreen(spot, bringIn(camera, spot, PHONE), PHONE);
  assert.ok(x + 45 < PHONE.width && x > PHONE.width / 2 && y - 19 > 0);
});

test("a panel turned around, or a later read, keeps the one looked at in view", () => {
  const LANDSCAPE = { width: 844, height: 300 };
  const [before, after] = [crowd(150, PHONE), crowd(150, LANDSCAPE)];
  const visible = (id: string, book: typeof after, camera: ReturnType<typeof carriedOver>) => {
    const { x, y } = onScreen(book.spots.get(id)!, camera, LANDSCAPE);
    return x > 0 && x < LANDSCAPE.width && y > 0 && y < LANDSCAPE.height;
  };
  const bottom = movedBy({ x: 0, y: 0, zoom: 1 }, 0, -1e6, before);
  const last = [...before.spots].reduce((best, next) => (Math.hypot(next[1].x - bottom.x, next[1].y - bottom.y) < Math.hypot(best[1].x - bottom.x, best[1].y - bottom.y) ? next : best))[0];
  assert.ok(visible(last, after, carriedOver(bottom, before, after, LANDSCAPE, null)));
  // Dragged far off the person selected: they come back in, whole.
  assert.ok(visible("p1", after, carriedOver(bottom, before, after, LANDSCAPE, "p1")));
  const fewer = crowd(20, LANDSCAPE);
  const camera = carriedOver({ ...after.spots.get("p140")!, zoom: 1 }, after, fewer, LANDSCAPE, "p140");
  assert.ok([...fewer.spots.keys()].some((id) => visible(id, fewer, camera)));
  assert.deepEqual(carriedOver(bottom, before, layoutBook("x", people("x"), [], new Map(), LANDSCAPE), LANDSCAPE, null), { x: 0, y: 0, zoom: 1 });
});
