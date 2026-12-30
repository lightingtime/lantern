import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  applySettingsChange,
  listenForSettingsChanged,
  notifySettingsChanged,
} from "../components/settings-events.ts";
import {
  bookSettingsQueueKey,
  enqueueByKey,
  GLOBAL_SETTINGS_QUEUE_KEY,
} from "../utils/write-queue.ts";

export function useSettings() {
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  // True once a read has succeeded, and stays true through a later `refresh`:
  // what is on screen is still a read value. After a failed read it stays false
  // — the empty `settings` then means "unknown", not "nothing stored", so
  // nothing may write or show defaults from it.
  const [loaded, setLoaded] = useState(false);
  // The last read failed. Kept while a retry is on its way, so what offers the
  // retry stays on screen.
  const [failed, setFailed] = useState(false);
  const enqueue = useCallback(
    (write: () => Promise<void>) => enqueueByKey(GLOBAL_SETTINGS_QUEUE_KEY, write),
    [],
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getAllSettings();
      setSettings(result);
      setLoaded(true);
      setFailed(false);
    } catch (err) {
      console.error("Failed to load settings:", err);
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listenForSettingsChanged((values) => {
      if (!disposed) setSettings((current) => applySettingsChange(current, values));
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const saveBulk = useCallback((newSettings: Record<string, string>) => enqueue(async () => {
    sharedRead = null;
    await invoke("set_settings_bulk", { settings: newSettings });
    setSettings((prev) => ({ ...prev, ...newSettings }));
    await notifySettingsChanged(newSettings).catch(() => {});
  }), [enqueue]);

  const save = useCallback((key: string, value: string) => enqueue(async () => {
    sharedRead = null;
    await invoke("set_setting", { key, value });
    setSettings((prev) => ({ ...prev, [key]: value }));
    await notifySettingsChanged({ [key]: value }).catch(() => {});
  }), [enqueue]);

  return { settings, loading, loaded, failed, refresh, saveBulk, save };
}

let sharedRead: Promise<Record<string, string>> | null = null;
let watchingBroadcasts = false;

/**
 * Every global setting. Callers that ask while a read is already on its way
 * share that read: much of a window mounts at once and each part wants the
 * settings (six reads at startup, three when a book opens), and they all got
 * the same answer. Nothing is kept once the read lands — the next call reads
 * again — and a write through `useSettings` or a settings-changed broadcast
 * (any window) drops a read in flight, so a caller never joins a read that
 * started before a change it could know about.
 */
export function getAllSettings(): Promise<Record<string, string>> {
  if (!watchingBroadcasts) {
    watchingBroadcasts = true;
    listenForSettingsChanged(() => { sharedRead = null; }).catch(() => { watchingBroadcasts = false; });
  }
  if (sharedRead) return sharedRead;
  const read = invoke<Record<string, string>>("get_all_settings");
  sharedRead = read;
  const release = () => { if (sharedRead === read) sharedRead = null; };
  read.then(release, release);
  return read;
}

/**
 * Write global settings from outside a component (startup, a one-time
 * default): the same write and change broadcast as `useSettings().saveBulk`,
 * so every open screen sees the new values.
 */
export function saveSettingsBulk(values: Record<string, string>): Promise<void> {
  return enqueueByKey(GLOBAL_SETTINGS_QUEUE_KEY, async () => {
    sharedRead = null;
    await invoke("set_settings_bulk", { settings: values });
    await notifySettingsChanged(values).catch(() => {});
  });
}

/**
 * Write one global setting from outside `useSettings`: the same write,
 * in-flight read drop, and change broadcast as `useSettings().save`.
 */
export function saveSetting(key: string, value: string): Promise<void> {
  return enqueueByKey(GLOBAL_SETTINGS_QUEUE_KEY, async () => {
    sharedRead = null;
    await invoke("set_setting", { key, value });
    await notifySettingsChanged({ [key]: value }).catch(() => {});
  });
}

/** One global setting, `null` when unset — answered from `getAllSettings`, so it shares that read. */
export async function getSetting(key: string): Promise<string | null> {
  const settings = await getAllSettings();
  return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : null;
}

export async function getBookSettings(bookId: string): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("get_book_settings", { bookId });
}

export function saveBookSettingsBulk(
  bookId: string,
  settings: Record<string, string>,
): Promise<void> {
  return enqueueByKey(bookSettingsQueueKey(bookId), () =>
    invoke("set_book_settings_bulk", { bookId, settings }),
  );
}
