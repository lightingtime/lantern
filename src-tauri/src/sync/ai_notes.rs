//! Word notes (难词预注) and sentence translations (难句译文) shared between a
//! reader's devices, so that what one device paid for is not paid for again.
//!
//! They live beside the event log, not in it: one book's rows can take a
//! megabyte, and every device's snapshot would carry them all toward its
//! 64 MB cap. Each device writes one file per book, `ai-notes/<book id>.<device
//! id>.json.gz`, and nobody else's, and raises `rev` in it each time: the later
//! of two copies is the one to keep, wherever an old one turns up.

pub mod files;
pub mod lookup;
pub mod publisher;

use std::io::Read;

use rusqlite::{params, Connection};
use serde::Deserialize;
use uuid::Uuid;

use super::merge::entity;
use super::validation::validate_entity_id;
use crate::error::AppResult;

/// The one switch. Off: the folder is neither made, read, written, listed on
/// a drive nor cleaned up; what is there stays as it is.
pub const ENABLED: bool = true;

pub const DIR: &str = "ai-notes";
const EXTENSION: &str = ".json.gz";
/// Largest file (compressed) that is written, sent or fetched.
pub const MAX_AI_NOTES_BYTES: u64 = 8 * 1024 * 1024;

/// Largest content once unpacked; a file past it counts as broken.
pub const MAX_UNPACKED_BYTES: u64 = 64 * 1024 * 1024;

/// Highest `rev` believed, far past any clock: a damaged file cannot name one
/// that its owner would never get past.
const MAX_REV: i64 = 1 << 53;

/// What every version of the file carries, whatever else changes.
#[derive(Deserialize)]
struct Head {
    /// Raised by the owner each time it writes the file.
    rev: i64,
}

fn unpack(bytes: &[u8]) -> Option<Vec<u8>> {
    if bytes.len() as u64 > MAX_AI_NOTES_BYTES {
        return None;
    }
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(bytes)
        .take(MAX_UNPACKED_BYTES + 1)
        .read_to_end(&mut out)
        .ok()?;
    (out.len() as u64 <= MAX_UNPACKED_BYTES).then_some(out)
}

/// How far a copy of a file has got, so that the transfer keeps the later one
/// of two. `None` for a broken file, which any whole one replaces.
pub fn revision(bytes: &[u8]) -> Option<i64> {
    let rev = serde_json::from_slice::<Head>(&unpack(bytes)?).ok()?.rev;
    (0..=MAX_REV).contains(&rev).then_some(rev)
}

/// The book and the device a path in the folder names. `None` for anything
/// that is not one of our files.
pub fn parse_path(rel: &str) -> Option<(&str, Uuid)> {
    let name = rel.strip_prefix(DIR)?.strip_prefix('/')?;
    let (book, device) = name.strip_suffix(EXTENSION)?.split_once('.')?;
    validate_entity_id(book).ok()?;
    let uuid = Uuid::parse_str(device).ok()?;
    // One spelling per device, as for its log.
    (device == uuid.hyphenated().to_string()).then_some((book, uuid))
}

/// The file a device keeps for a book.
fn path_of(book: &str, device: Uuid) -> String {
    format!("{DIR}/{book}.{}{EXTENSION}", device.hyphenated())
}

/// Whether the reader deleted this book, here or on another device: there is
/// a record of the deletion and no such book. A book that is merely unknown
/// (its import has not arrived, the library is empty or was replaced) is not
/// deleted, and its files stay.
pub fn book_deleted(conn: &Connection, book_id: &str) -> AppResult<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM _tombstones WHERE entity = ?1 AND id = ?2)
            AND NOT EXISTS(SELECT 1 FROM books WHERE id = ?2)",
        params![entity::BOOK, book_id],
        |row| row.get(0),
    )?)
}

pub(crate) fn pack(json: &[u8]) -> std::io::Result<Vec<u8>> {
    use std::io::Write;
    let mut out = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    out.write_all(json)?;
    out.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack(json: &str) -> Vec<u8> {
        super::pack(json.as_bytes()).unwrap()
    }

    #[test]
    fn a_revision_is_read_from_a_whole_file_only() {
        let file = pack(r#"{"v":9,"rev":7,"later":[]}"#);
        assert_eq!(revision(&file), Some(7));
        assert_eq!(revision(&file[..file.len() / 2]), None);
        assert_eq!(revision(b"not gzip"), None);
        assert_eq!(revision(&pack("{}")), None);
        // Small on the drive, too large unpacked.
        let bomb = pack(&format!(r#"{{"rev":1,"x":"{}"}}"#, " ".repeat(MAX_UNPACKED_BYTES as usize)));
        assert!((bomb.len() as u64) < MAX_AI_NOTES_BYTES);
        assert_eq!(revision(&bomb), None);
    }

    const DEVICE: &str = "aaaaaaaa-0000-4000-8000-00000000000a";

    #[test]
    fn a_path_names_a_book_and_a_device_id() {
        let rel = format!("ai-notes/b-1.{DEVICE}.json.gz");
        assert_eq!(parse_path(&rel), Some(("b-1", Uuid::parse_str(DEVICE).unwrap())));
        for bad in [
            format!("ai-notes/{DEVICE}.json.gz"),
            format!("ai-notes/.{DEVICE}.json.gz"),
            format!("ai-notes/../b.{DEVICE}.json.gz"),
            format!("ai-notes/b.{}.json.gz", DEVICE.to_uppercase()),
            format!("ai-notes/b.{DEVICE}.json"),
            format!("books/b.{DEVICE}.json.gz"),
            "ai-notes/b.Annas-MacBook.json.gz".to_string(),
        ] {
            assert_eq!(parse_path(&bad), None, "{bad}");
        }
    }
}
