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

test("touch CJK menus keep their trigger names without empty sheet or group headings", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "lantern-touch-fonts-"));
  assertSafeTestDataDir(dir);
  t.after(() => rmSync(dir, { recursive: true }));
  await build({
    bundle: true, jsx: "automatic", outfile: join(dir, "fixture.js"),
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
    stdin: {
      loader: "tsx", resolveDir: process.cwd(),
      contents: `
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { mockIPC } from "@tauri-apps/api/mocks";
        import i18n from "i18next";
        import { initReactI18next } from "react-i18next";
        import zh from "./src/i18n/zh.json";
        import ReaderSettings from "./src/components/ReaderSettings";
        import ReadingSettings from "./src/components/settings/ReadingSettings";
        import { createDefaultReaderSettings } from "./src/pages/reader/useReaderSettingsSync";
        import { getReaderCapabilities } from "./src/components/reader-settings";
        import { installCustomFontFaces } from "./src/components/custom-fonts";

        i18n.use(initReactI18next).init({ lng: "zh", resources: { zh: { translation: zh } } });
        const media = window.matchMedia.bind(window);
        window.matchMedia = q => media(q === "(pointer: coarse)" ? "all" : q);
        mockIPC(() => [], { shouldMockEvents: true });
        function inspect(panel, label, catalog = []) {
          installCustomFontFaces(catalog);
          const root = createRoot(document.getElementById("app"));
          flushSync(() => root.render(panel));
          const button = [...document.querySelectorAll("button")].find(b => b.textContent.startsWith(label));
          flushSync(() => button.click());
          const sheet = [...document.querySelectorAll("[role=dialog]")].at(-1);
          const result = {
            trigger: button.textContent,
            heading: sheet.querySelector("h2")?.textContent ?? null,
            content: sheet.querySelector("[data-sheet-body]").textContent,
          };
          root.unmount();
          installCustomFontFaces([]);
          return result;
        }
        const aa = (cjkFont = "system") => <ReaderSettings open anchorRef={{ current: null }}
          capabilities={getReaderCapabilities("epub")} settings={{ ...createDefaultReaderSettings(), cjkFont }}/>;
        const settings = <ReadingSettings settings={{}} loading={false}/>;
        const results = [
          inspect(aa(), "中文"),
          inspect(settings, "中文字体"),
          inspect(aa("custom-deleted"), "中文"),
          inspect(aa(), "中文", [{ id: "custom-new", family_name: "文楷", file_available: false }]),
        ];
        document.body.textContent = JSON.stringify(results);
      `,
    },
  });
  const page = join(dir, "index.html");
  writeFileSync(page, '<!doctype html><meta charset="utf-8"><div id="app"></div><script src="fixture.js"></script>');
  const args = buildHeadlessChromeArgs(join(dir, "profile"))
    .filter(arg => !arg.startsWith("--remote-debugging-port") && arg !== "about:blank");
  const output = spawnSync(findHeadlessChromium(), [...args, "--window-size=390,844", "--dump-dom", pathToFileURL(page).href],
    { encoding: "utf8", timeout: 30000 });
  assert.equal(output.status, 0, output.stderr);
  const body = output.stdout.match(/<body[^>]*>(\[.*\])<\/body>/s)?.[1];
  assert.ok(body, output.stderr + output.stdout.slice(-500));
  const content = "系统宋体系统黑体增强中文衬线";
  assert.deepEqual(JSON.parse(body), [
    { trigger: "中文系统宋体", heading: null, content },
    { trigger: "中文字体系统宋体", heading: null, content },
    { trigger: "中文字体不可用", heading: null, content: content + "字体不可用" },
    { trigger: "中文系统宋体", heading: null, content: content + "导入的字体文楷（本机未下载）" },
  ]);
});
