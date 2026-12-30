import assert from "node:assert/strict";
import test from "node:test";

import {
  BOOK_MENU_ACTION,
  CONFIRM_ALERT_ACTION,
  NATIVE_SIMPLE_SELECT_MAX_OPTIONS,
  NEW_COLLECTION_ALERT_ACTION,
  buildBookContextMenuNodes,
  buildConfirmAlertPayload,
  buildNewCollectionAlertPayload,
  buildSelectMenuNodes,
  dispatchBookContextMenuAction,
  dispatchConfirmAlertResult,
  isReaderPathname,
  isSimpleNativeSelect,
  measureElementRect,
  presentNativeAlert,
  presentNativeContextMenu,
  promptNewCollectionName,
  setNativeMenuTransportForTests,
  type NativeMenuResult,
} from "../src/services/native-ios-chrome/menus.ts";

const SAMPLE_LABELS = {
  openInNewWindow: "Open in New Window",
  viewDetails: "About this book",
  prepareBook: "Prepare this book",
  arrange: "Arrange Books",
  currentlyReading: "Currently Reading",
  markFinished: "Mark as Finished",
  markUnread: "Mark as Unread",
  editInfo: "Edit Info",
  aiIndex: "AI Index…",
  addToCollection: "Add to Collection",
  noCollections: "No collections yet",
  newCollection: "New Collection",
  removeFromCollection: "Remove from Collection",
  deleteBook: "Delete this book",
};

function createFakeTransport() {
  const invokes: Array<{ command: string; args: Record<string, unknown> }> = [];
  const invokeWaiters: Array<() => void> = [];
  let listener: ((payload: NativeMenuResult) => void) | null = null;
  let shouldReject = false;

  setNativeMenuTransportForTests({
    isActive: () => true,
    invoke: async (command, args) => {
      invokes.push({ command, args });
      while (invokeWaiters.length > 0) {
        invokeWaiters.shift()?.();
      }
      if (shouldReject) {
        throw new Error("native invoke failed");
      }
    },
    subscribe: async (handler) => {
      listener = handler;
      return () => {
        listener = null;
      };
    },
  });

  return {
    invokes,
    async waitForInvokes(count: number) {
      while (invokes.length < count) {
        await new Promise<void>((resolve) => invokeWaiters.push(resolve));
      }
    },
    emit(payload: NativeMenuResult) {
      listener?.(payload);
    },
    setReject(next: boolean) {
      shouldReject = next;
    },
  };
}

test("buildBookContextMenuNodes constructs status transitions, collections submenu, and destructive delete", () => {
  const nodes = buildBookContextMenuNodes({
    bookStatus: "reading",
    statusLabel: "Currently Reading",
    collections: [
      { id: "c-1", name: "Classics" },
      { id: "c-2", name: "Philosophy" },
    ],
    activeCollectionId: "c-1",
    prepareRows: [[{ id: "prepare:pause", label: "Pause" }], [{ id: "prepare:all", label: "Whole book", hint: "1–364" }]],
    hasArrange: true,
    hasEmbeddingIndex: false,
    labels: SAMPLE_LABELS,
  });

  // Inline groups: primary, status, metadata, collections, danger
  assert.equal(nodes.length, 5);
  assert.equal(nodes[0].inline, true);
  assert.equal(nodes[0].title, "Currently Reading");
  assert.deepEqual(
    nodes[0].children?.map((c) => c.id),
    [BOOK_MENU_ACTION.VIEW_DETAILS, "prepare", BOOK_MENU_ACTION.ARRANGE],
  );

  const prepare = nodes[0].children?.[1];
  assert.equal(prepare?.inline, undefined, "a submenu, not more lines in the menu");
  assert.deepEqual(prepare?.children?.map((group) => [group.inline, group.children]), [
    [true, [{ id: "prepare:pause", title: "Pause", subtitle: undefined }]],
    [true, [{ id: "prepare:all", title: "Whole book", subtitle: "1–364" }]],
  ]);

  // Reading book offers only Finished and Unread transitions.
  assert.deepEqual(
    nodes[1].children?.map((c) => c.id),
    [BOOK_MENU_ACTION.MARK_FINISHED, BOOK_MENU_ACTION.MARK_UNREAD],
  );

  // Metadata group excludes AI index when hasEmbeddingIndex is false.
  assert.deepEqual(nodes[2].children?.map((c) => c.id), [BOOK_MENU_ACTION.EDIT_INFO]);

  // Collections group has nested submenu + remove-from-collection when activeCollectionId is set.
  const collectionsGroup = nodes[3].children ?? [];
  assert.equal(collectionsGroup.length, 2);
  const submenu = collectionsGroup[0];
  assert.equal(submenu.id, "collections");
  assert.equal(submenu.inline, undefined);
  assert.equal(submenu.children?.length, 3);
  assert.equal(submenu.children?.[0].id, "collection:c-1");
  assert.equal(submenu.children?.[0].title, "Classics");
  assert.equal(submenu.children?.[1].id, "collection:c-2");
  assert.equal(submenu.children?.[2].inline, true);
  assert.equal(submenu.children?.[2].children?.[0].id, BOOK_MENU_ACTION.COLLECTION_NEW);
  assert.equal(collectionsGroup[1].id, BOOK_MENU_ACTION.REMOVE_FROM_COLLECTION);

  // Destructive delete action is marked red.
  const deleteNode = nodes[4].children?.[0];
  assert.equal(deleteNode?.id, BOOK_MENU_ACTION.DELETE);
  assert.equal(deleteNode?.destructive, true);
  assert.equal(deleteNode?.sfSymbol, "trash");
});

test("buildBookContextMenuNodes handles empty collections and unread/finished statuses", () => {
  const unreadNodes = buildBookContextMenuNodes({
    bookStatus: "unread",
    statusLabel: "Not Started",
    collections: [],
    hasEmbeddingIndex: true,
    labels: SAMPLE_LABELS,
  });

  assert.deepEqual(
    unreadNodes[1].children?.map((c) => c.id),
    [BOOK_MENU_ACTION.MARK_READING, BOOK_MENU_ACTION.MARK_FINISHED],
  );
  assert.deepEqual(
    unreadNodes[2].children?.map((c) => c.id),
    [BOOK_MENU_ACTION.EDIT_INFO, BOOK_MENU_ACTION.MANAGE_INDEX],
  );

  const submenu = unreadNodes[3].children?.[0];
  assert.equal(unreadNodes[3].children?.length, 1);
  assert.equal(submenu?.children?.[0].id, "collections-empty");
  assert.equal(submenu?.children?.[0].disabled, true);
  assert.equal(submenu?.children?.[1].children?.[0].id, BOOK_MENU_ACTION.COLLECTION_NEW);
});

test("dispatchBookContextMenuAction handles collection add, new collection text input, cancel, and actions", async () => {
  const events: string[] = [];
  let promptResult: string | null = "Sci-Fi";

  const handlers = {
    onClose: () => events.push("close"),
    onViewDetails: () => events.push("details"),
    onPrepareRow: (id: string) => { events.push(id); },
    onArrange: () => events.push("arrange"),
    onMarkReading: () => { events.push("reading"); },
    onMarkFinished: () => { events.push("finished"); },
    onMarkUnread: () => { events.push("unread"); },
    onEditInfo: () => events.push("edit"),
    onManageIndex: () => events.push("index"),
    onAddToCollection: (id: string) => { events.push(`add:${id}`); },
    onCreateCollection: (name: string) => { events.push(`create:${name}`); },
    onRemoveFromCollection: () => { events.push("remove"); },
    onDelete: () => events.push("delete"),
    promptNewCollection: async () => promptResult,
  };

  await dispatchBookContextMenuAction("collection:col-99", handlers);
  await dispatchBookContextMenuAction(BOOK_MENU_ACTION.COLLECTION_NEW, handlers);
  promptResult = null;
  await dispatchBookContextMenuAction(BOOK_MENU_ACTION.COLLECTION_NEW, handlers);
  await dispatchBookContextMenuAction(BOOK_MENU_ACTION.DELETE, handlers);
  await dispatchBookContextMenuAction(BOOK_MENU_ACTION.ARRANGE, handlers);
  await dispatchBookContextMenuAction("prepare:130-149", handlers);
  await dispatchBookContextMenuAction(BOOK_MENU_ACTION.MARK_FINISHED, handlers);
  await dispatchBookContextMenuAction(null, handlers);

  assert.deepEqual(events, [
    "add:col-99",
    "create:Sci-Fi",
    "close",
    "delete",
    "arrange",
    "prepare:130-149",
    "finished",
    "close",
  ]);
});

test("promptNewCollectionName passes textField alert payload and trims submitted text", async (t) => {
  t.after(() => setNativeMenuTransportForTests(null));
  const fake = createFakeTransport();

  const payload = buildNewCollectionAlertPayload({
    title: "新建书单",
    placeholder: "书单名称",
    cancel: "取消",
    confirm: "确认",
  });
  assert.equal(payload.textField?.submitActionId, NEW_COLLECTION_ALERT_ACTION.CREATE);
  assert.deepEqual(
    payload.actions.map((a) => [a.id, a.style]),
    [
      [NEW_COLLECTION_ALERT_ACTION.CANCEL, "cancel"],
      [NEW_COLLECTION_ALERT_ACTION.CREATE, "default"],
    ],
  );

  // Create with surrounding spaces -> trimmed name returned.
  const p1 = promptNewCollectionName({
    title: "新建书单",
    placeholder: "书单名称",
    cancel: "取消",
    confirm: "确认",
  });
  await fake.waitForInvokes(1);
  assert.equal(fake.invokes.length, 1);
  assert.equal(fake.invokes[0].command, "present_alert");
  const reqId1 = String(fake.invokes[0].args.requestId);
  fake.emit({ requestId: reqId1, actionId: "create", inputText: "  文学经典  " });
  assert.equal(await p1, "文学经典");

  // Cancel -> returns null even if inputText is present.
  const p2 = promptNewCollectionName({
    title: "新建书单",
    placeholder: "书单名称",
    cancel: "取消",
    confirm: "确认",
  });
  await fake.waitForInvokes(2);
  const reqId2 = String(fake.invokes[1].args.requestId);
  fake.emit({ requestId: reqId2, actionId: "cancel", inputText: "ignored" });
  assert.equal(await p2, null);

  // Whitespace-only submit -> returns null.
  const p3 = promptNewCollectionName({
    title: "新建书单",
    placeholder: "书单名称",
    cancel: "取消",
    confirm: "确认",
  });
  await fake.waitForInvokes(3);
  const reqId3 = String(fake.invokes[2].args.requestId);
  fake.emit({ requestId: reqId3, actionId: "create", inputText: "   " });
  assert.equal(await p3, null);
});

test("buildConfirmAlertPayload and dispatchConfirmAlertResult cover 2-button, 3-button, danger, and cancel", () => {
  // 2-button destructive confirm
  const twoBtn = buildConfirmAlertPayload({
    title: "Reset dictionary?",
    description: "This cannot be undone.",
    primaryLabel: "Reset",
    danger: true,
    secondaryLabel: "Cancel",
  });
  assert.deepEqual(twoBtn.actions, [
    { id: CONFIRM_ALERT_ACTION.SECONDARY, title: "Cancel", style: "cancel" },
    { id: CONFIRM_ALERT_ACTION.PRIMARY, title: "Reset", style: "destructive" },
  ]);

  // 3-button unsaved-changes confirm
  const threeBtn = buildConfirmAlertPayload({
    title: "Unsaved changes",
    description: "Save before leaving?",
    primaryLabel: "Save",
    danger: false,
    secondaryLabel: "Discard",
    tertiaryLabel: "Keep editing",
  });
  assert.deepEqual(threeBtn.actions, [
    { id: CONFIRM_ALERT_ACTION.PRIMARY, title: "Save", style: "default" },
    { id: CONFIRM_ALERT_ACTION.SECONDARY, title: "Discard", style: "default" },
    { id: CONFIRM_ALERT_ACTION.TERTIARY, title: "Keep editing", style: "cancel" },
  ]);

  const twoLog: string[] = [];
  const twoHandlers = {
    onPrimary: () => twoLog.push("primary"),
    onSecondary: () => twoLog.push("secondary"),
  };
  dispatchConfirmAlertResult(CONFIRM_ALERT_ACTION.PRIMARY, twoHandlers);
  dispatchConfirmAlertResult(CONFIRM_ALERT_ACTION.SECONDARY, twoHandlers);
  dispatchConfirmAlertResult(null, twoHandlers);
  assert.deepEqual(twoLog, ["primary", "secondary", "secondary"]);

  const threeLog: string[] = [];
  const threeHandlers = {
    onPrimary: () => threeLog.push("save"),
    onSecondary: () => threeLog.push("discard"),
    onTertiary: () => threeLog.push("keep"),
  };
  dispatchConfirmAlertResult(CONFIRM_ALERT_ACTION.PRIMARY, threeHandlers);
  dispatchConfirmAlertResult(CONFIRM_ALERT_ACTION.SECONDARY, threeHandlers);
  dispatchConfirmAlertResult(CONFIRM_ALERT_ACTION.TERTIARY, threeHandlers);
  dispatchConfirmAlertResult(null, threeHandlers);
  assert.deepEqual(threeLog, ["save", "discard", "keep", "keep"]);
});

test("isSimpleNativeSelect and buildSelectMenuNodes handle flat, grouped, empty-value, and complex selects", () => {
  assert.equal(isSimpleNativeSelect([]), false);
  assert.equal(
    isSimpleNativeSelect([
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ]),
    true,
  );
  assert.equal(
    isSimpleNativeSelect(
      Array.from({ length: NATIVE_SIMPLE_SELECT_MAX_OPTIONS + 1 }, (_, i) => ({
        value: `v${i}`,
        label: `Option ${i}`,
      })),
    ),
    false,
  );
  assert.equal(
    isSimpleNativeSelect([
      {
        value: "a",
        label: "Long",
        description: "This description is deliberately longer than sixty characters so it stays in a sheet.",
      },
    ]),
    false,
  );

  // Flat select including empty-string value
  const flat = buildSelectMenuNodes(
    [
      { value: "", label: "All books" },
      { value: "b1", label: "Dune", description: "Frank Herbert" },
    ],
    "",
  );
  assert.equal(flat.nodes.length, 2);
  assert.equal(flat.nodes[0].checked, true);
  assert.equal(flat.nodes[1].checked, false);
  assert.equal(flat.nodes[1].subtitle, "Frank Herbert");
  assert.equal(flat.valueById.get(flat.nodes[0].id), "");
  assert.equal(flat.valueById.get(flat.nodes[1].id), "b1");

  // Grouped select becomes inline sections
  const grouped = buildSelectMenuNodes(
    [
      { value: "zh", label: "中文", group: "Primary" },
      { value: "en", label: "English", group: "Primary" },
      { value: "ja", label: "日本語", group: "Other" },
    ],
    "en",
  );
  assert.equal(grouped.nodes.length, 2);
  assert.equal(grouped.nodes[0].inline, true);
  assert.equal(grouped.nodes[0].title, "Primary");
  assert.equal(grouped.nodes[0].children?.[1].checked, true);
  assert.equal(grouped.nodes[1].title, "Other");
  assert.equal(grouped.valueById.get(grouped.nodes[1].children?.[0].id ?? ""), "ja");
});

test("single-instance mutual exclusion supersedes rapid context menu requests without requestId crosstalk", async (t) => {
  t.after(() => setNativeMenuTransportForTests(null));
  const fake = createFakeTransport();

  const req1 = presentNativeContextMenu({
    anchorRect: { x: 16, y: 120, width: 110, height: 150 },
    coverPath: "/tmp/a.jpg",
    title: "Book A",
    nodes: [{ id: "delete", title: "Delete", destructive: true }],
  });
  await fake.waitForInvokes(1);

  const req2 = presentNativeContextMenu({
    anchorRect: { x: 140, y: 120, width: 110, height: 150 },
    coverPath: null,
    title: "Book B",
    nodes: [{ id: "view-details", title: "Details" }],
  });

  // First request is immediately resolved with null when superseded.
  const res1 = await req1;
  assert.equal(res1.actionId, null);

  await fake.waitForInvokes(2);
  assert.equal(fake.invokes.length, 2);
  const id1 = String(fake.invokes[0].args.requestId);
  const id2 = String(fake.invokes[1].args.requestId);
  assert.notEqual(id1, id2);

  // Late event for stale id1 is ignored; id2 resolves normally.
  fake.emit({ requestId: id1, actionId: "delete" });
  fake.emit({ requestId: id2, actionId: "view-details" });
  const res2 = await req2;
  assert.equal(res2.actionId, "view-details");

  // Failed invoke resolves cleanly with null instead of hanging.
  fake.setReject(true);
  const res3 = await presentNativeAlert({
    title: "Confirm",
    actions: [{ id: "ok", title: "OK", style: "default" }],
  });
  assert.equal(res3.actionId, null);
});

test("isReaderPathname enforces zero-glass guard and measureElementRect falls back cleanly", () => {
  assert.equal(isReaderPathname("/reader/book-1"), true);
  assert.equal(isReaderPathname("/reader/book-1/chapter"), true);
  assert.equal(isReaderPathname("/"), false);
  assert.equal(isReaderPathname("/book/book-1"), false);
  assert.equal(isReaderPathname("/flashcards"), false);

  const measured = measureElementRect({
    getBoundingClientRect: () =>
      ({ left: 16.4, top: 120.8, width: 108.2, height: 144.6 }) as DOMRect,
  });
  assert.deepEqual(measured, { x: 16.4, y: 120.8, width: 108.2, height: 144.6 });

  const fallback = measureElementRect(null, { x: 80, y: 200 });
  assert.deepEqual(fallback, { x: 80, y: 200, width: 1, height: 1 });
});
