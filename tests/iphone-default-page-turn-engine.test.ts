import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadUseFoliateViewModule() {
  const result = await build({
    entryPoints: [path.join(REPO_ROOT, "src/pages/reader/useFoliateView.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    plugins: [{
      name: "stub-runtime",
      setup(b) {
        b.onResolve({ filter: /^(?:@tauri-apps\/(?:api|plugin-os)(?:\/.*)?|react-i18next|@floating-ui\/react-dom|.*\/icons\.ts)$/ }, (args) => ({
          path: args.path,
          namespace: "stub",
        }));
        b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
          contents: `
            const noop = () => null;
            export default noop;
            export const useTranslation = () => ({ t: (k) => k });
            export const convertFileSrc = (p) => p;
            export const invoke = async () => null;
            export const emit = async () => {};
            export const listen = async () => () => {};
            export const getCurrentWebviewWindow = () => ({ label: "main" });
            export const arch = () => "aarch64"; export const version = () => "26.1";
            export const platform = () => "macos";
            export const ArrowRight = noop;
            export const autoUpdate = noop;
            export const offset = () => ({});
            export const flip = () => ({});
            export const shift = () => ({});
            export const useFloating = () => ({ refs: { setFloating: noop }, elements: {}, floatingStyles: {}, isPositioned: false, x: 0, y: 0 });
          `,
          loader: "js",
        }));
      },
    }],
  });
  const code = result.outputFiles[0].text;
  const encoded = Buffer.from(code, "utf8").toString("base64");
  return import(`data:text/javascript;base64,${encoded}`) as Promise<{
    READER_PAGE_TURN_ENGINE_STORAGE_KEY: string;
    READER_SCROLL_SNAP_STORAGE_KEY: string;
    getDefaultReaderPageTurnEngine: (
      isMobile?: boolean,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap";
    getReaderPageTurnEngine: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap";
    setReaderPageTurnEngine: (
      engine: "default" | "scroll-snap",
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap";
    resetReaderPageTurnEngine: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => "default" | "scroll-snap";
    isReaderScrollSnapEnabled: (
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => boolean;
    setReaderScrollSnapEnabled: (
      enabled: boolean,
      isMobile?: boolean,
      storage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null,
      isIOS?: boolean,
      isPhone?: boolean,
    ) => boolean;
  }>;
}

const useFoliateViewMod = await loadUseFoliateViewModule();

function makeMemoryStorage() {
  const backing = new Map<string, string>();
  const store: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => { backing.set(key, value); },
    removeItem: (key) => { backing.delete(key); },
  };
  return { backing, store };
}

test("iPhone defaults to scroll-snap while iPad, Android, and desktop stay on default", () => {
  const { store } = makeMemoryStorage();

  // Platform defaults with no localStorage overrides.
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, true, false), "default");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(true, false, true), "default");
  assert.equal(useFoliateViewMod.getDefaultReaderPageTurnEngine(false, false, false), "default");

  // iPhone: scroll-snap active by default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), true);

  // iPad: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, false), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, false), false);

  // Android: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, false, true), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, false, true), false);

  // Desktop: unchanged default.
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(false, store, false, false), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(false, store, false, false), false);
});

test("iPhone hidden internal fallback switch persists explicit default and restores platform default on reset", () => {
  const { backing, store } = makeMemoryStorage();

  // Falling back to legacy compositor engine on iPhone MUST persist `"default"`
  // explicitly rather than deleting the key (which would bounce back to scroll-snap).
  assert.equal(useFoliateViewMod.setReaderPageTurnEngine("default", true, store, true, true), "default");
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "default");
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), false);

  // Resetting clears both keys and restores iPhone's default `"scroll-snap"`.
  assert.equal(useFoliateViewMod.resetReaderPageTurnEngine(true, store, true, true), "scroll-snap");
  assert.equal(backing.has(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), false);
  assert.equal(backing.has(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY), false);
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), true);

  // Legacy scroll-snap debug helper disabling on iPhone also persists explicit `"default"`.
  assert.equal(useFoliateViewMod.setReaderScrollSnapEnabled(false, true, store, true, true), false);
  assert.equal(backing.get(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY), "default");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");

  // Direct legacy key falsy values (`"0"`, `"false"`, `"off"`) also act as fallback on iPhone.
  backing.delete(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY);
  for (const falsy of ["0", "false", "off"]) {
    backing.set(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY, falsy);
    assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "default");
  }

  // Legacy stored `"native-overlay"` value from the removed Day 4 prototype
  // falls back cleanly to each platform's active default engine.
  backing.delete(useFoliateViewMod.READER_SCROLL_SNAP_STORAGE_KEY);
  backing.set(useFoliateViewMod.READER_PAGE_TURN_ENGINE_STORAGE_KEY, "native-overlay");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.isReaderScrollSnapEnabled(true, store, true, true), true);
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, true, false), "default");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, store, false, true), "default");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(false, store, false, false), "default");

  // Restricted storage gracefully falls back to platform default without throwing.
  const brokenStorage = {
    getItem() {
      throw new Error("SecurityError");
    },
  };
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, brokenStorage, true, true), "scroll-snap");
  assert.equal(useFoliateViewMod.getReaderPageTurnEngine(true, brokenStorage, true, false), "default");
});

test("iOS frame rate configuration enables adaptive ProMotion without hardcoding 120 Hz", () => {
  const infoPlist = readFileSync(
    path.join(REPO_ROOT, "src-tauri/gen/apple/lantern_iOS/Info.plist"),
    "utf8",
  );
  const projectYml = readFileSync(
    path.join(REPO_ROOT, "src-tauri/gen/apple/project.yml"),
    "utf8",
  );
  const lanternDoc = readFileSync(
    path.join(REPO_ROOT, "public/foliate-js/LANTERN.md"),
    "utf8",
  );

  // ProMotion unlock key present in both Info.plist and project.yml.
  assert.match(infoPlist, /<key>CADisableMinimumFrameDurationOnPhone<\/key>\s*<true\/>/);
  assert.match(projectYml, /CADisableMinimumFrameDurationOnPhone:\s*true/);

  // LANTERN.md documents the iPhone default and hidden internal fallback switch.
  assert.match(lanternDoc, /iPhone default ON/);
  assert.match(lanternDoc, /__lanternReaderPageTurnEngine\("default"\)/);

  // snapToAlignedPage preserves data-scroll-snap-selecting while a live
  // non-collapsed Range selection exists (e.g., when the selection menu opens).
  const paginatorSrc = readFileSync(
    path.join(REPO_ROOT, "public/foliate-js/paginator.js"),
    "utf8",
  );
  assert.match(
    paginatorSrc,
    /snapToAlignedPage\([\s\S]*?const hasActiveSelection = Boolean\(activeSel && !activeSel\.isCollapsed && activeSel\.type === 'Range'\)\s*\n\s*if \(!hasActiveSelection\) this\.removeAttribute\('data-scroll-snap-selecting'\)/,
  );

  // ReadingSettings no longer exposes the removed experimental page-turn engine selector,
  // and its removed i18n keys stay absent from both locales.
  const settingsSrc = readFileSync(
    path.join(REPO_ROOT, "src/components/settings/ReadingSettings.tsx"),
    "utf8",
  );
  const zhJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/zh.json"), "utf8")) as Record<string, string>;
  const enJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/i18n/en.json"), "utf8")) as Record<string, string>;
  assert.equal(/experimentalPageTurnEngine/.test(settingsSrc), false);
  for (const key of [
    "settings.layout.experimentalPageTurnEngine",
    "settings.layout.experimentalPageTurnEngineHint",
    "settings.layout.pageTurnEngine.default",
    "settings.layout.pageTurnEngine.scrollSnap",
    "settings.layout.pageTurnEngine.nativeOverlay",
  ]) {
    assert.equal(key in zhJson, false, `unexpected zh key still present: ${key}`);
    assert.equal(key in enJson, false, `unexpected en key still present: ${key}`);
  }
});
