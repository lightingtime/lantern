import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { libraryDriveErrorKey, type LibraryDriveAccount } from "./library-drive.ts";

/**
 * The connection to the drive books are added from, for every screen of this
 * window. Kept outside React because an attempt to connect can take minutes
 * and outlives the settings page: the page opened again shows it still going,
 * or how it ended.
 */
export interface LibraryDriveConnection {
  /**
   * `null` when not connected; `undefined` while that is not known, which is
   * never the same thing: disconnecting then would drop an account unseen.
   */
  account: LibraryDriveAccount | null | undefined;
  connecting: boolean;
  errorKey: string | null;
}

export interface LibraryDriveLogin {
  serverUrl: string;
  username: string;
  password: string;
  plainHttpAccepted: boolean;
}

type Call = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export function createLibraryDriveStore(call: Call) {
  let state: LibraryDriveConnection = { account: undefined, connecting: false, errorKey: null };
  const listeners = new Set<() => void>();
  // Only the latest read and the latest change may say anything.
  let reads = 0;
  let changes = 0;

  const set = (patch: Partial<LibraryDriveConnection>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  /** Read the account again. Clears only its own error, not how an attempt ended. */
  const refresh = async () => {
    const read = ++reads;
    try {
      const account = (await call("library_drive_status")) as LibraryDriveAccount | null;
      if (read === reads) set(state.account === undefined ? { account, errorKey: null } : { account });
    } catch (error) {
      if (read === reads) set({ account: undefined, errorKey: libraryDriveErrorKey(String(error)) });
    }
  };

  /** True once the account is saved; false when it failed or was cancelled. */
  const connect = async (login: LibraryDriveLogin): Promise<boolean> => {
    const change = ++changes;
    set({ connecting: true, errorKey: null });
    try {
      await call("library_drive_connect", { ...login });
    } catch (error) {
      if (change !== changes) return false;
      const errorKey = libraryDriveErrorKey(String(error));
      set({ connecting: false, errorKey });
      // Overtaken from another window: nothing to say, but the account changed.
      if (errorKey === null) await refresh();
      return false;
    }
    if (change !== changes) return false;
    await refresh();
    if (change !== changes) return false;
    set({ connecting: false });
    return true;
  };

  /**
   * Forget the account. While connecting this is also the cancel: the backend
   * saves nothing for an attempt that a disconnect overtook, so the screen is
   * free at once and whatever the attempt still answers is dropped.
   */
  const disconnect = async () => {
    const change = ++changes;
    set({ connecting: false, errorKey: null });
    let failed: string | null = null;
    try {
      await call("library_drive_disconnect");
    } catch (error) {
      failed = libraryDriveErrorKey(String(error));
    }
    await refresh();
    if (failed && change === changes) set({ errorKey: failed });
  };

  /** The page that showed the last error is gone; an attempt under way keeps its own. */
  const forgetError = () => {
    if (!state.connecting && state.errorKey) set({ errorKey: null });
  };

  return {
    refresh,
    connect,
    disconnect,
    forgetError,
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export const libraryDrive = createLibraryDriveStore((command, args) => invoke(command, args));

export function useLibraryDrive(): LibraryDriveConnection {
  return useSyncExternalStore(libraryDrive.subscribe, libraryDrive.get);
}
