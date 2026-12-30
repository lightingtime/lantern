import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { Check, ChevronLeft, ChevronRight, FileText, FolderOpen, Search } from "./icons.ts";
import BottomSheet from "./ui/BottomSheet";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import GlassCircleButton from "./ui/GlassCircleButton";
import LoadMoreSentinel from "./ui/LoadMoreSentinel";
import LoadingNote from "./ui/LoadingNote";
import ProgressBar from "./ui/ProgressBar";
import { useCellularDownloadConsent } from "../hooks/useCellularDownloadConsent";
import { useRenderLimit } from "../hooks/useRenderLimit";
import { driveFileSize, driveProgress, type LibraryDriveAccount } from "./library-drive";
import {
  driveBrowser,
  parentFolder,
  useDriveBrowser,
  type DriveBrowserState,
  type DriveItem,
} from "./library-drive-browser";
import { openSettings } from "./settings-open";

/** These are put right in the settings, not by trying again. */
const SETTINGS_ERRORS = new Set(["libraryDrive.error.auth", "libraryDrive.error.notConnected"]);

interface Props {
  open: boolean;
  account: LibraryDriveAccount;
  onClose: () => void;
  /** A sheet with one folder's name on top, in place of the dialog with the whole path. */
  phone: boolean;
}

/**
 * 从网盘里选: the folders of the connected drive, and 添到书架 on each book.
 * It only shows `library-drive-browser.ts`; closing it stops nothing.
 */
export default function LibraryDriveBrowser({ open, account, onClose, phone }: Props) {
  const { t } = useTranslation();
  const state = useDriveBrowser();
  const { folder } = state;
  const { dialog: consentDialog, requestConsent } = useCellularDownloadConsent();
  const [search, setSearch] = useState({ folder, query: "" });
  // What was typed belongs to the folder it was typed in.
  const query = search.folder === folder ? search.query : "";

  const { server_url, username } = account;
  useEffect(() => {
    if (open) driveBrowser.open({ server_url, username });
  }, [open, server_url, username]);

  // Also while it is closed: opened again, it shows how far the download is.
  useEffect(() => {
    const unlisten = listen<Parameters<typeof driveBrowser.progress>[0]>("library-drive-progress", (event) => {
      driveBrowser.progress(event.payload);
    });
    return () => { void unlisten.then((stop) => stop()); };
  }, []);

  const find = (
    <label className={`flex shrink-0 items-center gap-2 rounded-full bg-bg-input px-3 text-text-muted ${phone ? "h-10" : "h-8 w-56"}`}>
      <Search size={14} className="shrink-0" />
      <input
        type="text"
        value={query}
        onChange={(event) => setSearch({ folder, query: event.target.value })}
        placeholder={t("libraryDrive.find")}
        aria-label={t("libraryDrive.find")}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        className="min-w-0 flex-1 bg-transparent text-body text-text-primary outline-none placeholder:text-text-placeholder"
      />
    </label>
  );
  const list = (
    <FolderContent
      key={folder}
      state={state}
      query={query}
      phone={phone}
      onAdd={(path) => void driveBrowser.add(path, requestConsent)}
      onOpenSettings={() => {
        onClose();
        openSettings("library");
      }}
    />
  );

  if (phone) {
    // The question is the system's own alert on an iPhone, over the sheet.
    return (
      <>
      <BottomSheet open={open} onClose={onClose} detents initialDetent="full" scroll={false}>
        <div className="flex min-h-0 flex-1 flex-col px-4">
          <div className="mb-3 flex shrink-0 items-center gap-2">
            {folder ? (
              <GlassCircleButton
                label={t("libraryDrive.back")}
                icon={<ChevronLeft size={20} />}
                onClick={() => driveBrowser.go(parentFolder(folder))}
              />
            ) : (
              <span className="size-11" />
            )}
            <h2 className="min-w-0 flex-1 truncate text-center text-subhead font-semibold text-text-primary">
              {folder ? folder.slice(folder.lastIndexOf("/") + 1) : t("libraryDrive.browse")}
            </h2>
            <span className="size-11" />
          </div>
          {find}
          <div className="mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain">{list}</div>
        </div>
      </BottomSheet>
      {consentDialog}
      </>
    );
  }
  return (
    <>
    <Dialog
      open={open}
      onClose={onClose}
      size="lg"
      title={t("libraryDrive.browse")}
      className="h-[560px]"
      bodyClassName="flex flex-1 flex-col"
    >
      <div className="mb-2 flex shrink-0 items-center justify-between gap-3">
        <Path folder={folder} />
        {find}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{list}</div>
    </Dialog>
    {consentDialog}
    </>
  );
}

function Path({ folder }: { folder: string }) {
  const { t } = useTranslation();
  const names = folder ? folder.split("/") : [];
  const steps = [t("libraryDrive.root"), ...names];
  return (
    <nav className="flex min-w-0 items-center gap-1 text-body text-text-muted">
      {steps.map((name, index) => {
        const path = names.slice(0, index).join("/");
        return index === steps.length - 1 ? (
          <span key={path} aria-current="page" title={name} className="min-w-8 truncate font-medium text-text-primary">{name}</span>
        ) : (
          <span key={path} className="flex min-w-8 items-center gap-1">
            <button type="button" title={name} onClick={() => driveBrowser.go(path)} className="min-w-0 cursor-pointer truncate hover:text-text-primary">
              {name}
            </button>
            <ChevronRight size={12} className="shrink-0" />
          </span>
        );
      })}
    </nav>
  );
}

function FolderContent({ state, query, phone, onAdd, onOpenSettings }: {
  state: DriveBrowserState;
  query: string;
  phone: boolean;
  onAdd: (path: string) => void;
  onOpenSettings: () => void;
}) {
  const { t } = useTranslation();
  const { limit, showMore } = useRenderLimit(query);
  const note = "text-balance text-center text-callout text-text-muted";

  if (state.listErrorKey) {
    return (
      <div role="alert" className="flex flex-col items-center gap-4 py-16">
        <p className={note}>{t(state.listErrorKey)}</p>
        <div className="flex gap-2">
          <Button variant="secondary" size="md" onClick={() => void driveBrowser.reload()}>{t("libraryDrive.retry")}</Button>
          {SETTINGS_ERRORS.has(state.listErrorKey) && (
            <Button variant="secondary" size="md" onClick={onOpenSettings}>{t("libraryDrive.openSettings")}</Button>
          )}
        </div>
      </div>
    );
  }
  if (!state.items) return <LoadingNote className={`${note} py-16`}>{t("libraryDrive.loading")}</LoadingNote>;

  const wanted = query.trim().toLocaleLowerCase();
  const found = wanted ? state.items.filter((item) => item.name.toLocaleLowerCase().includes(wanted)) : state.items;
  if (found.length === 0) return <p className={`${note} py-16`}>{t(wanted ? "libraryDrive.noMatch" : "libraryDrive.empty")}</p>;
  return (
    <ul>
      {found.slice(0, limit).map((item) => (
        <li key={item.path} data-drive-path={item.path} className="border-b border-border-light last:border-0">
          {item.is_dir ? (
            <button
              type="button"
              onClick={() => driveBrowser.go(item.path)}
              className={`flex w-full cursor-pointer items-center gap-3 text-left ${rowHeight(phone)}`}
            >
              <FolderOpen size={20} className="shrink-0 text-text-muted" />
              <span className={`min-w-0 flex-1 truncate text-text-primary ${nameSize(phone)}`}>{item.name}</span>
              <ChevronRight size={16} className="shrink-0 text-text-muted" />
            </button>
          ) : (
            <BookRow item={item} state={state} phone={phone} onAdd={onAdd} />
          )}
        </li>
      ))}
      {found.length > limit && <LoadMoreSentinel loadMore={showMore} />}
    </ul>
  );
}

const rowHeight = (phone: boolean) => (phone ? "min-h-14 py-2" : "min-h-12 py-1.5");
const nameSize = (phone: boolean) => (phone ? "text-callout" : "text-body");

function BookRow({ item, state, phone, onAdd }: {
  item: DriveItem;
  state: DriveBrowserState;
  phone: boolean;
  onAdd: (path: string) => void;
}) {
  const { t } = useTranslation();
  const download = state.download?.path === item.path ? state.download : null;
  const failed = state.failed?.path === item.path ? state.failed : null;
  // All of it is here: what is left is the import, which cannot be stopped.
  const adding = download !== null && download.total > 0 && download.received >= download.total;
  const size = driveFileSize(item.size);
  return (
    <div className={`flex items-center gap-3 ${rowHeight(phone)}`}>
      <FileText size={20} className="shrink-0 text-text-muted" />
      <div className="min-w-0 flex-1">
        <p className={`truncate text-text-primary ${nameSize(phone)}`} title={item.name}>{item.name}</p>
        {download ? (
          <div className="mt-1.5 flex items-center gap-2">
            <ProgressBar
              className="w-32"
              label={t("libraryDrive.download")}
              value={download.total > 0 && !adding ? download.received / download.total : null}
            />
            <span className="text-caption tabular-nums text-text-muted">
              {adding ? t("libraryDrive.adding") : download.received > 0 && driveProgress(download.received, download.total)}
            </span>
          </div>
        ) : failed ? (
          <p role="alert" className="text-caption text-danger-text">{t(failed.errorKey, { name: item.name })}</p>
        ) : (
          size && <p className="text-caption text-text-muted">{size}</p>
        )}
      </div>
      {download ? (
        !adding && (
          <Button variant="ghost" size="sm" disabled={download.cancelling} onClick={driveBrowser.cancel}>
            {t("libraryDrive.cancel")}
          </Button>
        )
      ) : item.book_id ? (
        <span className="flex shrink-0 items-center gap-1 text-caption text-text-muted">
          <Check size={14} />
          {t("libraryDrive.onShelf")}
        </span>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={state.download !== null}
          onClick={() => onAdd(item.path)}
        >
          {t(failed ? "libraryDrive.retry" : "libraryDrive.add")}
        </Button>
      )}
    </div>
  );
}
