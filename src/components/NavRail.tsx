import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { Megaphone, Search } from "./icons.ts";
import LanternLogo from "./LanternLogo";
import { platform } from "../services/platform";
import { isNativeChromeActive } from "../services/native-ios-chrome/core.ts";
import {
  buildNativeTabBarPayload,
  hideNativeTabBar,
  publishActiveWorkspaceFilter,
  subscribeNativeTabSelect,
  syncNativeTabBar,
} from "../services/native-ios-chrome/tab-bar.ts";
import { subscribeNativeNavAction } from "../services/native-ios-chrome/nav-bar.ts";
import {
  buildNativeIpadChromePayload,
  dispatchIpadChromeNavAction,
  getIpadShelfSortViewMenu,
  hideNativeIpadChrome,
  shouldHideNativeTabBarOnNavRailUnmount,
  subscribeIpadShelfSortViewMenu,
  syncNativeIpadChrome,
} from "../services/native-ios-chrome/ipad-chrome.ts";
import { avatarInitials } from "../utils/avatar-initials";
import { memoRowBadgeCount } from "./sidebar-badges";
import { isShelfFilter, openCommandPalette, requestLibraryAction } from "./library-actions";
import { WORKSPACES } from "./workspaces";
import FitLabel from "./ui/FitLabel";
import SlidingIndicator from "./ui/SlidingIndicator";
import { openSettings } from "./settings-open";
import { SyncStatusRailButton, SyncStatusSheet, useSyncButtonState } from "./SyncStatus";

interface NavRailProps {
  activeFilter: string;
  onFilterChange: (filter: string) => void;
  dueForReviewCount: number;
  userName?: string;
  onOpenSettings: () => void;
}

/**
 * The library window's navigation on a desktop: 76px of icons that say which
 * workspace you are in (design v2 §5). The phone gets the same five as a
 * floating `TabBar`. The shelf's own filters live in the shelf as chips
 * (`ShelfChips`); search and commands are ⌘K.
 *
 * 76px rather than the canvas's 64: macOS 26 draws its traffic lights about
 * 60px wide from an 8px inset, so a 64px rail left the green light sitting on
 * the rail's border. At 76 the three lights sit centred inside the rail.
 */
export default function NavRail({ activeFilter, onFilterChange, dueForReviewCount, userName, onOpenSettings }: NavRailProps) {
  const { t } = useTranslation();
  const initials = avatarInitials(userName || t("settings.general.displayNameDefault"));

  // On iPadOS regular width with native chrome (M2 N9), retire the 76px Web
  // rail and act as a headless synchronizer driving iPadOS 26's top floating
  // Liquid Glass `UITabBar` (all 5 workspaces + `UISearchTab`) and the top-right
  // native accessory capsule. macOS, Windows, Linux, and Android tablets keep
  // the desktop Web rail untouched.
  if (isNativeChromeActive()) {
    return (
      <NativeIPadChromeSync
        activeFilter={activeFilter}
        onFilterChange={onFilterChange}
        dueForReviewCount={dueForReviewCount}
        initials={initials}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  const searchShortcut = platform.id === "ios" || platform.id === "android"
    ? null
    : platform.id === "macos"
      ? "⌘K"
      : "Ctrl K";

  return (
    <nav
      aria-label={t("nav.label")}
      // Its own layer in a page change, so it holds still while the page beside it changes.
      style={{ viewTransitionName: "nav-rail" }}
      // On macOS the rail floats as a card and the traffic lights sit inside
      // its top (services/window-chrome.ts places both). Windows draws its own
      // title bar above the webview, so there the rail stays a plain column.
      className={`relative flex w-[76px] shrink-0 select-none flex-col items-center gap-1 bg-bg-muted pb-3.5 ${
        platform.hasTitleBarInset
          ? "my-rail-inset ml-rail-inset h-[calc(100%-2*var(--spacing-rail-inset))] rounded-[14px] border border-border shadow-[0_1px_2px_rgb(0_0_0/0.04),0_6px_18px_rgb(60_40_20/0.06)]"
          : "h-full border-r border-border"
      }`}
    >
      {platform.hasTitleBarInset && (
        <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-[calc(var(--spacing-titlebar)-var(--spacing-rail-inset))]" />
      )}
      {/* Under the traffic lights on macOS, which take the card's whole width;
          at the window's own top edge everywhere else. */}
      <div className={`${platform.hasTitleBarInset ? "pt-[calc(var(--spacing-titlebar)-var(--spacing-rail-inset)+4px)]" : "pt-3.5"} mb-3`}>
        <div className="size-7 overflow-hidden rounded-lg border border-border">
          {/* design-exempt: the app's logo, not an icon */}
          <LanternLogo size={28} className="block object-cover" />
        </div>
      </div>

      {/* The selected workspace's card, sliding from icon to icon. */}
      <SlidingIndicator
        activeSelector='[aria-current="page"]'
        watch={activeFilter}
        className="rounded-[9px] bg-bg-surface shadow-sm"
      />

      {WORKSPACES.map(({ filter, labelKey, icon: Icon, owns }) => {
        const current = owns(activeFilter);
        const badge = filter === "vocab" ? memoRowBadgeCount("vocab", dueForReviewCount) : null;
        const label = t(labelKey);
        return (
          <button
            key={filter}
            type="button"
            data-nav-filter={filter}
            aria-current={current ? "page" : undefined}
            aria-label={badge !== null ? `${label} · ${t("sidebar.dueForReviewBadge", { count: badge })}` : undefined}
            title={badge !== null ? t("sidebar.dueForReviewBadge", { count: badge }) : undefined}
            onClick={() => onFilterChange(filter)}
            className={`relative flex h-12 w-[60px] cursor-pointer flex-col items-center justify-center gap-[3px] rounded-[9px] text-micro font-semibold transition-colors duration-[var(--motion-instant)] motion-reduce:transition-none ${
              current
                ? "text-accent-text"
                : "text-text-secondary hover:bg-bg-surface/70 hover:text-text-primary"
            }`}
          >
            <Icon size={20} strokeWidth={2} aria-hidden="true" />
            <FitLabel maxPx={11} className="px-0.5">{label}</FitLabel>
            {badge !== null && (
              <span aria-hidden="true" className="absolute right-[13px] top-[7px] size-1.5 rounded-full bg-accent" />
            )}
          </button>
        );
      })}

      <div className="flex-1" />

      <SyncStatusRailButton />

      <button
        type="button"
        onClick={openCommandPalette}
        aria-label={t("nav.search")}
        title={t("nav.search")}
        className="flex h-11 w-[60px] cursor-pointer flex-col items-center justify-center gap-[3px] rounded-[9px] text-micro text-text-secondary transition-colors duration-[var(--motion-instant)] motion-reduce:transition-none hover:bg-bg-surface/70 hover:text-text-primary"
      >
        <Search size={20} aria-hidden="true" />
        {searchShortcut && <span>{searchShortcut}</span>}
      </button>
      <button
        type="button"
        onClick={() => openSettings("feedback")}
        className="flex h-11 w-[60px] cursor-pointer flex-col items-center justify-center gap-1 rounded-item text-micro text-text-secondary transition-colors duration-[var(--motion-instant)] motion-reduce:transition-none hover:bg-bg-surface/70 hover:text-text-primary"
      >
        <Megaphone size={20} aria-hidden="true" />
        <FitLabel maxPx={11} className="px-0.5">{t("settings.feedback.title")}</FitLabel>
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        aria-label={t("settings.title")}
        title={userName ? `${userName} · ${t("settings.title")}` : t("settings.title")}
        style={{ backfaceVisibility: "hidden" }}
        className="mt-1.5 flex size-[30px] cursor-pointer items-center justify-center rounded-full bg-text-primary font-serif text-caption font-semibold text-bg-page transition-transform duration-[var(--motion-instant)] motion-reduce:transition-none hover:scale-105 active:scale-95 motion-reduce:hover:scale-100 motion-reduce:active:scale-100"
      >
        {initials}
      </button>
    </nav>
  );
}

interface NativeIPadChromeSyncProps {
  activeFilter: string;
  onFilterChange: (filter: string) => void;
  dueForReviewCount: number;
  initials: string;
  onOpenSettings: () => void;
}

/**
 * Headless state synchronizer mounted in place of `NavRail` on iPadOS regular
 * width (`isNativeChromeActive() === true`). Keeps all 5 workspaces + native
 * `UISearchTab` synced to `NativeTabBarModule`, syncs the top-right glass
 * accessory capsule (`sync`, `+`, optional shelf `…`, avatar) to
 * `NativeIPadChromeModule`, and hands off cleanly to compact `<TabBar>` during
 * iPad Split View / Stage Manager resizing without flicker.
 */
function NativeIPadChromeSync({
  activeFilter,
  onFilterChange,
  dueForReviewCount,
  initials,
  onOpenSettings,
}: NativeIPadChromeSyncProps) {
  const { t, i18n } = useTranslation();
  const sync = useSyncButtonState();
  const [syncSheetOpen, setSyncSheetOpen] = useState(false);
  const sortViewMenu = useSyncExternalStore(
    subscribeIpadShelfSortViewMenu,
    getIpadShelfSortViewMenu,
    () => undefined,
  );

  const onFilterChangeRef = useRef(onFilterChange);
  const onOpenSettingsRef = useRef(onOpenSettings);

  useLayoutEffect(() => {
    onFilterChangeRef.current = onFilterChange;
    onOpenSettingsRef.current = onOpenSettings;
  }, [onFilterChange, onOpenSettings]);

  useLayoutEffect(() => {
    publishActiveWorkspaceFilter(activeFilter);
  }, [activeFilter]);

  // iPad regular width shows all 5 workspaces + native `UISearchTab` in the
  // top floating Liquid Glass capsule (`compact: false`, no scroll-minimize).
  useEffect(() => {
    void syncNativeTabBar(
      buildNativeTabBarPayload({
        visible: true,
        activeFilter,
        dueForReviewCount,
        translate: t,
        workspaces: WORKSPACES,
        compact: false,
        minimizeOnScroll: false,
      }),
    );
  }, [activeFilter, dueForReviewCount, t, i18n.language]);

  // Right-side `UIGlassContainerEffect` accessory capsule (sync / + / shelf … / avatar).
  useEffect(() => {
    void syncNativeIpadChrome(
      buildNativeIpadChromePayload({
        visible: true,
        syncState: sync.state,
        showSync: sync.visible,
        avatarInitials: initials,
        sortViewMenu,
        showImport: true,
        isShelfWorkspace: isShelfFilter(activeFilter),
      }),
    );
  }, [sync.state, sync.visible, initials, sortViewMenu, activeFilter]);

  useEffect(() => {
    let active = true;
    let unlistenTab: (() => void) | null = null;
    void subscribeNativeTabSelect((tabId) => {
      if (active) onFilterChangeRef.current(tabId);
    }).then((stop) => {
      if (active) unlistenTab = stop;
      else stop();
    });

    const unlistenNav = subscribeNativeNavAction((event) => {
      dispatchIpadChromeNavAction(event, {
        onOpenSync: () => setSyncSheetOpen(true),
        onImport: () => requestLibraryAction({ type: "import" }),
        onOpenSettings: () => onOpenSettingsRef.current(),
      });
    });

    return () => {
      active = false;
      unlistenTab?.();
      unlistenNav();
      void hideNativeIpadChrome();
      if (shouldHideNativeTabBarOnNavRailUnmount()) {
        void hideNativeTabBar();
      }
    };
  }, []);

  if (!sync.visible) return null;
  return (
    <SyncStatusSheet
      activity={sync.activity}
      open={syncSheetOpen}
      onClose={() => setSyncSheetOpen(false)}
    />
  );
}
