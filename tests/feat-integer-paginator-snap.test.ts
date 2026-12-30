import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

import {
  PHONE_LANDSCAPE_SHORT_EDGE_MAX,
  getEffectivePageColumns,
  getReaderMeasure,
  isPhoneLandscapeViewport,
} from "../src/components/reader-settings.ts";

// DOM-free harness matching tests/paginator-touch-align.test.ts.
Object.assign(globalThis, {
  NodeFilter: {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    SHOW_CDATA_SECTION: 8,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  },
  HTMLElement: class {},
  customElements: { define() {} },
});

interface IntegerPaginatedLayout {
  width: number;
  height: number;
  stride: number;
  gap: number;
  halfGap: number;
  columnWidth: number;
  divisor: number;
}

const {
  computeIntegerPaginatedLayout,
  computeColumnizeWidth,
  isPhoneLandscapeViewport: isPaginatorPhoneLandscape,
  resolveAlignedPageOffset,
  classifyTouchDragAxis,
  updateTouchVelocity,
  TOUCH_DRAG_SLOP_PX,
  TOUCH_AXIS_LOCK_RATIO,
} = await import("../public/foliate-js/paginator.js") as {
  computeIntegerPaginatedLayout: (input: {
    rawWidth: number;
    rawHeight: number;
    gapFraction?: number;
    maxInlineSize?: number;
    maxColumnCount?: number;
    vertical?: boolean;
    coarsePointer?: boolean;
    viewportWidth?: number;
    viewportHeight?: number;
  }) => IntegerPaginatedLayout;
  computeColumnizeWidth: (input: {
    width: number;
    gap: number;
    columnWidth: number;
    singleImage: boolean;
    vertical: boolean;
  }) => number;
  isPhoneLandscapeViewport: (input: {
    viewportWidth: number;
    viewportHeight: number;
    coarsePointer?: boolean;
  }) => boolean;
  resolveAlignedPageOffset: (input: {
    scrollOffset: number;
    stride: number;
    pages: number;
    rtl?: boolean;
  }) => { page: number; offset: number; aligned: boolean };
  classifyTouchDragAxis: (input: {
    totalPrimary: number;
    totalCross: number;
    slop?: number;
    ratio?: number;
  }) => "pending" | "page" | "cross";
  updateTouchVelocity: (input: {
    prevVelocity?: number;
    delta?: number;
    dt?: number;
  }) => number;
  TOUCH_DRAG_SLOP_PX: number;
  TOUCH_AXIS_LOCK_RATIO: number;
};

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadBundledModule<T>(entryPoint: string): Promise<T> {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, entryPoint)],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    plugins: [{
      name: "stub-runtime-only",
      setup(b) {
        b.onResolve({ filter: /^(?:@tauri-apps\/.*|react)$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export const useCallback = (fn) => fn;
            export const useEffect = noop;
            export const useMemo = (fn) => fn();
            export const useRef = (v) => ({ current: v });
            export const useSyncExternalStore = () => false;
            export const getCurrentWebview = () => ({ listen: async () => noop });
            export const platform = () => "macos";
            export const arch = () => "aarch64"; export const version = () => "26.1";
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl) as Promise<T>;
}

const usePageTurnInputMod = await loadBundledModule<{
  findActivePaginator: (viewport: unknown) => { snapToAlignedPage?: () => boolean } | null;
  snapActivePaginatorToPage: (viewport: unknown) => boolean;
  hasDialogNode: (node: unknown) => boolean;
}>("src/pages/reader/usePageTurnInput.ts");

// ---------------------------------------------------------------------------
// 1. Exact Integer-Pixel Column Stride Lock (zero sub-pixel bleed across 100+ pages)
// ---------------------------------------------------------------------------

test("computeIntegerPaginatedLayout locks exact integer stride, even gap, and zero multi-page drift", () => {
  const cases = [
    // iPhone portrait fractional viewport
    { rawWidth: 393.33, rawHeight: 712.66, gapFraction: 0.04, maxInlineSize: 377.28, maxColumnCount: 1 },
    { rawWidth: 375.75, rawHeight: 667.25, gapFraction: 0.07, maxInlineSize: 360, maxColumnCount: 1 },
    // Desktop 2-column even & odd fractional widths
    { rawWidth: 1180.5, rawHeight: 760.2, gapFraction: 0.04, maxInlineSize: 560, maxColumnCount: 2 },
    { rawWidth: 1181.9, rawHeight: 800.4, gapFraction: 0.07, maxInlineSize: 550, maxColumnCount: 2 },
    { rawWidth: 985.7, rawHeight: 700.1, gapFraction: 0.12, maxInlineSize: 460, maxColumnCount: 2 },
    // Zero margin and large 30% margin
    { rawWidth: 412.6, rawHeight: 820.3, gapFraction: 0, maxInlineSize: 400, maxColumnCount: 1 },
    { rawWidth: 1280.4, rawHeight: 720.8, gapFraction: 0.3, maxInlineSize: 520, maxColumnCount: 2 },
    // Vertical paginated layout
    { rawWidth: 700.5, rawHeight: 901.7, gapFraction: 0.05, maxInlineSize: 400, maxColumnCount: 2, vertical: true },
  ];

  for (const input of cases) {
    const layout = computeIntegerPaginatedLayout(input);

    // Every layout metric must be an exact integer, gap must be even, stride <= floor(rawPrimary).
    assert.equal(Number.isInteger(layout.width), true, `non-integer width for ${JSON.stringify(input)}`);
    assert.equal(Number.isInteger(layout.height), true, `non-integer height for ${JSON.stringify(input)}`);
    assert.equal(Number.isInteger(layout.stride), true, `non-integer stride for ${JSON.stringify(input)}`);
    assert.equal(Number.isInteger(layout.gap), true, `non-integer gap for ${JSON.stringify(input)}`);
    assert.equal(Number.isInteger(layout.halfGap), true, `non-integer halfGap for ${JSON.stringify(input)}`);
    assert.equal(Number.isInteger(layout.columnWidth), true, `non-integer columnWidth for ${JSON.stringify(input)}`);
    assert.equal(layout.gap % 2, 0, `gap must be even: ${layout.gap}`);
    assert.equal(layout.halfGap * 2, layout.gap);
    assert.ok(layout.columnWidth >= 1);

    const rawPrimary = Math.floor(input.vertical ? input.rawHeight : input.rawWidth);
    assert.ok(layout.stride <= rawPrimary, `stride ${layout.stride} exceeded container ${rawPrimary}`);
    assert.ok(rawPrimary - layout.stride < layout.divisor, `lost too many px: ${rawPrimary} -> ${layout.stride}`);

    // Fundamental CSS Multi-Column identity:
    // contentBoxWidth = stride - 2 * halfGap === divisor * columnWidth + (divisor - 1) * gap
    const contentBoxWidth = layout.stride - 2 * layout.halfGap;
    assert.equal(
      contentBoxWidth,
      layout.divisor * layout.columnWidth + (layout.divisor - 1) * layout.gap,
    );
    assert.equal(layout.stride, layout.divisor * (layout.columnWidth + layout.gap));

    // Simulate 100 consecutive pages: column start/end inside page 100 must align with 0.000px drift.
    const pageIndex = 100;
    const scrollOffset = pageIndex * layout.stride;
    const firstColOnPageStart = pageIndex * layout.divisor * (layout.columnWidth + layout.gap) + layout.halfGap;
    const lastColOnPageEnd = firstColOnPageStart
      + layout.divisor * layout.columnWidth
      + (layout.divisor - 1) * layout.gap;
    assert.equal(firstColOnPageStart - scrollOffset, layout.halfGap);
    assert.equal((scrollOffset + layout.stride) - lastColOnPageEnd, layout.halfGap);

    // Pure single-image spread width also stays an exact integer matching stride - gap.
    if (!input.vertical) {
      const plateWidth = computeColumnizeWidth({
        width: layout.width,
        gap: layout.gap,
        columnWidth: layout.columnWidth,
        singleImage: true,
        vertical: false,
      });
      assert.equal(plateWidth + layout.gap, layout.stride);
    }
  }
});

test("computeIntegerPaginatedLayout handles zero, negative, and NaN dimensions without NaN or collapse", () => {
  for (const raw of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
    const layout = computeIntegerPaginatedLayout({
      rawWidth: raw,
      rawHeight: raw,
      gapFraction: Number.NaN,
      maxInlineSize: 0,
      maxColumnCount: 2,
    });
    assert.equal(Number.isInteger(layout.stride) && layout.stride >= 1, true);
    assert.equal(Number.isInteger(layout.columnWidth) && layout.columnWidth >= 1, true);
    assert.equal(layout.gap, 0);
  }
});

// ---------------------------------------------------------------------------
// 2. Hard Page-Snap Invariant (Issue #475 killer)
// ---------------------------------------------------------------------------

test("resolveAlignedPageOffset snaps mid-page offsets and buffer pages to exact integer content boundaries", () => {
  const stride = 393;
  const pages = 10; // pages 1..8 are content, 0 and 9 are leading/trailing buffers

  // Already aligned on page 3
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: 3 * stride, stride, pages }),
    { page: 3, offset: 3 * stride, aligned: true },
  );

  // Mid-page stuck scroll (Issue #475: Settings opened mid-swipe at 3.42 pages -> snaps back to page 3)
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: Math.round(3.42 * stride), stride, pages }),
    { page: 3, offset: 3 * stride, aligned: false },
  );

  // Past halfway (3.62 pages -> snaps forward cleanly to page 4)
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: Math.round(3.62 * stride), stride, pages }),
    { page: 4, offset: 4 * stride, aligned: false },
  );

  // Blank leading/trailing buffer pages clamp to valid content pages [1, pages - 2]
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: 0, stride, pages }),
    { page: 1, offset: stride, aligned: false },
  );
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: 9 * stride, stride, pages }),
    { page: 8, offset: 8 * stride, aligned: false },
  );

  // RTL negative scroll offsets snap to exact negative integer boundaries
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: -(3 * stride + 95), stride, pages, rtl: true }),
    { page: 3, offset: -3 * stride, aligned: false },
  );
  assert.deepEqual(
    resolveAlignedPageOffset({ scrollOffset: -4 * stride, stride, pages, rtl: true }),
    { page: 4, offset: -4 * stride, aligned: true },
  );
});

// ---------------------------------------------------------------------------
// 3. 120Hz Directional-Locked Follow-Finger Drag & Velocity Smoothing
// ---------------------------------------------------------------------------

test("classifyTouchDragAxis enforces 8px slop and 1.15x directional lock before claiming page drag", () => {
  assert.equal(TOUCH_DRAG_SLOP_PX, 8);
  assert.equal(TOUCH_AXIS_LOCK_RATIO, 1.15);

  // Small tap jitter (<8px) stays pending and never starts dragging
  assert.equal(classifyTouchDragAxis({ totalPrimary: 0, totalCross: 0 }), "pending");
  assert.equal(classifyTouchDragAxis({ totalPrimary: 7.5, totalCross: 2 }), "pending");
  assert.equal(classifyTouchDragAxis({ totalPrimary: -6, totalCross: 7 }), "pending");

  // Horizontal drag past slop with >= 1.15x dominance locks onto page turn
  assert.equal(classifyTouchDragAxis({ totalPrimary: 10, totalCross: 4 }), "page");
  assert.equal(classifyTouchDragAxis({ totalPrimary: -12, totalCross: 8 }), "page");

  // Vertical swipe past slop yields to cross axis so vertical/selection gestures never drag the page
  assert.equal(classifyTouchDragAxis({ totalPrimary: 4, totalCross: 10 }), "cross");
  assert.equal(classifyTouchDragAxis({ totalPrimary: 8, totalCross: -12 }), "cross");

  // Near-45° diagonal resolves cleanly once travel exceeds 1.5x slop instead of hanging forever
  assert.equal(classifyTouchDragAxis({ totalPrimary: 9, totalCross: 8.5 }), "pending");
  assert.equal(classifyTouchDragAxis({ totalPrimary: 13, totalCross: 12 }), "page");
  assert.equal(classifyTouchDragAxis({ totalPrimary: 12, totalCross: 13 }), "cross");
});

test("updateTouchVelocity smooths 120Hz samples and stays finite on dt=0 or long pauses", () => {
  // First sample initializes directly
  const v1 = updateTouchVelocity({ prevVelocity: 0, delta: 8, dt: 8 });
  assert.equal(v1, 1);

  // Subsequent 120Hz sample uses EMA (0.35 prev + 0.65 instant)
  const v2 = updateTouchVelocity({ prevVelocity: v1, delta: 16, dt: 8 });
  assert.ok(Math.abs(v2 - (1 * 0.35 + 2 * 0.65)) < 1e-9);

  // Identical timestamp (dt = 0) preserves previous finite velocity without Infinity/NaN
  assert.equal(updateTouchVelocity({ prevVelocity: v2, delta: 10, dt: 0 }), v2);

  // Finger paused >120ms before lifting resets velocity to 0 so a slow hold never flicks
  assert.equal(updateTouchVelocity({ prevVelocity: v2, delta: 2, dt: 180 }), 0);
});

// ---------------------------------------------------------------------------
// 4. Phone Landscape Single-Column Guard (reader-settings.ts + paginator.js)
// ---------------------------------------------------------------------------

test("phone landscape (coarsePointer && min(w, h) < 600) defaults to 1-column pagination while iPad/desktop keep 2-column", () => {
  assert.equal(PHONE_LANDSCAPE_SHORT_EDGE_MAX, 600);
  const twoColPaginated = {
    readingMode: "paginated" as const,
    pageColumns: 2 as const,
    margins: 4,
    fontSize: 18,
    narrowFontShrink: false,
  };

  // Large handheld phones in landscape (even if width >= 960px!): forced to 1 column
  for (const [w, h] of [[852, 393], [932, 430], [1000, 450], [1080, 520]]) {
    assert.equal(isPhoneLandscapeViewport(w, h, true), true);
    assert.equal(isPaginatorPhoneLandscape({ viewportWidth: w, viewportHeight: h, coarsePointer: true }), true);
    assert.equal(getEffectivePageColumns(twoColPaginated, w, h, { coarsePointer: true }), 1);

    const layout = computeIntegerPaginatedLayout({
      rawWidth: w,
      rawHeight: h,
      gapFraction: 0.04,
      maxInlineSize: 480,
      maxColumnCount: 2,
      coarsePointer: true,
      viewportWidth: w,
      viewportHeight: h,
    });
    assert.equal(layout.divisor, 1, `phone landscape ${w}x${h} must stay 1 column`);
  }

  // Desktop fine pointer at same wide landscape dimensions keeps 2 columns when width >= 960
  assert.equal(isPhoneLandscapeViewport(1000, 450, false), false);
  assert.equal(getEffectivePageColumns(twoColPaginated, 1000, 450, { coarsePointer: false }), 2);
  assert.equal(getReaderMeasure(twoColPaginated, 1000, 700).columns, 2);

  // Tablet / iPad landscape (coarse pointer, short edge >= 600) keeps 2 columns
  assert.equal(isPhoneLandscapeViewport(1024, 768, true), false);
  assert.equal(getEffectivePageColumns(twoColPaginated, 1024, 768, { coarsePointer: true }), 2);
  const ipadLayout = computeIntegerPaginatedLayout({
    rawWidth: 1180,
    rawHeight: 760,
    gapFraction: 0.04,
    maxInlineSize: 560,
    maxColumnCount: 2,
    coarsePointer: true,
    viewportWidth: 1180,
    viewportHeight: 760,
  });
  assert.equal(ipadLayout.divisor, 2);
});

// ---------------------------------------------------------------------------
// 5. Issue #475 Self-Healing Host & Paginator Wiring Verification
// ---------------------------------------------------------------------------

test("usePageTurnInput alignment helpers find foliate-paginator, invoke snapToAlignedPage, and detect dialog nodes", () => {
  let snapped = 0;
  const fakePaginator = {
    localName: "foliate-paginator",
    snapToAlignedPage() {
      snapped += 1;
      return true;
    },
  };
  const fakeViewport = {
    querySelector(selector: string) {
      return selector === "foliate-view" ? { renderer: fakePaginator } : null;
    },
  };

  assert.equal(usePageTurnInputMod.findActivePaginator(fakeViewport), fakePaginator);
  assert.equal(usePageTurnInputMod.snapActivePaginatorToPage(fakeViewport), true);
  assert.equal(snapped, 1);

  // Non-paginator renderers (e.g. fixed-layout PDF) safely return false
  const pdfViewport = {
    querySelector: () => ({ renderer: { localName: "foliate-fxl" } }),
  };
  assert.equal(usePageTurnInputMod.findActivePaginator(pdfViewport), null);
  assert.equal(usePageTurnInputMod.snapActivePaginatorToPage(pdfViewport), false);

  // Dialog node detection catches direct dialog, aria-modal, and nested portal containers
  assert.equal(usePageTurnInputMod.hasDialogNode({
    nodeType: 1,
    childElementCount: 0,
    getAttribute: (name: string) => (name === "role" ? "dialog" : null),
  }), true);
  assert.equal(usePageTurnInputMod.hasDialogNode({
    nodeType: 1,
    childElementCount: 0,
    getAttribute: (name: string) => (name === "aria-modal" ? "true" : null),
  }), true);
  assert.equal(usePageTurnInputMod.hasDialogNode({
    nodeType: 1,
    childElementCount: 1,
    getAttribute: () => null,
    querySelector: (sel: string) => (sel.includes("dialog") ? {} : null),
  }), true);
  assert.equal(usePageTurnInputMod.hasDialogNode({
    nodeType: 3,
  }), false);
});

test("paginator.js, usePageTurnInput.ts, and useFoliateView.ts wire all #475 snap guards and integer stride locks", () => {
  const paginator = readFileSync(path.join(REPO_ROOT, "public/foliate-js/paginator.js"), "utf8");
  const pageTurnInput = readFileSync(path.join(REPO_ROOT, "src/pages/reader/usePageTurnInput.ts"), "utf8");
  const foliateView = readFileSync(path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts"), "utf8");

  // paginator.js observes #containerWrap (never feedback-looping on locked #container),
  // self-heals misaligned idle scroll, and handles blur / visibilitychange / pointercancel.
  assert.match(paginator, /this\.#observer\.observe\(this\.#containerWrap\)/);
  assert.match(paginator, /this\.#healMisalignedScroll\(\)/);
  assert.match(paginator, /snapToAlignedPage\(/);
  assert.match(paginator, /addEventListener\('pointercancel'/);
  assert.match(paginator, /addEventListener\?\.\('blur'/);
  assert.match(paginator, /addEventListener\('visibilitychange'/);
  assert.match(paginator, /classifyTouchDragAxis\(/);
  assert.match(paginator, /computeIntegerPaginatedLayout\(/);

  // usePageTurnInput.ts snaps on overlayOpen, OPEN_SETTINGS_EVENT, blur, visibilitychange, and dialog MutationObserver.
  assert.match(pageTurnInput, /OPEN_SETTINGS_EVENT/);
  assert.match(pageTurnInput, /new MutationObserver\(/);
  assert.match(pageTurnInput, /snapActivePaginatorToPage\(/);
  assert.match(pageTurnInput, /visibilitychange/);

  // useFoliateView.ts snaps before reflows and on resize.
  assert.match(foliateView, /snapToAlignedPage\?\.\(\)/);
});
