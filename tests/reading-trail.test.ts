import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  clearReadingTrail,
  MAX_PLACES,
  parseVisitedPlaces,
  readingTrailBlock,
  recordArrival,
  recordJumpBetween,
  restoreReadingTrail,
  takeReadingTrail,
  TRAIL_LIFETIME_MS,
  trailFor,
  trailTitles,
} from "../src/services/reading-trail.ts";

const othello = { bookId: "o", title: "Othello" };
const abbey = { bookId: "n", title: "Northanger Abbey" };
const napkin = "Trifles light as air are to the jealous confirmations strong as proofs of holy writ";

beforeEach(clearReadingTrail);

test("a jump to the same line in another book is carried from either book", () => {
  recordJumpBetween({ ...othello, chapter: "Act III" }, { ...abbey, text: `${napkin}\n  again` }, 0);
  const places = trailFor("n", undefined, 1);
  assert.deepEqual(places, trailFor("o", undefined, 1));
  assert.deepEqual(trailTitles(places!), ["Othello", "Northanger Abbey"]);
  const block = readingTrailBlock(places!, "n");
  assert.match(block, /^\[Places the reader visited\]\n/);
  assert.match(block, /1\. Othello, Act III\n2\. Northanger Abbey \(the open book\): "Trifles[^\n]*writ again"\n\[\/Places/);
});

test("one citation followed inside a book is not a trail, two are", () => {
  recordJumpBetween(othello, { ...othello, text: "one" }, 0);
  assert.equal(trailFor("o", undefined, 1), undefined);
  recordJumpBetween(othello, { ...othello, text: "two" }, 2);
  assert.equal(trailFor("o", undefined, 3)?.length, 3);
});

test("it stays small, drops repeats, and ends with the visit", () => {
  for (let i = 0; i < 9; i++) recordJumpBetween(othello, { ...abbey, text: `${i} ${"x".repeat(900)}` }, i);
  recordJumpBetween(othello, { ...abbey, text: `8 ${"x".repeat(900)}` }, 9);
  const places = trailFor("n", undefined, 10)!;
  assert.equal(places.length, MAX_PLACES);
  assert.ok(readingTrailBlock(places, "n").length < 2_400);
  assert.equal(trailFor("another", undefined, 10), undefined);
  assert.equal(trailFor("n", undefined, 10 + TRAIL_LIFETIME_MS), undefined);
  recordJumpBetween(othello, { ...abbey, text: "later" }, 20 + TRAIL_LIFETIME_MS);
  assert.equal(trailFor("n", undefined, 20 + TRAIL_LIFETIME_MS)?.length, 2);
});

test("removing it is final; an unsent question gets it back", () => {
  recordJumpBetween(othello, { ...abbey, text: napkin }, 0);
  const taken = takeReadingTrail("n", 1);
  assert.equal(taken?.places.length, 2);
  assert.equal(trailFor("n", undefined, 1), undefined);
  restoreReadingTrail(taken);
  assert.deepEqual(trailFor("n", undefined, 3), taken?.places);
  // Putting it back does not make it younger, and an old one is not taken.
  assert.equal(trailFor("n", undefined, 1 + TRAIL_LIFETIME_MS), undefined);
  assert.equal(takeReadingTrail("n", 1 + TRAIL_LIFETIME_MS), undefined);
  clearReadingTrail();
  assert.equal(takeReadingTrail("n", 1), undefined);
});

test("a book that never opened was not visited, and a line not found was not seen", () => {
  const quote = { bookId: "n", bookTitle: "Northanger Abbey", text: napkin };
  recordArrival(othello, quote, false, 0);
  assert.equal(trailFor("n", undefined, 1), undefined);
  recordArrival(othello, quote, "section", 0);
  assert.deepEqual(trailFor("n", undefined, 1)?.map((place) => place.text), [undefined, undefined]);
  recordArrival(othello, quote, "anchored", 0);
  assert.equal(trailFor("n", undefined, 1)?.at(-1)?.text, napkin);
});

test("a stored trail is read back whole, and a broken one is dropped", () => {
  const places = [{ ...othello, chapter: "Act III" }, { ...abbey, text: napkin }];
  assert.deepEqual(parseVisitedPlaces(JSON.parse(JSON.stringify(places))), places);
  assert.equal(parseVisitedPlaces([{ title: 1 }, null]), undefined);
  assert.equal(parseVisitedPlaces("x"), undefined);
});
