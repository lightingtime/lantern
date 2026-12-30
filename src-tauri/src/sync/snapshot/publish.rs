//! Forced snapshot publication for sync repair.
//!
//! `_sync_repair.publish_pending` is set by activation (the first repaired
//! state must reach peers as one snapshot) and by a preserved note too large
//! for one log line (`writer::request_snapshot`): such a note cannot travel as
//! an event, so the outbox flush leaves it queued and pauses upload. This
//! module answers the request: it writes a snapshot of the local view even
//! when the own log is empty, then retires the oversized rows it covered and
//! clears the flag. Any failure leaves the flag, the rows and the prior
//! snapshot as they were, so the next attempt starts from the same place.

use std::collections::HashSet;
use std::path::Path;

use rusqlite::{params, Connection};

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::sync::events::EventBody;
use crate::sync::log::{EventLog, MAX_LOG_LINE_BYTES};

use super::compact::compact_own_log_forced;

/// What [`publish_requested_snapshot`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForcedPublish {
    /// Repair is off, not activated, or nothing was requested.
    NotRequested,
    /// Requested, but historical capture (`capture_pending`) has not
    /// finished: publishing now would send unclassified state.
    WaitingForCapture,
    /// A snapshot was written; `cleared` is false when a new request arrived
    /// while it was being written, so the flag stays for the next attempt.
    Published { retired_rows: usize, cleared: bool },
}

/// Publish a snapshot if `_sync_repair.publish_pending` asks for one.
/// `repair` is the build's `SYNC_REPAIR_ENABLED` (tests pass `true`).
pub fn publish_requested_snapshot(
    shared_dir: &Path,
    log: &EventLog,
    db: &Db,
    repair: bool,
) -> AppResult<ForcedPublish> {
    if !repair {
        return Ok(ForcedPublish::NotRequested);
    }
    // Rows read here were committed together with their local effect, so the
    // dump the compaction takes next already holds every one of them.
    let covered = {
        let conn = lock(db)?;
        match request_state(&conn)? {
            None | Some((_, false)) => return Ok(ForcedPublish::NotRequested),
            Some((true, true)) => return Ok(ForcedPublish::WaitingForCapture),
            Some((false, true)) => {}
        }
        oversized_preserve_rows(&conn, log)?
    };

    // Writes the snapshot before anything below is touched. On error the
    // compaction health keeps the reason and the upload pause.
    compact_own_log_forced(shared_dir, log, db)?;

    let cleared = {
        let conn = lock(db)?;
        retire_covered(&conn, log, &covered)?
    };
    ::log::info!(
        "sync: forced snapshot published, {} oversized preserved notes retired from the outbox",
        covered.len()
    );
    Ok(ForcedPublish::Published {
        retired_rows: covered.len(),
        cleared,
    })
}

/// After the snapshot is on disk: drop the rows it carries and clear the
/// request, unless a preserved note it does not carry is still queued.
fn retire_covered(conn: &Connection, log: &EventLog, covered: &HashSet<String>) -> AppResult<bool> {
    let tx = conn.unchecked_transaction()?;
    for id in covered {
        tx.execute("DELETE FROM _pending_publish WHERE id = ?1", params![id])?;
    }
    // A preserved note queued after the dump set the flag again in its own
    // transaction; its row is not covered, so keep the request for it.
    let cleared = oversized_preserve_rows(&tx, log)?.is_empty();
    if cleared {
        tx.execute(
            "UPDATE _sync_repair SET publish_pending = 0 WHERE id = 1",
            [],
        )?;
    }
    tx.commit()?;
    if !cleared {
        log.compaction_health().upload_paused = true;
    }
    Ok(cleared)
}

fn lock(db: &Db) -> AppResult<std::sync::MutexGuard<'_, Connection>> {
    db.conn
        .lock()
        .map_err(|e| AppError::Other(format!("db conn mutex: {e}")))
}

/// `(capture_pending, publish_pending)`, or `None` before activation.
fn request_state(conn: &Connection) -> AppResult<Option<(bool, bool)>> {
    let mut stmt =
        conn.prepare("SELECT capture_pending, publish_pending FROM _sync_repair WHERE id = 1")?;
    let mut rows = stmt.query([])?;
    Ok(match rows.next()? {
        Some(row) => Some((row.get::<_, i64>(0)? != 0, row.get::<_, i64>(1)? != 0)),
        None => None,
    })
}

/// Outbox rows holding a preserved note too large for one log line: the
/// rows only a snapshot can carry.
fn oversized_preserve_rows(conn: &Connection, log: &EventLog) -> AppResult<HashSet<String>> {
    let mut stmt = conn.prepare(
        "SELECT id, ts, body_json FROM _pending_publish
         WHERE body_json LIKE '%note.preserve%'",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    })?;
    let mut out = HashSet::new();
    for row in rows {
        let (id, ts, body_json) = row?;
        let Ok(body) = serde_json::from_str::<EventBody>(&body_json) else {
            continue;
        };
        if matches!(body, EventBody::NotePreserve(_))
            && log.line_len(&body, ts)? > MAX_LOG_LINE_BYTES
        {
            out.insert(id);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::compact::forced_snapshot_id;
    use super::super::{compact_own_log, upload_pause, Snapshot};
    use super::*;
    use crate::sync::events::{NotePayload, NotePreservePayload, PreservedValue};
    use tempfile::TempDir;
    use ulid::Ulid;

    const DEV: &str = "dev-A";

    struct Env {
        _local: TempDir,
        shared: TempDir,
        db: Db,
        log: EventLog,
    }

    impl Env {
        fn new() -> Self {
            let local = TempDir::new().unwrap();
            let shared = TempDir::new().unwrap();
            std::fs::create_dir_all(shared.path().join("logs")).unwrap();
            let db = Db::init(local.path()).unwrap();
            let log = EventLog::open(
                &shared.path().join("logs").join(format!("{DEV}.jsonl")),
                DEV,
                false,
            )
            .unwrap();
            Self {
                _local: local,
                shared,
                db,
                log,
            }
        }

        fn sql(&self, sql: &str) {
            self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
        }

        fn scalar(&self, sql: &str) -> i64 {
            self.db
                .conn
                .lock()
                .unwrap()
                .query_row(sql, [], |r| r.get(0))
                .unwrap()
        }

        fn publish(&self) -> AppResult<ForcedPublish> {
            publish_requested_snapshot(self.shared.path(), &self.log, &self.db, true)
        }

        fn snap_path(&self) -> std::path::PathBuf {
            self.shared
                .path()
                .join("logs")
                .join(format!("{DEV}.snapshot.json"))
        }

        fn snapshot(&self) -> Snapshot {
            Snapshot::read_from(&self.snap_path()).unwrap()
        }

        fn request(&self, capture_pending: i64) {
            self.sql(&format!(
                "INSERT INTO _sync_repair (id, capture_pending, publish_pending)
                 VALUES (1, {capture_pending}, 1)
                 ON CONFLICT(id) DO UPDATE SET capture_pending = excluded.capture_pending,
                     publish_pending = 1"
            ));
        }

        fn add_book(&self, id: &str) {
            self.sql(&format!(
                "INSERT INTO books(id,title,author,file_path,created_at,updated_at)
                 VALUES ('{id}','t','a','books/{id}.epub',1,2)"
            ));
        }

        /// What `SyncWriter::with_tx` leaves for a preserved note too large
        /// for one log line: the outbox row, next to the request.
        fn queue_oversized_preserve(&self, note_id: &str) {
            let body = EventBody::NotePreserve(NotePreservePayload {
                retained_from: "gone-book".into(),
                value: PreservedValue::Note(NotePayload {
                    id: note_id.into(),
                    book_id: None,
                    anchor_kind: "selection".into(),
                    normalized_word: None,
                    scope: "detached".into(),
                    location: None,
                    selected_text: None,
                    content: "x".repeat(MAX_LOG_LINE_BYTES),
                    content_format: "plain".into(),
                    created_at: 1_000,
                }),
                updated_at: 1_000,
                updated_by_device: DEV.into(),
                legacy_proof: false,
            });
            let conn = self.db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO _pending_publish (id, ts, body_json, created_at)
                 VALUES (?1, 1000, ?2, 1000)",
                params![
                    format!("row-{note_id}"),
                    serde_json::to_string(&body).unwrap()
                ],
            )
            .unwrap();
            crate::sync::writer::request_snapshot(&conn).unwrap();
        }
    }

    #[test]
    fn nothing_happens_when_repair_is_off_or_nothing_was_asked() {
        let env = Env::new();
        env.add_book("b1");
        assert_eq!(env.publish().unwrap(), ForcedPublish::NotRequested);
        // A build with the gate on has already activated in `Db::init`.
        env.sql(
            "INSERT INTO _sync_repair (id, capture_pending, publish_pending) VALUES (1, 0, 0)
             ON CONFLICT(id) DO UPDATE SET capture_pending = 0, publish_pending = 0",
        );
        assert_eq!(env.publish().unwrap(), ForcedPublish::NotRequested);
        env.sql("UPDATE _sync_repair SET publish_pending = 1");
        assert_eq!(
            publish_requested_snapshot(env.shared.path(), &env.log, &env.db, false).unwrap(),
            ForcedPublish::NotRequested
        );
        assert!(!env.snap_path().exists());
    }

    #[test]
    fn waits_until_historical_capture_finished() {
        let env = Env::new();
        env.add_book("b1");
        env.request(1);
        assert_eq!(env.publish().unwrap(), ForcedPublish::WaitingForCapture);
        assert!(!env.snap_path().exists());
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 1);
    }

    #[test]
    fn empty_own_log_still_publishes_local_view_and_clears_request() {
        let env = Env::new();
        env.add_book("b1");
        env.request(0);
        assert_eq!(
            env.publish().unwrap(),
            ForcedPublish::Published {
                retired_rows: 0,
                cleared: true
            }
        );
        assert!(env.snapshot().state.books.contains_key("b1"));
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 0);
        // Answered once: a second pass writes nothing new.
        let id = env.snapshot().id;
        assert_eq!(env.publish().unwrap(), ForcedPublish::NotRequested);
        assert_eq!(env.snapshot().id, id);
    }

    #[test]
    fn forced_snapshot_supersedes_a_peer_watermark_at_the_prior_one() {
        let env = Env::new();
        env.add_book("b1");
        env.log
            .append(EventBody::BookDelete { id: "none".into() }, 1_000)
            .unwrap();
        compact_own_log(env.shared.path(), &env.log, &env.db).unwrap();
        let prior = env.snapshot();
        env.request(0);
        env.publish().unwrap();
        let forced = env.snapshot();
        assert!(forced.id > prior.id, "{} !> {}", forced.id, prior.id);
        // Nothing new was folded, so the log floor does not move.
        assert_eq!(forced.truncated_before, prior.truncated_before);
    }

    #[test]
    fn forced_id_is_above_a_prior_snapshot_stamped_ahead_of_this_clock() {
        let now = Ulid::from_parts(1_000, 5);
        let ahead = Ulid::from_parts(9_000, 7);
        let id = forced_snapshot_id(&ahead.to_string(), now);
        assert_eq!(id, ahead.increment().unwrap().to_string());
        let behind = Ulid::from_parts(10, 1);
        assert_eq!(
            forced_snapshot_id(&behind.to_string(), now),
            now.to_string()
        );
    }

    #[test]
    fn events_after_a_bumped_forced_id_sort_above_it() {
        let env = Env::new();
        env.add_book("b1");
        // A prior own snapshot stamped a minute ahead of this clock.
        let ahead = Ulid::from_parts(crate::time::now_ms() as u64 + 60_000, 0);
        let mut prior = Snapshot::from_legacy_db(&env.db.reader(), DEV).unwrap();
        prior.id = ahead.to_string();
        prior.write_atomic(&env.snap_path()).unwrap();
        env.request(0);
        env.publish().unwrap();
        let forced = env.snapshot().id;
        assert_eq!(forced, ahead.increment().unwrap().to_string());

        let edit = env
            .log
            .append(EventBody::BookDelete { id: "none".into() }, 1_000)
            .unwrap();
        assert!(edit.id > forced, "{} !> {forced}", edit.id);
        compact_own_log(env.shared.path(), &env.log, &env.db).unwrap();
        assert!(env.snapshot().id > forced);
    }

    #[test]
    fn oversized_preserved_note_is_carried_by_the_snapshot_and_then_retired() {
        let env = Env::new();
        env.request(0);
        env.sql(&format!(
            "INSERT INTO notes(id,book_id,anchor_kind,scope,content,content_format,created_at,updated_at)
             VALUES ('n-big',NULL,'selection','detached','{}','plain_text',1,2)",
            // The largest content a note may hold; the queued body below is
            // padded past the line cap the way P8's tests do.
            "x".repeat(100_000)
        ));
        env.queue_oversized_preserve("n-big");
        env.log.compaction_health().upload_paused = true;

        assert_eq!(
            env.publish().unwrap(),
            ForcedPublish::Published {
                retired_rows: 1,
                cleared: true
            }
        );
        assert_eq!(env.scalar("SELECT count(*) FROM _pending_publish"), 0);
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 0);
        assert!(upload_pause(&env.log).is_none());
        assert!(env.snapshot().state.notes.contains_key("n-big"));
    }

    #[test]
    fn failed_write_keeps_request_rows_and_prior_snapshot() {
        let env = Env::new();
        env.add_book("b1");
        env.request(0);
        env.queue_oversized_preserve("n-big");
        // A directory where the snapshot goes makes the atomic rename fail.
        std::fs::create_dir_all(env.snap_path()).unwrap();

        assert!(env.publish().is_err());
        assert_eq!(env.scalar("SELECT count(*) FROM _pending_publish"), 1);
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 1);
        assert!(env.log.compaction_health().last_failure.is_some());

        // The next attempt, with the obstacle gone, finishes the job.
        std::fs::remove_dir(env.snap_path()).unwrap();
        assert!(matches!(
            env.publish().unwrap(),
            ForcedPublish::Published { cleared: true, .. }
        ));
        assert_eq!(env.scalar("SELECT count(*) FROM _pending_publish"), 0);
    }

    #[test]
    fn a_preserved_note_queued_after_the_dump_keeps_the_request() {
        let env = Env::new();
        env.request(0);
        env.queue_oversized_preserve("early");
        let covered = oversized_preserve_rows(&env.db.conn.lock().unwrap(), &env.log).unwrap();
        // Queued while the snapshot was being written: not in `covered`.
        env.queue_oversized_preserve("late");

        let cleared = retire_covered(&env.db.conn.lock().unwrap(), &env.log, &covered).unwrap();
        assert!(!cleared);
        assert_eq!(
            env.scalar("SELECT count(*) FROM _pending_publish WHERE id = 'row-late'"),
            1
        );
        assert_eq!(env.scalar("SELECT count(*) FROM _pending_publish"), 1);
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 1);
        assert!(upload_pause(&env.log).is_some());

        // The next pass carries the late one and clears the request.
        assert!(matches!(
            env.publish().unwrap(),
            ForcedPublish::Published {
                retired_rows: 1,
                cleared: true
            }
        ));
        assert_eq!(env.scalar("SELECT count(*) FROM _pending_publish"), 0);
        assert_eq!(env.scalar("SELECT publish_pending FROM _sync_repair"), 0);
        assert!(upload_pause(&env.log).is_none());
    }
}
