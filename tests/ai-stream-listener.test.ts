import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInThisContext } from "node:vm";
import { transformSync } from "esbuild";
import { attachListenerUnlessCancelled } from "../src/services/aiStreamListener.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a listener that resolves after switching from A to B is removed without invoking A", async () => {
  const pendingA = deferred<() => void>();
  const pendingB = deferred<() => void>();
  const events: string[] = [];
  const requests: string[] = [];
  let cancelledA = false;
  let cancelledB = false;
  let currentUnlisten: (() => void) | null = null;

  const runA = async () => {
    const ready = await attachListenerUnlessCancelled(
      pendingA.promise,
      () => cancelledA,
      (unlisten) => { currentUnlisten = unlisten; events.push("A attached"); },
    );
    if (ready) requests.push("A");
  };
  const runB = async () => {
    const ready = await attachListenerUnlessCancelled(
      pendingB.promise,
      () => cancelledB,
      (unlisten) => { currentUnlisten = unlisten; events.push("B attached"); },
    );
    if (ready) requests.push("B");
  };

  const a = runA();
  cancelledA = true;
  const b = runB();
  pendingB.resolve(() => { events.push("B unlistened"); });
  await b;
  const bUnlisten = currentUnlisten;
  pendingA.resolve(() => { events.push("A unlistened"); });
  await a;

  assert.deepEqual(events, ["B attached", "A unlistened"]);
  assert.deepEqual(requests, ["B"]);
  assert.equal(currentUnlisten, bUnlisten);
});

test("cleanup in the microtask after listener attachment prevents a stale invoke", async () => {
  for (const [component, hook, command] of [
    ["Translation", "useStreamingTranslation", "ai_translate_passage"],
    ["Explain", "useExplainStream", "ai_explain"],
    ["Explain", "useExplainStream", "ai_custom_action"],
  ]) {
    // Execute the production hook with a synchronous effect host and deferred IPC.
    const source = readFileSync(new URL(`../src/components/${component}Popover.tsx`, import.meta.url), "utf8");
    const start = source.indexOf(`function ${hook}(`);
    const { code } = transformSync(source.slice(start, source.indexOf("\n}", start) + 2), { loader: "ts" });
    const pending = deferred<() => void>();
    const events: string[] = [];
    let cleanup!: () => void;
    const mocks = {
      attachListenerUnlessCancelled,
      useRef: (current: unknown) => ({ current }),
      useState: (initial: unknown) => [initial, () => {}],
      useRouteSwitch: () => null,
      useEffect: (effect: () => () => void) => { cleanup = effect(); },
      createUuid: () => "A",
      listen: () => pending.promise,
      invoke: async (name: string) => { events.push(name); return null; },
    };
    const run = runInThisContext(`(({${Object.keys(mocks).join(",")}}) => { ${code}; return ${hook}; })`)(mocks);
    run("A", undefined, undefined, undefined, undefined, "book", undefined, undefined,
      command === "ai_custom_action" ? { name: "test", prompt: "test" } : undefined);
    await Promise.resolve(); // Let the explanation cache miss finish first.
    pending.resolve(() => events.push("unlisten"));
    queueMicrotask(cleanup);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(events.slice(-2), ["ai_cancel", "unlisten"], command);
    assert.ok(!events.includes(command), command);
  }
});
