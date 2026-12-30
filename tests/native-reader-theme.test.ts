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

test("an open book's paper, not the app's theme, colours the native buttons when the phone turns dark", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-native-theme-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"), define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import { setNativeReaderTheme, useNativeIosRouteChrome } from "./src/services/native-ios-chrome/route-chrome";
        const sent = [];
        mockIPC((command, args) => {
          if (command.endsWith("|set_theme")) sent.push(args.scheme + " " + args.surfaceHex);
          return null;
        }, { shouldMockEvents: true });
        function App({ path }) { useNativeIosRouteChrome(path); return null; }
        const sleep = () => new Promise((resolve) => setTimeout(resolve, 100));
        const phone = async (dark) => { document.documentElement.classList.toggle("dark", dark); await sleep(); };
        const take = () => sent.splice(0);
        (async () => {
          const root = createRoot(document.getElementById("app"));
          const seen = {};
          root.render(<App path="/" />);
          await sleep();
          seen.shelf = take();
          setNativeReaderTheme((app) => ({ ...app, scheme: "light", surfaceHex: "#f2e9d8" }));
          root.render(<App path="/reader/b" />);
          await phone(true);
          seen.sepia = take();
          setNativeReaderTheme((app) => app);
          await phone(false);
          seen.followsApp = take();
          await phone(true);
          take();
          setNativeReaderTheme((app) => ({ ...app, scheme: "light", surfaceHex: "#f2e9d8" }));
          take();
          setNativeReaderTheme(null);
          await sleep();
          seen.left = take();
          document.body.textContent = JSON.stringify(seen);
        })().catch((error) => { document.body.textContent = JSON.stringify(String(error)); });
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><style>:root{--color-bg-surface:#ffffff}:root.dark{--color-bg-surface:#111111}</style><body><div id="app"></div><script src="fixture.js"></script></body>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter((arg) => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(
    findHeadlessChromium(),
    [...args, "--user-agent=Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      "--virtual-time-budget=8000", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 },
  ).stdout;
  assert.deepEqual(JSON.parse(output.match(/<body>(.*)<\/body>/s)?.[1] ?? "null"), {
    shelf: ["light #ffffff"],
    sepia: ["light #f2e9d8"],
    followsApp: ["dark #111111", "light #ffffff"],
    left: ["dark #111111"],
  });
});
