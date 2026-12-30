import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";

import type { SyncBottomToolbarPayload } from "../src/services/native-ios-chrome/core.ts";
import {
  BOOK_DETAILS_MENU_ACTION,
  BOOK_DETAILS_NAV_ACTION,
  HOME_SHELF_MENU_ACTION,
  HOME_SHELF_MORE_NAV_ID,
  buildArrangeToolbarPayload,
  buildBookDetailsMoreMenu,
  buildBookDetailsToolbarPayload,
  buildHomeShelfMoreNavItem,
  dispatchBookDetailsNavAction,
  dispatchHomeShelfMenuAction,
  getActiveBottomToolbarKindForTests,
  hideBottomToolbar,
  resetNativeToolbarStateForTests,
  resolveBookDetailsCtaLabel,
  resolveBottomBarMutexState,
  setBottomToolbarTransportForTests,
  syncBottomToolbar,
  type ShelfSortMode,
  type ShelfViewMode,
} from "../src/services/native-ios-chrome/toolbar.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const zh = JSON.parse(read("src/i18n/zh.json")) as Record<string, string>;
const en = JSON.parse(read("src/i18n/en.json")) as Record<string, string>;

function makeT(table: Record<string, string>) {
  return (key: string, options?: Record<string, unknown>): string => {
    const template = table[key] ?? key;
    return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, name: string) => String(options?.[name] ?? ""));
  };
}

describe("native-toolbar BookDetails CTA copy across all 3 book states", () => {
  const tZh = makeT(zh);
  const tEn = makeT(en);

  it("renders start-reading copy for unread books", () => {
    assert.equal(resolveBookDetailsCtaLabel({ status: "unread", progress: 0 }, tZh), "开始阅读");
    assert.equal(resolveBookDetailsCtaLabel({ status: "unread", progress: 0 }, tEn), "Start reading");

    const payload = buildBookDetailsToolbarPayload({ status: "unread", progress: 0 }, tZh);
    assert.deepEqual(payload, {
      visible: true,
      kind: "prominentCta",
      label: "开始阅读",
      sfSymbol: "book.fill",
      disabled: false,
    });
  });

  it("renders progress-qualified continue copy for reading books (and plain continue at 0%)", () => {
    assert.equal(resolveBookDetailsCtaLabel({ status: "reading", progress: 42.4 }, tZh), "继续阅读 · 42%");
    assert.equal(resolveBookDetailsCtaLabel({ status: "reading", progress: 42.4 }, tEn), "Continue reading · 42%");
    assert.equal(resolveBookDetailsCtaLabel({ status: "reading", progress: 0 }, tZh), "继续阅读");
    assert.equal(resolveBookDetailsCtaLabel({ status: "reading", progress: 0.3 }, tEn), "Continue reading");
  });

  it("renders clean continue copy for finished books without redundant 100%", () => {
    assert.equal(resolveBookDetailsCtaLabel({ status: "finished", progress: 100 }, tZh), "继续阅读");
    assert.equal(resolveBookDetailsCtaLabel({ status: "finished", progress: 100 }, tEn), "Continue reading");
    assert.equal(resolveBookDetailsCtaLabel({ status: "finished", progress: 0 }, tZh), "继续阅读");
  });
});

describe("native-toolbar BookDetails top-bar UIMenu & action dispatch", () => {
  it("builds inline action and destructive delete groups and dispatches all actions", () => {
    const menu = buildBookDetailsMoreMenu({
      prepareBook: "整理这本书",
      editInfo: "编辑信息",
      deleteBook: "删除这本书",
    }, [[{ id: "prepare:all", label: "整理整本书", hint: "第 1–364 章" }]]);

    assert.equal(menu.length, 2);
    assert.equal(menu[0].inline, true);
    assert.deepEqual(
      menu[0].children?.map((n) => n.id),
      ["prepare", BOOK_DETAILS_MENU_ACTION.EDIT_INFO],
    );
    assert.equal(menu[1].inline, true);
    assert.equal(menu[1].children?.[0]?.id, BOOK_DETAILS_MENU_ACTION.DELETE);
    assert.equal(menu[1].children?.[0]?.destructive, true);

    const log: string[] = [];
    const handlers = {
      onBack: () => log.push("back"),
      onPrepareRow: (id: string) => log.push(id),
      onEditInfo: () => log.push("edit"),
      onDelete: () => log.push("delete"),
    };

    assert.equal(dispatchBookDetailsNavAction({ actionId: BOOK_DETAILS_NAV_ACTION.BACK }, handlers), true);
    assert.equal(
      dispatchBookDetailsNavAction(
        { actionId: BOOK_DETAILS_NAV_ACTION.MORE, menuItemId: "prepare:all" },
        handlers,
      ),
      true,
    );
    assert.equal(
      dispatchBookDetailsNavAction(
        { actionId: BOOK_DETAILS_NAV_ACTION.MORE, menuItemId: BOOK_DETAILS_MENU_ACTION.EDIT_INFO },
        handlers,
      ),
      true,
    );
    assert.equal(
      dispatchBookDetailsNavAction(
        { actionId: BOOK_DETAILS_NAV_ACTION.MORE, menuItemId: BOOK_DETAILS_MENU_ACTION.DELETE },
        handlers,
      ),
      true,
    );
    assert.equal(dispatchBookDetailsNavAction({ actionId: "sync" }, handlers), false);
    assert.deepEqual(log, ["back", "prepare:all", "edit", "delete"]);
  });
});

describe("native-toolbar Home P2-1 shelf UIMenu & persistence callbacks", () => {
  const labels = {
    moreActions: "更多操作",
    sortLabel: "书的排序",
    sortRecent: "最近更新",
    sortManual: "手动排序",
    columnsLabel: "书架列数",
    columnsThree: "3 列",
    columnsTwo: "2 列",
    columnsList: "列表",
    arrange: "调整顺序",
    arrangeDone: "完成",
  };

  it("builds checked sort/view items and arrange availability accurately", () => {
    const normal = buildHomeShelfMoreNavItem({
      sortMode: "manual",
      viewMode: "grid2",
      arranging: false,
      arrangeable: true,
      hasBooks: true,
      labels,
    });
    assert.equal(normal.id, HOME_SHELF_MORE_NAV_ID);
    assert.equal(normal.sfSymbol, "ellipsis");
    assert.equal(normal.menu?.length, 3);

    const sortGroup = normal.menu![0].children!;
    assert.equal(sortGroup.find((n) => n.id === HOME_SHELF_MENU_ACTION.SORT_RECENT)?.checked, false);
    assert.equal(sortGroup.find((n) => n.id === HOME_SHELF_MENU_ACTION.SORT_MANUAL)?.checked, true);

    const viewGroup = normal.menu![1].children!;
    assert.equal(viewGroup.find((n) => n.id === HOME_SHELF_MENU_ACTION.VIEW_GRID3)?.checked, false);
    assert.equal(viewGroup.find((n) => n.id === HOME_SHELF_MENU_ACTION.VIEW_GRID2)?.checked, true);
    assert.equal(viewGroup.find((n) => n.id === HOME_SHELF_MENU_ACTION.VIEW_LIST)?.checked, false);

    const arrangeStart = normal.menu![2].children![0];
    assert.equal(arrangeStart.id, HOME_SHELF_MENU_ACTION.ARRANGE_START);
    assert.equal(arrangeStart.disabled, false);

    // Filtered shelf disables starting arrange.
    const filtered = buildHomeShelfMoreNavItem({
      sortMode: "recent",
      viewMode: "list",
      arranging: false,
      arrangeable: false,
      hasBooks: true,
      labels,
    });
    assert.equal(filtered.menu![2].children![0].disabled, true);

    // Active arrange mode offers a checked Done action.
    const activeArrange = buildHomeShelfMoreNavItem({
      sortMode: "recent",
      viewMode: "grid3",
      arranging: true,
      arrangeable: true,
      hasBooks: true,
      labels,
    });
    assert.equal(activeArrange.menu![2].children![0].id, HOME_SHELF_MENU_ACTION.ARRANGE_DONE);
    assert.equal(activeArrange.menu![2].children![0].checked, true);
  });

  it("persists sort and view changes through menu callbacks and toggles arrange mode", () => {
    const storage = new Map<string, string>();
    let sortMode: ShelfSortMode = "recent";
    let viewMode: ShelfViewMode = "grid3";
    let arranging = false;

    const handlers = {
      onSortChange: (next: ShelfSortMode) => {
        sortMode = next;
        storage.set("library-sort-mode", next);
      },
      onViewModeChange: (next: ShelfViewMode) => {
        viewMode = next;
        storage.set("library-view-mode", next);
      },
      onStartArrange: () => {
        arranging = true;
      },
      onFinishArrange: () => {
        arranging = false;
      },
    };

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.SORT_MANUAL },
        handlers,
      ),
      true,
    );
    assert.equal(sortMode, "manual");
    assert.equal(storage.get("library-sort-mode"), "manual");

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.VIEW_LIST },
        handlers,
      ),
      true,
    );
    assert.equal(viewMode, "list");
    assert.equal(storage.get("library-view-mode"), "list");

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.VIEW_GRID2 },
        handlers,
      ),
      true,
    );
    assert.equal(viewMode, "grid2");
    assert.equal(storage.get("library-view-mode"), "grid2");

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.SORT_RECENT },
        handlers,
      ),
      true,
    );
    assert.equal(sortMode, "recent");
    assert.equal(storage.get("library-sort-mode"), "recent");

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.ARRANGE_START },
        handlers,
      ),
      true,
    );
    assert.equal(arranging, true);

    assert.equal(
      dispatchHomeShelfMenuAction(
        { actionId: HOME_SHELF_MORE_NAV_ID, menuItemId: HOME_SHELF_MENU_ACTION.ARRANGE_DONE },
        handlers,
      ),
      true,
    );
    assert.equal(arranging, false);

    // Unrelated top-bar action (e.g. import / avatar) returns false.
    assert.equal(dispatchHomeShelfMenuAction({ actionId: "import" }, handlers), false);
  });
});

describe("native-toolbar Arrange mode <-> TabBar mutual exclusion state machine", () => {
  it("never shows both native arrangeBar and TabBar simultaneously across all states", () => {
    for (const nativeChrome of [false, true]) {
      for (const isNarrow of [false, true]) {
        for (const isShelfWorkspace of [false, true]) {
          for (const arranging of [false, true]) {
            for (const arrangeable of [false, true]) {
              const state = resolveBottomBarMutexState({
                nativeChrome,
                isNarrow,
                isShelfWorkspace,
                arranging,
                arrangeable,
              });
              assert.equal(
                state.showArrangeToolbar && state.showTabBar,
                false,
                `mutex violated for ${JSON.stringify({ nativeChrome, isNarrow, isShelfWorkspace, arranging, arrangeable })}`,
              );
            }
          }
        }
      }
    }
  });

  it("transitions cleanly between TabBar and arrangeBar and auto-recovers on abnormal exits", () => {
    // Normal compact iOS shelf: TabBar shown, arrangeBar hidden.
    assert.deepEqual(
      resolveBottomBarMutexState({
        nativeChrome: true,
        isNarrow: true,
        isShelfWorkspace: true,
        arranging: false,
        arrangeable: true,
      }),
      { showArrangeToolbar: false, showTabBar: true },
    );

    // Enter arrange mode: arrangeBar shown, TabBar hidden.
    assert.deepEqual(
      resolveBottomBarMutexState({
        nativeChrome: true,
        isNarrow: true,
        isShelfWorkspace: true,
        arranging: true,
        arrangeable: true,
      }),
      { showArrangeToolbar: true, showTabBar: false },
    );

    // Abnormal exit 1: switching to another workspace while arranging restores TabBar.
    assert.deepEqual(
      resolveBottomBarMutexState({
        nativeChrome: true,
        isNarrow: true,
        isShelfWorkspace: false,
        arranging: true,
        arrangeable: true,
      }),
      { showArrangeToolbar: false, showTabBar: true },
    );

    // Abnormal exit 2: filter/search makes shelf non-arrangeable -> restores TabBar.
    assert.deepEqual(
      resolveBottomBarMutexState({
        nativeChrome: true,
        isNarrow: true,
        isShelfWorkspace: true,
        arranging: true,
        arrangeable: false,
      }),
      { showArrangeToolbar: false, showTabBar: true },
    );

    // Non-iOS narrow layout keeps Web TabBar always and never uses native arrangeBar.
    assert.deepEqual(
      resolveBottomBarMutexState({
        nativeChrome: false,
        isNarrow: true,
        isShelfWorkspace: true,
        arranging: true,
        arrangeable: true,
      }),
      { showArrangeToolbar: false, showTabBar: true },
    );
  });
});

describe("native-toolbar IPC deduplication & owner-kind isolation", () => {
  let sent: SyncBottomToolbarPayload[];

  beforeEach(() => {
    resetNativeToolbarStateForTests();
    sent = [];
    setBottomToolbarTransportForTests((payload) => {
      sent.push(payload);
    });
  });

  it("deduplicates identical toolbar syncs and isolates cross-route cleanup hides", async () => {
    const arrange = buildArrangeToolbarPayload("完成");
    assert.equal(await syncBottomToolbar(arrange), true);
    assert.equal(await syncBottomToolbar(arrange), false);
    assert.equal(sent.length, 1);
    assert.equal(getActiveBottomToolbarKindForTests(), "arrangeBar");

    // Navigating to BookDetails claims `prominentCta`.
    const cta = buildBookDetailsToolbarPayload({ status: "reading", progress: 65 }, makeT(zh));
    assert.equal(await syncBottomToolbar(cta), true);
    assert.equal(sent.length, 2);
    assert.equal(sent[1].kind, "prominentCta");
    assert.equal(sent[1].label, "继续阅读 · 65%");
    assert.equal(getActiveBottomToolbarKindForTests(), "prominentCta");

    // Stale unmount cleanup from Home (`arrangeBar`) must NOT hide BookDetails's `prominentCta`.
    assert.equal(await hideBottomToolbar("arrangeBar"), false);
    assert.equal(sent.length, 2);
    assert.equal(getActiveBottomToolbarKindForTests(), "prominentCta");

    // Matching owner hide dismisses `prominentCta` exactly once.
    assert.equal(await hideBottomToolbar("prominentCta"), true);
    assert.equal(await hideBottomToolbar("prominentCta"), false);
    assert.equal(sent.length, 3);
    assert.equal(sent[2].visible, false);
    assert.equal(sent[2].kind, "prominentCta");
    assert.equal(getActiveBottomToolbarKindForTests(), null);
  });
});

describe("native-toolbar Swift & page wiring invariants", () => {
  it("implements NativeToolbarModule with reader zero-glass guard, prominentGlass, and TabBar mutex", () => {
    const swift = read("src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeToolbarModule.swift");
    assert.match(swift, /@objc\(NativeToolbarModule\)/);
    assert.match(swift, /@objc public func syncBottomToolbar\(_ invoke: Invoke\)/);
    assert.match(swift, /GlassSurface\.buttonConfiguration\(/);
    assert.match(swift, /coordinator\.toolbarClearanceProvider\s*=/);
    assert.match(swift, /coordinator\.toolbarSnapshotProvider\s*=/);
    assert.match(swift, /registerDrawerFadeView\(container\)/);
    assert.match(swift, /mode == "reader"/);
    assert.match(swift, /setNativeTabBarVisible\(false/);
    assert.match(swift, /try plugin\.trigger\("toolbarAction"/);
    assert.match(swift, /UIScrollEdgeElementContainerInteraction/);
  });

  it("wires BookDetails and Home to native nav bar, UIMenu, and bottom toolbar without breaking non-iOS", () => {
    const bookDetails = read("src/pages/BookDetails.tsx");
    assert.match(bookDetails, /setRouteNavBarOverride\("details"/);
    assert.match(bookDetails, /buildBookDetailsMoreMenu\(/);
    assert.match(bookDetails, /syncBottomToolbar\(buildBookDetailsToolbarPayload\(/);
    assert.match(bookDetails, /hideBottomToolbar\("prominentCta"\)/);
    assert.match(bookDetails, /createEdgeBackGestureBridge\(\)/);
    assert.match(bookDetails, /open=\{!nativeChrome && isNarrow && moreOpen\}/);
    assert.match(bookDetails, /\{!nativeChrome && isNarrow && \(/);

    const home = read("src/pages/Home.tsx");
    assert.match(home, /setHomeExtraTrailingItems\(/);
    assert.match(home, /buildHomeShelfMoreNavItem\(/);
    assert.match(home, /resolveBottomBarMutexState\(/);
    assert.match(home, /syncBottomToolbar\(buildArrangeToolbarPayload\(/);
    assert.match(home, /hideBottomToolbar\("arrangeBar"\)/);
    assert.match(home, /\{!useNativePhoneShelfChrome && \(/);
    assert.match(home, /\{bottomBarMutex\.showTabBar && \(/);
  });
});
