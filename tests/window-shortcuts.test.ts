import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { capabilitiesFor, type PlatformId } from "../src/services/platform.ts";

const read = (file: string) => readFileSync(file, "utf8");
const compile = (source: string) => ts.transpile(source, {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
});

function shortcuts(os: PlatformId) {
  const calls: string[] = [];
  const exports = { handleWindowShortcut: (_event: object) => false };
  runInNewContext(compile(read("src/services/window-shortcuts.ts")), {
    exports,
    require: () => ({
      platform: capabilitiesFor(os),
      getCurrentWebviewWindow: () => ({ minimize: async () => { calls.push("minimize"); } }),
    }),
  });
  const key = {
    code: "KeyM", ctrlKey: true,
    preventDefault() { calls.push("prevent"); },
    stopPropagation() { calls.push("stop"); },
  };
  return { handleWindowShortcut: exports.handleWindowShortcut, key, calls };
}

test("Ctrl+M targets the current window only on desktops without a menu", () => {
  for (const os of ["windows", "linux", "macos", "ios", "android", "unknown"] as const) {
    const { handleWindowShortcut, key, calls } = shortcuts(os);
    for (const extra of [{ ctrlKey: false }, { altKey: true }, { metaKey: true }, { shiftKey: true },
      { isComposing: true }, { defaultPrevented: true }, ...[..."ZYXCVAF"].map(k => ({ code: "Key" + k }))]) {
      assert.equal(handleWindowShortcut({ ...key, ...extra }), false);
    }
    handleWindowShortcut(key);
    assert.deepEqual(calls, os === "windows" || os === "linux" ? ["minimize", "prevent", "stop"] : []);
  }
  assert.match(read("src/main.tsx"), /window.addEventListener\("keydown", handleWindowShortcut, true\)/);
});

test("Ctrl+M in the focused book document runs before reader bindings", () => {
  const source = read("src/pages/reader/useReaderInteractions.ts");
  const listener = source.match(/doc\.addEventListener\("keydown",[\s\S]*?\n    \}\);/)?.[0];
  assert.ok(listener);
  for (const os of ["windows", "linux"] as const) {
    const { handleWindowShortcut, key, calls } = shortcuts(os);
    runInNewContext(compile(listener), {
      handleWindowShortcut,
      doc: { addEventListener: (_: string, callback: (event: object) => void) => callback(key) },
    });
    assert.deepEqual(calls, ["minimize", "prevent", "stop"]);
  }
});

test("General keeps log access on every desktop and replaces Windows File → Exit", () => {
  const general = read("src/components/settings/GeneralSettings.tsx");
  for (const os of ["windows", "linux", "macos", "ios", "android"] as const) {
    const caps = capabilitiesFor(os);
    assert.equal(caps.hasFileReveal, ["windows", "linux", "macos"].includes(os));
    assert.equal(caps.hasSettingsQuit, os === "windows");
  }
  assert.match(general, /platform.hasFileReveal && \(\s*<Row\s+title=\{t\("settings.diagnostics.revealLogs"\)\}[\s\S]*?invoke\("reveal_logs"\)/);
  assert.match(general, /platform.hasSettingsQuit && \(\s*<Row\s+title=\{t\("settings.general.quit"\)\}[\s\S]*?invoke\("quit_app"\)/);
});

test("GTK editing shortcuts operate on the focused document only when WebKit handles them", () => {
  for (const os of ["linux", "windows", "macos"] as const) {
    const { handleWindowShortcut, key, calls } = shortcuts(os);
    const target = {
      isContentEditable: true,
      ownerDocument: { execCommand(command: string) { calls.push(command); return command === "undo"; } },
    };
    assert.equal(handleWindowShortcut({ ...key, target, code: "KeyZ" }), os === "linux");
    assert.equal(handleWindowShortcut({ ...key, target, code: "KeyY" }), false);
    assert.deepEqual(calls, os === "linux" ? ["undo", "prevent", "stop", "redo"] : []);
  }
});
