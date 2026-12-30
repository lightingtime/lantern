/**
 * M2 N3 · Native iOS context menus (with P5-1 cover lift preview), simple
 * `Select` pull-down `UIMenu`, and system `UIAlertController` bridge.
 *
 * Completely inert outside iOS (`platform.hasNativeChrome === false`) and
 * unconditionally disabled on `/reader/*` routes to preserve the reader's
 * zero-glass visual invariant.
 */

import {
  addNativeChromeListener,
  invokeNativeChrome,
  isNativeChromeActive,
  type AlertActionPayload,
  type AlertTextFieldPayload,
  type ChromeRect,
  type MenuNodePayload,
  type PresentAlertPayload,
  type PresentContextMenuPayload,
} from "./core.ts";
import { isPrepareRow, type PrepareRow } from "../../utils/prepareRows.ts";

export interface NativeMenuResult {
  requestId: string;
  actionId: string | null;
  inputText?: string;
}

export interface SelectOptionLike {
  value: string;
  label: string;
  group?: string;
  description?: string;
}

export interface BookMenuCollection {
  id: string;
  name: string;
}

export interface BuildBookContextMenuParams {
  bookStatus: string;
  statusLabel: string;
  collections: readonly BookMenuCollection[];
  activeCollectionId?: string;
  hasOpenInNewWindow?: boolean;
  /** The lines of 「整理这本书」, in groups; none hides it. */
  prepareRows?: PrepareRow[][];
  hasArrange?: boolean;
  hasEmbeddingIndex?: boolean;
  labels: {
    openInNewWindow: string;
    viewDetails: string;
    prepareBook: string;
    arrange: string;
    currentlyReading: string;
    markFinished: string;
    markUnread: string;
    editInfo: string;
    aiIndex: string;
    addToCollection: string;
    noCollections: string;
    newCollection: string;
    removeFromCollection: string;
    deleteBook: string;
  };
}

export interface BookContextMenuDispatchHandlers {
  onClose: () => void;
  onOpenInNewWindow?: () => void;
  onViewDetails: () => void;
  onPrepareRow?: (rowId: string) => void;
  onArrange?: () => void;
  onMarkReading: () => void | Promise<void>;
  onMarkFinished: () => void | Promise<void>;
  onMarkUnread: () => void | Promise<void>;
  onEditInfo: () => void;
  onManageIndex: () => void;
  onAddToCollection: (collectionId: string) => void | Promise<void>;
  onCreateCollection: (name: string) => void | Promise<void>;
  onRemoveFromCollection: () => void | Promise<void>;
  onDelete: () => void;
  promptNewCollection: () => Promise<string | null>;
}

export interface ConfirmAlertParams {
  title: string;
  description?: string;
  primaryLabel: string;
  danger?: boolean;
  secondaryLabel: string;
  tertiaryLabel?: string;
}

export interface ConfirmAlertHandlers {
  onPrimary: () => void;
  onSecondary: () => void;
  onTertiary?: () => void;
}

/** Max option count for using native pull-down `UIMenu` instead of a scrollable sheet. */
export const NATIVE_SIMPLE_SELECT_MAX_OPTIONS = 15;
/** Max option description length before preferring a multi-line `BottomSheet`. */
export const NATIVE_SIMPLE_SELECT_MAX_DESCRIPTION_LEN = 60;

export const BOOK_MENU_ACTION = {
  OPEN_NEW_WINDOW: "open-new-window",
  VIEW_DETAILS: "view-details",
  ARRANGE: "arrange",
  MARK_READING: "mark-reading",
  MARK_FINISHED: "mark-finished",
  MARK_UNREAD: "mark-unread",
  EDIT_INFO: "edit-info",
  MANAGE_INDEX: "manage-index",
  COLLECTION_PREFIX: "collection:",
  COLLECTION_NEW: "collection-new",
  REMOVE_FROM_COLLECTION: "remove-from-collection",
  DELETE: "delete",
} as const;

export const CONFIRM_ALERT_ACTION = {
  PRIMARY: "primary",
  SECONDARY: "secondary",
  TERTIARY: "tertiary",
} as const;

export const NEW_COLLECTION_ALERT_ACTION = {
  CANCEL: "cancel",
  CREATE: "create",
} as const;

// ── Active & Reader Zero-Glass Guard ─────────────────────────────────────

export function isReaderPathname(pathname?: string): boolean {
  const current =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  return current.startsWith("/reader");
}

/** True only inside iOS Tauri WebView outside `/reader/*`. */
export function shouldUseNativeMenus(pathname?: string): boolean {
  return isNativeChromeActive() && !isReaderPathname(pathname);
}

/** Measures an element's viewport rect once, falling back to a 1×1 point rect. */
export function measureElementRect(
  element: Pick<Element, "getBoundingClientRect"> | null | undefined,
  fallbackPoint?: { x: number; y: number },
): ChromeRect {
  if (element) {
    const rect = element.getBoundingClientRect();
    if (
      Number.isFinite(rect.left) &&
      Number.isFinite(rect.top) &&
      rect.width > 0 &&
      rect.height > 0
    ) {
      return {
        x: Math.round(rect.left * 100) / 100,
        y: Math.round(rect.top * 100) / 100,
        width: Math.round(rect.width * 100) / 100,
        height: Math.round(rect.height * 100) / 100,
      };
    }
  }
  return {
    x: fallbackPoint?.x ?? 0,
    y: fallbackPoint?.y ?? 0,
    width: 1,
    height: 1,
  };
}

// ── Request / Response Multiplexer (`menuResult`) ────────────────────────

export interface NativeMenuTransport {
  isActive: () => boolean;
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  subscribe: (handler: (payload: NativeMenuResult) => void) => Promise<() => void>;
}

const defaultTransport: NativeMenuTransport = {
  isActive: () => shouldUseNativeMenus(),
  invoke: (command, args) => invokeNativeChrome(command, args),
  subscribe: (handler) =>
    addNativeChromeListener("menuResult", (payload) => {
      handler({
        requestId: payload.requestId,
        actionId: payload.actionId ?? null,
        inputText: payload.inputText,
      });
    }),
};

let transport: NativeMenuTransport = defaultTransport;
let requestCounter = 0;
let activeRequestId: string | null = null;
let listenerReadyPromise: Promise<void> | null = null;
let listenerCleanup: (() => void) | null = null;
const pendingRequests = new Map<string, (result: NativeMenuResult) => void>();

function nextRequestId(prefix: "menu" | "alert"): string {
  requestCounter += 1;
  return `${prefix}-${requestCounter}`;
}

function handleMenuResult(payload: NativeMenuResult): void {
  const resolve = pendingRequests.get(payload.requestId);
  if (!resolve) return;
  pendingRequests.delete(payload.requestId);
  resolve({
    requestId: payload.requestId,
    actionId: payload.actionId ?? null,
    inputText: payload.inputText,
  });
}

async function ensureResultListener(): Promise<void> {
  if (!listenerReadyPromise) {
    listenerReadyPromise = transport
      .subscribe(handleMenuResult)
      .then((cleanup) => {
        listenerCleanup = cleanup;
      })
      .catch(() => {
        listenerReadyPromise = null;
      });
  }
  await listenerReadyPromise;
}

/**
 * Resolves any older pending requests with `null` before dispatching a new
 * interactive menu/alert, mirroring Swift's single-instance mutual exclusion
 * so rapid consecutive gestures can never cross `requestId`s.
 */
function supersedePendingRequests(): void {
  if (pendingRequests.size === 0) return;
  const stale = [...pendingRequests.entries()];
  pendingRequests.clear();
  for (const [requestId, resolve] of stale) {
    resolve({ requestId, actionId: null });
  }
}

export async function presentNativeContextMenu(
  options: Omit<PresentContextMenuPayload, "requestId">,
): Promise<NativeMenuResult> {
  const requestId = nextRequestId("menu");
  if (!transport.isActive() || options.nodes.length === 0) {
    return { requestId, actionId: null };
  }

  activeRequestId = requestId;
  supersedePendingRequests();
  await ensureResultListener();
  if (activeRequestId !== requestId) {
    return { requestId, actionId: null };
  }

  return new Promise<NativeMenuResult>((resolve) => {
    pendingRequests.set(requestId, resolve);
    void transport
      .invoke("present_context_menu", {
        requestId,
        anchorRect: options.anchorRect,
        coverPath: options.coverPath ?? null,
        title: options.title ?? null,
        author: options.author ?? null,
        nodes: options.nodes,
      })
      .catch(() => {
        if (pendingRequests.delete(requestId)) {
          resolve({ requestId, actionId: null });
        }
      });
  });
}

export async function presentNativeAlert(
  options: Omit<PresentAlertPayload, "requestId">,
): Promise<NativeMenuResult> {
  const requestId = nextRequestId("alert");
  if (!transport.isActive() || options.actions.length === 0) {
    return { requestId, actionId: null };
  }

  activeRequestId = requestId;
  supersedePendingRequests();
  await ensureResultListener();
  if (activeRequestId !== requestId) {
    return { requestId, actionId: null };
  }

  return new Promise<NativeMenuResult>((resolve) => {
    pendingRequests.set(requestId, resolve);
    void transport
      .invoke("present_alert", {
        requestId,
        title: options.title,
        message: options.message ?? null,
        actions: options.actions,
        textField: options.textField ?? null,
      })
      .catch(() => {
        if (pendingRequests.delete(requestId)) {
          resolve({ requestId, actionId: null });
        }
      });
  });
}

// ── Book Context Menu Tree Builder & Action Dispatcher ───────────────────

/** 「整理这本书」 as a submenu, each line with its numbers under it. */
export function buildPrepareBookNode(title: string, groups: PrepareRow[][]): MenuNodePayload {
  return {
    id: "prepare",
    title,
    sfSymbol: "book.closed",
    children: groups.map((rows, index) => ({
      id: `prepare-group-${index}`,
      title: "",
      inline: true,
      children: rows.map(({ id, label, hint }) => ({ id, title: label, subtitle: hint })),
    })),
  };
}

export function buildBookContextMenuNodes(
  params: BuildBookContextMenuParams,
): MenuNodePayload[] {
  const {
    bookStatus,
    statusLabel,
    collections,
    activeCollectionId,
    hasOpenInNewWindow,
    prepareRows = [],
    hasArrange,
    hasEmbeddingIndex,
    labels,
  } = params;

  const primaryChildren: MenuNodePayload[] = [];
  if (hasOpenInNewWindow) {
    primaryChildren.push({
      id: BOOK_MENU_ACTION.OPEN_NEW_WINDOW,
      title: labels.openInNewWindow,
      sfSymbol: "macwindow.badge.plus",
    });
  }
  primaryChildren.push({
    id: BOOK_MENU_ACTION.VIEW_DETAILS,
    title: labels.viewDetails,
    sfSymbol: "info.circle",
  });
  if (prepareRows.length > 0) {
    primaryChildren.push(buildPrepareBookNode(labels.prepareBook, prepareRows));
  }
  if (hasArrange) {
    primaryChildren.push({
      id: BOOK_MENU_ACTION.ARRANGE,
      title: labels.arrange,
      sfSymbol: "arrow.up.arrow.down",
    });
  }

  const statusChildren: MenuNodePayload[] = [];
  if (bookStatus !== "reading") {
    statusChildren.push({
      id: BOOK_MENU_ACTION.MARK_READING,
      title: labels.currentlyReading,
      sfSymbol: "book",
    });
  }
  if (bookStatus !== "finished") {
    statusChildren.push({
      id: BOOK_MENU_ACTION.MARK_FINISHED,
      title: labels.markFinished,
      sfSymbol: "checkmark.circle",
    });
  }
  if (bookStatus !== "unread") {
    statusChildren.push({
      id: BOOK_MENU_ACTION.MARK_UNREAD,
      title: labels.markUnread,
      sfSymbol: "circle.dashed",
    });
  }

  const metadataChildren: MenuNodePayload[] = [
    {
      id: BOOK_MENU_ACTION.EDIT_INFO,
      title: labels.editInfo,
      sfSymbol: "pencil",
    },
  ];
  if (hasEmbeddingIndex) {
    metadataChildren.push({
      id: BOOK_MENU_ACTION.MANAGE_INDEX,
      title: labels.aiIndex,
      sfSymbol: "cylinder.split.1x2",
    });
  }

  const collectionSubmenuChildren: MenuNodePayload[] = [];
  if (collections.length === 0) {
    collectionSubmenuChildren.push({
      id: "collections-empty",
      title: labels.noCollections,
      disabled: true,
    });
  } else {
    for (const c of collections) {
      collectionSubmenuChildren.push({
        id: `${BOOK_MENU_ACTION.COLLECTION_PREFIX}${c.id}`,
        title: c.name,
        sfSymbol: "folder",
      });
    }
  }
  collectionSubmenuChildren.push({
    id: "collections-create-group",
    title: "",
    inline: true,
    children: [
      {
        id: BOOK_MENU_ACTION.COLLECTION_NEW,
        title: labels.newCollection,
        sfSymbol: "plus",
      },
    ],
  });

  const collectionGroupChildren: MenuNodePayload[] = [
    {
      id: "collections",
      title: labels.addToCollection,
      sfSymbol: "folder.badge.plus",
      children: collectionSubmenuChildren,
    },
  ];
  if (activeCollectionId) {
    collectionGroupChildren.push({
      id: BOOK_MENU_ACTION.REMOVE_FROM_COLLECTION,
      title: labels.removeFromCollection,
      sfSymbol: "folder.badge.minus",
    });
  }

  const sections: MenuNodePayload[] = [
    {
      id: "group-primary",
      title: statusLabel,
      inline: true,
      children: primaryChildren,
    },
  ];

  if (statusChildren.length > 0) {
    sections.push({
      id: "group-status",
      title: "",
      inline: true,
      children: statusChildren,
    });
  }

  sections.push(
    {
      id: "group-metadata",
      title: "",
      inline: true,
      children: metadataChildren,
    },
    {
      id: "group-collections",
      title: "",
      inline: true,
      children: collectionGroupChildren,
    },
    {
      id: "group-danger",
      title: "",
      inline: true,
      children: [
        {
          id: BOOK_MENU_ACTION.DELETE,
          title: labels.deleteBook,
          sfSymbol: "trash",
          destructive: true,
        },
      ],
    },
  );

  return sections;
}

export function buildNewCollectionAlertPayload(labels: {
  title: string;
  placeholder: string;
  cancel: string;
  confirm: string;
}): Omit<PresentAlertPayload, "requestId"> {
  const actions: AlertActionPayload[] = [
    { id: NEW_COLLECTION_ALERT_ACTION.CANCEL, title: labels.cancel, style: "cancel" },
    { id: NEW_COLLECTION_ALERT_ACTION.CREATE, title: labels.confirm, style: "default" },
  ];
  const textField: AlertTextFieldPayload = {
    placeholder: labels.placeholder,
    defaultValue: "",
    submitActionId: NEW_COLLECTION_ALERT_ACTION.CREATE,
  };
  return {
    title: labels.title,
    actions,
    textField,
  };
}

/** Prompts with a native `UIAlertController` text field and returns the trimmed name or `null`. */
export async function promptNewCollectionName(labels: {
  title: string;
  placeholder: string;
  cancel: string;
  confirm: string;
}): Promise<string | null> {
  const result = await presentNativeAlert(buildNewCollectionAlertPayload(labels));
  if (result.actionId !== NEW_COLLECTION_ALERT_ACTION.CREATE) return null;
  const trimmed = (result.inputText ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function dispatchBookContextMenuAction(
  actionId: string | null,
  handlers: BookContextMenuDispatchHandlers,
): Promise<void> {
  if (!actionId) {
    handlers.onClose();
    return;
  }

  if (actionId.startsWith(BOOK_MENU_ACTION.COLLECTION_PREFIX)) {
    const collectionId = actionId.slice(BOOK_MENU_ACTION.COLLECTION_PREFIX.length);
    if (collectionId) {
      await handlers.onAddToCollection(collectionId);
    } else {
      handlers.onClose();
    }
    return;
  }

  if (handlers.onPrepareRow && isPrepareRow(actionId)) {
    handlers.onPrepareRow(actionId);
    return;
  }

  switch (actionId) {
    case BOOK_MENU_ACTION.OPEN_NEW_WINDOW:
      if (handlers.onOpenInNewWindow) {
        handlers.onOpenInNewWindow();
      } else {
        handlers.onClose();
      }
      return;
    case BOOK_MENU_ACTION.VIEW_DETAILS:
      handlers.onViewDetails();
      return;
    case BOOK_MENU_ACTION.ARRANGE:
      if (handlers.onArrange) {
        handlers.onArrange();
      } else {
        handlers.onClose();
      }
      return;
    case BOOK_MENU_ACTION.MARK_READING:
      await handlers.onMarkReading();
      return;
    case BOOK_MENU_ACTION.MARK_FINISHED:
      await handlers.onMarkFinished();
      return;
    case BOOK_MENU_ACTION.MARK_UNREAD:
      await handlers.onMarkUnread();
      return;
    case BOOK_MENU_ACTION.EDIT_INFO:
      handlers.onEditInfo();
      return;
    case BOOK_MENU_ACTION.MANAGE_INDEX:
      handlers.onManageIndex();
      return;
    case BOOK_MENU_ACTION.REMOVE_FROM_COLLECTION:
      await handlers.onRemoveFromCollection();
      return;
    case BOOK_MENU_ACTION.DELETE:
      handlers.onDelete();
      return;
    case BOOK_MENU_ACTION.COLLECTION_NEW: {
      const name = await handlers.promptNewCollection();
      if (name) {
        await handlers.onCreateCollection(name);
      } else {
        handlers.onClose();
      }
      return;
    }
    default:
      handlers.onClose();
  }
}

// ── Simple `Select` -> Native `UIMenu` Builder ───────────────────────────

/**
 * Simple selects (≤ 15 options, no long multi-line descriptions) use a native
 * Liquid Glass pull-down `UIMenu`; long pickers or richly-described model
 * lists stay on `BottomSheet` so the reader can scroll comfortably.
 */
export function isSimpleNativeSelect(options: readonly SelectOptionLike[]): boolean {
  if (options.length === 0 || options.length > NATIVE_SIMPLE_SELECT_MAX_OPTIONS) {
    return false;
  }
  return options.every(
    (item) => !item.description || item.description.length <= NATIVE_SIMPLE_SELECT_MAX_DESCRIPTION_LEN,
  );
}

export function buildSelectMenuNodes(
  options: readonly SelectOptionLike[],
  selectedValue: string,
): { nodes: MenuNodePayload[]; valueById: Map<string, string> } {
  const valueById = new Map<string, string>();
  const hasGroups = options.some((item) => Boolean(item.group));

  if (!hasGroups) {
    const nodes: MenuNodePayload[] = options.map((item, index) => {
      const id = `option:${index}`;
      valueById.set(id, item.value);
      return {
        id,
        title: item.label,
        subtitle: item.description,
        checked: item.value === selectedValue,
      };
    });
    return { nodes, valueById };
  }

  const sections: MenuNodePayload[] = [];
  let currentGroupKey: string | null = null;
  let currentChildren: MenuNodePayload[] = [];
  let groupIndex = 0;

  const flushSection = () => {
    if (currentChildren.length === 0) return;
    sections.push({
      id: `select-group:${groupIndex}`,
      title: currentGroupKey ?? "",
      inline: true,
      children: currentChildren,
    });
    groupIndex += 1;
    currentChildren = [];
  };

  options.forEach((item, index) => {
    const groupKey = item.group ?? "";
    if (currentGroupKey !== null && groupKey !== currentGroupKey) {
      flushSection();
    }
    currentGroupKey = groupKey;
    const id = `option:${index}`;
    valueById.set(id, item.value);
    currentChildren.push({
      id,
      title: item.label,
      subtitle: item.description,
      checked: item.value === selectedValue,
    });
  });
  flushSection();

  return { nodes: sections, valueById };
}

// ── `ConfirmDialog` -> Native `UIAlertController` Builder ────────────────

export function buildConfirmAlertPayload(
  params: ConfirmAlertParams,
): Omit<PresentAlertPayload, "requestId"> {
  const { title, description, primaryLabel, danger = false, secondaryLabel, tertiaryLabel } = params;
  const actions: AlertActionPayload[] = tertiaryLabel
    ? [
        {
          id: CONFIRM_ALERT_ACTION.PRIMARY,
          title: primaryLabel,
          style: danger ? "destructive" : "default",
        },
        {
          id: CONFIRM_ALERT_ACTION.SECONDARY,
          title: secondaryLabel,
          style: "default",
        },
        {
          id: CONFIRM_ALERT_ACTION.TERTIARY,
          title: tertiaryLabel,
          style: "cancel",
        },
      ]
    : [
        {
          id: CONFIRM_ALERT_ACTION.SECONDARY,
          title: secondaryLabel,
          style: "cancel",
        },
        {
          id: CONFIRM_ALERT_ACTION.PRIMARY,
          title: primaryLabel,
          style: danger ? "destructive" : "default",
        },
      ];

  return {
    title,
    message: description,
    actions,
  };
}

export function dispatchConfirmAlertResult(
  actionId: string | null,
  handlers: ConfirmAlertHandlers,
): void {
  switch (actionId) {
    case CONFIRM_ALERT_ACTION.PRIMARY:
      handlers.onPrimary();
      return;
    case CONFIRM_ALERT_ACTION.SECONDARY:
      handlers.onSecondary();
      return;
    case CONFIRM_ALERT_ACTION.TERTIARY:
      (handlers.onTertiary ?? handlers.onSecondary)();
      return;
    default:
      // External dismissal / cancellation matches `<Dialog onClose={onTertiary ?? onSecondary}>`.
      (handlers.onTertiary ?? handlers.onSecondary)();
  }
}

// ── Unit Test Hooks ──────────────────────────────────────────────────────

export function setNativeMenuTransportForTests(custom: NativeMenuTransport | null): void {
  listenerCleanup?.();
  listenerCleanup = null;
  listenerReadyPromise = null;
  pendingRequests.clear();
  requestCounter = 0;
  activeRequestId = null;
  transport = custom ?? defaultTransport;
}
