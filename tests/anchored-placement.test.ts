import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  ANCHOR_GAP,
  EDGE_MARGIN,
  MIN_CLEAR_HEIGHT,
  MIN_CLEAR_WIDTH,
  MIN_SQUEEZED_HEIGHT,
  clampInto,
  placeAnchored,
  pointBox,
  safeBounds,
  type AnchoredPlacement,
  type Box,
  type Size,
} from "../src/components/anchored-placement.ts";

/**
 * The one rule every text-anchored card in the reader follows — weave, pregloss,
 * sentence gloss, the selection menu, the highlight toolbar, and (through the
 * same window insets) the lookup card and the Floating UI popovers. These are
 * the edge cases the reader actually hits: a word on the first line under the
 * macOS traffic lights, one on the last line above a phone's home indicator,
 * one at either side of the window.
 */

const VIEWPORT = { width: 1280, height: 800 };
const MAC = { top: 44, right: 0, bottom: 0, left: 0 };
const PHONE = { top: 59, right: 0, bottom: 34, left: 0 };
const CARD = { width: 280, height: 170 };

const word = (left: number, top: number): Box => ({ left, top, right: left + 60, bottom: top + 20 });

describe("safeBounds", () => {
  it("is the window less its chrome less the margin", () => {
    assert.deepEqual(safeBounds(VIEWPORT, MAC), {
      left: EDGE_MARGIN,
      top: 44 + EDGE_MARGIN,
      right: 1280 - EDGE_MARGIN,
      bottom: 800 - EDGE_MARGIN,
    });
  });

  it("a container only narrows it — it never lends a card the title bar", () => {
    const readerUnderTitleBar = { left: 200, top: 0, right: 1280, bottom: 800 };
    const bounds = safeBounds(VIEWPORT, MAC, readerUnderTitleBar);
    assert.equal(bounds.top, 44 + EDGE_MARGIN);
    assert.equal(bounds.left, 200 + EDGE_MARGIN);
  });

  it("never inverts on a window too small to leave room", () => {
    const bounds = safeBounds({ width: 10, height: 10 }, MAC);
    assert.ok(bounds.right >= bounds.left);
    assert.ok(bounds.bottom >= bounds.top);
  });
});

describe("placeAnchored", () => {
  it("opens below the word when there is room", () => {
    const placed = placeAnchored({ anchor: word(300, 200), size: CARD, bounds: safeBounds(VIEWPORT, MAC) });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, 220 + ANCHOR_GAP);
    assert.equal(placed.left, 300);
  });

  it("flips above a word near the bottom", () => {
    const placed = placeAnchored({ anchor: word(300, 700), size: CARD, bounds: safeBounds(VIEWPORT, MAC) });
    assert.equal(placed.side, "above");
    assert.equal(placed.top, 700 - ANCHOR_GAP - CARD.height);
  });

  it("keeps clear of the home indicator before flipping", () => {
    // 800 - 34 - 8 = 758 is the floor; a card below a word ending at 600 would
    // end at 778, under the indicator, so it opens above instead.
    const placed = placeAnchored({ anchor: word(300, 580), size: CARD, bounds: safeBounds(VIEWPORT, PHONE) });
    assert.equal(placed.side, "above");
  });

  it("a word under the traffic lights opens its card below, never on them", () => {
    // The bug: weave's card on the first line, flipped up and clamped to 8px.
    const bounds = safeBounds(VIEWPORT, MAC);
    for (const top of [4, 30, 60]) {
      const placed = placeAnchored({ anchor: word(20, top), size: CARD, bounds, side: "above" });
      assert.ok(placed.top >= 44 + EDGE_MARGIN, `word at ${top}: card top ${placed.top} is in the title bar`);
    }
  });

  it("a card with room on neither side slides into the side with more, inside bounds", () => {
    const tall = { width: 280, height: 600 };
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 300), size: tall, bounds });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, bounds.bottom - tall.height);
    assert.ok(placed.top >= bounds.top);
  });

  it("taller than the whole window: pinned to the top, under the chrome, header reachable", () => {
    const huge = { width: 280, height: 2000 };
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 300), size: huge, bounds });
    assert.equal(placed.top, bounds.top);
  });

  it("at the right edge it lines up with the word's end instead of running off", () => {
    const placed = placeAnchored({ anchor: word(1200, 200), size: CARD, bounds: safeBounds(VIEWPORT) });
    assert.equal(placed.left, 1260 - CARD.width);
  });

  it("and slides only when neither alignment fits", () => {
    const wide = { width: 1200, height: 100 };
    const bounds = safeBounds(VIEWPORT);
    const placed = placeAnchored({ anchor: word(600, 200), size: wide, bounds });
    assert.equal(placed.left, bounds.right - wide.width);
  });

  it("at the left edge it never starts off-screen", () => {
    const placed = placeAnchored({ anchor: word(-30, 200), size: CARD, bounds: safeBounds(VIEWPORT) });
    assert.equal(placed.left, EDGE_MARGIN);
  });

  it("beside: right of the selection, then left, hanging from its top line", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    const right = placeAnchored({ anchor: word(300, 200), size: CARD, bounds, side: "right" });
    assert.deepEqual(right, { side: "right", left: 360 + ANCHOR_GAP, top: 200 });
    const left = placeAnchored({ anchor: word(1100, 200), size: CARD, bounds, side: "right" });
    assert.deepEqual(left, { side: "left", left: 1100 - ANCHOR_GAP - CARD.width, top: 200 });
  });

  it("beside, with room on neither side, goes under the line rather than over it", () => {
    const narrow = safeBounds({ width: 400, height: 800 }, MAC);
    const placed = placeAnchored({ anchor: word(150, 200), size: CARD, bounds: narrow, side: "right" });
    assert.equal(placed.side, "below");
    assert.equal(placed.top, 220 + ANCHOR_GAP);
  });

  it("beside, near the top of the page, is still pushed off the title bar", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    const placed = placeAnchored({ anchor: word(300, 10), size: CARD, bounds, side: "right" });
    assert.equal(placed.top, bounds.top);
  });

  it("a point anchor works the same as a box", () => {
    const placed = placeAnchored({ anchor: pointBox(300, 200), size: CARD, bounds: safeBounds(VIEWPORT), gap: 0 });
    assert.deepEqual(placed, { side: "below", left: 300, top: 200 });
  });
});

describe("keepClear", () => {
  const small = safeBounds({ width: 375, height: 667 }, { top: 20, right: 0, bottom: 0, left: 0 });
  const tall = { width: 300, height: 480 };
  const landscape = safeBounds({ width: 667, height: 375 });
  const assertClear = (placed: AnchoredPlacement, anchor: Box, size: Size) => {
    const bottom = placed.top + Math.min(size.height, placed.maxHeight ?? Infinity);
    const right = placed.left + Math.min(size.width, placed.maxWidth ?? Infinity);
    assert.ok(
      bottom <= anchor.top || placed.top >= anchor.bottom || right <= anchor.left || placed.left >= anchor.right,
      "the card covers its anchor",
    );
  };
  const place = (top: number, bounds = small, size = tall) =>
    placeAnchored({ anchor: word(100, top), size, bounds, side: "right", keepClear: true });

  it("cuts a card that fits on no side to the roomier one, leaving the word in view", () => {
    const high = place(200);
    assert.equal(high.side, "below");
    assert.equal(high.top, 220 + ANCHOR_GAP);
    assert.equal(high.top + high.maxHeight!, small.bottom);

    const low = place(450);
    assert.equal(low.side, "above");
    assert.equal(low.top, small.top);
    assert.equal(low.top + low.maxHeight!, 450 - ANCHOR_GAP);
  });

  it("leaves a card that fits alone", () => {
    assert.equal(place(100, small, CARD).maxHeight, undefined);
  });

  it("opens towards the room, so a word low on the page never gets a flat card", () => {
    for (const top of [40, 120, 250, 330, 420, 560, 630]) {
      const placed = place(top);
      assert.equal(placed.side, top < 340 ? "below" : "above", `word at ${top}`);
      assert.ok((placed.maxHeight ?? tall.height) >= 290, `word at ${top}`);
      assertClear(placed, word(100, top), tall);
    }
  });

  it("stays on its side while the card grows", () => {
    for (const bounds of [small, landscape]) {
      for (let top = bounds.top; top < bounds.bottom - 20; top += 10) {
        const sides = [80, 150, 220, 300, 480, 900].map((height) => place(top, bounds, { width: 300, height }).side);
        assert.equal(new Set(sides).size, 1, `word at ${top}: ${sides.join(" ")}`);
      }
    }
  });

  it("narrows to stand beside a word in the middle of a phone on its side", () => {
    const anchor = { left: 310, top: 170, right: 360, bottom: 190 };
    const options = { anchor, bounds: landscape, side: "right", keepClear: true } as const;
    const first = placeAnchored({ ...options, size: tall });
    assert.equal(first.side, "left");
    assert.ok(first.maxWidth! >= MIN_CLEAR_WIDTH && first.maxWidth! < tall.width);
    // Placed again at the width it was given, it stays there.
    const size = { width: first.maxWidth!, height: landscape.bottom - landscape.top };
    const again = placeAnchored({ ...options, size });
    assert.equal(again.side, "left");
    assert.equal(again.maxWidth, undefined);
    assertClear(again, anchor, size);
  });

  it("gets lower before it covers a long line on a phone on its side", () => {
    const anchor = { left: 40, top: 180, right: 620, bottom: 204 };
    const placed = placeAnchored({ anchor, size: tall, bounds: landscape, side: "right", keepClear: true });
    assert.ok(placed.maxHeight! >= MIN_SQUEEZED_HEIGHT && placed.maxHeight! < MIN_CLEAR_HEIGHT);
    assertClear(placed, anchor, tall);
  });

  it("gives up the room for a touch selection's handles before the text", () => {
    const bounds = { left: 8, top: 0, right: 836, bottom: 353 };
    const anchor = { left: 60, top: 148, right: 780, bottom: 204 };
    const placed = placeAnchored({ anchor, size: tall, bounds, side: "right", gap: 20, keepClear: true });
    assert.equal(placed.maxHeight, MIN_SQUEEZED_HEIGHT + 1);
    assertClear(placed, anchor, tall);
  });

  it("covers as little as it can of a selection that fills the page", () => {
    const anchor = { left: 20, top: 100, right: 355, bottom: 560 };
    const placed = placeAnchored({ anchor, size: tall, bounds: small, side: "right", keepClear: true });
    assert.equal(placed.maxHeight, MIN_CLEAR_HEIGHT);
    assert.equal(placed.top + placed.maxHeight!, small.bottom);
  });

  it("is only for the cards that ask for it", () => {
    const placed = placeAnchored({ anchor: word(100, 200), size: tall, bounds: small });
    assert.equal(placed.maxHeight, undefined);
  });
});

describe("clampInto", () => {
  it("keeps a dragged card inside, header first when it cannot fit", () => {
    const bounds = safeBounds(VIEWPORT, MAC);
    assert.deepEqual(clampInto({ left: -100, top: -100 }, CARD, bounds), { left: bounds.left, top: bounds.top });
    assert.deepEqual(clampInto({ left: 0, top: 0 }, { width: 100, height: 5000 }, bounds).top, bounds.top);
  });
});
