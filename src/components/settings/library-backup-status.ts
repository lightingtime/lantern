export interface LibraryBackupStatus {
  /** Rises with every snapshot the backend takes. */
  revision: number;
  dir: string | null;
  online: boolean;
  auto: boolean;
  running: boolean;
  copied: number;
  total: number;
  last_at: number | null;
  books_backed_up: number;
  books_unavailable: number;
  error: string | null;
}

/** A short backup can finish before the command that started it has replied,
 * so the older "running" reply must not replace the final event. */
export function newerBackupStatus(
  shown: LibraryBackupStatus | null,
  next: LibraryBackupStatus,
): LibraryBackupStatus {
  return shown && shown.revision > next.revision ? shown : next;
}

const KNOWN_ERRORS = [
  "LIBRARY_BACKUP_INSIDE_LIBRARY",
  "LIBRARY_BACKUP_RECOVERY_POINT_KEPT",
  "LIBRARY_BACKUP_WRITE_FAILED",
];

/** The i18n key for a failed backup. Offline is a state of the folder row, not an error. */
export function backupErrorKey(error: string | null): string | null {
  if (!error || error.includes("LIBRARY_BACKUP_FOLDER_OFFLINE") || error.includes("LIBRARY_BACKUP_NOT_CONFIGURED")) {
    return null;
  }
  const code = KNOWN_ERRORS.find((candidate) => error.includes(candidate));
  return `settings.libraryBackup.error.${code ?? "unknown"}`;
}
