//! Library backup: a one-way copy of every book's files and cover, imported
//! fonts, and a snapshot of the reading data (highlights, notes, vocabulary,
//! progress, chats, settings) into a folder the user picked (an external disk,
//! a NAS, a Dropbox folder). Readers without iCloud — every Windows reader —
//! have no other copy of their reading data.
//!
//! **Copy only, never delete.** A file already in the backup with the same
//! size is skipped. OCR PDFs are verified on copy and restore. A book deleted
//! from the library keeps its copy there. The one exception is the data
//! snapshots: one per day in `data/`, the newest [`SNAPSHOTS_KEPT`] kept.
//! API keys are never in a snapshot: they live in `secrets.db`, which is not
//! part of `lantern.db`.
//!
//! The backup mirrors the library's own relative layout (`books/`, `sources/`,
//! `covers/`, `imported-fonts/`) and keeps `lantern-library.json` beside it,
//! mapping each book id to its title and author so the files can be found
//! again by a person.
//!
//! 从备份恢复 reads a snapshot back: it copies the snapshot's missing book
//! files into the library and stages the snapshot for `crate::restore`, which
//! swaps it in on the next launch.
//!
//! All settings here are device-local (none is on the sync whitelist): the
//! folder is a path on this machine. An absent row reads as the default — no
//! folder, automatic backup off, never backed up.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tauri_plugin_dialog::DialogExt;

use crate::commands::ocr::assets;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::validation::resolve_blob_path;

const DIR_KEY: &str = "library_backup_dir";
const AUTO_KEY: &str = "library_backup_auto";
const LAST_AT_KEY: &str = "library_backup_last_at";
const LAST_BOOKS_KEY: &str = "library_backup_last_books";
const LAST_UNAVAILABLE_KEY: &str = "library_backup_last_unavailable";
const RESTORE_ID_KEY: &str = "library_backup_restore_id";

const MANIFEST_NAME: &str = "lantern-library.json";
const DATA_DIR: &str = "data";
const SNAPSHOT_PREFIX: &str = "lantern-data-";
const SNAPSHOT_SUFFIX: &str = ".db";
/// A week of daily snapshots: enough to step back past a bad day without the
/// folder growing by a database copy every launch.
const SNAPSHOTS_KEPT: usize = 7;
/// Automatic backup also runs once a day while the app stays open, so the
/// reading data in the backup is never more than a day old.
const DAILY_MS: i64 = 24 * 60 * 60 * 1000;
const CHANGED_EVENT: &str = "library-backup-changed";

const NOT_CONFIGURED: &str = "LIBRARY_BACKUP_NOT_CONFIGURED";
const FOLDER_OFFLINE: &str = "LIBRARY_BACKUP_FOLDER_OFFLINE";
const INSIDE_LIBRARY: &str = "LIBRARY_BACKUP_INSIDE_LIBRARY";
const WRITE_FAILED: &str = "LIBRARY_BACKUP_WRITE_FAILED";
const RECOVERY_POINT_KEPT: &str = "LIBRARY_BACKUP_RECOVERY_POINT_KEPT";
const RESTORE_SYNC_ON: &str = "LIBRARY_RESTORE_SYNC_ON";
const RESTORE_NO_DATA: &str = "LIBRARY_RESTORE_NO_DATA";
const RESTORE_TOO_NEW: &str = "LIBRARY_RESTORE_TOO_NEW";
const RESTORE_DAMAGED: &str = "LIBRARY_RESTORE_DAMAGED";

/// Deciding to go idle and checking for a trailing request must be atomic.
/// Never hold this lock across a settings read, filesystem access or event.
#[derive(Default)]
struct Passes(Mutex<Pass>);

#[derive(Default, PartialEq)]
enum Pass {
    #[default]
    Idle,
    Running,
    Rerun,
}

impl Passes {
    /// Only the caller that takes an idle worker should spawn one.
    fn request(&self) -> bool {
        let mut pass = self.0.lock().expect("backup pass mutex");
        let start = *pass == Pass::Idle;
        *pass = if start { Pass::Running } else { Pass::Rerun };
        start
    }

    fn finish(&self) -> bool {
        let mut pass = self.0.lock().expect("backup pass mutex");
        let again = *pass == Pass::Rerun;
        *pass = if again { Pass::Running } else { Pass::Idle };
        again
    }

    fn running(&self) -> bool {
        *self.0.lock().expect("backup pass mutex") != Pass::Idle
    }

    fn clear_rerun(&self) {
        let mut pass = self.0.lock().expect("backup pass mutex");
        if *pass == Pass::Rerun {
            *pass = Pass::Running;
        }
    }
}

#[derive(Default)]
struct Inner {
    scheduling: Passes,
    backup: Passes,
    cancel: AtomicBool,
    /// An automatic backup was skipped because the folder was offline; the
    /// watcher fills it in once the folder comes back.
    pending: AtomicBool,
    progress: Mutex<(u64, u64)>,
    last_error: Mutex<Option<String>>,
    /// The folder the reader picked for 从备份恢复. Kept here so the restore
    /// itself never takes a path from the webview.
    restore_dir: Mutex<Option<PathBuf>>,
    /// When the daily automatic backup last tried, so a failing folder is
    /// retried hourly rather than every minute.
    last_daily_attempt: Mutex<Option<std::time::Instant>>,
    /// Numbers the status snapshots in the order they were begun.
    revision: AtomicU64,
}

#[derive(Clone, Default)]
pub struct LibraryBackup(Arc<Inner>);

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LibraryBackupStatus {
    /// Rises with every snapshot. Command replies and events reach the page
    /// over separate paths, so the page keeps the highest one it has seen.
    pub revision: u64,
    pub dir: Option<String>,
    pub online: bool,
    pub auto: bool,
    pub running: bool,
    pub copied: u64,
    pub total: u64,
    pub last_at: Option<i64>,
    pub books_backed_up: u64,
    pub books_unavailable: u64,
    pub error: Option<String>,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct RunOutcome {
    pub copied: u64,
    pub books_backed_up: u64,
    pub books_unavailable: u64,
    pub ocr_unavailable: u64,
    pub cancelled: bool,
}

enum Source {
    File(PathBuf),
    OcrPdf {
        path: PathBuf,
        len: u64,
        sha256: String,
    },
    CoverBlob {
        book_id: String,
        len: u64,
    },
}

struct Item {
    relative: String,
    source: Source,
    /// The book's own file (not its cover): a missing one makes the book
    /// "unavailable" — typically an iCloud file not downloaded to this device.
    essential: bool,
}

struct BookPlan {
    id: String,
    title: String,
    author: String,
    items: Vec<Item>,
    missing_essential: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Manifest {
    books: BTreeMap<String, ManifestEntry>,
}

#[derive(Serialize, Deserialize)]
struct ManifestEntry {
    title: String,
    author: String,
    files: Vec<String>,
    in_library: bool,
}

fn read_setting(db: &Db, key: &str) -> Option<String> {
    crate::commands::settings::get_setting_value(db, key)
        .ok()
        .flatten()
        .filter(|value| !value.is_empty())
}

/// Local-only rows, stamped `(0, "")` like every non-whitelisted setting.
fn write_settings(db: &Db, values: &[(&str, String)]) -> AppResult<()> {
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.transaction()?;
    for (key, value) in values {
        tx.execute(
            "INSERT INTO settings (key, value, updated_at, updated_by_device)
             VALUES (?1, ?2, 0, '')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn configured_dir(db: &Db) -> Option<PathBuf> {
    read_setting(db, DIR_KEY).map(PathBuf::from)
}

fn auto_enabled(db: &Db) -> bool {
    read_setting(db, AUTO_KEY).as_deref() == Some("1")
}

fn read_count(db: &Db, key: &str) -> u64 {
    read_setting(db, key)
        .and_then(|value| value.parse().ok())
        .unwrap_or(0)
}

/// Refuse a folder inside the library or the app's own data: the backup
/// would then live on the very disk (or iCloud folder) it is meant to outlive.
fn check_not_inside_library(db: &Db, dest: &Path) -> AppResult<()> {
    let dest = fs::canonicalize(dest).unwrap_or_else(|_| dest.to_path_buf());
    for root in [db.data_dir()?, db.local_data_dir()?] {
        let root = fs::canonicalize(&root).unwrap_or(root);
        if dest.starts_with(&root) {
            return Err(AppError::Other(INSIDE_LIBRARY.to_string()));
        }
    }
    Ok(())
}

fn plan(conn: &Connection, data_dir: &Path) -> AppResult<Vec<BookPlan>> {
    type Row = (
        String,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        i64,
    );
    let rows: Vec<Row> = {
        let mut statement = conn.prepare(
            "SELECT id, title, author, file_path, source_file_path, cover_path,
                    COALESCE(LENGTH(cover_data), 0)
             FROM books ORDER BY created_at",
        )?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    row.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })?
            .collect::<Result<_, _>>()?;
        rows
    };

    let mut ocr_by_book = BTreeMap::new();
    for asset in assets::published_ocr_assets(conn)? {
        ocr_by_book
            .entry(asset.book_id)
            .or_insert_with(Vec::new)
            .push(Item {
                source: Source::OcrPdf {
                    path: data_dir.join(&asset.relative_path),
                    len: asset.byte_size as u64,
                    sha256: asset.content_sha256,
                },
                relative: asset.relative_path,
                essential: false,
            });
    }
    let mut books = Vec::with_capacity(rows.len());
    for (id, title, author, file_path, source_path, cover_path, cover_len) in rows {
        let mut items = Vec::new();
        let mut missing_essential = false;
        let mut add_file = |relative: String, essential: bool| -> AppResult<()> {
            let source = resolve_blob_path(data_dir, &relative)?;
            items.push(Item {
                relative,
                source: Source::File(source),
                essential,
            });
            Ok(())
        };
        // A path that fails validation is skipped rather than failing the
        // whole backup: one odd row must not stop every other book.
        if add_file(file_path.clone(), true).is_err() {
            missing_essential = true;
            log::warn!("library_backup: skipping invalid file path for {id}");
        }
        if let Some(source_path) = source_path.filter(|path| path != &file_path) {
            if add_file(source_path, true).is_err() {
                missing_essential = true;
                log::warn!("library_backup: skipping invalid source path for {id}");
            }
        }
        if let Some(cover) = cover_path.filter(|path| path != "none") {
            if cover_len > 0 {
                items.push(Item {
                    relative: cover,
                    source: Source::CoverBlob {
                        book_id: id.clone(),
                        len: cover_len as u64,
                    },
                    essential: false,
                });
            } else if add_file(cover, false).is_err() {
                log::warn!("library_backup: skipping invalid cover path for {id}");
            }
        }
        if let Some(pdfs) = ocr_by_book.remove(&id) {
            items.extend(pdfs);
        }
        books.push(BookPlan {
            id,
            title,
            author,
            items,
            missing_essential,
        });
    }
    Ok(books)
}

/// Imported fonts: not tied to a book, but a restored library whose reader
/// settings name a font should find the file too.
fn font_items(conn: &Connection, data_dir: &Path) -> AppResult<Vec<Item>> {
    let names: Vec<String> = {
        let mut statement =
            conn.prepare("SELECT file_name FROM custom_fonts ORDER BY created_at")?;
        let names = statement
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        names
    };
    let mut items = Vec::new();
    for name in names {
        let relative = format!("imported-fonts/{name}");
        match resolve_blob_path(data_dir, &relative) {
            Ok(source) => items.push(Item {
                relative,
                source: Source::File(source),
                essential: false,
            }),
            Err(_) => log::warn!("library_backup: skipping invalid font name {name}"),
        }
    }
    Ok(items)
}

fn source_len(source: &Source) -> io::Result<u64> {
    match source {
        Source::File(path) => {
            let metadata = fs::metadata(path)?;
            if metadata.is_file() {
                Ok(metadata.len())
            } else {
                Err(io::ErrorKind::NotFound.into())
            }
        }
        Source::CoverBlob { len, .. } | Source::OcrPdf { len, .. } => Ok(*len),
    }
}

fn already_backed_up(dest: &Path, len: u64) -> bool {
    fs::metadata(dest).is_ok_and(|metadata| metadata.is_file() && metadata.len() == len)
}

fn verified_ocr_file(path: &Path, len: u64, sha256: &str) -> bool {
    already_backed_up(path, len)
        && crate::commands::books::source_sha256(path)
            .is_ok_and(|actual| actual.eq_ignore_ascii_case(sha256))
}

/// Check the bytes in the temporary file before they can replace any copy.
fn copy_ocr_pdf(path: &Path, dest: &Path, len: u64, sha256: &str) -> io::Result<()> {
    use sha2::{Digest, Sha256};

    write_into(dest, |file| {
        copy_file_contents(path, file)?;
        file.rewind()?;
        let mut hash = Sha256::new();
        if io::copy(file, &mut hash)? != len
            || !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(sha256)
        {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(())
    })
}

/// Write through a temporary file in the destination folder and rename it into
/// place, so an unplugged disk or a cancelled run never leaves a half-written
/// file that a later run would mistake for a finished one.
fn copy_into(conn: &Connection, source: &Source, dest: &Path) -> io::Result<()> {
    match source {
        Source::File(path) => write_into(dest, |file| copy_file_contents(path, file)),
        Source::OcrPdf { path, len, sha256 } => copy_ocr_pdf(path, dest, *len, sha256),
        Source::CoverBlob { book_id, .. } => write_into(dest, |file| {
            let bytes: Vec<u8> = conn
                .query_row(
                    "SELECT cover_data FROM books WHERE id = ?1",
                    params![book_id],
                    |row| row.get(0),
                )
                .map_err(|_| io::Error::from(io::ErrorKind::NotFound))?;
            file.write_all(&bytes)
        }),
    }
}

fn copy_file_contents(path: &Path, file: &mut fs::File) -> io::Result<()> {
    io::copy(&mut fs::File::open(path)?, file).map(|_| ())
}

/// Write `dest` through a temporary file beside it, so a half-written copy is
/// never left under the real name.
fn write_into(dest: &Path, fill: impl FnOnce(&mut fs::File) -> io::Result<()>) -> io::Result<()> {
    let parent = dest
        .parent()
        .ok_or_else(|| io::Error::other("destination has no parent"))?;
    fs::create_dir_all(parent)?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    fill(temporary.as_file_mut())?;
    temporary.as_file().sync_all()?;
    if dest.exists() {
        keep_previous_copy(dest)?;
    }
    temporary.persist(dest).map_err(|error| error.error)?;
    Ok(())
}

/// The library's file differs from the copy already in the backup — maybe a
/// newer version, maybe a truncated or corrupted one. A backup never discards
/// what it holds, so the old copy is renamed aside rather than replaced.
fn keep_previous_copy(dest: &Path) -> io::Result<()> {
    let name = dest
        .file_name()
        .ok_or_else(|| io::Error::other("destination has no file name"))?
        .to_string_lossy();
    let aside = dest.with_file_name(format!("{name}.previous-{}", now_ms()));
    fs::rename(dest, aside)
}

fn write_failed(error: io::Error) -> AppError {
    AppError::Other(format!("{WRITE_FAILED}: {error}"))
}

fn write_manifest(dest_root: &Path, books: &[BookPlan]) -> io::Result<()> {
    let path = dest_root.join(MANIFEST_NAME);
    // A manifest that exists but cannot be read (a flaky share, a newer
    // format) holds the only titles of deleted books: leave it untouched
    // rather than overwrite it with the current library alone.
    let mut manifest: Manifest = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(manifest) => manifest,
            Err(error) => {
                log::warn!("library_backup: manifest unreadable, not rewriting it: {error}");
                return Ok(());
            }
        },
        Err(error) if error.kind() == io::ErrorKind::NotFound => Manifest::default(),
        Err(error) => return Err(error),
    };
    for entry in manifest.books.values_mut() {
        entry.in_library = false;
    }
    for book in books {
        let files = book
            .items
            .iter()
            .filter(|item| {
                resolve_blob_path(dest_root, &item.relative).is_ok_and(|path| path.is_file())
            })
            .map(|item| item.relative.clone())
            .collect::<Vec<_>>();
        let entry = manifest
            .books
            .entry(book.id.clone())
            .or_insert_with(|| ManifestEntry {
                title: String::new(),
                author: String::new(),
                files: Vec::new(),
                in_library: true,
            });
        entry.title = book.title.clone();
        entry.author = book.author.clone();
        entry.in_library = true;
        for file in files {
            if !entry.files.contains(&file) {
                entry.files.push(file);
            }
        }
    }
    let mut temporary = tempfile::NamedTempFile::new_in(dest_root)?;
    serde_json::to_writer_pretty(temporary.as_file_mut(), &manifest)?;
    temporary.as_file().sync_all()?;
    temporary.persist(&path).map_err(|error| error.error)?;
    Ok(())
}

/// One pass over the library. `progress(copied, total)` reports copies of
/// files the backup did not have yet; files already there are not counted.
pub(crate) fn run_backup(
    db: &Db,
    dest_root: &Path,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(u64, u64),
) -> AppResult<RunOutcome> {
    if !dest_root.is_dir() {
        return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
    }
    check_not_inside_library(db, dest_root)?;
    if cancel.load(Ordering::Relaxed) {
        return Ok(RunOutcome {
            cancelled: true,
            ..RunOutcome::default()
        });
    }
    let data_dir = db.data_dir()?;
    let snapshot = PendingSnapshot::create(db, dest_root)?;
    let books = plan(&snapshot.conn, &data_dir)?;
    let fonts = font_items(&snapshot.conn, &data_dir)?;

    let mut unavailable: Vec<_> = books.iter().map(|book| book.missing_essential).collect();
    let mut required = Vec::new();
    let mut todo = Vec::new();
    let all_items = books
        .iter()
        .enumerate()
        .flat_map(|(index, book)| book.items.iter().map(move |item| (Some(index), item)))
        .chain(fonts.iter().map(|item| (None, item)));
    for (index, item) in all_items {
        let (Ok(dest), Ok(len)) = (
            resolve_blob_path(dest_root, &item.relative),
            source_len(&item.source),
        ) else {
            if let Some(index) = index {
                unavailable[index] |= item.essential;
            }
            continue;
        };
        if let Some(index) = index.filter(|_| item.essential) {
            required.push((index, dest.clone(), len));
        }
        if !already_backed_up(&dest, len) {
            todo.push((index, item, dest));
        }
    }

    let total = todo.len() as u64;
    let mut outcome = RunOutcome::default();
    progress(0, total);
    for (index, item, dest) in todo {
        if cancel.load(Ordering::Relaxed) {
            outcome.cancelled = true;
            break;
        }
        // Without this, `create_dir_all` below would quietly recreate a folder
        // the user renamed or unplugged, and fill a stranger with the books.
        if !dest_root.is_dir() {
            return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
        }
        match copy_into(&snapshot.conn, &item.source, &dest) {
            Ok(()) => outcome.copied += 1,
            // The book was deleted or evicted between planning and copying.
            Err(error) if error.kind() == io::ErrorKind::NotFound && !dest_root.is_dir() => {
                return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
            }
            Err(error)
                if matches!(item.source, Source::OcrPdf { .. })
                    && matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::InvalidData
                    ) =>
            {
                outcome.ocr_unavailable += 1;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if let Some(index) = index {
                    unavailable[index] |= item.essential;
                }
            }
            Err(error) => {
                if !dest_root.is_dir() {
                    return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
                }
                return Err(write_failed(error));
            }
        }
        progress(outcome.copied, total);
    }

    outcome.cancelled |= cancel.load(Ordering::Relaxed);
    if !dest_root.is_dir() {
        return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
    }
    for (index, dest, len) in required {
        unavailable[index] |= !already_backed_up(&dest, len);
    }
    outcome.books_unavailable = unavailable.iter().filter(|&&missing| missing).count() as u64;
    outcome.books_backed_up = books.len() as u64 - outcome.books_unavailable;
    if !outcome.cancelled {
        write_manifest(dest_root, &books).map_err(write_failed)?;
        snapshot.publish(dest_root, crate::time::today())?;
    }
    Ok(outcome)
}

fn snapshot_date(name: &str) -> Option<crate::time::Date> {
    let date = name
        .strip_prefix(SNAPSHOT_PREFIX)?
        .strip_suffix(SNAPSHOT_SUFFIX)?;
    crate::time::parse_ymd(date)
}

fn restore_id(conn: &Connection) -> AppResult<Option<String>> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        [RESTORE_ID_KEY],
        |row| row.get(0),
    )
    .optional()
    .map_err(sqlite_failed)
}

fn sqlite_failed(error: rusqlite::Error) -> AppError {
    AppError::Other(format!("{WRITE_FAILED}: {error}"))
}

/// The copy plan and the published database must describe the same library.
/// Close SQLite before removing the temporary file on an incomplete pass.
struct PendingSnapshot {
    conn: Connection,
    temporary: tempfile::TempPath,
}

impl PendingSnapshot {
    fn create(db: &Db, dest_root: &Path) -> AppResult<Self> {
        let dir = dest_root.join(DATA_DIR);
        fs::create_dir_all(&dir).map_err(write_failed)?;
        let temporary = tempfile::NamedTempFile::new_in(&dir)
            .map_err(write_failed)?
            .into_temp_path();
        let source = db.local_data_dir()?.join(crate::db::DB_FILE_NAME);
        let conn = Connection::open_with_flags(
            &source,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(sqlite_failed)?;
        crate::db::register_unicode_lower(&conn)?;
        conn.execute("VACUUM INTO ?1", params![temporary.to_string_lossy()])
            .map_err(sqlite_failed)?;
        drop(conn);
        // A rollback-journal file opens read-only without leaving `-wal` or
        // `-shm` files in the reader's backup folder.
        let copy = Connection::open(&temporary).map_err(sqlite_failed)?;
        copy.query_row("PRAGMA journal_mode = DELETE", [], |_| Ok(()))
            .map_err(sqlite_failed)?;
        Ok(Self {
            conn: copy,
            temporary,
        })
    }

    fn publish(self, dest_root: &Path, day: crate::time::Date) -> AppResult<()> {
        let dir = dest_root.join(DATA_DIR);
        let target = dir.join(format!(
            "{SNAPSHOT_PREFIX}{}{SNAPSHOT_SUFFIX}",
            crate::time::ymd(day)
        ));
        let Self { conn, temporary } = self;
        let restored = restore_id(&conn)?;
        drop(conn);
        sync_file(&temporary).map_err(write_failed)?;
        // Only refresh snapshots from this restore. Otherwise keep the
        // recovery point and say so instead of recording success.
        match restored {
            Some(_) if !target.try_exists().map_err(write_failed)? => {
                temporary.persist_noclobber(&target)
            }
            Some(id) if restore_id(&open_snapshot(&target)?)?.as_ref() != Some(&id) => {
                return Err(AppError::Other(RECOVERY_POINT_KEPT.to_string()));
            }
            _ => temporary.persist(&target),
        }
        .map_err(|error| write_failed(error.error))?;
        prune_snapshots(&dir);
        Ok(())
    }
}

#[cfg(test)]
fn write_data_snapshot_for(db: &Db, dest_root: &Path, day: crate::time::Date) -> AppResult<()> {
    PendingSnapshot::create(db, dest_root)?.publish(dest_root, day)
}

/// Flush a finished file to disk. Opened for writing on purpose: on Windows
/// `FlushFileBuffers` refuses a read-only handle with "Access is denied", which
/// made every backup snapshot and every staged restore fail there.
fn sync_file(path: &Path) -> io::Result<()> {
    fs::OpenOptions::new().write(true).open(path)?.sync_all()
}

fn snapshot_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| snapshot_date(name).is_some())
        .collect();
    // ISO dates sort by name; newest first.
    names.sort_unstable_by(|a, b| b.cmp(a));
    names
}

fn prune_snapshots(dir: &Path) {
    for name in snapshot_names(dir).into_iter().skip(SNAPSHOTS_KEPT) {
        if let Err(error) = fs::remove_file(dir.join(&name)) {
            log::warn!("library_backup: could not prune {name}: {error}");
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RestoreVersion {
    pub name: String,
    pub date: String,
    pub saved_at: Option<i64>,
    pub books: u64,
    pub highlights: u64,
    pub notes: u64,
    pub vocab: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RestorePreview {
    pub dir: String,
    pub versions: Vec<RestoreVersion>,
}

fn open_snapshot(path: &Path) -> AppResult<Connection> {
    Ok(Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?)
}

fn count(conn: &Connection, table: &str) -> u64 {
    conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
        row.get::<_, i64>(0)
    })
    .map_or(0, |n| n.max(0) as u64)
}

enum Inspected {
    Ok(RestoreVersion),
    TooNew,
}

fn inspect_snapshot(dir: &Path, name: &str) -> AppResult<Inspected> {
    let path = dir.join(name);
    let conn = open_snapshot(&path)?;
    let schema: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_version",
        [],
        |row| row.get(0),
    )?;
    if schema > crate::db::latest_schema_version() {
        return Ok(Inspected::TooNew);
    }
    // `books` is the one table every library has; its absence means this is
    // not a Lantern database at all.
    conn.query_row("SELECT 1 FROM books LIMIT 1", [], |_| Ok(()))
        .or_else(|error| match error {
            rusqlite::Error::QueryReturnedNoRows => Ok(()),
            other => Err(other),
        })?;
    let saved_at = fs::metadata(&path)
        .and_then(|metadata| metadata.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64);
    Ok(Inspected::Ok(RestoreVersion {
        name: name.to_string(),
        date: snapshot_date(name)
            .map(crate::time::ymd)
            .unwrap_or_default(),
        saved_at,
        books: count(&conn, "books"),
        highlights: count(&conn, "highlights"),
        notes: count(&conn, "notes"),
        vocab: count(&conn, "vocab_words"),
    }))
}

pub(crate) fn preview_restore(dest_root: &Path) -> AppResult<RestorePreview> {
    if !dest_root.is_dir() {
        return Err(AppError::Other(FOLDER_OFFLINE.to_string()));
    }
    let dir = dest_root.join(DATA_DIR);
    let mut versions = Vec::new();
    let mut too_new = false;
    for name in snapshot_names(&dir) {
        match inspect_snapshot(&dir, &name) {
            Ok(Inspected::Ok(version)) => versions.push(version),
            Ok(Inspected::TooNew) => too_new = true,
            Err(error) => log::warn!("library_restore: skipping unreadable {name}: {error}"),
        }
    }
    if versions.is_empty() {
        let code = if too_new {
            RESTORE_TOO_NEW
        } else {
            RESTORE_NO_DATA
        };
        return Err(AppError::Other(code.to_string()));
    }
    Ok(RestorePreview {
        dir: dest_root.to_string_lossy().into_owned(),
        versions,
    })
}

/// Copy the book files, published OCR PDFs, covers and fonts into the library,
/// leaving any file the library already has as it is.
fn restore_files(data_dir: &Path, dest_root: &Path, conn: &Connection) -> AppResult<u64> {
    let mut relatives: Vec<String> = Vec::new();
    {
        let mut statement =
            conn.prepare("SELECT file_path, source_file_path, cover_path FROM books")?;
        let rows = statement.query_map([], |row| {
            Ok([
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ])
        })?;
        for row in rows {
            relatives.extend(row?.into_iter().flatten());
        }
    }
    if let Ok(mut statement) = conn.prepare("SELECT file_name FROM custom_fonts") {
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        for name in rows {
            relatives.push(format!("imported-fonts/{}", name?));
        }
    }
    let mut copied = 0;
    for relative in relatives {
        let (Ok(from), Ok(to)) = (
            resolve_blob_path(dest_root, &relative),
            resolve_blob_path(data_dir, &relative),
        ) else {
            continue;
        };
        if to.exists() || !from.is_file() {
            continue;
        }
        write_into(&to, |file| copy_file_contents(&from, file)).map_err(write_failed)?;
        copied += 1;
    }
    // Verification belongs to this device. A same-size file alone is not
    // enough to trust the flag saved by the machine that made the backup.
    if conn.table_exists(None, c"book_asset_local_state")? {
        conn.execute("DELETE FROM book_asset_local_state", [])?;
    }
    for asset in assets::published_ocr_assets(conn)? {
        let from = dest_root.join(&asset.relative_path);
        let to = data_dir.join(&asset.relative_path);
        let len = asset.byte_size as u64;
        let hash = &asset.content_sha256;
        let verified = if to.try_exists()? {
            verified_ocr_file(&to, len, hash)
        } else if !from.is_file() {
            assets::set_local_state(conn, &asset.id, "remote_only", None, None, now_ms())?;
            continue;
        } else {
            match copy_ocr_pdf(&from, &to, len, hash) {
                Ok(()) => {
                    copied += 1;
                    true
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => false,
                Err(error) => return Err(write_failed(error)),
            }
        };
        let now = now_ms();
        if verified {
            assets::set_local_state(conn, &asset.id, "available_verified", Some(now), None, now)?;
        } else {
            log::warn!(
                "library_restore: OCR file failed verification for {}",
                asset.id
            );
            assets::set_local_state(
                conn,
                &asset.id,
                "corrupt",
                None,
                Some("SYNC_BOOK_ASSET_HASH_MISMATCH"),
                now,
            )?;
        }
    }
    Ok(copied)
}

/// Copy the snapshot beside the live database, check it end to end, and leave
/// it for `crate::restore` to swap in on the next launch.
fn stage_snapshot(
    local_dir: &Path,
    data_dir: &Path,
    dest_root: &Path,
    snapshot: &Path,
    destination: Option<&Db>,
) -> AppResult<()> {
    let staged = crate::restore::staged_path(local_dir);
    let temporary = local_dir.join(format!("{}.tmp", crate::restore::STAGED_FILE));
    let result = (|| -> AppResult<()> {
        fs::copy(snapshot, &temporary)?;
        let conn = Connection::open(&temporary)?;
        let check: String = conn.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        if check != "ok" {
            return Err(AppError::Other(RESTORE_DAMAGED.to_string()));
        }
        let copied = restore_files(data_dir, dest_root, &conn)?;
        log::info!("library_restore: copied {copied} files back");
        // Only this machine's settings may enable automatic writes or choose
        // their destination. Startup recovery has no readable local Db.
        conn.execute("DELETE FROM settings WHERE key GLOB 'library_backup_*'", [])?;
        if let Some(db) = destination {
            for key in [
                DIR_KEY,
                AUTO_KEY,
                LAST_AT_KEY,
                LAST_BOOKS_KEY,
                LAST_UNAVAILABLE_KEY,
            ] {
                if let Some(value) = crate::commands::settings::get_setting_value(db, key)? {
                    conn.execute(
                        "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                        params![key, value],
                    )?;
                }
            }
        }
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)",
            params![RESTORE_ID_KEY, uuid::Uuid::new_v4().to_string()],
        )?;
        drop(conn);
        sync_file(&temporary)?;
        fs::rename(&temporary, &staged)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn check_sync_off(local_dir: &Path) -> AppResult<()> {
    if crate::sync::migration::is_sync_enabled(local_dir) {
        return Err(AppError::Other(RESTORE_SYNC_ON.to_string()));
    }
    Ok(())
}

/// The whole restore short of the relaunch: files into the library, the
/// snapshot staged. `name` must be one of the folder's own snapshot names.
pub(crate) fn prepare_restore(db: &Db, dest_root: &Path, name: &str) -> AppResult<()> {
    prepare_restore_impl(
        &db.local_data_dir()?,
        &db.data_dir()?,
        dest_root,
        name,
        Some(db),
    )
}

/// [`prepare_restore`] without an open library — what the startup failure
/// page uses when `lantern.db` itself would not open.
pub(crate) fn prepare_restore_into(
    local_dir: &Path,
    data_dir: &Path,
    dest_root: &Path,
    name: &str,
) -> AppResult<()> {
    prepare_restore_impl(local_dir, data_dir, dest_root, name, None)
}

fn prepare_restore_impl(
    local_dir: &Path,
    data_dir: &Path,
    dest_root: &Path,
    name: &str,
    destination: Option<&Db>,
) -> AppResult<()> {
    check_sync_off(local_dir)?;
    if snapshot_date(name).is_none() {
        return Err(AppError::Other(RESTORE_NO_DATA.to_string()));
    }
    let snapshot = dest_root.join(DATA_DIR).join(name);
    if !snapshot.is_file() {
        return Err(AppError::Other(RESTORE_NO_DATA.to_string()));
    }
    match inspect_snapshot(&dest_root.join(DATA_DIR), name) {
        Ok(Inspected::Ok(_)) => {}
        Ok(Inspected::TooNew) => return Err(AppError::Other(RESTORE_TOO_NEW.to_string())),
        Err(_) => return Err(AppError::Other(RESTORE_DAMAGED.to_string())),
    }
    stage_snapshot(local_dir, data_dir, dest_root, &snapshot, destination)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn status_of(db: &Db, state: &LibraryBackup) -> LibraryBackupStatus {
    // Taken before anything is read, so a snapshot begun after a change always
    // outranks those begun before it. The last event of a run is begun after
    // the run has ended and therefore wins over every status of that run.
    let revision = state.0.revision.fetch_add(1, Ordering::SeqCst) + 1;
    let dir = configured_dir(db);
    let (copied, total) = *state.0.progress.lock().expect("progress mutex");
    LibraryBackupStatus {
        revision,
        online: dir.as_deref().is_some_and(Path::is_dir),
        dir: dir.map(|path| path.to_string_lossy().into_owned()),
        auto: auto_enabled(db),
        running: state.0.backup.running(),
        copied,
        total,
        last_at: read_setting(db, LAST_AT_KEY).and_then(|value| value.parse().ok()),
        books_backed_up: read_count(db, LAST_BOOKS_KEY),
        books_unavailable: read_count(db, LAST_UNAVAILABLE_KEY),
        error: state.0.last_error.lock().expect("error mutex").clone(),
    }
}

fn emit_status<R: Runtime>(app: &AppHandle<R>) {
    let db = app.state::<Db>();
    let state = app.state::<LibraryBackup>();
    let _ = app.emit(CHANGED_EVENT, status_of(&db, &state));
}

fn record_outcome(db: &Db, outcome: &RunOutcome) -> AppResult<()> {
    let mut values = vec![
        (LAST_BOOKS_KEY, outcome.books_backed_up.to_string()),
        (LAST_UNAVAILABLE_KEY, outcome.books_unavailable.to_string()),
    ];
    if !outcome.cancelled {
        values.push((LAST_AT_KEY, now_ms().to_string()));
    }
    write_settings(db, &values)
}

/// Start a backup on a background thread unless one is already running, in
/// which case the running one goes round once more when it finishes.
fn start<R: Runtime>(app: &AppHandle<R>) -> AppResult<()> {
    let db = app.state::<Db>().inner().clone();
    let state = app.state::<LibraryBackup>().inner().clone();
    if configured_dir(&db).is_none() {
        return Err(AppError::Other(NOT_CONFIGURED.to_string()));
    }
    if !state.0.backup.request() {
        return Ok(());
    }
    *state.0.last_error.lock().expect("error mutex") = None;
    *state.0.progress.lock().expect("progress mutex") = (0, 0);
    emit_status(app);

    let app = app.clone();
    std::thread::spawn(move || {
        let run_pass = || {
            // Re-read every pass: the folder may have been changed mid-run,
            // and a cancel aimed at the previous pass must not leak into this one.
            state.0.cancel.store(false, Ordering::SeqCst);
            let Some(dir) = configured_dir(&db) else {
                return;
            };
            let mut report = |copied, total| {
                *state.0.progress.lock().expect("progress mutex") = (copied, total);
                emit_status(&app);
            };
            let result = run_backup(&db, &dir, &state.0.cancel, &mut report);
            match result {
                Ok(outcome) => {
                    let still_current = configured_dir(&db).as_deref() == Some(dir.as_path());
                    if !still_current {
                        // The user picked another folder meanwhile; this pass's
                        // counts describe the old one. Go again for the new one.
                        state.0.backup.request();
                    } else if let Err(error) = record_outcome(&db, &outcome) {
                        log::warn!("library_backup: failed to record outcome: {error}");
                    }
                    log::info!(
                        "library_backup: copied={} backed_up={} unavailable={} ocr_unavailable={} cancelled={}",
                        outcome.copied,
                        outcome.books_backed_up,
                        outcome.books_unavailable,
                        outcome.ocr_unavailable,
                        outcome.cancelled
                    );
                    if outcome.cancelled && still_current {
                        state.0.backup.clear_rerun();
                    }
                }
                Err(error) => {
                    let message = error.to_string();
                    log::warn!("library_backup: {message}");
                    if message == FOLDER_OFFLINE {
                        state.0.pending.store(true, Ordering::SeqCst);
                    }
                    *state.0.last_error.lock().expect("error mutex") = Some(message);
                    state.0.backup.clear_rerun();
                }
            }
        };
        loop {
            run_pass();
            *state.0.progress.lock().expect("progress mutex") = (0, 0);
            if !state.0.backup.finish() {
                break;
            }
        }
        emit_status(&app);
    });
    Ok(())
}

/// Called after an import or a delete. Does nothing unless automatic backup is
/// on; an offline folder is remembered and filled in once it is back.
/// The folder check is a `stat` that can stall on a dropped network share, so
/// it never runs on the caller's (possibly the main) thread.
pub(crate) fn schedule_auto<R: Runtime>(app: &AppHandle<R>) {
    let Some(state) = app.try_state::<LibraryBackup>() else {
        return;
    };
    if state.0.scheduling.request() {
        let app = app.clone();
        std::thread::spawn(move || run_scheduled(&app));
    }
}

fn run_scheduled<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<LibraryBackup>();
    loop {
        schedule_auto_now(app);
        if !state.0.scheduling.finish() {
            break;
        }
    }
}

fn schedule_auto_now<R: Runtime>(app: &AppHandle<R>) {
    let (Some(db), Some(_)) = (app.try_state::<Db>(), app.try_state::<LibraryBackup>()) else {
        return;
    };
    if !auto_enabled(&db) {
        return;
    }
    let Some(dir) = configured_dir(&db) else {
        return;
    };
    if !dir.is_dir() {
        app.state::<LibraryBackup>()
            .0
            .pending
            .store(true, Ordering::SeqCst);
        emit_status(app);
        return;
    }
    if let Err(error) = start(app) {
        log::warn!("library_backup: auto start failed: {error}");
    }
}

/// Automatic backup is on, the last one is over a day old, and no attempt was
/// made in the last hour (a full disk would otherwise be retried every minute).
fn daily_due(db: &Db, state: &LibraryBackup) -> bool {
    if !auto_enabled(db) || state.0.backup.running() {
        return false;
    }
    let last_at = read_setting(db, LAST_AT_KEY).and_then(|value| value.parse::<i64>().ok());
    if last_at.is_some_and(|at| now_ms() - at < DAILY_MS) {
        return false;
    }
    let mut attempt = state.0.last_daily_attempt.lock().expect("daily mutex");
    if attempt.is_some_and(|at| at.elapsed() < Duration::from_secs(60 * 60)) {
        return false;
    }
    *attempt = Some(std::time::Instant::now());
    true
}

fn watcher_tick<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<LibraryBackup>();
    let db = app.state::<Db>();
    if !daily_due(&db, &state) {
        if !state.0.pending.load(Ordering::SeqCst)
            || !configured_dir(&db).is_some_and(|dir| dir.is_dir())
        {
            return;
        }
        state.0.pending.store(false, Ordering::SeqCst);
    }
    // The watcher already runs on a background thread.
    if state.0.scheduling.request() {
        run_scheduled(app);
    }
}

/// Catch up once shortly after launch, then watch for an offline folder coming
/// back. The check is one `stat` a minute, and only while something is owed.
pub(crate) fn spawn_watcher<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(15));
        loop {
            watcher_tick(&app);
            std::thread::sleep(Duration::from_secs(60));
        }
    });
}

// Every command that stats the folder is async so it runs off the main thread.
#[tauri::command]
pub async fn library_backup_status(
    db: State<'_, Db>,
    state: State<'_, LibraryBackup>,
) -> AppResult<LibraryBackupStatus> {
    Ok(status_of(&db, &state))
}

/// Pick the backup folder with the native chooser (the webview never supplies
/// a path), then back up straight away. `None` when the picker was cancelled.
#[tauri::command]
pub async fn library_backup_choose_dir(app: AppHandle) -> AppResult<Option<LibraryBackupStatus>> {
    let Some(picked) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let dir = picked
        .into_path()
        .map_err(|_| AppError::Other(NOT_CONFIGURED.to_string()))?;
    let db = app.state::<Db>();
    let state = app.state::<LibraryBackup>();
    check_not_inside_library(&db, &dir)?;
    if state.0.backup.running() {
        state.0.cancel.store(true, Ordering::SeqCst);
    }
    write_settings(
        &db,
        &[
            (DIR_KEY, dir.to_string_lossy().into_owned()),
            (LAST_AT_KEY, String::new()),
            (LAST_BOOKS_KEY, String::new()),
            (LAST_UNAVAILABLE_KEY, String::new()),
        ],
    )?;
    state.0.pending.store(false, Ordering::SeqCst);
    *state.0.last_error.lock().expect("error mutex") = None;
    start(&app)?;
    Ok(Some(status_of(&db, &state)))
}

#[tauri::command]
pub async fn library_backup_run(
    app: AppHandle,
    db: State<'_, Db>,
    state: State<'_, LibraryBackup>,
) -> AppResult<LibraryBackupStatus> {
    start(&app)?;
    Ok(status_of(&db, &state))
}

#[tauri::command]
pub fn library_backup_cancel(state: State<'_, LibraryBackup>) {
    if state.0.backup.running() {
        state.0.cancel.store(true, Ordering::SeqCst);
        state.0.backup.clear_rerun();
    }
}

#[tauri::command]
pub async fn library_backup_set_auto(
    enabled: bool,
    app: AppHandle,
    db: State<'_, Db>,
    state: State<'_, LibraryBackup>,
) -> AppResult<LibraryBackupStatus> {
    if enabled && configured_dir(&db).is_none() {
        return Err(AppError::Other(NOT_CONFIGURED.to_string()));
    }
    write_settings(
        &db,
        &[(AUTO_KEY, if enabled { "1" } else { "0" }.to_string())],
    )?;
    if enabled {
        schedule_auto(&app);
    } else {
        state.0.pending.store(false, Ordering::SeqCst);
    }
    Ok(status_of(&db, &state))
}

/// Pick the folder to restore from (starting at the backup folder, if any)
/// and list its snapshots. `None` when the picker was cancelled.
#[tauri::command]
pub async fn library_restore_choose(app: AppHandle) -> AppResult<Option<RestorePreview>> {
    let db = app.state::<Db>();
    check_sync_off(&db.local_data_dir()?)?;
    let mut dialog = app.dialog().file();
    if let Some(dir) = configured_dir(&db).filter(|dir| dir.is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.blocking_pick_folder() else {
        return Ok(None);
    };
    let dir = picked
        .into_path()
        .map_err(|_| AppError::Other(RESTORE_NO_DATA.to_string()))?;
    let preview = preview_restore(&dir)?;
    *app.state::<LibraryBackup>()
        .0
        .restore_dir
        .lock()
        .expect("restore mutex") = Some(dir);
    Ok(Some(preview))
}

/// Restore the snapshot `name` from the folder `library_restore_choose`
/// picked. The frontend relaunches as soon as this returns; the swap itself
/// happens at the start of that launch (see `crate::restore`).
#[tauri::command]
pub async fn library_restore_apply(
    name: String,
    db: State<'_, Db>,
    state: State<'_, LibraryBackup>,
) -> AppResult<()> {
    let dir = state
        .0
        .restore_dir
        .lock()
        .expect("restore mutex")
        .clone()
        .ok_or_else(|| AppError::Other(RESTORE_NO_DATA.to_string()))?;
    let db = db.inner().clone();
    tauri::async_runtime::spawn_blocking(move || prepare_restore(&db, &dir, &name))
        .await
        .map_err(|error| AppError::Other(error.to_string()))?
}

/// `library_restore_choose` for the startup failure page, where there is no
/// open library: no configured backup folder to start the picker at, and no
/// `Db` state to read it from.
#[tauri::command]
pub async fn startup_restore_choose(
    app: AppHandle,
    state: State<'_, crate::startup_failure::StartupFailure>,
) -> AppResult<Option<RestorePreview>> {
    if !state.info.can_restore {
        return Err(AppError::Other(RESTORE_SYNC_ON.to_string()));
    }
    let Some(picked) = app.dialog().file().blocking_pick_folder() else {
        return Ok(None);
    };
    let dir = picked
        .into_path()
        .map_err(|_| AppError::Other(RESTORE_NO_DATA.to_string()))?;
    let preview = preview_restore(&dir)?;
    *state.restore_dir.lock().expect("restore mutex") = Some(dir);
    Ok(Some(preview))
}

/// `library_restore_apply` for the startup failure page. The relaunch that
/// follows swaps the snapshot in and moves the damaged database aside.
#[tauri::command]
pub async fn startup_restore_apply(
    name: String,
    state: State<'_, crate::startup_failure::StartupFailure>,
) -> AppResult<()> {
    let dir = state
        .restore_dir
        .lock()
        .expect("restore mutex")
        .clone()
        .ok_or_else(|| AppError::Other(RESTORE_NO_DATA.to_string()))?;
    let (local_dir, data_dir) = (state.local_dir.clone(), state.data_dir.clone());
    tauri::async_runtime::spawn_blocking(move || {
        prepare_restore_into(&local_dir, &data_dir, &dir, &name)
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Snapshot names as the chrono code that wrote and read them did (J5c
    /// checked them case by case): the names every version so far wrote, and
    /// names that are not snapshots and must stay invisible to restore.
    #[test]
    fn snapshot_names_read_as_the_chrono_code_read_them() {
        use crate::time::tests::days;
        for day in days(
            jiff::civil::date(2023, 1, 1),
            jiff::civil::date(2031, 12, 31),
        ) {
            let name = format!(
                "{SNAPSHOT_PREFIX}{}{SNAPSHOT_SUFFIX}",
                crate::time::ymd(day)
            );
            assert_eq!(snapshot_date(&name), Some(day), "{name}");
        }
        for (name, expected) in [
            ("lantern-data-2024-02-29.db", Some("2024-02-29")),
            ("lantern-data-2023-02-29.db", None),
            ("lantern-data-2026-1-5.db", Some("2026-01-05")),
            ("lantern-data-.db", None),
            ("lantern-data-2026-12-05.db.tmp", None),
            (".lantern-data-2026-12-05.db.1764990000000.tmp", None),
            ("lantern-data-2026-12-05", None),
            ("lantern-data-20261205.db", None),
            ("lantern-data-2026-12-05 .db", None),
            ("lantern.db", None),
        ] {
            // The date the restore page shows.
            assert_eq!(
                snapshot_date(name).map(crate::time::ymd).as_deref(),
                expected,
                "{name}"
            );
        }
    }

    fn insert_book(db: &Db, id: &str, title: &str, cover: Option<&[u8]>) {
        let data_dir = db.data_dir().unwrap();
        fs::write(
            data_dir.join(format!("books/{id}.epub")),
            format!("book {id}"),
        )
        .unwrap();
        let cover_path = cover.map(|bytes| crate::sync::covers::relative_path(id, bytes));
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at, cover_path, cover_data)
                 VALUES (?1, ?2, 'Author', ?3, 'epub', 'unread', 0, 1, 1, ?4, ?5)",
                params![id, title, format!("books/{id}.epub"), cover_path, cover],
            )
            .unwrap();
    }

    fn run(db: &Db, dest: &Path) -> AppResult<RunOutcome> {
        run_backup(db, dest, &AtomicBool::new(false), &mut |_, _| {})
    }

    fn setup() -> (tempfile::TempDir, tempfile::TempDir, Db) {
        let library = tempfile::tempdir().unwrap();
        let backup = tempfile::tempdir().unwrap();
        let db = Db::init(library.path()).unwrap();
        (library, backup, db)
    }

    fn restore_fresh(backup: &Path, name: &str) -> (tempfile::TempDir, Db) {
        let fresh = tempfile::tempdir().unwrap();
        let db = Db::init(fresh.path()).unwrap();
        prepare_restore(&db, backup, name).unwrap();
        drop(db);
        assert!(crate::restore::apply_pending(fresh.path()).unwrap());
        let restored = Db::init(fresh.path()).unwrap();
        (fresh, restored)
    }

    fn wait_for_backup(state: &LibraryBackup) {
        let start = std::time::Instant::now();
        while state.0.backup.running() {
            assert!(start.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn automatic_schedule_coalesces_500_overlapping_requests() {
        use tauri::Listener;

        let (_library, backup, db) = setup();
        set_setting(
            &db,
            DIR_KEY,
            backup.path().join("offline").to_str().unwrap(),
        );
        set_setting(&db, AUTO_KEY, "1");
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(db);
        app.manage(state.clone());

        // An offline folder emits one status per scheduling pass, synchronously.
        let passes = Arc::new(Mutex::new(Vec::new()));
        let seen = passes.clone();
        let handle = app.handle().clone();
        let listener = app.listen(CHANGED_EVENT, move |_| {
            let mut workers = seen.lock().unwrap();
            workers.push(std::thread::current().id());
            if workers.len() == 1 {
                for _ in 1..500 {
                    schedule_auto(&handle);
                }
            }
        });
        schedule_auto(app.handle());
        let start = std::time::Instant::now();
        while state.0.scheduling.running() {
            assert!(start.elapsed() < Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(10));
        }
        app.unlisten(listener);
        let workers = passes.lock().unwrap();
        assert_eq!(workers.len(), 2);
        assert_eq!(workers[0], workers[1]);
        assert_ne!(workers[0], std::thread::current().id());
        assert!(state.0.pending.load(Ordering::SeqCst));
    }

    #[test]
    fn trailing_schedule_backs_up_the_final_import_when_folder_returns() {
        use tauri::Listener;

        let (_library, backup, db) = setup();
        let dir = backup.path().join("offline");
        set_setting(&db, DIR_KEY, dir.to_str().unwrap());
        set_setting(&db, AUTO_KEY, "1");
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(db);
        app.manage(state.clone());
        let handle = app.handle().clone();
        let dest = dir.clone();
        app.once(CHANGED_EVENT, move |_| {
            fs::create_dir(&dest).unwrap();
            insert_book(&handle.state::<Db>(), "b", "Beta", None);
            schedule_auto(&handle);
        });
        watcher_tick(app.handle());
        wait_for_backup(&state);
        assert_eq!(preview_restore(&dir).unwrap().versions[0].books, 1);
        assert!(dir.join("books/b.epub").is_file());
    }

    #[test]
    fn request_during_trailing_pass_is_not_lost() {
        let passes = Passes::default();
        assert!(passes.request());
        assert!(!passes.request());
        assert!(passes.finish());
        assert!(!passes.request());
        assert!(passes.finish());
        assert!(!passes.finish());
        assert!(passes.request());
    }

    #[test]
    fn automatic_schedule_rechecks_disabled_setting_on_trailing_pass() {
        use tauri::Listener;

        let (_library, backup, db) = setup();
        set_setting(
            &db,
            DIR_KEY,
            backup.path().join("offline").to_str().unwrap(),
        );
        set_setting(&db, AUTO_KEY, "1");
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(db);
        app.manage(state.clone());
        let handle = app.handle().clone();
        let listener = app.once(CHANGED_EVENT, move |_| {
            schedule_auto(&handle);
            set_setting(&handle.state::<Db>(), AUTO_KEY, "0");
            handle
                .state::<LibraryBackup>()
                .0
                .pending
                .store(false, Ordering::SeqCst);
        });
        watcher_tick(app.handle());
        app.unlisten(listener);
        assert!(!state.0.pending.load(Ordering::SeqCst));
        assert!(!state.0.backup.running());
    }

    #[test]
    fn fresh_restore_does_not_resume_the_source_backup() {
        let (_library, backup, db) = setup();
        let dest = backup.path();
        set_setting(&db, DIR_KEY, dest.to_str().unwrap());
        set_setting(&db, AUTO_KEY, "1");
        insert_book(&db, "a", "Alpha", None);
        write_data_snapshot_for(&db, dest, crate::time::today().yesterday().unwrap()).unwrap();
        let yesterday = snapshots_in(dest).remove(0);
        insert_book(&db, "b", "Beta", None);
        run(&db, dest).unwrap();
        assert_eq!(preview_restore(dest).unwrap().versions[0].books, 2);

        let (_fresh, restored) = restore_fresh(dest, &yesterday);
        assert_eq!(count(&restored.reader(), "books"), 1);
        assert_eq!(configured_dir(&restored), None);
        assert!(!auto_enabled(&restored));
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(restored.clone());
        app.manage(state.clone());
        // Even an immediate import trigger must leave the source alone.
        schedule_auto_now(app.handle());
        wait_for_backup(&state);
        assert_eq!(status_of(&restored, &state).error, None);
        let versions = preview_restore(dest).unwrap().versions;
        assert!(
            versions.iter().any(|v| v.books == 2),
            "remaining backups: {versions:?}"
        );
    }

    #[test]
    fn existing_restore_keeps_auto_backup_and_protects_todays_snapshot_at_launch() {
        let (_source, backup, source) = setup();
        let (local, destination, db) = setup();
        let day = crate::time::today();
        insert_book(&source, "a", "Alpha", None);
        set_setting(&source, DIR_KEY, backup.path().to_str().unwrap());
        set_setting(&source, AUTO_KEY, "0");
        write_data_snapshot_for(&source, backup.path(), day.yesterday().unwrap()).unwrap();
        let name = snapshots_in(backup.path()).remove(0);

        set_setting(&db, DIR_KEY, destination.path().to_str().unwrap());
        set_setting(&db, AUTO_KEY, "1");
        set_setting(&db, LAST_AT_KEY, "123");
        insert_book(&db, "b", "Beta", None);
        write_data_snapshot_for(&db, destination.path(), day).unwrap();
        let original = destination
            .path()
            .join(DATA_DIR)
            .join(&snapshots_in(destination.path())[0]);
        let bytes = fs::read(&original).unwrap();
        prepare_restore(&db, backup.path(), &name).unwrap();
        drop(db);
        assert!(crate::restore::apply_pending(local.path()).unwrap());
        let restored = Db::init(local.path()).unwrap();
        assert_eq!(
            configured_dir(&restored).as_deref(),
            Some(destination.path())
        );
        assert_eq!(read_setting(&restored, LAST_AT_KEY).as_deref(), Some("123"));
        assert!(auto_enabled(&restored));

        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(restored.clone());
        app.manage(state.clone());
        watcher_tick(app.handle());
        wait_for_backup(&state);
        assert!(state.0.last_daily_attempt.lock().unwrap().is_some());
        assert_eq!(fs::read(&original).unwrap(), bytes);
        assert_eq!(
            write_data_snapshot_for(&restored, destination.path(), day)
                .unwrap_err()
                .to_string(),
            RECOVERY_POINT_KEPT
        );
        assert_eq!(fs::read(&original).unwrap(), bytes);

        let tomorrow = day.tomorrow().unwrap();
        write_data_snapshot_for(&restored, destination.path(), tomorrow).unwrap();
        insert_book(&restored, "c", "Gamma", None);
        write_data_snapshot_for(&restored, destination.path(), tomorrow).unwrap();
        assert_eq!(
            preview_restore(destination.path()).unwrap().versions[0].books,
            2
        );
        assert_eq!(fs::read(original).unwrap(), bytes);
    }

    #[test]
    fn launch_skips_a_recent_backup_and_retries_when_due() {
        let (_library, backup, db) = setup();
        set_setting(
            &db,
            DIR_KEY,
            backup.path().join("offline").to_str().unwrap(),
        );
        set_setting(&db, AUTO_KEY, "1");
        set_setting(&db, LAST_AT_KEY, &now_ms().to_string());
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(db.clone());
        app.manage(state.clone());
        watcher_tick(app.handle());
        assert!(!state.0.pending.load(Ordering::SeqCst));
        set_setting(&db, LAST_AT_KEY, &(now_ms() - DAILY_MS).to_string());
        watcher_tick(app.handle());
        assert!(state.0.pending.load(Ordering::SeqCst));
    }

    fn publish_searchable_pdf(library: &Path, db: &Db) -> (crate::commands::books::Book, String) {
        use crate::commands::{
            books,
            ocr::{backend::OcrOutput, publish, validate::validate_output},
        };

        let writer = crate::sync::writer::SyncWriter::new("dev-a".into());
        let searchable = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/reader-compat/minimal-text.pdf");
        let scan = library.join("scan.pdf");
        let text = "Lantern reader compatibility";
        fs::write(
            &scan,
            fs::read_to_string(&searchable)
                .unwrap()
                .replace(text, &" ".repeat(text.len())),
        )
        .unwrap();
        let book = books::do_import_pdf(scan.to_str().unwrap(), db, &writer).unwrap();
        let verified = validate_output(
            &scan,
            OcrOutput {
                output_path: searchable,
                page_count: 1,
                recognized_pages: 1,
                skipped_pages: 0,
                timed_out_pages: 0,
                failed_pages: 0,
            },
        )
        .unwrap();
        let id = publish::publish_verified_output(
            db,
            &writer,
            publish::NewAssetRow {
                book_id: book.id.clone(),
                source_sha256: book.source_sha256.clone().unwrap(),
                pipeline_version: None,
                supersedes_asset_id: None,
                verified,
                created_at: book.created_at,
                updated_by_device: writer.self_device().into(),
            },
        )
        .unwrap();
        (book, id)
    }

    #[test]
    fn repeat_backup_skips_existing_ocr_pdf_by_size() {
        let (library, backup, db) = setup();
        let (book, id) = publish_searchable_pdf(library.path(), &db);
        let path = backup
            .path()
            .join(assets::expected_relative_path(&book.id, &id));
        run(&db, backup.path()).unwrap();
        assert_eq!(run(&db, backup.path()).unwrap().copied, 0);

        // A same-length change distinguishes the size check from a hash check.
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] ^= 1;
        fs::write(&path, &bytes).unwrap();
        assert_eq!(run(&db, backup.path()).unwrap().copied, 0);
        assert_eq!(fs::read(path).unwrap(), bytes);
    }

    #[test]
    fn restore_keeps_searchable_pdf_with_or_without_the_scan() {
        use crate::commands::ocr::resolver::resolve_active_asset;

        let (library, backup, db) = setup();
        let (book, id) = publish_searchable_pdf(library.path(), &db);
        let relative = assets::expected_relative_path(&book.id, &id);
        let active = resolve_active_asset(&db.reader(), library.path(), &book.id).unwrap();
        assert_eq!(active.absolute_path, library.path().join(&relative));
        let outcome = run(&db, backup.path()).unwrap();
        assert_eq!((outcome.books_backed_up, outcome.books_unavailable), (1, 0));
        assert_eq!(outcome.ocr_unavailable, 0);
        let manifest: Manifest =
            serde_json::from_slice(&fs::read(backup.path().join(MANIFEST_NAME)).unwrap()).unwrap();
        assert!(manifest.books[&book.id].files.contains(&relative));
        let (fresh, restored) = restore_fresh(backup.path(), &snapshots_in(backup.path())[0]);
        assert!(assets::get_asset(&restored.reader(), &id)
            .unwrap()
            .is_some());
        let resolved = resolve_active_asset(&restored.reader(), fresh.path(), &book.id).unwrap();
        // Re-supply the PDF independently and restore without the scan.
        let backed_up = backup.path().join(&relative);
        let copied = backed_up.is_file();
        fs::copy(&active.absolute_path, &backed_up).unwrap();
        fs::remove_file(backup.path().join(&book.file_path)).unwrap();
        let name = &snapshots_in(backup.path())[0];
        // The snapshot's device-local verification state is not authoritative.
        Connection::open(backup.path().join(DATA_DIR).join(name))
            .unwrap()
            .execute("DELETE FROM book_asset_local_state", [])
            .unwrap();
        let (second, without_scan) = restore_fresh(backup.path(), name);
        let selected =
            resolve_active_asset(&without_scan.reader(), second.path(), &book.id).unwrap();
        assert_eq!(selected.absolute_path, second.path().join(&relative));
        assert_eq!(
            (
                copied,
                resolved.selection_reason.as_str(),
                second.path().join(&relative).is_file()
            ),
            (true, "latest_verified_ocr", true)
        );

        // A stale verification flag must not activate a same-size damaged copy.
        assets::set_local_state(
            &Connection::open(backup.path().join(DATA_DIR).join(name)).unwrap(),
            &id,
            "available_verified",
            Some(1),
            None,
            i64::MAX,
        )
        .unwrap();
        let mut bytes = fs::read(&backed_up).unwrap();
        bytes[0] ^= 1;
        fs::write(&backed_up, bytes).unwrap();
        let (third, damaged) = restore_fresh(backup.path(), name);
        assert!(!third.path().join(&relative).exists());
        let state = assets::get_local_state(&damaged.reader(), &id)
            .unwrap()
            .unwrap();
        assert_eq!(state.availability, "corrupt");
        assert!(state.verified_at.is_none());
        // A length mismatch still triggers a verified replacement copy.
        fs::write(&backed_up, b"short").unwrap();
        run(&db, backup.path()).unwrap();
        assert_eq!(
            fs::read(&backed_up).unwrap(),
            fs::read(&active.absolute_path).unwrap()
        );

        // Older backup writers included the row but omitted the asset.
        fs::remove_file(&backed_up).unwrap();
        let (fourth, missing) = restore_fresh(backup.path(), name);
        let fallback = resolve_active_asset(&missing.reader(), fourth.path(), &book.id).unwrap();
        assert_eq!(fallback.selection_reason, "source");
        assert!(fallback.absolute_path.is_file());
        assert_eq!(
            assets::get_local_state(&missing.reader(), &id)
                .unwrap()
                .unwrap()
                .availability,
            "remote_only"
        );
        fs::remove_file(&active.absolute_path).unwrap();
        let outcome = run(&db, backup.path()).unwrap();
        assert_eq!((outcome.books_backed_up, outcome.ocr_unavailable), (1, 1));
    }

    #[test]
    fn restore_reads_a_snapshot_from_before_ocr_assets() {
        let backup = tempfile::tempdir().unwrap();
        let dir = backup.path().join(DATA_DIR);
        fs::create_dir(&dir).unwrap();
        let name = "lantern-data-2025-01-01.db";
        let conn = Connection::open(dir.join(name)).unwrap();
        Db::run_migrations_up_to(&conn, 27).unwrap();
        assert!(!conn.table_exists(None, c"book_assets").unwrap());
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, created_at, updated_at)
                      VALUES ('a', 'Alpha', 'Author', 'books/a.pdf', 'pdf', 1, 1)",
            [],
        )
        .unwrap();
        drop(conn);
        fs::create_dir(backup.path().join("books")).unwrap();
        fs::write(backup.path().join("books/a.pdf"), b"scan").unwrap();
        let (fresh, restored) = restore_fresh(backup.path(), name);
        assert_eq!(fs::read(fresh.path().join("books/a.pdf")).unwrap(), b"scan");
        assert_eq!(count(&restored.reader(), "books"), 1);
    }

    #[test]
    fn manual_backup_matches_restored_files_during_import() {
        let (library, backup, db) = setup();
        assert!(!auto_enabled(&db));
        insert_book(&db, "a", "Alpha", None);
        let input = library.path().join("Beta.txt");
        fs::write(&input, "A new book.").unwrap();
        let outcome = run_backup(
            &db,
            backup.path(),
            &AtomicBool::new(false),
            &mut |copied, _| {
                if copied == 0 {
                    crate::commands::books::do_import_text(
                        input.to_str().unwrap(),
                        "txt",
                        &db,
                        &crate::sync::writer::SyncWriter::new("dev-a".into()),
                    )
                    .unwrap();
                }
            },
        )
        .unwrap();
        assert!(!outcome.cancelled);
        assert_eq!(outcome.books_unavailable, 0);
        let (fresh, restored) = restore_fresh(backup.path(), &snapshots_in(backup.path())[0]);
        assert_eq!(count(&db.reader(), "books"), 2);
        assert_eq!(count(&restored.reader(), "books"), 1);
        assert_eq!(outcome.books_backed_up, 1);
        let paths: Vec<String> = restored
            .reader()
            .prepare("SELECT file_path FROM books")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let present = paths
            .iter()
            .filter(|p| fresh.path().join(p).is_file())
            .count();
        assert_eq!(
            present,
            paths.len(),
            "reported {} backed up and zero missing",
            outcome.books_backed_up
        );
    }

    #[test]
    fn automatic_backup_includes_a_mid_pass_import_only_on_rerun() {
        use tauri::Listener;

        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        set_setting(&db, DIR_KEY, backup.path().to_str().unwrap());
        set_setting(&db, AUTO_KEY, "1");
        let app = tauri::test::mock_app();
        let state = LibraryBackup::default();
        app.manage(db.clone());
        app.manage(state.clone());
        let handle = app.handle().clone();
        let dest = backup.path().to_owned();
        let imported = AtomicBool::new(false);
        let (send, first_pass) = std::sync::mpsc::channel();
        let listener = app.listen(CHANGED_EVENT, move |event| {
            let status: serde_json::Value = serde_json::from_str(event.payload()).unwrap();
            if status["copied"] != 0 || status["total"] != 1 {
                return;
            }
            if !imported.swap(true, Ordering::SeqCst) {
                insert_book(&handle.state::<Db>(), "b", "Beta", None);
                schedule_auto_now(&handle);
            } else {
                // The first snapshot is already visible before the rerun copies Beta.
                let books = preview_restore(&dest).unwrap().versions[0].books;
                send.send((books, dest.join("books/b.epub").exists()))
                    .unwrap();
            }
        });
        schedule_auto_now(app.handle());
        wait_for_backup(&state);
        app.unlisten(listener);
        assert_eq!(first_pass.try_recv().unwrap(), (1, false));
        let status = status_of(&db, &state);
        assert_eq!(status.error, None);
        assert_eq!((status.books_backed_up, status.books_unavailable), (2, 0));
        let (fresh, restored) = restore_fresh(backup.path(), &snapshots_in(backup.path())[0]);
        assert_eq!(count(&restored.reader(), "books"), 2);
        assert!(fresh.path().join("books/b.epub").is_file());
    }

    #[test]
    fn a_later_status_always_has_a_higher_revision() {
        let (_library, _backup, db) = setup();
        let state = LibraryBackup::default();
        let first = status_of(&db, &state);
        let second = status_of(&db, &state.clone());
        assert!(first.revision > 0);
        assert!(second.revision > first.revision);
    }

    #[test]
    fn truncated_copy_is_counted_as_unavailable_before_publication() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        run(&db, backup.path()).unwrap();
        insert_book(&db, "b", "Beta", None);
        let outcome = run_backup(
            &db,
            backup.path(),
            &AtomicBool::new(false),
            &mut |copied, _| {
                if copied == 1 {
                    fs::write(backup.path().join("books/b.epub"), b"").unwrap();
                }
            },
        )
        .unwrap();
        assert_eq!((outcome.books_backed_up, outcome.books_unavailable), (1, 1));
        assert_eq!(preview_restore(backup.path()).unwrap().versions[0].books, 2);
    }

    #[test]
    fn missing_book_still_publishes_reading_data_and_records_backup_time() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        insert_book(&db, "b", "Beta", None);
        fs::remove_file(library.path().join("books/b.epub")).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET progress = 0.5 WHERE id = 'b'", [])
            .unwrap();

        let outcome = run(&db, backup.path()).unwrap();
        record_outcome(&db, &outcome).unwrap();
        let status = status_of(&db, &LibraryBackup::default());
        assert!(status.last_at.is_some());
        assert_eq!((status.books_backed_up, status.books_unavailable), (1, 1));
        assert!(backup.path().join("books/a.epub").is_file());
        let manifest: Manifest =
            serde_json::from_slice(&fs::read(backup.path().join(MANIFEST_NAME)).unwrap()).unwrap();
        assert!(manifest.books["b"].files.is_empty());
        let (_fresh, restored) = restore_fresh(backup.path(), &snapshots_in(backup.path())[0]);
        let progress: f64 = restored
            .reader()
            .query_row("SELECT progress FROM books WHERE id = 'b'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(progress, 0.5);
    }

    #[test]
    fn cover_bytes_and_manifest_come_from_the_planned_snapshot() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", Some(b"original"));
        run_backup(
            &db,
            backup.path(),
            &AtomicBool::new(false),
            &mut |copied, _| {
                if copied == 0 {
                    db.conn
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE books SET title = 'Changed', cover_data = ?1 WHERE id = 'a'",
                            params![b"modified"],
                        )
                        .unwrap();
                }
            },
        )
        .unwrap();
        let cover = crate::sync::covers::relative_path("a", b"original");
        assert_eq!(fs::read(backup.path().join(cover)).unwrap(), b"original");
        let manifest: Manifest =
            serde_json::from_slice(&fs::read(backup.path().join(MANIFEST_NAME)).unwrap()).unwrap();
        assert_eq!(manifest.books["a"].title, "Alpha");
    }

    #[test]
    fn copies_books_and_covers_and_writes_manifest() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", Some(b"cover-a"));
        insert_book(&db, "b", "Beta", None);

        let outcome = run(&db, backup.path()).unwrap();
        assert_eq!(outcome.copied, 3);
        assert_eq!(outcome.books_backed_up, 2);
        assert_eq!(outcome.books_unavailable, 0);
        assert_eq!(
            fs::read(backup.path().join("books/a.epub")).unwrap(),
            b"book a"
        );
        let cover = crate::sync::covers::relative_path("a", b"cover-a");
        assert_eq!(fs::read(backup.path().join(&cover)).unwrap(), b"cover-a");

        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(backup.path().join(MANIFEST_NAME)).unwrap()).unwrap();
        assert_eq!(manifest["books"]["a"]["title"], "Alpha");
        assert_eq!(manifest["books"]["a"]["in_library"], true);
    }

    #[test]
    fn second_run_copies_only_new_files() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        assert_eq!(run(&db, backup.path()).unwrap().copied, 1);
        assert_eq!(run(&db, backup.path()).unwrap().copied, 0);
        insert_book(&db, "b", "Beta", None);
        let outcome = run(&db, backup.path()).unwrap();
        assert_eq!(outcome.copied, 1);
        assert_eq!(outcome.books_backed_up, 2);
    }

    #[test]
    fn keeps_a_differing_copy_aside_instead_of_overwriting() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        fs::create_dir_all(backup.path().join("books")).unwrap();
        fs::write(backup.path().join("books/a.epub"), b"bo").unwrap();
        assert_eq!(run(&db, backup.path()).unwrap().copied, 1);
        assert_eq!(
            fs::read(backup.path().join("books/a.epub")).unwrap(),
            b"book a"
        );
        // The differing copy is kept aside, never discarded.
        let kept: Vec<_> = fs::read_dir(backup.path().join("books"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("a.epub.previous-"))
            .collect();
        assert_eq!(kept.len(), 1);
        assert_eq!(
            fs::read(backup.path().join("books").join(&kept[0])).unwrap(),
            b"bo"
        );
    }

    #[test]
    fn unreadable_manifest_is_left_untouched() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        fs::write(backup.path().join(MANIFEST_NAME), b"{ not json").unwrap();
        run(&db, backup.path()).unwrap();
        assert_eq!(
            fs::read(backup.path().join(MANIFEST_NAME)).unwrap(),
            b"{ not json"
        );
    }

    #[test]
    fn deleted_book_stays_in_backup() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        run(&db, backup.path()).unwrap();

        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM books WHERE id = 'a'", [])
            .unwrap();
        fs::remove_file(library.path().join("books/a.epub")).unwrap();
        let outcome = run(&db, backup.path()).unwrap();

        assert_eq!(outcome.books_backed_up, 0);
        assert!(backup.path().join("books/a.epub").is_file());
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(backup.path().join(MANIFEST_NAME)).unwrap()).unwrap();
        assert_eq!(manifest["books"]["a"]["in_library"], false);
        assert_eq!(manifest["books"]["a"]["files"][0], "books/a.epub");
    }

    #[test]
    fn missing_source_file_counts_as_unavailable_not_failure() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        insert_book(&db, "b", "Beta", None);
        fs::remove_file(library.path().join("books/b.epub")).unwrap();
        let outcome = run(&db, backup.path()).unwrap();
        assert_eq!(outcome.books_backed_up, 1);
        assert_eq!(outcome.books_unavailable, 1);
    }

    #[test]
    fn offline_folder_is_reported_and_nothing_is_written() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        let gone = backup.path().join("unplugged");
        let error = run(&db, &gone).unwrap_err();
        assert_eq!(error.to_string(), FOLDER_OFFLINE);
        assert!(!gone.exists());
    }

    #[test]
    fn refuses_a_folder_inside_the_library() {
        let (library, _backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        let inside = library.path().join("my-backup");
        fs::create_dir_all(&inside).unwrap();
        assert_eq!(run(&db, &inside).unwrap_err().to_string(), INSIDE_LIBRARY);
    }

    #[test]
    fn cancel_stops_before_copying() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        let outcome =
            run_backup(&db, backup.path(), &AtomicBool::new(true), &mut |_, _| {}).unwrap();
        assert!(outcome.cancelled);
        assert_eq!(outcome.copied, 0);
        assert!(!backup.path().join("books/a.epub").exists());
    }

    fn snapshots_in(backup: &Path) -> Vec<String> {
        snapshot_names(&backup.join(DATA_DIR))
    }

    fn set_setting(db: &Db, key: &str, value: &str) {
        write_settings(db, &[(key, value.to_string())]).unwrap();
    }

    #[test]
    fn backup_includes_a_data_snapshot_of_the_reading_data() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        set_setting(&db, "probe", "before");
        run(&db, backup.path()).unwrap();

        let names = snapshots_in(backup.path());
        assert_eq!(names.len(), 1);
        let snapshot = open_snapshot(&backup.path().join(DATA_DIR).join(&names[0])).unwrap();
        let title: String = snapshot
            .query_row("SELECT title FROM books WHERE id = 'a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, "Alpha");
        let mode: String = snapshot
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "delete");
        drop(snapshot);
        // Opening it read-only leaves nothing beside it.
        let leftovers: Vec<_> = fs::read_dir(backup.path().join(DATA_DIR))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, names);

        // A second snapshot the same day replaces that day's snapshot. Pin
        // the day to the first snapshot's: a second `run` could land after
        // midnight and rightly write a new day's file.
        let day = snapshot_date(&names[0]).unwrap();
        set_setting(&db, "probe", "after");
        write_data_snapshot_for(&db, backup.path(), day).unwrap();
        let names = snapshots_in(backup.path());
        assert_eq!(names.len(), 1);
        let snapshot = open_snapshot(&backup.path().join(DATA_DIR).join(&names[0])).unwrap();
        let probe: String = snapshot
            .query_row(
                "SELECT value FROM settings WHERE key = 'probe'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(probe, "after");
    }

    #[test]
    fn a_snapshot_on_a_new_day_keeps_the_previous_days() {
        let (_library, backup, db) = setup();
        let today = crate::time::today();
        let yesterday = today.yesterday().unwrap();
        write_data_snapshot_for(&db, backup.path(), yesterday).unwrap();
        write_data_snapshot_for(&db, backup.path(), today).unwrap();
        // This is what the test above saw when its two runs straddled
        // midnight: two snapshots, both correct.
        assert_eq!(snapshots_in(backup.path()).len(), 2);
    }

    #[test]
    fn old_snapshots_are_pruned_to_a_week() {
        let (_library, backup, db) = setup();
        let dir = backup.path().join(DATA_DIR);
        fs::create_dir_all(&dir).unwrap();
        for day in 1..=9 {
            fs::write(
                dir.join(format!("{SNAPSHOT_PREFIX}2020-01-0{day}{SNAPSHOT_SUFFIX}")),
                b"x",
            )
            .unwrap();
        }
        fs::write(dir.join("notes.txt"), b"mine").unwrap();
        run(&db, backup.path()).unwrap();
        let names = snapshots_in(backup.path());
        assert_eq!(names.len(), SNAPSHOTS_KEPT);
        assert!(!names.contains(&format!("{SNAPSHOT_PREFIX}2020-01-03{SNAPSHOT_SUFFIX}")));
        assert!(names.contains(&format!("{SNAPSHOT_PREFIX}2020-01-04{SNAPSHOT_SUFFIX}")));
        // Files that are not snapshots are never touched.
        assert!(dir.join("notes.txt").is_file());
    }

    #[test]
    fn cancelled_backup_writes_no_snapshot() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        run_backup(&db, backup.path(), &AtomicBool::new(true), &mut |_, _| {}).unwrap();
        assert!(snapshots_in(backup.path()).is_empty());
    }

    #[test]
    fn imported_fonts_are_backed_up_and_restored() {
        let (library, backup, db) = setup();
        let font = format!("{}.ttf", "ab".repeat(32));
        fs::write(library.path().join("imported-fonts").join(&font), b"font").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO custom_fonts (id, family_name, file_name, format, file_size, created_at)
                 VALUES ('f', 'Mine', ?1, 'truetype', 4, 1)",
                params![font],
            )
            .unwrap();
        run(&db, backup.path()).unwrap();
        assert_eq!(
            fs::read(backup.path().join("imported-fonts").join(&font)).unwrap(),
            b"font"
        );

        let fresh = tempfile::tempdir().unwrap();
        let fresh_db = Db::init(fresh.path()).unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        prepare_restore(&fresh_db, backup.path(), &name).unwrap();
        assert_eq!(
            fs::read(fresh.path().join("imported-fonts").join(&font)).unwrap(),
            b"font"
        );
    }

    #[test]
    fn preview_lists_versions_with_counts() {
        let (_library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        insert_book(&db, "b", "Beta", None);
        run(&db, backup.path()).unwrap();
        let preview = preview_restore(backup.path()).unwrap();
        assert_eq!(preview.versions.len(), 1);
        let version = &preview.versions[0];
        assert_eq!(version.books, 2);
        assert_eq!(version.highlights, 0);
        assert!(version.saved_at.is_some());
        assert_eq!(
            crate::time::ymd(snapshot_date(&version.name).unwrap()),
            version.date
        );
    }

    #[test]
    fn preview_without_snapshots_says_so() {
        let (_library, backup, db) = setup();
        // A backup made before snapshots existed: books only.
        insert_book(&db, "a", "Alpha", None);
        run(&db, backup.path()).unwrap();
        fs::remove_dir_all(backup.path().join(DATA_DIR)).unwrap();
        assert_eq!(
            preview_restore(backup.path()).unwrap_err().to_string(),
            RESTORE_NO_DATA
        );
    }

    #[test]
    fn snapshot_from_a_newer_lantern_is_refused() {
        let (_library, backup, db) = setup();
        run(&db, backup.path()).unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        let conn = Connection::open(backup.path().join(DATA_DIR).join(&name)).unwrap();
        conn.execute(
            "UPDATE schema_version SET version = ?1",
            params![crate::db::latest_schema_version() + 1],
        )
        .unwrap();
        drop(conn);
        assert_eq!(
            preview_restore(backup.path()).unwrap_err().to_string(),
            RESTORE_TOO_NEW
        );
        let fresh = tempfile::tempdir().unwrap();
        let fresh_db = Db::init(fresh.path()).unwrap();
        assert_eq!(
            prepare_restore(&fresh_db, backup.path(), &name)
                .unwrap_err()
                .to_string(),
            RESTORE_TOO_NEW
        );
    }

    #[test]
    fn restore_brings_books_and_data_back_after_a_reset() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", Some(b"cover-a"));
        set_setting(&db, "probe", "kept");
        run(&db, backup.path()).unwrap();
        drop(db);
        drop(library);

        // A fresh install (or a reset) on another disk.
        let fresh = tempfile::tempdir().unwrap();
        let fresh_db = Db::init(fresh.path()).unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        prepare_restore(&fresh_db, backup.path(), &name).unwrap();
        assert_eq!(
            fs::read(fresh.path().join("books/a.epub")).unwrap(),
            b"book a"
        );
        assert!(crate::restore::staged_path(fresh.path()).is_file());
        drop(fresh_db);

        // The next launch swaps the snapshot in and opens it normally.
        assert!(crate::restore::apply_pending(fresh.path()).unwrap());
        let restored = Db::init(fresh.path()).unwrap();
        let title: String = restored
            .reader()
            .query_row("SELECT title FROM books WHERE id = 'a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, "Alpha");
        assert_eq!(read_setting(&restored, "probe").as_deref(), Some("kept"));
    }

    #[test]
    fn a_damaged_library_restores_without_opening_it() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        run(&db, backup.path()).unwrap();
        drop(db);
        // The book file went with whatever broke the database.
        fs::remove_file(library.path().join("books/a.epub")).unwrap();
        fs::write(
            library.path().join(crate::db::DB_FILE_NAME),
            b"not a database",
        )
        .unwrap();
        for suffix in ["-wal", "-shm"] {
            let _ = fs::remove_file(
                library
                    .path()
                    .join(format!("{}{suffix}", crate::db::DB_FILE_NAME)),
            );
        }
        assert!(Db::init(library.path()).is_err());

        let name = snapshots_in(backup.path()).remove(0);
        prepare_restore_into(library.path(), library.path(), backup.path(), &name).unwrap();
        assert_eq!(
            fs::read(library.path().join("books/a.epub")).unwrap(),
            b"book a"
        );

        assert!(crate::restore::apply_pending(library.path()).unwrap());
        let restored = Db::init(library.path()).unwrap();
        let title: String = restored
            .reader()
            .query_row("SELECT title FROM books WHERE id = 'a'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(title, "Alpha");
    }

    #[test]
    fn restore_keeps_a_book_file_the_library_already_has() {
        let (library, backup, db) = setup();
        insert_book(&db, "a", "Alpha", None);
        run(&db, backup.path()).unwrap();
        fs::write(library.path().join("books/a.epub"), b"local copy").unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        prepare_restore(&db, backup.path(), &name).unwrap();
        assert_eq!(
            fs::read(library.path().join("books/a.epub")).unwrap(),
            b"local copy"
        );
    }

    #[test]
    fn restore_refuses_while_sync_is_on() {
        let (library, backup, db) = setup();
        run(&db, backup.path()).unwrap();
        crate::sync::migration::write_sync_settings(
            library.path(),
            Some(&library.path().join("shared")),
        )
        .unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        assert_eq!(
            prepare_restore(&db, backup.path(), &name)
                .unwrap_err()
                .to_string(),
            RESTORE_SYNC_ON
        );
        assert!(!crate::restore::staged_path(library.path()).exists());
    }

    #[test]
    fn restore_only_takes_snapshot_names() {
        let (_library, backup, db) = setup();
        run(&db, backup.path()).unwrap();
        for name in ["../lantern.db", "lantern-data-../../x.db", "other.db"] {
            assert_eq!(
                prepare_restore(&db, backup.path(), name)
                    .unwrap_err()
                    .to_string(),
                RESTORE_NO_DATA,
                "{name}"
            );
        }
    }

    #[test]
    fn a_damaged_snapshot_is_never_staged() {
        let (library, backup, db) = setup();
        run(&db, backup.path()).unwrap();
        let name = snapshots_in(backup.path()).remove(0);
        fs::write(backup.path().join(DATA_DIR).join(&name), b"not a database").unwrap();
        assert!(prepare_restore(&db, backup.path(), &name).is_err());
        assert!(!crate::restore::staged_path(library.path()).exists());
    }

    #[test]
    fn absent_settings_read_as_defaults() {
        let (_library, _backup, db) = setup();
        let state = LibraryBackup::default();
        let status = status_of(&db, &state);
        assert_eq!(status.dir, None);
        assert!(!status.online);
        assert!(!status.auto);
        assert_eq!(status.last_at, None);
        assert_eq!(status.books_backed_up, 0);
    }

    #[test]
    fn backup_settings_never_sync() {
        for key in [
            DIR_KEY,
            AUTO_KEY,
            LAST_AT_KEY,
            LAST_BOOKS_KEY,
            LAST_UNAVAILABLE_KEY,
        ] {
            assert!(
                !crate::sync::events::is_syncable_setting(false, key),
                "{key}"
            );
        }
    }

    /// Real-app round trip, driven by `scripts/e2e-backup-restore.sh` (and the
    /// manual `e2e-backup-restore` workflow on a macOS runner). Each phase runs
    /// between launches of the built app against the same data dir, so the
    /// reset and the restore are applied by the app's own startup, not here.
    /// Regression: flushing through a read-only handle fails on Windows.
    #[test]
    fn sync_file_flushes_an_existing_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("snapshot.db");
        fs::write(&path, b"data").unwrap();
        sync_file(&path).unwrap();
        assert!(sync_file(&dir.path().join("missing")).is_err());
    }

    #[test]
    #[ignore = "run by scripts/e2e-backup-restore.sh"]
    fn e2e_backup_reset_restore_phase() {
        let phase = std::env::var("LANTERN_E2E_PHASE").expect("LANTERN_E2E_PHASE");
        let dir = PathBuf::from(std::env::var("LANTERN_E2E_DIR").expect("LANTERN_E2E_DIR"));
        let backup =
            PathBuf::from(std::env::var("LANTERN_E2E_BACKUP").expect("LANTERN_E2E_BACKUP"));
        let db = Db::init(&dir).unwrap();
        let count = |table: &str| -> i64 {
            db.reader()
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                    row.get(0)
                })
                .unwrap()
        };
        match phase.as_str() {
            "seed" => {
                assert_eq!(count("books"), 0, "app should start on an empty library");
                let epub = std::env::var("LANTERN_E2E_EPUB").expect("LANTERN_E2E_EPUB");
                let sync = crate::sync::writer::SyncWriter::new("e2e".into());
                let book = crate::commands::books::do_import_epub(&epub, &db, &sync).unwrap();
                let conn = db.conn.lock().unwrap();
                conn.execute(
                    "UPDATE books SET progress = 0.42, current_cfi = 'epubcfi(/6/8!/4/2/1:0)' WHERE id = ?1",
                    params![book.id],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at)
                     VALUES ('e2e-h', ?1, 'epubcfi(/6/8!/4/2,/1:0,/1:20)', 'yellow', 'It is a truth universally acknowledged', 1, 1)",
                    params![book.id],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO notes (id, book_id, anchor_kind, location, selected_text, content, created_at, updated_at)
                     VALUES ('e2e-n', ?1, 'selection', 'epubcfi(/6/8!/4/2,/1:0,/1:20)', 'It is a truth universally acknowledged', 'e2e note', 1, 1)",
                    params![book.id],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO vocab_words (id, book_id, word, definition, created_at, updated_at)
                     VALUES ('e2e-v', ?1, 'acknowledged', 'accepted as true', 1, 1)",
                    params![book.id],
                )
                .unwrap();
                drop(conn);
                write_settings(&db, &[(DIR_KEY, backup.to_string_lossy().into_owned())]).unwrap();
                let outcome =
                    run_backup(&db, &backup, &AtomicBool::new(false), &mut |_, _| {}).unwrap();
                println!("e2e: backed up {outcome:?}");
                assert_eq!(snapshot_names(&backup.join(DATA_DIR)).len(), 1);
                crate::reset::request(&dir).unwrap();
            }
            "after_reset" => {
                assert_eq!(count("books"), 0, "reset should have emptied the library");
                assert_eq!(count("highlights"), 0);
                let preview = preview_restore(&backup).unwrap();
                println!("e2e: restore preview {preview:?}");
                let name = snapshot_names(&backup.join(DATA_DIR)).remove(0);
                prepare_restore(&db, &backup, &name).unwrap();
                assert!(crate::restore::staged_path(&dir).is_file());
            }
            "after_restore" => {
                assert_eq!(count("books"), 1);
                let (title, file_path, progress, cfi): (String, String, f64, String) = db
                    .reader()
                    .query_row(
                        "SELECT title, file_path, progress, current_cfi FROM books",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .unwrap();
                println!("e2e: restored {title} at {file_path}, progress {progress}");
                assert!(title.contains("Pride"), "{title}");
                assert!(
                    db.resolve_path(&file_path).unwrap().is_file(),
                    "book file missing"
                );
                assert!((progress - 0.42).abs() < 1e-9);
                assert_eq!(cfi, "epubcfi(/6/8!/4/2/1:0)");
                let text: String = db
                    .reader()
                    .query_row(
                        "SELECT text_content FROM highlights WHERE id = 'e2e-h'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert!(text.starts_with("It is a truth"));
                let note: String = db
                    .reader()
                    .query_row("SELECT content FROM notes WHERE id = 'e2e-n'", [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!(note, "e2e note");
                let word: String = db
                    .reader()
                    .query_row(
                        "SELECT word FROM vocab_words WHERE id = 'e2e-v'",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(word, "acknowledged");
            }
            other => panic!("unknown phase {other}"),
        }
    }
}
