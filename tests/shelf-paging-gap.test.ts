import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { withCoverThumbs } from "../src/utils/book-cover.ts";

/**
 * `useBooks` in a VM, with state updates held back until the next `render()`,
 * as React holds them. That leaves open the gap between a page arriving and
 * the shelf rendering it.
 */
async function shelf() {
  const file = "src/hooks/useBooks.ts";
  const tree = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let declaration = "";
  ts.forEachChild(tree, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "useBooks") {
      declaration = node.getText(tree).replace(/^export\s+/, "");
    }
  });
  const slots: unknown[] = [];
  const queue: Array<() => void> = [];
  let slot = 0;
  let mounted = false;
  let coversReady: (ready: Array<{ id: string; path: string }>) => void = () => {};
  const cursors: number[] = [];
  const control = { failRefresh: false };
  const library = Array.from({ length: 100 }, (_, i) => ({ id: `b${i}` }));
  const invoke = async (_command: string, args: { cursor: string | null; limit: number | null }) => {
    const start = Number(args.cursor ?? 0);
    if (!start && control.failRefresh) throw new Error("refresh failed");
    cursors.push(start);
    const end = Math.min(start + (args.limit ?? 20), library.length);
    return { books: library.slice(start, end), total: library.length, next_cursor: end < library.length ? String(end) : null };
  };
  const useSlot = <T>(make: () => T): T => {
    const index = slot++;
    if (!(index in slots)) slots[index] = make();
    return slots[index] as T;
  };
  const hook = runInNewContext(
    ts.transpile(`${declaration}\nuseBooks;`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }),
    {
      useState: (initial: unknown) => {
        const index = slot;
        const value = useSlot(() => initial);
        return [value, (next: unknown) => {
          queue.push(() => {
            slots[index] = typeof next === "function" ? (next as (v: unknown) => unknown)(slots[index]) : next;
          });
        }];
      },
      useRef: (current: unknown) => useSlot(() => ({ current })),
      useCallback: (fn: unknown) => fn,
      useEffect: (effect: () => void) => { if (!mounted) effect(); },
      useLayoutEffect: () => {},
      useCoverThumbsReady: (handler: typeof coversReady) => { coversReady = handler; },
      withCoverThumbs,
      invoke,
      console: { error: () => {} },
    },
  );
  type Result = {
    books: Array<{ id: string; cover_thumb?: string }>;
    loadMore: () => boolean;
    refresh: () => Promise<void>;
  };
  const render = (): Result => {
    for (const update of queue.splice(0)) update();
    slot = 0;
    const result = hook() as Result;
    mounted = true;
    return result;
  };
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  render();
  await wait();
  const first = render();
  const ids = () => Array.from(render().books, (book) => book.id);
  const prefix = (count: number) => library.slice(0, count).map((book) => book.id);
  return { first, render, wait, ids, prefix, cursors, control, covers: () => coversReady };
}

test("a second call before the new page renders asks for the page after it", async () => {
  const { first, wait, ids, prefix, cursors } = await shelf();
  first.loadMore();
  await wait();
  first.loadMore();
  await wait();
  assert.deepEqual(cursors, [0, 20, 40]);
  assert.deepEqual(ids(), prefix(60));
});

test("a refresh that fails before the new page renders leaves the prefix stale", async () => {
  const { first, render, wait, ids, prefix, cursors, control } = await shelf();
  first.loadMore();
  await wait();
  control.failRefresh = true;
  await first.refresh();
  control.failRefresh = false;
  // Stale: the tail refetches the prefix before it pages on.
  assert.equal(render().loadMore(), false);
  await wait();
  assert.deepEqual(cursors, [0, 20, 0]);
  assert.deepEqual(ids(), prefix(40));
});

test("a cover that lands just before a page stays on its card", async () => {
  const { first, render, wait, covers } = await shelf();
  first.loadMore();
  covers()([{ id: "b0", path: "/thumb.jpg" }]);
  await wait();
  assert.equal(render().books[0].cover_thumb, "/thumb.jpg");
});
