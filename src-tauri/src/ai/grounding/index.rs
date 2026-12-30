use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, RwLock, Weak};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use super::chunk::chunk_sections;
use super::segment::{informative_section_title, segment_for_fts, SegmentMode};
use super::source::{
    extract_source_text, is_readable_format, resolve_grounding_source, BookSource,
};
use super::INDEX_VERSION;
use crate::background_jobs::{BackgroundJobs, JobKind, Priority};
#[cfg(test)]
use crate::commands::books::source_sha256;
use crate::commands::books::source_sha256_cached;
use crate::db::{ConnMutex, Db};
use crate::error::{AppError, AppResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexStatus {
    Ready,
    Building,
    Failed,
    Unsupported,
    Missing,
}

#[derive(Debug, Clone, Serialize)]
pub struct IndexDetails {
    pub status: IndexStatus,
    pub chunk_count: i64,
    pub index_version: Option<i64>,
    pub indexed_at: Option<i64>,
    pub error: Option<String>,
}

impl IndexStatus {
    /// The inverse of `as_db`, and public for the same reason: a caller that
    /// reads `book_index_state.status` as part of a wider query — the
    /// library-wide index scan does, to avoid one round trip per book —
    /// should decode it through this rather than compare string literals.
    pub fn from_db(value: &str) -> Self {
        match value {
            "ready" => Self::Ready,
            "building" => Self::Building,
            "failed" => Self::Failed,
            "unsupported" => Self::Unsupported,
            _ => Self::Missing,
        }
    }

    pub fn as_db(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Building => "building",
            Self::Failed => "failed",
            Self::Unsupported => "unsupported",
            Self::Missing => "missing",
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_REPAIR: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub(crate) fn repair_enabled() -> bool {
    #[cfg(test)]
    if TEST_REPAIR.get() {
        return true;
    }
    crate::sync::SYNC_REPAIR_ENABLED
}

// Connection-local so a disabled build never installs or inherits this rule.
// Covers local replacement and event/snapshot replay in the same SQL write.
pub(crate) fn guard_source_changes(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TEMP TRIGGER IF NOT EXISTS invalidate_book_index AFTER UPDATE OF
             file_path, source_file_path, source_sha256, format, source_format, render_format, conversion_version ON main.books
         WHEN (OLD.file_path, OLD.source_file_path, OLD.source_sha256, OLD.format,
               OLD.source_format, OLD.render_format, OLD.conversion_version)
           IS NOT (NEW.file_path, NEW.source_file_path, NEW.source_sha256, NEW.format,
                   NEW.source_format, NEW.render_format, NEW.conversion_version)
         BEGIN
           DELETE FROM book_index_state WHERE book_id = NEW.id;
           UPDATE books SET preparation_state = 'pending', preparation_error = NULL
             WHERE id = NEW.id AND NEW.preparation_state IN ('preparing', 'failed')
               AND NEW.render_format = 'epub'
               AND NEW.source_format IS NOT NULL AND NEW.source_format <> 'epub';
         END;",
    )
}

pub fn index_status(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    if repair_enabled() {
        return Ok(index_details(db, book_id)?.status);
    }
    let conn = db.reader();
    let state = conn
        .query_row(
            "SELECT status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(state
        .as_deref()
        .map(IndexStatus::from_db)
        .unwrap_or(IndexStatus::Missing))
}

pub fn index_details(db: &Db, book_id: &str) -> AppResult<IndexDetails> {
    let conn = db.reader();
    let state = conn
        .query_row(
            "SELECT status, chunk_count, index_version, indexed_at, error FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| {
                Ok(IndexDetails {
                    status: IndexStatus::from_db(&row.get::<_, String>("status")?),
                    chunk_count: row.get("chunk_count")?,
                    index_version: row.get("index_version")?,
                    indexed_at: row.get("indexed_at")?,
                    error: row.get("error")?,
                })
            },
        )
        .optional()?;
    drop(conn);
    let state = if repair_enabled()
        && state
            .as_ref()
            .is_some_and(|s| s.status == IndexStatus::Ready)
        && ready_source_sha256(db, book_id)?.is_none()
    {
        None
    } else {
        state
    };
    Ok(state.unwrap_or(IndexDetails {
        status: IndexStatus::Missing,
        chunk_count: 0,
        index_version: None,
        indexed_at: None,
        error: None,
    }))
}

/// Return the source snapshot that the grounding index should represent.
///
/// PDF books may be transparently served from a verified OCR asset. In that
/// case the asset content hash, rather than the original PDF hash, is the
/// snapshot that protects citations and follow-up scope inheritance.
///
/// A conversion book indexed from the EPUB converted on this device (the
/// reader's switch, see `source::resolve_grounding_source`) is likewise
/// identified by that EPUB's hash, which is what `ensure_index` recorded.
pub fn current_source_sha256(db: &Db, book_id: &str) -> AppResult<Option<String>> {
    let source = {
        let conn = db.reader();
        conn.query_row(
            "SELECT file_path, source_file_path, COALESCE(source_format, format), source_sha256
             FROM books WHERE id = ?1",
            params![book_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()?
    };
    let Some((file_path, source_file_path, source_format, stored_sha256)) = source else {
        return Ok(None);
    };

    if source_format.eq_ignore_ascii_case("pdf") {
        let data_dir = db
            .data_dir
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?
            .clone();
        let conn = db.reader();
        let resolved =
            crate::commands::ocr::resolver::resolve_active_asset(&conn, &data_dir, book_id)?;
        if let Some(hash) = resolved
            .content_sha256
            .filter(|hash| !hash.trim().is_empty())
        {
            return Ok(Some(hash));
        }
        if let Ok(hash) = source_sha256_cached(&resolved.absolute_path) {
            if !hash.trim().is_empty() {
                return Ok(Some(hash));
            }
        }
        return Ok(stored_sha256.filter(|hash| !hash.trim().is_empty()));
    }

    if !is_readable_format(&source_format) {
        if let BookSource::Ready(source) = resolve_grounding_source(db, book_id)? {
            return Ok(source.sha256);
        }
        if repair_enabled() {
            // A raw source hash cannot validate a converted EPUB index.
            return Ok(None);
        }
    }

    if let Some(hash) = stored_sha256.filter(|hash| !hash.trim().is_empty()) {
        return Ok(Some(hash));
    }
    let path = db.resolve_path(source_file_path.as_deref().unwrap_or(&file_path))?;
    Ok(source_sha256_cached(&path)
        .ok()
        .filter(|hash| !hash.trim().is_empty()))
}

/// Return the hash only when the stored index is ready for the current source.
/// A stale ready row is treated as unavailable until the normal index
/// scheduler rebuilds it.
pub fn ready_source_sha256(db: &Db, book_id: &str) -> AppResult<Option<String>> {
    let current = current_source_sha256(db, book_id)?;
    let state = {
        let conn = db.reader();
        conn.query_row(
            "SELECT source_sha256, status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
    };
    let Some((indexed, status)) = state else {
        return Ok(None);
    };
    if status != IndexStatus::Ready.as_db() {
        return Ok(None);
    }
    let Some(indexed) = indexed.filter(|hash| !hash.trim().is_empty()) else {
        return Ok(None);
    };
    Ok((current.as_deref() == Some(indexed.as_str())).then_some(indexed))
}

fn record_state(
    db: &Db,
    book_id: &str,
    source_sha256: Option<&str>,
    status: IndexStatus,
    chunk_count: i64,
    error: Option<&str>,
) -> AppResult<()> {
    let now = crate::time::now_ms();
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, error, indexed_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(book_id) DO UPDATE SET source_sha256 = excluded.source_sha256,
             index_version = excluded.index_version, chunk_count = excluded.chunk_count,
             status = excluded.status, error = excluded.error, indexed_at = excluded.indexed_at",
        params![book_id, source_sha256, INDEX_VERSION, chunk_count, status.as_db(), error, now],
    )?;
    Ok(())
}

/// Shape of the full-text index, as this build writes it. Bump when the
/// column list or the segmentation changes; `ensure_fts_current` then
/// re-segments every chunk on the next retrieval.
///
/// Distinct from `INDEX_VERSION`, and the distinction is the whole point of
/// having two numbers. `INDEX_VERSION` says "the chunks themselves are
/// stale", and acting on it deletes `book_chunks` — which throws away every
/// `context_line`, each of which cost an AI call. This one says only "the
/// search index is stale", and acting on it rebuilds `book_chunks_fts` from
/// the chunks already on disk: no extraction, no network, no spend. Reach
/// for this one whenever the chunk text itself is still good.
const FTS_VERSION: i64 = 2;

/// Database instances whose `fts_rebuild_state` is already confirmed at
/// `FTS_VERSION`. Keeping `Weak<ConnMutex>` guarantees an address cannot be
/// reused while its entry lives here (no ABA across dropped test DBs), and
/// steady-state lookups never touch SQLite or the write lock.
static FTS_CURRENT_DBS: RwLock<Vec<Weak<ConnMutex>>> = RwLock::new(Vec::new());

/// Per-book locks serializing on-demand (`ensure_book_fts_current`) and
/// background (`ensure_fts_current_for_db`) FTS rebuilds of the same book.
/// Different books never wait on each other, so a foreground question on one
/// book never blocks behind a whole-library rebuild working on other books.
static FTS_BOOK_LOCKS: Mutex<Option<HashMap<String, Arc<Mutex<()>>>>> = Mutex::new(None);

fn is_db_fts_cached_current(db: &Db) -> bool {
    let entries = FTS_CURRENT_DBS
        .read()
        .unwrap_or_else(|poison| poison.into_inner());
    let target = Arc::as_ptr(&db.conn);
    entries
        .iter()
        .any(|weak| weak.strong_count() > 0 && std::ptr::eq(weak.as_ptr(), target))
}

fn mark_db_fts_current(db: &Db) {
    let mut entries = FTS_CURRENT_DBS
        .write()
        .unwrap_or_else(|poison| poison.into_inner());
    entries.retain(|weak| weak.strong_count() > 0);
    let target = Arc::as_ptr(&db.conn);
    if !entries
        .iter()
        .any(|weak| std::ptr::eq(weak.as_ptr(), target))
    {
        entries.push(Arc::downgrade(&db.conn));
    }
}

fn book_fts_lock(book_id: &str) -> Arc<Mutex<()>> {
    let mut map = FTS_BOOK_LOCKS
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    Arc::clone(
        map.get_or_insert_with(HashMap::new)
            .entry(book_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(()))),
    )
}

fn stored_fts_version(conn: &Connection) -> AppResult<Option<i64>> {
    conn.query_row(
        "SELECT fts_version FROM fts_rebuild_state WHERE id = 1",
        [],
        |row| row.get(0),
    )
    .optional()
    .map_err(AppError::from)
}

fn book_title_for(conn: &Connection, book_id: &str) -> AppResult<String> {
    Ok(conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default())
}

fn segmented_title(section_title: Option<&str>, book_title: &str) -> String {
    informative_section_title(section_title, book_title)
        .map(|title| segment_for_fts(&title, SegmentMode::Index))
        .unwrap_or_default()
}

struct FtsRebuildChunk {
    id: String,
    book_id: String,
    text: String,
    context_line: Option<String>,
    section_title: Option<String>,
    book_title: String,
}

/// Rebuild only the chunks of `book_id` whose `fts_rowid IS NULL`, segmenting
/// outside the write lock and committing in `WRITE_BATCH`-sized transactions
/// with `yield_to_waiters` between batches.
fn rebuild_book_fts_missing(db: &Db, book_id: &str) -> AppResult<usize> {
    let book_lock = book_fts_lock(book_id);
    let _guard = book_lock
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());

    let missing: Vec<FtsRebuildChunk> = {
        let conn = db.reader();
        let book_title = book_title_for(&conn, book_id)?;
        let mut statement = conn.prepare(
            "SELECT id, text, context_line, section_title
             FROM book_chunks
             WHERE book_id = ?1 AND fts_rowid IS NULL
             ORDER BY chunk_index",
        )?;
        let rows = statement
            .query_map(params![book_id], |row| {
                Ok(FtsRebuildChunk {
                    id: row.get(0)?,
                    book_id: book_id.to_string(),
                    text: row.get(1)?,
                    context_line: row.get(2)?,
                    section_title: row.get(3)?,
                    book_title: book_title.clone(),
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };
    if missing.is_empty() {
        return Ok(0);
    }

    let prepared: Vec<(String, String, String, String)> = missing
        .iter()
        .map(|chunk| {
            (
                chunk.id.clone(),
                segment_for_fts(&chunk.text, SegmentMode::Index),
                chunk
                    .context_line
                    .as_deref()
                    .map(|context| segment_for_fts(context, SegmentMode::Index))
                    .unwrap_or_default(),
                segmented_title(chunk.section_title.as_deref(), &chunk.book_title),
            )
        })
        .collect();

    let mut rebuilt = 0usize;
    let mut offset = 0;
    while offset < prepared.len() {
        in_write_batch(db, |transaction| {
            let start = offset;
            for (id, seg_text, seg_context, seg_title) in
                prepared[start..].iter().take(batch_limit())
            {
                let rowid =
                    insert_fts_row(transaction, id, book_id, seg_text, seg_context, seg_title)?;
                let updated = transaction.execute(
                    "UPDATE book_chunks SET fts_rowid = ?1 WHERE id = ?2 AND fts_rowid IS NULL",
                    params![rowid, id],
                )?;
                if updated == 0 {
                    // Chunk was deleted or indexed concurrently; undo the insert
                    // so `book_chunks_fts` never accumulates duplicate or orphan rows.
                    transaction.execute(
                        "DELETE FROM book_chunks_fts WHERE rowid = ?1",
                        params![rowid],
                    )?;
                } else {
                    rebuilt += 1;
                }
                offset += 1;
                if end_batch(db, offset - start) {
                    break;
                }
            }
            Ok(())
        })?;
    }
    Ok(rebuilt)
}

/// Ensure this one book has current FTS rows before a foreground query reads
/// it. Steady-state cost is an in-memory check (no DB lock). During an
/// upgrade window before the startup background rebuild finishes, this
/// rebuilds only `book_id` (~tens of milliseconds) so the reader never sees a
/// 0-hit window and never waits for the rest of the library.
pub(crate) fn ensure_book_fts_current(db: &Db, book_id: &str) -> AppResult<()> {
    if is_db_fts_cached_current(db) {
        return Ok(());
    }
    if stored_fts_version(&db.reader())? == Some(FTS_VERSION) {
        mark_db_fts_current(db);
        return Ok(());
    }
    rebuild_book_fts_missing(db, book_id)?;
    Ok(())
}

/// Ensure the whole library's FTS index is rebuilt at `FTS_VERSION`, reading
/// one book at a time and committing in `WRITE_BATCH` chunks with
/// `yield_to_waiters` between batches. Safe to run concurrently with
/// `ensure_book_fts_current` and `ensure_index`.
pub(crate) fn ensure_fts_current_for_db(db: &Db) -> AppResult<()> {
    if is_db_fts_cached_current(db) {
        return Ok(());
    }
    if stored_fts_version(&db.reader())? == Some(FTS_VERSION) {
        mark_db_fts_current(db);
        return Ok(());
    }

    log::info!("grounding: rebuilding the full-text index at version {FTS_VERSION}");
    let book_ids: Vec<String> = {
        let conn = db.reader();
        let mut statement = conn.prepare(
            "SELECT DISTINCT book_id FROM book_chunks WHERE fts_rowid IS NULL ORDER BY book_id",
        )?;
        let rows = statement
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        rows
    };

    let mut total_rebuilt = 0usize;
    for book_id in &book_ids {
        total_rebuilt += rebuild_book_fts_missing(db, book_id)?;
    }

    let mut completed = false;
    in_write_batch(db, |transaction| {
        let remaining: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM book_chunks WHERE fts_rowid IS NULL",
            [],
            |row| row.get(0),
        )?;
        if remaining == 0 {
            transaction.execute(
                "INSERT INTO fts_rebuild_state (id, fts_version) VALUES (1, ?1)
                 ON CONFLICT(id) DO UPDATE SET fts_version = excluded.fts_version",
                params![FTS_VERSION],
            )?;
            completed = true;
        }
        Ok(())
    })?;

    if completed {
        mark_db_fts_current(db);
        if let Some(map) = FTS_BOOK_LOCKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_mut()
        {
            map.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        log::info!(
            "grounding: full-text index rebuilt over {total_rebuilt} chunks across {} books",
            book_ids.len()
        );
    }
    Ok(())
}

/// Re-segment `book_chunks_fts` from `book_chunks` on a single connection when
/// the index shape has moved on. Reads `book_chunks` (preserving paid
/// `context_line` values) and updates `fts_rowid`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn ensure_fts_current(conn: &mut Connection) -> AppResult<()> {
    if stored_fts_version(conn)? == Some(FTS_VERSION) {
        return Ok(());
    }

    log::info!("grounding: rebuilding the full-text index at version {FTS_VERSION}");
    let chunks: Vec<FtsRebuildChunk> = conn
        .prepare(
            "SELECT c.id, c.book_id, c.text, c.context_line, c.section_title, COALESCE(b.title, '')
             FROM book_chunks c
             LEFT JOIN books b ON b.id = c.book_id",
        )?
        .query_map([], |row| {
            Ok(FtsRebuildChunk {
                id: row.get(0)?,
                book_id: row.get(1)?,
                text: row.get(2)?,
                context_line: row.get(3)?,
                section_title: row.get(4)?,
                book_title: row.get(5)?,
            })
        })?
        .collect::<Result<_, _>>()?;

    let transaction = conn.transaction()?;
    transaction.execute("DELETE FROM book_chunks_fts", [])?;
    for chunk in &chunks {
        let seg_text = segment_for_fts(&chunk.text, SegmentMode::Index);
        let seg_context = chunk
            .context_line
            .as_deref()
            .map(|context| segment_for_fts(context, SegmentMode::Index))
            .unwrap_or_default();
        let seg_title = segmented_title(chunk.section_title.as_deref(), &chunk.book_title);
        let rowid = insert_fts_row(
            &transaction,
            &chunk.id,
            &chunk.book_id,
            &seg_text,
            &seg_context,
            &seg_title,
        )?;
        transaction.execute(
            "UPDATE book_chunks SET fts_rowid = ?1 WHERE id = ?2",
            params![rowid, &chunk.id],
        )?;
    }
    transaction.execute(
        "INSERT INTO fts_rebuild_state (id, fts_version) VALUES (1, ?1)
         ON CONFLICT(id) DO UPDATE SET fts_version = excluded.fts_version",
        params![FTS_VERSION],
    )?;
    transaction.commit()?;
    log::info!(
        "grounding: full-text index rebuilt over {} chunks",
        chunks.len()
    );
    Ok(())
}

/// Write one chunk's pre-segmented row into the full-text index and hand back
/// its rowid, which is how `book_chunks` addresses it later.
fn insert_fts_row(
    conn: &Connection,
    chunk_id: &str,
    book_id: &str,
    seg_text: &str,
    seg_context: &str,
    seg_title: &str,
) -> AppResult<i64> {
    conn.execute(
        "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![seg_text, seg_context, seg_title, chunk_id, book_id],
    )?;
    Ok(conn.last_insert_rowid())
}

/// The book's language, if its file or an earlier index named one. "und" is
/// the standard code for "not determined".
fn known_language(conn: &rusqlite::Connection, book_id: &str) -> AppResult<Option<String>> {
    let language: Option<String> = conn
        .query_row(
            "SELECT language FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten();
    Ok(language.filter(|value| {
        let value = value.trim();
        !value.is_empty() && !value.eq_ignore_ascii_case("und")
    }))
}

/// Infer a fallback language from the prose extracted for chunking.
///
/// Publication only fills a blank. A `dc:language` the publisher wrote is a fact
/// about the file and outranks anything inferred from the text — including
/// when the two disagree, which is what a bilingual edition or a translated
/// foreword looks like from here.
///
/// The first chunks are skipped: a book opens with a title page, a copyright
/// notice and a translator's credit, which are the least representative prose
/// in the volume and are often in a different language from the book itself.
fn inferred_language(chunks: &[super::chunk::ChunkDraft]) -> Option<String> {
    let skip = if chunks.len() > 6 { 3 } else { 0 };
    let sample: String = chunks
        .iter()
        .skip(skip)
        .take(5)
        .map(|chunk| chunk.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    super::language::detect(&sample)
}

/// The books this process is building right now — one entry per live call to
/// [`ensure_index`].
///
/// This exists because `book_index_state.status = 'building'` does not answer
/// the question it looks like it answers. That row is written before
/// extraction starts and is overwritten only once the build reaches a terminal
/// verdict, so what it actually records is "a build started and never reported
/// back" — not "a build is still running". A crash, a force quit or an OS
/// restart in between leaves it behind with nobody left to finish it, and
/// reading it as "someone else has this book" wedged the book permanently:
/// every later call turned round at the same row, so the whole-library button
/// went on counting it as needing work and nothing the reader could press
/// would ever clear it.
///
/// So: who is allowed to have written a `'building'` row? Only `ensure_index`,
/// only on this device — `book_index_state` is local, the sync engine never
/// writes it and only cascade-deletes it along with its book (see
/// `sync::merge`) — and only from inside some process, alive or dead. A claim
/// held here is therefore the one thing that separates a build still running
/// from the remains of one that died: a set entry cannot outlive the process
/// that made it, and [`BuildGuard`] gives it up on every exit from the build,
/// error return and unwind included. A `'building'` row that no claim matches
/// has no live owner anywhere, and the book is treated as never indexed.
///
/// The claim also closes a hole the old status check had in the opposite
/// direction. It only turned round when the row's hash and index version both
/// matched the build it was about to start, so a genuinely live build whose
/// row said something else — the common case being a re-index after the file
/// changed — was not recognised at all, and a second build started on top of
/// it. The claim is about the book, not about what the row happens to say, so
/// that cannot happen.
///
/// Deliberately not a staleness timeout on the row. That needs a threshold
/// both long enough never to interrupt the six-hundred-chunk PDF that
/// legitimately takes a quarter of an hour and short enough that a crashed
/// book heals within one sitting, and no such number exists; storing a process
/// identity worth trusting instead would have cost a column and a migration,
/// where this costs neither.
static BUILDING_BOOKS: std::sync::Mutex<Option<HashSet<String>>> = std::sync::Mutex::new(None);

/// Holds one book's build claim for the length of one `ensure_index` call.
///
/// Per book rather than a single global slot, following `aliases::RunGuard`
/// for the same reason: two different books have no cause to wait on each
/// other, and a global slot would make the whole-library batch queue behind
/// whatever book a reader happened to open.
struct BuildGuard {
    book_id: String,
}

impl BuildGuard {
    /// `None` when this process is already building this book.
    fn claim(book_id: &str) -> Option<Self> {
        // A poisoned lock is recovered rather than treated as a refusal, the
        // way `source::claim` recovers its own. The critical section is a
        // `HashSet` insert and has nothing in it that can panic, but a change
        // whose entire subject is "a book must never be wedged forever" has no
        // business introducing a second way to wedge one.
        let mut building = BUILDING_BOOKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if !building
            .get_or_insert_with(HashSet::new)
            .insert(book_id.to_string())
        {
            return None;
        }
        Some(Self {
            book_id: book_id.to_string(),
        })
    }
}

impl Drop for BuildGuard {
    fn drop(&mut self) {
        let mut building = BUILDING_BOOKS
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(books) = building.as_mut() {
            books.remove(&self.book_id);
        }
    }
}

/// Build the local derived index synchronously. Callers doing UI work run it
/// through `spawn_blocking`; the function itself owns no async runtime state.
pub fn ensure_index(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    // A queued rebuild for a replacement must run after the previous
    // build releases its claim, even if that build fails during extraction.
    let _turn = repair_enabled()
        .then(|| crate::commands::books::SameFileImport::claim(&format!("index:{book_id}")));
    // Claimed before anything else this function does, the read of
    // `book_index_state` below included, because holding the claim is what
    // makes that read unambiguous: no other build in this process can be the
    // owner of a `'building'` row for this book while this call holds it.
    let Some(_build) = BuildGuard::claim(book_id) else {
        return Ok(IndexStatus::Building);
    };
    ensure_book_fts_current(db, book_id)?;
    let source = match resolve_grounding_source(db, book_id)? {
        BookSource::Missing => return Ok(IndexStatus::Missing),
        BookSource::Unsupported { stored_sha256 } => {
            record_state(
                db,
                book_id,
                stored_sha256.as_deref(),
                IndexStatus::Unsupported,
                0,
                None,
            )?;
            // Chunks only exist here if the book was readable once: a
            // conversion book indexed while the reader's switch was on, now
            // off. Everything that cites from the index waits for 'ready',
            // which the row above has just stopped saying, but the
            // library-wide quote search reads chunks directly
            // (`quotes::matching_chunks_all_books`) and would go on finding a
            // book the index says it cannot read. After the state, not
            // before, so no reader sees a 'ready' row losing its chunks.
            remove_chunks(db, book_id, &stored_chunks(db, book_id)?)?;
            return Ok(IndexStatus::Unsupported);
        }
        BookSource::Ready(source) => source,
    };
    let actual_sha256 = source.sha256_or_empty().to_string();

    {
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let state: Option<(Option<String>, i64, String)> = conn.query_row(
            "SELECT source_sha256, index_version, status FROM book_index_state WHERE book_id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?;
        if let Some((hash, version, status)) = state {
            let current =
                hash.as_deref() == Some(actual_sha256.as_str()) && version == INDEX_VERSION;
            if current && status == IndexStatus::Ready.as_db() {
                return Ok(IndexStatus::Ready);
            }
            // Everything else falls through to a rebuild, `'building'`
            // included — this call holds the only claim on the book, so a
            // `'building'` row here belongs to a process that is gone (see
            // `BUILDING_BOOKS`). Turning round on it instead is what used to
            // make one crash mid-index permanent.
            if status == IndexStatus::Building.as_db() {
                log::info!(
                    "grounding: {book_id} was left mid-index by a process that is no longer running; rebuilding it"
                );
            }
        }
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, error, indexed_at)
             VALUES (?1, ?2, ?3, 0, 'building', NULL, ?4)
             ON CONFLICT(book_id) DO UPDATE SET source_sha256 = excluded.source_sha256,
                 index_version = excluded.index_version, chunk_count = 0, status = 'building', error = NULL, indexed_at = excluded.indexed_at",
            params![book_id, actual_sha256, INDEX_VERSION, now],
        )?;
    }

    // A replacement between resolution and the building INSERT predates
    // the trigger-protected claim. Recheck outside the write lock.
    if repair_enabled() && current_source_sha256(db, book_id)? != source.sha256 {
        return Ok(IndexStatus::Missing);
    }
    let result = extract_source_text(db, book_id, &source).map(chunk_sections);

    let chunks = match result {
        Ok(chunks) => chunks,
        Err(error) if error.to_string().contains("PDF_TEXT_LAYER_UNAVAILABLE") => {
            record_state(
                db,
                book_id,
                Some(&actual_sha256),
                IndexStatus::Unsupported,
                0,
                None,
            )?;
            return Ok(IndexStatus::Unsupported);
        }
        Err(error) => {
            let message = error.to_string();
            record_state(
                db,
                book_id,
                Some(&actual_sha256),
                IndexStatus::Failed,
                0,
                Some(&message),
            )?;
            return Ok(IndexStatus::Failed);
        }
    };

    // Segmenting for the full-text index is the slow part of writing a chunk
    // and needs nothing from the database, so it is done before any lock.
    let book_title = book_title_for(&db.reader(), book_id)?;
    let prepared: Vec<(String, String, String)> = chunks
        .iter()
        .map(|chunk| {
            (
                Uuid::new_v4().to_string(),
                segment_for_fts(&chunk.text, SegmentMode::Index),
                segmented_title(chunk.section_title.as_deref(), &book_title),
            )
        })
        .collect();
    let old = stored_chunks(db, book_id)?;

    // The swap goes in batches, each its own transaction, so the single write
    // connection is never held for the whole book: a long book used to keep it
    // for a quarter of a second, and every save the reader made waited that
    // long. The book reads as 'building' until the last batch lands, and
    // everything that reads chunks waits for 'ready' (`index_status`,
    // `ready_source_sha256`), so nobody sees the half-written state; a crash
    // in between leaves a 'building' row that the next call rebuilds.
    remove_chunks(db, book_id, &old)?;
    let now = crate::time::now_ms();
    let mut offset = 0;
    while offset < prepared.len() {
        in_write_batch(db, |transaction| {
            let mut fts = transaction.prepare_cached(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id) VALUES (?1, '', ?2, ?3, ?4)",
            )?;
            let mut insert = transaction.prepare_cached(
                    "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_href, section_title, char_start, char_end, text, snippet, token_estimate, created_at, fts_rowid)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            )?;
            let start = offset;
            for (id, segmented, seg_title) in prepared[start..].iter().take(batch_limit()) {
                let chunk_index = offset;
                let chunk = &chunks[chunk_index];
                // A freshly built chunk has no context line yet — the pass that
                // writes them runs later and patches its own FTS row by rowid.
                fts.execute(params![segmented, seg_title, id, book_id])?;
                let fts_rowid = transaction.last_insert_rowid();
                insert.execute(params![
                    id,
                    book_id,
                    chunk_index as i64,
                    chunk.section_index,
                    chunk.section_href,
                    chunk.section_title,
                    chunk.char_start,
                    chunk.char_end,
                    chunk.text,
                    chunk.snippet,
                    chunk.token_estimate as i64,
                    now,
                    fts_rowid
                ])?;
                offset += 1;
                if end_batch(db, offset - start) {
                    break;
                }
            }
            Ok(())
        })?;
    }
    let language = inferred_language(&chunks);
    let mut published = false;
    in_write_batch(db, |transaction| {
        // Vectors whose chunk vanished some other way than the batches above
        // (there is no other way today; this keeps it that way).
        transaction.execute(
            "DELETE FROM book_chunk_embeddings WHERE book_id = ?1
               AND chunk_id NOT IN (SELECT id FROM book_chunks WHERE book_id = ?1)",
            params![book_id],
        )?;
        transaction.execute(
            "DELETE FROM book_subchunk_embeddings WHERE book_id = ?1
               AND (parent_chunk_id NOT IN (SELECT id FROM book_chunks WHERE book_id = ?1)
                 OR (bridge_chunk_id IS NOT NULL
                     AND bridge_chunk_id NOT IN (SELECT id FROM book_chunks WHERE book_id = ?1)))",
            params![book_id],
        )?;
        if let Some(language) = &language {
            if known_language(transaction, book_id)?.is_none() {
                transaction.execute(
                    "UPDATE books SET language = ?2 WHERE id = ?1",
                    params![book_id, language],
                )?;
            }
        }
        published = transaction.execute(
            "UPDATE book_index_state SET source_sha256 = ?2, index_version = ?3, chunk_count = ?4,
                 status = 'ready', error = NULL, indexed_at = ?5 WHERE book_id = ?1
                 AND (NOT ?6 OR (status = 'building' AND source_sha256 = ?2))",
            params![
                book_id,
                actual_sha256,
                INDEX_VERSION,
                chunks.len() as i64,
                now,
                repair_enabled()
            ],
        )? == 1;
        Ok(())
    })?;
    if repair_enabled() && !published {
        return Ok(IndexStatus::Missing);
    }
    Ok(IndexStatus::Ready)
}

/// The book's chunks as they stand, by id and full-text row.
fn stored_chunks(db: &Db, book_id: &str) -> AppResult<Vec<(String, Option<i64>)>> {
    let conn = db.reader();
    let mut statement = conn
        .prepare("SELECT id, fts_rowid FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index")?;
    let rows = statement
        .query_map(params![book_id], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    Ok(rows)
}

/// Delete `chunks` with their full-text rows, `WRITE_BATCH` at a time.
/// Vectors are parked rather than dropped (`vector::park_vectors`), so a
/// rebuild that cuts the same text again gets them back without paying.
fn remove_chunks(db: &Db, book_id: &str, chunks: &[(String, Option<i64>)]) -> AppResult<()> {
    for batch in chunks.chunks(batch_limit()) {
        let ids = batch.iter().map(|(id, _)| id.clone()).collect::<Vec<_>>();
        in_write_batch(db, |transaction| {
            super::vector::park_vectors(transaction, book_id, &ids)?;
            let mut delete_fts =
                transaction.prepare_cached("DELETE FROM book_chunks_fts WHERE rowid = ?1")?;
            let mut delete = transaction.prepare_cached("DELETE FROM book_chunks WHERE id = ?1")?;
            for (id, fts_rowid) in batch {
                if let Some(rowid) = fts_rowid {
                    delete_fts.execute(params![rowid])?;
                }
                delete.execute(params![id])?;
            }
            Ok(())
        })?;
    }
    Ok(())
}

/// Chunks per write transaction while a book is rebuilt. Small enough that one
/// batch holds the write connection for a few milliseconds, large enough that
/// a three-thousand-chunk book is fifteen commits, not three thousand.
const WRITE_BATCH: usize = 200;

// A save arriving during the FTS commit has to wait for the entire flush.
fn batch_limit() -> usize {
    if crate::background_jobs::on_worker_thread() {
        80
    } else {
        WRITE_BATCH
    }
}

// Check inside the transaction: a save can arrive after we acquired the lock.
// Amortize the FTS commit over a small prefix even under continuous contention.
fn end_batch(db: &Db, written: usize) -> bool {
    written >= 32 && db.conn.foreground_waiting()
}

/// Run one batch in its own write transaction, then step aside. The write
/// connection's mutex is not fair — a thread that has just let go can take it
/// straight back ahead of one that has been waiting — so `yield_to_waiters`
/// after each commit is what actually lets a waiting save in between two
/// batches.
fn in_write_batch(
    db: &Db,
    write: impl FnOnce(&rusqlite::Transaction<'_>) -> AppResult<()>,
) -> AppResult<()> {
    {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        write(&transaction)?;
        transaction.commit()?;
    }
    db.conn.yield_to_waiters();
    Ok(())
}

pub fn force_reindex(db: &Db, book_id: &str) -> AppResult<IndexStatus> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "DELETE FROM book_index_state WHERE book_id = ?1",
        params![book_id],
    )?;
    drop(conn);
    ensure_index(db, book_id)
}

/// Run `index` (`ensure_index` or `force_reindex`), and emit
/// `book-language-known` with `{ id, language }` when the text settled a
/// language the file didn't name: the shelf may already be listing the book.
pub fn announcing_language<R: tauri::Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    book_id: &str,
    index: fn(&Db, &str) -> AppResult<IndexStatus>,
) -> AppResult<IndexStatus> {
    let language = || known_language(&db.reader(), book_id).ok().flatten();
    let unknown = language().is_none();
    let status = index(db, book_id)?;
    if let Some(language) = language().filter(|_| unknown) {
        let _ = app.emit(
            "book-language-known",
            serde_json::json!({ "id": book_id, "language": language }),
        );
    }
    Ok(status)
}

/// Queue an opportunistic local rebuild (`background_jobs`). Import and reader
/// preparation must never wait for extraction, and a failure only affects
/// grounding. `Priority::Waiting` when a reader is asking about this book now.
///
/// Emits `ai-index-ready-{book_id}` with `{ status }` when local indexing
/// starts (`building`) and finishes (`ready` / `failed` / `unsupported`) so
/// open AI panels refresh `bookAiState` and can kick off auto-summaries or
/// enable "answer again with book".
pub fn schedule_index<R: tauri::Runtime>(app: AppHandle<R>, book_id: String, priority: Priority) {
    let Some(db) = app.try_state::<Db>().map(|state| state.inner().clone()) else {
        return;
    };
    let Some(jobs) = app.try_state::<BackgroundJobs>() else {
        return;
    };
    let id = book_id.clone();
    let emit_app = app.clone();
    jobs.submit(JobKind::Index, &id, priority, move || {
        let event_name = format!("ai-index-ready-{book_id}");
        let _ = emit_app.emit(
            &event_name,
            serde_json::json!({ "status": IndexStatus::Building.as_db() }),
        );
        match announcing_language(&emit_app, &db, &book_id, ensure_index) {
            Ok(status) => {
                let _ = emit_app.emit(
                    &event_name,
                    serde_json::json!({ "status": status.as_db() }),
                );
                if status == IndexStatus::Ready {
                    crate::commands::shelf_auto_status::on_index_ready(&emit_app, &db, &book_id);
                }
            }
            Err(error) => {
                log::warn!("grounding index failed for {book_id}: {error}");
                let _ = emit_app.emit(
                    &event_name,
                    serde_json::json!({ "status": IndexStatus::Failed.as_db() }),
                );
            }
        }
    });
}

/// Queue the one-time library-wide FTS rebuild on launch after an FTS schema
/// bump. Steady-state cost on an already-current library is one read-pool
/// primary-key lookup.
pub fn schedule_fts_rebuild<R: tauri::Runtime>(app: AppHandle<R>) {
    let db = app.state::<Db>().inner().clone();
    let jobs = app.state::<BackgroundJobs>();
    jobs.submit(
        JobKind::Index,
        "__fts_rebuild__",
        Priority::Batch,
        move || {
            if let Err(error) = ensure_fts_current_for_db(&db) {
                log::warn!("grounding: startup full-text index rebuild failed: {error}");
            }
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::grounding::retrieve::retrieve;
    use crate::db::Db;
    use rusqlite::params;

    #[test]
    fn fts5_is_available_in_the_bundled_sqlite() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE VIRTUAL TABLE fts_probe USING fts5(value);")
            .unwrap();
        conn.execute("INSERT INTO fts_probe(value) VALUES ('needle')", [])
            .unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT COUNT(*) FROM fts_probe WHERE fts_probe MATCH 'needle'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
    }

    #[test]
    fn missing_index_has_no_retrieval_result() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE VIRTUAL TABLE book_chunks_fts USING fts5(seg_text, seg_context, chunk_id UNINDEXED, book_id UNINDEXED); CREATE TABLE book_chunks (id TEXT, book_id TEXT, chunk_index INTEGER, section_index INTEGER, section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER, text TEXT, snippet TEXT, token_estimate INTEGER);").unwrap();
        assert!(retrieve(&conn, "missing", "question", 100, None)
            .unwrap()
            .is_empty());
    }

    /// Seed one chunk directly, the way a build before migration 051 left
    /// things: text and a paid-for context line in `book_chunks`, and no row
    /// in the index at all.
    fn seed_chunk(
        conn: &Connection,
        id: &str,
        chunk_index: i64,
        text: &str,
        context_line: Option<&str>,
    ) {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_href,
                 section_title, char_start, char_end, text, snippet, token_estimate, created_at, context_line)
             VALUES (?1, 'book', ?2, 0, 'a.xhtml', 'One', 0, 100, ?3, ?3, 10, 1, ?4)",
            params![id, chunk_index, text, context_line],
        )
        .unwrap();
    }

    #[test]
    fn rebuilding_the_index_keeps_the_context_lines_the_reader_paid_for() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        seed_chunk(
            &conn,
            "chunk-a",
            0,
            "He said nothing at all.",
            Some("Mr. Bennet"),
        );
        seed_chunk(&conn, "chunk-b", 1, "She replied at once.", None);
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();

        ensure_fts_current(&mut conn).unwrap();

        let surviving: Vec<Option<String>> = conn
            .prepare("SELECT context_line FROM book_chunks ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            surviving,
            vec![Some("Mr. Bennet".to_string()), None],
            "a rebuild of the search index must not touch the chunks it reads"
        );
        let rowids: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE fts_rowid IS NOT NULL",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            rowids, 2,
            "every chunk should now address its own index row"
        );
    }

    #[test]
    fn a_passage_that_only_says_he_is_findable_by_the_name_in_its_context_line() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        seed_chunk(
            &conn,
            "chunk-a",
            0,
            "He had not the smallest intention of yielding.",
            Some("Mr. Bennet refusing to call on the new neighbour"),
        );
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
        ensure_fts_current(&mut conn).unwrap();

        let hits =
            super::super::retrieve::lexical_ranks_with_limit(&conn, "book", "Bennet", 10, None)
                .unwrap();
        assert_eq!(
            hits.len(),
            1,
            "the name appears nowhere in the passage — only the context line can find it"
        );
        assert_eq!(hits[0].0, "chunk-a");
    }

    #[test]
    fn the_book_s_own_words_outrank_a_context_line_that_merely_describes_them() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let mut conn = db.conn.lock().unwrap();
        // One chunk says "entail"; the other only has it in its description.
        seed_chunk(&conn, "says-it", 0, "the entail of Longbourn", None);
        seed_chunk(
            &conn,
            "described",
            1,
            "It cannot be helped.",
            Some("the entail"),
        );
        conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
        ensure_fts_current(&mut conn).unwrap();

        let hits =
            super::super::retrieve::lexical_ranks_with_limit(&conn, "book", "entail", 10, None)
                .unwrap();
        assert_eq!(hits.len(), 2, "both should be found");
        assert_eq!(
            hits[0].0, "says-it",
            "the passage containing the word must rank above the one merely described by it"
        );
    }

    #[test]
    fn ready_source_hash_rejects_a_stale_index_snapshot() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (
                 id, title, author, file_path, source_format, render_format,
                 source_file_path, source_sha256, status, progress, created_at, updated_at
             ) VALUES ('book', 'Book', 'Author', 'books/book.epub', 'epub', 'epub',
                       'books/book.epub', 'source-a', 'unread', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_index_state
             (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
             VALUES ('book', 'source-a', ?1, 1, 'ready', 1)",
            params![INDEX_VERSION],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            ready_source_sha256(&db, "book").unwrap().as_deref(),
            Some("source-a")
        );
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET source_sha256 = 'source-b' WHERE id = 'book'",
                [],
            )
            .unwrap();
        assert_eq!(ready_source_sha256(&db, "book").unwrap(), None);
    }

    /// Seed a book whose file is present but unreadable, so that a build gets
    /// all the way past the state check and then fails at the parser. Each
    /// caller uses its own `book_id`: `BUILDING_BOOKS` is process-wide and the
    /// tests below run on the same process as each other.
    fn seed_unreadable_book(db: &Db, directory: &std::path::Path, book_id: &str) {
        let relative = format!("books/{book_id}.epub");
        std::fs::create_dir_all(directory.join("books")).unwrap();
        std::fs::write(directory.join(&relative), b"this is not a zip archive").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (
                     id, title, author, file_path, source_format, render_format,
                     source_file_path, source_sha256, status, progress, created_at, updated_at
                 ) VALUES (?1, 'Book', 'Author', ?2, 'epub', 'epub', ?2, 'source-a', 'unread', 0, 1, 1)",
                params![book_id, relative],
            )
            .unwrap();
    }

    /// The wedge this self-heal exists to clear: a `'building'` row naming the
    /// current file and index version, left behind by a process that died
    /// mid-extraction. Every later call used to read exactly that row and turn
    /// round, so the book could never be indexed again and the library-wide
    /// count could never reach zero.
    ///
    /// The rebuild is arranged to fail, because what is under test is whether
    /// one was *attempted*: `Failed` is only reachable from past the point the
    /// old code returned `Building` at.
    #[test]
    fn a_building_row_left_behind_by_a_dead_process_is_rebuilt() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        seed_unreadable_book(&db, directory.path(), "wedged");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO book_index_state
                 (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('wedged', 'source-a', ?1, 0, 'building', 1)",
                params![INDEX_VERSION],
            )
            .unwrap();

        assert_eq!(
            ensure_index(&db, "wedged").unwrap(),
            IndexStatus::Failed,
            "a 'building' row nobody in this process is holding must not stop a rebuild"
        );
        assert_eq!(index_status(&db, "wedged").unwrap(), IndexStatus::Failed);
    }

    /// The other direction, and the one that would be a real bug to get wrong:
    /// a build genuinely in flight in this process must not be stolen by a
    /// second caller.
    ///
    /// The book deliberately does not exist in the database at all, which
    /// makes the assertion sharp — without the claim this call would resolve
    /// it as `Missing`, and for a book that does exist it would go straight on
    /// to overwrite the live build's row and re-extract underneath it.
    #[test]
    fn a_build_running_in_this_process_is_not_stolen() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let claim = BuildGuard::claim("live").expect("nothing holds this book yet");

        assert_eq!(
            ensure_index(&db, "live").unwrap(),
            IndexStatus::Building,
            "a second caller must report the build in flight, not start its own"
        );

        // And the claim is given back, so the next call is free to proceed —
        // the guard is what keeps a finished build from wedging its own book.
        drop(claim);
        assert_eq!(ensure_index(&db, "live").unwrap(), IndexStatus::Missing);
    }

    /// A MOBI book read through the EPUB the conversion pipeline left in the
    /// local cache: two chapters, the second naming a lighthouse that the
    /// first never mentions.
    fn seed_conversion_book(db: &Db, book_id: &str) -> std::path::PathBuf {
        seed_conversion_with_chapter(db, book_id, "<html><body><p>The sisters walked along the shore and talked about the weather.</p></body></html>")
    }

    fn seed_conversion_with_chapter(db: &Db, book_id: &str, chapter: &str) -> std::path::PathBuf {
        use std::io::Write;
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (
                     id, title, author, file_path, format, source_format, render_format,
                     source_file_path, source_sha256, preparation_state, status, progress,
                     created_at, updated_at
                 ) VALUES (?1, 'Book', 'Author', 'books/book.mobi', 'mobi', 'mobi', 'epub',
                           'books/book.mobi', 'mobi-hash', 'ready', 'reading', 0, 1, 1)",
                params![book_id],
            )
            .unwrap();
        let local_dir = db.local_dir.lock().unwrap().clone();
        let path = crate::commands::books::converted_document_path(&local_dir, book_id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        let files = [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"c2\" href=\"two.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/><itemref idref=\"c2\"/></spine></package>"),
            ("OEBPS/one.xhtml", chapter),
            ("OEBPS/two.xhtml", "<html><body><p>At last they reached the old lighthouse on the northern cape.</p></body></html>"),
        ];
        for (name, contents) in files {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    fn switch_converted_books(db: &Db, value: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![super::super::source::INDEX_CONVERTED_BOOKS_KEY, value],
            )
            .unwrap();
    }

    fn chunk_rows(db: &Db, book_id: &str) -> (i64, i64) {
        let conn = db.reader();
        let chunks = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .unwrap();
        let fts = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = ?1",
                params![book_id],
                |row| row.get(0),
            )
            .unwrap();
        (chunks, fts)
    }

    #[test]
    fn queued_progress_shortens_a_live_batch_and_saves_in_order() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        seed_conversion_book(&db, "saving");
        let lock = db.conn.lock().unwrap();
        assert!(!end_batch(&db, 80));
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let sync = crate::sync::writer::SyncWriter::new("test".into());
                for progress in [12, 34] {
                    crate::commands::books::do_update_reading_progress(
                        "saving", progress, None, &db, &sync,
                    )
                    .unwrap();
                }
            });
            let start = std::time::Instant::now();
            while !db.conn.foreground_waiting() {
                assert!(start.elapsed() < std::time::Duration::from_secs(5));
                std::thread::yield_now();
            }
            assert!(end_batch(&db, 80));
            drop(lock);
            db.conn.yield_to_waiters();
        });
        assert!(!end_batch(&db, 80));
        assert_eq!(
            db.reader()
                .query_row("SELECT progress FROM books WHERE id = 'saving'", [], |r| {
                    r.get::<_, f64>(0)
                })
                .unwrap(),
            34.0
        );
    }

    #[test]
    fn interrupted_swap_rebuilds_the_same_ordered_chunks_and_fts() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let id = "interrupted-swap";
        let prose = (0..230)
            .map(|n| {
                format!(
                    "<p>Chapter {n}. {}</p>",
                    "The ship passed the lighthouse. ".repeat(50)
                )
            })
            .collect::<String>();
        seed_conversion_with_chapter(&db, id, &format!("<html><body>{prose}</body></html>"));
        switch_converted_books(&db, "true");
        let rows = || {
            db.reader()
                .prepare(
                    "SELECT c.chunk_index, c.text, f.seg_text FROM book_chunks c
                 JOIN book_chunks_fts f ON f.rowid = c.fts_rowid AND f.chunk_id = c.id
                 WHERE c.book_id = ?1 ORDER BY c.chunk_index",
                )
                .unwrap()
                .query_map([id], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(ensure_index(&db, id).unwrap(), IndexStatus::Ready);
        let expected = rows();
        assert!(expected.len() > WRITE_BATCH);
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TEMP TRIGGER interrupt_swap BEFORE INSERT ON book_chunks
             WHEN NEW.chunk_index = 201 BEGIN SELECT RAISE(ABORT, 'interrupted'); END;",
            )
            .unwrap();
        assert!(force_reindex(&db, id).is_err());
        assert_eq!(index_status(&db, id).unwrap(), IndexStatus::Building);
        assert_eq!(rows(), expected[..WRITE_BATCH]);
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER interrupt_swap")
            .unwrap();
        let queue = BackgroundJobs::new(1);
        let worker = db.clone();
        queue.submit(JobKind::Index, id, Priority::Batch, move || {
            ensure_index(&worker, id).unwrap();
        });
        queue.wait_idle();
        assert_eq!(index_status(&db, id).unwrap(), IndexStatus::Ready);
        assert_eq!(rows(), expected);
        let count = expected.len() as i64;
        assert_eq!(chunk_rows(&db, id), (count, count));
    }

    /// Off, a conversion book is recorded unsupported exactly as it always
    /// was. On, it is built from the converted EPUB under that file's hash —
    /// the hash `ready_source_sha256` then checks against, so the index reads
    /// as current instead of scheduling a rebuild on every question. Off
    /// again, it goes back to unsupported and its chunks go with it.
    #[test]
    fn a_conversion_book_is_indexed_from_its_converted_epub_only_with_the_switch_on() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let converted = seed_conversion_book(&db, "converted");

        assert_eq!(
            ensure_index(&db, "converted").unwrap(),
            IndexStatus::Unsupported
        );
        assert_eq!(chunk_rows(&db, "converted"), (0, 0));
        assert_eq!(ready_source_sha256(&db, "converted").unwrap(), None);

        switch_converted_books(&db, "true");
        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Ready);
        let artifact_hash = source_sha256(&converted).unwrap();
        assert_eq!(
            current_source_sha256(&db, "converted").unwrap().as_deref(),
            Some(artifact_hash.as_str())
        );
        assert_eq!(
            ready_source_sha256(&db, "converted").unwrap().as_deref(),
            Some(artifact_hash.as_str()),
            "a fresh index must not read as stale"
        );
        let (chunks, fts) = chunk_rows(&db, "converted");
        assert!(chunks > 0 && chunks == fts);
        {
            let conn = db.reader();
            let hits = retrieve(&conn, "converted", "lighthouse", 400, None).unwrap();
            assert_eq!(hits.first().map(|hit| hit.section_index), Some(1));
            // Read only up to the first chapter, the second stays out.
            let guarded = retrieve(
                &conn,
                "converted",
                "lighthouse",
                400,
                Some(crate::ai::grounding::retrieve::SpoilerCutoff::Section(0)),
            )
            .unwrap();
            assert!(guarded.iter().all(|hit| hit.section_index == 0));
        }

        // Unchanged file, nothing to do: the second call keeps the build.
        let indexed_at = |db: &Db| -> i64 {
            db.reader()
                .query_row(
                    "SELECT indexed_at FROM book_index_state WHERE book_id = 'converted'",
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        };
        let built = indexed_at(&db);
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert_eq!(ensure_index(&db, "converted").unwrap(), IndexStatus::Ready);
        assert_eq!(indexed_at(&db), built);

        switch_converted_books(&db, "false");
        assert_eq!(
            ready_source_sha256(&db, "converted").unwrap(),
            None,
            "with the switch off the converted build is no longer the current source"
        );
        assert_eq!(
            ensure_index(&db, "converted").unwrap(),
            IndexStatus::Unsupported
        );
        assert_eq!(chunk_rows(&db, "converted"), (0, 0));
        let conn = db.reader();
        assert!(retrieve(&conn, "converted", "lighthouse", 400, None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn migration_095_is_reentrant_preserves_context_line_and_rebuilds_per_book_without_duplicates()
    {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (id, title) in [
                ("book-a", "The Adventures of Sherlock Holmes"),
                ("book-b", "Pride and Prejudice"),
            ] {
                conn.execute(
                    "INSERT INTO books (
                         id, title, author, file_path, source_format, render_format,
                         status, progress, created_at, updated_at
                     ) VALUES (?1, ?2, 'Author', 'books/x.epub', 'epub', 'epub', 'reading', 50, 1, 1)",
                    params![id, title],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO book_chunks (
                     id, book_id, chunk_index, section_index, section_href, section_title,
                     char_start, char_end, text, snippet, token_estimate, created_at, context_line, fts_rowid
                 ) VALUES
                 ('a0', 'book-a', 0, 0, 's0.xhtml', 'VII. THE ADVENTURE OF THE BLUE CARBUNCLE',
                  NULL, NULL, 'He inspected the battered felt hat closely.', 'He inspected', 10, 1,
                  'Sherlock Holmes examining a lost goose', 99),
                 ('a1', 'book-a', 1, 1, 's1.xhtml', 'Chapter 1',
                  NULL, NULL, 'The detective was running across Baker Street.', 'The detective', 10, 1,
                  NULL, 100),
                 ('b0', 'book-b', 0, 0, 'b0.xhtml', '“Engaged by the river.” CHAPTER XLV.',
                  NULL, NULL, 'Elizabeth read the letter in silence.', 'Elizabeth read', 10, 1,
                  'Elizabeth Bennet reading Darcy''s letter', 101)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO fts_rebuild_state (id, fts_version) VALUES (1, 2)
                 ON CONFLICT(id) DO UPDATE SET fts_version = 2",
                [],
            )
            .unwrap();

            // Re-run migration 095 SQL twice to prove full re-entrancy.
            let migration_sql = include_str!("../../../migrations/095_fts_porter_and_title.sql");
            conn.execute_batch(migration_sql).unwrap();
            conn.execute_batch(migration_sql).unwrap();

            // `context_line` is intact, `fts_rowid` is cleared, and watermark is reset.
            let ctx_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NOT NULL",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(ctx_count, 2);
            assert_eq!(stored_fts_version(&conn).unwrap(), None);
        }

        // Foreground query on book-a rebuilds only book-a, not book-b.
        ensure_book_fts_current(&db, "book-a").unwrap();
        assert_eq!(chunk_rows(&db, "book-a"), (2, 2));
        assert_eq!(chunk_rows(&db, "book-b"), (1, 0));

        {
            let conn = db.reader();
            // Porter stemming ("runs" -> "running")
            let stem_hits =
                super::super::retrieve::lexical_ranks_with_limit(&conn, "book-a", "runs", 10, None)
                    .unwrap();
            assert_eq!(stem_hits.first().map(|h| h.0.as_str()), Some("a1"));

            // Context line preserved & indexed
            let ctx_hits = super::super::retrieve::lexical_ranks_with_limit(
                &conn, "book-a", "goose", 10, None,
            )
            .unwrap();
            assert_eq!(ctx_hits.first().map(|h| h.0.as_str()), Some("a0"));

            // Informative section title indexed into seg_title
            let title_hits = super::super::retrieve::lexical_ranks_with_limit(
                &conn,
                "book-a",
                "blue carbuncle",
                10,
                None,
            )
            .unwrap();
            assert_eq!(title_hits.first().map(|h| h.0.as_str()), Some("a0"));
        }

        // Background full-library rebuild finishes book-b without duplicating book-a.
        ensure_fts_current_for_db(&db).unwrap();
        assert_eq!(chunk_rows(&db, "book-a"), (2, 2));
        assert_eq!(chunk_rows(&db, "book-b"), (1, 1));
        assert_eq!(stored_fts_version(&db.reader()).unwrap(), Some(FTS_VERSION));

        {
            let conn = db.reader();
            // Quoted illustration caption title on book-b was filtered out of seg_title.
            let caption_hits = super::super::retrieve::lexical_ranks_with_limit(
                &conn, "book-b", "river", 10, None,
            )
            .unwrap();
            assert!(
                caption_hits.is_empty(),
                "quoted illustration pseudo-title must not enter seg_title: {caption_hits:?}"
            );
            // Possessive query matches preserved context_line ("Darcy's").
            let possessive_hits = super::super::retrieve::lexical_ranks_with_limit(
                &conn,
                "book-b",
                "Darcy’s",
                10,
                None,
            )
            .unwrap();
            assert_eq!(possessive_hits.first().map(|h| h.0.as_str()), Some("b0"));
        }
    }

    #[test]
    fn upgrading_from_v94_four_column_fts_preserves_context_line_and_supports_concurrent_rebuild() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (
                     id, title, author, file_path, source_format, render_format,
                     status, progress, created_at, updated_at
                 ) VALUES ('legacy', 'Sherlock Holmes', 'Doyle', 'books/legacy.epub', 'epub', 'epub',
                           'reading', 50, 1, 1)",
                [],
            )
            .unwrap();
            // Recreate the pre-095 (v94) 4-column unicode61 FTS table and seed
            // existing rows as an older Lantern build would have left them.
            conn.execute_batch(
                "DROP TABLE book_chunks_fts;
                 CREATE VIRTUAL TABLE book_chunks_fts USING fts5(
                   seg_text,
                   seg_context,
                   chunk_id UNINDEXED,
                   book_id UNINDEXED,
                   tokenize = 'unicode61 remove_diacritics 2'
                 );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id)
                 VALUES ('She was running fast.', 'Irene Adler fleeing London', 'legacy-0', 'legacy')",
                [],
            )
            .unwrap();
            let old_rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO book_chunks (
                     id, book_id, chunk_index, section_index, section_href, section_title,
                     char_start, char_end, text, snippet, token_estimate, created_at,
                     context_line, fts_rowid
                 ) VALUES (
                     'legacy-0', 'legacy', 0, 0, 's0.xhtml', 'I. A SCANDAL IN BOHEMIA',
                     NULL, NULL, 'She was running fast.', 'She was running fast.', 10, 1,
                     'Irene Adler fleeing London', ?1
                 )",
                params![old_rowid],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO fts_rebuild_state (id, fts_version) VALUES (1, 1)
                 ON CONFLICT(id) DO UPDATE SET fts_version = 1",
                [],
            )
            .unwrap();

            // Apply migration 095 on top of the v94 state.
            conn.execute_batch(include_str!(
                "../../../migrations/095_fts_porter_and_title.sql"
            ))
            .unwrap();
        }

        // Race on-demand per-book rebuild against background whole-library rebuild.
        let bg_db = db.clone();
        let handle = std::thread::spawn(move || ensure_fts_current_for_db(&bg_db).unwrap());
        ensure_book_fts_current(&db, "legacy").unwrap();
        handle.join().unwrap();

        assert_eq!(chunk_rows(&db, "legacy"), (1, 1));
        let conn = db.reader();
        let preserved_ctx: Option<String> = conn
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'legacy-0'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preserved_ctx.as_deref(), Some("Irene Adler fleeing London"));
        // Verify Porter stemmer, context_line, and seg_title all work after upgrade.
        assert_eq!(
            super::super::retrieve::lexical_ranks_with_limit(&conn, "legacy", "runs", 10, None)
                .unwrap()
                .first()
                .map(|h| h.0.as_str()),
            Some("legacy-0")
        );
        assert_eq!(
            super::super::retrieve::lexical_ranks_with_limit(&conn, "legacy", "Bohemia", 10, None)
                .unwrap()
                .first()
                .map(|h| h.0.as_str()),
            Some("legacy-0")
        );
        assert_eq!(
            super::super::retrieve::lexical_ranks_with_limit(&conn, "legacy", "Adler", 10, None)
                .unwrap()
                .first()
                .map(|h| h.0.as_str()),
            Some("legacy-0")
        );
    }

    #[tokio::test]
    async fn schedule_index_emits_building_and_ready_events_for_synced_book() {
        use tauri::Listener;

        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let book_id = "synced-open-book";
        let epub_rel = "books/synced-open-book.epub";
        let epub_abs = dir.path().join(epub_rel);
        std::fs::create_dir_all(epub_abs.parent().unwrap()).unwrap();
        let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/e2e/pregloss-usher.epub");
        std::fs::copy(&fixture, &epub_abs).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (
                     id, title, author, file_path, format, source_format, render_format,
                     source_file_path, source_sha256, status, progress, created_at, updated_at, language
                 ) VALUES (?1, 'The House of Usher', 'Edgar Allan Poe', ?2, 'epub', 'epub', 'epub',
                           ?2, 'sha-synced', 'reading', 0, 0, 0, 'und')",
                params![book_id, epub_rel],
            )
            .unwrap();
        }
        assert_eq!(index_status(&db, book_id).unwrap(), IndexStatus::Missing);

        let app = tauri::test::mock_app();
        app.manage(db.clone());
        app.manage(BackgroundJobs::new(2));

        let statuses = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured = std::sync::Arc::clone(&statuses);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_tx = std::sync::Arc::new(std::sync::Mutex::new(Some(done_tx)));
        app.listen(format!("ai-index-ready-{book_id}"), move |event| {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                if let Some(status) = value["status"].as_str() {
                    captured.lock().unwrap().push(status.to_string());
                    if status != "building" {
                        if let Some(tx) = done_tx.lock().unwrap().take() {
                            let _ = tx.send(());
                        }
                    }
                }
            }
        });

        // The file says "not determined", so the text's own language is news.
        let languages = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let heard = std::sync::Arc::clone(&languages);
        app.listen("book-language-known", move |event| {
            heard.lock().unwrap().push(event.payload().to_string());
        });

        schedule_index(app.handle().clone(), book_id.to_string(), Priority::Batch);
        tokio::time::timeout(std::time::Duration::from_secs(5), done_rx)
            .await
            .expect("schedule_index must emit terminal status event")
            .unwrap();

        assert_eq!(index_status(&db, book_id).unwrap(), IndexStatus::Ready);
        let seen = statuses.lock().unwrap().clone();
        assert_eq!(seen, vec!["building".to_string(), "ready".to_string()]);
        let languages = languages.lock().unwrap();
        assert_eq!(languages.len(), 1);
        let news: serde_json::Value = serde_json::from_str(&languages[0]).unwrap();
        assert_eq!(news, serde_json::json!({ "id": book_id, "language": "en" }));
    }

    #[test]
    fn replacement_hides_old_quotes_and_mcp_content_even_after_delayed_publication() {
        use crate::ai::grounding::quotes::find_quotes;
        use crate::commands::books::{edition_path, query_book};
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let id = "index-swap";
        let legacy = seed_conversion_book(&db, id);
        switch_converted_books(&db, "true");
        let quotes = || find_quotes(&db, "lighthouse", "another-book", None).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            guard_source_changes(&conn).unwrap();
            conn.execute(
                "UPDATE books SET source_sha256=?1, current_cfi='epubcfi(/6/8!/4/2/1:0)'",
                ["aa".repeat(32)],
            )
            .unwrap();
        }
        let path = edition_path(directory.path(), &query_book(&db, id).unwrap()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::copy(&legacy, &path).unwrap();
        TEST_REPAIR.set(true);
        assert_eq!(ensure_index(&db, id).unwrap(), IndexStatus::Ready);
        assert!(!quotes().is_empty());
        assert_eq!(index_details(&db, id).unwrap().status, IndexStatus::Ready);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET file_path='books/b.mobi', preparation_state='pending'",
                [],
            )
            .unwrap();
        assert!(chunk_rows(&db, id).0 > 0);
        assert!(quotes().is_empty());
        assert_eq!(index_details(&db, id).unwrap().status, IndexStatus::Missing);
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET preparation_state='failed'", [])
            .unwrap();
        assert!(quotes().is_empty());
        assert_eq!(index_status(&db, id).unwrap(), IndexStatus::Missing);
        // Replace during the chunk write, after the index builder claimed A.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE books SET file_path='books/book.mobi', preparation_state='ready';
             CREATE TEMP TRIGGER swap_during_build AFTER INSERT ON book_chunks BEGIN
               UPDATE books SET source_file_path='books/b.mobi', preparation_state='pending';
             END;",
            )
            .unwrap();
        assert_eq!(ensure_index(&db, id).unwrap(), IndexStatus::Missing);
        assert!(quotes().is_empty());
        assert_eq!(index_details(&db, id).unwrap().status, IndexStatus::Missing);
        TEST_REPAIR.set(false);
    }
}
