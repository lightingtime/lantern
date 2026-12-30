//! G1 end-to-end: an older reader meets units written for a newer one.
//!
//! Each scenario compares the older device, after it upgrades, with a device
//! that read everything in order at the current version: every synced row must
//! be equal (`state_of`). The wire is written by hand so a test can declare
//! what a future writer would (`v`, `min_reader`, `sections`) and play the
//! older build with `ReplayEngine::reading_at`.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use serde_json::{json, Map, Value};
use tempfile::TempDir;

use crate::db::Db;
use crate::sync::compat::ReaderVersions;
use crate::sync::events::*;
use crate::sync::log::EventLog;
use crate::sync::replay::ReplayEngine;
use crate::sync::snapshot::{Snapshot, SnapshotState};

const PEER: &str = "dev-A";

struct Device {
    db: Db,
    shared: std::path::PathBuf,
    name: String,
}

impl Device {
    fn new(shared: &Path, root: &Path, name: &str) -> Self {
        let conn = Connection::open_in_memory().unwrap();
        Db::run_migrations_on(&conn).unwrap();
        crate::db::register_unicode_lower(&conn).unwrap();
        let conn = Arc::new(crate::db::ConnMutex::new(conn));
        let db = Db {
            read_conn: Arc::new(crate::db::ReadPool::single(conn.clone())),
            conn,
            data_dir: Arc::new(Mutex::new(root.to_path_buf())),
            local_dir: Arc::new(Mutex::new(root.to_path_buf())),
        };
        Self {
            db,
            shared: shared.to_path_buf(),
            name: name.to_string(),
        }
    }

    /// One tick, reading at `reader`.
    fn tick(&self, reader: ReaderVersions) {
        self.tick_in_chunks(reader, usize::MAX);
    }

    /// One tick, reading at `reader` and applying snapshots `rows` rows per
    /// write transaction.
    fn tick_in_chunks(&self, reader: ReaderVersions, rows: usize) {
        let log_path = self
            .shared
            .join("logs")
            .join(format!("{}.jsonl", self.name));
        let log = Arc::new(EventLog::open(&log_path, &self.name, false).unwrap());
        ReplayEngine::new(self.shared.clone(), self.name.clone(), log)
            .reading_at(reader)
            .snapshot_chunk_rows(rows)
            .tick(&self.db)
            .unwrap();
    }

    /// Every synced row on this device.
    fn state(&self) -> SnapshotState {
        let conn = self.db.conn.lock().unwrap();
        Snapshot::from_legacy_db(&conn, "probe").unwrap().state
    }

    fn replay_state(&self, peer: &str) -> (Option<String>, Option<i64>, Option<i64>) {
        let conn = self.db.conn.lock().unwrap();
        conn.query_row(
            "SELECT last_event_id, skipped_event_reader, skipped_snapshot_reader
             FROM _replay_state WHERE peer_device = ?1",
            [peer],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap_or((None, None, None))
    }

    fn count(&self, table: &str) -> i64 {
        self.db
            .conn
            .lock()
            .unwrap()
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap()
    }

    fn definition(&self, id: &str) -> Option<String> {
        self.db
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT definition FROM vocab_words WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .ok()
    }
}

/// An older build: event and snapshot readers one below this build's.
const OLD: ReaderVersions = ReaderVersions {
    event: crate::sync::compat::READER_EVENT_VERSION - 1,
    snapshot: crate::sync::compat::READER_SNAPSHOT_VERSION - 1,
};
const NOW: ReaderVersions = ReaderVersions::CURRENT;
/// The pair shipped builds use, also in a test build with the switch on.
const SHIPPED: ReaderVersions = ReaderVersions::for_sync_repair(false);

fn setup() -> (TempDir, std::path::PathBuf) {
    let dir = TempDir::new().unwrap();
    let shared = dir.path().join("shared");
    fs::create_dir_all(shared.join("logs")).unwrap();
    (dir, shared)
}

fn ev(ts: i64, body: EventBody) -> Event {
    Event {
        id: ulid::Ulid::from_parts(ts as u64, 1).to_string(),
        ts,
        device: PEER.to_string(),
        v: EVENT_SCHEMA_VERSION,
        body,
        extra: Map::new(),
    }
}

/// One line as a writer declaring `v` / `min_reader` would put it on disk.
fn line(event: &Event, v: u32, min_reader: Option<u32>) -> Value {
    let mut value = serde_json::to_value(event).unwrap();
    value["v"] = json!(v);
    if let Some(min) = min_reader {
        value["min_reader"] = json!(min);
    }
    value
}

/// A line the older reader understands: what the future writer would stamp on
/// a unit that did not change.
fn plain(event: &Event) -> Value {
    line(event, OLD.event, None)
}

fn write_log(shared: &Path, lines: &[Value]) {
    let mut bytes = Vec::new();
    for l in lines {
        bytes.extend_from_slice(&serde_json::to_vec(l).unwrap());
        bytes.push(b'\n');
    }
    fs::write(shared.join("logs").join(format!("{PEER}.jsonl")), bytes).unwrap();
}

/// A snapshot of `events` as written by `PEER`, with `sections` declared on the
/// header the way a future writer would.
fn write_snapshot(shared: &Path, events: &[Event], header_v: u32, sections: Value) {
    let snap = Snapshot::from_events(PEER, events).unwrap();
    let mut value = serde_json::to_value(&snap).unwrap();
    value["v"] = json!(header_v);
    value["sections"] = sections;
    fs::write(
        shared.join("logs").join(format!("{PEER}.snapshot.json")),
        serde_json::to_vec(&value).unwrap(),
    )
    .unwrap();
}

fn import(id: &str) -> EventBody {
    EventBody::BookImport(BookImportPayload {
        id: id.into(),
        title: "T".into(),
        author: "A".into(),
        description: None,
        cover_path: None,
        file_path: format!("books/{id}.epub"),
        format: "epub".into(),
        source_format: None,
        render_format: None,
        source_file_path: None,
        source_sha256: None,
        conversion_version: 0,
        genre: None,
        pages: Some(100),
    })
}

fn highlight(id: &str) -> EventBody {
    EventBody::HighlightAdd(HighlightPayload {
        id: id.into(),
        book_id: "b1".into(),
        cfi_range: format!("epubcfi(/6/4!/4/{id})"),
        color: "yellow".into(),
        text_content: Some("a passage".into()),
    })
}

fn pregloss(lemma: &str) -> EventBody {
    EventBody::PreglossFeedbackSet(PreglossFeedbackPayload {
        lemma: lemma.into(),
        sense: String::new(),
        known: true,
        source: "know_button".into(),
        difficulty: 3.5,
    })
}

fn add_vocab(id: &str, definition: &str) -> EventBody {
    EventBody::VocabAdd(VocabPayload {
        id: id.into(),
        book_id: Some("b1".into()),
        word: "thither".into(),
        definition: definition.into(),
        context_sentence: Some("She went thither at once.".into()),
        context_explanation: None,
        cfi: None,
        mastery: "new".into(),
        review_count: 0,
        next_review_at: None,
        review_interval_days: 0,
        last_reviewed_at: None,
        last_review_rating: None,
        fsrs_stability: None,
        fsrs_difficulty: None,
        fsrs_version: 1,
        created_at: None,
        mastery_source: "manual".into(),
        mastery_reason: None,
        list_status: "confirmed".into(),
        card_snapshot: None,
        source: "book".into(),
        source_label: None,
    })
}

fn definition_set(id: &str, definition: &str) -> EventBody {
    EventBody::VocabDefinitionSet {
        id: id.into(),
        definition: definition.into(),
        displaced_explanation: None,
    }
}

fn mastery(id: &str, reviewed_at: i64) -> EventBody {
    EventBody::VocabMasterySet {
        id: id.into(),
        mastery: "learning".into(),
        next_review_at: Some(reviewed_at + 86_400_000),
        review_count: 1,
        review_interval_days: 1,
        last_reviewed_at: Some(reviewed_at),
        last_review_rating: Some("good".into()),
        fsrs_stability: None,
        fsrs_difficulty: None,
        fsrs_version: 1,
        mastery_source: "manual".into(),
        mastery_reason: None,
    }
}

fn setting(key: &str, value: &str) -> EventBody {
    EventBody::SettingSet(SettingPayload {
        book: None,
        key: key.into(),
        value: Some(value.into()),
    })
}

/// The device that read everything in order, at this build's version.
fn in_order(shared: &Path, root: &Path) -> SnapshotState {
    let device = Device::new(shared, &root.join("in-order"), "dev-N");
    device.tick(NOW);
    device.state()
}

// ---------------------------------------------------------------------------
// Skippable: a new entity type, and a settings key with its own clock.
// ---------------------------------------------------------------------------

/// An older reader leaves out a new entity type and a newly synced settings
/// key, keeps applying everything else from that peer, and after upgrading
/// reads the peer again and ends equal to a device that read it in order.
#[test]
fn skipped_new_entity_and_settings_key_arrive_after_upgrade() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_150, setting("font_family", "Literata")),
        ev(1_200, highlight("h1")),
    ];
    write_log(
        &shared,
        &[
            plain(&events[0]),
            line(&events[1], NOW.event, Some(OLD.event)),
            line(&events[2], NOW.event, Some(OLD.event)),
            plain(&events[3]),
        ],
    );

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0, "skipped, not applied");
    assert_eq!(
        old.count("highlights"),
        1,
        "later events from the peer still apply"
    );
    let (watermark, skipped_event, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[3].id.as_str()));
    assert_eq!(skipped_event, Some(i64::from(OLD.event)));

    // Reading again at the same version changes nothing.
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0);

    old.tick(NOW);
    assert_eq!(old.count("pregloss_feedback"), 1);
    assert_eq!(
        old.replay_state(PEER).1,
        None,
        "mark cleared after the re-read"
    );
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// A line whose type this build cannot even parse is skipped or stopped at by
/// what its envelope declares.
#[test]
fn an_unknown_type_is_skipped_or_stopped_at_as_declared() {
    let (dir, shared) = setup();
    let events = [ev(1_000, import("b1")), ev(1_200, highlight("h1"))];
    let future = |min_reader: Option<u32>| {
        let mut value = json!({
            "id": ulid::Ulid::from_parts(1_100, 1).to_string(),
            "ts": 1_100,
            "device": PEER,
            "v": NOW.event + 1,
            "type": "future.thing.set",
            "payload": {"id": "x"},
        });
        if let Some(min) = min_reader {
            value["min_reader"] = json!(min);
        }
        value
    };

    write_log(
        &shared,
        &[
            plain(&events[0]),
            future(Some(NOW.event)),
            plain(&events[1]),
        ],
    );
    let skipping = Device::new(&shared, &dir.path().join("a"), "dev-O");
    skipping.tick(NOW);
    assert_eq!(skipping.count("highlights"), 1);
    assert_eq!(skipping.replay_state(PEER).1, Some(i64::from(NOW.event)));

    write_log(
        &shared,
        &[plain(&events[0]), future(None), plain(&events[1])],
    );
    let stopping = Device::new(&shared, &dir.path().join("b"), "dev-P");
    stopping.tick(NOW);
    assert_eq!(stopping.count("books"), 1, "lines before the stop apply");
    assert_eq!(stopping.count("highlights"), 0, "nothing after it does");
    let (watermark, skipped, _) = stopping.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[0].id.as_str()));
    assert_eq!(skipped, None);
}

// ---------------------------------------------------------------------------
// Must stop: counterexample 2 (a partial update under a shared row clock, or
// a field added to an existing entity — the same shape).
// ---------------------------------------------------------------------------

fn shared_clock_log() -> [Event; 4] {
    [
        ev(1_000, import("b1")),
        ev(1_050, add_vocab("v1", "old gloss")),
        ev(1_100, definition_set("v1", "new gloss")),
        ev(1_300, mastery("v1", 1_300)),
    ]
}

/// Declared as it must be (`min_reader = v`): the older reader stops before
/// the definition change, takes nothing after it, and after upgrading carries
/// on from there. It ends equal to the in-order device.
#[test]
fn a_shared_clock_update_stops_older_readers_and_converges_after_upgrade() {
    let (dir, shared) = setup();
    let events = shared_clock_log();
    write_log(
        &shared,
        &[
            plain(&events[0]),
            plain(&events[1]),
            line(&events[2], NOW.event, None),
            plain(&events[3]),
        ],
    );
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    let (watermark, skipped, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(events[1].id.as_str()));
    assert_eq!(
        skipped, None,
        "stopping skips nothing, so nothing to re-read"
    );

    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// Why it must stop: declared skippable, the older reader applies the later
/// review, which takes the row clock, and the re-read definition change then
/// loses to it. The two devices never agree.
#[test]
fn a_shared_clock_update_declared_skippable_would_diverge() {
    let (dir, shared) = setup();
    let events = shared_clock_log();
    write_log(
        &shared,
        &[
            plain(&events[0]),
            plain(&events[1]),
            line(&events[2], NOW.event, Some(OLD.event)),
            plain(&events[3]),
        ],
    );
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    old.tick(NOW);
    if crate::sync::SYNC_REPAIR_ENABLED {
        // Repair gives each field group its own clock, so the review no
        // longer outranks the definition.
        assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
        assert_eq!(old.state(), in_order(&shared, dir.path()));
        return;
    }
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_ne!(old.state(), in_order(&shared, dir.path()));
}

// ---------------------------------------------------------------------------
// Snapshots: counterexample 1 (a field added to an existing section) and a
// skippable new section.
// ---------------------------------------------------------------------------

/// The older reader already holds the word at an older clock. The peer then
/// changed it and compacted, and reviewed it afterwards (the log tail).
fn compacted_after(
    shared: &Path,
    old: &Device,
    header_min_reader: Option<u32>,
    sections: Value,
) -> [Event; 4] {
    let events = shared_clock_log();
    write_log(shared, &[plain(&events[0]), plain(&events[1])]);
    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));

    write_snapshot(shared, &events[..3], NOW.snapshot, sections);
    let mut snapshot: Value = serde_json::from_slice(
        &fs::read(shared.join("logs").join(format!("{PEER}.snapshot.json"))).unwrap(),
    )
    .unwrap();
    snapshot["id"] = json!(events[2].id);
    if let Some(min) = header_min_reader {
        snapshot["min_reader"] = json!(min);
    }
    snapshot["truncated_before"] = json!(events[2].id);
    fs::write(
        shared.join("logs").join(format!("{PEER}.snapshot.json")),
        serde_json::to_vec(&snapshot).unwrap(),
    )
    .unwrap();
    write_log(shared, &[plain(&events[3])]);
    events
}

/// Declared as it must be: the whole snapshot stops the older reader, and so
/// does the log behind it (applying the tail would carry the watermark past
/// the snapshot). After upgrading it applies both and converges.
#[test]
fn a_field_added_to_an_existing_section_stops_the_whole_peer() {
    let (dir, shared) = setup();
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    let events = compacted_after(
        &shared,
        &old,
        None,
        json!({"vocab_words": {"v": NOW.snapshot}}),
    );

    old.tick(OLD);
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_eq!(
        old.replay_state(PEER).0.as_deref(),
        Some(events[1].id.as_str()),
        "the log tail is held back behind the snapshot"
    );

    old.tick(NOW);
    assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// Why: declared skippable, the older reader leaves the section out, applies
/// the review on top of its older copy, and the re-read section then loses to
/// that review's clock.
#[test]
fn a_field_added_to_an_existing_section_declared_skippable_would_diverge() {
    let (dir, shared) = setup();
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    compacted_after(
        &shared,
        &old,
        Some(OLD.snapshot),
        json!({"vocab_words": {"v": NOW.snapshot, "min_reader": OLD.snapshot}}),
    );
    old.tick(OLD);
    old.tick(NOW);
    if crate::sync::SYNC_REPAIR_ENABLED {
        // Repair gives each field group its own clock, so the review no
        // longer outranks the definition.
        assert_eq!(old.definition("v1").as_deref(), Some("new gloss"));
        assert_eq!(old.state(), in_order(&shared, dir.path()));
        return;
    }
    assert_eq!(old.definition("v1").as_deref(), Some("old gloss"));
    assert_ne!(old.state(), in_order(&shared, dir.path()));
}

/// A new section is left out by an older reader, the rest of the snapshot
/// applies, and the section arrives after upgrading.
#[test]
fn a_skipped_new_section_arrives_after_upgrade() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_200, highlight("h1")),
    ];
    write_snapshot(
        &shared,
        &events,
        NOW.snapshot,
        json!({"pregloss_feedback": {"v": NOW.snapshot, "min_reader": OLD.snapshot}}),
    );
    // The header asks for this build's version but lets the older one skip.
    let path = shared.join("logs").join(format!("{PEER}.snapshot.json"));
    let mut snapshot: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    snapshot["min_reader"] = json!(OLD.snapshot);
    fs::write(&path, serde_json::to_vec(&snapshot).unwrap()).unwrap();

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    assert_eq!(old.count("pregloss_feedback"), 0);
    assert_eq!(old.count("highlights"), 1);
    assert_eq!(old.replay_state(PEER).2, Some(i64::from(OLD.snapshot)));

    old.tick(NOW);
    assert_eq!(old.count("pregloss_feedback"), 1);
    assert_eq!(old.replay_state(PEER).2, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

// ---------------------------------------------------------------------------
// The weave style keys (event 17 / snapshot 13), as this build writes them.
// ---------------------------------------------------------------------------

fn setting_value(device: &Device, key: &str) -> Option<String> {
    device
        .db
        .conn
        .lock()
        .unwrap()
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
            r.get(0)
        })
        .ok()
}

fn clear_setting(key: &str) -> EventBody {
    EventBody::SettingSet(SettingPayload {
        book: None,
        key: key.into(),
        value: None,
    })
}

/// A reader at 16 skips the weave keys this build's log writer stamps, keeps
/// applying the rest of the peer's log, and takes the keys after upgrading.
#[test]
fn weave_style_keys_in_the_log_are_skipped_by_a_16_reader_and_arrive_after_upgrade() {
    let reader_16_12 = ReaderVersions {
        event: crate::sync::compat::EVENT_BASELINE,
        snapshot: crate::sync::compat::SNAPSHOT_BASELINE,
    };
    let (dir, shared) = setup();
    let log = EventLog::open(
        &shared.join("logs").join(format!("{PEER}.jsonl")),
        PEER,
        false,
    )
    .unwrap();
    log.append(import("b1"), 1_000).unwrap();
    let mode = log.append(setting("weave_mode", "stretch"), 1_100).unwrap();
    log.append(setting("weave_max_percent", "30"), 1_150)
        .unwrap();
    log.append(setting("weave_sentences", "true"), 1_160)
        .unwrap();
    log.append(setting("weave_hint", "first"), 1_170).unwrap();
    log.append(setting("font_family", "Literata"), 1_180)
        .unwrap();
    let last = log.append(highlight("h1"), 1_200).unwrap();
    assert_eq!(mode.v, 17);
    assert_eq!(mode.min_reader(), Some(16));
    drop(log);

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(reader_16_12);
    for key in [
        "weave_mode",
        "weave_max_percent",
        "weave_sentences",
        "weave_hint",
    ] {
        assert_eq!(setting_value(&old, key), None, "{key} skipped, not applied");
    }
    assert_eq!(
        setting_value(&old, "font_family").as_deref(),
        Some("Literata")
    );
    assert_eq!(old.count("highlights"), 1);
    let (watermark, skipped_event, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(last.id.as_str()));
    assert_eq!(skipped_event, Some(i64::from(reader_16_12.event)));

    old.tick(NOW);
    assert_eq!(
        setting_value(&old, "weave_mode").as_deref(),
        Some("stretch")
    );
    assert_eq!(
        setting_value(&old, "weave_max_percent").as_deref(),
        Some("30")
    );
    assert_eq!(
        setting_value(&old, "weave_sentences").as_deref(),
        Some("true")
    );
    assert_eq!(setting_value(&old, "weave_hint").as_deref(), Some("first"));
    assert_eq!(old.replay_state(PEER).1, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

/// A snapshot this build writes with a weave key row and a weave key
/// tombstone: the header asks for 13 but lets a reader at 12 skip, the reader
/// at 12 applies everything else instead of rejecting the tombstone it does not
/// whitelist, and after upgrading ends equal to the in-order device.
#[test]
fn weave_style_keys_in_a_snapshot_are_skipped_by_a_12_reader_and_arrive_after_upgrade() {
    let reader_16_12 = ReaderVersions {
        event: crate::sync::compat::EVENT_BASELINE,
        snapshot: crate::sync::compat::SNAPSHOT_BASELINE,
    };
    let (dir, shared) = setup();
    let events = [
        ev(1_050, setting("font_family", "Literata")),
        ev(1_060, clear_setting("font_family")),
        ev(1_100, setting("weave_mode", "stretch")),
        ev(1_150, setting("weave_hint", "first")),
        ev(1_160, clear_setting("weave_hint")),
        ev(1_200, pregloss("thither")),
    ];
    let path = shared.join("logs").join(format!("{PEER}.snapshot.json"));
    Snapshot::from_events(PEER, &events)
        .unwrap()
        .write_atomic(&path)
        .unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["v"], json!(13));
    assert_eq!(raw["min_reader"], json!(12));
    assert_eq!(
        raw["sections"]["settings.weave_mode"],
        json!({"v": 13, "min_reader": 12})
    );
    assert_eq!(
        raw["sections"]["tombstones.setting"],
        json!({"v": 13, "min_reader": 12})
    );

    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(reader_16_12);
    assert_eq!(setting_value(&old, "weave_mode"), None);
    assert_eq!(
        old.count("pregloss_feedback"),
        1,
        "the rest of the snapshot applies"
    );
    assert_eq!(
        old.replay_state(PEER).2,
        Some(i64::from(reader_16_12.snapshot))
    );

    old.tick(NOW);
    assert_eq!(
        setting_value(&old, "weave_mode").as_deref(),
        Some("stretch")
    );
    assert_eq!(setting_value(&old, "weave_hint"), None);
    assert_eq!(setting_value(&old, "font_family"), None);
    assert_eq!(old.replay_state(PEER).2, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

// ---------------------------------------------------------------------------
// Global `ai_spoiler_guard` (event 18 / snapshot 14): v4.1.7 (17/13) and
// v4.0 (16/12) skip it without losing other settings, then converge on upgrade.
// ---------------------------------------------------------------------------

#[test]
fn ai_spoiler_guard_in_the_log_is_skipped_by_v4_1_7_reader_and_arrives_after_upgrade() {
    let v4_1_7 = ReaderVersions {
        event: 17,
        snapshot: 13,
    };
    let (dir, shared) = setup();
    let log = EventLog::open(
        &shared.join("logs").join(format!("{PEER}.jsonl")),
        PEER,
        false,
    )
    .unwrap();
    log.append(import("b1"), 1_000).unwrap();
    let spoiler = log
        .append(setting("ai_spoiler_guard", "false"), 1_100)
        .unwrap();
    log.append(setting("weave_mode", "stretch"), 1_150).unwrap();
    log.append(setting("font_family", "Literata"), 1_180)
        .unwrap();
    let last = log.append(highlight("h1"), 1_200).unwrap();
    assert_eq!(spoiler.v, 18);
    assert_eq!(spoiler.min_reader(), Some(16));
    drop(log);

    // v4.1.7 (17/13) skips ai_spoiler_guard without crashing or losing other settings.
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(v4_1_7);
    assert_eq!(setting_value(&old, "ai_spoiler_guard"), None);
    assert_eq!(
        setting_value(&old, "weave_mode").as_deref(),
        Some("stretch"),
        "v4.1.7 still applies v17 settings in the same log"
    );
    assert_eq!(
        setting_value(&old, "font_family").as_deref(),
        Some("Literata"),
        "v4.1.7 still applies baseline settings in the same log"
    );
    assert_eq!(old.count("highlights"), 1);
    let (watermark, skipped_event, _) = old.replay_state(PEER);
    assert_eq!(watermark.as_deref(), Some(last.id.as_str()));
    assert_eq!(skipped_event, Some(17));

    // After upgrading to 4.2.0 (18/14), ai_spoiler_guard arrives and state converges.
    old.tick(NOW);
    assert_eq!(
        setting_value(&old, "ai_spoiler_guard").as_deref(),
        Some("false")
    );
    assert_eq!(old.replay_state(PEER).1, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));
}

#[test]
fn ai_spoiler_guard_in_a_snapshot_is_skipped_by_v4_1_7_reader_and_arrives_after_upgrade() {
    let v4_1_7 = ReaderVersions {
        event: 17,
        snapshot: 13,
    };
    let (dir, shared) = setup();
    let events = [
        ev(1_050, setting("font_family", "Literata")),
        ev(1_080, setting("weave_mode", "stretch")),
        ev(1_100, setting("ai_spoiler_guard", "false")),
        ev(1_200, pregloss("thither")),
    ];
    let path = shared.join("logs").join(format!("{PEER}.snapshot.json"));
    Snapshot::from_events(PEER, &events)
        .unwrap()
        .write_atomic(&path)
        .unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["v"], json!(14));
    assert_eq!(raw["min_reader"], json!(12));
    assert_eq!(
        raw["sections"]["settings.ai_spoiler_guard"],
        json!({"v": 14, "min_reader": 12})
    );

    // v4.1.7 (17/13) skips settings.ai_spoiler_guard and applies every other setting/row.
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(v4_1_7);
    assert_eq!(setting_value(&old, "ai_spoiler_guard"), None);
    assert_eq!(
        setting_value(&old, "font_family").as_deref(),
        Some("Literata")
    );
    assert_eq!(
        setting_value(&old, "weave_mode").as_deref(),
        Some("stretch")
    );
    assert_eq!(old.count("pregloss_feedback"), 1);
    assert_eq!(old.replay_state(PEER).2, Some(13));

    // After upgrading to 4.2.0 (18/14), ai_spoiler_guard lands and state converges.
    old.tick(NOW);
    assert_eq!(
        setting_value(&old, "ai_spoiler_guard").as_deref(),
        Some("false")
    );
    assert_eq!(old.replay_state(PEER).2, None);
    assert_eq!(old.state(), in_order(&shared, dir.path()));

    // A snapshot carrying a tombstone for ai_spoiler_guard marks tombstones.setting as 14/12
    // so v4.1.7 skips it instead of rejecting an unwhitelisted tombstone id.
    let (dir2, shared2) = setup();
    let tomb_events = [
        ev(1_050, setting("font_family", "Literata")),
        ev(1_100, setting("ai_spoiler_guard", "false")),
        ev(1_150, clear_setting("ai_spoiler_guard")),
        ev(1_200, pregloss("thither")),
    ];
    let tomb_path = shared2.join("logs").join(format!("{PEER}.snapshot.json"));
    Snapshot::from_events(PEER, &tomb_events)
        .unwrap()
        .write_atomic(&tomb_path)
        .unwrap();
    let tomb_raw: Value = serde_json::from_slice(&fs::read(&tomb_path).unwrap()).unwrap();
    assert_eq!(
        tomb_raw["sections"]["tombstones.setting"],
        json!({"v": 14, "min_reader": 12})
    );
    let old2 = Device::new(&shared2, &dir2.path().join("old2"), "dev-O");
    old2.tick(v4_1_7);
    assert_eq!(
        setting_value(&old2, "font_family").as_deref(),
        Some("Literata")
    );
    assert_eq!(old2.count("pregloss_feedback"), 1);
    assert_eq!(old2.replay_state(PEER).2, Some(13));
    old2.tick(NOW);
    assert_eq!(setting_value(&old2, "ai_spoiler_guard"), None);
    assert_eq!(old2.replay_state(PEER).2, None);
    assert_eq!(old2.state(), in_order(&shared2, dir2.path()));
}

/// Without a weave key, nothing this build writes asks more than G1's
/// baselines: the version raise costs readers at 16/12 nothing else.
#[test]
fn a_snapshot_without_weave_keys_still_asks_for_the_baseline() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("s.snapshot.json");
    Snapshot::from_events(
        PEER,
        &[
            ev(1_050, setting("font_family", "Literata")),
            ev(1_060, clear_setting("book_sources")),
        ],
    )
    .unwrap()
    .write_atomic(&path)
    .unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(raw["v"], json!(crate::sync::compat::SNAPSHOT_BASELINE));
    assert!(raw.get("min_reader").is_none());
    assert!(raw.get("sections").is_none());
}

// ---------------------------------------------------------------------------
// A third device.
// ---------------------------------------------------------------------------

/// The older reader skips a new entity and compacts: its own snapshot (its
/// whole local view) lacks the entity. A new device that reads that snapshot
/// and the original peer still ends equal to the in-order device.
#[test]
fn a_third_device_reading_the_older_readers_snapshot_converges() {
    let (dir, shared) = setup();
    let events = [
        ev(1_000, import("b1")),
        ev(1_100, pregloss("thither")),
        ev(1_200, highlight("h1")),
    ];
    write_log(
        &shared,
        &[
            plain(&events[0]),
            line(&events[1], NOW.event, Some(OLD.event)),
            plain(&events[2]),
        ],
    );
    let expected = in_order(&shared, dir.path());
    let old = Device::new(&shared, &dir.path().join("old"), "dev-O");
    old.tick(OLD);
    {
        let conn = old.db.conn.lock().unwrap();
        Snapshot::from_legacy_db(&conn, "dev-O")
            .unwrap()
            .write_atomic(&shared.join("logs").join("dev-O.snapshot.json"))
            .unwrap();
    }

    let third = Device::new(&shared, &dir.path().join("third"), "dev-T");
    third.tick(NOW);
    assert_eq!(third.state(), expected);
}

// ---------------------------------------------------------------------------
// What this build writes.
// ---------------------------------------------------------------------------

/// Lines carry the unit's requirement as `v`, this build's version as
/// `writer_v`, and no `min_reader` while the two agree. A reader before G1
/// keeps `writer_v` in `extra` and reads `v` as it always did.
#[test]
fn written_lines_carry_the_units_requirement_and_the_writers_version() {
    let dir = TempDir::new().unwrap();
    let log = EventLog::open(&dir.path().join("w.jsonl"), PEER, false).unwrap();
    let event = log.append(pregloss("thither"), 1_000).unwrap();
    let req = crate::sync::compat::event_requirement(&event.body);
    assert_eq!(event.v, req.v);
    assert_eq!(event.writer_v(), Some(EVENT_SCHEMA_VERSION));
    assert_eq!(event.min_reader(), None);
    let raw: Value = serde_json::from_slice(
        fs::read(dir.path().join("w.jsonl"))
            .unwrap()
            .split(|b| *b == b'\n')
            .next()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(raw["writer_v"], json!(EVENT_SCHEMA_VERSION));
    assert!(raw.get("min_reader").is_none());
}

/// Snapshots likewise: `v` from the sections present, `writer_v` this build's.
#[test]
fn written_snapshots_carry_the_requirement_and_the_writers_version() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("s.snapshot.json");
    Snapshot::from_events(PEER, &[ev(1_000, import("b1"))])
        .unwrap()
        .write_atomic(&path)
        .unwrap();
    let raw: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    // A repair build's books ask for a repair reader.
    let repair = crate::sync::SYNC_REPAIR_ENABLED;
    let baseline = crate::sync::compat::SNAPSHOT_BASELINE;
    assert_eq!(raw["v"], json!(if repair { 15 } else { baseline }));
    assert_eq!(
        raw["writer_v"],
        json!(crate::sync::snapshot::SNAPSHOT_SCHEMA_VERSION)
    );
    assert!(raw.get("min_reader").is_none());
    assert_eq!(
        raw.get("sections").cloned(),
        repair.then(|| json!({"books": {"v": 15}}))
    );
}

// ---------------------------------------------------------------------------
// Guard: the wire shapes and the requirement tables move together.
// ---------------------------------------------------------------------------

const FINGERPRINT_PATH: &str = "src/sync/compat_fingerprint.txt";

/// Every line that decides what goes on the wire: the bodies of the event
/// payloads, the event enum and the snapshot rows (fields, serde attributes,
/// variant names), and the settings whitelist. Comments and blank lines are
/// left out so rewording a doc comment does not count as a change.
fn wire_shape() -> String {
    let sources = [
        ("events.rs", include_str!("events.rs")),
        ("snapshot/rows.rs", include_str!("snapshot/rows.rs")),
    ];
    let mut out = String::new();
    for (file, text) in sources {
        // A Windows checkout may have CRLF line endings; the shape is the same.
        let text = text.replace("\r\n", "\n");
        let text = text
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .unwrap_or(&text);
        let mut inside: Option<String> = None;
        for raw in text.lines() {
            let trimmed = raw.trim();
            if let Some(name) = inside.as_ref() {
                if raw.starts_with('}') || raw.starts_with("];") {
                    inside = None;
                    continue;
                }
                if trimmed.is_empty() || trimmed.starts_with("//") {
                    continue;
                }
                out.push_str(&format!("{file} {name}: {trimmed}\n"));
                continue;
            }
            let opens = |prefix: &str| {
                raw.strip_prefix(prefix)
                    .and_then(|rest| rest.strip_suffix(" {"))
                    .map(|name| name.split('<').next().unwrap_or(name).to_string())
            };
            if let Some(name) = opens("pub struct ")
                .or_else(|| opens("pub enum "))
                .or_else(|| {
                    opens("pub fn is_syncable_setting(per_book: bool, key: &str) -> bool")
                        .map(|_| "is_syncable_setting".to_string())
                })
                .or_else(|| {
                    raw.starts_with("const ")
                        .then(|| raw.trim_end_matches(';').to_string())
                        .filter(|line| line.ends_with('['))
                })
            {
                inside = Some(name);
            } else if raw.starts_with("const ") && raw.ends_with(';') {
                out.push_str(&format!("{file} {trimmed}\n"));
            }
        }
    }
    out
}

/// Digest of the requirement tables (`compat.rs` outside its tests).
fn tables_digest() -> String {
    use sha2::{Digest, Sha256};
    let text = include_str!("compat.rs").replace("\r\n", "\n");
    let tables = text
        .split("\n#[cfg(test)]\nmod tests")
        .next()
        .unwrap_or(&text);
    format!("{:x}", Sha256::digest(tables.as_bytes()))
}

/// Fails when an event payload, the event enum, a snapshot row or the
/// settings whitelist changed and the requirement tables in `sync::compat`
/// did not. A change to what goes on the wire must decide, in those tables,
/// what an older reader does with it (AGENTS.md, "Sync format versions").
/// After updating the tables, regenerate with
/// `UPDATE_COMPAT_FINGERPRINT=1 cargo test --lib compat_fingerprint`.
#[test]
fn compat_fingerprint_matches_the_wire_shape() {
    let shape = wire_shape();
    let tables = tables_digest();
    let current = format!("tables {tables}\n{shape}");
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(FINGERPRINT_PATH);
    let recorded = fs::read_to_string(&path)
        .unwrap_or_default()
        .replace("\r\n", "\n");
    if recorded == current {
        return;
    }
    let recorded_tables = recorded
        .lines()
        .next()
        .and_then(|l| l.strip_prefix("tables "))
        .unwrap_or("");
    let recorded_shape = recorded
        .split_once('\n')
        .map(|(_, rest)| rest)
        .unwrap_or("");
    let shape_changed = recorded_shape != shape;
    if std::env::var_os("UPDATE_COMPAT_FINGERPRINT").is_some() {
        assert!(
            !shape_changed || recorded_tables != tables || recorded.is_empty(),
            "the sync wire shape changed but sync::compat's tables did not: decide there what an \
             older reader does with the change (AGENTS.md, \"Sync format versions\"), then regenerate"
        );
        fs::write(&path, current).unwrap();
        return;
    }
    panic!(
        "{}\nRegenerate with UPDATE_COMPAT_FINGERPRINT=1 cargo test --lib compat_fingerprint \
         once sync::compat's tables say what an older reader does with the change \
         (AGENTS.md, \"Sync format versions\").",
        if shape_changed {
            "the sync wire shape (event payloads, snapshot rows or the settings whitelist) changed"
        } else {
            "sync::compat's tables changed"
        }
    );
}

/// Replay one recorded sample (`compat_fixture`) at this build's readers and
/// check it landed whole: every row the writing build had, nothing skipped,
/// nothing held back.
fn replay_sample(sample: &Path) {
    use crate::sync::compat_fixture::{section_counts, FIXTURE_DEVICE};

    let label = sample.display().to_string();
    let manifest: Value =
        serde_json::from_slice(&fs::read(sample.join("manifest.json")).unwrap()).unwrap();
    let (_dir, reader) = sample_reader(sample);
    reader.tick(NOW);

    let problem: Option<String> = reader
        .db
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT snapshot_problem FROM _replay_state WHERE peer_device = ?1",
            [FIXTURE_DEVICE],
            |r| r.get(0),
        )
        .unwrap_or(None);
    assert_eq!(problem, None, "{label}: the snapshot was not applied");
    let (last, skipped_events, skipped_snapshot) = reader.replay_state(FIXTURE_DEVICE);
    let log = fs::read_to_string(
        reader
            .shared
            .join("logs")
            .join(format!("{FIXTURE_DEVICE}.jsonl")),
    )
    .unwrap();
    let last_line: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(
        last.as_deref(),
        last_line["id"].as_str(),
        "{label}: the log was not read to the end"
    );
    assert_eq!(
        (skipped_events, skipped_snapshot),
        (None, None),
        "{label}: a recorded version must never be skipped"
    );

    let rows = section_counts(&reader.state());
    for (section, expected) in manifest["rows"].as_object().unwrap() {
        assert_eq!(
            rows.get(section),
            Some(expected),
            "{label}: {section} rows differ from what v{} held",
            manifest["version"].as_str().unwrap()
        );
    }
}

/// The samples recorded under `tests/fixtures/sync-compat/`, oldest first.
fn recorded_samples() -> Vec<std::path::PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sync-compat");
    let mut samples: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.join("manifest.json").is_file())
        .collect();
    samples.sort();
    assert!(
        !samples.is_empty(),
        "expected at least the v3.3.0 sample under {}",
        root.display()
    );
    samples
}

/// Every version recorded under `tests/fixtures/sync-compat/` still reads in
/// full. Files a released build wrote stay in people's shared folders, so a
/// change that stops reading one of these is a break, not a cleanup.
#[test]
fn every_recorded_version_still_reads() {
    for sample in &recorded_samples() {
        replay_sample(sample);
    }
}

/// A device reading `sample`'s shared folder, nothing applied yet.
fn sample_reader(sample: &Path) -> (TempDir, Device) {
    let (dir, shared) = setup();
    for entry in fs::read_dir(sample.join("logs")).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), shared.join("logs").join(entry.file_name())).unwrap();
    }
    let reader = Device::new(&shared, dir.path(), "reader");
    (dir, reader)
}

/// Phase B applies a snapshot in chunks of rows, each its own transaction.
/// Every recorded sample lands the same in one-row chunks as in one go. And
/// when the last chunk — the one that moves the watermark — fails, every
/// chunk before it stays committed but the peer's watermark does not move and
/// its log waits; the next tick lands the sample whole, the same as in one go.
#[test]
fn every_recorded_version_reads_the_same_in_chunks_and_after_a_failed_last_chunk() {
    use crate::sync::compat_fixture::FIXTURE_DEVICE;

    for sample in &recorded_samples() {
        let label = sample.display().to_string();
        let (_whole_dir, whole) = sample_reader(sample);
        whole.tick(NOW);

        let (_chunked_dir, chunked) = sample_reader(sample);
        chunked.tick_in_chunks(NOW, 1);
        assert_eq!(chunked.state(), whole.state(), "{label}: one-row chunks");
        assert_eq!(
            chunked.replay_state(FIXTURE_DEVICE),
            whole.replay_state(FIXTURE_DEVICE),
            "{label}: one-row chunks, watermark"
        );

        let (_failed_dir, failed) = sample_reader(sample);
        failed
            .db
            .conn
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "CREATE TEMP TRIGGER broken_watermark
                 BEFORE UPDATE OF last_snapshot_id ON _replay_state
                 WHEN NEW.peer_device = '{FIXTURE_DEVICE}' AND NEW.last_snapshot_id IS NOT NULL
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;
                 CREATE TEMP TRIGGER broken_watermark_insert
                 BEFORE INSERT ON _replay_state
                 WHEN NEW.peer_device = '{FIXTURE_DEVICE}' AND NEW.last_snapshot_id IS NOT NULL
                 BEGIN SELECT RAISE(ABORT, 'injected failure'); END;"
            ))
            .unwrap();
        failed.tick_in_chunks(NOW, 3);
        assert_eq!(
            failed.replay_state(FIXTURE_DEVICE),
            (None, None, None),
            "{label}: the watermark stays put while the last chunk fails"
        );
        assert!(
            failed.count("books") + failed.count("_tombstones") > 0,
            "{label}: the chunks before the last one committed"
        );
        assert_ne!(
            failed.state(),
            whole.state(),
            "{label}: the log waits for the snapshot"
        );
        failed
            .db
            .conn
            .lock()
            .unwrap()
            .execute_batch("DROP TRIGGER broken_watermark; DROP TRIGGER broken_watermark_insert;")
            .unwrap();
        failed.tick_in_chunks(NOW, 3);
        assert_eq!(failed.state(), whole.state(), "{label}: after the retry");
        assert_eq!(
            failed.replay_state(FIXTURE_DEVICE),
            whole.replay_state(FIXTURE_DEVICE),
            "{label}: after the retry, watermark"
        );
    }
}

/// What this build writes reads back in full too — the sample the next
/// release will record.
#[test]
fn this_build_reads_its_own_sample() {
    let dir = TempDir::new().unwrap();
    crate::sync::compat_fixture::write_fixture("0.0.0", dir.path()).unwrap();
    replay_sample(dir.path());
}

#[test]
fn repair_versions_are_reserved_together_and_stop_current_readers() {
    use super::log::{parse_peer_log, LogItem};
    use super::snapshot::ReaderView;

    let reserved = ReaderVersions::for_sync_repair(true);
    assert_eq!((reserved.event, reserved.snapshot), (19, 15));
    let repair = crate::sync::SYNC_REPAIR_ENABLED;
    assert_eq!(NOW, if repair { reserved } else { SHIPPED });
    assert_eq!((SHIPPED.event, SHIPPED.snapshot), (18, 14));

    // Exercise both compatibility boundaries with existing payloads. No
    // process-wide override can leak the reservation into another test.
    let event = ev(1_000, import("b1"));
    let bytes = serde_json::to_vec(&line(&event, reserved.event, None)).unwrap();
    let read = |reader| parse_peer_log(&bytes, Path::new("peer.jsonl"), None, reader).unwrap();
    let stopped = read(SHIPPED.event);
    assert_eq!(stopped.stopped_at, Some(19));
    assert!(stopped.items.is_empty());
    assert!(matches!(
        read(reserved.event).items.as_slice(),
        [LogItem::Event(_)]
    ));

    let mut snapshot = Snapshot::from_events(PEER, &[event]).unwrap();
    snapshot.v = reserved.snapshot;
    assert!(matches!(
        snapshot.clone().for_reader(SHIPPED.snapshot),
        ReaderView::Stop(15)
    ));
    assert!(matches!(
        snapshot.for_reader(reserved.snapshot),
        ReaderView::Apply { skipped: false, .. }
    ));
}

#[test]
fn repair_off_writes_the_recorded_peer_files() {
    use super::compat_fixture::{write_fixture, FIXTURE_DEVICE};
    use super::peers;

    let dir = TempDir::new().unwrap();
    let shared = dir.path();
    peers::write_own_manifest(shared, FIXTURE_DEVICE, "Peer", "macos", "4.2.0", 1000).unwrap();
    let peer: Value =
        serde_json::from_slice(&fs::read(peers::manifest_path(shared, FIXTURE_DEVICE)).unwrap())
            .unwrap();
    let repair = crate::sync::SYNC_REPAIR_ENABLED;
    assert_eq!(peer["max_event_schema"], if repair { 19 } else { 18 });
    assert_eq!(peer["max_snapshot_schema"], if repair { 15 } else { 14 });

    // Reuse the frozen 18/14 release sample, including its per-unit requirements.
    let frozen = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/sync-compat/v4.2.0");
    write_fixture("4.2.0", shared).unwrap();
    for suffix in ["jsonl", "snapshot.json"] {
        let file = format!("logs/{FIXTURE_DEVICE}.{suffix}");
        // With the switch on the files must not pass for 18/14 ones.
        assert_eq!(
            fs::read(shared.join(&file)).unwrap() == fs::read(frozen.join(&file)).unwrap(),
            !repair,
            "{file} changed while sync repair is off"
        );
    }
}

#[test]
fn repair_off_queues_and_flushes_legacy_bodies_in_order() {
    use super::writer::SyncWriter;

    let (dir, shared) = setup();
    let device = Device::new(&shared, dir.path(), PEER);
    let writer = SyncWriter::new(PEER.into()).without_repair();
    writer.set_should_queue(true);
    let bodies = [
        EventBody::NoteUpsert(NotePayload {
            id: "n1".into(),
            book_id: None,
            anchor_kind: "selection".into(),
            normalized_word: None,
            scope: "detached".into(),
            location: None,
            selected_text: Some("quote".into()),
            content: "old".into(),
            content_format: "plain_text".into(),
            created_at: 1000,
        }),
        EventBody::BookDelete { id: "b1".into() },
        EventBody::BookMetadataSet {
            book: "b2".into(),
            field: "file_path".into(),
            value: json!("books/b2-12345678.pdf"),
        },
        definition_set("v1", "revised"),
        mastery("v1", 2000),
    ];
    let ts = writer
        .with_tx_now(&device.db, |_, ts, events| {
            events.extend(bodies);
            Ok(ts)
        })
        .unwrap();
    let frozen = include_str!("../../tests/fixtures/sync-repair/outbox-18.jsonl");
    let queued = {
        let conn = device.db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT body_json FROM _pending_publish ORDER BY rowid")
            .unwrap();
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
        rows.collect::<Result<Vec<_>, _>>().unwrap()
    };
    assert_eq!(queued, frozen.lines().collect::<Vec<_>>());

    let path = shared.join("logs/dev-A.jsonl");
    let log = EventLog::open(&path, PEER, false).unwrap().without_repair();
    assert_eq!(
        super::replay::flush_outbox_mode(&device.db, &log, false).unwrap(),
        queued.len()
    );
    let events = super::log::read_log_file(&path).unwrap();
    assert_eq!(events.len(), queued.len());
    for (event, body) in events.iter().zip(queued) {
        assert_eq!(event.ts, ts);
        assert_eq!(
            (event.v, event.min_reader(), event.writer_v()),
            (16, None, Some(18))
        );
        assert_eq!(serde_json::to_string(&event.body).unwrap(), body);
    }
}

#[test]
fn p7_reserved_note_sample_is_invisible_to_the_current_reader() {
    use super::compat::ReaderVersions;
    use super::compat_fixture::reserved_note_events;
    use super::log::{encode_event_line, parse_peer_log};
    let events = reserved_note_events();
    let mut bytes = Vec::new();
    for event in &events {
        encode_event_line(event, &mut bytes).unwrap();
    }
    let old = parse_peer_log(
        &bytes,
        Path::new("p7.jsonl"),
        None,
        ReaderVersions::for_sync_repair(false).event,
    )
    .unwrap();
    assert_eq!(old.stopped_at, Some(19));
    assert!(old.items.is_empty());
    let new = parse_peer_log(
        &bytes,
        Path::new("p7.jsonl"),
        None,
        ReaderVersions::for_sync_repair(true).event,
    )
    .unwrap();
    assert_eq!(new.items.len(), 2);
}

#[test]
fn p9_reserved_source_sample_is_invisible_to_the_current_reader() {
    use super::compat::ReaderVersions;
    use super::compat_fixture::reserved_source_events;
    use super::log::{encode_event_line, parse_peer_log};
    let mut bytes = Vec::new();
    for event in &reserved_source_events() {
        encode_event_line(event, &mut bytes).unwrap();
    }
    let old = parse_peer_log(
        &bytes,
        Path::new("p9.jsonl"),
        None,
        ReaderVersions::for_sync_repair(false).event,
    )
    .unwrap();
    assert_eq!(old.stopped_at, Some(19));
    assert!(old.items.is_empty());
}

#[test]
fn p11_reserved_vocab_sample_is_invisible_to_the_current_reader() {
    use super::compat::ReaderVersions;
    use super::compat_fixture::reserved_vocab_events;
    use super::log::{encode_event_line, parse_peer_log};
    let mut bytes = Vec::new();
    for event in &reserved_vocab_events() {
        encode_event_line(event, &mut bytes).unwrap();
    }
    let old = parse_peer_log(
        &bytes,
        Path::new("p11.jsonl"),
        None,
        ReaderVersions::for_sync_repair(false).event,
    )
    .unwrap();
    assert_eq!(old.stopped_at, Some(19));
    assert!(old.items.is_empty());
    let new = parse_peer_log(
        &bytes,
        Path::new("p11.jsonl"),
        None,
        ReaderVersions::for_sync_repair(true).event,
    )
    .unwrap();
    assert_eq!(new.items.len(), 1);
}

#[test]
fn p7_static_requirements_stop_even_with_only_a_legacy_tombstone() {
    use super::compat::{self, Decision, Requirement};
    use super::snapshot::TombstoneRow;
    for entity in ["book", "note", "bookmark"] {
        let mut state = SnapshotState::default();
        state.tombstones.insert(
            entity.into(),
            vec![TombstoneRow {
                id: "b".into(),
                ts: 2,
                note_policy: None,
            }],
        );
        assert!(compat::snapshot_wire_sections_mode(&state, false).is_empty());
        let version = if crate::sync::SYNC_REPAIR_ENABLED { 15 } else { 12 };
        assert_eq!(
            compat::snapshot_requirement(&state),
            Requirement::stop_below(version)
        );
        let reqs = compat::snapshot_wire_sections_mode(&state, true);
        assert_eq!(
            reqs,
            vec![(format!("tombstones.{entity}"), Requirement::stop_below(15))]
        );
        assert_eq!(compat::decide(reqs[0].1, SHIPPED.snapshot), Decision::Stop);
    }
    for event in super::compat_fixture::fixture_events() {
        if matches!(
            event.body,
            EventBody::BookDelete { .. }
                | EventBody::BookmarkAdd(_)
                | EventBody::BookmarkDelete { .. }
                | EventBody::NoteUpsert(_)
                | EventBody::NoteDelete { .. }
        ) {
            let repair = crate::sync::SYNC_REPAIR_ENABLED;
            assert_eq!(event.v, if repair { 19 } else { 16 });
            assert_eq!(
                compat::event_requirement_mode(&event.body, true),
                Requirement::stop_below(19)
            );
        }
    }
}

#[test]
fn p11_definition_outcomes_require_a_stopping_v19_envelope() {
    use super::log::{encode_event_line, parse_peer_log};
    for mut event in super::compat_fixture::reserved_definition_events() {
        let mut bytes = Vec::new();
        encode_event_line(&event, &mut bytes).unwrap();
        let old = parse_peer_log(&bytes, Path::new("definition.jsonl"), None, 18).unwrap();
        assert_eq!(old.stopped_at, Some(19));
        assert!(old.items.is_empty());
        assert_eq!(serde_json::from_slice::<Event>(&bytes).unwrap(), event);
        assert!(super::validation::validate_event_mode(&event, &event.device, true).is_ok());
        event.v = 18;
        for repair in [false, true] {
            assert!(super::validation::validate_event_mode(&event, &event.device, repair).is_err());
        }
    }
    for invalid in [
        json!(null),
        json!(false),
        json!("other"),
        json!({"moved":5}),
    ] {
        let mut body = serde_json::to_value(definition_set("v1", "new")).unwrap();
        body["payload"]["displaced_explanation"] = invalid;
        assert!(serde_json::from_value::<EventBody>(body).is_err());
    }
}

#[test]
fn p11_disabled_definition_line_is_byte_identical() {
    use super::compat::{event_requirement_mode, Requirement};
    let event_requirement = |body: &EventBody| event_requirement_mode(body, false);
    let body = definition_set("v1", "new");
    assert_eq!(event_requirement(&body), Requirement::stop_below(16));
    let dir = TempDir::new().unwrap();
    let log = EventLog::open(&dir.path().join("peer.jsonl"), PEER, false)
        .unwrap()
        .without_repair();
    for event in super::compat_fixture::reserved_definition_events() {
        assert_eq!(event_requirement(&event.body), Requirement::stop_below(19));
        assert!(log.append(event.body, 10).is_err());
    }
    let written = log.append(body.clone(), 10).unwrap();
    assert_eq!(written.writer_v(), Some(18));
    assert_eq!(written.body, body);
    let line = fs::read_to_string(log.path()).unwrap();
    assert_eq!(line.lines().count(), 1);
    assert!(!line.contains("displaced_explanation"));
    assert_eq!(
        serde_json::to_string(&body).unwrap(),
        r#"{"type":"vocab.definition.set","payload":{"id":"v1","definition":"new"}}"#
    );
    let event = super::log::stamped_event_mode(
        "01HYZX00000000000000000001".into(),
        10,
        PEER,
        body,
        false,
    );
    let mut bytes = Vec::new();
    super::log::encode_event_line(&event, &mut bytes).unwrap();
    let expected = concat!(
        r#"{"id":"01HYZX00000000000000000001","ts":10,"device":"dev-A","v":16,"type":"vocab.definition.set","payload":{"id":"v1","definition":"new"},"writer_v":18}"#,
        "\n"
    );
    assert_eq!(bytes, expected.as_bytes());
}
