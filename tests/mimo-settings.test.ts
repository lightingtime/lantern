import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { transformSync } from "esbuild";
import * as types from "../src/components/speech/types.ts";


const code = transformSync(readFileSync("src/components/settings/SpeechSettings.tsx", "utf8"), {
  loader: "tsx", jsx: "automatic", format: "cjs",
}).code;

// Exercise the actual controls without opening a window or connecting to either provider.
test("declining leaves OpenAI intact, accepting isolates the key, clearing it requires consent again", async () => {
  const raw: Record<string, string> = { speech_source: "custom", tts_base_url: "https://example.org", tts_model: "original" };
  const commands: string[] = [];
  const writes: Record<string, string>[] = [];
  const states: unknown[] = [];
  let granted = false;
  let failClear = true;
  let cursor = 0;
  let notify = (_value: types.SpeechSettings) => {};
  const store = {
    speechSettings: () => types.parseSpeechSettings(raw, granted, granted),
    async changeMimoCredential(value: string | null) {
      commands.push("set_speech_custom_key/mimo");
      if (value === "" && failClear) {
        failClear = false;
        throw new Error("failed to clear");
      }
      granted = value !== "";
      notify(store.speechSettings());
    },
    ensureSpeechSettings() {},
    subscribeToSpeechSettings(listener: typeof notify) { notify = listener; },
    speechSettingsLoad: () => "loaded" as const,
    subscribeToSpeechSettingsLoad: () => () => {},
    async updateSpeechSettings(values: Record<string, string>) {
      writes.push(values);
      Object.assign(raw, values);
      notify(store.speechSettings());
    },
  };
  const links: string[] = [];
  let language = "en";
  const controls: { type: string; props: Record<string, any> }[] = [];
  const jsx = (type: string, props: Record<string, any>) => {
    controls.push({ type, props });
    return props.children;
  };
  const imports: Record<string, unknown> = {
    react: {
      useState(initial: unknown) {
        const index = cursor++;
        if (index >= states.length) states.push(typeof initial === "function" ? initial() : initial);
        return [states[index], (next: unknown) => { states[index] = next; }];
      },
      useContext: () => ({ subPageRoute: { kind: "speechCustom" } }),
      useCallback: (fn: unknown) => fn,
      useMemo: (fn: () => unknown) => fn(),
      useEffect: (fn: () => void) => fn(),
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-i18next": { useTranslation: () => ({ t: (key: string) => key, i18n: { language } }) },
    "@tauri-apps/plugin-opener": { async openUrl(url: string) { links.push(url); } },
    "../speech/settings-store": store,
    "../speech/types": types,
    "../speech/system-voices": { accentAvailability: () => ({}), subscribeToVoices() {} },
    "../../hooks/useKeyCommit": { useKeyCommit: () => ({}) },

    "../../utils/modelCheck": { speechModelNotice: () => null },
    "@tauri-apps/api/core": {
      async invoke(command: string, args?: { protocol?: string }) {
        if (command === "speech_voice_options") return { options: [] };
        if (command === "speech_custom_key_configured") return args?.protocol === "mimo";
        if (command !== "speech_cache_stats") commands.push(command + "/" + args?.protocol);
      },
    },
  };
  const module = { exports: {} as { default: (props: unknown) => void } };
  runInNewContext(code, { module, exports: module.exports, require: (name: string) => imports[name] ?? name });
  const render = () => {
    controls.length = cursor = 0;
    module.exports.default({ showSavedToast() {} });
  };
  function control(type: string, label?: string) {
    const found = controls.find((c) => c.type === "../ui/" + type && (!label || c.props.children === label));
    assert.ok(found, label ?? type);
    return found.props;
  }
  render();
  control("Segmented").onChange("mimo");
  render();
  assert.equal(control("Dialog").open, true);
  for (language of ["zh", "en"]) {
    render();
    links.length = 0;
    for (const label of ["privacy", "overseas", "pricing"]) control("Button", "settings.speech.mimo." + label).onClick();
    assert.deepEqual(links, [
      "https://privacy.mi.com/XiaomiMiMoPlatform/zh_CN/",
      "https://privacy.mi.com/XiaomiMiMoPlatformos/" + (language === "zh" ? "zh_CN/" : "en_GB/"),
      "https://mimo.mi.com/docs/" + (language === "zh" ? "zh-CN" : "en-US") + "/price/pay-as-you-go.md",
    ]);
    assert.ok(controls.some(({ props }) => props.children === "settings.speech.mimo.consent"));
  }
  control("Button", "settings.speech.mimo.decline").onClick();
  render();
  assert.equal(control("Dialog").open, false);
  assert.deepEqual(writes, []);
  control("Segmented").onChange("mimo");
  render();
  control("Button", "settings.speech.mimo.agree").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  assert.equal(granted, true);
  assert.equal(raw.tts_mimo_consent, undefined);
  assert.equal(raw.tts_protocol, "mimo");
  control("Input").onChange({ target: { value: "fixture" } });
  render();
  control("Button", "common.save").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  control("Button", "settings.speech.custom.apiKeyClear").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  assert.equal(granted, true, "a failed deletion stays retryable");
  control("Button", "settings.speech.custom.apiKeyClear").onClick();
  await new Promise<void>((resolve) => setImmediate(resolve));
  render();
  assert.equal(granted, false);
  assert.equal(raw.tts_mimo_consent, undefined);
  assert.equal(raw.tts_base_url, "https://example.org");
  assert.equal(raw.tts_model, "original");
  assert.ok(!JSON.stringify(writes).includes("fixture"));
  assert.deepEqual(commands, Array(4).fill("set_speech_custom_key/mimo"));
  control("Button", "settings.speech.mimo.enable").onClick();
  render();
  assert.equal(control("Dialog").open, true);
});

test("both MiMo disclosures cover third-party terms, transmission, copyright, billing and risk", () => {
  const disclosures = {
    zh: ["小米 MiMo 是第三方服务", "条款可能不允许", "第三方软件", "正文", "发给小米", "逐句发送", "版权要求和费用以小米", "重播可能再次计费", "风险由你自行承担"],
    en: ["Xiaomi MiMo is a third-party service", "terms may prohibit", "third-party software", "book text", "to Xiaomi", "one sentence at a time", "copyright requirements and charges", "Replaying may incur another charge", "at your own risk"],
  };
  for (const [lang, phrases] of Object.entries(disclosures)) {
    const text = JSON.parse(readFileSync(`src/i18n/${lang}.json`, "utf8"))["settings.speech.mimo.consent"];
    for (const phrase of phrases) assert.ok(text.includes(phrase), phrase);
  }
});

test("restores and broadcasts cannot grant consent, and both windows reread it after failed and successful clears", async () => {
  const storeCode = transformSync(readFileSync("src/components/speech/settings-store.ts", "utf8"), {
    loader: "ts", format: "cjs",
  }).code;
  let granted = false;
  let configured = false;
  let failClear = true;
  const listeners: ((values: Record<string, string | null>) => void)[] = [];
  const imports: Record<string, unknown> = {
    "./types": types,
    "../../hooks/useSettings": {
      getAllSettings: async () => ({ tts_protocol: "mimo", speech_source: "custom", tts_mimo_consent: types.MIMO_CONSENT }),
    },
    "../../utils/write-queue": {},
    "../settings-events": {
      listenForSettingsChanged: async (listener: typeof listeners[number]) => { listeners.push(listener); },
      notifySettingsChanged: async (values: Record<string, string | null>) => listeners.forEach((fn) => fn(values)),
    },
    "@tauri-apps/api/core": {
      async invoke(command: string, args: { protocol: string; value: string | null; consentVersion?: string }) {
        assert.equal(args.protocol, "mimo");
        if (command === "speech_custom_key_configured") return args.consentVersion ? granted : configured;
        assert.equal(command, "set_speech_custom_key");
        if (args.value === null) granted = args.consentVersion === types.MIMO_CONSENT;
        else if (args.value === "") {
          if (failClear) throw new Error("write failed");
          granted = configured = false;
        } else {
          if (!granted) throw new Error("needs consent");
          configured = true;
        }
      },
    },
  };
  const createStore = () => {
    const module = { exports: {} as typeof import("../src/components/speech/settings-store.ts") };
    runInNewContext(storeCode, { module, exports: module.exports, require: (name: string) => imports[name] });
    return module.exports;
  };
  const a = createStore();
  const b = createStore();
  await Promise.all([a.ensureSpeechSettings(), b.ensureSpeechSettings()]);
  const states = () => [a, b].map((s) => [s.speechSettings().mimo?.consent, s.speechSettings().mimo?.configured]);
  listeners.forEach((fn) => fn({ tts_mimo_consent: types.MIMO_CONSENT }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(states(), [[false, false], [false, false]]);
  await a.changeMimoCredential(null);
  await a.changeMimoCredential("fixture");
  await assert.rejects(a.changeMimoCredential(""), /write failed/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(states(), [[true, true], [true, true]]);
  failClear = false;
  await a.changeMimoCredential("");
  await assert.rejects(b.changeMimoCredential("replacement"), /needs consent/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(states(), [[false, false], [false, false]]);
});
