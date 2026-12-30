/**
 * Native iOS Liquid Glass floating bottom toolbar bridge, `BookDetails` CTA &
 * top-bar `…` `UIMenu` helpers, `Home` P2-1 shelf `…` `UIMenu` builder, and
 * Arrange-mode <-> `UITabBar` mutual exclusion state machine (M2 N5).
 *
 * Completely inert outside iOS (`isNativeChromeActive() === false`).
 */

import { isPrepareRow, type PrepareRow } from "../../utils/prepareRows.ts";
import { buildPrepareBookNode } from "./menus.ts";
import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type MenuNodePayload,
  type NativeChromeEventMap,
  type NavItemPayload,
  type SyncBottomToolbarPayload,
} from "./core.ts";

export type BottomToolbarKind = SyncBottomToolbarPayload["kind"];
export type BookCtaStatus = "reading" | "finished" | "unread";
export type ShelfSortMode = "recent" | "manual";
export type ShelfViewMode = "grid2" | "grid3" | "list";

export interface BookDetailsCtaBook {
  status: BookCtaStatus;
  progress: number;
}

export type TranslateFn = (key: string, options?: Record<string, unknown>) => string;

export const BOOK_DETAILS_NAV_ACTION = {
  BACK: "back",
  MORE: "more",
} as const;

export const BOOK_DETAILS_MENU_ACTION = {
  EDIT_INFO: "edit-info",
  DELETE: "delete",
} as const;

export const HOME_SHELF_MORE_NAV_ID = "more" as const;

export const HOME_SHELF_MENU_ACTION = {
  SORT_RECENT: "sort:recent",
  SORT_MANUAL: "sort:manual",
  VIEW_GRID3: "view:grid3",
  VIEW_GRID2: "view:grid2",
  VIEW_LIST: "view:list",
  ARRANGE_START: "arrange:start",
  ARRANGE_DONE: "arrange:done",
} as const;

// ── BookDetails CTA & Top-Bar `…` Menu ───────────────────────────────────

/**
 * Resolves the primary reading CTA copy across all 3 book states:
 * - `unread` (0% progress): "开始阅读" / "Start reading"
 * - `reading` (> 0%): "继续阅读 · 42%" (or "继续阅读" when rounded progress is 0%)
 * - `finished`: "继续阅读" / "Continue reading" (omits redundant "· 100%")
 */
export function resolveBookDetailsCtaLabel(
  book: BookDetailsCtaBook,
  t: TranslateFn,
): string {
  if (book.status === "finished") {
    return t("bookDetails.continueReading");
  }
  const percent = Math.round(Number.isFinite(book.progress) ? book.progress : 0);
  if (percent > 0) {
    return t("bookDetails.continueWithProgress", { percent: Math.min(100, percent) });
  }
  if (book.status === "reading") {
    return t("bookDetails.continueReading");
  }
  return t("bookDetails.startReading");
}

/** Builds the `prominentCta` wire payload for `BookDetails`'s floating glass pill. */
export function buildBookDetailsToolbarPayload(
  book: BookDetailsCtaBook,
  t: TranslateFn,
): SyncBottomToolbarPayload {
  return {
    visible: true,
    kind: "prominentCta",
    label: resolveBookDetailsCtaLabel(book, t),
    sfSymbol: "book.fill",
    disabled: false,
  };
}

export interface BookDetailsMoreMenuLabels {
  prepareBook: string;
  editInfo: string;
  deleteBook: string;
}

/** Builds the native top-right `…` `UIMenu` replacing `BookDetails`'s Web BottomSheet. */
export function buildBookDetailsMoreMenu(
  labels: BookDetailsMoreMenuLabels,
  prepareRows: PrepareRow[][],
): MenuNodePayload[] {
  return [
    {
      id: "group-actions",
      title: "",
      inline: true,
      children: [
        buildPrepareBookNode(labels.prepareBook, prepareRows),
        {
          id: BOOK_DETAILS_MENU_ACTION.EDIT_INFO,
          title: labels.editInfo,
          sfSymbol: "pencil",
        },
      ],
    },
    {
      id: "group-danger",
      title: "",
      inline: true,
      children: [
        {
          id: BOOK_DETAILS_MENU_ACTION.DELETE,
          title: labels.deleteBook,
          sfSymbol: "trash",
          destructive: true,
        },
      ],
    },
  ];
}

export interface BookDetailsNavActionHandlers {
  onBack: () => void;
  onPrepareRow: (rowId: string) => void;
  onEditInfo: () => void;
  onDelete: () => void;
}

/** Dispatches a `navAction` event from `BookDetails`'s native top bar. */
export function dispatchBookDetailsNavAction(
  event: NativeChromeEventMap["navAction"],
  handlers: BookDetailsNavActionHandlers,
): boolean {
  if (event.actionId === BOOK_DETAILS_NAV_ACTION.BACK) {
    handlers.onBack();
    return true;
  }
  if (event.actionId !== BOOK_DETAILS_NAV_ACTION.MORE) {
    return false;
  }
  if (event.menuItemId && isPrepareRow(event.menuItemId)) {
    handlers.onPrepareRow(event.menuItemId);
    return true;
  }
  switch (event.menuItemId) {
    case BOOK_DETAILS_MENU_ACTION.EDIT_INFO:
      handlers.onEditInfo();
      return true;
    case BOOK_DETAILS_MENU_ACTION.DELETE:
      handlers.onDelete();
      return true;
    default:
      return false;
  }
}

// ── Home P2-1 Shelf `…` `UIMenu` ─────────────────────────────────────────

export interface BuildHomeShelfMoreNavItemParams {
  sortMode: ShelfSortMode;
  viewMode: ShelfViewMode;
  arranging: boolean;
  arrangeable: boolean;
  hasBooks: boolean;
  labels: {
    moreActions: string;
    sortLabel: string;
    sortRecent: string;
    sortManual: string;
    columnsLabel: string;
    columnsThree: string;
    columnsTwo: string;
    columnsList: string;
    arrange: string;
    arrangeDone: string;
  };
}

/**
 * Builds the P2-1 shelf `…` native `UIMenu` button injected into Home's
 * native top bar (only while the shelf tab is active):
 * - Sort: recently updated / manual order
 * - View: 3 columns / 2 columns / list
 * - Arrange: start reorder (or finish reorder when already active)
 */
export function buildHomeShelfMoreNavItem(
  params: BuildHomeShelfMoreNavItemParams,
): NavItemPayload {
  const { sortMode, viewMode, arranging, arrangeable, hasBooks, labels } = params;
  const menu: MenuNodePayload[] = [
    {
      id: "group-sort",
      title: labels.sortLabel,
      inline: true,
      children: [
        {
          id: HOME_SHELF_MENU_ACTION.SORT_RECENT,
          title: labels.sortRecent,
          sfSymbol: "clock",
          checked: sortMode === "recent",
        },
        {
          id: HOME_SHELF_MENU_ACTION.SORT_MANUAL,
          title: labels.sortManual,
          sfSymbol: "list.number",
          checked: sortMode === "manual",
        },
      ],
    },
    {
      id: "group-view",
      title: labels.columnsLabel,
      inline: true,
      children: [
        {
          id: HOME_SHELF_MENU_ACTION.VIEW_GRID3,
          title: labels.columnsThree,
          sfSymbol: "square.grid.3x3",
          checked: viewMode === "grid3",
        },
        {
          id: HOME_SHELF_MENU_ACTION.VIEW_GRID2,
          title: labels.columnsTwo,
          sfSymbol: "square.grid.2x2",
          checked: viewMode === "grid2",
        },
        {
          id: HOME_SHELF_MENU_ACTION.VIEW_LIST,
          title: labels.columnsList,
          sfSymbol: "list.bullet",
          checked: viewMode === "list",
        },
      ],
    },
    {
      id: "group-arrange",
      title: "",
      inline: true,
      children: [
        arranging
          ? {
              id: HOME_SHELF_MENU_ACTION.ARRANGE_DONE,
              title: labels.arrangeDone,
              sfSymbol: "checkmark",
              checked: true,
            }
          : {
              id: HOME_SHELF_MENU_ACTION.ARRANGE_START,
              title: labels.arrange,
              sfSymbol: "arrow.up.arrow.down",
              disabled: !arrangeable || !hasBooks,
            },
      ],
    },
  ];

  return {
    id: HOME_SHELF_MORE_NAV_ID,
    sfSymbol: "ellipsis",
    accessibilityLabel: labels.moreActions,
    menu,
  };
}

export interface HomeShelfMenuActionHandlers {
  onSortChange: (mode: ShelfSortMode) => void;
  onViewModeChange: (mode: ShelfViewMode) => void;
  onStartArrange: () => void;
  onFinishArrange: () => void;
}

/** Dispatches a `navAction` event from Home's P2-1 shelf `…` `UIMenu`. */
export function dispatchHomeShelfMenuAction(
  event: NativeChromeEventMap["navAction"],
  handlers: HomeShelfMenuActionHandlers,
): boolean {
  if (event.actionId !== HOME_SHELF_MORE_NAV_ID) return false;
  switch (event.menuItemId) {
    case HOME_SHELF_MENU_ACTION.SORT_RECENT:
      handlers.onSortChange("recent");
      return true;
    case HOME_SHELF_MENU_ACTION.SORT_MANUAL:
      handlers.onSortChange("manual");
      return true;
    case HOME_SHELF_MENU_ACTION.VIEW_GRID3:
      handlers.onViewModeChange("grid3");
      return true;
    case HOME_SHELF_MENU_ACTION.VIEW_GRID2:
      handlers.onViewModeChange("grid2");
      return true;
    case HOME_SHELF_MENU_ACTION.VIEW_LIST:
      handlers.onViewModeChange("list");
      return true;
    case HOME_SHELF_MENU_ACTION.ARRANGE_START:
      handlers.onStartArrange();
      return true;
    case HOME_SHELF_MENU_ACTION.ARRANGE_DONE:
      handlers.onFinishArrange();
      return true;
    default:
      return false;
  }
}

// ── Arrange Mode <-> TabBar Mutual Exclusion State Machine ───────────────

export interface BottomBarMutexInput {
  nativeChrome: boolean;
  isNarrow: boolean;
  isShelfWorkspace: boolean;
  arranging: boolean;
  arrangeable: boolean;
}

export interface BottomBarMutexState {
  showArrangeToolbar: boolean;
  showTabBar: boolean;
}

/**
 * Resolves the strict mutual exclusion between Home's compact bottom
 * `UITabBar` and the native floating "Done" arrange bar.
 * Guarantees `!(showArrangeToolbar && showTabBar)` in every reachable state.
 */
export function resolveBottomBarMutexState(
  input: BottomBarMutexInput,
): BottomBarMutexState {
  if (!input.nativeChrome) {
    return {
      showArrangeToolbar: false,
      showTabBar: input.isNarrow,
    };
  }
  if (!input.isNarrow) {
    return {
      showArrangeToolbar: false,
      showTabBar: false,
    };
  }
  const showArrangeToolbar =
    input.isShelfWorkspace && input.arranging && input.arrangeable;
  return {
    showArrangeToolbar,
    showTabBar: !showArrangeToolbar,
  };
}

/** Builds the `arrangeBar` wire payload for Home's floating "Done" glass pill. */
export function buildArrangeToolbarPayload(label: string): SyncBottomToolbarPayload {
  return {
    visible: true,
    kind: "arrangeBar",
    label,
    sfSymbol: "checkmark",
    disabled: false,
  };
}

// ── Deduplicated Control-Channel Bridge & Event Multiplexer ──────────────

type BottomToolbarTransport = (payload: SyncBottomToolbarPayload) => Promise<void> | void;
type ToolbarActionHandler = (event: NativeChromeEventMap["toolbarAction"]) => void;

let activeToolbarKind: BottomToolbarKind | null = null;
let lastSentKey: string | null = null;
let customTransport: BottomToolbarTransport | null = null;

function normalizeToolbarPayload(
  payload: SyncBottomToolbarPayload,
): SyncBottomToolbarPayload {
  const out: SyncBottomToolbarPayload = {
    visible: Boolean(payload.visible),
    kind: payload.kind,
    label: payload.label ?? "",
    disabled: Boolean(payload.disabled),
  };
  if (payload.sfSymbol) out.sfSymbol = payload.sfSymbol;
  return out;
}

/**
 * Sends `sync_bottom_toolbar` only when the serialized payload changed, with
 * owner-kind isolation so a late unmount hide from one screen cannot dismiss
 * another screen's active toolbar.
 */
export async function syncBottomToolbar(
  payload: SyncBottomToolbarPayload,
): Promise<boolean> {
  if (!customTransport && !isNativeChromeActive()) return false;
  const normalized = normalizeToolbarPayload(payload);

  if (!normalized.visible) {
    if (activeToolbarKind !== null && activeToolbarKind !== normalized.kind) {
      return false;
    }
    activeToolbarKind = null;
  } else {
    activeToolbarKind = normalized.kind;
  }

  const key = JSON.stringify(normalized);
  if (key === lastSentKey) return false;
  lastSentKey = key;

  if (customTransport) {
    await customTransport(normalized);
    return true;
  }

  await invokeNativeChrome("sync_bottom_toolbar", {
    visible: normalized.visible,
    kind: normalized.kind,
    label: normalized.label,
    sfSymbol: normalized.sfSymbol ?? null,
    disabled: Boolean(normalized.disabled),
  }).catch(() => {});
  return true;
}

/**
 * Safely hides the bottom toolbar owned by `kind` (or whichever kind is
 * currently active when `kind` is omitted). Safe to call in cleanup effects.
 */
export async function hideBottomToolbar(
  kind?: BottomToolbarKind,
): Promise<boolean> {
  if (kind && activeToolbarKind !== null && activeToolbarKind !== kind) {
    return false;
  }
  const targetKind = kind ?? activeToolbarKind ?? "arrangeBar";
  return syncBottomToolbar({
    visible: false,
    kind: targetKind,
    label: "",
    disabled: false,
  });
}

const actionHandlers = new Set<ToolbarActionHandler>();
let unlistenNativeToolbarAction: (() => void) | null = null;
let listenerRequested = false;

function ensureToolbarActionListener(): void {
  if (listenerRequested || !isNativeChromeActive()) return;
  listenerRequested = true;
  void addNativeChromeListener("toolbarAction", (event) => {
    for (const handler of [...actionHandlers]) {
      handler(event);
    }
  }).then((stop) => {
    if (actionHandlers.size === 0) {
      listenerRequested = false;
      stop();
    } else {
      unlistenNativeToolbarAction = stop;
    }
  });
}

export function subscribeNativeToolbarAction(
  handler: ToolbarActionHandler,
): () => void {
  actionHandlers.add(handler);
  ensureToolbarActionListener();
  return () => {
    actionHandlers.delete(handler);
    if (actionHandlers.size === 0) {
      unlistenNativeToolbarAction?.();
      unlistenNativeToolbarAction = null;
      listenerRequested = false;
    }
  };
}

// ── Test Hooks ───────────────────────────────────────────────────────────

export function setBottomToolbarTransportForTests(
  transport: BottomToolbarTransport | null,
): void {
  customTransport = transport;
}

export function getActiveBottomToolbarKindForTests(): BottomToolbarKind | null {
  return activeToolbarKind;
}

export function resetNativeToolbarStateForTests(): void {
  activeToolbarKind = null;
  lastSentKey = null;
  customTransport = null;
  actionHandlers.clear();
  unlistenNativeToolbarAction?.();
  unlistenNativeToolbarAction = null;
  listenerRequested = false;
}
