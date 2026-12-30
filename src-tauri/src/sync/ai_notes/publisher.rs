//! The thread that reads and writes the `ai-notes/` files, so that neither a
//! large book nor a wait for iCloud holds up the page or the event log.
//!
//! This device's files are written after the notes made here have been quiet
//! for a while, not at each answer: preparing a whole book brings an answer
//! every few seconds, and each write sends the file whole.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use uuid::Uuid;

use super::files;
use crate::db::Db;
use crate::error::AppResult;
use crate::sync::replay::ReplayEngine;

const LOOK_EVERY: Duration = Duration::from_secs(5);
/// How soon the thread notices that it is to stop.
const STOP_POLL: Duration = Duration::from_millis(250);
/// Written once nothing new came for this long ...
const QUIET: Duration = Duration::from_secs(20);
/// ... or this long after the first unwritten row, if they keep coming.
const AT_MOST: Duration = Duration::from_secs(5 * 60);
/// Every file is looked at this often: one may be missing (another sync
/// folder was chosen), replaced by an old copy, or have failed before.
const CHECK_ALL: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, PartialEq, Eq)]
enum Due {
    Nothing,
    News,
    /// The first look after the start, maybe at a folder that is new.
    First,
    All,
}

struct Schedule {
    next_check: Instant,
    first: bool,
    /// Rows made here so far, and when that last changed.
    count: Option<i64>,
    changed: Instant,
    /// When the first row since the last write came.
    waiting: Option<Instant>,
}

impl Schedule {
    fn new(now: Instant) -> Self {
        Self {
            next_check: now + QUIET,
            first: true,
            count: None,
            changed: now,
            waiting: None,
        }
    }

    fn due(&mut self, count: i64, now: Instant) -> Due {
        if self.count.is_some_and(|before| before != count) {
            self.changed = now;
            self.waiting.get_or_insert(now);
        }
        self.count = Some(count);
        let settled = now.duration_since(self.changed) >= QUIET;
        if self.waiting.is_some_and(|first| settled || now.duration_since(first) >= AT_MOST) {
            self.waiting = None;
            return Due::News;
        }
        if self.waiting.is_none() && settled && now >= self.next_check {
            self.next_check = now + CHECK_ALL;
            return if std::mem::take(&mut self.first) { Due::First } else { Due::All };
        }
        Due::Nothing
    }
}

/// Runs until `stop`. A failure is logged and met again at a later turn.
pub fn run(stop: &AtomicBool, db: &Db, engine: &ReplayEngine) {
    let Ok(own) = Uuid::parse_str(&engine.self_device) else {
        return;
    };
    let stopped = || stop.load(Ordering::SeqCst);
    let mut schedule = Schedule::new(Instant::now());
    let mut next_look = Instant::now();
    while !stopped() {
        if Instant::now() < next_look {
            std::thread::sleep(STOP_POLL);
            continue;
        }
        if engine.ai_notes_due.swap(false, Ordering::SeqCst) {
            take_in(db, engine, own, &stopped);
        }
        let count = db
            .reader()
            .query_row("SELECT COALESCE(SUM(changed), 0) FROM ai_notes_own", [], |row| row.get(0));
        let due = count.map_or(Due::Nothing, |count| schedule.due(count, Instant::now()));
        if matches!(due, Due::First | Due::All) {
            remove_deleted(db, engine, &stopped);
        }
        if due != Due::Nothing {
            match write_files(&engine.shared_dir, db, own, due, &stopped) {
                Ok(true) => engine.ai_notes_written(),
                Ok(false) => {}
                Err(error) => log::warn!("sync: could not list the notes to share: {error}"),
            }
        }
        next_look = Instant::now() + LOOK_EVERY;
    }
}

fn take_in(db: &Db, engine: &ReplayEngine, own: Uuid, stop: &dyn Fn() -> bool) {
    if let Err(error) = files::read_in(&engine.shared_dir, db, own, None, stop) {
        log::warn!("sync: could not read the notes of other devices: {error}");
    }
    remove_deleted(db, engine, stop);
}

fn remove_deleted(db: &Db, engine: &ReplayEngine, stop: &dyn Fn() -> bool) {
    let removed = files::remove_deleted(&engine.shared_dir, db, None, stop);
    if !removed.is_empty() {
        engine.ai_notes_removed(removed);
    }
}

fn write_files(shared_dir: &Path, db: &Db, own: Uuid, due: Due, stop: &dyn Fn() -> bool) -> AppResult<bool> {
    // A folder that is away (iCloud signed out, a disk pulled) is not made anew.
    if !shared_dir.is_dir() {
        return Ok(false);
    }
    let books: Vec<String> = {
        let conn = db.reader();
        let mut statement = conn.prepare("SELECT book_id FROM ai_notes_own WHERE changed > published OR NOT ?1")?;
        let rows = statement.query_map([due == Due::News], |row| row.get(0))?;
        rows.collect::<Result<_, _>>()?
    };
    let mut wrote = false;
    for book in books {
        if stop() {
            break;
        }
        // One permit a book, so that iOS can suspend the app in between.
        let _permit = crate::lifecycle::gate().permit();
        match files::publish(shared_dir, db, own, &book, crate::time::now_ms(), due == Due::First) {
            Ok(written) => wrote |= written,
            Err(error) => log::warn!("sync: could not write the notes of a book: {error}"),
        }
    }
    Ok(wrote)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_book_is_written_every_few_minutes_and_once_more_when_done() {
        let start = Instant::now();
        let mut schedule = Schedule::new(start);
        let mut count = 0;
        let mut writes = Vec::new();
        // An answer every 10 s for 12 minutes, then nothing.
        for second in (0..1500).step_by(5) {
            if (60..780).contains(&second) && second % 10 == 0 {
                count += 1;
            }
            match schedule.due(count, start + Duration::from_secs(second)) {
                Due::Nothing => {}
                due => writes.push((second, due)),
            }
        }
        use Due::*;
        assert_eq!(writes, [(20, First), (360, News), (670, News), (790, News), (795, All), (1395, All)]);
    }
}
