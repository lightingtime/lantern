//! One-time reconciliation of legacy sync evidence.
//!
//! Activation (`Db::activate_sync_repair`) sets `capture_pending`. This pass
//! consumes it once, in the background, and can stop at any point:
//!
//! 1. **Book sources.** Each `legacy` row with a stored hash is checked against
//!    this device's own file, hashed outside the lock, in id order. A match
//!    marks the source `complete` at its existing clock. `capture_cursor`
//!    records the last book checked, so a restart resumes after it. Rows
//!    without a hash are left to the startup hash backfill.
//! 2. **Vocabulary clocks.** A seeded `inferred` clock on a word that was
//!    never edited or reviewed after it was added is really the add itself,
//!    so it becomes `add` at the creation time. Any later local or peer stamp
//!    has already replaced the `inferred` row and is left alone. Clocks whose
//!    device is the old `migration` default stay `inferred`: validation only
//!    accepts that device on inferred evidence.
//! 3. The flag and cursor clear in the same transaction as step 2.
//!
//! Book tombstones with an unknown note policy have no local evidence to
//! classify: before activation no writer sets `retained_from` or
//! `legacy_proof`, and the old detach events carried no policy. They stay
//! unknown, and replay parks kept-note edits behind them (`_parked_notes`).
//!
//! An old build that kept a book's notes wrote, in one transaction and at one
//! timestamp, a detached `NoteUpsert` for each note and then the
//! `BookDelete`. When edits are parked, replay calls [`scan_detach_pairs`] to
//! find those pairs in its own log and in the peer logs it just read and
//! validated, and prove each note ID. Only a note whose latest earlier upsert
//! in the same log put it in that book counts.
//! A compacted log has lost the pair, and its edits stay parked.

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::events::{Event, EventBody};
use rusqlite::{params, OptionalExtension};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Duration;

const BOOK_PAGE: i64 = 50;
/// Same pacing as the startup hash backfill: activation, reread and forced
/// publication already make the first enabled launch busy.
const STARTUP_DELAY: Duration = Duration::from_secs(30);
const BOOK_PAUSE: Duration = Duration::from_millis(100);
const BOOK_PREFIX: &str = "book:";
/// The previous launch stopped on this book with an error. Retry it once;
/// a second error skips it so one row cannot hold capture back forever.
const FAILED_PREFIX: &str = "fail:";

/// Returns `None` when activation has not happened or capture already finished.
fn cursor(db: &Db) -> AppResult<Option<String>> {
    let conn = db.reader();
    if !conn.table_exists(None, "_sync_repair")? {
        return Ok(None);
    }
    Ok(conn
        .query_row(
            "SELECT COALESCE(capture_cursor, '') FROM _sync_repair
             WHERE id = 1 AND capture_pending = 1",
            [],
            |r| r.get(0),
        )
        .optional()?)
}

fn legacy_books_after(db: &Db, after: &str, inclusive: bool) -> AppResult<Vec<String>> {
    let conn = db.reader();
    let mut stmt = conn.prepare(
        "SELECT id FROM books WHERE source_quality = 'legacy' AND source_sha256 IS NOT NULL
           AND (id > ?1 OR (?3 AND id = ?1)) ORDER BY id LIMIT ?2",
    )?;
    let ids = stmt
        .query_map(params![after, BOOK_PAGE, inclusive], |r| r.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    Ok(ids)
}

fn save_cursor(db: &Db, value: &str) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "UPDATE _sync_repair SET capture_cursor = ?1 WHERE id = 1 AND capture_pending = 1",
        [value],
    )?;
    Ok(())
}

fn finish(db: &Db) -> AppResult<()> {
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    tx.execute_batch(
        "UPDATE vocab_field_clocks AS c SET evidence = 'add', ts = w.created_at
         FROM vocab_words AS w
         WHERE c.word_id = w.id AND c.evidence = 'inferred'
           AND c.device <> 'migration'
           AND c.ts = w.updated_at AND w.updated_at = w.created_at
           AND w.review_count = 0 AND w.last_reviewed_at IS NULL;
         UPDATE _sync_repair SET capture_pending = 0, capture_cursor = NULL WHERE id = 1;",
    )?;
    tx.commit()?;
    Ok(())
}

/// Runs capture to completion. `verify` classifies one legacy book source and
/// is `commands::books::verify_legacy_hash` in production. Returns how many
/// sources it marked complete.
pub(crate) fn run_capture(
    db: &Db,
    pause: Duration,
    verify: impl Fn(&Db, &str) -> AppResult<bool>,
) -> AppResult<usize> {
    let Some(start) = cursor(db)? else {
        return Ok(0);
    };
    let failed = start.strip_prefix(FAILED_PREFIX).map(str::to_string);
    let mut after = match &failed {
        Some(id) => id.clone(),
        None => start.strip_prefix(BOOK_PREFIX).unwrap_or("").to_string(),
    };
    let mut inclusive = failed.is_some();
    let mut verified = 0;
    let mut checked = 0;
    loop {
        let page = legacy_books_after(db, &after, inclusive)?;
        inclusive = false;
        if page.is_empty() {
            break;
        }
        for id in page {
            if checked > 0 {
                std::thread::sleep(pause);
            }
            checked += 1;
            // Unreadable or different files already return false. An error is
            // the database itself: stop and retry this book next launch, once.
            match verify(db, &id) {
                Ok(true) => verified += 1,
                Ok(false) => {}
                Err(error) if failed.as_deref() == Some(id.as_str()) => {
                    ::log::warn!("sync repair: capture skips book {id} after two errors: {error}");
                }
                Err(error) => {
                    save_cursor(db, &format!("{FAILED_PREFIX}{id}"))?;
                    return Err(error);
                }
            }
            save_cursor(db, &format!("{BOOK_PREFIX}{id}"))?;
            after = id;
        }
    }
    finish(db)?;
    Ok(verified)
}

/// Starts capture in the background when repair is on and capture is pending.
pub fn spawn_on_start(db: Db) {
    if !crate::sync::SYNC_REPAIR_ENABLED {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(STARTUP_DELAY);
        match run_capture(&db, BOOK_PAUSE, crate::commands::books::verify_legacy_hash) {
            Ok(0) => {}
            Ok(count) => ::log::info!("sync repair: capture verified {count} book source(s)"),
            Err(error) => {
                ::log::warn!("sync repair: capture stopped, resumes next launch: {error}")
            }
        }
    });
}

/// Note IDs and the book each was provably kept from, for one device's log.
pub(crate) fn legacy_detach_proofs<'a>(
    events: impl IntoIterator<Item = &'a Event>,
) -> Vec<(String, String)> {
    let mut home: HashMap<&str, &str> = HashMap::new();
    let mut detached: Vec<(i64, &str, &str)> = Vec::new();
    let mut deletes: HashSet<(i64, &str)> = HashSet::new();
    for event in events {
        match &event.body {
            EventBody::NoteUpsert(note) if note.scope == "book" => {
                if let Some(book) = note.book_id.as_deref() {
                    home.insert(note.id.as_str(), book);
                }
            }
            EventBody::NoteUpsert(note) if note.scope == "detached" && note.book_id.is_none() => {
                if let Some(book) = home.remove(note.id.as_str()) {
                    detached.push((event.ts, note.id.as_str(), book));
                }
            }
            EventBody::NoteUpsert(note) => {
                home.remove(note.id.as_str());
            }
            EventBody::BookDelete { id } => {
                deletes.insert((event.ts, id.as_str()));
            }
            _ => {}
        }
    }
    detached
        .into_iter()
        .filter(|(ts, _, book)| deletes.contains(&(*ts, *book)))
        .map(|(_, note, book)| (note.to_string(), book.to_string()))
        .collect()
}

/// Prove the detached notes that `peers` (from this tick's validated peer
/// logs) and this device's own log explain, and wake their parked edits.
/// Returns notes proved.
pub(crate) fn scan_detach_pairs(
    db: &Db,
    own_log: &Path,
    peers: Vec<(String, String)>,
) -> AppResult<usize> {
    let mut proofs = peers;
    // The own log is local and has no size cap for its own reader.
    match crate::sync::log::read_own_log_file(own_log) {
        Ok(events) => proofs.extend(legacy_detach_proofs(&events)),
        Err(error) => ::log::warn!("sync repair: skipped own log: {error}"),
    }
    if proofs.is_empty() {
        return Ok(0);
    }
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    let mut proved = 0;
    for (note, book) in proofs {
        // Only a still-detached local row, only for a deleted book whose
        // policy is unknown, and never against a different recorded origin.
        let changed = tx.execute(
            "UPDATE notes SET retained_from = ?2, legacy_proof = 1
             WHERE id = ?1 AND book_id IS NULL AND scope = 'detached' AND location IS NULL
               AND legacy_proof = 0
               AND (retained_from IS NULL OR retained_from = ?2)
               AND EXISTS (SELECT 1 FROM _tombstones
                           WHERE entity = 'book' AND id = ?2 AND note_policy IS NULL)",
            params![note, book],
        )?;
        if changed > 0 {
            tx.execute(
                "UPDATE _parked_notes SET ready = 1 WHERE note = ?1 AND book = ?2",
                params![note, book],
            )?;
            proved += 1;
        }
    }
    tx.commit()?;
    Ok(proved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::books::{source_sha256, verify_legacy_hash};
    use std::cell::RefCell;
    use std::fs;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch("INSERT OR REPLACE INTO _sync_repair (id, publish_pending) VALUES (1, 0)")
            .unwrap();
        (dir, db)
    }

    fn book(dir: &TempDir, db: &Db, id: &str, bytes: Option<&[u8]>, hash_of: &[u8]) {
        let rel = format!("books/{id}.epub");
        if let Some(bytes) = bytes {
            let path = dir.path().join(&rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, bytes).unwrap();
        }
        let scratch = dir.path().join("hash-scratch");
        fs::write(&scratch, hash_of).unwrap();
        let hash = source_sha256(&scratch).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, source_file_path, source_sha256,
                    format, status, progress, created_at, updated_at)
                 VALUES (?1, 'Book', 'Author', ?2, ?2, ?3, 'epub', 'reading', 0, 1, 7)",
                params![id, rel, hash],
            )
            .unwrap();
    }

    fn scalar<T: rusqlite::types::FromSql>(db: &Db, sql: &str) -> T {
        db.reader().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    fn quality(db: &Db, id: &str) -> String {
        db.reader()
            .query_row("SELECT source_quality FROM books WHERE id=?1", [id], |r| {
                r.get(0)
            })
            .unwrap()
    }

    #[test]
    fn only_a_matching_local_copy_proves_a_legacy_source() {
        let (dir, db) = setup();
        book(&dir, &db, "match", Some(b"same"), b"same");
        book(
            &dir,
            &db,
            "stale",
            Some(b"other edition"),
            b"recorded edition",
        );
        book(&dir, &db, "absent", None, b"never downloaded");
        const CLOCK: &str = "SELECT updated_at || ':' || updated_by_device FROM book_field_clocks
                             WHERE book_id='match' AND field='source'";
        let before: (String, i64) = (
            scalar(&db, CLOCK),
            scalar(&db, "SELECT count(*) FROM _pending_publish"),
        );
        assert_eq!(
            run_capture(&db, Duration::ZERO, verify_legacy_hash).unwrap(),
            1
        );
        assert_eq!(quality(&db, "match"), "complete");
        assert_eq!(quality(&db, "stale"), "legacy");
        assert_eq!(quality(&db, "absent"), "legacy");
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT capture_pending + publish_pending FROM _sync_repair"
            ),
            0
        );
        assert!(scalar::<Option<String>>(&db, "SELECT capture_cursor FROM _sync_repair").is_none());
        // The source clock does not move and nothing is queued for peers.
        assert_eq!(scalar::<String>(&db, CLOCK), before.0);
        assert_eq!(
            scalar::<i64>(&db, "SELECT count(*) FROM _pending_publish"),
            before.1
        );
        // Finished capture never runs again, even if a new legacy row appears.
        book(&dir, &db, "later", Some(b"x"), b"x");
        assert_eq!(
            run_capture(&db, Duration::ZERO, verify_legacy_hash).unwrap(),
            0
        );
        assert_eq!(quality(&db, "later"), "legacy");
    }

    #[test]
    fn an_interrupted_capture_resumes_after_its_cursor() {
        let (dir, db) = setup();
        for id in ["a", "b", "c"] {
            book(&dir, &db, id, Some(id.as_bytes()), id.as_bytes());
        }
        // A previous launch died after checking "a".
        save_cursor(&db, "book:a").unwrap();
        let seen = RefCell::new(Vec::new());
        let failed = run_capture(&db, Duration::ZERO, |db, id| {
            seen.borrow_mut().push(id.to_string());
            if id == "c" {
                return Err(AppError::Other("database busy".into()));
            }
            verify_legacy_hash(db, id)
        });
        assert!(failed.is_err());
        assert_eq!(seen.take(), ["b", "c"]);
        // The failed book was not passed over: the next launch retries it.
        assert_eq!(
            scalar::<String>(&db, "SELECT capture_cursor FROM _sync_repair"),
            "fail:c"
        );
        assert_eq!(
            scalar::<i64>(&db, "SELECT capture_pending FROM _sync_repair"),
            1
        );
        assert_eq!(
            run_capture(&db, Duration::ZERO, verify_legacy_hash).unwrap(),
            1
        );
        assert_eq!(quality(&db, "a"), "legacy");
        assert_eq!(quality(&db, "b"), "complete");
        assert_eq!(quality(&db, "c"), "complete");
        assert_eq!(
            scalar::<i64>(&db, "SELECT capture_pending FROM _sync_repair"),
            0
        );
    }

    #[test]
    fn untouched_inferred_word_clocks_become_adds() {
        let (_dir, db) = setup();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO vocab_words(id,source,word,definition,created_at,updated_at)
                    VALUES ('new','manual','fresh','d',5,5), ('edited','manual','changed','d',5,9),
                           ('reviewed','manual','studied','d',5,5);
                 INSERT INTO vocab_words(id,source,word,definition,created_at,updated_at,updated_by_device)
                    VALUES ('old','manual','legacy','d',5,5,'migration');
                 UPDATE vocab_words SET review_count=1 WHERE id='reviewed';
                 INSERT INTO vocab_field_clocks(word_id,field_group,ts,device,evidence) VALUES
                    ('new','definition',5,'dev','inferred'), ('new','review',7,'dev','explicit'),
                    ('edited','definition',9,'dev','inferred'),
                    ('reviewed','definition',5,'dev','inferred');
                 INSERT INTO vocab_field_clocks(word_id,field_group,ts,device,evidence)
                    SELECT 'old', g, 5, 'migration', 'inferred' FROM (SELECT 'definition' g
                    UNION ALL SELECT 'explanation' UNION ALL SELECT 'card'
                    UNION ALL SELECT 'membership' UNION ALL SELECT 'review');",
            )
            .unwrap();
        run_capture(&db, Duration::ZERO, |_, _| Ok(false)).unwrap();
        let rows: Vec<(String, String, String, i64)> = db
            .reader()
            .prepare("SELECT word_id,field_group,evidence,ts FROM vocab_field_clocks ORDER BY 1,2")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let row = |w: &str, g: &str, e: &str, ts| (w.into(), g.into(), e.into(), ts);
        assert_eq!(
            rows,
            [
                row("edited", "definition", "inferred", 9),
                row("new", "definition", "add", 5),
                row("new", "review", "explicit", 7),
                row("old", "card", "inferred", 5),
                row("old", "definition", "inferred", 5),
                row("old", "explanation", "inferred", 5),
                row("old", "membership", "inferred", 5),
                row("old", "review", "inferred", 5),
                row("reviewed", "definition", "inferred", 5),
            ]
        );
        // Peers must still accept every published clock map.
        let clocks = crate::sync::merge::vocab_fields::dump_clocks(&db.reader(), "old").unwrap();
        crate::sync::validation::vocab_clocks(&clocks).unwrap();
    }

    #[test]
    fn nothing_runs_before_activation() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch("DELETE FROM _sync_repair")
            .unwrap();
        book(&dir, &db, "a", Some(b"a"), b"a");
        let verified =
            run_capture(&db, Duration::ZERO, |_, _| panic!("must not classify")).unwrap();
        assert_eq!(verified, 0);
        assert_eq!(quality(&db, "a"), "legacy");
    }

    fn upsert(ts: i64, id: &str, book: Option<&str>) -> Event {
        use crate::sync::events::NotePayload;
        Event {
            id: format!("{ts}-{id}-{}", book.unwrap_or("none")),
            ts,
            device: "dev-a".into(),
            v: 18,
            body: EventBody::NoteUpsert(NotePayload {
                id: id.into(),
                book_id: book.map(str::to_string),
                anchor_kind: "selection".into(),
                normalized_word: None,
                scope: if book.is_some() { "book" } else { "detached" }.into(),
                location: None,
                selected_text: None,
                content: "c".into(),
                content_format: "plain_text".into(),
                created_at: 1,
            }),
            extra: Default::default(),
        }
    }

    fn delete(ts: i64, book: &str) -> Event {
        Event {
            id: format!("{ts}-del-{book}"),
            ts,
            device: "dev-a".into(),
            v: 18,
            body: EventBody::BookDelete { id: book.into() },
            extra: Default::default(),
        }
    }

    #[test]
    fn only_a_same_instant_pair_with_a_known_home_is_proof() {
        let log = [
            upsert(1, "kept", Some("b1")),
            upsert(1, "other", Some("b2")),
            upsert(1, "late", Some("b1")),
            upsert(1, "moved", Some("b1")),
            upsert(2, "moved", None),
            upsert(5, "kept", None),
            upsert(5, "other", None),
            upsert(5, "orphan", None),
            delete(5, "b1"),
            upsert(6, "late", None),
        ];
        // "other" lived in a different book, "orphan" has no known home,
        // "late" was detached after the delete and "moved" well before it.
        assert_eq!(
            legacy_detach_proofs(&log),
            [("kept".to_string(), "b1".to_string())]
        );
    }

    #[test]
    fn a_book_that_keeps_failing_is_skipped_on_the_second_launch() {
        let (dir, db) = setup();
        for id in ["a", "b"] {
            book(&dir, &db, id, Some(id.as_bytes()), id.as_bytes());
        }
        let broken = |db: &Db, id: &str| {
            if id == "a" {
                return Err(AppError::Other("corrupt row".into()));
            }
            verify_legacy_hash(db, id)
        };
        assert!(run_capture(&db, Duration::ZERO, broken).is_err());
        assert_eq!(
            scalar::<String>(&db, "SELECT capture_cursor FROM _sync_repair"),
            "fail:a"
        );
        assert_eq!(run_capture(&db, Duration::ZERO, broken).unwrap(), 1);
        assert_eq!(quality(&db, "a"), "legacy");
        assert_eq!(quality(&db, "b"), "complete");
        assert_eq!(
            scalar::<i64>(&db, "SELECT capture_pending FROM _sync_repair"),
            0
        );
    }

    /// Only a still-detached, unproved, location-free row with no other
    /// origin, for a book deleted without a recorded policy, takes a proof.
    #[test]
    fn a_proof_never_overrides_what_the_library_already_knows() {
        let (dir, db) = setup();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO _tombstones (entity, id, ts) VALUES ('book','b1',5), ('book','kept',5);
                 UPDATE _tombstones SET note_policy='keep' WHERE id='kept';
                 INSERT INTO notes (id, book_id, anchor_kind, scope, location, content,
                     content_format, created_at, updated_at, updated_by_device) VALUES
                    ('ok', NULL, 'selection', 'detached', NULL, 'c', 'plain_text', 1, 5, 'dev-a'),
                    ('policy', NULL, 'selection', 'detached', NULL, 'c', 'plain_text', 1, 5, 'dev-a'),
                    ('placed', NULL, 'selection', 'detached', 'cfi', 'c', 'plain_text', 1, 5, 'dev-a'),
                    ('global', NULL, 'selection', 'global', NULL, 'c', 'plain_text', 1, 5, 'dev-a'),
                    ('elsewhere', NULL, 'selection', 'detached', NULL, 'c', 'plain_text', 1, 5, 'dev-a');
                 UPDATE notes SET retained_from='b9' WHERE id='elsewhere';
                 INSERT INTO _parked_notes (device, event_id, ts, book, note, event_json) VALUES
                    ('dev-b','e1',6,'b1','ok','{}'), ('dev-b','e2',6,'b1','placed','{}'),
                    ('dev-b','e3',6,'kept','policy','{}');",
            )
            .unwrap();
        let proofs = ["ok", "placed", "global", "elsewhere"]
            .map(|n| (n.to_string(), "b1".to_string()))
            .into_iter()
            .chain([("policy".to_string(), "kept".to_string())])
            .collect();
        let missing = dir.path().join("no-own-log.jsonl");
        assert_eq!(scan_detach_pairs(&db, &missing, proofs).unwrap(), 1);
        let rows: Vec<(String, Option<String>, bool)> = db
            .reader()
            .prepare("SELECT id, retained_from, legacy_proof FROM notes ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let row =
            |id: &str, from: Option<&str>, proof| (id.to_string(), from.map(Into::into), proof);
        assert_eq!(
            rows,
            [
                row("elsewhere", Some("b9"), false),
                row("global", None, false),
                row("ok", Some("b1"), true),
                row("placed", None, false),
                row("policy", None, false),
            ]
        );
        let ready: Vec<String> = db
            .reader()
            .prepare("SELECT note FROM _parked_notes WHERE ready = 1")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(ready, ["ok"]);
        // A second scan changes nothing.
        let again = vec![("ok".to_string(), "b1".to_string())];
        assert_eq!(scan_detach_pairs(&db, &missing, again).unwrap(), 0);
    }
}
