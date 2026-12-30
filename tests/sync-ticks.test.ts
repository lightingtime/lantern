import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

// Opening a book reads its stored position once. The peer-progress check reads
// it again only when a sync tick may have landed since (#712 put opening two
// commands over its budget by always reading again).

async function load() {
  const result = await build({
    entryPoints: ["src/services/sync-ticks.ts"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    plugins: [{
      name: "event-mock",
      setup(b) {
        b.onResolve({ filter: /^@tauri-apps\/api\/event$/ }, ({ path }) => ({ path, namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents: `module.exports = { listen: (name, cb) => { globalThis.__listeners.push([name, cb]); return globalThis.__registered; } };`,
        }));
      },
    }],
  });
  let release!: () => void;
  const registered = new Promise<() => void>((res) => { release = () => res(() => {}); });
  const listeners: [string, () => void][] = [];
  const mod = { exports: {} as {
    installSyncTicks: () => void;
    syncTickMark: () => { count: number; listening: boolean };
    syncTickedSince: (m: { count: number; listening: boolean }) => boolean;
  } };
  runInNewContext(result.outputFiles[0].text, {
    module: mod, exports: mod.exports, globalThis: { __listeners: listeners, __registered: registered },
  });
  return { ...mod.exports, listeners, release };
}

const flush = () => new Promise<void>((res) => setImmediate(res));

test("before the listener is registered every mark counts as ticked", async () => {
  const t = await load();
  t.installSyncTicks();
  assert.equal(t.syncTickedSince(t.syncTickMark()), true);
});

test("once listening, only a sync-applied tick after the mark counts", async () => {
  const t = await load();
  t.installSyncTicks();
  t.release();
  await flush();
  const mark = t.syncTickMark();
  assert.equal(t.syncTickedSince(mark), false);
  assert.deepEqual(t.listeners.map(([name]) => name), ["sync-applied"]);
  t.listeners[0][1]();
  assert.equal(t.syncTickedSince(mark), true);
  assert.equal(t.syncTickedSince(t.syncTickMark()), false);
});

test("installing twice registers one listener", async () => {
  const t = await load();
  t.installSyncTicks();
  t.release();
  await flush();
  t.installSyncTicks();
  assert.equal(t.listeners.length, 1);
});
