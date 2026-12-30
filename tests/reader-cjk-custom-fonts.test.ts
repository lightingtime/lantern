import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { CJK_SERIF, CJK_UNICODE_RANGE } from "../src/components/builtin-fonts.ts";
import {
  customFontFaceCss,
  installCustomFontFaces,
  loadCustomFonts,
  type CustomFontRecord,
} from "../src/components/custom-fonts.ts";
import { getReaderCjkFontOptions } from "../src/components/reader-cjk-font-options.ts";
import {
  customCjkFontFamily,
  customFontFamily,
  fonts,
  getFontFamily,
  setCustomReaderFonts,
} from "../src/components/reader-settings.ts";
import { createDefaultReaderSettings, resolveReaderSettings } from "../src/pages/reader/useReaderSettingsSync.ts";

const han: CustomFontRecord = {
  id: "custom-han", family_name: "文楷", file_path: "imported-fonts/han.ttf",
  file_size: 123, created_at: 1, format: "ttf",
};
const latin = { ...han, id: "custom-latin", family_name: "Source Sans 3", file_path: "imported-fonts/latin.ttf" };
const pending = { ...han, file_available: false };
const t = (key: string, options?: Record<string, unknown>) => {
  switch (key) {
    case "readerSettings.cjkFontNames.system": return "系统宋体";
    case "readerSettings.importedFonts": return "导入的字体";
    case "readerSettings.fontNotDownloaded": return `${options?.name}（本机未下载）`;
    case "readerSettings.fontUnavailable": return "字体不可用";
    default: return key;
  }
};

afterEach(() => setCustomReaderFonts([]));

test("empty catalog keeps the translated built-ins and English label fallback", () => {
  assert.deepEqual(getReaderCjkFontOptions(t, "system", []), [
    { value: "system", label: "系统宋体" },
    { value: "system-sans", label: "System Sans" },
    { value: "enhanced", label: "Enhanced Serif" },
  ]);
});

test("the imported group preserves order, Latin-only faces, long names and distinct ids", () => {
  const name = "Source Han Serif ".repeat(10);
  const records = [latin, { ...han, family_name: name }, { ...han, id: "custom-alt", family_name: name }];
  const options = getReaderCjkFontOptions(t, han.id, records);
  assert.deepEqual(options.slice(3), records.map((font) => ({
    value: font.id, label: font.family_name, group: "导入的字体",
  })));
  const en = getReaderCjkFontOptions(() => "Imported fonts", han.id, records);
  assert.deepEqual(en[4], { value: han.id, label: name, group: "Imported fonts" });
});

test("a pending, deleted or reimported selection retains its device-local id", () => {
  const settings = resolveReaderSettings(createDefaultReaderSettings(), { cjk_font_family: han.id });
  assert.equal(settings.cjkFont, han.id);
  const current = (records: CustomFontRecord[]) =>
    getReaderCjkFontOptions(t, settings.cjkFont, records).filter((o) => o.value === han.id);
  assert.deepEqual(current([pending]).map((o) => o.label), ["文楷（本机未下载）"]);
  assert.deepEqual(current([]).map((o) => o.label), ["字体不可用"]);
  assert.deepEqual(current([han]).map((o) => o.label), ["文楷"]);
  assert.equal(customFontFaceCss([pending]), "");
});

test("the fenced CJK face and serif fallback win even over a bilingual Latin face", () => {
  setCustomReaderFonts([han, latin]);
  const prefix = `${customCjkFontFamily(han.id)}, ${CJK_SERIF}, `;
  for (const [id, tail] of [
    ["literata", '"Literata", Georgia, serif'],
    ["lexend", '"Lexend", system-ui, sans-serif'],
    ["system", "system-ui, -apple-system, sans-serif"],
    [latin.id, `${customFontFamily(latin.id)}, serif`],
    [han.id, `${customFontFamily(han.id)}, serif`],
  ]) {
    assert.equal(getFontFamily(id, han.id), prefix + tail);
  }
  setCustomReaderFonts([]);
  assert.equal(getFontFamily("georgia", han.id), prefix + "Georgia, serif");
  assert.equal(getFontFamily("georgia", "unknown"), getFontFamily("georgia"));
});

test("arrival registers both faces once and a late catalog read cannot undo it", async (context) => {
  const style = { textContent: "" };
  const events = new EventTarget();
  const globals = globalThis as { window?: unknown; document?: unknown };
  const { window, document } = globals;
  context.after(() => {
    installCustomFontFaces([]);
    globals.window = window;
    globals.document = document;
  });
  globals.document = { getElementById: () => style };
  let response = [pending] as CustomFontRecord[];
  globals.window = Object.assign(events, {
    __TAURI_INTERNALS__: {
      convertFileSrc: (path: string) => path,
      invoke: async () => response,
    },
  });
  let updates = 0;
  events.addEventListener("custom-font-faces-loaded", () => updates++);
  const late = loadCustomFonts();
  installCustomFontFaces([han]);
  assert.deepEqual(await late, [han]);
  response = [{ ...han }];
  await loadCustomFonts();
  assert.equal(updates, 1);
  assert.equal(fonts.filter((f) => f.group === "custom").length, 1);
  const [normal, cjk] = style.textContent.split("\n");
  assert.ok(normal.includes(customFontFamily(han.id)));
  assert.ok(!normal.includes("unicode-range"));
  assert.ok(cjk.includes(customCjkFontFamily(han.id)));
  assert.ok(cjk.includes(`unicode-range: ${CJK_UNICODE_RANGE}`));
  assert.ok([normal, cjk].every((rule) => rule.includes(han.file_path)));
});
