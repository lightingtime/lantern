import assert from "node:assert/strict";
import test from "node:test";

import { HALF_FRACTION, halfStopHeight, resolveSheetRelease, sheetDetentZone, sheetDragGeometry, sheetRecedeProgress } from "../src/components/ui/bottom-sheet-drag.ts";

const base = { containerHeight: 800, velocity: 0 };
const halfHeight = 800 * 0.55;

test("a one-height sheet closes only on a real drag down or a flick", () => {
  const sheet = { ...base, detents: false, detent: "half" as const, startHeight: 300 };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 20 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 120 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 10, velocity: 1 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -60 }), "half");
});

test("dragging a half sheet up past the midpoint takes it to the tall stop", () => {
  const sheet = { ...base, detents: true, detent: "half" as const, startHeight: halfHeight };
  assert.equal(resolveSheetRelease({ ...sheet, dy: -50 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -250 }), "full");
  assert.equal(resolveSheetRelease({ ...sheet, dy: -10, velocity: -1 }), "full");
});

test("a half sheet dragged well below its stop closes", () => {
  const sheet = { ...base, detents: true, detent: "half" as const, startHeight: halfHeight };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 40 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 140 }), "close");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 5, velocity: 1 }), "close");
});

test("a flick down from the tall stop lands on half, not off-screen", () => {
  const sheet = { ...base, detents: true, detent: "full" as const, startHeight: 780 };
  assert.equal(resolveSheetRelease({ ...sheet, dy: 30, velocity: 1 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 200 }), "half");
  assert.equal(resolveSheetRelease({ ...sheet, dy: 20 }), "full");
});

test("the page behind recedes by how far the sheet has risen, following the finger", () => {
  assert.equal(sheetRecedeProgress("full"), 1);
  assert.equal(sheetRecedeProgress("half"), HALF_FRACTION);
  // The first frame of a drag matches the stop it starts from.
  assert.equal(sheetRecedeProgress("half", { startHeight: halfHeight, visibleHeight: halfHeight }), HALF_FRACTION);
  // Pulled down to nothing, the page is back; pulled up, it never passes 1.
  assert.equal(sheetRecedeProgress("half", { startHeight: halfHeight, visibleHeight: 0 }), 0);
  assert.equal(sheetRecedeProgress("full", { startHeight: 700, visibleHeight: 900 }), 1);
  const midway = sheetRecedeProgress("full", { startHeight: 700, visibleHeight: 350 });
  assert.ok(midway > 0.4 && midway < 0.6, `midway ${midway}`);
});

test("only a sheet being typed in, in a short window, raises its half stop", () => {
  assert.equal(halfStopHeight(375, false), 375 * HALF_FRACTION);
  assert.equal(halfStopHeight(800, true), halfHeight);
  assert.equal(halfStopHeight(363, true), 232);
  assert.equal(halfStopHeight(200, true), 188);
});

test("touching the grabber over a keyboard leaves the raised half stop where it is", () => {
  for (const container of [240, 280, 363, 407]) {
    const half = halfStopHeight(container, true);
    const drag = { startHeight: half, container, dy: 0, half };
    assert.deepEqual(sheetDragGeometry(drag, true), { height: half, shift: 0 });
    assert.equal(sheetDetentZone(half, container, half), "half");
    assert.equal(
      resolveSheetRelease({ detents: true, detent: "half", startHeight: half, dy: 0, velocity: 0, containerHeight: container, half }),
      "half",
    );
  }
});
