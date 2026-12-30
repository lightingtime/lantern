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

test("step 3 says to choose a model while the list is there and nothing is ticked", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-step-ai-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"), external: ["/foliate-js/*"],
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import i18n from "./src/i18n";
        import StepAi from "./src/components/onboarding/StepAi";

        mockIPC((command) => {
          if (command === "ai_list_models") return { models: ["model-a", "model-b"] };
          if (command === "ai_create_profile") return { id: "p" };
          if (command === "get_all_settings") return {};
          return null;
        }, { shouldMockEvents: true });
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const button = (text) => [...document.querySelectorAll("button")].find((each) => each.textContent.includes(text));
        const now = () => [document.body.textContent.includes(i18n.t("onboarding.step3.chooseModel")), button(i18n.t("onboarding.step3.complete")).disabled];
        const type = (field, value) => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
          field.dispatchEvent(new Event("input", { bubbles: true }));
        };
        (async () => {
          const result = await (async () => {
            createRoot(document.getElementById("app")).render(<StepAi bookTitle={null} onComplete={() => {}} onSkip={() => {}} />);
            await sleep(300);
            const empty = now();
            const [address, key] = document.querySelectorAll("[data-step-ai-service=custom] input");
            type(address, "https://relay.example/v1");
            type(key, "k");
            await sleep(1500);
            const listed = now();
            button("model-a").click();
            await sleep(100);
            const ticked = now();
            button("model-a").click();
            await sleep(100);
            return { empty, listed, ticked, unticked: now() };
          })().catch((error) => String(error));
          document.body.textContent = JSON.stringify(result);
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
    [...args, "--virtual-time-budget=10000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>([[{"].*[\]}"])<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-1500));
  assert.deepEqual(JSON.parse(body), {
    empty: [false, true], listed: [true, true], ticked: [false, false], unticked: [true, true],
  });
});
