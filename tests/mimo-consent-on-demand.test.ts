import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as types from "../src/components/speech/types.ts";

// MiMo's consent and key state is read only when MiMo is selected or the speech
// settings page asks: opening a book with the defaults asks the backend nothing.

const code = transformSync(readFileSync("src/components/speech/settings-store.ts", "utf8"), {
  loader: "ts", format: "cjs",
}).code;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function createStore(settings: Record<string, string> = {}, load: Promise<void> = Promise.resolve()) {
  const backend = { granted: false, configured: false, reads: 0, fail: false };
  let broadcast = (_values: Record<string, string | null>) => {};
  const imports: Record<string, unknown> = {
    "./types": types,
    "../../hooks/useSettings": { getAllSettings: async () => { await load; return { ...settings }; } },
    "../../utils/write-queue": { enqueueByKey: (_key: string, run: () => Promise<void>) => run() },
    "../settings-events": {
      listenForSettingsChanged: async (listener: typeof broadcast) => { broadcast = listener; },
      notifySettingsChanged: async () => {},
      applySettingsChange: (current: object, values: object) => ({ ...current, ...values }),
    },
    "@tauri-apps/api/core": {
      async invoke(command: string, args: { consentVersion?: string }) {
        if (command !== "speech_custom_key_configured") return;
        backend.reads += 1;
        if (backend.fail) throw new Error("unreadable");
        return args.consentVersion ? backend.granted : backend.configured;
      },
    },
  };
  const module = { exports: {} as typeof import("../src/components/speech/settings-store.ts") };
  runInNewContext(code, { module, exports: module.exports, console, require: (name: string) => imports[name] });
  const store = module.exports;
  const state = () => [store.speechSettings().mimo?.consent ?? false, store.speechSettings().mimo?.configured ?? false];
  return { store, backend, state, broadcast: (values: Record<string, string | null>) => broadcast(values) };
}

test("with the default settings, loading and unrelated changes never ask about MiMo", async () => {
  const { store, backend, broadcast } = createStore();
  await store.ensureSpeechSettings();
  broadcast({ speech_accent: "uk" });
  broadcast({ tts_mimo_consent: null });
  await store.updateSpeechSettings({ speech_rate: "1.5" });
  await settle();
  assert.equal(backend.reads, 0);
  assert.equal(store.speechSettingsPending(), null);
});

test("MiMo already selected at startup is read while loading", async () => {
  const { store, backend, state } = createStore({ tts_protocol: "mimo" });
  Object.assign(backend, { granted: true, configured: true });
  await store.ensureSpeechSettings();
  assert.deepEqual(state(), [true, true]);
});

for (const from of ["this window", "another window"]) {
  test(`selecting MiMo in ${from} is waited for before playback plans`, async () => {
    const { store, backend, state, broadcast } = createStore();
    Object.assign(backend, { granted: true, configured: true });
    await store.ensureSpeechSettings();
    if (from === "this window") void store.updateSpeechSettings({ tts_protocol: "mimo" });
    else broadcast({ tts_protocol: "mimo" });
    assert.deepEqual(state(), [false, false], "no consent until the backend says so");
    const pending = store.speechSettingsPending();
    assert.ok(pending);
    await pending;
    assert.deepEqual(state(), [true, true]);
  });
}

test("the settings page reads MiMo's state unselected, and follows a revocation", async () => {
  const { store, backend, state, broadcast } = createStore();
  Object.assign(backend, { granted: true, configured: true });
  await store.ensureSpeechSettings();
  await store.ensureSpeechSettings({ mimoState: true });
  assert.deepEqual(state(), [true, true]);
  Object.assign(backend, { granted: false, configured: false });
  broadcast({ tts_mimo_consent: types.MIMO_CONSENT });
  await store.speechSettingsPending();
  assert.deepEqual(state(), [false, false]);
});

test("a state that cannot be read counts as no consent", async () => {
  const { store, backend, state, broadcast } = createStore({ tts_protocol: "mimo" });
  Object.assign(backend, { granted: true, configured: true });
  await store.ensureSpeechSettings();
  backend.fail = true;
  broadcast({ tts_mimo_consent: null });
  await store.speechSettingsPending();
  assert.deepEqual(state(), [false, false]);
});

test("a press while the window's settings are still loading waits for them", async () => {
  let release = () => {};
  const load = new Promise<void>((resolve) => { release = resolve; });
  const { store, backend } = createStore({ tts_protocol: "mimo" }, load);
  Object.assign(backend, { granted: true, configured: true });
  void store.ensureSpeechSettings();
  assert.equal(store.speechSettings().mimo?.consent ?? false, false, "defaults until the read lands");
  const pending = store.speechSettingsPending();
  assert.ok(pending, "playback must wait instead of using the default engine");
  let done = false;
  void pending.then(() => { done = true; });
  await settle();
  assert.equal(done, false);
  release();
  await pending;
  assert.equal(store.speechSettings().mimo?.consent, true);
  assert.equal(store.speechSettingsPending(), null);
});

test("settings that fail to load still release a waiting press", async () => {
  const { store } = createStore({}, Promise.reject(new Error("unreadable")));
  void store.ensureSpeechSettings();
  const pending = store.speechSettingsPending();
  assert.ok(pending);
  await pending;
  assert.equal(store.speechSettingsPending(), null);
});

test("revoking and then reselecting MiMo plans with the latest state", async () => {
  const { store, backend, state, broadcast } = createStore({ tts_protocol: "mimo" });
  Object.assign(backend, { granted: true, configured: true });
  await store.ensureSpeechSettings();
  assert.deepEqual(state(), [true, true]);
  Object.assign(backend, { granted: false, configured: false });
  broadcast({ tts_mimo_consent: null });
  void store.updateSpeechSettings({ tts_protocol: "system" });
  Object.assign(backend, { granted: true, configured: true });
  void store.updateSpeechSettings({ tts_protocol: "mimo" });
  await store.speechSettingsPending();
  assert.deepEqual(state(), [true, true], "the reread after reselecting wins");
  Object.assign(backend, { granted: false, configured: false });
  broadcast({ tts_mimo_consent: null });
  await store.speechSettingsPending();
  assert.deepEqual(state(), [false, false], "a revocation after reselecting still lands");
});
