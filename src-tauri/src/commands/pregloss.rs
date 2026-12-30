//! English-book preglossing: words Lantern annotates ahead of time.
//!
//! One chapter at a time, split into a few-thousand-token chunks, each chunk
//! sent once to the reader's own model and cached on this device keyed by the
//! chunk's content hash and the prompt version. The model returns a superset
//! — every candidate that might be worth a gloss, tagged with why — and the
//! reader-side filter (frequency prior + the reader's own "I know this"
//! feedback) picks what to draw. So a change of level or a tap on "I know
//! this" is a local re-filter, never another call.
//!
//! The model only answers what word frequency cannot: the meaning *in this
//! sentence*, uncommon senses of common words, and idioms. Whether a plain
//! word is hard is the local prior's job (see docs/impls/archive/mixed-reading-pregloss.md).
//!
//! Every item must quote text that is really in its chunk; anything the
//! model invents is dropped before it reaches the cache.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Runtime, State};

use crate::ai::grounding::chunk::estimate_tokens;
use crate::ai::grounding::extract::{block_stream_starts, BlockText, SectionText};
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::commands::ai::learner::{cefr_rank, LearnerSettings, CEFR_LEVELS};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss_select::{visible_for, VisiblePregloss};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// Auto-analysis job id and `ai_usage_records.feature` tag. Ships off; the
/// reader turns it on with the pregloss switch.
pub const JOB_ID: &str = "pregloss";
/// Bump whenever the prompt or the item schema changes: old rows stop
/// matching and are regenerated on the next read instead of being replayed.
pub const PROMPT_VERSION: i64 = 1;
/// Small enough to stay far below the long-prompt price step and to show the
/// first glosses quickly; large enough that the fixed prompt is a minor cost.
pub const CHUNK_TOKEN_BUDGET: usize = 2_500;
/// Room for a passage dense with hard words: at 4,000 some answers were cut off,
/// and a cut answer is thrown away and paid for again at the next opening.
const MAX_OUTPUT_TOKENS: u32 = 8_000;
/// Longest gloss kept, in chars. The prompt asks for at most eight 汉字; a
/// little slack, then drop rather than truncate mid-word.
const MAX_GLOSS_CHARS: usize = 12;
/// The English gloss is asked for in at most four words.
pub(crate) const MAX_ENGLISH_GLOSS_CHARS: usize = 32;
pub(crate) const MAX_QUOTE_CHARS: usize = 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreglossChunk {
    pub text: String,
    pub hash: String,
    pub char_start: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PreglossKind {
    /// A word the reader probably has not met.
    NewWord,
    /// A common word used in an uncommon sense here.
    RareSense,
    /// An idiom or phrasal verb whose parts do not add up to its meaning.
    Idiom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreglossItem {
    /// Exact text in the chunk, used to place the gloss on the page.
    pub quote: String,
    pub lemma: String,
    pub kind: PreglossKind,
    /// CEFR level this sense needs: A1..C2.
    pub level: String,
    /// Whether the sentence is hard to follow without it.
    pub key: bool,
    /// Short Chinese meaning in this sentence.
    pub gloss: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreglossChunkResult {
    pub char_start: Option<i64>,
    pub items: Vec<PreglossItem>,
}

fn chunk_hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Splits a section's blocks into chunks in reading order. Blocks are never
/// split; a block larger than the budget gets a chunk of its own.
pub fn chunk_section(blocks: &[BlockText], budget: usize) -> Vec<PreglossChunk> {
    let mut chunks = Vec::new();
    let mut text = String::new();
    let mut start: Option<i64> = None;
    let mut used = 0usize;
    let mut flush = |text: &mut String, start: &mut Option<i64>, used: &mut usize| {
        if !text.trim().is_empty() {
            chunks.push(PreglossChunk {
                hash: chunk_hash(text),
                text: std::mem::take(text),
                char_start: start.take(),
            });
        }
        text.clear();
        *start = None;
        *used = 0;
    };
    let block_starts = block_stream_starts(blocks);
    for (block, block_start) in blocks.iter().zip(block_starts) {
        let trimmed = block.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let size = estimate_tokens(trimmed);
        if !text.is_empty() && used.saturating_add(size) > budget {
            flush(&mut text, &mut start, &mut used);
        }
        if text.is_empty() {
            start = block_start;
        } else {
            text.push_str("\n\n");
        }
        text.push_str(trimmed);
        used = used.saturating_add(size);
    }
    flush(&mut text, &mut start, &mut used);
    chunks
}

/// The prompt as a reader with default settings (Chinese, B1) gets it.
#[cfg(test)]
pub fn prompt(chunk: &PreglossChunk) -> Vec<ChatMessage> {
    prompt_for(chunk, &LearnerSettings::default())
}

/// The level the model lists candidates from. For a reader at B1 or above,
/// B1 is a superset on purpose: the local filter (`pregloss_select`) drops
/// what they know, so a change of level never costs another call. It only
/// filters what the model listed, so a reader below B1 would never see the
/// B1 words; their list starts at their own level.
pub(crate) fn superset_level(learner: &LearnerSettings) -> &'static str {
    CEFR_LEVELS[cefr_rank(&learner.cefr).min(cefr_rank("B1"))]
}

/// What besides the chunk's text changes the answer: the gloss language and
/// the superset level. `None` for Chinese glosses from B1, the rows every
/// cache written before this existed holds, so they stay readable.
pub(crate) fn cache_variant(learner: &LearnerSettings) -> Option<String> {
    let language = if learner.explains_in_english() {
        "en"
    } else {
        "zh"
    };
    let level = superset_level(learner);
    (language != "zh" || level != "B1").then(|| format!("{language}-{level}"))
}

/// A chunk's cache key under a variant: its content hash, prefixed by the
/// variant when there is one. Shared with `sentence_gloss`.
pub(crate) fn variant_hash(hash: &str, variant: Option<&str>) -> String {
    match variant {
        Some(variant) => format!("{variant}:{hash}"),
        None => hash.to_string(),
    }
}

/// Whether a stored cache key belongs to this variant.
pub(crate) fn in_variant(stored: &str, variant: Option<&str>) -> bool {
    match (stored.split_once(':'), variant) {
        (None, None) => true,
        (Some((tag, _)), Some(variant)) => tag == variant,
        _ => false,
    }
}

pub(crate) fn prompt_for(chunk: &PreglossChunk, learner: &LearnerSettings) -> Vec<ChatMessage> {
    let level = superset_level(learner);
    let above = CEFR_LEVELS[cefr_rank(level) + 1];
    let article = if level.starts_with('A') { "an" } else { "a" };
    let gloss = if learner.explains_in_english() {
        "its meaning in this sentence in simple English, at most 4 words"
    } else {
        "its meaning in this sentence in Simplified Chinese, at most 8 characters"
    };
    let reader = learner.reader();
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: format!(
                "You prepare reading glosses for {reader} reading an English book. \
                From the passage, list every word or phrase that {article} {level}-level reader \
                might not understand in this sentence, and be generous: the app filters your \
                list against the reader's own level later, so include anything at {above} or \
                above. Skip proper names. Also include common words used in an uncommon sense \
                here, and idioms or phrasal verbs whose meaning is not the sum of their parts; \
                skip common words used in their common sense. Respond with only a JSON object, \
                no prose, no markdown fences: {{\"items\": [{{\"quote\": <the exact text as it \
                appears in the passage, copied character for character>, \"lemma\": <dictionary \
                form>, \"kind\": \"new_word\" | \"rare_sense\" | \"idiom\", \"level\": <CEFR \
                level this sense needs, A1-C2>, \"key\": <true if the sentence is hard to follow \
                without it>, \"gloss\": <{gloss}>}}]}}. List each quote once, the first time \
                it appears."
            ),
        },
        ChatMessage {
            role: "user".to_string(),
            content: chunk.text.clone(),
        },
    ]
}

pub(crate) fn strip_code_fence(text: &str) -> &str {
    let trimmed = text.trim();
    let Some(after_open) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    let after_open = after_open
        .strip_prefix("json")
        .unwrap_or(after_open)
        .trim_start_matches(['\n', '\r']);
    after_open.strip_suffix("```").unwrap_or(after_open).trim()
}

#[derive(Deserialize)]
struct RawItem {
    #[serde(default)]
    quote: Option<String>,
    #[serde(default)]
    lemma: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    level: Option<String>,
    #[serde(default)]
    key: Option<bool>,
    #[serde(default)]
    gloss: Option<String>,
}

#[derive(Deserialize)]
struct RawEnvelope {
    items: Vec<RawItem>,
}

pub(crate) fn clean(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|value| !value.is_empty())
}

fn parse_kind(value: &str) -> Option<PreglossKind> {
    match value {
        "new_word" => Some(PreglossKind::NewWord),
        "rare_sense" => Some(PreglossKind::RareSense),
        "idiom" => Some(PreglossKind::Idiom),
        _ => None,
    }
}

pub(crate) fn parse_level(value: &str) -> Option<String> {
    let upper = value.trim().to_ascii_uppercase();
    ["A1", "A2", "B1", "B2", "C1", "C2"]
        .contains(&upper.as_str())
        .then_some(upper)
}

/// Parses one chunk's response. A malformed item is dropped, never the whole
/// response; an item whose quote is not literally in the chunk is dropped
/// because it could not be placed on the page anyway and is a sign the model
/// made it up. Duplicate quotes keep the first.
#[cfg(test)]
pub fn parse_items(response: &str, chunk_text: &str) -> Vec<PreglossItem> {
    parse_items_for(response, chunk_text, false)
}

/// Parses one chunk's response, distinguishing a valid JSON envelope (including
/// an empty `{"items": []}`) from unparseable output (`None`).
fn try_parse_items_for(
    response: &str,
    chunk_text: &str,
    english: bool,
) -> Option<Vec<PreglossItem>> {
    let max_gloss = if english {
        MAX_ENGLISH_GLOSS_CHARS
    } else {
        MAX_GLOSS_CHARS
    };
    let envelope = serde_json::from_str::<RawEnvelope>(strip_code_fence(response)).ok()?;
    let mut seen = HashSet::new();
    Some(
        envelope
            .items
            .into_iter()
            .filter_map(|raw| {
                let quote = clean(raw.quote)?;
                if quote.chars().count() > MAX_QUOTE_CHARS || !chunk_text.contains(&quote) {
                    return None;
                }
                let gloss = clean(raw.gloss)?;
                if gloss.chars().count() > max_gloss {
                    return None;
                }
                let item = PreglossItem {
                    lemma: clean(raw.lemma).unwrap_or_else(|| quote.to_lowercase()),
                    kind: parse_kind(raw.kind.as_deref()?.trim())?,
                    level: parse_level(raw.level.as_deref()?)?,
                    key: raw.key.unwrap_or(false),
                    gloss,
                    quote,
                };
                seen.insert(item.quote.to_lowercase()).then_some(item)
            })
            .collect(),
    )
}

/// As [`parse_items`], for glosses asked in English when `english`.
#[cfg(test)]
pub(crate) fn parse_items_for(
    response: &str,
    chunk_text: &str,
    english: bool,
) -> Vec<PreglossItem> {
    try_parse_items_for(response, chunk_text, english).unwrap_or_default()
}

#[derive(Hash, PartialEq, Eq)]
struct ChunkJobKey {
    database: usize,
    book_id: String,
    section_index: i64,
    chunk_hash: String,
}

fn chunk_in_flight_lock(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunk_hash: &str,
) -> Arc<tokio::sync::Mutex<()>> {
    type Jobs = HashMap<ChunkJobKey, Weak<tokio::sync::Mutex<()>>>;
    static JOBS: OnceLock<Mutex<Jobs>> = OnceLock::new();
    let mut jobs = JOBS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.retain(|_, job| job.strong_count() > 0);
    let key = ChunkJobKey {
        database: Arc::as_ptr(&db.conn) as usize,
        book_id: book_id.to_string(),
        section_index,
        chunk_hash: chunk_hash.to_string(),
    };
    if let Some(job) = jobs.get(&key).and_then(Weak::upgrade) {
        return job;
    }
    let job = Arc::new(tokio::sync::Mutex::new(()));
    jobs.insert(key, Arc::downgrade(&job));
    job
}

fn cached(
    conn: &rusqlite::Connection,
    book_id: &str,
    section_index: i64,
    hash: &str,
) -> AppResult<Option<(Vec<PreglossItem>, Option<i64>)>> {
    let row: Option<(String, Option<i64>)> = conn
        .query_row(
            "SELECT items_json, chunk_char_start FROM pregloss_cache
             WHERE book_id = ?1 AND section_index = ?2 AND chunk_hash = ?3 AND prompt_version = ?4",
            params![book_id, section_index, hash, PROMPT_VERSION],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(row.and_then(|(json, char_start)| {
        serde_json::from_str(&json)
            .ok()
            .map(|items| (items, char_start))
    }))
}

fn backfill_char_start(
    conn: &rusqlite::Connection,
    book_id: &str,
    section_index: i64,
    hash: &str,
    char_start: i64,
) -> AppResult<()> {
    conn.execute(
        "UPDATE pregloss_cache
         SET chunk_char_start = ?5
         WHERE book_id = ?1 AND section_index = ?2 AND chunk_hash = ?3 AND prompt_version = ?4
           AND chunk_char_start IS NULL",
        params![book_id, section_index, hash, PROMPT_VERSION, char_start],
    )?;
    Ok(())
}

fn store(
    conn: &rusqlite::Connection,
    book_id: &str,
    section_index: i64,
    chunk: &PreglossChunk,
    hash: &str,
    items: &[PreglossItem],
) -> AppResult<()> {
    let json = serde_json::to_string(items).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO pregloss_cache
           (book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(book_id, section_index, chunk_hash, prompt_version)
         DO UPDATE SET items_json = ?6, chunk_char_start = ?5, created_at = ?7, from_sync = 0",
        params![
            book_id,
            section_index,
            hash,
            PROMPT_VERSION,
            chunk.char_start,
            json,
            crate::time::now_ms()
        ],
    )?;
    Ok(())
}

/// Returns every chunk's items, calling `complete` only for chunks that are
/// not cached yet. Concurrent requests for the same chunk coalesce behind an
/// in-flight lock so background analysis and foreground opening never pay
/// twice. A failed or unparseable call is not cached, while a valid empty
/// answer (`{"items": []}`) is cached so plain chapters do not re-spend tokens.
pub async fn ensure_chunks<F, Fut>(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
    mut complete: F,
) -> AppResult<Vec<PreglossChunkResult>>
where
    F: FnMut(Vec<ChatMessage>) -> Fut,
    Fut: Future<Output = AppResult<String>>,
{
    let learner = LearnerSettings::load(db);
    let variant = cache_variant(&learner);
    let english = learner.explains_in_english();
    let mut results = Vec::with_capacity(chunks.len());
    for chunk in chunks {
        let hash = variant_hash(&chunk.hash, variant.as_deref());
        let hit = {
            let conn = db.reader();
            cached(&conn, book_id, section_index, &hash)?
        };
        let items = match hit {
            Some((items, stored_char_start)) => {
                if stored_char_start.is_none() {
                    if let Some(char_start) = chunk.char_start {
                        let conn = db
                            .conn
                            .lock()
                            .map_err(|error| AppError::Other(error.to_string()))?;
                        backfill_char_start(&conn, book_id, section_index, &hash, char_start)?;
                    }
                }
                items
            }
            None => {
                let lock = chunk_in_flight_lock(db, book_id, section_index, &hash);
                let _guard = lock.lock().await;
                let hit = {
                    let conn = db.reader();
                    cached(&conn, book_id, section_index, &hash)?
                };
                match hit {
                    Some((items, stored_char_start)) => {
                        if stored_char_start.is_none() {
                            if let Some(char_start) = chunk.char_start {
                                let conn = db
                                    .conn
                                    .lock()
                                    .map_err(|error| AppError::Other(error.to_string()))?;
                                backfill_char_start(
                                    &conn,
                                    book_id,
                                    section_index,
                                    &hash,
                                    char_start,
                                )?;
                            }
                        }
                        items
                    }
                    None => {
                        let parsed = match complete(prompt_for(chunk, &learner)).await {
                            Ok(text) => try_parse_items_for(&text, &chunk.text, english),
                            Err(error) => {
                                log::warn!(
                                    "pregloss: chunk call failed for {book_id}#{section_index}: {error}"
                                );
                                None
                            }
                        };
                        match parsed {
                            Some(items) => {
                                let conn = db
                                    .conn
                                    .lock()
                                    .map_err(|error| AppError::Other(error.to_string()))?;
                                store(&conn, book_id, section_index, chunk, &hash, &items)?;
                                items
                            }
                            None => Vec::new(),
                        }
                    }
                }
            }
        };
        results.push(PreglossChunkResult {
            char_start: chunk.char_start,
            items,
        });
    }
    Ok(results)
}

/// Whether the section's letters are mostly Latin script (an English book).
pub fn mostly_latin(chunks: &[PreglossChunk]) -> bool {
    let (mut latin, mut letters) = (0usize, 0usize);
    for ch in chunks.iter().flat_map(|chunk| chunk.text.chars()) {
        if ch.is_alphabetic() {
            letters += 1;
            if ch.is_ascii_alphabetic() {
                latin += 1;
            }
        }
    }
    letters > 0 && latin * 10 >= letters * 6
}

/// The chunks that overlap `[from, to)` in the book's text, for a caller
/// that only wants part of a long section. A chunk runs from its own start to
/// the next chunk's; a chunk with no known start is always kept, so a
/// window never empties a section it cannot measure. No window keeps all.
pub fn chunks_in_window(
    chunks: Vec<PreglossChunk>,
    from: Option<i64>,
    to: Option<i64>,
) -> Vec<PreglossChunk> {
    if from.is_none() && to.is_none() {
        return chunks;
    }
    let from = from.unwrap_or(i64::MIN);
    let to = to.unwrap_or(i64::MAX);
    let ends: Vec<Option<i64>> = (0..chunks.len())
        .map(|index| chunks.get(index + 1).and_then(|next| next.char_start))
        .collect();
    chunks
        .into_iter()
        .zip(ends)
        .filter(|(chunk, end)| match chunk.char_start {
            None => true,
            Some(start) => start < to && end.unwrap_or(i64::MAX) > from,
        })
        .map(|(chunk, _)| chunk)
        .collect()
}

/// Generates and caches whatever pregloss candidates one section of a book is
/// missing, then returns what to draw there (what `pregloss_visible` would
/// return next), so the reader does not read the section again after asking
/// for it. Refuses to spend anything unless the job is switched on.
///
/// `from_char`/`to_char` narrow a long section to the chunks around where
/// the reader is (plain-text books, where a book without headings is one
/// section). Leaving them out keeps the whole section.
#[tauri::command]
pub async fn pregloss_section<R: Runtime>(
    app: AppHandle<R>,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
    book_id: String,
    section_index: i64,
    from_char: Option<i64>,
    to_char: Option<i64>,
) -> AppResult<Vec<VisiblePregloss>> {
    {
        let conn = db.reader();
        if !crate::commands::auto_analysis::is_enabled(&conn, JOB_ID) {
            return Err(AppError::Other("PREGLOSS_DISABLED".to_string()));
        }
    }
    let source = match resolve_readable_source(&db, &book_id)? {
        BookSource::Ready(source) => source,
        _ => return visible_for(&db, &book_id, section_index),
    };
    let sections: Vec<SectionText> = extract_source_text(&db, &book_id, &source)?;
    let Some(section) = sections
        .iter()
        .find(|section| section.section_index == section_index)
    else {
        return visible_for(&db, &book_id, section_index);
    };
    let chunks = chunks_in_window(
        chunk_section(&section.blocks, CHUNK_TOKEN_BUDGET),
        from_char,
        to_char,
    );
    if count_answers(&db, &book_id, section_index, &chunks)?.0 > 0 {
        crate::sync::ai_notes::lookup::look_first(&app, &db, &book_id).await;
    }
    let calls = CallFailures::default();
    fill_chunks(
        &app,
        &db,
        &secrets,
        &calls,
        &book_id,
        section_index,
        &chunks,
    )
    .await?;
    visible_for(&db, &book_id, section_index)
}

/// What one `fill_chunks` came to. A call that failed is no error of the
/// section's: the chunks around it are answered and kept, and the next pass
/// asks only for what is missing.
#[derive(Debug, Default)]
pub(crate) struct Filled {
    /// The section is in this job's language.
    pub fits: bool,
    /// Further calls would end the same way.
    pub halt: bool,
    /// Why a chunk went without an answer, the reason worth another try first.
    pub error: Option<AppError>,
}

/// Collects the failures of a run's calls, and sends no more of them
/// once every other call would end the same way: the service refuses them
/// all, or could not be reached twice running.
#[derive(Default)]
pub(crate) struct CallFailures(Mutex<Failures>);

#[derive(Default)]
struct Failures {
    error: Option<AppError>,
    refused: bool,
    /// Calls in a row, up to the last one, that reached no service.
    unreached: u32,
}

impl CallFailures {
    fn state(&self) -> std::sync::MutexGuard<'_, Failures> {
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }

    pub(crate) fn check(&self) -> AppResult<()> {
        let state = self.state();
        if state.refused || state.unreached >= 2 {
            return Err(AppError::Other("AI_BATCH_STOPPED".to_string()));
        }
        Ok(())
    }

    pub(crate) fn keep(&self, answer: AppResult<String>) -> AppResult<String> {
        use crate::ai::router;
        let mut state = self.state();
        match &answer {
            Ok(_) => state.unreached = 0,
            Err(error) => {
                state.refused |= router::stops_batch(error);
                if router::route_failure_kind(error) == Some("network") {
                    state.unreached += 1;
                } else {
                    state.unreached = 0;
                }
                if state.error.is_none() || !router::is_about_this_request(error) {
                    state.error = Some(AppError::Other(error.to_string()));
                }
            }
        }
        drop(state);
        answer
    }

    /// What the section just worked on came to. The count of calls that
    /// reached no service goes on into the next one.
    pub(crate) fn section_done(&self) -> Filled {
        Filled {
            fits: true,
            halt: self.check().is_err(),
            error: self.state().error.take(),
        }
    }
}

/// Generates and caches whatever these chunks of one section are missing.
/// `fits` is false when the section is not in this job's language and nothing was
/// asked. Shared by the command and the whole-book run
/// (`commands::shelf_auto_status`); the caller checks the switch.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn fill_chunks<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    calls: &CallFailures,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
) -> AppResult<Filled> {
    if !mostly_latin(chunks) {
        return Ok(Filled::default());
    }
    let (db_ref, secrets_ref) = (db, secrets);
    ensure_chunks(db_ref, book_id, section_index, chunks, |messages| {
        let app = app.clone();
        async move {
            calls.check()?;
            let answer = crate::ai::router::complete_with_failover_cached(
                &app,
                db_ref,
                secrets_ref,
                &messages,
                Some(MAX_OUTPUT_TOKENS),
                crate::ai::router::AiRequestPurpose::BackgroundUtility,
                crate::ai::router::AiRetryMode::Automatic,
                None,
                None,
                "pregloss",
                // Must stay exactly `JOB_ID`: the auto-analysis console
                // totals spend by this tag.
                JOB_ID,
                // System prompt repeats across chunks; each chunk's `user`
                // passage is unique and must not pay cache-write overhead.
                crate::ai::router::PromptCacheMode::SystemOnly,
                None,
            )
            .await
            .map(|completion| completion.text);
            calls.keep(answer)
        }
    })
    .await?;
    Ok(calls.section_done())
}

/// How many of these chunks have no answer yet, and how many have one, as the
/// reader's settings stand now. `(0, 0)` for a section `fill_chunks` skips.
pub(crate) fn count_answers(
    db: &Db,
    book_id: &str,
    section_index: i64,
    chunks: &[PreglossChunk],
) -> AppResult<(i64, i64)> {
    if !mostly_latin(chunks) {
        return Ok((0, 0));
    }
    let learner = LearnerSettings::load(db);
    let variant = cache_variant(&learner);
    let conn = db.reader();
    let (mut missing, mut answered) = (0, 0);
    for chunk in chunks {
        let hash = variant_hash(&chunk.hash, variant.as_deref());
        if cached(&conn, book_id, section_index, &hash)?.is_some() {
            answered += 1;
        } else {
            missing += 1;
        }
    }
    Ok((missing, answered))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calls_stop_after_two_unreached_and_a_passing_drop_halts_nothing() {
        let network = || {
            let text = r#"AI_ROUTE_FAILED {"kind":"network","services":[]}"#;
            Err(AppError::Ai(text.to_string()))
        };
        let calls = CallFailures::default();
        let _ = calls.keep(network());
        assert!(calls.check().is_ok());
        let _ = calls.keep(Ok(String::new()));
        let _ = calls.keep(network());
        assert!(calls.check().is_ok(), "an answer in between starts it over");
        let _ = calls.keep(network());
        assert!(calls.check().is_err());

        // One section's last call was unreached: the next section is still
        // asked, and stops at its first if that is unreached too.
        let calls = CallFailures::default();
        let _ = calls.keep(network());
        let filled = calls.section_done();
        assert!(!filled.halt && filled.error.is_some());
        let _ = calls.keep(network());
        assert!(calls.section_done().halt);
    }

    use std::cell::Cell;
    use tempfile::TempDir;

    fn block(text: &str, start: i64) -> BlockText {
        BlockText {
            text: text.to_string(),
            char_start: Some(start),
            char_end: Some(start + text.chars().count() as i64),
        }
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('book1', 'Test Book', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
            params![now],
        )
        .unwrap();
        drop(conn);
        (dir, db)
    }

    const PASSAGE: &str =
        "His gaunt face was turned toward the window. She would not put up with it.";

    #[test]
    fn chunks_keep_blocks_whole_and_hash_their_text() {
        let blocks = vec![
            block("alpha beta", 0),
            block("   ", 10),
            block("gamma delta", 20),
        ];
        let one = chunk_section(&blocks, 1_000);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].text, "alpha beta\n\ngamma delta");
        assert_eq!(one[0].char_start, Some(0));
        let split = chunk_section(&blocks, 3);
        assert_eq!(split.len(), 2);
        assert_eq!(split[1].char_start, Some(20));
        assert_ne!(split[0].hash, split[1].hash);
        assert_eq!(chunk_section(&blocks, 3)[0].hash, split[0].hash);
    }

    #[test]
    fn parse_keeps_grounded_items_and_drops_inventions() {
        let response = r#"```json
        {"items": [
          {"quote": "gaunt", "lemma": "gaunt", "kind": "new_word", "level": "c1", "key": true, "gloss": "憔悴的"},
          {"quote": "put up with", "lemma": "put up with", "kind": "idiom", "level": "B2", "gloss": "忍受"},
          {"quote": "haggard", "lemma": "haggard", "kind": "new_word", "level": "C1", "gloss": "憔悴"},
          {"quote": "window", "lemma": "window", "kind": "noun", "level": "A1", "gloss": "窗"},
          {"quote": "face", "lemma": "face", "kind": "rare_sense", "level": "Z9", "gloss": "脸"},
          {"quote": "turned", "lemma": "turn", "kind": "rare_sense", "level": "B1", "gloss": "这是一个非常非常长的中文释义"},
          {"quote": "Gaunt", "lemma": "gaunt", "kind": "new_word", "level": "C1", "gloss": "憔悴的"}
        ]}
        ```"#;
        let items = parse_items(response, PASSAGE);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].quote, "gaunt");
        assert_eq!(items[0].level, "C1");
        assert!(items[0].key);
        assert_eq!(items[1].kind, PreglossKind::Idiom);
        assert!(!items[1].key);
    }

    #[test]
    fn unparseable_response_is_empty_not_an_error() {
        assert!(parse_items("sorry, I can't", PASSAGE).is_empty());
        assert!(parse_items("{\"items\": 3}", PASSAGE).is_empty());
    }

    #[test]
    fn second_read_comes_from_the_cache_without_a_call() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Cell::new(0);
        let answer = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","key":true,"gloss":"憔悴的"}]}"#;
        let run = || {
            futures::executor::block_on(ensure_chunks(&db, "book1", 3, &chunks, |messages| {
                calls.set(calls.get() + 1);
                assert_eq!(messages[1].content, PASSAGE);
                async move { Ok(answer.to_string()) }
            }))
            .unwrap()
        };
        let first = run();
        let second = run();
        assert_eq!(calls.get(), 1);
        assert_eq!(first[0].items, second[0].items);
        assert_eq!(second[0].items[0].gloss, "憔悴的");
    }

    #[test]
    fn a_failed_call_is_not_cached() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Cell::new(0);
        for _ in 0..2 {
            let result =
                futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |_| {
                    calls.set(calls.get() + 1);
                    async { Err(AppError::Other("offline".to_string())) }
                }))
                .unwrap();
            assert!(result[0].items.is_empty());
        }
        assert_eq!(calls.get(), 2);
    }

    /// On for a reader who never touched the switch (2026-12-03, reversing
    /// 2026-11-30's "off"), off once they write "false".
    #[test]
    fn the_job_is_on_until_switched_off() {
        let (_dir, db) = setup();
        assert!(crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
        assert!(crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            crate::commands::sentence_gloss::JOB_ID
        ));
        crate::commands::auto_analysis::set_enabled_inner(&db, JOB_ID, false).unwrap();
        assert!(!crate::commands::auto_analysis::is_enabled(
            &db.reader(),
            JOB_ID
        ));
    }

    /// Seeds the app's data dir for the real-app pregloss check
    /// (`scripts/e2e-pregloss.mjs`, `scripts/e2e-pregloss-macos.sh`): an
    /// English EPUB and an English plain-text book, the first-run card done,
    /// pregloss and sentence translations switched on, a Chinese interface,
    /// reader level B1 (so the stand-in's C2 sentences clear the sentence
    /// threshold), and one keyless LM Studio profile — also the background
    /// profile both run on — pointed at `$LANTERN_E2E_AI_URL`, where the
    /// stand-in AI service answers. No real model or API key.
    #[test]
    #[ignore = "run by scripts/e2e-pregloss.mjs and scripts/e2e-pregloss-macos.sh"]
    fn e2e_pregloss_phase() {
        seed_e2e_pregloss("e2e-simulated-ai", "Simulated AI", "e2e-simulated");
    }

    /// Seeds the real-model run of the macOS check
    /// (`LANTERN_E2E_ANTHROPIC_API_KEY=… scripts/e2e-pregloss-macos.sh`): as
    /// `e2e_pregloss_phase`, but the keyless profile points at
    /// scripts/e2e-real-ai-relay.mjs, which alone holds the API key. The
    /// driver tells the two runs apart by this profile's id (the same as
    /// `weave::tests::REAL_PROFILE_ID`).
    #[test]
    #[ignore = "run by scripts/e2e-pregloss-macos.sh with LANTERN_E2E_ANTHROPIC_API_KEY"]
    fn e2e_pregloss_real_phase() {
        seed_e2e_pregloss("e2e-real-relay", "Real model (relay)", "e2e-relay");
    }

    fn seed_e2e_pregloss(profile_id: &str, label: &str, model: &str) {
        let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
        let dir = std::path::PathBuf::from(env("LANTERN_E2E_DIR"));
        let out = std::path::PathBuf::from(env("LANTERN_E2E_OUT"));
        std::fs::create_dir_all(&out).unwrap();
        let db = Db::init(&dir).unwrap();
        let sync = crate::sync::writer::SyncWriter::new("e2e".into());
        let epub =
            crate::commands::books::do_import_epub(&env("LANTERN_E2E_EPUB"), &db, &sync).unwrap();
        let text =
            crate::commands::books::do_import_text(&env("LANTERN_E2E_TEXT"), "txt", &db, &sync)
                .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute("DELETE FROM ai_profiles", []).unwrap();
            conn.execute(
                "INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature, enabled, priority, created_at, updated_at)
                 VALUES (?1, ?2, 'lmstudio', 'api_key', ?3, ?4, 0.3, 1, 0, 0, 0)",
                params![profile_id, label, env("LANTERN_E2E_AI_URL"), model],
            )
            .unwrap();
            crate::commands::e2e_seed::skip_first_run_cards(&conn);
            for (key, value) in [
                ("auto_analysis_enabled_pregloss", "true"),
                ("auto_analysis_enabled_sentence_gloss", "true"),
                ("language", "zh"),
                ("cefr_level", "B1"),
                ("ai_background_profile_id", profile_id),
            ] {
                conn.execute(
                    "INSERT INTO settings (key, value, updated_at, updated_by_device)
                     VALUES (?1, ?2, 0, '')
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![key, value],
                )
                .unwrap();
            }
            assert!(crate::commands::auto_analysis::is_enabled(&conn, JOB_ID));
            assert!(crate::commands::auto_analysis::is_enabled(
                &conn,
                crate::commands::sentence_gloss::JOB_ID
            ));
            let threshold = crate::commands::sentence_gloss::load_threshold(&conn).unwrap();
            assert!(
                threshold < 6.0,
                "C2 must clear the sentence threshold ({threshold})"
            );
        }
        std::fs::write(
            out.join("books.json"),
            serde_json::json!([
                { "id": epub.id, "title": epub.title, "format": epub.format },
                { "id": text.id, "title": text.title, "format": text.format },
            ])
            .to_string(),
        )
        .unwrap();
        println!(
            "e2e: seeded {} and {} with pregloss and sentence translations on",
            epub.id, text.id
        );
    }

    #[test]
    fn a_window_keeps_only_the_chunks_it_overlaps() {
        let blocks = vec![
            block("alpha beta", 0),
            block("gamma delta", 100),
            block("epsilon zeta", 200),
        ];
        let chunks = chunk_section(&blocks, 3);
        assert_eq!(chunks.len(), 3);
        let starts = |kept: Vec<PreglossChunk>| {
            kept.iter()
                .map(|chunk| chunk.char_start)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), None, None)),
            vec![Some(0), Some(100), Some(200)]
        );
        // 150 falls inside the chunk that starts at 100.
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(150), Some(160))),
            vec![Some(100)]
        );
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(100), Some(201))),
            vec![Some(100), Some(200)]
        );
        // The last chunk runs to the end of the section.
        assert_eq!(
            starts(chunks_in_window(chunks.clone(), Some(5_000), None)),
            vec![Some(200)]
        );
        let unplaced = vec![PreglossChunk {
            text: "x".into(),
            hash: String::new(),
            char_start: None,
        }];
        assert_eq!(chunks_in_window(unplaced, Some(0), Some(1)).len(), 1);
    }

    #[test]
    fn only_latin_sections_are_sent() {
        let english = vec![PreglossChunk {
            text: "The ship hove to.".into(),
            hash: String::new(),
            char_start: None,
        }];
        let chinese = vec![PreglossChunk {
            text: "他慢慢地走向门口。".into(),
            hash: String::new(),
            char_start: None,
        }];
        assert!(mostly_latin(&english));
        assert!(!mostly_latin(&chinese));
        assert!(!mostly_latin(&[]));
    }

    fn set(db: &Db, pairs: &[(&str, &str)]) {
        let conn = db.conn.lock().unwrap();
        for (key, value) in pairs {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![key, value],
            )
            .unwrap();
        }
    }

    fn system_for(db: &Db) -> String {
        let chunk = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET).remove(0);
        prompt_for(&chunk, &LearnerSettings::load(db))
            .remove(0)
            .content
    }

    #[test]
    fn a_chinese_b1_reader_gets_the_prompt_unchanged() {
        let (_dir, db) = setup();
        set(&db, &[("language", "zh"), ("cefr_level", "B1")]);
        let chunk = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET).remove(0);
        assert_eq!(system_for(&db), prompt(&chunk)[0].content);
        assert!(system_for(&db).starts_with(
            "You prepare reading glosses for a Chinese adult reading an English book."
        ));
        assert!(system_for(&db).contains("a B1-level reader"));
        assert_eq!(cache_variant(&LearnerSettings::load(&db)), None);
    }

    /// The B1 superset is filtered locally by the reader's own level; a
    /// reader below B1 would never be shown the B1 words the model left out.
    #[test]
    fn a_reader_below_b1_gets_a_list_from_their_own_level() {
        let (_dir, db) = setup();
        set(&db, &[("language", "zh"), ("cefr_level", "A2")]);
        let system = system_for(&db);
        assert!(system.contains("an A2-level reader"), "{system}");
        assert!(
            system.contains("include anything at B1 or above"),
            "{system}"
        );
        set(&db, &[("cefr_level", "C1")]);
        assert!(system_for(&db).contains("a B1-level reader"));
        assert!(system_for(&db).contains("anything at B2 or above"));
    }

    #[test]
    fn an_english_reader_gets_english_glosses_cached_apart() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let english = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","key":true,"gloss":"very thin, tired"}]}"#;
        let chinese = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","key":true,"gloss":"憔悴的"}]}"#;
        let calls = Cell::new(0);
        let run = |answer: &'static str, expect: &'static str| {
            futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |messages| {
                calls.set(calls.get() + 1);
                assert!(
                    messages[0].content.contains(expect),
                    "{}",
                    messages[0].content
                );
                async move { Ok(answer.to_string()) }
            }))
            .unwrap()
        };
        run(chinese, "Simplified Chinese");
        set(
            &db,
            &[("language", "en"), ("explanation_mode", "english_by_level")],
        );
        let items = run(english, "in simple English, at most 4 words");
        assert_eq!(calls.get(), 2, "another language is another cache key");
        assert_eq!(items[0].items[0].gloss, "very thin, tired");
        assert!(system_for(&db).starts_with("You prepare reading glosses for an adult reading"));
        let shown = visible_for(&db, "book1", 0).unwrap();
        assert!(shown.iter().all(|item| item.gloss != "憔悴的"));
        // Back to Chinese: the first rows are still there, no new call.
        set(&db, &[("explanation_mode", "adaptive_bilingual")]);
        run(chinese, "Simplified Chinese");
        assert_eq!(calls.get(), 2);
        let shown = visible_for(&db, "book1", 0).unwrap();
        assert!(shown.iter().all(|item| item.gloss != "very thin, tired"));
    }

    #[test]
    fn rows_written_before_variants_belong_to_the_default_one() {
        assert_eq!(variant_hash("abc", None), "abc");
        assert_eq!(variant_hash("abc", Some("en-B1")), "en-B1:abc");
        assert!(in_variant("abc", None));
        assert!(!in_variant("abc", Some("en-B1")));
        assert!(in_variant("en-B1:abc", Some("en-B1")));
        assert!(!in_variant("en-B1:abc", Some("zh-A2")));
        assert!(!in_variant("en-B1:abc", None));
    }

    #[test]
    fn an_english_gloss_may_be_a_few_words_and_a_chinese_one_stays_short() {
        let response = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","gloss":"very thin, tired"}]}"#;
        assert_eq!(parse_items_for(response, PASSAGE, true).len(), 1);
        assert!(parse_items_for(response, PASSAGE, false).is_empty());
    }

    #[test]
    fn epub_blocks_without_char_start_get_running_chunk_offsets() {
        let epub_block = |text: &str| BlockText {
            text: text.to_string(),
            char_start: None,
            char_end: None,
        };
        let blocks = vec![
            epub_block("In the spring flowers bloom."),
            epub_block("   "),
            epub_block("The cat will spring at the bird."),
        ];
        let split = chunk_section(&blocks, 6);
        assert_eq!(split.len(), 2);
        assert_eq!(split[0].char_start, Some(0));
        // "In the spring flowers bloom." is 28 chars + 1 separator = 29.
        assert_eq!(split[1].char_start, Some(29));
    }

    #[test]
    fn a_valid_empty_response_is_cached_but_unparseable_output_is_not() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Cell::new(0);
        // Unparseable prose and an object missing "items" must not be cached.
        for bad in ["sorry, I can't", "{}", r#"{"error": "rate_limited"}"#] {
            let result =
                futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |_| {
                    calls.set(calls.get() + 1);
                    async move { Ok(bad.to_string()) }
                }))
                .unwrap();
            assert!(result[0].items.is_empty());
        }
        assert_eq!(calls.get(), 3);

        // A valid empty JSON envelope is cached and reused without another call.
        for _ in 0..2 {
            let result =
                futures::executor::block_on(ensure_chunks(&db, "book1", 0, &chunks, |_| {
                    calls.set(calls.get() + 1);
                    async { Ok(r#"{"items": []}"#.to_string()) }
                }))
                .unwrap();
            assert!(result[0].items.is_empty());
        }
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn concurrent_requests_for_the_same_chunk_coalesce_to_one_call() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);
        let calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let answer = r#"{"items":[{"quote":"gaunt","lemma":"gaunt","kind":"new_word","level":"C1","key":true,"gloss":"憔悴的"}]}"#;

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let first = ensure_chunks(&db, "book1", 1, &chunks, |_| {
                let calls = Arc::clone(&calls);
                let entered = Arc::clone(&entered);
                let release = Arc::clone(&release);
                async move {
                    calls.fetch_add(1, Ordering::SeqCst);
                    entered.notify_one();
                    release.notified().await;
                    Ok(answer.to_string())
                }
            });
            let second = async {
                entered.notified().await;
                let release_task = tokio::spawn({
                    let release = Arc::clone(&release);
                    async move {
                        tokio::task::yield_now().await;
                        release.notify_one();
                    }
                });
                let result = ensure_chunks(&db, "book1", 1, &chunks, |_| {
                    let calls = Arc::clone(&calls);
                    async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        Ok(answer.to_string())
                    }
                })
                .await;
                release_task.await.unwrap();
                result
            };
            let (left, right) = tokio::join!(first, second);
            let left = left.unwrap();
            let right = right.unwrap();
            assert_eq!(calls.load(Ordering::SeqCst), 1);
            assert_eq!(left[0].items, right[0].items);
            assert_eq!(left[0].items.len(), 1);
        });
    }

    #[test]
    fn legacy_null_char_start_cache_row_is_backfilled_without_calling_model() {
        let (_dir, db) = setup();
        let chunks = chunk_section(&[block(PASSAGE, 42)], CHUNK_TOKEN_BUDGET);
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO pregloss_cache
                   (book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)
                 VALUES ('book1', 5, ?1, ?2, NULL, '[]', 0)",
                params![chunks[0].hash, PROMPT_VERSION],
            )
            .unwrap();
        }
        let calls = Cell::new(0);
        let result = futures::executor::block_on(ensure_chunks(&db, "book1", 5, &chunks, |_| {
            calls.set(calls.get() + 1);
            async { Ok(r#"{"items": []}"#.to_string()) }
        }))
        .unwrap();
        assert_eq!(calls.get(), 0);
        assert!(result[0].items.is_empty());
        let stored_start: Option<i64> = db
            .reader()
            .query_row(
                "SELECT chunk_char_start FROM pregloss_cache
                 WHERE book_id = 'book1' AND section_index = 5 AND chunk_hash = ?1",
                params![chunks[0].hash],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_start, Some(42));
    }

    #[tokio::test]
    async fn fill_chunks_marks_only_system_prompt_for_cache_and_skips_repeat_http_calls() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let calls = Arc::new(AtomicUsize::new(0));
        let bodies: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
        let server_calls = Arc::clone(&calls);
        let server_bodies = Arc::clone(&bodies);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let server_calls = Arc::clone(&server_calls);
                let server_bodies = Arc::clone(&server_bodies);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buf = [0_u8; 8192];
                    let (head_end, length) = loop {
                        let read = stream.read(&mut buf).await.unwrap_or(0);
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buf[..read]);
                        if let Some(at) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&request[..at]).to_ascii_lowercase();
                            let length = head
                                .lines()
                                .find_map(|line| line.strip_prefix("content-length:"))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            break (at + 4, length);
                        }
                    };
                    while request.len() < head_end + length {
                        let read = stream.read(&mut buf).await.unwrap_or(0);
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buf[..read]);
                    }
                    server_calls.fetch_add(1, Ordering::SeqCst);
                    if let Ok(json) = serde_json::from_slice(&request[head_end..head_end + length])
                    {
                        server_bodies.lock().unwrap().push(json);
                    }
                    let sse = concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"{\\\"items\\\":[]}\"}}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":4}}\n\n",
                        "data: {\"type\":\"message_stop\"}\n\n"
                    );
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}",
                        sse.len()
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });

        let (_dir, db) = setup();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = crate::ai::router::create_profile_with_api_mode(
            &db,
            "Anthropic Pregloss Mock".to_string(),
            "anthropic".to_string(),
            "api_key".to_string(),
            Some(base_url),
            "auto".to_string(),
            "claude-sonnet-4-6".to_string(),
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
            "Key".to_string(),
            "secret".to_string(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_background_profile_id', ?1)",
                [&profile.id],
            )
            .unwrap();

        let app = tauri::test::mock_app();
        let chunks = chunk_section(&[block(PASSAGE, 0)], CHUNK_TOKEN_BUDGET);

        assert!(
            fill_chunks(
                app.handle(),
                &db,
                &secrets,
                &CallFailures::default(),
                "book1",
                1,
                &chunks
            )
            .await
            .unwrap()
            .fits
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Second pass on the exact same chunk hits `pregloss_cache` with zero provider calls.
        assert!(
            fill_chunks(
                app.handle(),
                &db,
                &secrets,
                &CallFailures::default(),
                "book1",
                1,
                &chunks
            )
            .await
            .unwrap()
            .fits
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "cached pregloss chunk must not send a second request"
        );

        let recorded = bodies.lock().unwrap();
        assert_eq!(recorded.len(), 1);
        assert_eq!(
            recorded[0]["system"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert!(
            recorded[0]["messages"][0]["content"].is_string(),
            "unique chunk user turn must not carry cache_control: {}",
            recorded[0]
        );
    }
}
