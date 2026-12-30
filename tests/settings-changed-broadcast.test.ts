import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import ts from "typescript";

const settle = () => new Promise<void>((yes) => setImmediate(yes));

interface EmittedEvent {
  event: string;
  payload: unknown;
}

interface TauriBus {
  writes: Array<{ command: string; args: Record<string, unknown> }>;
  emitted: EmittedEvent[];
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  emit: (event: string, payload?: unknown) => Promise<void>;
  listen: (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>;
}

function clonePlain<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

function createTauriBus(
  onInvoke?: (command: string, args: Record<string, unknown>) => unknown,
): TauriBus {
  const writes: Array<{ command: string; args: Record<string, unknown> }> = [];
  const emitted: EmittedEvent[] = [];
  const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

  return {
    writes,
    emitted,
    async invoke(command: string, args: Record<string, unknown> = {}) {
      const plainArgs = clonePlain(args);
      if (command === "set_setting" || command === "set_settings_bulk") {
        writes.push({ command, args: plainArgs });
      }
      if (onInvoke) return await onInvoke(command, plainArgs);
      if (command === "get_all_settings") return {};
      return null;
    },
    async emit(event: string, payload?: unknown) {
      const plainPayload = clonePlain(payload);
      emitted.push({ event, payload: plainPayload });
      const handlers = listeners.get(event);
      if (handlers) {
        for (const handler of [...handlers]) handler({ payload: plainPayload });
      }
    },
    async listen(event: string, handler: (event: { payload: unknown }) => void) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
  };
}

async function bundle(entry: string, mocks: Record<string, string>) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    jsx: "automatic",
    define: { "import.meta.env.DEV": "false" },
    plugins: [
      {
        name: "mocks",
        setup(builder) {
          const patterns = Object.keys(mocks);
          const filter = new RegExp(patterns.join("|"));
          builder.onResolve({ filter }, ({ path }) => ({ path, namespace: "mock" }));
          builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => {
            const key = patterns.find((pattern) => new RegExp(pattern).test(path))!;
            return { contents: mocks[key] };
          });
        },
      },
    ],
  });
  return result.outputFiles[0].text;
}

function createReactMock() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const effects: Array<() => void> = [];
  let stateIndex = 0;
  let refIndex = 0;

  return {
    states,
    refs,
    effects,
    beginRender() {
      stateIndex = 0;
      refIndex = 0;
    },
    flushEffects() {
      const pending = effects.splice(0, effects.length);
      for (const fn of pending) fn();
    },
    useState<T>(initial: T | (() => T)) {
      const index = stateIndex++;
      if (index >= states.length) {
        states.push(typeof initial === "function" ? (initial as () => T)() : initial);
      }
      const setState = (value: T | ((prev: T) => T)) => {
        states[index] = typeof value === "function"
          ? (value as (prev: T) => T)(states[index] as T)
          : value;
      };
      return [states[index], setState];
    },
    useRef<T>(initial: T) {
      const index = refIndex++;
      if (index >= refs.length) refs.push({ current: initial });
      return refs[index];
    },
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useEffect(fn: () => void) {
      effects.push(fn);
    },
    createContext: <T>(value: T) => ({ Provider: "ContextProvider", _default: value }),
    useContext: <T>(ctx: { _default: T }) => ctx._default,
  };
}

const JSX_RUNTIME_MOCK = `
  export const Fragment = "Fragment";
  export const jsx = (type, props) => ({ type, props });
  export const jsxs = (type, props) => ({ type, props });
`;

const REACT_MOCK_SOURCE = `
  export const useState = (...args) => globalThis.react.useState(...args);
  export const useRef = (...args) => globalThis.react.useRef(...args);
  export const useCallback = (...args) => globalThis.react.useCallback(...args);
  export const useMemo = (...args) => globalThis.react.useMemo(...args);
  export const useEffect = (...args) => globalThis.react.useEffect(...args);
  export const createContext = (...args) => globalThis.react.createContext(...args);
  export const useContext = (...args) => globalThis.react.useContext(...args);
`;

const TAURI_CORE_MOCK = `
  export const invoke = (...args) => globalThis.bus.invoke(...args);
`;

const TAURI_EVENT_MOCK = `
  export const emit = (...args) => globalThis.bus.emit(...args);
  export const listen = (...args) => globalThis.bus.listen(...args);
`;

const settingsBundle = await bundle("src/hooks/useSettings.ts", {
  "^react$": REACT_MOCK_SOURCE,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
});

async function mountSettingsSubscriber(bus: TauriBus) {
  const react = createReactMock();
  const module = {
    exports: {} as {
      useSettings(): { settings: Record<string, string> };
      getAllSettings(): Promise<Record<string, string>>;
      saveSetting(key: string, value: string): Promise<void>;
    },
  };
  runInNewContext(settingsBundle, {
    module,
    exports: module.exports,
    console,
    bus,
    react,
  });
  react.beginRender();
  module.exports.useSettings();
  react.flushEffects();
  await settle();
  return {
    api: module.exports,
    currentSettings: () => react.states[0] as Record<string, string>,
  };
}

function sourceAction(file: string, name: string, globals: Record<string, unknown>) {
  const source = readFileSync(file, "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let expression = "";
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === name) {
      expression = node.initializer!.getText(tree);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(expression, `could not find ${name} in ${file}`);
  return runInNewContext(
    ts.transpile(`const action = ${expression};\naction;`, {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    }),
    globals,
  );
}

test("saveSetting writes, drops in-flight shared reads, broadcasts, and skips broadcast on failure", async () => {
  let failWrite = false;
  let allReads = 0;
  const resolvers: Array<(value: Record<string, string>) => void> = [];
  const bus = createTauriBus((command) => {
    if (command === "get_all_settings") {
      allReads += 1;
      if (allReads === 1) return { theme: "light" };
      return new Promise<Record<string, string>>((resolve) => {
        resolvers.push(resolve);
      });
    }
    if (command === "set_setting" && failWrite) {
      throw new Error("disk full");
    }
    return null;
  });

  const subscriber = await mountSettingsSubscriber(bus);
  assert.equal(subscriber.currentSettings().theme, "light");

  // Start a read in flight; saveSetting must drop it so later readers do not join it.
  const inflight = subscriber.api.getAllSettings();
  await subscriber.api.saveSetting("theme", "dark");
  assert.deepEqual(bus.writes, [{ command: "set_setting", args: { key: "theme", value: "dark" } }]);
  assert.deepEqual(bus.emitted, [{ event: "settings-changed", payload: { values: { theme: "dark" } } }]);
  assert.equal(subscriber.currentSettings().theme, "dark");

  const fresh = subscriber.api.getAllSettings();
  assert.equal(allReads, 3, "saveSetting drops any in-flight getAllSettings read");
  for (const resolve of resolvers) resolve({ theme: "dark" });
  await Promise.all([inflight, fresh]);

  // Failed writes must not broadcast.
  failWrite = true;
  await assert.rejects(subscriber.api.saveSetting("theme", "light"), /disk full/);
  assert.equal(bus.emitted.length, 1);
  assert.equal(subscriber.currentSettings().theme, "dark");
});

test("1) CommandPalette theme toggle broadcasts settings-changed and updates subscribers", async () => {
  const source = readFileSync("src/components/command-palette/CommandPalette.tsx", "utf8");
  assert.match(source, /import\s*\{[^}]*\bsaveSetting\b[^}]*\}\s*from\s*["']\.\.\/\.\.\/hooks\/useSettings["']/);

  const bus = createTauriBus((cmd) => (cmd === "get_all_settings" ? { theme: "light" } : null));
  const subscriber = await mountSettingsSubscriber(bus);
  const stored = new Map<string, string>();
  const applied: string[] = [];

  const runCommand = sourceAction(
    "src/components/command-palette/CommandPalette.tsx",
    "runCommand",
    {
      useCallback: <T>(fn: T) => fn,
      requestLibraryAction: () => {},
      openSettings: () => {},
      saveSetting: subscriber.api.saveSetting,
      localStorage: { setItem: (k: string, v: string) => stored.set(k, v) },
      applyThemePreference: (theme: string) => applied.push(theme),
    },
  );

  runCommand({ kind: "theme", to: "dark" });
  await settle();

  assert.deepEqual(bus.writes, [{ command: "set_setting", args: { key: "theme", value: "dark" } }]);
  assert.deepEqual(bus.emitted, [{ event: "settings-changed", payload: { values: { theme: "dark" } } }]);
  assert.equal(subscriber.currentSettings().theme, "dark");
  assert.equal(stored.get("lantern-theme"), "dark");
  assert.deepEqual(applied, ["dark"]);
});

const readingStatsContentBundle = await bundle("src/components/ReadingStatsContent.tsx", {
  "^react$": REACT_MOCK_SOURCE,
  "^react/jsx-runtime$": JSX_RUNTIME_MOCK,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
  "^react-i18next$": `export const useTranslation = () => ({ t: (k) => k, i18n: { language: "zh" } });`,
  "\\.\\./pages/ReadingStats$": `export default function ReadingStats() { return null; }`,
  "\\.\\./pages/reading-stats/tauri-adapter$": `export const createTauriReadingStatsAdapter = () => ({});`,
  "\\.\\./pages/reading-stats/level-observation$": `
    export const levelObservationBodyKey = () => "";
    export const levelObservationEffectKey = () => null;
    export const levelObservationRuleKeys = () => [];
  `,
  "\\.\\./i18n/emphasis$": `export const markEmphasis = (v) => String(v);`,
  "\\./settings-open$": `export const openSettings = () => {};`,
  "\\./settings/auto-analysis$": `
    export const compactTokens = (v) => String(v);
    export const needsUnit = () => false;
    export const tokenScaleFor = () => "plain";
  `,
});

test("2) ReadingStatsContent AI disclosure acknowledgement broadcasts settings-changed and updates subscribers", async () => {
  const bus = createTauriBus((cmd) => (cmd === "get_all_settings" ? {} : null));
  const subscriber = await mountSettingsSubscriber(bus);
  const react = createReactMock();
  const module = { exports: {} as { default: () => { props: { children: { props: { onAcknowledgeAiReviewDisclosure: () => Promise<void> } } } } } };

  runInNewContext(readingStatsContentBundle, {
    module,
    exports: module.exports,
    console,
    bus,
    react,
  });

  react.beginRender();
  const tree = module.exports.default();
  await tree.props.children.props.onAcknowledgeAiReviewDisclosure();

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "reading_stats_ai_disclosure_acknowledged", value: "true" } },
  ]);
  assert.deepEqual(bus.emitted, [
    { event: "settings-changed", payload: { values: { reading_stats_ai_disclosure_acknowledged: "true" } } },
  ]);
  assert.equal(subscriber.currentSettings().reading_stats_ai_disclosure_acknowledged, "true");
});

const cellularConsentBundle = await bundle("src/hooks/useCellularDownloadConsent.tsx", {
  "^react$": REACT_MOCK_SOURCE,
  "^react/jsx-runtime$": JSX_RUNTIME_MOCK,
  "^react-i18next$": `export const useTranslation = () => ({ t: (k) => k });`,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
  "\\.\\./components/settings/ConfirmDialog$": `export default function ConfirmDialog() { return null; }`,
  "\\./useBooks$": `export const CELLULAR_CONSENT_SETTING_KEY = "icloud_download_on_cellular";`,
});

test("3) useCellularDownloadConsent broadcasts settings-changed on success and stays silent on failure", async () => {
  let failWrite = false;
  const bus = createTauriBus((cmd) => {
    if (cmd === "get_all_settings") return { icloud_download_on_cellular: "ask" };
    if (cmd === "set_setting" && failWrite) throw new Error("locked");
    return null;
  });
  const subscriber = await mountSettingsSubscriber(bus);
  const react = createReactMock();
  const module = {
    exports: {} as {
      useCellularDownloadConsent(): {
        dialog: { props: { onPrimary: () => void; onSecondary: () => void } } | null;
        requestConsent(): Promise<"allow" | "deny">;
      };
    },
  };
  runInNewContext(cellularConsentBundle, {
    module,
    exports: module.exports,
    console: { ...console, error: () => {} },
    bus,
    react,
  });

  react.beginRender();
  const first = module.exports.useCellularDownloadConsent();
  const decision = first.requestConsent();
  react.beginRender();
  const opened = module.exports.useCellularDownloadConsent();
  assert.ok(opened.dialog);
  opened.dialog.props.onPrimary();
  assert.equal(await decision, "allow");

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "icloud_download_on_cellular", value: "allow" } },
  ]);
  assert.deepEqual(bus.emitted, [
    { event: "settings-changed", payload: { values: { icloud_download_on_cellular: "allow" } } },
  ]);
  assert.equal(subscriber.currentSettings().icloud_download_on_cellular, "allow");

  // Failed write resolves "deny" and emits no broadcast.
  failWrite = true;
  const retry = opened.requestConsent();
  react.beginRender();
  const reopened = module.exports.useCellularDownloadConsent();
  reopened.dialog!.props.onPrimary();
  assert.equal(await retry, "deny");
  assert.equal(bus.emitted.length, 1);
  assert.equal(subscriber.currentSettings().icloud_download_on_cellular, "allow");
});

const updaterBundle = await bundle("src/hooks/useUpdater.tsx", {
  "^react$": REACT_MOCK_SOURCE,
  "^react/jsx-runtime$": JSX_RUNTIME_MOCK,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
  "^@tauri-apps/plugin-process$": `export const relaunch = async () => {};`,
  "^@tauri-apps/plugin-opener$": `export const openUrl = async () => {};`,
  "\\.\\./services/platform$": `export const platform = { hasUpdater: true };`,
});

test("4) useUpdater dismiss broadcasts settings-changed and updates subscribers", async () => {
  const bus = createTauriBus((cmd) => {
    if (cmd === "get_all_settings") return { auto_check_updates: "false" };
    if (cmd === "update_check") return { available: "4.2.0", notes: null, staged: false, downloadUrl: null };
    return null;
  });
  const subscriber = await mountSettingsSubscriber(bus);
  const react = createReactMock();
  const module = {
    exports: {} as {
      UpdaterProvider(props: { active?: boolean; children?: unknown }): {
        props: { value: { check(manual: boolean): Promise<void>; dismiss(): void } };
      };
    },
  };
  runInNewContext(updaterBundle, {
    module,
    exports: module.exports,
    console,
    bus,
    react,
    window: { setInterval() {} },
    document: { addEventListener() {} },
    setTimeout,
    clearTimeout,
  });

  react.beginRender();
  const provider = module.exports.UpdaterProvider({ active: true, children: null });
  react.flushEffects();
  await provider.props.value.check(true);
  // Re-render and flush effects so stateRef syncs with the "available" state.
  react.beginRender();
  const updated = module.exports.UpdaterProvider({ active: true, children: null });
  react.flushEffects();
  updated.props.value.dismiss();
  await settle();

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "dismissed_update_version", value: "4.2.0" } },
  ]);
  assert.deepEqual(bus.emitted, [
    { event: "settings-changed", payload: { values: { dismissed_update_version: "4.2.0" } } },
  ]);
  assert.equal(subscriber.currentSettings().dismissed_update_version, "4.2.0");
});

const i18nBundle = await bundle("src/i18n/index.ts", {
  "^react$": REACT_MOCK_SOURCE,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
  "^i18next$": `
    const stub = {
      language: "en",
      use() { return stub; },
      init() { return Promise.resolve(); },
      async changeLanguage(lng) { stub.language = lng; },
    };
    export default stub;
  `,
  "^react-i18next$": `export const initReactI18next = {};`,
  "\\./zh\\.json$": `export default {};`,
  "\\./en\\.json$": `export default {};`,
  "\\.\\./components/settings/settings-paths$": `export const withSettingsPaths = (table) => table;`,
});

test("5) reconcileLanguage first-launch persistence broadcasts settings-changed and updates subscribers", async () => {
  const bus = createTauriBus((cmd) => (cmd === "get_all_settings" ? {} : null));
  const subscriber = await mountSettingsSubscriber(bus);
  const storage = new Map<string, string>();
  const module = {
    exports: {} as { reconcileLanguage(): Promise<void> },
  };
  runInNewContext(i18nBundle, {
    module,
    exports: module.exports,
    console,
    bus,
    navigator: { language: "zh-CN" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
  });

  await module.exports.reconcileLanguage();

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "language", value: "zh" } },
  ]);
  assert.deepEqual(bus.emitted, [
    { event: "settings-changed", payload: { values: { language: "zh" } } },
  ]);
  assert.equal(subscriber.currentSettings().language, "zh");
  assert.equal(storage.get("lantern-language"), "zh");
});

const readingAssistanceEventsBundle = await bundle("src/components/reading-assistance-events.ts", {
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
});

test("6) Reader passive_vocab_enabled toggle broadcasts settings-changed and updates subscribers", async () => {
  const source = readFileSync("src/pages/Reader.tsx", "utf8");
  assert.match(source, /import\s*\{[^}]*\bsaveSetting\b[^}]*\}\s*from\s*["']\.\.\/hooks\/useSettings["']/);

  let failWrite = false;
  const bus = createTauriBus((cmd) => {
    if (cmd === "get_all_settings") return { passive_vocab_enabled: "false" };
    if (cmd === "set_setting" && failWrite) throw new Error("write failed");
    return null;
  });
  const subscriber = await mountSettingsSubscriber(bus);

  const assistanceMod = {
    exports: {} as { notifyReadingAssistanceSettingsChanged(keys: string[]): Promise<void> },
  };
  runInNewContext(readingAssistanceEventsBundle, {
    module: assistanceMod,
    exports: assistanceMod.exports,
    console,
    bus,
  });

  let passiveVocab = { enabled: false };
  const toasts: string[] = [];
  const handlePassiveVocabChange = sourceAction(
    "src/pages/Reader.tsx",
    "handlePassiveVocabChange",
    {
      useCallback: <T>(fn: T) => fn,
      passiveVocab,
      passiveVocabToggleRevisionRef: { current: 0 },
      setPassiveVocab: (next: { enabled: boolean } | ((prev: { enabled: boolean }) => { enabled: boolean })) => {
        passiveVocab = typeof next === "function" ? next(passiveVocab) : next;
      },
      saveSetting: subscriber.api.saveSetting,
      notifyReadingAssistanceSettingsChanged: assistanceMod.exports.notifyReadingAssistanceSettingsChanged,
      setReaderToast: (msg: string) => toasts.push(msg),
      t: (k: string) => k,
      console,
    },
  );

  handlePassiveVocabChange(true);
  await settle();

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "passive_vocab_enabled", value: "true" } },
  ]);
  assert.deepEqual(
    bus.emitted.find((entry) => entry.event === "settings-changed"),
    { event: "settings-changed", payload: { values: { passive_vocab_enabled: "true" } } },
  );
  assert.deepEqual(
    bus.emitted.find((entry) => entry.event === "reading-assistance-settings-changed"),
    { event: "reading-assistance-settings-changed", payload: { keys: ["passive_vocab_enabled"] } },
  );
  assert.equal(subscriber.currentSettings().passive_vocab_enabled, "true");

  // Failed write must not broadcast and must roll back UI state.
  failWrite = true;
  const beforeEvents = bus.emitted.length;
  handlePassiveVocabChange(false);
  await settle();
  assert.equal(bus.emitted.length, beforeEvents);
  assert.equal(subscriber.currentSettings().passive_vocab_enabled, "true");
  assert.deepEqual(toasts, ["readerSettings.passiveVocabSaveFailed"]);
});

const tauriAdapterBundle = await bundle("src/pages/reading-stats/tauri-adapter.ts", {
  "^react$": REACT_MOCK_SOURCE,
  "^@tauri-apps/api/core$": TAURI_CORE_MOCK,
  "^@tauri-apps/api/event$": TAURI_EVENT_MOCK,
});

test("7) reading-stats applyLevelSuggestion broadcasts settings-changed and updates subscribers", async () => {
  const bus = createTauriBus((cmd) => (cmd === "get_all_settings" ? { cefr_level: "B1" } : null));
  const subscriber = await mountSettingsSubscriber(bus);
  const module = {
    exports: {} as {
      createTauriReadingStatsAdapter(language: string): {
        applyLevelSuggestion(level: string): Promise<void>;
      };
    },
  };
  runInNewContext(tauriAdapterBundle, {
    module,
    exports: module.exports,
    console,
    bus,
  });

  const adapter = module.exports.createTauriReadingStatsAdapter("zh");
  await adapter.applyLevelSuggestion("C1");

  assert.deepEqual(bus.writes, [
    { command: "set_setting", args: { key: "cefr_level", value: "C1" } },
  ]);
  assert.deepEqual(bus.emitted, [
    { event: "settings-changed", payload: { values: { cefr_level: "C1" } } },
  ]);
  assert.equal(subscriber.currentSettings().cefr_level, "C1");
});
