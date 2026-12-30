//! Source-format → EPUB conversion pipeline (skeleton).
//!
//! Mirrors the crash-safe state machine in [`super::text_prepare`], but drives
//! books whose reader format is EPUB while their *source* is some other format
//! (MOBI/AZW/AZW3 today; scanned PDF later). The converted EPUB is a **local,
//! non-synced derivative**: it lives under `local_data_dir()/prepared/` exactly
//! like the text pipeline's prepared JSON, so every device re-converts from the
//! synced source and no derived bytes ever enter iCloud.
//!
//! The machine is converter-agnostic behind the [`Converter`] seam. The
//! production backend (route A) shells out to Calibre's `ebook-convert` for
//! MOBI-family sources; import only routes a book through this machine when
//! that backend is detected, so machines without Calibre gracefully keep the
//! current native-reader behaviour for new imports. Scanned-PDF OCR arrives in
//! a later phase as another `Converter`.

use super::*;
use crate::background_jobs::{BackgroundJobs, JobKind, Priority, Submitted};
use std::ffi::OsStr;
use std::io::Read;
use std::process::Stdio;
use std::time::{Duration, Instant};

/// Pluggable conversion backend. Implementations read the synced source file
/// and write a valid EPUB to `dest`. They must not touch the database or the
/// source file; the state machine owns all of that.
pub(super) trait Converter: Send + Sync {
    /// Convert `source` (of `source_format`) into an EPUB written to `dest`.
    /// `dest`'s parent directory is guaranteed to exist. On error the machine
    /// marks the book `failed` and surfaces the message.
    fn convert(&self, source: &Path, dest: &Path, source_format: &str) -> AppResult<()>;
}

impl Converter for &'static dyn Converter {
    fn convert(&self, source: &Path, dest: &Path, source_format: &str) -> AppResult<()> {
        (**self).convert(source, dest, source_format)
    }
}

/// Fallback for source formats no production backend handles yet: fail
/// cleanly rather than silently producing nothing.
pub(super) struct UnsupportedConverter;

impl Converter for UnsupportedConverter {
    fn convert(&self, _source: &Path, _dest: &Path, source_format: &str) -> AppResult<()> {
        Err(AppError::Other(format!(
            "CONVERSION_UNSUPPORTED:{source_format}"
        )))
    }
}

// ---------------------------------------------------------------------------
// Route A: Calibre's `ebook-convert` as the MOBI-family backend.
// ---------------------------------------------------------------------------

/// Source formats route A can convert today.
const CALIBRE_SOURCE_FORMATS: &[&str] = &["mobi", "azw", "azw3"];

/// Hard cap on a single `ebook-convert` run. Large KF8 books convert in tens
/// of seconds; ten minutes means the tool is wedged, not slow.
const CONVERSION_TIMEOUT: Duration = Duration::from_secs(600);

/// `ebook-convert --version` answers within seconds even on cold start;
/// anything slower is not a usable installation.
const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(15);

struct CommandOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

/// Run `executable` with `args`, killing it at `timeout`. Arguments are passed
/// as an array — never through a shell — so book paths cannot smuggle options
/// or commands. Both pipes are drained on threads so a chatty child cannot
/// dead-lock against a full pipe while we poll for exit.
fn run_command_with_timeout(
    executable: &Path,
    args: &[&OsStr],
    timeout: Duration,
) -> AppResult<CommandOutput> {
    let mut child = crate::platform::process::background_command(executable)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| AppError::Other(format!("CONVERTER_SPAWN_FAILED:{error}")))?;

    fn drain<R: Read + Send + 'static>(pipe: Option<R>) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut buffer = String::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_string(&mut buffer);
            }
            buffer
        })
    }
    let stdout_thread = drain(child.stdout.take());
    let stderr_thread = drain(child.stderr.take());

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(AppError::Other("CONVERSION_TIMEOUT".to_string()));
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::Other(error.to_string()));
            }
        }
    };
    Ok(CommandOutput {
        success: status.success(),
        stdout: stdout_thread.join().unwrap_or_default(),
        stderr: stderr_thread.join().unwrap_or_default(),
    })
}

/// Locate a working `ebook-convert`, validating each candidate with a version
/// probe (a stray non-Calibre binary of the same name is rejected). The
/// candidates are PATH and Calibre's usual install folders on this OS
/// (`platform::calibre`): a GUI app on macOS launches with a minimal PATH, and
/// a Lantern started before Calibre was installed on Windows does not see the
/// folder the installer added to PATH.
pub(super) fn detect_ebook_convert() -> Option<PathBuf> {
    crate::platform::calibre::ebook_convert_candidates()
        .into_iter()
        .find(|path| {
            path.is_file()
                && run_command_with_timeout(path, &[OsStr::new("--version")], VERSION_PROBE_TIMEOUT)
                    .map(|output| output.success && output.stdout.contains("calibre"))
                    .unwrap_or(false)
        })
}

/// Whether this computer has Calibre's `ebook-convert` where Lantern looks.
/// Only whether the file is there, without starting it, so a settings page
/// can ask without waiting; converting still checks it is really Calibre.
/// Off the main thread: a PATH folder can be a slow network drive.
#[tauri::command(async)]
pub fn book_conversion_available() -> bool {
    crate::platform::calibre::ebook_convert_candidates()
        .iter()
        .any(|path| path.is_file())
}

/// Import-time gate: route a fresh import through the conversion pipeline
/// only when a backend for its format is actually present, so machines
/// without Calibre keep the native read-only path (graceful degradation).
pub(crate) fn conversion_backend_available(source_format: &str) -> bool {
    CALIBRE_SOURCE_FORMATS.contains(&source_format) && detect_ebook_convert().is_some()
}

/// Single line of tool output short enough for `preparation_error` (the UI
/// surfaces it verbatim on failure).
fn tool_error_excerpt(output: &CommandOutput) -> String {
    let text = if output.stderr.trim().is_empty() {
        &output.stdout
    } else {
        &output.stderr
    };
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("no tool output")
        .chars()
        .take(300)
        .collect()
}

struct CalibreConverter {
    executable: PathBuf,
}

impl Converter for CalibreConverter {
    fn convert(&self, source: &Path, dest: &Path, _source_format: &str) -> AppResult<()> {
        // `ebook-convert` infers the output format from `dest`'s extension,
        // which is why the machine's temp sidecar must end in `.epub`.
        let output = run_command_with_timeout(
            &self.executable,
            &[source.as_os_str(), dest.as_os_str()],
            CONVERSION_TIMEOUT,
        )?;
        if !output.success {
            return Err(AppError::Other(format!(
                "CONVERSION_TOOL_FAILED:{}",
                tool_error_excerpt(&output)
            )));
        }
        Ok(())
    }
}

/// Production dispatch by source format. Calibre is re-detected per job, so
/// installing it after a failure makes the retry just work; a job for a book
/// imported while Calibre was present but run after its removal fails with a
/// clear `CALIBRE_MISSING` instead of hanging.
struct ProductionConverter;

impl Converter for ProductionConverter {
    fn convert(&self, source: &Path, dest: &Path, source_format: &str) -> AppResult<()> {
        if CALIBRE_SOURCE_FORMATS.contains(&source_format) {
            let executable = detect_ebook_convert()
                .ok_or_else(|| AppError::Other("CALIBRE_MISSING".to_string()))?;
            return CalibreConverter { executable }.convert(source, dest, source_format);
        }
        UnsupportedConverter.convert(source, dest, source_format)
    }
}

fn production_converter() -> &'static dyn Converter {
    &ProductionConverter
}

#[derive(Debug, Serialize, Clone)]
struct ConversionChanged {
    book_id: String,
    state: String,
}

/// True when a book renders as EPUB but originated from a different source
/// format — i.e. it is a conversion artifact rather than a native EPUB. A
/// missing/`"epub"` source format means native EPUB (not converted).
pub(crate) fn is_conversion_book(render_format: Option<&str>, source_format: Option<&str>) -> bool {
    render_format == Some("epub") && !matches!(source_format, None | Some("epub"))
}

/// Local, non-synced path of the converted EPUB for `book_id`. Versioned so a
/// `CONVERSION_VERSION` bump invalidates stale artifacts without a migration.
pub(crate) fn converted_document_path(local_dir: &Path, book_id: &str) -> PathBuf {
    local_dir
        .join("prepared")
        .join(format!("{book_id}.converted.v{CONVERSION_VERSION}.epub"))
}

pub(super) fn remove_conversion(path: &Path) {
    let _ = fs::remove_file(path);
    if let Ok(tmp) = converted_temporary_path(path) {
        let _ = fs::remove_file(tmp);
    }
}

pub(super) fn edition_dir(local_dir: &Path, id: &str) -> PathBuf {
    local_dir
        .join("prepared")
        .join(format!("{:x}.converted", Sha256::digest(id.as_bytes())))
}

// Hash the tuple, including both paths, so even a path-only legacy edit
// invalidates the previous edition. Never interpolate synced paths into filenames.
pub(crate) fn edition_path(local_dir: &Path, book: &Book) -> Option<PathBuf> {
    let hash = book.source_sha256.as_deref()?;
    if hash.len() != 64
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        || book.file_path.is_empty()
        || book.source_file_path.as_ref() != Some(&book.file_path)
        || !is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref())
    {
        return None;
    }
    let key = serde_json::to_vec(&(
        &book.file_path,
        &book.source_file_path,
        hash,
        &book.format,
        &book.source_format,
        &book.render_format,
        book.conversion_version,
    ))
    .ok()?;
    Some(edition_dir(local_dir, &book.id).join(format!(
        "{:x}.v{CONVERSION_VERSION}.epub",
        Sha256::digest(key)
    )))
}

pub(crate) fn reader_artifact(local_dir: &Path, book: &Book, keyed: bool) -> Option<PathBuf> {
    if !keyed {
        let path = converted_document_path(local_dir, &book.id);
        return path.is_file().then_some(path);
    }
    let path = edition_path(local_dir, book)?;
    (book.preparation_state == "ready" && usable_artifact(&path)).then_some(path)
}

fn cleanup_obsolete_converted_documents(local_dir: &Path, book_id: &str, dest: &Path) {
    if dest != converted_document_path(local_dir, book_id) {
        remove_conversion(&converted_document_path(local_dir, book_id));
    }
    // Empty while CONVERSION_VERSION == 1 (no prior versions to sweep); becomes
    // a real range once the version is bumped and old artifacts must be purged.
    #[allow(clippy::reversed_empty_ranges)]
    for version in 1..CONVERSION_VERSION {
        let path = local_dir
            .join("prepared")
            .join(format!("{book_id}.converted.v{version}.epub"));
        let _ = fs::remove_file(&path);
    }
    // Sweep the in-progress temp sidecar for the current version, if orphaned.
    if let Ok(tmp) = converted_temporary_path(dest) {
        let _ = fs::remove_file(tmp);
    }
}

/// In-progress sidecar next to the final artifact. Hidden (dot-prefixed) so
/// it is clearly not a finished book, but still `.epub`-suffixed because
/// converters like `ebook-convert` choose their output format from the
/// destination extension.
pub(super) fn converted_temporary_path(path: &Path) -> AppResult<PathBuf> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::Other("CONVERSION_PATH_INVALID".to_string()))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| AppError::Other("CONVERSION_PATH_INVALID".to_string()))?
        .to_string_lossy();
    Ok(parent.join(format!(".{file_name}.tmp.epub")))
}

/// Whether a usable converted EPUB already exists on disk for this version.
pub(crate) fn converted_artifact_exists(local_dir: &Path, book_id: &str) -> bool {
    usable_artifact(&converted_document_path(local_dir, book_id))
}

fn usable_artifact(path: &Path) -> bool {
    path.metadata()
        .map(|meta| meta.is_file() && meta.len() > 0)
        .unwrap_or(false)
}

#[derive(Clone, Debug)]
struct ConversionSource {
    file_path: Option<String>,
    format: Option<String>,
    sha256: Option<String>,
    conversion_version: i32,
}

impl From<&Book> for ConversionSource {
    fn from(book: &Book) -> Self {
        Self {
            file_path: book.source_file_path.clone(),
            format: book.source_format.clone(),
            sha256: book.source_sha256.clone(),
            conversion_version: book.conversion_version,
        }
    }
}

/// The predicate identifying a conversion job at a given state. Kept in one
/// place so every guarded UPDATE stays consistent.
const CONVERSION_PREDICATE: &str =
    "render_format = 'epub' AND source_format IS NOT NULL AND source_format <> 'epub'";

fn emit_conversion_changed<R: tauri::Runtime>(app: &AppHandle<R>, book_id: &str, state: &str) {
    let _ = app.emit(
        "book-preparation-changed",
        ConversionChanged {
            book_id: book_id.to_string(),
            state: state.to_string(),
        },
    );
}

pub(super) fn transition_conversion_state(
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
        &format!(
            "UPDATE books
             SET preparation_state = ?1, preparation_error = ?2
             WHERE id = ?3 AND {CONVERSION_PREDICATE} AND preparation_state = ?4"
        ),
        params![next_state, error, book_id, expected_state],
    )?;
    Ok(changed == 1)
}

/// Confirm the still-preparing job matches the source snapshot we started from,
/// so a concurrent re-import/format change discards this stale worker.
fn conversion_job_is_current(
    conn: &rusqlite::Connection,
    book_id: &str,
    source: &ConversionSource,
) -> AppResult<bool> {
    let current = conn.query_row(
        &format!(
            "SELECT EXISTS(
                 SELECT 1 FROM books
                 WHERE id = ?1 AND {CONVERSION_PREDICATE}
                   AND preparation_state = 'preparing'
                   AND source_file_path IS ?2
                   AND source_format IS ?3
                   AND source_sha256 IS ?4
                   AND COALESCE(conversion_version, 0) = ?5
             )"
        ),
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

fn update_current_conversion_job(
    db: &Db,
    book_id: &str,
    source: &ConversionSource,
    edition: Option<&Book>,
    expected_state: &str,
    next_state: &str,
    error: Option<&str>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    let changed = conn.execute(
        &format!(
            "UPDATE books
             SET preparation_state = ?1, preparation_error = ?2
             WHERE id = ?3 AND {CONVERSION_PREDICATE}
               AND preparation_state = ?10
               AND source_file_path IS ?4
               AND source_format IS ?5
               AND source_sha256 IS ?6
               AND COALESCE(conversion_version, 0) = ?7
               AND (?8 IS NULL OR (file_path = ?8 AND format = ?9))"
        ),
        params![
            next_state,
            error,
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
            edition.map(|b| &b.file_path),
            edition.map(|b| &b.format),
            expected_state,
        ],
    )?;
    Ok(changed == 1)
}

// The shelf may hold an older row while another edition finishes converting.
pub(super) fn repend_missing_artifact(
    db: &Db,
    id: &str,
    edition: Option<&Book>,
) -> AppResult<bool> {
    let Some(book) = edition else {
        return transition_conversion_state(db, id, "ready", "pending", None);
    };
    let source = ConversionSource::from(book);
    update_current_conversion_job(db, id, &source, edition, "ready", "pending", None)
}

fn publish_current_conversion_job(
    db: &Db,
    book_id: &str,
    source: &ConversionSource,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|lock_error| AppError::Other(lock_error.to_string()))?;
    if !conversion_job_is_current(&conn, book_id, source)? {
        return Ok(false);
    }
    let changed = conn.execute(
        &format!(
            "UPDATE books
             SET preparation_state = 'ready', preparation_error = NULL
             WHERE id = ?1 AND {CONVERSION_PREDICATE}
               AND preparation_state = 'preparing'
               AND source_file_path IS ?2
               AND source_format IS ?3
               AND source_sha256 IS ?4
               AND COALESCE(conversion_version, 0) = ?5"
        ),
        params![
            book_id,
            source.file_path.as_deref(),
            source.format.as_deref(),
            source.sha256.as_deref(),
            source.conversion_version,
        ],
    )?;
    Ok(changed == 1)
}

/// Core job body, parameterized on the converter so tests can inject a fake.
fn run_conversion_with<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    converter: &dyn Converter,
) -> AppResult<()> {
    #[cfg(test)]
    let injected = app.try_state::<Box<dyn Converter>>();
    #[cfg(test)]
    let converter = injected
        .as_ref()
        .map_or(converter, |value| value.inner().as_ref());
    run_with_cache(app, book_id, converter, Book::repair_enabled(app))
}

fn run_with_cache<R: tauri::Runtime>(
    app: &AppHandle<R>,
    book_id: &str,
    converter: &dyn Converter,
    keyed: bool,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(book_id)?;
    let db = app.state::<Db>();
    let local_dir = app.state::<LocalDir>();

    // The queue can start a rerun while its predecessor still owns the
    // sidecar. Serialize through cleanup, then claim the latest pending row.
    let _job = keyed.then(|| import::SameFileImport::claim(&format!("conversion:{book_id}")));
    // Claim the job: pending → preparing, capturing the source snapshot.
    let (source, edition) = {
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let changed = conn.execute(
            &format!(
                "UPDATE books
                 SET preparation_state = 'preparing', preparation_error = NULL
                 WHERE id = ?1 AND {CONVERSION_PREDICATE} AND preparation_state = 'pending'
                   AND (NOT ?2 OR (source_sha256 IS NOT NULL AND source_quality <> 'conflicting'))"
            ),
            params![book_id, keyed],
        )?;
        if changed == 0 {
            return Ok(());
        }
        if keyed {
            let book = query::query_book_on(&conn, book_id, false)?;
            (ConversionSource::from(&book), Some(book))
        } else {
            let source = conn.query_row(
                "SELECT source_file_path, source_format, source_sha256,
                    COALESCE(conversion_version, 0) AS conversion_version
             FROM books WHERE id = ?1",
                params![book_id],
                |row| {
                    Ok(ConversionSource {
                        file_path: row.get("source_file_path")?,
                        format: row.get("source_format")?,
                        sha256: row.get("source_sha256")?,
                        conversion_version: row.get("conversion_version")?,
                    })
                },
            )?;
            (source, None)
        }
    };
    emit_conversion_changed(app, book_id, "preparing");

    let update = |state: &str, error: Option<&str>| {
        update_current_conversion_job(
            &db,
            book_id,
            &source,
            edition.as_ref(),
            "preparing",
            state,
            error,
        )
    };
    let publish = || {
        if keyed {
            update("ready", None)
        } else {
            publish_current_conversion_job(&db, book_id, &source)
        }
    };
    let dest = match &edition {
        None => converted_document_path(&local_dir.0, book_id),
        Some(book) => match edition_path(&local_dir.0, book) {
            Some(path) => path,
            None => {
                if update("failed", Some("SOURCE_UNAVAILABLE"))? {
                    emit_conversion_changed(app, book_id, "failed");
                }
                return Ok(());
            }
        },
    };

    // A usable artifact already on disk (e.g. interrupted after write, before
    // the DB flip) short-circuits to ready.
    let cache_hit = usable_artifact(&dest);
    if cache_hit && publish()? {
        cleanup_obsolete_converted_documents(&local_dir.0, book_id, &dest);
        emit_conversion_changed(app, book_id, "ready");
        crate::ai::grounding::index::schedule_index(
            app.clone(),
            book_id.to_string(),
            crate::background_jobs::Priority::Batch,
        );
        // The converted EPUB is the first moment this book has readable text,
        // so it is also the first moment its difficulty can be counted.
        crate::commands::book_difficulty::schedule_book_difficulty(
            app.clone(),
            book_id.to_string(),
        );
        return Ok(());
    }

    // Publication lost to replay. The cached file may still serve an open
    // reader, so do not fall through to conversion or sidecar cleanup.
    if keyed && cache_hit {
        return Ok(());
    }
    let Some(source_file_path) = source.file_path.as_deref() else {
        if update("failed", Some("SOURCE_MISSING"))? {
            emit_conversion_changed(app, book_id, "failed");
        }
        return Ok(());
    };
    let source_path = match db.resolve_path(source_file_path) {
        Ok(path) => path,
        Err(error) => {
            let message = error.to_string();
            if update("failed", Some(&message))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    };
    match icloud::file_availability(&source_path) {
        icloud::FileAvailability::Available => {}
        icloud::FileAvailability::ICloudPlaceholder => {
            icloud::trigger_download_file(&source_path);
            if update("pending", None)? {
                emit_conversion_changed(app, book_id, "pending");
            }
            return Ok(());
        }
        // `file_availability` never reports `Unreadable`; grouped here so an
        // unusable source fails the job rather than being read as present.
        icloud::FileAvailability::Missing | icloud::FileAvailability::Unreadable => {
            if update("failed", Some("SOURCE_UNAVAILABLE"))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            return Ok(());
        }
    }

    if keyed && source_sha256(&source_path).ok() != source.sha256 {
        if update("failed", Some("SOURCE_UNAVAILABLE"))? {
            emit_conversion_changed(app, book_id, "failed");
        }
        return Ok(());
    }

    // Convert into a temp sidecar, then atomically promote to the final path so
    // a crash never leaves a half-written EPUB where a `ready` row points.
    let setup = || -> AppResult<PathBuf> {
        let tmp = converted_temporary_path(&dest)?;
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)?;
        }
        Ok(tmp)
    };
    let tmp = match setup() {
        Err(error) if keyed => {
            if update("failed", Some(&error.to_string()))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            return Ok(());
        }
        result => result?,
    };
    let _ = fs::remove_file(&tmp);
    let source_format = source.format.as_deref().unwrap_or("");
    let result = converter
        .convert(&source_path, &tmp, source_format)
        .and_then(|()| {
            if !tmp.is_file() || (keyed && !usable_artifact(&tmp)) {
                return Err(AppError::Other("CONVERSION_EMPTY_OUTPUT".to_string()));
            }
            if keyed && source_sha256(&source_path).ok() != source.sha256 {
                return Err(AppError::Other("SOURCE_UNAVAILABLE".into()));
            }
            let _ = fs::remove_file(&dest);
            fs::rename(&tmp, &dest)?;
            publish()
        });

    match result {
        Ok(true) => {
            cleanup_obsolete_converted_documents(&local_dir.0, book_id, &dest);
            emit_conversion_changed(app, book_id, "ready");
            crate::ai::grounding::index::schedule_index(
                app.clone(),
                book_id.to_string(),
                crate::background_jobs::Priority::Batch,
            );
            crate::commands::book_difficulty::schedule_book_difficulty(
                app.clone(),
                book_id.to_string(),
            );
        }
        Ok(false) => {
            // Job went stale mid-flight (re-import/format change). Drop our
            // artifact so the current job re-converts cleanly.
            let _ = fs::remove_file(&dest);
            let _ = fs::remove_file(&tmp);
            log::debug!("discarded stale conversion task for {book_id}");
        }
        Err(error) => {
            let _ = fs::remove_file(&tmp);
            let message = error.to_string();
            if update("failed", Some(&message))? {
                emit_conversion_changed(app, book_id, "failed");
            }
            log::warn!("conversion failed for {book_id}: {message}");
        }
    }
    Ok(())
}

fn queue_book_conversion_with<R: tauri::Runtime, C: Converter + 'static>(
    app: AppHandle<R>,
    book_id: String,
    priority: Priority,
    converter: C,
) -> Submitted {
    let jobs = app.state::<BackgroundJobs>().inner().clone();
    let id = book_id.clone();
    jobs.submit(JobKind::Conversion, &id, priority, move || {
        if let Err(error) = run_conversion_with(&app, &book_id, &converter) {
            log::warn!("conversion task failed for {book_id}: {error}");
        }
    })
}

fn queue_book_conversion<R: tauri::Runtime>(
    app: AppHandle<R>,
    book_id: String,
    priority: Priority,
) -> Submitted {
    queue_book_conversion_with(app, book_id, priority, production_converter())
}

pub fn schedule_book_conversion<R: tauri::Runtime>(app: AppHandle<R>, book_id: String) {
    queue_book_conversion(app, book_id, Priority::Batch);
}

fn pending_conversion_book_ids(db: &Db, recover_interrupted: bool) -> AppResult<Vec<String>> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if recover_interrupted {
        conn.execute(
            &format!(
                "UPDATE books SET preparation_state = 'pending', preparation_error = NULL
                 WHERE {CONVERSION_PREDICATE} AND preparation_state = 'preparing'"
            ),
            [],
        )?;
    }
    let mut statement = conn.prepare(&format!(
        "SELECT id FROM books
         WHERE {CONVERSION_PREDICATE} AND preparation_state = 'pending'
         ORDER BY id"
    ))?;
    let book_ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()
        .map_err(AppError::from)?;
    Ok(book_ids)
}

/// Every conversion book in the library, whatever state its conversion is
/// in. The grounding index's switch for these books
/// (`ai::grounding::source::INDEX_CONVERTED_BOOKS_KEY`) re-runs the index for
/// exactly this list.
pub(crate) fn conversion_book_ids(db: &Db) -> AppResult<Vec<String>> {
    let conn = db.reader();
    let mut statement = conn.prepare(&format!(
        "SELECT id FROM books WHERE {CONVERSION_PREDICATE} ORDER BY id"
    ))?;
    let book_ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()
        .map_err(AppError::from)?;
    Ok(book_ids)
}

fn schedule_pending_book_conversions_with<R: tauri::Runtime, C: Converter + Clone + 'static>(
    app: AppHandle<R>,
    recover_interrupted: bool,
    converter: C,
) {
    let db = app.state::<Db>();
    match pending_conversion_book_ids(&db, recover_interrupted) {
        Ok(book_ids) => {
            for book_id in book_ids {
                queue_book_conversion_with(
                    app.clone(),
                    book_id,
                    Priority::Batch,
                    converter.clone(),
                );
            }
        }
        Err(error) => log::warn!("conversion startup scan failed: {error}"),
    }
}

// Run before any reader or conversion starts. Never sweep a live book
// directory during replacement: range requests can outlive the SQL row.
fn sweep_retired_editions(db: &Db) -> AppResult<()> {
    let local = db.local_data_dir()?;
    let mut keep = std::collections::HashSet::new();
    {
        let conn = db.reader();
        let mut statement = conn.prepare(&format!(
            "SELECT {} FROM books WHERE {CONVERSION_PREDICATE}",
            query::BOOK_COLUMNS
        ))?;
        for book in statement.query_map([], |row| query::row_to_book(row, None))? {
            if let Some(path) = edition_path(&local, &book?) {
                keep.insert(path);
            }
        }
    }
    for dir in fs::read_dir(local.join("prepared"))?.flatten() {
        let name = dir.file_name();
        let Some(key) = name
            .to_str()
            .and_then(|name| name.strip_suffix(".converted"))
        else {
            continue;
        };
        if key.len() != 64
            || !key.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !dir.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir.path()) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            let final_name = name
                .strip_prefix('.')
                .and_then(|s| s.strip_suffix(".tmp.epub"))
                .unwrap_or(name);
            let Some((digest, version)) = final_name
                .strip_suffix(".epub")
                .and_then(|s| s.split_once(".v"))
            else {
                continue;
            };
            if digest.len() == 64
                && digest.bytes().all(|b| b.is_ascii_hexdigit())
                && version.parse::<u32>().is_ok()
                && !keep.contains(&path)
            {
                let _ = fs::remove_file(path);
            }
        }
        let _ = fs::remove_dir(dir.path());
    }
    Ok(())
}

pub fn resume_interrupted_book_conversions<R: tauri::Runtime>(app: AppHandle<R>) {
    if crate::sync::SYNC_REPAIR_ENABLED {
        let _ = sweep_retired_editions(&app.state::<Db>());
    }
    schedule_pending_book_conversions_with(app, true, production_converter());
}

pub fn schedule_pending_book_conversions<R: tauri::Runtime>(app: AppHandle<R>) {
    schedule_pending_book_conversions_with(app, false, production_converter());
}

/// Reader-side: return the local converted EPUB path, kicking preparation if
/// needed. Mirrors `get_text_book_document`'s state handling.
#[tauri::command]
pub fn get_converted_book_path<R: tauri::Runtime>(
    book_id: String,
    db: State<'_, Db>,
    local_dir: State<'_, LocalDir>,
    app: AppHandle<R>,
) -> AppResult<String> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    let edition = Book::repair_enabled(&app)
        .then(|| query::query_book(&db, &book_id))
        .transpose()?;
    let state = if let Some(book) = &edition {
        if query::source_identity_unavailable(&db, &book_id)? {
            return Err(AppError::Other("CONVERSION_PENDING".into()));
        }
        if !is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref()) {
            return Err(rusqlite::Error::QueryReturnedNoRows.into());
        }
        (
            book.preparation_state.clone(),
            book.preparation_error.clone(),
        )
    } else {
        let conn = db.reader();
        conn.query_row(
            &format!(
                "SELECT preparation_state, preparation_error
                 FROM books WHERE id = ?1 AND {CONVERSION_PREDICATE}"
            ),
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?
    };
    match state.0.as_str() {
        "ready" => {
            let artifact = match &edition {
                Some(book) => reader_artifact(&local_dir.0, book, true),
                None => {
                    let path = converted_document_path(&local_dir.0, &book_id);
                    path.is_file().then_some(path)
                }
            };
            if let Some(path) = artifact {
                Ok(path.to_string_lossy().to_string())
            } else {
                // Artifact vanished; re-run and report pending.
                if repend_missing_artifact(&db, &book_id, edition.as_ref())? {
                    queue_book_conversion(app, book_id, Priority::Waiting);
                }
                Err(AppError::Other("CONVERSION_PENDING".to_string()))
            }
        }
        "pending" => {
            queue_book_conversion(app, book_id, Priority::Waiting);
            Err(AppError::Other("CONVERSION_PENDING".to_string()))
        }
        "preparing" => Err(AppError::Other("CONVERSION_PENDING".to_string())),
        "failed" => Err(AppError::Other(format!(
            "CONVERSION_FAILED:{}",
            state.1.unwrap_or_else(|| "UNKNOWN".to_string())
        ))),
        _ => Err(AppError::Other("CONVERSION_PENDING".to_string())),
    }
}

#[tauri::command]
pub fn retry_book_conversion<R: tauri::Runtime>(
    book_id: String,
    db: State<'_, Db>,
    app: AppHandle<R>,
) -> AppResult<()> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    convert_again(&db, &app, &book_id)?;
    Ok(())
}

/// Queues a failed conversion again. Returns whether it was failed.
pub(super) fn convert_again<R: tauri::Runtime>(
    db: &Db,
    app: &AppHandle<R>,
    book_id: &str,
) -> AppResult<bool> {
    convert_again_with(db, app, book_id, production_converter())
}

fn convert_again_with<R: tauri::Runtime, C: Converter + 'static>(
    db: &Db,
    app: &AppHandle<R>,
    book_id: &str,
    converter: C,
) -> AppResult<bool> {
    let again = transition_conversion_state(db, book_id, "failed", "pending", None)?;
    if again {
        emit_conversion_changed(app, book_id, "pending");
        queue_book_conversion_with(
            app.clone(),
            book_id.to_string(),
            Priority::Waiting,
            converter,
        );
    }
    Ok(again)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    struct FakeConverter {
        bytes: Vec<u8>,
    }

    impl Converter for FakeConverter {
        fn convert(&self, _source: &Path, dest: &Path, _source_format: &str) -> AppResult<()> {
            fs::write(dest, &self.bytes)?;
            Ok(())
        }
    }

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    /// Insert a conversion book (EPUB render format from a MOBI source).
    fn insert_conversion_book(db: &Db, id: &str, state: &str, sha: &str) {
        let conn = db.conn.lock().unwrap();
        let now = crate::time::now_ms();
        conn.execute(
            "INSERT INTO books
             (id, title, author, file_path, format, source_format, render_format,
              source_file_path, source_sha256, conversion_version, preparation_state,
              preparation_error, status, progress, created_at, updated_at)
             VALUES (?1, 'Book', 'Author', ?2, 'mobi', 'mobi', 'epub', ?2, ?3, ?4, ?5,
                     'existing error', 'reading', 0, ?6, ?6)",
            params![
                id,
                format!("books/{id}.azw3"),
                sha,
                CONVERSION_VERSION,
                state,
                now
            ],
        )
        .unwrap();
    }

    fn conversion_source(id: &str, sha: &str) -> ConversionSource {
        ConversionSource {
            file_path: Some(format!("books/{id}.azw3")),
            format: Some("mobi".to_string()),
            sha256: Some(sha.to_string()),
            conversion_version: CONVERSION_VERSION,
        }
    }

    #[test]
    fn is_conversion_book_discriminates_native_epub() {
        assert!(is_conversion_book(Some("epub"), Some("mobi")));
        assert!(is_conversion_book(Some("epub"), Some("azw3")));
        // Native EPUB and text/pdf are not conversion books.
        assert!(!is_conversion_book(Some("epub"), Some("epub")));
        assert!(!is_conversion_book(Some("epub"), None));
        assert!(!is_conversion_book(Some("text"), Some("txt")));
        assert!(!is_conversion_book(Some("pdf"), Some("pdf")));
    }

    #[test]
    fn converted_path_is_versioned() {
        let path = converted_document_path(Path::new("/tmp/local"), "abc");
        assert_eq!(
            path,
            Path::new("/tmp/local")
                .join("prepared")
                .join(format!("abc.converted.v{CONVERSION_VERSION}.epub"))
        );
    }

    #[test]
    fn transition_state_is_guarded_and_scoped() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "c1", "failed", "hash1");
        // failed → pending succeeds once, then the guard blocks a repeat.
        assert!(transition_conversion_state(&db, "c1", "failed", "pending", None).unwrap());
        assert!(!transition_conversion_state(&db, "c1", "failed", "pending", None).unwrap());
        assert!(!transition_conversion_state(&db, "c1", "ready", "pending", None).unwrap());
    }

    #[test]
    fn native_epub_never_matches_conversion_predicate() {
        let (_dir, db) = setup();
        {
            let conn = db.conn.lock().unwrap();
            let now = crate::time::now_ms();
            conn.execute(
                "INSERT INTO books
                 (id, title, author, file_path, format, source_format, render_format,
                  preparation_state, status, progress, created_at, updated_at)
                 VALUES ('native', 'E', 'A', 'books/e.epub', 'epub', 'epub', 'epub',
                         'failed', 'reading', 0, ?1, ?1)",
                params![now],
            )
            .unwrap();
        }
        // A native EPUB in 'failed' must not be reachable by the conversion
        // state machine.
        assert!(!transition_conversion_state(&db, "native", "failed", "pending", None).unwrap());
        assert!(pending_conversion_book_ids(&db, true).unwrap().is_empty());
    }

    #[test]
    fn publish_flips_ready_and_guards_stale_source() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "c2", "preparing", "hash2");
        let source = conversion_source("c2", "hash2");
        // A stale snapshot (different hash) must not publish.
        let stale = conversion_source("c2", "OTHER");
        assert!(!publish_current_conversion_job(&db, "c2", &stale).unwrap());
        // The matching snapshot flips preparing → ready and clears the error.
        assert!(publish_current_conversion_job(&db, "c2", &source).unwrap());
        let (state, error): (String, Option<String>) = db
            .reader()
            .query_row(
                "SELECT preparation_state, preparation_error FROM books WHERE id = 'c2'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(state, "ready");
        assert_eq!(error, None);
    }

    #[test]
    fn pending_scan_recovers_interrupted_only_with_flag() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "active", "preparing", "h-a");
        insert_conversion_book(&db, "queued", "pending", "h-q");
        // Without recovery: only the already-pending job is returned; the
        // in-flight 'preparing' one is left alone.
        assert_eq!(pending_conversion_book_ids(&db, false).unwrap(), ["queued"]);
        let active_state: String = db
            .reader()
            .query_row(
                "SELECT preparation_state FROM books WHERE id = 'active'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(active_state, "preparing");
        // With recovery: the interrupted 'preparing' job is reset to pending.
        let mut ids = pending_conversion_book_ids(&db, true).unwrap();
        ids.sort();
        assert_eq!(ids, ["active", "queued"]);
    }

    #[test]
    fn every_conversion_book_is_listed_whatever_its_state() {
        let (_dir, db) = setup();
        insert_conversion_book(&db, "ready", "ready", "h-r");
        insert_conversion_book(&db, "failed", "failed", "h-f");
        insert_conversion_book(&db, "queued", "pending", "h-q");
        {
            let conn = db.conn.lock().unwrap();
            let now = crate::time::now_ms();
            // A native EPUB and a MOBI read natively (no Calibre at import)
            // are not conversion books.
            for (id, format, render) in [("native", "epub", "epub"), ("plain-mobi", "mobi", "mobi")] {
                conn.execute(
                    "INSERT INTO books
                     (id, title, author, file_path, format, source_format, render_format,
                      status, progress, created_at, updated_at)
                     VALUES (?1, 'B', 'A', 'books/b', ?2, ?2, ?3, 'reading', 0, ?4, ?4)",
                    params![id, format, render, now],
                )
                .unwrap();
            }
        }
        assert_eq!(
            conversion_book_ids(&db).unwrap(),
            ["failed", "queued", "ready"]
        );
    }

    fn wait_for_index(db: &Db, book_id: &str, expected: crate::ai::grounding::IndexStatus) {
        let deadline = Instant::now() + Duration::from_secs(180);
        loop {
            let status = crate::ai::grounding::index::index_status(db, book_id).unwrap();
            if status == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "index stayed {status:?}, expected {expected:?}"
            );
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn set_setting(app: &tauri::App<tauri::test::MockRuntime>, key: &str, value: &str) {
        crate::commands::settings::set_setting(
            key.to_string(),
            value.to_string(),
            app.handle().clone(),
            app.state::<Db>(),
            app.state::<SyncWriter>(),
        )
        .unwrap();
    }

    /// Calibre is found where it is installed, on PATH or not, and the
    /// settings row's question agrees. `calibre-windows.yml` installs it into
    /// Program Files and keeps it off PATH, as a Lantern that was already
    /// running when Calibre went in sees it; Linux CI has the distribution's
    /// package on PATH.
    /// `cargo test --lib calibre_ -- --ignored`
    #[test]
    #[ignore = "needs Calibre's ebook-convert"]
    fn calibre_is_found_where_it_is_installed() {
        let found = detect_ebook_convert().expect("Calibre's ebook-convert is found");
        assert!(book_conversion_available(), "the settings row sees it too");
        if std::env::consts::OS == "windows" {
            assert!(
                found.ends_with(Path::new("Calibre2").join("ebook-convert.exe")),
                "the installer's folder: {}",
                found.display()
            );
        }
    }

    /// The whole road a MOBI book takes, against a real Calibre: the check
    /// the 2026-12-05 audit asked for on item 13. A public-domain EPUB is made
    /// into a MOBI, imported, converted by the production converter, and
    /// indexed by the follow-up the conversion queues itself.
    ///
    /// - Switch off (the default): that follow-up records the book
    ///   unsupported, exactly as before.
    /// - Switch on, through the same two calls the settings row makes: the
    ///   index is built from the converted EPUB, a whole-book search reaches
    ///   the last chapter, and with spoiler protection on nothing past the
    ///   reading position comes back.
    /// - Off again: unsupported, and the chunks are gone.
    ///
    /// Needs Calibre's `ebook-convert` and a public EPUB named by
    /// `LANTERN_TEST_EPUB` (Pride and Prejudice: the release `test-assets-v1`,
    /// or `pride.epub` from `.github/actions/test-assets`):
    /// `LANTERN_TEST_EPUB=… cargo test --lib calibre_ -- --ignored --nocapture`
    #[test]
    #[ignore = "needs Calibre's ebook-convert and LANTERN_TEST_EPUB"]
    fn calibre_a_mobi_book_is_indexed_from_its_conversion_only_with_the_switch_on() {
        use crate::ai::grounding::{self, IndexStatus};

        let source_epub = PathBuf::from(
            std::env::var("LANTERN_TEST_EPUB").expect("LANTERN_TEST_EPUB names a public EPUB"),
        );
        let calibre = detect_ebook_convert().expect("Calibre's ebook-convert is installed");
        let work = TempDir::new().unwrap();
        let mobi = work.path().join("Pride and Prejudice.mobi");
        let made = run_command_with_timeout(
            &calibre,
            &[source_epub.as_os_str(), mobi.as_os_str()],
            CONVERSION_TIMEOUT,
        )
        .unwrap();
        assert!(made.success, "EPUB to MOBI: {}", tool_error_excerpt(&made));

        let (_dir, db) = setup();
        let local_dir = db.local_data_dir().unwrap();
        let sync = SyncWriter::new("dev-A".into());
        let Imported::New(book) = do_import_from_path(mobi.to_str().unwrap(), &db, &sync).unwrap()
        else {
            panic!("a new file came in as a book already on the shelf");
        };
        assert!(
            is_conversion_book(book.render_format.as_deref(), book.source_format.as_deref()),
            "with Calibre present a MOBI is read through conversion"
        );
        let id = book.id.clone();

        let app = tauri::test::mock_app();
        assert!(app.manage(db.clone()));
        assert!(app.manage(sync));
        assert!(app.manage(crate::LocalDir(local_dir.clone())));
        assert!(app.manage(crate::background_jobs::BackgroundJobs::default()));

        run_conversion_with(app.handle(), &id, production_converter()).unwrap();
        let state: String = db
            .reader()
            .query_row(
                "SELECT preparation_state FROM books WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(state, "ready");
        assert!(converted_artifact_exists(&local_dir, &id));

        // Off: the conversion's own follow-up leaves it where it always was.
        wait_for_index(&db, &id, IndexStatus::Unsupported);
        assert_eq!(grounding::index::ready_source_sha256(&db, &id).unwrap(), None);

        // On, the way the settings row does it: save, then ask again.
        set_setting(&app, grounding::source::INDEX_CONVERTED_BOOKS_KEY, "true");
        let asked = tauri::async_runtime::block_on(
            crate::commands::ai::ai_reindex_converted_books(app.handle().clone(), app.state::<Db>()),
        )
        .unwrap();
        assert_eq!(asked, 1);
        wait_for_index(&db, &id, IndexStatus::Ready);
        let artifact_hash = source_sha256(&converted_document_path(&local_dir, &id)).unwrap();
        assert_eq!(
            grounding::index::ready_source_sha256(&db, &id).unwrap().as_deref(),
            Some(artifact_hash.as_str()),
            "ready under the converted EPUB's hash, so a question does not see it as stale"
        );

        let (chunks, last_section): (i64, i64) = db
            .reader()
            .query_row(
                "SELECT COUNT(*), MAX(section_index) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        println!("indexed {chunks} chunks across {} sections", last_section + 1);
        assert!(chunks > 100 && last_section > 10, "the whole novel, not a page of it");

        // A question only the last chapter answers, asked of the whole book
        // the way a discussion turn retrieves for one (`ai_chat`, whole-book
        // route, a book over the full-text threshold), spoiler protection off
        // for this book.
        let question = "At the end of the book, how did Mrs. Bennet feel about getting \
                        rid of her two most deserving daughters?";
        let ending = |hits: &[grounding::RetrievedChunk]| {
            hits.iter()
                .find(|hit| hit.text.contains("most deserving daughters"))
                .map(|hit| hit.section_index)
        };
        set_setting(&app, "ai_spoiler_guard", "false");
        let open = grounding::spoiler::resolve_chat_cutoff(&db, &id, None).unwrap();
        assert!(!open.active);
        let hits = grounding::retrieve(
            &db.reader(),
            &id,
            question,
            grounding::RETRIEVAL_BUDGET_TOKENS,
            open.cutoff,
        )
        .unwrap();
        let found = ending(&hits).expect("the last chapter reaches the model");
        println!(
            "{} excerpts, the ending among them from section {found} of {last_section}",
            hits.len()
        );
        assert!(found * 10 >= last_section * 9, "section {found} of {last_section}");
        let whole = grounding::retrieve::retrieve_all(&db.reader(), &id, open.cutoff).unwrap();
        assert_eq!(whole.len() as i64, chunks);
        assert_eq!(ending(&whole), Some(found));

        // Spoiler protection on, read as far as the fourth spine item: the
        // same question finds nothing beyond it, and neither does the
        // whole-book text a short book would be sent in full.
        set_setting(&app, "ai_spoiler_guard", "true");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET current_cfi = 'epubcfi(/6/8!/4/2/1:0)', progress = 5 WHERE id = ?1",
                params![id],
            )
            .unwrap();
        let guarded = grounding::spoiler::resolve_chat_cutoff(&db, &id, None).unwrap();
        assert!(guarded.active);
        assert_eq!(
            guarded.cutoff,
            Some(grounding::retrieve::SpoilerCutoff::Section(3))
        );
        let hits = grounding::retrieve(
            &db.reader(),
            &id,
            question,
            grounding::RETRIEVAL_BUDGET_TOKENS,
            guarded.cutoff,
        )
        .unwrap();
        assert!(hits.iter().all(|hit| hit.section_index <= 3));
        assert_eq!(ending(&hits), None);
        let read_so_far =
            grounding::retrieve::retrieve_all(&db.reader(), &id, guarded.cutoff).unwrap();
        assert!(!read_so_far.is_empty());
        assert!(read_so_far.iter().all(|chunk| chunk.section_index <= 3));

        // Off again: back to unsupported, and nothing left to find.
        set_setting(&app, grounding::source::INDEX_CONVERTED_BOOKS_KEY, "false");
        tauri::async_runtime::block_on(crate::commands::ai::ai_reindex_converted_books(
            app.handle().clone(),
            app.state::<Db>(),
        ))
        .unwrap();
        wait_for_index(&db, &id, IndexStatus::Unsupported);
        let left: i64 = db
            .reader()
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
    }

    #[test]
    fn unsupported_converter_reports_format() {
        let err = UnsupportedConverter
            .convert(Path::new("/a"), Path::new("/b"), "mobi")
            .unwrap_err();
        assert!(err.to_string().contains("CONVERSION_UNSUPPORTED:mobi"));
    }

    #[test]
    fn fake_converter_writes_output() {
        let dir = TempDir::new().unwrap();
        let dest = dir.path().join("out.epub");
        FakeConverter {
            bytes: b"PK\x03\x04epub".to_vec(),
        }
        .convert(Path::new("/src"), &dest, "mobi")
        .unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"PK\x03\x04epub");
    }

    type PrepEvents = std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>;

    fn mock_conversion_app(
        db: &Db,
        max_running: usize,
    ) -> (
        tauri::App<tauri::test::MockRuntime>,
        BackgroundJobs,
        PrepEvents,
    ) {
        use tauri::Listener;
        let local_dir = db.local_data_dir().unwrap();
        let jobs = BackgroundJobs::new(max_running);
        let app = tauri::test::mock_app();
        assert!(app.manage(db.clone()));
        assert!(app.manage(crate::LocalDir(local_dir)));
        assert!(app.manage(jobs.clone()));
        let events: PrepEvents = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let captured = std::sync::Arc::clone(&events);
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
    fn drive_delivery_commits_before_conversion_and_opens_only_the_epub() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 1);
        let id = "drive";
        insert_conversion_book(&db, id, "pending", "old");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET format='azw3',source_format='azw3',
                 source_quality='provisional',source_sha256=NULL",
                [],
            )
            .unwrap();
        let path = dir.path().join("books/drive.azw3");
        let converter = FakeConverter {
            bytes: b"new edition".to_vec(),
        };
        let waiting = query::probe_delivery(
            &db,
            id,
            (None, None),
            query::Probe::Read,
            true,
            |requested| {
                assert_eq!(requested, path);
                write_source_blob(dir.path(), id);
                Some(crate::commands::remote_sync::DriveFetch::Fetching)
            },
            |_| panic!("preparation before delivery"),
        )
        .unwrap();
        assert_eq!(waiting.status, "cloud_drive");
        assert!(!waiting.available);
        run_with_cache(app.handle(), id, &converter, true).unwrap();
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(book_prep_state(&db, id).0, "pending");
        assert!(query_book(&db, id).unwrap().source_sha256.is_none());
        crate::commands::books::source_hash_backfill::apply_authority(&db, id, b"source-drive");
        let result = query::probe_delivery(
            &db,
            id,
            (None, None),
            query::Probe::Read,
            true,
            |_| panic!(),
            |render| {
                assert_eq!(render, "epub");
                assert_eq!(
                    query_book(&db, id).unwrap().source_sha256,
                    Some(source_sha256(&path).unwrap())
                );
                run_with_cache(app.handle(), id, &converter, true).unwrap();
            },
        )
        .unwrap();
        assert_eq!(result.status, "converting");
        jobs.wait_idle();
        let mut book = query_book(&db, id).unwrap();
        assert_eq!(book.preparation_state, "ready");
        let artifact = edition_path(&db.local_data_dir().unwrap(), &book).unwrap();
        query::resolve_paths_with_cache(&mut book, &db, None, true).unwrap();
        assert!(book.available);
        assert_eq!(Path::new(&book.file_path), artifact);
        assert_eq!(fs::read(artifact).unwrap(), b"new edition");
    }

    fn write_source_blob(dir: &Path, id: &str) {
        let path = dir.join("books").join(format!("{id}.azw3"));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, format!("source-{id}")).unwrap();
    }

    /// A conversion book whose source is on disk under its real hash.
    fn insert_book_with_source(dir: &Path, db: &Db, id: &str, state: &str) {
        write_source_blob(dir, id);
        let hash = source_sha256(&dir.join("books").join(format!("{id}.azw3"))).unwrap();
        insert_conversion_book(db, id, state, &hash);
    }

    /// Where this build puts the converted EPUB of a book.
    fn artifact_path(db: &Db, id: &str) -> PathBuf {
        let local = db.local_data_dir().unwrap();
        if crate::sync::SYNC_REPAIR_ENABLED {
            edition_path(&local, &query_book(db, id).unwrap()).unwrap()
        } else {
            converted_document_path(&local, id)
        }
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

    #[derive(Clone)]
    struct TrackingConverter {
        active: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        peak: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        order: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        delay: Duration,
    }

    impl Converter for TrackingConverter {
        fn convert(&self, source: &Path, dest: &Path, _source_format: &str) -> AppResult<()> {
            use std::sync::atomic::Ordering;
            assert!(
                crate::background_jobs::on_worker_thread(),
                "conversion must run on a BackgroundJobs worker"
            );
            let running = self.active.fetch_add(1, Ordering::SeqCst) + 1;
            self.peak.fetch_max(running, Ordering::SeqCst);
            let id = source.file_stem().unwrap().to_string_lossy().into_owned();
            self.order.lock().unwrap().push(id);
            if !self.delay.is_zero() {
                std::thread::sleep(self.delay);
            }
            fs::write(dest, b"PK\x03\x04epub")?;
            self.active.fetch_sub(1, Ordering::SeqCst);
            Ok(())
        }
    }

    #[derive(Clone)]
    struct FailingConverter {
        message: String,
    }

    impl Converter for FailingConverter {
        fn convert(&self, _source: &Path, _dest: &Path, _source_format: &str) -> AppResult<()> {
            Err(AppError::Other(self.message.clone()))
        }
    }

    #[test]
    fn queued_conversions_respect_background_jobs_concurrency_limit() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 2);
        let ids: Vec<String> = (0..6).map(|i| format!("c{i}")).collect();
        for id in &ids {
            insert_book_with_source(dir.path(), &db, id, "pending");
        }

        let converter = TrackingConverter {
            active: std::sync::Arc::new(AtomicUsize::new(0)),
            peak: std::sync::Arc::new(AtomicUsize::new(0)),
            order: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            delay: Duration::from_millis(15),
        };
        schedule_pending_book_conversions_with(app.handle().clone(), false, converter.clone());
        jobs.wait_idle();

        assert_eq!(converter.peak.load(Ordering::SeqCst), 2);
        let recorded = events.lock().unwrap().clone();
        for id in &ids {
            assert_eq!(book_prep_state(&db, id), ("ready".to_string(), None));
            assert!(usable_artifact(&artifact_path(&db, id)));
            let states: Vec<&str> = recorded
                .iter()
                .filter(|(b, _)| b == id)
                .map(|(_, s)| s.as_str())
                .collect();
            assert_eq!(states, ["preparing", "ready"], "events for {id}");
        }
    }

    #[test]
    fn waiting_conversion_promotes_queued_batch_job_ahead_of_queue() {
        use std::sync::{atomic::AtomicUsize, mpsc, Arc, Condvar, Mutex};
        let (dir, db) = setup();
        let (app, jobs, _events) = mock_conversion_app(&db, 1);
        for id in ["c1", "c2", "c3"] {
            insert_book_with_source(dir.path(), &db, id, "pending");
        }

        // Hold the sole worker with an Index job to prove Conversion shares the queue.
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

        let converter = TrackingConverter {
            active: Arc::new(AtomicUsize::new(0)),
            peak: Arc::new(AtomicUsize::new(0)),
            order: Arc::new(Mutex::new(Vec::new())),
            delay: Duration::ZERO,
        };
        schedule_pending_book_conversions_with(app.handle().clone(), false, converter.clone());
        assert_eq!(jobs.queued(), 3);

        // Reader requesting c3 promotes its queued batch job without duplicating it.
        let err = get_converted_book_path(
            "c3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "CONVERSION_PENDING");
        assert_eq!(jobs.queued(), 3);

        // Repeated poll for c3 while still queued is deduplicated.
        let err = get_converted_book_path(
            "c3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(err.to_string(), "CONVERSION_PENDING");
        assert_eq!(jobs.queued(), 3);

        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        jobs.wait_idle();

        let order = converter.order.lock().unwrap().clone();
        assert_eq!(order, ["c3", "c1", "c2"]);
        let path = get_converted_book_path(
            "c3".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap();
        assert!(Path::new(&path).is_file());
    }

    #[test]
    fn resume_interrupted_conversions_recovers_preparing_and_pending_via_queue() {
        use std::sync::{atomic::AtomicUsize, Arc, Mutex};
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 2);

        // 1. Interrupted mid-flight with an orphaned temp sidecar.
        insert_book_with_source(dir.path(), &db, "interrupted", "preparing");
        let interrupted_dest = artifact_path(&db, "interrupted");
        let orphaned_tmp = converted_temporary_path(&interrupted_dest).unwrap();
        fs::create_dir_all(orphaned_tmp.parent().unwrap()).unwrap();
        fs::write(&orphaned_tmp, b"partial").unwrap();

        // 2. Queued before exit (left in pending).
        insert_book_with_source(dir.path(), &db, "queued", "pending");

        // 3. Interrupted after writing final artifact, before DB flip to ready.
        insert_book_with_source(dir.path(), &db, "written", "preparing");
        let written_dest = artifact_path(&db, "written");
        fs::create_dir_all(written_dest.parent().unwrap()).unwrap();
        fs::write(&written_dest, b"PK\x03\x04existing-epub").unwrap();

        let converter = TrackingConverter {
            active: Arc::new(AtomicUsize::new(0)),
            peak: Arc::new(AtomicUsize::new(0)),
            order: Arc::new(Mutex::new(Vec::new())),
            delay: Duration::ZERO,
        };
        schedule_pending_book_conversions_with(app.handle().clone(), true, converter.clone());
        jobs.wait_idle();

        for id in ["interrupted", "queued", "written"] {
            assert_eq!(book_prep_state(&db, id), ("ready".to_string(), None));
            assert!(usable_artifact(&artifact_path(&db, id)));
        }
        assert!(!orphaned_tmp.exists(), "orphaned tmp sidecar swept");
        assert_eq!(
            fs::read(&written_dest).unwrap(),
            b"PK\x03\x04existing-epub",
            "existing artifact reused without re-converting"
        );
        let mut converted = converter.order.lock().unwrap().clone();
        converted.sort();
        assert_eq!(converted, ["interrupted", "queued"]);

        let recorded = events.lock().unwrap().clone();
        for id in ["interrupted", "queued", "written"] {
            let states: Vec<&str> = recorded
                .iter()
                .filter(|(b, _)| b == id)
                .map(|(_, s)| s.as_str())
                .collect();
            assert_eq!(states, ["preparing", "ready"], "events for {id}");
        }
    }

    #[test]
    fn conversion_failure_and_retry_paths_emit_events_and_recover() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 2);

        insert_book_with_source(dir.path(), &db, "fail-tool", "pending");
        insert_conversion_book(&db, "missing-src", "pending", "h2");

        queue_book_conversion_with(
            app.handle().clone(),
            "fail-tool".to_string(),
            Priority::Batch,
            FailingConverter {
                message: "CONVERSION_TOOL_FAILED:boom".to_string(),
            },
        );
        queue_book_conversion_with(
            app.handle().clone(),
            "missing-src".to_string(),
            Priority::Batch,
            FakeConverter {
                bytes: b"PK\x03\x04epub".to_vec(),
            },
        );
        jobs.wait_idle();

        assert_eq!(
            book_prep_state(&db, "fail-tool"),
            (
                "failed".to_string(),
                Some("CONVERSION_TOOL_FAILED:boom".to_string())
            )
        );
        assert_eq!(
            book_prep_state(&db, "missing-src"),
            ("failed".to_string(), Some("SOURCE_UNAVAILABLE".to_string()))
        );
        let err = get_converted_book_path(
            "fail-tool".to_string(),
            app.state::<Db>(),
            app.state::<LocalDir>(),
            app.handle().clone(),
        )
        .unwrap_err();
        assert_eq!(
            err.to_string(),
            "CONVERSION_FAILED:CONVERSION_TOOL_FAILED:boom"
        );

        // Retry failed conversion via queue; must emit pending → preparing → ready.
        assert!(convert_again_with(
            &db,
            app.handle(),
            "fail-tool",
            FakeConverter {
                bytes: b"PK\x03\x04recovered".to_vec(),
            },
        )
        .unwrap());
        jobs.wait_idle();

        assert_eq!(
            book_prep_state(&db, "fail-tool"),
            ("ready".to_string(), None)
        );
        assert!(usable_artifact(&artifact_path(&db, "fail-tool")));
        assert!(!convert_again_with(
            &db,
            app.handle(),
            "fail-tool",
            FakeConverter {
                bytes: b"unused".to_vec(),
            },
        )
        .unwrap());

        let recorded = events.lock().unwrap().clone();
        let fail_tool_states: Vec<&str> = recorded
            .iter()
            .filter(|(b, _)| b == "fail-tool")
            .map(|(_, s)| s.as_str())
            .collect();
        assert_eq!(
            fail_tool_states,
            ["preparing", "failed", "pending", "preparing", "ready"]
        );
        let missing_states: Vec<&str> = recorded
            .iter()
            .filter(|(b, _)| b == "missing-src")
            .map(|(_, s)| s.as_str())
            .collect();
        assert_eq!(missing_states, ["preparing", "failed"]);
    }

    #[test]
    fn deleted_conversion_book_while_queued_is_silently_skipped() {
        use std::sync::{atomic::AtomicUsize, mpsc, Arc, Condvar, Mutex};
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 1);
        insert_conversion_book(&db, "gone", "pending", "h1");
        write_source_blob(dir.path(), "gone");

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

        let converter = TrackingConverter {
            active: Arc::new(AtomicUsize::new(0)),
            peak: Arc::new(AtomicUsize::new(0)),
            order: Arc::new(Mutex::new(Vec::new())),
            delay: Duration::ZERO,
        };
        queue_book_conversion_with(
            app.handle().clone(),
            "gone".to_string(),
            Priority::Batch,
            converter.clone(),
        );
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM books WHERE id = 'gone'", [])
            .unwrap();

        *gate.0.lock().unwrap() = true;
        gate.1.notify_all();
        jobs.wait_idle();

        assert!(converter.order.lock().unwrap().is_empty());
        assert!(events.lock().unwrap().is_empty());
        assert!(!converted_artifact_exists(
            &db.local_data_dir().unwrap(),
            "gone"
        ));
    }

    #[test]
    fn repair_off_keeps_legacy_cache_and_wire_versions() {
        use crate::sync::{events::EVENT_SCHEMA_VERSION, snapshot::SNAPSHOT_SCHEMA_VERSION};
        let versions = if crate::sync::SYNC_REPAIR_ENABLED {
            (19, 15)
        } else {
            (18, 14)
        };
        assert_eq!((EVENT_SCHEMA_VERSION, SNAPSHOT_SCHEMA_VERSION), versions);
        let (_dir, db) = setup();
        let (app, jobs, _) = mock_conversion_app(&db, 1);
        insert_conversion_book(&db, "old", "pending", "legacy");
        let local = db.local_data_dir().unwrap();
        let legacy = converted_document_path(&local, "old");
        fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        fs::write(&legacy, b"old edition").unwrap();
        run_with_cache(app.handle(), "old", &FakeConverter { bytes: vec![] }, false).unwrap();
        jobs.wait_idle();
        let mut book = query_book(&db, "old").unwrap();
        query::resolve_paths_with_cache(&mut book, &db, None, false).unwrap();
        assert_eq!(Path::new(&book.file_path), legacy);
        assert_eq!(fs::read(&legacy).unwrap(), b"old edition");
        assert!(!edition_dir(&local, "old").exists());
    }

    #[test]
    fn replacement_rejects_both_old_caches_and_recovers_only_its_own_final_epub() {
        use crate::ai::grounding::source::{readable_with_cache, BookSource};
        let (dir, db) = setup();
        let (app, jobs, _) = mock_conversion_app(&db, 1);
        let local = db.local_data_dir().unwrap();
        let id = "revision";
        insert_conversion_book(&db, id, "ready", &"ab".repeat(32));
        let mut book = query_book(&db, id).unwrap();
        let old = edition_path(&local, &book).unwrap();
        let legacy = converted_document_path(&local, id);
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::write(&old, b"previous").unwrap();
        fs::write(&legacy, b"unkeyed").unwrap();
        write_source_blob(dir.path(), id);
        let hash = source_sha256(&dir.path().join(&book.file_path)).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET source_sha256=?1", [&hash])
            .unwrap();
        assert!(!repend_missing_artifact(&db, id, Some(&book)).unwrap());
        book = query_book(&db, id).unwrap();
        let new = edition_path(&local, &book).unwrap();
        assert_ne!(old, new);
        assert!(matches!(
            readable_with_cache(&db, id, true).unwrap(),
            BookSource::Unsupported { .. }
        ));
        query::resolve_paths_with_cache(&mut book, &db, None, true).unwrap();
        assert_eq!(book.preparation_state, "pending");
        assert_eq!(book_prep_state(&db, id).0, "pending");
        let tmp = converted_temporary_path(&new).unwrap();
        fs::write(&tmp, b"interrupted").unwrap();
        run_with_cache(
            app.handle(),
            id,
            &FakeConverter {
                bytes: b"new edition".to_vec(),
            },
            true,
        )
        .unwrap();
        jobs.wait_idle();
        assert!(!tmp.exists());
        assert!(!legacy.exists());
        assert_eq!(fs::read(&new).unwrap(), b"new edition");
        // Crash after rename but before the ready transition. No source I/O
        // or conversion should be necessary to recover the matching final file.
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET preparation_state='preparing'", [])
            .unwrap();
        assert_eq!(pending_conversion_book_ids(&db, true).unwrap(), [id]);
        fs::remove_file(dir.path().join("books/revision.azw3")).unwrap();
        run_with_cache(
            app.handle(),
            id,
            &FakeConverter {
                bytes: b"unwanted".to_vec(),
            },
            true,
        )
        .unwrap();
        jobs.wait_idle();
        let mut book = query_book(&db, id).unwrap();
        query::resolve_paths_with_cache(&mut book, &db, None, true).unwrap();
        assert_eq!(Path::new(&book.file_path), new);
        let BookSource::Ready(resolved) = readable_with_cache(&db, id, true).unwrap() else {
            panic!("missing converted source")
        };
        assert_eq!(resolved.path, new);
        assert_eq!(resolved.sha256, Some(source_sha256(&new).unwrap()));
        assert_eq!(fs::read(new).unwrap(), b"new edition");
    }

    #[test]
    fn late_conversion_cannot_publish_or_replace_another_editions_output() {
        struct Replace(Db);
        impl Converter for Replace {
            fn convert(&self, _: &Path, tmp: &Path, _: &str) -> AppResult<()> {
                fs::write(tmp, b"late")?;
                // Only format changes. All the old CAS predicates still match.
                self.0
                    .conn
                    .lock()
                    .unwrap()
                    .execute("UPDATE books SET format='azw3'", [])?;
                let book = query_book(&self.0, "late")?;
                let current = edition_path(&self.0.local_data_dir()?, &book).unwrap();
                fs::write(&current, b"replacement")?;
                fs::write(converted_temporary_path(&current)?, b"running")?;
                Ok(())
            }
        }
        // Without the source guard only the format check in the final update
        // stops the late result; with it, the book also goes back to pending.
        for (guarded, state) in [(false, "preparing"), (true, "pending")] {
            let (dir, db) = setup();
            let (app, jobs, _) = mock_conversion_app(&db, 1);
            insert_book_with_source(dir.path(), &db, "late", "pending");
            let local = db.local_data_dir().unwrap();
            let old = edition_path(&local, &query_book(&db, "late").unwrap()).unwrap();
            {
                let conn = db.conn.lock().unwrap();
                if guarded {
                    crate::ai::grounding::index::guard_source_changes(&conn).unwrap();
                } else {
                    conn.execute_batch("DROP TRIGGER IF EXISTS temp.invalidate_book_index")
                        .unwrap();
                }
            }
            run_with_cache(app.handle(), "late", &Replace(db.clone()), true).unwrap();
            jobs.wait_idle();
            assert!(!old.exists());
            let book = query_book(&db, "late").unwrap();
            assert_eq!(book.preparation_state, state);
            let current = edition_path(&local, &book).unwrap();
            assert_eq!(fs::read(&current).unwrap(), b"replacement");
            assert_eq!(
                fs::read(converted_temporary_path(&current).unwrap()).unwrap(),
                b"running"
            );
        }
    }

    #[test]
    fn conversion_refuses_unproven_or_wrong_source_bytes() {
        let (dir, db) = setup();
        let (app, jobs, _) = mock_conversion_app(&db, 1);
        write_source_blob(dir.path(), "wrong");
        insert_conversion_book(&db, "wrong", "pending", &"aa".repeat(32));
        let local = db.local_data_dir().unwrap();
        let mut book = query_book(&db, "wrong").unwrap();
        let dest = edition_path(&local, &book).unwrap();
        book.file_path = "books/new.azw3".into();
        assert_eq!(edition_path(&local, &book), None);
        book.source_file_path = Some(book.file_path.clone());
        assert_ne!(edition_path(&local, &book).unwrap(), dest);
        book.source_sha256 = None;
        assert_eq!(edition_path(&local, &book), None);
        run_with_cache(
            app.handle(),
            "wrong",
            &FakeConverter { bytes: vec![1] },
            true,
        )
        .unwrap();
        jobs.wait_idle();
        assert_eq!(book_prep_state(&db, "wrong").0, "failed");
        assert!(!dest.exists());
    }

    #[test]
    fn direct_open_and_both_probes_reject_raw_conversion_input() {
        let (dir, db) = setup();
        let id = "raw";
        write_source_blob(dir.path(), id);
        let source_hash = source_sha256(&dir.path().join("books/raw.azw3")).unwrap();
        insert_conversion_book(&db, id, "pending", &source_hash);
        for state in ["pending", "preparing", "failed", "ready"] {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET preparation_state=?1", [state])
                .unwrap();
            let mut book = query_book(&db, id).unwrap();
            query::resolve_paths_with_cache(&mut book, &db, None, true).unwrap();
            assert!(!book.available);
            for probe in [query::Probe::Stat, query::Probe::Read] {
                let result = query::probe_with_cache(&db, id, None, probe, None, true).unwrap();
                assert!(!result.available);
                assert_eq!(
                    result.status,
                    if state == "failed" {
                        "conversion_failed"
                    } else {
                        "converting"
                    }
                );
            }
        }
    }

    #[test]
    fn returning_to_same_edition_queues_a_rerun_until_the_old_worker_is_done() {
        use std::sync::{Arc, Barrier};
        struct Paused(Arc<Barrier>);
        impl Converter for Paused {
            fn convert(&self, _: &Path, tmp: &Path, _: &str) -> AppResult<()> {
                self.0.wait();
                self.0.wait();
                fs::write(tmp, b"old job")?;
                Ok(())
            }
        }
        let (dir, db) = setup();
        let (app, jobs, _) = mock_conversion_app(&db, 2);
        write_source_blob(dir.path(), "aba");
        let hash = source_sha256(&dir.path().join("books/aba.azw3")).unwrap();
        insert_conversion_book(&db, "aba", "pending", &hash);
        let gate = Arc::new(Barrier::new(2));
        let worker = app.handle().clone();
        let paused = Paused(gate.clone());
        let first = std::thread::spawn(move || run_with_cache(&worker, "aba", &paused, true));
        gate.wait();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE books SET file_path='books/b.azw3', preparation_state='pending';
             UPDATE books SET file_path='books/aba.azw3';",
            )
            .unwrap();
        let worker = app.handle().clone();
        let (send, recv) = std::sync::mpsc::channel();
        let second = std::thread::spawn(move || {
            run_with_cache(
                &worker,
                "aba",
                &FakeConverter {
                    bytes: b"new job".to_vec(),
                },
                true,
            )
            .unwrap();
            send.send(()).unwrap();
        });
        let blocked = recv.recv_timeout(Duration::from_millis(100)).is_err();
        gate.wait();
        first.join().unwrap().unwrap();
        second.join().unwrap();
        jobs.wait_idle();
        assert!(blocked);
        let book = query_book(&db, "aba").unwrap();
        assert_eq!(book.preparation_state, "ready");
        let path = reader_artifact(dir.path(), &book, true).unwrap();
        assert_eq!(fs::read(path).unwrap(), b"new job");
    }

    #[test]
    fn replaced_epub_remains_range_readable_until_startup() {
        use std::io::{Seek, SeekFrom};
        let (dir, db) = setup();
        let id = "range";
        insert_conversion_book(&db, id, "ready", &"ab".repeat(32));
        let old = edition_path(dir.path(), &query_book(&db, id).unwrap()).unwrap();
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        let mut file = fs::File::create(&old).unwrap();
        file.seek(SeekFrom::Start(8 * 1024 * 1024)).unwrap();
        file.write_all(b"last chapter").unwrap();
        drop(file);
        let partial = converted_temporary_path(&old).unwrap();
        fs::write(&partial, b"still running").unwrap();
        let mut open_reader = fs::File::open(&old).unwrap();
        let staged = dir.path().join("replacement.mobi");
        fs::write(&staged, b"replacement source").unwrap();
        let updated = import::do_replace_existing_book(
            id,
            &staged,
            format::ImportFormat::Mobi,
            source_sha256(&staged).unwrap(),
            &db,
            &SyncWriter::new("dev-A".into()),
        )
        .unwrap();
        let current = edition_path(dir.path(), &updated).unwrap();
        assert_ne!(current, old);
        assert!(
            old.is_file(),
            "open reader must still be able to request ranges"
        );
        open_reader.seek(SeekFrom::Start(8 * 1024 * 1024)).unwrap();
        let mut chapter = String::new();
        open_reader.read_to_string(&mut chapter).unwrap();
        assert_eq!(chapter, "last chapter");
        drop(open_reader);
        fs::write(&current, b"replacement").unwrap();
        let mut reader = fs::File::open(&old).unwrap();
        reader.seek(SeekFrom::Start(8 * 1024 * 1024)).unwrap();
        let mut tail = String::new();
        reader.read_to_string(&mut tail).unwrap();
        assert_eq!(tail, "last chapter");
        assert!(partial.is_file());
        drop(reader);
        let unrelated = current.with_file_name("unrelated.epub");
        fs::write(&unrelated, b"keep").unwrap();
        sweep_retired_editions(&db).unwrap();
        assert!(unrelated.is_file());
        assert!(!old.exists());
        assert!(!partial.exists());
        assert_eq!(fs::read(current).unwrap(), b"replacement");
    }

    #[test]
    fn cache_directory_failure_is_retryable_without_restart() {
        let (dir, db) = setup();
        let (app, jobs, events) = mock_conversion_app(&db, 1);
        let id = "blocked";
        write_source_blob(dir.path(), id);
        let hash = source_sha256(&dir.path().join("books/blocked.azw3")).unwrap();
        insert_conversion_book(&db, id, "pending", &hash);
        let cache = edition_dir(dir.path(), id);
        fs::create_dir_all(cache.parent().unwrap()).unwrap();
        fs::write(&cache, b"file in the way").unwrap();
        let run =
            || run_with_cache(app.handle(), id, &FakeConverter { bytes: vec![1] }, true).unwrap();
        run();
        let (state, error) = book_prep_state(&db, id);
        assert_eq!(state, "failed");
        assert!(error.is_some());
        assert_eq!(events.lock().unwrap().last().unwrap().1, "failed");
        fs::remove_file(cache).unwrap();
        assert!(transition_conversion_state(&db, id, "failed", "pending", None).unwrap());
        run();
        jobs.wait_idle();
        assert_eq!(book_prep_state(&db, id), ("ready".into(), None));
    }

    #[test]
    fn lost_cache_hit_leaves_the_open_epub_and_sidecar_alone() {
        use tauri::Listener;
        let (dir, db) = setup();
        let (app, jobs, _) = mock_conversion_app(&db, 1);
        let id = "cache-hit";
        write_source_blob(dir.path(), id);
        let hash = source_sha256(&dir.path().join("books/cache-hit.azw3")).unwrap();
        insert_conversion_book(&db, id, "pending", &hash);
        let dest = edition_path(dir.path(), &query_book(&db, id).unwrap()).unwrap();
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::write(&dest, b"open edition").unwrap();
        let tmp = converted_temporary_path(&dest).unwrap();
        fs::write(&tmp, b"untouched").unwrap();
        crate::ai::grounding::index::guard_source_changes(&db.conn.lock().unwrap()).unwrap();
        let replay = db.clone();
        app.once("book-preparation-changed", move |_| {
            let mut conn = replay.conn.lock().unwrap();
            let tx = conn.transaction().unwrap();
            let event = crate::sync::events::Event {
                id: ulid::Ulid::new().to_string(),
                ts: crate::time::now_ms() + 1,
                device: "dev-B".into(),
                v: crate::sync::events::EVENT_SCHEMA_VERSION,
                body: EventBody::BookMetadataSet {
                    book: id.into(),
                    field: "file_path".into(),
                    value: serde_json::json!("books/b.mobi"),
                },
                extra: serde_json::Map::new(),
            };
            merge::apply_event(&tx, &event).unwrap();
            tx.commit().unwrap();
        });
        run_with_cache(
            app.handle(),
            id,
            &FakeConverter {
                bytes: b"stale".to_vec(),
            },
            true,
        )
        .unwrap();
        jobs.wait_idle();
        assert_eq!(fs::read(dest).unwrap(), b"open edition");
        assert_eq!(fs::read(tmp).unwrap(), b"untouched");
        assert_eq!(book_prep_state(&db, id), ("pending".into(), None));
        run_with_cache(app.handle(), id, &FakeConverter { bytes: vec![1] }, true).unwrap();
        // Repair replay drops the old hash with the old path, so the book waits
        // for the new source instead of failing to read it.
        let state = if crate::sync::SYNC_REPAIR_ENABLED {
            "pending"
        } else {
            "failed"
        };
        assert_eq!(book_prep_state(&db, id).0, state);
        assert!(
            !query::probe_with_cache(&db, id, None, query::Probe::Stat, None, true)
                .unwrap()
                .available
        );
    }

    #[test]
    fn mismatched_conversion_source_is_missing_without_scheduling() {
        let (dir, db) = setup();
        let id = "wrong-edition";
        write_source_blob(dir.path(), id);
        insert_conversion_book(&db, id, "pending", &"ab".repeat(32));
        for probe in [query::Probe::Stat, query::Probe::Read] {
            let result = query::probe_delivery(
                &db,
                id,
                (None, None),
                probe,
                true,
                |_| panic!("local bytes should not trigger a fetch"),
                |_| panic!("wrong edition must not enter conversion"),
            )
            .unwrap();
            assert_eq!(result.status, "missing");
            assert!(!result.available);
        }
        assert_eq!(book_prep_state(&db, id).0, "pending");
    }

    #[test]
    fn watched_delivery_retries_only_missing_conversion_after_startup() {
        use crate::commands::remote_sync::{drive_db, watched_delivery};
        use crate::sync::{log::EventLog, replay::ReplayEngine};
        let root = TempDir::new().unwrap();
        let db = drive_db(root.path());
        let (app, jobs, _) = mock_conversion_app(&db, 1);
        app.manage(query::RepairMode);
        app.manage(Box::new(FakeConverter {
            bytes: b"EPUB".to_vec(),
        }) as Box<dyn Converter>);
        let id = "known";
        insert_conversion_book(
            &db,
            id,
            "pending",
            &format!("{:x}", Sha256::digest(b"source")),
        );
        let data = db.data_dir().unwrap();
        let peer = EventLog::open(&data.join("logs/peer-a.jsonl"), "peer-a", false).unwrap();
        let own = EventLog::open(&data.join("logs/dev-local.jsonl"), "dev-local", false).unwrap();
        peer.append(EventBody::BookMetadataSet {
            book: id.into(), field: "file_path".into(), value: "books/replaced.mobi".into(),
        }, crate::time::now_ms() + 1).unwrap();
        ReplayEngine::new(data.clone(), "dev-local".into(), std::sync::Arc::new(own))
            .with_repair().tick(&db).unwrap();
        crate::commands::books::source_hash_backfill::apply_authority(&db, id, b"source");
        resume_interrupted_book_conversions(app.handle().clone());
        jobs.wait_idle();
        assert_eq!(
            book_prep_state(&db, id).1.as_deref(),
            Some("SOURCE_UNAVAILABLE")
        );
        let deliver = |bytes: &'static [u8]| {
            watched_delivery(app.handle(), id, "books/replaced.mobi", move |path| {
                fs::write(path, bytes).unwrap()
            })
        };
        deliver(b"wrong");
        jobs.wait_idle();
        assert_eq!(
            book_prep_state(&db, id).1.as_deref(),
            Some("SOURCE_UNAVAILABLE")
        );
        assert_eq!(deliver(b"source"), ["downloading", "ready"]);
        jobs.wait_idle();
        assert_eq!(book_prep_state(&db, id).0, "ready");
        let path =
            get_converted_book_path(id.into(), app.state(), app.state(), app.handle().clone())
                .unwrap();
        assert_eq!(fs::read(path).unwrap(), b"EPUB");
        db.conn.lock().unwrap().execute("UPDATE books SET preparation_state='failed',preparation_error='CONVERSION_EMPTY_OUTPUT'", []).unwrap();
        assert_eq!(deliver(b"source"), ["downloading", "failed"]);
        jobs.wait_idle();
        assert_eq!(
            book_prep_state(&db, id).1.as_deref(),
            Some("CONVERSION_EMPTY_OUTPUT")
        );
    }

    #[test]
    fn concurrent_delivery_probes_follow_the_same_retry() {
        let (dir, db) = setup();
        let id = "race";
        write_source_blob(dir.path(), id);
        let hash = source_sha256(&dir.path().join("books/race.azw3")).unwrap();
        insert_conversion_book(&db, id, "failed", &hash);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET preparation_error='SOURCE_UNAVAILABLE'",
                [],
            )
            .unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        std::thread::scope(|scope| {
            let probe = || {
                query::RETRY_BARRIER.set(Some(barrier.clone()));
                query::probe_with_cache(&db, id, None, query::Probe::Read, None, true).unwrap()
            };
            let other = scope.spawn(probe);
            let result = probe();
            assert_eq!(other.join().unwrap().status, "converting");
            assert_eq!(result.status, "converting");
        });
    }

    #[test]
    fn watched_delivery_waits_for_conversion_queue_success_and_failure() {
        use crate::commands::remote_sync::{drive_db, watched_delivery};
        for output in [b"EPUB".as_slice(), b""] {
            let root = TempDir::new().unwrap();
            let db = drive_db(root.path());
            let (app, jobs, _) = mock_conversion_app(&db, 1);
            app.manage(query::RepairMode);
            app.manage(Box::new(FakeConverter {
                bytes: output.to_vec(),
            }) as Box<dyn Converter>);
            let id = "delayed-conversion";
            let source = b"source";
            insert_conversion_book(&db, id, "pending", &format!("{:x}", Sha256::digest(source)));
            let gate =
                std::sync::Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new()));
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
            let phases = watched_delivery(
                app.handle(),
                id,
                "books/delayed-conversion.azw3",
                move |path| fs::write(path, source).unwrap(),
            );
            release.join().unwrap();
            jobs.wait_idle();
            assert_eq!(
                phases,
                if output.is_empty() {
                    vec!["downloading", "failed"]
                } else {
                    vec!["downloading", "ready"]
                }
            );
            assert_eq!(
                book_prep_state(&db, id).0,
                if output.is_empty() { "failed" } else { "ready" }
            );
        }
    }
}
