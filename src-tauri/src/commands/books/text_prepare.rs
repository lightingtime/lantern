use super::format::{decode_txt, html_to_text, markdown_to_text};
use super::text_headings::text_document_parts;
use super::*;
use crate::background_jobs::{BackgroundJobs, JobKind, Priority, Submitted};

#[derive(Debug, Serialize, Clone)]
struct TextPreparationChanged {
    book_id: String,
    state: String,
}

pub(super) fn prepare_text_document(
    source_path: &Path,
    source_format: &str,
    expected_source_sha256: Option<String>,
) -> AppResult<TextBookDocument> {
    let source_bytes = fs::read(source_path)?;
    let actual_source_sha256 = format!("{:x}", Sha256::digest(&source_bytes));
    if expected_source_sha256
        .as_ref()
        .is_some_and(|expected| expected != &actual_source_sha256)
    {
        return Err(AppError::Other("TEXT_SOURCE_HASH_MISMATCH".to_string()));
    }
    let decoded = decode_txt(&source_bytes)?;
    let text = match source_format {
        "markdown" => markdown_to_text(&decoded),
        "html" => html_to_text(&decoded),
        _ => decoded,
    };
    if text.trim().is_empty() {
        return Err(AppError::Other("EMPTY_BOOK".to_string()));
    }
    let (chunks, toc) = text_document_parts(&text, source_format == "txt");
    Ok(TextBookDocument {
        version: TEXT_DOCUMENT_VERSION,
        source_sha256: Some(actual_source_sha256),
        coordinate_space: "normalized_utf16".to_string(),
        chunks,
        toc,
    })
}

pub(crate) fn prepared_document_path(local_dir: &Path, book_id: &str) -> PathBuf {
    local_dir
        .join("prepared")
        .join(format!("{book_id}.v{TEXT_DOCUMENT_VERSION}.json"))
}

pub(super) fn legacy_prepared_document_path(local_dir: &Path, book_id: &str) -> PathBuf {
    local_dir.join("prepared").join(format!("{book_id}.json"))
}

fn cleanup_obsolete_prepared_documents(local_dir: &Path, book_id: &str) {
    let _ = fs::remove_file(legacy_prepared_document_path(local_dir, book_id));
    for version in 1..TEXT_DOCUMENT_VERSION {
        let path = local_dir
            .join("prepared")
            .join(format!("{book_id}.v{version}.json"));
        let _ = fs::remove_file(&path);
        for suffix in ["backup", "tmp"] {
            if let Ok(sidecar) = prepared_document_sidecar_path(&path, suffix) {
                let _ = fs::remove_file(sidecar);
            }
        }
    }
}

pub(super) fn prepared_document_sidecar_path(path: &Path, suffix: &str) -> AppResult<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Other("PREPARATION_PATH_INVALID".to_string()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| AppError::Other("PREPARATION_PATH_INVALID".to_string()))?
        .to_string_lossy();
    Ok(parent.join(format!(".{file_name}.{suffix}")))
}

pub(super) fn prepared_document_backup_path(path: &Path) -> AppResult<PathBuf> {
    prepared_document_sidecar_path(path, "backup")
}

pub(super) fn prepared_document_temporary_path(path: &Path) -> AppResult<PathBuf> {
    prepared_document_sidecar_path(path, "tmp")
}

pub(crate) fn read_prepared_document(
    path: &Path,
    expected_source_sha256: Option<&str>,
) -> Option<TextBookDocument> {
    let document = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<TextBookDocument>(&bytes).ok())?;
    (document.version == TEXT_DOCUMENT_VERSION
        && expected_source_sha256
            .is_none_or(|expected| document.source_sha256.as_deref() == Some(expected)))
    .then_some(document)
}

/// Grounding must consume the reader's prepared document rather than parsing
/// TXT/Markdown/HTML a second time. The cache stays local even for iCloud
/// libraries, hence `Db::local_data_dir` rather than the blob data directory.
pub(crate) fn load_prepared_document_for_grounding(
    db: &Db,
    book_id: &str,
    expected_source_sha256: Option<&str>,
) -> AppResult<TextBookDocument> {
    let root = db.local_data_dir()?;
    read_prepared_document(
        &prepared_document_path(&root, book_id),
        expected_source_sha256,
    )
    .ok_or_else(|| AppError::Other("TEXT_PREPARATION_PENDING".to_string()))
}

pub(super) fn load_prepared_document(
    path: &Path,
    expected_source_sha256: Option<&str>,
) -> Option<TextBookDocument> {
    let backup_path = prepared_document_backup_path(path).ok()?;
    let temporary_path = prepared_document_temporary_path(path).ok()?;
    if let Some(document) = read_prepared_document(path, expected_source_sha256) {
        let _ = fs::remove_file(backup_path);
        let _ = fs::remove_file(temporary_path);
        return Some(document);
    }

    for recovery_path in [&temporary_path, &backup_path] {
        let Some(document) = read_prepared_document(recovery_path, expected_source_sha256) else {
            continue;
        };
        if path.exists() {
            let _ = fs::remove_file(path);
        }
        if fs::rename(recovery_path, path).is_err() {
            return None;
        }
        let _ = fs::remove_file(&temporary_path);
        let _ = fs::remove_file(&backup_path);
        log::warn!(
            "recovered interrupted text cache replacement at {}",
            path.display()
        );
        return Some(document);
    }
    None
}

pub(super) fn text_toc_leaf_count(toc: &[TextBookTocEntry]) -> usize {
    toc.iter()
        .enumerate()
        .filter(|(index, entry)| {
            toc.get(index + 1)
                .is_none_or(|next| next.depth <= entry.depth)
        })
        .count()
}

pub(super) fn write_prepared_document(path: &Path, document: &TextBookDocument) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Other("PREPARATION_PATH_INVALID".to_string()))?;
    fs::create_dir_all(parent)?;
    let temporary_path = prepared_document_temporary_path(path)?;
    let backup_path = prepared_document_backup_path(path)?;
    let result = (|| -> AppResult<()> {
        let bytes = serde_json::to_vec(document)
            .map_err(|error| AppError::Other(format!("PREPARATION_SERIALIZE_FAILED: {error}")))?;
        match fs::remove_file(&temporary_path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let mut temporary = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary_path)?;
        temporary.write_all(&bytes)?;
        temporary.sync_all()?;
        drop(temporary);
        if path.exists() {
            match fs::remove_file(&backup_path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            fs::rename(path, &backup_path)?;
            if let Err(error) = fs::rename(&temporary_path, path) {
                let _ = fs::rename(&backup_path, path);
                return Err(error.into());
            }
        } else {
            fs::rename(&temporary_path, path)?;
        }
        let _ = fs::remove_file(&backup_path);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary_path);
    }
    result
}

#[derive(Clone, Debug)]
pub(super) struct TextPreparationSource {
    pub(super) file_path: Option<String>,
    pub(super) format: Option<String>,
    pub(super) sha256: Option<String>,
    pub(super) conversion_version: i32,
}

pub(super) fn transition_text_preparation_state(
    db: &Db,
    book_id: &str,
    expected_state: &str,
    next_state: &str,
    error: Option<&str>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let changed = conn.execute(
        "UPDATE books
         SET preparation_state = ?1,
             preparation_error = ?2
         WHERE id = ?3 AND render_format = 'text' AND preparation_state = ?4",
        params![next_state, error, book_id, expected_state],
    )?;
    Ok(changed == 1)
}

pub(super) fn text_preparation_job_is_current(
    conn: &rusqlite::Connection,
    book_id: &str,
    source: &TextPreparationSource,
) -> AppResult<bool> {
    let current = conn.query_row(
        "SELECT EXISTS(
             SELECT 1 FROM books
             WHERE id = ?1
               AND render_format = 'text'
               AND preparation_state = 'preparing'
               AND source_file_path IS ?2
               AND source_format IS ?3
               AND source_sha256 IS ?4
               AND COALESCE(conversion_version, 0) = ?5
         )",
        params![
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
        |row| row.get::<_, bool>(0),
    )?;
    Ok(current)
}

pub(super) fn update_current_text_preparation_job(
    db: &Db,
    book_id: &str,
    source: &TextPreparationSource,
    next_state: &str,
    error: Option<&str>,
    pages: Option<i32>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    let changed = conn.execute(
        "UPDATE books
         SET preparation_state = ?1,
             preparation_error = ?2,
             pages = COALESCE(?3, pages)
         WHERE id = ?4
           AND render_format = 'text'
           AND preparation_state = 'preparing'
           AND source_file_path IS ?5
           AND source_format IS ?6
           AND source_sha256 IS ?7
           AND COALESCE(conversion_version, 0) = ?8",
        params![
            next_state,
            error,
            pages,
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

pub(super) fn recover_current_text_preparation_job(
    db: &Db,
    book_id: &str,
    source: &TextPreparationSource,
    prepared_path: &Path,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    if !text_preparation_job_is_current(&conn, book_id, source)? {
        return Ok(false);
    }
    let Some(document) = load_prepared_document(prepared_path, source.sha256.as_deref()) else {
        return Ok(false);
    };
    let pages = i32::try_from(text_toc_leaf_count(&document.toc).max(1))
        .map_err(|_| AppError::Other("TEXT_BOOK_TOO_LARGE".to_string()))?;
    let changed = conn.execute(
        "UPDATE books
         SET preparation_state = 'ready', preparation_error = NULL, pages = ?1
         WHERE id = ?2
           AND render_format = 'text'
           AND preparation_state = 'preparing'
           AND source_file_path IS ?3
           AND source_format IS ?4
           AND source_sha256 IS ?5
           AND COALESCE(conversion_version, 0) = ?6",
        params![
            pages,
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

pub(super) fn publish_current_text_preparation_job(
    db: &Db,
    book_id: &str,
    source: &TextPreparationSource,
    prepared_path: &Path,
    document: &TextBookDocument,
    pages: i32,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    if !text_preparation_job_is_current(&conn, book_id, source)? {
        return Ok(false);
    }
    write_prepared_document(prepared_path, document)?;
    let changed = conn.execute(
        "UPDATE books
         SET preparation_state = 'ready', preparation_error = NULL, pages = ?1
         WHERE id = ?2
           AND render_format = 'text'
           AND preparation_state = 'preparing'
           AND source_file_path IS ?3
           AND source_format IS ?4
           AND source_sha256 IS ?5
           AND COALESCE(conversion_version, 0) = ?6",
        params![
            pages,
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

pub(super) fn emit_text_preparation_changed<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    state: &str,
) {
    let _ = app.emit(
        "book-preparation-changed",
        TextPreparationChanged {
            book_id: book_id.to_string(),
            state: state.to_string(),
        },
    );
}

pub(super) fn run_text_preparation<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
) -> AppResult<()> {
    run_text_with_cache(app, book_id, Book::repair_enabled(app))
}

fn run_text_with_cache<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    keyed: bool,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(book_id)?;
    let db = app.state::<Db>();
    let local_dir = app.state::<LocalDir>();
    let source = {
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let changed = conn.execute(
            "UPDATE books
             SET preparation_state = 'preparing', preparation_error = NULL
             WHERE id = ?1 AND render_format = 'text' AND preparation_state = 'pending'
               AND (NOT ?2 OR (source_sha256 IS NOT NULL AND source_quality <> 'conflicting'))",
            params![book_id, keyed],
        )?;
        if changed == 0 {
            return Ok(());
        }
        conn.query_row(
            "SELECT source_file_path, source_format, source_sha256,
                    COALESCE(conversion_version, 0) AS conversion_version
             FROM books WHERE id = ?1",
            params![book_id],
            |row| {
                Ok(TextPreparationSource {
                    file_path: row.get("source_file_path")?,
                    format: row.get("source_format")?,
                    sha256: row.get("source_sha256")?,
                    conversion_version: row.get("conversion_version")?,
                })
            },
        )?
    };
    emit_text_preparation_changed(app, book_id, "preparing");

    let prepared_path = prepared_document_path(&local_dir.0, book_id);
    if recover_current_text_preparation_job(&db, book_id, &source, &prepared_path)? {
        cleanup_obsolete_prepared_documents(&local_dir.0, book_id);
        emit_text_preparation_changed(app, book_id, "ready");
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book_id.to_string(),
            crate::background_jobs::Priority::Batch,
        );
        crate::commands::book_difficulty::schedule_book_difficulty(
            app.clone(),
            book_id.to_string(),
        );
        return Ok(());
    }
    let Some(source_file_path) = source.file_path.as_deref() else {
        if update_current_text_preparation_job(
            &db,
            book_id,
            &source,
            "failed",
            Some("TEXT_SOURCE_MISSING"),
            None,
        )? {
            emit_text_preparation_changed(app, book_id, "failed");
        }
        return Ok(());
    };
    let source_path = match db.resolve_path(source_file_path) {
        Ok(path) => path,
        Err(error) => {
            let message = error.to_string();
            if update_current_text_preparation_job(
                &db,
                book_id,
                &source,
                "failed",
                Some(&message),
                None,
            )? {
                emit_text_preparation_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    };
    match icloud::file_availability(&source_path) {
        icloud::FileAvailability::Available => {}
        icloud::FileAvailability::ICloudPlaceholder => {
            icloud::trigger_download_file(&source_path);
            if update_current_text_preparation_job(&db, book_id, &source, "pending", None, None)? {
                emit_text_preparation_changed(app, book_id, "pending");
            }
            return Ok(());
        }
        // `file_availability` never reports `Unreadable`; grouped here so an
        // unusable source fails the job rather than being read as present.
        icloud::FileAvailability::Missing | icloud::FileAvailability::Unreadable => {
            if update_current_text_preparation_job(
                &db,
                book_id,
                &source,
                "failed",
                Some("TEXT_SOURCE_UNAVAILABLE"),
                None,
            )? {
                emit_text_preparation_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    }

    let result = prepare_text_document(
        &source_path,
        source.format.as_deref().unwrap_or("txt"),
        source.sha256.clone(),
    )
    .and_then(|document| {
        let pages = i32::try_from(text_toc_leaf_count(&document.toc).max(1))
            .map_err(|_| AppError::Other("TEXT_BOOK_TOO_LARGE".to_string()))?;
        publish_current_text_preparation_job(
            &db,
            book_id,
            &source,
            &prepared_path,
            &document,
            pages,
        )
    });

    match result {
        Ok(true) => {
            cleanup_obsolete_prepared_documents(&local_dir.0, book_id);
            emit_text_preparation_changed(app, book_id, "ready");
            crate::ai::grounding::index::schedule_index(
                app.clone(),
                book_id.to_string(),
                crate::background_jobs::Priority::Batch,
            );
            // The prepared document is the text book's source; this is the
            // first point at which its difficulty can be computed at all.
            crate::commands::book_difficulty::schedule_book_difficulty(
                app.clone(),
                book_id.to_string(),
            );
        }
        Ok(false) => {
            log::debug!("discarded stale text preparation task for {book_id}");
        }
        Err(error) => {
            let message = error.to_string();
            if update_current_text_preparation_job(
                &db,
                book_id,
                &source,
                "failed",
                Some(&message),
                None,
            )? {
                emit_text_preparation_changed(app, book_id, "failed");
            }
            log::warn!("text preparation failed for {book_id}: {message}");
        }
    }
    Ok(())
}

fn queue_text_book_preparation<R: tauri::Runtime>(
    app: AppHandle<R>,
    book_id: String,
    priority: Priority,
) -> Submitted {
    let jobs = app.state::<BackgroundJobs>().inner().clone();
    let id = book_id.clone();
    jobs.submit(JobKind::TextPrepare, &id, priority, move || {
        if let Err(error) = run_text_preparation(&app, &book_id) {
            log::warn!("text preparation task failed for {book_id}: {error}");
        }
    })
}

pub fn schedule_text_book_preparation<R: tauri::Runtime>(app: AppHandle<R>, book_id: String) {
    queue_text_book_preparation(app, book_id, Priority::Batch);
}

pub(super) fn pending_text_book_ids(db: &Db, recover_interrupted: bool) -> AppResult<Vec<String>> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if recover_interrupted {
        conn.execute(
            "UPDATE books SET preparation_state = 'pending', preparation_error = NULL
             WHERE render_format = 'text' AND preparation_state = 'preparing'",
            [],
        )?;
    }
    let mut statement = conn.prepare(
        "SELECT id FROM books
         WHERE render_format = 'text' AND preparation_state = 'pending'
         ORDER BY id",
    )?;
    let book_ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()
        .map_err(AppError::from)?;
    Ok(book_ids)
}

pub(super) fn schedule_pending_text_book_preparations_inner<R: tauri::Runtime>(
    app: AppHandle<R>,
    recover_interrupted: bool,
) {
    let db = app.state::<Db>();
    let pending = pending_text_book_ids(&db, recover_interrupted);
    match pending {
        Ok(book_ids) => {
            for book_id in book_ids {
                schedule_text_book_preparation(app.clone(), book_id);
            }
        }
        Err(error) => log::warn!("text preparation startup scan failed: {error}"),
    }
}

pub fn resume_interrupted_text_book_preparations<R: tauri::Runtime>(app: AppHandle<R>) {
    schedule_pending_text_book_preparations_inner(app, true);
}

pub fn schedule_pending_text_book_preparations<R: tauri::Runtime>(app: AppHandle<R>) {
    schedule_pending_text_book_preparations_inner(app, false);
}

#[tauri::command(async)]
pub fn get_text_book_document<R: tauri::Runtime>(
    book_id: String,
    db: State<'_, Db>,
    local_dir: State<'_, LocalDir>,
    app: AppHandle<R>,
) -> AppResult<TextBookDocument> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    let state: (String, Option<String>, Option<String>) = {
        let conn = db.reader();
        conn.query_row(
            "SELECT preparation_state, preparation_error, source_sha256
             FROM books WHERE id = ?1 AND render_format = 'text'",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?
    };
    if Book::repair_enabled(&app)
        && (state.2.is_none() || query::source_identity_unavailable(&db, &book_id)?)
    {
        return Err(AppError::Other("TEXT_PREPARATION_PENDING".into()));
    }
    match state.0.as_str() {
        "ready" => {
            let path = prepared_document_path(&local_dir.0, &book_id);
            // Reader-side cache access stays non-mutating. Recovery and
            // sidecar cleanup run only inside the preparation job while it
            // owns the database writer lock.
            match read_prepared_document(&path, state.2.as_deref()) {
                Some(document) => Ok(document),
                _ => {
                    if transition_text_preparation_state(&db, &book_id, "ready", "pending", None)? {
                        queue_text_book_preparation(app, book_id, Priority::Waiting);
                    }
                    Err(AppError::Other("TEXT_PREPARATION_PENDING".to_string()))
                }
            }
        }
        "pending" => {
            queue_text_book_preparation(app, book_id, Priority::Waiting);
            Err(AppError::Other("TEXT_PREPARATION_PENDING".to_string()))
        }
        "preparing" => Err(AppError::Other("TEXT_PREPARATION_PENDING".to_string())),
        "failed" => Err(AppError::Other(format!(
            "TEXT_PREPARATION_FAILED:{}",
            state.1.unwrap_or_else(|| "UNKNOWN".to_string())
        ))),
        _ => Err(AppError::Other("TEXT_PREPARATION_PENDING".to_string())),
    }
}

#[tauri::command(async)]
pub fn retry_text_book_preparation<R: tauri::Runtime>(
    book_id: String,
    db: State<'_, Db>,
    app: AppHandle<R>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    prepare_again(&db, &app, &book_id)?;
    Ok(())
}

/// Queues a failed text preparation again. Returns whether it was failed.
pub(super) fn prepare_again<R: tauri::Runtime>(
    db: &Db,
    app: &AppHandle<R>,
    book_id: &str,
) -> AppResult<bool> {
    let again = transition_text_preparation_state(db, book_id, "failed", "pending", None)?;
    if again {
        emit_text_preparation_changed(app, book_id, "pending");
        queue_text_book_preparation(app.clone(), book_id.to_string(), Priority::Waiting);
    }
    Ok(again)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc, Condvar, Mutex};
    use tauri::Listener;
    use tempfile::TempDir;

    type PrepEvents = Arc<Mutex<Vec<(String, String)>>>;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn mock_text_app(
        db: &Db,
        max_running: usize,
    ) -> (
        tauri::App<tauri::test::MockRuntime>,
        BackgroundJobs,
        PrepEvents,
    ) {
        let local_dir = db.local_data_dir().unwrap();
        let jobs = BackgroundJobs::new(max_running);
        let app = tauri::test::mock_app();
        assert!(app.manage(db.clone()));
        assert!(app.manage(crate::LocalDir(local_dir)));
        assert!(app.manage(jobs.clone()));
        let events: PrepEvents = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        app.listen("book-preparation-changed", move |event| {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                if let (Some(book_id), Some(state)) =
                    (value["book_id"].as_str(), value["state"].as_str())
                {
                    captured
                        .lock()
                        .unwrap()
                        .push((book_id.to_string(), state.to_string()));
                }
            }
        });
        (app, jobs, events)
    }

    #[test]
    fn placeholder_delivery_commits_before_text_sidecar_recovery() {
        use crate::ai::grounding::source::{readable_with_cache, BookSource};
        for backup in [false, true] {
            let (dir, db) = setup();
            let (app, jobs, events) = mock_text_app(&db, 1);
            let id = "cloud-text";
            insert_text_book(&db, id, "pending", None);
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE books SET format='text',source_quality='provisional'",
                    [],
                )
                .unwrap();
            let path = dir.path().join("sources/cloud-text.txt");
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let placeholder = icloud::icloud_placeholder_path(&path).unwrap();
            fs::write(&placeholder, []).unwrap();
            let probe =
                || query::probe_with_cache(&db, id, None, query::Probe::Read, None, true).unwrap();
            assert_eq!(probe().status, "icloud_placeholder");
            assert!(matches!(
                readable_with_cache(&db, id, true).unwrap(),
                BookSource::Unsupported { .. }
            ));
            fs::remove_file(placeholder).unwrap();
            let hash = write_text_source(dir.path(), id, "The new edition");
            let dest = prepared_document_path(&db.local_data_dir().unwrap(), id);
            fs::create_dir_all(dest.parent().unwrap()).unwrap();
            let recovery = if backup {
                prepared_document_backup_path(&dest).unwrap()
            } else {
                prepared_document_temporary_path(&dest).unwrap()
            };
            let mut cached = prepare_text_document(&path, "txt", Some(hash.clone())).unwrap();
            cached.chunks[0].blocks[0].text = "Recovered".into();
            fs::write(&recovery, serde_json::to_vec(&cached).unwrap()).unwrap();
            run_text_with_cache(app.handle(), id, true).unwrap();
            assert!(events.lock().unwrap().is_empty());
            assert_eq!(book_prep_state(&db, id).0, "pending");
            assert!(!dest.exists());
            let mut book = query_book(&db, id).unwrap();
            query::resolve_paths_with_cache(&mut book, &db, None, true).unwrap();
            assert!(!book.available);
            crate::commands::books::source_hash_backfill::apply_authority(
                &db,
                id,
                b"The new edition",
            );
            let result = query::probe_delivery(
                &db,
                id,
                (None, None),
                query::Probe::Read,
                true,
                |_| panic!(),
                |render| {
                    assert_eq!(render, "text");
                    assert_eq!(
                        query_book(&db, id).unwrap().source_sha256.as_ref(),
                        Some(&hash)
                    );
                    run_text_with_cache(app.handle(), id, true).unwrap();
                },
            )
            .unwrap();
            assert_eq!(result.status, "converting");
            assert!(!result.available);
            jobs.wait_idle();
            assert_eq!(book_prep_state(&db, id).0, "ready");
            assert!(probe().available);
            assert!(!recovery.exists());
            let document =
                get_text_book_document(id.into(), app.state(), app.state(), app.handle().clone())
                    .unwrap();
            assert_eq!(document.chunks[0].blocks[0].text, "Recovered");
        }
    }

    #[test]
    fn disabled_repair_keeps_pending_text_source_available() {
        let (dir, db) = setup();
        let id = "legacy-text";
        let hash = write_text_source(dir.path(), id, "Book text");
        insert_text_book(&db, id, "pending", Some(&hash));
        let result =
            query::probe_with_cache(&db, id, None, query::Probe::Read, None, false).unwrap();
        assert!(result.available);
        assert_eq!(result.status, "available");
        assert_eq!(book_prep_state(&db, id).0, "pending");
    }

    fn insert_text_book(db: &Db, id: &str, state: &str, sha256: Option<&str>) {
        let conn = db.conn.lock().unwrap();
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format,
              source_file_path, source_sha256, conversion_version, preparation_state,
              preparation_error, status, progress, created_at, updated_at)
             VALUES (?1, 'Text', 'Author', ?2, 'txt', 'txt', 'text', ?2, ?3, ?4, ?5,
                     NULL, 'reading', 0, ?6, ?6)",
            params![
                id,
                format!("sources/{id}.txt"),
                sha256,
                TEXT_DOCUMENT_VERSION,
                state,
                now,
            ],
        )
        .unwrap();
    }

    fn write_text_source(dir: &Path, id: &str, content: &str) -> String {
        let path = dir.join("sources").join(format!("{id}.txt"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, content).unwrap();
        format!("{:x}", Sha256::digest(content.as_bytes()))
    }

    fn book_prep_state(db: &Db, id: &str) -> (String, Option<String>) {
        db.reader()
            .query_row(
                "SELECT preparation_state, preparation_error FROM books WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    }

    #[test]
    fn queued_text_preparations_share_limit_and_promote_waiting_requests() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_text_app(&db, 1);
        for id in ["t1", "t2", "t3"] {
            let hash = write_text_source(dir.path(), id, &format!("Chapter 1\n\nBody of {id}."));
            insert_text_book(&db, id, "pending", Some(&hash));
        }

        // Hold the sole worker with a Conversion job so TextPrepare must wait
        // on the same concurrency limit.
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        {
            let gate = Arc::clone(&gate);
            jobs.submit(JobKind::Conversion, "blocker", Priority::Batch, move || {
                started_tx.send(()).unwrap();
                let mut open = gate.0.lock().unwrap();
                while !*open {
                    open = gate.1.wait(open).unwrap();
                }
            });
        }
        started_rx.recv().unwrap();

        schedule_pending_text_book_preparations(app.handle().clone());
        assert_eq!(jobs.queued(), 3);

        // Opening t3 promotes it ahead of t1 and t2 without duplicating its job.
        let err = get_text_book_document(
            "t3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "TEXT_PREPARATION_PENDING");
        assert_eq!(jobs.queued(), 3);

        // Repeated 750ms reader polls while queued stay deduplicated.
        let err = get_text_book_document(
            "t3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "TEXT_PREPARATION_PENDING");
        assert_eq!(jobs.queued(), 3);

        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        jobs.wait_idle();

        let recorded = events.lock().unwrap().clone();
        let preparing_order: Vec<&str> = recorded
            .iter()
            .filter(|(_, state)| state == "preparing")
            .map(|(book_id, _)| book_id.as_str())
            .collect();
        assert_eq!(preparing_order, ["t3", "t1", "t2"]);

        for id in ["t1", "t2", "t3"] {
            assert_eq!(book_prep_state(&db, id), ("ready".to_string(), None));
            let states: Vec<&str> = recorded
                .iter()
                .filter(|(b, _)| b == id)
                .map(|(_, s)| s.as_str())
                .collect();
            assert_eq!(states, ["preparing", "ready"], "events for {id}");
        }

        let doc = get_text_book_document(
            "t3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap();
        assert!(doc
            .chunks
            .iter()
            .flat_map(|c| &c.blocks)
            .any(|b| b.text.contains("Body of t3.")));
    }

    #[test]
    fn resume_interrupted_text_preparations_recovers_preparing_and_pending_via_queue() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_text_app(&db, 2);
        let local_dir = db.local_data_dir().unwrap();

        let h1 = write_text_source(dir.path(), "interrupted", "Chapter 1\n\nInterrupted text.");
        insert_text_book(&db, "interrupted", "preparing", Some(&h1));

        let h2 = write_text_source(dir.path(), "queued", "Chapter 1\n\nQueued text.");
        insert_text_book(&db, "queued", "pending", Some(&h2));

        // Non-recovery scan must not touch the interrupted 'preparing' row.
        assert_eq!(pending_text_book_ids(&db, false).unwrap(), ["queued"]);
        assert_eq!(
            book_prep_state(&db, "interrupted").0,
            "preparing".to_string()
        );

        // Launch recovery resets 'preparing' → 'pending' and queues both.
        resume_interrupted_text_book_preparations(app.handle().clone());
        jobs.wait_idle();

        let recorded = events.lock().unwrap().clone();
        for (id, hash) in [("interrupted", h1), ("queued", h2)] {
            assert_eq!(book_prep_state(&db, id), ("ready".to_string(), None));
            let cached =
                read_prepared_document(&prepared_document_path(&local_dir, id), Some(&hash));
            assert!(cached.is_some(), "prepared document missing for {id}");
            let states: Vec<&str> = recorded
                .iter()
                .filter(|(b, _)| b == id)
                .map(|(_, s)| s.as_str())
                .collect();
            assert_eq!(states, ["preparing", "ready"], "events for {id}");
        }
    }

    #[test]
    fn text_preparation_failure_and_retry_paths_emit_events_and_recover() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_text_app(&db, 2);
        let local_dir = db.local_data_dir().unwrap();

        let empty_hash = write_text_source(dir.path(), "empty", "   \n\t  ");
        insert_text_book(&db, "empty", "pending", Some(&empty_hash));

        let valid_content = "Chapter 1\n\nRecovered body text.";
        let valid_hash = format!("{:x}", Sha256::digest(valid_content.as_bytes()));
        insert_text_book(&db, "missing", "pending", Some(&valid_hash));

        schedule_text_book_preparation(app.handle().clone(), "empty".to_string());
        schedule_text_book_preparation(app.handle().clone(), "missing".to_string());
        jobs.wait_idle();

        assert_eq!(
            book_prep_state(&db, "empty"),
            ("failed".to_string(), Some("EMPTY_BOOK".to_string()))
        );
        assert_eq!(
            book_prep_state(&db, "missing"),
            (
                "failed".to_string(),
                Some("TEXT_SOURCE_UNAVAILABLE".to_string())
            )
        );
        let err = get_text_book_document(
            "missing".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "TEXT_PREPARATION_FAILED:TEXT_SOURCE_UNAVAILABLE"
        );

        // Restore the missing file and retry via the Tauri command.
        write_text_source(dir.path(), "missing", valid_content);
        retry_text_book_preparation(
            "missing".to_string(),
            app.state::<Db>(),
            app.handle().clone(),
        )
        .unwrap();
        jobs.wait_idle();

        assert_eq!(book_prep_state(&db, "missing"), ("ready".to_string(), None));
        assert!(read_prepared_document(
            &prepared_document_path(&local_dir, "missing"),
            Some(&valid_hash)
        )
        .is_some());

        let recorded = events.lock().unwrap().clone();
        let missing_states: Vec<&str> = recorded
            .iter()
            .filter(|(b, _)| b == "missing")
            .map(|(_, s)| s.as_str())
            .collect();
        assert_eq!(
            missing_states,
            ["preparing", "failed", "pending", "preparing", "ready"]
        );
        let empty_states: Vec<&str> = recorded
            .iter()
            .filter(|(b, _)| b == "empty")
            .map(|(_, s)| s.as_str())
            .collect();
        assert_eq!(empty_states, ["preparing", "failed"]);
    }

    #[test]
    fn deleted_text_book_while_queued_is_silently_skipped() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_text_app(&db, 1);
        let hash = write_text_source(dir.path(), "gone", "Chapter 1\n\nWill be deleted.");
        insert_text_book(&db, "gone", "pending", Some(&hash));

        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        {
            let gate = Arc::clone(&gate);
            jobs.submit(JobKind::Index, "blocker", Priority::Batch, move || {
                started_tx.send(()).unwrap();
                let mut open = gate.0.lock().unwrap();
                while !*open {
                    open = gate.1.wait(open).unwrap();
                }
            });
        }
        started_rx.recv().unwrap();

        schedule_text_book_preparation(app.handle().clone(), "gone".to_string());
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM books WHERE id = 'gone'", [])
            .unwrap();

        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        jobs.wait_idle();

        assert!(events.lock().unwrap().is_empty());
        assert!(!prepared_document_path(&db.local_data_dir().unwrap(), "gone").exists());
    }
    use crate::commands::remote_sync::{drive_db, watched_delivery};

    #[test]
    fn watched_delivery_replays_path_queues_text_and_reads_current_document() {
        use crate::sync::{log::EventLog, replay::ReplayEngine};
        let root = tempfile::tempdir().unwrap();
        let db = drive_db(root.path());
        let (app, jobs, _) = mock_text_app(&db, 1);
        app.manage(query::RepairMode);
        let id = "story";
        insert_text_book(&db, id, "ready", Some(&"a".repeat(64)));
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET format='text'", [])
            .unwrap();
        let dir = db.data_dir().unwrap();
        let peer = EventLog::open(&dir.join("logs/peer-a.jsonl"), "peer-a", false).unwrap();
        let own = EventLog::open(&dir.join("logs/dev-local.jsonl"), "dev-local", false).unwrap();
        let rel = "sources/replaced.txt";
        peer.append(
            EventBody::BookMetadataSet {
                book: id.into(),
                field: "file_path".into(),
                value: rel.into(),
            },
            crate::time::now_ms() + 1,
        )
        .unwrap();
        ReplayEngine::new(dir.clone(), "dev-local".into(), std::sync::Arc::new(own))
            .with_repair()
            .tick(&db)
            .unwrap();
        let seen = crate::sync::merge::book_source::load(&db.reader(), id)
            .unwrap()
            .unwrap();
        assert_eq!(seen.quality, "provisional");
        assert_eq!(seen.source.file_path, rel);
        let deliver = || {
            watched_delivery(app.handle(), id, rel, |path| {
                fs::write(path, b"New text").unwrap()
            })
        };
        assert_eq!(deliver(), ["downloading", "failed"]);
        assert!(
            get_text_book_document(id.into(), app.state(), app.state(), app.handle().clone())
                .is_err()
        );
        fs::remove_file(dir.join(rel)).unwrap();
        source_hash_backfill::apply_authority(&db, id, b"New text");
        resume_interrupted_text_book_preparations(app.handle().clone());
        jobs.wait_idle();
        assert_eq!(
            book_prep_state(&db, id),
            ("failed".into(), Some("TEXT_SOURCE_UNAVAILABLE".into()))
        );
        assert_eq!(deliver(), ["downloading", "ready"]);
        jobs.wait_idle();
        let document =
            get_text_book_document(id.into(), app.state(), app.state(), app.handle().clone())
                .unwrap();
        assert_eq!(document.chunks[0].blocks[0].text, "New text");
    }

    #[test]
    fn watched_delivery_retries_only_missing_text_after_startup() {
        let root = tempfile::tempdir().unwrap();
        let db = drive_db(root.path());
        let (app, jobs, _) = mock_text_app(&db, 1);
        app.manage(query::RepairMode);
        let id = "known";
        insert_text_book(
            &db,
            id,
            "pending",
            Some(&format!("{:x}", Sha256::digest(b"Text"))),
        );
        resume_interrupted_text_book_preparations(app.handle().clone());
        jobs.wait_idle();
        assert_eq!(
            book_prep_state(&db, id).1.as_deref(),
            Some("TEXT_SOURCE_UNAVAILABLE")
        );
        let deliver = || {
            watched_delivery(app.handle(), id, "sources/known.txt", |path| {
                fs::write(path, b"Text").unwrap()
            })
        };
        deliver();
        jobs.wait_idle();
        assert_eq!(book_prep_state(&db, id).0, "ready");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET preparation_state='failed',preparation_error='EMPTY_BOOK'",
                [],
            )
            .unwrap();
        assert_eq!(deliver(), ["downloading", "failed"]);
        jobs.wait_idle();
        assert_eq!(book_prep_state(&db, id).1.as_deref(), Some("EMPTY_BOOK"));
    }

    #[test]
    fn watched_delivery_waits_for_text_queue_success_and_failure() {
        for text in ["Book text", ""] {
            let root = tempfile::tempdir().unwrap();
            let db = drive_db(root.path());
            let (app, jobs, _) = mock_text_app(&db, 1);
            app.manage(query::RepairMode);
            let id = "delayed-text";
            let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
            insert_text_book(&db, id, "pending", Some(&hash));
            let gate = std::sync::Arc::new((Mutex::new(false), Condvar::new()));
            let held = gate.clone();
            jobs.submit(JobKind::Index, "blocker", Priority::Batch, move || {
                let mut open = held.0.lock().unwrap();
                while !*open {
                    open = held.1.wait(open).unwrap();
                }
            });
            let open = gate.clone();
            let release = std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(150));
                *open.0.lock().unwrap() = true;
                open.1.notify_all();
            });
            let phases =
                watched_delivery(app.handle(), id, "sources/delayed-text.txt", move |path| {
                    fs::write(path, text).unwrap()
                });
            release.join().unwrap();
            jobs.wait_idle();
            assert_eq!(
                phases,
                if text.is_empty() {
                    vec!["downloading", "failed"]
                } else {
                    vec!["downloading", "ready"]
                }
            );
            assert_eq!(
                book_prep_state(&db, id).0,
                if text.is_empty() { "failed" } else { "ready" }
            );
        }
    }
}
