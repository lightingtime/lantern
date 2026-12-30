//! Fills in `source_sha256` for books imported before Lantern kept it
//! (migration 018), so that the same file opened or imported again is found
//! on the shelf for them too (`import::do_import_from_path`), instead of
//! coming in as a second copy.
//!
//! With sync repair enabled, guarded repair also resumes text and converted
//! books after the source hash commits. The legacy path below is unchanged.
//!
//! - **EPUB and PDF only.** A book Lantern prepares (a TXT made readable, a
//!   MOBI converted) ties its preparation to this hash, and a changed hash
//!   would start it over; the oldest books are EPUB and PDF anyway (text books
//!   came with migration 020, after the hash).
//! - **The hash nobody else sees change.** It is of the book's own copy of
//!   the file it was imported from (`source_file_path`, else `file_path`),
//!   which is the file the AI index and the difficulty count already hash for
//!   a book without one (`ai::grounding::source`), so neither finds its book
//!   changed.
//! - **No lock held while hashing.** The pending list is read and let go,
//!   each file is hashed with no lock held, and each hash is one short write
//!   that only fills an empty column: a hash that arrived meanwhile stays.
//! - **Only files that are here.** An iCloud file not downloaded, or a book
//!   the cloud drive has not brought down, is skipped, never downloaded for
//!   this (`icloud::file_readability` asks before it reads).
//! - **This device only.** No sync event and no `updated_at` change: every
//!   device hashes its own copy, which is the same bytes, and the shelf's
//!   order does not move. A peer's snapshot that still has no hash empties
//!   the column again; the next launch fills it in again.
//! - **Resumable with no bookkeeping.** The pending set is the books still
//!   without a hash, so a run cut short loses nothing.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use rusqlite::params;

use super::format::source_sha256;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::icloud;
use crate::sync::merge::book_source::{self, Evidence, Observed};

/// How long after launch the run starts. Startup is busy enough (migrations,
/// the library, sync); nothing here is urgent.
const STARTUP_DELAY: Duration = Duration::from_secs(30);

/// Pause between two books, so a large backlog reads as steady background
/// work rather than a burst of disk reads.
const BOOK_PAUSE: Duration = Duration::from_millis(100);

/// One run at a time, process-wide.
static RUNNING: AtomicBool = AtomicBool::new(false);

/// A book without a hash, and its own copy of its file (relative).
struct Pending {
    id: String,
    file: String,
}

/// Include deferred preparation sources only during guarded repair.
fn pending(db: &Db, repair: bool) -> AppResult<Vec<Pending>> {
    let conn = db.reader();
    let mut statement = conn.prepare(
        "SELECT id, COALESCE(source_file_path, file_path) FROM books
         WHERE (source_sha256 IS NULL
           AND LOWER(COALESCE(source_format, format)) IN ('epub', 'pdf')
           AND LOWER(COALESCE(render_format, source_format, format)) IN ('epub', 'pdf'))
           OR (?1 AND source_sha256 IS NULL AND source_quality IN ('legacy', 'provisional'))
         ORDER BY created_at, id",
    )?;
    let rows = statement.query_map([repair], |row| {
        Ok(Pending {
            id: row.get(0)?,
            file: row.get(1)?,
        })
    })?;
    rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
}

/// The hash of the book's file, or `None` when it is not here to read.
fn hash_if_here(db: &Db, book: &Pending) -> Option<String> {
    let path = db.resolve_path(&book.file).ok()?;
    if icloud::file_readability(&path) != icloud::FileAvailability::Available {
        return None;
    }
    source_sha256(&path)
        .inspect_err(|error| log::debug!("source hashes: {} not read: {error}", book.id))
        .ok()
}

/// Hashes every pending book whose file is here, `pause` apart, and returns
/// how many it filled in.
#[cfg(test)]
pub(crate) fn run(db: &Db, pause: Duration) -> AppResult<usize> {
    run_with_delivery(db, pause, crate::sync::SYNC_REPAIR_ENABLED, |_| {})
}

fn run_with_delivery(
    db: &Db,
    pause: Duration,
    repair: bool,
    delivered: impl Fn(&str),
) -> AppResult<usize> {
    let mut filled = 0;
    for (index, book) in pending(db, repair)?.iter().enumerate() {
        if index > 0 {
            std::thread::sleep(pause);
        }
        if repair {
            if repair_one(db, &book.id)? {
                filled += 1;
                delivered(&book.id);
            }
            continue;
        }
        let Some(sha256) = hash_if_here(db, book) else {
            continue;
        };
        let conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        filled += conn.execute(
            "UPDATE books SET source_sha256 = ?1 WHERE id = ?2 AND source_sha256 IS NULL",
            params![sha256, book.id],
        )?;
    }
    Ok(filled)
}

/// A replacement needs independent source evidence, even after file delivery.
pub(super) fn repair_one(db: &Db, id: &str) -> AppResult<bool> {
    let Some(seen) = book_source::load(&db.reader(), id)? else {
        return Ok(false);
    };
    repair_observed(db, id, seen)
}

pub(super) fn repair_observed(db: &Db, id: &str, seen: Observed) -> AppResult<bool> {
    let source = &seen.source;
    if seen.quality != "legacy"
        || source.source_sha256.is_some()
        || source.validate_replacement().is_err()
    {
        return Ok(false);
    }
    let path = db.resolve_path(&source.file_path)?;
    if icloud::file_readability(&path) != icloud::FileAvailability::Available {
        return Ok(false);
    }
    let Ok(hash) = source_sha256(&path) else {
        return Ok(false);
    };
    commit_hash(db, id, seen, hash)
}

/// A competing probe may have completed exactly the legacy row we observed.
pub(super) fn verified_completion(db: &Db, seen: &Observed, current: &Observed) -> AppResult<bool> {
    if seen.quality != "legacy"
        || seen.source.source_sha256.is_some()
        || current.quality != "complete"
        || seen.clock != current.clock
        || seen.source.validate_replacement().is_err()
    {
        return Ok(false);
    }
    let Some(hash) = current.source.source_sha256.as_ref() else {
        return Ok(false);
    };
    let mut source = seen.source.clone();
    source.source_sha256 = Some(hash.clone());
    if source != current.source {
        return Ok(false);
    }
    let path = db.resolve_path(&source.file_path)?;
    Ok(
        icloud::file_readability(&path) == icloud::FileAvailability::Available
            && source_sha256(&path).is_ok_and(|actual| &actual == hash),
    )
}

fn commit_hash(db: &Db, id: &str, mut seen: Observed, hash: String) -> AppResult<bool> {
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    let current = book_source::load(&tx, id)?;
    if current.as_ref() != Some(&seen) {
        tx.execute(
            "UPDATE books SET preparation_state='pending', preparation_error=NULL
             WHERE id=?1 AND source_sha256 IS NULL AND render_format IN ('text','epub')
               AND source_quality IN ('legacy', 'provisional')
               AND preparation_state='preparing'",
            [id],
        )?;
        tx.commit()?;
        drop(conn);
        let Some(current) = current else {
            return Ok(false);
        };
        return Ok(current.source.source_sha256.as_ref() == Some(&hash)
            && verified_completion(db, &seen, &current)?
            && book_source::load(&db.reader(), id)?.as_ref() == Some(&current));
    }
    if seen.quality != "legacy" {
        return Ok(false);
    }
    seen.source.source_sha256 = Some(hash);
    let changed = book_source::apply(&tx, id, &seen.clock, Evidence::Complete(seen.source))?;
    tx.commit()?;
    Ok(changed)
}

/// Historical capture: a stored legacy hash proves the edition only while
/// this device's own copy still has exactly those bytes. A missing, unreadable
/// or different file leaves the row legacy for later evidence.
pub(crate) fn verify_legacy_hash(db: &Db, id: &str) -> AppResult<bool> {
    let Some(seen) = book_source::load(&db.reader(), id)? else {
        return Ok(false);
    };
    let Some(stored) = seen.source.source_sha256.clone() else {
        return Ok(false);
    };
    if seen.quality != "legacy" || seen.source.validate_replacement().is_err() {
        return Ok(false);
    }
    let Ok(path) = db.resolve_path(&seen.source.file_path) else {
        return Ok(false);
    };
    if icloud::file_readability(&path) != icloud::FileAvailability::Available
        || !source_sha256(&path).is_ok_and(|actual| actual == stored)
    {
        return Ok(false);
    }
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    if book_source::load(&tx, id)?.as_ref() != Some(&seen) {
        return Ok(false);
    }
    let changed = book_source::apply(&tx, id, &seen.clock, Evidence::Complete(seen.source))?;
    tx.commit()?;
    Ok(changed)
}

/// Starts one run in the background, some way into the session. Called from
/// `lib.rs`'s `setup`, unconditionally: there is nothing to spend and nothing
/// for the reader to switch off.
pub fn spawn_on_start(db: Db, app: tauri::AppHandle) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(STARTUP_DELAY);
        let result = run_with_delivery(&db, BOOK_PAUSE, crate::sync::SYNC_REPAIR_ENABLED, |id| {
            let Ok(book) = super::query_book(&db, id) else {
                return;
            };
            if let ("pending", Some(render @ ("text" | "epub"))) = (
                book.preparation_state.as_str(),
                book.render_format.as_deref(),
            ) {
                super::query::schedule_preparation(&app, id, render);
            }
        });
        match result {
            Ok(0) => {}
            Ok(count) => log::info!("source hashes: filled in {count} older book(s)"),
            Err(error) => log::warn!("source hashes: run stopped: {error}"),
        }
        RUNNING.store(false, Ordering::SeqCst);
    });
}

#[cfg(test)]
pub(super) fn apply_authority(
    db: &Db,
    id: &str,
    bytes: &[u8],
) -> crate::sync::book_fields::FieldClock {
    use sha2::{Digest, Sha256};
    let mut seen = book_source::load(&db.reader(), id).unwrap().unwrap();
    seen.clock.updated_at += 1;
    seen.source.source_sha256 = Some(format!("{:x}", Sha256::digest(bytes)));
    let mut conn = db.conn.lock().unwrap();
    let tx = conn.transaction().unwrap();
    assert!(
        book_source::apply(&tx, id, &seen.clock, Evidence::Authoritative(seen.source)).unwrap()
    );
    tx.commit().unwrap();
    seen.clock
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::books::{do_import_from_path, Imported};
    use crate::sync::writer::SyncWriter;
    use std::fs;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    #[test]
    fn split_waits_for_path_evidence_then_replacement_bytes() {
        for stale in [None, Some("a".repeat(64))] {
            let (dir, db) = setup();
            insert_old_book(&db, "b", "pdf", "books/new.pdf");
            put(&dir, "books/old.pdf", b"old");
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE books SET source_file_path='books/old.pdf',source_sha256=?1",
                    [stale],
                )
                .unwrap();
            assert!(!repair_one(&db, "b").unwrap());
            let clock = book_source::load(&db.reader(), "b").unwrap().unwrap().clock;
            {
                let mut conn = db.conn.lock().unwrap();
                let tx = conn.transaction().unwrap();
                assert!(
                    book_source::apply(&tx, "b", &clock, Evidence::Path("books/new.pdf")).unwrap()
                );
                tx.commit().unwrap();
            }
            assert_eq!(stored_hash(&db, "b"), None);
            assert!(!repair_one(&db, "b").unwrap());
            let new = put(&dir, "books/new.pdf", b"new");
            assert!(!repair_one(&db, "b").unwrap());
            let clock = apply_authority(&db, "b", b"new");
            let row = book_source::load(&db.reader(), "b").unwrap().unwrap();
            assert_eq!(row.source.source_sha256, Some(source_sha256(&new).unwrap()));
            assert_eq!(row.source.source_file_path, "books/new.pdf");
            assert_eq!(row.clock, clock);
            assert_eq!(row.quality, "complete");
        }
    }

    #[test]
    fn repair_scan_retries_deferred_non_pdf_sources_only_when_requested() {
        let (_dir, db) = setup();
        insert_old_book(&db, "legacy-pdf", "pdf", "books/legacy.pdf");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET source_quality='provisional', source_format='txt',
                    render_format='text', source_file_path='books/deferred.txt'
                 WHERE id='legacy-pdf'",
                [],
            )
            .unwrap();

        let legacy: Vec<_> = pending(&db, false)
            .unwrap()
            .into_iter()
            .map(|book| book.id)
            .collect();
        let repair: Vec<_> = pending(&db, true)
            .unwrap()
            .into_iter()
            .map(|book| book.id)
            .collect();
        assert!(!legacy.contains(&"legacy-pdf".to_string()));
        assert!(repair.contains(&"legacy-pdf".to_string()));
    }

    #[test]
    fn startup_requeues_only_after_the_matching_source_is_committed() {
        let (dir, db) = setup();
        insert_old_book(&db, "arrived", "mobi", "books/arrived.mobi");
        insert_old_book(&db, "absent", "mobi", "books/absent.mobi");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET render_format='epub', source_quality='provisional',
                 source_file_path=file_path, preparation_state='preparing'",
                [],
            )
            .unwrap();
        let hash = source_sha256(&put(&dir, "books/arrived.mobi", b"source")).unwrap();
        let check = |id: &str| {
            assert_eq!(id, "arrived");
            let book = crate::commands::books::query_book(&db, id).unwrap();
            assert_eq!(book.source_sha256.as_ref(), Some(&hash));
            assert_eq!(book.preparation_state, "pending");
        };
        assert_eq!(
            run_with_delivery(&db, Duration::ZERO, true, |_| panic!()).unwrap(),
            0
        );
        apply_authority(&db, "arrived", b"source");
        let count = std::cell::Cell::new(0);
        let id = "arrived";
        crate::commands::books::query::probe_delivery(
            &db,
            id,
            (None, None),
            crate::commands::books::query::Probe::Read,
            true,
            |_| panic!(),
            |render| {
                assert_eq!(render, "epub");
                check(id);
                count.set(count.get() + 1);
            },
        )
        .unwrap();
        assert_eq!(count.get(), 1);
        assert!(stored_hash(&db, "absent").is_none());
    }

    #[test]
    fn stale_hash_commit_leaves_unverified_jobs_retryable() {
        for render in ["text", "epub"] {
            let (_dir, db) = setup();
            insert_old_book(&db, "b", "mobi", "books/b.mobi");
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE books SET render_format=?1, preparation_state='preparing',
                     source_quality='provisional'",
                    [render],
                )
                .unwrap();
            let seen = book_source::load(&db.reader(), "b").unwrap().unwrap();
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE book_field_clocks SET updated_at=10 WHERE field='source'",
                    [],
                )
                .unwrap();
            assert!(!commit_hash(&db, "b", seen, "ab".repeat(32)).unwrap());
            let book = crate::commands::books::query_book(&db, "b").unwrap();
            assert_eq!(book.preparation_state, "pending");
            assert!(book.source_sha256.is_none());
        }
    }

    #[test]
    fn lost_legacy_hash_commit_rechecks_current_bytes_and_clock() {
        let (dir, db) = setup();
        insert_old_book(&db, "b", "pdf", "books/new.pdf");
        let seen = book_source::load(&db.reader(), "b").unwrap().unwrap();
        let path = put(&dir, "books/new.pdf", b"new");
        let hash = source_sha256(&path).unwrap();
        assert!(repair_one(&db, "b").unwrap());
        assert!(commit_hash(&db, "b", seen.clone(), hash.clone()).unwrap());
        fs::write(&path, b"bad").unwrap();
        assert!(!commit_hash(&db, "b", seen.clone(), hash.clone()).unwrap());
        fs::write(&path, b"new").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE book_field_clocks SET updated_at=8 WHERE field='source'",
                [],
            )
            .unwrap();
        assert!(!commit_hash(&db, "b", seen, hash).unwrap());
    }

    #[test]
    fn hash_commit_rechecks_path_clock_hash_and_deletion() {
        for sql in [
            "UPDATE books SET file_path='books/other.pdf'",
            "UPDATE book_field_clocks SET updated_at=8 WHERE field='source'",
            "UPDATE book_field_clocks SET updated_by_device='other' WHERE field='source'",
            "UPDATE books SET source_sha256='other'",
            "DELETE FROM books",
        ] {
            let (dir, db) = setup();
            insert_old_book(&db, "b", "pdf", "books/new.pdf");
            let seen = book_source::load(&db.reader(), "b").unwrap().unwrap();
            let hash = source_sha256(&put(&dir, "books/new.pdf", b"new")).unwrap();
            db.conn.lock().unwrap().execute(sql, []).unwrap();
            assert!(!commit_hash(&db, "b", seen, hash).unwrap());
        }
    }

    /// A book as the oldest versions left it: no source columns at all.
    fn insert_old_book(db: &Db, id: &str, format: &str, file_path: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
                 VALUES (?1, 'Book', 'Author', ?2, ?3, 'reading', 10, 1, 7)",
                params![id, file_path, format],
            )
            .unwrap();
    }

    fn stored_hash(db: &Db, id: &str) -> Option<String> {
        db.reader()
            .query_row("SELECT source_sha256 FROM books WHERE id = ?1", params![id], |row| row.get(0))
            .unwrap()
    }

    fn put(dir: &TempDir, relative: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = dir.path().join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        path
    }

    #[test]
    fn an_old_book_gets_the_hash_of_its_file() {
        let (dir, db) = setup();
        let file = put(&dir, "books/old.epub", b"an old epub");
        insert_old_book(&db, "old", "epub", "books/old.epub");

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 1);
        assert_eq!(stored_hash(&db, "old"), Some(source_sha256(&file).unwrap()));
        // Nothing else moves: not its place on the shelf, not a second run.
        let updated_at: i64 = db
            .reader()
            .query_row("SELECT updated_at FROM books WHERE id = 'old'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(updated_at, 7);
        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
    }

    /// The point of it: the same file opened again finds the old book.
    #[test]
    fn the_same_file_then_finds_the_old_book() {
        let (dir, db) = setup();
        let sync = SyncWriter::new("dev-A".to_string());
        put(&dir, "books/old.pdf", b"%PDF-1.4 an old pdf");
        insert_old_book(&db, "old", "pdf", "books/old.pdf");
        let again = put(&dir, "downloads/old (1).pdf", b"%PDF-1.4 an old pdf");
        run(&db, Duration::ZERO).unwrap();

        match do_import_from_path(again.to_str().unwrap(), &db, &sync).unwrap() {
            Imported::OnShelf(book) => assert_eq!(book.id, "old"),
            Imported::New(book) => panic!("imported a second copy: {}", book.id),
        }
    }

    #[test]
    fn a_book_whose_file_is_not_here_waits() {
        let (dir, db) = setup();
        insert_old_book(&db, "missing", "epub", "books/missing.epub");
        put(&dir, "books/.evicted.epub.icloud", b"placeholder");
        insert_old_book(&db, "evicted", "epub", "books/evicted.epub");

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "missing"), None);
        assert_eq!(stored_hash(&db, "evicted"), None);
    }

    /// A prepared book's preparation is tied to its hash; it is left as it is.
    #[test]
    fn a_book_lantern_prepares_is_left_alone() {
        let (dir, db) = setup();
        put(&dir, "books/old.azw3", b"a mobi");
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, format, source_format, render_format,
                                    source_file_path, status, progress, created_at, updated_at)
                 VALUES ('mobi', 'Book', 'Author', 'books/old.azw3', 'mobi', 'mobi', 'epub',
                         'books/old.azw3', 'reading', 0, 1, 1)",
                [],
            )
            .unwrap();

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "mobi"), None);
    }

    /// A hash that is there already, from the import or another device, stays.
    #[test]
    fn a_hash_already_there_stays() {
        let (dir, db) = setup();
        put(&dir, "books/new.epub", b"a newer epub");
        insert_old_book(&db, "new", "epub", "books/new.epub");
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET source_sha256 = ?1 WHERE id = 'new'", params!["ab".repeat(32)])
            .unwrap();

        assert_eq!(run(&db, Duration::ZERO).unwrap(), 0);
        assert_eq!(stored_hash(&db, "new"), Some("ab".repeat(32)));
    }
}
