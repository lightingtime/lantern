import { Suspense, useEffect, useState } from "react";

import { preloadableLazy } from "../utils/preloadable-lazy";
import {
  settingsDestinationSection,
  settingsDestinationView,
  type SettingsDestination,
} from "./settings-destination";
import {
  connectRequestCount,
  getSettingsDrawer,
  listenForOpenSettings,
  noteSettingsOpen,
  onPreloadSettingsModal,
} from "./settings-open";
import type { SettingsHomeId } from "./settings/settings-sections";

const SettingsModal = preloadableLazy(() => import("./SettingsModal"));

/**
 * The settings modal, mounted once for the whole window.
 *
 * It used to live inside `Home`, which held together only because opening a
 * book meant opening a second OS window — the library stayed mounted behind it.
 * Where there is one window (D-005 `hasWindow`), reading a book unmounts `Home`
 * and takes every route into settings with it. Mounting the modal above the
 * router makes "open settings" mean the same thing from either page.
 *
 * A component of its own rather than state in `App`, so that opening the modal
 * re-renders the modal instead of the whole page underneath it.
 */
export default function SettingsHost() {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const [destination, setDestination] = useState<SettingsDestination>("root");
  const [listHome, setListHome] = useState<SettingsHomeId | undefined>(undefined);
  const [fromDrawer, setFromDrawer] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const [focusDisplayNameNonce, setFocusDisplayNameNonce] = useState(0);

  useEffect(() => onPreloadSettingsModal(() => {
    void SettingsModal.preload().catch(() => {});
  }), []);

  useEffect(() => listenForOpenSettings((next, meta) => {
    if (!meta.fromDrawer) {
      getSettingsDrawer()?.closeImmediate();
    }
    setDestination(next);
    setListHome(meta.listHome);
    setFromDrawer(Boolean(meta.fromDrawer));
    if (meta.focusDisplayName) setFocusDisplayNameNonce((n) => n + 1);
    setOpen(true);
    noteSettingsOpen(true);
    setConnectNonce(connectRequestCount());
    setOpened(true);
  }), []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key === ",") {
        event.preventDefault();
        // A keyboard shortcut is a desktop gesture and it keeps its desktop
        // landing spot, rather than following the gear button to the root list.
        setDestination("general");
        setListHome(undefined);
        setFromDrawer(false);
        setOpen(true);
        noteSettingsOpen(true);
        setOpened(true);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  if (!opened) return null;

  return (
    <Suspense fallback={null}>
      <SettingsModal
        open={open}
        onClose={(reason) => {
          const wasFromDrawer = fromDrawer;
          setOpen(false);
          noteSettingsOpen(false);
          setDestination("root");
          setListHome(undefined);
          setFromDrawer(false);
          if (wasFromDrawer) {
            if (reason === "closeToHome") getSettingsDrawer()?.closeImmediate();
            else getSettingsDrawer()?.notifySubPageClosed();
          }
        }}
        initialSection={settingsDestinationSection(destination)}
        initialView={settingsDestinationView(destination)}
        initialListHome={listHome}
        fromDrawer={fromDrawer}
        connectNonce={connectNonce}
        focusDisplayNameNonce={focusDisplayNameNonce}
      />
    </Suspense>
  );
}
