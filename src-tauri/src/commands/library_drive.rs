//! Adding a book from a WebDAV drive the user keeps books on.
//!
//! Apart from sync in everything but the protocol: its own account
//! ([`ACCOUNT_KEY`]), and it never writes to the drive ([`LibraryDrive`]). The
//! account, address and password together, is one value in `secrets.db`:
//! never synced or backed up, replaced and removed in one step, and wiped by a
//! reset with the rest of the data folder.
//!
//! A chosen book is downloaded to [`TEMP_DIR`], imported like a picked file,
//! and the download is deleted however that went. What the shelf already has
//! is told by the file's content hash ([`SEEN_KEY`] remembers which drive file
//! had which), so it stays right when a book is deleted or replaced.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::watch;

use super::books::{
    import_downloaded_book, is_importable_book_path, source_sha256, ImportBatchResult,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::remote::library::LibraryDrive;
use crate::sync::remote::paths::MAX_BOOK_BYTES;
use crate::sync::remote::store::{ChunkSink, RemoteError};
use crate::LocalDir;

const ACCOUNT_KEY: &str = "library_drive.account";
/// Which drive files were imported, as JSON by path. Kept with the account
/// because it names what the user has on the drive, and goes with it.
const SEEN_KEY: &str = "library_drive.seen";
const TEMP_DIR: &str = "library-drive-tmp";
pub const PROGRESS_EVENT: &str = "library-drive-progress";

/// A cut download goes on from where it stopped this many times in all.
const DOWNLOAD_ATTEMPTS: u32 = 3;
const PROGRESS_EVERY: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DriveAccount {
    pub server_url: String,
    pub username: String,
    /// The user was told that `http://` sends everything unencrypted.
    pub plain_http_accepted: bool,
}

/// What [`ACCOUNT_KEY`] holds. No `Debug`: it has the password.
#[derive(Serialize, Deserialize)]
struct Stored {
    account: DriveAccount,
    password: String,
}

/// A drive file that was imported once: its version then, and its content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Seen {
    fingerprint: String,
    sha256: String,
}

#[derive(Default)]
pub struct LibraryDriveState(Mutex<Current>);

#[derive(Default)]
struct Current {
    /// Counts changes to the account, so that a connection attempt that comes
    /// back after a later one, or after a disconnect, saves nothing.
    changes: u64,
    /// Cancels the download under way, if there is one.
    download: Option<watch::Sender<bool>>,
}

impl Current {
    fn cancel(&self) {
        if let Some(download) = &self.download {
            download.send_replace(true);
        }
    }
}

impl LibraryDriveState {
    fn lock(&self) -> MutexGuard<'_, Current> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn begin_change(&self) -> u64 {
        let mut current = self.lock();
        current.changes += 1;
        current.changes
    }

    /// Run `save` unless another change began after `change`. A download from
    /// the account before is stopped.
    fn finish_change(&self, change: u64, save: impl FnOnce() -> AppResult<()>) -> AppResult<()> {
        let current = self.lock();
        if current.changes != change {
            return Err(code("superseded"));
        }
        current.cancel();
        save()
    }

    fn begin_download(&self) -> AppResult<(Running<'_>, watch::Receiver<bool>)> {
        let mut current = self.lock();
        if current.download.is_some() {
            return Err(code("busy"));
        }
        let (cancel, cancelled) = watch::channel(false);
        current.download = Some(cancel);
        Ok((Running(self), cancelled))
    }
}

/// Frees the place for the next download, also when this one is dropped.
struct Running<'a>(&'a LibraryDriveState);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.lock().download = None;
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct DriveItem {
    pub name: String,
    /// What `library_drive_list` and `library_drive_download` take.
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: Option<String>,
    /// The book on the shelf made from this very file.
    pub book_id: Option<String>,
}

/// `LIBRARY_DRIVE_…`: what the screen turns into a sentence. It never carries
/// an address, a path or the server's words.
fn code(what: &str) -> AppError {
    AppError::Other(format!("LIBRARY_DRIVE_{}", what.to_uppercase()))
}

fn error_code(error: RemoteError) -> AppError {
    match error {
        RemoteError::Forbidden => code("forbidden"),
        RemoteError::Local(error) if error.kind() == ErrorKind::StorageFull => code("disk_full"),
        error => code(error.code()),
    }
}

fn stored(secrets: &Secrets) -> AppResult<Option<Stored>> {
    Ok(secrets.get(ACCOUNT_KEY)?.and_then(|value| serde_json::from_str(&value).ok()))
}

fn open_drive(account: &DriveAccount, password: &str) -> AppResult<LibraryDrive> {
    let plain = account.server_url.to_ascii_lowercase().starts_with("http://");
    LibraryDrive::new(&account.server_url, &account.username, password, account.plain_http_accepted)
        .map_err(|error| match error {
            // Perhaps only the user's word is missing; the address is looked at
            // again once it is given.
            RemoteError::Config(_) if plain && !account.plain_http_accepted => code("plain_http"),
            error => error_code(error),
        })
}

fn connected(secrets: &Secrets) -> AppResult<(DriveAccount, LibraryDrive)> {
    let Stored { account, password } = stored(secrets)?.ok_or_else(|| code("not_connected"))?;
    let drive = open_drive(&account, &password)?;
    Ok((account, drive))
}

/// The connected drive, without its password.
#[tauri::command]
pub fn library_drive_status(secrets: State<'_, Secrets>) -> AppResult<Option<DriveAccount>> {
    Ok(stored(&secrets)?.map(|stored| stored.account))
}

/// Look at the address and, only if that works, remember the account in place
/// of the one before.
#[tauri::command]
pub async fn library_drive_connect(
    server_url: String,
    username: String,
    password: String,
    plain_http_accepted: bool,
    secrets: State<'_, Secrets>,
    state: State<'_, LibraryDriveState>,
) -> AppResult<()> {
    let account = DriveAccount {
        server_url: server_url.trim().to_string(),
        username: username.trim().to_string(),
        plain_http_accepted,
    };
    connect(Stored { account, password }, &secrets, &state).await
}

async fn connect(new: Stored, secrets: &Secrets, state: &LibraryDriveState) -> AppResult<()> {
    let change = state.begin_change();
    open_drive(&new.account, &new.password)?.list("").await.map_err(error_code)?;
    let value = serde_json::to_string(&new).map_err(|_| code("config"))?;
    state.finish_change(change, || {
        secrets.set_many(&[(ACCOUNT_KEY, Some(&value)), (SEEN_KEY, None)])
    })
}

/// Also stops a connection attempt under way from being saved.
#[tauri::command]
pub fn library_drive_disconnect(
    secrets: State<'_, Secrets>,
    state: State<'_, LibraryDriveState>,
) -> AppResult<()> {
    disconnect(&secrets, &state)
}

fn disconnect(secrets: &Secrets, state: &LibraryDriveState) -> AppResult<()> {
    let change = state.begin_change();
    state.finish_change(change, || secrets.set_many(&[(ACCOUNT_KEY, None), (SEEN_KEY, None)]))
}

/// The folders and the books Lantern can open directly inside `folder`
/// (`""` is the address itself).
#[tauri::command]
pub async fn library_drive_list(
    folder: String,
    secrets: State<'_, Secrets>,
    db: State<'_, Db>,
) -> AppResult<Vec<DriveItem>> {
    let (_, drive) = connected(&secrets)?;
    list_folder(&drive, &folder, &secrets, &db).await
}

async fn list_folder(
    drive: &LibraryDrive,
    folder: &str,
    secrets: &Secrets,
    db: &Db,
) -> AppResult<Vec<DriveItem>> {
    let entries = drive.list(folder).await.map_err(error_code)?;
    let seen = all_seen(secrets)?;
    let mut items = Vec::new();
    for entry in entries {
        let file = entry.file;
        if !entry.is_dir && !is_importable_book_path(Path::new(&file.name)) {
            continue;
        }
        let path =
            if folder.is_empty() { file.name.clone() } else { format!("{folder}/{}", file.name) };
        let book_id = match seen.get(&path) {
            Some(seen) if !entry.is_dir && seen.fingerprint == file.fingerprint() => {
                book_with_content(db, &seen.sha256)?
            }
            _ => None,
        };
        items.push(DriveItem {
            path,
            is_dir: entry.is_dir,
            size: file.size,
            modified: file.modified,
            book_id,
            name: file.name,
        });
    }
    Ok(items)
}

fn book_with_content(db: &Db, sha256: &str) -> AppResult<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(db
        .reader()
        .query_row(
            "SELECT id FROM books WHERE source_sha256 = ?1 ORDER BY created_at, id LIMIT 1",
            [sha256],
            |row| row.get(0),
        )
        .optional()?)
}

/// Download one book and import it. The result is a file picker's: a new
/// book, one already on the shelf, a question about replacing, or a failure.
#[tauri::command]
pub async fn library_drive_download(
    path: String,
    app: AppHandle,
    db: State<'_, Db>,
    local: State<'_, LocalDir>,
    secrets: State<'_, Secrets>,
    state: State<'_, LibraryDriveState>,
) -> AppResult<ImportBatchResult> {
    // The same question, and the same remembered answer, as a book from iCloud.
    crate::platform::icloud::cellular::enforce(&db)?;
    let (_running, cancelled) = state.begin_download()?;
    let (account, drive) = connected(&secrets)?;
    let report = |received, total| {
        let progress = serde_json::json!({ "path": path, "received": received, "total": total });
        let _ = app.emit(PROGRESS_EVENT, progress);
    };
    let book = download(&drive, &path, &local.0, cancelled, report).await?;

    // The last look at a cancel was as the download ended: this is the import.
    let result = tauri::async_runtime::spawn_blocking(move || {
        let result = import_downloaded_book(&book.file, &app);
        (result, Seen { fingerprint: book.fingerprint.clone(), sha256: book.sha256.clone() })
    });
    let (result, seen) = result.await.map_err(|error| AppError::Other(error.to_string()))?;
    if result.failures.is_empty() {
        if let Err(error) = remember(&state, &secrets, &account, &path, seen) {
            log::warn!("library drive: could not note an imported file: {error}");
        }
    }
    Ok(result)
}

/// Stop the download under way. An import that has begun is let finish.
#[tauri::command]
pub fn library_drive_cancel(state: State<'_, LibraryDriveState>) {
    state.lock().cancel();
}

fn all_seen(secrets: &Secrets) -> AppResult<BTreeMap<String, Seen>> {
    let kept = secrets.get(SEEN_KEY)?;
    Ok(kept.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default())
}

/// Note an imported file, unless the user has left its drive meanwhile.
fn remember(
    state: &LibraryDriveState,
    secrets: &Secrets,
    account: &DriveAccount,
    path: &str,
    seen: Seen,
) -> AppResult<()> {
    let _current = state.lock();
    if stored(secrets)?.is_none_or(|now| now.account != *account) {
        return Ok(());
    }
    let mut all = all_seen(secrets)?;
    all.insert(path.to_string(), seen);
    let value = serde_json::to_string(&all).map_err(|e| AppError::Other(e.to_string()))?;
    secrets.set(SEEN_KEY, &value)
}

/// A downloaded file alone in its folder; both go when this is dropped.
#[derive(Debug)]
struct Downloaded {
    dir: PathBuf,
    file: PathBuf,
    fingerprint: String,
    sha256: String,
}

impl Drop for Downloaded {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.dir) {
            log::warn!("library drive: could not delete a download: {error}");
        }
    }
}

/// Downloads a crash or a kill left behind. Runs at launch, before any new one.
pub fn clean_up(local_dir: &Path) {
    let _ = fs::remove_dir_all(local_dir.join(TEMP_DIR));
}

async fn download(
    drive: &LibraryDrive,
    path: &str,
    local_dir: &Path,
    mut cancelled: watch::Receiver<bool>,
    report: impl Fn(u64, u64) + Send + Sync,
) -> AppResult<Downloaded> {
    let stopped = async move {
        // The sender lives as long as the download, so this ends only on a cancel.
        let _ = cancelled.wait_for(|cancelled| *cancelled).await;
    };
    tokio::select! {
        biased;
        () = stopped => Err(code("cancelled")),
        done = download_whole(drive, path, local_dir, report) => done,
    }
}

async fn download_whole(
    drive: &LibraryDrive,
    path: &str,
    local_dir: &Path,
    report: impl Fn(u64, u64) + Send + Sync,
) -> AppResult<Downloaded> {
    let name = path.rsplit('/').next().unwrap_or_default();
    if !is_importable_book_path(Path::new(name)) {
        return Err(code("not_a_book"));
    }
    let on_drive = drive.stat(path).await.map_err(error_code)?.ok_or_else(|| code("not_found"))?;
    let dir = local_dir.join(TEMP_DIR).join(uuid::Uuid::new_v4().to_string());
    let mut book = Downloaded {
        file: dir.join(local_name(name)),
        fingerprint: on_drive.fingerprint(),
        sha256: String::new(),
        dir,
    };
    let local = |error: std::io::Error| error_code(error.into());
    fs::create_dir_all(&book.dir).map_err(local)?;
    let mut sink = FileSink {
        file: fs::File::create(&book.file).map_err(local)?,
        received: 0,
        total: on_drive.size,
        reported: None,
        report,
    };
    let mut attempt = 1;
    loop {
        let offset = sink.received;
        let got =
            drive.download(path, offset, Some(&book.fingerprint), MAX_BOOK_BYTES, &mut sink).await;
        match got {
            Ok(_) => break,
            Err(RemoteError::Interrupted(_)) if attempt < DOWNLOAD_ATTEMPTS => {
                attempt += 1;
                sink.reported = None;
            }
            Err(error) => return Err(error_code(error)),
        }
    }
    let FileSink { file, received, .. } = sink;
    // On its own thread, so that a cancel is still heard while a large book is
    // written out and hashed. The book goes along and is deleted there.
    let checked = tauri::async_runtime::spawn_blocking(move || {
        file.sync_all().map_err(local)?;
        drop(file);
        // Cut short without a word, or changed since it was looked at.
        if on_drive.size > 0 && received != on_drive.size {
            return Err(code("protocol"));
        }
        // A drive may answer with a page of its own (a sign-in, an expired
        // link) and call that a success.
        if is_web_page(&book.file).map_err(local)? {
            return Err(code("not_a_book"));
        }
        book.sha256 = source_sha256(&book.file)?;
        Ok(book)
    });
    checked.await.map_err(|error| AppError::Other(error.to_string()))?
}

/// A web page under a book's name. For a book that is itself a page only its
/// size can tell.
fn is_web_page(file: &Path) -> std::io::Result<bool> {
    let extension = file.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if extension == "html" || extension == "htm" {
        return Ok(false);
    }
    let mut head = Vec::new();
    fs::File::open(file)?.take(1024).read_to_end(&mut head)?;
    let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
    let head = head.trim_start_matches('\u{feff}').trim_start();
    Ok(head.starts_with("<!doctype html") || head.starts_with("<html"))
}

struct FileSink<R> {
    file: fs::File,
    received: u64,
    total: u64,
    reported: Option<Instant>,
    report: R,
}

impl<R: Fn(u64, u64) + Send + Sync> ChunkSink for FileSink<R> {
    fn write(&mut self, chunk: &[u8]) -> std::io::Result<()> {
        self.file.write_all(chunk)?;
        self.received += chunk.len() as u64;
        if self.received == self.total
            || self.reported.is_none_or(|at| at.elapsed() >= PROGRESS_EVERY)
        {
            self.reported = Some(Instant::now());
            (self.report)(self.received, self.total);
        }
        Ok(())
    }

    fn restart(&mut self) -> std::io::Result<()> {
        use std::io::Seek;
        self.file.set_len(0)?;
        self.file.rewind()?;
        self.received = 0;
        Ok(())
    }
}

/// A name every system takes, close to the drive's: a book without a title of
/// its own is called after its file. `name` ends in one of our extensions.
fn local_name(name: &str) -> String {
    let (stem, extension) = name.rsplit_once('.').unwrap_or((name, "txt"));
    let mut safe = String::new();
    for c in stem.chars() {
        if safe.len() + c.len_utf8() > 150 {
            break;
        }
        safe.push(if c.is_control() || r#"/\:*?"<>|"#.contains(c) { '_' } else { c });
    }
    let safe = safe.trim_matches([' ', '.']);
    // Windows keeps names such as `con.txt` for itself.
    let first = safe.split('.').next().unwrap_or("").trim_end().to_ascii_lowercase();
    let device = matches!(first.as_str(), "con" | "prn" | "aux" | "nul")
        || first.len() == 4
            && (first.starts_with("com") || first.starts_with("lpt"))
            && first.ends_with(|c: char| c.is_ascii_digit());
    let mark = if safe.is_empty() || device { "_" } else { "" };
    format!("{mark}{safe}.{extension}")
}

#[cfg(test)]
#[path = "library_drive_tests.rs"]
mod tests;
