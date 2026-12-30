// @browser-test
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { assertSafeTestDataDir } from "../scripts/lib/test-data-guard.mjs";
import { buildHeadlessChromeArgs, findHeadlessChromium } from "./headless-chrome-helper.ts";

/**
 * Two sections read the settings for themselves, so the settings modal waiting
 * for its own read does not cover them: the background start card, and the
 * custom speech service's text fields, which save on blur.
 */
async function run(t: { after: (fn: () => void) => void }, imports: string, script: string) {
  const dir = mkdtempSync(join(tmpdir(), "lantern-settings-own-read-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", __APP_VERSION__: '"0.0.0"' },
    loader: { ".png": "dataurl", ".svg": "dataurl" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
        import i18n from "i18next";
        import { initReactI18next } from "react-i18next";
        import en from "./src/i18n/en.json";
        ${imports}

        i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
        const writes = [];
        let stored = {};
        let answer, fail;
        const read = new Promise((resolve, reject) => {
          answer = () => resolve({ ...stored });
          fail = () => reject(new Error("db locked"));
        });
        const profiles = ["p1", "p2"].map((id) => ({ id, label: id, provider: "openai", base_url: null, model: id, enabled: true }));
        mockWindows("main");
        mockIPC((command, args) => {
          if (command === "get_all_settings") return read;
          if (command === "set_setting") writes.push([args.key, args.value]);
          if (command === "set_settings_bulk") writes.push(...Object.entries(args.settings));
          if (command === "ai_list_profiles") return profiles;
          if (command === "speech_voice_options") return { options: [] };
          if (command === "speech_cache_stats") return { bytes: 0, files: 0 };
          return command.includes("list") ? [] : null;
        }, { shouldMockEvents: true });

        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const button = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(text));
        const render = (node) => createRoot(document.getElementById("app")).render(node);
        (async () => { ${script} })().then((result) => { document.body.textContent = JSON.stringify(result); });
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><body><div id="app"></div><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, "--window-size=1200,900", "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>(\{.*\})<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  return JSON.parse(body);
}

test("the background start card waits for its read and leaves a chosen model alone", async (t) => {
  const result = await run(t, 'import BackgroundStartCard from "./src/components/settings/BackgroundStartCard";', `
    stored = { ai_background_profile_id: "p2" };
    render(<BackgroundStartCard />);
    await sleep(500);
    const offered = Boolean(button("Start"));
    button("Start")?.click();
    await sleep(200);
    answer();
    await sleep(500);
    return { offered, offeredAfter: Boolean(button("Start")), writes };
  `);
  assert.deepEqual(result, { offered: false, offeredAfter: false, writes: [] });
});

const SPEECH_IMPORT = 'import SpeechSettings from "./src/components/settings/SpeechSettings";';
const SPEECH_STORED = `stored = {
  tts_base_url: "https://mine.example/v1", tts_model: "my-model", tts_voice_us: "us-voice", tts_voice_uk: "uk-voice",
};`;
/** Base URL, model and the two voices: every text field but the key and the speed. */
const SPEECH_PAGE = `
  const fields = () => [...document.querySelectorAll('input:not([type="password"]):not([inputmode="decimal"])')];
  const leaveAll = async () => { for (const field of fields()) { field.focus(); field.blur(); await sleep(50); } };
  const type = (field, value) => {
    field.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  render(<SpeechSettings showSavedToast={() => {}} />);
  await sleep(200);
  button("Custom TTS service").click();
  await sleep(200);
`;

for (const [name, settle] of [["slow", ""], ["failed", "fail(); await sleep(200);"]]) {
  test(`leaving the custom speech fields during a ${name} read writes nothing`, async (t) => {
    const result = await run(t, SPEECH_IMPORT, `
      ${SPEECH_STORED} ${SPEECH_PAGE} ${settle}
      const count = fields().length;
      await leaveAll();
      return { count, writes };
    `);
    // A failed read now replaces the page with a retry notice: no fields left to leave.
    assert.deepEqual(result, { count: name === "failed" ? 0 : 4, writes: [] });
  });
}

test("the custom speech fields save what the reader changes, and only that", async (t) => {
  const result = await run(t, SPEECH_IMPORT, `
    ${SPEECH_STORED} ${SPEECH_PAGE}
    answer();
    await sleep(300);
    await leaveAll();
    const untouched = writes.length;
    for (const [index, value] of ["https://new.example/v1", "new-model", "new-us", "new-uk"].entries()) {
      const field = fields()[index];
      type(field, value);
      await sleep(50);
      field.blur();
      await sleep(100);
    }
    return { untouched, writes };
  `);
  assert.deepEqual(result, {
    untouched: 0,
    writes: [
      ["tts_base_url", "https://new.example/v1"],
      ["tts_model", "new-model"],
      ["tts_voice_us", "new-us"],
      ["tts_voice_uk", "new-uk"],
    ],
  });
});
