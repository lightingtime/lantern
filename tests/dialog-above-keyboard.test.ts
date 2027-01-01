import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// A dialog is centred in what the keyboard leaves. Measured against the whole
// window instead, it is taller than that on an iPad on its side, and its title,
// its close button and the field being typed in run off the top.
test("a dialog's height is measured against the window above the keyboard", () => {
  const root = join(import.meta.dirname, "..", "src");
  const shells = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".tsx"))
    .map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }))
    .filter(({ text }) => /<Dialog\b|\bsurface-dialog\b/.test(text));
  assert.ok(shells.length > 5, "the search still finds the dialogs");

  const wrong = shells.flatMap(({ file, text }) =>
    text
      .replace(/var\(--app-viewport-height,\s*100dvh\)/g, "")
      .split("\n")
      .filter((line) => /\b100d?vh\b/.test(line) && !/^\s*(\/\/|\*)/.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );
  assert.deepEqual(wrong, []);
});
