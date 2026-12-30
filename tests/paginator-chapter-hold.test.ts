import assert from "node:assert/strict";
import test from "node:test";

// paginator.js is a browser module; these two helpers are DOM-free.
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

type Prefetch = {
  settle(next: number | null): void;
  take(index: number): Promise<unknown> | null;
  clear(): void;
  readonly held: number | null;
};
type Rect = { left: number; top: number; width: number; height: number };
const { createSectionPrefetch, computeHeldViewBox } = await import(
  "../public/foliate-js/paginator.js"
) as {
  createSectionPrefetch: (hooks: { load(i: number): unknown; unload(i: number): void }) => Prefetch;
  computeHeldViewBox: (rects: { view: Rect; port: Rect; wrap: Rect }) =>
    Rect & { clip: { left: number; right: number } };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Section loads counted like the EPUB loader's references. */
function counter() {
  const refs = new Map<number, number>();
  const events: string[] = [];
  const prefetch = createSectionPrefetch({
    load: (i) => {
      events.push(`load ${i}`);
      refs.set(i, (refs.get(i) ?? 0) + 1);
      return `blob:${i}`;
    },
    unload: (i) => {
      events.push(`unload ${i}`);
      refs.set(i, (refs.get(i) ?? 0) - 1);
    },
  });
  // What the paginator does: show a section (taking its prefetch, or loading
  // it), unload the one it leaves, then prefetch the next.
  let showing: number | null = null;
  const show = async (index: number, next: number | null) => {
    const src = await (prefetch.take(index) ?? Promise.resolve(null)) ?? (() => {
      events.push(`load ${index}`);
      refs.set(index, (refs.get(index) ?? 0) + 1);
      return `blob:${index}`;
    })();
    assert.equal(src, `blob:${index}`);
    if (showing != null) refs.set(showing, (refs.get(showing) ?? 0) - 1);
    showing = index;
    prefetch.settle(next);
    await tick();
  };
  const live = () => [...refs].filter(([, n]) => n !== 0).sort(([a], [b]) => a - b);
  return { events, prefetch, show, live };
}

test("reading straight on loads each chapter once and keeps one alive ahead", async () => {
  const { events, prefetch, show, live } = counter();
  await show(3, 4);
  await show(4, 5);
  await show(5, 6);
  assert.deepEqual(events, ["load 3", "load 4", "load 5", "load 6"]);
  assert.deepEqual(live(), [[5, 1], [6, 1]]);
  assert.equal(prefetch.held, 6);
});

test("a chapter jumped away from is unloaded, not leaked", async () => {
  const { events, show, live } = counter();
  await show(3, 4);
  await show(9, 10);
  await show(8, 9);
  assert.deepEqual(events, ["load 3", "load 4", "load 9", "unload 4", "load 10", "load 8", "unload 10", "load 9"]);
  assert.deepEqual(live(), [[8, 1], [9, 1]]);
});

test("waits for a prefetch still loading before unloading it", async () => {
  let finish!: () => void;
  const events: string[] = [];
  const prefetch = createSectionPrefetch({
    load: (i) => new Promise((resolve) => {
      events.push(`load ${i}`);
      finish = () => resolve(`blob:${i}`);
    }),
    unload: (i) => events.push(`unload ${i}`),
  });
  prefetch.settle(4);
  await tick();
  prefetch.settle(null);
  await tick();
  assert.deepEqual(events, ["load 4"]);
  finish();
  await tick();
  assert.deepEqual(events, ["load 4", "unload 4"]);
});

test("gives back an unused prefetch when the book closes", async () => {
  const { events, prefetch, show } = counter();
  await show(1, 2);
  prefetch.clear();
  await tick();
  assert.deepEqual(events, ["load 1", "load 2", "unload 2"]);
  assert.equal(prefetch.held, null);
  // A section that finishes opening after the close prefetches nothing.
  prefetch.settle(3);
  await tick();
  assert.deepEqual(events, ["load 1", "load 2", "unload 2"]);
  assert.equal(prefetch.held, null);
});

test("forgets a prefetch whose load failed, so the paginator loads it itself", async () => {
  const tries: number[] = [];
  const prefetch = createSectionPrefetch({
    load: (i) => {
      tries.push(i);
      return Promise.reject(new Error("zip entry missing"));
    },
    unload: () => assert.fail("nothing was loaded"),
  });
  prefetch.settle(2);
  await tick();
  await tick();
  assert.equal(prefetch.held, null);
  assert.equal(prefetch.take(2), null);
  prefetch.settle(2);
  await tick();
  assert.deepEqual(tries, [2, 2]);
});

test("pins the outgoing view where it is and shows only the page in view", () => {
  // A chapter three spreads wide, scrolled to its second spread (1000px each).
  const box = computeHeldViewBox({
    view: { left: -940, top: 48, width: 3000, height: 700 },
    port: { left: 60, top: 48, width: 1000, height: 700 },
    wrap: { left: 60, top: 48, width: 1000, height: 700 },
  });
  assert.deepEqual(box, {
    left: -1000,
    top: 0,
    width: 3000,
    height: 700,
    clip: { left: 1000, right: 1000 },
  });
});
