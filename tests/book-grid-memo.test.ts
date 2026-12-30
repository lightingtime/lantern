import assert from "node:assert/strict";
import test from "node:test";
import { bookCardPropsEqual } from "../src/components/book-grid-memo.ts";
import type { Book } from "../src/hooks/useBooks.ts";
import type { ShelfAutoActions, ShelfAutoView } from "../src/hooks/useShelfAutoStatus.ts";

const book = (id: string): Book => ({
  id, title: `Book ${id}`, author: "Author", description: null, cover_path: null,
  file_path: `/tmp/${id}.epub`, format: "epub", source_format: null, render_format: null,
  preparation_state: "ready", preparation_error: null, genre: null, pages: null,
  status: "unread", progress: 0, current_cfi: null, created_at: 0, updated_at: 0,
  available: true,
});
const onOpen = () => {};
const onContextMenu = () => {};
const onLongPress = () => {};
const onPrepare = () => {};
const actions = {} as ShelfAutoActions;

function props(item: Book, overrides: Partial<Parameters<typeof bookCardPropsEqual>[0]> = {}) {
  return {
    book: item, index: 0, staggerEntrance: false, entranceSize: null, sortable: false,
    located: false, titleClass: "title", authorClass: "author", autoLine: null,
    coverage: null, onOpen, onContextMenu, onLongPress, actions, onPrepare,
    ...overrides,
  };
}

test("appending a page leaves earlier memoized shelf cards untouched", () => {
  const firstPage = [book("a"), book("b")];
  const renderCounts = new Map(firstPage.map((item) => [item.id, 1]));
  const previous = new Map(firstPage.map((item) => [item.id, props(item)]));

  for (const item of [...firstPage, book("c")]) {
    const next = props(item);
    if (!previous.has(item.id) || !bookCardPropsEqual(previous.get(item.id)!, next)) {
      renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1);
    }
  }

  assert.deepEqual([...renderCounts], [["a", 1], ["b", 1], ["c", 1]]);
});

test("selection and drag changes invalidate only the affected card", () => {
  const a = book("a");
  const b = book("b");
  const before = [props(a), props(b)];
  const selected = [props(a, { located: true }), props(b)];
  const dragging = [props(a, { sortable: true }), props(b)];

  assert.equal(bookCardPropsEqual(before[0], selected[0]), false);
  assert.equal(bookCardPropsEqual(before[1], selected[1]), true);
  assert.equal(bookCardPropsEqual(before[0], dragging[0]), false);
  assert.equal(bookCardPropsEqual(before[1], dragging[1]), true);
});

test("a card is drawn again when its chapters move on or it is paused", () => {
  const status = { bookId: "a", state: "running", items: [], hold: null, finished: 0 } as const;
  const chapters = { done: 1 } as ShelfAutoView["chapters"];
  const line = { ...status, items: status.items as never, chapters };
  const card = (autoLine: ShelfAutoView) => props(shown, { autoLine });
  const shown = book("a");
  assert.equal(bookCardPropsEqual(card(line), card({ ...line })), true);
  assert.equal(bookCardPropsEqual(card(line), card({ ...line, chapters: { ...chapters! } })), false);
  assert.equal(bookCardPropsEqual(card(line), card({ ...line, paused: true })), false);
});
