use std::path::PathBuf;

use serde_json::{json, Value};
use tempfile::TempDir;

use super::super::pack;
use super::*;

/// A library with one EPUB, b1, and a folder the reader's devices share.
struct Device {
    id: Uuid,
    db: Db,
    dir: TempDir,
}

impl Device {
    fn new() -> Self {
        let dir = TempDir::new().unwrap();
        fs::create_dir(dir.path().join(DIR)).unwrap();
        let device = Self {
            id: Uuid::from_bytes([1; 16]),
            db: Db::init(dir.path()).unwrap(),
            dir,
        };
        device.add_book("b1");
        device
    }

    fn sql(&self, sql: &str) {
        self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn add_book(&self, id: &str) {
        self.sql(&format!(
            "INSERT INTO books (id, title, author, file_path, source_format, status, progress, created_at, updated_at)
             VALUES ('{id}','T','A','books/{id}.epub','epub','reading',0,1,1)"
        ));
    }

    fn path(&self, book: &str, device: Uuid) -> PathBuf {
        self.dir.path().join(format!("{DIR}/{book}.{device}.json.gz"))
    }

    fn read_in(&self) -> Vec<String> {
        read_in(self.dir.path(), &self.db, self.id, None, &|| false).unwrap()
    }

    /// Hash and origin of every word row, then of every sentence row.
    fn rows(&self) -> Vec<(String, bool)> {
        let conn = self.db.conn.lock().unwrap();
        let all = |table: &str| -> Vec<(String, bool)> {
            let sql = format!("SELECT chunk_hash, from_sync FROM {table} ORDER BY 1");
            let mut statement = conn.prepare(&sql).unwrap();
            let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        };
        [all("pregloss_cache"), all("sentence_gloss_cache")].concat()
    }
}

const PEER: Uuid = Uuid::from_bytes([2; 16]);

fn hash(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

fn word(quote: &str, level: &str) -> Value {
    json!({"quote": quote, "lemma": "w", "kind": "idiom", "level": level, "key": true, "gloss": "词"})
}

fn row(hash: &str, section: i64, items: Value) -> Value {
    json!({"section": section, "hash": hash, "start": null, "at": 1, "items": items})
}

fn file(words: Vec<Value>, sentences: Vec<Value>) -> Vec<u8> {
    let part = |rows: Vec<Value>| json!({"prompt": 1, "rows": rows});
    pack(json!({"v": 1, "rev": 1, "words": part(words), "sentences": part(sentences)}).to_string().as_bytes()).unwrap()
}

#[test]
fn notes_of_another_device_are_taken_in_once() {
    let device = Device::new();
    let sentence = json!([{"sentence": "It was.", "level": "B2", "reason": "syntax", "translation": "是的。"}]);
    let words = json!([word("w", "C1")]);
    let bytes = file(vec![row(&hash(1), 0, words)], vec![row(&format!("en:{}", hash(1)), 0, sentence)]);
    fs::write(device.path("b1", PEER), &bytes).unwrap();
    fs::write(device.path("b2", PEER), &bytes).unwrap();
    assert_eq!(device.read_in(), ["b1"]);
    assert_eq!(device.rows(), [(hash(1), true), (format!("en:{}", hash(1)), true)]);
    // Rows that came from elsewhere are not this device's to publish.
    let own = "SELECT COUNT(*) FROM ai_notes_own";
    assert_eq!(device.db.reader().query_row(own, [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    // Read again only once it changes, not even to put back what is gone.
    device.sql("DELETE FROM pregloss_cache");
    assert!(device.read_in().is_empty());
    // The book arrives after its notes.
    device.add_book("b2");
    assert_eq!(device.read_in(), ["b2"]);
}

#[test]
fn a_row_already_here_stays_and_ones_own_file_gives_own_rows() {
    let device = Device::new();
    device.sql(&format!("INSERT INTO pregloss_cache VALUES ('b1',0,'{}',1,NULL,'[]',99,0)", hash(1)));
    let bytes = file(vec![row(&hash(1), 0, json!([word("w", "C1")])), row(&hash(2), 0, json!([]))], vec![]);
    fs::write(device.path("b1", device.id), &bytes).unwrap();
    fs::write(device.path("b1", Uuid::nil()), &bytes).unwrap();
    fs::write(device.path("b1", PEER), &bytes).unwrap();
    assert_eq!(device.read_in(), ["b1"]);
    assert_eq!(device.rows(), [(hash(1), false), (hash(2), false)]);
    let kept = "SELECT items_json || created_at FROM pregloss_cache WHERE created_at = 99";
    assert_eq!(device.db.reader().query_row(kept, [], |row| row.get::<_, String>(0)).unwrap(), "[]99");
}

#[test]
fn an_evicted_a_broken_and_a_later_file_change_nothing() {
    let device = Device::new();
    let path = device.path("b1", PEER);
    let good = file(vec![row(&hash(1), 0, json!([]))], vec![]);
    let placeholder = icloud::icloud_placeholder_path(&path).unwrap();
    fs::write(&placeholder, "a stub").unwrap();
    assert!(device.read_in().is_empty());
    fs::remove_file(&placeholder).unwrap();
    let later = pack(br#"{"v":2,"rev":9,"words":"another shape"}"#).unwrap();
    for bytes in [&good[..good.len() / 2], &later] {
        fs::write(&path, bytes).unwrap();
        assert!(device.read_in().is_empty() && device.rows().is_empty());
    }
    fs::write(&path, &good).unwrap();
    assert_eq!(device.read_in(), ["b1"]);
}

#[test]
fn only_rows_this_app_could_have_made_are_taken() {
    let device = Device::new();
    let variant = format!("en-A2:{}", hash(6));
    let words = vec![
        row(&hash(1), 0, json!([word("w", "C1")])),
        row(&hash(2), 0, json!([word(&"w".repeat(61), "C1")])),
        row(&hash(3), 0, json!([word("w", "D1")])),
        row(&hash(4), -1, json!([])),
        row("short", 0, json!([])),
        row(&hash(5), 0, json!("text")),
        row(&variant, 0, json!([])),
    ];
    let long = json!([{"sentence": "It was.", "level": "B2", "reason": "syntax", "translation": "长".repeat(301)}]);
    fs::write(device.path("b1", PEER), file(words, vec![row(&hash(7), 0, long)])).unwrap();
    assert_eq!(device.read_in(), ["b1"]);
    assert_eq!(device.rows(), [(hash(1), true), (variant, true)]);

    // Answers to another prompt.
    let other = json!({"v": 1, "rev": 2, "words": {"prompt": 9, "rows": [row(&hash(8), 0, json!([]))]}});
    fs::write(device.path("b1", PEER), pack(other.to_string().as_bytes()).unwrap()).unwrap();
    assert!(device.read_in().is_empty());
}

/// The AI answers a passage whose row, from another device, cannot be used
/// or came in meanwhile.
#[test]
fn a_row_made_again_here_is_this_devices_to_share() {
    use crate::commands::pregloss::{chunk_section, ensure_chunks, PreglossChunkResult};
    use tauri::async_runtime::block_on;
    let device = Device::new();
    let block = crate::ai::grounding::extract::BlockText {
        text: "It was a bright cold day in April, and the clocks were striking thirteen.".into(),
        char_start: None,
        char_end: None,
    };
    let chunks = chunk_section(&[block], 100);
    let answer = |_| async { Ok(r#"{"items": []}"#.to_string()) };
    let own = "SELECT COALESCE(SUM(changed), 0) FROM ai_notes_own";
    let changed = || device.db.reader().query_row(own, [], |row| row.get::<_, i64>(0)).unwrap();
    let make = || {
        let words: AppResult<Vec<PreglossChunkResult>> = block_on(ensure_chunks(&device.db, "b1", 0, &chunks, answer));
        words.unwrap();
        block_on(sentence_gloss::ensure_chunks(&device.db, "b1", 0, &chunks, answer)).unwrap();
    };
    make();
    assert_eq!(changed(), 2);
    for table in ["pregloss_cache", "sentence_gloss_cache"] {
        device.sql(&format!("UPDATE {table} SET items_json = 'x', from_sync = 1"));
    }
    device.sql("DELETE FROM ai_notes_own");
    make();
    assert_eq!(changed(), 2);
    assert!(device.rows().iter().all(|(_, from_sync)| !from_sync));

    // An answer that comes after the book was deleted leaves no work behind.
    device.sql("PRAGMA foreign_keys = OFF; DELETE FROM books");
    assert_eq!(changed(), 0);
    device.sql("DELETE FROM pregloss_cache");
    make();
    assert_eq!(changed(), 0);
}
