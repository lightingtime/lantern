import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { assertSafeTestDataDir } from "../scripts/lib/test-data-guard.mjs";
import { buildHeadlessChromeArgs, findHeadlessChromium } from "./headless-chrome-helper.ts";

/**
 * Renders real components in a browser over a mocked backend. The script sees
 * `stored` (the settings), `failing` (true: reading them fails; it starts
 * true), `answers` (other commands) and `writes`; what it returns comes back.
 */
export async function runSettingsFixture(t: { after: (fn: () => void) => void }, imports: string, script: string, width = 1200) {
  const dir = mkdtempSync(join(tmpdir(), "lantern-settings-failed-read-"));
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
        let failing = true;
        const answers = {};
        mockWindows("main");
        mockIPC((command, args) => {
          if (command === "get_all_settings") {
            return failing ? Promise.reject(new Error("db locked")) : Promise.resolve({ ...stored });
          }
          if (command === "set_setting") writes.push([args.key, args.value]);
          if (command === "set_settings_bulk") writes.push(...Object.entries(args.settings));
          if (command in answers) return answers[command];
          return command.includes("list") ? [] : null;
        }, { shouldMockEvents: true });

        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const button = (text) => [...document.querySelectorAll("button")].find((b) => b.textContent.includes(text));
        const render = (node) => createRoot(document.getElementById("app")).render(node);
        (async () => { ${script} })().then((result) => { document.body.textContent = JSON.stringify(result); }, (error) => { document.body.textContent = JSON.stringify({ error: String(error.stack) }); });
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><body><div id="app"></div><script>window.__TAURI_INTERNALS__ = { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } } };</script><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, `--window-size=${width},900`, "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>(\{.*\})<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  return JSON.parse(body);
}
