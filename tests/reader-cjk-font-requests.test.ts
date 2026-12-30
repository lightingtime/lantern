import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  customFontsLoaded, installCustomFontFaces, loadCustomFonts, type CustomFontRecord,
} from "../src/components/custom-fonts.ts";
import { fonts, setCustomReaderFonts } from "../src/components/reader-settings.ts";

const pending: CustomFontRecord = {
  id: "custom-first", family_name: "First", file_path: "imported-fonts/first.ttf",
  format: "ttf", created_at: 1, file_size: 100, file_available: false,
};
const latest = [pending, { ...pending, id: "custom-second", family_name: "Second" }];

afterEach(() => setCustomReaderFonts([]));

for (const order of ["old first", "new first"]) {
  test(`only the latest font catalog read can publish, responses arrive ${order}`, async (t) => {
    const globals = globalThis as { window?: unknown; document?: unknown };
    const { window, document } = globals;
    const responses: Array<(records: CustomFontRecord[]) => void> = [];
    const events = new EventTarget();
    const updates: CustomFontRecord[][] = [];
    events.addEventListener("custom-font-faces-loaded", (e) => updates.push((e as CustomEvent).detail));
    globals.document = { getElementById: () => ({ textContent: "" }) };
    globals.window = Object.assign(events, {
      __TAURI_INTERNALS__: {
        invoke: () => new Promise<CustomFontRecord[]>((resolve) => responses.push(resolve)),
      },
    });
    t.after(() => {
      installCustomFontFaces([]);
      globals.window = window;
      globals.document = document;
    });

    const first = loadCustomFonts();
    const second = loadCustomFonts();
    if (order === "old first") {
      responses[0]([pending]);
      await first;
      assert.deepEqual(updates, []);
      responses[1](latest);
    } else {
      responses[1](latest);
      await second;
      assert.deepEqual(await customFontsLoaded(), latest);
      responses[0]([pending]);
    }
    await Promise.all([first, second]);
    assert.deepEqual(updates, [latest]);
    assert.deepEqual(await customFontsLoaded(), latest);
    assert.deepEqual(fonts.filter((f) => f.group === "custom").map((f) => f.id), latest.map((f) => f.id));
  });
}
