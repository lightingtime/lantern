//! What the shelf says under a new book's title while background work is
//! still getting it ready (docs/impls/home-ai-status.md).
//!
//! What counts is the work that makes a book ready to read: the word-difficulty
//! count (local, no model), the two `BookImported` jobs in
//! `commands::auto_analysis` — the identity sentences behind search
//! (`grounding::context`) and the person-alias pass (`grounding::aliases`) —
//! and, when their switches are on, the three reading aids, run here for the
//! whole book rather than a chapter at a time (`pregloss`, `sentence_gloss`
//! for an English book, `weave` for a Chinese one; user decision 2026-12-07).
//! Opening a chapter still runs them for that chapter, so the chapter being
//! read never waits for the queue; whatever either path wrote is cached and
//! never asked for twice. Jobs that run when a book is finished or a
//! discussion started stay out of it.
//!
//! Three pieces:
//!
//! - **A runner.** Import queues the book here and the two AI jobs run for
//!   one book at a time, in import order, once its local index is ready.
//!   Before this the registry called them `BookImported` but nothing ran them
//!   on import: only the index manager, the whole-library batch and a
//!   discussion's backfill did. A book is only queued when a background model
//!   is chosen and at least one of these switches is on, so a reader who
//!   never pressed 「开始」 still spends nothing on their own. Turning a
//!   switch on later, or choosing the background model, queues the shelf's
//!   unfinished books (`queue_shelf`).
//! - **A ledger.** Which books the shelf is following, kept in one local
//!   setting (`settings` is device-local apart from its sync whitelist; see
//!   `events::is_syncable_setting`). Per book: which jobs finished, which
//!   stopped and why, and whether the reader has opened it since. Everything
//!   else is read from where each job already leaves its traces.
//! - **A read and an event.** `list_shelf_auto_status` answers for the whole
//!   shelf in one call; `shelf-auto-status` carries the id of a book whose
//!   state moved, so the shelf refreshes that one card instead of polling.
//!
//! A job that breaks off is tried again by itself, later each time, while the
//! other jobs go on (`settle`). At the limit what is still missing is skipped
//! and the book counts as ready; only what the reader has to put right (a
//! refused key, no balance) stops a job.
//!
//! A book leaves the ledger once everything is done and it has been opened.
//!
//! Chapters asked for by range are kept apart from the ledger, in `chapters`.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::watch;

use crate::ai::grounding::relations::collect;
use crate::ai::grounding::{aliases, context, extract::SectionText, index, paid, spoiler, summarize, vector};
use crate::ai::{pause, router};
use crate::commands::ai::learner::LearnerSettings;
use crate::commands::pregloss::{self, CallFailures, Filled, PreglossChunk};
use crate::commands::{sentence_gloss, weave};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

pub mod chapters;

/// The one setting the ledger lives in.
const LEDGER_KEY: &str = "shelf_auto_status";

/// Fired with `{ bookId }` whenever a followed book's state may have moved.
pub const EVENT: &str = "shelf-auto-status";

/// The local word count. Not an AI job, but the shelf's 「几项」 counts it:
/// it is what the book page's difficulty and coverage are made of.
pub const DIFFICULTY: &str = "difficulty";

/// The `BookImported` jobs, in the order the runner takes them. Aliases come
/// second, as in the index update (`commands::ai::book_index`).
pub const AI_JOBS: [&str; 2] = [context::JOB_ID, aliases::JOB_ID];

/// The reading aids, run over the whole book after the two above.
pub const READING_JOBS: [&str; 3] = [
    crate::commands::pregloss::JOB_ID,
    crate::commands::sentence_gloss::JOB_ID,
    crate::commands::weave::JOB_ID,
];

/// Whole-book overview and section summaries, included in 「整理整本书」.
pub const SUMMARY_JOB: &str = summarize::BOOK_SUMMARY_JOB_ID;

/// Who is what to whom, included in 「整理整本书」.
pub const RELATIONS_JOB: &str = collect::JOB_ID;

/// Every job the shelf counts, in the order the runner takes them.
pub const ALL_JOBS: [&str; 5] = [
    AI_JOBS[0],
    AI_JOBS[1],
    READING_JOBS[0],
    READING_JOBS[1],
    READING_JOBS[2],
];

/// Every job included when the reader asks for 「整理整本书」: reading aids
/// across every chapter first (so chapter progress advances immediately), then
/// discussion retrieval context, book/section summaries, the person aliases,
/// which are made from the summaries, and the relationships between people.
pub const WHOLE_BOOK_JOBS: [&str; 7] = [
    READING_JOBS[0],
    READING_JOBS[1],
    READING_JOBS[2],
    AI_JOBS[0],
    SUMMARY_JOB,
    AI_JOBS[1],
    RELATIONS_JOB,
];

/// Whether a reading aid is for a book in `language` (the book's own
/// metadata; unknown reads as English, the library's usual case). The run
/// itself checks each section's script and skips the job when none fits.
fn fits_language(job: &str, language: Option<&str>) -> bool {
    let chinese =
        language.is_some_and(|language| language.trim().to_ascii_lowercase().starts_with("zh"));
    if job == crate::commands::weave::JOB_ID {
        chinese
    } else if READING_JOBS.contains(&job) {
        !chinese
    } else {
        true
    }
}

/// How long a book whose text is not ready yet (a conversion still running)
/// may sit at the back of the queue before the runner leaves it for the next
/// launch.
const NOT_READY_RETRY: Duration = Duration::from_secs(3);
const NOT_READY_MAX_TRIES: u32 = 600;

/// The shortest gap between two progress events from one long job.
const PROGRESS_EVENT_GAP: Duration = Duration::from_millis(800);

/// The waits before a job that broke off is tried again. A pass that got
/// something done starts them over; after the last, what is missing is skipped.
const RETRY_WAITS_MS: [i64; 4] = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];

/// The wait while no service can be reached, or one stays busy whatever we
/// do. Neither says anything about the job, so they use up no tries.
const OFFLINE_WAIT_MS: i64 = 2 * 60_000;
const BUSY_WAIT_MS: i64 = 60 * 60_000;

/// Sections in a row a reading aid may fail on before the pass gives up.
const SECTION_FAILURE_BUDGET: u32 = 5;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Entry {
    /// The reader has opened the book since it was queued.
    #[serde(default)]
    seen: bool,
    /// AI jobs that finished for this book.
    #[serde(default)]
    done: Vec<String>,
    /// AI jobs that stopped for the reader, with the error they stopped on.
    #[serde(default)]
    failed: BTreeMap<String, String>,
    /// AI jobs that cannot apply: no text to index, or not the language a
    /// reading aid is for.
    #[serde(default)]
    skipped: Vec<String>,
    /// Sections finished and in all, for a reading aid that has started.
    #[serde(default)]
    progress: BTreeMap<String, [i64; 2]>,
    /// Explicitly requested via 「整理整本书」: runs the whole-book suite and
    /// keeps 「✓ 整理好了」 visible on the shelf even after the book is opened.
    #[serde(default)]
    whole_book: bool,
    /// AI jobs that broke off and wait for their next try.
    #[serde(default)]
    retry: BTreeMap<String, Retry>,
    /// AI jobs in `done` that finished without some of their parts, and why.
    #[serde(default)]
    partial: BTreeMap<String, String>,
    /// `done` has been checked for the gaps 4.3.0 and older left in it
    /// without a word.
    #[serde(default)]
    gaps_checked: bool,
    /// The order for the relationships: which press of 「整理整本书」 it was, made
    /// with their switch on and no other order standing. Turning the switch
    /// off takes it back, so that turning it on again spends nothing, and a
    /// book prepared by an older version is not billed for them unasked.
    #[serde(default)]
    relations: Option<String>,
    /// The index the relationships were finished on (`index_mark`).
    #[serde(default)]
    relations_index: Option<String>,
    /// 「暂停」: nothing of this goes on until the reader asks for it again,
    /// not at the next launch either.
    #[serde(default, skip_serializing_if = "is_false")]
    paused: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Retry {
    /// Passes in a row that got nothing done.
    tries: u32,
    /// When the next one is due, in ms.
    at: i64,
    error: String,
}

impl Entry {
    fn has_done(&self, job: &str) -> bool {
        self.done.iter().any(|done| done == job)
    }

    /// Whether the runner should take `job` up now.
    fn is_due(&self, job: &str, now: i64) -> bool {
        !self.paused
            && !self.has_done(job)
            && !self.skipped.iter().any(|skipped| skipped == job)
            && !self.failed.contains_key(job)
            // A due time further off than any wait means the clock was moved.
            && self
                .retry
                .get(job)
                .is_none_or(|retry| retry.at <= now || retry.at > now + BUSY_WAIT_MS)
    }

    /// `job` does not apply to this book.
    fn skip(&mut self, job: &str) {
        self.retry.remove(job);
        self.failed.remove(job);
        if !self.skipped.iter().any(|skipped| skipped == job) {
            self.skipped.push(job.to_string());
        }
    }

    /// The book cannot be read (any more): what it already has stays.
    fn skip_unfinished(&mut self, jobs: &[&str]) {
        for job in jobs {
            if !self.has_done(job) {
                self.skip(job);
            }
        }
    }

    /// Whether `job` is one this book gets: a book prepared by hand gets all
    /// but the passage locators and the relationships whatever the switches
    /// say (those two mind their own).
    fn wants(&self, conn: &Connection, job: &str) -> bool {
        let on = || crate::commands::auto_analysis::is_enabled(conn, job);
        match job {
            RELATIONS_JOB => self.whole_book && self.relations.is_some() && on(),
            context::JOB_ID => on(),
            _ => self.whole_book || on(),
        }
    }

    fn finish(&mut self, job: &str) {
        if !self.has_done(job) {
            self.done.push(job.to_string());
        }
    }

    /// The reader asks again: everything that is not finished is due now.
    fn try_again(&mut self) {
        self.paused = false;
        self.failed.clear();
        self.retry.clear();
        let partial = std::mem::take(&mut self.partial);
        // The aliases are made from the summaries.
        let summaries = partial.contains_key(SUMMARY_JOB);
        self.done.retain(|job| {
            !(partial.contains_key(job) || (summaries && job == aliases::JOB_ID))
        });
    }
}

/// What one pass over a job came to.
struct Pass {
    /// Something of the job is still undone.
    missing: bool,
    /// The pass got some of it done.
    wrote: bool,
    error: Option<AppError>,
}

impl Pass {
    /// For a job that is done as a whole or not at all.
    fn whole(outcome: AppResult<()>) -> Self {
        Self {
            missing: outcome.is_err(),
            wrote: false,
            error: outcome.err(),
        }
    }
}

/// What a failure asks for, the least first: of several failures in one pass
/// the greatest decides.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Remedy {
    /// Another try would end the same way.
    Skip,
    /// Another try, a limited number of times.
    Again,
    /// Nothing but time, for as long as it takes.
    Wait(i64),
    /// The reader has to do something first.
    Reader,
}

pub(crate) fn remedy(error: &AppError) -> Remedy {
    let kind = router::route_failure_kind(error);
    let text = error.to_string();
    if kind == Some("still_busy") || text.contains("AI_STILL_BUSY") {
        Remedy::Wait(BUSY_WAIT_MS)
    } else if kind == Some("network") {
        Remedy::Wait(OFFLINE_WAIT_MS)
    } else if router::stops_batch(error)
        || crate::commands::ai::book_index::background_setup_failed(error)
    {
        Remedy::Reader
    } else if router::is_about_this_request(error) || text.contains("AI_REQUEST_CANCELLED") {
        Remedy::Skip
    } else {
        Remedy::Again
    }
}

impl Pass {
    /// What a pause left undone is no failure of the job's: it is still to be
    /// done, and counts as no try.
    fn cut_short(&self) -> bool {
        self.missing && pause::is_paused()
    }
}

/// Write down what a pass over `job` came to: finished, tried again later,
/// finished without what could not be had, or stopped for the reader.
fn settle(entry: &mut Entry, job: &str, pass: &Pass, now: i64) {
    entry.failed.remove(job);
    entry.partial.remove(job);
    let before = entry.retry.remove(job).map_or(0, |retry| retry.tries);
    if !pass.missing {
        return entry.finish(job);
    }
    let (remedy, error) = match &pass.error {
        Some(error) => (remedy(error), error.to_string()),
        // The model answered, but with nothing that could be read.
        None => (Remedy::Again, "AI_EMPTY_RESPONSE".to_string()),
    };
    let tries = if pass.wrote { 1 } else { before + 1 };
    let (tries, wait) = match remedy {
        Remedy::Reader => {
            entry.failed.insert(job.to_string(), error);
            return;
        }
        Remedy::Wait(wait) => (if pass.wrote { 0 } else { before }, Some(wait)),
        Remedy::Again => (tries, RETRY_WAITS_MS.get(tries as usize - 1).copied()),
        Remedy::Skip => (tries, None),
    };
    match wait {
        Some(wait) => {
            let at = now + wait;
            entry.retry.insert(job.to_string(), Retry { tries, at, error });
        }
        None => {
            log::warn!("shelf auto status: {job} goes on without some parts: {error}");
            entry.partial.insert(job.to_string(), error);
            entry.finish(job);
        }
    }
}

fn record_pass<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    book_id: &str,
    job: &str,
    pass: &Pass,
) -> AppResult<()> {
    if pass.cut_short() {
        return Ok(());
    }
    update_ledger(db, |ledger| {
        if let Some(entry) = ledger.get_mut(book_id) {
            settle(entry, job, pass, crate::time::now_ms());
        }
    })?;
    emit(app, book_id);
    Ok(())
}

type Ledger = BTreeMap<String, Entry>;

fn read_ledger(conn: &Connection) -> Ledger {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![LEDGER_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .and_then(|value| serde_json::from_str(&value).ok())
    .unwrap_or_default()
}

fn write_ledger(conn: &Connection, ledger: &Ledger) -> AppResult<()> {
    if ledger.is_empty() {
        conn.execute("DELETE FROM settings WHERE key = ?1", params![LEDGER_KEY])?;
        return Ok(());
    }
    let value =
        serde_json::to_string(ledger).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![LEDGER_KEY, value],
    )?;
    Ok(())
}

/// The relationships' switch was turned off: no order for them stands any
/// more. Written together with the switch.
pub(crate) fn take_back_relations(conn: &Connection) -> AppResult<()> {
    let mut ledger = read_ledger(conn);
    let before = ledger.clone();
    for entry in ledger.values_mut() {
        entry.relations = None;
        entry.retry.remove(RELATIONS_JOB);
        entry.failed.remove(RELATIONS_JOB);
        entry.partial.remove(RELATIONS_JOB);
    }
    if ledger != before {
        write_ledger(conn, &ledger)?;
    }
    Ok(())
}

/// Have the shelf read its books again: they may have lost a job.
pub(crate) fn emit_whole_books<R: Runtime>(app: &AppHandle<R>, db: &Db) {
    let ledger = read_ledger(&db.reader());
    for (book_id, _) in ledger.iter().filter(|(_, entry)| entry.whole_book) {
        emit(app, book_id);
    }
}

/// Read, change and write the ledger under the write lock.
fn update_ledger<T>(db: &Db, change: impl FnOnce(&mut Ledger) -> T) -> AppResult<T> {
    update_ledger_with(db, |_, ledger| change(ledger))
}

/// The same for a change that depends on a setting: read under the lock too,
/// it can't be changed in between.
fn update_ledger_with<T>(
    db: &Db,
    change: impl FnOnce(&Connection, &mut Ledger) -> T,
) -> AppResult<T> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let mut ledger = read_ledger(&conn);
    let before = ledger.clone();
    let result = change(&conn, &mut ledger);
    if ledger != before {
        write_ledger(&conn, &ledger)?;
    }
    Ok(result)
}

fn background_chosen(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![crate::ai::router::BACKGROUND_PROFILE_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_some_and(|value| !value.trim().is_empty())
}

/// The AI jobs that would run for a book imported now.
fn switched_on_jobs(conn: &Connection) -> Vec<&'static str> {
    ALL_JOBS
        .into_iter()
        .filter(|job| crate::commands::auto_analysis::is_enabled(conn, job))
        .collect()
}

// ---------------------------------------------------------------------------
// What the shelf reads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoState {
    /// Waiting its turn.
    Queued,
    Running,
    Done,
    /// Broke off on `error`, and is tried again by itself.
    Retrying,
    /// Finished without the parts `error` kept it from.
    Skipped,
    /// Stopped on an error the reader has to put right; `error` says which.
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoItem {
    pub job: String,
    pub state: AutoState,
    /// Units finished, for a job that counts them (identity sentences: chunks).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub done: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShelfAutoStatus {
    pub book_id: String,
    /// The book as a whole: running if anything is, else stopped if anything
    /// stopped, else waiting for the next try if anything is (that line has the
    /// reason and the button), else waiting its turn, else done.
    pub state: AutoState,
    pub items: Vec<AutoItem>,
    /// True when the book was explicitly prepared via 「整理整本书」.
    #[serde(default, skip_serializing_if = "is_false")]
    pub whole_book: bool,
    /// 「暂停」: `state` is how the book was left.
    #[serde(default, skip_serializing_if = "is_false")]
    pub paused: bool,
    /// Only some chapters were asked for: then this and `state` say it all,
    /// and `items` is empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chapters: Option<chapters::status::ChapterStatus>,
}

/// What the runner is doing, as the status read needs it.
#[derive(Debug, Clone, Default)]
struct RunnerView {
    current: Option<String>,
    /// The reading aid the runner is on, for `current`.
    job: Option<String>,
    /// The chapter an order for some chapters is on.
    section: Option<i64>,
}

fn item(job: &str, state: AutoState) -> AutoItem {
    AutoItem {
        job: job.to_string(),
        state,
        done: None,
        total: None,
        error: None,
    }
}

fn difficulty_item(conn: &Connection, book_id: &str) -> AppResult<Option<AutoItem>> {
    let row: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT status, error FROM book_difficulty WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((status, error)) = row else {
        return Ok(Some(item(DIFFICULTY, AutoState::Queued)));
    };
    Ok(match status.as_str() {
        "too_short" | "unsupported" => None,
        "done" => Some(item(DIFFICULTY, AutoState::Done)),
        "running" => Some(item(DIFFICULTY, AutoState::Running)),
        // Nothing the reader can put right, and the book reads fine without.
        "failed" => Some(AutoItem {
            error: Some(error.unwrap_or_default()),
            ..item(DIFFICULTY, AutoState::Skipped)
        }),
        _ => Some(item(DIFFICULTY, AutoState::Queued)),
    })
}

/// `item`, a job that is not running, as the ledger has it.
fn settled(entry: &Entry, item: AutoItem) -> AutoItem {
    let job = item.job.as_str();
    let (state, error) = if let Some(error) = entry.failed.get(job) {
        (AutoState::Failed, Some(error))
    } else if let Some(retry) = entry.retry.get(job) {
        (AutoState::Retrying, Some(&retry.error))
    } else if let Some(error) = entry.partial.get(job) {
        (AutoState::Skipped, Some(error))
    } else if entry.has_done(job) {
        (AutoState::Done, None)
    } else {
        (AutoState::Queued, None)
    };
    AutoItem {
        state,
        error: error.cloned(),
        ..item
    }
}

fn context_item(conn: &Connection, book_id: &str, entry: &Entry) -> AppResult<AutoItem> {
    let job = context::JOB_ID;
    // `''` is "asked, nothing usable" and is never asked again: it counts as
    // done here, as it does in the index manager's own counter.
    let (total, done): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COUNT(context_line) FROM book_chunks WHERE book_id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let counted = |state| AutoItem {
        done: (total > 0).then_some(done),
        total: (total > 0).then_some(total),
        ..item(job, state)
    };
    if context::running_book().as_deref() == Some(book_id) {
        return Ok(counted(AutoState::Running));
    }
    if total > 0 && done == total {
        return Ok(counted(AutoState::Done));
    }
    Ok(settled(entry, counted(AutoState::Queued)))
}

fn reading_item(book_id: &str, job: &str, entry: &Entry, runner: &RunnerView) -> AutoItem {
    let [done, total] = entry.progress.get(job).copied().unwrap_or([0, 0]);
    let counted = |state| AutoItem {
        done: (total > 0).then_some(done),
        total: (total > 0).then_some(total),
        ..item(job, state)
    };
    if runner.current.as_deref() == Some(book_id) && runner.job.as_deref() == Some(job) {
        return counted(AutoState::Running);
    }
    settled(entry, counted(AutoState::Queued))
}

fn aliases_item(book_id: &str, entry: &Entry) -> AutoItem {
    let job = aliases::JOB_ID;
    if aliases::is_building(book_id) {
        return item(job, AutoState::Running);
    }
    settled(entry, item(job, AutoState::Queued))
}

/// Whether the overview and every chapter's summary are there.
fn has_fresh_summary(conn: &Connection, book_id: &str) -> AppResult<bool> {
    let source_hash: Option<String> = conn
        .query_row(
            "SELECT source_sha256 FROM book_index_state WHERE book_id = ?1 AND status = 'ready'",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let summary_hash: Option<String> = conn
        .query_row(
            "SELECT source_sha256 FROM book_summaries WHERE book_id = ?1 AND scope = 'book'",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(matches!(
        (source_hash.as_deref(), summary_hash.as_deref()),
        (Some(source), Some(summary)) if !source.is_empty() && source == summary
    ) && !summarize::unfinished(conn, book_id)?)
}

fn summary_item(
    conn: &Connection,
    book_id: &str,
    entry: &Entry,
    runner: &RunnerView,
) -> AppResult<AutoItem> {
    let job = SUMMARY_JOB;
    if let Some((done, total)) = summarize::overview_in_progress(book_id) {
        return Ok(AutoItem {
            done: (total > 0).then_some(done as i64),
            total: (total > 0).then_some(total as i64),
            ..item(job, AutoState::Running)
        });
    }
    if runner.current.as_deref() == Some(book_id) && runner.job.as_deref() == Some(job) {
        return Ok(item(job, AutoState::Running));
    }
    let item = settled(entry, item(job, AutoState::Queued));
    if item.state != AutoState::Done && has_fresh_summary(conn, book_id)? {
        return Ok(AutoItem {
            state: AutoState::Done,
            error: None,
            ..item
        });
    }
    Ok(item)
}

/// One followed book, or `None` when nothing that applies to it is on.
fn book_status(
    conn: &Connection,
    book_id: &str,
    entry: &Entry,
    jobs: &[&str],
    runner: &RunnerView,
) -> AppResult<Option<ShelfAutoStatus>> {
    let language: Option<String> = conn
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let active_jobs: Vec<&str> = if entry.whole_book {
        WHOLE_BOOK_JOBS
            .into_iter()
            // One that is switched off is left out rather than reported as a
            // stuck or fake-done row.
            .filter(|job| entry.wants(conn, job))
            .collect()
    } else {
        jobs.to_vec()
    };
    let mut items = Vec::new();
    for job in active_jobs {
        if entry.skipped.iter().any(|skipped| skipped == job)
            || !fits_language(job, language.as_deref())
        {
            continue;
        }
        if job == context::JOB_ID {
            items.push(context_item(conn, book_id, entry)?);
        } else if job == aliases::JOB_ID {
            items.push(aliases_item(book_id, entry));
        } else if job == SUMMARY_JOB {
            items.push(summary_item(conn, book_id, entry, runner)?);
        } else {
            items.push(reading_item(book_id, job, entry, runner));
        }
    }
    // No AI work for the book, no line: a word count alone is not 「整理」.
    if items.is_empty() {
        return Ok(None);
    }
    if let Some(difficulty) = difficulty_item(conn, book_id)? {
        items.insert(0, difficulty);
    }
    let any = |state| items.iter().any(|item| item.state == state);
    let state = if any(AutoState::Running) || runner.current.as_deref() == Some(book_id) {
        AutoState::Running
    } else if any(AutoState::Failed) {
        AutoState::Failed
    } else if any(AutoState::Retrying) {
        AutoState::Retrying
    } else if any(AutoState::Queued) {
        AutoState::Queued
    } else {
        AutoState::Done
    };
    Ok(Some(ShelfAutoStatus {
        book_id: book_id.to_string(),
        state,
        items,
        whole_book: entry.whole_book,
        paused: entry.paused,
        chapters: None,
    }))
}

/// Every followed book the shelf should say something about, or just
/// `book_ids`. Books that are done and opened, or no longer on the shelf,
/// leave the ledger here.
fn load_statuses(
    db: &Db,
    book_ids: Option<&[String]>,
    runner: &RunnerView,
) -> AppResult<Vec<ShelfAutoStatus>> {
    let (ledger, jobs, on_shelf) = {
        let conn = db.reader();
        if !background_chosen(&conn) {
            return Ok(Vec::new());
        }
        let ledger = read_ledger(&conn);
        if ledger.is_empty() {
            return Ok(Vec::new());
        }
        let mut on_shelf = HashSet::new();
        let mut statement = conn.prepare("SELECT id FROM books WHERE id = ?1")?;
        for book_id in ledger.keys() {
            if statement.exists(params![book_id])? {
                on_shelf.insert(book_id.clone());
            }
        }
        (ledger, switched_on_jobs(&conn), on_shelf)
    };
    let mut statuses = Vec::new();
    let mut finished = Vec::new();
    {
        let conn = db.reader();
        for (book_id, entry) in &ledger {
            if !on_shelf.contains(book_id) {
                finished.push(book_id.clone());
                continue;
            }
            if book_ids.is_some_and(|ids| !ids.iter().any(|id| id == book_id)) {
                continue;
            }
            match book_status(&conn, book_id, entry, &jobs, runner)? {
                Some(status) if status.state == AutoState::Done && entry.seen && !entry.whole_book => {
                    finished.push(book_id.clone());
                }
                Some(status) => statuses.push(status),
                None => {}
            }
        }
    }
    if !finished.is_empty() {
        update_ledger(db, |ledger| {
            for book_id in &finished {
                ledger.remove(book_id);
            }
        })?;
    }
    Ok(statuses)
}

/// `load_statuses`, and what is to be said about chosen chapters.
fn shelf_statuses(
    db: &Db,
    book_ids: Option<&[String]>,
    runner: &RunnerView,
) -> AppResult<Vec<ShelfAutoStatus>> {
    let mut statuses = load_statuses(db, book_ids, runner)?;
    chapters::status::add_to(&mut statuses, &db.reader(), book_ids, runner)?;
    Ok(statuses)
}

#[tauri::command(async)]
pub fn list_shelf_auto_status(
    book_ids: Option<Vec<String>>,
    db: State<'_, Db>,
) -> AppResult<Vec<ShelfAutoStatus>> {
    shelf_statuses(&db, book_ids.as_deref(), &runner_view())
}

/// The reader opened the book. A finished book leaves the shelf's attention
/// now; an unfinished one leaves as soon as it finishes. Whole-book
/// preparations stay visible as 「✓ 整理好了」 even after opening.
fn mark_seen(db: &Db, book_id: &str) -> AppResult<bool> {
    update_ledger(db, |ledger| match ledger.get_mut(book_id) {
        Some(entry) if !entry.seen && !entry.whole_book => {
            entry.seen = true;
            true
        }
        _ => false,
    })
}

/// The reader opened a book. One command for everything the backend does about
/// it, so that opening stays within its budget (`scripts/perf/budgets.mjs`).
/// `prepare_questions`: this platform keeps the index 问整本书 answers from.
#[tauri::command(async)]
pub fn mark_shelf_auto_status_seen(
    book_id: String,
    prepare_questions: bool,
    app: AppHandle,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    // First: a ledger that cannot be written must not hold it back.
    if prepare_questions {
        crate::commands::ai::start_preparing(&db, &secrets, Some(book_id.clone()));
    }
    if mark_seen(&db, &book_id)? {
        emit(&app, &book_id);
    }
    Ok(())
}

/// Record one or more books as explicitly requested via 「整理整本书」.
fn queue_whole_book_inner(db: &Db, book_ids: &[String]) -> AppResult<Vec<String>> {
    let existing: Vec<String> = {
        let conn = db.reader();
        if !background_chosen(&conn) {
            return Ok(Vec::new());
        }
        let mut statement = conn.prepare("SELECT 1 FROM books WHERE id = ?1")?;
        let mut found = Vec::new();
        for book_id in book_ids {
            if statement.exists(params![book_id])? {
                found.push(book_id.clone());
            }
        }
        found
    };
    if existing.is_empty() {
        return Ok(Vec::new());
    }
    update_ledger_with(db, |conn, ledger| {
        let relations = crate::commands::auto_analysis::is_enabled(conn, RELATIONS_JOB);
        for book_id in &existing {
            let entry = ledger.entry(book_id.clone()).or_default();
            entry.whole_book = true;
            // An order that stands is the one being worked on: a new one would
            // give up requests that are on their way, and pay for them again.
            let order = entry.relations.take().filter(|_| relations);
            entry.relations =
                relations.then(|| order.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()));
            // Pressed again, what came to nothing is asked about again.
            entry.relations_index = None;
            entry.seen = false;
            // Those from the import know the title alone. Nothing is paid for
            // again where the summaries are the ones they were made from.
            // The relationships go with an index that was rebuilt; what is
            // there is not asked for again.
            entry
                .done
                .retain(|job| job != aliases::JOB_ID && job != RELATIONS_JOB);
            entry.skipped.clear();
            entry.try_again();
            entry.gaps_checked = false;
        }
    })?;
    for book_id in &existing {
        // The run looks again before it carries an order out.
        if let Err(error) = chapters::take_over(db, book_id) {
            log::warn!("shelf auto status: chapters of {book_id} not taken over: {error}");
        }
    }
    Ok(existing)
}

/// 「重试」 or 「整理整本书」 (`whole_book = Some(true)`):
/// - Without `whole_book`: forget what stopped and queue followed books again.
/// - With `whole_book = Some(true)`: explicitly queue the whole-book suite
///   (every chapter's reading aids, passage locators, person aliases,
///   book/section summaries, and relationships) for each requested book.
/// - With `go_on = Some(true)`, 「继续」: a book that was paused as well. The
///   shelf also retries by itself, and must not end a pause.
#[tauri::command(async)]
pub fn retry_shelf_auto_status(
    book_ids: Vec<String>,
    whole_book: Option<bool>,
    go_on: Option<bool>,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<()> {
    for book_id in &book_ids {
        crate::sync::validation::validate_entity_id(book_id)?;
    }
    if whole_book.unwrap_or(false) {
        let queued = queue_whole_book_inner(&db, &book_ids)?;
        for book_id in queued {
            let needs_difficulty = db
                .reader()
                .query_row(
                    "SELECT status FROM book_difficulty WHERE book_id = ?1",
                    params![book_id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
                .is_none_or(|status| status == "failed");
            if needs_difficulty {
                crate::commands::book_difficulty::schedule_book_difficulty(
                    app.clone(),
                    book_id.clone(),
                );
            }
            push(&app, book_id);
        }
        return Ok(());
    }
    let (followed, chapters_only) = take_up(&db, &book_ids, go_on.unwrap_or(false))?;
    for book_id in chapters_only {
        push(&app, book_id);
    }
    for book_id in followed {
        let difficulty_failed = db
            .reader()
            .query_row(
                "SELECT 1 FROM book_difficulty WHERE book_id = ?1 AND status = 'failed'",
                params![book_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if difficulty_failed {
            crate::commands::book_difficulty::schedule_book_difficulty(
                app.clone(),
                book_id.clone(),
            );
        }
        push(&app, book_id);
    }
    Ok(())
}

/// 「重试」 and 「继续」: the followed books that go on, and those with nothing
/// but an order for some chapters to go on with.
fn take_up(
    db: &Db,
    book_ids: &[String],
    paused_too: bool,
) -> AppResult<(Vec<String>, Vec<String>)> {
    let mut chapters = Vec::new();
    let resting: Vec<String> = read_ledger(&db.reader())
        .into_iter()
        .filter(|(_, entry)| entry.whole_book && entry.paused)
        .map(|(book_id, _)| book_id)
        .collect();
    for book_id in book_ids {
        // The whole book does what an order at its end went without.
        if paused_too
            && resting.contains(book_id)
            && !chapters::has_open(&db.reader(), book_id)?
        {
            continue;
        }
        match chapters::try_again(db, book_id, paused_too) {
            Ok(true) => chapters.push(book_id.clone()),
            Ok(false) => {}
            Err(error) => log::warn!("shelf auto status: chapters of {book_id}: {error}"),
        }
    }
    let followed = update_ledger(db, |ledger| {
        let mut followed = Vec::new();
        for book_id in book_ids {
            // The whole book was paused, and then some chapters asked for:
            // it is those that go on.
            let rests = |entry: &Entry| {
                entry.paused && (!paused_too || (entry.whole_book && chapters.contains(book_id)))
            };
            if let Some(entry) = ledger.get_mut(book_id).filter(|entry| !rests(entry)) {
                entry.try_again();
                followed.push(book_id.clone());
            }
        }
        followed
    })?;
    chapters.retain(|book_id| !followed.contains(book_id));
    Ok((followed, chapters))
}

/// Note that the book rests; whether it had anything to go on with.
fn rest(db: &Db, book_id: &str) -> AppResult<bool> {
    let chapters = chapters::rest(db, book_id)?;
    let ids = [book_id.to_string()];
    // The word count is made here and costs nothing.
    let open = load_statuses(db, Some(&ids), &RunnerView::default())?
        .iter()
        .flat_map(|status| &status.items)
        .any(|item| {
            use AutoState::{Queued, Retrying, Running};
            item.job != DIFFICULTY && matches!(item.state, Queued | Running | Retrying)
        });
    let whole = open
        && update_ledger(db, |ledger| {
            let entry = ledger.get_mut(book_id).filter(|entry| !entry.paused);
            entry.map(|entry| entry.paused = true).is_some()
        })?;
    Ok(chapters || whole)
}

/// Whether nothing of the book is to be gone on with, by what is on file.
fn rests(db: &Db, book_id: &str) -> bool {
    let conn = db.reader();
    let chapters = chapters::read(&conn, book_id).ok().flatten();
    !chapters.is_some_and(|chapters| chapters.unfinished())
        && read_ledger(&conn).get(book_id).is_none_or(|entry| entry.paused)
}

/// 「暂停」: the book is left as it is until the reader asks for it again, by
/// 「继续」 (`retry_shelf_auto_status`, `go_on`) or by a new order. What is on its way is
/// still answered and kept.
#[tauri::command(async)]
pub fn pause_shelf_auto_status(
    book_id: String,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<bool> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    pause_book(&app, &db, &book_id)
}

fn pause_book<R: Runtime>(app: &AppHandle<R>, db: &Db, book_id: &str) -> AppResult<bool> {
    // First on file: a run that starts in between reads it there.
    let paused = rest(db, book_id)?;
    if paused {
        with_runner(|runner| {
            // A turn it still has in the queue finds it paused and does nothing.
            if runner.current.as_deref() == Some(book_id) {
                if let Some(pause) = &runner.pause {
                    pause.send_replace(true);
                }
            }
        });
    }
    emit(app, book_id);
    Ok(paused)
}

fn emit<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let _ = app.emit(EVENT, serde_json::json!({ "bookId": book_id }));
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Runner {
    queue: VecDeque<String>,
    current: Option<String>,
    job: Option<String>,
    section: Option<i64>,
    active: bool,
    /// Pauses the run over `current`.
    pause: Option<watch::Sender<bool>>,
    /// Books with a timer running for their next try, and when it fires.
    wakes: BTreeMap<String, i64>,
}

static RUNNER: Mutex<Option<Runner>> = Mutex::new(None);

fn with_runner<T>(change: impl FnOnce(&mut Runner) -> T) -> T {
    let mut runner = RUNNER.lock().unwrap_or_else(|poison| poison.into_inner());
    change(runner.get_or_insert_with(Runner::default))
}

fn runner_view() -> RunnerView {
    with_runner(|runner| RunnerView {
        current: runner.current.clone(),
        job: runner.job.clone(),
        section: runner.section,
    })
}

/// A book just came onto the shelf.
///
/// Importing defaults to 0 tokens (S9): local zero-token jobs (`schedule_index`
/// and `schedule_book_difficulty`) already run in `commands::books::import`,
/// while remote LLM whole-book jobs wait until the reader explicitly asks for
/// 「整理整本书」.
pub fn on_book_imported<R: Runtime>(_app: &AppHandle<R>, _book_id: &str) {}

/// An opened book whose weave was answered by an older prompt: bring the
/// whole book up to the current one in the background, the chapter being
/// read having been done first by the page. Nothing else is redone; a book
/// already followed or already in the queue is left as it is.
pub fn queue_weave_upgrade<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let db = app.state::<Db>().inner().clone();
    let follow = {
        let conn = db.reader();
        background_chosen(&conn)
            && crate::commands::auto_analysis::is_enabled(&conn, crate::commands::weave::JOB_ID)
    };
    if !follow {
        return;
    }
    let added = update_ledger(&db, |ledger| {
        if ledger.contains_key(book_id) {
            return false;
        }
        ledger.insert(
            book_id.to_string(),
            Entry {
                seen: true,
                done: ALL_JOBS
                    .iter()
                    .filter(|job| **job != crate::commands::weave::JOB_ID)
                    .map(|job| job.to_string())
                    .collect(),
                ..Entry::default()
            },
        );
        true
    });
    match added {
        Ok(true) => push(app, book_id.to_string()),
        Ok(false) => {}
        Err(error) => log::warn!("shelf auto status: could not queue {book_id}: {error}"),
    }
}

/// Queue again whatever the last run left unfinished. At launch.
pub fn resume<R: Runtime>(app: AppHandle<R>) {
    let db = app.state::<Db>().inner().clone();
    // Stops recorded before failed jobs were tried again by themselves.
    if let Err(error) = update_ledger(&db, |ledger| {
        for entry in ledger.values_mut() {
            entry
                .failed
                .retain(|_, error| remedy(&AppError::Other(error.clone())) == Remedy::Reader);
        }
    }) {
        log::warn!("shelf auto status: could not update the ledger: {error}");
    }
    let statuses = match load_statuses(&db, None, &RunnerView::default()) {
        Ok(statuses) => statuses,
        Err(error) => {
            log::warn!("shelf auto status: could not read the ledger: {error}");
            return;
        }
    };
    let ledger = read_ledger(&db.reader());
    for status in statuses {
        if ledger.get(&status.book_id).is_some_and(|entry| entry.paused) {
            continue;
        }
        // A stop waits for 「重试」 or for the model to answer again.
        let unfinished = status.items.iter().any(|item| {
            use AutoState::{Queued, Retrying, Running};
            matches!(item.state, Queued | Running | Retrying)
        });
        let unchecked = ledger
            .get(&status.book_id)
            .is_some_and(|entry| entry.whole_book && !entry.gaps_checked)
            && matches!(
                index::index_status(&db, &status.book_id),
                Ok(index::IndexStatus::Ready)
            );
        if unfinished || unchecked {
            push(&app, status.book_id);
        } else {
            on_index_ready(&app, &db, &status.book_id);
        }
    }
    match chapters::unfinished(&db) {
        Ok(books) => books.into_iter().for_each(|book_id| push(&app, book_id)),
        Err(error) => log::warn!("shelf auto status: could not read the chapters: {error}"),
    }
}

/// Whether the book has something to go on with that nothing else will start:
/// it does not rest, did not stop, and has no next try set.
fn left_waiting(db: &Db, book_id: &str) -> bool {
    let chapters = chapters::read(&db.reader(), book_id).ok().flatten();
    if chapters.is_some_and(|it| it.unfinished() && it.order.retry.is_empty()) {
        return true;
    }
    let book_ids = [book_id.to_string()];
    let statuses = load_statuses(db, Some(&book_ids), &RunnerView::default()).unwrap_or_default();
    let queued = |item: &AutoItem| item.job != DIFFICULTY && item.state == AutoState::Queued;
    statuses.iter().any(|status| {
        let waits = status.state == AutoState::Queued && status.items.iter().any(queued);
        status.whole_book && !status.paused && waits
    })
}

/// The book's text may have been indexed anew: what went with the old index
/// comes back.
pub fn on_index_ready<R: Runtime>(app: &AppHandle<R>, db: &Db, book_id: &str) {
    // The runner gives a book up that waits too long for its text.
    let waiting = with_runner(|runner| runner.current.as_deref() != Some(book_id))
        && left_waiting(db, book_id);
    match reopen_relations(db, book_id) {
        Ok(reopened) if reopened || waiting => push(app, book_id.to_string()),
        // What is said in numbers of chapters can be said again.
        Ok(_) => emit(app, book_id),
        Err(error) => log::warn!("shelf auto status: {book_id} not looked at: {error}"),
    }
}

/// What tells one index of the book from the next: its chunks get new ids
/// every time. `None` while there is none to read.
fn index_mark(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT c.id FROM book_chunks c JOIN book_index_state s ON s.book_id = c.book_id
             WHERE c.book_id = ?1 AND s.status = 'ready' ORDER BY c.chunk_index LIMIT 1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?)
}

/// Take the relationships up again when they were finished on another index
/// than the book has now, and went with it; whether they were. By the index,
/// not by what is missing: a passage given up on is missing too, and would
/// open the job again for ever. Where most answers are not on file it is
/// another text, and that is only paid for when asked for.
fn reopen_relations(db: &Db, book_id: &str) -> AppResult<bool> {
    let (finished_on, index, lost) = {
        let conn = db.reader();
        let Some(entry) = read_ledger(&conn).remove(book_id) else {
            return Ok(false);
        };
        if !entry.has_done(RELATIONS_JOB) || !entry.wants(&conn, RELATIONS_JOB) {
            return Ok(false);
        }
        let index = index_mark(&conn, book_id)?;
        if index.is_none() || index == entry.relations_index {
            return Ok(false);
        }
        let (missing, answered) = collect::unasked(&conn, book_id)?;
        (entry.relations_index, index, answered > 0 && missing <= answered)
    };
    update_ledger(db, |ledger| {
        let entry = ledger.get_mut(book_id).filter(|entry| {
            // Not if it was asked for again, or finished, meanwhile.
            entry.has_done(RELATIONS_JOB) && entry.relations_index == finished_on
        });
        let Some(entry) = entry else {
            return false;
        };
        if lost {
            entry.done.retain(|job| job != RELATIONS_JOB);
            entry.partial.remove(RELATIONS_JOB);
            // Finished by a version that did not say on which.
            entry.relations_index.get_or_insert_default();
        } else {
            // Looked at, once for each index.
            entry.relations_index = index;
        }
        lost
    })
}

/// When the next try of any of the book's jobs is due, if it still gets one.
/// Never sooner than the first wait: a run that could not take a due job up
/// would otherwise be started again at once, for ever.
fn next_try(db: &Db, book_id: &str, now: i64) -> Option<i64> {
    let conn = db.reader();
    let on_shelf = conn
        .prepare("SELECT 1 FROM books WHERE id = ?1")
        .and_then(|mut statement| statement.exists(params![book_id]));
    if !matches!(on_shelf, Ok(true)) {
        return None;
    }
    let entry = read_ledger(&conn).remove(book_id).unwrap_or_default();
    let waiting = entry
        .retry
        .iter()
        .filter(|(job, _)| !entry.paused && entry.wants(&conn, job));
    let chapters = chapters::next_try(&conn, book_id);
    let at = waiting.map(|(_, retry)| retry.at).chain(chapters).min()?;
    Some(at.clamp(now + RETRY_WAITS_MS[0], now + BUSY_WAIT_MS))
}

/// Queue the book again when its next try is due. One timer per book: when it
/// fires, whatever is still to come sets the next.
fn wake_for_retry<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    let Some(at) = next_try(&app.state::<Db>(), book_id, crate::time::now_ms()) else {
        return;
    };
    let set = with_runner(|runner| {
        if runner.wakes.get(book_id).is_some_and(|wake| *wake <= at) {
            return false;
        }
        runner.wakes.insert(book_id.to_string(), at);
        true
    });
    if !set {
        return;
    }
    let (app, book_id) = (app.clone(), book_id.to_string());
    tauri::async_runtime::spawn(async move {
        // In short steps against the clock: a timer stands still while the
        // computer sleeps.
        loop {
            let left = at - crate::time::now_ms();
            // Further off than any wait: the clock was set back.
            if left <= 0 || left > BUSY_WAIT_MS {
                break;
            }
            tokio::time::sleep(Duration::from_millis(left.min(30_000) as u64)).await;
        }
        let current = with_runner(|runner| {
            let current = runner.wakes.get(&book_id) == Some(&at);
            if current {
                runner.wakes.remove(&book_id);
            }
            current
        });
        if current {
            push(&app, book_id);
        }
    });
}

fn push<R: Runtime>(app: &AppHandle<R>, book_id: String) {
    let start = with_runner(|runner| {
        // Also while the book is being worked on: that run no longer looks at
        // the jobs it has been past.
        if !runner.queue.contains(&book_id) {
            runner.queue.push_back(book_id.clone());
        }
        let start = !runner.active;
        runner.active = true;
        start
    });
    emit(app, &book_id);
    if start {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { work(app).await });
    }
}

async fn work<R: Runtime>(app: AppHandle<R>) {
    let mut not_ready: BTreeMap<String, u32> = BTreeMap::new();
    loop {
        let (pause, paused) = watch::channel(false);
        let pause_sent = paused.clone();
        let next = with_runner(|runner| {
            let next = runner.queue.pop_front();
            runner.current = next.clone();
            runner.pause = Some(pause);
            if next.is_none() {
                runner.active = false;
            }
            next
        });
        let Some(book_id) = next else { return };
        emit(&app, &book_id);
        let outcome = pause::scope(paused, async {
            // Once per turn in the queue, not on every wait for the book's text.
            if !not_ready.contains_key(&book_id) {
                tidy_title(&app, &book_id).await;
            }
            match run_book(&app, &book_id).await {
                // Nothing to wait for: 「继续」 queues the book itself.
                Ok(_) if pause::is_paused() => Ok(Ran::Finished),
                outcome => outcome,
            }
        })
        .await;
        // Asked for again just before the pause reached the run: that asking
        // may have been this very turn.
        let again = *pause_sent.borrow() && !rests(&app.state::<Db>(), &book_id);
        with_runner(|runner| {
            runner.current = None;
            runner.pause = None;
            if again && !runner.queue.contains(&book_id) {
                runner.queue.push_back(book_id.clone());
            }
            runner.job = None;
            runner.section = None;
        });
        match outcome {
            Ok(Ran::Finished) => {
                not_ready.remove(&book_id);
            }
            Ok(Ran::NotReady) => {
                let tries = not_ready.entry(book_id.clone()).or_default();
                *tries += 1;
                if *tries < NOT_READY_MAX_TRIES {
                    tokio::time::sleep(NOT_READY_RETRY).await;
                    with_runner(|runner| {
                        if !runner.queue.contains(&book_id) {
                            runner.queue.push_back(book_id.clone());
                        }
                    });
                } else {
                    // Its next turn, when the text is there, starts afresh.
                    not_ready.remove(&book_id);
                }
            }
            Err(error) => log::warn!("shelf auto status: {book_id} could not run: {error}"),
        }
        wake_for_retry(&app, &book_id);
        emit(&app, &book_id);
    }
}

/// 「整理整本书」 also takes marketing text out of the title, first, so the
/// later jobs already read the clean one. Not a counted step: a title that
/// could not be looked at never stops the book, and waits for the next run.
async fn tidy_title<R: Runtime>(app: &AppHandle<R>, book_id: &str) {
    use crate::commands::book_title;

    let db = app.state::<Db>().inner().clone();
    let wanted = read_ledger(&db.reader())
        .get(book_id)
        .is_some_and(|entry| {
            entry.whole_book && !entry.paused && !entry.done.iter().any(|done| done == book_title::JOB_ID)
        });
    if !wanted {
        return;
    }
    let marked = match book_title::clean_title(app, book_id).await {
        Ok(()) => update_ledger(&db, |ledger| {
            if let Some(entry) = ledger.get_mut(book_id) {
                entry.done.push(book_title::JOB_ID.to_string());
            }
        }),
        Err(error) => Err(error),
    };
    if let Err(error) = marked {
        log::warn!("shelf auto status: title of {book_id} not looked at: {error}");
    }
}

enum Ran {
    Finished,
    /// The book's text is not indexed yet (a conversion still running), or
    /// another run holds the job's slot: try again shortly.
    NotReady,
}

async fn run_book<R: Runtime>(app: &AppHandle<R>, book_id: &str) -> AppResult<Ran> {
    let db = app.state::<Db>().inner().clone();
    let secrets = app.state::<Secrets>().inner().clone();
    let Some(entry) = db
        .reader()
        .query_row(
            "SELECT 1 FROM books WHERE id = ?1",
            params![book_id],
            |_| Ok(()),
        )
        .optional()?
        .map(|()| read_ledger(&db.reader()).remove(book_id))
    else {
        return Ok(Ran::Finished);
    };

    let index_db = db.clone();
    let index_book = book_id.to_string();
    let index_app = app.clone();
    let status = tauri::async_runtime::spawn_blocking(move || {
        index::announcing_language(&index_app, &index_db, &index_book, index::ensure_index)
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))??;
    match status {
        index::IndexStatus::Ready => {}
        index::IndexStatus::Building | index::IndexStatus::Missing => return Ok(Ran::NotReady),
        index::IndexStatus::Unsupported | index::IndexStatus::Failed => {
            chapters::cannot_be_read(&db, book_id)?;
            update_ledger(&db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.skip_unfinished(if entry.whole_book {
                        &WHOLE_BOOK_JOBS
                    } else {
                        &ALL_JOBS
                    });
                }
            })?;
            return Ok(Ran::Finished);
        }
    }

    // On the heap: together these runs are deeper than a thread's stack is long.
    match Box::pin(chapters::run(app, &db, &secrets, book_id)).await? {
        Some(Ran::NotReady) => return Ok(Ran::NotReady),
        // Chapters asked for and nothing else: such a book is not in the
        // ledger, and gets none of what the switches give a followed one.
        Some(Ran::Finished) if entry.is_none() => return Ok(Ran::Finished),
        _ => {}
    }
    if entry.as_ref().is_some_and(|entry| entry.paused) {
        return Ok(Ran::Finished);
    }
    let entry = reopen_gaps(&db, book_id, entry.unwrap_or_default())?;
    reopen_relations(&db, book_id)?;

    if entry.whole_book {
        Box::pin(run_reading_aids(app, &db, &secrets, book_id, &entry)).await?;
    }

    for job in AI_JOBS {
        if pause::is_paused() {
            return Ok(Ran::Finished);
        }
        if !entry.is_due(job, crate::time::now_ms()) {
            continue;
        }
        if !entry.wants(&db.reader(), job) || (entry.whole_book && job == aliases::JOB_ID) {
            continue;
        }
        // Another run (the index manager, the whole-library batch, a
        // discussion's backfill) holds the passage locators' one slot or this
        // book's alias pass: theirs would return at once having done nothing
        // here, so wait a turn instead of recording that as done.
        let busy = if job == context::JOB_ID {
            context::running_book().is_some()
        } else {
            aliases::is_building(book_id)
        };
        if busy {
            return Ok(Ran::NotReady);
        }
        let pass = if job == context::JOB_ID {
            let last = Mutex::new(Instant::now() - PROGRESS_EVENT_GAP);
            let report = |_: usize, _: usize| {
                let mut last = last.lock().unwrap_or_else(|poison| poison.into_inner());
                if last.elapsed() >= PROGRESS_EVENT_GAP {
                    *last = Instant::now();
                    emit(app, book_id);
                }
            };
            let (before, _) = context_gaps(&db.reader(), book_id)?;
            let error =
                context::ensure_context_lines(app, &db, &secrets, book_id, Some(&report))
                    .await
                    .unwrap_or_else(Some);
            let (after, _) = context_gaps(&db.reader(), book_id)?;
            // Left undone without a reason: switched off part-way, or another
            // run got in first. Neither finishes the job.
            if after > 0 && error.is_none() {
                if entry.wants(&db.reader(), job) {
                    return Ok(Ran::NotReady);
                }
                continue;
            }
            Pass {
                missing: after > 0,
                wrote: after < before,
                error,
            }
        } else {
            emit(app, book_id);
            let outcome = aliases::ensure_person_aliases(app, &db, &secrets, book_id).await;
            if !entry.wants(&db.reader(), job) {
                continue;
            }
            Pass::whole(outcome)
        };
        // Before the job counts as done: vectors that a pause leaves out are
        // made when the book goes on.
        if job == context::JOB_ID && (pass.wrote || !pass.missing) && !pause::is_paused() {
            refresh_embeddings_after_context(&db, &secrets, book_id).await;
        }
        if pause::is_paused() {
            return Ok(Ran::Finished);
        }
        record_pass(app, &db, book_id, job, &pass)?;
    }

    if pause::is_paused() {
        return Ok(Ran::Finished);
    }
    if entry.whole_book && entry.is_due(SUMMARY_JOB, crate::time::now_ms()) {
        if summarize::overview_in_progress(book_id).is_some() {
            return Ok(Ran::NotReady);
        }
        with_runner(|runner| runner.job = Some(SUMMARY_JOB.to_string()));
        emit(app, book_id);
        let pass = if has_fresh_summary(&db.reader(), book_id)? {
            Pass::whole(Ok(()))
        } else {
            let answers = || paid::count(&db.reader(), book_id, paid::Kind::Summary);
            let before = answers()?;
            let request_id = format!("whole-book-summary-{book_id}");
            let error = summarize::generate_book_summaries(
                app,
                &db,
                &secrets,
                book_id,
                &request_id,
                summarize::Run::Fill,
            )
            .await
            .unwrap_or_else(Some);
            Pass {
                missing: error.is_some(),
                wrote: answers()? > before,
                error,
            }
        };
        with_runner(|runner| runner.job = None);
        if pass.wrote {
            update_ledger(&db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.done.retain(|job| job != aliases::JOB_ID);
                }
            })?;
        }
        record_pass(app, &db, book_id, SUMMARY_JOB, &pass)?;
    }

    if pause::is_paused() {
        return Ok(Ran::Finished);
    }
    // Made from the summaries: while some of those are to come, wait.
    let latest = read_ledger(&db.reader())
        .remove(book_id)
        .unwrap_or_default();
    // The index manager can have written them in the meantime.
    let summaries_to_come = (latest.retry.contains_key(SUMMARY_JOB)
        || latest.failed.contains_key(SUMMARY_JOB))
        && !has_fresh_summary(&db.reader(), book_id)?;
    if entry.whole_book
        && !summaries_to_come
        && latest.is_due(aliases::JOB_ID, crate::time::now_ms())
    {
        if aliases::is_building(book_id) {
            return Ok(Ran::NotReady);
        }
        let answers = || paid::count(&db.reader(), book_id, paid::Kind::PersonAliases);
        let before = answers()?;
        with_runner(|runner| runner.job = Some(aliases::JOB_ID.to_string()));
        emit(app, book_id);
        let outcome = aliases::complete_person_aliases(app, &db, &secrets, book_id).await;
        with_runner(|runner| runner.job = None);
        let pass = Pass {
            wrote: answers()? > before,
            ..Pass::whole(outcome)
        };
        record_pass(app, &db, book_id, aliases::JOB_ID, &pass)?;
    }

    if pause::is_paused() {
        return Ok(Ran::Finished);
    }
    // As it is now: the jobs before this one take long.
    let latest = read_ledger(&db.reader())
        .remove(book_id)
        .unwrap_or_default();
    if latest.wants(&db.reader(), RELATIONS_JOB)
        && latest.is_due(RELATIONS_JOB, crate::time::now_ms())
    {
        with_runner(|runner| runner.job = Some(RELATIONS_JOB.to_string()));
        emit(app, book_id);
        let order = latest.relations;
        let stands = |ledger: &Ledger| {
            let entry = ledger.get(book_id);
            entry.is_some_and(|entry| entry.relations == order)
        };
        let index = index_mark(&db.reader(), book_id)?;
        // They were finished once, on an index that is gone.
        let again = latest.relations_index.is_some() && latest.relations_index != index;
        let run = if again {
            collect::Run::Restore
        } else {
            collect::Run::WholeBook
        };
        let wanted = |conn: &Connection| stands(&read_ledger(conn));
        let outcome = collect::collect(app, &db, &secrets, book_id, run, wanted).await;
        with_runner(|runner| runner.job = None);
        let pass = match outcome {
            Ok(outcome) => Pass {
                missing: outcome.failure.is_some(),
                wrote: outcome.wrote,
                error: outcome.failure,
            },
            Err(error) => Pass::whole(Err(error)),
        };
        // What came of an order that was taken back says nothing about one
        // made since.
        update_ledger(&db, |ledger| {
            if stands(ledger) && !pass.cut_short() {
                // Pressed while its rows were coming back: what came to nothing
                // is still to be asked about again, by the turn that follows.
                let entry = ledger.get_mut(book_id);
                let entry = entry.filter(|entry| entry.relations_index == latest.relations_index);
                if let Some(entry) = entry {
                    settle(entry, RELATIONS_JOB, &pass, crate::time::now_ms());
                    if entry.has_done(RELATIONS_JOB) {
                        entry.relations_index = index;
                    }
                }
            }
        })?;
        // The index may have been made anew just before that was written.
        on_index_ready(app, &db, book_id);
        emit(app, book_id);
    }

    if !entry.whole_book {
        Box::pin(run_reading_aids(app, &db, &secrets, book_id, &entry)).await?;
    }
    Ok(Ran::Finished)
}

/// Refresh chunk vectors once context lines finish so search immediately sees
/// the new identity sentences. Best-effort: an unconfigured or unreachable
/// embedding endpoint must not mark `grounding_context` failed.
async fn refresh_embeddings_after_context(db: &Db, secrets: &Secrets, book_id: &str) {
    let source = match vector::source(db, secrets) {
        Ok(Some(source)) => source,
        Ok(None) => return,
        Err(error) => {
            log::warn!("shelf auto status: embedding source unavailable for {book_id}: {error}");
            return;
        }
    };
    if let Err(error) = vector::ensure_embeddings(db, book_id, &source, None).await {
        log::warn!("shelf auto status: embedding refresh failed for {book_id}: {error}");
    }
}

/// Passages without an identity sentence, and passages with one.
fn context_gaps(conn: &Connection, book_id: &str) -> AppResult<(i64, i64)> {
    Ok(conn.query_row(
        "SELECT COUNT(*) - COUNT(context_line), COUNT(context_line)
         FROM book_chunks WHERE book_id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?)
}

/// Whether a finished job has gaps to go back for. Mostly gaps is something
/// else: the book was indexed anew, or the reader changed the language of
/// their explanations, and nobody asked to pay for all of it again.
fn worth_filling((missing, answered): (i64, i64)) -> bool {
    missing > 0 && missing <= answered
}

/// Take the passage locators and the summaries of a book prepared by an older
/// version up again where they left gaps: chapters past the old limit hold
/// only their opening lines. The reading aids check theirs in
/// `run_reading_aids`.
fn reopen_gaps(db: &Db, book_id: &str, mut entry: Entry) -> AppResult<Entry> {
    if !entry.whole_book || entry.gaps_checked {
        return Ok(entry);
    }
    let finished = |job: &str| entry.has_done(job) && !entry.partial.contains_key(job);
    let mut open = Vec::new();
    if finished(context::JOB_ID) && worth_filling(context_gaps(&db.reader(), book_id)?) {
        open.push(context::JOB_ID);
    }
    if finished(SUMMARY_JOB)
        && summarize::load_book_overview(db, book_id)?.is_some()
        && !has_fresh_summary(&db.reader(), book_id)?
    {
        open.push(SUMMARY_JOB);
    }
    // Older versions made the aliases before the summaries they are made from.
    if finished(aliases::JOB_ID) {
        open.push(aliases::JOB_ID);
    }
    if !open.is_empty() {
        entry.done.retain(|done| !open.contains(&done.as_str()));
        update_ledger(db, |ledger| {
            if let Some(entry) = ledger.get_mut(book_id) {
                entry.done.retain(|done| !open.contains(&done.as_str()));
            }
        })?;
    }
    Ok(entry)
}

/// The book as `job` sends it: each section's chunks, by section index.
fn aid_chunks(job: &str, sections: &[SectionText]) -> Vec<(i64, Vec<PreglossChunk>)> {
    let budget = if job == weave::JOB_ID {
        weave::CHUNK_TOKEN_BUDGET
    } else {
        pregloss::CHUNK_TOKEN_BUDGET
    };
    sections
        .iter()
        .map(|section| {
            let chunks = pregloss::chunk_section(&section.blocks, budget);
            (section.section_index, chunks)
        })
        .collect()
}

/// `(missing, answered)` chunks of `job`, section by section.
fn aid_gaps(
    db: &Db,
    book_id: &str,
    job: &str,
    book: &[(i64, Vec<PreglossChunk>)],
) -> AppResult<Vec<(i64, i64)>> {
    book.iter()
        .map(|(section, chunks)| {
            if job == weave::JOB_ID {
                weave::count_answers(db, book_id, *section, chunks)
            } else if job == pregloss::JOB_ID {
                pregloss::count_answers(db, book_id, *section, chunks)
            } else {
                sentence_gloss::count_answers(db, book_id, *section, chunks)
            }
        })
        .collect()
}

/// What of the reader's settings `job`'s answers are cached by.
fn answer_settings(db: &Db, job: &str) -> Option<String> {
    let learner = LearnerSettings::load(db);
    if job == weave::JOB_ID {
        None
    } else if job == pregloss::JOB_ID {
        pregloss::cache_variant(&learner)
    } else {
        sentence_gloss::cache_variant(&learner).map(str::to_string)
    }
}

fn in_all(gaps: &[(i64, i64)]) -> (i64, i64) {
    gaps.iter()
        .fold((0, 0), |all, gap| (all.0 + gap.0, all.1 + gap.1))
}

/// Has `job` answer what one section is missing.
#[allow(clippy::too_many_arguments)]
async fn fill_aid<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    calls: &CallFailures,
    book_id: &str,
    job: &str,
    section: i64,
    chunks: &[PreglossChunk],
    hint: &[String],
) -> Filled {
    let outcome = if job == weave::JOB_ID {
        weave::fill_chunks(app, db, secrets, calls, book_id, section, chunks, hint).await
    } else if job == pregloss::JOB_ID {
        pregloss::fill_chunks(app, db, secrets, calls, book_id, section, chunks).await
    } else {
        sentence_gloss::fill_chunks(app, db, secrets, calls, book_id, section, chunks).await
    };
    outcome.unwrap_or_else(|error| Filled {
        fits: true,
        halt: false,
        error: Some(error),
    })
}

/// The reading aids, section by section through the whole book.
async fn run_reading_aids<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    entry: &Entry,
) -> AppResult<()> {
    use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};

    let language: Option<String> = db
        .reader()
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    let check_gaps = entry.whole_book && !entry.gaps_checked;
    let now = crate::time::now_ms();
    let mut jobs: Vec<&str> = {
        let conn = db.reader();
        READING_JOBS
            .into_iter()
            .filter(|job| {
                entry.wants(&conn, job)
                    && fits_language(job, language.as_deref())
                    && (entry.is_due(job, now)
                        || (check_gaps && entry.has_done(job) && !entry.partial.contains_key(*job)))
            })
            .collect()
    };
    let source = if jobs.is_empty() {
        Ok(None)
    } else {
        match resolve_readable_source(db, book_id) {
            Ok(BookSource::Ready(source)) => extract_source_text(db, book_id, &source).map(Some),
            Ok(_) => Ok(None),
            Err(error) => Err(error),
        }
    };
    let sections = match source {
        Ok(Some(sections)) => sections,
        Ok(None) => {
            return update_ledger(db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.skip_unfinished(&jobs);
                    // Not on a run that did not check: the reader may have
                    // asked for the whole book since it started.
                    entry.gaps_checked |= check_gaps;
                }
            });
        }
        Err(error) => {
            let text = error.to_string();
            for job in jobs.into_iter().filter(|job| !entry.has_done(job)) {
                let pass = Pass::whole(Err(AppError::Other(text.clone())));
                record_pass(app, db, book_id, job, &pass)?;
            }
            return Ok(());
        }
    };
    for job in jobs.iter().filter(|job| [pregloss::JOB_ID, sentence_gloss::JOB_ID].contains(*job)) {
        if in_all(&aid_gaps(db, book_id, job, &aid_chunks(job, &sections))?).0 > 0 {
            crate::sync::ai_notes::lookup::look_first(app, db, book_id).await;
            break;
        }
    }
    if check_gaps {
        let mut whole = Vec::new();
        for job in jobs.iter().filter(|job| entry.has_done(job)) {
            let gaps = aid_gaps(db, book_id, job, &aid_chunks(job, &sections))?;
            if !worth_filling(in_all(&gaps)) {
                whole.push(*job);
            }
        }
        jobs.retain(|job| !whole.contains(job));
        update_ledger(db, |ledger| {
            if let Some(entry) = ledger.get_mut(book_id) {
                entry.done.retain(|done| !jobs.contains(&done.as_str()));
                entry.gaps_checked = true;
            }
        })?;
    }
    let total = sections.len() as i64;
    for job in jobs {
        with_runner(|runner| runner.job = Some(job.to_string()));
        if total > 0 {
            update_ledger(db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.progress.entry(job.to_string()).or_insert([0, total]);
                }
            })?;
            emit(app, book_id);
        }
        let hint = if job == weave::JOB_ID {
            weave::vocab_hint(&db.reader())?
        } else {
            Vec::new()
        };
        let book = aid_chunks(job, &sections);
        let (before, _) = in_all(&aid_gaps(db, book_id, job, &book)?);
        let mut applied = false;
        let mut error: Option<AppError> = None;
        let mut filled = 0;
        let mut failed_in_a_row = 0;
        let mut broke_off = false;
        let calls = CallFailures::default();
        let mut last = Instant::now() - PROGRESS_EVENT_GAP;
        for part in &book {
            // A switch turned off mid-book stops automatic runs at the next
            // section; explicit 「整理整本书」 runs through to the end.
            if !entry.wants(&db.reader(), job) {
                return Ok(());
            }
            if pause::is_paused() {
                return Ok(());
            }
            let (section, chunks) = part;
            let had_gaps = in_all(&aid_gaps(db, book_id, job, std::slice::from_ref(part))?).0 > 0;
            let settings = answer_settings(db, job);
            let outcome =
                fill_aid(app, db, secrets, &calls, book_id, job, *section, chunks, &hint).await;
            applied |= outcome.fits;
            // Answers written while the reader changed the settings they go by
            // are filed under the old ones: not a gap this pass left.
            let resettled = outcome.error.is_none() && answer_settings(db, job) != settings;
            if resettled || in_all(&aid_gaps(db, book_id, job, std::slice::from_ref(part))?).0 == 0 {
                if had_gaps {
                    failed_in_a_row = 0;
                }
                filled += 1;
                update_ledger(db, |ledger| {
                    if let Some(entry) = ledger.get_mut(book_id) {
                        let progress = entry.progress.entry(job.to_string()).or_default();
                        // Going through again must not count back.
                        *progress = [progress[0].max(filled), total];
                    }
                })?;
                if last.elapsed() >= PROGRESS_EVENT_GAP {
                    last = Instant::now();
                    emit(app, book_id);
                }
                continue;
            }
            let next = outcome.error.as_ref().map_or(Remedy::Again, remedy);
            if next != Remedy::Skip || error.is_none() {
                error = outcome.error;
            }
            // A refused passage says nothing about the next section.
            if next != Remedy::Skip {
                failed_in_a_row += 1;
            }
            if outcome.halt || failed_in_a_row >= SECTION_FAILURE_BUDGET {
                broke_off = true;
                break;
            }
        }
        // Context and aliases track their own activity. Don't leave the last
        // reading aid looking active throughout both passes.
        with_runner(|runner| runner.job = None);
        if !applied {
            update_ledger(db, |ledger| {
                if let Some(entry) = ledger.get_mut(book_id) {
                    entry.progress.remove(job);
                    entry.skip(job);
                }
            })?;
            emit(app, book_id);
            continue;
        }
        let gaps = aid_gaps(db, book_id, job, &book)?;
        let whole = gaps.iter().filter(|(missing, _)| *missing == 0).count() as i64;
        let (after, _) = in_all(&gaps);
        update_ledger(db, |ledger| {
            if let Some(entry) = ledger.get_mut(book_id) {
                entry
                    .progress
                    .insert(job.to_string(), [whole.max(filled), total]);
            }
        })?;
        let pass = Pass {
            // Counted section by section: the reader may have changed the
            // settings the answers go by since the first ones were filled.
            missing: (broke_off || filled < total) && after > 0,
            wrote: after < before,
            error,
        };
        record_pass(app, db, book_id, job, &pass)?;
    }
    Ok(())
}

/// Whole-shelf automatic sweeps are disabled (S9): choosing a background model
/// or flipping a switch never spends quota across the whole library. Readers
/// explicitly prepare individual books via 「整理整本书」.
pub fn queue_shelf<R: Runtime>(_app: &AppHandle<R>) {}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod s9_tests {
    use super::*;
    use tempfile::TempDir;

    fn test_db() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn insert_book(db: &Db, id: &str, language: Option<&str>) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (
                     id, title, author, language, file_path, source_format, render_format,
                     status, progress, created_at, updated_at
                 ) VALUES (?1, 'Title', 'Author', ?2, 'books/b.epub', 'epub', 'epub', 'unread', 0, 1, 1)",
                params![id, language],
            )
            .unwrap();
    }

    fn choose_background(db: &Db) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, 'profile-1')
                 ON CONFLICT(key) DO UPDATE SET value = 'profile-1'",
                params![crate::ai::router::BACKGROUND_PROFILE_KEY],
            )
            .unwrap();
    }

    #[test]
    fn import_and_queue_shelf_do_not_enqueue_remote_llm_work() {
        let (_dir, db) = test_db();
        choose_background(&db);
        insert_book(&db, "b1", Some("en"));
        let app = tauri::test::mock_app();
        app.manage(db.clone());
        on_book_imported(app.handle(), "b1");
        queue_shelf(app.handle());
        assert!(read_ledger(&db.reader()).is_empty());
        assert!(load_statuses(&db, None, &RunnerView::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn whole_book_request_queues_all_expected_jobs_by_language() {
        let (_dir, db) = test_db();
        choose_background(&db);
        insert_book(&db, "en-book", Some("en"));
        insert_book(&db, "zh-book", Some("zh-CN"));

        let queued =
            queue_whole_book_inner(&db, &["en-book".to_string(), "zh-book".to_string()]).unwrap();
        assert_eq!(queued.len(), 2);

        let statuses = load_statuses(&db, None, &RunnerView::default()).unwrap();
        let en = statuses.iter().find(|s| s.book_id == "en-book").unwrap();
        assert!(en.whole_book);
        let en_jobs: Vec<&str> = en.items.iter().map(|item| item.job.as_str()).collect();
        assert_eq!(
            en_jobs,
            vec![
                DIFFICULTY,
                "pregloss",
                "sentence_gloss",
                context::JOB_ID,
                SUMMARY_JOB,
                aliases::JOB_ID,
                RELATIONS_JOB,
            ]
        );

        let zh = statuses.iter().find(|s| s.book_id == "zh-book").unwrap();
        assert!(zh.whole_book);
        let zh_jobs: Vec<&str> = zh.items.iter().map(|item| item.job.as_str()).collect();
        assert_eq!(
            zh_jobs,
            vec![
                DIFFICULTY,
                "weave",
                context::JOB_ID,
                SUMMARY_JOB,
                aliases::JOB_ID,
                RELATIONS_JOB,
            ]
        );
    }

    #[test]
    fn whole_book_ready_status_persists_even_after_opening_book() {
        let (_dir, db) = test_db();
        choose_background(&db);
        insert_book(&db, "en-book", Some("en"));
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO book_difficulty (book_id, status) VALUES ('en-book', 'done')",
                [],
            )
            .unwrap();
        queue_whole_book_inner(&db, &["en-book".to_string()]).unwrap();
        update_ledger(&db, |ledger| {
            let entry = ledger.get_mut("en-book").unwrap();
            entry.done = WHOLE_BOOK_JOBS.iter().map(|job| job.to_string()).collect();
        })
        .unwrap();

        let before = load_statuses(&db, None, &RunnerView::default()).unwrap();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].state, AutoState::Done);
        assert!(before[0].whole_book);

        // Opening the book must not clear a whole-book 「✓ 整理好了」 mark.
        assert!(!mark_seen(&db, "en-book").unwrap());
        let after = load_statuses(&db, None, &RunnerView::default()).unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].state, AutoState::Done);
        assert!(after[0].whole_book);
    }

    #[test]
    fn whole_book_still_runs_reading_aids_aliases_and_summary_when_auto_switches_are_off() {
        let (_dir, db) = test_db();
        choose_background(&db);
        insert_book(&db, "en-book", Some("en"));
        crate::commands::auto_analysis::set_all_enabled_inner(&db, false).unwrap();

        queue_whole_book_inner(&db, &["en-book".to_string()]).unwrap();
        let statuses = load_statuses(&db, None, &RunnerView::default()).unwrap();
        assert_eq!(statuses.len(), 1);
        let jobs: Vec<&str> = statuses[0]
            .items
            .iter()
            .map(|item| item.job.as_str())
            .collect();
        assert_eq!(
            jobs,
            vec![
                DIFFICULTY,
                "pregloss",
                "sentence_gloss",
                SUMMARY_JOB,
                aliases::JOB_ID,
            ]
        );
    }

    #[tokio::test]
    async fn context_job_refreshes_embeddings_when_embedding_source_is_configured() {
        use std::io::Write;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let _turn = context::lock_context_run_for_test().await;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let embed_calls = Arc::new(AtomicUsize::new(0));
        let embed_calls_srv = Arc::clone(&embed_calls);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let embed_calls = Arc::clone(&embed_calls_srv);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 8192];
                    let (head, body) = loop {
                        let read = stream.read(&mut buffer).await.unwrap_or(0);
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..read]);
                        let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                            continue;
                        };
                        let head = String::from_utf8_lossy(&request[..end]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break (head, request[end + 4..end + 4 + length].to_vec());
                        }
                    };
                    let (content_type, reply) = if head.contains("/embeddings") {
                        embed_calls.fetch_add(1, Ordering::SeqCst);
                        let inputs = serde_json::from_slice::<serde_json::Value>(&body).unwrap()
                            ["input"]
                            .as_array()
                            .unwrap()
                            .len();
                        let data = (0..inputs)
                            .map(|idx| {
                                serde_json::json!({
                                    "index": idx,
                                    "embedding": [0.1, 0.2, idx as f32]
                                })
                            })
                            .collect::<Vec<_>>();
                        (
                            "application/json",
                            serde_json::json!({ "data": data }).to_string(),
                        )
                    } else {
                        (
                            "text/event-stream",
                            "data: {\"choices\":[{\"delta\":{\"content\":\"Mr. Bennet at Longbourn\"}}]}\n\ndata: [DONE]\n\n".to_string(),
                        )
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });

        let (dir, db) = test_db();
        let secrets = Secrets::init_in_memory().unwrap();
        std::fs::create_dir_all(dir.path().join("books")).unwrap();
        let epub_path = dir.path().join("books/b.epub");
        let file = std::fs::File::create(&epub_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        let chapter = "<html><body><p>It is a truth universally acknowledged that a single man in possession of a good fortune must be in want of a wife.</p></body></html>";
        for (name, contents) in [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title><dc:language>en</dc:language></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/></spine></package>"),
            ("OEBPS/one.xhtml", chapter),
        ] {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();

        let profile = crate::ai::router::create_profile_with_api_mode(
            &db,
            "Fake".into(),
            "custom".into(),
            "api_key".into(),
            Some(base.clone()),
            "chat_completions".into(),
            "model-a".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        crate::ai::router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".into(),
            "secret".into(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO books (id, title, author, language, file_path, source_format, render_format,
                     source_file_path, status, progress, created_at, updated_at)
                 VALUES ('embed-book', 'Test', 'Author', 'en', 'books/b.epub', 'epub', 'epub',
                     'books/b.epub', 'unread', 0, 1, 1);
                 INSERT INTO settings (key, value) VALUES
                     ('ai_background_profile_id', '{}'),
                     ('ai_embedding_configured', 'true'),
                     ('ai_embedding_endpoint', '{base}/v1/embeddings'),
                     ('ai_embedding_model', 'embed-a'),
                     ('ai_embedding_dimensions', '3');",
                profile.id
            ))
            .unwrap();
        for job in [aliases::JOB_ID, "pregloss", "sentence_gloss", "weave"] {
            crate::commands::auto_analysis::set_enabled_inner(&db, job, false).unwrap();
        }
        update_ledger(&db, |ledger| {
            ledger.insert("embed-book".to_string(), Entry::default());
        })
        .unwrap();

        let app = tauri::test::mock_app();
        app.manage(db.clone());
        app.manage(secrets.clone());

        for _ in 0..200 {
            match run_book(app.handle(), "embed-book").await.unwrap() {
                Ran::Finished => break,
                Ran::NotReady => tokio::time::sleep(std::time::Duration::from_millis(50)).await,
            }
        }

        assert!(
            embed_calls.load(Ordering::SeqCst) > 0,
            "shelf_auto_status must refresh embeddings after context lines finish"
        );
        let source = vector::source(&db, &secrets).unwrap().unwrap();
        assert!(
            vector::has_complete_embeddings(&db, "embed-book", &source).unwrap(),
            "book embeddings must match the newly generated context lines"
        );
    }
}
