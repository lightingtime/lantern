import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";

type ThemeVars = Record<string, string> | undefined;
type Custom = { color: string; opacity: number };

async function loadThemeVars(): Promise<(theme: string, custom?: Custom) => ThemeVars> {
  const { outputFiles } = await build({
    bundle: true, write: false, format: "esm", platform: "node", jsx: "automatic",
    define: { "import.meta.env": "{}" },
    stdin: {
      loader: "ts", resolveDir: process.cwd(),
      contents: `export { getReaderThemeVars } from "./src/pages/reader/reader-theme";`,
    },
  });
  const url = `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`;
  return (await import(url)).getReaderThemeVars;
}

function rgb(hex: string): number[] {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
}

const OWN_GROUNDS = ["original", "paper", "quiet", "dark"];
const custom = { color: "#d9e4f1", opacity: 100 };

test("a panel over the book is tinted with the ground its content paints", async () => {
  const themeVars = await loadThemeVars();
  for (const theme of [...OWN_GROUNDS, "eye-care-green", "custom"]) {
    const vars = themeVars(theme, custom);
    assert.ok(vars, theme);
    assert.equal(vars["--sheet-tint"], `rgba(${rgb(vars["--color-bg-muted"]).join(", ")}, 0.99)`, theme);
  }
  assert.ok(themeVars("custom", custom)?.["--sheet-tint"].startsWith("rgba(217, 228, 241,"));
  // A colour that cannot be read never reaches the sheet as NaN.
  const broken = themeVars("custom", { color: "not a colour", opacity: 100 })?.["--sheet-tint"];
  assert.match(broken ?? "", /^rgba\(\d+, \d+, \d+, 0\.99\)$/);
  assert.equal(themeVars("no-such-theme"), undefined);
});

test("an answer keeps a tone of its own on the panel", async () => {
  const themeVars = await loadThemeVars();
  for (const theme of OWN_GROUNDS) {
    const vars = themeVars(theme);
    assert.ok(vars, theme);
    assert.notDeepEqual(rgb(vars["--color-bg-surface"]), rgb(vars["--color-bg-muted"]), theme);
  }
});

test("only frosted panels take the paper's tint; elsewhere they keep the app's", () => {
  const css = readFileSync("src/index.css", "utf8");
  assert.match(css, /\.sheet-frosted\s*\{[^}]*background-color:\s*var\(--sheet-tint,\s*var\(--menu-tint\)\);/);
  assert.equal(css.match(/var\(--sheet-tint/g)?.length, 1);
});

test("the word card leaves the ground to its sheet and paints its own only when it floats", () => {
  const view = readFileSync("src/components/learning-card/LearningCardView.tsx", "utf8");
  const fills = view.split("\n").filter((line) => /(?<![\w:-])bg-bg-surface(?![\w/-])/.test(line));
  assert.equal(fills.length, 1);
  assert.match(fills[0], /sheetPresentation \? "w-full" : "[^"]*bg-bg-surface/);
});
