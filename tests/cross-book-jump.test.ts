import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

import {
  crossBookReturnState,
  parseCrossBookJump,
  quoteIsReachable,
  parseBookArrival,
  quoteRoute,
  quoteTarget,
  returnRoute,
} from "../src/pages/reader/crossBookJump.ts";

const quote = {
  marker: "Q1",
  bookId: "other-book",
  bookTitle: "Another Book",
  sectionIndex: 3,
  text: "An example sentence.",
  prefix: "Before it.",
  suffix: "After it.",
};

const jump = {
  crossBookJump: {
    quote,
    from: { bookId: "this-book", cfi: "epubcfi(/6/4!/4/2)", title: "This Book" },
  },
};

test("a well-formed jump round-trips out of navigation state", () => {
  const parsed = parseCrossBookJump(jump);
  assert.ok(parsed);
  assert.equal(parsed.quote.text, "An example sentence.");
  assert.equal(parsed.from.bookId, "this-book");
  assert.equal(parsed.from.title, "This Book");
  assert.deepEqual(crossBookReturnState(parsed), { cfi: "epubcfi(/6/4!/4/2)" });
});

test("a book with no CFI addressing still offers a return, just no position", () => {
  const parsed = parseCrossBookJump({
    crossBookJump: { quote, from: { bookId: "a-pdf", title: "A PDF" } },
  });
  assert.ok(parsed);
  assert.deepEqual(crossBookReturnState(parsed), {});
});

test("navigation state from anywhere else is not a jump", () => {
  assert.equal(parseCrossBookJump(null), null);
  assert.equal(parseCrossBookJump({ openChat: true }), null);
  assert.equal(parseCrossBookJump({ crossBookJump: "yes" }), null);
});

test("a half-shaped record is rejected rather than half-followed", () => {
  const missingQuote = { crossBookJump: { from: jump.crossBookJump.from } };
  const missingOrigin = { crossBookJump: { quote } };
  const emptyBookId = {
    crossBookJump: { quote, from: { bookId: "", title: "This Book" } },
  };
  const brokenQuote = {
    crossBookJump: {
      quote: { ...quote, sectionIndex: "3" },
      from: jump.crossBookJump.from,
    },
  };
  for (const state of [missingQuote, missingOrigin, emptyBookId, brokenQuote]) {
    assert.equal(parseCrossBookJump(state), null);
  }
});

test("a quote whose book has left the library can be named but not opened", () => {
  assert.equal(quoteIsReachable(quote, new Set(["other-book", "this-book"])), true);
  assert.equal(quoteIsReachable(quote, new Set(["this-book"])), false);
});

test("A → B → C restores B at departure, then A, without repeating either quote", () => {
  const a = { bookId: "a", title: "A", cfi: "epubcfi(/6/4!/4/2:17)" };
  const b = { bookId: "b", title: "B", cfi: "epubcfi(/6/8!/4/6:29)" };
  const first = parseBookArrival(quoteRoute({ ...quote, bookId: "b" }, a, []), "b");
  assert.ok(first);
  const second = parseBookArrival(quoteRoute({ ...quote, bookId: "c" }, b, first.trail), "c");
  assert.ok(second);
  const back = returnRoute(second.trail);
  assert.equal(parseBookArrival(back, "c"), null);
  const inB = parseBookArrival(back, "b");
  assert.deepEqual(inB, { restore: { cfi: b.cfi }, quote: null, trail: [a] });
  assert.ok(inB);
  const inA = parseBookArrival(returnRoute(inB.trail), "a");
  assert.deepEqual(inA, { restore: { cfi: a.cfi }, quote: null, trail: [] });
  assert.equal(returnRoute([]), null);
});

test("text quotes pass their whole range and returns preserve TXT and PDF page zero", () => {
  const target = quoteTarget({ ...quote, charStart: 0 });
  assert.equal(target.charStart, 0);
  assert.equal(target.charEnd, quote.text.length);
  for (const position of [{ cfi: "textloc:v2:157:194" }, { page: 0 }, { page: 28 }]) {
    const from = { bookId: "a", title: "A", ...position };
    const arrival = parseBookArrival(quoteRoute(quote, from, []), quote.bookId);
    assert.ok(arrival);
    assert.deepEqual(parseBookArrival(returnRoute(arrival.trail), "a")?.restore, position);
  }
});

test("library discussions supply no live position and same-book arrivals offer no self-return", () => {
  const from = { bookId: "chat", title: "Chat book" };
  const arrival = parseBookArrival({ crossBookJump: { quote, from } }, quote.bookId);
  assert.ok(arrival);
  assert.deepEqual(parseBookArrival(returnRoute(arrival.trail), "chat")?.restore, {});
  const same = { ...quote, bookId: "chat" };
  assert.deepEqual(parseBookArrival({ crossBookJump: { quote: same, from } }, "chat")?.trail, []);
  assert.equal(parseBookArrival(null, "chat"), null);
});

test("only the latest 16 origins travel and malformed route entries cannot become destinations", () => {
  const origins = Array.from({ length: 30 }, (_, i) => ({ bookId: String(i), title: String(i) }));
  const state = quoteRoute(quote, { bookId: "30", title: "30" }, origins);
  assert.equal(state.crossBookJump.trail.length, 15);
  const arrival = parseBookArrival(state, quote.bookId);
  assert.equal(arrival?.trail.length, 16);
  assert.equal(arrival?.trail[0].bookId, "15");
  assert.equal(parseBookArrival(state, "different"), null);
  const broken = { ...state.crossBookJump, trail: [null, {}, { bookId: "" }] };
  assert.equal(parseBookArrival({ crossBookJump: broken }, quote.bookId)?.trail.length, 1);
});

// Run the Reader callbacks with a retained chapter listener and controlled IPC
// and search completion. Each render closes over its own copy of the trail.
const reader = readFileSync("src/pages/Reader.tsx", "utf8");
function callbacks(start: string, end: string) {
  const first = reader.indexOf("  const " + start + " =");
  const last = reader.indexOf("  const " + end + " =", first);
  assert.ok(first >= 0 && last > first);
  return reader.slice(first, last);
}
const chapterReturn = reader.match(/onReturnJump: (\w+),/)![1];
const renderCallbacks = ts.transpile(`(function(bookTrail) {
  ${callbacks("openQuoteBook", "textReaderPageNavigationRef")}
  ${reader.slice(reader.indexOf("  const navigateToSource ="), reader.indexOf("  // Load book metadata and default settings"))}
  ${callbacks("navigateToQuote", "navigateToQuotedSource")}
  return { back: ${chapterReturn}, click: navigateToQuote };
})`, { target: ts.ScriptTarget.ES2022 });

function quoteReader(overrides: Record<string, unknown> = {}) {
  const routes: string[] = [];
  const flashed: string[] = [];
  const visited: unknown[] = [];
  const ref = { current: undefined };
  const render = runInNewContext(renderCallbacks, {
    useCallback: fn => fn, useLayoutEffect: fn => fn(), useRef: () => ref,
    quoteRoute, returnRoute, quoteTarget, quoteRequest: { current: 0 },
    popJump: () => undefined, goToLocation() {}, getCurrentJumpLabel() {}, pushJump() {},
    getBook: async id => ({ id, available: true }), navigate: path => routes.push(path),
    setQuoteJumpUnavailable() {}, setBookTrail() {}, setReaderToast() {}, t: key => key,
    bookId: "c", book: { id: "c", title: "C" }, currentCfiRef: { current: "here" },
    isTextBook: false, liveStore: { getState: () => ({ currentSectionIndex: 2 }) },
    chapters: [{ title: "One" }], currentChapterIndex: 0,
    recordJumpBetween: (from, to) => visited.push([from.bookId, from.chapter, to.bookId, to.text]),
    viewRef: { current: null }, citationSearchProbes: source => [source.snippet],
    flashNavigationTarget: async cfi => flashed.push(cfi), ...overrides,
  });
  return { routes, flashed, visited, render };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const originA = { bookId: "a", title: "A", cfi: "a:17" };

test("a chapter listener installed before arrival uses the latest return trail", async () => {
  const { render, routes } = quoteReader();
  const chapter = render([]);
  render([originA]);
  assert.equal(chapter.back(), true);
  await tick();
  assert.deepEqual(routes, ["/reader/a"]);
});

test("a cloud placeholder can enter the reader's availability flow in either direction", async () => {
  const { render, routes, visited } = quoteReader({ getBook: async id => ({ id, available: false }) });
  const page = render([originA]);
  page.click(quote);
  await tick();
  page.back();
  await tick();
  assert.deepEqual(routes, ["/reader/other-book", "/reader/a"]);
  // The book is not open yet, so nothing has been visited.
  assert.deepEqual(visited, []);
});

test("a late same-book quote search cannot flash over a newer result", async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const view = {
    async *search({ query }) {
      if (query === "slow") await pending;
      yield { cfi: query };
    },
    clearSearch() {},
  };
  const { render, flashed, visited } = quoteReader({ viewRef: { current: view } });
  const page = render([]);
  page.click({ ...quote, bookId: "c", text: "slow" });
  page.click({ ...quote, bookId: "c", text: "fast" });
  await tick();
  release();
  await tick();
  assert.deepEqual(flashed, ["fast"]);
  assert.deepEqual(visited, [["c", "One", "c", "fast"]]);
});

test("back skips a deleted middle book but preserves a layer on transient failure", async () => {
  for (const deleted of [true, false]) {
    const { render, routes } = quoteReader({
      getBook: async id => {
        if (id === "b") throw new Error("lookup failed");
        return { id, available: true };
      },
      invoke: async () => deleted ? [] : [{ id: "b" }],
    });
    render([originA, { bookId: "b", title: "B" }]).back();
    await tick();
    assert.deepEqual(routes, deleted ? ["/reader/a"] : []);
  }
});
