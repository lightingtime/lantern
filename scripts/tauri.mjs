#!/usr/bin/env node
// `npm run tauri`: the Tauri CLI, with every packaged build named as a test
// build unless it is a release (docs/guide/verification.md § Test builds).
//
//   npm run tauri build -- --bundles app    → Lantern 测试版 4.3.0 (2154).app
//   npm run tauri ios build -- …            → 「测试版 4.3.0」 on the Home Screen
//
// The name reaches Tauri as a `--config` overlay. Its `plugins.lantern.testBuild`
// is compiled into the app (src-tauri/build.rs, platform/update/mod.rs): it turns
// the updater off and puts the name in Settings → About. Runs on GitHub Actions
// and builds with LANTERN_BUILD_CHANNEL=stable go through untouched, and
// scripts/check-release-app.sh fails a release that carries a test name.
//
// `npx tauri build` skips this file, so `beforeBuildCommand` and
// `beforeBundleCommand` run `node scripts/tauri.mjs check-name`, which stops an unnamed build.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IOS_PLIST = path.join(ROOT, "src-tauri/gen/apple/lantern_iOS/Info.plist");
const TEST_NAME = "Lantern 测试版";

export function isRelease(env) {
  return env.GITHUB_ACTIONS === "true" || env.LANTERN_BUILD_CHANNEL === "stable";
}

/** Where the overlay goes and for which platform, or null when nothing is packaged. */
export function packagedBuild(args) {
  // Not `bundle`: it wraps whatever binary is lying there, which may be one that
  // opens the released app's library. Unnamed, it stops at `check-name`.
  if (args[0] === "build") return { platform: "desktop", at: 1 };
  if ((args[0] === "ios" || args[0] === "android") && (args[1] === "build" || args[1] === "run")) return { platform: args[0], at: 2 };
  return null;
}

/** `mac`: a desktop build on a Mac, which is packaged as an app of its own. */
export function overlay(platform, version, build, { mac = false, plist } = {}) {
  const config = { plugins: { lantern: { testBuild: `测试版 ${version} (${build})` } } };
  if (platform === "desktop") {
    config.productName = `${TEST_NAME} ${version} (${build})`;
    // The updater archive needs the release signing key.
    config.bundle = { createUpdaterArtifacts: false };
  }
  if (platform === "desktop" && mac) {
    // Its own data folder beside the released app's, never the real library.
    config.identifier = "com.klaragraff.lantern.test";
    // Finder must keep opening books in the released app.
    config.bundle.fileAssociations = [];
    config.bundle.macOS = { infoPlist: plist };
  }
  // The iPhone cuts long names, so 「测试版」 comes first there. productName
  // stays: Xcode names the .app and its binary after it.
  if (platform === "ios") config.bundle = { iOS: { infoPlist: plist } };
  return config;
}

/** Keys that only a plist can set; Tauri lays it over src-tauri/Info.plist. */
export function testPlist(platform, version) {
  const keys = platform === "ios"
    ? `<key>CFBundleDisplayName</key><string>测试版 ${version}</string>`
    // Takes back the released app's iCloud container.
    : "<key>NSUbiquitousContainers</key><dict/>";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${keys}</dict></plist>
`;
}

/** What `check-name` says about a build, or null when it may go on. */
export function nameProblem(env) {
  if (isRelease(env)) return null;
  const config = JSON.parse(env.TAURI_CONFIG || "{}");
  if (config.plugins?.lantern?.testBuild) return null;
  return "This build would be called plain Lantern, like the released app. Use `npm run tauri build -- …` instead of `npx tauri build …`: it names the build 「Lantern 测试版 <version> (<build>)」. See docs/guide/verification.md § Test builds.";
}

/** Commits up to HEAD, so a newer build has a higher number; the short hash in a shallow clone. */
function buildNumber() {
  const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout?.trim() ?? "";
  return git("rev-parse", "--is-shallow-repository") === "false"
    ? git("rev-list", "--count", "HEAD")
    : git("rev-parse", "--short", "HEAD") || "local";
}

/** Each test build has its own file name, so the last one no longer overwrites the one before. */
export function removeOldTestBundles(target) {
  if (!existsSync(target)) return;
  const triples = readdirSync(target, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  for (const base of ["", ...triples]) {
    for (const profile of ["debug", "release"]) {
      for (const kind of ["macos", "dmg", "nsis"]) {
        const dir = path.join(target, base, profile, "bundle", kind);
        if (!existsSync(dir)) continue;
        for (const name of readdirSync(dir)) {
          if (name.startsWith(TEST_NAME)) rmSync(path.join(dir, name), { recursive: true, force: true });
        }
      }
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "check-name") {
    const problem = nameProblem(process.env);
    if (problem) console.error(problem);
    process.exit(problem ? 1 : 0);
  }

  const target = isRelease(process.env) || args.includes("--help") ? null : packagedBuild(args);
  let cleanUp = () => {};
  if (target) {
    const version = JSON.parse(readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8")).version;
    const mac = target.platform === "desktop" && process.platform === "darwin";
    let plist;
    if (mac || target.platform === "ios") {
      const dir = mkdtempSync(path.join(tmpdir(), "lantern-test-name-"));
      plist = path.join(dir, "Info.plist");
      writeFileSync(plist, testPlist(target.platform, version));
      // Tauri writes the iPhone's merged plist back into the checked-in file;
      // left there, the test name would go into the next build too.
      const before = target.platform === "ios" ? readFileSync(IOS_PLIST) : null;
      cleanUp = () => {
        if (before) writeFileSync(IOS_PLIST, before);
        rmSync(dir, { recursive: true, force: true });
      };
    }
    if (target.platform === "desktop") {
      removeOldTestBundles(path.resolve(process.env.CARGO_TARGET_DIR ?? path.join(ROOT, "src-tauri/target")));
    }
    const config = overlay(target.platform, version, buildNumber(), { mac, plist });
    console.log(`test build: ${config.productName ?? config.plugins.lantern.testBuild}`);
    // Right after the subcommand: a later `--config` still wins, and anything
    // behind `--` belongs to cargo.
    args.splice(target.at, 0, "--config", JSON.stringify(config));
  }

  const child = spawn(process.execPath, [path.join(ROOT, "node_modules/@tauri-apps/cli/tauri.js"), ...args], { stdio: "inherit" });
  // Ctrl-C reaches the child too; stay alive to clean up after it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
  child.on("exit", (code, signal) => {
    cleanUp();
    process.exit(code ?? 128 + (constants.signals[signal] ?? 1));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
