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
 * Settings opened before `get_all_settings` has answered — what an app restart
 * looks like once the settings chunk is preloaded (#625). A default shown as if
 * it were the stored value is also what −/+ would compute from, and write.
 */
async function run(t: { after: (fn: () => void) => void }, panel: string, field: string) {
  const dir = mkdtempSync(join(tmpdir(), "lantern-settings-stale-"));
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
        import { MemoryRouter } from "react-router";
        import en from "./src/i18n/en.json";
        import SettingsModal from "./src/components/SettingsModal";
        import ProfileSoftLimitRow from "./src/components/settings/ProfileSoftLimitRow";

        i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
        const stored = { font_size: "19", "profile.soft_limit": "3000" };
        const writes = [];
        let answer;
        const read = new Promise((resolve) => { answer = () => resolve({ ...stored }); });
        mockWindows("main");
        mockIPC((command, args) => {
          if (command === "get_all_settings") return read;
          if (command === "set_setting") writes.push([args.key, args.value]);
          if (command === "set_settings_bulk") writes.push(...Object.entries(args.settings));
          return command.includes("list") || command.startsWith("get_") ? [] : null;
        }, { shouldMockEvents: true });

        const label = ${JSON.stringify(field)};
        const input = () => document.querySelector('input[aria-label="' + label + '"]');
        const shown = [];
        new MutationObserver(() => {
          const value = input()?.value;
          if (value !== undefined && shown.at(-1) !== value) shown.push(value);
        }).observe(document.body, { subtree: true, childList: true, attributes: true });
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        (async () => {
          createRoot(document.getElementById("app")).render(<MemoryRouter>${panel}</MemoryRouter>);
          await sleep(500);
          document.querySelector('button[aria-label="' + label + ' −"]')?.click();
          await sleep(200);
          const writesBeforeLoad = [...writes];
          answer();
          await sleep(500);
          document.body.textContent = JSON.stringify({ shown, writesBeforeLoad, final: input()?.value });
        })();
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

test("阅读 opened before the settings arrive never shows or writes the default size", async (t) => {
  const result = await run(t, '<SettingsModal open onClose={() => {}} initialSection="reading" />', "Font size");
  assert.deepEqual(result, { shown: ["19"], writesBeforeLoad: [], final: "19" });
});

test("the profile length row never shows or writes the default before the settings arrive", async (t) => {
  const result = await run(t, "<ProfileSoftLimitRow onSaved={() => {}} />", "Profile suggested length");
  assert.deepEqual(result, { shown: ["3000"], writesBeforeLoad: [], final: "3000" });
});
