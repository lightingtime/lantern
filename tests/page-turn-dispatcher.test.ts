import assert from "node:assert/strict";
import test from "node:test";

import { createPageTurnDispatcher, MAX_PENDING_PAGE_TURNS } from "../src/components/page-turn-dispatcher.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function flushTurns(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("six rapid presses turn six pages, in order", async () => {
  const calls: string[] = [];
  const turns: Array<ReturnType<typeof deferred>> = [];
  const dispatcher = createPageTurnDispatcher({
    turn: (direction) => {
      calls.push(direction);
      const turn = deferred();
      turns.push(turn);
      return turn.promise;
    },
  });

  for (let press = 0; press < 6; press += 1) dispatcher.dispatch("next");
  assert.deepEqual(calls, ["next"]);

  for (let landed = 0; landed < 6; landed += 1) {
    turns[landed].resolve();
    await flushTurns();
  }
  assert.deepEqual(calls, ["next", "next", "next", "next", "next", "next"]);
});

test("a press during a turn asks that turn to finish; slow paging never does", async () => {
  const turns: Array<ReturnType<typeof deferred>> = [];
  let finishes = 0;
  const dispatcher = createPageTurnDispatcher({
    turn: () => {
      const turn = deferred();
      turns.push(turn);
      return turn.promise;
    },
    finish: () => {
      finishes += 1;
      turns.at(-1)?.resolve();
    },
  });

  dispatcher.dispatch("next");
  turns[0].resolve();
  await flushTurns();
  dispatcher.dispatch("next");
  turns[1].resolve();
  await flushTurns();
  assert.equal(finishes, 0);

  dispatcher.dispatch("next");
  dispatcher.dispatch("next");
  assert.equal(finishes, 1);
  await flushTurns();
  assert.equal(turns.length, 4);
});

test("presses in both directions each turn a page, in the order pressed", async () => {
  const calls: string[] = [];
  const turns: Array<ReturnType<typeof deferred>> = [];
  const dispatcher = createPageTurnDispatcher({
    turn: (direction) => {
      calls.push(direction);
      const turn = deferred();
      turns.push(turn);
      return turn.promise;
    },
  });

  dispatcher.dispatch("next");
  dispatcher.dispatch("next");
  dispatcher.dispatch("previous");
  for (let landed = 0; landed < 3; landed += 1) {
    turns[landed].resolve();
    await flushTurns();
  }
  assert.deepEqual(calls, ["next", "next", "previous"]);
});

test("a runaway input source queues at most MAX_PENDING_PAGE_TURNS behind the active turn", async () => {
  let calls = 0;
  const dispatcher = createPageTurnDispatcher({
    turn: async () => {
      calls += 1;
    },
  });
  for (let press = 0; press < MAX_PENDING_PAGE_TURNS + 10; press += 1) dispatcher.dispatch("next");
  for (let tick = 0; tick < MAX_PENDING_PAGE_TURNS + 12; tick += 1) await flushTurns();
  assert.equal(calls, MAX_PENDING_PAGE_TURNS + 1);
});

test("cancels a pending turn when its reader is replaced", async () => {
  const calls: string[] = [];
  const active = deferred();
  const dispatcher = createPageTurnDispatcher({
    turn: (direction) => {
      calls.push(direction);
      return active.promise;
    },
  });

  dispatcher.dispatch("next");
  dispatcher.dispatch("previous");
  dispatcher.cancelPending();
  active.resolve();
  await flushTurns();

  assert.deepEqual(calls, ["next"]);
});
