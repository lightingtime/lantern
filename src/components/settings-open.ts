import { getCurrentWebview } from "@tauri-apps/api/webview";

import { normalizeSettingsDestination, type SettingsDestination } from "./settings-destination";
import type { NewServiceKind } from "./settings/ai-add-target";
import type { SettingsHomeId } from "./settings/settings-sections";
import type { SpringTrack } from "./compositor-spring";

/**
 * Asking for the settings modal (or the phone's settings drawer), from anywhere.
 *
 * The modal is mounted once, above the router (`SettingsHost`). On a phone Home
 * screen, the push-page settings drawer (`PhoneDrawer`) registers itself as the
 * `"root"` target so tapping the Home avatar button opens the same drawer as a
 * left-edge swipe, while every deep link (`openSettings("library")`, Reader
 * links, command palette) still opens the requested sub-page directly.
 */
export const OPEN_SETTINGS_EVENT = "open-settings";

export interface SettingsOpenMeta {
  /** Phone drawer -> open a multi-pane home's list (阅读 / 学习 / AI). */
  readonly listHome?: SettingsHomeId;
  /** Opened from the phone settings drawer: play full-screen push relay and return to drawer on back. */
  readonly fromDrawer?: boolean;
  /** Focus the Display Name input after landing on General. */
  readonly focusDisplayName?: boolean;
}

export type DrawerRelayState =
  | { readonly mode: "idle" }
  | { readonly mode: "pushed"; readonly animate: boolean }
  | { readonly mode: "returning"; readonly animate: boolean }
  | { readonly mode: "dragging"; readonly fraction: number };

export interface SettingsDrawerApi {
  readonly open: () => void;
  readonly closeImmediate: () => void;
  readonly setRelay: (state: DrawerRelayState) => void;
  /**
   * The drawer's relay layers as compositor-spring tracks keyed on the settings
   * screen's fraction (as in `dragging`), so a push or pop can run them on the
   * same compositor timing as the screen. Empty under reduced motion.
   */
  readonly relayTracks: () => SpringTrack[];
  readonly notifySubPageClosed: () => void;
}

interface RichOpenDetail extends SettingsOpenMeta {
  readonly destination?: unknown;
}

let activeDrawer: SettingsDrawerApi | null = null;
const preloadListeners = new Set<() => void>();

/**
 * Register the narrow Home settings drawer while it is mounted. Returns the
 * teardown cleanup; only clears if this exact registration is still active.
 */
export function registerSettingsDrawer(api: SettingsDrawerApi): () => void {
  activeDrawer = api;
  return () => {
    if (activeDrawer === api) activeDrawer = null;
  };
}

/** The currently mounted narrow Home settings drawer, or null outside narrow Home. */
export function getSettingsDrawer(): SettingsDrawerApi | null {
  return activeDrawer;
}

/** Ask `SettingsHost` to warm the lazy `SettingsModal` chunk while the drawer opens. */
export function preloadSettingsModal(): void {
  for (const listener of preloadListeners) listener();
}

export function onPreloadSettingsModal(listener: () => void): () => void {
  preloadListeners.add(listener);
  return () => {
    preloadListeners.delete(listener);
  };
}

/**
 * Parse either a bare `SettingsDestination` payload (legacy / Tauri events) or
 * a rich drawer-handoff payload into `{ destination, meta }`.
 */
export function parseOpenSettingsPayload(
  payload: unknown,
): { destination: SettingsDestination; meta: SettingsOpenMeta } {
  if (payload && typeof payload === "object" && "fromDrawer" in payload) {
    const rich = payload as RichOpenDetail;
    return {
      destination: normalizeSettingsDestination(rich.destination),
      meta: {
        listHome: rich.listHome,
        fromDrawer: Boolean(rich.fromDrawer),
        focusDisplayName: Boolean(rich.focusDisplayName),
      },
    };
  }
  return { destination: normalizeSettingsDestination(payload), meta: {} };
}

/**
 * Open settings in this window, optionally on a particular destination.
 * A bare `"root"` call on a narrow Home screen opens the settings drawer.
 */
export function openSettings(destination: SettingsDestination = "root") {
  if (destination === "root" && activeDrawer) {
    activeDrawer.open();
    return;
  }
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: destination }));
}

/**
 * The service a surface outside Settings asked to connect, until 模型 opens on
 * it. Any other way in, and closing, drops it (`noteSettingsOpen`).
 */
let connectRequest: NewServiceKind | null = null;
let connectRequests = 0;

/** Open 模型 with 接入服务 already on `kind`, so the reader does not pick it twice. */
export function openSettingsToConnect(kind: NewServiceKind) {
  connectRequests += 1;
  openSettings({ section: "services", view: "models" });
  connectRequest = kind;
}

/**
 * Goes up with each connect request, so Settings goes to 模型 for it even when
 * that is where it was first opened. Other ways in leave it alone: asking for
 * the same page again must not sweep away a half-filled form.
 */
export function connectRequestCount(): number {
  return connectRequests;
}

/** Hands the asked-for service over once. */
export function takeConnectRequest(): NewServiceKind | null {
  const kind = connectRequest;
  connectRequest = null;
  return kind;
}

export interface SettingsPresence {
  readonly open: boolean;
  /** How many times settings has been asked for, also while already open. */
  readonly openings: number;
}

let settingsPresence: SettingsPresence = { open: false, openings: 0 };
const presenceListeners = new Set<() => void>();

/** `SettingsHost` says when the modal comes up and goes away. */
export function noteSettingsOpen(open: boolean): void {
  connectRequest = null;
  settingsPresence = { open, openings: settingsPresence.openings + (open ? 1 : 0) };
  for (const listener of presenceListeners) listener();
}

export function subscribeSettingsPresence(listener: () => void): () => void {
  presenceListeners.add(listener);
  return () => {
    presenceListeners.delete(listener);
  };
}

export function getSettingsPresence(): SettingsPresence {
  return settingsPresence;
}

/** Open a settings sub-page (or home list) handed off from the phone settings drawer. */
export function openSettingsFromDrawer(options: {
  destination?: SettingsDestination;
  listHome?: SettingsHomeId;
  focusDisplayName?: boolean;
}) {
  const detail: RichOpenDetail = {
    destination: options.destination ?? "root",
    listHome: options.listHome,
    fromDrawer: true,
    focusDisplayName: options.focusDisplayName,
  };
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail }));
}

/**
 * Both routes in: a DOM event from this window, and a Tauri event from another
 * one (a reader window, or the backend's `open_settings_on_main`). The Tauri
 * listener has to be webview-specific because the sender addresses the main
 * webview by label.
 *
 * Returns a synchronous teardown so a `useEffect` can return it directly.
 */
export function listenForOpenSettings(
  handler: (destination: SettingsDestination, meta: SettingsOpenMeta) => void,
): () => void {
  const onDomEvent = (event: Event) => {
    const parsed = parseOpenSettingsPayload((event as CustomEvent).detail);
    handler(parsed.destination, parsed.meta);
  };
  window.addEventListener(OPEN_SETTINGS_EVENT, onDomEvent);

  const unlisten = getCurrentWebview().listen<unknown>(OPEN_SETTINGS_EVENT, (event) => {
    const parsed = parseOpenSettingsPayload(event.payload);
    handler(parsed.destination, parsed.meta);
  });

  return () => {
    window.removeEventListener(OPEN_SETTINGS_EVENT, onDomEvent);
    void unlisten.then((stop) => stop()).catch(() => {});
  };
}
