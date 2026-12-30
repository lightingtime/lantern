import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { MIMO_CONSENT, parseSpeechSettings, type SpeechSettings } from "../src/components/speech/types.ts";
import { ContinuousReadAloudController } from "../src/components/continuous-read-aloud.ts";
import { planSources } from "../src/components/speech/routing.ts";
import type { createContinuousSpeechPlayer } from "../src/components/speech/continuous-player.ts";
import type { planSpeechPlayback } from "../src/hooks/useSpeech.ts";
import type { cancelSpeech, speak, playerState, subscribeToPlayer, playbackGeneration } from "../src/components/speech/player.ts";

const selected = { speech_source: "custom", tts_protocol: "mimo", tts_mimo_consent: MIMO_CONSENT };
const mimo = parseSpeechSettings(selected, true);
const openai = parseSpeechSettings({ speech_source: "custom" });

test("MiMo needs explicit selection and current consent, preserving legacy routes", () => {
  assert.equal(parseSpeechSettings(selected).mimo?.consent, false, "a library restore cannot grant consent");
  assert.equal(mimo.mimo?.voice, "mimo_default");
  for (const language of ["zh", "en"]) {
    for (const kind of ["word", "phrase", "passage"] as const) {
      assert.deepEqual(planSources(kind, mimo, language), ["custom", "system"]);
      for (const change of [{ tts_mimo_consent: "" }, { tts_mimo_consent: "old" },
        { tts_protocol: "other" }, { speech_source: "system" }]) {
        assert.deepEqual(planSources(kind, parseSpeechSettings({ ...selected, ...change }), language), ["system"]);
      }
    }
  }
  assert.deepEqual(planSources("word", mimo, "fr"), ["system"]);
  assert.deepEqual(planSources("phrase", openai, "zh"), ["system"]);
  assert.deepEqual(planSources("phrase", openai, "en"), ["custom", "system"]);
  assert.deepEqual(planSources("word", { ...mimo, source: "auto" }), ["dictionary", "edge", "system"]);
});

// Bundle the real planner, IPC adapter and both players. Only the host APIs and settings store are simulated.
const bundle = await build({
  stdin: {
    contents: `
      export { createContinuousSpeechPlayer } from "./src/components/speech/continuous-player";
      export { planSpeechPlayback } from "./src/hooks/useSpeech";
      export { speak, cancelSpeech, playerState, subscribeToPlayer, playbackGeneration } from "./src/components/speech/player";
    `,
    resolveDir: process.cwd(),
  },
  plugins: [{
    name: "settings",
    setup(b) {
      b.onResolve({ filter: /settings-store$/ }, () => ({ path: "store", external: true }));
    },
  }],
  bundle: true, packages: "external", platform: "node", format: "cjs", write: false,
});

function host(settings: SpeechSettings, failures: (string | Promise<string>)[] = [], media?: "reject" | "error" | "hold") {
  const protocols: string[] = [];
  const warnings: string[] = [];
  const voices: string[] = [];
  const clips: { onended: () => void }[] = [];
  const modules: Record<string, unknown> = {
    store: { speechSettings: () => settings },
    react: {},
    i18next: { t: (key: string | string[], args?: { reason: string }) => args?.reason ?? key[0] },
    "@tauri-apps/plugin-dialog": { message: async (reason: string) => { warnings.push(reason); } },
    "@tauri-apps/api/core": {
      async invoke(command: string, args: { protocol: string }) {
        assert.equal(command, "speech_custom_audio");
        protocols.push(args.protocol);
        const error = await failures.shift();
        if (error) throw error;
        return [73, 68, 51, 4];
      },
    },
  };
  const module = { exports: {} };
  runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports, require: (name: string) => modules[name],
    Blob, URL, setTimeout, clearTimeout,
    window: { speechSynthesis: {
      getVoices: () => [], cancel() {}, resume() {}, pause() {},
      speak(utterance: { lang: string; onend: () => void }) {
        voices.push(utterance.lang);
        if (media !== "hold") utterance.onend();
      },
    } },
    SpeechSynthesisUtterance: class {},
    Audio: class {
      onended = () => {};
      onerror = () => {};
      async play() {
        clips.push(this);
        if (media === "reject") throw new Error("decode failed");
        if (media === "error") this.onerror();
      }
      pause() {}
      removeAttribute() {}
      load() {}
    },
  });
  const api = module.exports as {
    planSpeechPlayback: typeof planSpeechPlayback; createContinuousSpeechPlayer: typeof createContinuousSpeechPlayer;
    speak: typeof speak; cancelSpeech: typeof cancelSpeech;
    playerState: typeof playerState; subscribeToPlayer: typeof subscribeToPlayer;
    playbackGeneration: typeof playbackGeneration;
  };
  return { ...api, protocols, warnings, voices, clips };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a selection sends only the intended protocol and never sends text without consent", async () => {
  const h = host(mimo);
  for (const text of ["Hello", "你好 world 你好你好"]) {
    const step = h.planSpeechPlayback(text, "word", mimo)[0];
    assert.equal((await step()).kind, "audio");
  }
  for (const settings of [parseSpeechSettings({ ...selected, tts_mimo_consent: "" }), openai]) {
    assert.equal((await h.planSpeechPlayback("中文", "word", settings)[0]()).kind, "voice");
  }
  assert.equal((await h.planSpeechPlayback("hello", "word", openai)[0]()).kind, "audio");
  assert.deepEqual(h.protocols, ["mimo", "mimo", "openai"]);
});

test("only MiMo defers the next chunk until playback ends, and stop prevents the next request", async () => {
  for (const settings of [mimo, openai]) {
    const h = host(settings);
    const steps = h.planSpeechPlayback("word ".repeat(500), "passage", settings);
    assert.equal(steps.length, 2);
    const done = h.speak("test", async () => steps, { detached: true });
    await tick();
    assert.deepEqual(h.protocols, settings === mimo ? ["mimo"] : ["openai", "openai"]);
    h.clips[0].onended();
    await tick();
    assert.equal(h.protocols.length, 2);
    h.clips[1].onended();
    await done;
    void h.speak("test", async () => steps, { detached: true });
    await tick();
    h.cancelSpeech();
    await tick();
    assert.equal(h.protocols.length, settings === mimo ? 3 : 4);
  }
});

test("continuous reading keeps OpenAI prefetch and never warms MiMo or uploads system speech", async () => {
  for (const settings of [mimo, openai, parseSpeechSettings({ speech_source: "system" })]) {
    const h = host(settings);
    const player = h.createContinuousSpeechPlayer("book");
    const sentence = { id: "1", text: "Read this." };
    player.prefetch?.(sentence, 1);
    await tick();
    assert.deepEqual(h.protocols, settings === openai ? ["openai"] : []);
    const done = player.play(sentence, 1);
    await tick();
    h.clips[0]?.onended();
    await done;
    assert.deepEqual(h.protocols, settings === openai ? ["openai"] : settings === mimo ? ["mimo"] : []);
    assert.equal(h.voices.length, settings.source === "system" ? 1 : 0);
  }
});

test("continuous MiMo warns once, suspends costly retries, and resets on stop", async () => {
  for (const reason of ["AUTH", "BALANCE", "ACCESS", "LIMIT", "BUSY"]) {
    const h = host(mimo, Array<string>(5).fill("SPEECH_MIMO_" + reason));
    const player = h.createContinuousSpeechPlayer("book");
    for (const id of ["1", "2", "3"]) await player.play({ id, text: "中文" }, 1);
    assert.deepEqual(h.voices, ["zh", "zh", "zh"]);
    assert.deepEqual(h.warnings, ["settings.speech.mimo.errors.SPEECH_MIMO_" + reason]);
    const expected = reason === "LIMIT" ? 2 : reason === "BUSY" ? 3 : 1;
    assert.equal(h.protocols.length, expected);
    player.stop();
    await player.play({ id: "4", text: "English" }, 1);
    assert.equal(h.protocols.length, expected + 1);
    assert.equal(h.warnings.length, 2);
  }
});

function controller(h: ReturnType<typeof host>) {
  const first = { id: "one", text: "你好" };
  const second = { id: "two", text: "Next sentence." };
  return new ContinuousReadAloudController({
    first: async () => first,
    next: async (s) => s.id === first.id ? second : null,
    previous: async () => first,
    reveal: async () => {},
  }, h.createContinuousSpeechPlayer("book"));
}

test("manual skips preserve suspension and warning until a new run", async () => {
  const h = host(mimo, ["SPEECH_MIMO_AUTH", "SPEECH_MIMO_AUTH"], "hold");
  const c = controller(h);
  void c.start();
  await tick();
  void c.skip("next");
  await tick();
  void c.skip("previous");
  await tick();
  assert.deepEqual(h.protocols, ["mimo"]);
  assert.deepEqual(h.voices, ["zh", "en", "zh"]);
  assert.equal(h.warnings.length, 1);
  c.stop();
  void c.start();
  await tick();
  assert.equal(h.protocols.length, 2);
  assert.equal(h.warnings.length, 2);
  c.stop();
});

test("MiMo playback rejection or media error speaks the same sentence locally and continues", async () => {
  for (const mode of ["reject", "error"] as const) {
    const h = host(mimo, [], mode);
    const c = controller(h);
    await c.start();
    assert.equal(c.snapshot().status, "finished");
    assert.deepEqual(h.protocols, ["mimo", "mimo"]);
    assert.deepEqual(h.voices, ["zh", "en"]);
    assert.deepEqual(h.warnings, ["settings.speech.mimo.errors.SPEECH_MIMO_INVALID"]);
  }
});

test("stopped, replaced and skipped requests never issue a late warning", async () => {
  for (const action of ["stop", "replace", "skip"]) {
    let release!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { release = resolve; });
    const h = host(mimo, [pending]);
    const c = controller(h);
    void c.start();
    await tick();
    assert.deepEqual(h.protocols, ["mimo"]);
    if (action === "stop") c.stop();
    if (action === "replace") void h.speak("replacement", async () => h.planSpeechPlayback("word", "word", mimo));
    if (action === "skip") void c.skip("next");
    await tick();
    release("SPEECH_MIMO_AUTH");
    await tick();
    assert.deepEqual(h.warnings, []);
    assert.deepEqual(h.voices, []);
    c.stop();
  }
});

for (const result of ["success", "failure"]) {
  test(`resuming a held voice then stopping discards a late MiMo word ${result}`, async () => {
    let release!: (value: string) => void;
    const pending = new Promise<string>((resolve) => { release = resolve; });
    const h = host(mimo, [pending], "hold");
    const c = new ContinuousReadAloudController({
      first: async () => ({ id: "one", text: "Bonjour.", language: "fr" }),
      next: async () => null,
      previous: async () => null,
      reveal: async () => {},
    }, h.createContinuousSpeechPlayer("book"));
    const unsubscribe = h.subscribeToPlayer((state) => {
      if (state.paused?.ownerId === "book") c.syncPlayerPaused();
      else if (state.ownerId === "book" && state.status === "playing") c.syncPlayerPlaying();
    });
    void c.start();
    await tick();
    assert.deepEqual(h.voices, ["fr"]);
    void h.speak("word", async () => h.planSpeechPlayback("word", "word", mimo));
    await tick();
    assert.deepEqual(h.protocols, ["mimo"]);
    assert.equal(c.snapshot().status, "paused");
    const word = h.playbackGeneration();
    c.resume();
    assert.equal(h.playerState().ownerId, "book");
    assert.equal(c.snapshot().status, "playing");
    const resumed = h.playbackGeneration();
    c.stop();
    release(result === "failure" ? "SPEECH_MIMO_AUTH" : "");
    await tick();
    assert.deepEqual(h.warnings, []);
    assert.deepEqual(h.clips, []);
    assert.deepEqual(h.voices, ["fr"]);
    assert.equal(h.playerState().status, "idle");
    assert.equal(c.snapshot().status, "idle");
    assert.ok(word < resumed && resumed < h.playbackGeneration());
    unsubscribe();
  });
}
