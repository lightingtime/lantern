import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

import { AUTO_CHECK_INTERVAL_MS, AUTO_CHECK_TICK_MS, isAutoCheckDue } from "../src/services/updateCheck.ts";

// 4.2.1 left open for days never offered 4.2.2: the automatic check only ran
// at launch. These drive the real provider with a fake clock.

const MOCKS: Record<string, string> = {
  react: `
    export const { useState, useRef, useEffect } = globalThis.react;
    export const useCallback = (fn) => fn;
    export const useMemo = (fn) => fn();
    export const createContext = () => ({ Provider: "Provider" });
    export const useContext = () => null;
  `,
  "react/jsx-runtime": `export const jsx = (type, props) => ({ type, props });`,
  "@tauri-apps/api/core": `export const invoke = (...args) => globalThis.backend(...args);`,
  "@tauri-apps/api/event": `export const listen = async () => () => {};`,
  "@tauri-apps/plugin-process": `export const relaunch = () => globalThis.backend("relaunch");`,
  "@tauri-apps/plugin-opener": `export const openUrl = async () => {};`,
  "../services/platform": `export const platform = { hasUpdater: true, hasInAppInstall: true };`,
  "./useSettings": `
    export const getSetting = (key) => globalThis.backend("get_setting", { key });
    export const saveSetting = async () => {};
  `,
};

const code = (
  await build({
    entryPoints: ["src/hooks/useUpdater.tsx"],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    plugins: [{
      name: "mocks",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ path }) =>
          path in MOCKS ? { path, namespace: "mock" } : undefined);
        builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: MOCKS[path] }));
      },
    }],
  })
).outputFiles[0].text;

const settle = () => new Promise<void>((yes) => setImmediate(yes));

interface Value {
  state: { kind: string; version?: string };
  check(manual: boolean): Promise<void>;
  download(): Promise<void>;
}

async function openApp({ active = true } = {}) {
  let now = 1_800_000_000_000;
  const settings: Record<string, string | null> = {};
  const calls: string[] = [];
  const app = {
    settings,
    calls,
    available: null as string | null,
    offline: false,
    downloadGate: Promise.resolve(),
    checks: () => calls.filter((c) => c === "update_check").length,
    value: null as unknown as Value,
  };
  let tick = () => {};
  let visibility = () => {};
  const cells: Array<{ current: unknown }> = [];
  const deps: unknown[][] = [];
  let cell = 0;
  let effect = 0;
  let pending: Array<() => void> = [];
  const react = {
    useState(initial: unknown) {
      const slot = (cells[cell++] ??= { current: initial });
      return [slot.current, (next: unknown) => {
        slot.current = typeof next === "function" ? (next as (v: unknown) => unknown)(slot.current) : next;
      }];
    },
    useRef: (initial: unknown) => (cells[cell++] ??= { current: initial }),
    // `useCallback` hands back new functions here, so only plain values decide.
    useEffect(fn: () => void, list: unknown[]) {
      const i = effect++;
      const key = list.filter((d) => typeof d !== "function");
      if (deps[i]?.every((d, n) => d === key[n])) return;
      deps[i] = key;
      pending.push(fn);
    },
  };
  const module = { exports: {} as { UpdaterProvider(p: object): { props: { value: Value } } } };
  runInNewContext(code, {
    module,
    exports: module.exports,
    react,
    console: { error() {} },
    Date: { now: () => now },
    window: { setInterval: (fn: () => void) => { tick = fn; }, setTimeout() {}, clearTimeout() {} },
    document: { addEventListener: (_: string, fn: () => void) => { visibility = fn; } },
    async backend(command: string, args?: { key: string }) {
      calls.push(command);
      if (command === "get_setting") return settings[args!.key] ?? null;
      if (command === "update_check") {
        if (app.offline) throw new Error("offline");
        return { available: app.available, notes: null, staged: false, downloadUrl: null };
      }
      if (command === "update_download") {
        await app.downloadGate;
        return app.available;
      }
    },
  });
  const render = async () => {
    await settle();
    cell = effect = 0;
    app.value = module.exports.UpdaterProvider({ active }).props.value;
    const run = pending;
    pending = [];
    for (const fn of run) fn();
    await settle();
  };
  await render();
  await render();
  return Object.assign(app, {
    render,
    async pass(ms: number, how: "tick" | "visible" = "tick") {
      now += ms;
      (how === "tick" ? tick : visibility)();
      await render();
    },
  });
}

test("an app left open checks again after a day and only offers the update", async () => {
  const app = await openApp();
  assert.equal(app.checks(), 1);
  app.available = "4.3.0";
  await app.pass(AUTO_CHECK_INTERVAL_MS - 1);
  assert.equal(app.checks(), 1);
  await app.pass(1);
  assert.equal(app.checks(), 2);
  assert.equal(app.value.state.kind, "available");
  assert.equal(app.value.state.version, "4.3.0");
  assert.ok(!app.calls.some((c) => /download|install|relaunch/.test(c)));
});

test("coming back after a long sleep checks without waiting for a tick", async () => {
  const app = await openApp();
  await app.pass(3 * AUTO_CHECK_INTERVAL_MS, "visible");
  assert.equal(app.checks(), 2);
});

test("the setting is read each time, so switching it off or on needs no restart", async () => {
  const app = await openApp();
  app.settings.auto_check_updates = "false";
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  assert.equal(app.checks(), 1);
  app.settings.auto_check_updates = "true";
  await app.pass(AUTO_CHECK_TICK_MS);
  assert.equal(app.checks(), 2);
});

test("a failed check stays silent and is retried at the next tick, not at once", async () => {
  const app = await openApp();
  app.offline = true;
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  assert.equal(app.checks(), 2);
  assert.equal(app.value.state.kind, "idle");
  app.offline = false;
  await app.pass(1000, "visible");
  assert.equal(app.checks(), 2);
  await app.pass(AUTO_CHECK_TICK_MS);
  assert.equal(app.checks(), 3);
});

test("a dismissed version stays quiet, the next one is offered", async () => {
  const app = await openApp();
  app.settings.dismissed_update_version = "4.2.2";
  app.available = "4.2.2";
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  assert.equal(app.value.state.kind, "idle");
  app.available = "4.3.0";
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  assert.equal(app.value.state.kind, "available");
});

test("a running download is left alone", async () => {
  const app = await openApp();
  app.available = "4.3.0";
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  let finish = () => {};
  app.downloadGate = new Promise((yes) => { finish = yes; });
  const download = app.value.download();
  await app.render();
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  assert.equal(app.checks(), 2);
  assert.equal(app.value.state.kind, "downloading");
  finish();
  await download;
});

test("the menu's check leaves a running download alone", async () => {
  const app = await openApp();
  app.available = "4.3.0";
  await app.pass(AUTO_CHECK_INTERVAL_MS);
  let finish = () => {};
  app.downloadGate = new Promise((yes) => { finish = yes; });
  const download = app.value.download();
  await app.render();
  await app.value.check(true);
  await app.render();
  assert.equal(app.checks(), 2);
  assert.equal(app.value.state.kind, "downloading");
  finish();
  await download;
  await app.render();
  assert.equal(app.value.state.kind, "ready");
});

test("a reader window never checks", async () => {
  const app = await openApp({ active: false });
  assert.equal(app.checks(), 0);
});

test("a clock set back does not postpone the next check", () => {
  assert.equal(isAutoCheckDue(1000, 1000 + AUTO_CHECK_INTERVAL_MS), false);
  assert.equal(isAutoCheckDue(1000, 1001 + AUTO_CHECK_INTERVAL_MS), true);
});
