//! Writing this device's `ai-notes/` files and reading in the other devices'.
//! Which rows are ours, and which files were read, is in migration 109.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use uuid::Uuid;

use super::{book_deleted, pack, parse_path, path_of, unpack, DIR, MAX_AI_NOTES_BYTES, MAX_REV, MAX_UNPACKED_BYTES};
use crate::ai::grounding::source::is_readable_format;
use crate::commands::pregloss::{self, parse_level, PreglossItem};
use crate::commands::sentence_gloss::{self, SentenceItem};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::icloud::{self, FileAvailability};

/// The layout below. A file of a later one is neither read nor written over.
const FORMAT: i64 = 1;

/// How long our own file is left as it is after we wrote it, when a copy that
/// lacks some of our rows took its place, or none. Whatever keeps doing that
/// costs one upload an hour at most, not one a minute.
const REPAIR_EVERY_MS: i64 = 60 * 60 * 1000;

#[derive(Serialize, Deserialize)]
struct NotesFile {
    v: i64,
    rev: i64,
    #[serde(default)]
    words: Rows,
    #[serde(default)]
    sentences: Rows,
}

/// One cache's rows. Rows of another prompt version answer another question,
/// so they are left out on both sides.
#[derive(Default, Serialize, Deserialize)]
struct Rows {
    prompt: i64,
    rows: Vec<Row>,
}

#[derive(Serialize, Deserialize)]
struct Row {
    section: i64,
    hash: String,
    start: Option<i64>,
    at: i64,
    /// Kept as text until it is checked, so that no odd shape swells in memory.
    items: Box<RawValue>,
}

#[derive(Clone, Copy)]
enum Kind {
    Words,
    Sentences,
}

impl Kind {
    const ALL: [Kind; 2] = [Kind::Words, Kind::Sentences];

    fn table(self) -> &'static str {
        match self {
            Kind::Words => "pregloss_cache",
            Kind::Sentences => "sentence_gloss_cache",
        }
    }

    fn prompt(self) -> i64 {
        match self {
            Kind::Words => pregloss::PROMPT_VERSION,
            Kind::Sentences => sentence_gloss::PROMPT_VERSION,
        }
    }

    /// The items as the cache stores them. `None` unless each could have come
    /// from this app: a file is somebody else's bytes until it is checked.
    fn items_json(self, items: &RawValue) -> Option<String> {
        let within = |text: &str, most: usize| !text.trim().is_empty() && text.chars().count() <= most;
        let level = |level: &str| parse_level(level).as_deref() == Some(level);
        match self {
            Kind::Words => {
                let items = serde_json::from_str::<Vec<PreglossItem>>(items.get()).ok()?;
                let good = items.iter().all(|item| {
                    within(&item.quote, pregloss::MAX_QUOTE_CHARS)
                        && within(&item.gloss, pregloss::MAX_ENGLISH_GLOSS_CHARS)
                        && within(&item.lemma, 200)
                        && level(&item.level)
                });
                good.then(|| serde_json::to_string(&items).ok()).flatten()
            }
            Kind::Sentences => {
                let items = serde_json::from_str::<Vec<SentenceItem>>(items.get()).ok()?;
                let good = items.iter().all(|item| {
                    within(&item.sentence, 20_000)
                        && within(&item.translation, sentence_gloss::MAX_TRANSLATION_CHARS)
                        && level(&item.level)
                });
                good.then(|| serde_json::to_string(&items).ok()).flatten()
            }
        }
    }
}

/// A cache key: the text's hash, after the variant it was asked in, if any.
fn is_chunk_hash(key: &str) -> bool {
    let (variant, hash) = key.split_once(':').unwrap_or(("zh", key));
    (1..=16).contains(&variant.len())
        && variant.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && hash.len() == 64
        && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl NotesFile {
    fn rows(&mut self, kind: Kind) -> &mut Rows {
        match kind {
            Kind::Words => &mut self.words,
            Kind::Sentences => &mut self.sentences,
        }
    }

    /// A later version of the app wrote it: its rows are not ours to drop.
    fn has_later_prompt(&self) -> bool {
        self.words.prompt > Kind::Words.prompt() || self.sentences.prompt > Kind::Sentences.prompt()
    }

    /// The rows this version of the app can use, each with its items as text.
    fn take_usable(&mut self, kind: Kind) -> Vec<(Row, String)> {
        let rows = std::mem::take(self.rows(kind));
        if rows.prompt != kind.prompt() {
            return Vec::new();
        }
        let good = |row: Row| {
            let places = row.section >= 0 && row.start.unwrap_or(0) >= 0 && is_chunk_hash(&row.hash);
            let items = places.then(|| kind.items_json(&row.items)).flatten()?;
            Some((row, items))
        };
        rows.rows.into_iter().filter_map(good).collect()
    }
}

enum Content {
    Notes(NotesFile),
    /// Written by a later version of the app.
    Later,
    Broken,
}

fn parse(bytes: &[u8]) -> Content {
    #[derive(Deserialize)]
    struct Version {
        v: i64,
    }
    let Some(json) = unpack(bytes) else {
        return Content::Broken;
    };
    match serde_json::from_slice::<Version>(&json) {
        Ok(Version { v }) if v > FORMAT => return Content::Later,
        Ok(_) => {}
        Err(_) => return Content::Broken,
    }
    match serde_json::from_slice::<NotesFile>(&json) {
        Ok(notes) if (0..=MAX_REV).contains(&notes.rev) => Content::Notes(notes),
        _ => Content::Broken,
    }
}

/// Tells one state of a file from the next without reading it, and changes
/// with what this app can read, so that an update reads the files again.
fn stamp(path: &Path) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    let time = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_nanos();
    let [words, sentences] = Kind::ALL.map(Kind::prompt);
    Some(format!("{}:{time}:{FORMAT}.{words}.{sentences}", meta.len()))
}

/// Whether the file can be read now. One that iCloud holds is asked for, and
/// is there on a later turn.
fn on_this_device(path: &Path) -> bool {
    match icloud::file_readability(path) {
        FileAvailability::Available => true,
        FileAvailability::ICloudPlaceholder => {
            icloud::trigger_download_file(path);
            false
        }
        _ => false,
    }
}

fn read_capped(path: &Path) -> Option<Vec<u8>> {
    if fs::metadata(path).ok()?.len() > MAX_AI_NOTES_BYTES {
        return Some(Vec::new()); // Broken, like any other file we cannot use.
    }
    fs::read(path).ok()
}

fn locked(db: &Db) -> AppResult<std::sync::MutexGuard<'_, Connection>> {
    db.conn.lock().map_err(|error| AppError::Other(error.to_string()))
}

/// A file whose content this library has not taken in yet.
struct Unread {
    rel: String,
    book: String,
    device: Uuid,
}

/// Those of the books in this library, or of `only` one; our own first: a row
/// that a peer has too is still ours.
fn unread(shared_dir: &Path, db: &Db, own: Uuid, only: Option<&str>) -> AppResult<Vec<Unread>> {
    let names = names_in(&shared_dir.join(DIR));
    if names.is_empty() {
        return Ok(Vec::new());
    }
    // Let go before the files are looked at: the folder can be slow.
    let (books, seen) = {
        let conn = db.reader();
        let mut statement = conn.prepare("SELECT id FROM books WHERE ?1 IS NULL OR id = ?1")?;
        let books: HashSet<String> = statement.query_map([only], |row| row.get(0))?.collect::<Result<_, _>>()?;
        let mut statement = conn.prepare("SELECT path, stamp FROM ai_notes_read")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        (books, rows.collect::<Result<HashMap<String, String>, _>>()?)
    };
    let file = |name: String| {
        let rel = format!("{DIR}/{}", listed_name(&name));
        let (book, device) = parse_path(&rel).map(|(book, device)| (book.to_string(), device))?;
        // A book that is not here may still be on its way: nothing is noted.
        if !books.contains(&book) {
            return None;
        }
        let read = stamp(&shared_dir.join(&rel)).is_some_and(|now| seen.get(&rel) == Some(&now));
        (!read).then_some(Unread { rel, book, device })
    };
    let mut files: Vec<Unread> = names.into_iter().filter_map(file).collect();
    files.sort_by_key(|file| file.device != own);
    Ok(files)
}

/// Whether notes for this book are in iCloud and not here yet. Asks for them.
pub fn awaiting_icloud(shared_dir: &Path, db: &Db, own: Uuid, book: &str) -> bool {
    let files = unread(shared_dir, db, own, Some(book)).unwrap_or_default();
    let mut awaited = false;
    for file in files {
        let path = shared_dir.join(&file.rel);
        if icloud::file_readability(&path) == FileAvailability::ICloudPlaceholder {
            icloud::trigger_download_file(&path);
            awaited = true;
        }
    }
    awaited
}

/// Takes in what other devices wrote since the last call, for the books in
/// this library (or `only` one), and returns the books that gained rows. A row
/// that is here already stays as it is. `own` is this device: rows from its
/// own file (the library is a restored backup, say) are its own again.
pub fn read_in(
    shared_dir: &Path,
    db: &Db,
    own: Uuid,
    only: Option<&str>,
    stop: &dyn Fn() -> bool,
) -> AppResult<Vec<String>> {
    let mut gained = Vec::new();
    for Unread { rel, book, device } in unread(shared_dir, db, own, only)? {
        if stop() {
            break;
        }
        // One permit a file, so that iOS can suspend the app in between.
        let _permit = crate::lifecycle::gate().permit();
        let path = shared_dir.join(&rel);
        let now = stamp(&path);
        if !on_this_device(&path) {
            continue;
        }
        let (Some(stamp), Some(bytes)) = (now, read_capped(&path)) else {
            continue;
        };
        let mut rows = Vec::new();
        if let Content::Notes(mut notes) = parse(&bytes) {
            for kind in Kind::ALL {
                rows.extend(notes.take_usable(kind).into_iter().map(|row| (kind, row)));
            }
        }
        let mut conn = locked(db)?;
        let tx = conn.transaction()?;
        let mut added = 0;
        for (kind, (row, items)) in &rows {
            added += tx
                .prepare_cached(&format!(
                    "INSERT OR IGNORE INTO {} (book_id, section_index, chunk_hash, prompt_version,
                                               chunk_char_start, items_json, created_at, from_sync)
                     SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8 FROM books WHERE id = ?1",
                    kind.table()
                ))?
                .execute(params![
                    book,
                    row.section,
                    row.hash,
                    kind.prompt(),
                    row.start,
                    items,
                    row.at,
                    device != own
                ])?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO ai_notes_read (path, book_id, stamp) SELECT ?1, id, ?3 FROM books WHERE id = ?2",
            params![rel, book, stamp],
        )?;
        tx.commit()?;
        if added > 0 && !gained.contains(&book) {
            gained.push(book);
        }
    }
    Ok(gained)
}

/// How long the notes of a deleted book wait for the book's own files.
const WAIT_FOR_BOOK_MS: i64 = 30 * 24 * 60 * 60 * 1000;

/// Removes every device's files for books the reader deleted (a record of the
/// deletion, and no such book) and returns their paths. Each device does it
/// when a deletion reaches it, so a file written meanwhile does not stay.
///
/// `deleting` names the one book this device deletes right now. Without it the
/// notes of a book wait while files of the book itself are still in the folder: the
/// device that deleted it may be asking the reader about that very deletion.
/// Not for ever, as an old cover can stay behind.
pub fn remove_deleted(shared_dir: &Path, db: &Db, deleting: Option<&str>, stop: &dyn Fn() -> bool) -> Vec<String> {
    let mut removed = Vec::new();
    for name in names_in(&shared_dir.join(DIR)) {
        if stop() {
            break;
        }
        let name_here = listed_name(&name);
        // What a crash left between writing a file and putting it in place.
        let half = name_here.strip_suffix(".tmp").map(|stem| format!("{DIR}/{stem}.gz"));
        let rel = format!("{DIR}/{name_here}");
        let Some((book, _)) = parse_path(half.as_deref().unwrap_or(&rel)) else {
            continue;
        };
        let _permit = crate::lifecycle::gate().permit();
        let gone = book_deleted(&db.reader(), book).unwrap_or_else(|error| {
            log::warn!("sync: could not tell whether a book was deleted: {error}");
            false
        });
        // Another book's notes are left to the thread, which knows when.
        if !gone || deleting.map_or_else(|| book_files_remain(shared_dir, db, book), |id| id != book) {
            continue;
        }
        match fs::remove_file(shared_dir.join(DIR).join(&name)) {
            // Somebody else removed it first: the drive's copy still has to go.
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                log::warn!("sync: the notes of a deleted book stay for now: {error}");
            }
            _ if half.is_none() => removed.push(rel),
            _ => {}
        }
    }
    removed
}

fn book_files_remain(shared_dir: &Path, db: &Db, book: &str) -> bool {
    let recent = "SELECT EXISTS(SELECT 1 FROM _tombstones WHERE entity = 'book' AND id = ?1 AND ts > ?2)";
    let since = crate::time::now_ms() - WAIT_FOR_BOOK_MS;
    let recent = db.reader().query_row(recent, params![book, since], |row| row.get(0));
    // The names of all of them carry at least the start of the id
    // (`commands::books::import::book_filename`).
    let id = book.get(..8).unwrap_or(book);
    let has = |dir: &&str| match fs::read_dir(shared_dir.join(dir)) {
        Ok(entries) => entries.flatten().any(|entry| entry.file_name().to_string_lossy().contains(id)),
        Err(error) => error.kind() != std::io::ErrorKind::NotFound,
    };
    recent.unwrap_or(true) && ["books", "sources", "covers"].iter().any(has)
}

fn names_in(dir: &Path) -> Vec<String> {
    let entries = fs::read_dir(dir).into_iter().flatten().flatten();
    entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect()
}

/// An evicted file is listed as `.<name>.icloud`.
fn listed_name(name: &str) -> &str {
    name.strip_prefix('.').and_then(|n| n.strip_suffix(".icloud")).unwrap_or(name)
}

/// Writes this device's file for one book if rows made here are missing from
/// it, and says whether it did. The file keeps every usable row it had, so two
/// histories of one device (a restored backup) end in one file instead of
/// replacing each other's for ever.
///
/// `first` is the first look at this folder, which may be a new one: a file
/// that is missing is written at once. Later it waits like one replaced.
pub fn publish(shared_dir: &Path, db: &Db, own: Uuid, book: &str, now_ms: i64, first: bool) -> AppResult<bool> {
    let state = db
        .reader()
        .query_row(
            "SELECT o.changed, o.published, o.rev, o.stamp, o.written, COALESCE(b.source_format, b.format)
             FROM ai_notes_own o JOIN books b ON b.id = o.book_id WHERE o.book_id = ?1",
            [book],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, String>(5)?,
                ))
            },
        )
        .optional()?;
    let Some((changed, published, stored_rev, stored_stamp, written, format)) = state else {
        return Ok(false);
    };
    // A converted book (MOBI, AZW3) is converted on each device, and not to
    // the same text everywhere: its rows would be drawn in the wrong places.
    if !is_readable_format(&format) {
        return Ok(false);
    }
    let path = shared_dir.join(path_of(book, own));
    let there = icloud::exists_or_placeholder(&path);
    let current = stamp(&path).unwrap_or_default();
    let news = changed > published;
    // Unchanged, or put away by iCloud, which is no reason to fetch it.
    if !news && (current == stored_stamp || (there && current.is_empty())) {
        return Ok(false);
    }
    // A time still to come was written by a clock since set right.
    let lately = (written..written.saturating_add(REPAIR_EVERY_MS)).contains(&now_ms);
    if !news && lately && (there || !first) {
        return Ok(false);
    }
    let mut before = None;
    if there {
        if !on_this_device(&path) {
            return Ok(false);
        }
        let Some(bytes) = read_capped(&path) else {
            return Ok(false);
        };
        match parse(&bytes) {
            Content::Notes(notes) if notes.has_later_prompt() => return Ok(false),
            Content::Notes(notes) => before = Some(notes),
            Content::Later => return Ok(false),
            Content::Broken => {}
        }
    }

    let whole = before.is_some();
    let mut file = before.unwrap_or(NotesFile {
        v: FORMAT,
        rev: 0,
        words: Rows::default(),
        sentences: Rows::default(),
    });
    let mut added = 0;
    let mut total = 0;
    for kind in Kind::ALL {
        let mut rows: Vec<Row> = file.take_usable(kind).into_iter().map(|(row, _)| row).collect();
        let mut keys: HashSet<(i64, String)> = rows.iter().map(|row| (row.section, row.hash.clone())).collect();
        for row in own_rows(&db.reader(), kind, book)? {
            if keys.insert((row.section, row.hash.clone())) {
                rows.push(row);
                added += 1;
            }
        }
        total += rows.len();
        *file.rows(kind) = Rows {
            prompt: kind.prompt(),
            rows,
        };
    }
    // Later than anything this device wrote or that stands in its place,
    // whatever the clock says: the later copy wins on every device.
    let rev = now_ms.max(stored_rev + 1).max(file.rev + 1).min(MAX_REV);
    let mut write = added > 0 || (there && !whole && total > 0);
    let mut stamp_now = current.clone();
    if write {
        file.v = FORMAT;
        file.rev = rev;
        let json = serde_json::to_vec(&file).map_err(|error| AppError::Other(error.to_string()))?;
        let bytes = pack(&json)?;
        if json.len() as u64 > MAX_UNPACKED_BYTES || bytes.len() as u64 > MAX_AI_NOTES_BYTES {
            log::warn!("sync: the notes of one book are too large to share ({} bytes)", bytes.len());
            write = false;
        } else {
            // What was read must still be what stands there, and the book too.
            let in_library = "SELECT EXISTS(SELECT 1 FROM books WHERE id = ?1)";
            let same = |path: &Path| {
                !icloud::has_icloud_placeholder(path)
                    && stamp(path).unwrap_or_default() == current
                    && db.reader().query_row(in_library, [book], |row| row.get(0)).unwrap_or(false)
            };
            match replace_if(&path, &bytes, same)? {
                Some(stamp) => stamp_now = stamp,
                None => return Ok(false), // Read again at the next turn.
            }
        }
    }

    // Not marked as read: it may hold rows of ours that this library lacks.
    locked(db)?.execute(
        "UPDATE ai_notes_own SET published = ?2, rev = MAX(rev, ?3), stamp = ?4, written = ?5
         WHERE book_id = ?1",
        params![
            book,
            changed,
            if write { rev } else { file.rev },
            stamp_now,
            if write { now_ms } else { written }
        ],
    )?;
    Ok(write)
}

/// Replaces the file while iCloud holds still, if `same` finds it as it was
/// read: waiting for iCloud can bring in another copy. Returns the new stamp.
fn replace_if(path: &Path, bytes: &[u8], same: impl Fn(&Path) -> bool) -> AppResult<Option<String>> {
    // Not the folder above: the sync folder may have gone away meanwhile.
    if let Some(folder) = path.parent().filter(|folder| !folder.exists()) {
        fs::create_dir(folder)?;
    }
    let mut done = None;
    icloud::coordinated_write(path, true, |target| {
        let temp = target.with_extension("tmp");
        fs::write(&temp, bytes)?;
        let written = stamp(&temp);
        if !same(target) {
            return fs::remove_file(&temp);
        }
        fs::rename(&temp, target)?;
        done = Some(written.unwrap_or_default());
        Ok(())
    })?;
    Ok(done)
}

/// The rows made on this device that may be shared.
fn own_rows(conn: &Connection, kind: Kind, book: &str) -> AppResult<Vec<Row>> {
    let mut statement = conn.prepare(&format!(
        "SELECT section_index, chunk_hash, chunk_char_start, created_at, items_json FROM {}
         WHERE book_id = ?1 AND prompt_version = ?2 AND from_sync = 0 ORDER BY section_index, chunk_char_start",
        kind.table()
    ))?;
    let rows = statement.query_map(params![book, kind.prompt()], |row| {
        Ok(Row {
            section: row.get(0)?,
            hash: row.get(1)?,
            start: row.get(2)?,
            at: row.get(3)?,
            items: RawValue::from_string(row.get(4)?).unwrap_or_default(),
        })
    })?;
    let rows = rows.collect::<Result<Vec<_>, _>>()?;
    let usable = |row: &Row| is_chunk_hash(&row.hash) && kind.items_json(&row.items).is_some();
    Ok(rows.into_iter().filter(usable).collect())
}

#[cfg(test)]
mod publish_tests;
#[cfg(test)]
mod tests;
