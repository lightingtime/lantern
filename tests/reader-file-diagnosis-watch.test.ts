import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["src/pages/reader/useReaderFileDiagnosis.ts"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [{ name: "watch-mocks", setup(builder) {
    builder.onResolve({ filter: /^react$|@tauri-apps\/api\/event|hooks\/useBooks|cellular-consent|randomUuid$/ }, ({ path }) => ({ path, namespace: "mock" }));
    builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents:
      path === "react"
        ? "export const useState = v => [v, x => globalThis.host.state(x)]; export const useEffect = (f, deps) => globalThis.host.register(f, deps);"
        : path.includes("api/event")
        ? "export const listen = (name, cb) => globalThis.host.listen(name, cb);"
        : path.includes("cellular-consent")
        ? "export const isCellularConsentError = () => false;"
        : path.includes("randomUuid")
        ? "export const createUuid = () => 'request';"
        : "export const isCellularConsentError = () => false; export const bookDownloadEventName = id => 'book-download-' + id; export const diagnoseBookFile = (...a) => globalThis.host.diagnose(...a); export const getBook = id => globalThis.host.getBook(id); export const retryDiagnoseBookFileAfterConsent = (...a) => globalThis.host.diagnose(...a);" }));
  } }],
});

async function scenario(keep: boolean, available = true) {
  let callback!: (event: { payload: unknown }) => void;
  let unlistens = 0;
  const calls: string[] = [];
  let error: unknown = { kind: "generic", detail: "failed" };
  let timer: (() => void) | undefined;
  let cleanup: (() => void) | undefined;
  let previous: unknown[] = [];
  let first = true;
  const host = {
    register(effect: () => (() => void) | undefined, deps: unknown[]) {
      if (!first) return;
      first = false;
      if (deps.every((value, index) => value === previous[index])) return;
      previous = deps;
      cleanup?.();
      cleanup = effect();
    },
    state: (value: { phase: string }) => calls.push(value.phase),
    diagnose: async () => ({ status: "cloud_drive", available: false, ...(keep && { keep_watching: true }) }),
    getBook: async () => {
      calls.push("refresh");
      return { id: "b", available, preparation_state: "ready" };
    },
    listen: async (_name: string, cb: typeof callback) => {
      callback = cb;
      return () => { unlistens++; };
    },
  };
  const mod = { exports: {} as any };
  runInNewContext(bundle.outputFiles[0].text, {
    module: mod, exports: mod.exports, host,
    setTimeout(fn: () => void, ms: number) { assert.equal(ms, 60_000); timer = fn; },
    clearTimeout() { timer = undefined; },
  });
  const setError = (update: (old: unknown) => unknown) => { error = update(error); };
  const deny = async () => "deny";
  const open = () => calls.push("open");
  const render = (id: string) => {
    first = true;
    mod.exports.useReaderFileDiagnosis(id, error, setError, deny, open);
  };
  render("b");
  await new Promise((resolve) => setImmediate(resolve));
  const emit = async (phase: string) => {
    callback({ payload: { phase, done: true } });
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { render, emit, calls, cleanup: () => cleanup?.(), timeout: () => timer?.(), unlistens: () => unlistens };
}

test("gate-off ready opens directly and diagnosis still unsubscribes on rerender", async () => {
  const s = await scenario(false);
  await s.emit("ready");
  s.render("b");
  assert.deepEqual(s.calls, ["ready", "open"]);
  assert.equal(s.unlistens(), 1);
});

test("watched diagnosis survives rerender and refreshes before reopening", async () => {
  const s = await scenario(true);
  s.render("b");
  assert.equal(s.unlistens(), 0);
  await s.emit("ready");
  assert.deepEqual(s.calls, ["ready", "refresh", "open"]);
  s.cleanup();
  assert.equal(s.unlistens(), 1);
});

test("unavailable refreshed book and lost terminal event both end the wait", async () => {
  const s = await scenario(true, false);
  await s.emit("ready");
  assert.deepEqual(s.calls, ["ready", "refresh", "failed"]);
  const lost = await scenario(true);
  lost.timeout();
  await lost.emit("ready");
  assert.deepEqual(lost.calls, ["failed"]);
  assert.equal(lost.unlistens(), 1);
});

test("unmount, book change, cancellation and failure suppress late ready", async () => {
  for (const action of ["unmount", "change", "cancelled", "failed"]) {
    const s = await scenario(true);
    if (action === "unmount") s.cleanup();
    else if (action === "change") s.render("");
    else await s.emit(action);
    await s.emit("ready");
    assert.equal(s.calls.includes("open"), false);
    assert.equal(s.unlistens(), 1);
  }
});
