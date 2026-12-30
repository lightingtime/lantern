# WebDAV transport for sync (package 1)

Status: code and tests in `src-tauri/src/sync/remote/`; not yet started by the app.
Plan of record: the Android and cloud-drive work packages (package 1), with the
roadmap's changes (version checks go through `sync::compat`, G1).

## What it is

The sync engine reads and writes a folder. On Apple devices iCloud moves that folder's
files. On Windows and Android, `data_dir` will be an ordinary local folder with the same
layout, and this module moves its files to and from a WebDAV drive (坚果云 or any other
WebDAV server), under a fixed `Lantern/` folder.

The engine, the event and snapshot formats and their version numbers are unchanged. The
transport never parses a log or snapshot; it moves bytes and checks sizes.

## Pieces

| File | Role |
|---|---|
| `store.rs` | `RemoteStore`: list, stat, get (with resume), put (atomic, with a precondition), delete (with a precondition), ensure_dir. Error kinds and which are transient. |
| `webdav.rs` | `WebDavStore`. Upload = PUT to a hidden temporary name, check the target's fingerprint, MOVE over it (`UploadMode::Direct` is a plain PUT with `If-Match` for a server whose MOVE is unusable). Per-request retry with backoff and `Retry-After`. https only unless the user accepts plain http; the password lives only in the `Authorization` header and never in `Debug` output. |
| `paths.rs` | Which files travel, who owns each (this device, another device, shared content), and the largest copy fetched (the engine's own read caps for logs and snapshots). Everything else, including names that fail the engine's path rules, is ignored both ways. |
| `state.rs` | The last-synced record (remote fingerprint, local size and mtime per file) in the local app folder. Reset when the account or folder changes. |
| `transfer.rs` | One pass: three-way comparison against the record, then uploads, downloads and deletions in a fixed order. |
| `waiting.rs` | What has not gone up yet, from the record and the folder, for the reset dialog. |
| `runner.rs` | When passes run, and backoff after failures. |
| `library.rs` | `LibraryDrive`: looking at and downloading books from a drive the user keeps them on. Not part of sync; see below. |
| `testing.rs`, `tests.rs` | An in-process WebDAV server with fault switches, and the integration tests. |

## Rules

These came out of the independent review of PR #228 (`/mnt/project-files/roadmap-2026-12-03/包1-审核.md`)
and the planner's general rules that followed. Each has a test in `tests.rs`.

- **Ownership is by name only, never by time or size.** Three code paths:
  - *Own files* (`logs/<me>.jsonl`, `logs/<me>.snapshot.json`, `devices/<me>.json`, plus any
    id `TransferConfig::also_owned` claims, such as package 12's imported snapshots) go up.
    Each upload names the remote version it replaces. With no record of having written the
    remote copy (record lost, copied app folder), the remote copy is fetched and compared:
    equal → adopted; for a log, a prefix of the local one → uploaded; anything else → own
    uploads stop and the pass reports `own_conflict` ("这台设备的同步文件在别处被改过");
    the user decides (`take_over_own_files`). An own log that did not only grow (checked
    against a hash of the bytes last sent) and came with no new snapshot is compared the same
    way, so a reset local folder cannot replace the history on the drive. An own file missing
    here is restored from the drive, never over one the engine wrote meanwhile (a hard link
    where the system allows one; Android forbids them to apps, so there it checks, then
    renames: `transfer::place_new`).
  - *Another device's* log, snapshot and manifest come down only (`decide_peer` has no upload
    or delete to return). A local copy that changed in any way is replaced by the owner's
    version; one removed from the drive is left here for the engine.
  - *Shared content* (covers, fonts, books, sources) is three-way: a change on one side is
    copied to the other; a change on both is settled for the remote copy.
  - `ai-notes/<book>.<device>.json.gz` (`sync::ai_notes`; switch `ai_notes::ENABLED`) is
    shared content too, but its owner rewrites it under one name. When the two copies may
    differ, both are read and the one with the higher `rev` replaces the other, a broken one
    giving way to a whole one (`Action::CompareAiNotes`). A download never replaces a file
    that landed here meanwhile.
- **"Missing" never means "delete".** Missing here → download; missing on the drive →
  upload (or, for content unchanged here since it was in step, nothing: the engine is about to
  remove it). The transfer never deletes a local file; the engine does, from tombstones.
- **Remote deletions come only from the queue** (`queue_remote_delete`), fed by the engine
  (a removed book's files, the own manifest when sync is turned off) and package 12. Another
  device's files cannot be queued. More than 5 queued deletions, or more than 10 % of the
  files on the drive (once it holds 20), are held (`PassReport::held_deletions`) until
  `confirm_deletions`; only the deletions wait, the rest of the pass runs. Queued files are
  never fetched back. `ai-notes/` files count toward neither number, and wait with the rest
  while deletions are held; the caller queues them only for a book with a record of its
  deletion. Another device keeps the notes of a deleted book while files of that book are
  still in its folder (30 days at most), as the deleting device may be holding them. One
  gap: a phone that leaves books on the drive has only the cover to go by.
- **"Remove device"** is the single exception to "another device's files are never deleted
  from here": `remove_peer_remote(device)`, called only by that settings command, never by a
  pass. It first brings that device's current log, snapshot and manifest down (refusing with
  `PeerNotRead` if it cannot), then deletes each from the drive only if still unchanged
  (a device that wrote meanwhile stops it with a precondition error). Not this device, nor
  an id `also_owned` claims. Other devices see the files gone: they delete nothing and
  report the device in `PassReport::peers_gone`. A file over its read cap can never be read;
  the settings then tell the user its content cannot reach this library and, on
  confirmation, call `remove_peer_remote(device, true)` to delete it anyway. A device still in use comes back when it
  next uploads, as on iCloud.
- **A file that fails on its own** is recorded with its version and the pass goes on.
  Permanent failures (413, over `MAX_UPLOAD_BYTES` or a read cap) are not retried until the
  file changes and show as "cannot sync" (`PassReport::failed`); an unexpected refusal (other
  4xx, a redirect) is retried after 6 hours, doubling; others back off per file (1 min
  doubling, at most a day; a kept partial download resumes at once). Uploads over 8 MB are
  not resent inside the request after a timeout or a cut connection (a 429/503, which
  took no body, gets one more try); the next pass sends them again. Only connection
  and account failures (offline, throttled, sign-in, drive full, held deletions) stop the
  pass; a book upload that times out is also backed off on its own. Files already sent are
  never sent again within a pass.
- A log is uploaded up to its last newline, so an append in progress never travels half; an
  own log over 20,000 lines is refused like one over 16 MB.
- **Order:** covers and fonts; snapshots; logs; manifests; books; then queued deletions (log,
  snapshot, manifest). Snapshot before log keeps a reader from holding a freshly truncated log
  with the old snapshot; an own log also waits while the own snapshot on disk is newer than
  the one on the drive.
- **Books** come down on demand (`fetch`) unless set to eager, and go up only while book
  uploads are allowed (to be switched off on metered connections, package 10).
- **Size caps:** a remote file over its cap is not fetched, also when the listing
  understates its size; refused once per version, then skipped quietly. Uploads are checked
  against the file's cap and `MAX_UPLOAD_BYTES` (500 MB, a conservative guess until package
  0 measures 坚果云's single-file limit) before any byte is sent.
- **Downloads** land as a hidden `.name.lantern-dl` and are renamed into place; the engine's
  watcher reacts to the rename. A cut-off download of 256 KB or more is resumed with
  `Range` + `If-Range` against the same etag.
- **坚果云** refuses `MOVE` onto an existing file (409, even with `Overwrite: T`) and ignores
  `If-None-Match: *`. The store notices the first 409 and from then on replaces existing files
  with a direct `PUT` + `If-Match`; new files keep temporary name + `MOVE` with `Overwrite: F`,
  and a direct create looks first instead of trusting `If-None-Match`. A 409 counts only when
  the destination exists (409 also means a missing parent folder). The rule is preset for the
  坚果云 host (`WebDavConfig::move_overwrite_refused`); package 2 can also save
  `WebDavStore::move_overwrite_refused()` with the account so the first replacement after a
  start is not sent twice. `remote_cut_off_direct_put_leaves_the_old_file` checks on a real
  server that a cut-off direct replacement leaves the old file whole. Every top-level folder
  there is a "sync folder" WebDAV cannot delete; the conformance test therefore works in a
  random folder under a fixed parent (`LANTERN_WEBDAV_TEST_PARENT`, default `lantern-ci`).
- **Temporary uploads** carry `WebDavConfig::temp_tag` (set it to the device id); a pass
  removes this device's leftovers from cut-off uploads.
- **A remote folder that is gone** is recreated and refilled from this device.

## Reading books from a drive (`library.rs`)

`LibraryDrive` shares `WebDavStore` with sync and nothing else: no `Lantern/` folder, no
record, an account of its own.

`commands/library_drive.rs` holds that account: address, user name and password as one value
in `secrets.db` (`library_drive.account`), so it is replaced and removed in one step. It is
never synced or backed up, and a reset removes it. Connecting lists the address once, writes
nothing to the drive, and keeps the account before when it fails or when a later change
overtook it. Errors are `LIBRARY_DRIVE_<CODE>`, without address, path or the server's words.
The account is set in 设置 › 书库与同步 (`LibraryDriveSettings.tsx`): a password typed again
to change the address, and the unencrypted warning on screen before an `http://` address can
be used. The screens stay hidden until `LIBRARY_DRIVE_READY` in `components/library-drive.ts`
is turned on; localStorage `lantern:library-drive-preview` = `1` shows them for a test.

A download goes to `library-drive-tmp/<random>/` in the local data folder, then through the
import a picked file takes, and is deleted however that went (at the next launch after a
kill). A cut one goes on from where it stopped. The local name is made safe for every
system, never used as the server gave it. A reply of another size than listed, or a web page
under a book's name (a sign-in, an expired link), is refused before the import. The version
and content hash of each imported file are kept under `library_drive.seen`, which goes with
the account; a listing marks a file whose version is unchanged and whose content is on the
shelf.

- **It cannot write.** The store is private to it, and it offers list, stat and download only.
- Paths are relative to the address the user typed; `.`, `..` and empty segments are refused.
- **Redirected downloads are followed** (`follow_redirects`, at most 5): many servers answer a
  GET with a link to where the file really is. The password goes only to the origin the user
  typed, and https is never left for http. A cut download that is redirected starts again
  from the beginning: the other address cannot be trusted to compare the version. Sync still
  treats a redirect as an error.
- **No limit on the whole request** (`idle_timeout`): a large book on a slow drive may take
  long, so only 60 seconds of silence ends it.
  A request that got no answer in that time is not sent again within `send`, as it is for
  sync: someone is waiting. A download cut part way still gets its next try.
- **403 is `Forbidden`, 401 is `Auth`**, so the screen can tell "no permission here" from
  "wrong password". Sync gives both the code `auth`, as before.

## Wiring conventions (for packages 2, 10 and 12)

- Turning sync off, switching account or folder: stop the runner, then delete the record
  file, then touch `data_dir`.
- 重置全部数据: mark sync off, then abort the runner, a pass under way included
  (`remote_sync::stop_for_reset`). `start` checks that sync is still on under the lock that
  holds the handle, so a transfer starting meanwhile is not kept. The next launch deletes
  the record file and `cloud-sync` with the rest of the local data (`reset.rs`); the drive
  keeps its copy, since a file missing here is never deleted there.
  Its dialog first says what has not gone up (`waiting.rs`: the folder against the transfer
  record, no network), and says so when that cannot be told.
- `own_conflict` and permanent failures must be visible, with "use this device's copy"
  (`take_over_own_files`) and "try again" (`retry_failed`); otherwise sync stops silently.
- Deleting a book: the engine removes the local files and queues them with
  `queue_remote_delete`. Freeing space for an on-demand book (package 10) only removes the
  local file; it is not queued and the drive keeps it.
- `held_deletions` is shown as one line, "N files waiting to be deleted from the drive", with
  a confirm button that calls `confirm_deletions`.
- "Remove device": `remove_peer_remote` first, then an engine tick (so the device's events
  are in the library and travel on in this device's snapshot), then `peers::delete_peer` for
  the local copies. `peers_gone` marks the device as removed in the UI on other devices.
- Package 12: imports are owned through `also_owned` (`remote_sync::imports_owned_by`), and an
  import on a cloud-drive device goes into its sync folder (`commands::transfer::shared_dir_for`).
  Signing out removes this device's import snapshots from the drive with its manifest: like
  the manifest, a direct delete rather than the queue, since the transfer has stopped by then.
  A future "clear this import" while signed in goes through `queue_remote_delete`. While the
  import record cannot be read, the claim keeps the last list read
  (`sync::transfer::imports_owned_by`). A claimed file met on the drive with no record of
  uploading it (a sign-out that could not delete it) is replaced, not reported as
  `own_conflict`: only this device can write a derived id.

## Cost and pacing (placeholders until the 坚果云 measurements)

- A quiet pass is two PROPFINDs (`logs/`, `devices/`). Content folders are listed when a
  device file moved, when local content changed, after an unfinished pass, on "sync now",
  for three passes after a peer's log moved, and every tenth pass.
- The own manifest (rewritten by every engine tick for `last_seen`) goes up at most every
  10 minutes.
- Runner: a pass at start; every 60 s in front; 8 s after a local write; at once on
  coming to the front, on going to the back, and on "sync now". After a failure: 15 s,
  doubling, at most 10 min, or longer when the server sent `Retry-After`.
- `SyncNowWait`: like `SyncNow`, a whole pass at once (no backoff wait), and when that
  pass ends the waiter gets its `PassSummary` (files and bytes up and down) or the error
  code. "Sync everything" (`sync_now_all`) uses it.
- One request: four tries, 1 s doubling, at most 30 s per wait.

## Left for later packages

- Package 2: sign-in screen, password in `secrets.db`, starting the runner from app start
  and calling `local_changed` from the outbox flush, showing `RemoteStatus` (including
  `own_conflict` and refused files). Version prompts go through `sync::compat` (G1).
- Package 10 (done, `docs/impls/android-cloud-sync.md`): Android lifecycle (`set_foreground`),
  metered networks (`set_upload_books`), opening a book that is not downloaded (`fetch`).
- Not done: downloading only the appended tail of a peer log (whole files are re-fetched;
  logs are compacted near 2 MB); servers without etags fall back to size + modification time,
  which can miss two same-size writes within one second.

## Tests

`cargo test --lib sync::remote` runs against the in-process server: two devices syncing
through it end to end (the second device's replay engine applies what arrived), a quiet
pass's request count, upload order, whole-line log uploads, offline and recovery, 429 with
retries and `Retry-After`, an upload cut part way, a download cut part way and resumed, an
own file changed elsewhere, own files with no record, a restarted own log, a compaction,
the review's two P0 repros (a wiped local folder; a peer's file touched here), deletions
only from the queue and the confirmation brake, a removed device, per-file failures (413,
500, over the upload limit), the event-line cap, leftover temporary uploads, oversize and
understated files, hostile names, on-demand books and metered uploads, a wiped remote
folder, direct upload mode, wrong password, store preconditions, and the runner's pacing
and backoff.

`remote_conformance` runs the store calls against a real server when
`LANTERN_WEBDAV_TEST_URL` (and `_USER`, `_PASSWORD`) is set; CI runs it against dufs.
The 坚果云 run waits for the test account (package 0).
