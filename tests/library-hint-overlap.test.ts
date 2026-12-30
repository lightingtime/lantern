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

/** Two checks overlap and the older one, asked before the change, answers last. */
test("the shelf's AI hint keeps the newest answer when checks overlap", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-hint-"));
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
        import LibraryHintBanner from "./src/components/onboarding/LibraryHintBanner";
        import { announceAiConfigChange, useAiConfigured } from "./src/components/onboarding/ai-configured";

        i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
        mockWindows("main");
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        let services = [];
        let delay = 0;
        mockIPC(async (command) => {
          if (command === "ai_list_profiles") {
            const answer = services;
            await sleep(delay);
            return answer;
          }
          if (command === "ai_list_credentials") return [{ id: "c", profile_id: "p", enabled: true, status: "active", has_secret: true }];
          if (command.startsWith("get_")) return {};
          return null;
        }, { shouldMockEvents: true });
        const on = [{ id: "p", enabled: true, provider: "openai", auth_mode: "api_key", model: "m" }];
        function Page() {
          return <><LibraryHintBanner /><i id="hook">{String(useAiConfigured())}</i></>;
        }
        const seen = () => [document.body.textContent.includes(en["home.onboardingHint.aiNotConfigured"]), document.getElementById("hook").textContent];
        const overlap = async (older, newer) => {
          services = older; delay = 200; announceAiConfigChange();
          await sleep(20);
          services = newer; delay = 0; announceAiConfigChange();
          await sleep(100);
          const first = seen();
          await sleep(300);
          return [first, seen()];
        };
        (async () => {
          createRoot(document.getElementById("app")).render(<Page />);
          await sleep(100);
          const removed = await overlap(on, []);
          const added = await overlap([], on);
          document.body.textContent = JSON.stringify({ removed, added });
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
    [...args, "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  const body = output.stdout.match(/<body[^>]*>(\{.*\})<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  assert.deepEqual(JSON.parse(body), {
    removed: [[true, "false"], [true, "false"]],
    added: [[false, "true"], [false, "true"]],
  });
});
