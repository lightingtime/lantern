import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import {
  createScrollHandoff,
  resolveSheetRelease,
  resolveSheetSurface,
  SCROLL_HANDOFF_SLOP,
  SHEET_ENTER_SPRING_OMEGA,
  SHEET_EXIT_SPRING_OMEGA,
  sheetDragGeometry,
  sheetSpringVelocity,
  stepScrollHandoff,
} from "../src/components/ui/bottom-sheet-drag.ts";
import { sampleSpring } from "../src/components/compositor-spring.ts";

interface FakeAnimation {
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions;
  currentTime: number;
  onfinish: (() => void) | null;
  cancelled: boolean;
  finished: Promise<void>;
  cancel: () => void;
}

class FakeElement {
  nodeType = 1;
  tagName: string;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  offsetHeight = 400;
  parentElement: FakeElement | null = null;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  style: Record<string, string> & { removeProperty: (k: string) => void; setProperty: (k: string, v: string) => void };
  animations: FakeAnimation[] = [];
  listeners = new Map<string, Array<(ev: unknown) => void>>();
  rectTop = 474;
  rectHeight = 400;
  rectBottom = 874;
  overflowY = "visible";
  matchesSelector: (sel: string) => boolean = () => false;

  constructor(tagName = "DIV") {
    this.tagName = tagName;
    const styleObj: Record<string, unknown> = {
      transform: "",
      opacity: "",
      height: "",
      removeProperty: (k: string) => { delete styleObj[k]; },
      setProperty: (k: string, v: string) => { styleObj[k] = v; },
    };
    this.style = styleObj as FakeElement["style"];
  }

  getBoundingClientRect() {
    // Reflect live translate3d(0, Ypx, 0) in rectTop so drag/exit math sees actual drawn position.
    const match = /translate3d\(0,\s*(-?[\d.]+)px,\s*0\)/.exec(this.style.transform || "");
    const ty = match ? Number(match[1]) : 0;
    const top = this.rectTop + ty;
    return {
      top,
      bottom: top + this.rectHeight,
      height: this.rectHeight,
      left: 0,
      right: 390,
      width: 390,
    };
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((f) => f !== fn));
  }

  dispatch(type: string, event: unknown) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  closest(selector: string) {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matchesSelector(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    const anim: FakeAnimation = {
      keyframes,
      options,
      currentTime: 0,
      onfinish: null,
      cancelled: false,
      finished: Promise.resolve(),
      cancel() { anim.cancelled = true; },
    };
    this.animations.push(anim);
    return anim;
  }
}

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

function findNode(node: unknown, pred: (el: VNode) => boolean): VNode | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNode(item, pred);
      if (hit) return hit;
    }
    return null;
  }
  const el = node as VNode;
  return pred(el) ? el : el.props?.children ? findNode(el.props.children, pred) : null;
}

const sheetBundle = await build({
  entryPoints: ["src/components/ui/BottomSheet.tsx"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime"],
});

function createInteractiveSheetHarness({
  coarsePointer = true,
  reducedMotion = false,
  inReaderHost = false,
  userAgent,
}: {
  coarsePointer?: boolean;
  reducedMotion?: boolean;
  inReaderHost?: boolean;
  /** What the platform is read from; without one it is unknown. */
  userAgent?: string;
} = {}) {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<{ deps?: unknown[]; create: () => void | (() => void); cleanup?: void | (() => void) }> = [];
  let sIdx = 0;
  let rIdx = 0;
  let eIdx = 0;

  const scrimEl = new FakeElement("DIV");
  scrimEl.rectTop = 0;
  scrimEl.rectHeight = 874;
  scrimEl.rectBottom = 874;

  const sheetEl = new FakeElement("DIV");
  sheetEl.rectTop = 474;
  sheetEl.rectHeight = 400;
  sheetEl.rectBottom = 874;
  sheetEl.offsetHeight = 400;
  sheetEl.parentElement = scrimEl;

  const bodyEl = new FakeElement("DIV");
  bodyEl.parentElement = sheetEl;

  const fakeHost = inReaderHost ? new FakeElement("DIV") : null;

  const fakeWindow = {
    innerHeight: 874,
    matchMedia: (q: string) => ({
      matches: q === "(pointer: coarse)" ? coarsePointer : q === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
      addEventListener() {},
      removeEventListener() {},
    }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
  };

  const useEffect = (create: () => void | (() => void), deps?: unknown[]) => {
    const i = eIdx++;
    const prev = effects[i];
    if (!prev || !deps || !prev.deps || deps.some((d, k) => !Object.is(d, prev.deps![k]))) {
      effects[i] = { deps, create, cleanup: prev?.cleanup };
    }
  };
  const fakeReact = {
    createContext: (defaultValue: unknown) => ({ defaultValue }),
    useContext: () => fakeHost,
    useId: () => "sheet-id",
    useRef: (init: unknown) => (refs[rIdx++] ??= { current: init }),
    useState: (init: unknown) => {
      const i = sIdx++;
      if (!(i in states)) states[i] = typeof init === "function" ? (init as () => unknown)() : init;
      return [states[i], (n: unknown) => { states[i] = typeof n === "function" ? (n as (p: unknown) => unknown)(states[i]) : n; }];
    },
    useEffect,
    useLayoutEffect: useEffect,
    useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };

  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });
  const mod = { exports: {} as { default: (props: Record<string, unknown>) => unknown } };
  runInNewContext(sheetBundle.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      if (id === "react") return fakeReact;
      if (id === "react-dom") return { createPortal: (n: unknown) => n, flushSync: (fn: () => void) => fn() };
      if (id === "react/jsx-runtime") return { Fragment: Symbol("Fragment"), jsx, jsxs: jsx };
      throw new Error(`unexpected require: ${id}`);
    },
    window: fakeWindow,
    navigator: userAgent ? { userAgent } : undefined,
    document: { body: {}, activeElement: null, querySelectorAll: () => [] },
    getComputedStyle: (el: FakeElement) => ({
      overflowY: el.overflowY,
      transform: el.style.transform || "none",
      opacity: el.style.opacity || "1",
    }),
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
  });

  const BottomSheet = mod.exports.default;
  let lastTree: unknown = null;

  const attachRefs = (tree: unknown) => {
    const scrimNode = findNode(tree, (el) => el.type === "div" && typeof el.props.onClick === "function");
    const dialogNode = findNode(tree, (el) => el.type === "div" && "data-sheet-surface" in el.props);
    const bodyNode = findNode(tree, (el) => el.type === "div" && "data-sheet-body" in el.props);
    if (scrimNode?.props.ref && typeof scrimNode.props.ref === "object") {
      (scrimNode.props.ref as { current: unknown }).current = scrimEl;
    }
    if (typeof dialogNode?.props.ref === "function") {
      (dialogNode.props.ref as (n: unknown) => void)(sheetEl);
    }
    if (bodyNode?.props.ref && typeof bodyNode.props.ref === "object") {
      (bodyNode.props.ref as { current: unknown }).current = bodyEl;
    }
  };

  const runPass = (props: Record<string, unknown>) => {
    sIdx = 0; rIdx = 0; eIdx = 0;
    const tree = BottomSheet(props);
    attachRefs(tree);
    return tree;
  };

  const render = (props: Record<string, unknown>) => {
    const prev = effects.map((e) => e?.create);
    lastTree = runPass(props);
    for (let i = 0; i < effects.length; i += 1) {
      if (effects[i] && effects[i].create !== prev[i]) {
        if (typeof effects[i].cleanup === "function") effects[i].cleanup!();
        effects[i].cleanup = effects[i].create();
      }
    }
    lastTree = runPass(props);
    return lastTree;
  };

  return { render, tree: () => lastTree, scrimEl, sheetEl, bodyEl };
}

function makeTouchEvent(target: FakeElement, x: number, y: number, timeStamp: number) {
  let prevented = false;
  return {
    target,
    touches: [{ clientX: x, clientY: y }],
    timeStamp,
    cancelable: true,
    preventDefault() { prevented = true; },
    get defaultPrevented() { return prevented; },
  };
}

test("scroll handoff lets a scrolled list scroll freely before engaging at scrollTop === 0", () => {
  const handoff = createScrollHandoff(180, 300, 120);
  // While scrollTop > 0: strictly pass (O(1), never hijacks list scrolling).
  assert.deepEqual(stepScrollHandoff(handoff, 180, 350, 70), { action: "pass" });
  assert.deepEqual(stepScrollHandoff(handoff, 180, 410, 10), { action: "pass" });
  // Frame where scrollTop first hits 0 anchors topReachedY so prior scroll does not jump the sheet.
  assert.deepEqual(stepScrollHandoff(handoff, 180, 420, 0), { action: "pass" });
  // Sub-slop movement past top stays pass.
  assert.deepEqual(stepScrollHandoff(handoff, 180, 420 + SCROLL_HANDOFF_SLOP - 1, 0), { action: "pass" });
  // Pulling down past slop engages with anchorY = current Y (0px jump).
  const engaged = stepScrollHandoff(handoff, 180, 420 + SCROLL_HANDOFF_SLOP + 2, 0);
  assert.deepEqual(engaged, { action: "engage", anchorY: 420 + SCROLL_HANDOFF_SLOP + 2 });
  assert.deepEqual(stepScrollHandoff(handoff, 180, 480, 0), { action: "drag" });
});

test("scroll handoff ignores upward scroll, horizontal swipes, and blocked controls", () => {
  // Upward drag at scrollTop === 0 lets list scroll downward.
  const up = createScrollHandoff(180, 400, 0);
  assert.deepEqual(stepScrollHandoff(up, 180, 385, 0), { action: "pass" });
  assert.deepEqual(stepScrollHandoff(up, 180, 340, 45), { action: "pass" });

  // Horizontal swipe at scrollTop === 0 locks out sheet drag even if finger drifts downward later.
  const horiz = createScrollHandoff(100, 400, 0);
  assert.deepEqual(stepScrollHandoff(horiz, 100 + SCROLL_HANDOFF_SLOP + 4, 402, 0), { action: "pass" });
  assert.equal(horiz.phase, "horizontal");
  assert.deepEqual(stepScrollHandoff(horiz, 115, 500, 0), { action: "pass" });

  // Blocked interactive controls (e.g. range sliders) never engage.
  const blocked = createScrollHandoff(100, 400, 0, true);
  assert.deepEqual(stepScrollHandoff(blocked, 100, 520, 0), { action: "pass" });
});

test("content handoff clamps upward expand and preserves detent flick & velocity math", () => {
  // Content drag clamps negative dy to 0 so canceling a pull-down never overshoots taller.
  assert.deepEqual(
    sheetDragGeometry({ startHeight: 440, container: 800, dy: -80, source: "content" }, true),
    { height: 440, shift: 0 },
  );
  // Flicking back up on content returns to the starting stop instead of expanding half -> full.
  assert.equal(
    resolveSheetRelease({
      detents: true,
      detent: "half",
      startHeight: 440,
      dy: 20,
      velocity: -1.2,
      containerHeight: 800,
      allowExpand: false,
    }),
    "half",
  );
  // Fast downward flick from full lands on half (one step); from half closes.
  assert.equal(
    resolveSheetRelease({
      detents: true,
      detent: "full",
      startHeight: 788,
      dy: 40,
      velocity: 1.1,
      containerHeight: 800,
      allowExpand: false,
    }),
    "half",
  );
  assert.equal(
    resolveSheetRelease({
      detents: true,
      detent: "half",
      startHeight: 440,
      dy: 30,
      velocity: 1.1,
      containerHeight: 800,
      allowExpand: false,
    }),
    "close",
  );

  // Exit spring is faster than enter spring with zero overshoot.
  assert.ok(SHEET_EXIT_SPRING_OMEGA > SHEET_ENTER_SPRING_OMEGA);
  const enter = sampleSpring(0, 1, 0, SHEET_ENTER_SPRING_OMEGA);
  const exit = sampleSpring(0, 1, 0, SHEET_EXIT_SPRING_OMEGA);
  assert.ok(exit.durationMs < enter.durationMs);
  assert.ok(enter.samples.every((s) => s.position >= 0 && s.position <= 1));
  assert.ok(exit.samples.every((s) => s.position >= 0 && s.position <= 1));

  assert.equal(sheetSpringVelocity(0.8, 400), 2);
  assert.equal(sheetSpringVelocity(0.8, 0.1), 0);
  assert.equal(sheetSpringVelocity(Number.NaN, 400), 0);
});

test("BottomSheet runs unified compositor springs on enter/exit and supports reduced motion", () => {
  const h = createInteractiveSheetHarness();
  let open = true;
  const props = () => ({ open, onClose: () => { open = false; }, manageFocus: false, children: null });

  h.render(props());
  assert.equal(h.sheetEl.animations.length, 1);
  assert.equal(h.scrimEl.animations.length, 1);
  const enterAnim = h.sheetEl.animations[0];
  assert.equal(enterAnim.options.easing, "linear");
  assert.equal(enterAnim.options.fill, "forwards");
  assert.equal(enterAnim.keyframes[0].transform, "translate3d(0, 400px, 0)");
  assert.equal(enterAnim.keyframes[enterAnim.keyframes.length - 1].transform, "translate3d(0, 0px, 0)");
  assert.equal(h.scrimEl.animations[0].keyframes[0].opacity, 0);
  assert.equal(h.scrimEl.animations[0].keyframes[h.scrimEl.animations[0].keyframes.length - 1].opacity, 1);

  // Finish enter spring.
  h.scrimEl.animations[0].onfinish?.();
  assert.equal(h.sheetEl.style.transform, "translate3d(0, 0px, 0)");
  assert.equal(h.scrimEl.style.opacity, "1");

  // Close launches exit compositor spring shorter than entrance and unmounts on finish.
  open = false;
  h.render(props());
  assert.equal(h.sheetEl.animations.length, 2);
  const exitAnim = h.sheetEl.animations[1];
  assert.equal(exitAnim.options.easing, "linear");
  assert.ok(Number(exitAnim.options.duration) < Number(enterAnim.options.duration));
  assert.equal(exitAnim.keyframes[0].transform, "translate3d(0, 0px, 0)");
  assert.equal(exitAnim.keyframes[exitAnim.keyframes.length - 1].transform, "translate3d(0, 400px, 0)");
  assert.ok(h.tree() !== null, "sheet stays mounted while exit spring runs");

  h.scrimEl.animations[1].onfinish?.();
  h.render(props());
  assert.equal(h.tree(), null, "sheet unmounts once exit spring finishes");

  // Reduced motion skips WAAPI completely.
  const reduced = createInteractiveSheetHarness({ reducedMotion: true });
  let rOpen = true;
  reduced.render({ open: rOpen, onClose: () => { rOpen = false; }, manageFocus: false, children: null });
  assert.equal(reduced.sheetEl.animations.length, 0);
  assert.equal(reduced.sheetEl.style.transform, "translate3d(0, 0px, 0)");
  rOpen = false;
  reduced.render({ open: rOpen, onClose: () => {}, manageFocus: false, children: null });
  assert.equal(reduced.sheetEl.animations.length, 0);
  assert.equal(reduced.tree(), null);
});

test("BottomSheet content scroll-to-dismiss leaves scrolled lists alone and hands off at scrollTop === 0", () => {
  const h = createInteractiveSheetHarness();
  let open = true;
  let closeCalls = 0;
  const props = () => ({
    open,
    onClose: () => { closeCalls += 1; open = false; },
    manageFocus: false,
    scroll: false,
    children: null,
  });
  h.render(props());
  h.scrimEl.animations[0]?.onfinish?.();

  // Simulated inner scroll list inside `scroll={false}` sheet (e.g. TOC / AI / Notes).
  const scroller = new FakeElement("DIV");
  scroller.overflowY = "auto";
  scroller.clientHeight = 320;
  scroller.scrollHeight = 1200;
  scroller.scrollTop = 160;
  scroller.parentElement = h.bodyEl;

  const item = new FakeElement("DIV");
  item.parentElement = scroller;

  // 1. List is scrolled down: pulling down must NOT call preventDefault() or move the sheet.
  h.bodyEl.dispatch("touchstart", makeTouchEvent(item, 180, 300, 100));
  const scrollMove = makeTouchEvent(item, 180, 380, 116);
  scroller.scrollTop = 80;
  h.bodyEl.dispatch("touchmove", scrollMove);
  assert.equal(scrollMove.defaultPrevented, false);
  assert.equal(h.sheetEl.style.transform, "translate3d(0, 0px, 0)");

  // 2. List reaches scrollTop === 0 mid-gesture, then user pulls down past slop & close threshold.
  scroller.scrollTop = 0;
  const reachTop = makeTouchEvent(item, 180, 460, 132);
  h.bodyEl.dispatch("touchmove", reachTop);
  assert.equal(reachTop.defaultPrevented, false);

  const engageEv = makeTouchEvent(item, 180, 470, 148);
  h.bodyEl.dispatch("touchmove", engageEv);
  assert.equal(engageEv.defaultPrevented, true, "preventDefault engages once scrollTop === 0 pull crosses slop");
  assert.equal(h.sheetEl.style.transform, "translate3d(0, 0px, 0)", "zero jump on engage frame");

  const dragEv = makeTouchEvent(item, 180, 590, 210);
  h.bodyEl.dispatch("touchmove", dragEv);
  assert.equal(dragEv.defaultPrevented, true);
  assert.equal(h.sheetEl.style.transform, "translate3d(0, 120px, 0)");

  h.bodyEl.dispatch("touchend", makeTouchEvent(item, 180, 590, 220));
  assert.equal(closeCalls, 1);

  // Velocity-carrying exit spring starts from exact release offset (120px -> 400px).
  h.render(props());
  const exitAnim = h.sheetEl.animations[h.sheetEl.animations.length - 1];
  assert.equal(exitAnim.keyframes[0].transform, "translate3d(0, 120px, 0)");
  assert.equal(exitAnim.keyframes[exitAnim.keyframes.length - 1].transform, "translate3d(0, 400px, 0)");

  // 3. Touch on a range slider inside the sheet never hijacks or calls preventDefault().
  const hSlider = createInteractiveSheetHarness();
  let sliderCloses = 0;
  hSlider.render({ open: true, onClose: () => { sliderCloses += 1; }, manageFocus: false, children: null });
  hSlider.scrimEl.animations[0]?.onfinish?.();
  const slider = new FakeElement("INPUT");
  slider.parentElement = hSlider.bodyEl;
  slider.matchesSelector = (sel) => sel.includes('input[type="range"]');
  hSlider.bodyEl.dispatch("touchstart", makeTouchEvent(slider, 100, 300, 100));
  const sliderMove = makeTouchEvent(slider, 100, 460, 150);
  hSlider.bodyEl.dispatch("touchmove", sliderMove);
  hSlider.bodyEl.dispatch("touchend", makeTouchEvent(slider, 100, 460, 170));
  assert.equal(sliderMove.defaultPrevented, false);
  assert.equal(sliderCloses, 0);
});

test("non-iOS reader sheets stay solid paper while iOS native-chrome reader sheets and non-reader sheets wear frosted glass", () => {
  assert.equal(resolveSheetSurface({ inline: true, inReaderHost: false }), "solid");
  assert.equal(resolveSheetSurface({ inline: false, inReaderHost: true }), "solid");
  assert.equal(resolveSheetSurface({ inline: true, inReaderHost: true, allowReaderFrost: false }), "solid");
  assert.equal(resolveSheetSurface({ inline: true, inReaderHost: true, allowReaderFrost: true }), "frosted");
  assert.equal(resolveSheetSurface({ inline: false, inReaderHost: true, allowReaderFrost: true }), "frosted");
  assert.equal(resolveSheetSurface({ inline: false, inReaderHost: false }), "frosted");

  // Non-reader sheet (e.g. SyncStatus, BookDetails, Settings Select).
  const nonReader = createInteractiveSheetHarness({ inReaderHost: false });
  nonReader.render({ open: true, onClose: () => {}, inline: false, manageFocus: false, children: null });
  const nonReaderDialog = findNode(nonReader.tree(), (el) => el.props.role === "dialog");
  assert.ok(nonReaderDialog);
  assert.equal(nonReaderDialog.props["data-sheet-surface"], "frosted");
  assert.match(String(nonReaderDialog.props.className), /\bsheet-frosted\b/);
  assert.doesNotMatch(String(nonReaderDialog.props.className), /\bbg-bg-surface\b/);

  // Non-iOS reader inline sheet (Mac / Android stay solid opaque paper).
  const readerInline = createInteractiveSheetHarness({ inReaderHost: true });
  readerInline.render({ open: true, onClose: () => {}, inline: true, manageFocus: false, children: null });
  const readerInlineDialog = findNode(readerInline.tree(), (el) => el.props.role === "dialog");
  assert.ok(readerInlineDialog);
  assert.equal(readerInlineDialog.props["data-sheet-surface"], "solid");
  assert.match(String(readerInlineDialog.props.className), /\bbg-bg-surface\b/);
  assert.doesNotMatch(String(readerInlineDialog.props.className), /\bsheet-frosted\b/);

  // Non-iOS reader portaled sheet (ExplainPopover / TranslationPopover / LearningCardController).
  const readerPortaled = createInteractiveSheetHarness({ inReaderHost: true });
  readerPortaled.render({ open: true, onClose: () => {}, inline: false, manageFocus: false, children: null });
  const readerPortaledDialog = findNode(readerPortaled.tree(), (el) => el.props.role === "dialog");
  assert.ok(readerPortaledDialog);
  assert.equal(readerPortaledDialog.props["data-sheet-surface"], "solid");
  assert.doesNotMatch(String(readerPortaledDialog.props.className), /\bsheet-frosted\b/);

  // CSS contract: Tier-2 blur(24px) saturate(180%) outside reader; inside reader,
  // existing `.surface-panel`/`.surface-menu`/`.surface-palette` stay untouched (30px blur),
  // non-iOS reader sheets stay locked to solid paper, and iOS/iPadOS (`data-native-chrome="true"`)
  // allows summoned reader sheets/panels to wear frosted glass (maple 2026-12-15).
  const css = readFileSync("src/index.css", "utf8");
  assert.match(css, /--menu-filter:\s*blur\(24px\)\s+saturate\(180%\);/);
  assert.match(css, /\.sheet-frosted\s*\{[\s\S]*?backdrop-filter:\s*var\(--menu-filter\);/);
  assert.match(css, /\[data-reader-shell\]\s*\{\s*--menu-filter:\s*blur\(30px\)\s+saturate\(180%\);\s*\}/);
  assert.match(
    css,
    /:root:not\(\[data-native-chrome="true"\]\)\s+\[data-reader-shell\]\s*:is\(\.sheet-frosted,\s*\[data-sheet-surface\]\)\s*\{[\s\S]*?background-color:\s*var\(--color-bg-surface\);[\s\S]*?backdrop-filter:\s*none;/,
  );
  assert.doesNotMatch(
    css,
    /\[data-reader-shell\]\s*:is\([^)]*(?:\.surface-panel|\.surface-menu|\.surface-palette)/,
  );
});

test("on a Mac the title of a sheet pulled right up starts under the traffic lights, and only there", () => {
  const titleClass = (userAgent: string, props: Record<string, unknown>) => {
    const h = createInteractiveSheetHarness({ inReaderHost: true, userAgent });
    h.render({ open: true, onClose: () => {}, inline: true, manageFocus: false, title: "Notes", children: null, ...props });
    return String(findNode(h.tree(), (el) => el.type === "h2")?.props.className);
  };
  const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  const lowered = /pt-\[max\(8px,calc\(var\(--spacing-titlebar\)-24px\)\)\]/;
  assert.match(titleClass(mac, { detents: true, initialDetent: "full" }), lowered);
  for (const [userAgent, props] of [
    [mac, { detents: true, initialDetent: "half" }],
    [mac, {}],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", { detents: true, initialDetent: "full" }],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)", { detents: true, initialDetent: "full" }],
  ] as const) {
    const className = titleClass(userAgent, props);
    assert.doesNotMatch(className, lowered);
    assert.match(className, /(^| )pt-2( |$)/);
  }
});
