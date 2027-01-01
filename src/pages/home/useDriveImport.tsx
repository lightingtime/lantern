import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { FolderOpen, HardDrive } from "../../components/icons.ts";
import { libraryDriveOffered } from "../../components/library-drive";
import { driveBrowser, useDriveBrowser, type DriveOutcome } from "../../components/library-drive-browser";
import LibraryDriveBrowser from "../../components/LibraryDriveBrowser";
import { libraryDrive, useLibraryDrive } from "../../components/library-drive-store";
import { Presence } from "../../components/presence";
import BottomSheet from "../../components/ui/BottomSheet";
import OptionMenu from "../../components/ui/OptionMenu";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import type { MenuNodePayload } from "../../services/native-ios-chrome/core";
import { measureElementRect, presentNativeContextMenu, shouldUseNativeMenus } from "../../services/native-ios-chrome/menus";
import { platform } from "../../services/platform";

/** 添一本书, pressed: the element says where a menu opens. */
export type StartImport = (event?: MouseEvent<HTMLElement>) => void;

/**
 * 添一本书 with a second place to look. Without a connected drive every button
 * opens the file picker straight away; with one it asks first: these files, or
 * the drive.
 */
export function useDriveImport({ importFiles, onOutcome, isNarrow }: {
  importFiles: () => Promise<void>;
  onOutcome: (outcome: DriveOutcome, shown: boolean) => void;
  isNarrow: boolean;
}) {
  const { t } = useTranslation();
  const offered = libraryDriveOffered();
  const saved = useLibraryDrive().account;
  const account = offered && saved ? saved : null;
  const connected = account !== null;
  const { outcomes } = useDriveBrowser();
  const isTouch = useCoarsePointer();
  const anchorRef = useRef<HTMLElement | null>(null);
  const centreRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  // Disconnected meanwhile: neither comes back by itself with the next drive.
  if (!connected && (menuOpen || browsing)) {
    setMenuOpen(false);
    setBrowsing(false);
  }
  const closeMenu = useCallback(() => setMenuOpen(false), []);

  // Connected in the settings, or in another window.
  useEffect(() => {
    if (!offered) return;
    const refresh = () => void libraryDrive.refresh();
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [offered]);

  useEffect(() => {
    if (outcomes.length === 0) return;
    for (const outcome of driveBrowser.takeOutcomes()) {
      const row = document.querySelector(`[data-drive-path="${CSS.escape(outcome.path)}"]`);
      onOutcome(outcome, browsing && row !== null);
      // 「换成这本吗」 is asked under a phone's sheet: make way for it.
      if (outcome.result?.replace_candidates?.length) setBrowsing(false);
    }
  }, [outcomes, onOutcome, browsing]);

  const importFrom = useCallback((source: string) => {
    setMenuOpen(false);
    if (source === "drive") setBrowsing(true);
    else void importFiles();
  }, [importFiles]);

  const nativeMenu = useMemo<MenuNodePayload[] | undefined>(() => connected
    ? [
        { id: "files", title: t("libraryDrive.from.files"), sfSymbol: "folder" },
        { id: "drive", title: t("libraryDrive.browse"), sfSymbol: "externaldrive" },
      ]
    : undefined, [connected, t]);

  const startImport = useCallback<StartImport>((event) => {
    const anchor = event?.currentTarget ?? null;
    if (nativeMenu && shouldUseNativeMenus()) {
      // The iPad's own + sends no element: under its middle, left of the
      // settings button (measured on an iPad Air, both ways up).
      const anchorRect = measureElementRect(anchor, { x: window.innerWidth - 94, y: 80 });
      void presentNativeContextMenu({ anchorRect, nodes: nativeMenu }).then(({ actionId }) => {
        if (actionId) importFrom(actionId);
      });
    } else if (nativeMenu) {
      // ⌘K presses no button: the menu opens where its box was.
      anchorRef.current = anchor ?? centreRef.current;
      setMenuOpen(true);
    } else {
      void importFiles();
    }
  }, [nativeMenu, importFrom, importFiles]);

  const sources = [
    {
      value: "files",
      label: t(platform.isMobile ? "libraryDrive.from.device" : "libraryDrive.from.computer"),
      icon: <FolderOpen size={16} className="shrink-0" />,
    },
    {
      value: "drive",
      label: t(platform.isMobile ? "libraryDrive.browse" : "libraryDrive.from.drive"),
      icon: <HardDrive size={16} className="shrink-0" />,
    },
  ];
  const elements = account && (
    <>
      <div ref={centreRef} className="pointer-events-none fixed left-1/2 top-1/4 h-px w-52 -translate-x-1/2" />
      {isTouch ? (
        <BottomSheet open={menuOpen} onClose={closeMenu} title={t("home.import")}>
          {sources.map(({ value, label, icon }) => (
            <button
              key={value}
              type="button"
              onClick={() => importFrom(value)}
              className="flex min-h-14 w-full items-center gap-3 border-t border-border-light px-5 py-2.5 text-left text-subhead text-text-primary"
            >
              {icon}
              {label}
            </button>
          ))}
        </BottomSheet>
      ) : (
        <Presence>
          {menuOpen && (
            <OptionMenu anchorRef={anchorRef} items={sources} value="" onSelect={importFrom} onClose={closeMenu} minWidth={208} />
          )}
        </Presence>
      )}
      <LibraryDriveBrowser
        open={browsing}
        account={account}
        onClose={() => setBrowsing(false)}
        phone={isNarrow && platform.isMobile}
      />
    </>
  );

  return { startImport, importFrom, nativeMenu, elements };
}
