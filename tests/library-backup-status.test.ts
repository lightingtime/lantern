import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { backupErrorKey, newerBackupStatus, type LibraryBackupStatus } from "../src/components/settings/library-backup-status.ts";

function status(revision: number, running: boolean): LibraryBackupStatus {
  return {
    revision,
    running,
    dir: "/backup",
    online: true,
    auto: false,
    copied: 0,
    total: 0,
    last_at: running ? null : 1,
    books_backed_up: running ? 0 : 5,
    books_unavailable: 0,
    error: null,
  };
}

test("the reply of a command does not replace the final event that overtook it", () => {
  const finished = status(3, false);
  assert.equal(newerBackupStatus(finished, status(2, true)), finished);
});

test("the first status and every newer one are shown", () => {
  const first = status(1, true);
  assert.equal(newerBackupStatus(null, first), first);
  const finished = status(2, false);
  assert.equal(newerBackupStatus(first, finished), finished);
});

test("a protected recovery point is not reported as a full or read-only folder", () => {
  const key = backupErrorKey("LIBRARY_BACKUP_RECOVERY_POINT_KEPT");
  assert.equal(key, "settings.libraryBackup.error.LIBRARY_BACKUP_RECOVERY_POINT_KEPT");
  for (const lang of ["en", "zh"]) {
    const strings = JSON.parse(readFileSync(new URL(`../src/i18n/${lang}.json`, import.meta.url), "utf8"));
    assert.equal(typeof strings[key], "string", lang);
  }
});

test("an offline folder is shown in its row, and an unknown failure still says something", () => {
  assert.equal(backupErrorKey("LIBRARY_BACKUP_FOLDER_OFFLINE"), null);
  assert.equal(backupErrorKey("boom"), "settings.libraryBackup.error.unknown");
});
