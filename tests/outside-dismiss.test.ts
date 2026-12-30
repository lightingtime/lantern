import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  createOutsideDismissController,
  isNodeInside,
  SWALLOW_DOWN_TIMEOUT_MS,
  SWALLOW_UP_TIMEOUT_MS,
  type OutsideDismissEnv,
} from "../src/components/outside-dismiss.ts";

interface FakeNode {
  id: string;
  parent: FakeNode | null;
  children: FakeNode[];
  contains(node: FakeNode | null): boolean;
}

function makeNode(id: string, parent: FakeNode | null = null): FakeNode {
  const node: FakeNode = {
    id,
    parent,
    children: [],
    contains(target: FakeNode | null) {
      let cur = target;
      while (cur) {
        if (cur === node) return true;
        cur = cur.parent;
      }
      return false;
    },
  };
  parent?.children.push(node);
  return node;
}

interface ListenerEntry {
  type: string;
  capture: boolean;
  listener: (event: FakeDomEvent) => void;
}

interface FakeDomEvent {
  type: string;
  target: FakeNode;
  cancelable: boolean;
  pointerType: string;
  button: number;
  defaultPrevented: boolean;
  propagationStopped: boolean;
  immediatePropagationStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

function createFakeTouchDom() {
  const windowListeners: ListenerEntry[] = [];
  const nodeListeners = new Map<FakeNode, ListenerEntry[]>();
  const documentListeners: ListenerEntry[] = [];
  let clock = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let iframeFocused = false;

  const isCapture = (options?: boolean | AddEventListenerOptions): boolean =>
    typeof options === "boolean" ? options : Boolean(options?.capture);

  const env: OutsideDismissEnv = {
    addListener(type, listener, options) {
      windowListeners.push({
        type,
        capture: isCapture(options),
        listener: listener as unknown as (event: FakeDomEvent) => void,
      });
    },
    removeListener(type, listener, options) {
      const cap = isCapture(options);
      const fn = listener as unknown as (event: FakeDomEvent) => void;
      const index = windowListeners.findIndex(
        (entry) => entry.type === type && entry.capture === cap && entry.listener === fn,
      );
      if (index !== -1) windowListeners.splice(index, 1);
    },
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { at: clock + ms, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id) {
      timers.delete(id as unknown as number);
    },
    isIframeFocused: () => iframeFocused,
  };

  const onNode = (node: FakeNode, type: string, listener: (event: FakeDomEvent) => void, capture = false) => {
    const list = nodeListeners.get(node) ?? [];
    list.push({ type, capture, listener });
    nodeListeners.set(node, list);
  };

  const onDocument = (type: string, listener: (event: FakeDomEvent) => void, capture = false) => {
    documentListeners.push({ type, capture, listener });
  };

  const dispatch = (
    target: FakeNode,
    type: string,
    opts?: { cancelable?: boolean; pointerType?: string; button?: number },
  ): FakeDomEvent => {
    const event: FakeDomEvent = {
      type,
      target,
      cancelable: opts?.cancelable ?? true,
      pointerType: opts?.pointerType ?? "touch",
      button: opts?.button ?? 0,
      defaultPrevented: false,
      propagationStopped: false,
      immediatePropagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      stopImmediatePropagation() {
        this.propagationStopped = true;
        this.immediatePropagationStopped = true;
      },
    };

    const runList = (list: ListenerEntry[], capture: boolean) => {
      for (const entry of [...list]) {
        if (entry.type !== type || entry.capture !== capture) continue;
        entry.listener(event);
        if (event.immediatePropagationStopped) return;
      }
    };

    const path: FakeNode[] = [];
    for (let cur: FakeNode | null = target; cur; cur = cur.parent) path.unshift(cur);

    // 1. Capture: window -> document -> ancestors -> target
    runList(windowListeners, true);
    if (event.propagationStopped) return event;
    runList(documentListeners, true);
    if (event.propagationStopped) return event;
    for (const node of path) {
      runList(nodeListeners.get(node) ?? [], true);
      if (event.propagationStopped) return event;
    }

    // 2. Bubble: target -> ancestors -> document -> window
    for (let i = path.length - 1; i >= 0; i -= 1) {
      runList(nodeListeners.get(path[i]) ?? [], false);
      if (event.propagationStopped) return event;
    }
    runList(documentListeners, false);
    if (event.propagationStopped) return event;
    runList(windowListeners, false);
    return event;
  };

  /** Full iOS WKWebView touch tap sequence. */
  const simulateTouchTap = (target: FakeNode) => {
    const ts = dispatch(target, "touchstart");
    dispatch(target, "pointerdown", { pointerType: "touch" });
    dispatch(target, "touchend");
    dispatch(target, "pointerup", { pointerType: "touch" });
    // Even if WebKit suppresses compat mouse/click when touchstart is prevented,
    // test the worst case where trailing mousedown/mouseup/click still arrive.
    dispatch(target, "mousedown", { pointerType: "touch" });
    dispatch(target, "mouseup", { pointerType: "touch" });
    dispatch(target, "click", { pointerType: "touch" });
    return ts;
  };

  /** Full desktop mouse click sequence. */
  const simulateMouseClick = (target: FakeNode) => {
    dispatch(target, "pointerdown", { pointerType: "mouse", button: 0 });
    dispatch(target, "mousedown", { pointerType: "mouse", button: 0 });
    dispatch(target, "pointerup", { pointerType: "mouse", button: 0 });
    dispatch(target, "mouseup", { pointerType: "mouse", button: 0 });
    dispatch(target, "click", { pointerType: "mouse", button: 0 });
  };

  const advance = (ms: number) => {
    clock += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= clock) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  const triggerWindowBlur = (toIframe: boolean) => {
    iframeFocused = toIframe;
    for (const entry of [...windowListeners]) {
      if (entry.type === "blur") {
        entry.listener({
          type: "blur",
          target: makeNode("window"),
          cancelable: false,
          pointerType: "",
          button: 0,
          defaultPrevented: false,
          propagationStopped: false,
          immediatePropagationStopped: false,
          preventDefault() {},
          stopPropagation() {},
          stopImmediatePropagation() {},
        });
      }
    }
  };

  return {
    env,
    onNode,
    onDocument,
    dispatch,
    simulateTouchTap,
    simulateMouseClick,
    advance,
    triggerWindowBlur,
    windowListenerCount: () => windowListeners.length,
  };
}

test("touch tap inside BottomSheet (outside menu) closes menu even when sheet stops pointerdown propagation, with zero tap-through", () => {
  const dom = createFakeTouchDom();
  const controller = createOutsideDismissController(dom.env);

  const root = makeNode("root");
  const scrim = makeNode("bottom-sheet-scrim", root);
  const sheet = makeNode("bottom-sheet-dialog", scrim);
  const moreTrigger = makeNode("more-trigger", sheet);
  const moreMenu = makeNode("more-menu", sheet);
  const spoilerToggle = makeNode("spoiler-toggle", moreMenu);
  const sendButton = makeNode("composer-send", sheet);
  const messageArea = makeNode("messages", sheet);

  // Mirror BottomSheet.tsx: stops pointerdown propagation on the dialog so taps inside
  // never reach bubble-phase document listeners.
  let sheetPointerDownCount = 0;
  dom.onNode(sheet, "pointerdown", (e) => {
    sheetPointerDownCount += 1;
    e.stopPropagation();
  });

  // Track whether anything underneath was accidentally triggered.
  let scrimClicked = 0;
  let sendClicked = 0;
  let messageClicked = 0;
  let spoilerToggled = 0;
  let triggerClicked = 0;
  dom.onNode(scrim, "click", (e) => {
    if (e.target === scrim) scrimClicked += 1;
  });
  dom.onNode(sendButton, "click", () => { sendClicked += 1; });
  dom.onNode(messageArea, "click", () => { messageClicked += 1; });
  dom.onNode(spoilerToggle, "click", () => { spoilerToggled += 1; });
  dom.onNode(moreTrigger, "click", () => { triggerClicked += 1; });

  // Confirm a naive bubble document listener would never have seen the press inside BottomSheet.
  let bubbleDocSawPointerDown = 0;
  dom.onDocument("pointerdown", () => { bubbleDocSawPointerDown += 1; }, false);

  let menuOpen = true;
  let unregister: (() => void) | null = null;
  const openMenu = () => {
    menuOpen = true;
    unregister = controller.push({
      contains: (target) => isNodeInside(moreMenu as unknown as HTMLElement, target),
      onDismiss: () => {
        menuOpen = false;
        unregister?.();
        unregister = null;
      },
    });
  };
  openMenu();

  // 1. Tapping the spoiler toggle INSIDE the menu works and keeps the menu open.
  dom.simulateTouchTap(spoilerToggle);
  assert.equal(spoilerToggled, 1);
  assert.equal(menuOpen, true, "toggling a switch inside the menu must keep the menu open");
  assert.equal(sheetPointerDownCount, 1);
  assert.equal(bubbleDocSawPointerDown, 0, "BottomSheet blocks bubble-phase document pointerdown");

  // 2. Tapping the Send button inside BottomSheet closes the menu WITHOUT clicking Send.
  dom.simulateTouchTap(sendButton);
  assert.equal(menuOpen, false, "tapping inside BottomSheet outside the menu must close it");
  assert.equal(sendClicked, 0, "dismiss tap must not penetrate to Send");
  assert.equal(scrimClicked, 0, "dismiss tap must not close BottomSheet");
  assert.equal(dom.windowListenerCount(), 0, "all window listeners detach after dismiss tap finishes");

  // 3. Re-open menu and tap the dimmed scrim above the AI panel: ONLY menu closes, sheet stays open.
  openMenu();
  dom.simulateTouchTap(scrim);
  assert.equal(menuOpen, false, "tapping the scrim above the panel must close the menu");
  assert.equal(scrimClicked, 0, "first scrim tap must NOT penetrate to close the AI panel");

  // 4. Second tap on the scrim closes the AI panel normally.
  dom.simulateTouchTap(scrim);
  assert.equal(scrimClicked, 1, "subsequent tap on the scrim works immediately with zero lag");

  // 5. Re-open menu and tap the "…" trigger itself: closes cleanly without re-opening on click.
  openMenu();
  dom.simulateTouchTap(moreTrigger);
  assert.equal(menuOpen, false);
  assert.equal(triggerClicked, 0, "tapping the trigger while open must not bounce-reopen on click");

  // 6. Re-open menu and tap messages area: closes menu, does not click message.
  openMenu();
  dom.simulateTouchTap(messageArea);
  assert.equal(menuOpen, false);
  assert.equal(messageClicked, 0);
});

test("nested menus dismiss strictly LIFO (one tap per layer) and fast second tap after prevented touchstart succeeds", () => {
  const dom = createFakeTouchDom();
  const controller = createOutsideDismissController(dom.env);

  const root = makeNode("root");
  const toolbar = makeNode("highlight-toolbar", root);
  const deleteMenu = makeNode("delete-menu", toolbar);
  const page = makeNode("book-page", root);

  let toolbarOpen = true;
  let deleteMenuOpen = true;
  let pageClicks = 0;
  dom.onNode(page, "click", () => { pageClicks += 1; });

  const unregToolbar = controller.push({
    contains: (t) => isNodeInside(toolbar as unknown as HTMLElement, t),
    onDismiss: () => {
      toolbarOpen = false;
      unregToolbar();
    },
  });
  const unregDelete = controller.push({
    contains: (t) => isNodeInside(deleteMenu as unknown as HTMLElement, t),
    onDismiss: () => {
      deleteMenuOpen = false;
      unregDelete();
    },
  });

  // Tap 1: WebKit suppresses click because touchstart called preventDefault().
  dom.dispatch(page, "touchstart");
  dom.dispatch(page, "pointerdown", { pointerType: "touch" });
  dom.dispatch(page, "touchmove");
  dom.dispatch(page, "touchend");
  dom.dispatch(page, "pointerup", { pointerType: "touch" });

  assert.equal(deleteMenuOpen, false, "first tap closes only the topmost delete menu");
  assert.equal(toolbarOpen, true, "underlying toolbar stays open");
  assert.equal(pageClicks, 0);

  // Tap 2 arrives 20ms later (inside SWALLOW_UP_TIMEOUT_MS): must immediately disarm
  // Tap 1's up-swallow and dismiss the toolbar rather than being dropped.
  dom.advance(20);
  dom.simulateTouchTap(page);
  assert.equal(toolbarOpen, false, "fast second tap immediately closes the next layer");
  assert.equal(pageClicks, 0, "second dismiss tap still does not penetrate to the page");

  // Tap 3 lands on the page normally.
  dom.simulateTouchTap(page);
  assert.equal(pageClicks, 1);
});

test("desktop mouse click, iframe blur fallback, dismissTop, and swallow timeouts clean up completely", () => {
  const dom = createFakeTouchDom();
  const controller = createOutsideDismissController(dom.env);

  const root = makeNode("root");
  const menu = makeNode("menu", root);
  const outsideButton = makeNode("outside-button", root);
  let outsideClicks = 0;
  dom.onNode(outsideButton, "click", () => { outsideClicks += 1; });

  let open = true;
  let unreg = controller.push({
    contains: (t) => isNodeInside(menu as unknown as HTMLElement, t),
    onDismiss: () => {
      open = false;
      unreg();
    },
  });

  // Desktop mouse click outside dismisses menu without clicking outsideButton.
  dom.simulateMouseClick(outsideButton);
  assert.equal(open, false);
  assert.equal(outsideClicks, 0);
  assert.equal(dom.windowListenerCount(), 0);

  // Focus moving to an embedded iframe dismisses top menu; blur to non-iframe does not.
  open = true;
  unreg = controller.push({
    contains: (t) => isNodeInside(menu as unknown as HTMLElement, t),
    onDismiss: () => {
      open = false;
      unreg();
    },
  });
  dom.triggerWindowBlur(false);
  assert.equal(open, true);
  dom.triggerWindowBlur(true);
  assert.equal(open, false);

  // Direct dismissTop() (used by EPUB iframe capture pointerdown) closes top layer.
  open = true;
  unreg = controller.push({
    contains: (t) => isNodeInside(menu as unknown as HTMLElement, t),
    onDismiss: () => {
      open = false;
      unreg();
    },
  });
  assert.equal(controller.dismissTop(), true);
  assert.equal(open, false);
  assert.equal(controller.dismissTop(), false);

  // Safety timeout disarms swallow if touchend/click never arrives.
  open = true;
  unreg = controller.push({
    contains: (t) => isNodeInside(menu as unknown as HTMLElement, t),
    onDismiss: () => {
      open = false;
      unreg();
    },
  });
  dom.dispatch(outsideButton, "touchstart");
  assert.equal(controller.isSwallowing(), true);
  dom.advance(SWALLOW_DOWN_TIMEOUT_MS);
  assert.equal(controller.isSwallowing(), false);
  assert.equal(dom.windowListenerCount(), 0);

  // Up-phase timeout disarms swallow if click is suppressed by preventDefault().
  open = true;
  unreg = controller.push({
    contains: (t) => isNodeInside(menu as unknown as HTMLElement, t),
    onDismiss: () => {
      open = false;
      unreg();
    },
  });
  dom.dispatch(outsideButton, "touchstart");
  dom.dispatch(outsideButton, "touchend");
  assert.equal(controller.isSwallowing(), true);
  dom.advance(SWALLOW_UP_TIMEOUT_MS);
  assert.equal(controller.isSwallowing(), false);
  assert.equal(dom.windowListenerCount(), 0);
});

test("AI panel menus and reader popovers wire useOutsideDismiss and pushKeyLayer consistently", () => {
  const srcRoot = path.join(import.meta.dirname, "../src");
  const read = (rel: string) => readFileSync(path.join(srcRoot, rel), "utf8");

  const composer = read("components/composer/ChatComposer.tsx");
  assert.match(composer, /useOutsideDismiss\(/);
  assert.match(composer, /pushKeyLayer\(\{ onEscape: close \}\)/);
  assert.doesNotMatch(composer, /document\.addEventListener\("pointerdown"/);

  const aiPanel = read("components/AiPanel.tsx");
  assert.match(aiPanel, /outsideDismiss\.push\?\.\(/);
  assert.match(aiPanel, /if \(!active\) setPickerOpen\(false\);/);
  assert.match(aiPanel, /<MenuButton[\s\S]*?active=\{active\}/);
  assert.match(aiPanel, /<ChatComposer[\s\S]*?active=\{active\}/);

  for (const file of [
    "components/ui/OptionMenu.tsx",
    "components/HighlightToolbar.tsx",
    "components/ReaderContextMenu.tsx",
    "components/FootnotePopover.tsx",
    "components/ExplainPopover.tsx",
    "components/TranslationPopover.tsx",
    "components/learning-card/SentenceGlossCard.tsx",
  ]) {
    const source = read(file);
    assert.match(source, /useOutsideDismiss\(/, `${file} must use useOutsideDismiss`);
    assert.doesNotMatch(source, /document\.addEventListener\("pointerdown"/, `${file} must not rely on bubble-phase document pointerdown`);
    assert.match(source, /(pushKeyLayer|useKeyLayer)\(/, `${file} must register Escape with layer-stack`);
  }

  const interactions = read("pages/reader/useReaderInteractions.ts");
  assert.match(interactions, /dismissTopOutsideLayer\(\)/);
});
