import assert from "node:assert/strict";
import test from "node:test";
import { buildCardKindConfig, createDefaultCardDesignConfig, MODULE_DEFINITIONS } from "../src/components/learning-card/config.ts";
import {
  answersByModel,
  askCard,
  planCardRequests,
  SPLIT_ABOVE,
  type AskCardOptions,
  type CardTransport,
  wholeCard,
} from "../src/components/learning-card/requests.ts";
import type { LearningModuleId } from "../src/components/learning-card/types.ts";

const WORD_IDS = MODULE_DEFINITIONS.word.map(({ id }) => id);
const customIds = (count: number) => Array.from({ length: count }, (_, index) => `custom_${index + 1}` as LearningModuleId);
/** The shortest card that is split. */
const LONG_IDS = [...WORD_IDS, ...customIds(SPLIT_ABOVE + 1 - WORD_IDS.length)];

function configWith(ids: LearningModuleId[]) {
  const config = createDefaultCardDesignConfig();
  return { ...config, cards: { ...config.cards, word: buildCardKindConfig("word", ids) } };
}

interface Sent { requestId: string; ids: LearningModuleId[]; retry: boolean; partOfCard: boolean }
type Reply = (sent: Sent, stream: (text: string) => void) => unknown;

const provenance = { profileId: "p", model: "small" };
const written = (ids: LearningModuleId[]) => Object.fromEntries(ids.map((id) => [id, { summary: id }]));
const whole = (ids: LearningModuleId[]) => ({ version: 1, kind: "word", sourceText: "x", modules: written(ids), complete: true, provenance });
const routeFailed = (kind: string) => new Error(`AI_ROUTE_FAILED ${JSON.stringify({ kind, services: [] })}`);

/** A backend answering each request through `reply`, and what it was sent. */
function backend(reply: Reply) {
  const sent: Sent[] = [];
  const cancelled: string[] = [];
  const listeners = new Map<string, (chunk: { delta: string; done: boolean }) => void>();
  let next = 0;
  const transport: CardTransport = {
    createId: () => `r${next++}`,
    listen: async (event, onChunk) => {
      listeners.set(event, onChunk);
      return () => { listeners.delete(event); };
    },
    invoke: async (command, args) => {
      if (command === "ai_cancel") {
        cancelled.push(args.requestId as string);
        return undefined as never;
      }
      const config = JSON.parse(args.cardConfig as string);
      const request: Sent = {
        requestId: args.requestId as string,
        ids: config.cards.word.modules.filter((module: { enabled: boolean }) => module.enabled).map((module: { id: string }) => module.id),
        retry: args.retry as boolean,
        partOfCard: args.partOfCard as boolean,
      };
      sent.push(request);
      return await reply(request, (text) => listeners.get(`ai-learning-card-chunk-${request.requestId}`)?.({ delta: text, done: false })) as never;
    },
  };
  return { transport, sent, cancelled, listeners };
}

const asking = (ids: LearningModuleId[], extra: Partial<AskCardOptions> = {}): AskCardOptions => ({
  question: { text: "x", kind: "word", config: configWith(ids) },
  ids,
  signal: new AbortController().signal,
  ...extra,
});

test("only a card with more than thirteen modules is split, evenly and in order", () => {
  assert.deepEqual(planCardRequests([]), []);
  assert.deepEqual(planCardRequests(WORD_IDS.slice(0, SPLIT_ABOVE)), [WORD_IDS.slice(0, SPLIT_ABOVE)]);
  const two = planCardRequests(LONG_IDS);
  assert.deepEqual(two.map((group) => group.length), [7, 7]);
  assert.deepEqual([two[0][0], two[1][0], two[0][1]], LONG_IDS.slice(0, 3));
  // Every built-in and custom module on: still no more than three.
  assert.deepEqual(planCardRequests([...WORD_IDS, ...customIds(8)]).map((group) => group.length), [7, 7, 7]);
});

test("every card a level preset or the factory ships stays one request", async () => {
  const { cardDesignConfigForLevel } = await import("../src/components/learning-card/level-presets.ts");
  for (const config of [createDefaultCardDesignConfig(), ...(["A1", "B1", "B2", "C2"] as const).map(cardDesignConfigForLevel)]) {
    for (const card of Object.values(config.cards)) {
      assert.equal(planCardRequests(card.modules.filter((module) => module.enabled).map((module) => module.id)).length, 1);
    }
  }
});

test("a short card is asked for exactly as before", async () => {
  const ids = WORD_IDS.slice(0, 5);
  const { transport, sent, listeners } = backend(({ ids: asked }) => whole(asked));
  const outcome = await askCard(transport, asking(ids));
  assert.deepEqual(sent, [{ requestId: "r0", ids, retry: false, partOfCard: false }]);
  assert.equal(outcome.card.complete, true);
  assert.deepEqual(outcome.card.provenance, provenance);
  assert.equal(listeners.size, 0);
});

test("which of several places is meant goes with every request", async () => {
  const places: unknown[] = [];
  const { transport } = backend(({ ids }) => whole(ids));
  const invoke = transport.invoke;
  transport.invoke = async (command, args) => {
    places.push(args.occurrence);
    return invoke(command, args);
  };
  const { question } = asking(LONG_IDS);
  await askCard(transport, asking(LONG_IDS, { question: { ...question, occurrence: "the river ⟦bank⟧" } }));
  await askCard(transport, asking(WORD_IDS.slice(0, 5)));
  assert.deepEqual(places, ["the river ⟦bank⟧", "the river ⟦bank⟧", null]);
});

test("a long card's requests cover every module once and join into one card", async () => {
  const arrived: string[] = [];
  const { transport, sent } = backend(({ ids }) => whole(ids));
  const outcome = await askCard(transport, asking(LONG_IDS, { onModules: (modules) => arrived.push(...Object.keys(modules)) }));
  assert.deepEqual(sent.flatMap(({ ids }) => ids).sort(), [...LONG_IDS].sort());
  assert.ok(sent.every(({ partOfCard }) => partOfCard));
  assert.deepEqual(Object.keys(outcome.card.modules).sort(), [...LONG_IDS].sort());
  assert.deepEqual(arrived.sort(), [...LONG_IDS].sort());
  assert.deepEqual([outcome.missing, outcome.failure], [[], null]);
});

test("a request that fails in passing is sent once more, alone, after the others", async () => {
  let refused = false;
  let finishFirst = () => {};
  const { transport, sent } = backend(({ ids, requestId }) => {
    if (requestId === "r0") return new Promise((resolve) => { finishFirst = () => resolve(whole(ids)); });
    if (!refused) {
      refused = true;
      throw routeFailed("rate_limit");
    }
    return whole(ids);
  });
  const running = askCard(transport, asking(LONG_IDS));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sent.length, 2, "not while the first is still being written");
  finishFirst();
  const outcome = await running;
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { ...sent[1], requestId: "r2", retry: true });
  assert.equal(outcome.card.complete, true);
});

test("a part that keeps failing leaves the others and names what to ask for again", async () => {
  const { transport, sent } = backend(({ ids }, stream) => {
    if (ids[0] === WORD_IDS[0]) return whole(ids);
    stream(`{"modules":{"${ids[0]}":{"summary":"streamed"},"${ids[1]}":{"summ`);
    throw routeFailed("interrupted");
  });
  const outcome = await askCard(transport, asking(LONG_IDS));
  const second = planCardRequests(LONG_IDS)[1];
  // What had streamed in is kept and not paid for twice.
  assert.deepEqual(sent[2].ids, second.slice(1));
  assert.deepEqual(outcome.card.modules[second[0]], { heading: undefined, summary: "streamed", quote: undefined, meta: [], details: [], items: [] });
  assert.equal(outcome.card.complete, false);
  assert.ok(String(outcome.failure).includes("interrupted"));
  assert.ok(!outcome.missing.includes(WORD_IDS[0]));
});

test("a failure the reader has to fix is not sent again, nor is a card that failed whole", async () => {
  for (const kind of ["quota", "rate_limit"]) {
    const { transport, sent } = backend(({ ids }) => {
      if (kind === "quota" && ids[0] === WORD_IDS[0]) return whole(ids);
      throw routeFailed(kind);
    });
    const outcome = await askCard(transport, asking(LONG_IDS));
    assert.equal(sent.length, 2, kind);
    assert.ok(outcome.failure);
  }
});

test("a lost module is asked for once more, alone, and may turn out to be nothing", async () => {
  const lost = WORD_IDS[3];
  const { transport, sent } = backend(({ ids, requestId }) => requestId === "r0"
    ? { ...whole(ids.filter((id) => id !== lost)), complete: false, missing: [lost] }
    : { ...whole(ids), modules: {} });
  const outcome = await askCard(transport, asking(WORD_IDS.slice(0, 5)));
  assert.deepEqual(sent.map(({ ids, partOfCard }) => [ids, partOfCard]), [[WORD_IDS.slice(0, 5), false], [[lost], true]]);
  assert.equal(outcome.card.complete, true);
  assert.equal(Object.keys(outcome.card.modules).length, 4);
});

test("a module lost twice, or whose second request fails, is missing and never a whole card", async () => {
  const lost = WORD_IDS[3];
  for (const again of ["lost", "offline"]) {
    const { transport, sent } = backend(({ ids, requestId }) => {
      if (requestId !== "r0" && again === "offline") throw routeFailed("network");
      return { ...whole(ids.filter((id) => id !== lost)), complete: false, missing: [lost] };
    });
    const outcome = await askCard(transport, asking(WORD_IDS.slice(0, 5)));
    assert.deepEqual([outcome.missing, outcome.failure, sent.length], [[lost], null, 2], again);
    assert.equal(outcome.card.complete, false);
    assert.throws(() => wholeCard(outcome), /LEARNING_CARD_INCOMPLETE/);
  }
});

test("a card with nothing on it is a failure, not an empty whole card", async () => {
  const off = backend(({ ids }) => whole(ids));
  const none = await askCard(off.transport, asking([]));
  assert.equal(off.sent.length, 0);
  assert.throws(() => wholeCard(none), /LEARNING_CARD_ALL_MODULES_DISABLED/);
  const silent = backend(({ ids }) => ({ ...whole(ids), modules: {} }));
  const empty = await askCard(silent.transport, asking(LONG_IDS));
  assert.deepEqual([empty.card.complete, empty.missing.length], [false, LONG_IDS.length]);
  assert.throws(() => wholeCard(empty), /LEARNING_CARD_PROTOCOL_EMPTY/);
});

test("closing the card cancels every request and shows nothing more", async () => {
  const controller = new AbortController();
  let shown = 0;
  const { transport, sent, cancelled, listeners } = backend(({ ids }, stream) => new Promise((_resolve, reject) => {
    controller.signal.addEventListener("abort", () => {
      stream(`{"modules":{"${ids[0]}":{"summary":"late"}`);
      reject(routeFailed("cancelled"));
    });
  }));
  const running = askCard(transport, asking(LONG_IDS, { signal: controller.signal, onModules: () => { shown += 1; } }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await running;
  assert.deepEqual(cancelled.sort(), ["r0", "r1"]);
  assert.deepEqual([shown, sent.length, listeners.size], [0, 2, 0]);
});

test("a split card counts once in its model's record", () => {
  const by = { profileId: "p", model: "small" };
  assert.deepEqual(answersByModel([{ by, lost: true }, { by, lost: false }]), [{ by, lost: true }]);
});

test("a module the model wrote past is no longer waited for, until it is asked for again", async () => {
  const ids = WORD_IDS.slice(0, 4);
  const seen: LearningModuleId[][] = [];
  const { transport } = backend(({ ids: asked, requestId }, stream) => {
    if (requestId !== "r0") return whole(asked);
    // The second is left out on the way to the third; the fourth never comes.
    stream(`{"modules":{"${ids[0]}":{"summary":"a"},`);
    stream(`"${ids[2]}":{"summary":"c"}`);
    return { ...whole([ids[0], ids[2]]), complete: false, missing: [ids[3]] };
  });
  await askCard(transport, asking(ids, { onWaiting: (waiting) => seen.push(waiting) }));
  assert.deepEqual(seen, [ids, ids.slice(1), [ids[3]], [], [ids[3]], []]);
});

test("every part's text stays with its own part: one, two or three requests, and a retry of the lost ones", async () => {
  const all = [...WORD_IDS, ...customIds(8)];
  const own = (modules: Record<string, { summary?: string }>, ids: LearningModuleId[]) => {
    assert.deepEqual(Object.keys(modules).sort(), [...ids].sort());
    for (const id of ids) assert.equal(modules[id].summary, `text of ${id}`);
  };
  const says = (ids: LearningModuleId[]) => Object.fromEntries(ids.map((id) => [id, { summary: `text of ${id}` }]));
  for (const [count, requests] of [[5, 1], [13, 1], [14, 2], [21, 3]]) {
    const ids = all.slice(0, count);
    const lost = [ids[1], ids[count - 1]];
    for (const drop of [[], lost]) {
      let streamed: Record<string, { summary?: string }> = {};
      const { transport, sent } = backend(({ ids: asked }, stream) => {
        // Written in the opposite order to the one asked for, streamed and returned.
        const missing = sent.length <= requests ? asked.filter((id) => drop.includes(id)) : [];
        const modules = says(asked.filter((id) => !missing.includes(id)).reverse());
        stream(JSON.stringify({ modules }));
        return { ...whole(asked), modules, complete: missing.length === 0, missing };
      });
      const { card } = await askCard(transport, asking(ids, { onModules: (arrived) => { streamed = { ...streamed, ...arrived } as typeof streamed; } }));
      own(card.modules as typeof streamed, ids);
      own(streamed, ids);
      assert.equal(sent.length >= requests, true);
      if (drop.length) assert.deepEqual(sent.slice(requests).flatMap(({ ids: again }) => again).sort(), [...lost].sort());
    }
  }
});
