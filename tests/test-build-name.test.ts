import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isRelease, nameProblem, overlay, packagedBuild, removeOldTestBundles, testPlist } from "../scripts/tauri.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("only commands that package an app get a test name", () => {
  assert.deepEqual(packagedBuild(["build", "--debug"]), { platform: "desktop", at: 1 });
  assert.deepEqual(packagedBuild(["ios", "build", "--", "x"]), { platform: "ios", at: 2 });
  assert.deepEqual(packagedBuild(["android", "build"]), { platform: "android", at: 2 });
  // `run` builds a packaged app and installs it on a device.
  assert.deepEqual(packagedBuild(["ios", "run"]), { platform: "ios", at: 2 });
  assert.deepEqual(packagedBuild(["android", "run"]), { platform: "android", at: 2 });
  for (const args of [[], ["bundle"], ["dev"], ["ios", "dev"], ["ios", "xcode-script"], ["signer", "generate"]]) {
    assert.equal(packagedBuild(args), null, args.join(" "));
  }
});

test("a Mac test build carries 测试版, the version and the build in its name", () => {
  const config = overlay("desktop", "4.3.0", "2154");
  assert.equal(config.productName, "Lantern 测试版 4.3.0 (2154)");
  assert.equal(config.plugins.lantern.testBuild, "测试版 4.3.0 (2154)");
  assert.equal(config.identifier, undefined);
});

test("a Mac test build is an app of its own, away from the released app's data", () => {
  const config = overlay("desktop", "4.3.0", "2154", { mac: true, plist: "/tmp/Info.plist" });
  assert.equal(config.identifier, "com.klaragraff.lantern.test");
  assert.deepEqual(config.bundle.fileAssociations, []);
  assert.equal(config.bundle.macOS.infoPlist, "/tmp/Info.plist");
  assert.match(testPlist("desktop", "4.3.0"), /<key>NSUbiquitousContainers<\/key><dict\/>/);
  // The iPhone keeps the released app's identifier: another needs a new App ID.
  assert.equal(overlay("ios", "4.3.0", "2154", { plist: "x" }).identifier, undefined);
});

test("the text copied for an AI client names the entry its JSON does", () => {
  for (const locale of ["en", "zh"]) {
    const prompt = JSON.parse(read(`src/i18n/${locale}.json`))["settings.mcp.setupPrompt"];
    assert.match(prompt, /\{\{name\}\}/);
    assert.doesNotMatch(prompt, /\blantern\b/);
  }
});

test("an iPhone test build puts 测试版 first on the Home Screen and keeps Xcode's names", () => {
  const config = overlay("ios", "4.3.0", "2154", { plist: "/tmp/Info.plist" });
  assert.equal(config.productName, undefined);
  assert.equal(config.bundle.iOS.infoPlist, "/tmp/Info.plist");
  assert.match(testPlist("ios", "4.3.0"), /<key>CFBundleDisplayName<\/key><string>测试版 4\.3\.0<\/string>/);
});

test("a build without a test name stops, unless it is a release", () => {
  const named = JSON.stringify(overlay("desktop", "4.3.0", "2154"));
  assert.match(nameProblem({}), /npm run tauri build/);
  assert.match(nameProblem({ TAURI_CONFIG: '{"version":"1.0.0"}' }), /npm run tauri build/);
  assert.equal(nameProblem({ TAURI_CONFIG: named }), null);
  assert.equal(nameProblem({ GITHUB_ACTIONS: "true" }), null);
  assert.equal(nameProblem({ LANTERN_BUILD_CHANNEL: "stable" }), null);
  assert.equal(isRelease({ CI: "1" }), false);
});

test("the released app keeps its plain name in every checked-in file", () => {
  const config = JSON.parse(read("src-tauri/tauri.conf.json"));
  assert.equal(config.productName, "Lantern");
  assert.equal(config.identifier, "com.klaragraff.lantern");
  assert.equal(config.plugins.lantern, undefined);
  assert.match(config.build.beforeBuildCommand, /^node scripts\/tauri\.mjs check-name && /);
  assert.match(config.build.beforeBundleCommand, /^node scripts\/tauri\.mjs check-name$/);
  // An interrupted iPhone test build could leave its name here.
  assert.doesNotMatch(read("src-tauri/gen/apple/lantern_iOS/Info.plist"), /CFBundleDisplayName|测试版/);
});

test("every release workflow refuses a test build", () => {
  const count = (file: string) => read(file).split("scripts/check-release-app.sh ").length - 1;
  assert.equal(count(".github/workflows/release.yml"), 2, "macOS and Windows");
  assert.equal(count(".github/workflows/android-build.yml"), 1);
  assert.equal(count(".github/workflows/ios-testflight.yml"), 2, "unsigned check and upload");
});

test("nothing installs an update without the one guarded check", () => {
  const files = readdirSync(path.join(root, "src-tauri/src"), { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".rs"))
    .map((file) => ({ file: file.replaceAll("\\", "/"), text: read(`src-tauri/src/${file}`) }));
  // Only an `Update` from the plugin can install, and only `fetch_update` gets one.
  const uses = files.filter(({ text }) => /\.updater\(\)/.test(text));
  assert.deepEqual(uses.map(({ file }) => file), ["platform/update/desktop.rs"]);
  assert.equal(uses[0].text.split(".updater()").length, 2);
  assert.match(uses[0].text, /async fn fetch_update\([^{]*\{\s*if super::test_build\(\)\.is_some\(\) \{\s*return Ok\(None\);\s*\}\s*let updater = app\s*\.updater\(\)/);
  assert.match(uses[0].text, /pub async fn install\([^{]*\{\s*let dir = stage_dir\(app\)\?;\s*let update = fetch_update\(app\)/);
});

test("check-release-app.sh passes a release and fails a test build or an unmarked file", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lantern-release-name-"));
  try {
    const run = (content: string) => {
      const file = path.join(dir, "app");
      writeFileSync(file, content);
      return spawnSync("bash", [path.join(root, "scripts/check-release-app.sh"), file]).status;
    };
    assert.equal(run("\0\0lantern-build-name:release\0"), 0);
    assert.equal(run("\0\0lantern-build-name:测试版 4.3.0 (2154)\0"), 1);
    assert.equal(run("\0\0"), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new test build removes only earlier test bundles", () => {
  const target = mkdtempSync(path.join(tmpdir(), "lantern-bundles-"));
  try {
    const dir = path.join(target, "aarch64-apple-darwin/release/bundle/macos");
    mkdirSync(path.join(dir, "Lantern 测试版 4.2.0 (1).app/Contents"), { recursive: true });
    mkdirSync(path.join(dir, "Lantern.app"));
    removeOldTestBundles(target);
    assert.deepEqual(readdirSync(dir), ["Lantern.app"]);
    removeOldTestBundles(path.join(target, "missing"));
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
});
