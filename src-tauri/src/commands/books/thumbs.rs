//! Cover thumbnails: a small local file per cover, which the library shelf
//! loads by address instead of receiving every cover inline.
//!
//! The thumbnail is a cache. It lives in the app's local data directory, never
//! in the sync container and never in a backup, and any one of them can be
//! regenerated for free from `books.cover_data`. Its name is derived from the
//! book's id and its `cover_path` (which already carries the cover's hash), so
//! no column records it and a changed cover gets a new address.
//!
//! Every place a cover is written — import, a changed cover, a cover that
//! arrives through sync — goes through [`write`]. A book whose thumbnail is
//! missing (imported on another device, or the cache was cleared) shows its
//! title until [`schedule_backfill`] fills the gap in the background.
use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

use super::*;
use crate::background_jobs::{BackgroundJobs, JobKind, Priority, ALL_BOOKS};

/// Directory under the local data dir. Inside `$APPDATA`, which is the asset
/// protocol's scope, so the webview can load the files by address.
pub(crate) const THUMB_DIR: &str = "cover-thumbs";

/// Longest edge of a thumbnail. The largest place a cover is drawn is 134 CSS
/// px tall, so this covers 3× and 4× screens with room to spare.
pub(crate) const THUMB_MAX_EDGE: u32 = 540;

const THUMB_JPEG_QUALITY: u8 = 70;

/// Event the shelf listens to: `[{ id, path }]` for thumbnails a background
/// backfill just wrote.
pub(crate) const THUMBS_READY_EVENT: &str = "cover-thumbs-ready";

/// Whether the row names a cover. `cover_path` is set for every cover written
/// since covers moved to hashed files; `"none"` marks a removed one.
pub(crate) fn has_cover(cover_path: Option<&str>) -> bool {
    cover_path.is_some_and(|path| !path.is_empty() && path != "none")
}

fn stem(book_id: &str, cover_path: &str) -> String {
    let digest = Sha256::digest(cover_path.as_bytes());
    let key: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("{book_id}.{key}")
}

fn thumb_dir(local_dir: &Path) -> PathBuf {
    local_dir.join(THUMB_DIR)
}

/// The thumbnail on disk for this cover, if one has been written.
pub(crate) fn existing(local_dir: &Path, book_id: &str, cover_path: &str) -> Option<PathBuf> {
    let dir = thumb_dir(local_dir);
    let stem = stem(book_id, cover_path);
    ["jpg", "svg"]
        .into_iter()
        .map(|ext| dir.join(format!("{stem}.{ext}")))
        .find(|path| path.is_file())
}

pub(crate) fn is_svg(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(head);
    let text = text.trim_start_matches('\u{feff}').trim_start();
    (text.starts_with("<?xml") || text.starts_with("<svg") || text.starts_with("<!--"))
        && text.contains("<svg")
}

/// The thumbnail bytes and their file extension. A raster cover becomes a
/// small JPEG; an SVG is kept as it is (it is already small, and the `.svg`
/// extension makes the asset protocol label it correctly). `None` for bytes
/// no decoder understands — the shelf then shows the title.
pub(crate) fn render(bytes: &[u8]) -> Option<(Vec<u8>, &'static str)> {
    if bytes.is_empty() {
        return None;
    }
    if is_svg(bytes) {
        return Some((bytes.to_vec(), "svg"));
    }
    if mutate::is_hevc_heif(bytes) {
        return mutate::heic_jpeg(bytes, THUMB_MAX_EDGE).map(|jpeg| (jpeg, "jpg"));
    }
    let format = image::guess_format(bytes).ok()?;
    let rgba = mutate::decode_raster(bytes, format, THUMB_MAX_EDGE)?.to_rgba8();
    mutate::rgba_over_white_jpeg(
        rgba.width(),
        rgba.height(),
        rgba.as_raw(),
        THUMB_JPEG_QUALITY,
    )
    .map(|jpeg| (jpeg, "jpg"))
}

/// Write the thumbnail for this cover and drop any older one of the same book.
/// Returns the file's absolute path, or `None` when the bytes don't decode.
pub(crate) fn write(
    local_dir: &Path,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
) -> AppResult<Option<PathBuf>> {
    write_replacing(local_dir, book_id, cover_path, bytes, None)
}

/// Write a thumbnail and remove the exact thumbnail names for the previous
/// cover. Stale names from older versions are handled by `sweep_stale` once
/// per ingest batch.
pub(crate) fn write_replacing(
    local_dir: &Path,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
    previous_cover_path: Option<&str>,
) -> AppResult<Option<PathBuf>> {
    // Decode and scale before taking the lock: only the file swap needs it,
    // and several queued backfills may render at once.
    let Some((thumb, ext)) = render(bytes) else {
        return Ok(None);
    };
    let _fs_lock = THUMB_FS_LOCK
        .lock()
        .map_err(|_| AppError::Other("thumbnail filesystem lock poisoned".into()))?;
    let dir = thumb_dir(local_dir);
    fs::create_dir_all(&dir)?;
    let stem = stem(book_id, cover_path);
    let path = dir.join(format!("{stem}.{ext}"));
    let mut temporary = tempfile::NamedTempFile::new_in(&dir)?;
    temporary.write_all(&thumb)?;
    temporary.persist(&path).map_err(|error| error.error)?;
    if let Some(previous) = previous_cover_path.filter(|path| *path != cover_path) {
        remove_named(&dir, book_id, previous);
    }
    Ok(Some(path))
}

fn remove_named(dir: &Path, book_id: &str, cover_path: &str) {
    let stem = stem(book_id, cover_path);
    for ext in ["jpg", "svg"] {
        let _ = fs::remove_file(dir.join(format!("{stem}.{ext}")));
    }
}

/// Remove every thumbnail of this book (the book was deleted).
pub(crate) fn remove(local_dir: &Path, book_id: &str) {
    remove_others(&thumb_dir(local_dir), book_id, None);
}

fn remove_others(dir: &Path, book_id: &str, keep: Option<&Path>) {
    let prefix = format!("{book_id}.");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let ours = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(&prefix));
        if ours && Some(path.as_path()) != keep {
            let _ = fs::remove_file(path);
        }
    }
}

/// Write the thumbnail for a cover that was just stored, logging instead of
/// failing: the cover itself is saved, and a missing thumbnail is backfilled.
pub(crate) fn write_logged(
    db: &Db,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
) -> Option<String> {
    let result = db
        .local_data_dir()
        .and_then(|local_dir| write(&local_dir, book_id, cover_path, bytes));
    match result {
        Ok(path) => path.map(|path| path.to_string_lossy().into_owned()),
        Err(error) => {
            log::warn!("covers: thumbnail for {book_id} not written: {error}");
            None
        }
    }
}

pub(crate) fn write_logged_replacing(
    db: &Db,
    book_id: &str,
    cover_path: &str,
    bytes: &[u8],
    previous_cover_path: Option<&str>,
) -> Option<String> {
    let result = db.local_data_dir().and_then(|local_dir| {
        write_replacing(&local_dir, book_id, cover_path, bytes, previous_cover_path)
    });
    match result {
        Ok(path) => path.map(|path| path.to_string_lossy().into_owned()),
        Err(error) => {
            log::warn!("covers: thumbnail for {book_id} not written: {error}");
            None
        }
    }
}

/// Remove stale thumbnail names once after a cover ingest batch. The directory
/// is scanned exactly once, regardless of the number of books in the batch.
pub(crate) fn sweep_stale(local_dir: &Path, db: &Db) {
    sweep_stale_since(local_dir, db, SystemTime::now());
}

fn sweep_stale_since(local_dir: &Path, db: &Db, started_at: SystemTime) {
    let Ok(_fs_lock) = THUMB_FS_LOCK.lock() else {
        return;
    };
    let expected: HashSet<String> = {
        let conn = db.reader();
        let Ok(mut statement) = conn.prepare(
            "SELECT id, cover_path FROM books WHERE cover_path IS NOT NULL AND cover_path != 'none'",
        ) else {
            return;
        };
        let Ok(rows) = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        }) else {
            return;
        };
        let mut names = HashSet::new();
        for (id, cover_path) in rows.flatten() {
            let stem = stem(&id, &cover_path);
            names.insert(format!("{stem}.jpg"));
            names.insert(format!("{stem}.svg"));
        }
        names
    };
    let dir = thumb_dir(local_dir);
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_file()
            && fs::metadata(&path)
                .and_then(|metadata| metadata.modified())
                .is_ok_and(|modified| modified < started_at)
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| !expected.contains(name))
        {
            let _ = fs::remove_file(path);
        }
    }
}

/// Fill in `cover_thumb` for listed books from what is on disk (one `stat`
/// each, no image work). Must run while `cover_path` is still relative.
/// Returns the ids that have a cover but no thumbnail yet.
pub(crate) fn attach(books: &mut [Book], db: &Db) -> Vec<String> {
    let Ok(local_dir) = db.local_data_dir() else {
        return Vec::new();
    };
    let mut missing = Vec::new();
    for book in books {
        let Some(cover_path) = book.cover_path.as_deref().filter(|p| has_cover(Some(p))) else {
            continue;
        };
        match existing(&local_dir, &book.id, cover_path) {
            Some(path) => book.cover_thumb = Some(path.to_string_lossy().into_owned()),
            None => missing.push(book.id.clone()),
        }
    }
    missing
}

/// Ids being backfilled or already tried this run, so a shelf that lists the
/// same book again neither queues it twice nor retries a cover that does not
/// decode on every refresh.
static TRIED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));
static THUMB_FS_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Serialize, Clone, Debug, PartialEq)]
pub(crate) struct ThumbReady {
    pub id: String,
    pub path: String,
}

/// What a backfill of one book came to.
#[derive(Debug, PartialEq)]
pub(crate) enum Backfill {
    Ready(ThumbReady),
    /// The cover bytes have not arrived yet (sync delivers them later, and
    /// ingest then writes the thumbnail itself), or the cover was removed.
    NoBytes,
    /// The bytes are there and no decoder understands them.
    Undecodable,
}

/// Generate the thumbnail of one book from its stored cover.
pub(crate) fn backfill_one(db: &Db, book_id: &str) -> Backfill {
    let row: Option<(Option<String>, Option<Vec<u8>>)> = db
        .reader()
        .query_row(
            "SELECT cover_path, cover_data FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok();
    let Some((Some(cover_path), Some(bytes))) = row else {
        return Backfill::NoBytes;
    };
    if !has_cover(Some(&cover_path)) || bytes.is_empty() {
        return Backfill::NoBytes;
    }
    match write_logged(db, book_id, &cover_path, &bytes) {
        Some(path) => Backfill::Ready(ThumbReady {
            id: book_id.to_string(),
            path,
        }),
        None => Backfill::Undecodable,
    }
}

/// Queue a backfill for each of these books and tell the shelf about each
/// thumbnail that was written. The books are on screen, so they go in the
/// waiting tier, ahead of import follow-up work.
pub(crate) fn schedule_backfill<R: tauri::Runtime>(app: &AppHandle<R>, ids: Vec<String>) {
    queue_backfill(app, ids, Priority::Waiting);
}

fn queue_backfill<R: tauri::Runtime>(app: &AppHandle<R>, ids: Vec<String>, priority: Priority) {
    if ids.is_empty() {
        return;
    }
    let jobs = app.state::<BackgroundJobs>().inner().clone();
    for id in ids {
        let app = app.clone();
        let book_id = id.clone();
        jobs.submit(JobKind::Thumbnail, &id, priority, move || {
            if let Some(thumb) = backfill_claimed(&app.state::<Db>(), &book_id) {
                let _ = app.emit(THUMBS_READY_EVENT, vec![thumb]);
            }
        });
    }
}

/// Claim `book_id` for this run and backfill it. `None` when another job
/// already claimed it or nothing was written.
fn backfill_claimed(db: &Db, book_id: &str) -> Option<ThumbReady> {
    let claimed = TRIED
        .lock()
        .is_ok_and(|mut tried| tried.insert(book_id.to_string()));
    if !claimed {
        return None;
    }
    match backfill_one(db, book_id) {
        Backfill::Ready(thumb) => Some(thumb),
        // Let a later listing try again once the bytes are there.
        Backfill::NoBytes => {
            if let Ok(mut tried) = TRIED.lock() {
                tried.remove(book_id);
            }
            None
        }
        // Not retried this run: the shelf keeps showing the title.
        Backfill::Undecodable => None,
    }
}

/// Books whose cover bytes are stored but whose thumbnail file is missing.
fn books_missing_thumbnails(db: &Db) -> Vec<String> {
    let Ok(local_dir) = db.local_data_dir() else {
        return Vec::new();
    };
    let rows: Vec<(String, String)> = {
        let conn = db.reader();
        let Ok(mut statement) = conn.prepare(
            "SELECT id, cover_path FROM books WHERE cover_path IS NOT NULL AND cover_path != 'none'
                 AND cover_data IS NOT NULL AND LENGTH(cover_data) > 0",
        ) else {
            return Vec::new();
        };
        let Ok(rows) = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))) else {
            return Vec::new();
        };
        rows.flatten().collect()
    };
    rows.into_iter()
        .filter(|(id, cover_path)| existing(&local_dir, id, cover_path).is_none())
        .map(|(id, _)| id)
        .collect()
}

/// Queue every missing thumbnail after transfer has made cover bytes durable.
/// The scan is itself a queued job, and the books it finds wait in the batch
/// tier, so a book the shelf asks for meanwhile still goes first.
pub(crate) fn schedule_backfill_all<R: tauri::Runtime>(app: &AppHandle<R>) {
    let jobs = app.state::<BackgroundJobs>().inner().clone();
    let app = app.clone();
    jobs.submit(
        JobKind::ThumbnailScan,
        ALL_BOOKS,
        Priority::Batch,
        move || {
            let ids = books_missing_thumbnails(&app.state::<Db>());
            queue_backfill(&app, ids, Priority::Batch);
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::writer::SyncWriter;
    use tauri::Listener;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn encode(width: u32, height: u32, format: image::ImageFormat) -> Vec<u8> {
        let image = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x + y) % 239) as u8])
        });
        let mut bytes = Vec::new();
        image::DynamicImage::ImageRgb8(image)
            .write_to(&mut std::io::Cursor::new(&mut bytes), format)
            .unwrap();
        bytes
    }

    fn jpeg_size(bytes: &[u8]) -> (u32, u32) {
        image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg)
            .unwrap()
            .to_rgb8()
            .dimensions()
    }

    const SVG: &[u8] = br#"<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="teal"/></svg>"#;

    #[test]
    fn jpeg_png_and_webp_covers_become_small_jpegs() {
        for format in [
            image::ImageFormat::Jpeg,
            image::ImageFormat::Png,
            image::ImageFormat::WebP,
        ] {
            let cover = encode(1400, 2100, format);
            let (thumb, ext) = render(&cover).unwrap_or_else(|| panic!("{format:?}"));
            assert_eq!(ext, "jpg", "{format:?}");
            assert_eq!(jpeg_size(&thumb), (360, THUMB_MAX_EDGE), "{format:?}");
            assert!(thumb.len() < 64 * 1024, "{format:?}: {} bytes", thumb.len());
        }
        // The shipped fixtures (tiny PNG and WebP) decode the same way.
        for fixture in [
            &include_bytes!("../../../tests/fixtures/covers/cover.png")[..],
            &include_bytes!("../../../tests/fixtures/covers/cover.webp")[..],
        ] {
            let (thumb, _) = render(fixture).unwrap();
            assert_eq!(jpeg_size(&thumb), (6, 4));
        }
    }

    #[test]
    fn svg_cover_is_kept_as_svg() {
        assert_eq!(render(SVG), Some((SVG.to_vec(), "svg")));
        assert!(is_svg(b"\xEF\xBB\xBF  <svg viewBox='0 0 1 1'></svg>"));
        assert!(!is_svg(b"<html><body>not a picture</body></html>"));
        // The inline fallback labels it correctly too.
        assert!(super::super::query::cover_blob_to_data_uri(SVG).starts_with("data:image/svg+xml;"));
    }

    #[test]
    fn broken_cover_gives_no_thumbnail() {
        assert_eq!(render(b""), None);
        assert_eq!(render(b"definitely not an image"), None);
        let mut truncated = encode(200, 300, image::ImageFormat::Png);
        truncated.truncate(60);
        assert_eq!(render(&truncated), None);
        let dir = TempDir::new().unwrap();
        assert!(write(dir.path(), "b1", "covers/b1.x.img", b"junk")
            .unwrap()
            .is_none());
    }

    #[test]
    fn a_new_cover_replaces_the_old_thumbnail_and_delete_removes_it() {
        let dir = TempDir::new().unwrap();
        let first = write(dir.path(), "b1", "covers/b1.aaa.img", SVG)
            .unwrap()
            .unwrap();
        let png = encode(30, 40, image::ImageFormat::Png);
        let second = write_replacing(
            dir.path(),
            "b1",
            "covers/b1.bbb.img",
            &png,
            Some("covers/b1.aaa.img"),
        )
        .unwrap()
        .unwrap();
        let other = write(dir.path(), "b10", "covers/b10.aaa.img", SVG)
            .unwrap()
            .unwrap();
        assert_ne!(first, second);
        assert!(!first.exists());
        assert_eq!(
            existing(dir.path(), "b1", "covers/b1.bbb.img"),
            Some(second.clone())
        );
        assert_eq!(existing(dir.path(), "b1", "covers/b1.aaa.img"), None);
        remove(dir.path(), "b1");
        assert!(!second.exists());
        assert!(other.exists(), "another book's thumbnail is left alone");
    }

    #[test]
    fn stale_sweep_removes_only_names_not_owned_by_current_covers() {
        let (dir, db) = setup();
        let cover = encode(30, 40, image::ImageFormat::Png);
        let current = insert_with_cover(&db, "b1", &cover, 1);
        let other_cover = SVG.to_vec();
        let other_path = insert_with_cover(&db, "b2", &other_cover, 2);
        let keep = write(dir.path(), "b1", &current, &cover).unwrap().unwrap();
        let other = write(dir.path(), "b2", &other_path, SVG).unwrap().unwrap();
        let stale = write(dir.path(), "b1", "covers/b1.old.img", SVG)
            .unwrap()
            .unwrap();
        let started = SystemTime::now();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let fresh = write(dir.path(), "b3", "covers/b3.fresh.img", SVG)
            .unwrap()
            .unwrap();

        sweep_stale_since(dir.path(), &db, started);

        assert!(keep.exists());
        assert!(other.exists());
        assert!(!stale.exists());
        assert!(
            fresh.exists(),
            "a file created during the sweep is preserved"
        );
    }

    #[test]
    fn imported_cover_over_2048_pixels_is_scaled_down() {
        let big = encode(3000, 1500, image::ImageFormat::Png);
        let limited = mutate::limit_imported_cover(big);
        assert_eq!(jpeg_size(&limited), (2048, 1024));

        let small = encode(1300, 1950, image::ImageFormat::Jpeg);
        assert_eq!(
            mutate::limit_imported_cover(small.clone()),
            small,
            "kept byte for byte"
        );
        assert_eq!(mutate::limit_imported_cover(SVG.to_vec()), SVG.to_vec());
        assert_eq!(
            mutate::limit_imported_cover(b"junk".to_vec()),
            b"junk".to_vec()
        );
    }

    #[test]
    fn imported_book_gets_a_thumbnail() {
        let (dir, db) = setup();
        let pdf = dir.path().join("fixture.pdf");
        super::super::tests::write_fixture_pdf(&pdf);
        let sync = SyncWriter::new("dev-A".into());
        let book = do_import_pdf(pdf.to_str().unwrap(), &db, &sync).unwrap();
        assert!(book.has_cover);
        let thumb = PathBuf::from(book.cover_thumb.expect("thumbnail written on import"));
        assert!(thumb.starts_with(dir.path().join(THUMB_DIR)));
        assert!(thumb.is_file());
    }

    fn insert_with_cover(db: &Db, id: &str, cover: &[u8], updated_at: i64) -> String {
        let cover_path = crate::sync::covers::relative_path(id, cover);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at, cover_path, cover_data)
                 VALUES (?1, ?1, 'A', 'books/x.epub', 'epub', 'unread', 0, ?2, ?2, ?3, ?4)",
                params![id, updated_at, cover_path, cover],
            )
            .unwrap();
        cover_path
    }

    #[test]
    fn cover_received_through_sync_gets_a_thumbnail() {
        let (dir, db) = setup();
        let cover = encode(800, 1200, image::ImageFormat::Jpeg);
        let cover_path = crate::sync::covers::relative_path("b1", &cover);
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at, cover_path)
                 VALUES ('b1', 'T', 'A', 'books/x.epub', 'epub', 'unread', 0, 1, 1, ?1)",
                params![cover_path],
            )
            .unwrap();
        crate::sync::covers::publish(&dir.path().join(&cover_path), &cover).unwrap();

        assert_eq!(crate::sync::covers::ingest(dir.path(), &db), 1);
        let thumb = existing(dir.path(), "b1", &cover_path).expect("thumbnail after ingest");
        assert_eq!(jpeg_size(&fs::read(thumb).unwrap()), (360, THUMB_MAX_EDGE));
    }

    #[test]
    fn missing_thumbnail_is_reported_then_backfilled() {
        let (dir, db) = setup();
        let cover = encode(600, 900, image::ImageFormat::Png);
        let cover_path = insert_with_cover(&db, "b1", &cover, 1);
        insert_with_cover(&db, "b2", b"not an image", 2);

        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        let b1 = page.books.iter().find(|b| b.id == "b1").unwrap();
        assert!(b1.has_cover);
        assert_eq!(b1.cover_thumb, None, "placeholder until the backfill runs");
        assert!(b1.cover_data.is_none());

        let mut books = query::query_books_sorted(&db, None, None, None, None, 20, false, false)
            .unwrap()
            .books;
        let mut missing = attach(&mut books, &db);
        missing.sort();
        assert_eq!(missing, ["b1", "b2"]);

        let Backfill::Ready(ready) = backfill_one(&db, "b1") else {
            panic!("b1 should backfill");
        };
        assert_eq!(backfill_one(&db, "b2"), Backfill::Undecodable);
        assert_eq!(backfill_one(&db, "nope"), Backfill::NoBytes);
        assert_eq!(
            existing(dir.path(), "b1", &cover_path).map(|p| p.to_string_lossy().into_owned()),
            Some(ready.path.clone())
        );

        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        let b1 = page.books.iter().find(|b| b.id == "b1").unwrap();
        assert_eq!(b1.cover_thumb.as_deref(), Some(ready.path.as_str()));
    }

    /// Backfill runs on the shared job queue: a transfer's scan finds every
    /// missing thumbnail, a book the shelf asks for meanwhile is not done
    /// twice, and the shelf hears about each one written.
    #[test]
    fn backfill_runs_through_the_job_queue() {
        let (dir, db) = setup();
        let cover = encode(600, 900, image::ImageFormat::Png);
        let p1 = insert_with_cover(&db, "queue-b1", &cover, 1);
        let p2 = insert_with_cover(&db, "queue-b2", &cover, 2);
        insert_with_cover(&db, "queue-b3", b"not an image", 3);

        let jobs = BackgroundJobs::new(1);
        let app = tauri::test::mock_app();
        assert!(app.manage(db.clone()));
        assert!(app.manage(jobs.clone()));
        let ready = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let captured = std::sync::Arc::clone(&ready);
        app.listen(THUMBS_READY_EVENT, move |event| {
            let thumbs: Vec<serde_json::Value> = serde_json::from_str(event.payload()).unwrap();
            for thumb in thumbs {
                captured
                    .lock()
                    .unwrap()
                    .push(thumb["id"].as_str().unwrap().to_string());
            }
        });

        // Hold the only worker so both requests are queued before any runs.
        let (release, hold) = std::sync::mpsc::channel::<()>();
        jobs.submit(JobKind::Index, "blocker", Priority::Waiting, move || {
            let _ = hold.recv();
        });
        schedule_backfill_all(app.handle());
        schedule_backfill(app.handle(), vec!["queue-b1".to_string()]);
        schedule_backfill(app.handle(), vec!["queue-b1".to_string()]);
        release.send(()).unwrap();
        jobs.wait_idle();

        let mut ids = ready.lock().unwrap().clone();
        ids.retain(|id| id.starts_with("queue-"));
        ids.sort();
        assert_eq!(
            ids,
            ["queue-b1", "queue-b2"],
            "each written once, b3 undecodable"
        );
        assert!(existing(dir.path(), "queue-b1", &p1).is_some());
        assert!(existing(dir.path(), "queue-b2", &p2).is_some());
    }

    /// Hard gate (perf package 2): a page of the shelf no longer carries cover
    /// bytes. 300 books with 300 KB covers; one 20-book page must stay under
    /// 100 KB of JSON (it was about 8 MB with covers inline).
    #[test]
    fn list_books_page_stays_small_with_large_covers() {
        let (_dir, db) = setup();
        let cover: Vec<u8> = (0..300_000u32).map(|b| (b * 7) as u8).collect();
        for i in 0..300 {
            let mut bytes = cover.clone();
            bytes.extend_from_slice(&(i as u32).to_le_bytes());
            insert_with_cover(&db, &format!("book-{i:04}"), &bytes, 1_000 + i);
        }
        let page =
            query::list_books_page(&db, None, None, None, None, 20, false, false, None).unwrap();
        assert_eq!(page.books.len(), 20);
        assert!(page
            .books
            .iter()
            .all(|b| b.has_cover && b.cover_data.is_none()));
        let json = serde_json::to_vec(&page).unwrap();
        assert!(
            json.len() <= 100 * 1024,
            "list_books page is {} bytes",
            json.len()
        );

        let lite = query::query_books_lite(&db, None, None, None, 500).unwrap();
        assert!(lite.iter().all(|b| b.has_cover && b.cover_data.is_none()));

        // The fallback still returns the covers inline.
        let full =
            query::list_books_page(&db, None, None, None, None, 20, false, true, None).unwrap();
        assert!(full.books.iter().all(|b| b
            .cover_data
            .as_deref()
            .is_some_and(|uri| uri.starts_with("data:"))));
    }
}
