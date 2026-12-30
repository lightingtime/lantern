import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceReveal, HOLD_CAP_MS, nextRevealAt, revealFinished, startReveal, viewParts,
  type PartsTail, type PlannedPart,
} from "../src/components/ai-parts/reveal-plan.ts";

const part = (id: string, status: PlannedPart["status"], extra: Partial<PlannedPart> = {}): PlannedPart =>
  ({ id, origin: "ai", status, ...extra });

/** Plays [time, parts] steps and returns what each step shows. */
function play(tail: PartsTail, ...steps: [number, PlannedPart[]][]) {
  let memory = startReveal(steps[0][1]);
  return steps.map(([now, parts]) => {
    memory = advanceReveal(memory, parts, now);
    return viewParts(memory, parts, tail).map((view) => (view.joined ? "joined" : view.show)).join(" ");
  });
}

const w = (id: string) => part(id, "waiting");
const ok = (id: string) => part(id, "ok");

test("a later part that lands first is held, then takes its own place at the cap", () => {
  const early = [w("a"), ok("b")];
  assert.deepEqual(play("reserve", [0, [w("a"), w("b")]], [100, early], [99 + HOLD_CAP_MS, early], [100 + HOLD_CAP_MS, early]),
    ["place place", "place place", "place place", "place content"]);
  const memory = advanceReveal(startReveal([w("a"), w("b")]), early, 100);
  assert.equal(nextRevealAt(memory, early), 100 + HOLD_CAP_MS);
});

test("a part is released the moment the one before it settles, failure and emptiness included", () => {
  for (const status of ["ok", "empty", "failed"] as const) {
    const shown = play("reserve", [0, [w("a"), w("b")]], [100, [w("a"), ok("b")]], [200, [part("a", status), ok("b")]]);
    assert.equal(shown[2], `${status === "ok" ? "content" : status} content`);
  }
});

test("only the first unfinished part streams, and it stays when an earlier part is retried", () => {
  const both = [part("a", "streaming"), part("b", "streaming")];
  assert.deepEqual(play("reserve",
    [0, both],
    [10, [part("a", "failed"), part("b", "streaming")]],
    [20, [w("a"), part("b", "streaming")]],
    [30, [ok("a"), part("b", "streaming")]],
  ), ["stream place", "failed stream", "retrying stream", "content stream"]);
});

test("what is written on the first frame shows still; saved and local parts never wait", () => {
  const parts = [w("a"), ok("b"), part("c", "ok", { origin: "local" })];
  const views = viewParts(startReveal(parts), parts, "reserve");
  assert.deepEqual(views.map((view) => [view.show, view.arrival]), [["place", "new"], ["content", "still"], ["content", "still"]]);
  assert.deepEqual(play("reserve", [0, [w("a"), part("c", "waiting", { origin: "local" })]], [5, [w("a"), part("c", "ok", { origin: "local" })]]),
    ["place place", "place content"]);
});

test("a retried part keeps its line until the new answer, is not held, and arrives as new", () => {
  const parts = [w("a"), ok("b")];
  let memory = startReveal([w("a"), part("b", "failed")]);
  memory = advanceReveal(memory, [w("a"), w("b")], 10);
  assert.equal(viewParts(memory, [w("a"), w("b")], "reserve")[1].show, "retrying");
  memory = advanceReveal(memory, parts, 20);
  assert.deepEqual(viewParts(memory, parts, "reserve")[1], { id: "b", show: "content", arrival: "new", joined: false });
});

test("a written part asked for again, or a stream that starts over, keeps one line until the new answer", () => {
  const again = [part("a", "streaming"), w("b")];
  assert.deepEqual(play("reserve", [0, [ok("a"), w("b")]], [1, [w("a"), w("b")]], [2, again], [3, [ok("a"), w("b")]]),
    ["content place", "retrying place", "retrying place", "content place"]);
  assert.deepEqual(play("reserve", [0, again], [1, [w("a"), w("b")]], [2, again], [3, [ok("a"), w("b")]]),
    ["stream place", "retrying place", "retrying place", "content place"]);
});

test("neighbours one request carries share a failure line; others do not", () => {
  const f = (id: string, group?: string) => part(id, "failed", { group });
  assert.deepEqual(play("next", [0, [f("a", "r1"), f("b", "r1"), f("c", "r2"), f("d"), f("e")]]),
    ["failed joined failed failed failed"]);
});

test("a growing card shows one place, and every place above a part the cap released", () => {
  const late = [w("a"), w("b"), ok("c"), w("d")];
  assert.deepEqual(play("next", [0, [w("a"), w("b"), w("c"), w("d")]], [1, late], [1 + HOLD_CAP_MS, late]),
    ["place absent absent absent", "place absent absent absent", "place place content absent"]);
});

test("nothing changes means the same memory, and finished waits for the held part", () => {
  const parts = [w("a"), ok("b")];
  const memory = advanceReveal(startReveal([w("a"), w("b")]), parts, 0);
  assert.equal(advanceReveal(memory, parts, 50), memory);
  assert.equal(revealFinished(memory, parts), false);
  const all = [ok("a"), ok("b")];
  assert.equal(revealFinished(advanceReveal(memory, all, 60), all), true);
});
