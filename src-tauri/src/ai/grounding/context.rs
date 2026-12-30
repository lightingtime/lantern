//! Stage ② of contextual retrieval: give every chunk a one-sentence
//! "identity" — where it sits in the book, who or what it's about — so a
//! chunk of pure narrative with no proper nouns can still be found by an
//! embedding search that only has the raw sentence to go on. The sentence
//! never touches `book_chunks.text` — that column stays byte-identical to
//! the book, which is what makes a citation a citation. It is stored beside
//! the text and read by the two searches that benefit: it prefixes what
//! stage ③ sends to the embedding model, and it fills `seg_context` in the
//! full-text index so keyword search can find a passage by who it is about.
//! See docs/impls/contextual-retrieval.md.

use std::time::Instant;

use futures::StreamExt;
use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Runtime};

use super::index::{ready_source_sha256, repair_enabled};
use super::paid;
use super::segment::{segment_for_fts, SegmentMode};
use crate::ai::router::{self, AiRequestPurpose, AiRetryMode};
use crate::commands::ai::ChatMessage;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// Chapters at or under this size go into the prompt whole. Above it, only a
/// fixed opening slice is cached — see `chapter_prefix`.
const CONTEXT_WINDOW_TOKENS: usize = 8_000;
/// The fixed opening slice of an oversized chapter that forms the cached
/// prefix (see `chapter_prefix`).
const CONTEXT_PREFIX_TOKENS: usize = 4_000;
/// Extra chapter text either side of the target chunk, offered only when the
/// chapter didn't fit whole in the prefix (see `local_window`).
const CONTEXT_LOCAL_WINDOW_TOKENS: usize = 2_000;
/// `context_line` is capped to this many characters after cleanup — a
/// locator sentence, not a summary.
pub(crate) const CONTEXT_LINE_MAX_CHARS: usize = 320;
/// The output cap each context-line call asks for: only there to end a
/// runaway answer. A locator is under 60 tokens, but models that think or
/// ramble first need room, and a cut-off answer is paid for and thrown away.
const CONTEXT_LINE_MAX_TOKENS: u32 = 2_000;
/// What a cached answer is keyed on (`paid::input_sha256`) in place of the
/// cap: the cap it was first released with, so raising the real one does not
/// make readers pay again for lines they already have.
const CONTEXT_LINE_KEY_MAX_TOKENS: u32 = 120;
/// How many rounds of requests in a row may fail before the run gives up on
/// the book for now. Rounds, not requests: chunks run side by side over one
/// connection, so a single drop fails every request in flight at once, and
/// that is one hiccup however many it took down (see `FailureStreak`).
/// Only real failures count: the router waits out rate limits and retries
/// overloads itself (`ai::rate_limit`), and stops the batch at once for a
/// spent balance or a refused key (`router::stops_batch`).
/// A chunk that blanks on every attempt (see `CONTEXT_LINE_BLANK_RETRIES`)
/// counts too: after paying for retries that changed nothing it is a failed
/// call in every sense that matters.
const CONTEXT_LINE_FAILURE_BUDGET: usize = 5;
/// Extra attempts offered to a chunk whose cleaned line comes back empty
/// before it is accepted as a persistent blank. A full-corpus run against
/// *Pride and Prejudice* (598 chunks) produced 23 blanks; re-probing all 23
/// with one identical retry recovered 20 of them (`finish_reason: "stop"`,
/// well-formed sentences) — a blank is mostly a stochastic near-miss, not a
/// hard limit. The 3 that stayed blank were all `finish_reason: "length"`
/// chapter-opening chunks with no single scene to anchor a locator on, and
/// no number of retries fixed those, so this stays small rather than
/// growing to chase them.
const CONTEXT_LINE_BLANK_RETRIES: usize = 2;

/// Written as a *locator*, not a summary, and deliberately not as a sentence
/// about the passage. A first draft asked for "one sentence saying where this
/// passage falls", and the model dutifully opened all but one of twelve
/// answers with "This passage falls…" / "The passage occurs…" — thirty
/// characters of text identical across every chunk in the book, which is
/// noise in an embedding and eats the length cap. Naming the pronouns is the
/// whole point of the feature: a chunk that only ever says "she was silent"
/// is unfindable until something attached to it says Elizabeth.
///
/// The language rule is anchored to the book rather than to the passage for
/// the same reason it is spelled out at all: a title page or a one-line
/// passage carries too little text to identify a language from, and the next
/// trial run answered exactly such a passage — in an English book — in
/// Spanish.
const CONTEXT_LINE_SYSTEM_PROMPT: &str = "You are given one section of a book and a single passage from within it. Write a short locator for that passage: where it sits in the book, and which people, places, and events it concerns. Name them explicitly — especially anyone the passage itself refers to only as \"he\", \"she\", or \"it\".

Rules:
- Write a bare phrase, not a sentence about the passage. Never begin with \"This passage\", \"The passage\", \"This section\", or the equivalent in another language.
- Write in the language of the book, which the book title in the heading above is written in.
- Keep it under 30 words.
- Do not quote or restate the passage's wording, and do not add a label or quotation marks — output the locator and nothing else.";

/// One `book_chunks` row, carrying just what stage ② needs: enough to decide
/// whether it's pending, and enough (together with its section-mates) to
/// rebuild the chapter text around it.
struct ChunkRow {
    id: String,
    section_index: i64,
    section_title: Option<String>,
    chunk_index: i64,
    text: String,
    token_estimate: usize,
    context_line: Option<String>,
}

/// This job's id in the automatic-analysis registry, and — by the registry's
/// own requirement — the string its calls are tagged with in
/// `ai_usage_records.feature`. One constant rather than two literals, because
/// the failure mode when they drift is silent: the console keeps rendering the
/// row and reports it as having spent nothing, forever.
pub const JOB_ID: &str = "grounding_context";

/// Whether the reader has this feature switched on.
///
/// The answer lives in the automatic-analysis registry, which is the single
/// owner of "may this spend quota on its own". The embedding settings page
/// offers the same switch — that is where someone setting up retrieval looks
/// for it — but it writes the registry's key, so the two doors cannot
/// disagree. See migration 053.
///
/// Missing key defaults to on (`JOBS`' `default_enabled`): per the design's
/// first principle, a wrong identity sentence can only make ranking worse,
/// never fabricate what a citation shows, so there is no downside-on-launch
/// risk that would call for defaulting off.
fn context_lines_enabled(db: &Db) -> bool {
    crate::commands::auto_analysis::is_enabled(&db.reader(), JOB_ID)
}

/// All of a book's chunks, ordered the same way the pending query in the
/// design doc is: by `chunk_index`. Chunks never cross a section boundary
/// (see `grounding/chunk.rs`), and `chunk_index` is assigned in book order,
/// so this ordering also happens to group every section's chunks together —
/// the property stage ② relies on to keep the cached prefix stable across a
/// run of consecutive calls.
fn load_chunk_rows(db: &Db, book_id: &str) -> AppResult<(String, Vec<ChunkRow>)> {
    let hash = if repair_enabled() {
        ready_source_sha256(db, book_id)?
    } else {
        None
    };
    let conn = db.reader();
    let book_title: String = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "Untitled".to_string());
    let mut statement = conn.prepare(
        "SELECT id, section_index, section_title, chunk_index, text, token_estimate, context_line
         FROM book_chunks WHERE book_id = ?1
           AND (NOT ?2 OR EXISTS (SELECT 1 FROM book_index_state
                WHERE book_id = ?1 AND status = 'ready' AND source_sha256 = ?3))
         ORDER BY chunk_index",
    )?;
    let rows = statement
        .query_map(params![book_id, repair_enabled(), hash], |row| {
            Ok(ChunkRow {
                id: row.get("id")?,
                section_index: row.get("section_index")?,
                section_title: row.get("section_title")?,
                chunk_index: row.get("chunk_index")?,
                text: row.get("text")?,
                token_estimate: row.get::<_, i64>("token_estimate")? as usize,
                context_line: row.get("context_line")?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((book_title, rows))
}

/// Pending chunks, in the order they should be processed. `context_line IS
/// NULL` (not `= ''`) is deliberate: an empty string is the "tried, got
/// nothing" sentinel stage ② itself writes, and re-picking it up on every
/// run would retry a chunk the model has already failed on forever.
fn pending_rows(rows: &[ChunkRow]) -> Vec<&ChunkRow> {
    rows.iter()
        .filter(|row| row.context_line.is_none())
        .collect()
}

fn section_header(book_title: &str, section_title: Option<&str>) -> String {
    let title = section_title
        .map(str::trim)
        .filter(|title| !title.is_empty());
    match title {
        Some(title) => format!("{book_title} · Section — {title}"),
        None => format!("{book_title} · Section"),
    }
}

/// The chapter text that goes in the cached prefix. A chapter within budget
/// goes in whole; a longer one is cut to its first `CONTEXT_PREFIX_TOKENS` —
/// a slice that depends only on the chapter, never on which chunk is being
/// described. That's what keeps the prefix byte-identical across every call
/// for the chapter, which is the property the provider's prompt cache keys
/// on. (Anything the target chunk needs beyond this fixed opening comes from
/// `local_window` instead, in the per-call part of the prompt.)
fn chapter_prefix(section_rows: &[&ChunkRow]) -> String {
    let total_tokens: usize = section_rows.iter().map(|row| row.token_estimate).sum();
    if total_tokens <= CONTEXT_WINDOW_TOKENS {
        return section_rows
            .iter()
            .map(|row| row.text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
    }
    let mut used = 0usize;
    let mut parts = Vec::new();
    for row in section_rows {
        if used > 0 && used + row.token_estimate > CONTEXT_PREFIX_TOKENS {
            break;
        }
        used += row.token_estimate;
        parts.push(row.text.as_str());
    }
    parts.join("\n\n")
}

/// Chapter text around the target chunk, used only when the chapter was too
/// long to send whole (see `chapter_prefix`) and so the fixed opening slice
/// may sit far from the passage being described. Lives in the per-chunk part
/// of the prompt, not the prefix — it moves with the target chunk, so
/// folding it into the prefix would defeat the caching `chapter_prefix` is
/// built to preserve.
fn local_window(section_rows: &[&ChunkRow], target_chunk_index: i64) -> String {
    let Some(target_pos) = section_rows
        .iter()
        .position(|row| row.chunk_index == target_chunk_index)
    else {
        return String::new();
    };
    let mut before = Vec::new();
    let mut used = 0usize;
    for row in section_rows[..target_pos].iter().rev() {
        if used + row.token_estimate > CONTEXT_LOCAL_WINDOW_TOKENS {
            break;
        }
        used += row.token_estimate;
        before.push(row.text.as_str());
    }
    before.reverse();
    let mut after = Vec::new();
    used = 0;
    for row in &section_rows[target_pos + 1..] {
        if used + row.token_estimate > CONTEXT_LOCAL_WINDOW_TOKENS {
            break;
        }
        used += row.token_estimate;
        after.push(row.text.as_str());
    }
    before
        .into_iter()
        .chain(after)
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn user_messages(header: &str, prefix: &str, window: &str, passage: &str) -> Vec<ChatMessage> {
    let part1 = format!("{header}\n\n{prefix}");
    let part2 = if window.is_empty() {
        format!("Passage to describe:\n{passage}")
    } else {
        format!("Nearby chapter text:\n{window}\n\nPassage to describe:\n{passage}")
    };
    vec![
        ChatMessage {
            role: "user".to_string(),
            content: part1,
        },
        ChatMessage {
            role: "user".to_string(),
            content: part2,
        },
    ]
}

/// The whole request for one chunk, assembled in one place.
///
/// Extracted from the run loop so a measurement can drive these calls
/// without rebuilding the prompt beside it. Two copies of this
/// assembly would mean the A/B measured a feature slightly different from the
/// shipped one, and the difference would be invisible in the report.
///
/// `prefix` is passed in rather than computed here because the loop caches it
/// per section: it depends only on the section, and rebuilding it per chunk
/// would re-join the same chapter text once for every chunk in it — and, worse,
/// risk sending bytes that differ run to run, which is what the provider's
/// prompt cache keys on.
fn context_line_messages(
    header: &str,
    prefix: &str,
    section_rows: &[&ChunkRow],
    row: &ChunkRow,
) -> Vec<ChatMessage> {
    let section_tokens = section_rows
        .iter()
        .map(|chunk| chunk.token_estimate)
        .sum::<usize>();
    let window = if section_tokens > CONTEXT_WINDOW_TOKENS {
        local_window(section_rows, row.chunk_index)
    } else {
        String::new()
    };
    let mut messages = vec![ChatMessage {
        role: "system".to_string(),
        content: CONTEXT_LINE_SYSTEM_PROMPT.to_string(),
    }];
    messages.extend(user_messages(header, prefix, &window, &row.text));
    messages
}

/// Turn a raw completion into a stored `context_line`: strip the quoting and
/// restating lead-ins a model adds despite being asked not to, then cap the
/// length. An empty result collapses to `""`, never back to a value that
/// looks unset — see `pending_rows` for why that distinction matters.
fn clean_context_line(raw: &str) -> String {
    let mut value = raw.trim();
    const QUOTE_PAIRS: &[(&str, &str)] = &[
        ("\"", "\""),
        ("'", "'"),
        ("\u{201c}", "\u{201d}"),
        ("\u{300c}", "\u{300d}"),
        ("\u{300e}", "\u{300f}"),
    ];
    for (open, close) in QUOTE_PAIRS {
        // `>=`, not `>`: an empty quoted string ("\"\"") is a legitimate
        // empty result and should strip down to "". The one case to guard
        // is a single lone delimiter matching itself as both start and end
        // (open == close and nothing else in the string) — that's one
        // stray character, not a pair, and stripping it would eat content
        // that was never quoted.
        let is_lone_delimiter = open == close && value.len() == open.len();
        if value.starts_with(open)
            && value.ends_with(close)
            && value.len() >= open.len() + close.len()
            && !is_lone_delimiter
        {
            value = value[open.len()..value.len() - close.len()].trim();
        }
    }
    // English comparison is done on an ASCII-only lowercase copy so the byte
    // offset used to slice `value` afterwards stays valid — ASCII-only
    // lowercasing never changes a string's length or its char boundaries,
    // unlike a full Unicode lowercase.
    // The prompt forbids these openings; this is the net under it, because a
    // model that obeys eleven times out of twelve still leaves the twelfth
    // chunk carrying a frame that says nothing about the chunk.
    const LEAD_INS: &[&str] = &[
        "this passage is about ",
        "this passage describes ",
        "this passage falls ",
        "this passage occurs ",
        "this passage comes ",
        "this section is about ",
        "this section describes ",
        "the passage falls ",
        "the passage occurs ",
        "the passage is ",
        "in this passage, ",
        "in this passage ",
        "这段讲的是",
        "这段描述的是",
        "这段说的是",
        "这段出现在",
        "这一段讲的是",
        "这一段出现在",
    ];
    let lower = value.to_ascii_lowercase();
    for lead_in in LEAD_INS {
        if lower.starts_with(lead_in) {
            value = value[lead_in.len()..].trim_start();
            break;
        }
    }
    let value = value.trim_start_matches([':', '：', ',', '，']).trim();
    truncate_to_cap(value)
}

/// Cut to the character cap without leaving half a word behind.
///
/// A plain `take(CAP)` ended two of twelve trial lines in "…Elizabeth's
/// faile" and "…destined for her daughte" — fragments that are not words in
/// any language, and so embed as nothing in particular. Latin script backs
/// off to the last space; CJK has none, so it falls back to punctuation, and
/// failing that to the hard cut, which there costs one whole character rather
/// than the tail of a word.
fn truncate_to_cap(value: &str) -> String {
    if value.chars().count() <= CONTEXT_LINE_MAX_CHARS {
        return value.to_string();
    }
    let cut: String = value.chars().take(CONTEXT_LINE_MAX_CHARS).collect();
    let boundary = cut
        .rfind(char::is_whitespace)
        .or_else(|| cut.rfind(['，', '。', '、', '；', '：', ',', ';']));
    let kept = match boundary {
        // Honour a boundary only if it keeps most of the budget: one
        // enormous final token should shorten the line, not erase it.
        Some(index) if index >= cut.len() / 2 => &cut[..index],
        _ => cut.as_str(),
    };
    kept.trim_end()
        .trim_end_matches([',', ';', '，', '、', '：', ':'])
        .to_string()
}

/// One chunk's line, as `write_context_lines` writes a batch of them.
struct ContextLineWrite<'a> {
    chunk_id: &'a str,
    line: &'a str,
    model: &'a str,
    /// The cached answer this line is (see `paid`); `None` for a line no
    /// answer was kept for — the `''` sentinel.
    input_sha256: Option<&'a str>,
}

fn write_context_line(
    db: &Db,
    chunk_id: &str,
    context_line: &str,
    model: &str,
    input_sha256: Option<&str>,
) -> AppResult<()> {
    write_context_lines(
        db,
        &[ContextLineWrite {
            chunk_id,
            line: context_line,
            model,
            input_sha256,
        }],
    )
}

fn write_context_lines(db: &Db, lines: &[ContextLineWrite<'_>]) -> AppResult<()> {
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let transaction = conn.transaction()?;
    let now = crate::time::now_ms();
    for line in lines {
        transaction.execute(
            "UPDATE book_chunks SET context_line = ?1, context_model = ?2, context_at = ?3,
                 context_input_sha256 = ?4
             WHERE id = ?5",
            params![line.line, line.model, now, line.input_sha256, line.chunk_id],
        )?;
        write_fts_context(&transaction, line.chunk_id, line.line)?;
    }
    transaction.commit()?;
    Ok(())
}

struct ContextLineTask {
    section_index: i64,
    chunk_id: String,
    messages: Vec<ChatMessage>,
    key: Option<paid::Key>,
}

/// Lines already paid for, written back without asking again: every pending
/// chunk whose exact request has an answer on file. Returns how many.
fn reuse_paid_context_lines(
    db: &Db,
    book_id: &str,
    tasks: &mut Vec<ContextLineTask>,
) -> AppResult<usize> {
    let mut found = Vec::new();
    {
        let conn = db.reader();
        tasks.retain(|task| {
            let Some(key) = &task.key else {
                return true;
            };
            match paid::lookup(&conn, book_id, key) {
                Ok(Some(line)) => {
                    found.push((task.chunk_id.clone(), line, key.clone()));
                    false
                }
                _ => true,
            }
        });
    }
    for batch in found.chunks(REUSE_BATCH) {
        let writes = batch
            .iter()
            .map(|(chunk_id, line, key)| ContextLineWrite {
                chunk_id,
                line,
                model: &key.model,
                input_sha256: Some(&key.input_sha256),
            })
            .collect::<Vec<_>>();
        write_context_lines(db, &writes)?;
    }
    Ok(found.len())
}

/// Lines written back per write transaction when they come from the cache —
/// the index rebuild's batch size, for the same reason (`index::WRITE_BATCH`).
const REUSE_BATCH: usize = 200;

/// Once every chunk has its line, drop the cached answers none of them came
/// from: the passage, its chapter or the prompt has moved on since.
fn prune_unreferenced_context_lines(db: &Db, book_id: &str) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let pending: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM book_chunks WHERE book_id = ?1 AND context_line IS NULL)",
        params![book_id],
        |row| row.get(0),
    )?;
    if pending {
        return Ok(());
    }
    let keep = conn
        .prepare(
            "SELECT context_input_sha256 FROM book_chunks
             WHERE book_id = ?1 AND context_input_sha256 IS NOT NULL",
        )?
        .query_map(params![book_id], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    paid::keep_only(&conn, book_id, paid::Kind::ContextLine, &keep)?;
    Ok(())
}

/// Mirror one chunk's context line into the search index.
///
/// Addressed by `fts_rowid` rather than by `chunk_id`, because `chunk_id` is
/// UNINDEXED in FTS5 — matching on it would scan the whole index, once per
/// chunk of the book. A chunk with no rowid yet predates migration 051 and
/// is skipped; `ensure_fts_current` picks it up on the next retrieval.
fn write_fts_context(conn: &Connection, chunk_id: &str, context_line: &str) -> AppResult<()> {
    conn.execute(
        "UPDATE book_chunks_fts SET seg_context = ?1
         WHERE rowid = (SELECT fts_rowid FROM book_chunks WHERE id = ?2 AND fts_rowid IS NOT NULL)",
        params![segment_for_fts(context_line, SegmentMode::Index), chunk_id],
    )?;
    Ok(())
}

/// The book a run is currently working through, if any.
///
/// Progress lives in `book_chunks` itself — `context_line IS NULL` is "not
/// yet", `''` is "tried and got nothing" — so the only thing not derivable
/// from the database is whether anyone is still working. That is what this
/// holds, and nothing else: one book at a time, because the run is a
/// sequential loop and a second one on the same book would duplicate every
/// call.
static RUNNING_BOOK: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// Claims `RUNNING_BOOK` for the lifetime of a run and releases it on drop,
/// so an early return, an error, or a panic can't leave the settings row
/// showing a run that has already stopped.
struct RunGuard;

impl RunGuard {
    /// `None` when another run already holds the slot — the caller should
    /// simply do nothing rather than queue behind it.
    fn claim(book_id: &str) -> Option<Self> {
        let mut running = RUNNING_BOOK.lock().ok()?;
        if running.is_some() {
            return None;
        }
        *running = Some(book_id.to_string());
        Some(Self)
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if let Ok(mut running) = RUNNING_BOOK.lock() {
            *running = None;
        }
    }
}

/// The book identity sentences are being written for right now, if any.
pub(crate) fn running_book() -> Option<String> {
    RUNNING_BOOK.lock().ok().and_then(|book| book.clone())
}

/// Holds the run slot, as another book's run would, until it is dropped.
#[cfg(test)]
pub(crate) fn hold_run_for_test() -> impl Drop {
    RunGuard::claim("another book").expect("the slot is free")
}

/// Serializes tests that exercise `ensure_context_lines` across modules
/// (`context`, `paid`, `shelf_auto_status`), because `RUNNING_BOOK` is a
/// single process-wide slot that backs off when already held.
#[cfg(test)]
pub(crate) async fn lock_context_run_for_test() -> tokio::sync::MutexGuard<'static, ()> {
    static TEST_SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    TEST_SERIAL.lock().await
}

/// What the settings row renders. `failed` counts the `''` sentinel: chunks
/// the model was asked about and returned nothing usable for. They stay
/// searchable, so this is a degraded state, never an error.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ContextLineProgress {
    pub book_id: String,
    pub book_title: String,
    pub done: i64,
    pub total: i64,
    pub failed: i64,
    pub running: bool,
}

fn progress_for(db: &Db, book_id: &str, running: bool) -> AppResult<Option<ContextLineProgress>> {
    if repair_enabled() && ready_source_sha256(db, book_id)?.is_none() {
        return Ok(None);
    }
    let conn = db.reader();
    let (total, done, failed): (i64, i64, i64) = conn.query_row(
        "SELECT COUNT(*),
                COUNT(CASE WHEN context_line IS NOT NULL AND context_line != '' THEN 1 END),
                COUNT(CASE WHEN context_line = '' THEN 1 END)
         FROM book_chunks WHERE book_id = ?1",
        params![book_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    if total == 0 {
        return Ok(None);
    }
    let book_title: String = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .unwrap_or_else(|_| "Untitled".to_string());
    Ok(Some(ContextLineProgress {
        book_id: book_id.to_string(),
        book_title,
        done,
        total,
        failed,
        running,
    }))
}

/// What the settings row should show right now, or `None` for "show the
/// plain row". A live run wins; otherwise the most recently annotated book
/// that ended with gaps is offered, because that is the only state with an
/// action attached to it (Resume).
pub fn current_progress(db: &Db) -> AppResult<Option<ContextLineProgress>> {
    if let Some(book_id) = running_book() {
        return progress_for(db, &book_id, true);
    }
    let stalled: Option<String> = {
        let conn = db.reader();
        conn.query_row(
            "SELECT book_id FROM book_chunks
             WHERE context_line = '' AND (NOT ?1 OR EXISTS (
                 SELECT 1 FROM book_index_state i WHERE i.book_id = book_chunks.book_id AND i.status = 'ready'))
             GROUP BY book_id
             ORDER BY MAX(context_at) DESC
             LIMIT 1",
            [repair_enabled()],
            |row| row.get(0),
        )
        .optional()?
    };
    match stalled {
        Some(book_id) => progress_for(db, &book_id, false),
        None => Ok(None),
    }
}

/// Clears the `''` sentinel for a book so its gaps become pending again.
/// Only ever called from the reader's own Resume button — the sentinel
/// exists precisely so an automatic run never retries these.
pub fn clear_failed_context_lines(db: &Db, book_id: &str) -> AppResult<bool> {
    let hash = if repair_enabled() {
        ready_source_sha256(db, book_id)?
    } else {
        None
    };
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let changed = conn.execute(
        "UPDATE book_chunks SET context_line = NULL WHERE book_id = ?1 AND context_line = ''
           AND (NOT ?2 OR EXISTS (SELECT 1 FROM book_index_state
                WHERE book_id = ?1 AND status = 'ready' AND source_sha256 = ?3))",
        params![book_id, repair_enabled(), hash],
    )?;
    Ok(!repair_enabled() || changed > 0)
}

// Rebuilds assign fresh chunk IDs. Check membership again at each send,
// including retries of a prompt assembled before replacement.
fn current_chunk(db: &Db, chunk_id: &str) -> AppResult<bool> {
    let row = db
        .reader()
        .query_row(
            "SELECT c.book_id, i.source_sha256 FROM book_chunks c
         JOIN book_index_state i ON i.book_id = c.book_id
         WHERE c.id = ?1 AND i.status = 'ready' AND i.source_sha256 IS NOT NULL",
            [chunk_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    let Some((book, hash)) = row else {
        return Ok(false);
    };
    Ok(ready_source_sha256(db, &book)?.as_ref() == Some(&hash))
}

/// What asking the model for one chunk's line came back with, after any
/// blank-retry attempts inside `resolve_context_line`.
enum ContextLineOutcome {
    /// A line to store. `cleaned` is `""` when every attempt, including the
    /// retries, cleaned down to nothing. That's still written, as the `''`
    /// sentinel `pending_rows` already knows not to retry on a future run.
    Written { cleaned: String, model: String },
    /// The call failed. The chunk is left untouched for the next run.
    Failed(AppError),
    /// Never asked: the switch went off, or the chunk was replaced.
    NotAsked,
}

/// Rounds of failures with no answer in between. A failure opens a new round
/// only when its request was sent after the previous round's first failure.
#[derive(Default)]
struct FailureStreak {
    rounds: usize,
    since: Option<Instant>,
}

impl FailureStreak {
    fn answered(&mut self) {
        *self = Self::default();
    }

    /// Count a failed request sent at `sent`; whether the run should give up.
    fn failed(&mut self, sent: Instant, now: Instant) -> bool {
        if self.since.is_none_or(|since| sent > since) {
            self.rounds += 1;
            self.since = Some(now);
        }
        self.rounds >= CONTEXT_LINE_FAILURE_BUDGET
    }
}

fn is_blank_or_truncated_error(error: &AppError) -> bool {
    let message = error.to_string();
    message.contains("AI_EMPTY_RESPONSE")
        || message.contains("AI_RESPONSE_INCOMPLETE")
        || router::route_failure_kind(error) == Some("protocol")
}

/// Ask the model for one chunk's line, retrying up to
/// `CONTEXT_LINE_BLANK_RETRIES` times when the cleaned result is blank (or the
/// provider truncated/emptied the reply). `Err` means the rest of the book
/// would fail the same way (`router::stops_batch`).
async fn resolve_context_line<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    chunk_id: &str,
    pinned_profile_id: Option<&str>,
) -> AppResult<ContextLineOutcome> {
    let mut blank_attempts = 0usize;
    loop {
        // Gone with its book, or with the index it was part of.
        let there = if repair_enabled() {
            current_chunk(db, chunk_id)?
        } else {
            let conn = db.reader();
            let mut statement = conn.prepare_cached("SELECT 1 FROM book_chunks WHERE id = ?1")?;
            statement.exists([chunk_id])?
        };
        if !there {
            return Ok(ContextLineOutcome::NotAsked);
        }
        let completion = router::complete_with_failover_cached(
            app,
            db,
            secrets,
            messages,
            Some(CONTEXT_LINE_MAX_TOKENS),
            AiRequestPurpose::BackgroundUtility,
            AiRetryMode::Automatic,
            None,
            None,
            "auto",
            JOB_ID,
            // Same system prompt for every chunk in the book; cache it after
            // the first call so the remainder of the run reads from cache.
            true,
            pinned_profile_id,
        )
        .await;
        let completion = match completion {
            Ok(completion) => completion,
            Err(error) => {
                if is_blank_or_truncated_error(&error)
                    && blank_attempts < CONTEXT_LINE_BLANK_RETRIES
                {
                    blank_attempts += 1;
                    log::warn!(
                        "context line for chunk {chunk_id} failed with empty/truncated output ({error}), retrying ({blank_attempts}/{CONTEXT_LINE_BLANK_RETRIES})"
                    );
                    continue;
                }
                // No balance, a refused key, a service that stays busy: every
                // other chunk would get the same answer. What is written stays.
                if router::stops_batch(&error) {
                    return Err(error);
                }
                log::warn!("context line for chunk {chunk_id} failed: {error}");
                return Ok(ContextLineOutcome::Failed(error));
            }
        };
        let cleaned = clean_context_line(&completion.text);
        if !cleaned.is_empty() {
            return Ok(ContextLineOutcome::Written {
                cleaned,
                model: completion.model,
            });
        }
        if blank_attempts >= CONTEXT_LINE_BLANK_RETRIES {
            log::warn!(
                "context line for chunk {chunk_id} still blank after {} attempts",
                blank_attempts + 1
            );
            return Ok(ContextLineOutcome::Written {
                cleaned,
                model: completion.model,
            });
        }
        blank_attempts += 1;
        log::warn!(
            "context line for chunk {chunk_id} came back blank, retrying ({blank_attempts}/{CONTEXT_LINE_BLANK_RETRIES})"
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_task_outcome(
    db: &Db,
    book_id: &str,
    chunk_id: &str,
    key: Option<paid::Key>,
    outcome: ContextLineOutcome,
    sent: Instant,
    total: usize,
    done: &mut usize,
    streak: &mut FailureStreak,
    left: &mut Option<AppError>,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<()> {
    match outcome {
        ContextLineOutcome::Written { cleaned, model } => {
            // Only a real line is kept: a blank is the "tried, got nothing"
            // sentinel, and caching it would turn a retry the reader asks for
            // into a replay of the same nothing.
            let key = key.filter(|_| !cleaned.is_empty());
            write_context_line(
                db,
                chunk_id,
                &cleaned,
                &model,
                key.as_ref().map(|key| key.input_sha256.as_str()),
            )?;
            if let Some(key) = &key {
                let conn = db
                    .conn
                    .lock()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                paid::store_for_book(&conn, book_id, key, &cleaned)?;
            }
            *done += 1;
            if let Some(progress) = progress {
                progress(*done, total);
            }
            if !cleaned.is_empty() {
                streak.answered();
            } else if streak.failed(sent, Instant::now()) {
                return Err(AppError::Ai("AI_EMPTY_RESPONSE".to_string()));
            }
        }
        ContextLineOutcome::NotAsked => {}
        // Not a failure of the service: the answers still on their way count.
        ContextLineOutcome::Failed(error) if crate::ai::pause::is_paused() => {
            left.get_or_insert(error);
        }
        ContextLineOutcome::Failed(error) => {
            // A refusal of this one passage says nothing about the others.
            let about_this_passage = matches!(
                router::route_failure_kind(&error),
                Some("policy" | "context_too_long")
            );
            if !about_this_passage && streak.failed(sent, Instant::now()) {
                log::warn!(
                    "context lines for {book_id} stopped at {done}/{total} after {CONTEXT_LINE_FAILURE_BUDGET} failed rounds"
                );
                return Err(error);
            }
            // Of several, the one worth another try is the one to report.
            if !about_this_passage || left.is_none() {
                *left = Some(error);
            }
        }
    }
    Ok(())
}

/// Group pending chunks by `section_index` and warm each section's prompt cache
/// with its first uncached chunk serially before running the rest of the same
/// section concurrently at `concurrency`.
#[allow(clippy::too_many_arguments)]
async fn run_context_line_tasks<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    target_profile_id: &str,
    concurrency: usize,
    tasks: Vec<ContextLineTask>,
    total: usize,
    done: &mut usize,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<Option<AppError>> {
    // A few hundred network calls will hit a hiccup. Losing the whole book to
    // one of them is the wrong trade: each line is written the moment it comes
    // back, and `pending_rows` skips what is already written, so a skipped
    // chunk costs nothing but a retry on the next pass. What must still fail
    // fast is the other shape — a revoked key, a provider that is down — where
    // every call will fail and retrying is just burning the reader's battery.
    let mut streak = FailureStreak::default();
    let mut left = None;
    let mut by_section: std::collections::BTreeMap<i64, Vec<ContextLineTask>> =
        std::collections::BTreeMap::new();
    for task in tasks {
        by_section.entry(task.section_index).or_default().push(task);
    }

    for (_, section_tasks) in by_section {
        if !context_lines_enabled(db) {
            return Ok(None);
        }
        if left.is_some() && crate::ai::pause::is_paused() {
            return Ok(left);
        }
        let mut iter = section_tasks.into_iter();
        let Some(first) = iter.next() else {
            continue;
        };

        // 1) Warm the provider's prompt cache with the first uncached chunk of
        // this section and persist it before fanning out the rest.
        let sent = Instant::now();
        let outcome = resolve_context_line(
            app,
            db,
            secrets,
            &first.messages,
            &first.chunk_id,
            Some(target_profile_id),
        )
        .await;
        if !context_lines_enabled(db) {
            return Ok(None);
        }
        apply_task_outcome(
            db,
            book_id,
            &first.chunk_id,
            first.key,
            outcome?,
            sent,
            total,
            done,
            &mut streak,
            &mut left,
            progress,
        )?;

        // 2) Run the remaining chunks of this section concurrently.
        let rest: Vec<ContextLineTask> = iter.collect();
        if rest.is_empty() {
            continue;
        }
        let mut requests = futures::stream::iter(rest.into_iter().map(|task| async move {
            let sent = Instant::now();
            if !context_lines_enabled(db) {
                return (task.chunk_id, task.key, Ok(ContextLineOutcome::NotAsked), sent);
            }
            let outcome = resolve_context_line(
                app,
                db,
                secrets,
                &task.messages,
                &task.chunk_id,
                Some(target_profile_id),
            )
            .await;
            (task.chunk_id, task.key, outcome, sent)
        }))
        .buffer_unordered(concurrency.max(1));

        while let Some((chunk_id, key, outcome, sent)) = requests.next().await {
            if !context_lines_enabled(db) {
                return Ok(None);
            }
            apply_task_outcome(
                db,
                book_id,
                &chunk_id,
                key,
                outcome?,
                sent,
                total,
                done,
                &mut streak,
                &mut left,
                progress,
            )?;
        }
    }
    Ok(left)
}

/// Write an identity sentence for every chunk in `book_id` that doesn't have
/// one yet. Resumable: each chunk is written as soon as its own call
/// succeeds.
///
/// A failed call leaves its chunk as `context_line IS NULL` for the next run
/// and the pass carries on; `CONTEXT_LINE_FAILURE_BUDGET` failed rounds in a
/// row end it with the last failure, and so does a failure every other chunk
/// would meet (`router::stops_batch`). `Ok(Some(error))` is a pass that went
/// through the whole book and left some chunks unwritten, `error` being the
/// last reason. A blank answer is retried at once, up to
/// `CONTEXT_LINE_BLANK_RETRIES` times, then written as the `''` sentinel
/// (tried, nothing usable, never retried by itself).
///
/// `progress` is called with `(done, total)` counted over the *whole book*
/// rather than over this run's pending set, so a resumed run opens at
/// "480 / 642" instead of restarting from zero. `done` here means "chunks
/// that no longer need asking about", which includes the ones the model
/// returned nothing usable for — those are stored as the `''` sentinel and
/// deliberately never retried, so a counter that excluded them would stall
/// short of its total forever and read as a hang. (`current_progress`, which
/// feeds the settings row, splits those out into its own `failed` count
/// instead; that row has the space to explain them and this one number does
/// not.) A chunk skipped by a failed call is not counted: it stays pending
/// and the next run picks it up.
pub async fn ensure_context_lines<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<Option<AppError>> {
    write_missing_lines(app, db, secrets, book_id, None, progress).await
}

/// `ensure_context_lines` for one section of the book.
pub async fn ensure_section_context_lines<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    section: i64,
) -> AppResult<Option<AppError>> {
    write_missing_lines(app, db, secrets, book_id, Some(section), None).await
}

async fn write_missing_lines<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    only: Option<i64>,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<Option<AppError>> {
    if !context_lines_enabled(db) {
        return Ok(None);
    }
    // Held for the whole run. A second caller for this book backs off
    // entirely rather than starting the same requests again.
    let Some(_guard) = RunGuard::claim(book_id) else {
        return Ok(None);
    };
    let (book_title, mut rows) = load_chunk_rows(db, book_id)?;
    if let Some(section) = only {
        rows.retain(|row| row.section_index == section);
    }
    if repair_enabled() && rows.is_empty() {
        return Ok(None);
    }
    let mut sections: std::collections::BTreeMap<i64, Vec<&ChunkRow>> =
        std::collections::BTreeMap::new();
    for row in &rows {
        sections.entry(row.section_index).or_default().push(row);
    }
    let prefixes: std::collections::BTreeMap<i64, String> = sections
        .iter()
        .map(|(index, section_rows)| (*index, chapter_prefix(section_rows)))
        .collect();
    let pending = pending_rows(&rows);
    let total = rows.len();
    let mut done = total - pending.len();
    if let Some(progress) = progress.filter(|_| !pending.is_empty()) {
        progress(done, total);
    }
    let target_profile = router::resolve_context_line_profile(db);
    let target_profile_id = target_profile
        .as_ref()
        .ok()
        .map(|profile| profile.id.as_str());
    let keyer = paid::keyer(db, paid::Kind::ContextLine, target_profile_id);
    let mut tasks: Vec<ContextLineTask> = pending
        .into_iter()
        .map(|row| {
            let section_rows = sections.get(&row.section_index).expect("row's own section");
            let header = section_header(&book_title, row.section_title.as_deref());
            let messages = context_line_messages(
                &header,
                prefixes.get(&row.section_index).expect("row's own section"),
                section_rows,
                row,
            );
            let key = keyer
                .as_ref()
                .map(|keyer| keyer.key(&messages, Some(CONTEXT_LINE_KEY_MAX_TOKENS)));
            ContextLineTask {
                section_index: row.section_index,
                chunk_id: row.id.clone(),
                messages,
                key,
            }
        })
        .collect();
    let reused = reuse_paid_context_lines(db, book_id, &mut tasks)?;
    if reused > 0 {
        done += reused;
        log::info!(
            "context lines for {book_id}: {reused} reused, {} to ask",
            tasks.len()
        );
        if let Some(progress) = progress {
            progress(done, total);
        }
    }
    if tasks.is_empty() {
        prune_unreferenced_context_lines(db, book_id)?;
        return Ok(None);
    }
    let target_profile = target_profile?;
    let concurrency = router::index_context_concurrency(db);
    let left = run_context_line_tasks(
        app,
        db,
        secrets,
        book_id,
        &target_profile.id,
        concurrency,
        tasks,
        total,
        &mut done,
        progress,
    )
    .await?;
    prune_unreferenced_context_lines(db, book_id)?;
    Ok(left)
}

/// A real run against a real book and a real provider, kept out of the normal
/// suite because it needs both.
///
/// Everything else in this file tests a pure function. Nothing tests the one
/// thing that can only be answered by asking a model: whether the sentences
/// that come back are locators ("Elizabeth, at Longbourn, reading Jane's
/// letter about Lydia") or restatements of the passage that add no
/// discriminative power at all ("this passage describes a conversation").
/// The second kind is invisible in the UI — progress still reaches 100% —
/// which is exactly why it needs a test that prints what was written.
///
/// Run it with a book, a configured provider, and:
///
/// ```text
/// cargo test --manifest-path src-tauri/Cargo.toml \
///   live_context_lines_against_a_real_book -- --ignored --nocapture
/// ```
///
/// Which book is a `LANTERN_LIVE_BOOK` away — see [`LIVE_BOOKS`]. It defaults
/// to the one the first run used, so the command above still means what it did.
#[cfg(test)]
mod live_tests {
    use super::*;

    use futures::StreamExt;

    use super::super::live_data::copy_app_data;

    /// One measured question. `gold` is a verbatim phrase from the passage
    /// that ought to answer it — the phrase is only a handle for finding the
    /// chunk, never part of the query, so the search is not being told the
    /// answer.
    struct AbQuery {
        /// What a reader would type. Deliberately names people, because
        /// readers do — that is the whole premise: the reader knows the name,
        /// the passage only says "he".
        query: &'static str,
        gold: &'static str,
        /// `pronoun` — the target passage is thin on proper nouns, which is
        /// what the feature is for. `named` — the target passage says the
        /// names itself, so lexical search already had everything it needed.
        /// The second group is the one that can only get worse; a report
        /// showing only the first would not be a measurement.
        kind: &'static str,
    }

    /// A book these runs know how to stage.
    ///
    /// One book was never a measurement. The first A/B ran on Pride and
    /// Prejudice with 11 queries and turned up a single regression that fell
    /// *below its own baseline* — the one observation that could overturn the
    /// whole change, and at n=1 indistinguishable from noise. Hence a list.
    struct LiveBook {
        /// Doubles as the book id in the copied database and the staged
        /// filename, so a run's rows are easy to find afterwards.
        id: &'static str,
        epub: &'static str,
        title: &'static str,
        author: &'static str,
        queries: &'static [AbQuery],
    }

    const LIVE_BOOKS: &[LiveBook] = &[
        LiveBook {
            id: "pnp",
            epub: "pride-and-prejudice.epub",
            title: "Pride and Prejudice",
            author: "Jane Austen",
            queries: PNP_QUERIES,
        },
        LiveBook {
            id: "jane-eyre",
            epub: "jane-eyre.epub",
            title: "Jane Eyre",
            author: "Charlotte Brontë",
            queries: JANE_EYRE_QUERIES,
        },
        LiveBook {
            id: "moby-dick",
            epub: "moby-dick.epub",
            title: "Moby-Dick",
            author: "Herman Melville",
            queries: MOBY_DICK_QUERIES,
        },
    ];

    /// Which book this run measures. Defaults to the book the first run used.
    fn selected_book() -> &'static LiveBook {
        let want = std::env::var("LANTERN_LIVE_BOOK").unwrap_or_else(|_| "pnp".to_string());
        LIVE_BOOKS
            .iter()
            .find(|book| book.id == want)
            .unwrap_or_else(|| {
                let known: Vec<&str> = LIVE_BOOKS.iter().map(|book| book.id).collect();
                panic!("LANTERN_LIVE_BOOK={want} is not one of {known:?}")
            })
    }

    /// Copies the epub in, registers it, and indexes it.
    ///
    /// Chunking is entirely local — staging a book spends nothing, which is
    /// what lets `every_ab_query_anchor_resolves_to_one_chunk` run in the
    /// normal suite.
    /// Where the harness keeps its books. They are gitignored — `harness/books/README.md`
    /// says how to fetch them — so anything in the normal suite has to treat a
    /// missing file as "not here", not as a failure.
    fn harness_epub(book: &LiveBook) -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../harness/books")
            .join(book.epub)
    }

    fn stage_book(directory: &std::path::Path, book: &LiveBook) -> Db {
        let epub = harness_epub(book);
        assert!(epub.exists(), "missing {}", epub.display());
        let staged = format!("books/{}.epub", book.id);
        std::fs::create_dir_all(directory.join("books")).unwrap();
        std::fs::copy(&epub, directory.join(&staged)).unwrap();

        // Opens the *copy*, which is also where the migrations run.
        let db = Db::init(directory).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO books (
                     id, title, author, file_path, format, source_format, render_format,
                     source_file_path, source_sha256, status, progress, created_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, 'epub', 'epub', 'epub', ?4, ?5,
                           'unread', 0, '1970-01-01', '1970-01-01')",
                params![
                    book.id,
                    book.title,
                    book.author,
                    &staged,
                    format!("{}-source", book.id)
                ],
            )
            .unwrap();
        }
        assert_eq!(
            super::super::index::ensure_index(&db, book.id).unwrap(),
            super::super::index::IndexStatus::Ready,
            "indexing failed for {}",
            book.id
        );
        db
    }

    /// Spread across the whole book rather than taken from the front: the
    /// opening chapters name everybody, so a sample drawn from them would
    /// flatter the feature exactly where it is needed least.
    const SAMPLE_SIZE: usize = 12;

    #[tokio::test]
    #[ignore = "needs a configured AI provider and spends real tokens; run manually"]
    async fn live_context_lines_against_a_real_book() {
        let book = selected_book();
        let directory = tempfile::TempDir::new().unwrap();
        let Some(()) = copy_app_data(directory.path()) else {
            panic!("no Lantern app data on this machine to copy");
        };
        let db = stage_book(directory.path(), book);

        // Every chunk in the copied database starts out pending, including
        // the reader's other books. Park them all, then un-park a spread of
        // this book's chunks — that sample is the whole run.
        let sampled: Vec<String> = {
            let conn = db.conn.lock().unwrap();
            conn.execute("UPDATE book_chunks SET context_line = '·'", [])
                .unwrap();
            let total: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                    params![book.id],
                    |row| row.get(0),
                )
                .unwrap();
            println!(
                "\n=== {}: {total} chunks, sampling {SAMPLE_SIZE} ===\n",
                book.title
            );
            let step = (total as usize / SAMPLE_SIZE).max(1);
            let mut ids = Vec::new();
            for index in 0..SAMPLE_SIZE {
                let offset = (index * step) as i64;
                let id: Option<String> = conn
                    .query_row(
                        "SELECT id FROM book_chunks WHERE book_id = ?1
                         ORDER BY chunk_index LIMIT 1 OFFSET ?2",
                        params![book.id, offset],
                        |row| row.get(0),
                    )
                    .optional()
                    .unwrap();
                if let Some(id) = id {
                    conn.execute(
                        "UPDATE book_chunks SET context_line = NULL WHERE id = ?1",
                        params![&id],
                    )
                    .unwrap();
                    ids.push(id);
                }
            }
            ids
        };

        let secrets = Secrets::init(&directory.path().to_path_buf()).unwrap();
        let app = tauri::test::mock_app();
        let outcome = ensure_context_lines(app.handle(), &db, &secrets, book.id, None).await;

        let conn = db.conn.lock().unwrap();
        for id in &sampled {
            let (text, line, model): (String, Option<String>, Option<String>) = conn
                .query_row(
                    "SELECT text, context_line, context_model FROM book_chunks WHERE id = ?1",
                    params![id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            let head: String = text.chars().take(110).collect();
            println!("PASSAGE  {}…", head.replace('\n', " "));
            match line.as_deref() {
                None => println!("CONTEXT  <never reached>"),
                Some("") => println!("CONTEXT  <empty — model returned nothing usable>"),
                Some(line) => println!("CONTEXT  {line}"),
            }
            println!("MODEL    {}\n", model.as_deref().unwrap_or("-"));
        }
        outcome.expect("the run itself failed");
    }

    /// Written in the book's own language, not the reader's. Keyword search
    /// matches tokens: a Chinese question against an English book shares
    /// nothing with it but the proper nouns, so a cross-language arm would
    /// measure the tokenizer rather than the feature. Closing that gap is the
    /// vector path's job, not this one's.
    const PNP_QUERIES: &[AbQuery] = &[
        AbQuery {
            query: "Darcy proposes to Elizabeth for the first time and she turns him down",
            gold: "In vain have I struggled",
            kind: "pronoun",
        },
        AbQuery {
            query: "Elizabeth realises she was wrong about Wickham after reading the letter",
            gold: "never knew myself",
            kind: "pronoun",
        },
        AbQuery {
            query: "Mr Collins asks Elizabeth to marry him",
            gold: "my reasons for marrying are",
            kind: "pronoun",
        },
        AbQuery {
            query: "Lady Catherine confronts Elizabeth about her engagement to Darcy",
            gold: "obstinate, headstrong girl",
            kind: "pronoun",
        },
        AbQuery {
            query: "Elizabeth sees the grounds of Pemberley for the first time",
            gold: "never seen a place for which nature had done more",
            kind: "pronoun",
        },
        AbQuery {
            query: "Darcy proposes a second time and Elizabeth accepts him",
            gold: "affections and wishes are unchanged",
            kind: "pronoun",
        },
        AbQuery {
            query: "Darcy refuses to dance with Elizabeth at the assembly",
            gold: "not handsome enough to tempt me",
            kind: "pronoun",
        },
        AbQuery {
            query: "Lydia has run away with Wickham",
            gold: "certainly not gone to Scotland",
            kind: "pronoun",
        },
        AbQuery {
            query: "Mrs Bennet tells her husband that Netherfield has been taken",
            gold: "Netherfield Park is let at last",
            kind: "named",
        },
        AbQuery {
            query: "Mr Bennet stops Mary singing at the ball",
            gold: "You have delighted us long enough",
            kind: "named",
        },
        AbQuery {
            query: "Mr Collins reads a volume of sermons aloud to the Bennets",
            gold: "Fordyce",
            kind: "named",
        },
    ];

    /// Chosen for the pronoun problem in its purest form: first person
    /// throughout, so the narrator is "I" and everyone else is "he"/"she"
    /// for pages at a stretch, exactly the passage a reader searches for by
    /// name and the passage least likely to contain one.
    ///
    /// A note that cost the authoring pass several silent misses: this epub
    /// writes `Mr.`/`Mrs.`/`St.` with a non-breaking space before the surname,
    /// so an anchor spanning that boundary matches nothing. Every anchor here
    /// starts at the bare name instead.
    const JANE_EYRE_QUERIES: &[AbQuery] = &[
        AbQuery {
            query: "How does Jane describe John Reed's eating habits and appearance as a boy at Gateshead?",
            gold: "He gorged himself habitually at table, which made him bilious",
            kind: "pronoun",
        },
        AbQuery {
            query: "How was Mrs. Reed positioned in the drawing room with her children on the afternoon Jane was excluded from the group?",
            gold: "she lay reclined on a sofa by the fireside",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did Bessie and Miss Abbot do when Jane tried to spring up off the stool in the red room?",
            gold: "their two pair of hands arrested me instantly",
            kind: "pronoun",
        },
        AbQuery {
            query: "Which of the Reed children does Jane say she felt physically inferior to at the start of the novel?",
            gold: "Eliza, John, and Georgiana Reed",
            kind: "named",
        },
        AbQuery {
            query: "How old was John Reed and how is he first described physically in the opening chapter?",
            gold: "John Reed was a schoolboy of fourteen",
            kind: "named",
        },
        AbQuery {
            query: "What did Jane imagine Helen Burns was thinking about while she stood being punished in front of the class?",
            gold: "she is looking at what she can remember",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Miss Temple first appear to Jane as she walked to the front of the schoolroom at Lowood?",
            gold: "surveyed the two rows of girls silently",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Jane first recognize Mr Brocklehurst approaching the schoolroom before she could see his face clearly?",
            gold: "I recognised almost instinctively that gaunt outline",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did Helen Burns do when Jane whispered to her in the middle of the night in Miss Temple's room?",
            gold: "She stirred herself, put back the curtain",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did Helen Burns say to Miss Smith right after passing Jane while Jane stood on the stool of shame?",
            gold: "Helen Burns asked some slight question about her work",
            kind: "named",
        },
        AbQuery {
            query: "What is Miss Temple's full first name, and how did Jane learn it?",
            gold: "Maria Temple, as I afterwards saw the name",
            kind: "named",
        },
        AbQuery {
            query: "How does Jane describe the stranger's face when she first meets Rochester after his horse slips on the icy road near Thornfield?",
            gold: "He had a dark face, with stern features and a heavy brow",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did Rochester say to Jane to get her to move out of his way while he tried to remount his horse on the icy lane?",
            gold: "You must just stand on one side",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Rochester move through the gallery on the night Jane heard the strange laugh outside her bedroom door?",
            gold: "He passed up the gallery very softly",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Rochester react right after Jane finished telling him about the curtain fire in his room?",
            gold: "he did not immediately speak when I had concluded",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Jane describe Mr Mason's condition as he sat wounded and bleeding in the hidden room upstairs at Thornfield?",
            gold: "he was still; his head leant back; his eyes were closed",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Rochester approach Jane in the orchard just before he proposed to her?",
            gold: "He rose, and with a stride reached me",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Rochester look and act right after Jane accepted his proposal in the orchard?",
            gold: "very much agitated and very much flushed",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Rochester stand and react in the church when Mr Briggs interrupted the wedding to reveal his existing marriage?",
            gold: "he stood stubborn and rigid",
            kind: "pronoun",
        },
        AbQuery {
            query: "How does Jane describe Bertha Mason's build and strength during the struggle when she attacked her brother?",
            gold: "She was a big woman, in stature almost equalling her husband",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did the gypsy fortune teller do with the fire while reading Jane's palm during the party at Thornfield, before Jane realized it was Rochester in disguise?",
            gold: "She stirred the fire, so that a ripple of light broke from the disturbed coal",
            kind: "pronoun",
        },
        AbQuery {
            query: "According to Adele, how did Rochester bring her ashore from the ship when they landed in a foreign port?",
            gold: "Rochester carried me in his arms over a plank to the land",
            kind: "named",
        },
        AbQuery {
            query: "In what state did Jane find Rochester in his bed just before she woke him during the curtain fire?",
            gold: "Rochester lay stretched motionless, in deep sleep",
            kind: "named",
        },
        AbQuery {
            query: "How did Rochester arrive in the gallery right after Mr Mason was attacked in the night?",
            gold: "Rochester advanced with a candle",
            kind: "named",
        },
        AbQuery {
            query: "What does Rochester tell his wedding guests about Bertha Mason's family and her sanity?",
            gold: "Bertha Mason is mad; and she came of a mad family",
            kind: "named",
        },
        AbQuery {
            query: "How does Jane describe the voice that cried her name across the moors the night before she decided to leave Moor House and search for Rochester?",
            gold: "the voice of a human being",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did St John Rivers say to Jane about death and suffering just after he found her collapsed outside Moor House?",
            gold: "all are not condemned to meet a lingering",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Jane describe Diana Rivers's countenance when she looked at her right after being taken in at Moor House?",
            gold: "instinct both with power and goodness",
            kind: "pronoun",
        },
        AbQuery {
            query: "How did Jane first describe Rosamond Oliver's appearance when she arrived at the garden gate to meet St John?",
            gold: "a form clad in pure white",
            kind: "pronoun",
        },
        AbQuery {
            query: "What did St John Rivers do with his foot while telling Rosamond Oliver it was too late for her to be out alone?",
            gold: "crushed the snowy heads of the closed flowers",
            kind: "pronoun",
        },
        AbQuery {
            query: "Which of the Rivers sisters spoke up to ask Jane if they had now given her all the aid she required?",
            gold: "Diana took the word",
            kind: "named",
        },
        AbQuery {
            query: "How does Jane first identify Rosamond Oliver to herself after the young woman asks about Alice Wood?",
            gold: "is Miss Oliver, the heiress",
            kind: "named",
        },
        AbQuery {
            query: "What phrase does Diana Rivers use to sum up her brother St John's character after Jane witnesses his encounter with Rosamond Oliver?",
            gold: "Diana Rivers had designated her brother",
            kind: "named",
        },
        AbQuery {
            query: "How did Jane first spot Rochester when she arrived at Ferndean in the rainy twilight, before she recognized him?",
            gold: "a man without a hat",
            kind: "pronoun",
        },
        AbQuery {
            query: "How was Rochester described sitting by the fire in the parlour just before Jane brought him his glass of water at Ferndean?",
            gold: "appeared the blind tenant of the room",
            kind: "pronoun",
        },
        AbQuery {
            query: "How does Jane identify the figure who steps out of the house at Ferndean the moment she first sees him in the twilight?",
            gold: "my master, Edward Fairfax Rochester, and no other",
            kind: "named",
        },
    ];

    /// Chosen for the chapters with nobody in them. Cetology, the whiteness
    /// of the whale, the try-works, the lamp — long expository stretches where
    /// "he" is the whale or a generic whaleman and a proper noun can be pages
    /// away. Six of the `pronoun` rows target those on purpose, and two more
    /// target the opening of a chapter that skips forward in time, which is the
    /// shape that produced every one of the three stubbornly blank lines in the
    /// Pride and Prejudice run.
    ///
    /// Known gap: the Town-Ho's story is unrepresented. The authoring pass read
    /// a list of example names as a closed roster and dropped Radney and
    /// Steelkilt rather than spend rows outside it.
    const MOBY_DICK_QUERIES: &[AbQuery] = &[
        AbQuery {
            query: "The morning after Ishmael first wakes up sharing a bed with Queequeg, what does he notice covering Queequeg's arm?",
            gold: "tattooed all over with an interminable Cretan labyrinth",
            kind: "pronoun",
        },
        AbQuery {
            query: "When Ishmael introduces Starbuck as the chief mate, how does he describe Starbuck's body being suited to hot climates?",
            gold: "seemed well adapted to endure hot latitudes",
            kind: "pronoun",
        },
        AbQuery {
            query: "What does Stubb do with an old tune even while he's in the middle of a dangerous whale fight?",
            gold: "hum over his old rigadig tunes",
            kind: "pronoun",
        },
        AbQuery {
            query: "In the chapter where Ahab first appears after several days hidden in his cabin, how is his burned face and body described?",
            gold: "cut away from the stake",
            kind: "pronoun",
        },
        AbQuery {
            query: "Some days after Ahab's first appearance, how does the old man make his way up from the cabin at night to the deck?",
            gold: "to help his crippled way",
            kind: "pronoun",
        },
        AbQuery {
            query: "In the Cetology chapter, how does Ishmael define what makes a creature a whale rather than an ordinary fish?",
            gold: "a spouting fish with a horizontal tail",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Whiteness of the Whale, what legendary status does Ishmael give the White Steed of the Prairies among wild horses?",
            gold: "elected Xerxes of vast herds of wild horses",
            kind: "pronoun",
        },
        AbQuery {
            query: "When Fedallah is first introduced to the crew, what does Ishmael say stays unexplained about him for the rest of the voyage?",
            gold: "remained a muffled mystery to the last",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Fountain chapter, how does Ishmael sum up the sperm whale's overall character or bearing?",
            gold: "He is both ponderous and profound",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Tail chapter, what gentle motion does Ishmael describe the whale making with its flukes when it feels a sailor's whisker?",
            gold: "moves his immense flukes from side to side",
            kind: "pronoun",
        },
        AbQuery {
            query: "During the whale hunt in Stubb Kills a Whale, what is Stubb's lance secretly seeking as he churns it into the whale?",
            gold: "was the innermost life of the fish",
            kind: "pronoun",
        },
        AbQuery {
            query: "After Pip is rescued half-mad from being left alone in the ocean, what does he claim to have seen upon a loom in the depths?",
            gold: "upon the treadle of the loom",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Try-Works chapter, what does Ishmael say the whale itself provides to keep the trying-out fire burning?",
            gold: "the whale supplies his own fuel",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Lamp chapter, how does Ishmael contrast the ordinary sailor's darkness with how the whaleman experiences light?",
            gold: "so he lives in light",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The First Lowering, when Ahab first calls out to Fedallah before the chase, how loud does Ishmael say his voice was?",
            gold: "the thunder of his voice",
            kind: "pronoun",
        },
        AbQuery {
            query: "As Queequeg lies dying of fever in his coffin chapter, what does Ishmael notice happening to his eyes even as the rest of him wastes away?",
            gold: "seemed growing fuller and fuller",
            kind: "pronoun",
        },
        AbQuery {
            query: "During Starbuck's tormented soliloquy over the loaded musket in the typhoon, what does he fear Ahab is willing to do to his own crew?",
            gold: "he would fain kill all his crew",
            kind: "pronoun",
        },
        AbQuery {
            query: "In The Symphony, as Starbuck approaches him at the rail, how is Ahab described leaning over the side of the ship?",
            gold: "how he heavily leaned over the side",
            kind: "pronoun",
        },
        AbQuery {
            query: "During the corpusants scene in The Candles, how is Fedallah positioned kneeling in front of Ahab at the base of the mainmast?",
            gold: "with his head bowed away from him",
            kind: "pronoun",
        },
        AbQuery {
            query: "On the third day of the chase, what does Starbuck murmur about the whale's direction as the ship comes about?",
            gold: "he now steers for the open jaw",
            kind: "pronoun",
        },
        AbQuery {
            query: "During the hiring negotiation in The Ship, what does Peleg insist Ishmael deserves regarding his pay lay?",
            gold: "he must have more than that",
            kind: "pronoun",
        },
        AbQuery {
            query: "In Stubb's comic dream in Queen Mab, what does Stubb say the old man Ahab did to him with his ivory leg?",
            gold: "well I dreamed he kicked me with it",
            kind: "pronoun",
        },
        AbQuery {
            query: "In A Bosom Friend, while Ishmael studies Queequeg counting the pages of a book, how does Queequeg react to being watched?",
            gold: "he never heeded my presence",
            kind: "pronoun",
        },
        AbQuery {
            query: "In Starbuck's Dusk soliloquy, what does Starbuck say about how Ahab dominates everyone beneath him on the ship?",
            gold: "how he lords it over all below",
            kind: "pronoun",
        },
        AbQuery {
            query: "What is the very first line the narrator gives about his own name at the start of Moby Dick?",
            gold: "Call me Ishmael",
            kind: "named",
        },
        AbQuery {
            query: "In the Spouter-Inn, what is Queequeg doing with his pipe when he first grunts at Ishmael from the bed?",
            gold: "puffing away at his pipe",
            kind: "named",
        },
        AbQuery {
            query: "How does Ishmael compare Queequeg's head to a famous American historical figure in A Bosom Friend?",
            gold: "Queequeg was George Washington cannibalistically developed",
            kind: "named",
        },
        AbQuery {
            query: "What does Ishmael say about Stubb's rank and origin when introducing him as the second mate?",
            gold: "Stubb was the second mate",
            kind: "named",
        },
        AbQuery {
            query: "During the chase in Stubb Kills a Whale, where does Stubb keep his position relative to the other boats?",
            gold: "Stubb retaining his place in the van",
            kind: "named",
        },
        AbQuery {
            query: "When Ahab finally appears on deck after days of hiding, how does Ishmael describe him standing there?",
            gold: "Captain Ahab stood upon his quarterdeck",
            kind: "named",
        },
        AbQuery {
            query: "In The Doubloon, what does Ahab say the firm tower carved on the coin represents about himself?",
            gold: "The firm tower, that is Ahab",
            kind: "named",
        },
        AbQuery {
            query: "When Captain Gardiner of the Rachel begs Ahab to help search for his lost son, what is Ahab's blunt reply?",
            gold: "Captain Gardiner, I will not do it",
            kind: "named",
        },
        AbQuery {
            query: "In The Doubloon, how does Ishmael describe Fedallah's tail as he approaches the coin?",
            gold: "tail coiled out of sight as usual",
            kind: "named",
        },
        AbQuery {
            query: "After their tense confrontation in the cabin, what does Ahab quietly say to Starbuck out on deck?",
            gold: "Thou art but too good a fellow, Starbuck",
            kind: "named",
        },
        AbQuery {
            query: "What does Ishmael say about Starbuck's role and hometown when introducing him as chief mate?",
            gold: "The chief mate of the Pequod was Starbuck",
            kind: "named",
        },
        AbQuery {
            query: "During the rowdy midnight dance on the forecastle, what warning is shouted at Pip as the royal yard swings?",
            gold: "Duck lower, Pip, here comes the royal yard",
            kind: "named",
        },
    ];

    /// How deep to look for the gold chunk before calling it unfound. Chat
    /// only ever sees `RETRIEVAL_TOP_K`; the deeper window exists so a
    /// passage that moved from 40th to 3rd reports as exactly that rather
    /// than as "absent → 3rd", which would overstate the gain.
    const AB_DEPTH: usize = 50;

    /// The lexical query the shipped code runs, with one knob: `context_on`
    /// false restricts `MATCH` to the passage column, which is precisely the
    /// world before `seg_context` existed. Same index, same rows, same
    /// tokenizer — the only difference between the two arms is whether the
    /// identity sentence is allowed to be seen.
    fn ab_ranks(
        conn: &Connection,
        book_id: &str,
        query_text: &str,
        context_on: bool,
    ) -> Vec<String> {
        let terms = super::super::segment::segment_for_fts(
            query_text,
            super::super::segment::SegmentMode::Query,
        )
        .split_whitespace()
        .filter(|token| token.chars().count() >= 2)
        .map(|token| format!("\"{}\"", token.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" OR ");
        if terms.is_empty() {
            return Vec::new();
        }
        let query = if context_on {
            terms
        } else {
            format!("seg_text : ({terms})")
        };
        let weights = if context_on { "1.0, 0.3" } else { "1.0, 0.0" };
        conn.prepare(&format!(
            "SELECT book_chunks_fts.chunk_id,
                    bm25(book_chunks_fts, {weights}, 0.0, 0.0) AS score
             FROM book_chunks_fts
             WHERE book_chunks_fts MATCH ?1 AND book_chunks_fts.book_id = ?2
             ORDER BY score LIMIT ?3"
        ))
        .unwrap()
        .query_map(params![query, book_id, AB_DEPTH as i64], |row| {
            row.get::<_, String>(0)
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
    }

    /// How many chunks the measurement asks about at once.
    ///
    /// The A/B needs every chunk done, distractors included. Sampling is not an option — measuring
    /// only the gold chunks is the caliber that overstated this feature's gains
    /// by 2–4× and must not be repeated.
    ///
    /// The production loop now uses a configurable limit; this measurement
    /// keeps its own fixed limit so historical A/B timings remain comparable.
    const GENERATE_CONCURRENCY: usize = 8;

    /// The same calls `ensure_context_lines` makes, in flight several at a time.
    ///
    /// Reuses `context_line_messages` and `resolve_context_line`, so the prompt
    /// and the blank-retry behaviour are the shipped ones. Two things are
    /// deliberately not reproduced: the run guard, which exists to stop two
    /// loops doubling a reader's spend, and the failure budget shared across the
    /// whole book — each task here carries its own counter, so a provider that
    /// dies mid-run shows up as many skipped chunks rather than one aborted run.
    /// Both are about protecting a reader who is not present.
    async fn generate_context_lines_concurrently<R: Runtime>(
        app: &AppHandle<R>,
        db: &Db,
        secrets: &Secrets,
        book_id: &str,
    ) -> usize {
        let (book_title, rows) = load_chunk_rows(db, book_id).unwrap();
        let mut sections: std::collections::BTreeMap<i64, Vec<&ChunkRow>> =
            std::collections::BTreeMap::new();
        for row in &rows {
            sections.entry(row.section_index).or_default().push(row);
        }
        // Built once per section, exactly as the shipped loop's cache does, so
        // the bytes that reach the provider are identical run to run and its
        // prompt cache actually fires.
        let prefixes: std::collections::BTreeMap<i64, String> = sections
            .iter()
            .map(|(index, section_rows)| (*index, chapter_prefix(section_rows)))
            .collect();

        let pending = pending_rows(&rows);
        let total = pending.len();
        let done = std::sync::atomic::AtomicUsize::new(0);
        let written = std::sync::atomic::AtomicUsize::new(0);
        futures::stream::iter(pending.into_iter().map(|row| {
            let sections = &sections;
            let prefixes = &prefixes;
            let book_title = &book_title;
            let done = &done;
            let written = &written;
            async move {
                let section_rows = sections.get(&row.section_index).expect("row's own section");
                let header = section_header(book_title, row.section_title.as_deref());
                let messages = context_line_messages(
                    &header,
                    prefixes.get(&row.section_index).expect("row's own section"),
                    section_rows,
                    row,
                );
                match resolve_context_line(app, db, secrets, &messages, &row.id, None).await {
                    Ok(ContextLineOutcome::Written { cleaned, model }) => {
                        write_context_line(db, &row.id, &cleaned, &model, None).unwrap();
                        written.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                    Ok(ContextLineOutcome::NotAsked) => {}
                    Ok(ContextLineOutcome::Failed(error)) | Err(error) => println!("chunk {} failed: {error}", row.id),
                }
                let at = done.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
                if at.is_multiple_of(50) || at == total {
                    println!("  {at}/{total}");
                }
            }
        }))
        .buffer_unordered(GENERATE_CONCURRENCY)
        .collect::<Vec<()>>()
        .await;
        written.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn rank_of(ranks: &[String], chunk_id: &str) -> Option<usize> {
        ranks.iter().position(|id| id == chunk_id).map(|at| at + 1)
    }

    fn rank_label(rank: Option<usize>) -> String {
        match rank {
            Some(at) => format!("#{at}"),
            None => format!("未进前 {AB_DEPTH}"),
        }
    }

    /// Generates identity sentences for a whole real book, then measures what
    /// they actually did to keyword retrieval.
    ///
    /// Separate from the sampling test above because it costs a whole book of
    /// provider calls. It writes a report next to the repo rather than only
    /// printing, because the thing worth reviewing is the before/after table
    /// and the cards, not a scrollback.
    #[tokio::test]
    #[ignore = "generates context lines for an entire book; spends real tokens"]
    async fn live_retrieval_ab_against_a_real_book() {
        let book = selected_book();
        let directory = tempfile::TempDir::new().unwrap();
        let Some(()) = copy_app_data(directory.path()) else {
            panic!("no Lantern app data on this machine to copy");
        };
        let db = stage_book(directory.path(), book);

        // Park every other book's chunks so the run cannot wander into the
        // reader's own library and bill them for it.
        let total: i64 = {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE book_chunks SET context_line = '·' WHERE book_id <> ?1",
                params![book.id],
            )
            .unwrap();
            conn.query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![book.id],
                |row| row.get(0),
            )
            .unwrap()
        };
        println!(
            "=== {}: generating identity sentences for {total} chunks ===",
            book.title
        );

        // Measured before anything is generated: at this point `seg_context`
        // is empty for every row, so both arms must agree. Any difference
        // here would mean the two arms differ by something other than the
        // feature, and the whole table below would be measuring that instead.
        let baseline_disagreements = {
            let conn = db.conn.lock().unwrap();
            book.queries
                .iter()
                .filter(|case| {
                    ab_ranks(&conn, book.id, case.query, false)
                        != ab_ranks(&conn, book.id, case.query, true)
                })
                .count()
        };
        assert_eq!(
            baseline_disagreements, 0,
            "the two arms already disagree before any context line exists"
        );

        let secrets = Secrets::init(&directory.path().to_path_buf()).unwrap();
        let app = tauri::test::mock_app();
        let started = std::time::Instant::now();
        let generated =
            generate_context_lines_concurrently(app.handle(), &db, &secrets, book.id).await;
        println!(
            "=== wrote {generated} lines in {:?} at concurrency {GENERATE_CONCURRENCY} ===",
            started.elapsed()
        );
        assert!(generated > 0, "not one line was written");

        let conn = db.conn.lock().unwrap();
        let (written, blank, skipped): (i64, i64, i64) = conn
            .query_row(
                "SELECT SUM(context_line IS NOT NULL AND context_line <> ''),
                        SUM(context_line = ''),
                        SUM(context_line IS NULL)
                 FROM book_chunks WHERE book_id = ?1",
                params![book.id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();

        let mut report = String::new();
        report.push_str("# 上下文行对关键词检索的实测\n\n");
        report.push_str(&format!(
            "《{}》（{}），{total} 个 chunk，写出定位句 {written} 条，模型返回不可用 {blank} 条，\
             调用失败跳过 {skipped} 条（留待下一轮补）。查询 {} 条。\n\n\
             对照方式：同一个索引、同一批数据，唯一的差别是 `MATCH` 允不允许看 `seg_context` 这一列。\
             「改前」把匹配限制在正文列上，等价于这一列不存在。查询里从不含 gold 短语。\n\n",
            book.title,
            book.author,
            book.queries.len()
        ));
        report.push_str("| 查询 | 类型 | 改前 | 改后 |\n|---|---|---|---|\n");

        let mut improved = 0;
        let mut regressed = 0;
        // Counted apart, because they answer different questions: `pronoun` is
        // where the feature is supposed to earn its keep, `named` is where it
        // can only add noise. A single blended total hides a trade.
        let mut by_kind: std::collections::BTreeMap<&str, (usize, usize, usize)> =
            std::collections::BTreeMap::new();
        for case in book.queries {
            let gold: Option<String> = conn
                .query_row(
                    "SELECT id FROM book_chunks
                     WHERE book_id = ?1 AND text LIKE '%' || ?2 || '%'
                     ORDER BY chunk_index LIMIT 1",
                    params![book.id, case.gold],
                    |row| row.get(0),
                )
                .optional()
                .unwrap();
            let Some(gold) = gold else {
                report.push_str(&format!(
                    "| {} | {} | 找不到原文锚点 `{}` | — |\n",
                    case.query, case.kind, case.gold
                ));
                continue;
            };
            let before = rank_of(&ab_ranks(&conn, book.id, case.query, false), &gold);
            let after = rank_of(&ab_ranks(&conn, book.id, case.query, true), &gold);
            let tally = by_kind.entry(case.kind).or_default();
            match (before, after) {
                (Some(b), Some(a)) if a < b => {
                    improved += 1;
                    tally.0 += 1;
                }
                (Some(b), Some(a)) if a > b => {
                    regressed += 1;
                    tally.1 += 1;
                }
                (None, Some(_)) => {
                    improved += 1;
                    tally.0 += 1;
                }
                (Some(_), None) => {
                    regressed += 1;
                    tally.1 += 1;
                }
                _ => tally.2 += 1,
            }
            report.push_str(&format!(
                "| {} | {} | {} | {} |\n",
                case.query,
                case.kind,
                rank_label(before),
                rank_label(after)
            ));
        }
        report.push_str(&format!("\n上升 {improved} 条，下降 {regressed} 条。\n\n"));
        report.push_str("| 类型 | 上升 | 下降 | 不变 |\n|---|---|---|---|\n");
        for (kind, (up, down, same)) in &by_kind {
            report.push_str(&format!("| {kind} | {up} | {down} | {same} |\n"));
        }

        // The cards themselves. A rank table says the right passage moved up;
        // it does not say the reader would recognise what came back.
        report.push_str("\n## 实际返回的卡片\n");
        for case in book
            .queries
            .iter()
            .filter(|case| case.kind == "pronoun")
            .take(3)
        {
            report.push_str(&format!("\n### {}\n\n", case.query));
            for (position, chunk_id) in ab_ranks(&conn, book.id, case.query, true)
                .iter()
                .take(3)
                .enumerate()
            {
                let (text, line): (String, Option<String>) = conn
                    .query_row(
                        "SELECT text, context_line FROM book_chunks WHERE id = ?1",
                        params![chunk_id],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                let head: String = text.chars().take(180).collect();
                report.push_str(&format!(
                    "**#{}** · 定位句：{}\n\n> {}…\n\n",
                    position + 1,
                    line.as_deref().unwrap_or("—"),
                    head.replace('\n', " ")
                ));
            }
        }

        // One file per book: the earlier run's report is evidence, not a
        // scratch file, and a second book must not overwrite it.
        let out = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/impls")
            .join(format!("contextual-retrieval-ab-{}.md", book.id));
        std::fs::write(&out, &report).unwrap();
        println!("{report}");
        println!("=== written to {} ===", out.display());
    }

    /// The one part of the A/B that can be checked without spending anything.
    ///
    /// A `gold` phrase is a handle for finding the passage a query ought to
    /// return. If it matches no chunk the row silently drops out of the report;
    /// if it matches several, the report measures whichever came first —
    /// possibly the wrong passage entirely, and a wrong passage is worse than a
    /// missing one because it still produces a number. Both failures are
    /// invisible in the output, so they are caught here instead: indexing is
    /// local, so this costs a few seconds and no tokens.
    ///
    /// A book whose epub is not on this machine is skipped rather than failed —
    /// the epubs are gitignored, so on CI this test checks nothing and says so.
    /// It earns its keep on the machine that actually runs the A/B.
    #[test]
    fn every_ab_query_anchor_resolves_to_one_chunk() {
        let mut problems: Vec<String> = Vec::new();
        let mut checked = 0;
        for book in LIVE_BOOKS {
            if !harness_epub(book).exists() {
                println!("skipping {} — no epub on this machine", book.id);
                continue;
            }
            checked += book.queries.len();
            let directory = tempfile::TempDir::new().unwrap();
            let db = stage_book(directory.path(), book);
            let conn = db.conn.lock().unwrap();
            // Printed because it is what a live run on this book costs: one
            // model call per chunk.
            let chunks: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                    params![book.id],
                    |row| row.get(0),
                )
                .unwrap();
            println!(
                "{}: {chunks} chunks, {} queries",
                book.id,
                book.queries.len()
            );
            for case in book.queries {
                let hits: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM book_chunks
                         WHERE book_id = ?1 AND text LIKE '%' || ?2 || '%'",
                        params![book.id, case.gold],
                        |row| row.get(0),
                    )
                    .unwrap();
                if hits != 1 {
                    problems.push(format!(
                        "{}: {hits} chunks match gold {:?} (query: {:?})",
                        book.id, case.gold, case.query
                    ));
                }
                // A query containing its own anchor would be handing the
                // search the answer, which measures nothing.
                if case.query.contains(case.gold) {
                    problems.push(format!(
                        "{}: query {:?} contains its own gold anchor",
                        book.id, case.query
                    ));
                }
            }
        }
        println!("{checked} anchors checked");
        assert!(
            problems.is_empty(),
            "{} bad anchors:\n{}",
            problems.len(),
            problems.join("\n")
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(section: i64, chunk: i64, tokens: usize, text: &str) -> ChunkRow {
        ChunkRow {
            id: format!("{section}-{chunk}"),
            section_index: section,
            section_title: Some("Chapter".to_string()),
            chunk_index: chunk,
            text: text.to_string(),
            token_estimate: tokens,
            context_line: None,
        }
    }

    #[test]
    fn pending_rows_skips_null_and_empty_context_lines_differently() {
        let mut untried = row(0, 0, 10, "a");
        let mut given_up_on = row(0, 1, 10, "b");
        given_up_on.context_line = Some(String::new());
        let mut done = row(0, 2, 10, "c");
        done.context_line = Some("has one".to_string());
        untried.context_line = None;
        let rows = vec![untried, given_up_on, done];
        // Only the untried (NULL) row is pending — the '' sentinel row must
        // not be retried forever, and the filled-in row is simply finished.
        let pending = pending_rows(&rows);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].chunk_index, 0);
    }

    #[test]
    fn chapter_prefix_uses_full_text_within_budget() {
        let a = row(0, 0, 100, "one");
        let b = row(0, 1, 100, "two");
        let rows = [&a, &b];
        assert_eq!(chapter_prefix(&rows), "one\n\ntwo");
    }

    #[test]
    fn chapter_prefix_truncates_oversized_chapters_to_the_fixed_opening() {
        let a = row(0, 0, 5_000, "opening");
        let b = row(0, 1, 5_000, "later");
        let rows = [&a, &b];
        // Total exceeds CONTEXT_WINDOW_TOKENS, so only the opening chunk (at
        // or under CONTEXT_PREFIX_TOKENS on its own) survives into the
        // prefix.
        assert_eq!(chapter_prefix(&rows), "opening");
    }

    #[test]
    fn chapter_prefix_is_independent_of_which_chunk_is_the_target() {
        // The whole point of the prefix: it's a pure function of the
        // section's chunks, never of a target chunk index, so consecutive
        // calls in the same chapter send byte-identical bytes and the
        // provider's prompt cache actually fires.
        let a = row(0, 0, 5_000, "opening");
        let b = row(0, 1, 5_000, "middle");
        let c = row(0, 2, 5_000, "end");
        let rows = [&a, &b, &c];
        let first_call = chapter_prefix(&rows);
        let second_call = chapter_prefix(&rows);
        assert_eq!(first_call, second_call);
    }

    #[test]
    fn complete_short_chapter_does_not_repeat_nearby_text() {
        let a = row(0, 0, 100, "opening passage");
        let b = row(0, 1, 100, "target passage");
        let c = row(0, 2, 100, "ending passage");
        let rows = [&a, &b, &c];
        let messages =
            context_line_messages("Fixture · Chapter One", &chapter_prefix(&rows), &rows, &b);

        assert!(messages[1].content.contains("opening passage"));
        assert!(messages[1].content.contains("ending passage"));
        assert!(!messages[2].content.contains("Nearby chapter text:"));
        assert!(messages[2]
            .content
            .contains("Passage to describe:\ntarget passage"));
    }

    #[test]
    fn oversized_chapter_keeps_local_window_around_target() {
        let a = row(0, 0, 1_800, "opening passage");
        let b = row(0, 1, 1_800, "nearby passage before target");
        let c = row(0, 2, 1_800, "target passage");
        let d = row(0, 3, 1_800, "nearby passage after target");
        let e = row(0, 4, 1_800, "ending passage");
        let rows = [&a, &b, &c, &d, &e];
        let messages =
            context_line_messages("Fixture · Chapter Two", &chapter_prefix(&rows), &rows, &c);

        assert!(messages[1].content.contains("opening passage"));
        assert!(messages[2].content.contains("Nearby chapter text:"));
        assert!(messages[2].content.contains("nearby passage before target"));
        assert!(messages[2].content.contains("nearby passage after target"));
        assert!(messages[2]
            .content
            .contains("Passage to describe:\ntarget passage"));
    }

    #[test]
    fn local_window_only_pulls_from_the_same_section_and_stays_within_budget() {
        let a = row(0, 0, 500, "before");
        let b = row(0, 1, 100, "target");
        let c = row(0, 2, 500, "after");
        let rows = [&a, &b, &c];
        assert_eq!(local_window(&rows, 1), "before\n\nafter");
    }

    #[test]
    fn local_window_stops_when_the_target_chunk_is_missing() {
        let a = row(0, 0, 10, "a");
        assert_eq!(local_window(&[&a], 99), "");
    }

    #[test]
    fn section_header_uses_title_without_inventing_chapter_number() {
        assert_eq!(
            section_header("Emma", Some("The Ball")),
            "Emma · Section — The Ball"
        );
        assert_eq!(section_header("Emma", None), "Emma · Section");
        assert_eq!(section_header("Emma", Some("   ")), "Emma · Section");
        assert_eq!(
            section_header("被讨厌的勇气", Some("为什么讨厌自己？")),
            "被讨厌的勇气 · Section — 为什么讨厌自己？"
        );
    }

    #[test]
    fn clean_context_line_strips_quotes_and_lead_ins() {
        assert_eq!(
            clean_context_line("\"This passage describes Darcy's proposal.\""),
            "Darcy's proposal."
        );
        assert_eq!(
            clean_context_line("这段讲的是：达西向伊丽莎白求婚。"),
            "达西向伊丽莎白求婚。"
        );
    }

    #[test]
    fn clean_context_line_truncates_to_the_character_cap() {
        let long = "x".repeat(CONTEXT_LINE_MAX_CHARS + 50);
        assert_eq!(
            clean_context_line(&long).chars().count(),
            CONTEXT_LINE_MAX_CHARS
        );
    }

    #[test]
    fn clean_context_line_preserves_lines_up_to_320_chars_without_truncating() {
        assert_eq!(CONTEXT_LINE_MAX_CHARS, 320);
        let mid_len = "a".repeat(260);
        assert_eq!(clean_context_line(&mid_len), mid_len);
        let at_cap = "b".repeat(CONTEXT_LINE_MAX_CHARS);
        assert_eq!(clean_context_line(&at_cap), at_cap);
    }

    #[test]
    fn clean_context_line_cuts_at_a_word_boundary_not_mid_word() {
        let long = format!(
            "{} destined for her daughter",
            "word ".repeat(CONTEXT_LINE_MAX_CHARS / 5 - 1)
        );
        let cleaned = clean_context_line(&long);
        assert!(cleaned.chars().count() <= CONTEXT_LINE_MAX_CHARS);
        assert!(cleaned.ends_with("word"), "cut mid-word: {cleaned:?}");
    }

    #[test]
    fn clean_context_line_hard_cuts_when_no_boundary_is_near_the_cap() {
        // A single unbroken token longer than the cap: shortening it is
        // right, dropping the line entirely is not.
        let long = format!("start {}", "x".repeat(CONTEXT_LINE_MAX_CHARS + 50));
        assert_eq!(
            clean_context_line(&long).chars().count(),
            CONTEXT_LINE_MAX_CHARS
        );
    }

    #[test]
    fn clean_context_line_strips_the_locator_frames_the_prompt_forbids() {
        assert_eq!(
            clean_context_line("This passage falls near the end of Chapter 25."),
            "near the end of Chapter 25."
        );
        assert_eq!(
            clean_context_line("The passage is the title page of the book."),
            "the title page of the book."
        );
    }

    #[test]
    fn clean_context_line_collapses_empty_output_to_empty_string() {
        assert_eq!(clean_context_line("   "), "");
        assert_eq!(clean_context_line("\"\""), "");
    }

    #[test]
    fn context_lines_enabled_defaults_to_on_and_respects_explicit_false() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        assert!(context_lines_enabled(&db));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value)
                 VALUES ('auto_analysis_enabled_grounding_context', 'false')",
                [],
            )
            .unwrap();
        }
        assert!(!context_lines_enabled(&db));
    }

    #[tokio::test]
    async fn ensure_context_lines_short_circuits_when_disabled_without_touching_a_missing_book() {
        // If this reached the network-calling loop it would fail on the
        // missing book's title lookup or the pending query; returning Ok(())
        // here is only possible if the settings check runs first.
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value)
                 VALUES ('auto_analysis_enabled_grounding_context', 'false')",
                [],
            )
            .unwrap();
        }
        let secrets = Secrets::init_in_memory().unwrap();
        let app = tauri::test::mock_app();
        let result =
            ensure_context_lines(app.handle(), &db, &secrets, "does-not-exist", None).await;
        assert!(result.is_ok());
    }

    fn insert_test_book_and_chunks(db: &Db, book_id: &str, chunks: &[(i64, i64, &str, &str)]) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, source_format, render_format,
                 status, progress, created_at, updated_at)
             VALUES (?1, 'Pride and Prejudice', 'Jane Austen', 'books/pnp.epub', 'epub', 'epub',
                 'unread', 0, 1, 1)",
            params![book_id],
        )
        .unwrap();
        for (section_index, chunk_index, id, text) in chunks {
            conn.execute(
                "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
                     text, snippet, token_estimate, created_at, context_line)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, 20, 1, NULL)",
                params![
                    id,
                    book_id,
                    chunk_index,
                    section_index,
                    format!("Chapter {}", section_index + 1),
                    text,
                ],
            )
            .unwrap();
        }
    }

    #[tokio::test]
    async fn retired_chunks_are_ineligible_for_settings_resume_and_dispatch() {
        use crate::ai::grounding::index::{guard_source_changes, TEST_REPAIR};
        use tauri::Manager;
        let _run = lock_context_run_for_test().await;
        let directory = tempfile::tempdir().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let app = tauri::test::mock_app();
        app.manage(db.clone());
        let id = "retired";
        insert_test_book_and_chunks(&db, id, &[(0, 0, "old", "A unique old passage.")]);
        {
            let conn = db.conn.lock().unwrap();
            guard_source_changes(&conn).unwrap();
            conn.execute_batch(
                "UPDATE books SET source_sha256='edition-a';
                 UPDATE book_chunks SET context_line='';
                 INSERT INTO book_index_state(book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('retired', 'edition-a', 1, 1, 'ready', 1);"
            ).unwrap();
        }
        TEST_REPAIR.set(true);
        let preview = || {
            serde_json::to_value(
                crate::commands::ai::ai_index_details(id.into(), app.state::<Db>()).unwrap(),
            )
            .unwrap()
        };
        assert_eq!(preview()["chunks"].as_array().unwrap().len(), 1);
        assert_eq!(current_progress(&db).unwrap().unwrap().failed, 1);
        assert_eq!(load_chunk_rows(&db, id).unwrap().1.len(), 1);
        assert!(current_chunk(&db, "old").unwrap());
        assert!(clear_failed_context_lines(&db, id).unwrap());
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE book_chunks SET context_line='';
             UPDATE books SET source_sha256='edition-b', preparation_state='pending';",
            )
            .unwrap();
        for state in ["pending", "failed"] {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET preparation_state=?1", [state])
                .unwrap();
            assert!(current_progress(&db).unwrap().is_none());
            assert!(!clear_failed_context_lines(&db, id).unwrap());
            assert!(load_chunk_rows(&db, id).unwrap().1.is_empty());
            assert!(preview()["chunks"].as_array().unwrap().is_empty());
            let secrets = Secrets::init_in_memory().unwrap();
            let outcome = resolve_context_line(app.handle(), &db, &secrets, &[], "old", None)
                .await
                .unwrap();
            assert!(matches!(outcome, ContextLineOutcome::NotAsked));
        }
        let preserved: String = db
            .reader()
            .query_row(
                "SELECT text FROM book_chunks WHERE id='old' AND context_line=''",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(preserved, "A unique old passage.");
        TEST_REPAIR.set(false);
    }

    async fn read_http_json_body(stream: &mut tokio::net::TcpStream) -> Option<serde_json::Value> {
        use tokio::io::AsyncReadExt;
        let mut request = Vec::new();
        let mut buffer = [0u8; 8192];
        let (head_end, length) = loop {
            let read = stream.read(&mut buffer).await.ok()?;
            if read == 0 {
                return None;
            }
            request.extend_from_slice(&buffer[..read]);
            if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                break (end + 4, length);
            }
        };
        while request.len() < head_end + length {
            let read = stream.read(&mut buffer).await.ok()?;
            if read == 0 {
                return None;
            }
            request.extend_from_slice(&buffer[..read]);
        }
        serde_json::from_slice(&request[head_end..head_end + length]).ok()
    }

    fn anthropic_sse_reply(text: &str, stop_reason: &str) -> String {
        let mut events =
            vec![r#"{"type":"message_start","message":{"usage":{"input_tokens":12}}}"#.to_string()];
        if !text.is_empty() {
            events.push(format!(
                r#"{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":{text:?}}}}}"#
            ));
        }
        events.push(format!(
            r#"{{"type":"message_delta","delta":{{"stop_reason":{stop_reason:?}}},"usage":{{"output_tokens":4}}}}"#
        ));
        events.push(r#"{"type":"message_stop"}"#.to_string());
        events
            .iter()
            .map(|data| format!("data: {data}\n\n"))
            .collect()
    }

    #[tokio::test]
    async fn first_chunk_of_each_section_persists_before_remaining_chunks_run_concurrently() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        };
        use tokio::io::AsyncWriteExt;

        let _turn = lock_context_run_for_test().await;

        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        insert_test_book_and_chunks(
            &db,
            "book-warm",
            &[
                (0, 0, "s0-c0", "S0_FIRST"),
                (0, 1, "s0-c1", "S0_REST_A"),
                (0, 2, "s0-c2", "S0_REST_B"),
                (1, 3, "s1-c0", "S1_FIRST"),
                (1, 4, "s1-c1", "S1_REST_A"),
                (1, 5, "s1-c2", "S1_REST_B"),
            ],
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let db_check = db.clone();
        let s0_barrier = Arc::new(tokio::sync::Barrier::new(2));
        let s1_barrier = Arc::new(tokio::sync::Barrier::new(2));
        let violations = Arc::new(Mutex::new(Vec::<String>::new()));
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let in_flight = Arc::new(AtomicUsize::new(0));

        let violations_srv = Arc::clone(&violations);
        let max_in_flight_srv = Arc::clone(&max_in_flight);
        let in_flight_srv = Arc::clone(&in_flight);
        let s0_barrier_srv = Arc::clone(&s0_barrier);
        let s1_barrier_srv = Arc::clone(&s1_barrier);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let db_check = db_check.clone();
                let violations = Arc::clone(&violations_srv);
                let max_in_flight = Arc::clone(&max_in_flight_srv);
                let in_flight = Arc::clone(&in_flight_srv);
                let s0_barrier = Arc::clone(&s0_barrier_srv);
                let s1_barrier = Arc::clone(&s1_barrier_srv);
                tokio::spawn(async move {
                    let Some(body) = read_http_json_body(&mut stream).await else {
                        return;
                    };
                    let now_in_flight = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    max_in_flight.fetch_max(now_in_flight, Ordering::SeqCst);

                    let passage = body["messages"]
                        .as_array()
                        .and_then(|arr| arr.last())
                        .and_then(|msg| msg["content"].as_str())
                        .unwrap_or_default()
                        .to_string();

                    let check_persisted = |first_id: &str| {
                        let stored: Option<String> = db_check
                            .reader()
                            .query_row(
                                "SELECT context_line FROM book_chunks WHERE id = ?1",
                                params![first_id],
                                |row| row.get(0),
                            )
                            .unwrap_or(None);
                        if stored.as_deref() != Some("Warmup locator") {
                            violations.lock().unwrap().push(format!(
                                "first chunk {first_id} not persisted before concurrent request ({passage:?}): {stored:?}"
                            ));
                        }
                    };

                    if passage.contains("S0_FIRST") || passage.contains("S1_FIRST") {
                        if now_in_flight != 1 {
                            violations.lock().unwrap().push(format!(
                                "warmup chunk ran with in_flight={now_in_flight}: {passage:?}"
                            ));
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    } else if passage.contains("S0_REST_") {
                        check_persisted("s0-c0");
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(2),
                            s0_barrier.wait(),
                        )
                        .await;
                    } else if passage.contains("S1_REST_") {
                        check_persisted("s1-c0");
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(2),
                            s1_barrier.wait(),
                        )
                        .await;
                    }

                    in_flight.fetch_sub(1, Ordering::SeqCst);
                    let reply = "data: {\"choices\":[{\"delta\":{\"content\":\"Warmup locator\"}}]}\n\ndata: [DONE]\n\n";
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                        reply.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });

        let profile = router::create_profile_with_api_mode(
            &db,
            "Fake".into(),
            "custom".into(),
            "api_key".into(),
            Some(base),
            "chat_completions".into(),
            "model-a".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".into(),
            "secret".into(),
        )
        .unwrap();

        let (book_title, rows) = load_chunk_rows(&db, "book-warm").unwrap();
        let mut sections: std::collections::BTreeMap<i64, Vec<&ChunkRow>> =
            std::collections::BTreeMap::new();
        for row in &rows {
            sections.entry(row.section_index).or_default().push(row);
        }
        let prefixes: std::collections::BTreeMap<i64, String> = sections
            .iter()
            .map(|(index, section_rows)| (*index, chapter_prefix(section_rows)))
            .collect();
        let tasks: Vec<ContextLineTask> = rows
            .iter()
            .map(|row| {
                let header = section_header(&book_title, row.section_title.as_deref());
                let messages = context_line_messages(
                    &header,
                    prefixes.get(&row.section_index).unwrap(),
                    sections.get(&row.section_index).unwrap(),
                    row,
                );
                ContextLineTask {
                    section_index: row.section_index,
                    chunk_id: row.id.clone(),
                    messages,
                    key: None,
                }
            })
            .collect();

        let app = tauri::test::mock_app();
        let mut done = 0usize;
        run_context_line_tasks(
            app.handle(),
            &db,
            &secrets,
            "book-warm",
            &profile.id,
            4,
            tasks,
            rows.len(),
            &mut done,
            None,
        )
        .await
        .unwrap();

        assert_eq!(done, 6);
        assert!(
            violations.lock().unwrap().is_empty(),
            "ordering violations: {:?}",
            *violations.lock().unwrap()
        );
        assert!(
            max_in_flight.load(Ordering::SeqCst) >= 2,
            "post-warmup chunks in a section must run concurrently"
        );
    }

    #[tokio::test]
    async fn a_pause_keeps_every_answer_that_is_on_its_way() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt;

        let _turn = lock_context_run_for_test().await;
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let ids: Vec<String> = (0..150).map(|n| format!("c{n}")).collect();
        let chunks: Vec<_> =
            ids.iter().zip(0..).map(|(id, n)| (n / 140, n, id.as_str(), id.as_str())).collect();
        insert_test_book_and_chunks(&db, "book-pause", &chunks);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let served = Arc::clone(&calls);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let served = Arc::clone(&served);
                tokio::spawn(async move {
                    if read_http_json_body(&mut stream).await.is_none() {
                        return;
                    }
                    // The later ones take longer: many are out at the pause.
                    let nth = served.fetch_add(1, Ordering::SeqCst) as u64;
                    tokio::time::sleep(std::time::Duration::from_millis(10 * nth)).await;
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{ANSWER}",
                        ANSWER.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        let profile = router::create_profile_with_api_mode(
            &db, "Fake".into(), "custom".into(), "api_key".into(), Some(base),
            "chat_completions".into(), "model-a".into(), 0.2, None, false, None, true,
        )
        .unwrap();
        router::add_credential(&db, &secrets, profile.id.clone(), "Key".into(), "secret".into())
            .unwrap();
        let tasks = chunks
            .iter()
            .map(|(section, _, id, text)| ContextLineTask {
                section_index: *section,
                chunk_id: id.to_string(),
                messages: user_messages("h", "p", "w", text),
                key: None,
            })
            .collect();

        let app = tauri::test::mock_app();
        let (pause, paused) = tokio::sync::watch::channel(false);
        let mut done = 0;
        let run = run_context_line_tasks(
            app.handle(), &db, &secrets, "book-pause", &profile.id, 16, tasks, 150, &mut done, None,
        );
        let press = async {
            while calls.load(Ordering::SeqCst) < 20 {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            pause.send_replace(true);
        };
        let (left, ()) = tokio::join!(crate::ai::pause::scope(paused, run), press);
        assert!(left.unwrap().is_some());
        let sent = calls.load(Ordering::SeqCst);
        assert!((20..=36).contains(&sent), "{sent} sent");
        assert_eq!(done, sent, "each one paid for has its line");
    }

    #[test]
    fn requests_that_fail_together_are_one_round() {
        let start = Instant::now();
        let at = |ms: u64| start + std::time::Duration::from_millis(ms);
        let mut streak = FailureStreak::default();
        for _ in 0..64 {
            assert!(!streak.failed(at(0), at(100)));
        }
        assert_eq!(streak.rounds, 1);
        for round in 1..CONTEXT_LINE_FAILURE_BUDGET as u64 {
            let gave_up = streak.failed(at(round * 1_000), at(round * 1_000 + 100));
            assert_eq!(gave_up, round + 1 == CONTEXT_LINE_FAILURE_BUDGET as u64);
        }
        streak.answered();
        assert!(!streak.failed(at(9_000), at(9_100)));
    }

    const ANSWER: &str = "data: {\"choices\":[{\"delta\":{\"content\":\"Elizabeth at Longbourn\"}}]}\n\ndata: [DONE]\n\n";
    const REFUSAL: &str = "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"content_filter\"}]}\n\ndata: [DONE]\n\n";

    /// `reply(n)` is what the n-th request (from 0) gets; `None` cuts the
    /// connection after its headers. Returns the requests seen too. Requests 1 to 8 wait for each other, so they fail as one.
    async fn run_against(
        db: &Db,
        book_id: &str,
        reply: fn(usize) -> Option<&'static str>,
    ) -> (AppResult<Option<AppError>>, usize) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(AtomicUsize::new(0));
        let together = Arc::new(tokio::sync::Barrier::new(8));
        let server_seen = Arc::clone(&seen);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let (seen, together) = (Arc::clone(&server_seen), Arc::clone(&together));
                tokio::spawn(async move {
                    if read_http_json_body(&mut stream).await.is_none() {
                        return;
                    }
                    let n = seen.fetch_add(1, Ordering::SeqCst);
                    if (1..=8).contains(&n) {
                        let wait = std::time::Duration::from_secs(2);
                        let _ = tokio::time::timeout(wait, together.wait()).await;
                    }
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        reply(n).unwrap_or(ANSWER).len()
                    );
                    let _ = stream.write_all(head.as_bytes()).await;
                    if let Some(reply) = reply(n) {
                        let _ = stream.write_all(reply.as_bytes()).await;
                    }
                });
            }
        });
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = router::create_profile_with_api_mode(
            db,
            "Fake".into(),
            "custom".into(),
            "api_key".into(),
            Some(base),
            "chat_completions".into(),
            "model-a".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(db, &secrets, profile.id.clone(), "Key".into(), "secret".into())
            .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![router::BACKGROUND_PROFILE_KEY, &profile.id],
            )
            .unwrap();
        let app = tauri::test::mock_app();
        // `ensure_context_lines` sends one at a time to a local address, which
        // the fake is; the cloud path runs side by side.
        let tasks: Vec<ContextLineTask> = load_chunk_rows(db, book_id)
            .unwrap()
            .1
            .iter()
            .map(|row| ContextLineTask {
                section_index: row.section_index,
                chunk_id: row.id.clone(),
                messages: user_messages("Title: Test", "", "", &row.text),
                key: None,
            })
            .collect();
        let total = tasks.len();
        let outcome = run_context_line_tasks(
            app.handle(),
            db,
            &secrets,
            book_id,
            &profile.id,
            16,
            tasks,
            total,
            &mut 0,
            None,
        )
        .await;
        (outcome, seen.load(Ordering::SeqCst))
    }

    fn insert_long_section(db: &Db, book_id: &str, chunks: i64) {
        let ids: Vec<String> = (0..chunks).map(|n| format!("{book_id}-{n}")).collect();
        let rows: Vec<(i64, i64, &str, &str)> = ids
            .iter()
            .enumerate()
            .map(|(n, id)| (0, n as i64, id.as_str(), "She was silent."))
            .collect();
        insert_test_book_and_chunks(db, book_id, &rows);
    }

    /// One passage a section, so requests go out one after another.
    fn insert_short_sections(db: &Db, book_id: &str, sections: i64) {
        let ids: Vec<String> = (0..sections).map(|n| format!("{book_id}-{n}")).collect();
        let rows: Vec<(i64, i64, &str, &str)> = ids
            .iter()
            .enumerate()
            .map(|(n, id)| (n as i64, n as i64, id.as_str(), "She was silent."))
            .collect();
        insert_test_book_and_chunks(db, book_id, &rows);
    }

    fn unwritten(db: &Db) -> i64 {
        db.reader()
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NULL",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[tokio::test]
    async fn one_dropped_connection_costs_its_chunks_and_not_the_book() {
        let _turn = lock_context_run_for_test().await;
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        insert_long_section(&db, "dropped", 30);
        let (outcome, _) = run_against(&db, "dropped", |n| {
            (!(1..=8).contains(&n)).then_some(ANSWER)
        })
        .await;
        let left = outcome.expect("one drop must not end the pass");
        assert_eq!(unwritten(&db), 8);
        assert_eq!(router::route_failure_kind(&left.unwrap()), Some("interrupted"));
    }

    #[tokio::test]
    async fn a_service_that_never_answers_ends_the_pass_with_its_own_reason() {
        let _turn = lock_context_run_for_test().await;
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        insert_short_sections(&db, "down", 12);
        let (outcome, asked) = run_against(&db, "down", |_| None).await;
        let error = outcome.expect_err("a service that is down ends the pass");
        assert_eq!(asked, CONTEXT_LINE_FAILURE_BUDGET);
        assert_eq!(router::route_failure_kind(&error), Some("interrupted"));
        assert_eq!(unwritten(&db), 12);
    }

    #[tokio::test]
    async fn refused_passages_are_asked_once_and_the_rest_are_written() {
        let _turn = lock_context_run_for_test().await;
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        insert_short_sections(&db, "refused", 12);
        let (outcome, asked) = run_against(&db, "refused", |n| {
            Some(if n < 8 { REFUSAL } else { ANSWER })
        })
        .await;
        let left = outcome.expect("refused passages must not end the pass");
        assert_eq!(router::route_failure_kind(&left.unwrap()), Some("policy"));
        assert_eq!(asked, 12, "a refusal is not worth paying for twice");
        assert_eq!(unwritten(&db), 8);
    }

    #[tokio::test]
    async fn blank_retry_asks_again_and_keeps_the_released_cache_key() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let _turn = lock_context_run_for_test().await;

        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        insert_test_book_and_chunks(&db, "book-blank", &[(0, 0, "b0", "She walked silently.")]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen_max_tokens = Arc::new(Mutex::new(Vec::<u64>::new()));
        let seen_srv = Arc::clone(&seen_max_tokens);
        tokio::spawn(async move {
            let mut count = 0usize;
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let Some(body) = read_http_json_body(&mut stream).await else {
                    continue;
                };
                seen_srv
                    .lock()
                    .unwrap()
                    .push(body["max_tokens"].as_u64().unwrap_or(0));
                count += 1;
                let reply = if count == 1 {
                    // Cleans down to "" in `clean_context_line`, triggering blank retry.
                    anthropic_sse_reply("\"\"", "end_turn")
                } else {
                    anthropic_sse_reply("Elizabeth walking alone at Longbourn", "end_turn")
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });

        let profile = router::create_profile(
            &db,
            "Anthropic Fake".into(),
            "anthropic".into(),
            "api_key".into(),
            Some(base),
            "claude-haiku-4-5".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".into(),
            "sk-ant-test".into(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![router::BACKGROUND_PROFILE_KEY, &profile.id],
            )
            .unwrap();

        let (book_title, rows) = load_chunk_rows(&db, "book-blank").unwrap();
        let section_rows: Vec<&ChunkRow> = rows.iter().collect();
        let expected_messages = context_line_messages(
            &section_header(&book_title, rows[0].section_title.as_deref()),
            &chapter_prefix(&section_rows),
            &section_rows,
            &rows[0],
        );
        let expected_first_sha =
            paid::input_sha256(&expected_messages, Some(CONTEXT_LINE_KEY_MAX_TOKENS));

        let app = tauri::test::mock_app();
        ensure_context_lines(app.handle(), &db, &secrets, "book-blank", None)
            .await
            .unwrap();

        assert_eq!(*seen_max_tokens.lock().unwrap(), vec![2_000, 2_000]);
        let (stored_line, stored_sha): (String, String) = db
            .reader()
            .query_row(
                "SELECT context_line, context_input_sha256 FROM book_chunks WHERE id = 'b0'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored_line, "Elizabeth walking alone at Longbourn");
        assert_eq!(
            stored_sha, expected_first_sha,
            "raising the cap must not orphan answers cached under the released one"
        );

        // Clearing context_line and rerunning must reuse ai_result_cache with zero provider calls.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE book_chunks SET context_line = NULL WHERE id = 'b0'",
                [],
            )
            .unwrap();
        ensure_context_lines(app.handle(), &db, &secrets, "book-blank", None)
            .await
            .unwrap();
        assert_eq!(
            seen_max_tokens.lock().unwrap().len(),
            2,
            "second run must hit ai_result_cache without calling the provider again"
        );
    }

    #[tokio::test]
    async fn a_truncated_anthropic_response_is_asked_again() {
        use std::sync::{Arc, Mutex};
        use tokio::io::AsyncWriteExt;

        let _turn = lock_context_run_for_test().await;

        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        insert_test_book_and_chunks(&db, "book-trunc", &[(0, 0, "t0", "He stood in silence.")]);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen_max_tokens = Arc::new(Mutex::new(Vec::<u64>::new()));
        let seen_srv = Arc::clone(&seen_max_tokens);
        tokio::spawn(async move {
            let mut count = 0usize;
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let Some(body) = read_http_json_body(&mut stream).await else {
                    continue;
                };
                seen_srv
                    .lock()
                    .unwrap()
                    .push(body["max_tokens"].as_u64().unwrap_or(0));
                count += 1;
                let reply = if count == 1 {
                    anthropic_sse_reply("Darcy", "max_tokens")
                } else {
                    anthropic_sse_reply("Darcy awaiting Elizabeth at Pemberley", "end_turn")
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });

        let profile = router::create_profile(
            &db,
            "Anthropic Fake".into(),
            "anthropic".into(),
            "api_key".into(),
            Some(base),
            "claude-haiku-4-5".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".into(),
            "sk-ant-test".into(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![router::BACKGROUND_PROFILE_KEY, &profile.id],
            )
            .unwrap();

        let app = tauri::test::mock_app();
        ensure_context_lines(app.handle(), &db, &secrets, "book-trunc", None)
            .await
            .unwrap();

        assert_eq!(*seen_max_tokens.lock().unwrap(), vec![2_000, 2_000]);
        let stored: String = db
            .reader()
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 't0'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, "Darcy awaiting Elizabeth at Pemberley");
    }

    #[tokio::test]
    async fn ensure_context_lines_auto_uses_local_model_when_background_unset_and_skips_cloud_only()
    {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::AsyncWriteExt;

        let _turn = lock_context_run_for_test().await;

        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        insert_test_book_and_chunks(&db, "book-p2", &[(0, 0, "p2-0", "He bowed politely.")]);

        // Cloud chat model configured, no background model selected -> must refuse.
        let cloud = router::create_profile(
            &db,
            "Cloud Chat".into(),
            "openai".into(),
            "api_key".into(),
            Some("https://api.openai.com/v1".into()),
            "gpt-5".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(
            &db,
            &secrets,
            cloud.id.clone(),
            "Key".into(),
            "sk-cloud".into(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![router::DISCUSSION_PROFILE_KEY, &cloud.id],
            )
            .unwrap();

        let app = tauri::test::mock_app();
        let err = ensure_context_lines(app.handle(), &db, &secrets, "book-p2", None)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("AI_BACKGROUND_NOT_CONFIGURED"), "{err}");

        // Adding an enabled local Ollama profile auto-runs C5a without touching cloud.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let local_hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&local_hits);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let Some(_) = read_http_json_body(&mut stream).await else {
                    continue;
                };
                hits_srv.fetch_add(1, Ordering::SeqCst);
                let reply = "data: {\"choices\":[{\"delta\":{\"content\":\"Mr. Bingley at Netherfield\"}}]}\n\ndata: [DONE]\n\n";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                    reply.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        router::create_profile(
            &db,
            "Local Ollama".into(),
            "ollama".into(),
            "api_key".into(),
            Some(base),
            "qwen3:8b".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();

        ensure_context_lines(app.handle(), &db, &secrets, "book-p2", None)
            .await
            .unwrap();
        assert_eq!(local_hits.load(Ordering::SeqCst), 1);
        let (stored_line, stored_model): (String, String) = db
            .reader()
            .query_row(
                "SELECT context_line, context_model FROM book_chunks WHERE id = 'p2-0'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored_line, "Mr. Bingley at Netherfield");
        assert_eq!(stored_model, "qwen3:8b");
    }
}
