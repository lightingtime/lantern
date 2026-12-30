/**
 * Route-level native iOS chrome synchronization, `/reader/*` zero-glass hard
 * switch, theme propagation, and O(1) Web overlay Z-Order suppression.
 */

import { useEffect } from "react";
import { keyLayerDepth, subscribeKeyLayerDepth } from "../../components/layer-stack.ts";
import {
  installNativeIosChrome,
  isNativeChromeActive,
  setChromeMode,
  setNativeTheme,
  setOverlaySuppression,
  type ChromeMode,
  type SetOverlaySuppressionPayload,
  type SetThemePayload,
} from "./core.ts";

/** Maps a React Router pathname to its base native iOS chrome mode. */
export function chromeModeForPath(pathname: string): ChromeMode {
  if (pathname.startsWith("/reader")) return "reader";
  if (pathname.startsWith("/book/")) return "details";
  if (pathname.startsWith("/flashcards")) return "flashcards";
  return "home";
}

export interface OverlayInspectionResult extends SetOverlaySuppressionPayload {
  /** True when the narrow/phone full-screen `SettingsModal` is currently open. */
  isNarrowSettingsOpen: boolean;
}

function isHiddenOrClosing(el: Element): boolean {
  if (el.hasAttribute("inert")) return true;
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (el.getAttribute("data-presence") === "closing") return true;
  const htmlEl = el as HTMLElement;
  if (htmlEl.style?.visibility === "hidden" || htmlEl.style?.display === "none") return true;
  if (el.closest?.('[data-presence="closing"], [inert]')) return true;
  return false;
}

function isPhoneDrawerDesk(el: Element): boolean {
  return (
    el.classList.contains("settings-scope") &&
    Boolean(el.querySelector?.("[data-settings-profile]"))
  );
}

function isNarrowSettingsModal(el: Element): boolean {
  if (!el.classList.contains("settings-scope")) return false;
  if (el.classList.contains("motion-dialog")) return false;
  return Boolean(
    el.querySelector?.(".phone-drawer-settings-screen, [data-settings-back], [data-settings-scroller]"),
  );
}

/**
 * Inspects active Web overlays in `doc` and classifies whether native UIKit
 * chrome should be suppressed.
 *
 * Whitelists:
 * - `PhoneDrawer` desk (driven by the 120 Hz `"drawer"` gesture track).
 * - Narrow/phone `SettingsModal` (switches to `mode = "settings"` for N8's
 *   dedicated native Settings glass nav bar).
 */
export function detectBlockingWebOverlay(
  doc: Document,
  currentKeyLayerDepth: number,
): OverlayInspectionResult {
  const candidates = Array.from(
    doc.querySelectorAll?.(
      '[data-book-open-morph="active"], [role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], [data-sheet-detent][role="dialog"], [role="menu"]',
    ) ?? [],
  );

  let isNarrowSettingsOpen = false;
  let hasPhoneDrawer = false;
  let blockingReason: string | null = null;
  let suppressTop = false;
  let suppressBottom = false;
  let suppressTabs = false;

  for (const el of candidates) {
    // The book-open cover morph is decorative (`aria-hidden="true"`) yet must
    // hide native UIKit top/bottom chrome from frame 0 so native bars never
    // float over the expanding cover and pop off mid-flight.
    if (el.getAttribute("data-book-open-morph") === "active") {
      suppressTop = true;
      suppressBottom = true;
      suppressTabs = true;
      blockingReason ??= "book-open";
      continue;
    }

    if (isHiddenOrClosing(el)) continue;

    if (isPhoneDrawerDesk(el)) {
      hasPhoneDrawer = true;
      continue;
    }

    if (isNarrowSettingsModal(el)) {
      isNarrowSettingsOpen = true;
      continue;
    }

    if (el.hasAttribute("data-sheet-detent")) {
      suppressBottom = true;
      suppressTabs = true;
      suppressTop = true;
      blockingReason ??= "bottom-sheet";
      continue;
    }

    if (el.getAttribute("role") === "menu") {
      suppressBottom = true;
      suppressTabs = true;
      blockingReason ??= "menu";
      continue;
    }

    // Modal Dialog, OnboardingCard, BookOpenCard, EditMetadataModal,
    // ImageLightbox, wide iPad SettingsModal, CommandPalette, etc.
    suppressTop = true;
    suppressBottom = true;
    suppressTabs = true;
    blockingReason ??= el.classList.contains("settings-scope") ? "settings-dialog" : "modal-dialog";
  }

  // Fallback for any custom key-layer overlay (e.g. popover / approval card)
  // that did not carry `aria-modal="true"` — except when only whitelisted
  // PhoneDrawer or narrow SettingsModal owns the active key layer.
  if (!blockingReason && currentKeyLayerDepth > 0 && !hasPhoneDrawer && !isNarrowSettingsOpen) {
    suppressTop = true;
    suppressBottom = true;
    suppressTabs = true;
    blockingReason = "key-layer";
  }

  return {
    suppressedTop: suppressTop,
    suppressedBottom: suppressBottom,
    suppressedTabs: suppressTabs,
    reason: blockingReason,
    isNarrowSettingsOpen,
  };
}

/** Resolves effective native chrome mode, keeping `/reader/*` unconditionally `"reader"`. */
export function resolveEffectiveChromeMode(
  pathname: string,
  overlay: Pick<OverlayInspectionResult, "isNarrowSettingsOpen">,
): ChromeMode {
  const base = chromeModeForPath(pathname);
  if (base === "reader") return "reader";
  if (overlay.isNarrowSettingsOpen) return "settings";
  return base;
}

/** Converts a CSS `rgb(...)` / `rgba(...)` / `#hex` color string into `#RRGGBB`, or `""` when unresolved. */
export function cssColorToHex(color: string, fallback = ""): string {
  const trimmed = color.trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
  const match = trimmed.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
  if (!match) return fallback;
  const toHex = (value: string) =>
    Math.max(0, Math.min(255, Math.round(Number(value))))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(match[1])}${toHex(match[2])}${toHex(match[3])}`;
}

/** Reads the active light/dark scheme and core CSS colour tokens from `:root`. */
export function resolveThemePayload(doc: Document): SetThemePayload {
  const root = doc.documentElement;
  const dark = root.classList.contains("dark");
  const computed = doc.defaultView?.getComputedStyle?.(root);

  return {
    scheme: dark ? "dark" : "light",
    accentHex: cssColorToHex(computed?.getPropertyValue("--color-accent") ?? ""),
    surfaceHex: cssColorToHex(computed?.getPropertyValue("--color-bg-surface") ?? ""),
    textPrimaryHex: cssColorToHex(computed?.getPropertyValue("--color-text-primary") ?? ""),
  };
}

type ReaderTheme = (appTheme: SetThemePayload) => SetThemePayload;
let readerTheme: ReaderTheme | null = null;

function syncNativeTheme(): void {
  const appTheme = resolveThemePayload(document);
  void setNativeTheme(readerTheme ? readerTheme(appTheme) : appTheme);
}

/**
 * While a book is open its paper colours the native chrome, not the app's
 * theme. Kept as a function: what a paper leaves open comes from the app, so
 * the answer is worked out again when that changes. `null` when leaving.
 */
export function setNativeReaderTheme(theme: ReaderTheme | null): void {
  readerTheme = theme;
  syncNativeTheme();
}

/**
 * Mounts route-aware native iOS chrome sync inside `AppContent`.
 *
 * - Enforces `/reader/*` zero-glass hard switch immediately on route change.
 * - Watches Web overlays in O(1) via `subscribeKeyLayerDepth` + direct-child
 *   `MutationObserver` (`subtree: false`) on `document.body` and `#root`.
 * - Mirrors `:root` light/dark theme changes to Swift `overrideUserInterfaceStyle`,
 *   by way of the open book's paper (`setNativeReaderTheme`).
 */
export function useNativeIosRouteChrome(pathname: string): void {
  useEffect(() => {
    if (!isNativeChromeActive() || typeof document === "undefined") return;
    installNativeIosChrome();

    let scheduled = false;

    const syncNow = () => {
      scheduled = false;
      const baseMode = chromeModeForPath(pathname);
      if (baseMode === "reader") {
        // Hard zero-glass switch: hide all native overlays unconditionally.
        void setChromeMode("reader", false);
        void setOverlaySuppression({
          suppressedTop: false,
          suppressedBottom: false,
          suppressedTabs: false,
          reason: null,
        });
        return;
      }

      const overlay = detectBlockingWebOverlay(document, keyLayerDepth());
      const effectiveMode = resolveEffectiveChromeMode(pathname, overlay);
      void setChromeMode(effectiveMode, true);
      void setOverlaySuppression({
        suppressedTop: overlay.suppressedTop,
        suppressedBottom: overlay.suppressedBottom,
        suppressedTabs: overlay.suppressedTabs,
        reason: overlay.reason,
      });
    };

    const scheduleSync = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(syncNow);
    };

    // Immediate synchronous dispatch on route mount/change (especially `/reader/*`).
    syncNow();
    syncNativeTheme();

    const unsubKeyLayer = subscribeKeyLayerDepth(() => scheduleSync());

    const bodyObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => scheduleSync())
        : null;
    if (bodyObserver) {
      if (document.body) {
        bodyObserver.observe(document.body, { childList: true, subtree: false });
      }
      const appRoot = document.getElementById("root");
      if (appRoot) {
        bodyObserver.observe(appRoot, { childList: true, subtree: false });
      }
    }

    const themeObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => syncNativeTheme())
        : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    const onOpenSettings = () => {
      requestAnimationFrame(() => scheduleSync());
    };
    window.addEventListener("open-settings", onOpenSettings);

    return () => {
      unsubKeyLayer();
      bodyObserver?.disconnect();
      themeObserver?.disconnect();
      window.removeEventListener("open-settings", onOpenSettings);
    };
  }, [pathname]);
}
