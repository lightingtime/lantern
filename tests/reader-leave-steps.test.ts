import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { recordRouteEntry, resetRouteEntriesForTest, stepsOutOfReader } from "../src/utils/reader-exit.ts";

{

  test("steps over every book a jump stacked on top of the shelf", () => {
    resetRouteEntriesForTest();
    recordRouteEntry(0, "/", "REPLACE");
    recordRouteEntry(1, "/reader/a", "PUSH");
    recordRouteEntry(2, "/reader/b", "PUSH");
    recordRouteEntry(3, "/reader/c", "PUSH");
    assert.equal(stepsOutOfReader(3), 3);
    // Back to b, then leave: still one trip to the shelf.
    recordRouteEntry(2, "/reader/b", "POP");
    assert.equal(stepsOutOfReader(2), 2);
  });

  test("returns to the page the book was opened from", () => {
    resetRouteEntriesForTest();
    recordRouteEntry(0, "/", "REPLACE");
    recordRouteEntry(1, "/book/x", "PUSH");
    recordRouteEntry(2, "/reader/x", "PUSH");
    assert.equal(stepsOutOfReader(2), 1);
  });

  test("forgets entries a new push replaced", () => {
    resetRouteEntriesForTest();
    recordRouteEntry(0, "/", "REPLACE");
    recordRouteEntry(1, "/reader/a", "PUSH");
    recordRouteEntry(2, "/reader/b", "PUSH");
    recordRouteEntry(1, "/flashcards", "POP");
    recordRouteEntry(2, "/reader/c", "PUSH");
    assert.equal(stepsOutOfReader(2), 1);
  });

  test("goes to the shelf when nothing in the app is underneath", () => {
    resetRouteEntriesForTest();
    recordRouteEntry(0, "/reader/a", "REPLACE");
    assert.equal(stepsOutOfReader(0), null);
    recordRouteEntry(1, "/reader/b", "PUSH");
    assert.equal(stepsOutOfReader(1), null);
  });

  test("keeps the old one-step back when the entry below was never seen", () => {
    resetRouteEntriesForTest();
    assert.equal(stepsOutOfReader(4), 1);
  });
}

// A card the bookmark ear brings back must take focus again, or its own Escape
// listener never hears the key and the reader's Esc defers to it forever.
test("an unfolded learning card re-arms its focus and Escape", () => {
  const src = readFileSync("src/components/learning-card/LearningCardController.tsx", "utf8");
  assert.match(src, /if \(!wrapper \|\| folded\) return;/);
  assert.match(src, /\}, \[mounted, folded\]\);/);
});
