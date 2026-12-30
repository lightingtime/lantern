//! 设置 › 高级 › 问整本书: one switch (`ai_vector_retrieval`), and the books it
//! has got ready.
//!
//! With the switch on, opening a book computes the vectors a question about the
//! whole of it is answered from. Only those: context lines, summaries and
//! aliases use the chat model, have switches of their own, and still wait for a
//! discussion or 「整理整本书」.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use rusqlite::{params, OptionalExtension};
use tauri::State;
use tokio::sync::watch;

use super::{
    race_stop, try_register_unique_book_run, IndexPhase, IndexRunFailure, IndexStatus, StopSignal,
    BOOK_RUNS,
};
use crate::ai::grounding::{index, vector};
use crate::ai::router;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// The switches of the runs this module started, so that turning the feature
/// off stops them. Runs the reader started by hand are not in here.
static PREPARING: Mutex<Vec<(String, Arc<watch::Sender<bool>>)>> = Mutex::new(Vec::new());

/// Books whose last preparation ended in an error, for the length of the session.
static FAILED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// How many books the settings page lists, the most recently read first.
const LISTED_BOOKS: i64 = 30;

/// How long an opened book waits for an index someone else is building.
const INDEX_WAIT: std::time::Duration = std::time::Duration::from_secs(2);
const INDEX_WAITS: usize = 90;

/// How often a run looks whether the reader has changed the service under it.
const SOURCE_CHECK: std::time::Duration = std::time::Duration::from_secs(2);

fn set_failed(book_id: &str, failed: bool) {
    if let Ok(mut books) = FAILED.lock() {
        let books = books.get_or_insert_with(HashSet::new);
        if failed {
            books.insert(book_id.to_string());
        } else {
            books.remove(book_id);
        }
    }
}

struct PreparingGuard(Arc<watch::Sender<bool>>);

impl Drop for PreparingGuard {
    fn drop(&mut self) {
        if let Ok(mut runs) = PREPARING.lock() {
            runs.retain(|(_, sender)| !Arc::ptr_eq(sender, &self.0));
        }
    }
}

/// Stop every preparation started by opening a book. What it has already
/// written stays, so turning the switch on again carries on from there.
pub(crate) fn stop_opened_book_preparations() {
    if let Ok(runs) = PREPARING.lock() {
        for (_, stop) in runs.iter() {
            stop.send_replace(true);
        }
    }
}

fn switched_on(db: &Db) -> AppResult<bool> {
    let value: Option<String> = db
        .reader()
        .query_row(
            "SELECT value FROM settings WHERE key = 'ai_vector_retrieval'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.as_deref() == Some("true"))
}

/// The service the reader chose to prepare books with, or `None` while the
/// switch is off, no service fits, or the one that does has already refused.
/// A key resting after a failed chat request changes nothing here.
fn chosen_source(db: &Db, secrets: &Secrets) -> AppResult<Option<vector::EmbeddingSource>> {
    if !switched_on(db)? {
        return Ok(None);
    }
    let known = vector::availability(db, secrets)?;
    // For these two the line below has the answer: none, or the read error.
    let ask_again = ["requires_compatible_provider", "key_store_unreadable"];
    if !known.available && !ask_again.contains(&known.reason.as_deref().unwrap_or_default()) {
        return Ok(None);
    }
    router::chosen_embedding_source(db, secrets)
}

/// Get `book_id` (`None`: the book read last) ready for questions. Returns at
/// once; does nothing while the switch is off, and what goes wrong is logged.
pub(crate) fn start_preparing(db: &Db, secrets: &Secrets, book_id: Option<String>) {
    let db = db.clone();
    let secrets = secrets.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = prepare(&db, &secrets, book_id).await {
            log::warn!("preparing an opened book for questions failed: {error}");
        }
    });
}

/// The reader has just turned the switch on. (Opening a book comes in through
/// `mark_shelf_auto_status_seen`.)
#[tauri::command]
pub async fn ai_prepare_opened_book(
    book_id: Option<String>,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
) -> AppResult<()> {
    if let Some(book_id) = &book_id {
        crate::sync::validation::validate_entity_id(book_id)?;
    }
    start_preparing(&db, &secrets, book_id);
    Ok(())
}

fn last_read_book(db: &Db) -> AppResult<Option<String>> {
    Ok(db
        .reader()
        .query_row(
            "SELECT s.book_id FROM reading_sessions s JOIN books b ON b.id = s.book_id
             ORDER BY s.started_at DESC LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()?)
}

async fn prepare(db: &Db, secrets: &Secrets, book_id: Option<String>) -> AppResult<()> {
    if chosen_source(db, secrets)?.is_none() {
        return Ok(());
    }
    let Some(book_id) = book_id.map_or_else(|| last_read_book(db), |id| Ok(Some(id)))? else {
        return Ok(());
    };
    let (sender, stop) = watch::channel(false);
    let sender = Arc::new(sender);
    // Someone is already at work on this book.
    let Some(_run) = try_register_unique_book_run(&book_id, sender.clone()) else {
        return Ok(());
    };
    let _preparing = PreparingGuard(sender.clone());
    PREPARING
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .push((book_id.clone(), sender));
    set_failed(&book_id, false);
    // Read again now that the run can be stopped: a switch turned off in
    // between found nothing to stop. And again whenever the reader changes the
    // service, so that no more of the book goes to the one they left.
    while let Some(chosen) = chosen_source(db, secrets)? {
        // Of several keys, one that is not resting.
        let source = vector::source(db, secrets)?.unwrap_or_else(|| chosen.clone());
        let outcome = tokio::select! {
            outcome = embed_book(db, &book_id, &source, Some(&stop)) => outcome,
            () = source_changed(db, secrets, &chosen) => continue,
        };
        // Nothing goes out on `ai-index-progress-{book_id}`: a discussion panel
        // takes the end of a run there as its cue to write the book's overview
        // with the chat model, which opening a book must not start.
        if let Err(failure) = outcome {
            if !failure.is_cancellation() {
                set_failed(&book_id, true);
                return Err(failure.error);
            }
        }
        break;
    }
    Ok(())
}

/// Returns once `source` is no longer what a book should be prepared with.
async fn source_changed(db: &Db, secrets: &Secrets, source: &vector::EmbeddingSource) {
    loop {
        tokio::time::sleep(SOURCE_CHECK).await;
        match chosen_source(db, secrets) {
            Ok(Some(now))
                if now.profile_id == source.profile_id
                    && now.endpoint == source.endpoint
                    && now.model == source.model
                    && now.dimensions == source.dimensions
                    && now.api_key == source.api_key => {}
            Ok(_) => return,
            Err(error) => log::warn!("search model state check failed: {error}"),
        }
    }
}

async fn embed_book(
    db: &Db,
    book_id: &str,
    source: &vector::EmbeddingSource,
    stop: StopSignal<'_>,
) -> Result<(), IndexRunFailure> {
    let at_chunk = IndexRunFailure::at(IndexPhase::Chunk);
    let indexed = race_stop(stop, IndexPhase::Chunk, async {
        for _ in 0..INDEX_WAITS {
            let (db, id) = (db.clone(), book_id.to_string());
            let status =
                tauri::async_runtime::spawn_blocking(move || index::ensure_index(&db, &id))
                    .await
                    .map_err(|error| at_chunk(AppError::Other(error.to_string())))?
                    .map_err(&at_chunk)?;
            match status {
                IndexStatus::Ready => return Ok(true),
                IndexStatus::Building => tokio::time::sleep(INDEX_WAIT).await,
                // The book's text could not be read this time.
                IndexStatus::Failed => {
                    return Err(at_chunk(AppError::Other(
                        "AI_INDEX_NOT_READY:failed".to_string(),
                    )))
                }
                IndexStatus::Unsupported | IndexStatus::Missing => return Ok(false),
            }
        }
        Ok(false)
    })
    .await?;
    if !indexed {
        return Ok(());
    }
    // Sends nothing when every vector is already current.
    race_stop(stop, IndexPhase::Embed, async {
        vector::ensure_embeddings(db, book_id, source, None)
            .await
            .map_err(IndexRunFailure::at(IndexPhase::Embed))
    })
    .await
}

/// Where one book stands, in the only terms the settings page uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AskBookState {
    /// Every passage can be found by meaning.
    Ready,
    Preparing,
    /// Opened before, not finished, and nothing is working on it.
    Waiting,
    Failed,
    /// No text to read: a scan, or a format that is not converted.
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskBook {
    pub book_id: String,
    pub title: String,
    pub state: AskBookState,
    pub chapters_done: i64,
    pub chapters_total: i64,
}

/// The books the reader has opened, or that already have vectors, and whether
/// each can be asked about as a whole.
#[tauri::command]
pub async fn ai_ask_books(
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
) -> AppResult<Vec<AskBook>> {
    let db = db.inner().clone();
    let secrets = secrets.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source = router::chosen_embedding_source(&db, &secrets)?;
        let running: HashSet<String> = BOOK_RUNS
            .lock()
            .map(|runs| runs.iter().map(|run| run.book_id.clone()).collect())
            .unwrap_or_default();
        let failed = FAILED
            .lock()
            .map(|books| books.clone().unwrap_or_default())
            .unwrap_or_default();
        list_books(&db, source.as_ref(), &running, &failed)
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))?
}

fn list_books(
    db: &Db,
    source: Option<&vector::EmbeddingSource>,
    running: &HashSet<String>,
    failed: &HashSet<String>,
) -> AppResult<Vec<AskBook>> {
    let Some(source) = source else {
        return Ok(Vec::new());
    };
    let running_json =
        serde_json::to_string(running).map_err(|error| AppError::Other(error.to_string()))?;
    let conn = db.reader();
    let books = conn
        .prepare(
            "SELECT b.id, b.title, COALESCE(i.status, 'missing'),
                    (SELECT MAX(s.started_at) FROM reading_sessions s WHERE s.book_id = b.id) AS read_at,
                    b.id IN (SELECT value FROM json_each(?1)) AS running
             FROM books b LEFT JOIN book_index_state i ON i.book_id = b.id
             WHERE read_at IS NOT NULL OR running
                OR EXISTS (SELECT 1 FROM book_chunk_embeddings e WHERE e.book_id = b.id)
             ORDER BY running DESC, read_at DESC, b.created_at DESC, b.id
             LIMIT ?2",
        )?
        .query_map(params![running_json, LISTED_BOOKS], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    // A chapter counts once every passage in it has a vector from the model in
    // use. `ensure_embeddings` writes those first and in reading order.
    let mut chapters = conn.prepare(
        "SELECT COUNT(*), COALESCE(SUM(missing = 0), 0) FROM (
             SELECT SUM(e.chunk_id IS NULL) AS missing
             FROM book_chunks c LEFT JOIN book_chunk_embeddings e
               ON e.chunk_id = c.id AND e.model = ?2 AND e.dimensions = ?3
             WHERE c.book_id = ?1 GROUP BY c.section_index)",
    )?;
    books
        .into_iter()
        .map(|(book_id, title, status)| {
            let status = IndexStatus::from_db(&status);
            let (total, done): (i64, i64) = chapters.query_row(
                params![book_id, source.model, source.dimensions as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let state = if status == IndexStatus::Unsupported {
                AskBookState::Unreadable
            } else if status == IndexStatus::Ready && total > 0 && done == total {
                AskBookState::Ready
            } else if running.contains(&book_id) {
                AskBookState::Preparing
            } else if failed.contains(&book_id) || status == IndexStatus::Failed {
                AskBookState::Failed
            } else {
                AskBookState::Waiting
            };
            Ok(AskBook {
                book_id,
                title,
                state,
                chapters_done: done,
                chapters_total: total,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `PREPARING` is one list for the whole process, and stopping it stops
    /// every run in it. A test that stops it and a test that needs its own run
    /// to finish take turns.
    static PREPARING_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    fn source() -> vector::EmbeddingSource {
        vector::EmbeddingSource {
            profile_id: "p".into(),
            endpoint: "http://127.0.0.1:9/v1/embeddings".into(),
            model: "m".into(),
            api_key: None,
            dimensions: 2,
        }
    }

    /// Two chapters of one passage each, for every id given.
    fn library(books: &[&str]) -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        for (at, id) in books.iter().enumerate() {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, render_format,
                                    progress, created_at, updated_at)
                 VALUES (?1, ?1, 'A', '/tmp/x.epub', 'epub', 'epub', 0, 0, 0)",
                params![id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO reading_sessions (id, book_id, started_at, ended_at, active_seconds, created_at)
                 VALUES (?1, ?1, ?2, ?2, 0, 1)",
                params![id, 10 + at as i64],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_index_state (book_id, source_sha256, index_version, status, chunk_count, indexed_at)
                 VALUES (?1, 'h', 1, 'ready', 2, 1)",
                params![id],
            )
            .unwrap();
            for section in 0..2 {
                conn.execute(
                    "INSERT INTO book_chunks
                     (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                     VALUES (?1 || ?2, ?1, ?2, ?2, 't', 't', 1, 1)",
                    params![id, section],
                )
                .unwrap();
            }
        }
        (dir, db)
    }

    fn embed(db: &Db, book_id: &str, section: i64, model: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO book_chunk_embeddings
                 (chunk_id, book_id, embedding, dimensions, model, source_sha256, created_at)
                 VALUES (?1 || ?2, ?1, x'00', 2, ?3, 'h', 1)",
                params![book_id, section, model],
            )
            .unwrap();
    }

    fn set(db: &Db, sql: &str) {
        db.conn.lock().unwrap().execute(sql, []).unwrap();
    }

    fn ids(names: &[&str]) -> HashSet<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn each_opened_book_says_only_whether_it_can_be_asked_about() {
        let (_dir, db) = library(&[
            "ready",
            "half",
            "other_model",
            "broken",
            "damaged",
            "scan",
            "running",
        ]);
        for section in 0..2 {
            embed(&db, "ready", section, "m");
            embed(&db, "other_model", section, "old");
        }
        embed(&db, "half", 0, "m");
        set(
            &db,
            "UPDATE book_index_state SET status = 'unsupported' WHERE book_id = 'scan'",
        );
        set(
            &db,
            "UPDATE book_index_state SET status = 'failed' WHERE book_id = 'damaged'",
        );
        let books =
            list_books(&db, Some(&source()), &ids(&["running"]), &ids(&["broken"])).unwrap();
        let seen: Vec<_> = books
            .iter()
            .map(|book| (book.title.as_str(), book.state, book.chapters_done))
            .collect();
        assert_eq!(
            seen,
            vec![
                ("running", AskBookState::Preparing, 0),
                ("scan", AskBookState::Unreadable, 0),
                ("damaged", AskBookState::Failed, 0),
                ("broken", AskBookState::Failed, 0),
                ("other_model", AskBookState::Waiting, 0),
                ("half", AskBookState::Waiting, 1),
                ("ready", AskBookState::Ready, 2),
            ]
        );
        assert!(books.iter().all(|book| book.chapters_total == 2));
    }

    #[test]
    fn a_book_never_opened_is_left_out_until_it_has_vectors() {
        let (_dir, db) = library(&["new"]);
        set(&db, "DELETE FROM reading_sessions");
        let none = HashSet::new();
        assert!(list_books(&db, Some(&source()), &none, &none)
            .unwrap()
            .is_empty());
        embed(&db, "new", 0, "m");
        assert_eq!(
            list_books(&db, Some(&source()), &none, &none)
                .unwrap()
                .len(),
            1
        );
        assert!(list_books(&db, None, &none, &none).unwrap().is_empty());
    }

    /// Nothing is sent for a reader who has not turned the switch on, or whose
    /// service has already refused.
    #[test]
    fn nothing_is_prepared_without_the_switch_or_a_service_that_answers() {
        let (dir, db) = library(&["b"]);
        let secrets = Secrets::init(&dir.path().to_path_buf()).unwrap();
        set(
            &db,
            "INSERT OR REPLACE INTO settings (key, value) VALUES
             ('ai_embedding_configured', 'true'), ('ai_embedding_model', 'm'),
             ('ai_embedding_endpoint', 'http://127.0.0.1:9/v1/embeddings'),
             ('ai_embedding_dimensions', '2')",
        );
        assert!(chosen_source(&db, &secrets).unwrap().is_none());
        set(
            &db,
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_vector_retrieval', 'false')",
        );
        assert!(chosen_source(&db, &secrets).unwrap().is_none());
        set(
            &db,
            "UPDATE settings SET value = 'true' WHERE key = 'ai_vector_retrieval'",
        );
        assert!(chosen_source(&db, &secrets).unwrap().is_some());
        set(
            &db,
            "INSERT INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
             VALUES ('explicit', 'http://127.0.0.1:9/v1/embeddings', 'm', 0, 'x', 1)",
        );
        assert!(chosen_source(&db, &secrets).unwrap().is_none());
    }

    #[test]
    fn turning_the_switch_on_starts_with_the_book_read_last() {
        let (_dir, db) = library(&["earlier", "latest"]);
        assert_eq!(last_read_book(&db).unwrap().as_deref(), Some("latest"));
    }

    #[test]
    fn turning_the_switch_off_stops_only_what_opening_a_book_started() {
        let _turn = PREPARING_TURN.blocking_lock();
        let (mine, stopped) = watch::channel(false);
        let mine = Arc::new(mine);
        let (other, untouched) = watch::channel(false);
        let _batch = super::super::register_book_run("ask-other", Arc::new(other));
        {
            let _guard = PreparingGuard(mine.clone());
            PREPARING.lock().unwrap().push(("ask-mine".into(), mine));
            stop_opened_book_preparations();
        }
        assert!(*stopped.borrow());
        assert!(!*untouched.borrow());
        assert!(!PREPARING
            .lock()
            .unwrap()
            .iter()
            .any(|(id, _)| id == "ask-mine"));
    }

    /// An embeddings service that answers every request, or refuses every one.
    async fn service(answers: bool) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let count = asked.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let mut seen = Vec::new();
                let body = loop {
                    let mut part = [0u8; 16_384];
                    let read = stream.read(&mut part).await.unwrap();
                    seen.extend_from_slice(&part[..read]);
                    let Some(at) = seen.windows(4).position(|four| four == b"\r\n\r\n") else {
                        continue;
                    };
                    if let Ok(body) = serde_json::from_slice::<serde_json::Value>(&seen[at + 4..]) {
                        break body;
                    }
                };
                let data: Vec<_> = (0..body["input"].as_array().unwrap().len())
                    .map(|index| serde_json::json!({ "index": index, "embedding": [1.0, 0.0] }))
                    .collect();
                let reply = serde_json::json!({ "data": data }).to_string();
                let status = if answers { "200 OK" } else { "400 Bad Request" };
                let _ = stream
                    .write_all(
                        format!(
                            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                            reply.len()
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });
        (endpoint, asked)
    }

    /// The whole path: a book with no index yet is opened, with the switch off,
    /// then on with a service that refuses, then with one that answers.
    #[tokio::test]
    async fn opening_a_book_gets_it_ready_only_with_the_switch_on() {
        let _turn = PREPARING_TURN.lock().await;
        let book_id = "ask-usher";
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let secrets = Secrets::init(&dir.path().to_path_buf()).unwrap();
        std::fs::create_dir_all(dir.path().join("books")).unwrap();
        std::fs::copy(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../tests/fixtures/e2e/pregloss-usher.epub"),
            dir.path().join("books/usher.epub"),
        )
        .unwrap();
        set(
            &db,
            "INSERT INTO books (id, title, author, file_path, format, source_format, render_format,
                                source_file_path, source_sha256, status, progress, created_at, updated_at)
             VALUES ('ask-usher', 'Usher', 'Poe', 'books/usher.epub', 'epub', 'epub', 'epub',
                     'books/usher.epub', 'sha', 'reading', 0, 0, 0)",
        );
        let use_service = |endpoint: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES
                     ('ai_embedding_configured', 'true'), ('ai_embedding_model', 'm'),
                     ('ai_embedding_endpoint', ?1), ('ai_embedding_dimensions', '2')",
                    params![endpoint],
                )
                .unwrap();
        };
        let open = || prepare(&db, &secrets, Some(book_id.to_string()));
        let state = || {
            let failed = FAILED.lock().unwrap().clone().unwrap_or_default();
            let source = vector::source(&db, &secrets).unwrap();
            list_books(&db, source.as_ref(), &ids(&[]), &failed).unwrap()
        };

        let (refusing, refused) = service(false).await;
        use_service(&refusing);
        open().await.unwrap();
        assert_eq!(refused.load(std::sync::atomic::Ordering::SeqCst), 0);

        set(
            &db,
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_vector_retrieval', 'true')",
        );
        set(
            &db,
            "INSERT INTO reading_sessions (id, book_id, started_at, ended_at, active_seconds, created_at)
             VALUES ('s', 'ask-usher', 1, 1, 0, 1)",
        );
        assert!(open().await.is_err());
        assert_eq!(state()[0].state, AskBookState::Failed);

        let (answering, answered) = service(true).await;
        use_service(&answering);
        open().await.unwrap();
        assert_eq!(state()[0].state, AskBookState::Ready);
        let asked = answered.load(std::sync::atomic::Ordering::SeqCst);
        assert!(asked > 0);
        open().await.unwrap();
        assert_eq!(answered.load(std::sync::atomic::Ordering::SeqCst), asked);
        assert!(!BOOK_RUNS
            .lock()
            .unwrap()
            .iter()
            .any(|run| run.book_id == book_id));
    }

    /// What ends a run on the service the reader has just left.
    #[tokio::test]
    async fn a_run_notices_that_the_search_model_was_changed() {
        let (dir, db) = library(&["ask-change"]);
        let secrets = Secrets::init(&dir.path().to_path_buf()).unwrap();
        let point_at = |endpoint: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES
                     ('ai_vector_retrieval', 'true'),
                     ('ai_embedding_configured', 'true'), ('ai_embedding_model', 'm'),
                     ('ai_embedding_endpoint', ?1), ('ai_embedding_dimensions', '2')",
                    params![endpoint],
                )
                .unwrap();
        };
        point_at("http://127.0.0.1:9/v1/embeddings");
        let before = chosen_source(&db, &secrets).unwrap().unwrap();
        let wait = std::time::Duration::from_secs(5);
        assert!(
            tokio::time::timeout(wait, source_changed(&db, &secrets, &before))
                .await
                .is_err()
        );
        point_at("http://127.0.0.1:10/v1/embeddings");
        tokio::time::timeout(wait, source_changed(&db, &secrets, &before))
            .await
            .expect("a new address must end the wait");
    }

    /// The connected AI service prepares books too, and a chat request that
    /// failed rests its key for a while. That is not a change of service.
    #[tokio::test]
    async fn a_resting_key_is_not_a_change_of_service() {
        let (dir, db) = library(&["ask-rest"]);
        let secrets = Secrets::init(&dir.path().to_path_buf()).unwrap();
        secrets.set_many(&[("ask-key", Some("k"))]).unwrap();
        for sql in [
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_vector_retrieval', 'true')",
            "INSERT INTO ai_profiles
             (id, label, provider, auth_mode, base_url, model, temperature, keep_alive, enabled, priority, created_at, updated_at)
             VALUES ('p', 'P', 'custom', 'api_key', 'http://127.0.0.1:9/v1', 'chat', 0.3, NULL, 1, 0, 1, 1)",
            "INSERT INTO ai_credentials
             (id, profile_id, label, secret_ref, masked_suffix, enabled, priority, state, created_at, updated_at)
             VALUES ('c', 'p', 'K', 'ask-key', 'k', 1, 0, 'active', 1, 1)",
        ] {
            set(&db, sql);
        }
        let before = chosen_source(&db, &secrets).unwrap().unwrap();
        set(
            &db,
            "UPDATE ai_credentials SET cooldown_until = 9000000000000",
        );
        assert!(vector::source(&db, &secrets).unwrap().is_none());
        let wait = std::time::Duration::from_secs(3);
        let watching = source_changed(&db, &secrets, &before);
        assert!(tokio::time::timeout(wait, watching).await.is_err());
        set(&db, "UPDATE ai_profiles SET enabled = 0");
        let watching = source_changed(&db, &secrets, &before);
        tokio::time::timeout(wait, watching)
            .await
            .expect("a service switched off must end the wait");
    }
}
