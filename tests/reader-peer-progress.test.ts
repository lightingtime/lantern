import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { runInNewContext } from "node:vm";

import { peerPositionAhead } from "../src/pages/reader/peer-progress.ts";
import type { ReadingProgressWriter } from "../src/pages/reader/reading-progress-writer.ts";

// Continue where another device left off: the stored position a sync tick
// left behind is offered only when it is another device's and further on,
// and while the offer stands the reader's older page is never written.

const own = (cfis: string[]) => (cfi: string) => cfis.includes(cfi);

test("a further position from another device is offered", () => {
  assert.deepEqual(
    peerPositionAhead({ progress: 60, current_cfi: "c60" }, { progress: 20, cfi: "c20" }, own(["c20"])),
    { progress: 60, cfi: "c60" },
  );
});

test("this reader's own position, an earlier one, or none is not offered", () => {
  const here = { progress: 20, cfi: "c20" };
  assert.equal(peerPositionAhead({ progress: 60, current_cfi: "c60" }, here, own(["c60"])), null);
  assert.equal(peerPositionAhead({ progress: 20, current_cfi: "c20" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 10, current_cfi: "c10" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 20, current_cfi: "c20b" }, here, own([])), null);
  assert.equal(peerPositionAhead({ progress: 60, current_cfi: null }, here, own([])), null);
});

const bundle = await build({
  entryPoints: ["src/pages/reader/reading-progress-writer.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [{
    name: "boundaries",
    setup(builder) {
      builder.onResolve({ filter: /useBooks$/ }, ({ path }) => ({ path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: "export const updateReadingProgress = (...args) => globalThis.host.write(...args);",
      }));
    },
  }],
});

function writerHost() {
  const writes: unknown[][] = [];
  const timers = new Map<number, () => void>();
  let timerId = 0;
  const host = { write: async (...args: unknown[]) => { writes.push(args); return false; } };
  const module = { exports: {} as { ReadingProgressWriter: typeof ReadingProgressWriter } };
  runInNewContext(bundle.outputFiles[0].text, {
    module,
    exports: module.exports,
    host,
    window: {
      setTimeout(fn: () => void) { timers.set(++timerId, fn); return timerId; },
      clearTimeout(id: number) { timers.delete(id); },
    },
  });
  return {
    writer: new module.exports.ReadingProgressWriter(),
    another: (autoSave = true) => new module.exports.ReadingProgressWriter(undefined, autoSave),
    writes,
    host,
    /** Fire every timer due now: the reader's pages settling. */
    settle() {
      const due = [...timers.values()];
      timers.clear();
      due.forEach((fire) => fire());
    },
  };
}

test("a held book writes nothing behind the other device's position, even on exit", async () => {
  const { writer, writes } = writerHost();
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b1", 21, "c21");
  assert.equal(await writer.flush(), true);
  assert.deepEqual(writes, []);
  // Leaving with the question open keeps the other device's position.
  writer.releaseHold("b1", false);
  assert.equal(writer.hasPending(), false);
  assert.equal(await writer.flush(), true);
  assert.deepEqual(writes, []);
});

test("reading past the other device's position lifts the hold and saves", async () => {
  const { writer, writes } = writerHost();
  const released: string[] = [];
  writer.onHoldReleased((bookId) => released.push(bookId));
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b1", 21, "c21");
  writer.queue("b1", 61, "c61");
  assert.deepEqual(released, ["b1"]);
  assert.equal(writer.isHeld("b1"), false);
  await writer.flush();
  assert.deepEqual(writes, [["b1", 61, "c61"]]);
});

test("staying here saves this page, even one already saved before", async () => {
  const { writer, writes } = writerHost();
  writer.queue("b1", 20, "c20");
  await writer.flush();
  writer.holdBelow("b1", 60, "c20");
  writer.releaseHold("b1", true, { progress: 20, cfi: "c20" });
  await writer.flush();
  assert.deepEqual(writes, [["b1", 20, "c20"], ["b1", 20, "c20"]]);
});

test("other books are not held", async () => {
  const { writer, writes } = writerHost();
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b2", 5, "x5");
  await writer.flush();
  assert.deepEqual(writes, [["b2", 5, "x5"]]);
});

test("knows every position this device queued, saved or opened at, across sessions", async () => {
  const { writer, another } = writerHost();
  writer.queue("b1", 40, "c40");
  await writer.flush();
  // Jumping back from the contents: the 40 % saved earlier is still this
  // device's own, not another device's.
  writer.queue("b1", 10, "c10");
  assert.equal(writer.knows("b1", "c40"), true);
  assert.equal(writer.knows("b1", "c10"), true);
  // A → B → A: a new session for the same book knows the old session's saves.
  const next = another();
  assert.equal(next.knows("b1", "c40"), true);
  next.setBaseline("b1", 12, "c12");
  assert.equal(writer.knows("b1", "c12"), true);
  assert.equal(writer.knows("b1", "c60"), false);
  assert.equal(writer.knows("b2", "c40"), false);
});

test("reading on without answering counts as staying here after two settled pages", async () => {
  const { writer, writes } = writerHost();
  const released: string[] = [];
  writer.onHoldReleased((bookId) => released.push(bookId));
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b1", 20, "c20"); // the same page again: not a turn
  await writer.flush();
  // One turn into a new chapter relocates twice; it is still one page.
  writer.queue("b1", 21, "c21-section");
  writer.queue("b1", 21, "c21");
  await writer.flush();
  assert.deepEqual(writes, []);
  assert.equal(writer.isHeld("b1"), true);
  writer.queue("b1", 22, "c22");
  await writer.flush();
  assert.deepEqual(released, ["b1"]);
  assert.deepEqual(writes, [["b1", 22, "c22"]]);
});

test("with autosave off, two settled pages still count as staying here", async () => {
  const { another, writes, settle } = writerHost();
  const writer = another(false);
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b1", 21, "c21");
  settle();
  writer.queue("b1", 22, "c22");
  settle();
  assert.equal(writer.isHeld("b1"), false);
  assert.deepEqual(writes, []);
  // Autosave off saves on leaving: the page read here is written.
  await writer.flush();
  assert.deepEqual(writes, [["b1", 22, "c22"]]);
});

test("with autosave off, one page then leaving keeps the other device's position", async () => {
  const { another, writes, settle } = writerHost();
  const writer = another(false);
  writer.holdBelow("b1", 60, "c20");
  writer.queue("b1", 21, "c21");
  settle();
  await writer.flush();
  assert.deepEqual(writes, []);
  assert.equal(writer.isHeld("b1"), true);
});

test("the same percent as the other device is not reading past it", async () => {
  const { writer, writes } = writerHost();
  writer.holdBelow("b1", 60, "c59");
  writer.queue("b1", 60, "c60a");
  await writer.flush();
  assert.deepEqual(writes, []);
  assert.equal(writer.isHeld("b1"), true);
});

test("says when a save of the book is on its way", async () => {
  const { writer, host } = writerHost();
  let finish!: () => void;
  host.write = () => new Promise((resolve) => { finish = () => resolve(false); });
  writer.queue("b1", 20, "c20");
  const flushing = writer.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writer.isWriting("b1"), true);
  assert.equal(writer.isWriting("b2"), false);
  finish();
  await flushing;
  assert.equal(writer.isWriting("b1"), false);
});
