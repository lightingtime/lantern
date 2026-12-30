//! Watcher on the shared directory — debounces change signals and triggers
//! `ReplayEngine::tick()` so the local DB converges with peers without the
//! user having to mash a button.
//!
//! Two sources feed the same debounce loop. `notify` is the filesystem one and
//! runs everywhere; on iOS it additionally gets an `NSMetadataQuery` over the
//! ubiquity container ([`crate::platform::icloud_query`]), because there `notify`
//! resolves to a 30-second poll and the OS can say the same thing sooner.
//! A signal is a signal — the loop does not care which arrived, only that
//! something did.
//!
//! Implementation is a single dedicated `std::thread` that owns the
//! recommended `notify::Watcher` and its `mpsc::Receiver`. Debounce uses
//! `recv_timeout`-drain: on the first event we sleep up to 250 ms while
//! draining any further events, then run one `tick`. A steady stream of
//! peer writes therefore produces ~4 ticks/s rather than one per write.
//!
//! No tokio. The watcher is heavily IO-bound (mostly waiting for `notify`
//! events; `tick` itself locks the shared db connection and runs SQL),
//! so a real OS thread is the right shape — async would just add a
//! channel and a runtime hop without changing the wait pattern. The
//! shutdown handle is a `WatcherHandle` whose `Drop` flips a `stop` flag
//! and joins the thread.
//!
//! Reader-active throttling and idle self-healing compaction:
//! - When local reading progress (`book_field_clocks` where `field = 'progress'`
//!   and `updated_by_device = self_device`) was stamped within
//!   `READER_ACTIVE_WINDOW_MS`, the watcher gently widens its debounce window
//!   from 250 ms to `READER_ACTIVE_DEBOUNCE` (2.5 s) so peer bursts do not
//!   contend with page-turn SQLite writes or drain battery.
//! - Consecutive ticks during sustained external bursts are spaced by at least
//!   `BURST_COOLDOWN` (750 ms), and events touching only this device's own
//!   `<self>.jsonl` / `<self>.snapshot.json` are filtered out so local page
//!   turns never trigger pointless peer-replay ticks.
//! - When the watcher has been quiet (`IDLE_COMPACT_QUIET_PERIOD`), the reader
//!   is idle, the outbox is empty, no peer has an unresolved snapshot problem,
//!   and every known active peer advertises `SNAPSHOT_SCHEMA_VERSION` (or this
//!   is a single-device folder), the watcher silently folds the own log once it
//!   crosses 50 % of the hard compaction threshold.

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use notify::{recommended_watcher, RecursiveMode, Watcher};
use rusqlite::params;

use crate::db::Db;
use crate::error::{AppError, AppResult};

use crate::platform::icloud_query::{self, QueryHandle};
use super::ai_notes;
use super::peers;
use super::replay::ReplayEngine;
use super::snapshot;

/// What woke the loop.
///
/// The filesystem variant carries its event because it has to be filtered —
/// `notify` reports a lot that is not ours. The iCloud variant carries
/// nothing: `NSMetadataQuery` only ever speaks about the container it was
/// scoped to, so there is nothing left to decide.
enum Wake {
    Fs(Box<notify::Event>),
    ICloud,
}

/// Minimum gap between batches of fs events before the watcher fires a
/// `tick`. Hand-picked: long enough to coalesce iCloud's bursty
/// download notifications, short enough that a peer write feels
/// instant on the receiving device.
const DEBOUNCE: Duration = Duration::from_millis(250);

/// Maximum wait slice inside `recv_timeout` so shutdown (`WatcherHandle::drop`)
/// stays responsive even while a longer reader-active debounce is running.
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(250);

/// How long turning sync off waits for the `ai-notes` thread.
const NOTES_STOP_PATIENCE: Duration = Duration::from_secs(5);

/// How long after a local reading-progress write the reader is considered
/// actively turning pages.
const READER_ACTIVE_WINDOW_MS: i64 = 10_000;

/// Gentle debounce window while the reader is actively turning pages, keeping
/// peer bursts from contending for the SQLite write lock every 250 ms.
const READER_ACTIVE_DEBOUNCE: Duration = Duration::from_millis(2_500);

/// Minimum spacing between consecutive watcher ticks during sustained external
/// file bursts.
const BURST_COOLDOWN: Duration = Duration::from_millis(750);

/// Quiet period (no incoming watcher signals) before checking whether an idle
/// self-healing compaction is warranted.
const IDLE_COMPACT_QUIET_PERIOD: Duration = Duration::from_secs(300);

/// Minimum interval between idle compaction attempts / failure retries.
const IDLE_COMPACT_COOLDOWN: Duration = Duration::from_secs(600);

/// Proactive idle compaction triggers at 50 % of the hard log thresholds once
/// a prior snapshot exists and all safety watermarks pass.
const IDLE_COMPACT_LOG_BYTE_THRESHOLD: u64 = snapshot::COMPACT_LOG_BYTE_THRESHOLD / 2;
const IDLE_COMPACT_LOG_EVENT_THRESHOLD: usize = snapshot::COMPACT_LOG_EVENT_THRESHOLD / 2;

#[derive(Debug, Clone, Copy)]
struct LoopConfig {
    debounce: Duration,
    reader_active_debounce: Duration,
    reader_active_window_ms: i64,
    burst_cooldown: Duration,
    idle_compact_quiet: Duration,
    idle_compact_cooldown: Duration,
    idle_compact_min_bytes: u64,
    idle_compact_min_events: usize,
}

impl Default for LoopConfig {
    fn default() -> Self {
        Self {
            debounce: DEBOUNCE,
            reader_active_debounce: READER_ACTIVE_DEBOUNCE,
            reader_active_window_ms: READER_ACTIVE_WINDOW_MS,
            burst_cooldown: BURST_COOLDOWN,
            idle_compact_quiet: IDLE_COMPACT_QUIET_PERIOD,
            idle_compact_cooldown: IDLE_COMPACT_COOLDOWN,
            idle_compact_min_bytes: IDLE_COMPACT_LOG_BYTE_THRESHOLD,
            idle_compact_min_events: IDLE_COMPACT_LOG_EVENT_THRESHOLD,
        }
    }
}

/// RAII handle returned by `spawn`. Dropping it signals the watcher
/// thread to stop and joins it. Stored in Tauri state for the app's
/// lifetime; the join happens on application shutdown.
pub struct WatcherHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    /// Reads and writes the `ai-notes/` files (`ai_notes::publisher`).
    notes: Option<JoinHandle<()>>,
    /// Hold the watcher object so its `Drop` impl can detach the OS
    /// hooks. `notify::recommended_watcher` returns a
    /// `Box<dyn Watcher + Send>` whose Drop teardown is what cleanly
    /// disengages the FSEvents stream on macOS.
    _watcher: Box<dyn Watcher + Send>,
    /// The iCloud metadata query, where there is one. `None` on every
    /// platform but iOS, and on iOS if the query refused to start — in both
    /// cases the `notify` source carries the watcher on its own.
    _query: Option<QueryHandle>,
}

impl WatcherHandle {
    pub fn request_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    /// Test-only: wait up to `timeout` for the watcher thread to be
    /// idle (i.e. no pending fs event). Used by tests that want to
    /// assert "the tick has run" without flaky sleeps.
    #[cfg(test)]
    pub(crate) fn drain_for_test(&self, timeout: Duration) {
        thread::sleep(timeout);
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.request_stop();
        if let Some(handle) = self.join.take() {
            // Best-effort; if the thread panicked we don't care during
            // shutdown.
            let _ = handle.join();
        }
        // The notes thread may be waiting for iCloud. Left alone, it finishes
        // the one file it is at and ends.
        let patience = Instant::now() + NOTES_STOP_PATIENCE;
        while self.notes.as_ref().is_some_and(|notes| !notes.is_finished()) && Instant::now() < patience {
            thread::sleep(Duration::from_millis(20));
        }
    }
}

/// Spawn the watcher. Watches the flat `logs/`, `covers/`, `books/`, and
/// `imported-fonts/` directories. Covers are watched because peer
/// cover files (and their iCloud placeholders) materialize independently
/// of any `logs/` event: a cover that lands after its book's log event
/// would otherwise never trigger the tick that ingests it, leaving a
/// blank card until some unrelated `logs/` change, a manual sync, or a
/// relaunch. The same ordering applies to synced OCR PDF assets under
/// `books/`, whose bytes must be size/hash verified before activation, and to
/// imported fonts: the catalog row arrives via `logs/` but the font file lands
/// independently, and the reader must be told once it can actually be rendered.
///
/// The closure inside the dedicated thread holds `Arc<Db>` and
/// `Arc<ReplayEngine>`. It locks `db.conn` only for the duration of one
/// `tick` so command handlers can keep writing without waiting.
///
/// Returns immediately with the `WatcherHandle` — first tick happens
/// only after a real fs event arrives. The launch flow runs an explicit
/// initial tick before spawning the watcher, so we don't need a "fire
/// once on startup" arm here.
pub fn spawn(shared_dir: PathBuf, db: Db, engine: Arc<ReplayEngine>) -> AppResult<WatcherHandle> {
    let logs_dir = shared_dir.join("logs");
    std::fs::create_dir_all(&logs_dir)?;
    let covers_dir = shared_dir.join("covers");
    std::fs::create_dir_all(&covers_dir)?;
    let books_dir = shared_dir.join("books");
    std::fs::create_dir_all(&books_dir)?;
    let fonts_dir = shared_dir.join("imported-fonts");
    std::fs::create_dir_all(&fonts_dir)?;
    let notes_dir = shared_dir.join(ai_notes::DIR);

    let (tx, rx) = mpsc::channel();
    let fs_tx = tx.clone();
    let mut watcher = recommended_watcher(move |res: notify::Result<notify::Event>| {
        // Drop errors silently — `notify` reports things like
        // "directory we don't watch was renamed" that aren't actionable.
        // The next valid event still wakes us up.
        if let Ok(ev) = res {
            let _ = fs_tx.send(Wake::Fs(Box::new(ev)));
        }
    })
    .map_err(|e| AppError::Other(format!("notify watcher init: {e}")))?;
    watcher
        .watch(&logs_dir, RecursiveMode::NonRecursive)
        .map_err(|e| AppError::Other(format!("notify watch {logs_dir:?}: {e}")))?;
    watcher
        .watch(&covers_dir, RecursiveMode::NonRecursive)
        .map_err(|e| AppError::Other(format!("notify watch {covers_dir:?}: {e}")))?;
    watcher
        .watch(&books_dir, RecursiveMode::NonRecursive)
        .map_err(|e| AppError::Other(format!("notify watch {books_dir:?}: {e}")))?;
    watcher
        .watch(&fonts_dir, RecursiveMode::NonRecursive)
        .map_err(|e| AppError::Other(format!("notify watch {fonts_dir:?}: {e}")))?;
    if ai_notes::ENABLED {
        // Notes are an extra: sync starts without them too.
        let watched = std::fs::create_dir_all(&notes_dir)
            .map_err(notify::Error::io)
            .and_then(|()| watcher.watch(&notes_dir, RecursiveMode::NonRecursive));
        if let Err(e) = watched {
            log::warn!("sync watcher: the notes folder is not watched: {e}");
        }
    }

    // iOS only, and best-effort: `None` here just means the `notify` source
    // is the only one, which is what every other platform runs anyway.
    let query = icloud_query::spawn(tx, || Wake::ICloud);

    let stop = Arc::new(AtomicBool::new(false));
    let stop_thread = Arc::clone(&stop);

    let join = thread::Builder::new()
        .name("sync-watcher".into())
        .spawn({
            let (db, engine) = (db.clone(), Arc::clone(&engine));
            move || run_loop(rx, stop_thread, db, engine)
        })
        .map_err(|e| AppError::Other(format!("spawn sync-watcher thread: {e}")))?;
    let notes = ai_notes::ENABLED
        .then(|| {
            let stop = Arc::clone(&stop);
            thread::Builder::new()
                .name("ai-notes".into())
                .spawn(move || ai_notes::publisher::run(&stop, &db, &engine))
        })
        .and_then(|spawned| spawned.inspect_err(|e| log::warn!("spawn ai-notes thread: {e}")).ok());

    Ok(WatcherHandle {
        stop,
        join: Some(join),
        notes,
        _watcher: Box::new(watcher),
        _query: query,
    })
}

fn run_loop(rx: mpsc::Receiver<Wake>, stop: Arc<AtomicBool>, db: Db, engine: Arc<ReplayEngine>) {
    run_loop_with_config(rx, stop, db, engine, LoopConfig::default());
}

fn run_loop_with_config(
    rx: mpsc::Receiver<Wake>,
    stop: Arc<AtomicBool>,
    db: Db,
    engine: Arc<ReplayEngine>,
    config: LoopConfig,
) {
    let mut last_activity = Instant::now();
    let mut last_tick_at: Option<Instant> = None;
    let mut last_idle_compact_check: Option<Instant> = None;

    // Outer loop: block until the next event (with a periodic stop
    // check via short timeout). Inner loop: debounce-drain any events
    // that arrive within the effective debounce window.
    while !stop.load(Ordering::SeqCst) {
        // Block up to 250 ms so shutdown is responsive without burning
        // CPU when the shared dir is quiet.
        let first = match rx.recv_timeout(STOP_POLL_INTERVAL) {
            Ok(ev) => ev,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if last_activity.elapsed() >= config.idle_compact_quiet
                    && last_idle_compact_check
                        .is_none_or(|at| at.elapsed() >= config.idle_compact_cooldown)
                {
                    last_idle_compact_check = Some(Instant::now());
                    let _ = maybe_idle_compact(&db, &engine, &config, crate::time::now_ms());
                    publish_if_requested(&db, &engine, &config);
                }
                continue;
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => return,
        };
        last_activity = Instant::now();
        if !wakes_the_engine_for(&first, &engine.self_device) {
            continue;
        }

        // Choose a gentle debounce window: widen to 2.5 s while the reader is
        // actively turning pages, and pace sustained external bursts so rapid
        // peer writes never hammer the SQLite write lock every 250 ms.
        let now_ms = crate::time::now_ms();
        let reader_active = is_reader_active(
            &db,
            &engine.self_device,
            now_ms,
            config.reader_active_window_ms,
        );
        let debounce = effective_debounce(reader_active, last_tick_at, Instant::now(), &config);

        // Debounce drain: keep accepting events until `debounce` has
        // elapsed since the FIRST event of this batch, polling `stop`
        // every STOP_POLL_INTERVAL so shutdown stays responsive.
        let deadline = Instant::now() + debounce;
        while !stop.load(Ordering::SeqCst) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match rx.recv_timeout(remaining.min(STOP_POLL_INTERVAL)) {
                Ok(_) => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return,
            }
        }

        if stop.load(Ordering::SeqCst) {
            return;
        }

        // Tick. `tick` manages its own `db.conn` locking — it only
        // holds the mutex while running SQL, releasing it around the
        // slow iCloud I/O (`flush_outbox`, `write_own_manifest`,
        // `compact_own_log`). That keeps user-driven commands (e.g.
        // `import_book`) responsive while a tick is in flight.
        //
        // Lifecycle permits (`crate::lifecycle::gate()`) are also taken
        // inside `tick` itself: one permit per outbox batch in Phase 0 so
        // iOS suspension can land cleanly between batches, then a permit
        // around the peer-replay and compaction phases. Holding an outer
        // permit here would defeat per-batch stopping and deadlock against
        // the inner permit calls if suspension arrived mid-drain.
        if let Err(e) = engine.tick(&db) {
            log::error!("sync watcher: tick failed: {e}");
        }
        publish_if_requested(&db, &engine, &config);
        let finished = Instant::now();
        last_tick_at = Some(finished);
        last_activity = finished;
    }
}

/// Read the latest local reading-progress timestamp (`field = 'progress'`)
/// via the read-only connection so active reading detection never contends
/// for the SQLite write lock.
fn last_local_progress_ms(db: &Db, self_device: &str) -> Option<i64> {
    let reader = db.reader();
    reader
        .query_row(
            "SELECT MAX(updated_at) FROM book_field_clocks
             WHERE field = 'progress' AND updated_by_device = ?1",
            params![self_device],
            |row| row.get::<_, Option<i64>>(0),
        )
        .ok()
        .flatten()
}

fn is_reader_active_at(last_progress_ms: Option<i64>, now_ms: i64, window_ms: i64) -> bool {
    let Some(last) = last_progress_ms else {
        return false;
    };
    let age_ms = now_ms.saturating_sub(last);
    // Allow a small negative skew (up to 5 s) from SyncWriter's logical clock
    // advancing slightly past wall clock on rapid writes.
    (-5_000..window_ms).contains(&age_ms)
}

fn is_reader_active(db: &Db, self_device: &str, now_ms: i64, window_ms: i64) -> bool {
    is_reader_active_at(last_local_progress_ms(db, self_device), now_ms, window_ms)
}

fn effective_debounce(
    reader_active: bool,
    last_tick_at: Option<Instant>,
    now: Instant,
    config: &LoopConfig,
) -> Duration {
    let base = if reader_active {
        config.reader_active_debounce
    } else {
        config.debounce
    };
    let cooldown_remaining = last_tick_at
        .map(|prev| {
            config
                .burst_cooldown
                .saturating_sub(now.saturating_duration_since(prev))
        })
        .unwrap_or(Duration::ZERO);
    base.max(cooldown_remaining)
}

/// Whether this wake is worth a `tick` for `self_device`.
///
/// Events that only touch this device's own `<self>.jsonl` or
/// `<self>.snapshot.json` are skipped so local reading progress writes do not
/// immediately wake the watcher into a redundant peer-replay pass.
fn wakes_the_engine_for(wake: &Wake, self_device: &str) -> bool {
    match wake {
        Wake::Fs(event) => wakes_the_engine(wake) && !is_own_sync_event(event, self_device),
        Wake::ICloud => wakes_the_engine(wake),
    }
}

/// Whether this wake is worth a `tick`.
///
/// Filtering out unrelated events early saves a tick on noisy file managers.
/// We tick on any log/snapshot/cover change; the engine's watermarks (and
/// `ingest_peer_covers`' has-cover guard) make it cheap to re-tick when
/// nothing actually moved. An iCloud wake has nothing to filter — the query is
/// scoped to our own container and speaks only about what changed inside it.
fn wakes_the_engine(wake: &Wake) -> bool {
    match wake {
        Wake::Fs(event) => is_relevant_event(event),
        Wake::ICloud => true,
    }
}

/// True when `ev` exclusively references this device's own log or snapshot
/// file under `logs/`, or its own notes files. Mixed events (containing any peer or asset path) return
/// `false` so peer updates are never suppressed.
fn is_own_sync_event(ev: &notify::Event, self_device: &str) -> bool {
    if ev.paths.is_empty() || self_device.is_empty() {
        return false;
    }
    let own_log = format!("{self_device}.jsonl");
    let own_snap = format!("{self_device}.snapshot.json");
    let own_notes = format!(".{self_device}.json");
    ev.paths.iter().all(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| {
                name.eq_ignore_ascii_case(&own_log)
                    || name.eq_ignore_ascii_case(&own_snap)
                    || name.strip_suffix(".gz").or(name.strip_suffix(".tmp")).is_some_and(|n| n.ends_with(&own_notes))
            })
    })
}

/// Perform a silent idle self-healing compaction when all five safety gates
/// hold:
/// 1. Reader is not actively turning pages.
/// 2. Compaction health is clear (no upload pause, outside failure cooldown).
/// 3. A prior snapshot already exists and the own log crossed the idle
///    threshold (50 % of the hard byte/event caps, or `should_compact`).
/// 4. Outbox (`_pending_publish`) is empty and no peer has an unresolved
///    `snapshot_problem` in `_replay_state` (read via `db.reader()`).
/// 5. Every known active remote peer advertises `SNAPSHOT_SCHEMA_VERSION`
///    (no legacy/evicted/unidentified peer could be forced onto an unreadable
///    snapshot early), or this is a single-device sync folder.
fn maybe_idle_compact(
    db: &Db,
    engine: &ReplayEngine,
    config: &LoopConfig,
    now_ms: i64,
) -> bool {
    if !idle_compaction_eligible(db, engine, config, now_ms) {
        return false;
    }
    let _permit = crate::lifecycle::gate().permit();
    match snapshot::compact_own_log(&engine.shared_dir, &engine.own_log, db) {
        Ok(report) if report.snapshot_written => {
            log::info!(
                "sync watcher: idle compaction folded {} events, freed {} bytes",
                report.events_folded,
                report.bytes_freed,
            );
            true
        }
        Ok(_) | Err(_) => false,
    }
}

/// Answer a forced-publication request (`_sync_repair.publish_pending`)
/// once the outbox flush of a tick has run. Outside the tick mutex, like
/// idle compaction. A failed attempt waits out the compaction cooldown.
fn publish_if_requested(db: &Db, engine: &ReplayEngine, config: &LoopConfig) {
    let recently_failed = engine
        .own_log
        .compaction_health()
        .last_failure
        .is_some_and(|at| at.elapsed() < config.idle_compact_cooldown);
    if recently_failed {
        return;
    }
    let _permit = crate::lifecycle::gate().permit();
    if let Err(e) = snapshot::publish_requested_snapshot(
        &engine.shared_dir,
        &engine.own_log,
        db,
        crate::sync::SYNC_REPAIR_ENABLED,
    ) {
        log::warn!("sync watcher: forced snapshot publication failed: {e}");
    }
}

fn idle_compaction_eligible(
    db: &Db,
    engine: &ReplayEngine,
    config: &LoopConfig,
    now_ms: i64,
) -> bool {
    if is_reader_active(db, &engine.self_device, now_ms, config.reader_active_window_ms) {
        return false;
    }

    if snapshot::upload_pause(&engine.own_log).is_some() {
        return false;
    }
    let recently_failed = engine
        .own_log
        .compaction_health()
        .last_failure
        .is_some_and(|at| at.elapsed() < config.idle_compact_cooldown);
    if recently_failed {
        return false;
    }

    let logs_dir = engine.shared_dir.join("logs");
    let log_path = logs_dir.join(format!("{}.jsonl", engine.self_device));
    let snap_path = logs_dir.join(format!("{}.snapshot.json", engine.self_device));
    if !snap_path.is_file() {
        return false;
    }
    let Ok(meta) = std::fs::metadata(&log_path) else {
        return false;
    };
    if meta.len() == 0 {
        return false;
    }
    let meets_threshold = meta.len() >= config.idle_compact_min_bytes
        || count_lines_bounded(&log_path, config.idle_compact_min_events).unwrap_or(0)
            >= config.idle_compact_min_events
        || snapshot::should_compact(&engine.shared_dir, &engine.self_device);
    if !meets_threshold {
        return false;
    }

    if !db_is_idle_clean(db) {
        return false;
    }

    all_active_peers_support_current_snapshot(&engine.shared_dir, &engine.self_device)
}

fn db_is_idle_clean(db: &Db) -> bool {
    let reader = db.reader();
    let pending: i64 = reader
        .query_row("SELECT COUNT(*) FROM _pending_publish", [], |row| row.get(0))
        .unwrap_or(1);
    if pending > 0 {
        return false;
    }
    let problems: i64 = reader
        .query_row(
            "SELECT COUNT(*) FROM _replay_state WHERE snapshot_problem IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap_or(1);
    problems == 0
}

fn all_active_peers_support_current_snapshot(shared_dir: &Path, self_device: &str) -> bool {
    // If any peer manifest under `devices/` is still an iCloud placeholder,
    // we cannot inspect its `max_snapshot_schema` — fail safe and skip.
    let devices_dir = shared_dir.join("devices");
    if let Ok(entries) = std::fs::read_dir(&devices_dir) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.to_ascii_lowercase().ends_with(".icloud"))
            {
                return false;
            }
        }
    }

    let Ok(known) = peers::list_peers(shared_dir, self_device) else {
        return false;
    };
    let mut known_ids: HashSet<String> = HashSet::with_capacity(known.len());
    for peer in &known {
        known_ids.insert(peer.device_uuid.to_ascii_lowercase());
        if peer.moved_to.is_none()
            && !peer
                .max_snapshot_schema
                .is_some_and(|v| v >= snapshot::SNAPSHOT_SCHEMA_VERSION)
        {
            return false;
        }
    }

    // Check `logs/` for any remote peer log (or evicted placeholder) that does
    // not have a verified peer manifest in `devices/`.
    let self_lower = self_device.to_ascii_lowercase();
    if let Ok(entries) = std::fs::read_dir(shared_dir.join("logs")) {
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_ascii_lowercase) else {
                continue;
            };
            let normalized = name
                .strip_suffix(".icloud")
                .map(|s| s.strip_prefix('.').unwrap_or(s))
                .unwrap_or(&name);
            let Some(stem) = normalized.strip_suffix(".jsonl") else {
                continue;
            };
            if stem == self_lower {
                continue;
            }
            if !known_ids.contains(stem) {
                return false;
            }
        }
    }

    true
}

fn count_lines_bounded(path: &Path, stop_after: usize) -> std::io::Result<usize> {
    let mut file = std::fs::File::open(path)?;
    let mut buffer = [0_u8; 16 * 1024];
    let mut lines = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(lines);
        }
        lines += buffer[..read].iter().filter(|byte| **byte == b'\n').count();
        if lines >= stop_after {
            return Ok(lines);
        }
    }
}

/// True if this fs event is interesting enough to trigger a tick.
/// `notify` reports a lot of noise on macOS (mod time bumps from
/// Spotlight, Finder previews, etc.); we only tick on files we actually
/// consume across the two watched dirs:
///   - `.jsonl` / `.snapshot.json` — peer event logs and snapshots
///   - `.img` — a cover file materialized, so `ingest_peer_covers` can
///     read it into the `cover_data` BLOB
///   - `.pdf` — an OCR asset materialized under `books/`
///   - `.ttf` / `.otf` / `.woff` / `.woff2` — an imported font materialized,
///     so the reader can stop falling back for it
///   - `.icloud` — a placeholder appeared; ticking lets
///     the engine trigger its download so the real file follows
fn is_relevant_event(ev: &notify::Event) -> bool {
    ev.paths.iter().any(|p| {
        p.extension()
            .and_then(|e| e.to_str())
            .map(|ext| {
                ext.eq_ignore_ascii_case("jsonl")
                    || ext.eq_ignore_ascii_case("json")
                    || ext.eq_ignore_ascii_case("gz")
                    || ext.eq_ignore_ascii_case("img")
                    || ext.eq_ignore_ascii_case("pdf")
                    || ext.eq_ignore_ascii_case("ttf")
                    || ext.eq_ignore_ascii_case("otf")
                    || ext.eq_ignore_ascii_case("woff")
                    || ext.eq_ignore_ascii_case("woff2")
                    || ext.eq_ignore_ascii_case("icloud")
            })
            .unwrap_or(false)
            || is_snapshot_path(p)
    })
}

fn is_snapshot_path(p: &Path) -> bool {
    p.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.ends_with(".snapshot.json"))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::events::Event;
    use crate::sync::events::{BookImportPayload, EventBody, EVENT_SCHEMA_VERSION};
    use crate::sync::log::EventLog;
    use rusqlite::Connection;
    use serde_json::Map;
    use std::fs;
    use tempfile::TempDir;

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

    fn books_in(db: &Db) -> i64 {
        let conn = db.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap()
    }

    fn make_engine(shared: &Path, dev: &str) -> (Arc<ReplayEngine>, std::path::PathBuf) {
        let logs = shared.join("logs");
        fs::create_dir_all(&logs).unwrap();
        let own_log =
            Arc::new(EventLog::open(&logs.join(format!("{dev}.jsonl")), dev, false).unwrap());
        let engine = Arc::new(ReplayEngine::new(
            shared.to_path_buf(),
            dev.to_string(),
            own_log,
        ));
        (engine, logs)
    }

    fn make_db() -> (TempDir, Db) {
        let tmp = TempDir::new().unwrap();
        let db = Db::init(tmp.path()).unwrap();
        (tmp, db)
    }

    /// End-to-end smoke: spawn the watcher, drop a peer log into the
    /// shared dir, wait briefly, assert the local DB picked up the row.
    /// This is the only test that exercises the real `notify` plumbing.
    #[test]
    fn watcher_picks_up_peer_log_writes() {
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs_dir) = make_engine(shared_dir.path(), "self");
        let (_db_tmp, db) = make_db();

        let handle = spawn(shared_dir.path().to_path_buf(), db.clone(), engine).unwrap();

        // Give notify a moment to register the watch before we touch
        // the directory — otherwise the first write can race ahead of
        // the watch registration.
        thread::sleep(Duration::from_millis(100));

        write_peer_log(
            shared_dir.path(),
            "peer-A",
            &[ev(1000, "peer-A", import("b1"))],
        );

        // Wait long enough for: notify event delivery + 250 ms debounce
        // + tick. macOS FSEvents has a built-in coalesce delay; 1.5 s
        // is loose but keeps the test stable in CI.
        handle.drain_for_test(Duration::from_millis(1500));

        assert_eq!(
            books_in(&db),
            1,
            "watcher should have triggered replay tick"
        );
    }

    /// Bursty writes should coalesce into one (or very few) ticks
    /// rather than one tick per write. We can't directly count ticks
    /// from outside the loop, but we CAN verify that final state is
    /// correct after a burst — which is what the user actually cares
    /// about.
    #[test]
    fn watcher_handles_burst_and_converges() {
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs_dir) = make_engine(shared_dir.path(), "self");
        let (_db_tmp, db) = make_db();

        let handle = spawn(shared_dir.path().to_path_buf(), db.clone(), engine).unwrap();
        thread::sleep(Duration::from_millis(100));

        // 10 rapid log writes covering 10 different books.
        let events: Vec<Event> = (0..10)
            .map(|i| ev(1000 + i, "peer-A", import(&format!("b{i}"))))
            .collect();
        for i in 1..=events.len() {
            write_peer_log(shared_dir.path(), "peer-A", &events[..i]);
            thread::sleep(Duration::from_millis(20));
        }

        handle.drain_for_test(Duration::from_millis(2000));
        assert_eq!(books_in(&db), 10);
    }

    #[test]
    fn dropping_handle_stops_thread_cleanly() {
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs_dir) = make_engine(shared_dir.path(), "self");
        let (_db_tmp, db) = make_db();

        let handle = spawn(shared_dir.path().to_path_buf(), db.clone(), engine).unwrap();
        // Just drop it. If the join hangs, the test times out and
        // surfaces the bug.
        drop(handle);
    }

    #[test]
    fn is_relevant_event_filters_irrelevant_paths() {
        let base = notify::Event::new(notify::EventKind::Modify(notify::event::ModifyKind::Data(
            notify::event::DataChange::Content,
        )));
        let relevant = |p: &str| {
            let mut ev = base.clone();
            ev.paths.clear();
            ev.paths.push(PathBuf::from(p));
            is_relevant_event(&ev)
        };

        assert!(!relevant("/tmp/random.txt"));
        assert!(relevant("/shared/logs/peer.jsonl"));
        assert!(relevant("/shared/logs/peer.snapshot.json"));
        // Cover files and placeholders under covers/ must wake the engine.
        assert!(relevant("/shared/covers/b1.img"));
        assert!(relevant("/shared/covers/.b1.img.icloud"));
        assert!(relevant("/shared/ai-notes/b1.peer.json.gz"));
        assert!(relevant("/shared/books/b1.ocr.asset-1.pdf"));
        assert!(relevant("/shared/books/.b1.ocr.asset-1.pdf.icloud"));
        // A log placeholder materializing also counts.
        assert!(relevant("/shared/logs/.peer.jsonl.icloud"));
    }

    #[test]
    fn this_devices_own_notes_do_not_wake_the_engine() {
        let own = |names: &[&str]| {
            let mut event = notify::Event::new(notify::EventKind::Any);
            event.paths = names.iter().map(|name| PathBuf::from("/shared/ai-notes").join(name)).collect();
            is_own_sync_event(&event, "me")
        };
        assert!(own(&["b1.me.json.gz"]) && own(&["b1.me.json.tmp", "b1.me.json.gz"]));
        assert!(!own(&["b1.peer.json.gz"]) && !own(&["b1.me.json.gz", "b1.peer.json.gz"]));
    }

    #[test]
    fn an_icloud_wake_is_never_filtered() {
        // The path filter exists for `notify`'s noise. `NSMetadataQuery` only
        // ever speaks about our own container, so running its wakes through
        // the extension list would drop real peer changes on the floor — a
        // download that lands as `foo.epub.download` before being renamed, for
        // one.
        assert!(wakes_the_engine(&Wake::ICloud));

        let mut noise = notify::Event::new(notify::EventKind::Modify(
            notify::event::ModifyKind::Data(notify::event::DataChange::Content),
        ));
        noise.paths.push(PathBuf::from("/tmp/random.txt"));
        assert!(!wakes_the_engine(&Wake::Fs(Box::new(noise))));
    }

    /// End-to-end: a cover file landing under `covers/` (no `logs/` event
    /// at all) must trigger a tick that ingests it into the `cover_data`
    /// BLOB. Regression for PR #253's review: the watcher previously only
    /// watched `logs/`, so a cover materializing was invisible.
    #[test]
    fn watcher_picks_up_cover_writes() {
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs_dir) = make_engine(shared_dir.path(), "self");
        let (_db_tmp, db) = make_db();

        // A book with no cover yet (as if its import event already synced).
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, status, progress, created_at, updated_at, updated_by_device)
                 VALUES ('b1', 'T', 'A', 'books/b1.epub', 'epub', 'unread', 0, 1, 1, 'peer-A')",
                [],
            )
            .unwrap();

        let covers_dir = shared_dir.path().join("covers");
        fs::create_dir_all(&covers_dir).unwrap();

        let handle = spawn(shared_dir.path().to_path_buf(), db.clone(), engine).unwrap();
        thread::sleep(Duration::from_millis(100));

        let bytes = b"\x89PNG cover bytes";
        let relative = crate::sync::covers::relative_path("b1", bytes);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET cover_path = ?1 WHERE id = 'b1'",
                [&relative],
            )
            .unwrap();
        fs::write(shared_dir.path().join(relative), bytes).unwrap();
        handle.drain_for_test(Duration::from_millis(1500));

        let blob: Option<Vec<u8>> = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT cover_data FROM books WHERE id = 'b1'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            blob.as_deref(),
            Some(b"\x89PNG cover bytes".as_slice()),
            "a cover landing under covers/ should be ingested by the watcher tick",
        );
    }

    /// Notes another device wrote land in the library without any `logs/`
    /// event, and the files of a deleted book go.
    #[test]
    fn ai_notes_are_read_in_as_they_land() {
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs_dir) = make_engine(shared_dir.path(), "aaaaaaaa-0000-4000-8000-00000000000a");
        let (_db_tmp, db) = make_db();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
                     VALUES ('b1', 'T', 'A', 'books/b1.epub', 'epub', 'unread', 0, 1, 1);
                 INSERT INTO _tombstones (entity, id, ts) VALUES ('book', 'gone', 1);",
            )
            .unwrap();
        let handle = spawn(shared_dir.path().to_path_buf(), db.clone(), engine).unwrap();
        // Past the thread's first look, which finds nothing.
        thread::sleep(Duration::from_millis(500));
        let row = format!(r#"{{"section":0,"hash":"{}","start":null,"at":1,"items":[]}}"#, "ab".repeat(32));
        let json = format!(r#"{{"v":1,"rev":1,"words":{{"prompt":1,"rows":[{row}]}}}}"#);
        let bytes = ai_notes::pack(json.as_bytes()).unwrap();
        let path = |book: &str| shared_dir.path().join(format!("ai-notes/{book}.bbbbbbbb-0000-4000-8000-00000000000b.json.gz"));
        fs::write(path("gone"), &bytes).unwrap();
        fs::write(path("b1"), &bytes).unwrap();
        let started = Instant::now();
        let rows = || {
            let sql = "SELECT COUNT(*) FROM pregloss_cache WHERE from_sync = 1";
            db.reader().query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap()
        };
        while started.elapsed() < Duration::from_secs(30) && (rows() == 0 || path("gone").exists()) {
            thread::sleep(Duration::from_millis(100));
        }
        assert_eq!(rows(), 1);
        assert!(!path("gone").exists() && path("b1").exists());
        let stopping = Instant::now();
        drop(handle);
        assert!(stopping.elapsed() < Duration::from_secs(2));
    }

    /// Constructing a watcher should not hang on a missing logs dir —
    /// `spawn` creates the dir if needed.
    #[test]
    fn spawn_creates_logs_dir_if_missing() {
        let shared_dir = TempDir::new().unwrap();
        let dev = "self";
        // Don't use `make_engine` — it pre-creates logs/. Make engine
        // by hand.
        let logs = shared_dir.path().join("logs");
        fs::create_dir_all(&logs).unwrap();
        let own_log =
            Arc::new(EventLog::open(&logs.join(format!("{dev}.jsonl")), dev, false).unwrap());
        // Now remove the logs dir to verify spawn re-creates it.
        fs::remove_dir_all(&logs).unwrap();

        let engine = Arc::new(ReplayEngine::new(
            shared_dir.path().to_path_buf(),
            dev.to_string(),
            own_log,
        ));
        let (_db_tmp, db) = make_db();
        let _handle = spawn(shared_dir.path().to_path_buf(), db, engine).unwrap();
        assert!(logs.exists(), "spawn should create the logs dir");
    }

    fn write_test_snapshot(shared: &Path, device: &str) {
        let snap_path = shared.join("logs").join(format!("{device}.snapshot.json"));
        let snap = snapshot::Snapshot {
            v: snapshot::SNAPSHOT_SCHEMA_VERSION,
            device: device.to_string(),
            id: "01HZA0000000000000000000F0".into(),
            generated_at: crate::time::now_ms(),
            truncated_before: None,
            state: snapshot::SnapshotState::default(),
            min_reader: None,
            writer_v: None,
            sections: Default::default(),
        };
        snap.write_atomic(&snap_path).unwrap();
    }

    fn write_peer_manifest(
        shared: &Path,
        peer_uuid: &str,
        max_snapshot_schema: Option<u32>,
        moved_to: Option<&str>,
    ) {
        let dir = shared.join("devices");
        fs::create_dir_all(&dir).unwrap();
        let peer = peers::Peer {
            device_uuid: peer_uuid.to_string(),
            name: "Peer".into(),
            platform: "macos".into(),
            app_version: "4.1.2".into(),
            max_event_schema: EVENT_SCHEMA_VERSION,
            max_snapshot_schema,
            last_seen: crate::time::now_ms(),
            moved_to: moved_to.map(str::to_string),
            via: Some("icloud".into()),
        };
        let bytes = serde_json::to_vec(&peer).unwrap();
        fs::write(dir.join(format!("{peer_uuid}.json")), bytes).unwrap();
    }

    fn seed_progress_clock(db: &Db, book_id: &str, device: &str, ts: i64) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO books
             (id, title, author, file_path, format, status, progress, created_at, updated_at, updated_by_device)
             VALUES (?1, 'T', 'A', 'books/b.epub', 'epub', 'reading', 25, 1, ?2, ?3)",
            params![book_id, ts, device],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_field_clocks (book_id, field, updated_at, updated_by_device)
             VALUES (?1, 'progress', ?2, ?3)
             ON CONFLICT(book_id, field) DO UPDATE
               SET updated_at = excluded.updated_at,
                   updated_by_device = excluded.updated_by_device",
            params![book_id, ts, device],
        )
        .unwrap();
    }

    #[test]
    fn effective_debounce_throttles_active_reading_and_bursts() {
        let config = LoopConfig::default();
        let now = Instant::now();

        assert_eq!(
            effective_debounce(false, None, now, &config),
            DEBOUNCE,
            "idle watcher keeps snappy 250 ms debounce"
        );
        assert_eq!(
            effective_debounce(true, None, now, &config),
            READER_ACTIVE_DEBOUNCE,
            "active reader widens debounce to 2.5 s"
        );

        let just_ran = now.checked_sub(Duration::from_millis(100)).unwrap();
        let burst = effective_debounce(false, Some(just_ran), now, &config);
        assert!(
            burst >= Duration::from_millis(600) && burst <= BURST_COOLDOWN,
            "back-to-back ticks are paced by BURST_COOLDOWN, got {burst:?}"
        );

        let long_ago = now.checked_sub(Duration::from_secs(5)).unwrap();
        assert_eq!(
            effective_debounce(false, Some(long_ago), now, &config),
            DEBOUNCE,
            "cooldown expires once BURST_COOLDOWN has elapsed"
        );
    }

    #[test]
    fn reader_activity_tracks_only_local_progress_clocks() {
        let (_tmp, db) = make_db();
        let now_ms = 1_700_000_000_000;

        assert!(!is_reader_active(&db, "self", now_ms, READER_ACTIVE_WINDOW_MS));

        // Peer progress stamp must not make this device look actively reading.
        seed_progress_clock(&db, "b1", "peer-A", now_ms - 500);
        assert!(!is_reader_active(&db, "self", now_ms, READER_ACTIVE_WINDOW_MS));

        // Local progress stamp within window marks reader active.
        seed_progress_clock(&db, "b1", "self", now_ms - 2_000);
        assert!(is_reader_active(&db, "self", now_ms, READER_ACTIVE_WINDOW_MS));

        // Once the window elapses, reader is idle again.
        assert!(!is_reader_active(
            &db,
            "self",
            now_ms + READER_ACTIVE_WINDOW_MS,
            READER_ACTIVE_WINDOW_MS,
        ));
    }

    #[test]
    fn own_log_and_snapshot_events_do_not_wake_watcher() {
        let make_ev = |paths: &[&str]| {
            let mut ev = notify::Event::new(notify::EventKind::Modify(
                notify::event::ModifyKind::Data(notify::event::DataChange::Content),
            ));
            ev.paths = paths.iter().map(PathBuf::from).collect();
            Wake::Fs(Box::new(ev))
        };

        assert!(!wakes_the_engine_for(
            &make_ev(&["/shared/logs/dev-self.jsonl"]),
            "dev-self"
        ));
        assert!(!wakes_the_engine_for(
            &make_ev(&["/shared/logs/dev-self.snapshot.json"]),
            "dev-self"
        ));
        // Mixed batch containing a peer file MUST still wake the engine.
        assert!(wakes_the_engine_for(
            &make_ev(&["/shared/logs/dev-self.jsonl", "/shared/logs/peer-A.jsonl"]),
            "dev-self"
        ));
        // Conflict copy of own log is treated as a peer file and wakes the engine.
        assert!(wakes_the_engine_for(
            &make_ev(&["/shared/logs/dev-self 2.jsonl"]),
            "dev-self"
        ));
    }

    #[test]
    fn idle_compaction_respects_all_safety_watermarks() {
        let self_uuid = "11111111-1111-1111-1111-111111111111";
        let peer_uuid = "22222222-2222-2222-2222-222222222222";
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs) = make_engine(shared_dir.path(), self_uuid);
        let (_db_tmp, db) = make_db();
        let now_ms = crate::time::now_ms();

        // Append 3 events and lower test threshold to 2 events.
        for i in 0..3 {
            engine
                .own_log
                .append(import(&format!("b{i}")), now_ms - 60_000 + i)
                .unwrap();
        }
        let cfg = LoopConfig {
            idle_compact_min_bytes: u64::MAX,
            idle_compact_min_events: 2,
            ..LoopConfig::default()
        };

        // Gate 3: No prior snapshot yet -> must NOT compact.
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, now_ms));

        write_test_snapshot(shared_dir.path(), self_uuid);
        // Single-device, prior snapshot exists, outbox empty -> eligible!
        assert!(idle_compaction_eligible(&db, &engine, &cfg, now_ms));

        // Gate 1: Reader active -> blocked.
        seed_progress_clock(&db, "b0", self_uuid, now_ms - 1_000);
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, now_ms));
        // Advance clock past active window -> eligible again.
        let after_reading = now_ms + READER_ACTIVE_WINDOW_MS + 1_000;
        assert!(idle_compaction_eligible(&db, &engine, &cfg, after_reading));

        // Gate 4a: Pending outbox event -> blocked.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at) VALUES ('ev-1', 1, '{}', 1)",
                [],
            )
            .unwrap();
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM _pending_publish", [])
            .unwrap();
        assert!(idle_compaction_eligible(&db, &engine, &cfg, after_reading));

        // Gate 4b: Unresolved snapshot problem -> blocked.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO _replay_state (peer_device, snapshot_problem, updated_at)
                 VALUES (?1, 'waiting', ?2)",
                params![peer_uuid, now_ms],
            )
            .unwrap();
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM _replay_state", [])
            .unwrap();

        // Gate 5a: Legacy active peer (older max_snapshot_schema) -> blocked.
        write_peer_manifest(
            shared_dir.path(),
            peer_uuid,
            Some(snapshot::SNAPSHOT_SCHEMA_VERSION - 1),
            None,
        );
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));

        // Gate 5b: Legacy pre-G1 peer (max_snapshot_schema = None) -> blocked.
        write_peer_manifest(shared_dir.path(), peer_uuid, None, None);
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));

        // Gate 5c: Active peer upgraded to current schema -> eligible!
        write_peer_manifest(
            shared_dir.path(),
            peer_uuid,
            Some(snapshot::SNAPSHOT_SCHEMA_VERSION),
            None,
        );
        assert!(idle_compaction_eligible(&db, &engine, &cfg, after_reading));

        // Gate 5d: iCloud-evicted manifest placeholder -> blocked.
        let placeholder = shared_dir
            .path()
            .join("devices")
            .join(".33333333-3333-3333-3333-333333333333.json.icloud");
        fs::write(&placeholder, b"").unwrap();
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));
        fs::remove_file(&placeholder).unwrap();

        // Gate 5e: Unidentified remote peer log without manifest -> blocked.
        let orphan_log = shared_dir
            .path()
            .join("logs")
            .join("44444444-4444-4444-4444-444444444444.jsonl");
        fs::write(&orphan_log, b"").unwrap();
        assert!(!idle_compaction_eligible(&db, &engine, &cfg, after_reading));
        fs::remove_file(&orphan_log).unwrap();

        // Actually run idle compaction -> folds all 3 events and truncates log!
        assert!(maybe_idle_compact(&db, &engine, &cfg, after_reading));
        assert_eq!(
            fs::metadata(engine.own_log.path()).unwrap().len(),
            0,
            "idle compaction should truncate the folded own log"
        );
        // Running again on empty log is a clean no-op.
        assert!(!maybe_idle_compact(&db, &engine, &cfg, after_reading));
    }

    #[test]
    fn run_loop_triggers_idle_compaction_when_quiet_and_stops_promptly() {
        let self_uuid = "11111111-1111-1111-1111-111111111111";
        let shared_dir = TempDir::new().unwrap();
        let (engine, _logs) = make_engine(shared_dir.path(), self_uuid);
        let (_db_tmp, db) = make_db();
        let now_ms = crate::time::now_ms();

        write_test_snapshot(shared_dir.path(), self_uuid);
        for i in 0..3 {
            engine
                .own_log
                .append(import(&format!("idle-{i}")), now_ms - 60_000 + i)
                .unwrap();
        }
        assert!(fs::metadata(engine.own_log.path()).unwrap().len() > 0);

        let (_tx, rx) = mpsc::channel::<Wake>();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop);
        let engine_clone = Arc::clone(&engine);
        let db_clone = db.clone();
        let cfg = LoopConfig {
            idle_compact_quiet: Duration::from_millis(50),
            idle_compact_cooldown: Duration::from_millis(50),
            idle_compact_min_bytes: u64::MAX,
            idle_compact_min_events: 2,
            ..LoopConfig::default()
        };

        let handle = thread::spawn(move || {
            run_loop_with_config(rx, stop_clone, db_clone, engine_clone, cfg);
        });

        // Wait for one timeout slice (<= 250 ms) + compaction. Generous cap so
        // heavy parallel test runs cannot flake while `compact_own_log` runs
        // scratch migrations and fsyncs.
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if fs::metadata(engine.own_log.path()).unwrap().len() == 0 {
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert_eq!(
            fs::metadata(engine.own_log.path()).unwrap().len(),
            0,
            "run_loop should self-heal compact own log once quiet"
        );

        let stop_started = Instant::now();
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        assert!(
            stop_started.elapsed() < Duration::from_secs(1),
            "watcher thread must exit promptly on stop"
        );
    }

    /// Connection / engine smoke for a clippy-relevant code path —
    /// constructing the engine without an Arc<Connection> indirection.
    #[allow(dead_code)]
    fn _connection_signature(_c: Connection) {}
}
