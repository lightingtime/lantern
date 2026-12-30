/**
 * Adding books from a WebDAV drive (docs/impls/webdav-transport.md, "Reading
 * books from a drive"): what the settings block and the folder browser share.
 */

/** Off until every part is in place; `libraryDriveOffered` is the only reader. */
const LIBRARY_DRIVE_READY = false;
/** Set to "1" to look at the unfinished screens in a test build or the harness. */
export const LIBRARY_DRIVE_PREVIEW_KEY = "lantern:library-drive-preview";

export function libraryDriveOffered(): boolean {
  if (LIBRARY_DRIVE_READY) return true;
  try {
    return localStorage.getItem(LIBRARY_DRIVE_PREVIEW_KEY) === "1";
  } catch {
    return false;
  }
}

/** What `library_drive_status` returns; the password never leaves the backend. */
export interface LibraryDriveAccount {
  server_url: string;
  username: string;
  plain_http_accepted: boolean;
}

/** `http://` sends the password and the books unencrypted, so the reader is told first. */
export function isPlainHttp(address: string): boolean {
  return /^http:\/\//i.test(address);
}

const ERROR_KEYS: Record<string, string> = {
  AUTH: "libraryDrive.error.auth",
  FORBIDDEN: "libraryDrive.error.forbidden",
  NOT_FOUND: "libraryDrive.error.notFound",
  OFFLINE: "libraryDrive.error.offline",
  INTERRUPTED: "libraryDrive.error.interrupted",
  THROTTLED: "libraryDrive.error.throttled",
  SERVER_ERROR: "libraryDrive.error.server",
  PROTOCOL: "libraryDrive.error.notWebdav",
  CONFIG: "libraryDrive.error.config",
  PLAIN_HTTP: "libraryDrive.plainHttp",
  NOT_CONNECTED: "libraryDrive.error.notConnected",
  BUSY: "libraryDrive.error.busy",
  NOT_A_BOOK: "libraryDrive.error.notABook",
  TOO_LARGE: "libraryDrive.error.tooLarge",
  DISK_FULL: "libraryDrive.error.diskFull",
  LOCAL_IO: "libraryDrive.error.localIo",
};

/**
 * The sentence for an error a `library_drive_*` command returned, or null when
 * there is nothing to say: a later connect or disconnect overtook this one, or
 * the reader cancelled it.
 */
export function libraryDriveErrorKey(error: string): string | null {
  const code = /LIBRARY_DRIVE_([A-Z_]+)/.exec(error)?.[1] ?? "";
  if (code === "SUPERSEDED" || code === "CANCELLED") return null;
  return ERROR_KEYS[code] ?? "libraryDrive.error.generic";
}

/** 「0.8 MB」, 「38 MB」; empty when the drive did not say. */
export function driveFileSize(bytes: number): string {
  if (bytes <= 0) return "";
  if (bytes < 100 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${megabytes(bytes, bytes)} MB`;
}

/** 「16 / 38 MB」, or only what has come when the drive gives no size. */
export function driveProgress(received: number, total: number): string {
  if (total <= 0) return `${megabytes(received, received)} MB`;
  return `${megabytes(received, total)} / ${megabytes(total, total)} MB`;
}

/** A decimal only while the whole is small enough for one to matter. */
function megabytes(bytes: number, whole: number): string {
  const mb = bytes / (1024 * 1024);
  return whole < 10 * 1024 * 1024 ? mb.toFixed(1) : String(Math.round(mb));
}
