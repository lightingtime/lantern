use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::chunk::{build_subchunks, ParentChunkInput};
use super::retrieve::{
    lexical_ranks_with_limit, retrieve_ranked_with_neighbors, RetrievedChunk, SpoilerCutoff,
};
use super::segment::informative_section_title;
use super::{CHAT_NEIGHBOR_EXPAND_TOP_N, CHAT_RETRIEVAL_MAX_HITS, HYBRID_CANDIDATE_POOL};
use crate::ai::router;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

pub const DEFAULT_EMBEDDING_MODEL: &str = "text-embedding-3-small";
pub const DEFAULT_EMBEDDING_DIMENSIONS: usize = 1_536;
pub const EMBEDDING_SECRET_REF: &str = "ai_embedding_api_key";
const RRF_K: f64 = 10.0;
const SUBCHUNK_WEIGHT: f64 = 0.65;
/// Weight of the same-section top-1 score prior in `vector_ranks`
/// (`(1 - β) * chunk_score + β * section_max_score`).
const SECTION_PRIOR_BETA: f64 = 0.15;
const QWEN3_QUERY_INSTRUCT: &str =
    "Given a question about a book, retrieve passages from the book that answer the question";
const EMBEDDING_BATCH_SIZE: usize = 32;
// Accommodates a full 32-input batch at the supported 65,536 dimensions.
const MAX_EMBEDDING_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

/// Order the prefix that will be retained, avoiding a full sort of discarded items.
pub(crate) fn sort_top_k_by<T, F>(items: &mut [T], top_k: usize, mut compare: F)
where
    F: FnMut(&T, &T) -> Ordering,
{
    if top_k >= items.len() {
        items.sort_by(compare);
        return;
    }
    items.select_nth_unstable_by(top_k, &mut compare);
    items[..top_k].sort_by(compare);
}

#[derive(Hash, PartialEq, Eq)]
struct EmbeddingJobKey {
    database: usize,
    book: String,
    profile: String,
    endpoint: String,
    model: String,
    dimensions: usize,
}

fn embedding_job(db: &Db, book_id: &str, source: &EmbeddingSource) -> Arc<tokio::sync::Mutex<()>> {
    type Jobs = HashMap<EmbeddingJobKey, Weak<tokio::sync::Mutex<()>>>;
    static JOBS: OnceLock<Mutex<Jobs>> = OnceLock::new();
    let mut jobs = JOBS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.retain(|_, job| job.strong_count() > 0);
    let key = EmbeddingJobKey {
        database: Arc::as_ptr(&db.conn) as usize,
        book: book_id.to_string(),
        profile: source.profile_id.clone(),
        endpoint: source.endpoint.clone(),
        model: source.model.clone(),
        dimensions: source.dimensions,
    };
    if let Some(job) = jobs.get(&key).and_then(Weak::upgrade) {
        return job;
    }
    let job = Arc::new(tokio::sync::Mutex::new(()));
    jobs.insert(key, Arc::downgrade(&job));
    job
}

#[derive(Clone)]
pub(crate) struct EmbeddingSource {
    pub(crate) profile_id: String,
    pub(crate) endpoint: String,
    pub(crate) model: String,
    pub(crate) api_key: Option<String>,
    pub(crate) dimensions: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorAvailability {
    pub available: bool,
    pub reason: Option<String>,
    pub dimensions: Option<usize>,
    pub model: Option<String>,
    /// The service search uses when the reader has set up no search model.
    pub service_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingProbeResult {
    pub ok: bool,
    pub dimensions: usize,
    pub latency_ms: u64,
    pub error: Option<String>,
}

fn configured_dimensions(conn: &Connection) -> usize {
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'ai_embedding_dimensions'",
        [],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|value| value.parse::<usize>().ok())
    .filter(|value| (1..=65_536).contains(value))
    .unwrap_or(DEFAULT_EMBEDDING_DIMENSIONS)
}

/// Chunk vectors need no index of their own — `vector_ranks` scans
/// `book_chunk_embeddings` — so the only sqlite-vec table left to keep in step
/// with the configured dimension is the description-alias one.
pub fn ensure_configured_vector_table(conn: &Connection) -> AppResult<()> {
    ensure_alias_vector_table(conn, configured_dimensions(conn))
}

/// The sqlite-vec index behind description-alias matching: DROP-on-dimension-
/// change, repopulated from the durable table that survives it
/// (`book_person_alias_embeddings`).
///
/// Two choices here, both deliberate:
///
/// It declares `distance_metric=cosine`, where chunk search orders by L2
/// (`vector_ranks`). The chunk path never reads `distance` — it only needs an
/// ordering, and for the unit-norm vectors most providers return, L2 and cosine
/// order identically. Description matching reads the number: it accepts a hit
/// only above a fixed cosine threshold (see `aliases::DESCRIPTION_SIMILARITY_FLOOR`),
/// and a threshold is meaningless against a metric whose scale depends on how
/// long the provider's vectors happen to be.
///
/// It is repopulated without filtering on the configured model. A row whose model no longer
/// matches is stale either way and `ensure_alias_embeddings` will recompute it;
/// carrying it into the index in the meantime means a description alias taught
/// before a model switch keeps matching approximately instead of not at all,
/// which for a handful of hand-typed rows is the better failure.
pub fn ensure_alias_vector_table(conn: &Connection, dimensions: usize) -> AppResult<()> {
    if !(1..=65_536).contains(&dimensions) {
        return Err(AppError::Other(
            "AI_EMBEDDING_DIMENSIONS_UNSUPPORTED".to_string(),
        ));
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'book_alias_vectors'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let expected = format!("float[{dimensions}] distance_metric=cosine");
    let stale = existing
        .as_deref()
        .is_some_and(|sql| !sql.contains(&expected));
    let rebuild = existing.is_none() || stale;
    if stale {
        conn.execute_batch("DROP TABLE book_alias_vectors;")?;
    }
    conn.execute_batch(&format!(
        "CREATE VIRTUAL TABLE IF NOT EXISTS book_alias_vectors USING vec0(
            alias_id TEXT PRIMARY KEY,
            book_id TEXT,
            embedding float[{dimensions}] distance_metric=cosine
        );"
    ))?;
    if rebuild {
        let mut statement = conn.prepare(
            "SELECT alias_id, book_id, embedding FROM book_person_alias_embeddings
             WHERE dimensions = ?1",
        )?;
        let rows = statement
            .query_map(params![dimensions as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        for (alias_id, book_id, blob) in rows {
            let Some(vector) = decode_embedding(&blob, dimensions) else {
                continue;
            };
            conn.execute(
                "INSERT INTO book_alias_vectors (alias_id, book_id, embedding) VALUES (?1, ?2, ?3)",
                params![alias_id, book_id, embedding_json(&vector)?],
            )?;
        }
    }
    Ok(())
}

/// `None` when the blob isn't `dimensions` little-endian `f32`s. Callers skip
/// the row rather than failing the rebuild: one unreadable cached vector is a
/// row to recompute, not a reason to leave the whole index unbuilt.
fn decode_embedding(blob: &[u8], dimensions: usize) -> Option<Vec<f32>> {
    (blob.len() == dimensions * 4).then(|| {
        blob.as_chunks::<4>()
            .0
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect()
    })
}

/// Write one alias's vector to both halves of the pair, replacing whatever was
/// there. Called on the teach path (immediately, so the alias works on the very
/// next question) and from the backfill below.
fn write_alias_vector(
    conn: &Connection,
    alias_id: &str,
    book_id: &str,
    vector: &[f32],
    source: &EmbeddingSource,
) -> AppResult<()> {
    validate_embedding(vector, source.dimensions)?;
    ensure_alias_vector_table(conn, source.dimensions)?;
    let encoded = embedding_json(vector)?;
    conn.execute(
        "INSERT INTO book_person_alias_embeddings
         (alias_id, book_id, embedding, dimensions, model, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(alias_id) DO UPDATE SET embedding = excluded.embedding,
             dimensions = excluded.dimensions, model = excluded.model,
             created_at = excluded.created_at",
        params![
            alias_id,
            book_id,
            embedding_blob(vector),
            source.dimensions as i64,
            source.model,
            crate::time::now_ms(),
        ],
    )?;
    // DELETE then INSERT, as `ensure_embeddings` does for chunks: vec0 has no
    // upsert, and an UPDATE on a virtual table's primary key is not the same
    // statement in every sqlite-vec build.
    conn.execute(
        "DELETE FROM book_alias_vectors WHERE alias_id = ?1",
        params![alias_id],
    )?;
    conn.execute(
        "INSERT INTO book_alias_vectors (alias_id, book_id, embedding) VALUES (?1, ?2, ?3)",
        params![alias_id, book_id, encoded],
    )?;
    Ok(())
}

/// Embed one description alias and store it, right now.
///
/// This is the whole reason description vectors are not a stage of the indexing
/// pipeline. A reader teaches an alias in the middle of a conversation; if its
/// vector only appeared on the next full reindex, the row they just typed would
/// match nothing until they rebuilt the book — which is the dead-row bug this
/// feature exists to fix, only with a slower fuse. One embedding call for one
/// short phrase is roughly a fifth of a second, so it happens inline and the
/// alias is live on the next question.
pub async fn embed_alias(
    db: &Db,
    source: &EmbeddingSource,
    alias_id: &str,
    book_id: &str,
    text: &str,
) -> AppResult<()> {
    // Stored aliases live on the document side (matched against future
    // queries), so embed the raw phrase without any query-side instruction
    // prefix — matching `ensure_alias_embeddings`.
    let vector = embeddings(source, vec![text.to_string()], false)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string()))?;
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    write_alias_vector(&conn, alias_id, book_id, &vector, source)
}

/// Recompute every description alias of `book_id` whose stored vector is
/// missing or was written by a different embedding model or dimension.
///
/// The one place the indexing pipeline touches these vectors, and it runs in
/// the existing "generate vectors" step alongside the chapter vectors — see
/// `book_index.rs`. Two situations reach it: the reader changed the embedding
/// model, which invalidates every vector in the database at once; and an alias
/// that was taught while no embedding model was reachable, whose text row was
/// stored anyway (`aliases::add_person_alias` never rejects something the
/// reader typed because a server was down) and has been waiting for a vector
/// since.
///
/// Unlike `ensure_embeddings` this reports no progress: the work is a handful
/// of short phrases per book against a step already showing the chunk count, so
/// a second progress stream would only make the bar jump backwards.
pub async fn ensure_alias_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
) -> AppResult<()> {
    let pending: Vec<(String, String)> = {
        let conn = db.reader();
        let mut statement = conn.prepare(
            "SELECT a.id, a.alias FROM book_person_aliases a
             LEFT JOIN book_person_alias_embeddings e ON e.alias_id = a.id
             WHERE a.book_id = ?1 AND a.kind = 'description'
               AND (e.alias_id IS NULL OR e.model != ?2 OR e.dimensions != ?3)
             ORDER BY a.created_at",
        )?;
        let rows = statement
            .query_map(
                params![book_id, source.model, source.dimensions as i64],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        // Collected into a named binding rather than returned as the block's
        // tail expression: as a tail, `query_map`'s temporary iterator would
        // outlive `statement` and the borrow checker rejects it.
        drop(statement);
        rows
    };
    for batch in pending.chunks(EMBEDDING_BATCH_SIZE) {
        let input = batch.iter().map(|(_, alias)| alias.clone()).collect();
        let vectors = embeddings(source, input, true).await?;
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for ((alias_id, _), vector) in batch.iter().zip(vectors.iter()) {
            write_alias_vector(&transaction, alias_id, book_id, vector, source)?;
        }
        transaction.commit()?;
        drop(conn);
    }
    Ok(())
}

/// Drop both halves of the pair for one alias. Called from every path in
/// `aliases` that removes a row, because this database runs with
/// `PRAGMA foreign_keys=OFF` (see `db.rs`) — the `REFERENCES` clause in
/// migration 060 documents the relationship but SQLite will not enforce it, so
/// a vector left behind would keep answering for an alias the reader deleted.
pub fn delete_alias_vectors(conn: &Connection, alias_ids: &[&str]) -> AppResult<()> {
    for alias_id in alias_ids {
        conn.execute(
            "DELETE FROM book_person_alias_embeddings WHERE alias_id = ?1",
            params![alias_id],
        )?;
        conn.execute(
            "DELETE FROM book_alias_vectors WHERE alias_id = ?1",
            params![alias_id],
        )?;
    }
    Ok(())
}

/// The same cleanup for a whole book, for `clear_person_aliases` and for the
/// book-delete path. Written as its own statement pair rather than reading the
/// ids first and calling the function above, because the caller has usually
/// already deleted the `book_person_aliases` rows by the time it gets here —
/// there is nothing left to read the ids *from*, and a vector whose text row is
/// gone is exactly the orphan this is meant to prevent.
pub fn delete_book_alias_vectors(conn: &Connection, book_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM book_person_alias_embeddings WHERE book_id = ?1",
        params![book_id],
    )?;
    conn.execute(
        "DELETE FROM book_alias_vectors WHERE book_id = ?1",
        params![book_id],
    )?;
    Ok(())
}

/// Hash a chunk's identity sentence so the embedding-invalidation check below
/// can see when it changes, without storing the sentence a second time in
/// `book_chunk_embeddings`. A chunk with no identity sentence hashes to the
/// empty string — matching the `DEFAULT ''` the migration gives every
/// embedding row that predates this feature, so an old row and a freshly
/// computed one with no context line agree instead of looking stale to each
/// other (see docs/impls/contextual-retrieval.md's invalidation matrix).
fn context_sha256_hex(context_line: &str) -> String {
    if context_line.is_empty() {
        String::new()
    } else {
        format!("{:x}", Sha256::digest(context_line.as_bytes()))
    }
}

/// What actually gets embedded: the informative section title (when present)
/// and identity sentence (when present) in front of the raw text.
/// `book_chunks.text` itself is never touched — this is only ever the
/// embedding *input*, never what a citation shows the reader.
fn embedding_input_with_title(
    section_title: Option<&str>,
    context_line: &str,
    text: &str,
) -> String {
    let title = section_title.map(str::trim).filter(|s| !s.is_empty());
    let context = context_line.trim();
    match (title, !context.is_empty()) {
        (Some(title), true) => format!("{title} · {context} —— {text}"),
        (Some(title), false) => format!("{title} —— {text}"),
        (None, true) => format!("{context} —— {text}"),
        (None, false) => text.to_string(),
    }
}

/// Legacy two-argument form without section title — retained for tests and for
/// computing the exact input hash of pre-migration-096 vectors.
fn embedding_input(context_line: &str, text: &str) -> String {
    embedding_input_with_title(None, context_line, text)
}

fn join_bridge_context(left: &str, right: &str) -> String {
    let left = left.trim();
    let right = right.trim();
    match (left.is_empty(), right.is_empty()) {
        (true, true) => String::new(),
        (false, true) => left.to_string(),
        (true, false) => right.to_string(),
        (false, false) if left == right => left.to_string(),
        (false, false) => format!("{left}; {right}"),
    }
}

fn subchunk_id(parent_chunk_id: &str, bridge_chunk_id: Option<&str>, sub_index: i64) -> String {
    match bridge_chunk_id {
        Some(bridge_id) => format!("{parent_chunk_id}:bridge:{bridge_id}"),
        None => format!("{parent_chunk_id}:sub:{sub_index}"),
    }
}

struct BookChunkRow {
    id: String,
    section_index: i64,
    section_title: Option<String>,
    text: String,
    context_line: String,
}

struct ExpectedSubchunk {
    id: String,
    parent_chunk_id: String,
    bridge_chunk_id: Option<String>,
    sub_index: i64,
    input: String,
    input_sha256: String,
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

fn load_book_chunks_for_embedding(
    conn: &Connection,
    book_id: &str,
) -> AppResult<(String, Vec<BookChunkRow>)> {
    let book_title = book_title_for(conn, book_id)?;
    let mut statement = conn.prepare(
        "SELECT id, section_index, section_title, text, COALESCE(context_line, '')
         FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index",
    )?;
    let rows = statement
        .query_map(params![book_id], |row| {
            Ok(BookChunkRow {
                id: row.get(0)?,
                section_index: row.get(1)?,
                section_title: row.get(2)?,
                text: row.get(3)?,
                context_line: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((book_title, rows))
}

fn build_expected_subchunks(chunks: &[BookChunkRow], book_title: &str) -> Vec<ExpectedSubchunk> {
    let parent_inputs: Vec<ParentChunkInput<'_>> = chunks
        .iter()
        .map(|chunk| ParentChunkInput {
            id: &chunk.id,
            section_index: chunk.section_index,
            text: &chunk.text,
        })
        .collect();
    let drafts = build_subchunks(&parent_inputs);
    if drafts.is_empty() {
        return Vec::new();
    }
    let by_id: HashMap<&str, &BookChunkRow> = chunks
        .iter()
        .map(|chunk| (chunk.id.as_str(), chunk))
        .collect();
    drafts
        .into_iter()
        .filter_map(|draft| {
            let parent = by_id.get(draft.parent_chunk_id.as_str())?;
            let bridge = draft
                .bridge_chunk_id
                .as_deref()
                .and_then(|id| by_id.get(id).copied());
            let raw_title = parent
                .section_title
                .as_deref()
                .or_else(|| bridge.and_then(|b| b.section_title.as_deref()));
            let info_title = informative_section_title(raw_title, book_title);
            let context = match bridge {
                Some(b) => join_bridge_context(&parent.context_line, &b.context_line),
                None => parent.context_line.clone(),
            };
            let input = embedding_input_with_title(info_title.as_deref(), &context, &draft.text);
            let input_sha256 = input_sha256_hex(&input);
            let id = subchunk_id(
                &draft.parent_chunk_id,
                draft.bridge_chunk_id.as_deref(),
                draft.sub_index,
            );
            Some(ExpectedSubchunk {
                id,
                parent_chunk_id: draft.parent_chunk_id,
                bridge_chunk_id: draft.bridge_chunk_id,
                sub_index: draft.sub_index,
                input,
                input_sha256,
            })
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn parent_embedding_is_current(
    stored_model: &str,
    stored_dimensions: i64,
    stored_context_sha: &str,
    stored_embed_input_sha: &str,
    source: &EmbeddingSource,
    has_informative_title: bool,
    expected_context_sha: &str,
    expected_embed_input_sha: &str,
) -> bool {
    if stored_model != source.model || stored_dimensions != source.dimensions as i64 {
        return false;
    }
    if !stored_embed_input_sha.is_empty() {
        stored_embed_input_sha == expected_embed_input_sha
    } else {
        // Legacy pre-096 row: treat as valid when the section has no
        // informative title and the context line hash still matches, avoiding
        // redundant re-embedding on upgrade.
        !has_informative_title && stored_context_sha == expected_context_sha
    }
}

/// Visible to the rest of `grounding` so `aliases::description_candidates` can
/// hand the same JSON encoding to its own vec0 `MATCH`, rather than growing a
/// second, subtly different one next to it.
pub(super) fn embedding_json(embedding: &[f32]) -> AppResult<String> {
    serde_json::to_string(embedding).map_err(|error| AppError::Other(error.to_string()))
}

fn embedding_blob(embedding: &[f32]) -> Vec<u8> {
    embedding
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
}

fn validate_embedding(embedding: &[f32], dimensions: usize) -> AppResult<()> {
    if embedding.len() != dimensions || embedding.iter().any(|value| !value.is_finite()) {
        return Err(AppError::Other(
            "AI_EMBEDDING_DIMENSIONS_UNSUPPORTED".to_string(),
        ));
    }
    Ok(())
}

async fn embeddings(
    source: &EmbeddingSource,
    input: Vec<String>,
    index: bool,
) -> AppResult<Vec<Vec<f32>>> {
    embeddings_internal(source, input, true, index).await
}

async fn embeddings_internal(
    source: &EmbeddingSource,
    input: Vec<String>,
    enforce_dimensions: bool,
    index: bool,
) -> AppResult<Vec<Vec<f32>>> {
    embeddings_with_timeout(
        source,
        input,
        enforce_dimensions,
        index,
        crate::ai::TOTAL_REQUEST_TIMEOUT,
    )
    .await
}

async fn embeddings_with_timeout(
    source: &EmbeddingSource,
    input: Vec<String>,
    enforce_dimensions: bool,
    index: bool,
    total_timeout: std::time::Duration,
) -> AppResult<Vec<Vec<f32>>> {
    let _cloud_slot = router::acquire_embedding_slot(
        &source.endpoint,
        &source.model,
        source.api_key.as_deref(),
        index,
    )
    .await?;
    let mut request = crate::ai::http_client()
        .post(&source.endpoint)
        .json(&serde_json::json!({ "model": source.model, "input": input }));
    if let Some(key) = source
        .api_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
    {
        request = request.bearer_auth(key);
    }
    #[derive(serde::Deserialize)]
    struct EmbeddingItem {
        index: usize,
        embedding: Vec<f32>,
    }
    #[derive(serde::Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingItem>,
    }
    let mut data = tokio::time::timeout(total_timeout, async {
        let mut response = tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.send())
            .await
            .map_err(|_| AppError::Ai("AI_EMBEDDING_FIRST_BYTE_TIMEOUT".to_string()))?
            .map_err(|error| AppError::Ai(error.to_string()))?;
        if !response.status().is_success() {
            return Err(crate::ai::http_status_error("Embedding", response).await);
        }
        let invalid = || AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string());
        if response
            .content_length()
            .is_some_and(|size| size > MAX_EMBEDDING_RESPONSE_BYTES as u64)
        {
            return Err(invalid());
        }
        let mut body = Vec::new();
        while let Some(chunk) =
            tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, response.chunk())
                .await
                .map_err(|_| AppError::Ai("AI_STREAM_IDLE_TIMEOUT".to_string()))?
                .map_err(|_| invalid())?
        {
            if chunk.len() > MAX_EMBEDDING_RESPONSE_BYTES - body.len() {
                return Err(invalid());
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<EmbeddingResponse>(&body)
            .map(|response| response.data)
            .map_err(|_| invalid())
    })
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))??;
    data.sort_by_key(|item| item.index);
    if data.len() != input.len()
        || data
            .iter()
            .enumerate()
            .any(|(index, item)| item.index != index)
    {
        return Err(AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string()));
    }
    let embeddings = data
        .into_iter()
        .map(|item| item.embedding)
        .collect::<Vec<_>>();
    if enforce_dimensions {
        for embedding in &embeddings {
            validate_embedding(embedding, source.dimensions)?;
        }
    }
    Ok(embeddings)
}

fn record_capability(db: &Db, source: &EmbeddingSource, available: bool, reason: Option<&str>) {
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    let _ = conn.execute(
        "INSERT INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(profile_id) DO UPDATE SET endpoint = excluded.endpoint, model = excluded.model,
             available = excluded.available, reason = excluded.reason, checked_at = excluded.checked_at",
        params![
            source.profile_id,
            source.endpoint,
            source.model,
            available as i64,
            reason,
            crate::time::now_ms(),
        ],
    );
}

pub fn availability(db: &Db, secrets: &Secrets) -> AppResult<VectorAvailability> {
    let service_id = router::search_service_id(db)?;
    let unavailable = |reason: &str| VectorAvailability {
        available: false,
        reason: Some(reason.to_string()),
        dimensions: None,
        model: None,
        service_id: service_id.clone(),
    };
    let source = match router::embedding_source(db, secrets) {
        Ok(Some(source)) => source,
        Ok(None) if router::search_service_lacks_key(db, secrets).unwrap_or(false) => {
            return Ok(unavailable("service_key_missing"));
        }
        Ok(None) => return Ok(unavailable("requires_compatible_provider")),
        Err(error) => {
            log::warn!("the key for search could not be read: {error}");
            return Ok(unavailable("key_store_unreadable"));
        }
    };
    let cached = {
        let conn = db.reader();
        conn.query_row(
            "SELECT available, reason FROM ai_embedding_capabilities
             WHERE profile_id = ?1 AND endpoint = ?2 AND model = ?3",
            params![source.profile_id, source.endpoint, source.model],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?
    };
    if let Some((_available, reason)) = cached.filter(|(available, _)| *available == 0) {
        return Ok(VectorAvailability {
            available: false,
            reason: reason.or_else(|| Some("embedding_endpoint_unavailable".to_string())),
            dimensions: Some(source.dimensions),
            model: Some(source.model),
            service_id,
        });
    }
    Ok(VectorAvailability {
        available: true,
        reason: None,
        dimensions: Some(source.dimensions),
        model: Some(source.model),
        service_id,
    })
}

pub async fn enable(db: &Db, secrets: &Secrets) -> AppResult<()> {
    let source = router::embedding_source(db, secrets)?
        .ok_or_else(|| AppError::Other("AI_EMBEDDING_SOURCE_UNAVAILABLE".to_string()))?;
    let probe = embeddings(
        &source,
        vec!["Lantern embedding capability probe".to_string()],
        false,
    )
    .await;
    match probe {
        Ok(_) => {
            record_capability(db, &source, true, None);
            let conn = db
                .conn
                .lock()
                .map_err(|error| AppError::Other(error.to_string()))?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('ai_vector_retrieval', 'true')
                 ON CONFLICT(key) DO UPDATE SET value = 'true'",
                [],
            )?;
            Ok(())
        }
        Err(error) => {
            record_capability(db, &source, false, Some("embedding_endpoint_unavailable"));
            Err(error)
        }
    }
}

pub fn source(db: &Db, secrets: &Secrets) -> AppResult<Option<EmbeddingSource>> {
    router::embedding_source(db, secrets)
}

/// Whether `book_id` already has at least one parent chunk embedding matching
/// `source`'s model and dimensions for its current chunks.
///
/// Lets an upgraded book (missing C4 subchunks, C5b title re-embeds, or fresh
/// context lines) keep running hybrid retrieval immediately on its existing
/// parent vectors while the background pass fills in the rest.
pub fn has_usable_parent_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
) -> AppResult<bool> {
    let conn = db.reader();
    let count: i64 = conn.query_row(
        "SELECT COUNT(*)
         FROM book_chunk_embeddings e
         JOIN book_chunks c ON c.id = e.chunk_id AND c.book_id = e.book_id
         WHERE e.book_id = ?1 AND e.model = ?2 AND e.dimensions = ?3",
        params![book_id, source.model, source.dimensions as i64],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

pub fn has_complete_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
) -> AppResult<bool> {
    let conn = db.reader();
    let (book_title, chunks) = load_book_chunks_for_embedding(&conn, book_id)?;
    if chunks.is_empty() {
        return Ok(false);
    }

    let existing_parents: HashMap<String, (String, i64, String, String)> = {
        let mut statement = conn.prepare(
            "SELECT chunk_id, model, dimensions, context_sha256, embed_input_sha256
             FROM book_chunk_embeddings WHERE book_id = ?1",
        )?;
        let rows = statement
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                    ),
                ))
            })?
            .collect::<Result<_, _>>()?;
        rows
    };

    for chunk in &chunks {
        let info_title = informative_section_title(chunk.section_title.as_deref(), &book_title);
        let context_sha = context_sha256_hex(&chunk.context_line);
        let input =
            embedding_input_with_title(info_title.as_deref(), &chunk.context_line, &chunk.text);
        let embed_input_sha = input_sha256_hex(&input);
        let ok = existing_parents.get(&chunk.id).is_some_and(
            |(model, dimensions, stored_context, stored_embed_input)| {
                parent_embedding_is_current(
                    model,
                    *dimensions,
                    stored_context,
                    stored_embed_input,
                    source,
                    info_title.is_some(),
                    &context_sha,
                    &embed_input_sha,
                )
            },
        );
        if !ok {
            return Ok(false);
        }
    }

    let expected_subchunks = build_expected_subchunks(&chunks, &book_title);
    if expected_subchunks.is_empty() {
        return Ok(true);
    }

    let existing_subchunks: HashMap<String, (String, i64, String)> = {
        let mut statement = conn.prepare(
            "SELECT id, model, dimensions, input_sha256
             FROM book_subchunk_embeddings WHERE book_id = ?1",
        )?;
        let rows = statement
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, String>(3)?,
                    ),
                ))
            })?
            .collect::<Result<_, _>>()?;
        rows
    };

    Ok(expected_subchunks.iter().all(|sub| {
        existing_subchunks
            .get(&sub.id)
            .is_some_and(|(model, dimensions, input_sha)| {
                *model == source.model
                    && *dimensions == source.dimensions as i64
                    && *input_sha == sub.input_sha256
            })
    }))
}

enum PendingEmbedItem {
    Parent {
        chunk_id: String,
        input: String,
        context_sha256: String,
        input_sha256: String,
    },
    Subchunk {
        id: String,
        parent_chunk_id: String,
        bridge_chunk_id: Option<String>,
        sub_index: i64,
        input: String,
        input_sha256: String,
    },
}

impl PendingEmbedItem {
    fn input(&self) -> &str {
        match self {
            Self::Parent { input, .. } | Self::Subchunk { input, .. } => input,
        }
    }

    fn input_sha256(&self) -> &str {
        match self {
            Self::Parent { input_sha256, .. } | Self::Subchunk { input_sha256, .. } => input_sha256,
        }
    }
}

/// Embed every parent chunk and C4 subchunk of `book_id` whose stored vector
/// is missing or stale.
///
/// `progress` is called once per written batch with `(done, total)` counted in
/// *pending* vectors (parent + subchunks combined), not in the book's total
/// chunks. It is called once with `(0, total)` before the first request so a
/// caller can show the size of the job before the first batch comes back, and
/// never at all when there is nothing pending.
pub async fn ensure_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<()> {
    let job = embedding_job(db, book_id, source);
    let _run = job.lock().await;
    let (source_sha256, items, stale_subchunk_ids) = {
        let conn = db.reader();
        let source_sha256: String = conn.query_row(
            "SELECT source_sha256 FROM book_index_state WHERE book_id = ?1 AND status = 'ready'",
            params![book_id],
            |row| row.get(0),
        )?;
        let (book_title, chunks) = load_book_chunks_for_embedding(&conn, book_id)?;

        let existing_parents: HashMap<String, (String, String, i64, String, String)> = {
            let mut statement = conn.prepare(
                "SELECT chunk_id, model, source_sha256, dimensions, context_sha256, embed_input_sha256
                 FROM book_chunk_embeddings WHERE book_id = ?1",
            )?;
            let rows = statement
                .query_map(params![book_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                        ),
                    ))
                })?
                .collect::<Result<_, _>>()?;
            rows
        };

        let existing_subchunks: HashMap<String, (String, String, i64, String)> = {
            let mut statement = conn.prepare(
                "SELECT id, model, source_sha256, dimensions, input_sha256
                 FROM book_subchunk_embeddings WHERE book_id = ?1",
            )?;
            let rows = statement
                .query_map(params![book_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        (
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                        ),
                    ))
                })?
                .collect::<Result<_, _>>()?;
            rows
        };

        let mut items: Vec<PendingEmbedItem> = Vec::new();
        for chunk in &chunks {
            let info_title = informative_section_title(chunk.section_title.as_deref(), &book_title);
            let context_sha256 = context_sha256_hex(&chunk.context_line);
            let input =
                embedding_input_with_title(info_title.as_deref(), &chunk.context_line, &chunk.text);
            let input_sha256 = input_sha256_hex(&input);
            let current = existing_parents.get(&chunk.id).is_some_and(
                |(model, existing_source, dimensions, existing_context, existing_embed_input)| {
                    *existing_source == source_sha256
                        && parent_embedding_is_current(
                            model,
                            *dimensions,
                            existing_context,
                            existing_embed_input,
                            source,
                            info_title.is_some(),
                            &context_sha256,
                            &input_sha256,
                        )
                },
            );
            if !current {
                items.push(PendingEmbedItem::Parent {
                    chunk_id: chunk.id.clone(),
                    input,
                    context_sha256,
                    input_sha256,
                });
            }
        }

        let expected_subchunks = build_expected_subchunks(&chunks, &book_title);
        let mut expected_sub_ids: HashSet<String> =
            HashSet::with_capacity(expected_subchunks.len());
        for sub in expected_subchunks {
            expected_sub_ids.insert(sub.id.clone());
            let current = existing_subchunks.get(&sub.id).is_some_and(
                |(model, existing_source, dimensions, existing_input)| {
                    *model == source.model
                        && *existing_source == source_sha256
                        && *dimensions == source.dimensions as i64
                        && *existing_input == sub.input_sha256
                },
            );
            if !current {
                items.push(PendingEmbedItem::Subchunk {
                    id: sub.id,
                    parent_chunk_id: sub.parent_chunk_id,
                    bridge_chunk_id: sub.bridge_chunk_id,
                    sub_index: sub.sub_index,
                    input: sub.input,
                    input_sha256: sub.input_sha256,
                });
            }
        }

        let stale_subchunk_ids: Vec<String> = existing_subchunks
            .keys()
            .filter(|id| !expected_sub_ids.contains(*id))
            .cloned()
            .collect();

        (source_sha256, items, stale_subchunk_ids)
    };

    if let Some(progress) = progress.filter(|_| !items.is_empty()) {
        progress(0, items.len());
    }
    let claimed = claim_parked_vectors(db, book_id, source, &source_sha256, &items)?;
    let mut done = claimed.len();
    if let Some(progress) = progress.filter(|_| done > 0) {
        progress(done, items.len());
    }
    let pending: Vec<&PendingEmbedItem> = items
        .iter()
        .enumerate()
        .filter(|(idx, _)| !claimed.contains(idx))
        .map(|(_, item)| item)
        .collect();
    for batch in pending.chunks(EMBEDDING_BATCH_SIZE) {
        if super::index::repair_enabled()
            && super::index::ready_source_sha256(db, book_id)?.as_ref() != Some(&source_sha256)
        {
            return Ok(());
        }
        crate::ai::pause::check()?;
        let input = batch.iter().map(|item| item.input().to_string()).collect();
        let vectors = embeddings(source, input, true).await?;
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for (item, vector) in batch.iter().zip(vectors.iter()) {
            let blob = embedding_blob(vector);
            write_pending_item(&transaction, book_id, item, &blob, source, &source_sha256)?;
        }
        transaction.commit()?;
        // Before the callback, never during it. The callback is the caller's
        // code — here, one that emits to the webview — and nothing it does
        // should have to be audited for whether it might want this lock.
        drop(conn);
        // Counted after the commit, not after the request: a run that dies
        // between the two picks these items up again next time, so reporting
        // them earlier would claim progress the next run has to redo.
        done += batch.len();
        if let Some(progress) = progress {
            progress(done, items.len());
        }
    }
    // Every parent and subchunk has its vector now, so prune any obsolete
    // subchunks and whatever is still parked in the pool.
    {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        if !stale_subchunk_ids.is_empty() {
            let stale_json = serde_json::to_string(&stale_subchunk_ids)
                .map_err(|error| AppError::Other(error.to_string()))?;
            transaction.execute(
                "DELETE FROM book_subchunk_embeddings
                 WHERE book_id = ?1 AND id IN (SELECT value FROM json_each(?2))",
                params![book_id, stale_json],
            )?;
        }
        transaction.execute(
            "DELETE FROM book_chunk_vector_pool WHERE book_id = ?1",
            params![book_id],
        )?;
        transaction.commit()?;
    }
    Ok(())
}

fn write_pending_item(
    conn: &Connection,
    book_id: &str,
    item: &PendingEmbedItem,
    blob: &[u8],
    source: &EmbeddingSource,
    source_sha256: &str,
) -> AppResult<()> {
    match item {
        PendingEmbedItem::Parent {
            chunk_id,
            context_sha256,
            input_sha256,
            ..
        } => write_chunk_vector(
            conn,
            book_id,
            chunk_id,
            blob,
            source,
            source_sha256,
            context_sha256,
            input_sha256,
        ),
        PendingEmbedItem::Subchunk {
            id,
            parent_chunk_id,
            bridge_chunk_id,
            sub_index,
            input_sha256,
            ..
        } => write_subchunk_vector(
            conn,
            book_id,
            id,
            parent_chunk_id,
            bridge_chunk_id.as_deref(),
            *sub_index,
            blob,
            source,
            source_sha256,
            input_sha256,
        ),
    }
}

/// One parent chunk's vector, in the one place it is stored.
#[allow(clippy::too_many_arguments)]
fn write_chunk_vector(
    conn: &Connection,
    book_id: &str,
    chunk_id: &str,
    blob: &[u8],
    source: &EmbeddingSource,
    source_sha256: &str,
    context_sha256: &str,
    embed_input_sha256: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO book_chunk_embeddings
         (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, embed_input_sha256, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(chunk_id) DO UPDATE SET embedding = excluded.embedding,
             dimensions = excluded.dimensions, model = excluded.model,
             source_sha256 = excluded.source_sha256, context_sha256 = excluded.context_sha256,
             embed_input_sha256 = excluded.embed_input_sha256, created_at = excluded.created_at",
        params![
            chunk_id,
            book_id,
            blob,
            source.dimensions as i64,
            source.model,
            source_sha256,
            context_sha256,
            embed_input_sha256,
            crate::time::now_ms(),
        ],
    )?;
    Ok(())
}

/// One C4 subchunk or cross-chunk bridge vector.
#[allow(clippy::too_many_arguments)]
fn write_subchunk_vector(
    conn: &Connection,
    book_id: &str,
    id: &str,
    parent_chunk_id: &str,
    bridge_chunk_id: Option<&str>,
    sub_index: i64,
    blob: &[u8],
    source: &EmbeddingSource,
    source_sha256: &str,
    input_sha256: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO book_subchunk_embeddings
         (id, book_id, parent_chunk_id, bridge_chunk_id, sub_index, embedding, dimensions, model, source_sha256, input_sha256, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET parent_chunk_id = excluded.parent_chunk_id,
             bridge_chunk_id = excluded.bridge_chunk_id, sub_index = excluded.sub_index,
             embedding = excluded.embedding, dimensions = excluded.dimensions,
             model = excluded.model, source_sha256 = excluded.source_sha256,
             input_sha256 = excluded.input_sha256, created_at = excluded.created_at",
        params![
            id,
            book_id,
            parent_chunk_id,
            bridge_chunk_id,
            sub_index,
            blob,
            source.dimensions as i64,
            source.model,
            source_sha256,
            input_sha256,
            crate::time::now_ms(),
        ],
    )?;
    Ok(())
}

/// What a vector is parked under: the exact text that was embedded.
fn input_sha256_hex(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

/// How many parked vectors move back per write transaction — the same batch
/// size the index rebuild commits in, for the same reason: the write lock is
/// shared with everything the reader is doing.
const CLAIM_BATCH: usize = 200;

/// Hand pending parent and subchunk items the vectors parked for their exact
/// embedding input (see [`park_vectors`]), before a single one is bought.
/// Returns the indices into `items` that were satisfied from the pool.
fn claim_parked_vectors(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
    source_sha256: &str,
    items: &[PendingEmbedItem],
) -> AppResult<HashSet<usize>> {
    if items.is_empty() {
        return Ok(Default::default());
    }
    let parked: HashMap<String, Vec<u8>> = {
        let conn = db.reader();
        let mut statement = conn.prepare(
            "SELECT input_sha256, embedding FROM book_chunk_vector_pool
             WHERE book_id = ?1 AND model = ?2 AND dimensions = ?3",
        )?;
        let rows = statement
            .query_map(
                params![book_id, source.model, source.dimensions as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
            .collect::<Result<_, _>>()?;
        rows
    };
    if parked.is_empty() {
        return Ok(Default::default());
    }
    let mut hits: Vec<(usize, &PendingEmbedItem, &Vec<u8>)> = Vec::new();
    let mut remaining_uses: HashMap<&str, usize> = HashMap::new();
    for (idx, item) in items.iter().enumerate() {
        let sha = item.input_sha256();
        if let Some(blob) = parked.get(sha) {
            hits.push((idx, item, blob));
            *remaining_uses.entry(sha).or_default() += 1;
        }
    }
    if hits.is_empty() {
        return Ok(Default::default());
    }
    for batch in hits.chunks(CLAIM_BATCH) {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for &(_, item, blob) in batch {
            write_pending_item(&transaction, book_id, item, blob, source, source_sha256)?;
            let sha = item.input_sha256();
            if let Some(left) = remaining_uses.get_mut(sha) {
                *left = left.saturating_sub(1);
                if *left == 0 {
                    transaction.execute(
                        "DELETE FROM book_chunk_vector_pool
                         WHERE book_id = ?1 AND input_sha256 = ?2 AND model = ?3 AND dimensions = ?4",
                        params![
                            book_id,
                            sha,
                            source.model,
                            source.dimensions as i64
                        ],
                    )?;
                }
            }
        }
        transaction.commit()?;
    }
    Ok(hits.into_iter().map(|(idx, ..)| idx).collect())
}

/// Take the vectors (both parent chunks and C4 subchunks) off chunks that are
/// about to be deleted, and park the ones still current under the exact text
/// they were computed from, for [`claim_parked_vectors`] to hand back on
/// rebuild without paying twice.
///
/// Moved, not copied: vectors leave `book_chunk_embeddings` and
/// `book_subchunk_embeddings` in the same statement pair that puts them in the
/// pool. A parent vector computed before its chunk's context line changed no
/// longer matches what that chunk would send, so it is dropped rather than
/// parked under an input it was never built from.
pub(crate) fn park_vectors(
    conn: &Connection,
    book_id: &str,
    chunk_ids: &[String],
) -> AppResult<()> {
    if chunk_ids.is_empty() {
        return Ok(());
    }
    let ids =
        serde_json::to_string(chunk_ids).map_err(|error| AppError::Other(error.to_string()))?;
    let book_title = book_title_for(conn, book_id)?;
    let mut statement = conn.prepare(
        "SELECT c.text, COALESCE(c.context_line, ''), c.section_title,
                e.context_sha256, e.embed_input_sha256, e.model, e.dimensions, e.embedding
         FROM book_chunk_embeddings e JOIN book_chunks c ON c.id = e.chunk_id
         WHERE e.chunk_id IN (SELECT value FROM json_each(?1))",
    )?;
    let parent_rows = statement
        .query_map(params![ids], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
                row.get::<_, i64>(6)?,
                row.get::<_, Vec<u8>>(7)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(statement);

    let now = crate::time::now_ms();
    for (
        text,
        context_line,
        section_title,
        stored_context,
        stored_embed_input,
        model,
        dimensions,
        blob,
    ) in parent_rows
    {
        let park_sha = if !stored_embed_input.is_empty() {
            let info_title = informative_section_title(section_title.as_deref(), &book_title);
            let expected = input_sha256_hex(&embedding_input_with_title(
                info_title.as_deref(),
                &context_line,
                &text,
            ));
            if stored_embed_input != expected {
                continue;
            }
            stored_embed_input
        } else {
            if stored_context != context_sha256_hex(&context_line) {
                continue;
            }
            input_sha256_hex(&embedding_input(&context_line, &text))
        };
        conn.execute(
            "INSERT INTO book_chunk_vector_pool
             (book_id, input_sha256, model, dimensions, embedding, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(book_id, input_sha256, model, dimensions) DO NOTHING",
            params![book_id, park_sha, model, dimensions, blob, now],
        )?;
    }
    conn.execute(
        "DELETE FROM book_chunk_embeddings WHERE chunk_id IN (SELECT value FROM json_each(?1))",
        params![ids],
    )?;

    // Also park every C4 subchunk and bridge vector anchored on these chunks.
    // Each row stores its own exact `input_sha256` from when it was embedded.
    let mut sub_stmt = conn.prepare(
        "SELECT input_sha256, model, dimensions, embedding
         FROM book_subchunk_embeddings
         WHERE book_id = ?1
           AND (parent_chunk_id IN (SELECT value FROM json_each(?2))
             OR bridge_chunk_id IN (SELECT value FROM json_each(?2)))",
    )?;
    let sub_rows = sub_stmt
        .query_map(params![book_id, ids], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Vec<u8>>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    drop(sub_stmt);

    for (input_sha256, model, dimensions, blob) in sub_rows {
        if input_sha256.is_empty() {
            continue;
        }
        conn.execute(
            "INSERT INTO book_chunk_vector_pool
             (book_id, input_sha256, model, dimensions, embedding, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(book_id, input_sha256, model, dimensions) DO NOTHING",
            params![book_id, input_sha256, model, dimensions, blob, now],
        )?;
    }
    conn.execute(
        "DELETE FROM book_subchunk_embeddings
         WHERE book_id = ?1
           AND (parent_chunk_id IN (SELECT value FROM json_each(?2))
             OR bridge_chunk_id IN (SELECT value FROM json_each(?2)))",
        params![book_id, ids],
    )?;
    Ok(())
}

fn is_qwen3_embedding_model(model: &str) -> bool {
    let trimmed = model.trim();
    // Strip path/vendor segments before `normalize_model_id` so a Windows drive
    // prefix (`C:\...`) is not truncated at `:` as an Ollama tag.
    let basename = trimmed
        .rsplit_once(['/', '\\'])
        .filter(|(_, tail)| !tail.is_empty())
        .map_or(trimmed, |(_, tail)| tail);
    let normalized = crate::ai::reasoning::normalize_model_id(basename);
    let candidate = normalized
        .strip_prefix("text-embedding-")
        .unwrap_or(&normalized);
    candidate.starts_with("qwen3-embedding") || candidate.starts_with("qwen3_embedding")
}

fn format_query_for_model(model: &str, query: String) -> String {
    if is_qwen3_embedding_model(model) {
        format!("Instruct: {QWEN3_QUERY_INSTRUCT}\nQuery:{query}")
    } else {
        query
    }
}

pub async fn query_embedding(source: &EmbeddingSource, query: String) -> AppResult<Vec<f32>> {
    let input = format_query_for_model(&source.model, query);
    embeddings(source, vec![input], false)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string()))
}

/// Fills in the path when the reader pasted a server address instead of an
/// endpoint.
///
/// LM Studio and Ollama both advertise a bare `http://host:port`, and that is
/// what lands in this box. But unlike the chat model — which takes a base URL
/// and builds the path itself through `compat_endpoint` — this endpoint is
/// POSTed verbatim, so a bare address hits `/`. LM Studio answers that with a
/// 200 carrying no vectors, which reads to the reader as "cannot connect" when
/// the connection was in fact fine. Bringing the two fields into line removes
/// the trap.
///
/// Only a URL with nothing to say about its path is touched. Anything longer
/// was typed deliberately — a gateway route, an Azure deployment — and guessing
/// at it would break setups that work today.
fn normalize_embedding_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if url.query().is_some() || url.fragment().is_some() {
        return trimmed.to_string();
    }
    match url.path().trim_end_matches('/') {
        "" | "/v1" => crate::ai::compat_endpoint(trimmed, "embeddings"),
        _ => trimmed.to_string(),
    }
}

pub async fn probe_and_save(
    db: &Db,
    secrets: &Secrets,
    endpoint: String,
    model: String,
    api_key: Option<String>,
) -> AppResult<EmbeddingProbeResult> {
    let endpoint = normalize_embedding_endpoint(&endpoint);
    let model = model.trim().to_string();
    let parsed = reqwest::Url::parse(&endpoint)
        .map_err(|_| AppError::Other("AI_EMBEDDING_CONFIG_INVALID".to_string()))?;
    if model.is_empty() || !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::Other("AI_EMBEDDING_CONFIG_INVALID".to_string()));
    }
    let started = std::time::Instant::now();
    let effective_key = match api_key.as_deref().map(router::clean_api_key) {
        Some(value) => (!value.is_empty()).then_some(value),
        None => secrets.get(EMBEDDING_SECRET_REF)?,
    };
    let source = EmbeddingSource {
        profile_id: "explicit".to_string(),
        endpoint: endpoint.clone(),
        model: model.clone(),
        api_key: effective_key,
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
    };
    let response = embeddings_internal(
        &source,
        vec!["Lantern embedding probe".to_string()],
        false,
        false,
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let vector = match response {
        Ok(mut values) => values.pop().unwrap_or_default(),
        Err(error) => {
            return Ok(EmbeddingProbeResult {
                ok: false,
                dimensions: 0,
                latency_ms,
                error: Some(error.to_string()),
            });
        }
    };
    let dimensions = vector.len();
    if dimensions == 0 || dimensions > 65_536 || vector.iter().any(|value| !value.is_finite()) {
        return Ok(EmbeddingProbeResult {
            ok: false,
            dimensions: 0,
            latency_ms,
            error: Some("AI_EMBEDDING_RESPONSE_INVALID".to_string()),
        });
    }
    if let Some(value) = api_key.as_deref() {
        let cleaned = router::clean_api_key(value);
        secrets.set_many(&[(
            EMBEDDING_SECRET_REF,
            (!cleaned.is_empty()).then_some(cleaned.as_str()),
        )])?;
    }
    let dimensions_text = dimensions.to_string();
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.unchecked_transaction()?;
    for (key, value) in [
        ("ai_embedding_endpoint", endpoint.as_str()),
        ("ai_embedding_model", model.as_str()),
        ("ai_embedding_dimensions", dimensions_text.as_str()),
        ("ai_embedding_configured", "true"),
    ] {
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
    }
    ensure_alias_vector_table(&tx, dimensions)?;
    tx.execute(
        "INSERT INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
         VALUES ('explicit', ?1, ?2, 1, NULL, ?3)
         ON CONFLICT(profile_id) DO UPDATE SET endpoint=excluded.endpoint, model=excluded.model,
           available=1, reason=NULL, checked_at=excluded.checked_at",
        params![endpoint, model, crate::time::now_ms()],
    )?;
    tx.commit()?;
    Ok(EmbeddingProbeResult {
        ok: true,
        dimensions,
        latency_ms,
        error: None,
    })
}

pub fn rrf_merge(lexical: &[String], semantic: &[String]) -> Vec<(String, f64)> {
    let mut scores = HashMap::<String, f64>::new();
    for (index, chunk_id) in lexical.iter().enumerate() {
        *scores.entry(chunk_id.clone()).or_default() += 1.0 / (RRF_K + index as f64 + 1.0);
    }
    for (index, chunk_id) in semantic.iter().enumerate() {
        *scores.entry(chunk_id.clone()).or_default() += 1.0 / (RRF_K + index as f64 + 1.0);
    }
    let mut merged = scores.into_iter().collect::<Vec<_>>();
    merged.sort_by(|(left_id, left_score), (right_id, right_score)| {
        right_score
            .total_cmp(left_score)
            .then_with(|| left_id.cmp(right_id))
    });
    // The downstream retrieval pipeline expects lower scores to rank first.
    merged
        .into_iter()
        .map(|(chunk_id, score)| (chunk_id, -score))
        .collect()
}

fn cosine_similarity_blob(blob: &[u8], query: &[f32], query_norm: f64) -> Option<f64> {
    if blob.len() != query.len().checked_mul(4)? {
        return None;
    }
    if query_norm == 0.0 || !query_norm.is_finite() {
        return Some(0.0);
    }
    let mut dot = 0.0_f64;
    let mut norm_sq = 0.0_f64;
    for (bytes, &q) in blob.as_chunks::<4>().0.iter().zip(query.iter()) {
        let v = f32::from_le_bytes(*bytes) as f64;
        dot += v * (q as f64);
        norm_sq += v * v;
    }
    let denom = norm_sq.sqrt() * query_norm;
    if denom == 0.0 || !denom.is_finite() {
        Some(0.0)
    } else {
        Some(dot / denom)
    }
}

fn cutoff_sql_parts(cutoff: SpoilerCutoff) -> (i64, i64, i64) {
    match cutoff {
        SpoilerCutoff::Character(offset) => (1_i64, offset, 0_i64),
        SpoilerCutoff::Section(section) => (2, section, 0),
        SpoilerCutoff::SectionPrefix {
            section,
            chunk_index,
        } => (3, section, chunk_index),
    }
}

struct ParentScore {
    chunk_id: String,
    section_index: Option<i64>,
    parent_sim: f64,
    max_sub: f64,
    has_intra_sub: bool,
}

pub(crate) fn vector_ranks_scored(
    conn: &Connection,
    book_id: &str,
    embedding: &[f32],
    top_k: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<(String, f64)>> {
    if top_k == 0 || embedding.is_empty() {
        return Ok(Vec::new());
    }
    let dimensions = embedding.len() as i64;
    let query_norm = embedding
        .iter()
        .map(|&v| (v as f64) * (v as f64))
        .sum::<f64>()
        .sqrt();

    let mut parents: Vec<ParentScore> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();

    match cutoff {
        None => {
            let mut stmt = conn.prepare(
                "SELECT e.chunk_id, e.embedding, c.section_index
                 FROM book_chunk_embeddings e
                 LEFT JOIN book_chunks c ON c.id = e.chunk_id AND c.book_id = e.book_id
                 WHERE e.book_id = ?1 AND e.dimensions = ?2",
            )?;
            let mut rows = stmt.query(params![book_id, dimensions])?;
            while let Some(row) = rows.next()? {
                let blob = row
                    .get_ref(1)?
                    .as_blob()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                let Some(sim) = cosine_similarity_blob(blob, embedding, query_norm) else {
                    continue;
                };
                let chunk_id: String = row.get(0)?;
                let section_index: Option<i64> = row.get(2)?;
                let idx = parents.len();
                index_by_id.insert(chunk_id.clone(), idx);
                parents.push(ParentScore {
                    chunk_id,
                    section_index,
                    parent_sim: sim,
                    max_sub: f64::NEG_INFINITY,
                    has_intra_sub: false,
                });
            }
        }
        Some(cutoff) => {
            let (cutoff_kind, cutoff_value, cutoff_chunk_index) = cutoff_sql_parts(cutoff);
            // Push the spoiler cutoff into SQL before reading blobs so early
            // reading progress never pays for or exposes unread chunks.
            let mut stmt = conn.prepare(
                "SELECT e.chunk_id, e.embedding, c.section_index, c.chunk_index, c.char_end
                 FROM book_chunk_embeddings e
                 JOIN book_chunks c ON c.id = e.chunk_id AND c.book_id = e.book_id
                 WHERE e.book_id = ?1 AND e.dimensions = ?2
                   AND ((?3 = 1 AND c.char_end <= ?4)
                     OR (?3 = 2 AND c.section_index <= ?4)
                     OR (?3 = 3 AND (c.section_index < ?4
                         OR (c.section_index = ?4 AND c.chunk_index <= ?5))))",
            )?;
            let mut rows = stmt.query(params![
                book_id,
                dimensions,
                cutoff_kind,
                cutoff_value,
                cutoff_chunk_index
            ])?;
            while let Some(row) = rows.next()? {
                let section_index: i64 = row.get(2)?;
                let chunk_index: i64 = row.get(3)?;
                let char_end: Option<i64> = row.get(4)?;
                if !cutoff.allows_complete_chunk_at(section_index, chunk_index, char_end) {
                    continue;
                }
                let blob = row
                    .get_ref(1)?
                    .as_blob()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                let Some(sim) = cosine_similarity_blob(blob, embedding, query_norm) else {
                    continue;
                };
                let chunk_id: String = row.get(0)?;
                let idx = parents.len();
                index_by_id.insert(chunk_id.clone(), idx);
                parents.push(ParentScore {
                    chunk_id,
                    section_index: Some(section_index),
                    parent_sim: sim,
                    max_sub: f64::NEG_INFINITY,
                    has_intra_sub: false,
                });
            }
        }
    }

    if parents.is_empty() {
        return Ok(Vec::new());
    }

    // Aggregate C4 subchunk and cross-chunk bridge similarities back onto their
    // parent chunks. When a book has no subchunk rows yet (e.g. an upgraded
    // book before background backfill completes), `any_subchunk` stays false
    // and scoring falls back seamlessly to parent similarity.
    let mut any_subchunk = false;
    match cutoff {
        None => {
            let mut stmt = conn.prepare(
                "SELECT parent_chunk_id, bridge_chunk_id, embedding
                 FROM book_subchunk_embeddings
                 WHERE book_id = ?1 AND dimensions = ?2",
            )?;
            let mut rows = stmt.query(params![book_id, dimensions])?;
            while let Some(row) = rows.next()? {
                let blob = row
                    .get_ref(2)?
                    .as_blob()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                let Some(sim) = cosine_similarity_blob(blob, embedding, query_norm) else {
                    continue;
                };
                let parent_id = row
                    .get_ref(0)?
                    .as_str()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                let bridge_id = row
                    .get_ref(1)?
                    .as_str_or_null()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                if let Some(&idx) = index_by_id.get(parent_id) {
                    any_subchunk = true;
                    if bridge_id.is_none() {
                        parents[idx].has_intra_sub = true;
                    }
                    if sim > parents[idx].max_sub {
                        parents[idx].max_sub = sim;
                    }
                }
                if let Some(bridge_id) = bridge_id {
                    if let Some(&idx) = index_by_id.get(bridge_id) {
                        any_subchunk = true;
                        if sim > parents[idx].max_sub {
                            parents[idx].max_sub = sim;
                        }
                    }
                }
            }
        }
        Some(cutoff) => {
            let (cutoff_kind, cutoff_value, cutoff_chunk_index) = cutoff_sql_parts(cutoff);
            // Cross-chunk bridge subchunks carry text from both parent chunks,
            // so BOTH `parent_chunk_id` and `bridge_chunk_id` must satisfy
            // `cutoff.allows_complete_chunk_at` before the bridge can score.
            let mut stmt = conn.prepare(
                "SELECT s.parent_chunk_id, s.bridge_chunk_id, s.embedding,
                        p.section_index, p.chunk_index, p.char_end,
                        b.section_index, b.chunk_index, b.char_end
                 FROM book_subchunk_embeddings s
                 JOIN book_chunks p ON p.id = s.parent_chunk_id AND p.book_id = s.book_id
                 LEFT JOIN book_chunks b ON b.id = s.bridge_chunk_id AND b.book_id = s.book_id
                 WHERE s.book_id = ?1 AND s.dimensions = ?2
                   AND ((?3 = 1 AND p.char_end <= ?4)
                     OR (?3 = 2 AND p.section_index <= ?4)
                     OR (?3 = 3 AND (p.section_index < ?4
                         OR (p.section_index = ?4 AND p.chunk_index <= ?5))))
                   AND (s.bridge_chunk_id IS NULL
                     OR (b.id IS NOT NULL
                         AND ((?3 = 1 AND b.char_end <= ?4)
                           OR (?3 = 2 AND b.section_index <= ?4)
                           OR (?3 = 3 AND (b.section_index < ?4
                               OR (b.section_index = ?4 AND b.chunk_index <= ?5))))))",
            )?;
            let mut rows = stmt.query(params![
                book_id,
                dimensions,
                cutoff_kind,
                cutoff_value,
                cutoff_chunk_index
            ])?;
            while let Some(row) = rows.next()? {
                let p_section: i64 = row.get(3)?;
                let p_chunk: i64 = row.get(4)?;
                let p_end: Option<i64> = row.get(5)?;
                if !cutoff.allows_complete_chunk_at(p_section, p_chunk, p_end) {
                    continue;
                }
                let bridge_id = row
                    .get_ref(1)?
                    .as_str_or_null()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                if bridge_id.is_some() {
                    let (Some(b_section), Some(b_chunk)) =
                        (row.get::<_, Option<i64>>(6)?, row.get::<_, Option<i64>>(7)?)
                    else {
                        continue;
                    };
                    let b_end: Option<i64> = row.get(8)?;
                    if !cutoff.allows_complete_chunk_at(b_section, b_chunk, b_end) {
                        continue;
                    }
                }
                let blob = row
                    .get_ref(2)?
                    .as_blob()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                let Some(sim) = cosine_similarity_blob(blob, embedding, query_norm) else {
                    continue;
                };
                let parent_id = row
                    .get_ref(0)?
                    .as_str()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                if let Some(&idx) = index_by_id.get(parent_id) {
                    any_subchunk = true;
                    if bridge_id.is_none() {
                        parents[idx].has_intra_sub = true;
                    }
                    if sim > parents[idx].max_sub {
                        parents[idx].max_sub = sim;
                    }
                }
                if let Some(bridge_id) = bridge_id {
                    if let Some(&idx) = index_by_id.get(bridge_id) {
                        any_subchunk = true;
                        if sim > parents[idx].max_sub {
                            parents[idx].max_sub = sim;
                        }
                    }
                }
            }
        }
    }

    let base_scores: Vec<(String, Option<i64>, f64)> = parents
        .into_iter()
        .map(|p| {
            let score = if !any_subchunk {
                p.parent_sim
            } else if p.has_intra_sub {
                SUBCHUNK_WEIGHT * p.max_sub + (1.0 - SUBCHUNK_WEIGHT) * p.parent_sim
            } else {
                // Short parents omit redundant intra-chunk subchunks; treat
                // their parent vector as their own intra-chunk match so a
                // weaker cross-chunk bridge can never penalise them.
                let effective_max_sub = p.max_sub.max(p.parent_sim);
                SUBCHUNK_WEIGHT * effective_max_sub + (1.0 - SUBCHUNK_WEIGHT) * p.parent_sim
            };
            (p.chunk_id, p.section_index, score)
        })
        .collect();

    // SecPrior(top1, β=0.15): gently lift chunks in high-scoring sections.
    // Built strictly from `base_scores`, which already filtered out every
    // chunk excluded by `SpoilerCutoff`, so unread chunks never leak into a
    // section's top score.
    let mut section_max: HashMap<i64, f64> = HashMap::new();
    for &(_, section_index, score) in &base_scores {
        if let Some(sec) = section_index {
            section_max
                .entry(sec)
                .and_modify(|max| {
                    if score > *max {
                        *max = score;
                    }
                })
                .or_insert(score);
        }
    }
    let apply_prior = section_max.len() > 1;

    let mut scored: Vec<(String, f64)> = base_scores
        .into_iter()
        .map(|(chunk_id, section_index, score)| {
            let final_score = if apply_prior {
                match section_index.and_then(|sec| section_max.get(&sec).copied()) {
                    Some(sec_max) if sec_max > score => {
                        (1.0 - SECTION_PRIOR_BETA) * score + SECTION_PRIOR_BETA * sec_max
                    }
                    _ => score,
                }
            } else {
                score
            };
            (chunk_id, final_score)
        })
        .collect();

    sort_top_k_by(
        &mut scored,
        top_k,
        |(left_id, left_score), (right_id, right_score)| {
            right_score
                .total_cmp(left_score)
                .then_with(|| left_id.cmp(right_id))
        },
    );
    scored.truncate(top_k);
    Ok(scored)
}

pub(crate) fn vector_ranks(
    conn: &Connection,
    book_id: &str,
    embedding: &[f32],
    top_k: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<String>> {
    Ok(
        vector_ranks_scored(conn, book_id, embedding, top_k, cutoff)?
            .into_iter()
            .map(|(chunk_id, _)| chunk_id)
            .collect(),
    )
}

/// Hybrid retrieval with explicit candidate-pool, fused hit cap, and P1
/// selective neighbor-expansion policy, also returning the Round-1
/// [`super::query_rewrite::FirstPassRetrievalSignal`] for adaptive rewrite gating.
#[allow(clippy::too_many_arguments)]
pub fn hybrid_retrieve_with_policy_and_signal(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    query_vector: &[f32],
    candidate_pool: usize,
    max_hits: usize,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
    neighbor_expand_top_n: usize,
) -> AppResult<(
    Vec<RetrievedChunk>,
    super::query_rewrite::FirstPassRetrievalSignal,
)> {
    let lexical = lexical_ranks_with_limit(conn, book_id, query_text, candidate_pool, cutoff)?;
    let semantic_scored = vector_ranks_scored(conn, book_id, query_vector, candidate_pool, cutoff)?;
    if semantic_scored.is_empty() {
        let signal = super::query_rewrite::first_pass_signal(&lexical, &[]);
        let mut lexical = lexical;
        lexical.truncate(max_hits);
        let excerpts = retrieve_ranked_with_neighbors(
            conn,
            book_id,
            &lexical,
            budget_tokens,
            cutoff,
            neighbor_expand_top_n,
        )?;
        return Ok((excerpts, signal));
    }
    let lexical_ids = lexical
        .iter()
        .map(|(chunk_id, _)| chunk_id.clone())
        .collect::<Vec<_>>();
    let semantic_ids = semantic_scored
        .iter()
        .map(|(chunk_id, _)| chunk_id.clone())
        .collect::<Vec<_>>();
    let mut ranked = rrf_merge(&lexical_ids, &semantic_ids);
    let signal = super::query_rewrite::first_pass_signal(&ranked, &semantic_scored);
    ranked.truncate(max_hits);
    let excerpts = retrieve_ranked_with_neighbors(
        conn,
        book_id,
        &ranked,
        budget_tokens,
        cutoff,
        neighbor_expand_top_n,
    )?;
    Ok((excerpts, signal))
}

/// Hybrid retrieval with explicit candidate-pool, fused hit cap, and P1
/// selective neighbor-expansion policy.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub fn hybrid_retrieve_with_policy(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    query_vector: &[f32],
    candidate_pool: usize,
    max_hits: usize,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
    neighbor_expand_top_n: usize,
) -> AppResult<Vec<RetrievedChunk>> {
    Ok(hybrid_retrieve_with_policy_and_signal(
        conn,
        book_id,
        query_text,
        query_vector,
        candidate_pool,
        max_hits,
        budget_tokens,
        cutoff,
        neighbor_expand_top_n,
    )?
    .0)
}

pub fn hybrid_retrieve_with_signal(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    query_vector: &[f32],
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<(
    Vec<RetrievedChunk>,
    super::query_rewrite::FirstPassRetrievalSignal,
)> {
    hybrid_retrieve_with_policy_and_signal(
        conn,
        book_id,
        query_text,
        query_vector,
        HYBRID_CANDIDATE_POOL,
        CHAT_RETRIEVAL_MAX_HITS,
        budget_tokens,
        cutoff,
        CHAT_NEIGHBOR_EXPAND_TOP_N,
    )
}

#[cfg(test)]
pub fn hybrid_retrieve(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    query_vector: &[f32],
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    // Decouple per-channel candidate pooling (50 per channel, matching the
    // 90-question recall benchmark) from the fused hit cap (top 20) and P1
    // neighbor expansion (top 5 ±1, 6–20 standalone) so low-rank tail hits do
    // not crowd the model prompt.
    Ok(hybrid_retrieve_with_signal(
        conn,
        book_id,
        query_text,
        query_vector,
        budget_tokens,
        cutoff,
    )?
    .0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn top_k_partition_matches_full_sort_with_ties_and_nan_scores() {
        let mut seed = 0x9e37_79b9_u64;
        let mut input = Vec::with_capacity(257);
        for index in 0..257 {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let score = match index % 11 {
                0 => f64::NAN,
                1..=5 => (index % 4) as f64,
                _ => ((seed >> 32) as u32 % 10) as f64 / 3.0,
            };
            input.push((format!("chunk-{index:03}"), score));
        }

        for top_k in [0, 1, 17, input.len(), input.len() + 1] {
            let compare = |(left_id, left_score): &(String, f64),
                           (right_id, right_score): &(String, f64)| {
                right_score
                    .total_cmp(left_score)
                    .then_with(|| left_id.cmp(right_id))
            };
            let mut expected = input.clone();
            expected.sort_by(compare);
            expected.truncate(top_k);

            let mut actual = input.clone();
            sort_top_k_by(&mut actual, top_k, compare);
            actual.truncate(top_k);

            assert_eq!(actual.len(), expected.len(), "top_k={top_k}");
            for (actual, expected) in actual.iter().zip(expected.iter()) {
                assert_eq!(actual.0, expected.0, "top_k={top_k}");
                assert_eq!(
                    actual.1.total_cmp(&expected.1),
                    Ordering::Equal,
                    "top_k={top_k}"
                );
            }
        }
    }

    #[test]
    fn a_pasted_server_address_grows_the_embeddings_path() {
        // What LM Studio puts on screen as "Reachable at", and what Ollama's
        // own docs lead with.
        assert_eq!(
            normalize_embedding_endpoint("http://127.0.0.1:1234"),
            "http://127.0.0.1:1234/v1/embeddings"
        );
        assert_eq!(
            normalize_embedding_endpoint("  http://127.0.0.1:1234/  "),
            "http://127.0.0.1:1234/v1/embeddings"
        );
        assert_eq!(
            normalize_embedding_endpoint("http://localhost:11434/v1"),
            "http://localhost:11434/v1/embeddings"
        );
    }

    #[test]
    fn an_endpoint_that_already_names_a_path_is_left_alone() {
        for endpoint in [
            "http://127.0.0.1:1234/v1/embeddings",
            "https://api.openai.com/v1/embeddings",
            // A gateway route we would only ever guess wrong at.
            "https://gateway.example.com/proxy/openai/v1/embeddings",
            "https://x.openai.azure.com/openai/deployments/y/embeddings?api-version=2023-05-15",
        ] {
            assert_eq!(normalize_embedding_endpoint(endpoint), endpoint);
        }
    }

    #[test]
    fn an_unparseable_endpoint_survives_to_be_rejected_downstream() {
        // `probe_and_save` reports AI_EMBEDDING_CONFIG_INVALID for these; the
        // normalizer must not swallow them or paper over them with a path.
        assert_eq!(normalize_embedding_endpoint(" not a url "), "not a url");
        assert_eq!(normalize_embedding_endpoint(""), "");
    }

    #[test]
    fn rrf_promotes_a_chunk_returned_by_both_retrievers() {
        let ranked = rrf_merge(
            &["lexical".to_string(), "both".to_string()],
            &["semantic".to_string(), "both".to_string()],
        );
        assert_eq!(ranked[0].0, "both");
        assert_eq!(ranked[1].0, "lexical");
        assert_eq!(ranked[2].0, "semantic");
    }

    #[test]
    fn missing_semantic_results_keep_lexical_rank_order() {
        let ranked = rrf_merge(&["first".to_string(), "second".to_string()], &[]);
        assert_eq!(
            ranked
                .into_iter()
                .map(|(chunk_id, _)| chunk_id)
                .collect::<Vec<_>>(),
            vec!["first", "second"]
        );
    }

    fn insert_vector(conn: &Connection, chunk_id: &str, vector: &[f32]) {
        conn.execute(
            "INSERT INTO book_chunk_embeddings
             (chunk_id, book_id, embedding, dimensions, model, source_sha256, created_at)
             VALUES (?1, 'book', ?2, ?3, 'model', 'hash', 1)",
            params![chunk_id, embedding_blob(vector), vector.len() as i64],
        )
        .unwrap();
    }

    #[test]
    fn sqlite_vec_returns_nearest_chunks_for_a_book() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let mut near = vec![0.0; DEFAULT_EMBEDDING_DIMENSIONS];
        near[0] = 1.0;
        let mut far = vec![0.0; DEFAULT_EMBEDDING_DIMENSIONS];
        far[1] = 1.0;
        insert_vector(&conn, "far", &far);
        insert_vector(&conn, "near", &near);

        assert_eq!(
            vector_ranks(&conn, "book", &near, 12, None).unwrap(),
            vec!["near", "far"]
        );
    }

    #[test]
    fn vector_ranks_filter_chunks_after_the_spoiler_cutoff() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = vec![1.0; DEFAULT_EMBEDDING_DIMENSIONS];
        for (id, section) in [("allowed", 0_i64), ("blocked", 2_i64)] {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?2, ?1, ?1, 1, 1)",
                params![id, section],
            )
            .unwrap();
            insert_vector(&conn, id, &query);
        }
        assert_eq!(
            vector_ranks(&conn, "book", &query, 12, Some(SpoilerCutoff::Section(0))).unwrap(),
            vec!["allowed"]
        );
    }

    /// Vectors left from an earlier dimension setting sit beside the current
    /// ones until they are recomputed, and must be skipped rather than fail
    /// the whole search on a length mismatch.
    #[test]
    fn vector_ranks_skip_vectors_of_another_dimension() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        insert_vector(&conn, "old", &[0.25, 0.5]);
        insert_vector(&conn, "current", &[0.25, 0.5, 0.75]);
        assert_eq!(
            vector_ranks(&conn, "book", &[0.25, 0.5, 0.75], 12, None).unwrap(),
            vec!["current"]
        );
    }

    #[test]
    fn the_migration_leaves_one_copy_of_each_chunk_vector() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'book_chunk_vectors'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tables, 0);
    }

    fn test_source(model: &str) -> EmbeddingSource {
        EmbeddingSource {
            profile_id: "test".to_string(),
            endpoint: "https://example.invalid".to_string(),
            model: model.to_string(),
            api_key: None,
            dimensions: 3,
        }
    }

    fn insert_chunk(conn: &Connection, id: &str, context_line: Option<&str>) {
        conn.execute(
            "INSERT INTO book_chunks
             (id, book_id, chunk_index, section_index, text, snippet, token_estimate, context_line, created_at)
             VALUES (?1, 'book', 0, 0, ?1, ?1, 1, ?2, 1)",
            params![id, context_line],
        )
        .unwrap();
    }

    fn insert_embedding(conn: &Connection, chunk_id: &str, model: &str, context_sha256: &str) {
        conn.execute(
            "INSERT INTO book_chunk_embeddings
             (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, created_at)
             VALUES (?1, 'book', ?2, 3, ?3, 'hash', ?4, 1)",
            params![
                chunk_id,
                embedding_blob(&[0.0_f32, 0.0, 0.0]),
                model,
                context_sha256
            ],
        )
        .unwrap();
    }

    #[test]
    fn embedding_input_is_byte_identical_to_bare_text_when_there_is_no_context_line() {
        // The most important regression: a book with no identity sentences
        // must embed exactly as it does today.
        assert_eq!(
            embedding_input("", "the raw chunk text"),
            "the raw chunk text"
        );
    }

    #[test]
    fn embedding_input_prefixes_the_context_line_when_present() {
        assert_eq!(
            embedding_input(
                "Darcy proposes to Elizabeth.",
                "She stared, coloured, doubted."
            ),
            "Darcy proposes to Elizabeth. —— She stared, coloured, doubted."
        );
    }

    #[test]
    fn context_sha256_hex_is_empty_for_no_context_line_and_stable_for_a_real_one() {
        assert_eq!(context_sha256_hex(""), "");
        let first = context_sha256_hex("a line");
        let second = context_sha256_hex("a line");
        assert!(!first.is_empty());
        assert_eq!(first, second);
        assert_ne!(first, context_sha256_hex("a different line"));
    }

    #[test]
    fn has_complete_embeddings_is_false_when_context_sha256_is_stale() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            // Embedded back when this chunk had no identity sentence yet.
            insert_embedding(&conn, "chunk", "model", "");
        }
        // The chunk now has a context line the stored embedding never saw —
        // this is the invalidation matrix's "重新生成身份句" row, and it must
        // register as incomplete so `ensure_embeddings` picks the chunk back
        // up.
        assert!(!has_complete_embeddings(&db, "book", &test_source("model")).unwrap());
    }

    #[test]
    fn has_complete_embeddings_is_true_when_context_sha256_matches() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            insert_embedding(
                &conn,
                "chunk",
                "model",
                &context_sha256_hex("an identity sentence"),
            );
        }
        assert!(has_complete_embeddings(&db, "book", &test_source("model")).unwrap());
    }

    #[test]
    fn switching_embedding_model_does_not_clear_the_context_line() {
        // Invalidation matrix row 1: changing the embedding model must force
        // a recompute of the vector, but the identity sentence itself — a
        // chat-model artifact, unrelated to which embedding model is
        // configured — must survive untouched so it doesn't have to be
        // regenerated (and repaid for) on every embedding-model switch.
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            insert_embedding(
                &conn,
                "chunk",
                "old-model",
                &context_sha256_hex("an identity sentence"),
            );
        }
        assert!(!has_complete_embeddings(&db, "book", &test_source("new-model")).unwrap());
        let conn = db.reader();
        let context_line: String = conn
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'chunk'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(context_line, "an identity sentence");
    }

    enum LocalReply {
        Json(&'static str),
        Error,
        Stall,
        OversizedLength,
        OversizedChunks,
    }

    async fn local_embedding_server(
        replies: Vec<LocalReply>,
        delay: std::time::Duration,
    ) -> (
        String,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let captured = Arc::clone(&seen);
        let task = tokio::spawn(async move {
            for reply in replies {
                let (mut stream, _) = listener.accept().await.unwrap();
                let seen = Arc::clone(&captured);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 4096];
                    loop {
                        let read = stream.read(&mut buffer).await.unwrap();
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..read]);
                        if let Some(end) =
                            request.windows(4).position(|window| window == b"\r\n\r\n")
                        {
                            let headers = String::from_utf8_lossy(&request[..end]);
                            let length = headers
                                .lines()
                                .find_map(|line| {
                                    let (name, value) = line.split_once(':')?;
                                    name.eq_ignore_ascii_case("content-length")
                                        .then(|| value.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if request.len() >= end + 4 + length {
                                break;
                            }
                        }
                    }
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(delay).await;
                    match reply {
                        LocalReply::Json(body) => {
                            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                            let _ = stream.write_all(response.as_bytes()).await;
                        }
                        LocalReply::Error => {
                            let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
                        }
                        LocalReply::Stall => {
                            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n").await;
                            // End when cancellation/timeout drops the HTTP response.
                            let _ = stream.read(&mut buffer).await;
                        }
                        LocalReply::OversizedLength => {
                            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", MAX_EMBEDDING_RESPONSE_BYTES + 1);
                            let _ = stream.write_all(response.as_bytes()).await;
                        }
                        LocalReply::OversizedChunks => {
                            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await;
                            let chunk = vec![b' '; 1024 * 1024];
                            for _ in 0..=MAX_EMBEDDING_RESPONSE_BYTES / chunk.len() {
                                if stream.write_all(b"100000\r\n").await.is_err()
                                    || stream.write_all(&chunk).await.is_err()
                                    || stream.write_all(b"\r\n").await.is_err()
                                {
                                    return;
                                }
                            }
                            let _ = stream.write_all(b"0\r\n\r\n").await;
                        }
                    }
                });
            }
        });
        (endpoint, seen, task)
    }

    const LOCAL_VECTOR: &str = r#"{"data":[{"index":0,"embedding":[0.1,0.2,0.3]}]}"#;

    fn indexed_database() -> (tempfile::TempDir, Arc<Db>) {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::init(directory.path()).unwrap());
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", None);
            conn.execute(
                "INSERT INTO book_index_state
                (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                VALUES ('book', 'hash', 1, 1, 'ready', 1)",
                [],
            )
            .unwrap();
        }
        (directory, db)
    }

    #[tokio::test]
    async fn embedding_success_reads_the_complete_body() {
        let (endpoint, _, task) = local_embedding_server(
            vec![LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::ZERO,
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let vectors = embeddings_with_timeout(
            &source,
            vec!["input".into()],
            true,
            false,
            std::time::Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(vectors, vec![vec![0.1, 0.2, 0.3]]);
        task.abort();
    }

    #[tokio::test]
    async fn embedding_deadline_includes_a_stalled_200_body() {
        let (endpoint, _, task) =
            local_embedding_server(vec![LocalReply::Stall], std::time::Duration::ZERO).await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            embeddings_with_timeout(
                &source,
                vec!["input".into()],
                true,
                false,
                std::time::Duration::from_millis(100),
            ),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(AppError::Ai(message)) if message == "AI_TOTAL_TIMEOUT"));
        task.abort();
    }

    #[tokio::test]
    async fn embedding_rejects_both_declared_and_chunked_oversized_bodies() {
        for reply in [LocalReply::OversizedLength, LocalReply::OversizedChunks] {
            let (endpoint, _, task) =
                local_embedding_server(vec![reply], std::time::Duration::ZERO).await;
            let mut source = test_source("model");
            source.endpoint = endpoint;
            let result = embeddings_with_timeout(
                &source,
                vec!["input".into()],
                true,
                false,
                std::time::Duration::from_secs(5),
            )
            .await;
            assert!(
                matches!(result, Err(AppError::Ai(message)) if message == "AI_EMBEDDING_RESPONSE_INVALID")
            );
            task.abort();
        }
    }

    #[tokio::test]
    async fn concurrent_embedding_backfills_wait_then_recheck_missing_chunks() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, task) = local_embedding_server(
            vec![
                LocalReply::Json(LOCAL_VECTOR),
                LocalReply::Json(LOCAL_VECTOR),
            ],
            std::time::Duration::from_millis(100),
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let (first, second) = tokio::join!(
            ensure_embeddings(&db, "book", &source, None),
            ensure_embeddings(&db, "book", &source, None)
        );
        first.unwrap();
        second.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 1);
        task.abort();
    }

    #[tokio::test]
    async fn failed_embedding_backfill_releases_the_job_for_a_waiter_to_retry() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, task) = local_embedding_server(
            vec![LocalReply::Error, LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::from_millis(30),
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let (first, second) = tokio::join!(
            ensure_embeddings(&db, "book", &source, None),
            ensure_embeddings(&db, "book", &source, None)
        );
        assert!(first.is_err());
        second.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 2);
        task.abort();
    }

    #[tokio::test]
    async fn cancelling_embedding_backfill_releases_the_job_for_retry() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, server) = local_embedding_server(
            vec![LocalReply::Stall, LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::ZERO,
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let first_db = Arc::clone(&db);
        let first_source = source.clone();
        let first =
            tokio::spawn(
                async move { ensure_embeddings(&first_db, "book", &first_source, None).await },
            );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while seen.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        first.abort();
        let _ = first.await;
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            ensure_embeddings(&db, "book", &source, None),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 2);
        server.abort();
    }

    #[test]
    fn embedding_jobs_share_clones_but_isolate_database_book_and_source() {
        let (_first_directory, first) = indexed_database();
        let (_second_directory, second) = indexed_database();
        let source = test_source("model");
        let job = embedding_job(&first, "book", &source);
        assert!(Arc::ptr_eq(&job, &embedding_job(&first, "book", &source)));
        assert!(!Arc::ptr_eq(&job, &embedding_job(&second, "book", &source)));
        assert!(!Arc::ptr_eq(&job, &embedding_job(&first, "other", &source)));
        assert!(!Arc::ptr_eq(
            &job,
            &embedding_job(&first, "book", &test_source("other"))
        ));
    }

    async fn capturing_embedding_server(
        reply_count: usize,
    ) -> (
        String,
        Arc<Mutex<Vec<serde_json::Value>>>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let captured = Arc::new(Mutex::new(Vec::new()));
        let recorded = Arc::clone(&captured);
        let task = tokio::spawn(async move {
            for _ in 0..reply_count {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 4096];
                let body_start = loop {
                    let read = stream.read(&mut buffer).await.unwrap();
                    assert!(read > 0, "unexpected EOF reading embedding request");
                    request.extend_from_slice(&buffer[..read]);
                    if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..end]);
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                let (name, value) = line.split_once(':')?;
                                name.eq_ignore_ascii_case("content-length")
                                    .then(|| value.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break end + 4;
                        }
                    }
                };
                let json: serde_json::Value =
                    serde_json::from_slice(&request[body_start..]).unwrap();
                recorded.lock().unwrap().push(json);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{LOCAL_VECTOR}",
                    LOCAL_VECTOR.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (endpoint, captured, task)
    }

    #[test]
    fn qwen3_embedding_models_receive_instruct_query_prefix() {
        let query = "Why did Darcy refuse to dance?";
        let expected = format!("Instruct: {QWEN3_QUERY_INSTRUCT}\nQuery:{query}");
        for model in [
            "qwen3-embedding",
            "qwen3-embedding-0.6b",
            "Qwen/Qwen3-Embedding-0.6B",
            "Qwen/Qwen3-Embedding-4B",
            "Pro/Qwen/Qwen3-Embedding-8B",
            "qwen.qwen3-embedding-8b",
            "qwen3-embedding:0.6b",
            "hf.co/Qwen/Qwen3-Embedding-0.6B-GGUF:Q8_0",
            "Qwen3-Embedding-0.6B-Q8_0.gguf",
            "text-embedding-qwen3-embedding-0.6b",
            "C:\\models\\Qwen3-Embedding-0.6B.gguf",
            "qwen3_embedding_0.6b",
        ] {
            assert_eq!(
                format_query_for_model(model, query.to_string()),
                expected,
                "expected Qwen3 Instruct prefix for model {model:?}"
            );
        }
    }

    #[test]
    fn non_qwen3_embedding_models_pass_query_through_unchanged() {
        let query = "达西为什么拒绝跳舞？";
        for model in [
            "text-embedding-3-small",
            "openai/text-embedding-3-large",
            "BAAI/bge-m3",
            "bge-large-zh-v1.5",
            "jinaai/jina-embeddings-v3",
            "nomic-embed-text:latest",
            "Qwen/Qwen3-Reranker-0.6B",
            "qwen3:8b",
            "text-embedding-v4",
            "",
        ] {
            assert_eq!(
                format_query_for_model(model, query.to_string()),
                query,
                "expected verbatim passthrough for model {model:?}"
            );
        }
    }

    #[tokio::test]
    async fn query_embedding_prefixes_only_qwen3_and_embed_alias_never_prefixes() {
        let (_directory, db) = indexed_database();
        let (endpoint, captured, server) = capturing_embedding_server(3).await;

        let mut qwen = test_source("Qwen/Qwen3-Embedding-0.6B");
        qwen.endpoint = endpoint.clone();
        query_embedding(&qwen, "达西为什么拒绝跳舞？".to_string())
            .await
            .unwrap();

        let mut openai = test_source("text-embedding-3-small");
        openai.endpoint = endpoint.clone();
        query_embedding(&openai, "达西为什么拒绝跳舞？".to_string())
            .await
            .unwrap();

        embed_alias(&db, &qwen, "alias-1", "book", "那个傲慢的有钱绅士")
            .await
            .unwrap();

        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 3);
        assert_eq!(
            requests[0]["input"],
            serde_json::json!([format!(
                "Instruct: {QWEN3_QUERY_INSTRUCT}\nQuery:达西为什么拒绝跳舞？"
            )])
        );
        assert_eq!(
            requests[1]["input"],
            serde_json::json!(["达西为什么拒绝跳舞？"])
        );
        // Stored description alias must never receive the query-side Instruct prefix.
        assert_eq!(
            requests[2]["input"],
            serde_json::json!(["那个傲慢的有钱绅士"])
        );
        let stored: i64 = db
            .reader()
            .query_row(
                "SELECT COUNT(*) FROM book_person_alias_embeddings WHERE alias_id = 'alias-1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, 1);
        server.abort();
    }

    #[test]
    fn rrf_k_10_ranks_single_channel_first_above_dual_channel_fiftieth() {
        let mut lexical: Vec<String> = (1..=50).map(|i| format!("lex-{i}")).collect();
        lexical[0] = "single-first".to_string();
        lexical[49] = "dual-fiftieth".to_string();

        let mut semantic: Vec<String> = (1..=50).map(|i| format!("sem-{i}")).collect();
        semantic[49] = "dual-fiftieth".to_string();

        let ranked = rrf_merge(&lexical, &semantic);
        let single_pos = ranked
            .iter()
            .position(|(id, _)| id == "single-first")
            .unwrap();
        let dual_pos = ranked
            .iter()
            .position(|(id, _)| id == "dual-fiftieth")
            .unwrap();
        assert!(
            single_pos < dual_pos,
            "single #1 (pos {single_pos}) must outrank dual #50 (pos {dual_pos}) at RRF k=10"
        );
        assert!((ranked[single_pos].1 - (-1.0 / 11.0)).abs() < 1e-12);
        assert!((ranked[dual_pos].1 - (-2.0 / 60.0)).abs() < 1e-12);
    }

    #[test]
    fn vector_ranks_do_not_starve_at_ten_percent_progress() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // 200 chunks across 20 sections: sections 0..=1 (20 chunks) are the
        // first 10% read so far; sections 2..20 (180 chunks) are unread and
        // deliberately closer to the query than every read chunk.
        for chunk_index in 0..200_i64 {
            let section_index = chunk_index / 10;
            let id = format!("c-{chunk_index:03}");
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?3, ?1, ?1, 1, 1)",
                params![id, chunk_index, section_index],
            )
            .unwrap();
            let vec = if section_index <= 1 {
                [0.5_f32, 0.1 + 0.01 * chunk_index as f32, 0.0]
            } else {
                query
            };
            insert_vector(&conn, &id, &vec);
        }

        let results =
            vector_ranks(&conn, "book", &query, 20, Some(SpoilerCutoff::Section(1))).unwrap();
        let expected: Vec<String> = (0..20).map(|i| format!("c-{i:03}")).collect();
        assert_eq!(results, expected);
    }

    #[test]
    fn vector_ranks_sql_pushdown_enforces_character_and_section_prefix_cutoffs() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        let rows = [
            ("sec0-c0", 0_i64, 0_i64, Some(40_i64), [0.5_f32, 0.3, 0.0]),
            ("sec1-c1", 1, 1, Some(100), [0.5, 0.2, 0.0]),
            ("sec1-c2-null-end", 2, 1, None, [0.9, 0.0, 0.0]),
            ("sec1-c3-unread", 3, 1, Some(150), [1.0, 0.0, 0.0]),
        ];
        for (id, chunk_index, section_index, char_end, vec) in &rows {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?3, ?4, ?1, ?1, 1, 1)",
                params![id, chunk_index, section_index, char_end],
            )
            .unwrap();
            insert_vector(&conn, id, vec);
        }
        // Add 60 closer unread chunks in section 2 (> top_k * 4 for top_k = 5).
        for offset in 0..60_i64 {
            let chunk_index = 10 + offset;
            let id = format!("sec2-{offset:02}");
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, 2, ?3, ?1, ?1, 1, 1)",
                params![id, chunk_index, 200 + offset * 10],
            )
            .unwrap();
            insert_vector(&conn, &id, &query);
        }

        // Character cutoff admits char_end <= 100 and excludes NULL char_end and > 100.
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                5,
                Some(SpoilerCutoff::Character(100))
            )
            .unwrap(),
            vec!["sec1-c1", "sec0-c0"]
        );

        // SectionPrefix admits section < 1 and (section == 1 && chunk_index <= 2).
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                5,
                Some(SpoilerCutoff::SectionPrefix {
                    section: 1,
                    chunk_index: 2,
                }),
            )
            .unwrap(),
            vec!["sec1-c2-null-end", "sec1-c1", "sec0-c0"]
        );
    }

    #[test]
    fn embedding_input_with_title_formats_c5b_prefix_and_bridge_context() {
        assert_eq!(embedding_input_with_title(None, "", "raw text"), "raw text");
        assert_eq!(
            embedding_input_with_title(None, "ctx line", "raw text"),
            "ctx line —— raw text"
        );
        assert_eq!(
            embedding_input_with_title(Some("I. A SCANDAL IN BOHEMIA"), "", "raw text"),
            "I. A SCANDAL IN BOHEMIA —— raw text"
        );
        assert_eq!(
            embedding_input_with_title(
                Some("I. A SCANDAL IN BOHEMIA"),
                "Holmes meets the King of Bohemia.",
                "raw text"
            ),
            "I. A SCANDAL IN BOHEMIA · Holmes meets the King of Bohemia. —— raw text"
        );

        assert_eq!(join_bridge_context("", ""), "");
        assert_eq!(join_bridge_context("Left.", ""), "Left.");
        assert_eq!(join_bridge_context("", "Right."), "Right.");
        assert_eq!(join_bridge_context("Same.", "Same."), "Same.");
        assert_eq!(join_bridge_context("Left.", "Right."), "Left.; Right.");
    }

    #[tokio::test]
    async fn legacy_parent_without_informative_title_skips_reembed_while_titled_chunk_updates() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, source_format, render_format,
                     status, progress, created_at, updated_at)
                 VALUES ('book', 'The Adventures of Sherlock Holmes', 'Doyle', 'books/b.epub',
                     'epub', 'epub', 'reading', 50, 1, 1)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_index_state
                 (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('book', 'hash', 1, 2, 'ready', 1)",
                [],
            )
            .unwrap();
            // Section 0 has a generic title -> legacy pre-096 row (embed_input_sha256 = '') stays valid.
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, context_line, created_at)
                 VALUES ('generic', 'book', 0, 0, 'Chapter 1', 'Short generic passage.',
                         'Short generic passage.', 5, 'Ctx A', 1)",
                [],
            )
            .unwrap();
            // Section 1 has an informative title -> legacy row must be re-embedded with title prefix.
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, context_line, created_at)
                 VALUES ('titled', 'book', 1, 1, 'I. A SCANDAL IN BOHEMIA', 'Short titled passage.',
                         'Short titled passage.', 5, 'Ctx B', 1)",
                [],
            )
            .unwrap();
            insert_embedding(&conn, "generic", "model", &context_sha256_hex("Ctx A"));
            insert_embedding(&conn, "titled", "model", &context_sha256_hex("Ctx B"));
        }

        let (endpoint, captured, server) = capturing_embedding_server(1).await;
        let mut source = test_source("model");
        source.endpoint = endpoint;

        assert!(
            !has_complete_embeddings(&db, "book", &source).unwrap(),
            "chunk with informative section title and empty embed_input_sha256 must be refreshed"
        );
        ensure_embeddings(&db, "book", &source, None).await.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());

        let requests = captured.lock().unwrap();
        assert_eq!(requests.len(), 1);
        assert_eq!(
            requests[0]["input"],
            serde_json::json!(["I. A SCANDAL IN BOHEMIA · Ctx B —— Short titled passage."]),
            "only the chunk with an informative section title should be re-embedded"
        );
        server.abort();
    }

    fn insert_subchunk_vector(
        conn: &Connection,
        id: &str,
        parent_chunk_id: &str,
        bridge_chunk_id: Option<&str>,
        sub_index: i64,
        vector: &[f32],
    ) {
        conn.execute(
            "INSERT INTO book_subchunk_embeddings
             (id, book_id, parent_chunk_id, bridge_chunk_id, sub_index, embedding,
              dimensions, model, source_sha256, input_sha256, created_at)
             VALUES (?1, 'book', ?2, ?3, ?4, ?5, ?6, 'model', 'hash', ?1, 1)",
            params![
                id,
                parent_chunk_id,
                bridge_chunk_id,
                sub_index,
                embedding_blob(vector),
                vector.len() as i64
            ],
        )
        .unwrap();
    }

    #[test]
    fn vector_ranks_falls_back_to_parent_when_subchunks_missing_and_boosts_when_present() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // Parent A is closer to query than Parent B.
        insert_vector(&conn, "parent-a", &[0.8, 0.6, 0.0]); // cos = 0.80
        insert_vector(&conn, "parent-b", &[0.5, 0.866, 0.0]); // cos ≈ 0.50
        insert_vector(&conn, "short-c", &[0.9, 0.436, 0.0]); // cos ≈ 0.90

        // 1) No subchunks at all (upgraded old book) -> seamless parent-vector fallback.
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, None).unwrap(),
            vec!["short-c", "parent-a", "parent-b"]
        );

        // 2) Add intra-chunk subchunks: parent-b gets a pinpoint subchunk match (cos = 1.0),
        //    parent-a's subchunk stays at 0.70, short-c has no intra-chunk subchunk (only a weak bridge).
        insert_subchunk_vector(
            &conn,
            "parent-a:sub:0",
            "parent-a",
            None,
            0,
            &[0.7, 0.714, 0.0],
        );
        insert_subchunk_vector(
            &conn,
            "parent-b:sub:0",
            "parent-b",
            None,
            0,
            &[1.0, 0.0, 0.0],
        );
        insert_subchunk_vector(
            &conn,
            "short-c:bridge:parent-a",
            "short-c",
            Some("parent-a"),
            0,
            &[0.1, 0.995, 0.0],
        );

        // Expected scores:
        // - short-c: no intra sub -> max(0.1, 0.90) = 0.90 -> 0.90 (not penalized by weak bridge!)
        // - parent-b: 0.65 * 1.0 + 0.35 * 0.50 = 0.825
        // - parent-a: 0.65 * 0.70 + 0.35 * 0.80 = 0.735
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, None).unwrap(),
            vec!["short-c", "parent-b", "parent-a"]
        );
    }

    #[test]
    fn vector_ranks_bridge_subchunk_requires_both_parents_to_pass_spoiler_cutoff() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // Three chunks in section 0:
        // - `other` (chunk 0, read): parent cos = 0.75
        // - `c0`    (chunk 1, read): parent cos = 0.50
        // - `c1`    (chunk 2, unread at cutoff=1 / char=100): parent cos = 0.40
        // Bridge `(c0, c1)` has cos = 1.0 (spoiler content from c1!).
        for (id, chunk_index, char_end, vec) in [
            ("other", 0_i64, 50_i64, [0.75_f32, 0.661, 0.0]),
            ("c0", 1, 100, [0.50, 0.866, 0.0]),
            ("c1", 2, 200, [0.40, 0.916, 0.0]),
        ] {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, 0, ?3, ?1, ?1, 1, 1)",
                params![id, chunk_index, char_end],
            )
            .unwrap();
            insert_vector(&conn, id, &vec);
        }
        insert_subchunk_vector(&conn, "other:sub:0", "other", None, 0, &[0.75, 0.661, 0.0]);
        insert_subchunk_vector(&conn, "c0:sub:0", "c0", None, 0, &[0.50, 0.866, 0.0]);
        insert_subchunk_vector(&conn, "c1:sub:0", "c1", None, 0, &[0.40, 0.916, 0.0]);
        insert_subchunk_vector(&conn, "c0:bridge:c1", "c0", Some("c1"), 1, &[1.0, 0.0, 0.0]);

        // Under SectionPrefix(section=0, chunk_index=1), c1 is unread -> bridge (c0, c1) MUST be ignored,
        // so c0 stays at 0.50 and ranks behind `other` (0.75).
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::SectionPrefix {
                    section: 0,
                    chunk_index: 1,
                }),
            )
            .unwrap(),
            vec!["other", "c0"]
        );

        // Under Character(100), c1 (char_end=200) is unread -> bridge (c0, c1) MUST also be ignored.
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::Character(100)),
            )
            .unwrap(),
            vec!["other", "c0"]
        );

        // Once both c0 and c1 pass SectionPrefix(0, 2) or Character(200) or Section(0),
        // the bridge scores (0.65 * 1.0 + 0.35 * 0.50 = 0.825 > 0.75), promoting c0 to #1!
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::SectionPrefix {
                    section: 0,
                    chunk_index: 2,
                }),
            )
            .unwrap(),
            vec!["c0", "c1", "other"]
        );
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::Character(200)),
            )
            .unwrap(),
            vec!["c0", "c1", "other"]
        );
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, Some(SpoilerCutoff::Section(0))).unwrap(),
            vec!["c0", "c1", "other"]
        );
    }

    #[tokio::test]
    async fn ensure_embeddings_populates_parents_and_subchunks_and_skips_when_current() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let long_a = (0..220)
            .map(|i| format!("alpha{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        let long_b = (0..220)
            .map(|i| format!("beta{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO book_index_state
                 (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES ('book', 'hash', 1, 2, 'ready', 1)",
                [],
            )
            .unwrap();
            for (idx, (id, text, ctx)) in [
                ("c0", long_a.as_str(), "Context zero"),
                ("c1", long_b.as_str(), "Context one"),
            ]
            .iter()
            .enumerate()
            {
                conn.execute(
                    "INSERT INTO book_chunks
                     (id, book_id, chunk_index, section_index, section_title, text, snippet,
                      token_estimate, context_line, created_at)
                     VALUES (?1, 'book', ?2, 0, 'II. THE RED-HEADED LEAGUE', ?3, 'snip', 300, ?4, 1)",
                    params![id, idx as i64, text, ctx],
                )
                .unwrap();
            }
        }

        // Start a tiny dynamic OpenAI-shaped server returning one 3-dim vector per input.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let batch_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen_inputs = Arc::new(Mutex::new(Vec::<String>::new()));
        let calls_ref = Arc::clone(&batch_calls);
        let inputs_ref = Arc::clone(&seen_inputs);
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let calls = Arc::clone(&calls_ref);
                let seen = Arc::clone(&inputs_ref);
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    let mut buf = [0u8; 8192];
                    let body_start = loop {
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        req.extend_from_slice(&buf[..n]);
                        if let Some(end) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&req[..end]);
                            let len = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if req.len() >= end + 4 + len {
                                break end + 4;
                            }
                        }
                    };
                    calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let json: serde_json::Value =
                        serde_json::from_slice(&req[body_start..]).unwrap();
                    let arr = json["input"].as_array().unwrap();
                    {
                        let mut guard = seen.lock().unwrap();
                        for v in arr {
                            guard.push(v.as_str().unwrap().to_string());
                        }
                    }
                    let data: Vec<_> = (0..arr.len())
                        .map(|i| serde_json::json!({"index": i, "embedding": [0.1, 0.2, 0.3]}))
                        .collect();
                    let body = serde_json::json!({"data": data}).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mut source = test_source("model");
        source.endpoint = endpoint;

        ensure_embeddings(&db, "book", &source, None).await.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());

        let (parent_count, intra_count, bridge_count): (i64, i64, i64) = {
            let conn = db.reader();
            (
                conn.query_row(
                    "SELECT COUNT(*) FROM book_chunk_embeddings WHERE book_id = 'book'",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
                conn.query_row(
                    "SELECT COUNT(*) FROM book_subchunk_embeddings WHERE book_id = 'book' AND bridge_chunk_id IS NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
                conn.query_row(
                    "SELECT COUNT(*) FROM book_subchunk_embeddings WHERE book_id = 'book' AND bridge_chunk_id IS NOT NULL",
                    [],
                    |r| r.get(0),
                )
                .unwrap(),
            )
        };
        assert_eq!(parent_count, 2);
        assert!(
            intra_count >= 4,
            "two ~300-token chunks must yield >= 4 intra subchunks, got {intra_count}"
        );
        assert_eq!(
            bridge_count, 1,
            "two same-section chunks must yield 1 bridge"
        );
        assert_eq!(
            batch_calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "parents and subchunks share one unified batch when total <= 32"
        );
        // Verify bridge input carries informative title + joined context lines.
        {
            let inputs = seen_inputs.lock().unwrap();
            assert!(inputs.iter().any(|s| {
                s.starts_with("II. THE RED-HEADED LEAGUE · Context zero; Context one —— ")
            }));
        }

        // Second run must be a no-op (0 additional requests).
        ensure_embeddings(&db, "book", &source, None).await.unwrap();
        assert_eq!(batch_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        server.abort();
    }

    #[test]
    fn has_usable_parent_embeddings_allows_old_book_missing_subchunks_and_checks_model_and_dim() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let long_text = (0..260)
            .map(|i| format!("token{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, render_format,
                                    progress, created_at, updated_at)
                 VALUES ('book', 'Book', 'Author', '/tmp/b.epub', 'epub', 'epub', 0, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, created_at)
                 VALUES ('c0', 'book', 0, 0, 'Chapter 1', ?1, 'snip', 300, 1)",
                params![long_text],
            )
            .unwrap();
        }
        let source = EmbeddingSource {
            profile_id: "p".to_string(),
            endpoint: "http://127.0.0.1:9/v1/embeddings".to_string(),
            model: "qwen3-embedding-0.6b".to_string(),
            api_key: None,
            dimensions: 4,
        };
        assert!(!has_usable_parent_embeddings(&db, "book", &source).unwrap());
        assert!(!has_complete_embeddings(&db, "book", &source).unwrap());

        // Insert only a legacy parent embedding (no C4 subchunks yet).
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO book_chunk_embeddings
                 (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, embed_input_sha256, created_at)
                 VALUES ('c0', 'book', ?1, 4, 'qwen3-embedding-0.6b', 'sha', ?2, '', 1)",
                params![embedding_blob(&[1.0, 0.0, 0.0, 0.0]), context_sha256_hex("")],
            )
            .unwrap();
        }
        assert!(
            !has_complete_embeddings(&db, "book", &source).unwrap(),
            "missing C4 subchunks must keep has_complete_embeddings false"
        );
        assert!(
            has_usable_parent_embeddings(&db, "book", &source).unwrap(),
            "existing matching parent vector must keep current turn on hybrid retrieval"
        );

        let other_model = EmbeddingSource {
            model: "text-embedding-3-small".to_string(),
            ..source.clone()
        };
        assert!(!has_usable_parent_embeddings(&db, "book", &other_model).unwrap());

        let other_dim = EmbeddingSource {
            dimensions: 8,
            ..source
        };
        assert!(!has_usable_parent_embeddings(&db, "book", &other_dim).unwrap());
    }

    #[test]
    fn hybrid_retrieve_pools_50_per_channel_fuses_and_truncates_to_top_20_with_p1_neighbors() {
        use crate::ai::grounding::segment::{segment_for_fts, SegmentMode};

        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, render_format,
                                progress, created_at, updated_at)
             VALUES ('book', 'Book', 'Author', '/tmp/b.epub', 'epub', 'epub', 0, 0, 0)",
            [],
        )
        .unwrap();

        // Build 60 spaced candidate chunks (each with -1/+1 non-matching neighbors):
        // - `lex-0..35`: high lexical match, low semantic match (vec=[0, 1, 0, 0])
        // - `sem-0..35`: no lexical match, high semantic match (vec=[1, 0, 0, 0])
        // - `bridge-both`: appears at lexical rank ~36 (inside pool=50, outside top 20)
        //   AND semantic rank ~36 (inside pool=50, outside top 20). Under RRF k=10:
        //   single-channel rank #15 gets 1/25 = 0.040, while dual-channel rank #36
        //   gets 2/46 = 0.0435 — proving BOTH channels pooled past top-20 (pool=50)
        //   before RRF truncation to top-20!
        let mut next_idx = 1_i64;
        let insert_with_neighbors = |conn: &Connection,
                                     id: &str,
                                     center: i64,
                                     text: &str,
                                     vec: Option<&[f32]>| {
            for (offset, cid, body) in [
                (-1_i64, format!("{id}-L"), format!("LEFT_{id}")),
                (0_i64, id.to_string(), text.to_string()),
                (1_i64, format!("{id}-R"), format!("RIGHT_{id}")),
            ] {
                let cidx = center + offset;
                conn.execute(
                    "INSERT INTO book_chunks
                     (id, book_id, chunk_index, section_index, section_title, text, snippet,
                      token_estimate, created_at)
                     VALUES (?1, 'book', ?2, 0, 'Chapter 1', ?3, 'snip', 100, 1)",
                    params![cid, cidx, body],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                     VALUES (?1, '', '', ?2, 'book')",
                    params![segment_for_fts(&body, SegmentMode::Index), cid],
                )
                .unwrap();
            }
            if let Some(v) = vec {
                conn.execute(
                    "INSERT INTO book_chunk_embeddings
                     (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, embed_input_sha256, created_at)
                     VALUES (?1, 'book', ?2, 4, 'm', 'sha', '', '', 1)",
                    params![id, embedding_blob(v)],
                )
                .unwrap();
            }
        };

        // 25 lexical-only chunks with high term frequency (ranks 1..=25 in FTS, no vector).
        for i in 0..25 {
            let text = format!("lantern lantern lantern lexical only {i}");
            insert_with_neighbors(&conn, &format!("lex-{i:02}"), next_idx, &text, None);
            next_idx += 5;
        }
        // 25 semantic-only chunks with high cosine similarity (ranks 1..=25 in vector).
        for i in 0..25 {
            let text = format!("pure semantic passage number {i}");
            let score = 0.99 - (i as f32) * 0.01;
            insert_with_neighbors(
                &conn,
                &format!("sem-{i:02}"),
                next_idx,
                &text,
                Some(&[score, (1.0 - score * score).max(0.0).sqrt(), 0.0, 0.0]),
            );
            next_idx += 5;
        }
        // Dual-channel chunk placed at rank 26 in FTS (outside top 20, inside pool=50)
        // AND rank 26 in vector (cosine 0.50 < all 25 sem-* chunks >= 0.75).
        // Under RRF k=10: dual score = 2/36 = 0.0556, beating single-channel rank #8+
        // (1/18 = 0.0556), so it lands at fused rank #15 inside top 20.
        insert_with_neighbors(
            &conn,
            "dual-rank-26",
            next_idx,
            "lantern with extra filler words so its bm25 score sits behind every repeated lexical hit",
            Some(&[0.50, 0.866, 0.0, 0.0]),
        );

        let excerpts = hybrid_retrieve(
            &conn,
            "book",
            "lantern",
            &[1.0, 0.0, 0.0, 0.0],
            crate::ai::grounding::RETRIEVAL_BUDGET_TOKENS,
            None,
        )
        .unwrap();

        // Must be capped at CHAT_RETRIEVAL_MAX_HITS (20), NOT 51!
        assert_eq!(excerpts.len(), CHAT_RETRIEVAL_MAX_HITS);
        // `dual-rank-26` (rank 26 in both channels -> inside pool=50, outside top 20)
        // must survive RRF fusion into the top 20!
        assert!(
            excerpts.iter().any(|c| c.text.contains("filler words")),
            "dual-channel rank-26 chunk must survive via pool=50 RRF fusion"
        );
        // P1: only the top 5 fused hits expand ±1 neighbors; ranks 6–20 stay single chunks.
        let expanded = excerpts
            .iter()
            .filter(|c| c.text.contains("LEFT_") && c.text.contains("RIGHT_"))
            .count();
        assert_eq!(expanded, CHAT_NEIGHBOR_EXPAND_TOP_N);
    }

    #[test]
    fn vector_ranks_section_prior_preserves_order_for_single_section_book() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // Single-section book (e.g. a chapterless TXT): all chunks live in section 0.
        let rows = [
            ("c0", 0_i64, [0.40_f32, 0.9165, 0.0]),
            ("c1", 1, [0.95, 0.3122, 0.0]),
            ("c2", 2, [0.70, 0.7141, 0.0]),
            ("c3", 3, [0.85, 0.5268, 0.0]),
            ("c4", 4, [0.55, 0.8352, 0.0]),
        ];
        for (id, chunk_index, vec) in rows {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, 0, ?3, ?1, ?1, 1, 1)",
                params![id, chunk_index, (chunk_index + 1) * 100],
            )
            .unwrap();
            insert_vector(&conn, id, &vec);
        }

        let expected = vec!["c1", "c3", "c2", "c4", "c0"];
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, None).unwrap(),
            expected
        );
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, Some(SpoilerCutoff::Section(0))).unwrap(),
            expected
        );
    }

    #[test]
    fn vector_ranks_section_prior_lifts_strong_section_sibling_without_inflating_single_chunk_section(
    ) {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // Section 0 (single-chunk section): lone = 0.68 -> sec_max = 0.68 -> final = 0.68 (no inflation)
        // Section 1 (multi-chunk strong section):
        //   anchor = 0.96 -> sec_max = 0.96 -> final = 0.96
        //   sibling = 0.65 -> 0.85 * 0.65 + 0.15 * 0.96 = 0.6965 > 0.68 (lifted above lone!)
        // Section 2 (single-chunk weaker section):
        //   weak = 0.67 -> sec_max = 0.67 -> final = 0.67 < 0.68 (stays below lone!)
        let rows = [
            (
                "sec0-lone",
                0_i64,
                0_i64,
                [0.68_f32, (1.0_f32 - 0.68 * 0.68).sqrt(), 0.0],
            ),
            (
                "sec1-anchor",
                1,
                1,
                [0.96, (1.0_f32 - 0.96 * 0.96).sqrt(), 0.0],
            ),
            (
                "sec1-sibling",
                2,
                1,
                [0.65, (1.0_f32 - 0.65 * 0.65).sqrt(), 0.0],
            ),
            (
                "sec2-weak",
                3,
                2,
                [0.67, (1.0_f32 - 0.67 * 0.67).sqrt(), 0.0],
            ),
        ];
        for (id, chunk_index, section_index, vec) in rows {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?3, ?4, ?1, ?1, 1, 1)",
                params![id, chunk_index, section_index, (chunk_index + 1) * 100],
            )
            .unwrap();
            insert_vector(&conn, id, &vec);
        }

        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, None).unwrap(),
            vec!["sec1-anchor", "sec1-sibling", "sec0-lone", "sec2-weak"]
        );
    }

    #[test]
    fn vector_ranks_section_prior_excludes_unread_chunks_under_spoiler_cutoff() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = [1.0_f32, 0.0, 0.0];

        // Section 0 (fully read): `sec0-other` has cos = 0.55.
        // Section 1 (partially read):
        //   - `sec1-read`   (chunk 1, char_end=100): cos = 0.50
        //   - `sec1-unread` (chunk 2, char_end=200): cos = 1.00 (spoiler!)
        // If `sec1-unread` leaked into section 1's max score before cutoff
        // filtering, `sec1-read` would score 0.85 * 0.50 + 0.15 * 1.00 = 0.575
        // and falsely jump ahead of `sec0-other` (0.55).
        let rows = [
            (
                "sec0-other",
                0_i64,
                0_i64,
                50_i64,
                [0.55_f32, (1.0_f32 - 0.55 * 0.55).sqrt(), 0.0],
            ),
            (
                "sec1-read",
                1,
                1,
                100,
                [0.50, (1.0_f32 - 0.50 * 0.50).sqrt(), 0.0],
            ),
            ("sec1-unread", 2, 1, 200, [1.00, 0.0, 0.0]),
            ("sec2-unread", 3, 2, 300, [1.00, 0.0, 0.0]),
        ];
        for (id, chunk_index, section_index, char_end, vec) in rows {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, char_end, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?3, ?4, ?1, ?1, 1, 1)",
                params![id, chunk_index, section_index, char_end],
            )
            .unwrap();
            insert_vector(&conn, id, &vec);
        }

        // SectionPrefix(1, 1): sec1-unread MUST NOT contribute to section 1's max.
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::SectionPrefix {
                    section: 1,
                    chunk_index: 1,
                }),
            )
            .unwrap(),
            vec!["sec0-other", "sec1-read"]
        );

        // Character(100): sec1-unread (char_end=200) MUST NOT contribute to section 1's max.
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::Character(100))
            )
            .unwrap(),
            vec!["sec0-other", "sec1-read"]
        );

        // Section(0): neither section 1 nor section 2 is admitted.
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, Some(SpoilerCutoff::Section(0))).unwrap(),
            vec!["sec0-other"]
        );

        // Once cutoff advances to admit `sec1-unread`, section 1's max becomes 1.00,
        // lifting `sec1-read` to 0.575 > 0.55 ahead of `sec0-other` (while `sec2-unread` stays blocked).
        assert_eq!(
            vector_ranks(&conn, "book", &query, 10, Some(SpoilerCutoff::Section(1))).unwrap(),
            vec!["sec1-unread", "sec1-read", "sec0-other"]
        );
        assert_eq!(
            vector_ranks(
                &conn,
                "book",
                &query,
                10,
                Some(SpoilerCutoff::Character(200))
            )
            .unwrap(),
            vec!["sec1-unread", "sec1-read", "sec0-other"]
        );
    }
}
