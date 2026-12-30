//! `ReplayEngine::tick()` — the converge step.
//!
//! Five phases per call:
//! 0. **Drain `_pending_publish`.** Any events the local `SyncWriter`
//!    committed to SQL but failed to append to the device log get
//!    appended here — as a single batched write (one `NSFileCoordinator`
//!    call) instead of per-event. Until they're in the log, peers don't
//!    see them — so this is the publish-retry path that bounds Step 3's
//!    commit-then-flush failure asymmetry.
//! 1. **Discover peers.** Walk `<shared>/logs/*.{jsonl,snapshot.json}` and
//!    bucket by device UUID. The local device is included — its snapshot
//!    is what pulls conflict-copy rows back into local SQL during migration
//!    apply-back, and re-applying its own log events is idempotent.
//! 2. **Read.** For each peer: read snapshot if `_replay_state` says it's
//!    new; read log events with id > `last_event_id` watermark. Peer log
//!    reads have a 30s timeout so iCloud-evicted files don't block
//!    indefinitely — timed-out peers are skipped and retried next tick.
//! 3. **Sort + apply.** Snapshots applied per-peer first, each in chunked
//!    write transactions; a peer's watermarks move only with its snapshot's
//!    last chunk. Events from every peer merged into one global vec
//!    sorted by `(ts, device)`, then applied one per transaction via the
//!    write connection. A failed event blocks only later events from that
//!    same peer during the current tick, preserving its contiguous replay
//!    watermark. The separate read connection (`Db::reader()`) ensures
//!    frontend queries are never blocked by the replay engine.
//! 4. **Commit + advance event watermarks** to the max id seen per peer.
//!
//! Concurrent ticks are serialized by a process-wide mutex; the OS
//! scheduler decides which one runs first, but both produce the same end
//! state because every operation is idempotent.

pub(crate) mod repair;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use tauri::Emitter;

use crate::db::{CachedSql, Db};
use crate::error::{AppError, AppResult};

use super::compat::ReaderVersions;
use super::events::{Event, EventBody};
use super::log::{self, EventLog, LogItem};
use super::merge;
use super::peers;
use super::snapshot::{self, Snapshot};

/// Process-wide lock so two callers don't run `tick` concurrently. The lock
/// is purely for throughput hygiene — concurrent ticks are functionally safe
/// because every operation is idempotent — but they'd duplicate I/O work.
static TICK_MUTEX: Mutex<()> = Mutex::new(());

/// Acquire and immediately release TICK_MUTEX. Used by `sync_disable`
/// to wait for a cancelled tick to finish before starting copy-back.
pub fn tick_mutex_wait() {
    let _guard = TICK_MUTEX.lock().unwrap_or_else(|e| e.into_inner());
}

/// Process-wide lock that serializes `flush_outbox` callers so the
/// outbox drain stays exactly-once. Without it, `SyncWriter::with_tx`'s
/// background flush worker and a concurrent watcher tick could both
/// read the same pending row before either deletes it, then each
/// append the same event to the device log under a fresh ULID — the
/// peer would apply the event twice. Most merges are idempotent (UUID
/// dedup, LWW), but some payload shapes are not safe to publish twice,
/// and even idempotent ones balloon the log. The mutex is entirely
/// outside `db.conn`, so a flush in flight does not block UI writes.
static FLUSH_OUTBOX_MUTEX: Mutex<()> = Mutex::new(());

/// Paths where a timed read stalled (timeout or in-flight). Keyed by
/// canonical path, value is the `Instant` the backoff expires. A path
/// in this set is skipped (no thread spawned) until the backoff
/// elapses. Prevents blocked-thread accumulation when `fs::read`
/// passes the `path.exists()` check but stalls inside the kernel
/// (e.g. iCloud file materialization in progress).
static STALLED_PATHS: Mutex<Option<HashMap<PathBuf, Instant>>> = Mutex::new(None);

/// Paths that currently have a reader thread blocked on `fs::read`.
/// Checked before spawning a new reader — if the previous thread is
/// still alive (timed out but not yet returned), we skip instead of
/// accumulating another blocked OS thread.
///
/// The spawned thread clears its entry via `on_thread_done` when
/// `fs::read` returns, regardless of success or error. On timeout the
/// entry stays set, preventing a duplicate thread until the original
/// completes. Combined with `STALLED_PATHS` backoff, this bounds
/// blocked threads to at most one per path.
static IN_FLIGHT: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

const STALL_BACKOFF: std::time::Duration = std::time::Duration::from_secs(120);

fn is_stalled(path: &Path) -> bool {
    let guard = STALLED_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(map) => map.get(path).is_some_and(|exp| Instant::now() < *exp),
        None => false,
    }
}

fn mark_stalled(path: &Path) {
    let mut guard = STALLED_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    map.insert(path.to_path_buf(), Instant::now() + STALL_BACKOFF);
}

fn clear_stalled(path: &Path) {
    let mut guard = STALLED_PATHS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(path);
    }
}

fn is_in_flight(path: &Path) -> bool {
    let guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    guard.as_ref().is_some_and(|set| set.contains(path))
}

fn mark_in_flight(path: &Path) {
    let mut guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    let set = guard.get_or_insert_with(HashSet::new);
    set.insert(path.to_path_buf());
}

fn clear_in_flight(path: &Path) {
    let mut guard = IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(set) = guard.as_mut() {
        set.remove(path);
    }
}

/// What `tick()` did, surfaced for the "Sync now" UI and for tests.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReplayReport {
    pub outbox_flushed: usize,
    pub snapshots_applied: usize,
    pub events_applied: usize,
    pub peers_seen: usize,
}

#[derive(Clone, serde::Serialize)]
struct SyncProgress {
    applied: usize,
    total: usize,
}

/// Payload of `sync-applied`: how much one tick changed. Counts only; the
/// shelf reads the library again for the rows themselves.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
struct SyncApplied {
    snapshots: usize,
    events: usize,
}

impl SyncApplied {
    /// `None` for a tick that applied nothing from peers, so the shelf is not
    /// reloaded for a tick that only flushed this device's own outbox.
    fn of(report: &ReplayReport) -> Option<Self> {
        (report.snapshots_applied > 0 || report.events_applied > 0).then_some(Self {
            snapshots: report.snapshots_applied,
            events: report.events_applied,
        })
    }
}

/// Tell the frontend a tick applied peer data (`sync-applied`). Home reloads
/// its book list, counts and collections, debounced.
fn emit_sync_applied<R: tauri::Runtime>(app: &tauri::AppHandle<R>, report: &ReplayReport) {
    if let Some(payload) = SyncApplied::of(report) {
        let _ = app.emit("sync-applied", payload);
    }
}

pub struct ReplayEngine {
    pub shared_dir: PathBuf,
    pub self_device: String,
    /// Own log handle, shared with `SyncWriter`. `tick()` writes here when
    /// flushing the outbox.
    pub own_log: Arc<EventLog>,
    /// Handle for emitting non-modal frontend events (e.g.
    /// `sync-covers-ingested`) from any tick — including the silent
    /// watcher ticks where covers actually land. Deliberately separate
    /// from `tick_with_progress`'s `app_handle` parameter, which drives
    /// the `sync-progress` modal and is `None` for watcher ticks.
    app_handle: Option<tauri::AppHandle>,
    /// Set to `true` by `cancel()` to abort an in-flight tick early.
    /// Checked between snapshot chunks in Phase B and between events in
    /// Phase C so a `sync_disable` doesn't have to wait for a long replay
    /// to finish.
    cancelled: std::sync::atomic::AtomicBool,
    /// A pass ran since the `ai-notes/` files were last read.
    pub(super) ai_notes_due: std::sync::atomic::AtomicBool,
    /// Ids of imported fonts whose bytes were on disk as of the last tick.
    /// Font availability is derived, non-durable state — a fact about this
    /// device's disk right now, recomputable in a millisecond — so it lives
    /// here rather than in a table. (`book_asset_local_state` is the heavier
    /// precedent, but book assets carry error codes and verification results
    /// worth persisting; a font is either present or it is not.) The engine
    /// emits `custom-fonts-changed` when this set changes across a tick.
    available_fonts: std::sync::Mutex<std::collections::BTreeSet<String>>,
    /// Waiting parked notes seen at the last legacy detach-pair scan. A new
    /// scan runs only when more are waiting (`repair::scan_detach_pairs`).
    detach_scan_waiting: std::sync::atomic::AtomicI64,
    /// Detach-pair proofs found in this tick's validated peer logs.
    detach_proofs: std::sync::Mutex<Vec<(String, String)>>,
    /// Versions this engine reads at. Always `ReaderVersions::CURRENT` outside
    /// tests, which lower it to play an older build.
    reader: ReaderVersions,
    repair: bool,
    /// Most snapshot rows one Phase B write transaction carries. Always
    /// `REPLAY_BATCH_EVENTS` outside tests, which lower it to cut a small
    /// snapshot into many chunks.
    snapshot_chunk_rows: usize,
    /// Wall-clock budget per snapshot chunk. Always `REPLAY_BATCH_BUDGET`
    /// outside tests; `snapshot_chunk_rows` raises it so row-count chunking
    /// tests are not split early under parallel test CPU contention.
    #[cfg(test)]
    snapshot_chunk_budget: std::time::Duration,
}

impl ReplayEngine {
    pub fn new(shared_dir: PathBuf, self_device: String, own_log: Arc<EventLog>) -> Self {
        Self {
            shared_dir,
            self_device,
            own_log,
            app_handle: None,
            cancelled: std::sync::atomic::AtomicBool::new(false),
            ai_notes_due: std::sync::atomic::AtomicBool::new(false),
            available_fonts: std::sync::Mutex::new(std::collections::BTreeSet::new()),
            detach_scan_waiting: std::sync::atomic::AtomicI64::new(0),
            detach_proofs: std::sync::Mutex::new(Vec::new()),
            reader: ReaderVersions::CURRENT,
            repair: super::SYNC_REPAIR_ENABLED,
            snapshot_chunk_rows: REPLAY_BATCH_EVENTS,
            #[cfg(test)]
            snapshot_chunk_budget: REPLAY_BATCH_BUDGET,
        }
    }

    /// Apply snapshots in chunks of `rows` rows. Tests only.
    #[cfg(test)]
    pub(crate) fn snapshot_chunk_rows(mut self, rows: usize) -> Self {
        self.snapshot_chunk_rows = rows.max(1);
        self.snapshot_chunk_budget = std::time::Duration::from_secs(60);
        self
    }

    #[cfg(test)]
    pub(crate) fn with_repair(mut self) -> Self {
        self.repair = true;
        self.reading_at(ReaderVersions::for_sync_repair(true))
    }

    /// Read as an older build would. Tests only.
    #[cfg(test)]
    pub(crate) fn reading_at(mut self, reader: ReaderVersions) -> Self {
        self.reader = reader;
        self
    }

    /// Attach an `AppHandle` so ticks can emit non-modal frontend events.
    /// Set at both engine boot sites (`boot_sync_engine`, `sync_enable`).
    pub fn with_app_handle(mut self, handle: tauri::AppHandle) -> Self {
        self.app_handle = Some(handle);
        self
    }

    /// Signal any in-flight tick to stop after the current event.
    pub fn cancel(&self) {
        self.cancelled
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// A file this device writes changed outside the event log: the drive, if
    /// there is one, has something to fetch.
    pub(super) fn ai_notes_written(&self) {
        use tauri::Manager;
        if let Some(remote) = self
            .app_handle
            .as_ref()
            .and_then(|handle| handle.try_state::<crate::commands::remote_sync::RemoteSyncState>())
        {
            remote.local_changed();
        }
    }

    /// Files of deleted books left the folder: the drive drops them too.
    pub(super) fn ai_notes_removed(&self, removed: Vec<String>) {
        if let Some(handle) = &self.app_handle {
            crate::commands::remote_sync::queue_deleted_notes(handle, removed);
        }
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Pull down any imported-font file that is still an iCloud placeholder and
    /// report whether the set of locally-available fonts changed.
    ///
    /// Only the catalog row travels through the event log; a font may be
    /// several megabytes, well past the 256 KiB per-line cap. So a row can
    /// legitimately exist here before its bytes do. That is a normal transient
    /// state, and the UI is expected to keep such a font selected rather than
    /// treat it as deleted.
    ///
    /// The file is verified by size only. Unlike a book asset there is no
    /// recorded content hash to check against — but the *name* is the hash:
    /// the importer writes `<sha256>.<ext>`, so a corrupt file would have to
    /// collide with SHA-256 to be accepted under the right name.
    fn reconcile_custom_fonts(&self, db: &Db) -> bool {
        let Ok(font_dir) = db.data_dir().map(|dir| dir.join("imported-fonts")) else {
            return false;
        };
        let catalog: Vec<(String, String, i64)> = {
            let Ok(conn) = db.read_conn.lock() else {
                return false;
            };
            let Ok(mut statement) =
                conn.prepare("SELECT id, file_name, file_size FROM custom_fonts")
            else {
                return false;
            };
            let Ok(rows) = statement.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)?))
            }) else {
                return false;
            };
            match rows.collect::<Result<Vec<_>, _>>() {
                Ok(rows) => rows,
                Err(_) => return false,
            }
        };

        let mut available = std::collections::BTreeSet::new();
        for (id, file_name, file_size) in catalog {
            let path = font_dir.join(&file_name);
            match crate::icloud::file_availability(&path) {
                crate::icloud::FileAvailability::ICloudPlaceholder => {
                    crate::icloud::trigger_download_file(&path);
                }
                crate::icloud::FileAvailability::Missing
                | crate::icloud::FileAvailability::Unreadable => {}
                crate::icloud::FileAvailability::Available => {
                    // A partially-materialized download is worse than a missing
                    // one: the browser would install a broken @font-face and
                    // render garbage rather than falling back.
                    let usable = fs::symlink_metadata(&path).is_ok_and(|metadata| {
                        !metadata.file_type().is_symlink()
                            && metadata.is_file()
                            && metadata.len() == u64::try_from(file_size).unwrap_or(u64::MAX)
                    });
                    if usable {
                        available.insert(id);
                    }
                }
            }
        }

        let Ok(mut previous) = self.available_fonts.lock() else {
            return false;
        };
        if *previous == available {
            return false;
        }
        *previous = available;
        true
    }

    /// Run a single replay pass.
    ///
    /// Takes `&Db` rather than `&mut Connection` so the SQLite mutex
    /// can be released around the slow iCloud I/O — `flush_outbox`,
    /// `write_own_manifest`, and `compact_own_log` all hit
    /// `NSFileCoordinator`, and holding `db.conn` across those waits
    /// previously serialized every UI write (`import_book` etc.)
    /// behind the watcher's tick.
    pub fn tick(&self, db: &Db) -> AppResult<ReplayReport> {
        self.tick_with_progress(db, None)
    }

    /// Like `tick` but emits `sync-progress` events via the provided
    /// AppHandle so the frontend can show a progress indicator during
    /// the initial sync. Watcher ticks pass `None` (silent).
    pub fn tick_with_progress(
        &self,
        db: &Db,
        app_handle: Option<&tauri::AppHandle>,
    ) -> AppResult<ReplayReport> {
        let result = self.tick_inner(db, app_handle);
        // Every tick that changed the library tells the shelf, watcher ticks
        // included: they apply most of what peers write while the app is open,
        // and otherwise only `sync-initial-tick-done` refreshed the book list.
        // A notice only, sent after the tick's transactions have committed and
        // its watermarks moved; it changes neither.
        if let (Ok(report), Some(app)) = (&result, self.app_handle.as_ref().or(app_handle)) {
            emit_sync_applied(app, report);
        }
        // The app-wide sync status hears how every tick ended (watcher
        // ticks too). Recorded after the tick lock is released.
        if let Some(app) = app_handle.or(self.app_handle.as_ref()) {
            let note = match &result {
                Ok(_) => Ok(()),
                Err(e) => Err(super::activity::folder_error_code(e)),
            };
            super::activity::note_folder_tick(app, note);
        }
        result
    }

    fn tick_inner(
        &self,
        db: &Db,
        app_handle: Option<&tauri::AppHandle>,
    ) -> AppResult<ReplayReport> {
        self.tick_inner_with_gate(db, app_handle, crate::lifecycle::gate(), |_| {})
    }

    fn tick_inner_with_gate(
        &self,
        db: &Db,
        app_handle: Option<&tauri::AppHandle>,
        gate: &crate::lifecycle::SuspensionGate,
        on_outbox_batch_done: impl FnMut(usize),
    ) -> AppResult<ReplayReport> {
        let _guard = TICK_MUTEX
            .lock()
            .map_err(|e| AppError::Other(format!("replay tick mutex poisoned: {e}")))?;

        self.cancelled
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let started = std::time::Instant::now();

        if let Some(handle) = app_handle {
            let _ = handle.emit(
                "sync-progress",
                SyncProgress {
                    applied: 0,
                    total: 0,
                },
            );
        }

        // Phase 0 — drain the outbox into the device log. Takes a lifecycle
        // permit per batch (released between batches) so iOS suspension does
        // not wait out a large multi-batch upload and its compactions.
        let mut outbox_flushed =
            flush_outbox_with_gate(db, &self.own_log, gate, None, on_outbox_batch_done)?;

        // Hold a lifecycle permit across peer replay, asset reconciliation,
        // heartbeat, and own-log compaction so iOS suspension waits for this
        // pass to settle rather than freezing mid-transaction. Taken after
        // Phase 0 so an outbox drain can still stop cleanly between batches.
        let _permit = gate.permit();

        // Phase 1 — discover peers (including self). Pure fs read.
        let peers = discover_peers(&self.shared_dir)?;
        let peers_seen = peers.len();

        ::log::info!(
            "sync: handshake peers={peers_seen} self={self_device}",
            self_device = self.self_device,
        );

        // A peer this device skipped content from, while it read at a lower
        // version than it does now, is read again from the start.
        reset_skipped_peers(db, self.reader)?;
        // Peers marked to be read again from the start (migration 089, and
        // the peers `reset_skipped_peers` just marked). One without a
        // snapshot is cleared here; one with a snapshot is cleared in the
        // transaction that applies its last rows (Phase B), so a snapshot that
        // cannot be read, is refused, must stop or stops part way leaves the
        // peer as it was.
        let reread = reread_marked_peers(db, &self.self_device, &peers)?;

        // Phase 2/3/4 — read peer files (no SQL lock), then apply in
        // one tx. The disk I/O for snapshots and peer logs lives
        // inside `apply_in_tx`'s "Phase A" so an iCloud-stalled or
        // large peer file does not stall any concurrent UI writes
        // behind the watcher tick. The PRAGMA wrap also lives inside
        // `apply_in_tx` so any error path still restores FK = ON.
        let (snapshots_applied, events_applied) = self
            .apply_in_tx(db, &peers, &reread, app_handle)
            .inspect_err(|e| {
                ::log::error!("sync: batch apply failed: {e}");
            })?;

        let events_applied = events_applied + self.retry_deferred_updates(db)?;
        if self.repair {
            // Best effort: a failed scan leaves the edits parked, as before.
            if let Err(e) = self.scan_detach_pairs(db) {
                ::log::warn!("sync: legacy detach scan failed: {e}");
            }
        }
        let events_applied = events_applied + self.retry_parked_notes(db)?;
        let covers_ingested = ingest_peer_covers(&self.shared_dir, db);
        if covers_ingested > 0 {
            // Covers land on watcher ticks (the placeholder triggered for
            // download a tick or two earlier), which pass `None` for the
            // modal `app_handle`. Use the engine-held handle so the grid
            // refreshes when covers fill in — otherwise blank cards persist
            // until the user navigates or relaunches.
            if let Some(handle) = &self.app_handle {
                let _ = handle.emit("sync-covers-ingested", covers_ingested);
            }
        }

        // Read on their own thread, which this pass does not wait for.
        self.ai_notes_due.store(true, std::sync::atomic::Ordering::SeqCst);

        let assets_updated = reconcile_book_assets(&self.shared_dir, db);
        if assets_updated > 0 {
            if let Some(handle) = &self.app_handle {
                let _ = handle.emit("book-assets-changed", assets_updated);
            }
        }

        if self.reconcile_custom_fonts(db) {
            if let Some(handle) = &self.app_handle {
                // Re-read the catalog so the payload carries fresh
                // `file_available` flags. The frontend installs @font-face
                // rules only for the available ones, but keeps the whole
                // catalog as the "selectable" set — a font still in flight
                // must not be downgraded to "system".
                if let Ok(fonts) = crate::commands::fonts::read_custom_fonts(db) {
                    let _ = handle.emit("custom-fonts-changed", fonts);
                }
            }
        }

        if events_applied > 0
            || snapshots_applied > 0
            || outbox_flushed > 0
            || covers_ingested > 0
            || assets_updated > 0
        {
            ::log::info!(
                "sync: batch applied events={events_applied} snapshots={snapshots_applied} outbox_flushed={outbox_flushed} assets_updated={assets_updated} elapsed_ms={}",
                started.elapsed().as_millis(),
            );
        }

        // Stamp self's `_replay_state.updated_at` so the settings
        // UI's "Last sync" reflects every successful tick — not only
        // the ones that happened to move a peer watermark. A no-op
        // `sync_now` click (no peer changes, no outbox drain) still
        // proves the engine is healthy, and the UI deserves to show
        // that. Upserts a NULL-watermark self row on first call.
        {
            let conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            let now = crate::time::now_ms();
            conn.execute(
                "INSERT INTO _replay_state (peer_device, last_snapshot_id, last_event_id, updated_at)
                 VALUES (?1, NULL, NULL, ?2)
                 ON CONFLICT(peer_device) DO UPDATE SET updated_at = excluded.updated_at",
                params![self.self_device, now],
            )?;
        }
        // db.conn released — heartbeat and compaction below run on
        // iCloud without blocking concurrent UI writes.

        // Refresh own peer manifest's `last_seen` so other devices see
        // us as currently active. A failed heartbeat is non-fatal — peers
        // just see a stale `last_seen` until the next tick rewrites it.
        if let Err(e) = peers::write_own_manifest(
            &self.shared_dir,
            &self.self_device,
            &peers::device_name(),
            peers::current_platform(),
            env!("CARGO_PKG_VERSION"),
            crate::time::now_ms(),
        ) {
            ::log::warn!("sync: peer manifest refresh failed: {e}");
        }

        // Background compaction. Cheap probe; only runs the full
        // fold-and-truncate when one of the size/age thresholds trips.
        // Failures are non-fatal — the next tick will retry and the log
        // simply grows in the meantime.
        if snapshot::should_compact(&self.shared_dir, &self.self_device) {
            super::writer::release_progress(db)?;
            drop(_permit);
            outbox_flushed += flush_outbox_with_gate(db, &self.own_log, gate, None, |_| {})?;
            let _permit = gate.permit();
            match snapshot::compact_own_log(&self.shared_dir, &self.own_log, db) {
                Ok(report) if report.snapshot_written => ::log::info!(
                    "sync: compacted own log — {} events folded, {} bytes freed",
                    report.events_folded,
                    report.bytes_freed,
                ),
                Ok(_) => {}
                // Logged, with how many failed in a row, by `compact_own_log`.
                Err(_) => {}
            }
        }

        Ok(ReplayReport {
            outbox_flushed,
            snapshots_applied,
            events_applied,
            peers_seen,
        })
    }

    /// Snapshot apply + log-tail merge.
    ///
    /// Three phases — the conn lock is acquired and released per
    /// operation, same as the rest of the app (import_book, etc.),
    /// so the sync engine never starves frontend reads:
    ///
    /// - **Phase A — read** (no lock): deserialize peer snapshots
    ///   and log files from disk.
    /// - **Phase B — snapshots** (chunked write txs per peer, then read
    ///   watermarks via reader): apply each peer snapshot in write txs of
    ///   at most 500 rows / 50 ms (`apply_snapshot`), then read watermarks
    ///   through `db.reader()` to filter the event list.
    /// - **Phase C — events** (one tx per event): apply events one
    ///   at a time, advancing watermarks after each. Idempotent
    ///   events + per-event watermark means a crash mid-replay
    ///   resumes cleanly on the next tick.
    fn apply_in_tx(
        &self,
        db: &Db,
        peers: &BTreeMap<String, PeerFiles>,
        reread: &HashSet<String>,
        app_handle: Option<&tauri::AppHandle>,
    ) -> AppResult<(usize, usize)> {
        // -- Phase A — read everything from disk. No SQL lock held. --
        // Paths that previously timed out are skipped for STALL_BACKOFF
        // (2 min) to avoid spawning another blocked reader thread. Paths
        // with a reader thread still blocked from a prior tick are also
        // skipped (IN_FLIGHT) — at most one OS thread per path.
        let read_timeout = std::time::Duration::from_secs(30);
        let mut snapshots: Vec<(String, Snapshot, bool)> = Vec::new();
        // Hold back a log that may depend on a snapshot we couldn't apply.
        // Even though a late snapshot can fill missing rows, a tail update
        // could be a no-op until the row it targets exists.
        let mut held_back: HashMap<String, Option<String>> = HashMap::new();
        // Why each peer's snapshot could not be read this tick, `None` when it
        // was. Persisted below for the settings screen.
        let mut snapshot_problems: Vec<(String, Option<&'static str>)> = Vec::new();
        for (device, files) in peers {
            let Some(snap_path) = &files.snap_path else {
                continue;
            };
            if is_stalled(snap_path) || is_in_flight(snap_path) {
                ::log::debug!(
                    "sync: skipping stalled/in-flight snapshot {}",
                    snap_path.display()
                );
                held_back.insert(device.clone(), None);
                snapshot_problems.push((device.clone(), Some(SNAPSHOT_WAITING)));
                continue;
            }
            mark_in_flight(snap_path);
            let snap_path_owned = snap_path.to_path_buf();
            match Snapshot::read_from_with_timeout(
                snap_path,
                read_timeout,
                mark_stalled,
                clear_stalled,
                move || clear_in_flight(&snap_path_owned),
            ) {
                Ok(Some(s)) => {
                    if s.device != *device {
                        clear_in_flight(snap_path);
                        ::log::warn!("sync: snapshot device mismatch for {}", snap_path.display());
                        held_back.insert(device.clone(), None);
                        snapshot_problems.push((device.clone(), Some(SNAPSHOT_UNREADABLE)));
                        continue;
                    }
                    // Cleared once it applies (Phase B), so a snapshot that
                    // reads but is refused keeps its problem and start time.
                    let snap_id = s.id.clone();
                    match s.for_reader(self.reader.snapshot) {
                        snapshot::ReaderView::Apply { snapshot, skipped } => {
                            snapshots.push((device.clone(), snapshot, skipped));
                        }
                        snapshot::ReaderView::Stop(needed) => {
                            // Read fine; the peer is newer, which settings say
                            // through `newer_than_this`, not as a problem.
                            snapshot_problems.push((device.clone(), None));
                            ::log::info!(
                                "sync: snapshot of peer {device} needs snapshot reader {needed}; not applied (this build reads {})",
                                self.reader.snapshot
                            );
                            held_back.insert(device.clone(), Some(snap_id));
                        }
                    }
                }
                Ok(None) => {
                    // Not downloaded yet, or the read timed out: wait for it.
                    held_back.insert(device.clone(), None);
                    snapshot_problems.push((device.clone(), Some(SNAPSHOT_WAITING)));
                    if !is_stalled(snap_path) {
                        // No thread was spawned (evicted/missing) — clear now.
                        clear_in_flight(snap_path);
                    }
                    // If stalled: thread timed out and is still blocked.
                    // on_thread_done will clear in-flight when fs::read returns.
                }
                Err(e) => {
                    clear_in_flight(snap_path);
                    ::log::warn!(
                        "sync: skipping malformed snapshot {}: {e}",
                        snap_path.display()
                    );
                    held_back.insert(device.clone(), None);
                    let problem = if is_code(&e, "SYNC_SNAPSHOT_TOO_LARGE") {
                        SNAPSHOT_TOO_LARGE
                    } else {
                        SNAPSHOT_UNREADABLE
                    };
                    snapshot_problems.push((device.clone(), Some(problem)));
                }
            }
        }
        let mut peer_logs: Vec<(String, Vec<LogItem>)> = Vec::new();
        let mut peer_proofs: Vec<(String, String)> = Vec::new();
        for (device, files) in peers {
            let Some(log_path) = &files.log_path else {
                continue;
            };
            if is_stalled(log_path) || is_in_flight(log_path) {
                ::log::debug!(
                    "sync: skipping stalled/in-flight log {}",
                    log_path.display()
                );
                continue;
            }
            mark_in_flight(log_path);
            let log_path_owned = log_path.to_path_buf();
            let peer_log = match log::read_log_file_with_timeout(
                log_path,
                read_timeout,
                mark_stalled,
                clear_stalled,
                move || clear_in_flight(&log_path_owned),
                self.reader.event,
            ) {
                Ok(peer_log) => peer_log,
                Err(e) => {
                    // One unreadable log (oversized, or an event type this
                    // build does not know) must cost that peer only — the
                    // snapshot branch below and the invalid-event branch
                    // further down already work per peer.
                    clear_in_flight(log_path);
                    ::log::warn!("sync: skipping unreadable log {}: {e}", log_path.display());
                    continue;
                }
            };
            if peer_log.items.is_empty() {
                // No thread was spawned (evicted/missing) or read returned
                // empty — clear in-flight. If a thread timed out, on_stall
                // already fired and the thread's on_thread_done will clear
                // in-flight when fs::read eventually returns.
                if !is_stalled(log_path) {
                    clear_in_flight(log_path);
                }
            }
            if let Some(needed) = peer_log.stopped_at {
                ::log::info!(
                    "sync: peer {device} has content that needs event reader {needed}; reading up to it (this build reads {})",
                    self.reader.event
                );
            }
            let events = peer_log.items;
            let mut previous_id: Option<&str> = None;
            let valid = events.iter().all(|item| {
                let ordered = previous_id.is_none_or(|previous| previous < item.id());
                previous_id = Some(item.id());
                ordered
                    && match item {
                        LogItem::Event(event) => {
                            let result = if self.repair {
                                super::validation::validate_event_mode(event, device, true)
                            } else {
                                super::validation::validate_event(event, device)
                            };
                            result.is_ok()
                        }
                        LogItem::Skipped {
                            id, device: from, ..
                        } => from == device && id.parse::<ulid::Ulid>().is_ok(),
                    }
            });
            if !valid {
                ::log::warn!("sync: rejecting invalid event log for peer {device}");
                continue;
            }
            if self.repair {
                // Reuse the read and validated log: no second file read.
                peer_proofs.extend(repair::legacy_detach_proofs(events.iter().filter_map(
                    |item| match item {
                        LogItem::Event(event) => Some(event),
                        LogItem::Skipped { .. } => None,
                    },
                )));
            }
            peer_logs.push((device.clone(), events));
        }
        if self.repair {
            if let Ok(mut proofs) = self.detach_proofs.lock() {
                *proofs = peer_proofs;
            }
        }

        // -- Phase B — apply snapshots, each in chunked write transactions. --
        // See `apply_snapshot`: a snapshot that stops part way has not moved
        // its peer's watermark, so its log is held back exactly as for a
        // snapshot that could not be read.
        let mut snapshots_applied = 0usize;
        let mut applied_problems: Vec<(String, Option<&'static str>)> = Vec::new();
        for (device, snap, skipped) in &snapshots {
            match self.apply_snapshot(db, device, snap, *skipped, reread.contains(device))? {
                SnapshotRun::Applied(outcome) => {
                    applied_problems.push((device.clone(), None));
                    if outcome == super::snapshot::ApplyOutcome::Applied {
                        snapshots_applied += 1;
                    }
                }
                SnapshotRun::Cancelled => {
                    ::log::info!(
                        "sync: tick cancelled while applying the snapshot of peer {device}"
                    );
                    held_back.insert(device.clone(), Some(snap.id.clone()));
                }
                SnapshotRun::Failed(e) => {
                    ::log::warn!(
                        "sync: skipping snapshot for peer {device} (will retry next tick): {e}"
                    );
                    held_back.insert(device.clone(), Some(snap.id.clone()));
                    // Read but refused by validation: to the person this is
                    // the same as a snapshot that cannot be read. A local
                    // failure (disk full, SQLite) still holds the log back but
                    // is not that device's fault, so it is not reported as one.
                    if is_sync_code(&e) {
                        applied_problems.push((device.clone(), Some(SNAPSHOT_UNREADABLE)));
                    }
                }
            }
        }
        snapshot_problems.extend(applied_problems);

        // Read watermarks through the reader — no write lock needed.
        let mut pending_by_peer: Vec<Vec<LogItem>> = Vec::with_capacity(peer_logs.len());
        // Held-back peers whose log turns out to continue from the watermark:
        // nothing is waiting on their snapshot, so the problem is cleared.
        let mut not_waiting: Vec<(String, Option<&'static str>)> = Vec::new();
        {
            let reader = db.reader();
            for (device, events) in &peer_logs {
                let last_id = read_last_event_id(&reader, device)?;
                if let Some(snap_id) = held_back.get(device) {
                    // A log holds only what came after the peer's snapshot
                    // (compaction truncates it to the snapshot id). If it
                    // still starts at or before this device's watermark, it
                    // continues from the watermark with no gap, so nothing in
                    // the snapshot can be skipped by applying it — the case of
                    // a snapshot applied long ago and since evicted by iCloud.
                    let contiguous = match (&last_id, events.first()) {
                        (Some(w), Some(first)) => first.id() <= w.as_str(),
                        _ => false,
                    };
                    let below = match snap_id {
                        Some(snap_id) => last_id.as_deref().is_none_or(|w| w < snap_id.as_str()),
                        None => true,
                    };
                    if contiguous {
                        not_waiting.push((device.clone(), None));
                    }
                    if below && !contiguous {
                        ::log::info!(
                            "sync: holding back the log of peer {device} until its snapshot applies"
                        );
                        continue;
                    }
                }
                let pending: Vec<LogItem> = events
                    .iter()
                    .filter(|ev| last_id.as_deref().is_none_or(|w| ev.id() > w))
                    .cloned()
                    .collect();
                if !pending.is_empty() {
                    pending_by_peer.push(pending);
                }
            }
        }
        // One write per tick, in order, so a later finding about a peer wins
        // and its start time is not reset by an intermediate state.
        snapshot_problems.extend(not_waiting);
        record_snapshot_problems(db, &snapshot_problems)?;
        let all_events = interleave_peer_logs(pending_by_peer);

        let total_events = all_events.len();
        if total_events == 0 {
            return Ok((snapshots_applied, 0));
        }

        // `sync-progress` redraws the whole bookshelf, so it goes out at most
        // once per `SYNC_PROGRESS_INTERVAL`; the last count always goes out.
        let mut progress = ProgressThrottle::default();
        if let Some(handle) = app_handle {
            progress.due(0, Instant::now());
            let _ = handle.emit(
                "sync-progress",
                SyncProgress {
                    applied: 0,
                    total: total_events,
                },
            );
        }

        // -- Phase C — apply events in batched write transactions. --
        // A peer's watermark is a contiguous prefix of its log. Once an
        // event from a peer fails, do not apply or watermark its later
        // events this tick: otherwise a later success would advance the
        // watermark past the failed event and make the promised retry
        // impossible. Other peers continue independently.
        //
        // Events go in batches of up to `REPLAY_BATCH_EVENTS`, one write
        // transaction each, with a savepoint around every event. The savepoint
        // keeps the per-event semantics above — a failed event is rolled back
        // alone and blocks only its own peer — while the batch pays one commit
        // instead of one per event. `REPLAY_BATCH_BUDGET` caps how long one
        // batch holds the write lock, and `yield_to_waiters` between batches
        // hands the lock to a UI write that queued meanwhile, so that write
        // waits at most one batch rather than the whole replay.
        let mut events_applied = 0usize;
        let mut blocked_peers = HashSet::new();
        let mut pending = all_events.iter().peekable();
        'batches: while pending.peek().is_some() {
            let mut conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            let tx = conn.transaction()?;
            let batch_started = Instant::now();
            let mut batch_applied = 0usize;
            let mut cancelled = false;
            while batch_applied < REPLAY_BATCH_EVENTS
                && batch_started.elapsed() < REPLAY_BATCH_BUDGET
            {
                let Some(ev) = pending.next() else { break };
                if self.is_cancelled() {
                    cancelled = true;
                    break;
                }
                if blocked_peers.contains(ev.device()) {
                    ::log::debug!(
                        "sync: deferring event {} from {} behind an earlier failed event",
                        ev.id(),
                        ev.device()
                    );
                    continue;
                }
                let outcome = match ev {
                    LogItem::Event(event) => apply_event_in_savepoint_mode(&tx, event, self.repair),
                    LogItem::Skipped { id, device, .. } => {
                        skip_event_in_savepoint(&tx, device, id, self.reader.event)
                    }
                };
                match outcome {
                    Ok(()) => batch_applied += 1,
                    Err(EventFailure::Event(e)) => {
                        ::log::warn!(
                            "sync: deferring event {} from {} and its later peer events (will retry next tick): {e}",
                            ev.id(),
                            ev.device()
                        );
                        blocked_peers.insert(ev.device().to_string());
                    }
                    Err(EventFailure::Batch(e)) => {
                        // SQLite rolled the whole transaction back (a full
                        // disk, an I/O error): nothing in this batch landed,
                        // its watermarks included, so all of it retries next
                        // tick. Stop here rather than keep writing.
                        ::log::warn!(
                            "sync: batch rolled back at event {} from {} (will retry next tick): {e}",
                            ev.id(),
                            ev.device()
                        );
                        break 'batches;
                    }
                }
            }
            tx.commit()?;
            drop(conn);
            db.conn.yield_to_waiters();
            if batch_applied > 0 {
                events_applied += batch_applied;
                if let Some(handle) = app_handle {
                    if progress.due(events_applied, Instant::now()) {
                        let _ = handle.emit(
                            "sync-progress",
                            SyncProgress {
                                applied: events_applied,
                                total: total_events,
                            },
                        );
                    }
                }
            }
            if cancelled {
                ::log::info!("sync: tick cancelled after {events_applied}/{total_events} events");
                break;
            }
        }
        if let Some(handle) = app_handle {
            if progress.unsent(events_applied) {
                let _ = handle.emit(
                    "sync-progress",
                    SyncProgress {
                        applied: events_applied,
                        total: total_events,
                    },
                );
            }
        }

        Ok((snapshots_applied, events_applied))
    }

    /// A previous tick may have committed a parent and stopped before
    /// draining its updates. Check even on an otherwise idle tick. Read and
    /// decode bounded pages outside the write lock, then recheck each target
    /// in the transaction that merges the edit and retires its queue entry.
    fn retry_deferred_updates(&self, db: &Db) -> AppResult<usize> {
        let cutoff = crate::time::now_ms() - DEFERRED_RETENTION_MS;
        // Both probes use indexes. An idle tick reads no queued payloads
        // and takes no write lock, regardless of the number still waiting.
        let expired: bool = db
            .reader()
            .query_row_cached(DEFERRED_EXPIRED, [cutoff], |r| r.get(0))?;
        if expired {
            let conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            conn.execute_cached(
                "DELETE FROM _deferred_updates WHERE queued_at <= ?1",
                [cutoff],
            )?;
        }
        let mut applied = 0;
        while !self.is_cancelled() {
            let page = {
                let reader = db.reader();
                let mut stmt = reader.prepare_cached(DEFERRED_READY)?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if page.is_empty() {
                break;
            }
            let mut ready = Vec::new();
            for json in page {
                let event: Event = serde_json::from_str(&json)
                    .map_err(|e| AppError::Other(format!("deferred sync event: {e}")))?;
                ready.push(event);
            }
            let mut pending = ready.iter().peekable();
            while pending.peek().is_some() && !self.is_cancelled() {
                let mut conn = db
                    .conn
                    .lock()
                    .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
                let tx = conn.transaction()?;
                let start = Instant::now();
                for event in pending.by_ref() {
                    if merge::missing_update_target(&tx, &event.body)?.is_none() {
                        merge::apply_event_mode(&tx, event, self.repair)?;
                        tx.execute_cached(
                            "DELETE FROM _deferred_updates WHERE device = ?1 AND event_id = ?2",
                            params![event.device, event.id],
                        )?;
                        applied += 1;
                    } else {
                        tx.execute_cached(
                            "UPDATE _deferred_updates SET ready = 0 WHERE device = ?1 AND event_id = ?2",
                            params![event.device, event.id],
                        )?;
                    }
                    if start.elapsed() >= REPLAY_BATCH_BUDGET {
                        break;
                    }
                }
                tx.commit()?;
                drop(conn);
                db.conn.yield_to_waiters();
            }
        }
        Ok(applied)
    }

    /// Prove kept notes from old-version deletes once edits wait on them.
    fn scan_detach_pairs(&self, db: &Db) -> AppResult<()> {
        use std::sync::atomic::Ordering;
        let waiting: i64 = db.reader().query_row(
            "SELECT count(*) FROM _parked_notes WHERE ready = 0",
            [],
            |r| r.get(0),
        )?;
        if waiting <= self.detach_scan_waiting.load(Ordering::Relaxed) {
            self.detach_scan_waiting.store(waiting, Ordering::Relaxed);
            return Ok(());
        }
        let peers = self
            .detach_proofs
            .lock()
            .map(|proofs| proofs.clone())
            .unwrap_or_default();
        let proved = repair::scan_detach_pairs(db, self.own_log.path(), peers)?;
        if proved > 0 {
            ::log::info!("sync: proved {proved} kept note(s) from old book deletes");
        }
        self.detach_scan_waiting.store(waiting, Ordering::Relaxed);
        Ok(())
    }

    /// Retry note edits parked behind an unknown origin policy once a
    /// trigger marked them ready. Each runs in its own savepoint; one that
    /// still cannot land goes back to waiting for the next wake.
    fn retry_parked_notes(&self, db: &Db) -> AppResult<usize> {
        use crate::sync::snapshot::ParkedSnapshotEdit;
        if !self.repair {
            return Ok(0);
        }
        let mut applied = 0;
        while !self.is_cancelled() {
            let page = {
                let reader = db.reader();
                let mut stmt = reader.prepare_cached(PARKED_READY)?;
                let rows = stmt.query_map([], |r| {
                    Ok((
                        (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                        r.get::<_, String>(2)?,
                    ))
                })?;
                rows.collect::<Result<Vec<_>, _>>()?
            };
            if page.is_empty() {
                break;
            }
            let mut conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            let tx = conn.transaction()?;
            for (key, json) in page {
                // A snapshot row parks as its edit (see `merge_or_park`),
                // anything else as the event that carried it.
                let parked = match serde_json::from_str::<ParkedSnapshotEdit>(&json) {
                    Ok(row) => Ok(Err(row.snapshot_edit)),
                    Err(_) => serde_json::from_str::<Event>(&json).map(Ok),
                };
                let parked = match parked {
                    Ok(parked) => parked,
                    Err(e) => {
                        // Leave it stored but asleep, so one bad row cannot
                        // fail every tick.
                        ::log::warn!("sync: unreadable parked note {}: {e}", key.1);
                        tx.execute_cached(
                            "UPDATE _parked_notes SET ready = 0 WHERE device = ?1 AND event_id = ?2",
                            params![key.0, key.1],
                        )?;
                        continue;
                    }
                };
                tx.execute_batch("SAVEPOINT parked_note")?;
                let result = match &parked {
                    Ok(event) => merge::apply_event_mode(&tx, event, true),
                    Err(edit) => merge::merge_edit(&tx, edit.clone()),
                };
                let done = match result {
                    Ok(()) => {
                        tx.execute_batch("RELEASE parked_note")?;
                        applied += 1;
                        true
                    }
                    Err(e) => {
                        tx.execute_batch("ROLLBACK TO parked_note; RELEASE parked_note")?;
                        let pending = match &parked {
                            Ok(event) => {
                                merge::pending_note_origin(&tx, &event.body, &e)?.is_some()
                            }
                            Err(_) => merge::is_note_policy_pending(&e),
                        };
                        if !pending {
                            ::log::warn!("sync: parked note {} still fails: {e}", key.1);
                        }
                        false
                    }
                };
                tx.execute_cached(
                    if done {
                        "DELETE FROM _parked_notes WHERE device = ?1 AND event_id = ?2"
                    } else {
                        "UPDATE _parked_notes SET ready = 0 WHERE device = ?1 AND event_id = ?2"
                    },
                    params![key.0, key.1],
                )?;
            }
            tx.commit()?;
            drop(conn);
            db.conn.yield_to_waiters();
        }
        Ok(applied)
    }

    /// Phase B for one peer: apply its snapshot in write transactions of at
    /// most `snapshot_chunk_rows` rows or `REPLAY_BATCH_BUDGET`, handing the
    /// lock to a waiting UI write between them (`yield_to_waiters`), the same
    /// budget Phase C gives a batch of events. One big snapshot used to hold
    /// the write lock for its whole apply (549 ms for a 21,000-row library).
    ///
    /// Why stopping part way loses nothing: the watermark (`_replay_state`) is
    /// written only in the transaction that applies the last rows
    /// (`SnapshotApply::finish`), together with the re-read reset
    /// (`clear_for_reread`) and the skipped-reader mark. Until that commits
    /// the peer looks exactly as it did before the snapshot, so its log stays
    /// held back and the next tick applies the whole snapshot again — which
    /// every row merge allows, being idempotent and independent of the
    /// snapshot's other rows. The rows already committed are each the peer's
    /// own state of that row, merged under the same rules an event replay uses,
    /// so the local database in between is a state replay can reach anyway.
    ///
    /// Errors applying rows come back as `SnapshotRun::Failed` (that chunk
    /// rolled back, the peer retried next tick); errors taking the lock or
    /// committing end the tick, as before.
    fn apply_snapshot(
        &self,
        db: &Db,
        device: &str,
        snap: &Snapshot,
        skipped: bool,
        reread: bool,
    ) -> AppResult<SnapshotRun> {
        let mut rows: Option<snapshot::SnapshotApply<'_>> = None;
        loop {
            if self.is_cancelled() {
                return Ok(SnapshotRun::Cancelled);
            }
            let mut conn = db
                .conn
                .lock()
                .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
            let tx = conn.transaction()?;
            #[cfg(test)]
            let chunk_budget = self.snapshot_chunk_budget;
            #[cfg(not(test))]
            let chunk_budget = REPLAY_BATCH_BUDGET;
            let mut budget = snapshot::ChunkBudget::new(self.snapshot_chunk_rows, chunk_budget);
            let step = (|| -> AppResult<Option<snapshot::ApplyOutcome>> {
                let job = match rows.as_mut() {
                    Some(job) => job,
                    None => match snap.begin_apply_mode(&tx, device, reread, self.repair)? {
                        snapshot::ApplyStart::Done(outcome) => {
                            if skipped {
                                mark_skipped(
                                    &tx,
                                    device,
                                    "skipped_snapshot_reader",
                                    self.reader.snapshot,
                                )?;
                            }
                            return Ok(Some(outcome));
                        }
                        snapshot::ApplyStart::Rows(job) => {
                            if reread {
                                ::log::info!("sync: reading peer {device} again from the start");
                            }
                            rows.insert(job)
                        }
                    },
                };
                if !job.step(&tx, &mut budget)? {
                    return Ok(None);
                }
                // The last rows are in: the peer's watermarks move in this
                // same transaction, never before.
                if reread {
                    clear_for_reread(&tx, device)?;
                }
                let outcome = rows
                    .take()
                    .expect("a snapshot apply in progress")
                    .finish(&tx)?;
                if skipped {
                    mark_skipped(&tx, device, "skipped_snapshot_reader", self.reader.snapshot)?;
                }
                Ok(Some(outcome))
            })();
            match step {
                Ok(done) => {
                    tx.commit()?;
                    drop(conn);
                    if let Some(outcome) = done {
                        return Ok(SnapshotRun::Applied(outcome));
                    }
                    db.conn.yield_to_waiters();
                }
                Err(e) => {
                    let _ = tx.rollback();
                    return Ok(SnapshotRun::Failed(e));
                }
            }
        }
    }
}

/// How applying one peer snapshot ended (Phase B, `apply_snapshot`).
enum SnapshotRun {
    /// Applied, or nothing to apply; the watermark is where it belongs.
    Applied(snapshot::ApplyOutcome),
    /// The tick was cancelled first. Whatever rows went in stay in; the
    /// watermark has not moved, so the next tick applies the snapshot again.
    Cancelled,
    /// Refused or failed; the chunk that failed was rolled back and the
    /// watermark has not moved. Retried next tick.
    Failed(AppError),
}

/// Shortest gap between two `sync-progress` events in one tick (the first and
/// the last count always go out). Each one re-renders the bookshelf; five a
/// second look the same on the progress bar as the twenty a second Phase C's
/// batches would otherwise send.
const SYNC_PROGRESS_INTERVAL: std::time::Duration = std::time::Duration::from_millis(200);

/// Decides which `sync-progress` counts go out. See `SYNC_PROGRESS_INTERVAL`.
#[derive(Default)]
struct ProgressThrottle {
    last: Option<Instant>,
    sent: Option<usize>,
}

impl ProgressThrottle {
    /// Whether `applied` goes out now; if so, it is recorded as sent.
    fn due(&mut self, applied: usize, now: Instant) -> bool {
        let due = self
            .last
            .is_none_or(|last| now.saturating_duration_since(last) >= SYNC_PROGRESS_INTERVAL);
        if due {
            self.last = Some(now);
            self.sent = Some(applied);
        }
        due
    }

    /// Whether the final count `applied` still has to go out.
    fn unsent(&self, applied: usize) -> bool {
        self.sent != Some(applied)
    }
}

/// Most events one replay write transaction carries. See Phase C of `tick`.
const REPLAY_BATCH_EVENTS: usize = 500;
const DEFERRED_EXPIRED: &str =
    "SELECT EXISTS(SELECT 1 FROM _deferred_updates WHERE queued_at <= ?1)";
const DEFERRED_READY: &str = "SELECT event_json FROM _deferred_updates WHERE ready = 1
     ORDER BY ts, device, event_id LIMIT 32";
const PARKED_READY: &str = "SELECT device, event_id, event_json FROM _parked_notes WHERE ready = 1
     ORDER BY ts, device, event_id LIMIT 32";
const DEFERRED_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;
/// Longest one replay batch holds the write connection before committing and
/// letting a waiting UI write in. See Phase C of `tick`.
const REPLAY_BATCH_BUDGET: std::time::Duration = std::time::Duration::from_millis(50);

/// Why an event inside a replay batch did not land.
enum EventFailure {
    /// The event itself failed and was rolled back to its savepoint; the rest
    /// of the batch is intact.
    Event(AppError),
    /// The enclosing transaction is gone (SQLite rolls back the whole
    /// transaction on some errors), so nothing in the batch can commit.
    Batch(AppError),
}

/// Apply one event and bump its peer's watermark inside a savepoint of `tx`,
/// so a failure undoes exactly this event and nothing before it.
#[cfg(test)]
fn apply_event_in_savepoint(tx: &rusqlite::Transaction, ev: &Event) -> Result<(), EventFailure> {
    apply_event_in_savepoint_mode(tx, ev, crate::sync::SYNC_REPAIR_ENABLED)
}

fn apply_event_in_savepoint_mode(
    tx: &rusqlite::Transaction,
    ev: &Event,
    repair: bool,
) -> Result<(), EventFailure> {
    tx.execute_batch("SAVEPOINT replay_event")
        .map_err(|e| EventFailure::Batch(e.into()))?;
    // Phase A validated this log. Persist an unresolved edit in the same
    // savepoint as its watermark so unrelated events can keep flowing.
    let applied = (|| {
        if let Some(target) = merge::missing_update_target(tx, &ev.body)? {
            let json = serde_json::to_string(ev)
                .map_err(|e| AppError::Other(format!("serialize deferred update: {e}")))?;
            tx.execute_cached(
                "INSERT INTO _deferred_updates
                 (device, event_id, ts, entity, target, chat, event_json, field, queued_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(device, event_id) DO NOTHING
                 ON CONFLICT(device, entity, target, field) DO UPDATE SET
                    event_id = excluded.event_id, ts = excluded.ts, event_json = excluded.event_json,
                    queued_at = excluded.queued_at, ready = 0
                 WHERE excluded.ts > _deferred_updates.ts",
                params![ev.device, ev.id, ev.ts, target.entity, target.id, target.chat, json,
                        merge::superseding_field(&ev.body), crate::time::now_ms()],
            )?;
        } else if let Err(e) = apply_parkable(tx, ev, repair) {
            // A kept note whose origin has no known policy waits locally, so
            // the peer's later events keep flowing (a policy may never come).
            let origin = match repair {
                true => merge::pending_note_origin(tx, &ev.body, &e)?,
                false => None,
            };
            let Some((book, note)) = origin else {
                return Err(e);
            };
            let json = serde_json::to_string(ev)
                .map_err(|e| AppError::Other(format!("serialize parked note: {e}")))?;
            tx.execute_cached(
                "INSERT INTO _parked_notes (device, event_id, ts, book, note, event_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(device, event_id) DO NOTHING",
                params![ev.device, ev.id, ev.ts, book, note, json],
            )?;
        }
        bump_event_watermark(tx, &ev.device, &ev.id)
    })();
    finish_savepoint(tx, applied)
}

/// Apply `ev` in an inner savepoint so a note edit that is about to be
/// parked leaves nothing half written, even if a merge path ever writes
/// before it reports the pending policy.
fn apply_parkable(tx: &rusqlite::Transaction, ev: &Event, repair: bool) -> AppResult<()> {
    tx.execute_batch("SAVEPOINT replay_parkable")?;
    match merge::apply_event_mode(tx, ev, repair) {
        Ok(()) => Ok(tx.execute_batch("RELEASE replay_parkable")?),
        Err(e) if tx.is_autocommit() => Err(e),
        Err(e) => {
            tx.execute_batch("ROLLBACK TO replay_parkable; RELEASE replay_parkable")?;
            Err(e)
        }
    }
}

/// Release the `replay_event` savepoint on success, roll back to it on a
/// failure of the event alone.
fn finish_savepoint(
    tx: &rusqlite::Transaction,
    applied: AppResult<()>,
) -> Result<(), EventFailure> {
    match applied {
        Ok(()) => tx
            .execute_batch("RELEASE replay_event")
            .map_err(|e| EventFailure::Batch(e.into())),
        Err(e) if tx.is_autocommit() => Err(EventFailure::Batch(e)),
        Err(e) => match tx.execute_batch("ROLLBACK TO replay_event; RELEASE replay_event") {
            Ok(()) => Err(EventFailure::Event(e)),
            Err(rollback) => Err(EventFailure::Batch(rollback.into())),
        },
    }
}

/// Leave out one event this reader does not understand and may skip: move
/// its peer's watermark past it and mark the peer for a re-read once this
/// device reads at a higher version (`reset_skipped_peers`). Same savepoint
/// shape as `apply_event_in_savepoint`.
fn skip_event_in_savepoint(
    tx: &rusqlite::Transaction,
    peer: &str,
    id: &str,
    reader: u32,
) -> Result<(), EventFailure> {
    tx.execute_batch("SAVEPOINT replay_event")
        .map_err(|e| EventFailure::Batch(e.into()))?;
    let outcome = bump_event_watermark(tx, peer, id)
        .and_then(|()| mark_skipped(tx, peer, "skipped_event_reader", reader));
    finish_savepoint(tx, outcome)
}

/// Record that `peer` had content a reader at `reader` left out. Keeps the
/// lowest version recorded, so one re-read after any upgrade covers it all.
pub(crate) fn mark_skipped(
    tx: &rusqlite::Transaction,
    peer: &str,
    column: &str,
    reader: u32,
) -> AppResult<()> {
    debug_assert!(matches!(
        column,
        "skipped_event_reader" | "skipped_snapshot_reader"
    ));
    let now = crate::time::now_ms();
    tx.execute(
        &format!(
            "INSERT INTO _replay_state (peer_device, last_snapshot_id, last_event_id, updated_at, {column})
             VALUES (?1, NULL, NULL, ?2, ?3)
             ON CONFLICT(peer_device) DO UPDATE SET
               {column} = MIN(COALESCE(_replay_state.{column}, excluded.{column}), excluded.{column})"
        ),
        params![peer, now, reader],
    )?;
    Ok(())
}

/// Read again, from the start, every peer marked `reread_pending`: clear its
/// watermarks and the mark, so its snapshot and log are applied afresh.
/// Re-reading changes nothing that is already in step (equal clocks are
/// no-ops) and puts back whatever an earlier read missed. This device never
/// re-reads itself.
///
/// A peer with no snapshot file is cleared here. A peer with one is returned
/// instead and cleared by `clear_for_reread` in the same transaction that
/// applies its snapshot: a snapshot that is not downloaded, cannot be read or
/// is refused leaves the peer exactly as it was — its live changes keep
/// coming in (its log still continues from the watermark) and the mark waits
/// for a snapshot that applies. Cut off at any point, the re-read carries on
/// at the next tick: a cleared watermark is itself "read from the start".
fn reread_marked_peers(
    db: &Db,
    self_device: &str,
    peers: &BTreeMap<String, PeerFiles>,
) -> AppResult<HashSet<String>> {
    let conn = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
    let marked: Vec<String> = {
        let mut stmt =
            conn.prepare("SELECT peer_device FROM _replay_state WHERE reread_pending = 1")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut with_snapshot = HashSet::new();
    for peer in marked {
        if peer == self_device {
            conn.execute(
                "UPDATE _replay_state SET reread_pending = NULL WHERE peer_device = ?1",
                params![peer],
            )?;
            continue;
        }
        if peers
            .get(&peer)
            .is_some_and(|files| files.snap_path.is_some())
        {
            with_snapshot.insert(peer);
            continue;
        }
        ::log::info!("sync: reading peer {peer} again from the start");
        clear_for_reread(&conn, &peer)?;
    }
    Ok(with_snapshot)
}

/// Clear a marked peer's watermarks and its mark (`reread_marked_peers`).
fn clear_for_reread(conn: &Connection, peer: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE _replay_state
         SET last_snapshot_id = NULL, last_event_id = NULL, reread_pending = NULL
         WHERE peer_device = ?1",
        params![peer],
    )?;
    Ok(())
}

/// `_replay_state.snapshot_problem`: the peer's snapshot is there but not
/// downloaded yet (or the read timed out). Not an error; the peer's log waits.
pub const SNAPSHOT_WAITING: &str = "waiting";
/// `_replay_state.snapshot_problem`: the peer's snapshot cannot be read
/// (damaged, over the size cap, or another device's). The peer's log waits
/// until the peer writes a readable one.
pub const SNAPSHOT_UNREADABLE: &str = "unreadable";
/// `_replay_state.snapshot_problem`: the peer's snapshot is over the size cap
/// every reader enforces. It will not fix itself: that device has to shrink
/// its sync data (its own settings say so, `UploadPause::TooLarge`).
pub const SNAPSHOT_TOO_LARGE: &str = "too_large";

/// The error carries one of the sync layer's own codes (`SYNC_…`): the peer's
/// file is at fault, not this device.
fn is_sync_code(e: &AppError) -> bool {
    matches!(e, AppError::Other(m) if m.starts_with("SYNC_"))
}

fn is_code(e: &AppError, code: &str) -> bool {
    matches!(e, AppError::Other(m) if m.starts_with(code))
}

/// Persist why each peer's snapshot could not be read this tick. The start
/// time is taken when the peer goes from fine to not fine and kept while it
/// stays not fine, whatever the reason; `None` clears both.
fn record_snapshot_problems(db: &Db, problems: &[(String, Option<&'static str>)]) -> AppResult<()> {
    if problems.is_empty() {
        return Ok(());
    }
    let mut conn = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
    let tx = conn.transaction()?;
    let now = crate::time::now_ms();
    for (peer, problem) in problems {
        match problem {
            Some(problem) => {
                tx.execute(
                    "INSERT INTO _replay_state
                       (peer_device, last_snapshot_id, last_event_id, updated_at,
                        snapshot_problem, snapshot_problem_since)
                     VALUES (?1, NULL, NULL, ?2, ?3, ?2)
                     ON CONFLICT(peer_device) DO UPDATE SET
                       snapshot_problem_since = CASE
                         WHEN _replay_state.snapshot_problem IS NOT NULL
                           THEN _replay_state.snapshot_problem_since
                         ELSE excluded.snapshot_problem_since END,
                       snapshot_problem = excluded.snapshot_problem",
                    params![peer, now, problem],
                )?;
            }
            None => {
                tx.execute(
                    "UPDATE _replay_state
                     SET snapshot_problem = NULL, snapshot_problem_since = NULL
                     WHERE peer_device = ?1 AND snapshot_problem IS NOT NULL",
                    params![peer],
                )?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Watermark + outbox SQL.
// ---------------------------------------------------------------------------

/// Mark for a re-read (`reread_marked_peers`, the one place watermarks are
/// cleared) every peer this device skipped content from while it read at a
/// lower version than it does now, and drop the skip marks. The re-read
/// applies the peer's snapshot and log afresh; everything applied before
/// compares equal and is left alone, and what was skipped lands now.
/// Anything still not understood is skipped and marked again at the new
/// version.
fn reset_skipped_peers(db: &Db, reader: ReaderVersions) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
    let reset = conn.execute(
        "UPDATE _replay_state
         SET reread_pending = 1,
             skipped_event_reader = NULL, skipped_snapshot_reader = NULL
         WHERE skipped_event_reader < ?1 OR skipped_snapshot_reader < ?2",
        params![reader.event, reader.snapshot],
    )?;
    if reset > 0 {
        ::log::info!(
            "sync: will re-read {reset} peer(s) this device skipped content from before upgrading"
        );
    }
    Ok(())
}

/// Merge each peer's pending events into one apply order.
///
/// A peer's watermark is the id of the last event applied from it, so its
/// events must be applied in id (append) order: the watermark then always
/// marks a contiguous prefix of its log. `ts` is not guaranteed to follow
/// id within one device — two commands can take their timestamps in one
/// order and commit in the other, and the logical clock restarts from the
/// wall clock on every launch — so a plain sort by `ts` could apply a later
/// event first and move the watermark past an earlier one that then never
/// applies. Across peers the merge still goes by `(ts, device, id)` of each
/// peer's next event, which is the old global order whenever a device's
/// timestamps do follow its ids.
fn interleave_peer_logs(mut peers: Vec<Vec<LogItem>>) -> Vec<LogItem> {
    let total = peers.iter().map(Vec::len).sum();
    let mut order = Vec::with_capacity(total);
    for events in &mut peers {
        events.reverse(); // pop() from the end yields id order
    }
    loop {
        let next = peers
            .iter()
            .enumerate()
            .filter_map(|(index, events)| events.last().map(|ev| (index, ev)))
            .min_by(|(_, a), (_, b)| {
                (a.ts(), a.device(), a.id()).cmp(&(b.ts(), b.device(), b.id()))
            })
            .map(|(index, _)| index);
        let Some(index) = next else {
            break;
        };
        order.extend(peers[index].pop());
    }
    order
}

/// Drain `_pending_publish` into `log`, oldest row first, in batches of at
/// most `MAX_APPEND_BATCH_EVENTS` events / `MAX_APPEND_BATCH_BYTES` bytes.
/// Each batch is one `append_batch_varied` (one `NSFileCoordinator` call,
/// one fsync), and its rows are deleted from the outbox only after that
/// append succeeded. A failed append leaves its batch and everything after
/// it queued for the next call; batches already written stay written.
///
/// **Bounded log.** Before each batch, `make_room_for_append` compacts the
/// own log if the batch would carry it over a compaction threshold. However
/// many events one command or a long offline stretch queued, they reach the
/// log in batches with compaction in between, so the log never grows past
/// what peers can read (`MAX_LOG_FILE_BYTES` / `MAX_LOG_EVENTS`). If
/// compaction fails and the next batch would cross those caps, the drain
/// stops there and the rest waits in the outbox.
///
/// A row whose serialised log line exceeds
/// `MAX_LOG_LINE_BYTES` is retired from the outbox without being
/// published. Such a row is unpublishable by construction — the writer
/// refuses the batch and any reader would refuse the whole file — so
/// leaving it queued would fail every flush forever and pin every event
/// behind it in the outbox. Dropping it (with a warning) is the only
/// move that keeps the rest of the outbox flowing.
///
/// Shared between `ReplayEngine::tick` (Phase 0) and `SyncWriter::with_tx`
/// (post-commit step) so the publish-retry guarantee holds end-to-end.
///
/// **Single-flight via `FLUSH_OUTBOX_MUTEX`.** Concurrent callers (the
/// `SyncWriter` background worker + a watcher-driven `tick`) would
/// otherwise both read the same pending rows, both append, and both
/// delete — duplicating events in the device log. The mutex sits
/// outside `db.conn` so a flush in flight does not block UI writes.
///
/// Returns how many events actually reached the log.
pub fn flush_outbox(db: &Db, log: &EventLog) -> AppResult<usize> {
    flush_outbox_with_gate(db, log, crate::lifecycle::gate(), None, |_| {})
}

/// `flush_outbox`, stopping after `max_batches` appends when given. Tests use
/// the limit to stand in for the app quitting between two batches.
#[cfg(test)]
fn flush_outbox_batches(db: &Db, log: &EventLog, max_batches: Option<usize>) -> AppResult<usize> {
    flush_outbox_with_gate(db, log, crate::lifecycle::gate(), max_batches, |_| {})
}

enum OutboxBatch {
    /// The outbox is empty or upload is paused (`make_room_for_append` refused).
    Done,
    /// One batch completed (`usize` events appended; may be 0 when only
    /// oversized unpublishable rows were retired). More rows may remain.
    Drained(usize),
}

/// Drain `_pending_publish` one batch at a time, taking and releasing a
/// [`crate::lifecycle::SuspensionGate`] permit per batch (strictly outside
/// `FLUSH_OUTBOX_MUTEX`). Releasing the permit at every batch boundary lets
/// iOS suspension drain cleanly between batches instead of waiting out an
/// entire multi-batch upload and its compactions, and guarantees no worker
/// holds `FLUSH_OUTBOX_MUTEX` while parked in `gate.permit()`.
pub(crate) fn flush_outbox_with_gate(
    db: &Db,
    log: &EventLog,
    gate: &crate::lifecycle::SuspensionGate,
    max_batches: Option<usize>,
    mut on_batch_done: impl FnMut(usize),
) -> AppResult<usize> {
    let mut published = 0;
    let mut batches = 0;
    while max_batches.is_none_or(|max| batches < max) {
        let outcome = {
            let _permit = gate.permit();
            let _guard = FLUSH_OUTBOX_MUTEX
                .lock()
                .map_err(|e| AppError::Other(format!("flush outbox mutex poisoned: {e}")))?;
            flush_one_outbox_batch(db, log)?
        };
        match outcome {
            OutboxBatch::Done => break,
            OutboxBatch::Drained(n) => {
                published += n;
                batches += 1;
                on_batch_done(batches);
            }
        }
    }

    Ok(published)
}

/// Drain a single bounded batch from `_pending_publish` into `log` and delete
/// the taken rows. Caller must hold a lifecycle permit and `FLUSH_OUTBOX_MUTEX`.
fn flush_one_outbox_batch(db: &Db, log: &EventLog) -> AppResult<OutboxBatch> {
    flush_one_outbox_batch_mode(db, log, crate::sync::SYNC_REPAIR_ENABLED)
}

#[cfg(test)]
pub(super) fn flush_outbox_mode(db: &Db, log: &EventLog, repair: bool) -> AppResult<usize> {
    let mut published = 0;
    loop {
        match flush_one_outbox_batch_mode(db, log, repair)? {
            OutboxBatch::Done => return Ok(published),
            OutboxBatch::Drained(n) => published += n,
        }
    }
}

fn flush_one_outbox_batch_mode(db: &Db, log: &EventLog, repair: bool) -> AppResult<OutboxBatch> {
    let pending = {
        let conn = db
            .conn
            .lock()
            .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
        read_outbox(&conn, snapshot::MAX_APPEND_BATCH_EVENTS)?
    };
    if pending.is_empty() {
        return Ok(OutboxBatch::Done);
    }

    // Rows taken this round: published ones plus retired oversized ones.
    // A row that would push the batch past the byte cap is left for the
    // next round, along with everything after it.
    let mut taken_ids = Vec::new();
    let mut batch: Vec<(EventBody, i64)> = Vec::with_capacity(pending.len());
    let mut batch_bytes = 0_u64;
    let mut blocked_notes = HashSet::new();
    let mut blocked_books = HashSet::new();
    for row in &pending {
        // Deserialize before any I/O so a malformed row fails the flush
        // without writing. Per-event timestamps come from the outbox row.
        let body: EventBody = serde_json::from_str(&row.body_json).map_err(|e| {
            AppError::Other(format!("outbox row {}: malformed body_json: {e}", row.id))
        })?;
        // Measuring here, rather than letting `append_batch_varied`
        // reject the whole batch, is what stops one oversized event from
        // blocking every other event and every later tick.
        let line_len = log.line_len(&body, row.ts)?;
        if line_len > super::log::MAX_LOG_LINE_BYTES {
            if repair && matches!(body, EventBody::NotePreserve(_)) {
                if let EventBody::NotePreserve(preserve) = &body {
                    let note_id = match &preserve.value {
                        super::events::PreservedValue::Note(note) => note.id.clone(),
                        super::events::PreservedValue::Blank(id) => id.clone(),
                    };
                    blocked_notes.insert(note_id);
                    blocked_books.insert(preserve.retained_from.clone());
                }
                let mut health = log.compaction_health();
                health.upload_paused = true;
                health.refused_snapshot_bytes = Some(line_len as u64);
                ::log::error!(
                    "sync: upload paused for oversized preserved note; snapshot recovery required ({line_len} bytes)"
                );
                continue;
            }
            ::log::warn!(
                "sync: dropping outbox row {} (SYNC_EVENT_TOO_LARGE: {line_len} bytes, over the {}-byte log line limit)",
                row.id,
                super::log::MAX_LOG_LINE_BYTES,
            );
            taken_ids.push(row.id.clone());
            continue;
        }
        let blocked = match &body {
            EventBody::NotePreserve(preserve) => {
                let id = match &preserve.value {
                    super::events::PreservedValue::Note(note) => &note.id,
                    super::events::PreservedValue::Blank(id) => id,
                };
                blocked_notes.contains(id) || blocked_books.contains(&preserve.retained_from)
            }
            EventBody::BookDeletePolicy { id, .. } => blocked_books.contains(id),
            _ => false,
        };
        if blocked {
            continue;
        }
        let line_len = line_len as u64;
        if !batch.is_empty() && batch_bytes + line_len > snapshot::MAX_APPEND_BATCH_BYTES {
            break;
        }
        batch_bytes += line_len;
        batch.push((body, row.ts));
        taken_ids.push(row.id.clone());
    }

    let mut published = 0;
    let had_batch = !batch.is_empty();
    if !batch.is_empty() {
        // Logged by `make_room_for_append` when it refuses.
        if !snapshot::make_room_for_append(log, db, batch_bytes, batch.len())? {
            return Ok(OutboxBatch::Done);
        }
        let n = batch.len();
        log.append_batch_varied(batch)?;
        published = n;
    }

    // The append succeeded, so every taken row is either in the log or
    // retired as unpublishable; deleting them prevents a re-publish.
    if !had_batch && taken_ids.is_empty() {
        return Ok(OutboxBatch::Done);
    }

    let conn = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))?;
    let tx = conn.unchecked_transaction()?;
    for id in &taken_ids {
        tx.execute("DELETE FROM _pending_publish WHERE id = ?1", params![id])?;
    }
    tx.commit()?;
    drop(conn);

    Ok(OutboxBatch::Drained(published))
}

// ---------------------------------------------------------------------------
// Peer discovery.
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone)]
struct PeerFiles {
    log_path: Option<PathBuf>,
    snap_path: Option<PathBuf>,
}

/// Walk `<shared>/logs/` and bucket files by device UUID. Returns a sorted
/// map (BTreeMap) so iteration order is deterministic for tests.
///
/// Recognizes iCloud placeholders (`.foo.icloud`) alongside real files.
/// When only a placeholder exists, the peer entry carries the *real*
/// (non-placeholder) path so downstream readers can detect the eviction
/// and trigger a download.
fn discover_peers(shared_dir: &Path) -> AppResult<BTreeMap<String, PeerFiles>> {
    let logs_dir = shared_dir.join("logs");
    let mut peers: BTreeMap<String, PeerFiles> = BTreeMap::new();
    if !logs_dir.exists() {
        return Ok(peers);
    }
    for entry in fs::read_dir(&logs_dir)? {
        let entry = entry?;
        let path = entry.path();
        let name: String = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        if let Some(device) = name.strip_suffix(".snapshot.json") {
            if super::validation::validate_peer_device(device).is_err() {
                continue;
            }
            // A directory under a snapshot's name is not a snapshot (no
            // writer makes one); treating it as an unreadable snapshot would
            // hold back that peer's log, which was never truncated.
            if entry.file_type().is_ok_and(|t| t.is_dir()) {
                continue;
            }
            peers.entry(device.to_string()).or_default().snap_path = Some(path);
        } else if let Some(device) = name.strip_suffix(".jsonl") {
            if super::validation::validate_peer_device(device).is_err() {
                continue;
            }
            peers.entry(device.to_string()).or_default().log_path = Some(path);
        } else if let Some(inner) = name
            .strip_prefix('.')
            .and_then(|s| s.strip_suffix(".icloud"))
        {
            // iCloud placeholder: `.dev-uuid.jsonl.icloud` → real path `dev-uuid.jsonl`
            let real_path = logs_dir.join(inner);
            if let Some(device) = inner.strip_suffix(".snapshot.json") {
                if super::validation::validate_peer_device(device).is_err() {
                    continue;
                }
                peers
                    .entry(device.to_string())
                    .or_default()
                    .snap_path
                    .get_or_insert(real_path);
            } else if let Some(device) = inner.strip_suffix(".jsonl") {
                if super::validation::validate_peer_device(device).is_err() {
                    continue;
                }
                peers
                    .entry(device.to_string())
                    .or_default()
                    .log_path
                    .get_or_insert(real_path);
            }
        }
    }
    Ok(peers)
}

// ---------------------------------------------------------------------------
// Watermark + outbox SQL.
// ---------------------------------------------------------------------------

fn read_last_event_id(conn: &Connection, peer: &str) -> AppResult<Option<String>> {
    let v: Option<Option<String>> = conn
        .query_row(
            "SELECT last_event_id FROM _replay_state WHERE peer_device = ?1",
            params![peer],
            |r| r.get(0),
        )
        .map(Some)
        .or_else(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(other),
        })?;
    Ok(v.flatten())
}

fn bump_event_watermark(tx: &rusqlite::Transaction, peer: &str, max_id: &str) -> AppResult<()> {
    let now = crate::time::now_ms();
    // INSERT or UPDATE; the WHERE clause on the UPDATE side enforces the
    // "never decrease" invariant.
    crate::db::CachedSql::execute_cached(
        &**tx,
        "INSERT INTO _replay_state (peer_device, last_snapshot_id, last_event_id, updated_at)
         VALUES (?1, NULL, ?2, ?3)
         ON CONFLICT(peer_device) DO UPDATE SET
           last_event_id = CASE
                              WHEN excluded.last_event_id > _replay_state.last_event_id
                                OR _replay_state.last_event_id IS NULL
                                  THEN excluded.last_event_id
                              ELSE _replay_state.last_event_id
                            END,
           updated_at    = excluded.updated_at",
        params![peer, max_id, now],
    )?;
    Ok(())
}

#[derive(Debug)]
struct OutboxRow {
    id: String,
    ts: i64,
    body_json: String,
}

fn read_outbox(conn: &Connection, limit: usize) -> AppResult<Vec<OutboxRow>> {
    // ORDER BY rowid preserves insertion order; the `id` column is a random
    // UUID and would shuffle related events that share a `created_at` (e.g.
    // a multi-event command emitting `book.import` + `highlight.add` in one
    // tx). The merge engine already converges on (ts, device) order across
    // peers, but cross-event causality inside a single device still needs
    // append-order preserved when we drain the outbox into the log.
    let mut stmt = conn.prepare(
        "SELECT id, ts, body_json FROM _pending_publish
             WHERE id NOT GLOB 'progress:*' OR created_at <= ?2 OR created_at > ?3
             ORDER BY rowid LIMIT ?1",
    )?;
    let now = crate::time::now_ms();
    // A clock rollback must not strand a deadline beyond the throttle window.
    let latest = now + super::writer::PROGRESS_THROTTLE_MS;
    let collected: Vec<OutboxRow> = stmt
        .query_map(params![limit as i64, now, latest], |r| {
            Ok(OutboxRow {
                id: r.get("id")?,
                ts: r.get("ts")?,
                body_json: r.get("body_json")?,
            })
        })?
        .collect::<Result<_, _>>()?;
    Ok(collected)
}

fn ingest_peer_covers(shared_dir: &Path, db: &Db) -> usize {
    super::covers::ingest(shared_dir, db)
}

#[derive(Debug)]
struct AssetCandidate {
    id: String,
    relative_path: String,
    content_sha256: String,
    byte_size: u64,
    availability: Option<String>,
    verified_at: Option<i64>,
    error_code: Option<String>,
}

fn reconcile_book_assets(shared_dir: &Path, db: &Db) -> usize {
    reconcile_book_assets_matching(shared_dir, db, None)
}

pub(crate) fn reconcile_imported_book_assets(
    data_dir: &Path,
    db: &Db,
    asset_ids: &HashSet<String>,
) -> usize {
    reconcile_book_assets_matching(data_dir, db, Some(asset_ids))
}

fn reconcile_book_assets_matching(
    shared_dir: &Path,
    db: &Db,
    asset_ids: Option<&HashSet<String>>,
) -> usize {
    let candidates = {
        let Ok(conn) = db.read_conn.lock() else {
            return 0;
        };
        let mut statement = match conn.prepare(
            "SELECT a.id, a.relative_path, a.content_sha256, a.byte_size,
                    s.availability, s.verified_at, s.error_code
             FROM book_assets a
             LEFT JOIN book_asset_local_state s ON s.asset_id = a.id",
        ) {
            Ok(statement) => statement,
            Err(_) => return 0,
        };
        let rows = match statement.query_map([], |row| {
            let byte_size = row.get::<_, i64>("byte_size")?;
            Ok(AssetCandidate {
                id: row.get("id")?,
                relative_path: row.get("relative_path")?,
                content_sha256: row.get("content_sha256")?,
                byte_size: u64::try_from(byte_size).unwrap_or(u64::MAX),
                availability: row.get("availability")?,
                verified_at: row.get("verified_at")?,
                error_code: row.get("error_code")?,
            })
        }) {
            Ok(rows) => rows,
            Err(_) => return 0,
        };
        match rows.collect::<Result<Vec<_>, _>>() {
            Ok(rows) => rows,
            Err(_) => return 0,
        }
    };

    let mut changes = Vec::new();
    for asset in candidates {
        if asset_ids.is_some_and(|ids| !ids.contains(&asset.id)) {
            continue;
        }
        if asset.error_code.as_deref() == Some("OCR_ASSET_LOCAL_RELEASED") {
            continue;
        }
        let Ok(path) = super::validation::resolve_blob_path(shared_dir, &asset.relative_path)
        else {
            continue;
        };
        let desired = match crate::icloud::file_availability(&path) {
            crate::icloud::FileAvailability::ICloudPlaceholder => {
                crate::icloud::trigger_download_file(&path);
                ("downloading", None, None)
            }
            // `file_availability` never reports `Unreadable`; an asset that
            // cannot be read is not present locally either way.
            crate::icloud::FileAvailability::Missing
            | crate::icloud::FileAvailability::Unreadable => ("remote_only", None, None),
            crate::icloud::FileAvailability::Available => {
                let metadata = match fs::symlink_metadata(&path) {
                    Ok(metadata) if !metadata.file_type().is_symlink() && metadata.is_file() => {
                        metadata
                    }
                    _ => {
                        changes.push((
                            asset.id,
                            "corrupt",
                            None,
                            Some("SYNC_BOOK_ASSET_BLOB_INVALID"),
                        ));
                        continue;
                    }
                };
                if metadata.len() != asset.byte_size {
                    ("corrupt", None, Some("SYNC_BOOK_ASSET_SIZE_MISMATCH"))
                } else if asset.availability.as_deref() == Some("available_verified")
                    && asset.verified_at.is_some()
                {
                    continue;
                } else {
                    match file_sha256(&path) {
                        Ok(actual) if actual.eq_ignore_ascii_case(&asset.content_sha256) => {
                            ("available_verified", Some(crate::time::now_ms()), None)
                        }
                        Ok(_) => ("corrupt", None, Some("SYNC_BOOK_ASSET_HASH_MISMATCH")),
                        Err(_) => ("corrupt", None, Some("SYNC_BOOK_ASSET_READ_FAILED")),
                    }
                }
            }
        };
        if asset.availability.as_deref() == Some(desired.0)
            && asset.verified_at == desired.1
            && asset.error_code.as_deref() == desired.2
        {
            continue;
        }
        changes.push((asset.id, desired.0, desired.1, desired.2));
    }

    if changes.is_empty() {
        return 0;
    }
    let Ok(mut conn) = db.conn.lock() else {
        return 0;
    };
    let Ok(tx) = conn.transaction() else {
        return 0;
    };
    let now = crate::time::now_ms();
    let mut updated = 0;
    for (id, availability, verified_at, error_code) in changes {
        if tx
            .execute(
                "INSERT INTO book_asset_local_state (
                     asset_id, availability, verified_at, error_code, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(asset_id) DO UPDATE SET
                     availability = excluded.availability,
                     verified_at = excluded.verified_at,
                     error_code = excluded.error_code,
                     updated_at = excluded.updated_at",
                params![id, availability, verified_at, error_code, now],
            )
            .is_ok()
        {
            updated += 1;
        }
    }
    if tx.commit().is_err() {
        return 0;
    }
    updated
}

fn file_sha256(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0_u8; 128 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use crate::sync::events::*;
    use serde_json::Map;
    use std::sync::Arc;
    use tempfile::TempDir;

    /// Test harness: shared dir + local SQLite (wrapped in a Db so
    /// `engine.tick(&db)` can re-acquire the conn lock the same way
    /// production does) + own EventLog.
    struct Env {
        _dir: TempDir,
        shared: PathBuf,
        db: Db,
        engine: ReplayEngine,
    }

    impl Env {
        /// Convenience accessor for tests that want to do raw SQL
        /// without going through `with_tx`. Holds the lock for the
        /// returned guard's lifetime — keep the binding short-lived.
        fn conn(&self) -> std::sync::MutexGuard<'_, Connection> {
            self.db.conn.lock().unwrap()
        }
    }

    fn setup(self_device: &str) -> Env {
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        let logs = shared.join("logs");
        fs::create_dir_all(&logs).unwrap();

        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        crate::db::register_unicode_lower(&conn).unwrap();
        let conn = Arc::new(crate::db::ConnMutex::new(conn));
        let db = Db {
            read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(dir.path().to_path_buf())),
            local_dir: Arc::new(Mutex::new(dir.path().to_path_buf())),
        };

        let own_log_path = logs.join(format!("{self_device}.jsonl"));
        let own_log = Arc::new(EventLog::open(&own_log_path, self_device, false).unwrap());

        let engine = ReplayEngine::new(shared.clone(), self_device.to_string(), own_log);
        Env {
            _dir: dir,
            shared,
            db,
            engine,
        }
    }

    /// Replay throughput on a real on-disk database (WAL, `synchronous=NORMAL`,
    /// the same pragmas `Db::init` gives the app): a new device catching up on
    /// a peer that imported 100 books and then wrote highlights and progress.
    /// Run with `cargo test --release replay_throughput -- --ignored --nocapture`.
    #[test]
    #[ignore = "benchmark"]
    fn replay_throughput_benchmark() {
        const BOOKS: i64 = 100;
        const EVENTS: i64 = 6_000;
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let db = Db::init(&dir.path().join("app")).unwrap();
        let own_log = Arc::new(
            EventLog::open(&shared.join("logs").join("self.jsonl"), "self", false).unwrap(),
        );
        let engine = ReplayEngine::new(shared.clone(), "self".to_string(), own_log);
        let mut events = Vec::new();
        for i in 0..EVENTS {
            let book = format!("b{}", i % BOOKS);
            let body = if i < BOOKS {
                import(&book)
            } else if i % 2 == 0 {
                EventBody::HighlightAdd(HighlightPayload {
                    id: format!("h{i}"),
                    book_id: book,
                    cfi_range: format!("epubcfi(/6/4!/4/{i})"),
                    color: "yellow".into(),
                    text_content: Some(format!("highlighted passage number {i}")),
                })
            } else {
                EventBody::BookProgressSet {
                    book,
                    progress: (i % 100) as i32,
                    cfi: Some(format!("epubcfi(/6/{i})")),
                }
            };
            events.push(ev(1_000 + i, "peer-A", body));
        }
        write_peer_log(&shared, "peer-A", &events);
        let started = Instant::now();
        let report = engine.tick(&db).unwrap();
        let elapsed = started.elapsed();
        assert_eq!(report.events_applied, EVENTS as usize);
        eprintln!(
            "replay: {EVENTS} events in {:.1} ms ({:.0} events/s)",
            elapsed.as_secs_f64() * 1e3,
            EVENTS as f64 / elapsed.as_secs_f64()
        );
    }

    fn write_peer_log(shared: &Path, peer: &str, events: &[Event]) {
        let p = shared.join("logs").join(format!("{peer}.jsonl"));
        let mut bytes = Vec::new();
        for e in events {
            let line = serde_json::to_vec(e).unwrap();
            bytes.extend_from_slice(&line);
            bytes.push(b'\n');
        }
        fs::write(p, bytes).unwrap();
    }

    fn ev(ts: i64, device: &str, body: EventBody) -> Event {
        Event {
            id: format!("01HYZX0000000000000000{:04X}", ts as u16),
            ts,
            device: device.to_string(),
            v: EVENT_SCHEMA_VERSION,
            body,
            extra: Map::new(),
        }
    }

    fn import(id: &str) -> EventBody {
        EventBody::BookImport(BookImportPayload {
            id: id.into(),
            title: format!("Book {id}"),
            author: "Author".into(),
            description: None,
            cover_path: None,
            file_path: format!("books/{id}.epub"),
            format: "epub".into(),
            source_format: None,
            render_format: None,
            source_file_path: None,
            source_sha256: None,
            conversion_version: 0,
            genre: None,
            pages: Some(100),
        })
    }

    fn asset_payload(book_id: &str, asset_id: &str, bytes: &[u8]) -> BookAssetPayload {
        BookAssetPayload {
            id: asset_id.into(),
            book_id: book_id.into(),
            role: "ocr_pdf".into(),
            format: "pdf".into(),
            relative_path: format!("books/{book_id}.ocr.{asset_id}.pdf"),
            content_sha256: format!("{:x}", Sha256::digest(bytes)),
            byte_size: bytes.len() as i64,
            source_sha256: "cd".repeat(32),
            pipeline: "ocrmypdf".into(),
            pipeline_version: Some("17.8.1".into()),
            language_profile: "chi_sim+eng".into(),
            quality_profile: "fast".into(),
            page_count: 1,
            supersedes_asset_id: None,
            created_at: 1_714_770_000_000,
            updated_at: 1_714_770_000_000,
            updated_by_device: "peer-A".into(),
        }
    }

    fn asset_state(env: &Env, asset_id: &str) -> (String, Option<String>) {
        env.conn()
            .query_row(
                "SELECT availability, error_code
                 FROM book_asset_local_state WHERE asset_id = ?1",
                params![asset_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    }

    // -----------------------------------------------------------------------
    // Outbox flush
    // -----------------------------------------------------------------------

    #[test]
    fn outbox_drains_into_own_log_and_advances_to_caller() {
        let env = setup("self");
        // Seed two outbox rows representing previously-committed SQL writes
        // whose log append failed.
        let body1 = import("b1");
        let body2 = import("b2");
        env.conn()
            .execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    1000_i64,
                    serde_json::to_string(&body1).unwrap(),
                    crate::time::now_ms(),
                ],
            )
            .unwrap();
        env.conn()
            .execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    1100_i64,
                    serde_json::to_string(&body2).unwrap(),
                    crate::time::now_ms(),
                ],
            )
            .unwrap();

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.outbox_flushed, 2);

        // Outbox is empty.
        let n: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0);

        // Own log has both events; the events are then re-applied in this
        // same tick (own device is treated as a peer), so the books table
        // reflects them.
        let log_events = env.engine.own_log.read_all().unwrap();
        assert_eq!(log_events.len(), 2);

        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 2);
    }

    /// Regression for the review finding on PR #209: two callers of
    /// `flush_outbox` racing on the same outbox row would each read,
    /// each append, and each delete — duplicating the device-log
    /// event. With the `FLUSH_OUTBOX_MUTEX` single-flight guard, the
    /// log must hold exactly one event after concurrent drains.
    #[test]
    fn concurrent_flush_outbox_does_not_double_publish() {
        use std::thread;

        let env = setup("self");
        let body = import("b1");
        env.conn()
            .execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    1000_i64,
                    serde_json::to_string(&body).unwrap(),
                    1000_i64,
                ],
            )
            .unwrap();

        let db = env.db.clone();
        let log = Arc::clone(&env.engine.own_log);
        let db2 = env.db.clone();
        let log2 = Arc::clone(&env.engine.own_log);

        // Two concurrent flush attempts. The mutex must serialize
        // them; the loser sees an empty outbox and is a no-op.
        let h1 = thread::spawn(move || flush_outbox(&db, &log).unwrap());
        let h2 = thread::spawn(move || flush_outbox(&db2, &log2).unwrap());
        let n1 = h1.join().unwrap();
        let n2 = h2.join().unwrap();
        assert_eq!(n1 + n2, 1, "exactly one flush wins; the other is a no-op");

        let log_events = env.engine.own_log.read_all().unwrap();
        assert_eq!(
            log_events.len(),
            1,
            "single-flight guard must prevent duplicate device-log events",
        );
    }

    // -----------------------------------------------------------------------
    // Outbox flush vs. the per-line size cap
    // -----------------------------------------------------------------------

    /// Insert an outbox row directly, the way a `with_tx` that committed
    /// before its log append failed would leave one.
    fn push_outbox_row(env: &Env, ts: i64, body: &EventBody) {
        env.conn()
            .execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, ?4)",
                params![
                    uuid::Uuid::new_v4().to_string(),
                    ts,
                    serde_json::to_string(body).unwrap(),
                    crate::time::now_ms(),
                ],
            )
            .unwrap();
    }

    /// A `note.upsert` whose serialised log line clears the per-line cap.
    /// Notes are the one entity that can legitimately carry long prose.
    fn oversized_note(id: &str) -> EventBody {
        EventBody::NoteUpsert(NotePayload {
            id: id.into(),
            book_id: None,
            anchor_kind: "position".into(),
            normalized_word: None,
            scope: "book".into(),
            location: None,
            selected_text: None,
            content: "x".repeat(super::super::log::MAX_LOG_LINE_BYTES),
            content_format: "plain".into(),
            created_at: 1_000,
        })
    }

    fn oversized_preserved_note(id: &str) -> EventBody {
        let mut note = match oversized_note(id) {
            EventBody::NoteUpsert(note) => note,
            _ => unreachable!(),
        };
        note.scope = "detached".into();
        note.anchor_kind = "selection".into();
        note.location = None;
        EventBody::NotePreserve(NotePreservePayload {
            retained_from: "book-1".into(),
            value: PreservedValue::Note(note),
            updated_at: 1_000,
            updated_by_device: "self".into(),
            legacy_proof: false,
        })
    }

    #[test]
    fn oversized_preserved_note_stays_durable_for_repair_retry() {
        let env = setup("self");
        push_outbox_row(&env, 1_000, &oversized_preserved_note("n-big"));
        push_outbox_row(&env, 1_100, &import("unrelated"));

        let result = flush_outbox_mode(&env.db, &env.engine.own_log, true);
        assert_eq!(result.unwrap(), 1, "unrelated events continue draining");
        assert!(env
            .engine
            .own_log
            .read_all()
            .unwrap()
            .iter()
            .any(|event| matches!(&event.body, EventBody::BookImport(payload) if payload.id == "unrelated")));
        assert_eq!(
            env.conn()
                .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            1,
            "repair must retain the preserved note for a durable fallback"
        );
        assert!(matches!(
            snapshot::upload_pause(&env.engine.own_log),
            Some(snapshot::UploadPause::SnapshotTooLarge { .. })
        ));
    }

    /// An oversized row must not wedge the outbox: it is retired on its own
    /// and every other pending event still reaches the log. Before this,
    /// `append_batch_varied` rejected the whole batch, nothing was deleted,
    /// and every later tick retried the same oversized event forever.
    #[test]
    fn flush_outbox_skips_oversized_event_and_publishes_the_rest() {
        let env = setup("self");
        push_outbox_row(&env, 1_000, &import("b1"));
        push_outbox_row(&env, 1_100, &oversized_note("n-big"));
        push_outbox_row(&env, 1_200, &import("b2"));

        let flushed = flush_outbox(&env.db, &env.engine.own_log).unwrap();
        assert_eq!(flushed, 2, "the two legal events must be published");

        let n: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            n, 0,
            "the oversized row must be retired, not left to retry forever",
        );

        let log_events = env.engine.own_log.read_all().unwrap();
        assert_eq!(log_events.len(), 2);
        assert!(
            !log_events
                .iter()
                .any(|e| matches!(&e.body, EventBody::NoteUpsert(p) if p.id == "n-big")),
            "the oversized event must not appear in the log",
        );

        // A second flush is a no-op rather than a retry of the dropped row.
        assert_eq!(flush_outbox(&env.db, &env.engine.own_log).unwrap(), 0);
    }

    /// The oversized-only case: the flush must not error out (which would
    /// abort `ReplayEngine::tick` before peers are even read) and must not
    /// append anything.
    #[test]
    fn flush_outbox_with_only_an_oversized_event_publishes_nothing() {
        let env = setup("self");
        push_outbox_row(&env, 1_000, &oversized_note("n-big"));

        assert_eq!(flush_outbox(&env.db, &env.engine.own_log).unwrap(), 0);
        assert_eq!(env.engine.own_log.read_all().unwrap().len(), 0);
        assert_eq!(
            env.conn()
                .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0,
        );
    }

    /// Control: a normal outbox drains exactly as before, so the size gate
    /// did not change behaviour for events under the cap.
    #[test]
    fn flush_outbox_still_publishes_normal_events() {
        let env = setup("self");
        push_outbox_row(&env, 1_000, &import("b1"));
        push_outbox_row(&env, 1_100, &import("b2"));

        assert_eq!(flush_outbox(&env.db, &env.engine.own_log).unwrap(), 2);
        assert_eq!(env.engine.own_log.read_all().unwrap().len(), 2);
        assert_eq!(
            env.conn()
                .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0,
        );
    }

    // -----------------------------------------------------------------------
    // Peer log discovery + apply
    // -----------------------------------------------------------------------

    #[test]
    fn applies_events_from_a_single_peer_log() {
        let env = setup("self");
        let peer_events = vec![
            ev(1000, "peer-A", import("b1")),
            ev(
                1100,
                "peer-A",
                EventBody::HighlightAdd(HighlightPayload {
                    id: "h1".into(),
                    book_id: "b1".into(),
                    cfi_range: "cfi".into(),
                    color: "yellow".into(),
                    text_content: None,
                }),
            ),
        ];
        write_peer_log(&env.shared, "peer-A", &peer_events);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 2);
        assert_eq!(report.peers_seen, 2, "peer-A + self");

        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 1);

        // Watermark advanced to the max id from peer-A.
        let last: Option<String> = env
            .conn()
            .query_row(
                "SELECT last_event_id FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(last.as_deref(), Some(peer_events[1].id.as_str()));
    }

    /// `sync-applied` names what a tick took from peers and stays quiet for
    /// a tick that took nothing, even one that flushed this device's outbox.
    #[test]
    fn sync_applied_counts_only_peer_rows() {
        assert_eq!(SyncApplied::of(&ReplayReport::default()), None);
        let own_only = ReplayReport {
            outbox_flushed: 3,
            peers_seen: 2,
            ..ReplayReport::default()
        };
        assert_eq!(SyncApplied::of(&own_only), None);
        let snapshot_only = ReplayReport {
            snapshots_applied: 1,
            ..ReplayReport::default()
        };
        assert_eq!(
            SyncApplied::of(&snapshot_only),
            Some(SyncApplied {
                snapshots: 1,
                events: 0
            })
        );
    }

    /// A watcher tick (`tick`, no progress handle) that applies a peer's
    /// events sends one `sync-applied` with the counts; the next tick over the
    /// same log applies nothing and sends nothing.
    #[test]
    fn a_tick_that_applies_peer_events_emits_sync_applied() {
        use tauri::Listener;

        let env = setup("self");
        write_peer_log(&env.shared, "peer-A", &[ev(1000, "peer-A", import("b1"))]);

        let app = tauri::test::mock_app();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = Arc::clone(&seen);
        let _listener = app.listen("sync-applied", move |event| {
            sink.lock().unwrap().push(event.payload().to_string());
        });

        let first = env.engine.tick(&env.db).unwrap();
        emit_sync_applied(app.handle(), &first);
        let second = env.engine.tick(&env.db).unwrap();
        emit_sync_applied(app.handle(), &second);

        let payloads = seen.lock().unwrap().clone();
        assert_eq!(
            payloads.len(),
            1,
            "only the tick that applied rows: {payloads:?}"
        );
        let value: serde_json::Value = serde_json::from_str(&payloads[0]).unwrap();
        assert_eq!(value, serde_json::json!({ "snapshots": 0, "events": 1 }));
    }

    #[test]
    fn watermark_skips_already_applied_events_on_second_tick() {
        let env = setup("self");
        let peer_events = vec![ev(1000, "peer-A", import("b1"))];
        write_peer_log(&env.shared, "peer-A", &peer_events);

        let r1 = env.engine.tick(&env.db).unwrap();
        assert_eq!(r1.events_applied, 1);

        // Second tick — same log, no new events.
        let r2 = env.engine.tick(&env.db).unwrap();
        assert_eq!(r2.events_applied, 0, "watermark should suppress re-apply");

        // Append a new event to peer-A's log; tick picks it up.
        let mut more = peer_events.clone();
        more.push(ev(
            2000,
            "peer-A",
            EventBody::BookProgressSet {
                book: "b1".into(),
                progress: 50,
                cfi: Some("c50".into()),
            },
        ));
        write_peer_log(&env.shared, "peer-A", &more);

        let r3 = env.engine.tick(&env.db).unwrap();
        assert_eq!(r3.events_applied, 1);

        let progress: i32 = env
            .conn()
            .query_row("SELECT progress FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(progress, 50);
    }

    #[test]
    fn cross_peer_events_apply_in_global_ts_order() {
        let env = setup("self");
        // Two peers write the same book progress at different ts.
        write_peer_log(
            &env.shared,
            "peer-A",
            &[
                ev(1000, "peer-A", import("b1")),
                ev(
                    1500,
                    "peer-A",
                    EventBody::BookProgressSet {
                        book: "b1".into(),
                        progress: 25,
                        cfi: Some("cA".into()),
                    },
                ),
            ],
        );
        write_peer_log(
            &env.shared,
            "peer-B",
            &[ev(
                2000,
                "peer-B",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 80,
                    cfi: Some("cB".into()),
                },
            )],
        );

        env.engine.tick(&env.db).unwrap();
        let progress: i32 = env
            .conn()
            .query_row("SELECT progress FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(progress, 80, "later peer-B event wins");
    }

    // -----------------------------------------------------------------------
    // Snapshot pickup
    // -----------------------------------------------------------------------

    #[test]
    fn applies_peer_snapshot_then_log_tail() {
        let env = setup("self");
        // Build peer-A's snapshot + log split. Snapshot covers b1; the log
        // adds a highlight after the snapshot.
        let snap_events = vec![ev(1000, "peer-A", import("b1"))];
        let snap = Snapshot::from_events("peer-A", &snap_events).unwrap();
        let snap_path = env.shared.join("logs/peer-A.snapshot.json");
        snap.write_atomic(&snap_path).unwrap();

        let tail = vec![ev(
            2000,
            "peer-A",
            EventBody::HighlightAdd(HighlightPayload {
                id: "h1".into(),
                book_id: "b1".into(),
                cfi_range: "cfi".into(),
                color: "yellow".into(),
                text_content: None,
            }),
        )];
        write_peer_log(&env.shared, "peer-A", &tail);

        let report = env.engine.tick(&env.db).unwrap();
        assert!(report.snapshots_applied >= 1);
        assert_eq!(report.events_applied, 1);

        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        let n_hl: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM highlights", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 1);
        assert_eq!(n_hl, 1);
    }

    // -----------------------------------------------------------------------
    // Edge cases
    // -----------------------------------------------------------------------

    #[test]
    fn empty_shared_dir_is_a_noop() {
        let env = setup("self");
        let report = env.engine.tick(&env.db).unwrap();
        // Self log was created at setup → 1 peer (self).
        assert_eq!(report.peers_seen, 1);
        assert_eq!(report.events_applied, 0);
        assert_eq!(report.outbox_flushed, 0);
    }

    #[test]
    fn malformed_snapshot_is_skipped_not_fatal() {
        let env = setup("self");
        let bad = env.shared.join("logs/peer-X.snapshot.json");
        fs::write(&bad, b"{not valid json").unwrap();
        // Tick must not error; bad file is logged + skipped.
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.snapshots_applied, 0);
        assert_eq!(report.events_applied, 0);
    }

    /// A peer that compacted: its snapshot holds the book (and the events up
    /// to the first highlight), its log only what came after.
    fn write_compacted_peer(shared: &Path, peer: &str) -> (Snapshot, Vec<Event>) {
        let before = vec![
            ev(1_000, peer, import("b1")),
            ev(1_100, peer, highlight_body("h1")),
        ];
        let snap = Snapshot::from_events(peer, &before).unwrap();
        // Independent of the snapshot's rows, so it applies on its own —
        // which is what used to carry the watermark past the snapshot.
        let tail = vec![ev(1_200, peer, import("b3"))];
        write_peer_log(shared, peer, &tail);
        (snap, tail)
    }

    fn highlight_body(id: &str) -> EventBody {
        EventBody::HighlightAdd(HighlightPayload {
            id: id.into(),
            book_id: "b1".into(),
            cfi_range: format!("epubcfi(/6/4!/4/{id})"),
            color: "yellow".into(),
            text_content: None,
        })
    }

    fn highlight_ids(env: &Env) -> Vec<String> {
        let conn = env.conn();
        let mut stmt = conn
            .prepare("SELECT id FROM highlights ORDER BY id")
            .unwrap();
        stmt.query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    fn book_count(env: &Env) -> i64 {
        env.conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap()
    }

    fn snapshot_problem(env: &Env, peer: &str) -> Option<String> {
        env.conn()
            .query_row(
                "SELECT snapshot_problem FROM _replay_state WHERE peer_device = ?1",
                [peer],
                |r| r.get(0),
            )
            .unwrap_or(None)
    }

    #[test]
    fn snapshot_arrives_after_its_tail() {
        let env = setup("self");
        let (snap, tail) = write_compacted_peer(&env.shared, "peer-A");
        env.engine.tick(&env.db).unwrap();
        assert_eq!(book_count(&env), 1);
        snap.write_atomic(&env.shared.join("logs/peer-A.snapshot.json"))
            .unwrap();
        assert_eq!(env.engine.tick(&env.db).unwrap().snapshots_applied, 1);
        assert_eq!(env.engine.tick(&env.db).unwrap().snapshots_applied, 0);
        assert_eq!(watermarks(&env, "peer-A").0, Some(snap.id));
        assert_eq!(watermarks(&env, "peer-A").1, Some(tail[0].id.clone()));
        assert_eq!(
            (book_count(&env), highlight_ids(&env)),
            (2, vec!["h1".into()])
        );
    }

    #[test]
    fn snapshot_arrives_before_its_tail() {
        let env = setup("self");
        let (snap, tail) = write_compacted_peer(&env.shared, "peer-A");
        fs::remove_file(env.shared.join("logs/peer-A.jsonl")).unwrap();
        snap.write_atomic(&env.shared.join("logs/peer-A.snapshot.json"))
            .unwrap();
        assert_eq!(env.engine.tick(&env.db).unwrap().snapshots_applied, 1);
        assert_eq!(book_count(&env), 1);
        assert_eq!(highlight_ids(&env), vec!["h1"]);

        write_peer_log(&env.shared, "peer-A", &tail);
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.snapshots_applied, 0);
        assert_eq!(report.events_applied, 1);
        assert_eq!(book_count(&env), 2);
        assert_eq!(
            watermarks(&env, "peer-A"),
            (Some(snap.id), Some(tail[0].id.clone()), None)
        );
    }

    #[test]
    fn late_snapshot_preserves_newer_edits_and_deletions() {
        let env = setup("self");
        let peer = "peer-A";
        let mut before = vec![
            ev(1000, peer, import("b1")),
            ev(1010, peer, highlight_body("h1")),
            ev(1020, peer, highlight_body("h2")),
        ];
        write_peer_log(&env.shared, peer, &before);
        env.engine.tick(&env.db).unwrap();

        before.push(ev(1030, peer, highlight_body("h3")));
        let snap = Snapshot::from_events(peer, &before).unwrap();
        let tail = [
            ev(
                1100,
                peer,
                EventBody::HighlightColorSet {
                    id: "h1".into(),
                    color: "red".into(),
                },
            ),
            ev(1200, peer, EventBody::HighlightDelete { id: "h2".into() }),
        ];
        write_peer_log(&env.shared, peer, &tail);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(highlight_ids(&env), vec!["h1"]);
        let edited = synced_state(&env).highlights["h1"].clone();
        assert_eq!(edited.color, "red");

        snap.write_atomic(&env.shared.join("logs/peer-A.snapshot.json"))
            .unwrap();
        assert_eq!(env.engine.tick(&env.db).unwrap().snapshots_applied, 1);
        assert_eq!(highlight_ids(&env), vec!["h1", "h3"]);
        assert_eq!(synced_state(&env).highlights["h1"], edited);
        assert_eq!(watermarks(&env, peer).1, Some(tail[1].id.clone()));
    }

    #[test]
    fn upgrade_rechecks_snapshot_coverage_once_without_rewinding_the_log() {
        let env = setup("self");
        let (snap, tail) = write_compacted_peer(&env.shared, "peer-A");
        env.engine.tick(&env.db).unwrap();
        {
            let conn = env.conn();
            conn.execute(
                "UPDATE _replay_state SET last_snapshot_id = ?1 WHERE peer_device = 'peer-A'",
                [&snap.id],
            )
            .unwrap();
            conn.execute("UPDATE schema_version SET version = 97", [])
                .unwrap();
            Db::run_migrations_on(&conn).unwrap();
        }
        assert_eq!(
            watermarks(&env, "peer-A"),
            (None, Some(tail[0].id.clone()), None)
        );
        snap.write_atomic(&env.shared.join("logs/peer-A.snapshot.json"))
            .unwrap();
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.snapshots_applied, 1);
        assert_eq!(report.events_applied, 0);
        assert_eq!(book_count(&env), 2);
        assert_eq!(highlight_ids(&env), vec!["h1"]);
        Db::run_migrations_on(&env.conn()).unwrap();
        assert_eq!(env.engine.tick(&env.db).unwrap().snapshots_applied, 0);
    }

    /// The snapshot arrives after the log (still an iCloud placeholder on the
    /// first tick). The log must wait for it: applied alone it would carry the
    /// watermark past the snapshot, which would then count as covered and
    /// never apply — the book and the first highlight lost on this device.
    #[test]
    fn a_log_waits_for_a_snapshot_that_is_not_downloaded_yet() {
        let env = setup("self");
        let (snap, _) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        let placeholder = env.shared.join("logs/.peer-A.snapshot.json.icloud");
        fs::write(&placeholder, b"").unwrap();

        env.engine.tick(&env.db).unwrap();
        assert!(highlight_ids(&env).is_empty());
        assert_eq!(book_count(&env), 0, "the log waits");
        assert_eq!(read_last_event_id(&env.conn(), "peer-A").unwrap(), None);
        assert_eq!(
            snapshot_problem(&env, "peer-A").as_deref(),
            Some(SNAPSHOT_WAITING)
        );

        fs::remove_file(&placeholder).unwrap();
        snap.write_atomic(&real).unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(highlight_ids(&env), vec!["h1"], "nothing lost");
        assert_eq!(book_count(&env), 2);
        assert_eq!(snapshot_problem(&env, "peer-A"), None);
    }

    /// A damaged snapshot holds back only its own peer, says so, and the peer
    /// recovers once it writes a readable one.
    #[test]
    fn a_damaged_snapshot_holds_back_only_its_peer_until_rewritten() {
        let env = setup("self");
        let (snap, _) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        fs::write(&real, b"{not valid json").unwrap();
        write_peer_log(&env.shared, "peer-B", &[ev(1_300, "peer-B", import("b2"))]);

        env.engine.tick(&env.db).unwrap();
        assert!(highlight_ids(&env).is_empty());
        assert_eq!(
            snapshot_problem(&env, "peer-A").as_deref(),
            Some(SNAPSHOT_UNREADABLE)
        );
        let books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books WHERE id = 'b2'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(books, 1, "other peers carry on");

        let since: i64 = env
            .conn()
            .query_row(
                "SELECT snapshot_problem_since FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        let since_again: i64 = env
            .conn()
            .query_row(
                "SELECT snapshot_problem_since FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(since, since_again, "the problem keeps its start time");

        snap.write_atomic(&real).unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(highlight_ids(&env), vec!["h1"]);
        assert_eq!(book_count(&env), 3);
        assert_eq!(snapshot_problem(&env, "peer-A"), None);
    }

    /// A snapshot that parses but fails validation is held back and shown
    /// the same way as one that cannot be parsed.
    #[test]
    fn a_snapshot_that_fails_validation_is_reported_and_holds_its_log() {
        let env = setup("self");
        let (snap, _) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        let mut refused = serde_json::to_value(&snap).unwrap();
        let books = refused["state"]["books"].as_object_mut().unwrap();
        let (_, first) = books.iter_mut().next().unwrap();
        first["file_path"] = serde_json::json!("../outside.epub");
        fs::write(&real, serde_json::to_vec(&refused).unwrap()).unwrap();

        env.engine.tick(&env.db).unwrap();
        assert!(highlight_ids(&env).is_empty());
        assert_eq!(
            snapshot_problem(&env, "peer-A").as_deref(),
            Some(SNAPSHOT_UNREADABLE)
        );

        snap.write_atomic(&real).unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(highlight_ids(&env), vec!["h1"]);
        assert_eq!(snapshot_problem(&env, "peer-A"), None);
    }

    fn problem_since(env: &Env, peer: &str) -> Option<i64> {
        env.conn()
            .query_row(
                "SELECT snapshot_problem_since FROM _replay_state WHERE peer_device = ?1",
                [peer],
                |r| r.get(0),
            )
            .unwrap_or(None)
    }

    /// A snapshot applied long ago and since evicted by iCloud: the peer's
    /// log still starts at or before this device's watermark, so its live
    /// changes come in without waiting for the download.
    #[test]
    fn an_applied_snapshot_evicted_later_does_not_hold_live_changes() {
        let env = setup("self");
        let (snap, mut tail) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        snap.write_atomic(&real).unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(book_count(&env), 2);

        fs::remove_file(&real).unwrap();
        fs::write(env.shared.join("logs/.peer-A.snapshot.json.icloud"), b"").unwrap();
        tail.push(ev(1_300, "peer-A", import("b4")));
        write_peer_log(&env.shared, "peer-A", &tail);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(book_count(&env), 3, "the live change came in");
        assert_eq!(
            snapshot_problem(&env, "peer-A"),
            None,
            "nothing waits on it"
        );
    }

    /// A refused snapshot keeps the time its problem started across ticks.
    #[test]
    fn a_refused_snapshot_keeps_its_start_time() {
        let env = setup("self");
        let (snap, _) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        let mut refused = serde_json::to_value(&snap).unwrap();
        let books = refused["state"]["books"].as_object_mut().unwrap();
        let (_, first) = books.iter_mut().next().unwrap();
        first["file_path"] = serde_json::json!("../outside.epub");
        fs::write(&real, serde_json::to_vec(&refused).unwrap()).unwrap();

        env.engine.tick(&env.db).unwrap();
        let since = problem_since(&env, "peer-A");
        assert!(since.is_some());
        std::thread::sleep(std::time::Duration::from_millis(20));
        env.engine.tick(&env.db).unwrap();
        assert_eq!(problem_since(&env, "peer-A"), since);
    }

    /// A snapshot over the cap every reader enforces is reported as such: it
    /// will not fix itself, that device has to shrink its sync data.
    #[test]
    fn an_oversized_snapshot_is_reported_as_too_large() {
        let env = setup("self");
        write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        let file = fs::File::create(&real).unwrap();
        file.set_len(crate::sync::snapshot::MAX_SNAPSHOT_BYTES + 1)
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            snapshot_problem(&env, "peer-A").as_deref(),
            Some(SNAPSHOT_TOO_LARGE)
        );
        assert_eq!(book_count(&env), 0, "its log still waits");
    }

    /// Migration 089 marks every peer to be read again once. A device that
    /// was hit by the old bug (watermark past a snapshot it never applied)
    /// gets the snapshot's content back; a device already in step is
    /// unchanged.
    #[test]
    fn the_one_time_reread_puts_back_a_skipped_snapshot_and_changes_nothing_else() {
        let env = setup("self");
        let (snap, tail) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        snap.write_atomic(&real).unwrap();
        // The old bug's outcome: the tail applied, the watermark past the
        // snapshot, the snapshot's book and highlight missing.
        {
            let conn = env.conn();
            let tx = conn.unchecked_transaction().unwrap();
            for event in &tail {
                merge::apply_event(&tx, event).unwrap();
            }
            tx.execute(
                "INSERT INTO _replay_state (peer_device, last_event_id, last_snapshot_id, updated_at)
                 VALUES ('peer-A', ?1, ?1, 0)",
                params![tail.last().unwrap().id],
            )
            .unwrap();
            tx.commit().unwrap();
        }
        env.engine.tick(&env.db).unwrap();
        assert!(
            highlight_ids(&env).is_empty(),
            "without the re-read it stays lost"
        );

        env.conn()
            .execute("UPDATE _replay_state SET reread_pending = 1", [])
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(highlight_ids(&env), vec!["h1"]);
        assert_eq!(book_count(&env), 2);

        let before = {
            let conn = env.conn();
            crate::sync::snapshot::Snapshot::from_legacy_db(&conn, "probe")
                .unwrap()
                .state
        };
        env.conn()
            .execute("UPDATE _replay_state SET reread_pending = 1", [])
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        let after = {
            let conn = env.conn();
            crate::sync::snapshot::Snapshot::from_legacy_db(&conn, "probe")
                .unwrap()
                .state
        };
        assert_eq!(before, after, "a re-read of a peer in step changes nothing");
        let pending: i64 = env
            .conn()
            .query_row(
                "SELECT COUNT(*) FROM _replay_state WHERE reread_pending IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, 0, "each mark is used once");
    }

    /// The re-read can be cut off anywhere (iOS suspends or kills an app soon
    /// after it leaves the foreground). Clearing the mark and the watermarks
    /// is one committed step, and a cleared watermark is itself "read this
    /// peer from the start", so a re-read cut off after it carries on at the
    /// next tick: the snapshot (one transaction) and then the log, whose
    /// watermark only ever covers what has committed. Here the first tick is
    /// cut off after the snapshot, before the log; the next one finishes, and
    /// the result is the same as a re-read done in one go.
    #[test]
    fn a_reread_cut_off_halfway_finishes_on_the_next_tick() {
        let state_of = |env: &Env| {
            let conn = env.conn();
            crate::sync::snapshot::Snapshot::from_legacy_db(&conn, "probe")
                .unwrap()
                .state
        };
        let lost_snapshot = |env: &Env, snap: &Snapshot, tail: &[Event]| {
            snap.write_atomic(&env.shared.join("logs/peer-A.snapshot.json"))
                .unwrap();
            let conn = env.conn();
            let tx = conn.unchecked_transaction().unwrap();
            for event in tail {
                merge::apply_event(&tx, event).unwrap();
            }
            tx.execute(
                "INSERT INTO _replay_state (peer_device, last_event_id, last_snapshot_id, updated_at, reread_pending)
                 VALUES ('peer-A', ?1, ?1, 0, 1)",
                params![tail.last().unwrap().id],
            )
            .unwrap();
            tx.commit().unwrap();
        };

        // In one go.
        let whole = setup("self");
        let (snap, tail) = write_compacted_peer(&whole.shared, "peer-A");
        lost_snapshot(&whole, &snap, &tail);
        whole.engine.tick(&whole.db).unwrap();

        // Cut off: the log is not there for the first tick, as if the app were
        // stopped after the snapshot applied.
        let cut = setup("self");
        let (snap, tail) = write_compacted_peer(&cut.shared, "peer-A");
        lost_snapshot(&cut, &snap, &tail);
        let log = cut.shared.join("logs/peer-A.jsonl");
        let aside = cut.shared.join("peer-A.jsonl.aside");
        fs::rename(&log, &aside).unwrap();
        cut.engine.tick(&cut.db).unwrap();
        assert_eq!(highlight_ids(&cut), vec!["h1"], "the snapshot part landed");
        assert_eq!(
            read_last_event_id(&cut.conn(), "peer-A").unwrap(),
            Some(snap.id.clone()),
            "the watermark covers only what committed"
        );
        fs::rename(&aside, &log).unwrap();
        cut.engine.tick(&cut.db).unwrap();

        assert_eq!(state_of(&cut), state_of(&whole));
        assert_eq!(
            read_last_event_id(&cut.conn(), "peer-A").unwrap(),
            Some(tail.last().unwrap().id.clone())
        );
        let pending: Option<i64> = cut
            .conn()
            .query_row(
                "SELECT reread_pending FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, None);
    }

    // -----------------------------------------------------------------------
    // Phase B in chunks (`ReplayEngine::apply_snapshot`)
    // -----------------------------------------------------------------------

    /// `setup`, with snapshots applied `rows` rows per write transaction.
    fn setup_chunked(self_device: &str, rows: usize) -> Env {
        let mut env = setup(self_device);
        env.engine = ReplayEngine::new(
            env.shared.clone(),
            self_device.to_string(),
            Arc::clone(&env.engine.own_log),
        )
        .snapshot_chunk_rows(rows);
        env
    }

    /// A peer that compacted a library bigger than one chunk: nine books, the
    /// last deleted (a tombstone), and nine highlights on the first. Its log
    /// holds one later import that does not depend on the snapshot.
    fn write_big_compacted_peer(shared: &Path, peer: &str) -> (Snapshot, Vec<Event>) {
        let mut before = Vec::new();
        for i in 1..=9 {
            before.push(ev(1_000 + i, peer, import(&format!("b{i}"))));
        }
        for i in 1..=9 {
            before.push(ev(1_100 + i, peer, highlight_body(&format!("h{i}"))));
        }
        before.push(ev(1_150, peer, EventBody::BookDelete { id: "b9".into() }));
        let snap = Snapshot::from_events(peer, &before).unwrap();
        snap.write_atomic(&shared.join("logs").join(format!("{peer}.snapshot.json")))
            .unwrap();
        let tail = vec![ev(1_200, peer, import("b10"))];
        write_peer_log(shared, peer, &tail);
        (snap, tail)
    }

    fn synced_state(env: &Env) -> crate::sync::snapshot::SnapshotState {
        let conn = env.conn();
        Snapshot::from_legacy_db(&conn, "probe").unwrap().state
    }

    fn watermarks(env: &Env, peer: &str) -> (Option<String>, Option<String>, Option<i64>) {
        env.conn()
            .query_row(
                "SELECT last_snapshot_id, last_event_id, reread_pending
                 FROM _replay_state WHERE peer_device = ?1",
                [peer],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap_or((None, None, None))
    }

    /// Make inserting highlight `id` fail, as a full disk or an I/O error
    /// would, until `heal`. A temporary trigger: it lives on this connection
    /// only and never touches the schema.
    fn break_highlight(env: &Env, id: &str) {
        env.conn()
            .execute_batch(&format!(
                "CREATE TEMP TRIGGER broken_highlight BEFORE INSERT ON highlights
                 WHEN NEW.id = '{id}' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;"
            ))
            .unwrap();
    }

    fn heal(env: &Env, trigger: &str) {
        env.conn()
            .execute_batch(&format!("DROP TRIGGER {trigger};"))
            .unwrap();
    }

    /// The same snapshot lands the same in two-row chunks as in one go: rows,
    /// tombstones and watermarks.
    #[test]
    fn a_snapshot_applied_in_chunks_lands_the_same_as_in_one_go() {
        let whole = setup("self");
        let (snap, tail) = write_big_compacted_peer(&whole.shared, "peer-A");
        whole.engine.tick(&whole.db).unwrap();

        let chunked = setup_chunked("self", 2);
        write_big_compacted_peer(&chunked.shared, "peer-A");
        let report = chunked.engine.tick(&chunked.db).unwrap();
        assert_eq!(report.snapshots_applied, 1);
        assert_eq!(report.events_applied, 1);

        assert_eq!(synced_state(&chunked), synced_state(&whole));
        assert_eq!(book_count(&chunked), 9, "b1–b8 and b10; b9 deleted");
        assert_eq!(
            watermarks(&chunked, "peer-A"),
            (Some(snap.id.clone()), Some(tail[0].id.clone()), None)
        );
        assert_eq!(watermarks(&chunked, "peer-A"), watermarks(&whole, "peer-A"));
    }

    /// A chunk fails part way through the snapshot. The chunks before it stay
    /// committed, but the watermark does not move and the log waits, so
    /// nothing in the snapshot can be passed over; the next tick applies the
    /// whole snapshot again and ends where a clean apply would have.
    #[test]
    fn a_snapshot_that_fails_part_way_keeps_its_watermark_and_finishes_next_tick() {
        let whole = setup("self");
        write_big_compacted_peer(&whole.shared, "peer-A");
        whole.engine.tick(&whole.db).unwrap();

        let env = setup_chunked("self", 2);
        let (snap, tail) = write_big_compacted_peer(&env.shared, "peer-A");
        break_highlight(&env, "h5");
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.snapshots_applied, 0);
        assert_eq!(report.events_applied, 0, "the log waits for the snapshot");
        assert_eq!(
            book_count(&env),
            8,
            "the chunks before the failure committed (b1–b8, not the log's b10)"
        );
        assert!(!highlight_ids(&env).contains(&"h5".to_string()));
        assert_eq!(
            watermarks(&env, "peer-A"),
            (None, None, None),
            "no watermark before the last chunk commits"
        );
        assert_eq!(
            snapshot_problem(&env, "peer-A"),
            None,
            "a local failure is not the peer's fault"
        );

        // A failure that lasts: every tick stops at the same row, and
        // nothing moves.
        env.engine.tick(&env.db).unwrap();
        assert_eq!(watermarks(&env, "peer-A"), (None, None, None));
        assert_eq!(book_count(&env), 8);

        heal(&env, "broken_highlight");
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.snapshots_applied, 1);
        assert_eq!(report.events_applied, 1);
        assert_eq!(synced_state(&env), synced_state(&whole));
        assert_eq!(
            watermarks(&env, "peer-A"),
            (Some(snap.id.clone()), Some(tail[0].id.clone()), None)
        );
    }

    /// The last chunk — the one that writes the watermark — fails. Every row
    /// before it is in, yet the peer looks as it did before the snapshot,
    /// re-read mark and old watermark included; the next tick finishes it.
    #[test]
    fn a_reread_whose_last_chunk_fails_keeps_its_mark_and_old_watermark() {
        let whole = setup("self");
        let (snap, tail) = write_big_compacted_peer(&whole.shared, "peer-A");
        let lost = |env: &Env| {
            // The old bug's outcome: the tail applied, the watermark past the
            // snapshot, the peer marked for a re-read.
            let conn = env.conn();
            let tx = conn.unchecked_transaction().unwrap();
            for event in &tail {
                merge::apply_event(&tx, event).unwrap();
            }
            tx.execute(
                "INSERT INTO _replay_state (peer_device, last_event_id, last_snapshot_id, updated_at, reread_pending)
                 VALUES ('peer-A', ?1, ?1, 0, 1)",
                params![tail.last().unwrap().id],
            )
            .unwrap();
            tx.commit().unwrap();
        };
        lost(&whole);
        whole.engine.tick(&whole.db).unwrap();

        let env = setup_chunked("self", 3);
        write_big_compacted_peer(&env.shared, "peer-A");
        lost(&env);
        env.conn()
            .execute_batch(
                "CREATE TEMP TRIGGER broken_watermark BEFORE UPDATE OF last_snapshot_id ON _replay_state
                 WHEN NEW.peer_device = 'peer-A' BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
            )
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        // 18 rows in chunks of 3: the sixth chunk (h7–h9 and the watermark)
        // is the one that failed.
        assert_eq!(
            highlight_ids(&env),
            vec!["h1", "h2", "h3", "h4", "h5", "h6"],
            "every chunk before the last committed"
        );
        assert_eq!(
            watermarks(&env, "peer-A"),
            (Some(tail[0].id.clone()), Some(tail[0].id.clone()), Some(1)),
            "mark and watermarks as before the snapshot"
        );

        heal(&env, "broken_watermark");
        env.engine.tick(&env.db).unwrap();
        assert_eq!(synced_state(&env), synced_state(&whole));
        assert_eq!(
            watermarks(&env, "peer-A"),
            (Some(snap.id.clone()), Some(tail[0].id.clone()), None)
        );
        assert_eq!(watermarks(&env, "peer-A"), watermarks(&whole, "peer-A"));
    }

    /// A tick cancelled before a snapshot's last chunk leaves the watermark
    /// alone and holds the log back, as for a snapshot not read.
    #[test]
    fn a_cancelled_snapshot_apply_holds_its_log_back() {
        let env = setup_chunked("self", 2);
        let (snap, tail) = write_big_compacted_peer(&env.shared, "peer-A");
        env.engine.cancel();
        let peers = discover_peers(&env.shared).unwrap();
        let (snapshots, events) = env
            .engine
            .apply_in_tx(&env.db, &peers, &HashSet::new(), None)
            .unwrap();
        assert_eq!((snapshots, events), (0, 0));
        assert_eq!(book_count(&env), 0);
        assert_eq!(watermarks(&env, "peer-A"), (None, None, None));

        env.engine.tick(&env.db).unwrap();
        assert_eq!(book_count(&env), 9);
        assert_eq!(
            watermarks(&env, "peer-A"),
            (Some(snap.id.clone()), Some(tail[0].id.clone()), None)
        );
    }

    /// `sync-progress` goes out at most every 200 ms, and the last count
    /// always goes out.
    #[test]
    fn sync_progress_is_throttled_and_the_last_count_always_goes_out() {
        let start = Instant::now();
        let at = |ms: u64| start + std::time::Duration::from_millis(ms);
        let mut progress = ProgressThrottle::default();
        assert!(progress.due(0, at(0)), "the first count goes out");
        let sent: Vec<u64> = (1..=20)
            .map(|batch| batch * 50)
            .filter(|&ms| progress.due(ms as usize, at(ms)))
            .collect();
        assert_eq!(sent, vec![200, 400, 600, 800, 1000], "one every 200 ms");
        assert!(!progress.unsent(1000), "the last batch fell on a send");

        let mut progress = ProgressThrottle::default();
        progress.due(0, at(0));
        assert!(!progress.due(500, at(50)));
        assert!(!progress.due(731, at(90)));
        assert!(
            progress.unsent(731),
            "a tick ending between sends still sends its last count"
        );
    }

    /// A marked peer whose snapshot is there but cannot be read, or is
    /// refused, keeps its watermarks and its mark: its live changes keep
    /// coming in, and the re-read waits for a snapshot that applies.
    #[test]
    fn the_reread_leaves_a_peer_alone_while_its_snapshot_does_not_apply() {
        for damage in ["unreadable", "refused"] {
            let env = setup("self");
            let (snap, mut tail) = write_compacted_peer(&env.shared, "peer-A");
            let real = env.shared.join("logs/peer-A.snapshot.json");
            snap.write_atomic(&real).unwrap();
            env.engine.tick(&env.db).unwrap();
            assert_eq!(book_count(&env), 2);

            if damage == "unreadable" {
                fs::write(&real, b"{damaged").unwrap();
            } else {
                let mut refused = serde_json::to_value(&snap).unwrap();
                let books = refused["state"]["books"].as_object_mut().unwrap();
                let (_, first) = books.iter_mut().next().unwrap();
                first["file_path"] = serde_json::json!("../outside.epub");
                fs::write(&real, serde_json::to_vec(&refused).unwrap()).unwrap();
            }
            env.conn()
                .execute("UPDATE _replay_state SET reread_pending = 1", [])
                .unwrap();
            tail.push(ev(1_300, "peer-A", import("b4")));
            write_peer_log(&env.shared, "peer-A", &tail);
            env.engine.tick(&env.db).unwrap();
            assert_eq!(book_count(&env), 3, "{damage}: live change held back");
            let pending: Option<i64> = env
                .conn()
                .query_row(
                    "SELECT reread_pending FROM _replay_state WHERE peer_device = 'peer-A'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(pending, Some(1), "{damage}: the re-read still to do");

            snap.write_atomic(&real).unwrap();
            env.engine.tick(&env.db).unwrap();
            let pending: Option<i64> = env
                .conn()
                .query_row(
                    "SELECT reread_pending FROM _replay_state WHERE peer_device = 'peer-A'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(pending, None, "{damage}: done once it applies");
            assert_eq!(book_count(&env), 3);
        }
    }

    /// A marked peer whose snapshot is still an iCloud placeholder keeps its
    /// mark and watermarks, so its live changes are not held for the download.
    #[test]
    fn the_reread_waits_for_a_snapshot_that_is_not_downloaded() {
        let env = setup("self");
        let (snap, mut tail) = write_compacted_peer(&env.shared, "peer-A");
        let real = env.shared.join("logs/peer-A.snapshot.json");
        snap.write_atomic(&real).unwrap();
        env.engine.tick(&env.db).unwrap();
        fs::remove_file(&real).unwrap();
        fs::write(env.shared.join("logs/.peer-A.snapshot.json.icloud"), b"").unwrap();
        env.conn()
            .execute("UPDATE _replay_state SET reread_pending = 1", [])
            .unwrap();
        tail.push(ev(1_300, "peer-A", import("b4")));
        write_peer_log(&env.shared, "peer-A", &tail);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(book_count(&env), 3);
        let pending: Option<i64> = env
            .conn()
            .query_row(
                "SELECT reread_pending FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, Some(1), "still to do once the file is here");

        snap.write_atomic(&real).unwrap();
        fs::remove_file(env.shared.join("logs/.peer-A.snapshot.json.icloud")).unwrap();
        env.engine.tick(&env.db).unwrap();
        let pending: Option<i64> = env
            .conn()
            .query_row(
                "SELECT reread_pending FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending, None);
        assert_eq!(book_count(&env), 3);
    }

    #[test]
    fn unreadable_peer_log_does_not_block_other_peers() {
        let env = setup("self");
        // peer-B's log is a syntactically valid envelope carrying an event type
        // this build does not know (an older release meeting a newer peer).
        // `parse_log_bytes` reports that as an error for the whole file.
        let bad = env.shared.join("logs/peer-B.jsonl");
        fs::write(
            &bad,
            b"{\"id\":\"01HYZX0000000000000000EVTZ\",\"ts\":1714770000000,\"device\":\"peer-B\",\"v\":3,\"type\":\"future.entity.upsert\",\"payload\":{\"id\":\"future-1\"}}\n",
        )
        .unwrap();
        // A healthy peer published a normal book import.
        write_peer_log(&env.shared, "peer-A", &[ev(1000, "peer-A", import("b1"))]);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(
            report.events_applied, 1,
            "peer-A's good log must still apply when peer-B's log is unreadable",
        );
        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 1);
    }

    #[test]
    fn import_shapes_with_source_rooted_paths_do_not_reject_peer_log() {
        // Native imports set source_file_path under books/, text imports set
        // file_path itself under sources/ (commands/books/import.rs). Both
        // shapes used to fail validate_event, which rejects the entire peer
        // log — every later event from that device was lost until the next
        // snapshot. The realistic shapes must replay end to end.
        let env = setup("self");
        let EventBody::BookImport(mut native) = import("b1") else {
            unreachable!()
        };
        native.source_file_path = Some(native.file_path.clone());
        let EventBody::BookImport(mut text) = import("b2") else {
            unreachable!()
        };
        text.file_path = "sources/b2.txt".into();
        text.source_file_path = Some("sources/b2.txt".into());
        let events = [
            ev(1000, "peer-A", EventBody::BookImport(native)),
            ev(2000, "peer-A", EventBody::BookImport(text)),
            ev(
                3000,
                "peer-A",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 50,
                    cfi: Some("c50".into()),
                },
            ),
        ];
        write_peer_log(&env.shared, "peer-A", &events);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 3);

        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 2);
    }

    #[test]
    fn malformed_event_is_skipped_and_good_events_still_apply() {
        let env = setup("self");
        let events = [
            ev(1000, "peer-A", import("b1")),
            ev(
                2000,
                "peer-A",
                EventBody::BookMetadataSet {
                    book: "b1".into(),
                    field: "title".into(),
                    value: serde_json::json!(42), // wrong type — skipped
                },
            ),
        ];
        write_peer_log(&env.shared, "peer-A", &events);

        let report = env.engine.tick(&env.db).unwrap();
        // The import succeeds, the malformed metadata is skipped.
        assert_eq!(report.events_applied, 1);

        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 1);
    }

    #[test]
    fn a_failed_event_is_undone_alone_inside_its_batch() {
        // The event's own writes succeed and its watermark bump then fails:
        // the savepoint must take the event's rows back out while the event
        // before it, in the same transaction, still commits.
        let env = setup("self");
        let mut conn = env.db.conn.lock().unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER refuse_b2_watermark BEFORE UPDATE ON _replay_state
             WHEN NEW.last_event_id = '01HYZX00000000000000000BB8'
             BEGIN SELECT RAISE(ABORT, 'refused'); END;",
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        let first = ev(1000, "peer-A", import("b1"));
        let second = ev(3000, "peer-A", import("b2"));
        assert_eq!(second.id, "01HYZX00000000000000000BB8");
        assert!(apply_event_in_savepoint(&tx, &first).is_ok());
        assert!(matches!(
            apply_event_in_savepoint(&tx, &second),
            Err(EventFailure::Event(_))
        ));
        tx.commit().unwrap();
        let books: Vec<String> = conn
            .prepare("SELECT id FROM books ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(books, vec!["b1".to_string()]);
        let watermark: String = conn
            .query_row(
                "SELECT last_event_id FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(watermark, first.id);
    }

    #[test]
    fn a_backlog_longer_than_one_batch_applies_in_full() {
        let env = setup("self");
        let total = REPLAY_BATCH_EVENTS as i64 * 2 + 7;
        let mut events = vec![ev(1000, "peer-A", import("b1"))];
        for i in 1..total {
            events.push(ev(
                1000 + i,
                "peer-A",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: (i % 100) as i32,
                    cfi: Some(format!("c{i}")),
                },
            ));
        }
        write_peer_log(&env.shared, "peer-A", &events);
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, total as usize);
        let watermark: String = env
            .conn()
            .query_row(
                "SELECT last_event_id FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(watermark, events.last().unwrap().id);
        assert_eq!(env.engine.tick(&env.db).unwrap().events_applied, 0);
    }

    #[test]
    fn failed_event_does_not_advance_peer_watermark_past_it() {
        let env = setup("self");
        let events = [
            ev(1000, "peer-A", import("b1")),
            ev(
                2000,
                "peer-A",
                EventBody::BookMetadataSet {
                    book: "b1".into(),
                    field: "title".into(),
                    value: serde_json::json!(42), // rejected by merge
                },
            ),
            ev(
                3000,
                "peer-A",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 75,
                    cfi: Some("c75".into()),
                },
            ),
            ev(
                4000,
                "peer-B",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 25,
                    cfi: Some("c25".into()),
                },
            ),
        ];
        write_peer_log(&env.shared, "peer-A", &events[..3]);
        write_peer_log(&env.shared, "peer-B", &events[3..]);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(
            report.events_applied, 2,
            "peer-A import and peer-B progress apply"
        );

        let peer_a_watermark: Option<String> = env
            .conn()
            .query_row(
                "SELECT last_event_id FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(peer_a_watermark.as_deref(), Some(events[0].id.as_str()));

        let progress: i32 = env
            .conn()
            .query_row("SELECT progress FROM books WHERE id = 'b1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(progress, 25, "later peer-A event must remain deferred");
    }

    #[test]
    fn a_peer_event_with_an_earlier_ts_does_not_jump_the_watermark() {
        let env = setup("self");
        // peer-A's log in append (id) order. The third event carries an
        // earlier ts than the second, as when two commands take their
        // timestamps in one order and commit in the other.
        let mut events = [
            ev(1000, "peer-A", import("b1")),
            ev(
                3000,
                "peer-A",
                EventBody::BookMetadataSet {
                    book: "b1".into(),
                    field: "title".into(),
                    value: serde_json::json!(42), // rejected by merge
                },
            ),
            ev(
                2000,
                "peer-A",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 75,
                    cfi: Some("c75".into()),
                },
            ),
        ];
        for (n, event) in events.iter_mut().enumerate() {
            event.id = format!("01HYZX00000000000000000{:03}", n + 1);
        }
        write_peer_log(&env.shared, "peer-A", &events);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 1, "only the import applies");
        let watermark: Option<String> = env
            .conn()
            .query_row(
                "SELECT last_event_id FROM _replay_state WHERE peer_device = 'peer-A'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            watermark.as_deref(),
            Some(events[0].id.as_str()),
            "the failed event must stay ahead of the watermark so it retries"
        );
        let progress: i32 = env
            .conn()
            .query_row("SELECT progress FROM books WHERE id = 'b1'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(progress, 0, "an event after the failed one waits behind it");
    }

    #[test]
    fn interleave_keeps_each_peers_id_order_and_merges_by_ts() {
        let mut a = [
            ev(100, "peer-A", import("a1")),
            ev(400, "peer-A", import("a2")),
            ev(200, "peer-A", import("a3")),
        ];
        for (n, event) in a.iter_mut().enumerate() {
            event.id = format!("01HYZX00000000000000000A{:02}", n);
        }
        let b = [
            ev(300, "peer-B", import("b1")),
            ev(500, "peer-B", import("b2")),
        ];
        let items = |events: &[Event]| events.iter().cloned().map(LogItem::Event).collect();
        let order: Vec<i64> = interleave_peer_logs(vec![items(&a), items(&b)])
            .iter()
            .map(LogItem::ts)
            .collect();
        assert_eq!(order, vec![100, 300, 400, 200, 500]);
    }

    /// Regression for umbrella-PR review finding #3: every successful
    /// `tick()` must bump self's `_replay_state.updated_at` so the
    /// settings UI's "Last sync" reflects the most recent tick — not
    /// only the ones that happened to move a peer watermark. A no-op
    /// tick is still a successful tick from the user's perspective.
    #[test]
    fn tick_bumps_self_updated_at_even_on_noop() {
        let env = setup("self");

        // First tick — empty shared dir, nothing to apply. Self row
        // doesn't exist yet.
        let before = crate::time::now_ms();
        env.engine.tick(&env.db).unwrap();

        let row1: Option<i64> = env
            .conn()
            .query_row(
                "SELECT updated_at FROM _replay_state WHERE peer_device = 'self'",
                [],
                |r| r.get(0),
            )
            .ok();
        assert!(
            row1.is_some(),
            "first tick must upsert self into _replay_state"
        );
        assert!(row1.unwrap() >= before);

        // Sleep a few millis so the second tick's timestamp is
        // visibly newer.
        std::thread::sleep(std::time::Duration::from_millis(5));
        env.engine.tick(&env.db).unwrap();

        let row2: i64 = env
            .conn()
            .query_row(
                "SELECT updated_at FROM _replay_state WHERE peer_device = 'self'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(
            row2 > row1.unwrap(),
            "second no-op tick must still bump self.updated_at ({row2} <= {})",
            row1.unwrap()
        );
    }

    #[test]
    fn tick_refreshes_own_peer_manifest() {
        let env = setup("self");
        let before = crate::time::now_ms();
        env.engine.tick(&env.db).unwrap();

        let manifest = peers::manifest_path(&env.shared, "self");
        assert!(manifest.exists(), "tick should publish own peer manifest");
        let bytes = fs::read(&manifest).unwrap();
        let parsed: peers::Peer = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed.device_uuid, "self");
        assert_eq!(
            parsed.max_event_schema,
            crate::sync::events::EVENT_SCHEMA_VERSION,
        );
        assert!(
            parsed.last_seen >= before,
            "last_seen ({}) should be >= pre-tick ts ({before})",
            parsed.last_seen
        );
    }

    // -----------------------------------------------------------------------
    // iCloud placeholder discovery
    // -----------------------------------------------------------------------

    #[test]
    fn discover_peers_recognizes_icloud_placeholders() {
        let dir = tempfile::TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        let logs = shared.join("logs");
        fs::create_dir_all(&logs).unwrap();

        // Real file for peer-A.
        fs::write(logs.join("peer-A.jsonl"), b"").unwrap();

        // iCloud placeholders only for peer-B (evicted by iCloud daemon).
        fs::write(logs.join(".peer-B.jsonl.icloud"), b"").unwrap();
        fs::write(logs.join(".peer-B.snapshot.json.icloud"), b"").unwrap();

        let peers = discover_peers(&shared).unwrap();

        assert!(
            peers.contains_key("peer-A"),
            "real file should be discovered"
        );
        assert_eq!(
            peers["peer-A"].log_path.as_deref(),
            Some(logs.join("peer-A.jsonl").as_path())
        );

        assert!(
            peers.contains_key("peer-B"),
            "placeholder should be discovered"
        );
        assert_eq!(
            peers["peer-B"].log_path.as_deref(),
            Some(logs.join("peer-B.jsonl").as_path()),
            "placeholder should derive the real (non-.icloud) path",
        );
        assert_eq!(
            peers["peer-B"].snap_path.as_deref(),
            Some(logs.join("peer-B.snapshot.json").as_path()),
        );
    }

    #[test]
    fn discover_peers_real_file_wins_over_placeholder() {
        let dir = tempfile::TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        let logs = shared.join("logs");
        fs::create_dir_all(&logs).unwrap();

        // Both real file and placeholder exist (transient state during
        // iCloud download — daemon materializes the file then removes
        // the placeholder).
        fs::write(logs.join("peer-A.jsonl"), b"").unwrap();
        fs::write(logs.join(".peer-A.jsonl.icloud"), b"").unwrap();

        let peers = discover_peers(&shared).unwrap();
        assert_eq!(peers.len(), 1);
        assert!(peers.contains_key("peer-A"));
        // The real path should be set (both the real-file branch and
        // the placeholder branch produce the same path, but the
        // real-file branch uses direct assignment while the placeholder
        // branch uses get_or_insert, so neither clobbers the other).
        assert_eq!(
            peers["peer-A"].log_path.as_deref(),
            Some(logs.join("peer-A.jsonl").as_path()),
        );
    }

    // -----------------------------------------------------------------------
    // Stall + in-flight tracking
    // -----------------------------------------------------------------------

    #[test]
    fn stall_tracking_marks_and_clears() {
        let path = PathBuf::from("/tmp/lantern-test-stall-tracking.jsonl");
        assert!(!is_stalled(&path));
        mark_stalled(&path);
        assert!(is_stalled(&path));
        clear_stalled(&path);
        assert!(!is_stalled(&path));
    }

    #[test]
    fn in_flight_tracking_marks_and_clears() {
        let path = PathBuf::from("/tmp/lantern-test-in-flight-tracking.jsonl");
        assert!(!is_in_flight(&path));
        mark_in_flight(&path);
        assert!(is_in_flight(&path));
        clear_in_flight(&path);
        assert!(!is_in_flight(&path));
    }

    #[test]
    fn tick_skips_stalled_peer_log() {
        let env = setup("self");
        write_peer_log(&env.shared, "peer-A", &[ev(1000, "peer-A", import("b1"))]);

        // Mark peer-A's log as stalled. The path must match what
        // discover_peers returns.
        let stalled_path = env.shared.join("logs/peer-A.jsonl");
        mark_stalled(&stalled_path);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(
            report.events_applied, 0,
            "stalled peer log should be skipped",
        );
        let n_books: i64 = env
            .conn()
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n_books, 0, "no events applied → no books");

        // Clear stall — next tick picks it up.
        clear_stalled(&stalled_path);
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 1);
    }

    #[test]
    fn tick_skips_in_flight_peer_log() {
        let env = setup("self");
        write_peer_log(&env.shared, "peer-A", &[ev(1000, "peer-A", import("b1"))]);

        let in_flight_path = env.shared.join("logs/peer-A.jsonl");
        mark_in_flight(&in_flight_path);

        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(
            report.events_applied, 0,
            "in-flight peer log should be skipped",
        );

        clear_in_flight(&in_flight_path);
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 1);
    }

    #[test]
    fn successful_read_clears_in_flight() {
        let env = setup("self");
        write_peer_log(&env.shared, "peer-A", &[ev(1000, "peer-A", import("b1"))]);

        let log_path = env.shared.join("logs/peer-A.jsonl");
        // Tick reads the file successfully → on_thread_done clears in-flight.
        let report = env.engine.tick(&env.db).unwrap();
        assert_eq!(report.events_applied, 1);
        // Give the reader thread time to call on_thread_done.
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(
            !is_in_flight(&log_path),
            "in-flight should be cleared after successful read",
        );
    }

    // -----------------------------------------------------------------------
    // Cover ingestion
    // -----------------------------------------------------------------------

    fn insert_book_no_cover(conn: &Connection, id: &str) {
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, status, progress, created_at, updated_at, updated_by_device)
             VALUES (?1, 'T', 'A', 'books/x.epub', 'epub', 'unread', 0, 1, 1, 'peer-A')",
            params![id],
        )
        .unwrap();
    }

    #[test]
    fn existing_fixed_cover_paths_still_hydrate_without_rewriting_the_library() {
        for stored_path in [None, Some("covers/b1.img"), Some("covers/b1.png")] {
            let env = setup("self");
            insert_book_no_cover(&env.conn(), "b1");
            env.conn()
                .execute(
                    "UPDATE books SET cover_path = ?1 WHERE id = 'b1'",
                    [stored_path],
                )
                .unwrap();
            fs::create_dir_all(env.shared.join("covers")).unwrap();
            fs::write(
                env.shared.join(stored_path.unwrap_or("covers/b1.img")),
                b"existing cover",
            )
            .unwrap();
            assert_eq!(ingest_peer_covers(&env.shared, &env.db), 1);
            let (path, blob): (Option<String>, Vec<u8>) = env
                .conn()
                .query_row(
                    "SELECT cover_path, cover_data FROM books WHERE id = 'b1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(path.as_deref(), stored_path);
            assert_eq!(blob, b"existing cover");
        }
    }

    #[test]
    fn ingest_peer_covers_reads_file_into_blob() {
        let env = setup("self");
        insert_book_no_cover(&env.conn(), "b1");

        let covers = env.shared.join("covers");
        fs::create_dir_all(&covers).unwrap();
        let bytes = b"\x89PNG fake cover bytes";
        let relative = crate::sync::covers::relative_path("b1", bytes);
        env.conn()
            .execute(
                "UPDATE books SET cover_path = ?1 WHERE id = 'b1'",
                [&relative],
            )
            .unwrap();
        fs::write(env.shared.join(&relative), bytes).unwrap();

        let ingested = ingest_peer_covers(&env.shared, &env.db);
        assert_eq!(ingested, 1, "the one new cover file should be ingested");

        let blob: Vec<u8> = env
            .conn()
            .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(blob, b"\x89PNG fake cover bytes");
    }

    #[test]
    fn ingest_peer_covers_retains_the_blob_for_the_current_identity() {
        let env = setup("self");
        {
            let conn = env.conn();
            insert_book_no_cover(&conn, "b1");
            conn.execute(
                "UPDATE books SET cover_data = ?1 WHERE id = 'b1'",
                params![b"existing"],
            )
            .unwrap();
        }

        let covers = env.shared.join("covers");
        fs::create_dir_all(&covers).unwrap();
        let old_path = crate::sync::covers::relative_path("b1", b"existing");
        env.conn()
            .execute(
                "UPDATE books SET cover_path = ?1 WHERE id = 'b1'",
                [&old_path],
            )
            .unwrap();
        let unreferenced = crate::sync::covers::relative_path("b1", b"newer bytes");
        fs::write(env.shared.join(unreferenced), b"newer bytes").unwrap();

        let ingested = ingest_peer_covers(&env.shared, &env.db);
        assert_eq!(
            ingested, 0,
            "a book that already has a cover BLOB is left untouched"
        );

        let blob: Vec<u8> = env
            .conn()
            .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(blob, b"existing", "existing BLOB must not be overwritten");
    }

    #[test]
    fn ingest_peer_covers_defers_placeholder_only_covers() {
        let env = setup("self");
        insert_book_no_cover(&env.conn(), "b1");

        // Only an iCloud placeholder exists — the real .img isn't materialized
        // yet. Ingestion triggers a download and defers to a later tick.
        let covers = env.shared.join("covers");
        fs::create_dir_all(&covers).unwrap();
        let relative = crate::sync::covers::relative_path("b1", b"new bytes");
        env.conn()
            .execute(
                "UPDATE books SET cover_path = ?1 WHERE id = 'b1'",
                [&relative],
            )
            .unwrap();
        let file_name = Path::new(&relative).file_name().unwrap().to_str().unwrap();
        fs::write(covers.join(format!(".{file_name}.icloud")), b"placeholder").unwrap();

        let ingested = ingest_peer_covers(&env.shared, &env.db);
        assert_eq!(
            ingested, 0,
            "placeholder-only cover is deferred, not ingested"
        );

        let blob: Option<Vec<u8>> = env
            .conn()
            .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert!(
            blob.is_none(),
            "no bytes should be written from a placeholder"
        );
    }

    #[test]
    fn changed_cover_converges_in_both_arrival_orders_and_rejects_wrong_bytes() {
        for file_first in [false, true] {
            let env = setup("self");
            let old = b"old cover";
            let new = b"new cover";
            let old_path = crate::sync::covers::relative_path("b1", old);
            let new_path = crate::sync::covers::relative_path("b1", new);
            {
                let conn = env.conn();
                insert_book_no_cover(&conn, "b1");
                conn.execute(
                    "UPDATE books SET cover_path = ?1, cover_data = ?2 WHERE id = 'b1'",
                    params![old_path, old],
                )
                .unwrap();
            }
            fs::create_dir_all(env.shared.join("covers")).unwrap();
            fs::write(env.shared.join(&old_path), old).unwrap();
            if file_first {
                fs::write(env.shared.join(&new_path), new).unwrap();
                assert_eq!(ingest_peer_covers(&env.shared, &env.db), 0);
            }
            let event = ev(
                20,
                "peer-A",
                EventBody::BookMetadataSet {
                    book: "b1".into(),
                    field: "cover_path".into(),
                    value: serde_json::json!(new_path),
                },
            );
            {
                let mut conn = env.conn();
                let tx = conn.transaction().unwrap();
                merge::apply_event(&tx, &event).unwrap();
                tx.commit().unwrap();
            }
            let blob: Option<Vec<u8>> = env
                .conn()
                .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert!(blob.is_none(), "new identity invalidates the old blob");
            if !file_first {
                assert_eq!(ingest_peer_covers(&env.shared, &env.db), 0);
                fs::write(env.shared.join(&new_path), old).unwrap();
                assert_eq!(
                    ingest_peer_covers(&env.shared, &env.db),
                    0,
                    "same-sized wrong bytes fail the hash"
                );
                fs::write(env.shared.join(&new_path), new).unwrap();
            }
            assert_eq!(ingest_peer_covers(&env.shared, &env.db), 1);
            let blob: Vec<u8> = env
                .conn()
                .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(blob, new);
        }
    }

    #[test]
    fn asset_event_before_blob_stays_remote_until_hash_verified() {
        let env = setup("self");
        let bytes = b"searchable pdf";
        let payload = asset_payload("b1", "asset-1", bytes);
        write_peer_log(
            &env.shared,
            "peer-A",
            &[
                ev(1_714_770_000_000, "peer-A", import("b1")),
                ev(
                    1_714_770_000_001,
                    "peer-A",
                    EventBody::BookAssetPublish(payload.clone()),
                ),
            ],
        );

        env.engine.tick(&env.db).unwrap();
        assert_eq!(asset_state(&env, "asset-1"), ("remote_only".into(), None));

        let path = env.shared.join(&payload.relative_path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            asset_state(&env, "asset-1"),
            ("available_verified".into(), None)
        );
    }

    #[test]
    fn asset_blob_before_event_is_verified_when_metadata_arrives() {
        let env = setup("self");
        let bytes = b"searchable pdf";
        let payload = asset_payload("b1", "asset-1", bytes);
        let path = env.shared.join(&payload.relative_path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        write_peer_log(
            &env.shared,
            "peer-A",
            &[
                ev(1_714_770_000_000, "peer-A", import("b1")),
                ev(
                    1_714_770_000_001,
                    "peer-A",
                    EventBody::BookAssetPublish(payload),
                ),
            ],
        );

        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            asset_state(&env, "asset-1"),
            ("available_verified".into(), None)
        );
    }

    #[test]
    fn asset_placeholder_downloads_and_bad_hash_never_activates() {
        let env = setup("self");
        let bytes = b"expected bytes";
        let payload = asset_payload("b1", "asset-1", bytes);
        let path = env.shared.join(&payload.relative_path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let placeholder = crate::icloud::icloud_placeholder_path(&path).unwrap();
        fs::write(&placeholder, b"placeholder").unwrap();
        write_peer_log(
            &env.shared,
            "peer-A",
            &[
                ev(1_714_770_000_000, "peer-A", import("b1")),
                ev(
                    1_714_770_000_001,
                    "peer-A",
                    EventBody::BookAssetPublish(payload),
                ),
            ],
        );

        env.engine.tick(&env.db).unwrap();
        assert_eq!(asset_state(&env, "asset-1"), ("downloading".into(), None));

        fs::remove_file(placeholder).unwrap();
        fs::write(path, b"unexpected!!!!").unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            asset_state(&env, "asset-1"),
            (
                "corrupt".into(),
                Some("SYNC_BOOK_ASSET_HASH_MISMATCH".into())
            )
        );
    }

    #[test]
    fn locally_released_asset_is_not_immediately_downloaded_again() {
        let env = setup("self");
        let bytes = b"searchable pdf";
        let payload = asset_payload("b1", "asset-1", bytes);
        let path = env.shared.join(&payload.relative_path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let placeholder = crate::icloud::icloud_placeholder_path(&path).unwrap();
        fs::write(&placeholder, b"placeholder").unwrap();
        write_peer_log(
            &env.shared,
            "peer-A",
            &[
                ev(1_714_770_000_000, "peer-A", import("b1")),
                ev(
                    1_714_770_000_001,
                    "peer-A",
                    EventBody::BookAssetPublish(payload),
                ),
            ],
        );
        env.engine.tick(&env.db).unwrap();
        env.conn()
            .execute(
                "UPDATE book_asset_local_state
                 SET availability = 'remote_only', error_code = 'OCR_ASSET_LOCAL_RELEASED'
                 WHERE asset_id = 'asset-1'",
                [],
            )
            .unwrap();

        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            asset_state(&env, "asset-1"),
            (
                "remote_only".into(),
                Some("OCR_ASSET_LOCAL_RELEASED".into())
            )
        );
    }

    // -----------------------------------------------------------------------
    // Package 10: the own log never outgrows what peers can read.
    // -----------------------------------------------------------------------

    /// One device on a shared folder: its own in-memory database and engine.
    struct Device {
        db: Db,
        engine: ReplayEngine,
    }

    fn device_on(shared: &Path, root: &Path, name: &str) -> Device {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        crate::db::register_unicode_lower(&conn).unwrap();
        let conn = Arc::new(crate::db::ConnMutex::new(conn));
        let db = Db {
            read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(root.to_path_buf())),
            local_dir: Arc::new(Mutex::new(root.to_path_buf())),
        };
        Device {
            engine: engine_on(shared, name),
            db,
        }
    }

    /// A fresh engine over `name`'s log, as after an app restart.
    fn engine_on(shared: &Path, name: &str) -> ReplayEngine {
        let log_path = shared.join("logs").join(format!("{name}.jsonl"));
        let log = Arc::new(EventLog::open(&log_path, name, false).unwrap());
        ReplayEngine::new(shared.to_path_buf(), name.to_string(), log)
    }

    #[test]
    fn title_arrives_before_import() {
        let c = setup("dev-c");
        let a = setup("dev-a");
        let b = device_on(&a.shared, a._dir.path(), "dev-b");
        a.engine.own_log.append(import("b1"), 1000).unwrap();
        b.engine.tick(&b.db).unwrap();
        crate::commands::books::do_update_book(
            "b1",
            Some("Revised"),
            None,
            None,
            None,
            &b.db,
            &queued_writer("dev-b"),
        )
        .unwrap();
        assert_eq!(flush_outbox(&b.db, &b.engine.own_log).unwrap(), 1);
        let edit = b.engine.own_log.read_all().unwrap().remove(0);
        write_peer_log(&c.shared, "dev-b", std::slice::from_ref(&edit));
        c.engine.tick(&c.db).unwrap();
        assert_eq!(book_count(&c), 0);
        assert_eq!(watermarks(&c, "dev-b").1, Some(edit.id));
        write_peer_log(&c.shared, "dev-a", &a.engine.own_log.read_all().unwrap());
        c.engine.tick(&c.db).unwrap();
        c.engine.tick(&c.db).unwrap();
        assert_eq!(synced_state(&c).books["b1"].title, "Revised");
    }

    fn deferred_count(env: &Env) -> i64 {
        env.conn()
            .query_row("SELECT count(*) FROM _deferred_updates", [], |row| {
                row.get(0)
            })
            .unwrap()
    }

    fn title_edit(ts: i64) -> Event {
        ev(
            ts,
            "dev-b",
            EventBody::BookMetadataSet {
                book: "b1".into(),
                field: "title".into(),
                value: "Revised".into(),
            },
        )
    }

    #[test]
    fn snapshot_resolves_deferred_edits_after_restart_using_field_clocks() {
        let env = setup("dev-c");
        let edits = [
            title_edit(2000),
            ev(
                2100,
                "dev-b",
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress: 40,
                    cfi: Some("page-4".into()),
                },
            ),
            ev(2200, "dev-b", import("unrelated")),
        ];
        write_peer_log(&env.shared, "dev-b", &edits);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 2);
        assert_eq!(book_count(&env), 1);
        assert_eq!(watermarks(&env, "dev-b").1.as_ref(), Some(&edits[2].id));

        fs::remove_file(env.shared.join("logs/dev-b.jsonl")).unwrap();
        let snap = Snapshot::from_events(
            "dev-a",
            &[
                ev(1000, "dev-a", import("b1")),
                ev(
                    2300,
                    "dev-a",
                    EventBody::BookMetadataSet {
                        book: "b1".into(),
                        field: "title".into(),
                        value: "Newest".into(),
                    },
                ),
            ],
        )
        .unwrap();
        snap.write_atomic(&env.shared.join("logs/dev-a.snapshot.json"))
            .unwrap();
        let engine = engine_on(&env.shared, "dev-c");
        engine.tick(&env.db).unwrap();
        let state = synced_state(&env);
        assert_eq!(state.books["b1"].title, "Newest");
        assert_eq!(state.books["b1"].progress, 40);
        assert_eq!(deferred_count(&env), 0);
        assert_eq!(engine.tick(&env.db).unwrap().events_applied, 0);
    }

    #[test]
    fn tombstone_retires_deferred_edits_and_suppresses_later_ones() {
        let env = setup("dev-c");
        write_peer_log(&env.shared, "dev-b", &[title_edit(2000)]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 1);
        write_peer_log(
            &env.shared,
            "dev-a",
            &[ev(2500, "dev-a", EventBody::BookDelete { id: "b1".into() })],
        );
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 0);
        write_peer_log(&env.shared, "dev-b", &[title_edit(3000)]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 0);
        assert_eq!(book_count(&env), 0);
    }

    #[test]
    fn displacement_survives_outbox_and_replay() {
        use crate::sync::log::parse_peer_log;
        use serde_json::json;
        let sender = setup("dev-A");
        let mut receiver = setup("dev-B");
        receiver.engine = receiver.engine.with_repair();
        let large = "first line\n第二行\n".repeat(5000);
        assert!(large.len() >= 64 * 1024);
        let outcomes = [None, Some(json!("unchanged")), Some(json!({"moved":large}))];
        for (i, outcome) in outcomes.iter().enumerate() {
            let id = format!("v{i}");
            let mut body =
                json!({"type":"vocab.definition.set","payload":{"id":id,"definition":"new"}});
            if let Some(value) = outcome {
                body["payload"]["displaced_explanation"] = value.clone();
            }
            let edit: EventBody = serde_json::from_value(body.clone()).unwrap();
            push_outbox_row(&sender, 10 + i as i64, &edit);
            let queued: String = sender
                .conn()
                .query_row(
                    "SELECT body_json FROM _pending_publish WHERE ts=?1",
                    [10 + i as i64],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&queued).unwrap(),
                body
            );
        }
        let path = sender.engine.own_log.path();
        let legacy = EventLog::open(path, "dev-A", false)
            .unwrap()
            .without_repair();
        assert!(flush_outbox_mode(&sender.db, &legacy, false).is_err());
        assert!(fs::read(path).unwrap().is_empty());
        let log = EventLog::open(path, "dev-A", false).unwrap().with_repair();
        assert_eq!(flush_outbox(&sender.db, &log).unwrap(), 3);
        let bytes = fs::read(log.path()).unwrap();
        let old = parse_peer_log(&bytes, log.path(), None, 18).unwrap();
        assert_eq!(old.stopped_at, Some(19));
        assert!(old.items.is_empty());
        let new = parse_peer_log(&bytes, log.path(), None, 19).unwrap();
        assert_eq!(new.items.len(), 3);
        for (item, outcome) in new.items.iter().zip(&outcomes) {
            let LogItem::Event(event) = item else {
                panic!()
            };
            assert_eq!((event.v, event.writer_v()), (19, Some(19)));
            assert_eq!(
                serde_json::to_value(&event.body).unwrap()["payload"].get("displaced_explanation"),
                outcome.as_ref()
            );
            assert!(!event.extra.contains_key("displaced_explanation"));
        }
        fs::write(receiver.shared.join("logs/dev-A.jsonl"), bytes).unwrap();
        receiver.engine.tick(&receiver.db).unwrap();
        assert_eq!(deferred_count(&receiver), 3);
        let adds: Vec<_> = (0..3)
            .map(|i| {
                let add = json!({
                    "id": format!("v{i}"), "word": format!("word{i}"),
                    "definition": "receiver\nblob", "mastery": "new",
                    "review_count": 0, "source": "quiz"
                });
                ev(
                    1 + i,
                    "dev-C",
                    EventBody::VocabAdd(serde_json::from_value(add).unwrap()),
                )
            })
            .collect();
        write_peer_log(&receiver.shared, "dev-C", &adds);
        receiver.engine.tick(&receiver.db).unwrap();
        assert_eq!(deferred_count(&receiver), 0);
        let state = synced_state(&receiver);
        for i in 0..3 {
            let row = &state.vocab_words[&format!("v{i}")];
            assert_eq!(row.definition, "new");
            assert_eq!(
                row.context_explanation.as_deref(),
                (i == 2).then_some(large.as_str())
            );
        }
    }

    #[test]
    fn deferred_definition_reaches_a_late_vocab_word() {
        let env = setup("dev-c");
        let change = ev(
            2000,
            "dev-b",
            EventBody::VocabDefinitionSet {
                id: "v1".into(),
                definition: "new".into(),
                displaced_explanation: None,
            },
        );
        write_peer_log(&env.shared, "dev-b", &[change]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 1);
        let add = EventBody::VocabAdd(
            serde_json::from_value(serde_json::json!({
                "id": "v1", "word": "word", "definition": "old", "mastery": "new",
                "review_count": 0, "source": "quiz"
            }))
            .unwrap(),
        );
        write_peer_log(&env.shared, "dev-a", &[ev(1000, "dev-a", add)]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(synced_state(&env).vocab_words["v1"].definition, "new");
        assert_eq!(deferred_count(&env), 0);
    }

    #[test]
    fn deferred_edits_expire_from_local_receipt_even_on_an_idle_tick() {
        let env = setup("dev-c");
        write_peer_log(&env.shared, "dev-b", &[title_edit(2000)]);
        env.engine.tick(&env.db).unwrap();
        // An old peer timestamp does not shorten the local delivery window.
        assert_eq!(deferred_count(&env), 1);
        env.conn()
            .execute(
                "UPDATE _deferred_updates SET queued_at = ?1",
                [crate::time::now_ms() - DEFERRED_RETENTION_MS - 1],
            )
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 0);
        write_peer_log(&env.shared, "dev-a", &[ev(1000, "dev-a", import("b1"))]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(synced_state(&env).books["b1"].title, "Book b1");
    }

    #[test]
    fn deferred_progress_keeps_the_newest_clock_per_device_and_field() {
        let env = setup("dev-c");
        let progress = |ts, peer, progress| {
            ev(
                ts,
                peer,
                EventBody::BookProgressSet {
                    book: "b1".into(),
                    progress,
                    cfi: None,
                },
            )
        };
        let mut late = progress(2400, "dev-b", 10);
        late.ts = 1800;
        write_peer_log(
            &env.shared,
            "dev-b",
            &[
                title_edit(1900),
                progress(2000, "dev-b", 20),
                progress(2200, "dev-b", 60),
                late,
            ],
        );
        write_peer_log(&env.shared, "dev-d", &[progress(2100, "dev-d", 30)]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 3);
        write_peer_log(&env.shared, "dev-a", &[ev(1000, "dev-a", import("b1"))]);
        env.engine.tick(&env.db).unwrap();
        let state = synced_state(&env);
        assert_eq!(state.books["b1"].title, "Revised");
        assert_eq!(state.books["b1"].progress, 60);
        assert_eq!(deferred_count(&env), 0);
    }

    #[test]
    fn idle_tick_does_not_scan_or_write_waiting_edits() {
        use rusqlite::StatementStatus;
        let env = setup("dev-c");
        let edits: Vec<_> = (0..100)
            .map(|i| {
                ev(
                    2000 + i,
                    "dev-b",
                    EventBody::BookStatusSet {
                        book: format!("b{i}"),
                        status: "reading".into(),
                    },
                )
            })
            .collect();
        write_peer_log(&env.shared, "dev-b", &edits);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 100);
        {
            let conn = env.conn();
            conn.set_prepared_statement_cache_capacity(128);
            conn.execute_batch(
                "CREATE TEMP TRIGGER no_queue_update BEFORE UPDATE ON _deferred_updates
                 BEGIN SELECT RAISE(ABORT, 'unexpected queue update'); END;
                 CREATE TEMP TRIGGER no_queue_delete BEFORE DELETE ON _deferred_updates
                 BEGIN SELECT RAISE(ABORT, 'unexpected queue delete'); END;",
            )
            .unwrap();
            for query in [DEFERRED_EXPIRED, DEFERRED_READY] {
                let stmt = conn.prepare_cached(query).unwrap();
                stmt.reset_status(StatementStatus::Run);
                stmt.reset_status(StatementStatus::FullscanStep);
            }
        }
        assert_eq!(env.engine.tick(&env.db).unwrap().events_applied, 0);
        let conn = env.conn();
        for query in [DEFERRED_EXPIRED, DEFERRED_READY] {
            let stmt = conn.prepare_cached(query).unwrap();
            assert_eq!(stmt.get_status(StatementStatus::Run), 1);
            assert_eq!(stmt.get_status(StatementStatus::FullscanStep), 0);
        }
    }

    #[test]
    fn a_failed_queue_write_does_not_acknowledge_the_edit() {
        let env = setup("dev-c");
        env.conn()
            .execute_batch(
                "CREATE TEMP TRIGGER refuse_deferred BEFORE INSERT ON _deferred_updates
             BEGIN SELECT RAISE(ABORT, 'queue write failed'); END;",
            )
            .unwrap();
        write_peer_log(
            &env.shared,
            "dev-b",
            &[ev(1000, "dev-b", import("b2")), title_edit(2000)],
        );
        env.engine.tick(&env.db).unwrap();
        assert_eq!(
            watermarks(&env, "dev-b").1,
            Some(ev(1000, "dev-b", import("b2")).id)
        );
        assert_eq!(deferred_count(&env), 0);
        env.conn()
            .execute_batch("DROP TRIGGER refuse_deferred")
            .unwrap();
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 1);
        assert_eq!(watermarks(&env, "dev-b").1, Some(title_edit(2000).id));
    }

    #[test]
    fn upgrade_recovers_a_previously_acknowledged_edit_from_the_log() {
        let env = setup("dev-c");
        let edit = title_edit(2000);
        write_peer_log(&env.shared, "dev-b", std::slice::from_ref(&edit));
        {
            let conn = env.conn();
            conn.execute_batch(
                "DROP TABLE _deferred_updates; UPDATE schema_version SET version = 98;",
            )
            .unwrap();
            conn.execute("INSERT INTO _replay_state (peer_device,last_event_id,updated_at) VALUES ('dev-b',?1,0)", [&edit.id]).unwrap();
            Db::run_migrations_on(&conn).unwrap();
        }
        env.engine.tick(&env.db).unwrap();
        assert_eq!(deferred_count(&env), 1);
        write_peer_log(&env.shared, "dev-a", &[ev(1000, "dev-a", import("b1"))]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(synced_state(&env).books["b1"].title, "Revised");
        assert_eq!(deferred_count(&env), 0);
    }

    /// Event `i` of a bulk run: 200 books, then a highlight on every tenth
    /// event and reading progress on the rest. `pad` lengthens the CFI so a
    /// run can be made as many bytes as a test needs.
    fn bulk_body(i: usize, pad: usize) -> EventBody {
        let book = format!("b{}", i % 200);
        if i < 200 {
            import(&book)
        } else if i.is_multiple_of(10) {
            EventBody::HighlightAdd(HighlightPayload {
                id: format!("h{i}"),
                book_id: book,
                cfi_range: format!("epubcfi(/6/{i})"),
                color: "yellow".into(),
                text_content: Some(format!("passage {i}")),
            })
        } else {
            EventBody::BookProgressSet {
                book,
                progress: (i % 100) as i32,
                cfi: Some(format!("epubcfi(/6/{i}{})", "!".repeat(pad))),
            }
        }
    }

    /// What a local write does: change the row and queue its event, in one
    /// transaction. `queue = false` changes only the row (the event is written
    /// to the log some other way by the test).
    fn record_local(dev: &Device, bodies: &[(i64, EventBody)], queue: bool) {
        let conn = dev.db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        for (ts, body) in bodies {
            let event = Event {
                id: ulid::Ulid::new().to_string(),
                ts: *ts,
                device: dev.engine.self_device.clone(),
                v: EVENT_SCHEMA_VERSION,
                body: body.clone(),
                extra: Map::new(),
            };
            merge::apply_event(&tx, &event).unwrap();
            if queue {
                tx.execute(
                    "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, 0)",
                    params![
                        uuid::Uuid::new_v4().to_string(),
                        ts,
                        serde_json::to_string(body).unwrap()
                    ],
                )
                .unwrap();
            }
        }
        tx.commit().unwrap();
    }

    fn record_bulk(dev: &Device, range: std::ops::Range<usize>, pad: usize, queue: bool) {
        let bodies: Vec<(i64, EventBody)> = range
            .map(|i| (1_000_000 + i as i64, bulk_body(i, pad)))
            .collect();
        for chunk in bodies.chunks(10_000) {
            record_local(dev, chunk, queue);
        }
    }

    #[test]
    fn outbox_retry_after_short_write_delivers_both_events_without_reopening() {
        let a = setup("dev-a");
        let b = device_on(&a.shared, a._dir.path(), "dev-b");
        let log = &a.engine.own_log;
        push_outbox_row(&a, 1000, &import("first"));
        log::FAIL_AFTER_BYTES.set(Some(20));
        assert!(matches!(flush_outbox(&a.db, log), Err(AppError::Io(e))
            if e.kind() == std::io::ErrorKind::StorageFull));
        assert_eq!(fs::metadata(log.path()).unwrap().len(), 20);
        assert_eq!(outbox_len(&a.db), 1);
        push_outbox_row(&a, 2000, &import("second"));
        assert_eq!(flush_outbox(&a.db, log).unwrap(), 2);
        assert_eq!(outbox_len(&a.db), 0);
        b.engine.tick(&b.db).unwrap();
        let state = snapshot::dump_state(&b.db.reader()).unwrap();
        assert_eq!(
            state.books.keys().cloned().collect::<Vec<_>>(),
            ["first", "second"]
        );
    }

    fn queued_writer(device: &str) -> crate::sync::writer::SyncWriter {
        let writer = crate::sync::writer::SyncWriter::new(device.into());
        writer.set_should_queue(true);
        writer
    }

    // Give an offline device a later commit time without sleeping or changing the system clock.
    fn set_clock_floor(db: &Db, ts: i64) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO _sync_clock (id, last_ts) VALUES (1, ?1)",
                [ts],
            )
            .unwrap();
    }

    fn apply_repair_event(env: &Env, mut event: Event) {
        event.v = crate::sync::compat::ReaderVersions::for_sync_repair(true).event;
        let conn = env.db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        crate::sync::merge::apply_event_mode(&tx, &event, true).unwrap();
        tx.commit().unwrap();
    }

    fn note_event(id: &str, book_id: Option<&str>, content: &str) -> EventBody {
        EventBody::NoteUpsert(NotePayload {
            id: id.into(),
            book_id: book_id.map(str::to_string),
            anchor_kind: "selection".into(),
            normalized_word: None,
            scope: if book_id.is_some() {
                "book"
            } else {
                "detached"
            }
            .into(),
            location: book_id.map(|_| "cfi".into()),
            selected_text: Some("quote".into()),
            content: content.into(),
            content_format: "plain_text".into(),
            created_at: 1,
        })
    }

    fn preserve_event(id: &str, book: &str, content: &str, ts: i64, device: &str) -> EventBody {
        let EventBody::NoteUpsert(note) = note_event(id, None, content) else {
            unreachable!()
        };
        EventBody::NotePreserve(NotePreservePayload {
            retained_from: book.into(),
            value: PreservedValue::Note(note),
            updated_at: ts,
            updated_by_device: device.into(),
            legacy_proof: false,
        })
    }

    fn policy_event(book: &str, policy: NotePolicy, ts: i64, device: &str) -> Event {
        ev(
            ts,
            device,
            EventBody::BookDeletePolicy {
                id: book.into(),
                note_policy: policy,
            },
        )
    }

    #[test]
    fn clock_rollback_after_compaction_delivers_new_note() {
        let b = setup("dev-b");
        let a = device_on(&b.shared, b._dir.path(), "dev-a");
        let fast = crate::time::now_ms() + 300_000;
        let mut first = ev(fast, "dev-a", import("b1"));
        first.id = ulid::Ulid::from_parts(fast as u64, 0).to_string();
        write_peer_log(&b.shared, "dev-a", std::slice::from_ref(&first));
        a.engine.tick(&a.db).unwrap();
        set_clock_floor(&a.db, fast);
        snapshot::compact_own_log(&b.shared, &a.engine.own_log, &a.db).unwrap();
        assert_eq!(fs::metadata(a.engine.own_log.path()).unwrap().len(), 0);
        b.engine.tick(&b.db).unwrap();
        assert_eq!(watermarks(&b, "dev-a").1, Some(first.id.clone()));
        assert_eq!(book_count(&b), 1);

        drop(a.engine);
        let restarted = engine_on(&b.shared, "dev-a");
        let note = crate::commands::notes::save_note_inner(
            None,
            Some("b1".into()),
            "selection",
            None,
            "book",
            Some("cfi".into()),
            Some("quote".into()),
            "after restart",
            &a.db,
            &queued_writer("dev-a"),
        )
        .unwrap();
        assert!(note.updated_at > fast);
        assert_eq!(flush_outbox(&a.db, &restarted.own_log).unwrap(), 1);
        let event = restarted.own_log.read_all().unwrap().remove(0);
        crate::sync::validation::validate_event(&event, "dev-a").unwrap();
        b.engine.tick(&b.db).unwrap();
        assert!(
            synced_state(&b).notes.contains_key(&note.id),
            "valid note {} after snapshot {} was skipped",
            event.id,
            first.id
        );
    }

    #[test]
    fn reopened_writer_uses_the_higher_of_snapshot_and_surviving_log_ids() {
        let a = setup("dev-a");
        let fast = crate::time::now_ms() + 300_000;
        let mut first = ev(fast, "dev-a", import("b1"));
        first.id = ulid::Ulid::from_parts(fast as u64, 1).to_string();
        write_peer_log(&a.shared, "dev-a", std::slice::from_ref(&first));
        snapshot::compact_own_log(&a.shared, &a.engine.own_log, &a.db).unwrap();
        assert_eq!(fs::metadata(a.engine.own_log.path()).unwrap().len(), 0);
        drop(a.engine);

        for tail in [None, Some(0), Some(2)] {
            let mut bound = first.id.clone();
            if let Some(n) = tail {
                let mut event = ev(fast, "dev-a", import("tail"));
                event.id = ulid::Ulid::from_parts(fast as u64, n).to_string();
                bound = bound.max(event.id.clone());
                write_peer_log(&a.shared, "dev-a", &[event]);
            }
            let restarted = engine_on(&a.shared, "dev-a");
            let event = restarted.own_log.append(import("new"), fast + 1).unwrap();
            assert!(event.id > bound);
        }

        // A second compaction of an older tail must not lower the durable floor.
        let mut older = ev(fast, "dev-a", import("old"));
        older.id = ulid::Ulid::from_parts(fast as u64, 0).to_string();
        write_peer_log(&a.shared, "dev-a", &[older]);
        let log = engine_on(&a.shared, "dev-a").own_log;
        snapshot::compact_own_log(&a.shared, &log, &a.db).unwrap();
        let restarted = engine_on(&a.shared, "dev-a");
        assert!(
            restarted
                .own_log
                .append(import("new"), fast + 1)
                .unwrap()
                .id
                > first.id
        );
    }

    #[test]
    fn outbox_waits_for_an_unreadable_own_snapshot_then_retries() {
        let a = setup("dev-a");
        let path = a.shared.join("logs/dev-a.snapshot.json");
        fs::write(&path, b"{").unwrap();
        push_outbox_row(&a, 1000, &import("new"));
        drop(a.engine);
        let restarted = engine_on(&a.shared, "dev-a");
        let log = &restarted.own_log;
        let fast = crate::time::now_ms() + 300_000;
        let mut snap = Snapshot::from_events("dev-a", &[]).unwrap();
        snap.id = ulid::Ulid::from_parts(fast as u64, 0).to_string();
        snap.truncated_before = None;
        assert!(flush_outbox(&a.db, log).is_err());
        assert_eq!(outbox_len(&a.db), 1);
        snap.write_atomic(&path).unwrap();
        assert_eq!(flush_outbox(&a.db, log).unwrap(), 1);
        assert!(log.read_all().unwrap()[0].id > snap.id);
    }

    fn outbox_len(db: &Db) -> i64 {
        db.conn
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
            .unwrap()
    }

    fn line_count(path: &Path) -> usize {
        fs::read(path)
            .unwrap()
            .iter()
            .filter(|b| **b == b'\n')
            .count()
    }

    /// The synced tables these runs touch, row by row.
    fn exported(db: &Db) -> Vec<String> {
        let conn = db.conn.lock().unwrap();
        let mut out = Vec::new();
        for table in ["books", "highlights"] {
            let mut stmt = conn
                .prepare(&format!("SELECT * FROM {table} ORDER BY 1"))
                .unwrap();
            let cols = stmt.column_count();
            let rows = stmt
                .query_map([], |r| {
                    let mut line = format!("{table}|");
                    for i in 0..cols {
                        let v: rusqlite::types::Value = r.get(i)?;
                        line.push_str(&format!("{v:?}|"));
                    }
                    Ok(line)
                })
                .unwrap();
            out.extend(rows.map(|r| r.unwrap()));
        }
        out
    }

    #[test]
    fn audit_b02_preserve_keeps_newer_offline_note() {
        use crate::commands::{books::do_delete_book_with_note_policy, notes::save_note_inner};

        let mut a = setup("dev-a");
        a.engine = a
            .engine
            .reading_at(crate::sync::compat::ReaderVersions::for_sync_repair(true));
        let mut b = device_on(&a.shared, a._dir.path(), "dev-b");
        b.engine = b
            .engine
            .reading_at(crate::sync::compat::ReaderVersions::for_sync_repair(true));
        a.engine.repair = true;
        b.engine.repair = true;
        let wa = queued_writer("dev-a").with_repair();
        let wb = queued_writer("dev-b").with_repair();
        a.engine.own_log.append(import("b1"), 1000).unwrap();
        a.engine.tick(&a.db).unwrap();

        let save = |db: &Db, writer: &crate::sync::writer::SyncWriter, text: &str| {
            save_note_inner(
                Some("n1".into()),
                Some("b1".into()),
                "selection",
                None,
                "book",
                Some("cfi".into()),
                Some("quote".into()),
                text,
                db,
                writer,
            )
            .unwrap()
        };
        save(&a.db, &wa, "old\nline");
        assert_eq!(flush_outbox(&a.db, &a.engine.own_log).unwrap(), 1);
        b.engine.tick(&b.db).unwrap();

        let original =
            a.db.reader()
                .query_row(
                    "SELECT updated_at, updated_by_device FROM notes WHERE id='n1'",
                    [],
                    |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
                )
                .unwrap();
        do_delete_book_with_note_policy("b1", true, &a.db, &wa).unwrap();
        assert_eq!(flush_outbox(&a.db, &a.engine.own_log).unwrap(), 2);
        let deletion_events: Vec<Event> = fs::read(a.engine.own_log.path())
            .unwrap()
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        let policy_index = deletion_events
            .iter()
            .position(|event| matches!(event.body, EventBody::BookDeletePolicy { .. }))
            .unwrap();
        let preserve_index = deletion_events
            .iter()
            .position(|event| matches!(event.body, EventBody::NotePreserve(_)))
            .unwrap();
        assert!(
            policy_index < preserve_index,
            "policy must precede preserved rows"
        );

        set_clock_floor(&b.db, original.0);
        let edited = save(&b.db, &wb, "latest");
        assert!(edited.updated_at > original.0);
        assert_eq!(flush_outbox(&b.db, &b.engine.own_log).unwrap(), 1);
        a.engine.tick(&a.db).unwrap();
        let final_report_b = b.engine.tick(&b.db).unwrap();
        assert!(final_report_b.events_applied >= 2);

        for (name, db) in [("a", &a.db), ("b", &b.db)] {
            let row: (String, i64, String, Option<String>) = db.reader().query_row(
                "SELECT content, updated_at, updated_by_device, retained_from FROM notes WHERE id='n1'",
                [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            ).unwrap();
            assert_eq!(row.0, "latest", "device {name} row={row:?}");
            assert_eq!(row.1, edited.updated_at);
            assert_eq!(row.2, "dev-b");
            assert_eq!(row.3.as_deref(), Some("b1"));
            assert_eq!(
                db.reader()
                    .query_row("SELECT COUNT(*) FROM books", [], |r| r.get::<_, i64>(0))
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn audit_b08_definition_and_review_converge_after_snapshots() {
        use crate::commands::vocab::{
            add_vocab_word_inner, record_vocab_review_inner, set_definition, VocabReviewRating,
        };

        let mut a = setup("dev-a");
        a.engine = a.engine.with_repair();
        let log = Arc::new(
            EventLog::open(a.engine.own_log.path(), "dev-a", false)
                .unwrap()
                .with_repair(),
        );
        a.engine.own_log = log;
        let mut b = device_on(&a.shared, a._dir.path(), "dev-b");
        b.engine = b.engine.with_repair();
        let log = Arc::new(
            EventLog::open(b.engine.own_log.path(), "dev-b", false)
                .unwrap()
                .with_repair(),
        );
        b.engine.own_log = log;
        let wa = queued_writer("dev-a").with_repair();
        let wb = queued_writer("dev-b").with_repair();
        let word = add_vocab_word_inner(
            None,
            "word",
            "old",
            None,
            None,
            None,
            None,
            Some("quiz".into()),
            None,
            &a.db,
            &wa,
        )
        .unwrap();
        flush_outbox_mode(&a.db, &a.engine.own_log, true).unwrap();
        b.engine.tick(&b.db).unwrap();
        assert!(set_definition(&a.db, &wa, &word.id, "revised").unwrap());
        let changed = synced_state(&a).vocab_words[&word.id].updated_at;
        set_clock_floor(&b.db, changed);
        let review =
            record_vocab_review_inner(&word.id, VocabReviewRating::Good, &b.db, &wb).unwrap();
        assert!(review.updated_at > changed);
        a.engine.tick(&a.db).unwrap();
        b.engine.tick(&b.db).unwrap();
        a.engine.tick(&a.db).unwrap();

        for db in [&a.db, &b.db] {
            let state = Snapshot::repair_dump(&db.reader(), "audit").state;
            assert_eq!(state.vocab_words[&word.id].definition, "revised");
            assert_eq!(state.vocab_words[&word.id].review_count, 1);
        }

        // Each sentinel is visible only through its peer's snapshot.
        for (engine, db, sentinel) in [
            (&a.engine, &a.db, "sentinel-a"),
            (&b.engine, &b.db, "sentinel-b"),
        ] {
            let mut event = ev(review.updated_at + 1, &engine.self_device, import(sentinel));
            event.v = crate::sync::compat::ReaderVersions::for_sync_repair(true).event;
            {
                let conn = db.conn.lock().unwrap();
                let tx = conn.unchecked_transaction().unwrap();
                crate::sync::merge::apply_event_mode(&tx, &event, true).unwrap();
                tx.commit().unwrap();
            }
            let snapshot = Snapshot::repair_dump(&db.reader(), &engine.self_device);
            let path = a
                .shared
                .join("logs")
                .join(format!("{}.snapshot.json", engine.self_device));
            fs::write(path, serde_json::to_vec(&snapshot).unwrap()).unwrap();
        }
        a.engine.tick(&a.db).unwrap();
        b.engine.tick(&b.db).unwrap();
        let rows = [&a.db, &b.db].map(|db| {
            let state = Snapshot::repair_dump(&db.reader(), "audit").state;
            assert!(state.books.contains_key("sentinel-a"));
            assert!(state.books.contains_key("sentinel-b"));
            let row = &state.vocab_words[&word.id];
            assert_eq!(row.definition, "revised");
            let clocks = row.field_clocks.as_ref().unwrap();
            assert_eq!(clocks.len(), crate::sync::merge::vocab_fields::GROUPS.len());
            for group in crate::sync::merge::vocab_fields::GROUPS {
                assert!(clocks.contains_key(group), "missing {group} clock");
            }
            assert_eq!(
                (
                    row.review_count,
                    row.updated_at,
                    row.updated_by_device.as_str()
                ),
                (1, review.updated_at, "dev-b")
            );
            assert_eq!(state.vocab_review_log.len(), 1);
            let history = state.vocab_review_log.values().next().unwrap();
            assert_eq!(history.vocab_word_id, word.id);
            assert_eq!(history.reviewed_at, review.updated_at);
            assert_eq!(history.updated_by_device, "dev-b");
            (row.clone(), state.vocab_review_log)
        });
        assert_eq!(rows[0], rows[1]);
    }

    #[test]
    fn legacy_snapshot_skips_out_of_range_unknown_vocab_json() {
        let env = setup("dev-a");
        let path = env._dir.path().join("v14.json");
        let peer = env._dir.path().join("peer.json");
        let mut snapshot = Snapshot::repair_dump(&env.db.reader(), "dev-a");
        let mut wire = serde_json::to_value(&snapshot).unwrap();
        wire["v"] = serde_json::json!(14);
        wire["state"]["vocab_words"] = serde_json::json!({
            "v1": {
                "word":"x", "definition":"y", "context_sentence":null, "cfi":null,
                "mastery":"learning", "review_count":0, "next_review_at":null,
                "review_interval_days":0, "last_reviewed_at":null,
                "last_review_rating":null, "fsrs_stability":null,
                "fsrs_difficulty":null, "fsrs_version":1, "list_status":"confirmed",
                "card_snapshot":null, "source":"import", "source_label":null,
                "confirmed_at":1, "created_at":1, "updated_at":1,
                "updated_by_device":"dev-a", "future":0
            }
        });
        let encoded = serde_json::to_string(&wire)
            .unwrap()
            .replace(r#""future":0"#, r#""field_clocks":1e400"#);
        fs::write(&path, encoded).unwrap();
        snapshot = Snapshot::read_from(&path).unwrap();
        snapshot.write_import_atomic(&peer, "dev-b").unwrap();
        assert!(!fs::read_to_string(&peer).unwrap().contains("field_clocks"));
        let conn = env.db.conn.lock().unwrap();
        let tx = conn.unchecked_transaction().unwrap();
        assert!(snapshot.begin_apply_mode(&tx, "dev-a", true, false).is_ok());
        assert!(snapshot.begin_apply_mode(&tx, "dev-a", true, true).is_err());
        snapshot.v = 15;
        assert!(snapshot.begin_apply_mode(&tx, "dev-a", true, true).is_err());
        let applied = Snapshot::read_from(&peer).unwrap().apply_peer(&tx, "dev-a");
        if crate::sync::SYNC_REPAIR_ENABLED {
            // Repair refuses a word whose clock is broken, relayed or not.
            assert!(applied.is_err());
            return;
        }
        applied.unwrap();
        assert_eq!(
            tx.query_row(
                "SELECT definition FROM vocab_words WHERE id='v1'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "y"
        );
    }

    fn parked_notes(env: &Env) -> Vec<(String, bool)> {
        let conn = env.conn();
        let mut stmt = conn
            .prepare("SELECT note, ready FROM _parked_notes ORDER BY note")
            .unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn note_content(env: &Env, id: &str) -> Option<String> {
        use rusqlite::OptionalExtension as _;
        env.conn()
            .query_row("SELECT content FROM notes WHERE id=?1", [id], |r| r.get(0))
            .optional()
            .unwrap()
    }

    /// Snapshot rows whose origin policy is unknown park too, as their edits:
    /// their clock device is often `"migration"` (old notes, pre-065
    /// bookmarks), which no event envelope accepts. The real tick retries
    /// them once the policy lands.
    #[test]
    fn snapshot_rows_with_migration_clocks_park_and_land_on_tick() {
        use crate::sync::snapshot::{BookmarkRow, NoteRow};
        for (choice, kept) in [(NotePolicy::Keep, true), (NotePolicy::Drop, false)] {
            let mut env = setup("dev-c");
            env.engine = env.engine.with_repair();
            let mut log = vec![
                ev(10, "dev-a", import("b1")),
                ev(20, "dev-a", EventBody::BookDelete { id: "b1".into() }),
            ];
            write_peer_log(&env.shared, "dev-a", &log);
            // The delete lands first, its policy unknown (a legacy tombstone).
            env.engine.tick(&env.db).unwrap();
            let note = |scope: &str, retained: bool, content: &str| NoteRow {
                book_id: (!retained).then(|| "b1".into()),
                anchor_kind: if retained { "selection" } else { "position" }.into(),
                normalized_word: None,
                scope: scope.into(),
                location: (!retained).then(|| "loc".into()),
                selected_text: retained.then(|| "quote".into()),
                content: content.into(),
                content_format: "plain_text".into(),
                created_at: 1,
                updated_at: 5,
                updated_by_device: "migration".into(),
                retained_from: retained.then(|| "b1".into()),
                legacy_proof: false,
            };
            let mut snap = Snapshot::from_events("dev-b", &[]).unwrap();
            snap.v = 15;
            snap.id = "01HYZX00000000000000000100".into();
            snap.state
                .notes
                .insert("n1".into(), note("detached", true, "kept text"));
            snap.state
                .notes
                .insert("n2".into(), note("book", false, "scoped text"));
            snap.state.bookmarks.insert(
                "bm1".into(),
                BookmarkRow {
                    book_id: "b1".into(),
                    cfi: "loc".into(),
                    label: Some("mark".into()),
                    created_at: 2,
                    updated_at: 3,
                },
            );
            // As a repair build writes it: `write_atomic` here stamps the
            // version of this (switch-off) build.
            fs::write(
                env.shared.join("logs/dev-b.snapshot.json"),
                serde_json::to_vec(&snap).unwrap(),
            )
            .unwrap();
            write_peer_log(&env.shared, "dev-b", &[]);
            env.engine.tick(&env.db).unwrap();
            assert_eq!(
                parked_notes(&env),
                [
                    ("bm1".to_string(), false),
                    ("n1".to_string(), false),
                    ("n2".to_string(), false)
                ]
            );
            assert_eq!(watermarks(&env, "dev-b").0.as_ref(), Some(&snap.id));
            // A second tick reads nothing new and parks nothing twice.
            env.engine.tick(&env.db).unwrap();
            assert_eq!(parked_notes(&env).len(), 3);

            log.push(Event {
                v: 19,
                ..policy_event("b1", choice, 30, "dev-a")
            });
            write_peer_log(&env.shared, "dev-a", &log);
            env.engine.tick(&env.db).unwrap();
            assert_eq!(parked_notes(&env), [], "every row landed or retired");
            assert_eq!(
                note_content(&env, "n1").as_deref(),
                kept.then_some("kept text")
            );
            assert_eq!(
                note_content(&env, "n2").as_deref(),
                kept.then_some("scoped text")
            );
            assert_eq!(note_content(&env, "bm1").as_deref(), kept.then_some("mark"));
        }
    }

    /// A kept note whose origin policy is unknown no longer blocks its peer:
    /// it waits in `_parked_notes` across a restart and lands, or is dropped,
    /// once the policy arrives.
    #[test]
    fn unknown_note_policy_parks_the_edit_and_lets_the_peer_continue() {
        for (choice, kept) in [(NotePolicy::Keep, true), (NotePolicy::Drop, false)] {
            let mut env = setup("dev-c");
            env.engine = env.engine.with_repair();
            let v19 = |e: Event| Event { v: 19, ..e };
            let mut log = vec![
                ev(10, "dev-a", import("b1")),
                ev(20, "dev-a", EventBody::BookDelete { id: "b1".into() }),
                v19(ev(
                    30,
                    "dev-b",
                    preserve_event("n1", "b1", "kept offline", 25, "dev-b"),
                )),
                ev(40, "dev-b", import("later")),
            ];
            write_peer_log(&env.shared, "dev-a", &log[..2]);
            write_peer_log(&env.shared, "dev-b", &log[2..]);
            env.engine.tick(&env.db).unwrap();
            assert_eq!(watermarks(&env, "dev-b").1.as_ref(), Some(&log[3].id));
            assert_eq!(book_count(&env), 1, "the later import is not blocked");
            assert_eq!(note_content(&env, "n1"), None);
            assert_eq!(parked_notes(&env), [("n1".to_string(), false)]);

            // Nothing wakes it on an idle tick or after a restart.
            env.engine = engine_on(&env.shared, "dev-c").with_repair();
            assert_eq!(env.engine.tick(&env.db).unwrap().events_applied, 0);
            assert_eq!(parked_notes(&env).len(), 1);

            log.push(v19(policy_event("b1", choice, 50, "dev-a")));
            write_peer_log(
                &env.shared,
                "dev-a",
                &[log[0].clone(), log[1].clone(), log[4].clone()],
            );
            env.engine.tick(&env.db).unwrap();
            assert_eq!(parked_notes(&env), []);
            assert_eq!(
                note_content(&env, "n1").as_deref(),
                kept.then_some("kept offline")
            );
        }
    }

    /// An old build that kept the notes left a detach pair in its log: the
    /// detached upsert and the delete at one timestamp. That proves the note
    /// ID, so the parked edit lands in the same tick. Without the note's
    /// earlier in-book upsert the pair proves nothing and the edit waits.
    #[test]
    fn legacy_detach_pair_proves_a_kept_note_and_lands_its_parked_edit() {
        for with_home in [true, false] {
            let mut env = setup("dev-c");
            env.engine = env.engine.with_repair();
            let mut a = vec![ev(10, "dev-a", import("b1"))];
            if with_home {
                a.push(ev(12, "dev-a", note_event("n1", Some("b1"), "first")));
            }
            a.push(ev(20, "dev-a", note_event("n1", None, "first")));
            // Same instant, so it needs its own (later) event id.
            a.push(Event {
                id: "01HYZX00000000000000000015".into(),
                ..ev(20, "dev-a", EventBody::BookDelete { id: "b1".into() })
            });
            let b = [Event {
                v: 19,
                ..ev(
                    30,
                    "dev-b",
                    preserve_event("n1", "b1", "kept offline", 25, "dev-b"),
                )
            }];
            write_peer_log(&env.shared, "dev-a", &a);
            write_peer_log(&env.shared, "dev-b", &b);
            env.engine.tick(&env.db).unwrap();
            if with_home {
                assert_eq!(parked_notes(&env), []);
                assert_eq!(note_content(&env, "n1").as_deref(), Some("kept offline"));
                let proof: (Option<String>, bool) = env
                    .conn()
                    .query_row(
                        "SELECT retained_from, legacy_proof FROM notes WHERE id='n1'",
                        [],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(proof, (Some("b1".into()), true));
            } else {
                assert_eq!(parked_notes(&env), [("n1".to_string(), false)]);
                assert_eq!(note_content(&env, "n1").as_deref(), Some("first"));
            }
        }
    }

    /// A legacy bookmark (a position note since 065) parks like a note, and
    /// a book delete that lands after the edit wakes it.
    #[test]
    fn legacy_bookmark_parks_and_wakes_when_the_policy_follows() {
        let mut env = setup("dev-c");
        env.engine = env.engine.with_repair();
        let bookmark = EventBody::BookmarkAdd(BookmarkPayload {
            id: "bm1".into(),
            book_id: "b1".into(),
            cfi: "cfi".into(),
            label: Some("mark".into()),
        });
        let a = [
            ev(10, "dev-a", import("b1")),
            ev(20, "dev-a", EventBody::BookDelete { id: "b1".into() }),
            Event {
                v: 19,
                ..policy_event("b1", NotePolicy::Keep, 50, "dev-a")
            },
        ];
        let b = [ev(30, "dev-b", bookmark), ev(40, "dev-b", import("later"))];
        write_peer_log(&env.shared, "dev-a", &a[..2]);
        write_peer_log(&env.shared, "dev-b", &b);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(watermarks(&env, "dev-b").1.as_ref(), Some(&b[1].id));
        assert_eq!(book_count(&env), 1);
        assert_eq!(parked_notes(&env), [("bm1".to_string(), false)]);
        write_peer_log(&env.shared, "dev-a", &a);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(parked_notes(&env), []);
        assert_eq!(note_content(&env, "bm1").as_deref(), Some("mark"));
    }

    /// An edit parked before its origin has any tombstone wakes on the delete.
    #[test]
    fn edit_parked_before_the_book_delete_wakes_on_it() {
        let mut env = setup("dev-c");
        env.engine = env.engine.with_repair();
        let pres = Event {
            v: 19,
            ..ev(30, "dev-b", preserve_event("n1", "b1", "kept", 25, "dev-b"))
        };
        write_peer_log(&env.shared, "dev-b", std::slice::from_ref(&pres));
        env.engine.tick(&env.db).unwrap();
        assert_eq!(parked_notes(&env), [("n1".to_string(), false)]);
        let a = [
            ev(40, "dev-a", EventBody::BookDelete { id: "b1".into() }),
            Event {
                v: 19,
                ..policy_event("b1", NotePolicy::Keep, 50, "dev-a")
            },
        ];
        write_peer_log(&env.shared, "dev-a", &a);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(parked_notes(&env), []);
        assert_eq!(note_content(&env, "n1").as_deref(), Some("kept"));
    }

    /// A deleted note retires its parked edit instead of leaving it waiting.
    #[test]
    fn note_delete_retires_a_parked_edit() {
        let mut env = setup("dev-c");
        env.engine = env.engine.with_repair();
        let events = [
            ev(10, "dev-a", import("b1")),
            ev(20, "dev-a", EventBody::BookDelete { id: "b1".into() }),
            Event {
                v: 19,
                ..ev(30, "dev-b", preserve_event("n1", "b1", "x", 25, "dev-b"))
            },
            ev(40, "dev-b", EventBody::NoteDelete { id: "n1".into() }),
        ];
        write_peer_log(&env.shared, "dev-a", &events[..2]);
        write_peer_log(&env.shared, "dev-b", &events[2..]);
        env.engine.tick(&env.db).unwrap();
        assert_eq!(parked_notes(&env), []);
        assert_eq!(note_content(&env, "n1"), None);
        assert_eq!(watermarks(&env, "dev-b").1.as_ref(), Some(&events[3].id));
    }

    mod p12_review {
        use super::*;
        use crate::commands::vocab::*;
        use crate::sync::writer::SyncWriter;

        fn pair() -> (Env, Device, SyncWriter) {
            let mut a = setup("dev-z");
            let mut b = device_on(&a.shared, a._dir.path(), "dev-a");
            a.engine = a.engine.with_repair();
            b.engine = b.engine.with_repair();
            for engine in [&mut a.engine, &mut b.engine] {
                engine.own_log = Arc::new(
                    EventLog::open(engine.own_log.path(), &engine.self_device, false)
                        .unwrap()
                        .with_repair(),
                );
            }
            push_outbox_row(&a, 1000, &import("book"));
            a.engine.tick(&a.db).unwrap();
            b.engine.tick(&b.db).unwrap();
            (a, b, queued_writer("dev-z").with_repair())
        }

        fn publish(a: &Env, b: &Device) {
            flush_outbox_mode(&a.db, &a.engine.own_log, true).unwrap();
            b.engine.tick(&b.db).unwrap();
        }

        fn add(db: &Db, w: &SyncWriter) -> VocabWord {
            add_vocab_word_inner(
                Some("book"),
                "word",
                "old",
                None,
                None,
                None,
                None,
                None,
                None,
                db,
                w,
            )
            .unwrap()
        }

        #[test]
        fn rereview_mcp_good_before_schema_102() {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("library.db");
            Db::run_migrations_up_to(&rusqlite::Connection::open(&path).unwrap(), 101).unwrap();
            if crate::sync::SYNC_REPAIR_ENABLED {
                let refused = Db::open_readwrite(&path).err().unwrap().to_string();
                assert!(refused.contains("SYNC_REPAIR_ACTIVATION_REQUIRED"));
                return;
            }
            let db = Db::open_readwrite(&path).unwrap();
            let w = queued_writer("dev-z");
            let id = repair_quiz_word(&db, &w);
            let word = record_vocab_review_inner(&id, VocabReviewRating::Good, &db, &w).unwrap();
            assert_eq!(word.review_count, 1);
            let log = EventLog::open(&dir.path().join("dev-z.jsonl"), "dev-z", false).unwrap();
            assert_eq!(flush_outbox(&db, &log).unwrap(), 3);
        }

        fn disabled_after_clear(defer: bool) {
            let (a, b, w) = pair();
            let id = repair_quiz_word(&a.db, &w);
            w.with_tx_now(&a.db, |tx, now, events| {
                set_auto_mastery(
                    tx, events, &id, "new", "familiar", "reason", "{}", now, "dev-z",
                )
            })
            .unwrap();
            publish(&a, &b);
            crate::commands::coverage::clear_vocab_profile_mode(
                &a.db,
                "dev-z",
                crate::time::now_ms(),
                |_, _| {},
                true,
            )
            .unwrap();
            let w = queued_writer("dev-z").without_repair();
            if defer {
                w.with_tx_now(&a.db, |tx, now, events| {
                    defer_vocab_review_from_reading(
                        tx,
                        events,
                        &id,
                        ReadingSrsUpdate {
                            next_review_at: now + 86400000,
                            review_interval_days: 1,
                            fsrs_stability: Some(1.0),
                        },
                        "reason",
                        "{}",
                        now,
                        &w,
                    )
                })
                .unwrap();
            } else {
                record_vocab_review_inner(&id, VocabReviewRating::Good, &a.db, &w).unwrap();
            }
            let bodies: Vec<EventBody> = read_outbox(&a.db.reader(), 10)
                .unwrap()
                .into_iter()
                .map(|row| serde_json::from_str(&row.body_json).unwrap())
                .collect();
            assert!(bodies
                .iter()
                .any(|body| matches!(body, EventBody::VocabMasterySet {
                mastery, mastery_source, mastery_reason: None, ..
            } if mastery == "new" && mastery_source == "manual")));
            let state = Snapshot::legacy_state(&a.db.reader());
            let row = &state.vocab_words[&id];
            assert_eq!((&*row.mastery, &*row.mastery_source), ("new", "manual"));
            assert!(row.mastery_reason.is_none());
        }

        #[test]
        fn rereview_disabled_good_ignores_shadow() {
            disabled_after_clear(false);
        }

        #[test]
        fn rereview_disabled_deferral_ignores_shadow() {
            disabled_after_clear(true);
        }

        #[test]
        fn rereview_retained_lookup_queues_one_confirmed_add() {
            use crate::commands::lookup_history::{save_lookup_record_inner, LookupInput};
            let (a, b, w) = pair();
            let lookup = || {
                save_lookup_record_inner(
                    LookupInput {
                        book_id: "book".into(),
                        lookup_text: "word".into(),
                        context_sentence: None,
                        chapter: None,
                        cfi: Some("epubcfi(/6/2)".into()),
                        definition: "old".into(),
                        context_explanation: None,
                        result_json: None,
                        provider_profile_id: None,
                        model: None,
                    },
                    &a.db,
                    &w,
                )
                .unwrap()
            };
            lookup();
            lookup();
            publish(&a, &b);
            lookup();
            assert!(read_outbox(&a.db.reader(), 10).unwrap().iter().any(|row| {
                matches!(serde_json::from_str::<EventBody>(&row.body_json).unwrap(),
                    EventBody::VocabListStatusSet { list_status, .. } if list_status == "confirmed")
            }));
            let state = Snapshot::repair_dump(&a.db.reader(), "audit").state;
            let id = state.vocab_words.keys().next().unwrap();
            remove_vocab_word_inner(id, &a.db, &w).unwrap();
            publish(&a, &b);
            lookup();
            let rows = read_outbox(&a.db.reader(), 10).unwrap();
            assert_eq!(rows.len(), 1);
            let EventBody::VocabAdd(add) = serde_json::from_str(&rows[0].body_json).unwrap() else {
                panic!("missing add")
            };
            assert_eq!(add.list_status, "confirmed");
            publish(&a, &b);
            let mut fresh = setup("dev-fresh");
            fresh.engine = fresh.engine.with_repair();
            let snapshot = Snapshot::repair_dump(&a.db.reader(), "dev-z");
            fs::write(
                fresh.shared.join("logs/dev-z.snapshot.json"),
                serde_json::to_vec(&snapshot).unwrap(),
            )
            .unwrap();
            fresh.engine.tick(&fresh.db).unwrap();
            for db in [&a.db, &b.db, &fresh.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                let row = &state.vocab_words[&add.id];
                let clocks = row.field_clocks.as_ref().unwrap();
                assert_eq!(row.confirmed_at, Some(row.created_at));
                assert_eq!(clocks["membership"], clocks["definition"]);
                assert_eq!(clocks["membership"].ts, row.created_at);
            }
        }

        fn after_clear(defer: bool) {
            let (a, b, w) = pair();
            let id = repair_quiz_word(&a.db, &w);
            w.with_tx_now(&a.db, |tx, now, events| {
                set_auto_mastery(
                    tx, events, &id, "new", "familiar", "reason", "{}", now, "dev-z",
                )
            })
            .unwrap();
            publish(&a, &b);
            crate::commands::coverage::clear_vocab_profile_mode(
                &a.db,
                "dev-z",
                crate::time::now_ms(),
                |_, _| {},
                true,
            )
            .unwrap();
            if defer {
                w.with_tx_now(&a.db, |tx, now, events| {
                    defer_vocab_review_from_reading(
                        tx,
                        events,
                        &id,
                        ReadingSrsUpdate {
                            next_review_at: now + 86400000,
                            review_interval_days: 1,
                            fsrs_stability: Some(1.0),
                        },
                        "reason",
                        "{}",
                        now,
                        &w,
                    )
                })
                .unwrap();
            } else {
                record_vocab_review_inner(&id, VocabReviewRating::Good, &a.db, &w).unwrap();
            }
            publish(&a, &b);
            for db in [&b.db, &a.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                let row = &state.vocab_words[&id];
                assert!(row.next_review_at.is_some());
                assert_eq!(
                    (
                        &*row.mastery,
                        &*row.mastery_source,
                        row.mastery_reason.as_deref()
                    ),
                    ("familiar", "auto", Some("{}"))
                );
                assert!(crate::sync::merge::vocab_fields::shadow(&db.reader(), &id)
                    .unwrap()
                    .is_none());
            }
        }
        #[test]
        fn keep_after_clear() {
            after_clear(false)
        }
        #[test]
        fn deferral_after_clear() {
            after_clear(true)
        }

        #[test]
        fn invalid_overwrite_keeps_original_and_replays_neighbor() {
            let (a, b, w) = pair();
            let id = repair_quiz_word(&a.db, &w);
            publish(&a, &b);
            let csv="backup_schema,backup_version,id,book_id,word,definition,context_sentence,context_explanation,cfi,mastery,review_count,next_review_at,review_interval_days,last_reviewed_at,last_review_rating,fsrs_stability,fsrs_difficulty,fsrs_version,created_at,updated_at,source,source_label\n\
            lantern-vocabulary,1,q1,,word,replaced,,,,new,0,,0,,,,,1,4102444800000,1600000000000,quiz,quiz\n\
            lantern-vocabulary,1,q2,,neighbor,valid,,,,new,0,,0,,,,,1,1600000000000,1600000000000,quiz,quiz\n";
            let run = |dry| {
                do_import_vocab_backup(
                    csv,
                    VocabImportFormat::Csv,
                    VocabImportConflictPolicy::Overwrite,
                    dry,
                    &a.db,
                    &w,
                )
                .unwrap()
            };
            let preview = run(true).preview;
            let result = run(false);
            publish(&a, &b);
            assert_eq!(
                (
                    preview.invalid_rows,
                    result.preview.invalid_rows,
                    result.replaced,
                    result.imported
                ),
                (1, 1, 0, 1)
            );
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                assert_eq!(state.vocab_words[&id].definition, "old");
                assert!(state.vocab_words.values().any(|v| v.word == "neighbor"));
            }
        }

        #[test]
        fn invalid_card_rolls_back_even_offline() {
            let (a, b, w) = pair();
            let id = repair_quiz_word(&a.db, &w);
            for writer in [&SyncWriter::new("dev-z".into()).with_repair(), &w] {
                assert!(set_card(&a.db, writer, &id, &"x".repeat(16385), None, None).is_err());
            }
            publish(&a, &b);
            for db in [&a.db, &b.db] {
                assert_eq!(
                    Snapshot::repair_dump(&db.reader(), "audit")
                        .state
                        .vocab_words[&id]
                        .definition,
                    "old"
                );
            }
        }

        #[test]
        fn sibling_schedules_share_a_winner() {
            let (a, b, w) = pair();
            let first = repair_quiz_word(&a.db, &w);
            let now = crate::time::now_ms();
            set_clock_floor(&a.db, now + 60000);
            update_vocab_mastery_inner(&first, "learning", None, &a.db, &w).unwrap();
            set_clock_floor(&a.db, 0);
            let w = queued_writer("dev-z").with_repair();
            let second = add(&a.db, &w).id;
            assert_ne!(first, second);
            publish(&a, &b);
            set_clock_floor(&a.db, now + 10000);
            set_clock_floor(&b.db, now + 20000);
            update_vocab_mastery_inner(&first, "mastered", Some(now + 90000), &a.db, &w).unwrap();
            update_vocab_mastery_inner(
                &second,
                "familiar",
                Some(now + 80000),
                &b.db,
                &queued_writer("dev-a").with_repair(),
            )
            .unwrap();
            publish(&a, &b);
            a.engine.tick(&a.db).unwrap();
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                for id in [&first, &second] {
                    let row = &state.vocab_words[id];
                    assert_eq!(
                        (&*row.mastery, row.next_review_at),
                        ("mastered", Some(now + 90000))
                    );
                    assert_eq!(
                        row.field_clocks.as_ref().unwrap()["review"],
                        state.vocab_words[&first].field_clocks.as_ref().unwrap()["review"]
                    );
                }
            }
        }

        #[test]
        fn promotion_returns_final_aggregate() {
            let (a, b, w) = pair();
            let id = w
                .with_tx_now(&a.db, |tx, now, events| {
                    create_watchlist_word_from_glance(
                        tx, events, "book", "word", "old", None, None, now, "dev-z",
                    )
                })
                .unwrap()
                .unwrap();
            let future = crate::time::now_ms() + 60000;
            set_clock_floor(&a.db, future);
            update_vocab_mastery_inner(&id, "learning", None, &a.db, &w).unwrap();
            set_clock_floor(&a.db, 0);
            let result = add(&a.db, &queued_writer("dev-z").with_repair());
            publish(&a, &b);
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                let row = &state.vocab_words[&id];
                assert_eq!(result.updated_at, row.updated_at);
                assert!(row.confirmed_at.unwrap() < future);
            }
        }
        #[test]
        fn review_returns_final_aggregate() {
            let (a, b, w) = pair();
            let id = repair_quiz_word(&a.db, &w);
            let future = crate::time::now_ms() + 60000;
            set_clock_floor(&a.db, future);
            set_definition(&a.db, &w, &id, "later").unwrap();
            set_clock_floor(&a.db, 0);
            let result = record_vocab_review_inner(
                &id,
                VocabReviewRating::Good,
                &a.db,
                &queued_writer("dev-z").with_repair(),
            )
            .unwrap();
            publish(&a, &b);
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                assert_eq!(result.updated_at, state.vocab_words[&id].updated_at);
                assert!(state.vocab_review_log.values().next().unwrap().reviewed_at < future);
            }
        }

        #[test]
        fn retained_lookups_promote_in_add() {
            use crate::commands::lookup_history::{save_lookup_record_inner, LookupInput};
            let (a, b, w) = pair();
            let lookup = || {
                save_lookup_record_inner(
                    LookupInput {
                        book_id: "book".into(),
                        lookup_text: "word".into(),
                        context_sentence: None,
                        chapter: None,
                        cfi: Some("epubcfi(/6/2)".into()),
                        definition: "old".into(),
                        context_explanation: None,
                        result_json: None,
                        provider_profile_id: None,
                        model: None,
                    },
                    &a.db,
                    &w,
                )
                .unwrap()
            };
            for _ in 0..3 {
                lookup();
            }
            let state = Snapshot::repair_dump(&a.db.reader(), "audit").state;
            let id = state.vocab_words.keys().next().unwrap();
            remove_vocab_word_inner(id, &a.db, &w).unwrap();
            publish(&a, &b);
            lookup();
            publish(&a, &b);
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                let row = state.vocab_words.values().next().unwrap();
                assert_eq!(row.list_status, "confirmed");
                let clocks = row.field_clocks.as_ref().unwrap();
                assert_eq!(clocks["review"], clocks["definition"]);
                assert_eq!(row.confirmed_at, Some(clocks["membership"].ts));
            }
        }

        #[test]
        fn fourth_glance_publishes_final_add() {
            use crate::commands::dictionary_glance::{record_dictionary_glance_inner, GlanceInput};
            let (a, b, w) = pair();
            for _ in 0..4 {
                record_dictionary_glance_inner(
                    GlanceInput {
                        book_id: "book".into(),
                        word: "word".into(),
                        definition: "old".into(),
                        context_sentence: None,
                        cfi: None,
                    },
                    &a.db,
                    &w,
                )
                .unwrap();
            }
            publish(&a, &b);
            for db in [&a.db, &b.db] {
                let state = Snapshot::repair_dump(&db.reader(), "audit").state;
                let row = state.vocab_words.values().next().unwrap();
                assert_eq!((&*row.mastery, &*row.mastery_source), ("learning", "auto"));
                let clocks = row.field_clocks.as_ref().unwrap();
                assert_eq!(clocks["review"], clocks["definition"]);
            }
        }
    }

    fn repair_quiz_word(db: &Db, writer: &crate::sync::writer::SyncWriter) -> String {
        crate::commands::vocab::add_vocab_word_inner(
            None,
            "word",
            "old",
            None,
            None,
            None,
            None,
            Some("quiz".into()),
            None,
            db,
            writer,
        )
        .unwrap()
        .id
    }

    #[test]
    fn repair_profile_clear_only_resets_local_auto_mastery() {
        use crate::commands::vocab::{
            set_auto_mastery, set_definition, update_vocab_mastery_inner,
        };
        let env = setup("dev-a");
        let db = &env.db;
        let writer = queued_writer("dev-a").with_repair();
        let id = repair_quiz_word(db, &writer);
        writer
            .with_tx_now(db, |tx, now, events| {
                set_auto_mastery(
                    tx, events, &id, "new", "learning", "reason", "{}", now, "dev-a",
                )
            })
            .unwrap();
        let dump = || {
            Snapshot::repair_dump(&db.reader(), "dev-a")
                .state
                .vocab_words[&id]
                .clone()
        };
        let pending = || {
            db.reader()
                .query_row("SELECT count(*) FROM _pending_publish", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
        };
        let before = dump();
        let count = pending();
        assert_eq!(before.mastery_source, "auto");
        crate::commands::coverage::clear_vocab_profile_mode(
            db,
            "dev-a",
            crate::time::now_ms(),
            |_, _| {},
            true,
        )
        .unwrap();
        assert_eq!(pending(), count);
        assert_eq!(before, dump());
        assert_eq!(
            db.reader()
                .query_row(
                    "SELECT mastery, mastery_source FROM vocab_words WHERE id=?1",
                    [&id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                )
                .unwrap(),
            ("new".into(), "manual".into())
        );
        set_definition(db, &writer, &id, "revised").unwrap();
        assert_eq!(dump().mastery, "learning");
        update_vocab_mastery_inner(&id, "mastered", None, db, &writer).unwrap();
        assert_eq!(dump().mastery, "mastered");
        assert!(crate::sync::merge::vocab_fields::shadow(&db.reader(), &id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn repair_skew_only_lifts_touched_groups_and_rejects_unsafe_stamps() {
        use crate::commands::vocab::{
            record_vocab_review_inner, set_definition, VocabReviewRating,
        };
        let env = setup("dev-a");
        let db = &env.db;
        let writer = queued_writer("dev-a").with_repair();
        let id = repair_quiz_word(db, &writer);
        let future = crate::time::now_ms() + 60_000;
        set_clock_floor(db, future);
        let first = record_vocab_review_inner(&id, VocabReviewRating::Good, db, &writer).unwrap();
        set_clock_floor(db, 0);
        let writer = queued_writer("dev-a").with_repair();
        set_definition(db, &writer, &id, "revised").unwrap();
        let dump = || Snapshot::repair_dump(&db.reader(), "dev-a").state;
        let state = dump();
        let row = &state.vocab_words[&id];
        assert_eq!(row.updated_at, first.updated_at);
        assert!(row.field_clocks.as_ref().unwrap()["definition"].ts < future);
        let second = record_vocab_review_inner(&id, VocabReviewRating::Good, db, &writer).unwrap();
        assert_eq!(second.updated_at, first.updated_at + 1);
        let state = dump();
        assert_eq!(state.vocab_review_log.len(), 2);
        assert!(state
            .vocab_review_log
            .values()
            .any(|r| r.reviewed_at == second.updated_at));
        let unsafe_ts = crate::time::now_ms() + crate::sync::validation::MAX_FUTURE_CLOCK_SKEW_MS;
        let result = writer.with_stamped_tx(
            db,
            |_, _| Ok(unsafe_ts),
            |tx, now, events| {
                crate::commands::vocab::record_vocab_review_in_tx(
                    tx,
                    events,
                    &id,
                    VocabReviewRating::Good,
                    now,
                    &writer,
                )
            },
        );
        assert!(result.is_err());
        assert_eq!(dump().vocab_review_log, state.vocab_review_log);
        assert_eq!(dump().vocab_words, state.vocab_words);
    }

    #[test]
    fn repair_preserves_offline_created_note_and_original_edit_clock() {
        let env = setup("dev-a");
        apply_repair_event(&env, ev(1, "dev-a", import("b1")));
        apply_repair_event(&env, policy_event("b1", NotePolicy::Keep, 40, "dev-a"));
        apply_repair_event(
            &env,
            ev(
                50,
                "dev-b",
                preserve_event("offline", "b1", "created offline", 50, "dev-b"),
            ),
        );
        apply_repair_event(
            &env,
            ev(
                30,
                "dev-b",
                note_event("edited", Some("b1"), "edited before delete"),
            ),
        );
        apply_repair_event(&env, policy_event("b1", NotePolicy::Keep, 60, "dev-a"));
        let offline: String = env
            .conn()
            .query_row("SELECT content FROM notes WHERE id='offline'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(offline, "created offline");
        let edited: (i64, String, Option<String>) = env
            .conn()
            .query_row(
                "SELECT updated_at, updated_by_device, retained_from FROM notes WHERE id='edited'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(edited, (30, "dev-b".into(), Some("b1".into())));
    }

    #[test]
    fn repair_drop_wins_over_keep_and_retained_origin_survives_edit() {
        let env = setup("dev-a");
        apply_repair_event(&env, ev(1, "dev-a", import("b1")));
        apply_repair_event(&env, policy_event("b1", NotePolicy::Keep, 10, "dev-a"));
        apply_repair_event(
            &env,
            ev(20, "dev-a", preserve_event("n1", "b1", "kept", 20, "dev-a")),
        );
        apply_repair_event(&env, ev(30, "dev-a", note_event("n1", None, "revised")));
        let origin: Option<String> = env
            .conn()
            .query_row("SELECT retained_from FROM notes WHERE id='n1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(origin.as_deref(), Some("b1"));
        apply_repair_event(&env, policy_event("b1", NotePolicy::Drop, 40, "dev-b"));
        assert_eq!(
            env.conn()
                .query_row("SELECT COUNT(*) FROM notes WHERE id='n1'", [], |r| r
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    // The `large_log_` tests below hold the process-wide `TICK_MUTEX` and
    // `FLUSH_OUTBOX_MUTEX` for seconds at a time (ticks and flushes over
    // tens of thousands of events). Sharing a process with the watcher and
    // flush-worker tests, whose waits are timed, makes those fail. They are
    // ignored here and run alone, in a separate `cargo test` process:
    // `cargo test --all-features --lib large_log_ -- --ignored` (a CI step).

    /// 150,000 events queued at once (a big import, or a long time offline)
    /// reach the log in batches with compaction in between. After every
    /// batch the log is inside the compaction thresholds, so far inside the
    /// caps a peer reads with, and the peer ends with exactly this device's
    /// state.
    #[test]
    #[ignore = "large_log: runs in its own process, see the CI step 'Large sync log tests'"]
    fn large_log_bulk_outbox_flushes_in_batches_and_never_crosses_the_read_caps() {
        let events = 150_000;
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let b = device_on(&shared, &dir.path().join("b"), "dev-b");
        record_bulk(&a, 0..events, 0, true);

        let log_path = a.engine.own_log.path().to_path_buf();
        let mut published = 0;
        let mut batches = 0;
        loop {
            let n = flush_outbox_batches(&a.db, &a.engine.own_log, Some(1)).unwrap();
            if n == 0 {
                break;
            }
            published += n;
            batches += 1;
            let bytes = fs::metadata(&log_path).unwrap().len();
            let lines = line_count(&log_path);
            assert!(
                bytes <= snapshot::COMPACT_LOG_BYTE_THRESHOLD
                    && lines <= snapshot::COMPACT_LOG_EVENT_THRESHOLD,
                "after batch {batches}: own log at {bytes} bytes / {lines} events"
            );
            assert!(super::super::log::read_log_file(&log_path).is_ok());
            if batches % 40 == 0 {
                b.engine.tick(&b.db).unwrap();
            }
        }
        assert_eq!(published, events);
        assert_eq!(outbox_len(&a.db), 0);
        assert!(batches >= events / snapshot::MAX_APPEND_BATCH_EVENTS);

        b.engine.tick(&b.db).unwrap();
        let a_state = exported(&a.db);
        assert_eq!(a_state.len(), 200 + (events - 200) / 10);
        assert_eq!(exported(&b.db), a_state);
    }

    /// A log that already grew past both peer caps (150,000 events, over
    /// 30 MB), as a device could have before this fix: peers skip it, but the
    /// device still opens it, and the next tick compacts it, after which the
    /// peer catches up with nothing lost.
    #[test]
    #[ignore = "large_log: runs in its own process, see the CI step 'Large sync log tests'"]
    fn large_log_own_log_past_the_read_caps_is_compacted_on_the_next_tick() {
        let (events, pad, min_bytes) = (150_000, 60, 30 * 1024 * 1024);
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let b = device_on(&shared, &dir.path().join("b"), "dev-b");

        // Row changes locally, events written straight into the log the way
        // an unbatched flush used to.
        record_bulk(&a, 0..events, pad, false);
        for chunk in (0..events).collect::<Vec<_>>().chunks(10_000) {
            let entries = chunk
                .iter()
                .map(|&i| (bulk_body(i, pad), 1_000_000 + i as i64))
                .collect();
            a.engine.own_log.append_batch_varied(entries).unwrap();
        }
        let log_path = a.engine.own_log.path().to_path_buf();
        let bytes = fs::metadata(&log_path).unwrap().len();
        assert!(bytes > min_bytes, "log is {bytes} bytes");
        assert!(events > super::super::log::MAX_LOG_EVENTS);
        assert!(
            super::super::log::read_log_file(&log_path).is_err(),
            "a peer cannot read the log"
        );
        b.engine.tick(&b.db).unwrap();
        assert!(exported(&b.db).is_empty(), "the peer skipped it");

        // Restart: the log must open, and the first tick compacts it.
        let restarted = engine_on(&shared, "dev-a");
        restarted.tick(&a.db).unwrap();
        assert_eq!(fs::metadata(&log_path).unwrap().len(), 0);

        b.engine.tick(&b.db).unwrap();
        let a_state = exported(&a.db);
        assert_eq!(a_state.len(), 200 + (events - 200) / 10);
        assert_eq!(exported(&b.db), a_state);
    }

    /// Bulk flush and compaction running at the same time: every event either
    /// lands in the log after the compaction that is folding, or is folded
    /// by it. None is lost between the read and the truncate.
    #[test]
    #[ignore = "large_log: runs in its own process, see the CI step 'Large sync log tests'"]
    fn large_log_bulk_appends_racing_compaction_lose_nothing() {
        const EVENTS: usize = 20_000;
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let b = device_on(&shared, &dir.path().join("b"), "dev-b");
        record_bulk(&a, 0..EVENTS, 0, true);

        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let compactor = {
            let (db, log, shared, stop) = (
                a.db.clone(),
                a.engine.own_log.clone(),
                shared.clone(),
                stop.clone(),
            );
            std::thread::spawn(move || {
                let mut runs = 0;
                while !stop.load(std::sync::atomic::Ordering::SeqCst) {
                    snapshot::compact_own_log(&shared, &log, &db).unwrap();
                    runs += 1;
                }
                runs
            })
        };
        let mut published = 0;
        loop {
            let n = flush_outbox_batches(&a.db, &a.engine.own_log, Some(1)).unwrap();
            if n == 0 {
                break;
            }
            published += n;
        }
        stop.store(true, std::sync::atomic::Ordering::SeqCst);
        assert!(compactor.join().unwrap() > 0);
        assert_eq!(published, EVENTS);

        b.engine.tick(&b.db).unwrap();
        assert_eq!(exported(&b.db), exported(&a.db));
    }

    /// Quitting between two batches: the batches written are gone from the
    /// outbox, the rest are still queued, and the next start publishes each
    /// remaining event exactly once.
    #[test]
    fn flush_stopped_between_batches_resumes_without_loss_or_duplicates() {
        const EVENTS: usize = 4_500;
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let bodies: Vec<(i64, EventBody)> = (0..EVENTS)
            .map(|i| {
                (
                    1_000 + i as i64,
                    EventBody::BookStatusSet {
                        book: format!("b{i}"),
                        status: "reading".into(),
                    },
                )
            })
            .collect();
        {
            // Queue only: the rows these events touch do not matter here.
            let conn = a.db.conn.lock().unwrap();
            for (ts, body) in &bodies {
                conn.execute(
                    "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, 0)",
                    params![
                        uuid::Uuid::new_v4().to_string(),
                        ts,
                        serde_json::to_string(body).unwrap()
                    ],
                )
                .unwrap();
            }
        }

        let first = flush_outbox_batches(&a.db, &a.engine.own_log, Some(2)).unwrap();
        assert_eq!(first, 2 * snapshot::MAX_APPEND_BATCH_EVENTS);
        assert_eq!(outbox_len(&a.db), (EVENTS - first) as i64);

        let restarted = engine_on(&shared, "dev-a");
        let rest = flush_outbox(&a.db, &restarted.own_log).unwrap();
        assert_eq!(first + rest, EVENTS);
        assert_eq!(outbox_len(&a.db), 0);

        let logged = super::super::log::read_own_log_file(restarted.own_log.path()).unwrap();
        let books: Vec<String> = logged
            .iter()
            .map(|e| match &e.body {
                EventBody::BookStatusSet { book, .. } => book.clone(),
                other => panic!("unexpected event {other:?}"),
            })
            .collect();
        let expected: Vec<String> = (0..EVENTS).map(|i| format!("b{i}")).collect();
        assert_eq!(books, expected, "each event once, in queue order");
        assert!(logged.windows(2).all(|w| w[0].id < w[1].id));
    }

    /// Make every compaction of `device`'s log fail: a directory where its
    /// snapshot belongs can be neither read nor replaced.
    fn block_compaction(shared: &Path, device: &str) -> PathBuf {
        let snap = shared.join("logs").join(format!("{device}.snapshot.json"));
        fs::create_dir_all(snap.join("blocked")).unwrap();
        snap
    }

    /// The fallback when compaction cannot run: the flush fills the log up
    /// to the peer read caps and stops there, the rest waits in the outbox,
    /// and the peer keeps reading everything that was written. Once
    /// compaction works again the rest goes out and the peer ends identical.
    #[test]
    #[ignore = "large_log: runs in its own process, see the CI step 'Large sync log tests'"]
    fn large_log_full_log_that_cannot_compact_stops_below_the_read_caps() {
        const EVENTS: usize = 25_000;
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let b = device_on(&shared, &dir.path().join("b"), "dev-b");
        record_bulk(&a, 0..EVENTS, 0, true);
        let blocker = block_compaction(&shared, "dev-a");

        let published = flush_outbox(&a.db, &a.engine.own_log).unwrap();
        let log_path = a.engine.own_log.path().to_path_buf();
        let bytes = fs::metadata(&log_path).unwrap().len();
        let lines = line_count(&log_path);
        assert!(bytes <= super::super::log::MAX_LOG_FILE_BYTES);
        assert!(lines <= super::super::log::MAX_LOG_EVENTS);
        assert_eq!(lines, published);
        assert!(published > 0 && published < EVENTS);
        assert_eq!(outbox_len(&a.db), (EVENTS - published) as i64);
        assert_eq!(
            super::super::log::read_log_file(&log_path).unwrap().len(),
            published,
            "a peer can still read every event written"
        );

        // A tick still runs: it neither fails nor publishes past the caps,
        // and the peer applies what is there.
        a.engine.tick(&a.db).unwrap();
        assert!(line_count(&log_path) <= super::super::log::MAX_LOG_EVENTS);
        b.engine.tick(&b.db).unwrap();
        assert_eq!(
            b.conn_count("books"),
            200,
            "the peer applied the events that were written"
        );

        // Compaction works again: the next tick compacts, the one after
        // drains the outbox, and the peer converges.
        fs::remove_dir_all(&blocker).unwrap();
        a.engine.tick(&a.db).unwrap();
        a.engine.tick(&a.db).unwrap();
        assert_eq!(outbox_len(&a.db), 0);
        b.engine.tick(&b.db).unwrap();
        assert_eq!(exported(&b.db), exported(&a.db));
    }

    impl Device {
        fn conn_count(&self, table: &str) -> i64 {
            self.db
                .conn
                .lock()
                .unwrap()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap()
        }
    }

    /// While compaction keeps failing, a flush does not pay for a new full
    /// attempt every time a write wakes it: ten flushes in a row, one
    /// attempt. Every event is still published (the log is under the caps).
    #[test]
    fn flush_does_not_retry_a_failed_compaction_on_every_write() {
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        // Past the compaction event threshold, far under the read caps.
        let entries = (0..snapshot::COMPACT_LOG_EVENT_THRESHOLD + 1)
            .map(|i| {
                (
                    EventBody::BookStatusSet {
                        book: format!("b{i}"),
                        status: "reading".into(),
                    },
                    1_000 + i as i64,
                )
            })
            .collect();
        a.engine.own_log.append_batch_varied(entries).unwrap();
        block_compaction(&shared, "dev-a");

        for i in 0..10 {
            record_local(&a, &[(10_000 + i, import(&format!("x{i}")))], true);
            assert_eq!(flush_outbox(&a.db, &a.engine.own_log).unwrap(), 1);
        }
        let health = a.engine.own_log.compaction_health();
        assert_eq!(health.attempts, 1);
        assert_eq!(health.failures_in_a_row, 1);
    }

    /// A log exactly at the peer event cap, so the next append needs a
    /// compaction to make room.
    fn fill_log_to_the_event_cap(dev: &Device) {
        let entries = (0..super::super::log::MAX_LOG_EVENTS)
            .map(|i| {
                (
                    EventBody::BookStatusSet {
                        book: format!("b{i}"),
                        status: "reading".into(),
                    },
                    1_000 + i as i64,
                )
            })
            .collect();
        dev.engine.own_log.append_batch_varied(entries).unwrap();
    }

    /// The upload pause the settings page shows: set when the flush stops at
    /// the cap because compaction fails, reported as a compaction failure
    /// (not a size problem), and cleared once a compaction succeeds and the
    /// waiting edit goes out.
    #[test]
    fn upload_pause_follows_compaction_failure_and_recovery() {
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        assert_eq!(snapshot::upload_pause(&a.engine.own_log), None);

        fill_log_to_the_event_cap(&a);
        let blocker = block_compaction(&shared, "dev-a");
        record_local(&a, &[(50_000, import("x1"))], true);
        assert_eq!(flush_outbox(&a.db, &a.engine.own_log).unwrap(), 0);
        assert_eq!(
            snapshot::upload_pause(&a.engine.own_log),
            Some(snapshot::UploadPause::CompactionFailing)
        );
        assert_eq!(outbox_len(&a.db), 1);

        fs::remove_dir_all(&blocker).unwrap();
        a.engine.tick(&a.db).unwrap(); // compacts
        assert_eq!(snapshot::upload_pause(&a.engine.own_log), None);
        a.engine.tick(&a.db).unwrap(); // publishes the waiting edit
        assert_eq!(outbox_len(&a.db), 0);
        assert_eq!(snapshot::upload_pause(&a.engine.own_log), None);
    }

    /// An own log that exists but cannot be read is not an empty log: making
    /// room reports the error, nothing is appended, and the outbox keeps the
    /// batch. (Only a missing file counts as zero lines.)
    #[test]
    fn unreadable_own_log_is_an_error_not_an_empty_log() {
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");

        let log_path = a.engine.own_log.path().to_path_buf();
        let _ = fs::remove_file(&log_path);
        fs::create_dir(&log_path).unwrap(); // opens, but reading it fails

        assert!(snapshot::make_room_for_append(&a.engine.own_log, &a.db, 10, 1).is_err());

        record_local(&a, &[(50_000, import("x1"))], true);
        assert!(flush_outbox(&a.db, &a.engine.own_log).is_err());
        assert_eq!(outbox_len(&a.db), 1);

        fs::remove_dir(&log_path).unwrap();
        assert!(snapshot::make_room_for_append(&a.engine.own_log, &a.db, 10, 1).unwrap());
    }

    /// Compaction refusing a snapshot over `MAX_SNAPSHOT_BYTES` while the log
    /// is at the cap: paused for size, with the refused snapshot's size,
    /// and nothing written where the snapshot goes.
    #[test]
    #[ignore = "large_log: runs in its own process, see the CI step 'Large sync log tests'"]
    fn large_log_upload_pause_reports_the_refused_snapshot_size() {
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        // 1,100 saved words, each with a card near its 64 KB cap: about 70 MB.
        record_local(&a, &[(1_000, import("b1"))], false);
        {
            let card = format!("{{\"note\":\"{}\"}}", "x".repeat(63 * 1024));
            let conn = a.db.conn.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..1_100 {
                tx.execute(
                    "INSERT INTO vocab_words (id, book_id, word, definition, created_at, updated_at, updated_by_device, card_snapshot)
                     VALUES (?1, 'b1', ?2, 'def', 1000, 1000, 'dev-a', ?3)",
                    params![format!("v{i}"), format!("word{i}"), card],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }
        fill_log_to_the_event_cap(&a);
        record_local(&a, &[(50_000, import("x1"))], true);

        assert_eq!(flush_outbox(&a.db, &a.engine.own_log).unwrap(), 0);
        match snapshot::upload_pause(&a.engine.own_log) {
            Some(snapshot::UploadPause::SnapshotTooLarge { snapshot_bytes }) => {
                assert!(
                    snapshot_bytes > snapshot::MAX_SNAPSHOT_BYTES,
                    "{snapshot_bytes}"
                );
            }
            other => panic!("expected a size pause, got {other:?}"),
        }
        assert!(!shared.join("logs/dev-a.snapshot.json").exists());
        assert_eq!(
            line_count(a.engine.own_log.path()),
            super::super::log::MAX_LOG_EVENTS
        );
    }

    /// `flush_outbox` releases its lifecycle permit between batches: when iOS
    /// suspends after batch 1, `suspend()` returns immediately, batch 2 parks
    /// until `resume()`, and the resumed drain finishes from the checkpoint
    /// without losing or duplicating any event.
    #[test]
    fn flush_outbox_releases_permit_between_batches_and_resumes_from_checkpoint() {
        const EVENTS: usize = 3_500; // 4 batches: 1000 + 1000 + 1000 + 500
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");

        {
            let conn = a.db.conn.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..EVENTS {
                let body = EventBody::BookStatusSet {
                    book: format!("b{i}"),
                    status: "reading".into(),
                };
                tx.execute(
                    "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, 0)",
                    params![
                        uuid::Uuid::new_v4().to_string(),
                        1_000 + i as i64,
                        serde_json::to_string(&body).unwrap(),
                    ],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        let gate = Arc::new(crate::lifecycle::SuspensionGate::new());
        let (paused_tx, paused_rx) = std::sync::mpsc::channel::<()>();

        let handle = {
            let db = a.db.clone();
            let log = Arc::clone(&a.engine.own_log);
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                flush_outbox_with_gate(&db, &log, &gate, None, |batch| {
                    if batch == 1 {
                        assert!(
                            gate.suspend(),
                            "permit must be released between outbox batches"
                        );
                        let _ = paused_tx.send(());
                    }
                })
                .unwrap()
            })
        };

        paused_rx
            .recv_timeout(BATCH_PAUSE_WAIT)
            .expect("flush should pause after batch 1");

        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(
            outbox_len(&a.db),
            (EVENTS - snapshot::MAX_APPEND_BATCH_EVENTS) as i64,
            "batches 2..4 must remain queued while suspended"
        );
        assert_eq!(
            line_count(a.engine.own_log.path()),
            snapshot::MAX_APPEND_BATCH_EVENTS,
            "only batch 1 should reach the log while suspended"
        );

        gate.resume();
        let flushed = handle.join().expect("flush thread panicked");
        assert_eq!(flushed, EVENTS);
        assert_eq!(outbox_len(&a.db), 0);

        let logged = super::super::log::read_own_log_file(a.engine.own_log.path()).unwrap();
        let books: Vec<String> = logged
            .iter()
            .map(|e| match &e.body {
                EventBody::BookStatusSet { book, .. } => book.clone(),
                other => panic!("unexpected event {other:?}"),
            })
            .collect();
        let expected: Vec<String> = (0..EVENTS).map(|i| format!("b{i}")).collect();
        assert_eq!(books, expected, "each event published once in order");
        assert!(logged.windows(2).all(|w| w[0].id < w[1].id));
    }

    /// How long a test waits for the first 1,000-event outbox batch to reach
    /// the log. Only an upper bound: it returns as soon as the batch lands.
    /// 5 s timed out on a busy machine running the whole suite in parallel.
    const BATCH_PAUSE_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

    /// `ReplayEngine::tick` also takes a per-batch permit during Phase 0 so a
    /// large outbox drain inside a tick stops cleanly between batches on iOS
    /// suspension, then finishes the remaining outbox batches and peer replay
    /// once resumed.
    #[test]
    fn tick_releases_permit_between_outbox_batches_and_finishes_after_resume() {
        const EVENTS: usize = 2_500; // 3 batches: 1000 + 1000 + 500
        let dir = TempDir::new().unwrap();
        let shared = dir.path().join("shared");
        fs::create_dir_all(shared.join("logs")).unwrap();
        let a = device_on(&shared, &dir.path().join("a"), "dev-a");
        let b = device_on(&shared, &dir.path().join("b"), "dev-b");

        // Peer B publishes one book so we can verify Phase 1..4 stays parked
        // behind Phase 0 while suspended and applies after resume.
        record_local(&b, &[(5_000, import("peer-book"))], true);
        assert_eq!(flush_outbox(&b.db, &b.engine.own_log).unwrap(), 1);

        {
            let conn = a.db.conn.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..EVENTS {
                let body = EventBody::BookStatusSet {
                    book: format!("b{i}"),
                    status: "reading".into(),
                };
                tx.execute(
                    "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES (?1, ?2, ?3, 0)",
                    params![
                        uuid::Uuid::new_v4().to_string(),
                        1_000 + i as i64,
                        serde_json::to_string(&body).unwrap(),
                    ],
                )
                .unwrap();
            }
            tx.commit().unwrap();
        }

        let gate = Arc::new(crate::lifecycle::SuspensionGate::new());
        let (paused_tx, paused_rx) = std::sync::mpsc::channel::<()>();
        let own_log_path = a.engine.own_log.path().to_path_buf();

        let handle = {
            let db = a.db.clone();
            let engine = a.engine;
            let gate = Arc::clone(&gate);
            std::thread::spawn(move || {
                engine
                    .tick_inner_with_gate(&db, None, &gate, |batch| {
                        if batch == 1 {
                            assert!(
                                gate.suspend(),
                                "tick must not hold an outer permit across Phase 0 batches"
                            );
                            let _ = paused_tx.send(());
                        }
                    })
                    .unwrap()
            })
        };

        paused_rx
            .recv_timeout(BATCH_PAUSE_WAIT)
            .expect("tick should pause after batch 1");

        std::thread::sleep(std::time::Duration::from_millis(50));
        assert_eq!(
            outbox_len(&a.db),
            (EVENTS - snapshot::MAX_APPEND_BATCH_EVENTS) as i64
        );
        let peer_applied_while_suspended: i64 =
            a.db.conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM books WHERE id = 'peer-book'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
        assert_eq!(
            peer_applied_while_suspended, 0,
            "peer replay must not run while suspended mid-outbox"
        );

        gate.resume();
        let report = handle.join().expect("tick thread panicked");
        assert_eq!(report.outbox_flushed, EVENTS);
        assert_eq!(report.events_applied, EVENTS + 1);
        assert_eq!(outbox_len(&a.db), 0);

        let logged = super::super::log::read_own_log_file(&own_log_path).unwrap();
        let books: Vec<String> = logged
            .iter()
            .map(|e| match &e.body {
                EventBody::BookStatusSet { book, .. } => book.clone(),
                other => panic!("unexpected event {other:?}"),
            })
            .collect();
        let expected: Vec<String> = (0..EVENTS).map(|i| format!("b{i}")).collect();
        assert_eq!(books, expected, "every event published once in order");

        let peer_applied_after_resume: i64 =
            a.db.conn
                .lock()
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM books WHERE id = 'peer-book'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
        assert_eq!(peer_applied_after_resume, 1);
    }
}
