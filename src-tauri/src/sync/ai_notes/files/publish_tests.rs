use std::path::PathBuf;

use serde_json::{json, Value};
use tempfile::TempDir;

use super::*;

const NOW: i64 = 1_800_000_000_000;

/// A library with one EPUB, b1, in front of a folder it may share.
struct Device {
    id: Uuid,
    db: Db,
    shared: PathBuf,
    _dir: TempDir,
}

impl Device {
    fn new(n: u8, shared: &TempDir) -> Self {
        let dir = TempDir::new().unwrap();
        let device = Self {
            id: Uuid::from_bytes([n; 16]),
            db: Db::init(dir.path()).unwrap(),
            shared: shared.path().to_path_buf(),
            _dir: dir,
        };
        device.add_book("b1", "epub");
        device
    }

    fn sql(&self, sql: &str) {
        self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn add_book(&self, id: &str, format: &str) {
        self.sql(&format!(
            "INSERT INTO books (id, title, author, file_path, source_format, status, progress, created_at, updated_at)
             VALUES ('{id}','T','A','books/{id}.epub','{format}','reading',0,1,1)"
        ));
    }

    /// As the AI's answer for passage `n` of a chapter is kept.
    fn make(&self, book: &str, n: u8) {
        let word = json!([{"quote": format!("word{n}"), "lemma": "word", "kind": "idiom", "level": "C1",
                           "key": true, "gloss": "词"}]);
        let sentence = json!([{"sentence": "It was.", "level": "B2", "reason": "syntax", "translation": "是的。"}]);
        self.sql(&format!(
            "INSERT INTO pregloss_cache VALUES ('{book}',0,'{0}',1,{n},'{word}',5,0);
             INSERT INTO sentence_gloss_cache VALUES ('{book}',0,'en:{0}',1,NULL,'{sentence}',5,0);",
            hash(n)
        ));
    }

    fn rows(&self) -> Vec<String> {
        let conn = self.db.conn.lock().unwrap();
        let mut statement = conn
            .prepare(
                "SELECT book_id || section_index || chunk_hash || quote(chunk_char_start) || created_at, items_json
                 FROM (SELECT * FROM pregloss_cache UNION ALL SELECT * FROM sentence_gloss_cache) ORDER BY 1",
            )
            .unwrap();
        let rows = statement
            .query_map([], |row| {
                let items: Value = serde_json::from_str(&row.get::<_, String>(1)?).unwrap();
                Ok(format!("{} {items}", row.get::<_, String>(0)?))
            })
            .unwrap();
        rows.collect::<Result<_, _>>().unwrap()
    }

    fn publish(&self, now: i64) -> bool {
        publish(&self.shared, &self.db, self.id, "b1", now, true).unwrap()
    }

    fn read_in(&self) -> Vec<String> {
        read_in(&self.shared, &self.db, self.id, None, &|| false).unwrap()
    }

    fn path(&self) -> PathBuf {
        self.shared.join(path_of("b1", self.id))
    }

    fn rev(&self) -> i64 {
        super::super::revision(&fs::read(self.path()).unwrap()).unwrap()
    }
}

fn hash(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

#[test]
fn what_one_device_made_arrives_on_another_and_does_not_come_back() {
    let shared = TempDir::new().unwrap();
    let (mac, phone) = (Device::new(1, &shared), Device::new(2, &shared));
    assert!(!mac.publish(NOW) && mac.read_in().is_empty());
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    assert!(!mac.publish(NOW + 1), "nothing new");
    assert_eq!(phone.read_in(), ["b1"]);
    assert_eq!(phone.rows(), mac.rows());
    assert!(phone.read_in().is_empty());
    // The Mac's rows are the Mac's to send.
    assert!(!phone.publish(NOW));
    phone.make("b1", 2);
    assert!(phone.publish(NOW));
    assert_eq!(own_rows(&phone.db.reader(), Kind::Words, "b1").unwrap().len(), 1);
    assert_eq!(mac.read_in(), ["b1"]);
    assert_eq!(phone.rows(), mac.rows());
    assert!(!mac.publish(NOW + 2 * REPAIR_EVERY_MS));
}

#[test]
fn a_converted_book_is_not_shared() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.sql("UPDATE books SET source_format = 'mobi'");
    mac.make("b1", 1);
    assert!(!mac.publish(NOW));
    assert!(!mac.path().exists());
}

#[test]
fn a_restored_backup_goes_on_from_its_own_file() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    mac.make("b1", 2);
    assert!(mac.publish(NOW));
    // The same device with an older library, and a clock now set right.
    let restored = Device::new(1, &shared);
    restored.make("b1", 1);
    restored.make("b1", 3);
    let early = NOW - 1_000_000;
    assert!(restored.publish(early));
    assert_eq!(restored.rev(), NOW + 1);
    assert_eq!(restored.read_in(), ["b1"]);
    assert_eq!(restored.rows().len(), 6);
    // Its own rows again, and all in the file: nothing more to write.
    assert_eq!(own_rows(&restored.db.reader(), Kind::Words, "b1").unwrap().len(), 3);
    assert!(!restored.publish(early));
    restored.make("b1", 4);
    assert!(restored.publish(early));
    assert_eq!(restored.rev(), NOW + 2);
}

#[test]
fn an_old_copy_that_keeps_coming_back_costs_one_write_an_hour() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    let old = fs::read(mac.path()).unwrap();
    mac.make("b1", 2);
    assert!(mac.publish(NOW + 1));
    let mut writes = 0;
    for minute in 1..=180 {
        fs::write(mac.path(), &old).unwrap();
        mac.read_in();
        writes += usize::from(mac.publish(NOW + 1 + minute * 60_000));
    }
    assert_eq!(writes, 3);
    assert_eq!(mac.rev(), NOW + 1 + REPAIR_EVERY_MS * 3);
    // One that is gone waits as well, except in a folder looked at anew.
    fs::remove_file(mac.path()).unwrap();
    let soon = NOW + 1 + 181 * 60_000;
    assert!(!publish(&mac.shared, &mac.db, mac.id, "b1", soon, false).unwrap());
    assert!(mac.publish(soon));
}

#[test]
fn an_evicted_file_is_waited_for() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    let placeholder = icloud::icloud_placeholder_path(&mac.path()).unwrap();
    fs::rename(mac.path(), &placeholder).unwrap();
    mac.make("b1", 2);
    assert!(!mac.publish(NOW + 1) && !mac.path().exists());
    assert!(Device::new(2, &shared).read_in().is_empty());
    fs::rename(&placeholder, mac.path()).unwrap();
    assert!(mac.publish(NOW + 1));
}

#[test]
fn a_broken_file_is_absent_and_a_later_format_is_left_alone() {
    let shared = TempDir::new().unwrap();
    let (mac, phone) = (Device::new(1, &shared), Device::new(2, &shared));
    mac.make("b1", 1);
    fs::create_dir_all(shared.path().join(DIR)).unwrap();
    fs::write(mac.path(), "half a file").unwrap();
    assert!(phone.read_in().is_empty());
    assert!(mac.publish(NOW));
    assert_eq!(phone.read_in(), ["b1"]);

    let later = pack(br#"{"v":2,"rev":9,"words":"another shape"}"#).unwrap();
    fs::write(mac.path(), &later).unwrap();
    mac.make("b1", 2);
    assert!(!mac.publish(NOW + 1) && phone.read_in().is_empty());
    assert_eq!(fs::read(mac.path()).unwrap(), later);
}

#[test]
fn a_clock_set_right_does_not_stop_the_repair() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    let year = 365 * 24 * REPAIR_EVERY_MS;
    mac.make("b1", 1);
    assert!(mac.publish(NOW + year));
    let old = fs::read(mac.path()).unwrap();
    mac.make("b1", 2);
    assert!(mac.publish(NOW + year));
    let rev = mac.rev();
    let mut writes = 0;
    for minute in 0..120 {
        fs::write(mac.path(), &old).unwrap();
        writes += usize::from(mac.publish(NOW + minute * 60_000));
    }
    assert_eq!(writes, 2);
    assert!(mac.publish(NOW + 180 * 60_000));
    assert_eq!(mac.rev(), rev + 3);
}

#[test]
fn a_file_that_changed_since_it_was_read_is_not_written_over() {
    let shared = TempDir::new().unwrap();
    let path = shared.path().join("ai-notes/f.json.gz");
    let first = replace_if(&path, b"one", |path| !path.exists()).unwrap();
    assert_eq!(first, stamp(&path));
    assert_eq!(replace_if(&path, b"two", |path| !path.exists()).unwrap(), None);
    assert_eq!(fs::read(&path).unwrap(), b"one");
    assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
}

#[test]
fn a_write_the_library_did_not_note_is_not_repeated() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    mac.sql("UPDATE ai_notes_own SET published = 0, rev = 0, stamp = '', written = 0");
    assert!(!mac.publish(NOW + 1));
    mac.make("b1", 2);
    assert!(mac.publish(NOW - 5));
    assert_eq!(mac.rev(), NOW + 1);
}

/// The file on the drive is found only after this library wrote its own.
#[test]
fn a_later_copy_known_only_to_the_drive_is_taken_over() {
    let (shared, drive) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let before = Device::new(1, &drive);
    before.make("b1", 1);
    assert!(before.publish(NOW + 500));
    let restored = Device::new(1, &shared);
    restored.make("b1", 2);
    assert!(restored.publish(NOW));
    // The transfer keeps the later one of the two.
    fs::copy(before.path(), restored.path()).unwrap();
    assert_eq!(restored.read_in(), ["b1"]);
    assert!(restored.publish(NOW + REPAIR_EVERY_MS));
    assert_eq!(restored.rev(), NOW + REPAIR_EVERY_MS);
    let phone = Device::new(2, &shared);
    assert_eq!(phone.read_in(), ["b1"]);
    assert_eq!(phone.rows(), restored.rows());
    assert_eq!(phone.rows().len(), 4);
}

#[test]
fn a_book_past_the_size_limit_is_left_as_it_was_until_something_new_is_made() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    mac.make("b1", 1);
    assert!(mac.publish(NOW));
    let small = fs::read(mac.path()).unwrap();
    {
        // Text that does not pack: about 11 KB a row.
        let mut conn = mac.db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        for section in 1..=850 {
            let text: String = (0..600).map(|_| Uuid::new_v4().simple().to_string()).collect();
            let items = json!([{"sentence": text, "level": "B2", "reason": "syntax", "translation": "是"}]);
            tx.execute(
                "INSERT INTO sentence_gloss_cache VALUES ('b1', ?1, ?2, 1, NULL, ?3, 5, 0)",
                params![section, hash(1), items.to_string()],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }
    assert!(!mac.publish(NOW + 1));
    assert_eq!(fs::read(mac.path()).unwrap(), small);
    let noted = |mac: &Device| {
        let sql = "SELECT changed = published FROM ai_notes_own";
        mac.db.reader().query_row(sql, [], |row| row.get::<_, bool>(0)).unwrap()
    };
    assert!(noted(&mac) && !mac.publish(NOW + 2 * REPAIR_EVERY_MS));
    mac.make("b1", 2);
    assert!(!noted(&mac));
}

#[test]
fn files_go_only_with_a_record_of_the_deletion() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    let folder = shared.path().join(DIR);
    fs::create_dir_all(&folder).unwrap();
    let id = mac.id;
    let names = |book: &str| [format!("{book}.{id}.json.gz"), format!("{book}.{id}.json.tmp"), format!(".{book}.{}.json.gz.icloud", Uuid::nil())];
    for name in ["b1", "gone", "unknown"].iter().flat_map(|book| names(book)) {
        fs::write(folder.join(name), "x").unwrap();
    }
    // b1 was deleted once and is here again.
    mac.sql("INSERT INTO _tombstones (entity, id, ts) VALUES ('book', 'gone', 1), ('book', 'b1', 1)");
    let mut removed = remove_deleted(shared.path(), &mac.db, None, &|| false);
    removed.sort();
    assert_eq!(removed, [format!("{DIR}/gone.{}.json.gz", Uuid::nil()), format!("{DIR}/gone.{id}.json.gz")]);
    assert_eq!(fs::read_dir(&folder).unwrap().count(), 6);
    assert!(names("unknown").iter().chain(&names("b1")).all(|name| folder.join(name).exists()));
}

/// The device that deleted the book may still be asking about it (the brake).
#[test]
fn notes_wait_for_the_files_of_their_book() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    let book = "0a1b2c3d-0000-4000-8000-000000000001";
    let remove = |deleting| remove_deleted(shared.path(), &mac.db, deleting, &|| false);
    let rel = path_of(book, mac.id);
    let place = |rel: &str| {
        let path = shared.path().join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "x").unwrap();
    };
    let now = crate::time::now_ms();
    mac.sql(&format!("INSERT INTO _tombstones (entity, id, ts) VALUES ('book', '{book}', {now})"));
    for file in ["books/a-title_0a1b2c3d.epub", "sources/.a-title_0a1b2c3d.txt.icloud", &format!("covers/{book}.ff.img")] {
        place(&rel);
        place(file);
        assert!(remove(None).is_empty());
        assert_eq!(remove(Some(book)), std::slice::from_ref(&rel));
        place(&rel);
        fs::remove_file(shared.path().join(file)).unwrap();
        assert_eq!(remove(None), std::slice::from_ref(&rel));
    }
    // A cover nobody took away does not keep them for ever.
    place(&rel);
    place(&format!("covers/{book}.img"));
    mac.sql(&format!("UPDATE _tombstones SET ts = {}", now - WAIT_FOR_BOOK_MS));
    assert_eq!(remove(None), [rel]);
}

#[test]
fn one_file_that_stays_does_not_keep_the_others() {
    let shared = TempDir::new().unwrap();
    let mac = Device::new(1, &shared);
    let folder = shared.path().join(DIR);
    // A folder cannot be removed as a file.
    fs::create_dir_all(folder.join(format!("gone.{}.json.gz", Uuid::nil()))).unwrap();
    mac.sql("INSERT INTO _tombstones (entity, id, ts) VALUES ('book', 'gone', 1)");
    let rels = [2, 3].map(|n| path_of("gone", Uuid::from_bytes([n; 16])));
    for rel in &rels {
        fs::write(shared.path().join(rel), "x").unwrap();
    }
    assert!(remove_deleted(shared.path(), &mac.db, None, &|| true).is_empty());
    let mut removed = remove_deleted(shared.path(), &mac.db, None, &|| false);
    removed.sort();
    assert_eq!(removed, rels);
}
