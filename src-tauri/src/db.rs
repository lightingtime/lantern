use rusqlite::{params, Connection};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LockResult, Mutex, MutexGuard, Once, TryLockError, TryLockResult};
use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};

/// Filename of the SQLite materialized view inside the app data directory.
pub const DB_FILE_NAME: &str = "lantern.db";

/// True when `dir` already holds a library. Callers use this to decide
/// whether a data directory is occupied.
pub fn library_exists_in(dir: &Path) -> bool {
    dir.join(DB_FILE_NAME).is_file()
}

/// The schema version this build migrates a database up to. A database
/// stamped with a higher one was written by a newer Lantern.
pub fn latest_schema_version() -> i64 {
    MIGRATIONS.last().map_or(0, |(version, _)| *version)
}

const MIGRATIONS: &[(i64, &str)] = &[
    (1, include_str!("../migrations/001_init.sql")),
    (2, include_str!("../migrations/002_vocab.sql")),
    (3, include_str!("../migrations/003_chats.sql")),
    (4, include_str!("../migrations/004_pdf_support.sql")),
    (
        5,
        include_str!("../migrations/005_collection_sort_order.sql"),
    ),
    (6, include_str!("../migrations/006_translations.sql")),
    (7, include_str!("../migrations/007_book_settings.sql")),
    (8, include_str!("../migrations/008_drop_book_settings.sql")),
    (
        9,
        include_str!("../migrations/009_normalize_timestamps.sql"),
    ),
    (10, include_str!("../migrations/010_replay_state.sql")),
    (
        11,
        include_str!("../migrations/011_lww_tiebreak_and_outbox.sql"),
    ),
    (
        12,
        include_str!("../migrations/012_vocab_context_explanation.sql"),
    ),
    (13, include_str!("../migrations/013_covers_in_db.sql")),
    (14, include_str!("../migrations/014_lookup_history.sql")),
    (15, include_str!("../migrations/015_ai_profiles.sql")),
    (
        16,
        include_str!("../migrations/016_book_source_formats.sql"),
    ),
    (17, include_str!("../migrations/017_vocab_srs.sql")),
    (
        18,
        include_str!("../migrations/018_book_source_metadata.sql"),
    ),
    (19, include_str!("../migrations/019_vocab_fsrs.sql")),
    (
        20,
        include_str!("../migrations/020_text_reader_preparation.sql"),
    ),
    (21, include_str!("../migrations/021_learning_tools.sql")),
    (
        22,
        include_str!("../migrations/022_marker_styles_and_fonts.sql"),
    ),
    (23, include_str!("../migrations/023_ai_grounding.sql")),
    (
        24,
        include_str!("../migrations/024_ai_vector_retrieval.sql"),
    ),
    (25, include_str!("../migrations/025_index_management.sql")),
    (26, include_str!("../migrations/026_ai_spoiler_guard.sql")),
    (27, include_str!("../migrations/027_word_forms.sql")),
    (28, include_str!("../migrations/028_book_assets.sql")),
    (
        29,
        include_str!("../migrations/029_ai_reasoning_effort.sql"),
    ),
    (30, include_str!("../migrations/030_speech_voice_hints.sql")),
    (
        31,
        include_str!("../migrations/031_syncable_custom_fonts.sql"),
    ),
    (
        32,
        include_str!("../migrations/032_normalize_empty_highlight_notes.sql"),
    ),
    (33, include_str!("../migrations/033_reading_stats.sql")),
    (
        34,
        include_str!("../migrations/034_lookup_records_word_recency.sql"),
    ),
    (
        35,
        include_str!("../migrations/035_retire_highlight_notes.sql"),
    ),
    (36, include_str!("../migrations/036_ai_usage.sql")),
    (37, include_str!("../migrations/037_reading_behavior.sql")),
    (38, include_str!("../migrations/038_mastery.sql")),
    (39, include_str!("../migrations/039_mastery_scoring.sql")),
    (40, include_str!("../migrations/040_annotation_indexes.sql")),
    (41, include_str!("../migrations/041_book_difficulty.sql")),
    (42, include_str!("../migrations/042_level_observation.sql")),
    (
        43,
        include_str!("../migrations/043_pending_book_reviews.sql"),
    ),
    (44, include_str!("../migrations/044_vocab_watchlist.sql")),
    (
        45,
        include_str!("../migrations/045_followup_difficulty.sql"),
    ),
    (46, include_str!("../migrations/046_local_calibration.sql")),
    (
        47,
        include_str!("../migrations/047_review_pile_curation.sql"),
    ),
    (48, include_str!("../migrations/048_explanations.sql")),
    (49, include_str!("../migrations/049_ai_request_counts.sql")),
    (
        50,
        include_str!("../migrations/050_contextual_retrieval.sql"),
    ),
    (51, include_str!("../migrations/051_fts_context_column.sql")),
    (
        52,
        include_str!("../migrations/052_epub_source_metadata.sql"),
    ),
    (
        53,
        include_str!("../migrations/053_context_lines_one_switch.sql"),
    ),
    (
        54,
        include_str!("../migrations/054_auto_highlight_dismissals.sql"),
    ),
    (
        55,
        include_str!("../migrations/055_level_word_classifications.sql"),
    ),
    (56, include_str!("../migrations/056_user_profile.sql")),
    (
        57,
        include_str!("../migrations/057_book_difficulty_sections.sql"),
    ),
    (59, include_str!("../migrations/059_person_aliases.sql")),
    (
        60,
        include_str!("../migrations/060_person_alias_embeddings.sql"),
    ),
    (61, include_str!("../migrations/061_vocab_review_log.sql")),
    (
        63,
        include_str!("../migrations/063_book_summary_device.sql"),
    ),
    (
        64,
        include_str!("../migrations/064_reset_polluted_exposures.sql"),
    ),
    (
        65,
        include_str!("../migrations/065_bookmarks_become_position_notes.sql"),
    ),
    (66, include_str!("../migrations/066_reader_coverage.sql")),
    (
        67,
        include_str!("../migrations/067_vocab_card_snapshot.sql"),
    ),
    (
        68,
        include_str!("../migrations/068_profile_card_evidence.sql"),
    ),
    (69, include_str!("../migrations/069_dictionary_glances.sql")),
    (
        70,
        include_str!("../migrations/070_repair_word_info_glosses.sql"),
    ),
    (71, include_str!("../migrations/071_quiz_papers.sql")),
    (
        72,
        include_str!("../migrations/072_quiz_progressive_delivery.sql"),
    ),
    (73, include_str!("../migrations/073_quiz_draft_answers.sql")),
    (74, include_str!("../migrations/074_vocab_source.sql")),
    (75, include_str!("../migrations/075_ai_api_mode.sql")),
    (76, include_str!("../migrations/076_book_manual_order.sql")),
    (77, include_str!("../migrations/077_book_field_clocks.sql")),
    (78, include_str!("../migrations/078_hot_path_indexes.sql")),
    (
        79,
        include_str!("../migrations/079_default_display_name.sql"),
    ),
    (80, include_str!("../migrations/080_pregloss_cache.sql")),
    (81, include_str!("../migrations/081_pregloss_feedback.sql")),
    (
        82,
        include_str!("../migrations/082_pregloss_feedback_sync.sql"),
    ),
    (
        83,
        include_str!("../migrations/083_sentence_gloss_cache.sql"),
    ),
    (84, include_str!("../migrations/084_weave.sql")),
    (85, include_str!("../migrations/085_vocab_confirmed_at.sql")),
    (86, include_str!("../migrations/086_paid_ai_results.sql")),
    (
        87,
        include_str!("../migrations/087_reader_mark_versions.sql"),
    ),
    (
        88,
        include_str!("../migrations/088_reader_mark_versions_upkeep.sql"),
    ),
    (
        89,
        include_str!("../migrations/089_replay_snapshot_problem.sql"),
    ),
    (
        90,
        include_str!("../migrations/090_replay_skipped_marks.sql"),
    ),
    (91, include_str!("../migrations/091_chat_answer_drafts.sql")),
    (92, include_str!("../migrations/092_ai_rate_limits.sql")),
    (
        93,
        include_str!("../migrations/093_summary_model_into_background.sql"),
    ),
    (94, include_str!("../migrations/094_ai_model_checks.sql")),
    (
        95,
        include_str!("../migrations/095_fts_porter_and_title.sql"),
    ),
    (
        96,
        include_str!("../migrations/096_subchunk_embeddings.sql"),
    ),
    (
        97,
        include_str!("../migrations/097_spoiler_guard_global_sync.sql"),
    ),
    (
        98,
        include_str!("../migrations/098_recheck_snapshot_coverage.sql"),
    ),
    (99, include_str!("../migrations/099_deferred_updates.sql")),
    (100, include_str!("../migrations/100_note_policy.sql")),
    (101, include_str!("../migrations/101_source_quality.sql")),
    (102, include_str!("../migrations/102_vocab_clocks.sql")),
    (103, include_str!("../migrations/103_sync_repair.sql")),
    (104, include_str!("../migrations/104_parked_notes.sql")),
    (105, include_str!("../migrations/105_book_relations.sql")),
    (
        106,
        include_str!("../migrations/106_search_service_keys.sql"),
    ),
    (107, include_str!("../migrations/107_passage_names.sql")),
    (108, include_str!("../migrations/108_passage_name_sort.sql")),
    (109, include_str!("../migrations/109_ai_notes_files.sql")),
    (110, include_str!("../migrations/110_weave_hint_places.sql")),
];

fn register_sqlite_vec() {
    type SqliteExtensionInit = unsafe extern "C" fn(
        *mut rusqlite::ffi::sqlite3,
        *mut *mut std::ffi::c_char,
        *const rusqlite::ffi::sqlite3_api_routines,
    ) -> i32;
    static REGISTER: Once = Once::new();
    REGISTER.call_once(|| unsafe {
        let init = std::mem::transmute::<*const (), SqliteExtensionInit>(
            sqlite_vec::sqlite3_vec_init as *const (),
        );
        rusqlite::ffi::sqlite3_auto_extension(Some(init));
    });
}

/// Register `lantern_lower(text)`, a deterministic scalar function that
/// lowercases with Rust's Unicode-aware `to_lowercase` and passes NULL
/// through. SQLite's built-in `LOWER()` folds ASCII only, so it leaves
/// "Émile" untouched and the search predicates could never match a query
/// that `sqlite_contains_pattern` had already folded to "émile".
pub fn register_unicode_lower(conn: &Connection) -> AppResult<()> {
    use rusqlite::functions::FunctionFlags;
    conn.create_scalar_function(
        "lantern_lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| match ctx.get::<Option<String>>(0)? {
            Some(value) => Ok(Some(value.to_lowercase())),
            None => Ok(None),
        },
    )?;
    Ok(())
}

/// SQLite handle for the local materialized view.
///
/// One write connection (`conn`) and a small pool of read connections
/// (`read_conn`, see `ReadPool`). SQLite WAL mode allows concurrent readers
/// alongside a single writer, but `rusqlite::Connection` isn't `Sync` so each
/// needs its own mutex. Separating them means the sync engine's replay never
/// blocks a frontend `list_books`, and pooling the readers means one long
/// read never blocks another.
///
/// A SQLite connection behind a mutex that does not stay poisoned.
///
/// A panic while a guard is held would otherwise poison the mutex, and every
/// later command touching the database would fail (or panic again) until the
/// app restarts — progress, highlights and notes silently stop saving. The
/// poison protects nothing here: a `Transaction` dropped during the unwind has
/// already rolled back, and any transaction still open is rolled back below
/// before the connection is handed out again.
///
/// `lock` and `try_lock` keep `std::sync::Mutex`'s signatures so existing
/// callers compile unchanged; `lock` never returns `Err`.
///
/// The mutex is not fair: a thread that just unlocked can take it straight
/// back before a blocked waiter wakes. A background loop that commits a batch
/// and locks again would therefore starve the UI for as long as it runs, so
/// `lock` counts the threads blocked on it and a batch loop calls
/// `yield_to_waiters` between batches (see there).
pub struct ConnMutex {
    conn: Mutex<Connection>,
    waiters: AtomicUsize,
    foreground_waiters: AtomicUsize,
    /// Tests only: who took the lock last, and when (see `lock_trace`).
    #[cfg(test)]
    holder: Mutex<Option<(&'static std::panic::Location<'static>, Instant)>>,
}

/// Longest `yield_to_waiters` holds a background loop back. Bounds how long
/// a stream of foreground writes can delay the background work; each
/// foreground write is short, so this is rarely reached.
const YIELD_TO_WAITERS_MAX: Duration = Duration::from_millis(100);

impl ConnMutex {
    pub fn new(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
            waiters: AtomicUsize::new(0),
            foreground_waiters: AtomicUsize::new(0),
            #[cfg(test)]
            holder: Mutex::new(None),
        }
    }

    #[cfg_attr(test, track_caller)]
    pub fn lock(&self) -> LockResult<MutexGuard<'_, Connection>> {
        if let Ok(guard) = self.try_lock() {
            #[cfg(test)]
            lock_trace::acquired(self, std::panic::Location::caller(), None);
            return Ok(guard);
        }
        #[cfg(test)]
        let wait = lock_trace::waiting(self);
        let foreground = !crate::background_jobs::on_worker_thread();
        if foreground {
            self.foreground_waiters.fetch_add(1, Ordering::Relaxed);
        }
        self.waiters.fetch_add(1, Ordering::SeqCst);
        let guard = self
            .conn
            .lock()
            .unwrap_or_else(|poisoned| self.recover(poisoned.into_inner()));
        self.waiters.fetch_sub(1, Ordering::SeqCst);
        if foreground {
            self.foreground_waiters.fetch_sub(1, Ordering::Relaxed);
        }
        #[cfg(test)]
        lock_trace::acquired(self, std::panic::Location::caller(), Some(wait));
        Ok(guard)
    }

    pub fn try_lock(&self) -> TryLockResult<MutexGuard<'_, Connection>> {
        match self.conn.try_lock() {
            Err(TryLockError::Poisoned(poisoned)) => Ok(self.recover(poisoned.into_inner())),
            other => other,
        }
    }

    /// Let threads blocked in `lock` go first. A background loop that works
    /// in batches calls this after dropping its guard and before locking
    /// again; without it the loop usually wins the lock back at once and a
    /// UI write waits for the whole run instead of one batch. Returns as
    /// soon as no one is waiting, or after `YIELD_TO_WAITERS_MAX`.
    pub fn yield_to_waiters(&self) {
        if self.waiters.load(Ordering::SeqCst) == 0 {
            return;
        }
        let started = Instant::now();
        while self.waiters.load(Ordering::SeqCst) > 0 && started.elapsed() < YIELD_TO_WAITERS_MAX {
            std::thread::sleep(Duration::from_micros(200));
        }
    }

    /// A hint for batch size only. Other queue workers can wait for a full batch.
    pub(crate) fn foreground_waiting(&self) -> bool {
        self.foreground_waiters.load(Ordering::Relaxed) != 0
    }

    fn recover<'a>(&self, guard: MutexGuard<'a, Connection>) -> MutexGuard<'a, Connection> {
        log::error!("db: connection mutex was poisoned by an earlier panic; recovering");
        if !guard.is_autocommit() {
            if let Err(e) = guard.execute_batch("ROLLBACK") {
                log::error!("db: rollback after poisoned mutex failed: {e}");
            }
        }
        self.conn.clear_poison();
        guard
    }
}

/// Tests only: who made a foreground write wait for the lock, and for how long.
/// The perf probes (`commands/books/perf_probe.rs`) turn it on around a
/// measurement; nothing is recorded otherwise, and none of this is compiled
/// into the app. Callers are told apart by `#[track_caller]` on
/// `ConnMutex::lock` (and on the `SyncWriter` transaction helpers), which in
/// test builds only.
#[cfg(test)]
pub mod lock_trace {
    use super::ConnMutex;
    use std::cell::Cell;
    use std::panic::Location;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;
    use std::time::Instant;

    type Holder = Option<(&'static Location<'static>, Instant)>;
    /// (call site, milliseconds)
    pub type Sites = Vec<(String, f64)>;

    static ACTIVE: AtomicBool = AtomicBool::new(false);
    /// (who held the lock when a foreground thread started waiting, ms waited)
    static WAITS: Mutex<Sites> = Mutex::new(Vec::new());
    /// (who held the lock while someone waited, ms from taking it to handing it on)
    static HOLDS: Mutex<Sites> = Mutex::new(Vec::new());
    thread_local! {
        static FOREGROUND: Cell<bool> = const { Cell::new(false) };
    }

    fn at(location: &Location<'_>) -> String {
        format!("{}:{}", location.file(), location.line())
    }

    /// Start recording; the calling thread is the foreground.
    pub fn start() {
        WAITS.lock().unwrap().clear();
        HOLDS.lock().unwrap().clear();
        FOREGROUND.with(|f| f.set(true));
        ACTIVE.store(true, Ordering::SeqCst);
    }

    /// Stop recording and return (waits, holds).
    pub fn finish() -> (Sites, Sites) {
        ACTIVE.store(false, Ordering::SeqCst);
        FOREGROUND.with(|f| f.set(false));
        (
            std::mem::take(&mut *WAITS.lock().unwrap()),
            std::mem::take(&mut *HOLDS.lock().unwrap()),
        )
    }

    pub(super) fn waiting(m: &ConnMutex) -> (Holder, Instant) {
        (*m.holder.lock().unwrap(), Instant::now())
    }

    pub(super) fn acquired(
        m: &ConnMutex,
        me: &'static Location<'static>,
        waited: Option<(Holder, Instant)>,
    ) {
        let now = Instant::now();
        let previous = m.holder.lock().unwrap().replace((me, now));
        let Some((holder_at_entry, started)) = waited else {
            return;
        };
        if !ACTIVE.load(Ordering::SeqCst) {
            return;
        }
        if let Some((location, since)) = previous {
            HOLDS
                .lock()
                .unwrap()
                .push((at(location), (now - since).as_secs_f64() * 1e3));
        }
        if FOREGROUND.with(|f| f.get()) {
            let who = holder_at_entry
                .map(|(l, _)| at(l))
                .unwrap_or_else(|| "?".into());
            WAITS
                .lock()
                .unwrap()
                .push((who, (now - started).as_secs_f64() * 1e3));
        }
    }
}

/// `execute` and `query_row` through the connection's prepared-statement
/// cache.
///
/// Plain `Connection::execute`/`query_row` compile their SQL on every call.
/// That is noise for a one-off statement but real work on a path that runs the
/// same handful of statements thousands of times — sync replay applies every
/// peer event through the same fixed SQL in `sync/merge.rs`. These keep the
/// compiled statement in rusqlite's per-connection LRU (sized by
/// `STATEMENT_CACHE_CAPACITY`) and only bind and step it.
pub trait CachedSql {
    fn execute_cached<P: rusqlite::Params>(&self, sql: &str, params: P) -> rusqlite::Result<usize>;
    fn query_row_cached<T, P, F>(&self, sql: &str, params: P, f: F) -> rusqlite::Result<T>
    where
        P: rusqlite::Params,
        F: FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>;
}

impl CachedSql for Connection {
    fn execute_cached<P: rusqlite::Params>(&self, sql: &str, params: P) -> rusqlite::Result<usize> {
        self.prepare_cached(sql)?.execute(params)
    }

    fn query_row_cached<T, P, F>(&self, sql: &str, params: P, f: F) -> rusqlite::Result<T>
    where
        P: rusqlite::Params,
        F: FnOnce(&rusqlite::Row<'_>) -> rusqlite::Result<T>,
    {
        self.prepare_cached(sql)?.query_row(params, f)
    }
}

/// Prepared statements kept per connection. rusqlite's default of 16 is
/// smaller than the set of statements one replay batch cycles through, and an
/// LRU that small would evict each statement just before its next use.
pub const STATEMENT_CACHE_CAPACITY: usize = 128;

/// How many read-only connections `init_split` opens.
///
/// One was the old count, and every read queued behind every other read:
/// a background pass holding the reader (cover backfill pulling every cover
/// blob, an AI grounding lookup, a stats aggregate) stalled the library list
/// the user was waiting on. WAL lets any number of readers run beside the
/// writer, so the only cost of another connection is its page cache. Four
/// covers the sync watcher, a background AI pass, and two UI reads at once.
pub const READ_POOL_SIZE: usize = 4;

/// The read side of `Db`: a small fixed set of read connections.
///
/// `lock` hands out whichever connection is idle, and only waits when every
/// one is in use, so one long read no longer holds up the rest. The guard is
/// the same `MutexGuard<Connection>` a single connection gave, so callers
/// are unchanged.
///
/// Each read still sees one consistent snapshot per statement or explicit
/// transaction, exactly as before; two separate `lock` calls could already
/// see different snapshots, since the lock was released in between.
///
/// Entries are `Arc`s so a constructor that has only one connection (the
/// `lantern mcp` subprocess, tests on an in-memory database) can alias the
/// writer as its whole read side. Those pools have one entry and behave like
/// the old single mutex, re-entrancy rules included.
pub struct ReadPool {
    conns: Vec<Arc<ConnMutex>>,
    next: std::sync::atomic::AtomicUsize,
    /// Reads that found every connection busy and had to wait for one, split
    /// by whether the reader was a queued background job. A foreground count
    /// above zero means the pool, not the write lock, held the reader up.
    waited_foreground: std::sync::atomic::AtomicUsize,
    waited_background: std::sync::atomic::AtomicUsize,
}

/// `ReadPool`'s wait counts since launch (`read_pool_waits`).
#[derive(Debug, Clone, Copy, serde::Serialize)]
pub struct ReadPoolWaits {
    pub foreground: usize,
    pub background: usize,
}

impl ReadPool {
    pub fn new(conns: Vec<Arc<ConnMutex>>) -> Self {
        assert!(
            !conns.is_empty(),
            "a read pool needs at least one connection"
        );
        Self {
            conns,
            next: std::sync::atomic::AtomicUsize::new(0),
            waited_foreground: std::sync::atomic::AtomicUsize::new(0),
            waited_background: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// A pool whose only entry is `conn`, shared with whoever else holds it.
    pub fn single(conn: Arc<ConnMutex>) -> Self {
        Self::new(vec![conn])
    }

    pub fn len(&self) -> usize {
        self.conns.len()
    }

    pub fn is_empty(&self) -> bool {
        self.conns.is_empty()
    }

    /// An idle connection if there is one; otherwise wait for the next one in
    /// rotation. Never returns `Err` (see `ConnMutex::lock`).
    pub fn lock(&self) -> LockResult<MutexGuard<'_, Connection>> {
        use std::sync::atomic::Ordering;
        let n = self.conns.len();
        let start = self.next.fetch_add(1, Ordering::Relaxed) % n;
        for i in 0..n {
            if let Ok(guard) = self.conns[(start + i) % n].try_lock() {
                return Ok(guard);
            }
        }
        if crate::background_jobs::on_worker_thread() {
            &self.waited_background
        } else {
            &self.waited_foreground
        }
        .fetch_add(1, Ordering::Relaxed);
        self.conns[start].lock()
    }

    pub fn waits(&self) -> ReadPoolWaits {
        use std::sync::atomic::Ordering;
        ReadPoolWaits {
            foreground: self.waited_foreground.load(Ordering::Relaxed),
            background: self.waited_background.load(Ordering::Relaxed),
        }
    }
}

/// Both fields live behind `Arc<ConnMutex>` so `Db` is cheaply
/// `Clone`-able. Cloning shares the underlying mutexes; the sync
/// watcher holds one clone in its dedicated thread while Tauri's
/// command dispatcher holds another in app state.
pub struct Db {
    /// Write connection — used by sync engine, import, delete, etc.
    pub conn: Arc<ConnMutex>,
    /// Read-only connections — used by frontend query commands.
    pub read_conn: Arc<ReadPool>,
    pub data_dir: Arc<Mutex<PathBuf>>,
    /// Local cache root. Unlike `data_dir`, this never moves to iCloud and is
    /// where derived reader/index artifacts belong.
    pub local_dir: Arc<Mutex<PathBuf>>,
}

/// Escape user text for a literal SQLite `LIKE '%…%'` search. Callers must
/// pair the resulting parameter with `ESCAPE '\\'` in the SQL expression.
pub fn sqlite_contains_pattern(value: &str) -> String {
    let escaped = value
        .to_lowercase()
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

impl Clone for Db {
    fn clone(&self) -> Self {
        Self {
            conn: Arc::clone(&self.conn),
            read_conn: Arc::clone(&self.read_conn),
            data_dir: Arc::clone(&self.data_dir),
            local_dir: Arc::clone(&self.local_dir),
        }
    }
}

impl Db {
    /// Lock an idle read-only connection. Frontend query commands should
    /// call this instead of `conn.lock()` so they never contend with
    /// sync engine writes — nor, with more than one reader, with each other.
    pub fn reader(&self) -> std::sync::MutexGuard<'_, Connection> {
        // `ConnMutex::lock` never returns `Err`.
        self.read_conn
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Override the data_dir after construction. Used by `mcp_stdio_main`
    /// to point at the iCloud ubiquity container when the user has
    /// migrated, so blob paths (books/, covers/) resolve correctly.
    pub fn set_data_dir(&mut self, dir: &Path) {
        *self.data_dir.lock().expect("data_dir mutex") = dir.to_path_buf();
    }

    /// Open the DB with both the SQLite file and the binaries dir at
    /// `app_data_dir`. Used by tests, fresh installs, and any caller
    /// where the materialized view and the binary blobs live together.
    pub fn init(app_data_dir: &Path) -> AppResult<Self> {
        let (db, _needs_backfill) = Self::init_split(app_data_dir, app_data_dir)?;
        Ok(db)
    }

    /// Open the SQLite file read-only without running migrations. Used
    /// by the `lantern mcp` stdio subcommand — it's a second process
    /// reading the DB the Tauri app already owns; we must NOT attempt
    /// to write or migrate. WAL mode (set by `init_split`) lets this
    /// reader coexist with the writer in the main app.
    ///
    /// `data_dir` is set to the DB file's parent because the query
    /// helpers used by MCP tools don't touch it (only the Tauri
    /// command wrappers do, via `resolve_book_paths`). If a future
    /// tool needs binary blob resolution, this needs revisiting.
    pub fn open_readonly(db_path: &Path) -> AppResult<Self> {
        crate::platform::paths::assert_not_real_user_data_dir(db_path);
        use rusqlite::OpenFlags;
        register_sqlite_vec();
        let conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_URI,
        )?;
        register_unicode_lower(&conn)?;
        let dummy_data_dir = db_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_path_buf();
        let conn = Arc::new(ConnMutex::new(conn));
        Ok(Self {
            read_conn: Arc::new(ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(dummy_data_dir)),
            local_dir: Arc::new(Mutex::new(
                db_path
                    .parent()
                    .unwrap_or_else(|| Path::new(""))
                    .to_path_buf(),
            )),
        })
    }

    /// Open the DB read-write without running migrations. Used by the
    /// `lantern mcp` subprocess when write tools are enabled. Like
    /// `open_readonly`, the Tauri app owns schema evolution — this
    /// constructor just opens the existing file with write permission.
    pub fn open_readwrite(db_path: &Path) -> AppResult<Self> {
        Self::open_mcp_writer(db_path, crate::sync::SYNC_REPAIR_ENABLED)
    }

    fn open_mcp_writer(db_path: &Path, repair_enabled: bool) -> AppResult<Self> {
        crate::platform::paths::assert_not_real_user_data_dir(db_path);
        use rusqlite::OpenFlags;
        register_sqlite_vec();
        let conn = Connection::open_with_flags(
            db_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_URI,
        )?;
        // The desktop owns migration and activation. Never let a newer MCP
        // writer stamp groups before the library has crossed that barrier.
        if repair_enabled
            && (!conn.table_exists(None, "_sync_repair")?
                || !conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM _sync_repair WHERE id=1)",
                    [],
                    |r| r.get::<_, bool>(0),
                )?)
        {
            return Err(AppError::Other("SYNC_REPAIR_ACTIVATION_REQUIRED".into()));
        }
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")?;
        register_unicode_lower(&conn)?;
        if crate::sync::SYNC_REPAIR_ENABLED {
            crate::ai::grounding::index::guard_source_changes(&conn)?;
        }
        let data_dir = db_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .to_path_buf();
        let conn = Arc::new(ConnMutex::new(conn));
        Ok(Self {
            read_conn: Arc::new(ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(data_dir)),
            local_dir: Arc::new(Mutex::new(
                db_path
                    .parent()
                    .unwrap_or_else(|| Path::new(""))
                    .to_path_buf(),
            )),
        })
    }

    /// Open the DB with the SQLite file at `db_dir/lantern.db` and binary
    /// blobs (`books/`, `covers/`) under `data_dir`.
    ///
    /// Sync-migrated callers pass `db_dir = local_app_data` and
    /// `data_dir = ubiquity_dir` — the materialized view is local-only
    /// (per spec, never synced as a file) but the actual book and cover
    /// files stay in iCloud where the file-sync user originally put them.
    /// Resolving `books/<id>.epub` then walks into the iCloud folder
    /// instead of an empty local one. Without this split, the reader
    /// silently breaks for every existing iCloud user post-migration.
    /// Returns `(db, needs_cover_backfill)`. The caller should run
    /// `backfill_cover_data` on a background thread when the flag is true.
    pub fn init_split(db_dir: &Path, data_dir: &Path) -> AppResult<(Self, bool)> {
        crate::platform::paths::assert_not_real_user_data_dir(db_dir);
        crate::platform::paths::assert_not_real_user_data_dir(data_dir);
        fs::create_dir_all(db_dir)?;
        fs::create_dir_all(data_dir)?;
        fs::create_dir_all(data_dir.join("books"))?;
        fs::create_dir_all(data_dir.join("covers"))?;
        fs::create_dir_all(data_dir.join("sources"))?;
        // Imported fonts live beside the other blobs so they replicate through
        // the shared directory rather than the event log, which caps a line well
        // below a typical font. See docs/impls/archive/syncable-custom-fonts.md.
        fs::create_dir_all(data_dir.join("imported-fonts"))?;

        register_sqlite_vec();
        let db_path = db_dir.join(DB_FILE_NAME);
        let conn = Connection::open(&db_path)?;
        register_unicode_lower(&conn)?;
        conn.set_prepared_statement_cache_capacity(STATEMENT_CACHE_CAPACITY);

        // WAL is safe here because the DB lives in the OS app-data dir
        // (local-only), not iCloud. Pre-Chunk-6 we ran DELETE so iCloud
        // file-sync wouldn't see torn `-wal`/`-shm` companion files.
        // Post-Chunk-6 the only iCloud-resident state is binary blobs +
        // event logs; the SQLite file is fully local, so WAL is the
        // right default — it gives the stdio MCP subprocess concurrent
        // read access without blocking the Tauri app's writes.
        //
        // `synchronous=NORMAL` is the pairing WAL was designed for: the log is
        // still fsynced at every checkpoint, so a process crash loses nothing,
        // and only an OS crash or power loss can cost the most recent commits.
        // The alternative is an fsync per transaction, paid by every highlight,
        // every bookmark, and every replayed sync event.
        conn.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF;",
        )?;

        Self::run_migrations_on(&conn)?;
        if crate::sync::SYNC_REPAIR_ENABLED {
            crate::ai::grounding::index::guard_source_changes(&conn)?;
        }
        crate::ai::grounding::vector::ensure_configured_vector_table(&conn)?;
        Self::ensure_incremental_autovacuum(&conn)?;

        // One-time migration: convert absolute paths to relative
        Self::migrate_to_relative_paths(&conn, data_dir)?;

        let needs_cover_backfill: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM books WHERE cover_path IS NOT NULL AND cover_path != 'none' AND cover_data IS NULL)",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);

        // Separate read connections so frontend queries never contend
        // with sync engine writes or with each other. WAL mode allows
        // concurrent readers alongside one writer at the SQLite level; every
        // Rust mutex here is independent.
        let read_conn = (0..READ_POOL_SIZE)
            .map(|_| -> AppResult<Arc<ConnMutex>> {
                let read = Connection::open_with_flags(
                    &db_path,
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
                        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
                        | rusqlite::OpenFlags::SQLITE_OPEN_URI,
                )?;
                register_unicode_lower(&read)?;
                Ok(Arc::new(ConnMutex::new(read)))
            })
            .collect::<AppResult<Vec<_>>>()?;

        Ok((
            Self {
                conn: Arc::new(ConnMutex::new(conn)),
                read_conn: Arc::new(ReadPool::new(read_conn)),
                data_dir: Arc::new(Mutex::new(data_dir.to_path_buf())),
                local_dir: Arc::new(Mutex::new(db_dir.to_path_buf())),
            },
            needs_cover_backfill,
        ))
    }

    /// Put the database in incremental auto-vacuum mode so deletes can hand
    /// pages back to the OS.
    ///
    /// In the default mode SQLite marks a deleted page reusable but leaves it
    /// where it sits, so the file only ever grows: a user who imports twenty
    /// books and deletes eighteen sees no space come back, and reads that as
    /// "the delete didn't work". Incremental mode instead migrates free pages
    /// to the end of the file, where `PRAGMA incremental_vacuum` can truncate
    /// them off in bounded, sub-millisecond batches — see `reclaim_free_pages`.
    ///
    /// The mode lives in the file header and can only be changed by a full
    /// VACUUM, so this is a one-time rewrite on the first launch after the
    /// upgrade. It is deliberately not a numbered migration: `apply_migration`
    /// wraps every migration in a transaction, and VACUUM cannot run inside
    /// one. The pragma read is a header fetch, so the steady-state cost of
    /// getting here is one page.
    ///
    /// Runs after `ensure_configured_vector_table` on purpose. VACUUM walks
    /// every table in the schema including `book_chunk_vectors`, so the
    /// sqlite-vec module has to be registered — it is, by `init_split`'s
    /// `register_sqlite_vec()` — and the vector table has to be in whatever
    /// shape the current embedding config leaves it in.
    fn ensure_incremental_autovacuum(conn: &Connection) -> AppResult<()> {
        const INCREMENTAL: i64 = 2;
        let mode: i64 = conn.query_row("PRAGMA auto_vacuum", [], |row| row.get(0))?;
        if mode == INCREMENTAL {
            return Ok(());
        }
        log::info!("db: converting to incremental auto-vacuum (one-time VACUUM)");
        conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")?;
        Ok(())
    }

    fn run_migrations(conn: &Connection) -> AppResult<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);",
        )?;

        let mut current: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(version), 0) FROM schema_version",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);

        for &(version, sql) in MIGRATIONS {
            if version > current {
                log::info!("db: applying migration {version}");
                Self::apply_migration(conn, version, sql)?;
                current = version;
            }
        }

        Ok(())
    }

    /// A restored library can already have the schema but still need activation.
    /// Claim the marker, seed and request rereads in one transaction.
    fn activate_sync_repair(conn: &Connection, enabled: bool) -> AppResult<()> {
        if !enabled {
            return Ok(());
        }
        let tx = conn.unchecked_transaction()?;
        if tx.execute(
            "INSERT INTO _sync_repair (id, publish_pending)
             VALUES (1, EXISTS(SELECT 1 FROM books UNION ALL SELECT 1 FROM notes
                 UNION ALL SELECT 1 FROM vocab_words UNION ALL SELECT 1 FROM _tombstones
                 UNION ALL SELECT 1 FROM _replay_state UNION ALL SELECT 1 FROM _pending_publish))
             ON CONFLICT(id) DO NOTHING",
            [],
        )? != 0
        {
            tx.execute_batch(
                "WITH groups(name) AS (VALUES ('definition'), ('explanation'), ('card'),
                                               ('membership'), ('review'))
                 INSERT INTO vocab_field_clocks (word_id, field_group, ts, device, evidence)
                 SELECT id, name, updated_at, updated_by_device, 'inferred'
                 FROM vocab_words CROSS JOIN groups WHERE true
                 ON CONFLICT(word_id, field_group) DO NOTHING;
                 UPDATE _replay_state SET reread_pending = 1;",
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Apply one migration and its schema watermark atomically. Migrations 009
    /// and 074 rebuild parent tables and need foreign-key checks disabled
    /// before the transaction begins; SQLite cannot toggle that pragma inside
    /// one. For 074 this is not cosmetic: `vocab_words` is the FK parent of
    /// `mastery_progress`, `mastery_events` and `vocab_review_log`, all with
    /// ON DELETE CASCADE, so dropping it with enforcement on would delete
    /// every mastery timeline and review-history row in the database.
    fn apply_migration(conn: &Connection, version: i64, sql: &str) -> AppResult<()> {
        let restore_foreign_keys = matches!(version, 9 | 74)
            && conn.query_row("PRAGMA foreign_keys", [], |row| row.get::<_, i64>(0))? != 0;
        if restore_foreign_keys {
            conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        }

        let result = (|| -> AppResult<()> {
            let tx = conn.unchecked_transaction()?;
            // A rewound watermark can revisit an already committed ALTER.
            // Only skip a complete migration. Partial schemas still fail closed.
            let already_applied = match version {
                100 => {
                    tx.column_exists(None, "_tombstones", "note_policy")?
                        && tx.column_exists(None, "notes", "retained_from")?
                        && tx.column_exists(None, "notes", "legacy_proof")?
                        && tx.table_exists(None, "blank_positions")?
                }
                101 => tx.column_exists(None, "books", "source_quality")?,
                108 => tx.column_exists(None, "book_passage_names", "sort")?,
                109 => tx.column_exists(None, "sentence_gloss_cache", "from_sync")?,
                _ => false,
            };
            if let Err(error) = tx.execute_batch(if already_applied { "" } else { sql }) {
                let duplicate_legacy_column = matches!(version, 4 | 5 | 13 | 96)
                    && error.to_string().contains("duplicate column name");
                if !duplicate_legacy_column {
                    log::error!("db: migration {version} failed: {error}");
                    return Err(error.into());
                }
            }
            tx.execute("DELETE FROM schema_version", [])?;
            tx.execute(
                "INSERT INTO schema_version (version) VALUES (?1)",
                params![version],
            )?;
            tx.commit()?;
            Ok(())
        })();

        if restore_foreign_keys {
            conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        }
        result
    }

    /// Truncate up to `max_pages` free pages off the end of the file, giving
    /// the space back to the OS. Call after a delete commits — the pragma
    /// cannot run inside a transaction.
    ///
    /// The cap is what keeps this cheap enough to call inline: the work is
    /// proportional to the pages actually moved, not to the size of the
    /// database, so it stays sub-millisecond however large the library grows.
    /// A delete that frees more than the cap simply leaves the remainder for
    /// the next call — free pages are reused in the meantime, so nothing is
    /// lost by deferring.
    ///
    /// Under WAL the truncation reaches the main file at the next checkpoint,
    /// so the size on disk can lag the call by a few seconds. Forcing a
    /// `wal_checkpoint(TRUNCATE)` here would block readers for the sake of
    /// making the number in Finder update sooner, which is not a trade worth
    /// making.
    ///
    /// A no-op on a database still in the default auto-vacuum mode, which is
    /// every database that has not yet been through
    /// `ensure_incremental_autovacuum`.
    pub fn reclaim_free_pages(&self, max_pages: u32) -> AppResult<()> {
        let conn = self
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        // This pragma releases one page per step, so it has to be driven to
        // completion rather than executed. `execute_batch` steps a statement
        // once, which would quietly reclaim a single page and report success —
        // the failure mode is a delete that looks reclaimed and isn't.
        let mut statement = conn.prepare(&format!("PRAGMA incremental_vacuum({max_pages})"))?;
        let mut rows = statement.query([])?;
        while rows.next()?.is_some() {}
        Ok(())
    }

    /// Current schema version, read from the migration runner state. Returns
    /// `0` if the version row hasn't been seeded yet (fresh DB before any
    /// migrations ran) or the read fails. Used by the startup banner so a
    /// triaged log file leads with the actual on-disk version.
    pub fn schema_version(&self) -> i64 {
        let conn = match self.read_conn.lock() {
            Ok(c) => c,
            Err(_) => return 0,
        };
        conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_version",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0)
    }

    /// Resolve a validated book/cover blob path against the active data directory.
    pub fn resolve_path(&self, relative: &str) -> AppResult<PathBuf> {
        let data_dir = self
            .data_dir
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        crate::sync::validation::resolve_blob_path(&data_dir, relative)
    }

    /// Return the active data directory — the shared iCloud folder when sync is
    /// on, the local app data dir otherwise. Blob directories that need to be
    /// enumerated rather than resolved a file at a time (`imported-fonts/`)
    /// hang off this.
    pub fn data_dir(&self) -> AppResult<PathBuf> {
        self.data_dir
            .lock()
            .map(|path| path.clone())
            .map_err(|error| AppError::Other(error.to_string()))
    }

    /// Return the app-local cache root. Text preparation and grounding both
    /// use it so a sync-enabled library never tries to write derived data into
    /// the shared blob directory.
    pub fn local_data_dir(&self) -> AppResult<PathBuf> {
        self.local_dir
            .lock()
            .map(|path| path.clone())
            .map_err(|error| AppError::Other(error.to_string()))
    }

    /// Upgrade a library, including activation on the first enabled startup.
    /// Compaction and estimates use `run_migrations_on_scratch` instead.
    pub fn run_migrations_on(conn: &Connection) -> AppResult<()> {
        Self::upgrade_library(conn, crate::sync::SYNC_REPAIR_ENABLED)
    }

    fn upgrade_library(conn: &Connection, repair_enabled: bool) -> AppResult<()> {
        Self::run_migrations(conn)?;
        Self::activate_sync_repair(conn, repair_enabled)
    }

    /// Migrations for a scratch database that only folds rows and dumps them
    /// again (sync compaction), with the same statement cache as the real
    /// one and without the triggers that keep the reader's
    /// mark versions (088), which only a reader on this device reads. Each
    /// row written there would otherwise pay for an UPDATE nobody looks at.
    pub fn run_migrations_on_scratch(conn: &Connection) -> AppResult<()> {
        conn.set_prepared_statement_cache_capacity(STATEMENT_CACHE_CAPACITY);
        Self::run_migrations(conn)?;
        let triggers: Vec<String> = conn
            .prepare(
                r"SELECT name FROM sqlite_master
                  WHERE type = 'trigger' AND name LIKE 'reader\_mark\_versions\_%' ESCAPE '\'",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        for name in triggers {
            conn.execute_batch(&format!("DROP TRIGGER \"{name}\";"))?;
        }
        Ok(())
    }

    /// Run migrations up to (and including) `max_version`. For tests that need
    /// to seed data at a specific schema version before applying a later migration.
    #[cfg(test)]
    pub fn run_migrations_up_to(conn: &Connection, max_version: i64) -> AppResult<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL);",
        )?;

        let mut current: i64 = conn
            .query_row(
                "SELECT COALESCE(MAX(version), 0) FROM schema_version",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);

        for &(version, sql) in MIGRATIONS {
            if version > max_version {
                break;
            }
            if version > current {
                Self::apply_migration(conn, version, sql)?;
                current = version;
            }
        }

        Ok(())
    }

    /// One-time backfill: read existing cover files from disk into the
    /// `cover_data` BLOB column. Three-phase to avoid holding the DB
    /// lock during file I/O:
    /// 1. Quick read-conn query to find candidates
    /// 2. Read files from disk (no lock held)
    /// 3. Brief write-conn lock to store each cover
    pub fn backfill_cover_data(&self) {
        let Ok(data_dir) = self.data_dir.lock().map(|path| path.clone()) else {
            return;
        };
        let count = crate::sync::covers::ingest(&data_dir, self);
        log::info!("db: backfilled {count} verified cover(s)");
    }

    /// Migrate existing absolute paths in the books table to relative paths.
    fn migrate_to_relative_paths(conn: &Connection, data_dir: &Path) -> AppResult<()> {
        let prefix = format!("{}/", data_dir.to_string_lossy().trim_end_matches('/'));

        let mut stmt =
            conn.prepare("SELECT id, file_path, cover_path FROM books WHERE file_path LIKE '/%'")?;
        let rows: Vec<(String, String, Option<String>)> = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;

        for (id, file_path, cover_path) in rows {
            let rel_file = match file_path.strip_prefix(&prefix) {
                Some(rel) => rel.to_string(),
                None => file_path,
            };
            let rel_cover = cover_path.map(|c| match c.strip_prefix(&prefix) {
                Some(rel) => rel.to_string(),
                None => c,
            });

            conn.execute(
                "UPDATE books SET file_path = ?1, cover_path = ?2 WHERE id = ?3",
                params![rel_file, rel_cover, id],
            )?;
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn repair_scalar(conn: &Connection, sql: &str) -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn repair_pre_activation_mcp_review_survives_two_library_opens() {
        use crate::commands::vocab::{record_vocab_review_inner, VocabReviewRating};
        use crate::sync::writer::SyncWriter;

        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        Db::upgrade_library(&Connection::open(&path).unwrap(), false).unwrap();
        assert!(matches!(
            Db::open_mcp_writer(&path, true),
            Err(AppError::Other(reason)) if reason == "SYNC_REPAIR_ACTIVATION_REQUIRED"
        ));

        let review_ts = {
            let mcp = Db::open_mcp_writer(&path, false).unwrap();
            mcp.conn
                .lock()
                .unwrap()
                .execute_batch(
                    "INSERT INTO vocab_words(id,source,word,definition,created_at,updated_at)
                 VALUES ('v','quiz','word','definition',1,5);",
                )
                .unwrap();
            let writer = SyncWriter::new("mcp".into()).without_repair();
            record_vocab_review_inner("v", VocabReviewRating::Good, &mcp, &writer).unwrap();
            let conn = mcp.conn.lock().unwrap();
            // Model the explicit stamp left by a writer that bypassed activation.
            conn.execute_batch(
                "INSERT INTO vocab_field_clocks
                 SELECT id,'review',updated_at,updated_by_device,'explicit' FROM vocab_words;
                 UPDATE vocab_words SET updated_at=updated_at+1, updated_by_device='later';",
            )
            .unwrap();
            repair_scalar(&conn, "SELECT ts FROM vocab_field_clocks")
        };
        for _ in 0..2 {
            let conn = Connection::open(&path).unwrap();
            Db::upgrade_library(&conn, true).unwrap();
            assert_eq!(
                repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
                5
            );
            assert_eq!(repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks WHERE evidence='inferred' AND device='later'"), 4);
            assert_eq!(repair_scalar(&conn, "SELECT ts FROM vocab_field_clocks WHERE word_id='v' AND field_group='review' AND evidence='explicit' AND device='mcp'"), review_ts);
            assert_eq!(
                repair_scalar(&conn, "SELECT count(*) FROM vocab_review_log"),
                1
            );
        }
        Db::open_mcp_writer(&path, true).unwrap();
    }

    #[test]
    fn repair_upgrade_from_098_keeps_the_deferred_queue_and_triggers() {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_up_to(&conn, 98).unwrap();
        assert!(!conn.table_exists(None, "_deferred_updates").unwrap());
        conn.execute_batch(
            "INSERT INTO _replay_state(peer_device, last_event_id, updated_at)
             VALUES ('peer', 'covered', 1);",
        )
        .unwrap();
        Db::upgrade_library(&conn, false).unwrap();
        assert!(conn.table_exists(None, "_deferred_updates").unwrap());
        assert_eq!(
            repair_scalar(&conn, "SELECT reread_pending FROM _replay_state"),
            1
        );
        assert_eq!(repair_scalar(&conn, "SELECT count(*) FROM _sync_repair"), 0);
        for trigger in [
            "deferred_books",
            "deferred_highlights",
            "deferred_vocab_words",
            "deferred_collections",
            "deferred_chats",
            "deferred_chat_messages",
            "deferred_tombstone",
        ] {
            let found: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?1)",
                    [trigger],
                    |r| r.get(0),
                )
                .unwrap();
            assert!(found, "missing {trigger}");
        }
        conn.execute_batch(
            "INSERT INTO _deferred_updates(device,event_id,ts,entity,target,queued_at,event_json)
             VALUES ('peer','edit',1,'book','b',1,'{}');
             INSERT INTO books(id,title,author,file_path,created_at,updated_at)
             VALUES ('b','title','author','books/b.epub',1,2);",
        )
        .unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT ready FROM _deferred_updates"),
            1
        );
        conn.execute(
            "INSERT INTO _tombstones(entity,id,ts) VALUES ('book','b',3)",
            [],
        )
        .unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM _deferred_updates"),
            0
        );
    }

    #[test]
    fn repair_fresh_and_scratch_databases_get_schema_without_activation() {
        let without_repair = |conn: &Connection| Db::upgrade_library(conn, false);
        for migrate in [without_repair, Db::run_migrations_on_scratch] {
            let conn = Connection::open_in_memory().unwrap();
            migrate(&conn).unwrap();
            assert_eq!(
                repair_scalar(&conn, "SELECT version FROM schema_version"),
                latest_schema_version()
            );
            for table in [
                "blank_positions",
                "vocab_field_clocks",
                "vocab_review_shadow",
                "_sync_repair",
                "_sync_repair_conflicts",
            ] {
                assert_eq!(
                    repair_scalar(&conn, &format!("SELECT count(*) FROM {table}")),
                    0
                );
            }
        }
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        // The app's own entry point activates only with the switch on.
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM _sync_repair"),
            i64::from(crate::sync::SYNC_REPAIR_ENABLED)
        );
        Db::activate_sync_repair(&conn, true).unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT publish_pending FROM _sync_repair"),
            0
        );
    }

    #[test]
    fn repair_restored_097_library_seeds_only_at_activation_and_only_once() {
        use crate::sync::snapshot::{Snapshot, SNAPSHOT_SCHEMA_VERSION};
        // Compare rows. Activation adds clocks, which only a repair build dumps.
        let dump = |conn: &Connection| {
            let mut snapshot = Snapshot::from_legacy_db(conn, "dev").unwrap();
            if crate::sync::SYNC_REPAIR_ENABLED {
                for word in snapshot.state.vocab_words.values_mut() {
                    word.field_clocks = None;
                }
            }
            snapshot
        };
        let backup = TempDir::new().unwrap();
        let path = backup.path().join(DB_FILE_NAME);
        {
            let conn = Connection::open(&path).unwrap();
            Db::run_migrations_up_to(&conn, 97).unwrap();
            conn.execute_batch(
                "INSERT INTO books(id,title,author,file_path,created_at,updated_at)
                    VALUES ('b','title','author','books/b.epub',1,2);
                 INSERT INTO notes(id,book_id,anchor_kind,content,created_at,updated_at)
                    VALUES ('n','b','selection','text',1,3);
                 INSERT INTO _tombstones(entity,id,ts) VALUES ('book','gone',4);
                 INSERT INTO vocab_words(id,book_id,word,definition,created_at,updated_at)
                    VALUES ('v','b','word','old',1,5);
                 INSERT INTO _replay_state(peer_device,updated_at) VALUES ('other',6);",
            )
            .unwrap();
        }
        let restored = TempDir::new().unwrap();
        let restored = restored.path().join(DB_FILE_NAME);
        fs::copy(path, &restored).unwrap();
        let open = || {
            let conn = Connection::open(&restored).unwrap();
            Db::upgrade_library(&conn, false).unwrap();
            conn
        };
        {
            let conn = open();
            assert_eq!(repair_scalar(&conn, "SELECT count(*) FROM _sync_repair"), 0);
            assert_eq!(
                repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
                0
            );
            assert_eq!(
                repair_scalar(&conn, "SELECT reread_pending IS NULL FROM _replay_state"),
                1
            );
            assert_eq!(
                repair_scalar(&conn, "SELECT note_policy IS NULL FROM _tombstones"),
                1
            );
            assert_eq!(
                repair_scalar(
                    &conn,
                    "SELECT retained_from IS NULL AND legacy_proof=0 AND updated_at=3 FROM notes"
                ),
                1
            );
            assert_eq!(
                repair_scalar(&conn, "SELECT source_quality='legacy' FROM books"),
                1
            );
            assert_eq!(
                repair_scalar(
                    &conn,
                    "SELECT updated_at FROM book_field_clocks WHERE field='source'"
                ),
                2
            );
            conn.execute_batch(
                "UPDATE vocab_words SET definition='latest',updated_at=20,updated_by_device='peer';
                 INSERT INTO vocab_words(id,source,word,definition,created_at,updated_at)
                    VALUES ('quiz','quiz','other','added later',15,15);",
            )
            .unwrap();
        }
        let conn = open();
        let before = dump(&conn);
        assert_eq!(before.v, SNAPSHOT_SCHEMA_VERSION);
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
            0
        );
        Db::activate_sync_repair(&conn, true).unwrap();
        assert_eq!(
            repair_scalar(
                &conn,
                "SELECT capture_pending AND publish_pending FROM _sync_repair"
            ),
            1
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT reread_pending FROM _replay_state"),
            1
        );
        assert_eq!(
            repair_scalar(
                &conn,
                "SELECT count(*) FROM vocab_field_clocks WHERE evidence='inferred'"
            ),
            10
        );
        assert_eq!(repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks WHERE word_id='v' AND ts=20 AND device='peer'"), 5);
        conn.execute_batch(
            "UPDATE _sync_repair SET capture_pending=0,publish_pending=0;
             UPDATE _replay_state SET reread_pending=NULL;
             UPDATE vocab_field_clocks SET ts=30,evidence='explicit' WHERE field_group='review';",
        )
        .unwrap();
        Db::activate_sync_repair(&conn, true).unwrap();
        assert_eq!(
            repair_scalar(
                &conn,
                "SELECT capture_pending OR publish_pending FROM _sync_repair"
            ),
            0
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT reread_pending IS NULL FROM _replay_state"),
            1
        );
        assert_eq!(
            repair_scalar(
                &conn,
                "SELECT count(*) FROM vocab_field_clocks WHERE evidence='explicit' AND ts=30"
            ),
            2
        );
        assert_eq!(dump(&conn).state, before.state);
    }

    #[test]
    fn repair_migration_and_activation_failures_roll_back_and_retry() {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_up_to(&conn, 99).unwrap();
        let previous = repair_scalar(&conn, "SELECT version FROM schema_version");
        conn.execute_batch("CREATE TABLE blank_positions (bad TEXT);")
            .unwrap();
        assert!(Db::upgrade_library(&conn, false).is_err());
        assert_eq!(
            repair_scalar(&conn, "SELECT version FROM schema_version"),
            previous
        );
        assert!(!conn
            .column_exists(None, "_tombstones", "note_policy")
            .unwrap());
        assert!(!conn.column_exists(None, "notes", "retained_from").unwrap());
        conn.execute_batch("DROP TABLE blank_positions;").unwrap();
        Db::upgrade_library(&conn, false).unwrap();
        conn.execute_batch(
            "INSERT INTO vocab_words(id,source,word,definition,created_at,updated_at)
                VALUES ('v','quiz','word','definition',1,5);
             INSERT INTO _replay_state(peer_device,updated_at) VALUES ('peer',6);
             CREATE TRIGGER reject_reread BEFORE UPDATE ON _replay_state BEGIN
                 SELECT RAISE(ABORT, 'failed reread');
             END;",
        )
        .unwrap();
        assert!(Db::activate_sync_repair(&conn, true).is_err());
        assert_eq!(repair_scalar(&conn, "SELECT count(*) FROM _sync_repair"), 0);
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
            0
        );
        conn.execute_batch("DROP TRIGGER reject_reread;").unwrap();
        Db::activate_sync_repair(&conn, true).unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
            5
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT reread_pending FROM _replay_state"),
            1
        );
    }

    #[test]
    fn repair_cleanup_without_foreign_keys_preserves_detached_origins() {
        let mut conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys=OFF;
             INSERT INTO books(id,title,author,file_path,created_at,updated_at)
                VALUES ('b','title','author','books/b.epub',1,2);
             INSERT INTO notes(id,scope,retained_from,anchor_kind,created_at,updated_at)
                VALUES ('n','detached','b','selection',1,2);
             INSERT INTO blank_positions(note_id,retained_from,updated_at,updated_by_device)
                VALUES ('blank','b',3,'dev');
             INSERT INTO vocab_words(id,book_id,word,definition,created_at,updated_at)
                VALUES ('v','b','word','definition',1,5);
             INSERT INTO vocab_review_shadow VALUES ('v','{}',5,'dev','inferred');
             INSERT INTO _sync_repair_conflicts VALUES
                ('vocab','v',NULL,'old'),('book','b',NULL,'source'),
                ('note','missing','b','scoped'),('note','n',NULL,'retained');",
        )
        .unwrap();
        Db::activate_sync_repair(&conn, true).unwrap();
        let tx = conn.transaction().unwrap();
        crate::sync::merge::cascade_delete(&tx, "book", "b", 9).unwrap();
        tx.commit().unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM vocab_field_clocks"),
            0
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM vocab_review_shadow"),
            0
        );
        assert_eq!(
            repair_scalar(
                &conn,
                "SELECT count(*) FROM blank_positions WHERE retained_from='b'"
            ),
            1
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM notes WHERE retained_from='b'"),
            1
        );
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM _sync_repair_conflicts"),
            1
        );
        conn.execute("DELETE FROM notes WHERE id='n'", []).unwrap();
        assert_eq!(
            repair_scalar(&conn, "SELECT count(*) FROM _sync_repair_conflicts"),
            0
        );
    }

    fn seed_books_with_covers(db: &Db, books: usize, cover_bytes: usize) {
        let conn = db.conn.lock().unwrap();
        conn.execute_batch("BEGIN").unwrap();
        for i in 0..books {
            let cover: Vec<u8> = (0..cover_bytes).map(|b| (b * 31 + i) as u8).collect();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, created_at, updated_at, cover_data)
                 VALUES (?1, ?2, 'A', ?3, 'epub', ?4, ?4, ?5)",
                params![format!("b{i}"), format!("Book {i}"), format!("books/b{i}.epub"), i as i64, cover],
            )
            .unwrap();
        }
        conn.execute_batch("COMMIT").unwrap();
    }

    #[test]
    fn read_pool_hands_concurrent_callers_different_connections() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        assert_eq!(db.read_conn.len(), READ_POOL_SIZE);
        // Holding every reader at once must not deadlock: each `reader()`
        // call finds a different idle connection.
        let guards: Vec<_> = (0..READ_POOL_SIZE).map(|_| db.reader()).collect();
        for guard in &guards {
            let one: i64 = guard.query_row("SELECT 1", [], |r| r.get(0)).unwrap();
            assert_eq!(one, 1);
        }
        let distinct: std::collections::HashSet<*const Connection> =
            guards.iter().map(|g| &**g as *const Connection).collect();
        assert_eq!(distinct.len(), READ_POOL_SIZE);
    }

    #[test]
    fn every_pooled_reader_sees_a_committed_write() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        // Open a read on each pooled connection first so none of them is
        // fresh — a reader that had already looked must still see the write.
        for _ in 0..READ_POOL_SIZE * 2 {
            let n: i64 = db
                .reader()
                .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 0);
        }
        seed_books_with_covers(&db, 3, 8);
        for _ in 0..READ_POOL_SIZE * 2 {
            let n: i64 = db
                .reader()
                .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 3);
        }
    }

    #[test]
    fn a_single_connection_pool_still_serves_reads() {
        let conn = Connection::open_in_memory().unwrap();
        let pool = ReadPool::single(Arc::new(ConnMutex::new(conn)));
        let one: i64 = pool
            .lock()
            .unwrap()
            .query_row("SELECT 1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(one, 1);
    }

    /// A batch loop that calls `yield_to_waiters` between batches lets a
    /// queued writer in after the batch in progress, instead of winning the
    /// unfair mutex back for its whole run. Counts batches, not milliseconds,
    /// so scheduler noise cannot flip it.
    #[test]
    fn yield_to_waiters_lets_a_queued_writer_in_after_one_batch() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::Duration;

        let conn = Arc::new(ConnMutex::new(Connection::open_in_memory().unwrap()));
        let batches = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let background = {
            let (conn, batches, stop) =
                (Arc::clone(&conn), Arc::clone(&batches), Arc::clone(&stop));
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) && batches.load(Ordering::SeqCst) < 200 {
                    let guard = conn.lock().unwrap();
                    std::thread::sleep(Duration::from_millis(10));
                    drop(guard);
                    batches.fetch_add(1, Ordering::SeqCst);
                    conn.yield_to_waiters();
                }
            })
        };
        while batches.load(Ordering::SeqCst) < 2 {
            std::thread::yield_now();
        }
        let mut worst = 0;
        for _ in 0..10 {
            let before = batches.load(Ordering::SeqCst);
            drop(conn.lock().unwrap());
            worst = worst.max(batches.load(Ordering::SeqCst) - before);
        }
        stop.store(true, Ordering::SeqCst);
        background.join().unwrap();
        assert!(
            worst <= 2,
            "a queued writer waited through {worst} background batches"
        );
        assert_eq!(conn.waiters.load(Ordering::SeqCst), 0);
    }

    /// How long a library-list read waits while a background pass holds a
    /// reader for a long scan (the cover backfill reads every cover blob).
    /// Run with `cargo test --release read_pool_latency -- --ignored --nocapture`.
    #[test]
    #[ignore = "benchmark"]
    fn read_pool_latency_benchmark() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        seed_books_with_covers(&db, 300, 400_000);
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let background = {
            let db = db.clone();
            let stop = Arc::clone(&stop);
            std::thread::spawn(move || {
                let mut scans = 0;
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let conn = db.reader();
                    let mut stmt = conn
                        .prepare("SELECT id, cover_data FROM books WHERE LENGTH(cover_data) > 0")
                        .unwrap();
                    let total: usize = stmt
                        .query_map([], |r| r.get::<_, Vec<u8>>(1))
                        .unwrap()
                        .map(|b| b.unwrap().len())
                        .sum();
                    assert!(total > 0);
                    drop(stmt);
                    drop(conn);
                    scans += 1;
                    // Give a waiting caller a fair chance at the lock between
                    // scans; `std::sync::Mutex` is not fair, and without this
                    // gap a single connection starves the other thread outright.
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                scans
            })
        };
        std::thread::sleep(std::time::Duration::from_millis(50));
        let mut waits = Vec::new();
        for _ in 0..40 {
            let started = std::time::Instant::now();
            let conn = db.reader();
            let _: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM books WHERE status = 'reading' OR status IS NOT NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            drop(conn);
            waits.push(started.elapsed().as_secs_f64() * 1e3);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let scans = background.join().unwrap();
        waits.sort_by(|a, b| a.partial_cmp(b).unwrap());
        eprintln!(
            "read pool ({} conns): short read p50 {:.2} ms, p90 {:.2} ms, max {:.2} ms ({scans} background scans)",
            db.read_conn.len(),
            waits[waits.len() / 2],
            waits[waits.len() * 9 / 10],
            waits[waits.len() - 1]
        );
    }

    #[test]
    fn lantern_lower_folds_non_ascii_like_rust() {
        let conn = Connection::open_in_memory().unwrap();
        register_unicode_lower(&conn).unwrap();

        let lowered: String = conn
            .query_row("SELECT lantern_lower(?1)", params!["ÉMILE"], |r| r.get(0))
            .unwrap();
        assert_eq!(lowered, "ÉMILE".to_lowercase());
        assert_eq!(lowered, "émile");

        // Cyrillic folds too; SQLite's own LOWER() would leave it alone.
        let lower = |value: &str| -> String {
            conn.query_row("SELECT lantern_lower(?1)", params![value], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(lower("Анна"), "анна");
        let sqlite_builtin: String = conn
            .query_row("SELECT LOWER(?1)", params!["Анна"], |r| r.get(0))
            .unwrap();
        assert_eq!(sqlite_builtin, "Анна");
    }

    #[test]
    fn lantern_lower_passes_null_through() {
        let conn = Connection::open_in_memory().unwrap();
        register_unicode_lower(&conn).unwrap();

        let null_result: Option<String> = conn
            .query_row("SELECT lantern_lower(NULL)", [], |r| r.get(0))
            .unwrap();
        assert_eq!(null_result, None);
    }

    #[test]
    fn registered_lower_folds_both_sides_of_the_search_predicate() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();

        // The exact predicate shape the search commands now use.
        let matched: bool = conn
            .query_row(
                "SELECT lantern_lower(?1) LIKE ?2 ESCAPE '\\'",
                params!["Émile ou De l'éducation", sqlite_contains_pattern("ÉMILE")],
                |r| r.get(0),
            )
            .unwrap();
        assert!(matched);
    }

    #[test]
    fn sqlite_like_pattern_escapes_wildcards_and_escape_character() {
        assert_eq!(
            sqlite_contains_pattern("100%_ready\\now"),
            "%100\\%\\_ready\\\\now%"
        );

        let conn = Connection::open_in_memory().unwrap();
        let literal_match: bool = conn
            .query_row(
                "SELECT '100%_ready\\now' LIKE ?1 ESCAPE '\\'",
                params![sqlite_contains_pattern("100%_ready\\now")],
                |row| row.get(0),
            )
            .unwrap();
        let wildcard_match: bool = conn
            .query_row(
                "SELECT '100Xaready\\now' LIKE ?1 ESCAPE '\\'",
                params![sqlite_contains_pattern("100%_ready\\now")],
                |row| row.get(0),
            )
            .unwrap();
        assert!(literal_match);
        assert!(!wildcard_match);
    }

    /// Regression for PR #192 review finding #1: `init_split` opens the
    /// SQLite file at `db_dir` but resolves binary blobs against
    /// `data_dir`. Migrated iCloud users have `db_dir = local` and
    /// `data_dir = ubiquity`, so a relative `books/foo.epub` walks into
    /// the iCloud folder where the file actually lives — not into an
    /// empty local mirror.
    #[test]
    fn init_split_opens_db_in_db_dir_resolves_blobs_in_data_dir() {
        let db_dir = TempDir::new().unwrap();
        let data_dir = TempDir::new().unwrap();
        let (db, _) = Db::init_split(db_dir.path(), data_dir.path()).unwrap();

        // SQLite file landed in db_dir (NOT data_dir).
        assert!(db_dir.path().join(DB_FILE_NAME).exists());
        assert!(!data_dir.path().join(DB_FILE_NAME).exists());

        // books/ subdir was created in data_dir (NOT db_dir).
        assert!(data_dir.path().join("books").exists());
        assert!(!db_dir.path().join("books").exists());

        // resolve_path uses data_dir as the base.
        let resolved = db.resolve_path("books/foo.epub").unwrap();
        assert_eq!(resolved, data_dir.path().join("books/foo.epub"));
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    /// A panic while a connection guard is held used to poison the mutex:
    /// `reader()` then panicked and every `.lock().map_err(..)` write
    /// returned "poisoned lock" until the app restarted.
    #[test]
    fn a_panic_holding_the_connection_does_not_break_later_reads_and_writes() {
        let (_dir, db) = setup();
        db.conn
            .lock()
            .unwrap()
            .execute_batch("CREATE TABLE poison_probe (v INTEGER)")
            .unwrap();

        // Writer: panic with a hand-opened transaction still in flight.
        let writer = db.clone();
        let result = std::panic::catch_unwind(move || {
            let conn = writer.conn.lock().unwrap();
            conn.execute_batch("BEGIN; INSERT INTO poison_probe VALUES (1);")
                .unwrap();
            panic!("simulated bug mid-write");
        });
        assert!(result.is_err());

        // Reader: panic while holding the read connection.
        let reader = db.clone();
        let result = std::panic::catch_unwind(move || {
            let _guard = reader.reader();
            panic!("simulated bug mid-read");
        });
        assert!(result.is_err());

        // Both connections are usable again, and the half-done write was
        // rolled back rather than left open (which would have blocked the
        // next BEGIN with "cannot start a transaction within a transaction").
        {
            let conn = db.conn.lock().expect("writer recovers");
            assert!(conn.is_autocommit());
            let rows: i64 = conn
                .query_row("SELECT COUNT(*) FROM poison_probe", [], |r| r.get(0))
                .unwrap();
            assert_eq!(rows, 0);
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute("INSERT INTO poison_probe VALUES (2)", [])
                .unwrap();
            tx.commit().unwrap();
        }
        let rows: i64 = db
            .reader()
            .query_row("SELECT COUNT(*) FROM poison_probe", [], |r| r.get(0))
            .unwrap();
        assert_eq!(rows, 1);
        assert!(db.conn.try_lock().is_ok());
    }

    #[test]
    fn test_fresh_db_creates_schema_version() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let version: i64 = conn
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, MIGRATIONS.last().unwrap().0);
    }

    fn query_plan(conn: &Connection, sql: &str) -> String {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        rows.join("\n")
    }

    /// The hot-path queries 078 exists for must seek an index, not scan the table.
    #[test]
    fn hot_path_queries_use_their_indexes() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let cases = [
            (
                "SELECT word_count, dwell_ms FROM reading_screen_dwells
                  WHERE word_count > 0 AND dwell_ms > 0 AND (word_count * 60000.0) / dwell_ms <= 1000
                  ORDER BY started_at DESC LIMIT 500",
                "idx_reading_screen_dwells_started",
            ),
            (
                "SELECT SUM(lookup_count), MAX(last_looked_up_at) FROM lookup_records
                  WHERE normalized_text = 'word'",
                "idx_lookup_records_text_recent",
            ),
            (
                "SELECT definition FROM lookup_records
                  WHERE normalized_text = 'word' AND definition <> ''
                  ORDER BY last_looked_up_at DESC LIMIT 1",
                "idx_lookup_records_text_recent",
            ),
            (
                "SELECT id, word, mastery FROM vocab_words
                  WHERE word COLLATE NOCASE IN ('Word', 'word')",
                "idx_vocab_words_word_nocase",
            ),
            (
                "SELECT EXISTS(SELECT 1 FROM vocab_words
                  WHERE word = 'word' COLLATE NOCASE AND list_status = 'confirmed')",
                "idx_vocab_words_word_nocase",
            ),
            (
                "SELECT id FROM books ORDER BY books.updated_at DESC, books.id ASC LIMIT 21",
                "idx_books_updated",
            ),
        ];
        for (sql, index) in cases {
            let plan = query_plan(&conn, sql);
            assert!(
                plan.contains(index),
                "expected {index} in plan for {sql}:\n{plan}"
            );
            assert!(
                !plan.contains("USE TEMP B-TREE FOR ORDER BY"),
                "sort should come from the index for {sql}:\n{plan}"
            );
        }
    }

    #[test]
    fn test_fresh_db_creates_all_tables() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let tables: Vec<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(tables.contains(&"books".to_string()));
        assert!(tables.contains(&"settings".to_string()));
        assert!(tables.contains(&"highlights".to_string()));
        assert!(tables.contains(&"vocab_words".to_string()));
        assert!(tables.contains(&"chats".to_string()));
        assert!(tables.contains(&"chat_messages".to_string()));
        assert!(tables.contains(&"translations".to_string()));
        assert!(tables.contains(&"book_settings".to_string()));
        assert!(tables.contains(&"schema_version".to_string()));
        assert!(tables.contains(&"_replay_state".to_string()));
        assert!(tables.contains(&"_tombstones".to_string()));
        assert!(tables.contains(&"_pending_publish".to_string()));
        assert!(tables.contains(&"word_mark_exceptions".to_string()));
        assert!(tables.contains(&"custom_fonts".to_string()));
        assert!(tables.contains(&"book_assets".to_string()));
        assert!(tables.contains(&"book_asset_local_state".to_string()));
        assert!(tables.contains(&"ocr_jobs".to_string()));
    }

    #[test]
    fn test_idempotent_migrations() {
        let (_dir, db) = setup();
        // Running init again should not fail
        let conn = db.conn.lock().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let version: i64 = conn
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, MIGRATIONS.last().unwrap().0);
    }

    #[test]
    fn test_books_has_format_column() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let now_ms = crate::time::now_ms();
        // Insert without format — should default to 'epub'
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'Test', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
            params![now_ms],
        )
        .unwrap();
        let format: String = conn
            .query_row("SELECT format FROM books WHERE id = 'b1'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(format, "epub");
    }

    #[test]
    fn test_schema_version_count() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        // Should have exactly one row
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);
    }

    // -----------------------------------------------------------------------
    // Migration 009 integrity — TEXT → INTEGER millis conversion.
    //
    // These tests seed a v8 DB with realistic RFC-3339 strings matching every
    // precision chrono's to_rfc3339() emits (bare, .SSS, nanosecond, `Z` vs
    // `+00:00` suffix), run migration 9 via the framework, and verify each
    // row's INTEGER value equals the instant the string names, in milliseconds.
    // -----------------------------------------------------------------------

    fn rfc3339_to_millis(s: &str) -> i64 {
        crate::time::parse_rfc3339_ms(s)
            .unwrap_or_else(|| panic!("test bug: malformed RFC-3339: {s}"))
    }

    fn seed_v8(dir: &TempDir) -> Connection {
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
            .unwrap();
        Db::run_migrations_up_to(&conn, 8).unwrap();
        conn
    }

    /// Book summaries join background work: the summary choice goes where a
    /// background model is chosen, and stays where it is the only choice.
    #[test]
    fn test_migration_093_summary_model_joins_background() {
        type Seeded<'a> = &'a [(&'a str, &'a str)];
        let cases: [(Seeded, Option<&str>); 5] = [
            (&[], None),
            (
                &[
                    ("ai_summary_profile_id", "m1"),
                    ("ai_background_profile_id", "m1"),
                ],
                None,
            ),
            (
                &[
                    ("ai_summary_profile_id", "m1"),
                    ("ai_background_profile_id", "m2"),
                ],
                None,
            ),
            (&[("ai_summary_profile_id", "m1")], Some("m1")),
            (
                &[
                    ("ai_summary_profile_id", "m1"),
                    ("ai_background_profile_id", " "),
                ],
                Some("m1"),
            ),
        ];
        for (seeded, summary_after) in cases {
            register_sqlite_vec();
            let dir = TempDir::new().unwrap();
            let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
            Db::run_migrations_up_to(&conn, 92).unwrap();
            for (key, value) in seeded {
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                    rusqlite::params![key, value],
                )
                .unwrap();
            }
            let background_before: Option<String> = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'ai_background_profile_id'",
                    [],
                    |row| row.get(0),
                )
                .ok();
            Db::run_migrations_up_to(&conn, 93).unwrap();
            let summary: Option<String> = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'ai_summary_profile_id'",
                    [],
                    |row| row.get(0),
                )
                .ok();
            let background_after: Option<String> = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'ai_background_profile_id'",
                    [],
                    |row| row.get(0),
                )
                .ok();
            assert_eq!(summary.as_deref(), summary_after, "seeded {seeded:?}");
            assert_eq!(background_after, background_before, "seeded {seeded:?}");
        }
    }

    /// Migration 105 on a library with an indexed book: nothing already there
    /// changes. Then the version before it opens the upgraded library, and its
    /// own statements still work and still clear the rows it knows nothing of.
    #[test]
    fn test_migration_105_keeps_the_library_and_lets_the_older_version_open_it() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        let conn = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&conn, 104).unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b1','T','A','books/b1.epub','reading',42,1,1);
             INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('b1','sha',1,1,'ready',1);
             INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                 VALUES ('c1','b1',0,0,'body','body',1,1);",
        )
        .unwrap();
        let count = |conn: &Connection, table: &str| -> i64 {
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
        };
        Db::run_migrations_on(&conn).unwrap();
        for table in ["books", "book_index_state", "book_chunks"] {
            assert_eq!(count(&conn, table), 1, "{table}");
        }
        conn.execute_batch(
            "INSERT INTO book_relation_passages VALUES ('b1','p',0,0,0,'done');
             INSERT INTO book_name_links VALUES ('b1','a','b','same','q',0,0,NULL);
             INSERT INTO book_passage_names VALUES ('b1','p','a','',0,0,'given');",
        )
        .unwrap();
        drop(conn);

        let older = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&older, 104).unwrap();
        older
            .execute(
                "UPDATE book_index_state SET status = 'building' WHERE book_id = 'b1'",
                [],
            )
            .unwrap();
        assert_eq!(count(&older, "book_relation_passages"), 0);
        assert_eq!(count(&older, "book_name_links"), 0);
        assert_eq!(count(&older, "book_passage_names"), 0);
        older
            .execute("DELETE FROM book_index_state WHERE book_id = 'b1'", [])
            .unwrap();
        assert_eq!(count(&older, "books"), 1);
    }

    /// Migration 108 on answers of 107: they stay, without a sort. Then the
    /// version before it opens the library and makes the index anew.
    #[test]
    fn test_migration_108_keeps_the_answers_on_file() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        let conn = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&conn, 107).unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b1','T','A','books/b1.epub','reading',42,1,1);
             INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('b1','sha',1,1,'ready',1);
             INSERT INTO book_passage_names VALUES ('b1','p','Ann','',1,3), ('b1','p','Ann','Annie',0,2);",
        )
        .unwrap();
        Db::run_migrations_on(&conn).unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let rows = |conn: &Connection| -> Vec<String> {
            let mut statement = conn
                .prepare(
                    "SELECT name || '/' || other_name || '/' || several || '/' || since_chunk || '/' || sort
                     FROM book_passage_names ORDER BY other_name",
                )
                .unwrap();
            let rows = statement.query_map([], |row| row.get(0)).unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        };
        assert_eq!(rows(&conn), ["Ann//1/3/", "Ann/Annie/0/2/"]);
        drop(conn);

        let older = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&older, 107).unwrap();
        for status in ["building", "ready"] {
            older
                .execute("UPDATE book_index_state SET status = ?1", [status])
                .unwrap();
        }
        assert!(rows(&older).is_empty());
    }

    /// Migration 109 on a library of 4.4.1 (schema 108): every table that was
    /// there keeps every row and value, the notes made so far are marked for
    /// sharing, and 4.4.1 can still open the library and write notes.
    #[test]
    fn test_migration_109_keeps_a_4_4_1_library() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join(DB_FILE_NAME);
        let conn = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&conn, 108).unwrap();
        let note = "(book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)";
        conn.execute_batch(&format!(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b1','T','A','books/b1.epub','reading',42,1,1), ('b2','U','B','books/b2.epub','unread',0,1,1);
             INSERT INTO pregloss_cache {note} VALUES ('b1',0,'h',1,NULL,'[]',5), ('b1',1,'en:h',1,9,'[{{}}]',6);
             INSERT INTO sentence_gloss_cache {note} VALUES ('b1',0,'h',1,0,'[]',7);
             INSERT INTO weave_cache {note} VALUES ('b2',0,'h',1,0,'[]',8);
             INSERT INTO _tombstones (entity, id, ts) VALUES ('book','gone',3);"
        ))
        .unwrap();
        let strings = |conn: &Connection, sql: &str| -> Vec<String> {
            let mut statement = conn.prepare(sql).unwrap();
            let rows = statement.query_map([], |row| row.get(0)).unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        };
        let tables = strings(
            &conn,
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'schema_version'
               AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE 'sqlite_%'",
        );
        // Each old table's rows, over the columns it had.
        let selects: Vec<String> = tables
            .iter()
            .map(|table| {
                let columns = strings(&conn, &format!("SELECT quote(name) FROM pragma_table_info('{table}')"));
                let columns = columns.iter().map(|c| format!("quote({})", c.replace('\'', "\""))).collect::<Vec<_>>();
                format!("SELECT {} FROM \"{table}\" ORDER BY 1", columns.join(" || ',' || "))
            })
            .collect();
        let dump = |conn: &Connection| selects.iter().map(|sql| strings(conn, sql)).collect::<Vec<_>>();
        let before = dump(&conn);
        assert!(before.iter().any(|rows| !rows.is_empty()));

        // Without the sync repair, which marks the library as its own where it is on.
        Db::upgrade_library(&conn, false).unwrap();
        // A second run, as after a rewound watermark.
        conn.execute("UPDATE schema_version SET version = 108", []).unwrap();
        Db::upgrade_library(&conn, false).unwrap();
        assert_eq!(dump(&conn), before);
        assert_eq!(strings(&conn, "SELECT book_id || changed || published FROM ai_notes_own"), ["b110"]);
        drop(conn);

        let older = Connection::open(&path).unwrap();
        Db::run_migrations_up_to(&older, 108).unwrap();
        older
            .execute_batch(&format!(
                "INSERT INTO pregloss_cache {note} VALUES ('b2',0,'h',1,0,'[]',9);
                 DELETE FROM sentence_gloss_cache WHERE book_id = 'b1';"
            ))
            .unwrap();
        assert_eq!(strings(&older, "SELECT book_id || changed FROM ai_notes_own ORDER BY 1"), ["b11", "b21"]);
    }

    /// Migration 110 forgets the hint places of single characters, and nothing else.
    #[test]
    fn test_migration_110_forgets_one_character_hint_places() {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_up_to(&conn, 109).unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b','T','A','books/b.epub','reading',42,1,1);
             INSERT INTO weave_anchor (book_id, lemma, quote, section_index, ordinal, created_at)
                 VALUES ('b','anger','气',3,0,1), ('b','hesitate','犹豫',1,2,1);",
        )
        .unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let left: (i64, String, i64) = conn
            .query_row("SELECT COUNT(*), MAX(quote), MAX(ordinal) FROM weave_anchor", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .unwrap();
        assert_eq!(left, (1, "犹豫".to_string(), 2));
        let books: i64 = conn.query_row("SELECT COUNT(*) FROM books", [], |row| row.get(0)).unwrap();
        assert_eq!(books, 1);
    }

    /// Migration 106: which keyless services are taken to have had a key, and
    /// that neither a second run nor the version before it upsets the answer.
    #[test]
    fn test_migration_106_marks_only_services_that_had_a_key() {
        let library = |vectors: bool| {
            let conn = Connection::open_in_memory().unwrap();
            Db::run_migrations_up_to(&conn, 105).unwrap();
            let profile = |id: &str, provider: &str, latency: Option<i64>| {
                conn.execute(
                    "INSERT INTO ai_profiles (id, label, provider, auth_mode, model, last_latency_ms, created_at, updated_at)
                     VALUES (?1, ?1, ?2, 'api_key', 'm', ?3, 1, 1)",
                    params![id, provider, latency],
                )
                .unwrap();
            };
            profile("untouched", "openai", None);
            profile("answered", "deepseek", Some(9));
            profile("deepseek", "deepseek", None);
            profile("keyed", "custom", Some(9));
            profile("listed", "deepseek", None);
            profile("was-local", "deepseek", None);
            if !vectors {
                profile("relay-no-list", "openai", None);
                profile("signed-in", "openai", None);
                profile("signed-in-v1", "openai", None);
            }
            conn.execute_batch(
                "INSERT INTO ai_credentials (id, profile_id, label, secret_ref, masked_suffix, created_at, updated_at)
                 VALUES ('k', 'keyed', 'K', 'r', 'x', 1, 1);
                 INSERT INTO ai_model_checks VALUES
                 ('listed', 'deepseek https://a.example', 'old', 'offered', '[]', 1),
                 ('was-local', 'ollama http://127.0.0.1', 'old', 'offered', '[]', 1),
                 ('relay-no-list', 'openai https://relay.example/v1', 'old', 'unlisted', '[]', 1),
                 ('signed-in', 'openai https://api.openai.com', 'old', 'unlisted', '[]', 1),
                 ('signed-in-v1', 'openai https://api.openai.com/v1', 'old', 'unlisted', '[]', 1);",
            )
            .unwrap();
            if vectors {
                add_vector(&conn);
            }
            conn
        };
        fn add_vector(conn: &Connection) {
            conn.execute_batch(
                "INSERT INTO book_chunk_embeddings (chunk_id, book_id, embedding, dimensions, model, source_sha256, created_at)
                 VALUES ('c', 'b', x'00', 1536, 'text-embedding-3-small', 's', 1);",
            )
            .unwrap();
        }
        let marked = |conn: &Connection| -> Vec<String> {
            conn.prepare("SELECT profile_id FROM ai_embedding_capabilities ORDER BY profile_id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };

        let conn = library(true);
        Db::run_migrations_on(&conn).unwrap();
        assert_eq!(marked(&conn), ["answered", "listed", "untouched"]);

        let conn = library(false);
        Db::run_migrations_on(&conn).unwrap();
        assert_eq!(marked(&conn), ["answered", "listed", "relay-no-list"]);
        // The working service makes vectors later; a second run learns nothing
        // from them about the entry that never had a key.
        add_vector(&conn);
        conn.execute_batch(include_str!("../migrations/106_search_service_keys.sql"))
            .unwrap();
        assert_eq!(marked(&conn), ["answered", "listed", "relay-no-list"]);

        // The version before this one opens the library and removes a key.
        Db::run_migrations_up_to(&conn, 105).unwrap();
        conn.execute("DELETE FROM ai_credentials WHERE id = 'k'", [])
            .unwrap();
        assert_eq!(
            marked(&conn),
            ["answered", "keyed", "listed", "relay-no-list"]
        );
    }

    /// Migration 086 on a library that still has the vec0 chunk-vector table,
    /// with rows in it — every library before this migration has one. The
    /// DROP has to go through the sqlite-vec module and take its shadow
    /// tables along; a failure here is an app that does not start.
    #[test]
    fn test_migration_086_drops_a_populated_vec0_chunk_table() {
        register_sqlite_vec();
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        Db::run_migrations_up_to(&conn, 85).unwrap();
        conn.execute_batch(
            "CREATE VIRTUAL TABLE book_chunk_vectors USING vec0(
                 chunk_id TEXT PRIMARY KEY,
                 book_id TEXT,
                 embedding float[3]
             );
             INSERT INTO book_chunk_vectors (chunk_id, book_id, embedding)
                 VALUES ('c1', 'b1', '[0.1, 0.2, 0.3]'), ('c2', 'b1', '[0.3, 0.2, 0.1]');",
        )
        .unwrap();
        let vector_tables = |conn: &Connection| -> i64 {
            conn.query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name LIKE 'book_chunk_vectors%'",
                [],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert!(
            vector_tables(&conn) > 1,
            "vec0 keeps shadow tables beside it"
        );

        Db::run_migrations_up_to(&conn, 86).unwrap();
        assert_eq!(
            vector_tables(&conn),
            0,
            "the table and every shadow table are gone"
        );
        let version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(version, 86);
    }

    /// Migration 085 on a library that already has words: saved words are
    /// backfilled from `created_at` (what the stats used before), watchlist
    /// words stay undated, and from then on every write path dates a word by
    /// when it entered the formal list (issue #68).
    #[test]
    fn test_migration_085_dates_confirmed_words() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
        Db::run_migrations_up_to(&conn, 84).unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b1','T','A','books/b1.epub','reading',0,1,1);
             INSERT INTO vocab_words (id, book_id, word, definition, mastery, list_status, created_at, updated_at)
                 VALUES ('saved','b1','saved','d','new','confirmed',100,150),
                        ('watched','b1','watched','d','new','watchlist',200,250);",
        )
        .unwrap();
        Db::run_migrations_up_to(&conn, 85).unwrap();
        let confirmed_at = |id: &str| -> Option<i64> {
            conn.query_row(
                "SELECT confirmed_at FROM vocab_words WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(
            confirmed_at("saved"),
            Some(100),
            "backfilled from created_at"
        );
        assert_eq!(confirmed_at("watched"), None);

        // Promotion off the watchlist: dated by the write that promoted it.
        conn.execute(
            "UPDATE vocab_words SET list_status = 'confirmed', updated_at = 900 WHERE id = 'watched'",
            [],
        )
        .unwrap();
        assert_eq!(confirmed_at("watched"), Some(900));
        // Re-asserting the status (a replayed event, a snapshot upsert) keeps
        // the first date.
        conn.execute(
            "UPDATE vocab_words SET list_status = 'confirmed', updated_at = 950 WHERE id = 'watched'",
            [],
        )
        .unwrap();
        assert_eq!(confirmed_at("watched"), Some(900));
        // Back to the watchlist clears it.
        conn.execute(
            "UPDATE vocab_words SET list_status = 'watchlist', updated_at = 990 WHERE id = 'watched'",
            [],
        )
        .unwrap();
        assert_eq!(confirmed_at("watched"), None);

        // Saved directly: dated by its creation. A carried date (snapshot
        // restore) wins.
        conn.execute_batch(
            "INSERT INTO vocab_words (id, book_id, word, definition, mastery, list_status, created_at, updated_at)
                 VALUES ('direct','b1','direct','d','new','confirmed',300,300);
             INSERT INTO vocab_words (id, book_id, word, definition, mastery, list_status, created_at, updated_at, confirmed_at)
                 VALUES ('restored','b1','restored','d','new','confirmed',300,400,350);",
        )
        .unwrap();
        assert_eq!(confirmed_at("direct"), Some(300));
        assert_eq!(confirmed_at("restored"), Some(350));
    }

    #[test]
    fn test_migration_009_converts_book_timestamps() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        // Cover every format chrono to_rfc3339() can emit.
        let ts_bare = "2024-01-15T12:34:56+00:00"; // no sub-second
        let ts_millis = "2024-06-15T12:34:56.789+00:00"; // 3 digits
        let ts_nanos = "2026-03-10T08:15:30.123456789+00:00"; // 9 digits
        let ts_z = "2025-12-25T00:00:00Z"; // Z suffix, no frac
        let ts_z_millis = "2025-12-25T00:00:00.500Z"; // Z suffix with millis

        for (id, c, u) in [
            ("b1", ts_bare, ts_millis),
            ("b2", ts_nanos, ts_z),
            ("b3", ts_z_millis, ts_bare),
        ] {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES (?1, 'T', 'A', 'books/x.epub', 'reading', 0, ?2, ?3)",
                params![id, c, u],
            ).unwrap();
        }

        Db::run_migrations_up_to(&conn, 9).unwrap();

        // Verify column types are INTEGER.
        let (ty_c, ty_u): (String, String) = {
            let mut types = std::collections::HashMap::new();
            let mut stmt = conn.prepare("PRAGMA table_info(books)").unwrap();
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
                .unwrap();
            for row in rows {
                let (n, t) = row.unwrap();
                types.insert(n, t);
            }
            (
                types.remove("created_at").unwrap(),
                types.remove("updated_at").unwrap(),
            )
        };
        assert_eq!(ty_c, "INTEGER");
        assert_eq!(ty_u, "INTEGER");

        // Verify values.
        for (id, expected_c, expected_u) in [
            (
                "b1",
                rfc3339_to_millis(ts_bare),
                rfc3339_to_millis(ts_millis),
            ),
            ("b2", rfc3339_to_millis(ts_nanos), rfc3339_to_millis(ts_z)),
            (
                "b3",
                rfc3339_to_millis(ts_z_millis),
                rfc3339_to_millis(ts_bare),
            ),
        ] {
            let (c, u): (i64, i64) = conn
                .query_row(
                    "SELECT created_at, updated_at FROM books WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(c, expected_c, "book {id} created_at mismatch");
            assert_eq!(u, expected_u, "book {id} updated_at mismatch");
        }
    }

    #[test]
    fn test_migration_009_adds_updated_at_to_append_only_tables() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        // Parent book.
        let book_ts = "2024-01-15T12:34:56+00:00";
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/x.epub', 'reading', 0, ?1, ?1)",
            params![book_ts],
        ).unwrap();

        // Bookmark, highlight (both had only created_at pre-migration).
        let bm_ts = "2024-02-20T08:00:00+00:00";
        conn.execute(
            "INSERT INTO bookmarks (id, book_id, cfi, created_at)
             VALUES ('bm1', 'b1', 'epubcfi(/6/4!)', ?1)",
            params![bm_ts],
        )
        .unwrap();
        let hl_ts = "2024-03-01T10:30:45.500+00:00";
        conn.execute(
            "INSERT INTO highlights (id, book_id, cfi_range, color, created_at)
             VALUES ('hl1', 'b1', 'epubcfi(/6/4!/2)', 'yellow', ?1)",
            params![hl_ts],
        )
        .unwrap();

        // Translation + chat_message (also created_at-only).
        let tr_ts = "2024-04-10T14:15:00+00:00";
        conn.execute(
            "INSERT INTO translations (id, book_id, source_text, translated_text, target_language, created_at)
             VALUES ('tr1', 'b1', 'hello', '你好', 'zh', ?1)",
            params![tr_ts],
        ).unwrap();

        let chat_ts = "2024-05-15T09:00:00+00:00";
        conn.execute(
            "INSERT INTO chats (id, book_id, title, pinned, created_at, updated_at)
             VALUES ('c1', 'b1', 'Chat', 0, ?1, ?1)",
            params![chat_ts],
        )
        .unwrap();
        let msg_ts = "2024-05-15T09:00:05+00:00";
        conn.execute(
            "INSERT INTO chat_messages (id, chat_id, role, content, created_at)
             VALUES ('m1', 'c1', 'user', 'hi', ?1)",
            params![msg_ts],
        )
        .unwrap();

        Db::run_migrations_up_to(&conn, 9).unwrap();

        // For append-only tables, updated_at should equal created_at.
        for (sql, expected) in [
            (
                "SELECT created_at, updated_at FROM bookmarks WHERE id = 'bm1'",
                rfc3339_to_millis(bm_ts),
            ),
            (
                "SELECT created_at, updated_at FROM highlights WHERE id = 'hl1'",
                rfc3339_to_millis(hl_ts),
            ),
            (
                "SELECT created_at, updated_at FROM translations WHERE id = 'tr1'",
                rfc3339_to_millis(tr_ts),
            ),
            (
                "SELECT created_at, updated_at FROM chat_messages WHERE id = 'm1'",
                rfc3339_to_millis(msg_ts),
            ),
        ] {
            let (c, u): (i64, i64) = conn
                .query_row(sql, [], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(c, expected, "{sql}: created_at mismatch");
            assert_eq!(
                u, expected,
                "{sql}: updated_at should equal created_at for append-only tables"
            );
        }
    }

    #[test]
    fn test_migration_009_collection_books_backfilled_with_migration_time() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        let book_ts = "2024-01-15T12:34:56+00:00";
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/x.epub', 'reading', 0, ?1, ?1)",
            params![book_ts],
        ).unwrap();
        let coll_ts = "2024-02-01T00:00:00+00:00";
        conn.execute(
            "INSERT INTO collections (id, name, sort_order, created_at) VALUES ('c1', 'Favorites', 0, ?1)",
            params![coll_ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO collection_books (collection_id, book_id) VALUES ('c1', 'b1')",
            [],
        )
        .unwrap();

        let before_migrate_ms = crate::time::now_ms();
        Db::run_migrations_up_to(&conn, 9).unwrap();
        let after_migrate_ms = crate::time::now_ms();

        let (c, u): (i64, i64) = conn.query_row(
            "SELECT created_at, updated_at FROM collection_books WHERE collection_id = 'c1' AND book_id = 'b1'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        // Backfilled with migration time — within the bracket [before, after].
        assert!(
            c >= before_migrate_ms - 1000 && c <= after_migrate_ms + 1000,
            "created_at {c} not in bracket"
        );
        assert!(
            u >= before_migrate_ms - 1000 && u <= after_migrate_ms + 1000,
            "updated_at {u} not in bracket"
        );
    }

    #[test]
    fn test_migration_009_vocab_next_review_nullable_preserved() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        let book_ts = "2024-01-15T12:34:56+00:00";
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/x.epub', 'reading', 0, ?1, ?1)",
            params![book_ts],
        ).unwrap();

        // One vocab with next_review_at set, one without.
        let nr_ts = "2024-07-01T00:00:00+00:00";
        conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, next_review_at, created_at, updated_at)
             VALUES ('v1', 'b1', 'hello', 'greeting', 'new', 0, ?1, ?2, ?2)",
            params![nr_ts, book_ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, next_review_at, created_at, updated_at)
             VALUES ('v2', 'b1', 'world', 'planet', 'new', 0, NULL, ?1, ?1)",
            params![book_ts],
        ).unwrap();

        Db::run_migrations_up_to(&conn, 9).unwrap();

        let nr1: Option<i64> = conn
            .query_row(
                "SELECT next_review_at FROM vocab_words WHERE id = 'v1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let nr2: Option<i64> = conn
            .query_row(
                "SELECT next_review_at FROM vocab_words WHERE id = 'v2'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(nr1, Some(rfc3339_to_millis(nr_ts)));
        assert_eq!(nr2, None);
    }

    #[test]
    fn test_migration_009_preserves_row_counts_and_fk_integrity() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        // Seed every table with some rows.
        let ts = "2024-06-15T12:00:00+00:00";
        for i in 0..5 {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES (?1, 'T', 'A', 'books/x.epub', 'reading', 0, ?2, ?2)",
                params![format!("b{i}"), ts],
            ).unwrap();
        }
        for i in 0..3 {
            conn.execute(
                "INSERT INTO bookmarks (id, book_id, cfi, created_at) VALUES (?1, 'b0', 'cfi', ?2)",
                params![format!("bm{i}"), ts],
            )
            .unwrap();
        }
        for i in 0..4 {
            conn.execute(
                "INSERT INTO highlights (id, book_id, cfi_range, color, created_at) VALUES (?1, 'b1', 'cfi', 'yellow', ?2)",
                params![format!("hl{i}"), ts],
            ).unwrap();
        }
        conn.execute(
            "INSERT INTO collections (id, name, sort_order, created_at) VALUES ('c1', 'Top', 0, ?1)",
            params![ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO collection_books (collection_id, book_id) VALUES ('c1', 'b0'), ('c1', 'b1')",
            [],
        ).unwrap();

        let counts_before: Vec<(String, i64)> = [
            "books",
            "bookmarks",
            "highlights",
            "collections",
            "collection_books",
            "vocab_words",
            "chats",
            "chat_messages",
            "translations",
        ]
        .iter()
        .map(|t| {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            (t.to_string(), n)
        })
        .collect();

        Db::run_migrations_up_to(&conn, 9).unwrap();

        // Row counts unchanged.
        for (t, expected) in counts_before {
            let n: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, expected, "{t} row count changed");
        }

        // FK integrity post-migration.
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        let violations: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(violations, 0, "foreign key violations after migration");
    }

    // -----------------------------------------------------------------------
    // Migration 011 integrity — `updated_by_device` backfill + `_pending_publish`
    // creation. Seeds a v10 DB with rows on every LWW-backed table, runs 011,
    // verifies the new column defaults to 'migration' on every legacy row and
    // the outbox is empty.
    // -----------------------------------------------------------------------

    #[test]
    fn test_migration_011_backfills_updated_by_device_and_creates_outbox() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
            .unwrap();
        Db::run_migrations_up_to(&conn, 10).unwrap();

        let ts = crate::time::now_ms();

        // Seed one row on every LWW-backed table (parents first).
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/x.epub', 'reading', 0, ?1, ?1)",
            params![ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO collections (id, name, sort_order, created_at, updated_at) VALUES ('c1', 'Top', 0, ?1, ?1)",
            params![ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO collection_books (collection_id, book_id, created_at, updated_at) VALUES ('c1', 'b1', ?1, ?1)",
            params![ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO highlights (id, book_id, cfi_range, color, created_at, updated_at)
             VALUES ('h1', 'b1', 'epubcfi(/6/4!/2)', 'yellow', ?1, ?1)",
            params![ts],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, created_at, updated_at)
             VALUES ('v1', 'b1', 'serendipity', 'fortunate accident', 'new', 0, ?1, ?1)",
            params![ts],
        ).unwrap();
        conn.execute(
            "INSERT INTO chats (id, book_id, title, pinned, created_at, updated_at)
             VALUES ('ch1', 'b1', 'New chat', 0, ?1, ?1)",
            params![ts],
        )
        .unwrap();

        // Apply migration 011.
        Db::run_migrations_up_to(&conn, 11).unwrap();

        // Every legacy row got the sentinel.
        for (sql, expected) in [
            ("SELECT updated_by_device FROM books WHERE id = 'b1'", "migration"),
            ("SELECT updated_by_device FROM collections WHERE id = 'c1'", "migration"),
            ("SELECT updated_by_device FROM collection_books WHERE collection_id = 'c1' AND book_id = 'b1'", "migration"),
            ("SELECT updated_by_device FROM highlights WHERE id = 'h1'", "migration"),
            ("SELECT updated_by_device FROM vocab_words WHERE id = 'v1'", "migration"),
            ("SELECT updated_by_device FROM chats WHERE id = 'ch1'", "migration"),
        ] {
            let got: String = conn.query_row(sql, [], |r| r.get(0)).unwrap();
            assert_eq!(got, expected, "{sql}");
        }

        // Column declared NOT NULL — INSERT without it should fail.
        let err = conn.execute(
            "INSERT INTO highlights (id, book_id, cfi_range, color, created_at, updated_at, updated_by_device)
             VALUES ('h2', 'b1', 'epubcfi(/6/4!/4)', 'pink', ?1, ?1, NULL)",
            params![ts],
        );
        assert!(err.is_err(), "NULL into NOT NULL column should fail");

        // _pending_publish exists and is empty.
        let outbox_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM _pending_publish", [], |r| r.get(0))
            .unwrap();
        assert_eq!(outbox_count, 0);

        // schema_version advanced.
        let v: i64 = conn
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, 11);
    }

    #[test]
    fn test_migration_009_malformed_timestamp_rolls_back() {
        let dir = TempDir::new().unwrap();
        let conn = seed_v8(&dir);

        let ts = "2024-06-15T12:00:00+00:00";
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/x.epub', 'reading', 0, ?1, ?1)",
            params![ts],
        ).unwrap();
        // Inject a malformed timestamp — julianday returns NULL, the NOT NULL
        // INSERT fails, the whole migration rolls back.
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b2', 'Bad', 'A', 'books/y.epub', 'reading', 0, 'not a date', ?1)",
            params![ts],
        ).unwrap();

        let result = Db::run_migrations_up_to(&conn, 9);
        assert!(
            result.is_err(),
            "migration should fail on malformed timestamp"
        );

        // Schema is unchanged: created_at is still TEXT, both rows still present.
        let ty: String = conn
            .query_row(
                "SELECT type FROM pragma_table_info('books') WHERE name = 'created_at'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            ty, "TEXT",
            "books.created_at should still be TEXT after rollback"
        );

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2, "rows should still be present after rollback");

        // schema_version should still be 8.
        let v: i64 = conn
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            v, 8,
            "schema_version should not advance on failed migration"
        );
    }

    #[test]
    fn test_migration_020_rebuilds_legacy_text_books_from_source() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        Db::run_migrations_up_to(&conn, 19).unwrap();
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format, source_file_path, status, progress, created_at, updated_at)
             VALUES ('text-book', 'Text', 'Author', 'books/legacy.epub', 'epub', 'txt', 'epub', 'sources/text-book.txt', 'unread', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format, status, progress, created_at, updated_at)
             VALUES ('epub-book', 'EPUB', 'Author', 'books/epub.epub', 'epub', 'epub', 'epub', 'unread', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();

        Db::run_migrations_up_to(&conn, 20).unwrap();

        let text: (String, String, String, Option<String>) = conn
            .query_row(
                "SELECT file_path, render_format, preparation_state, preparation_error FROM books WHERE id = 'text-book'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(text.0, "sources/text-book.txt");
        assert_eq!(text.1, "text");
        assert_eq!(text.2, "pending");
        assert_eq!(text.3, None);

        let epub_state: String = conn
            .query_row(
                "SELECT preparation_state FROM books WHERE id = 'epub-book'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(epub_state, "ready");
    }

    #[test]
    fn test_migration_072_preserves_quiz_paper_rows() {
        // 072 is a DROP-and-rebuild of the only table holding quiz history —
        // existing rows must come through verbatim (status untouched,
        // generation_json NULL) and the new 'generating' status must be legal.
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        Db::run_migrations_up_to(&conn, 71).unwrap();
        conn.execute(
            "INSERT INTO quiz_papers (created_at, status, config_json, words_json, content_json, result_json, ask_threads_json)
             VALUES ('2026-01-01T00:00:00.000Z', 'ready', '{}', '[]', '{\"passages\":[]}', NULL, NULL)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO quiz_papers (created_at, status, config_json, words_json, content_json, result_json, ask_threads_json)
             VALUES ('2026-01-02T00:00:00.000Z', 'submitted', '{}', '[]', '{\"passages\":[]}', '{\"score\":1}', '[]')",
            [],
        )
        .unwrap();

        Db::run_migrations_up_to(&conn, 72).unwrap();

        let rows: Vec<(String, Option<String>, Option<String>)> = conn
            .prepare(
                "SELECT status, result_json, generation_json FROM quiz_papers ORDER BY created_at",
            )
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            rows,
            vec![
                ("ready".to_string(), None, None),
                (
                    "submitted".to_string(),
                    Some("{\"score\":1}".to_string()),
                    None
                ),
            ]
        );

        // The rebuilt CHECK admits the new status…
        conn.execute(
            "INSERT INTO quiz_papers (created_at, status, config_json, words_json, content_json, generation_json)
             VALUES ('2026-01-03T00:00:00.000Z', 'generating', '{}', '[]', '{}', '{\"groups\":[]}')",
            [],
        )
        .unwrap();
        // …and still rejects garbage.
        let err = conn.execute(
            "INSERT INTO quiz_papers (created_at, status, config_json, words_json, content_json)
             VALUES ('2026-01-04T00:00:00.000Z', 'bogus', '{}', '[]', '{}')",
            [],
        );
        assert!(err.is_err());
    }

    // -----------------------------------------------------------------------
    // Migration 074 — the `vocab_words` rebuild that makes `book_id` nullable
    // (词卷收藏 has no book) and adds `source` / `source_label`.
    //
    // A table rebuild is the one migration shape that can silently lose a
    // column, a default, a CHECK, or an index, so the machine acceptance for
    // it is these assertions against a database that ran the whole chain —
    // not a reading of the SQL. See docs/impls/archive/quiz-word-lookup.md §三.
    // -----------------------------------------------------------------------

    /// (name, type, notnull, dflt_value, pk) for every column, in ordinal
    /// order — the effective schema migrations 002…067 accumulated, plus the
    /// three changes 074 makes.
    #[test]
    fn test_migration_074_rebuilds_vocab_words_columns_verbatim() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let columns: Vec<(String, String, i64, Option<String>, i64)> = conn
            .prepare("PRAGMA table_info(vocab_words)")
            .unwrap()
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, i64>(5)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        let expected: Vec<(&str, &str, i64, Option<&str>, i64)> = vec![
            ("id", "TEXT", 0, None, 1),
            // The point of the migration: nullable, and no longer NOT NULL.
            ("book_id", "TEXT", 0, None, 0),
            ("word", "TEXT", 1, None, 0),
            ("definition", "TEXT", 1, None, 0),
            ("context_sentence", "TEXT", 0, None, 0),
            ("cfi", "TEXT", 0, None, 0),
            ("mastery", "TEXT", 1, Some("'new'"), 0),
            ("review_count", "INTEGER", 1, Some("0"), 0),
            ("next_review_at", "INTEGER", 0, None, 0),
            ("created_at", "INTEGER", 1, None, 0),
            ("updated_at", "INTEGER", 1, None, 0),
            ("updated_by_device", "TEXT", 1, Some("'migration'"), 0),
            ("context_explanation", "TEXT", 0, None, 0),
            ("review_interval_days", "INTEGER", 1, Some("0"), 0),
            ("last_reviewed_at", "INTEGER", 0, None, 0),
            ("last_review_rating", "TEXT", 0, None, 0),
            ("fsrs_stability", "REAL", 0, None, 0),
            ("fsrs_difficulty", "REAL", 0, None, 0),
            ("fsrs_version", "INTEGER", 1, Some("1"), 0),
            ("mastery_source", "TEXT", 1, Some("'manual'"), 0),
            ("mastery_reason", "TEXT", 0, None, 0),
            ("list_status", "TEXT", 1, Some("'confirmed'"), 0),
            ("card_snapshot", "TEXT", 0, None, 0),
            ("source", "TEXT", 1, Some("'book'"), 0),
            ("source_label", "TEXT", 0, None, 0),
            // Added after 074, by 085.
            ("confirmed_at", "INTEGER", 0, None, 0),
        ];
        let expected: Vec<(String, String, i64, Option<String>, i64)> = expected
            .into_iter()
            .map(|(name, ty, notnull, default, pk)| {
                (
                    name.to_string(),
                    ty.to_string(),
                    notnull,
                    default.map(str::to_string),
                    pk,
                )
            })
            .collect();
        assert_eq!(columns, expected);
    }

    #[test]
    fn test_migration_074_keeps_every_index_and_the_list_status_check() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let mut indexes: Vec<String> = conn
            .prepare("PRAGMA index_list(vocab_words)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        indexes.sort();
        assert_eq!(
            indexes,
            vec![
                "idx_vocab_book_id",
                "idx_vocab_due_review",
                "idx_vocab_mastery",
                // Added after 074, by 085.
                "idx_vocab_words_confirmed_at",
                "idx_vocab_words_list_status",
                // Added after 074, by 078.
                "idx_vocab_words_word_nocase",
                // The PRIMARY KEY's implicit index — proof the rebuilt table
                // still declares `id` as the primary key.
                "sqlite_autoindex_vocab_words_1",
            ]
        );

        // Migration 044's CHECK has to survive the rebuild too, or the
        // observation zone stops being a closed set of two values.
        let now = 1_700_000_000_000_i64;
        let err = conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, list_status, created_at, updated_at)
             VALUES ('v-bad', NULL, 'w', 'd', 'bogus', ?1, ?1)",
            params![now],
        );
        assert!(err.is_err(), "list_status CHECK lost in the rebuild");
    }

    #[test]
    fn test_migration_074_preserves_rows_and_cascade_children() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        // Foreign keys ON for the whole test: this is the configuration in
        // which dropping `vocab_words` would cascade its children away.
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        Db::run_migrations_up_to(&conn, 73).unwrap();

        let now = 1_700_000_000_000_i64;
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b1', 'Book', 'Author', 'books/b1.epub', 'reading', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vocab_words
             (id, book_id, word, definition, context_sentence, cfi, mastery, review_count,
              next_review_at, created_at, updated_at, updated_by_device, list_status,
              card_snapshot, mastery_source, mastery_reason)
             VALUES ('v1', 'b1', 'Courage', 'the ability to act', 'a sentence', 'epubcfi(/6/2)',
                     'familiar', 3, ?1, ?1, ?1, 'dev-A', 'confirmed', '{\"m\":1}', 'auto', '{\"r\":2}')",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mastery_events (id, vocab_word_id, from_mastery, to_mastery, source, reason, detail, created_at)
             VALUES ('me1', 'v1', 'new', 'familiar', 'auto', 'exposure_promotion', '{}', ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mastery_progress (vocab_word_id, credit, lookups_in_window, updated_at)
             VALUES ('v1', 1.5, 2, ?1)",
            params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO vocab_review_log (id, vocab_word_id, reviewed_at, rating, created_at, updated_by_device)
             VALUES ('rl1', 'v1', ?1, 'good', ?1, 'dev-A')",
            params![now],
        )
        .unwrap();

        Db::run_migrations_up_to(&conn, 74).unwrap();

        // The word came through byte for byte, and defaulted to the book
        // source. Every column the copy step could have dropped or shifted is
        // named here, including the ones later migrations bolted on.
        #[derive(Debug, PartialEq)]
        struct Row {
            book_id: Option<String>,
            word: String,
            definition: String,
            mastery: String,
            mastery_source: String,
            review_count: i64,
            updated_by_device: String,
            card_snapshot: Option<String>,
            source: String,
            source_label: Option<String>,
        }
        let row = conn
            .query_row(
                "SELECT book_id, word, definition, mastery, mastery_source, review_count,
                        updated_by_device, card_snapshot, source, source_label
                   FROM vocab_words WHERE id = 'v1'",
                [],
                |r| {
                    Ok(Row {
                        book_id: r.get(0)?,
                        word: r.get(1)?,
                        definition: r.get(2)?,
                        mastery: r.get(3)?,
                        mastery_source: r.get(4)?,
                        review_count: r.get(5)?,
                        updated_by_device: r.get(6)?,
                        card_snapshot: r.get(7)?,
                        source: r.get(8)?,
                        source_label: r.get(9)?,
                    })
                },
            )
            .unwrap();
        assert_eq!(
            row,
            Row {
                book_id: Some("b1".to_string()),
                word: "Courage".to_string(),
                definition: "the ability to act".to_string(),
                mastery: "familiar".to_string(),
                mastery_source: "auto".to_string(),
                review_count: 3,
                updated_by_device: "dev-A".to_string(),
                card_snapshot: Some("{\"m\":1}".to_string()),
                source: "book".to_string(),
                source_label: None,
            }
        );

        // The FK children survived the DROP — this is what the pragma dance in
        // `apply_migration` buys.
        for table in ["mastery_events", "mastery_progress", "vocab_review_log"] {
            let count: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(count, 1, "{table} lost its row to the rebuild");
        }
        let violations: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(violations, 0);

        // A quiz-sourced word: no book, and no book deletion can reach it.
        conn.execute(
            "INSERT INTO vocab_words
             (id, book_id, word, definition, mastery, review_count, created_at, updated_at,
              updated_by_device, list_status, source, source_label)
             VALUES ('v2', NULL, 'Solitude', 'being alone', 'new', 0, ?1, ?1, 'dev-A',
                     'confirmed', 'quiz', '8/14 今日词卷')",
            params![now],
        )
        .unwrap();
        conn.execute("DELETE FROM books WHERE id = 'b1'", [])
            .unwrap();
        let survivors: Vec<String> = conn
            .prepare("SELECT id FROM vocab_words ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            survivors,
            vec!["v2"],
            "the book's word must cascade away, the quiz word must not"
        );
    }

    #[test]
    fn test_migration_032_collapses_blank_highlight_notes_to_null() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        Db::run_migrations_up_to(&conn, 31).unwrap();
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('b1', 'Book', 'Author', 'books/b1.epub', 'epub', 'reading', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        for (id, note) in [
            ("empty", ""),
            ("spaces", "   "),
            ("newline", "\n\t\r "),
            ("kept", "a real note"),
            ("padded", "  padded  "),
        ] {
            conn.execute(
                "INSERT INTO highlights
                 (id, book_id, cfi_range, color, note, created_at, updated_at,
                  updated_by_device)
                 VALUES (?1, 'b1', 'range', 'yellow', ?2, ?3, ?3, 'dev-A')",
                params![id, note, now],
            )
            .unwrap();
        }

        Db::run_migrations_up_to(&conn, 32).unwrap();

        let note_of = |id: &str| -> Option<String> {
            conn.query_row(
                "SELECT note FROM highlights WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap()
        };
        assert_eq!(note_of("empty"), None);
        assert_eq!(note_of("spaces"), None);
        assert_eq!(
            note_of("newline"),
            None,
            "tabs and newlines count as blank, matching Rust's str::trim"
        );
        assert_eq!(note_of("kept"), Some("a real note".into()));
        assert_eq!(
            note_of("padded"),
            Some("  padded  ".into()),
            "notes with real text keep their surrounding whitespace"
        );

        let clock: (i64, String) = conn
            .query_row(
                "SELECT updated_at, updated_by_device FROM highlights WHERE id = 'empty'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(
            clock,
            (now, "dev-A".into()),
            "a representation fix must not bump the LWW clock against peers"
        );
    }

    #[test]
    fn migration_079_clears_only_the_saved_english_default_name() {
        for (saved, expected) in [
            ("Reader", None),
            ("Mia", Some("Mia")),
            ("reader", Some("reader")),
        ] {
            let dir = TempDir::new().unwrap();
            let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
            Db::run_migrations_up_to(&conn, 78).unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('user_name', ?1)",
                [saved],
            )
            .unwrap();

            Db::run_migrations_up_to(&conn, 79).unwrap();

            let name: Option<String> = conn
                .query_row(
                    "SELECT value FROM settings WHERE key = 'user_name'",
                    [],
                    |row| row.get(0),
                )
                .map(Some)
                .or_else(|error| match error {
                    rusqlite::Error::QueryReturnedNoRows => Ok(None),
                    other => Err(other),
                })
                .unwrap();
            assert_eq!(name.as_deref(), expected, "saved name {saved:?}");
        }
    }

    #[test]
    fn migration_075_preserves_existing_profiles_on_chat_completions() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        Db::run_migrations_up_to(&conn, 74).unwrap();
        conn.execute(
            "INSERT INTO ai_profiles
             (id, label, provider, auth_mode, base_url, model, temperature, enabled, priority, created_at, updated_at)
             VALUES ('existing', 'Existing', 'custom', 'api_key', 'https://gateway.example/v1', 'model', 0.3, 1, 0, 1, 1)",
            [],
        )
        .unwrap();

        Db::run_migrations_up_to(&conn, 75).unwrap();

        let mode: String = conn
            .query_row(
                "SELECT api_mode FROM ai_profiles WHERE id = 'existing'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(mode, "chat_completions");
    }

    #[test]
    fn test_migration_096_is_reentrant_and_preserves_existing_vectors_and_paid_cache() {
        let dir = TempDir::new().unwrap();
        let conn = Connection::open(dir.path().join(DB_FILE_NAME)).unwrap();
        Db::run_migrations_up_to(&conn, 95).unwrap();

        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
               VALUES ('b1', 'Test Book', 'Author', 'books/b1.epub', 'reading', 10, 1, 1);
             INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet,
                 token_estimate, context_line, created_at)
               VALUES ('c1', 'b1', 0, 0, 'body text', 'body', 4, 'Saved context line', 1);
             INSERT INTO book_chunk_embeddings (chunk_id, book_id, embedding, dimensions, model,
                 source_sha256, context_sha256, created_at)
               VALUES ('c1', 'b1', X'0000803F0000000000000000', 3, 'embed-m', 'src-1', 'ctx-1', 1);
             INSERT INTO ai_result_cache (book_id, kind, input_sha256, model, output, created_at)
               VALUES ('b1', 'context_line', 'in-1', 'chat-m', 'Saved context line', 1);",
        )
        .unwrap();

        Db::run_migrations_on(&conn).unwrap();

        // Existing rows preserved and new column defaults to ''.
        let (embed_sha, ctx_line, cache_rows): (String, String, i64) = (
            conn.query_row(
                "SELECT embed_input_sha256 FROM book_chunk_embeddings WHERE chunk_id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap(),
            conn.query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap(),
            conn.query_row(
                "SELECT COUNT(*) FROM ai_result_cache WHERE book_id = 'b1'",
                [],
                |r| r.get(0),
            )
            .unwrap(),
        );
        assert_eq!(embed_sha, "");
        assert_eq!(ctx_line, "Saved context line");
        assert_eq!(cache_rows, 1);

        // Seed a subchunk row, roll schema_version back to 95, and re-run migration 096
        // to prove re-entrancy preserves both existing parent and subchunk vectors.
        conn.execute(
            "INSERT INTO book_subchunk_embeddings
             (id, book_id, parent_chunk_id, bridge_chunk_id, sub_index, embedding,
              dimensions, model, source_sha256, input_sha256, created_at)
             VALUES ('c1:sub:0', 'b1', 'c1', NULL, 0, X'0000803F0000000000000000',
                     3, 'embed-m', 'src-1', 'sub-in-1', 1)",
            [],
        )
        .unwrap();
        conn.execute("UPDATE schema_version SET version = 95", [])
            .unwrap();

        Db::run_migrations_on(&conn).unwrap();

        let sub_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_subchunk_embeddings WHERE id = 'c1:sub:0'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(sub_count, 1);
        let parent_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunk_embeddings WHERE chunk_id = 'c1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(parent_count, 1);
    }

    #[test]
    fn migration_097_cleans_legacy_per_book_spoiler_overrides_preserves_user_edits_and_is_idempotent(
    ) {
        use rusqlite::OptionalExtension;

        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();

        // After a fresh migration 097, the untouched 026 seed row is absent,
        // while reading ai_spoiler_guard still defaults to enabled (true).
        let fresh_row: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'ai_spoiler_guard'",
                [],
                |r| r.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(fresh_row, None);

        // Simulate a v4.1.7 DB before migration 097 with:
        // 1. legacy per-book overrides
        // 2. untouched 026 default seed row ('true', 0, '')
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by_device)
             VALUES ('book_spoiler_guard_b1', 'off', 0, ''),
                    ('book_spoiler_guard_b2', 'on', 123, 'dev-a'),
                    ('ai_spoiler_guard', 'true', 0, '')",
            [],
        )
        .unwrap();
        conn.execute("UPDATE schema_version SET version = 96", [])
            .unwrap();
        Db::run_migrations_on(&conn).unwrap();

        let legacy_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM settings WHERE key LIKE 'book_spoiler_guard_%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(legacy_count, 0, "legacy per-book overrides must be removed");
        let after_default: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'ai_spoiler_guard'",
                [],
                |r| r.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(
            after_default, None,
            "untouched 026 default seed row must be cleared"
        );

        // User-edited 'false' (even with updated_at = 0 from pre-4.2.0) must survive.
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by_device)
             VALUES ('ai_spoiler_guard', 'false', 0, '')",
            [],
        )
        .unwrap();
        conn.execute("UPDATE schema_version SET version = 96", [])
            .unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let preserved_false: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'ai_spoiler_guard'",
                [],
                |r| r.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(preserved_false.as_deref(), Some("false"));

        // Explicitly synced 'true' (non-zero clock / device) must survive re-running 097 (idempotent).
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value, updated_at, updated_by_device)
             VALUES ('ai_spoiler_guard', 'true', 1700000000000, 'dev-mac')",
            [],
        )
        .unwrap();
        conn.execute("UPDATE schema_version SET version = 96", [])
            .unwrap();
        Db::run_migrations_on(&conn).unwrap();
        let preserved_true: Option<(String, i64, String)> = conn
            .query_row(
                "SELECT value, updated_at, updated_by_device FROM settings WHERE key = 'ai_spoiler_guard'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .unwrap();
        assert_eq!(
            preserved_true,
            Some(("true".to_string(), 1700000000000, "dev-mac".to_string()))
        );
    }
}
