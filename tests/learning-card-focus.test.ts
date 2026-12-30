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

/** The reader renders again (a new `onClose` each time) while a note is typed beside an open card. */
test("an open card takes focus once and leaves it where the reader puts it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-card-focus-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}", __APP_VERSION__: '"0.0.0"' },
    loader: { ".png": "dataurl", ".svg": "dataurl" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { useState } from "react";
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
        import i18n from "i18next";
        import { initReactI18next } from "react-i18next";
        import en from "./src/i18n/en.json";
        import LearningCardController from "./src/components/learning-card/LearningCardController";
        import { DEFAULT_CARD_DESIGN_CONFIG } from "./src/components/learning-card/config";

        i18n.use(initReactI18next).init({ lng: "en", resources: { en: { translation: en } } });
        mockWindows("main");
        mockIPC((command) => (command.includes("list") || command.startsWith("get_") ? [] : null), { shouldMockEvents: true });
        const interaction = {
          trigger: "word-menu", kind: "word", text: "want", normalizedText: "want", context: "in want of a wife",
          location: "", anchorRect: { x: 100, y: 100, top: 100, left: 100, right: 140, bottom: 120, width: 40, height: 20 },
          source: "text", format: "text",
        };
        let render;
        const closed = [];
        function Page() {
          const [count, setCount] = useState(0);
          render = () => flushSync(() => setCount((value) => value + 1));
          return <>
            <textarea id="note" />
            <LearningCardController interaction={interaction} config={DEFAULT_CARD_DESIGN_CONFIG}
              onClose={() => closed.push(count)} onAskAi={() => {}} />
          </>;
        }
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        (async () => {
          createRoot(document.getElementById("app")).render(<Page />);
          await sleep(300);
          const card = document.activeElement;
          const tookFocus = card !== document.body;
          document.getElementById("note").focus();
          render();
          await sleep(50);
          const kept = document.activeElement.id;
          card.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          document.body.textContent = JSON.stringify({ tookFocus, kept, closed });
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
  const body = output.stdout.match(/<body[^>]*>(\{.*\})<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  assert.deepEqual(JSON.parse(body), { tookFocus: true, kept: "note", closed: [1] });
});
