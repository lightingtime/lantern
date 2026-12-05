import assert from "node:assert/strict";
import test from "node:test";

import { getReaderCjkFontOptions } from "../src/components/reader-cjk-font-options.ts";
import {
  customFontFamily,
  getFontFamily,
  setCustomReaderFonts,
} from "../src/components/reader-settings.ts";

const CJK_SERIF = `"Lantern Reader CJK Serif"`;
const customId = "custom-abc123";
const latinId = "custom-latin";
const record = { id: customId, family_name: "LXGW WenKai", file_path: "C:/fonts/abc123.ttf" };

// The i18n key is returned unchanged when no translation exists, which is the
// same fallback the real `t` takes for the imported ids.
const t = (key: string) => key;

test("an imported font is offered as a Chinese font, after the built-in choices", () => {
  setCustomReaderFonts([record]);
  const options = getReaderCjkFontOptions(t);
  assert.deepEqual(options.at(-1), { value: customId, label: "LXGW WenKai" });
  assert.equal(options.filter((option) => option.value === customId).length, 1);
  assert.deepEqual(
    options.slice(0, 3).map((option) => option.value),
    ["system", "system-sans", "enhanced"],
  );
});

test("choosing an imported Chinese font splices it ahead of the fenced CJK wrapper", () => {
  setCustomReaderFonts([record]);
  assert.equal(
    getFontFamily("literata", customId),
    `"Literata", Georgia, ${customFontFamily(customId)}, ${CJK_SERIF}, serif`,
  );
});

test("a sans Latin font also keeps its chain when an imported Chinese font is chosen", () => {
  setCustomReaderFonts([record]);
  // Georgialess devices may land here: `lexend` names the sans wrapper, and the
  // imported face must replace that segment rather than be appended at the end.
  assert.equal(
    getFontFamily("lexend", customId),
    `"Lexend", system-ui, ${customFontFamily(customId)}, ${CJK_SERIF}, sans-serif`,
  );
});

test("an imported Latin font can be paired with an imported Chinese font", () => {
  setCustomReaderFonts([record, { id: latinId, family_name: "Bookerly", file_path: "C:/fonts/x.ttf" }]);
  const family = getFontFamily(latinId, customId);
  assert.equal(
    family,
    `${customFontFamily(latinId)}, ${customFontFamily(customId)}, ${CJK_SERIF}, serif`,
  );
});

test("a deleted imported font leaves the list but keeps a safe chain", () => {
  setCustomReaderFonts([]);
  assert.equal(getReaderCjkFontOptions(t).length, 3);
  // The stored id survives on books that were reading in it. The face is gone,
  // so the wrapper behind it has to still be there for the text to fall into.
  const family = getFontFamily("literata", customId);
  assert.ok(family.endsWith(`${CJK_SERIF}, serif`));
  assert.match(family, new RegExp(customFontFamily(customId)));
});

test("unknown ids and the two-argument call keep their old behaviour", () => {
  setCustomReaderFonts([record]);
  assert.equal(getFontFamily("literata", "system"), `"Literata", Georgia, ${CJK_SERIF}, serif`);
  assert.equal(getFontFamily("literata", "nope"), `"Literata", Georgia, ${CJK_SERIF}, serif`);
  assert.equal(getFontFamily("literata"), `"Literata", Georgia, ${CJK_SERIF}, serif`);
});
