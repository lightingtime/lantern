import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  DRAWER_CHROME_FADE_SPAN,
  drawerChromeFadeAlpha,
} from "../src/components/phone-drawer-motion.ts";
import {
  buildNativeTabBarPayload,
  COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE,
  compactNativeTabBarWorkspaces,
  DEFAULT_NATIVE_WORKSPACES,
  drawerRelocatedWorkspace,
  getActiveWorkspaceFilter,
  hideNativeTabBar,
  publishActiveWorkspaceFilter,
  resetNativeTabBarStateForTests,
  resolveActiveWorkspaceTabId,
  subscribeActiveWorkspaceFilter,
  syncNativeTabBar,
  WORKSPACE_SF_SYMBOLS,
} from "../src/services/native-ios-chrome/tab-bar.ts";

const DICT: Record<string, string> = {
  "nav.library": "首页",
  "nav.learn": "生词本",
  "sidebar.notes": "笔记",
  "sidebar.qa": "讨论",
  "nav.stats": "阅读记录",
  "nav.search": "搜索与命令",
  "palette.placeholder": "搜书、单词、笔记，或输入命令",
};
const t = (key: string) => DICT[key] ?? key;

test("drawerChromeFadeAlpha matches smoothstep 1 -> 0 across the first 30% of drawer travel", () => {
  assert.equal(DRAWER_CHROME_FADE_SPAN, 0.3);
  assert.equal(drawerChromeFadeAlpha(0), 1);
  assert.equal(drawerChromeFadeAlpha(-0.25), 1);
  assert.equal(drawerChromeFadeAlpha(Number.NaN), 1);
  assert.equal(drawerChromeFadeAlpha(0.15), 0.5);
  assert.equal(drawerChromeFadeAlpha(0.3), 0);
  assert.equal(drawerChromeFadeAlpha(0.6), 0);
  assert.equal(drawerChromeFadeAlpha(1), 0);
  assert.equal(drawerChromeFadeAlpha(1.4), 0);

  // Monotonically non-increasing across [0, 1] and mirrors Swift's DrawerGestureBridge curve.
  let prev = 1;
  for (let i = 0; i <= 100; i += 1) {
    const f = i / 100;
    const alpha = drawerChromeFadeAlpha(f);
    assert.ok(alpha <= prev + 1e-9, `alpha increased at f=${f}: ${prev} -> ${alpha}`);
    const u = Math.min(1, Math.max(0, f / 0.3));
    const expected = Math.round((1 - u * u * (3 - 2 * u)) * 10000) / 10000;
    assert.equal(alpha, expected);
    prev = alpha;
  }
});

test("resolveActiveWorkspaceTabId maps shelf sub-filters to Home and preserves other workspaces", () => {
  assert.equal(resolveActiveWorkspaceTabId("all"), "all");
  assert.equal(resolveActiveWorkspaceTabId("reading"), "all");
  assert.equal(resolveActiveWorkspaceTabId("finished"), "all");
  assert.equal(resolveActiveWorkspaceTabId("collection:classics"), "all");
  assert.equal(resolveActiveWorkspaceTabId("vocab"), "vocab");
  assert.equal(resolveActiveWorkspaceTabId("notes"), "notes");
  assert.equal(resolveActiveWorkspaceTabId("qa"), "qa");
  assert.equal(resolveActiveWorkspaceTabId("stats"), "stats");
});

test("compact native tab bar omits single configurable workspace (stats) to fit 4+UISearchTab without More", () => {
  assert.equal(COMPACT_NATIVE_TAB_BAR_OMITTED_WORKSPACE, "stats");

  const compactList = compactNativeTabBarWorkspaces(DEFAULT_NATIVE_WORKSPACES);
  assert.deepEqual(
    compactList.map((w) => w.filter),
    ["all", "vocab", "notes", "qa"],
  );
  const relocated = drawerRelocatedWorkspace(DEFAULT_NATIVE_WORKSPACES);
  assert.equal(relocated?.filter, "stats");
  assert.equal(relocated?.labelKey, "nav.stats");

  // Swapping the omitted constant works cleanly without editing any other list.
  assert.deepEqual(
    compactNativeTabBarWorkspaces(DEFAULT_NATIVE_WORKSPACES, "qa").map((w) => w.filter),
    ["all", "vocab", "notes", "stats"],
  );
  assert.equal(drawerRelocatedWorkspace(DEFAULT_NATIVE_WORKSPACES, "qa")?.filter, "qa");
});

test("buildNativeTabBarPayload emits 4 compact items by default and all 5 items for regular iPad width", () => {
  const compactNoBadge = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "reading",
    dueForReviewCount: 0,
    translate: t,
    compact: true,
  });

  assert.equal(compactNoBadge.visible, true);
  assert.equal(compactNoBadge.activeId, "all");
  assert.equal(compactNoBadge.minimizeOnScroll, true);
  assert.equal(compactNoBadge.searchTitle, "搜索与命令");
  assert.equal(compactNoBadge.searchPlaceholder, "搜书、单词、笔记，或输入命令");
  assert.equal(compactNoBadge.items.length, 4);
  assert.deepEqual(
    compactNoBadge.items.map((item) => item.id),
    ["all", "vocab", "notes", "qa"],
  );
  for (const item of compactNoBadge.items) {
    assert.equal(item.sfSymbol, WORKSPACE_SF_SYMBOLS[item.id]);
    assert.ok(item.sfSymbol.length > 0);
    assert.equal(item.badgeDot, false);
  }

  // Relocated workspace activeId ("stats") is still reported accurately while compact bar keeps 4 items.
  const compactOnStats = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "stats",
    dueForReviewCount: 12,
    translate: t,
    compact: true,
  });
  assert.equal(compactOnStats.activeId, "stats");
  assert.deepEqual(
    compactOnStats.items.map((item) => [item.id, item.badgeDot]),
    [
      ["all", false],
      ["vocab", true],
      ["notes", false],
      ["qa", false],
    ],
  );

  // Regular iPad width (`compact: false`) keeps all 5 workspaces + UISearchTab.
  const regularIpad = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "stats",
    dueForReviewCount: 5,
    translate: t,
    compact: false,
  });
  assert.equal(regularIpad.items.length, 5);
  assert.deepEqual(
    regularIpad.items.map((item) => item.id),
    ["all", "vocab", "notes", "qa", "stats"],
  );
});

test("active workspace filter store notifies PhoneDrawer and deduplicates unchanged writes", () => {
  resetNativeTabBarStateForTests();
  assert.equal(getActiveWorkspaceFilter(), "all");
  let notifications = 0;
  const unsub = subscribeActiveWorkspaceFilter(() => {
    notifications += 1;
  });

  publishActiveWorkspaceFilter("all");
  assert.equal(notifications, 0);

  publishActiveWorkspaceFilter("stats");
  assert.equal(getActiveWorkspaceFilter(), "stats");
  assert.equal(notifications, 1);

  publishActiveWorkspaceFilter("stats");
  assert.equal(notifications, 1);

  unsub();
  publishActiveWorkspaceFilter("vocab");
  assert.equal(notifications, 1);
});

test("syncNativeTabBar and hideNativeTabBar deduplicate payloads and stay inert outside iOS", async () => {
  resetNativeTabBarStateForTests();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const fakeInvoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
  };

  const payload = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "all",
    dueForReviewCount: 3,
    translate: t,
    compact: true,
  });

  // Non-iOS (desktop / Android / browser): zero invocations.
  assert.equal(await syncNativeTabBar(payload, fakeInvoke, () => false), false);
  assert.equal(await hideNativeTabBar(fakeInvoke, () => false), false);
  assert.equal(calls.length, 0);

  // First iOS sync sends `sync_tab_bar`.
  assert.equal(await syncNativeTabBar(payload, fakeInvoke, () => true), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "sync_tab_bar");
  assert.equal(calls[0].args?.visible, true);
  assert.equal(calls[0].args?.activeId, "all");

  // Identical payload is deduplicated.
  assert.equal(await syncNativeTabBar({ ...payload }, fakeInvoke, () => true), false);
  assert.equal(calls.length, 1);

  // Switching tab sends one update.
  const nextPayload = buildNativeTabBarPayload({
    visible: true,
    activeFilter: "notes",
    dueForReviewCount: 3,
    translate: t,
    compact: true,
  });
  assert.equal(await syncNativeTabBar(nextPayload, fakeInvoke, () => true), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args?.activeId, "notes");

  // Unmount hides native tab bar once and deduplicates repeated hide calls.
  assert.equal(await hideNativeTabBar(fakeInvoke, () => true), true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args?.visible, false);
  assert.equal(await hideNativeTabBar(fakeInvoke, () => true), false);
  assert.equal(calls.length, 3);
});

test("N2 wiring contracts across TabBar, PhoneDrawer, NativeTabBarModule, and iOS smoke driver", () => {
  const tabBarSrc = readFileSync("src/components/TabBar.tsx", "utf8");
  const drawerSrc = readFileSync("src/components/PhoneDrawer.tsx", "utf8");
  const swiftSrc = readFileSync(
    "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeTabBarModule.swift",
    "utf8",
  );
  const smokeSrc = readFileSync("scripts/e2e-ios-smoke-driver.js", "utf8");

  // Default workspace descriptors stay aligned with src/components/workspaces.ts.
  const workspacesSrc = readFileSync("src/components/workspaces.ts", "utf8");
  for (const ws of DEFAULT_NATIVE_WORKSPACES) {
    assert.match(
      workspacesSrc,
      new RegExp(`filter:\\s*"${ws.filter}"[^\\n]*labelKey:\\s*"${ws.labelKey.replace(".", "\\.")}"`),
    );
  }

  // TabBar suppresses Web bar & edge-fade on iOS while keeping non-iOS Web TabBar intact.
  assert.match(tabBarSrc, /isNativeChromeActive\(\)/);
  assert.match(tabBarSrc, /var\(--native-tabbar-clearance/);
  assert.match(tabBarSrc, /if \(nativeChrome\) return null;/);
  assert.match(tabBarSrc, /edge-fade-bottom/);
  assert.match(tabBarSrc, /publishActiveWorkspaceFilter\(activeFilter\)/);

  // PhoneDrawer renders the relocated compact workspace entry at the top (iOS native chrome only),
  // routes via requestLibraryAction, and drives DrawerGestureBridge("drawer").
  assert.match(drawerSrc, /drawerRelocatedWorkspace\(WORKSPACES\)/);
  assert.match(drawerSrc, /data-drawer-workspace=\{relocatedWorkspace\.filter\}/);
  assert.match(drawerSrc, /requestLibraryAction\(\{ type: "filter", filter: relocatedWorkspace\.filter \}\)/);
  assert.match(drawerSrc, /sendDrawerGestureMessage\(\{\s*channel:\s*"drawer",\s*t:\s*"lock"/);
  assert.match(drawerSrc, /sendDrawerGestureMessage\(\{\s*channel:\s*"drawer",\s*t:\s*"progress"/);
  assert.match(drawerSrc, /sendDrawerGestureMessage\(\{\s*channel:\s*"drawer",\s*t:\s*"settle"/);
  assert.match(drawerSrc, /sendDrawerGestureMessage\(\{\s*channel:\s*"drawer",\s*t:\s*"state",\s*open:\s*true/);
  assert.match(drawerSrc, /sendDrawerGestureMessage\(\{\s*channel:\s*"drawer",\s*t:\s*"state",\s*open:\s*false/);

  // NativeTabBarModule registers via N1's NSClassFromString discovery + UISearchTab + IME guard + relocated tab return.
  assert.match(swiftSrc, /@objc\(NativeTabBarModule\)/);
  assert.match(swiftSrc, /ChromeOverlayModule/);
  assert.match(swiftSrc, /@objc public func syncTabBar\(_ invoke: Invoke\)/);
  assert.match(swiftSrc, /UISearchTab/);
  assert.match(swiftSrc, /automaticallyActivatesSearch = true/);
  assert.match(swiftSrc, /compactTabIdentifiers/);
  assert.match(swiftSrc, /shouldSelectTab/);
  assert.match(swiftSrc, /setMinimizeOnScroll/);
  assert.match(swiftSrc, /markedTextRange != nil/);
  assert.match(swiftSrc, /registerDrawerFadeView\(coordinator\.tabBarController\.view\)/);

  // iOS smoke driver verifies native TabBar via inspect_native_chrome while retaining Web fallback.
  assert.match(smokeSrc, /plugin:lantern-ios\|inspect_native_chrome/);
  assert.match(smokeSrc, /NativeTabBarModule/);
  assert.match(smokeSrc, /readerZeroGlassEnforced/);
});

test("the edge-back reset leaves the Home bar faded while the settings drawer is open", () => {
  const dir = "src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources";
  const coordinator = readFileSync(`${dir}/NativeChromeCoordinator.swift`, "utf8");
  const bridge = readFileSync(`${dir}/DrawerGestureBridge.swift`, "utf8");
  // Same view on both tracks, so the last one to write would win.
  assert.match(coordinator, /registerDrawerFadeView\(navBarContainer\)/);
  assert.match(coordinator, /registerEdgeBackFadeView\(navBarContainer\)/);
  const direct = bridge.slice(bridge.indexOf("func applyDirectProgress"), bridge.indexOf("func applySettingsSwipeFrame"));
  const edgeBack = direct.slice(direct.indexOf("case .edgeBack:"), direct.indexOf("case .settingsSwipe:"));
  assert.match(edgeBack, /guard let view = box\.view, !isHeldByOpenDrawer\(view\) else \{ continue \}/);
  assert.match(bridge, /isDrawerOpen && drawerFadeViews\.contains/);
});

test("the Home bar redraws its buttons when the theme changes", () => {
  const nav = readFileSync("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeNavBarModule.swift", "utf8");
  const theme = nav.slice(nav.indexOf("func themeDidChange("), nav.indexOf("func overlaySuppressionDidChange("));
  assert.match(theme, /refreshAppearance\(\)[\s\S]*rebuildAllItems\(\)/);
});
