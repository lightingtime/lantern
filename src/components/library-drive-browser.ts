import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ImportBatchResult } from "../hooks/useBooks";
import { importFailureMessageKey } from "./onboarding/onboarding-state.ts";
import { isCellularConsentError } from "../hooks/cellular-consent.ts";
import type { ReplaceCandidate } from "./ReplaceBookDialog";
import { libraryDriveErrorKey, type LibraryDriveAccount } from "./library-drive.ts";

/** One line of `library_drive_list`. */
export interface DriveItem {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: string | null;
  book_id: string | null;
}

export interface DriveDownload {
  path: string;
  received: number;
  /** 0 when the drive gives no size. */
  total: number;
  cancelling: boolean;
}

type DriveResult = ImportBatchResult & { replace_candidates?: ReplaceCandidate[] };

/** What a download came to, for the shelf to act on as after a file picker. */
export interface DriveOutcome {
  result: DriveResult | null;
  errorKey: string | null;
  path: string;
  name: string;
}

export interface DriveBrowserState {
  /** The open folder, `""` for the address itself. */
  folder: string;
  /** What is typed in the search field, for this folder and this opening only. */
  query: string;
  /** Its content, or null before the first answer. */
  items: DriveItem[] | null;
  loading: boolean;
  listErrorKey: string | null;
  download: DriveDownload | null;
  /** The last book that could not be added. */
  failed: { path: string; errorKey: string } | null;
  /** Outcomes the shelf has not taken yet. */
  outcomes: DriveOutcome[];
}

type Call = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

export const parentFolder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Folders first, then by name the way a person counts: 2 before 10. */
export function sortDriveItems(items: readonly DriveItem[]): DriveItem[] {
  const names = new Intl.Collator("zh", { numeric: true, sensitivity: "base" });
  return [...items].sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || names.compare(a.name, b.name));
}

/**
 * Looking through the drive and taking a book from it, for this window. Kept
 * outside React because a download goes on when the browser is closed: opened
 * again, it is in the same folder and shows how far the download is.
 */
export function createLibraryDriveBrowser(call: Call) {
  const EMPTY: DriveBrowserState = {
    folder: "",
    query: "",
    items: null,
    loading: false,
    listErrorKey: null,
    download: null,
    failed: null,
    outcomes: [],
  };
  let state = EMPTY;
  let accountKey: string | null = null;
  let listings = new Map<string, DriveItem[]>();
  let lists = 0;
  const listeners = new Set<() => void>();

  const set = (patch: Partial<DriveBrowserState>) => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  /** Read the open folder again, keeping what is on screen meanwhile. */
  const reload = async () => {
    const list = ++lists;
    const folder = state.folder;
    set({ loading: true, listErrorKey: null });
    try {
      const items = sortDriveItems((await call("library_drive_list", { folder })) as DriveItem[]);
      if (list !== lists) return;
      listings.set(folder, items);
      set({ items, loading: false });
    } catch (error) {
      if (list !== lists) return;
      set({ items: null, loading: false, listErrorKey: libraryDriveErrorKey(String(error)) ?? "libraryDrive.error.generic" });
    }
  };

  /** Open a folder. One already seen shows at once, while the drive is asked again. */
  const go = (folder: string) => {
    const items = listings.get(folder) ?? null;
    set({ folder, query: "", items });
    void reload();
  };

  const search = (query: string) => set({ query });

  /** The browser is shown: the same place as before, unless the drive is another one, and the whole folder. */
  const open = (account: Pick<LibraryDriveAccount, "server_url" | "username">) => {
    const key = `${account.server_url}\n${account.username}`;
    set({ query: "" });
    if (key !== accountKey) {
      accountKey = key;
      listings = new Map();
      set({ folder: "", items: null, failed: null });
    }
    void reload();
  };

  const markOnShelf = (path: string, bookId: string) => {
    const folder = parentFolder(path);
    const items = listings.get(folder)?.map((item) => (item.path === path ? { ...item, book_id: bookId } : item));
    if (!items) return;
    listings.set(folder, items);
    if (state.folder !== folder) return;
    set({ items });
    // An answer already on its way was given before the book was here.
    if (state.loading) void reload();
  };

  /**
   * Take one book. On mobile data the backend refuses until the reader has
   * agreed: `askConsent` puts the question, and a yes starts the book again.
   */
  const add = async (path: string, askConsent: () => Promise<"allow" | "deny">): Promise<void> => {
    if (state.download) return;
    set({ download: { path, received: 0, total: 0, cancelling: false }, failed: null });
    const from = accountKey;
    let result: DriveResult | null = null;
    let errorKey: string | null = null;
    try {
      result = (await call("library_drive_download", { path })) as DriveResult;
      const book = result.imported[0] ?? result.on_shelf[0];
      if (book && from === accountKey) markOnShelf(path, book.id);
      const failure = result.failures[0];
      if (failure) errorKey = importFailureMessageKey(failure.error) ?? "libraryDrive.error.generic";
    } catch (error) {
      if (isCellularConsentError(error)) {
        // Not a download while the question stands: it may never be answered.
        set({ download: null });
        if ((await askConsent()) === "allow") return add(path, askConsent);
        return;
      }
      errorKey = libraryDriveErrorKey(String(error));
    }
    set({
      download: null,
      failed: errorKey && from === accountKey ? { path, errorKey } : null,
      // A cancelled download has nothing for the shelf.
      outcomes: result || errorKey ? [...state.outcomes, { result, errorKey, path, name: path.slice(path.lastIndexOf("/") + 1) }] : state.outcomes,
    });
  };

  const cancel = () => {
    if (!state.download || state.download.cancelling) return;
    set({ download: { ...state.download, cancelling: true } });
    void call("library_drive_cancel").catch(() => {
      if (state.download) set({ download: { ...state.download, cancelling: false } });
    });
  };

  const progress = ({ path, received, total }: { path: string; received: number; total: number }) => {
    if (state.download?.path === path) set({ download: { ...state.download, received, total } });
  };

  /** Everything that ended since the last time; each is handed out once. */
  const takeOutcomes = (): DriveOutcome[] => {
    const { outcomes } = state;
    if (outcomes.length > 0) set({ outcomes: [] });
    return outcomes;
  };

  return {
    open,
    go,
    search,
    reload,
    add,
    cancel,
    progress,
    takeOutcomes,
    get: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export const driveBrowser = createLibraryDriveBrowser((command, args) => invoke(command, args));

export function useDriveBrowser(): DriveBrowserState {
  return useSyncExternalStore(driveBrowser.subscribe, driveBrowser.get);
}
