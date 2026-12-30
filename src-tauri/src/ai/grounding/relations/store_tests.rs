use super::*;
use crate::ai::grounding::index;
use crate::db::Db;

const TABLES: [&str; 4] = [
    "book_relations",
    "book_relation_changes",
    "book_name_links",
    "book_relation_passages",
];

/// Two books of two sections, two chunks each. `txt` gives the chunks the
/// book-wide offsets only a TXT has, 100 a chunk.
fn library(txt: bool) -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        for book in ["b1", "b2"] {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES (?1, 'T', 'A', 'books/' || ?1 || '.epub', 'reading', 0, 1, 1)",
                params![book],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                 VALUES (?1, 'sha', 1, 4, 'ready', 1)",
                params![book],
            )
            .unwrap();
            for index in 0..4_i64 {
                conn.execute(
                    "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, char_start,
                         char_end, text, snippet, token_estimate, created_at)
                     VALUES (?1 || '-c' || ?2, ?1, ?2, ?2 / 2, ?3, ?3 + 100, 'text', '', 8, 1)",
                    params![book, index, txt.then_some(index * 100)],
                )
                .unwrap();
            }
        }
    }
    (dir, db)
}

/// A relationship quoted at 100..119 in chunk 1, a change to it and a name
/// link quoted at 200..220 in chunk 2, and both sections asked about.
fn seed(db: &Db, book: &str, txt: bool) {
    let conn = db.conn.lock().unwrap();
    let at = |offset: i64| txt.then_some(offset);
    conn.execute(
        "INSERT INTO book_relations VALUES ('r-' || ?1, ?1, 'relative', 'Ann', 'Bob', 'aunt', NULL,
             NULL, NULL, 'stated', 'Ann is his aunt', ?1 || '-c1', 0, 1, ?2, ?3, 'm', 1, 1)",
        params![book, at(100), at(119)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_relation_changes
         VALUES ('x-' || ?1, 'r-' || ?1, ?1, 'false', 'q', NULL, 1, 2, ?2, ?3)",
        params![book, at(200), at(220)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_name_links VALUES (?1, 'Ann', 'Mrs. Hale', 'same', 'q', 1, 2, ?2)",
        params![book, at(220)],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_relation_passages
         VALUES (?1, 'p0', 0, 0, 1, 'done'), (?1, 'p1', 1, 2, 3, 'failed')",
        params![book],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO book_passage_names VALUES (?1, 'p0', 'Ann', '', 0, 1, 'given')",
        params![book],
    )
    .unwrap();
}

/// How many rows of (relations, changes, passage names, passages) a reader sees.
fn seen(db: &Db, upto: ReadUpTo) -> [usize; 4] {
    let conn = db.reader();
    [
        relations(&conn, "b1", upto).unwrap().len(),
        changes(&conn, "b1", upto).unwrap().len(),
        passage_names(&conn, "b1", upto).unwrap().len(),
        passages(&conn, "b1", upto).unwrap().len(),
    ]
}

fn counts(conn: &Connection, book: &str) -> [i64; 4] {
    TABLES.map(|table| {
        conn.query_row(
            &format!("SELECT COUNT(*) FROM {table} WHERE book_id = ?1"),
            params![book],
            |row| row.get(0),
        )
        .unwrap()
    })
}

fn prefix(section: i64, chunk_index: i64) -> ReadUpTo {
    ReadUpTo::Position(SpoilerCutoff::SectionPrefix {
        section,
        chunk_index,
    })
}

#[test]
fn an_epub_reader_sees_only_what_lies_before_the_cutoff() {
    let (_dir, db) = library(false);
    seed(&db, "b1", false);
    assert_eq!(seen(&db, prefix(0, -1)), [0, 0, 0, 0]);
    assert_eq!(seen(&db, prefix(0, 0)), [0, 0, 0, 1]);
    assert_eq!(seen(&db, prefix(0, 1)), [1, 0, 1, 1]);
    // The later chapter's change and name link leave the older row unmarked
    // and the two names two people.
    assert_eq!(seen(&db, prefix(1, 1)), [1, 0, 1, 1]);
    assert_eq!(seen(&db, prefix(1, 2)), [1, 1, 1, 2]);

    let section = |section| ReadUpTo::Position(SpoilerCutoff::Section(section));
    assert_eq!(seen(&db, section(-1)), [0, 0, 0, 0]);
    assert_eq!(seen(&db, section(0)), [1, 0, 1, 1]);
    assert_eq!(seen(&db, section(1)), [1, 1, 1, 2]);
    assert_eq!(seen(&db, ReadUpTo::WholeBook), [1, 1, 1, 2]);
    // An EPUB has no character offsets, so such a cutoff proves nothing.
    let character = ReadUpTo::Position(SpoilerCutoff::Character(9_999));
    assert_eq!(seen(&db, character), [0, 0, 0, 0]);
}

#[test]
fn a_txt_reader_sees_a_row_once_its_quote_has_ended() {
    let (_dir, db) = library(true);
    seed(&db, "b1", true);
    let at = |offset| ReadUpTo::Position(SpoilerCutoff::Character(offset));
    assert_eq!(seen(&db, at(118)), [0, 0, 0, 1]);
    assert_eq!(seen(&db, at(119)), [1, 0, 0, 1]);
    assert_eq!(seen(&db, at(219)), [1, 0, 1, 1]);
    assert_eq!(seen(&db, at(220)), [1, 1, 1, 1]);
    assert_eq!(seen(&db, at(300)), [1, 1, 1, 2]);
}

#[test]
fn deleting_a_book_removes_its_rows_from_all_four_tables() {
    let (_dir, db) = library(false);
    seed(&db, "b1", false);
    seed(&db, "b2", false);
    let mut conn = db.conn.lock().unwrap();
    // The registry on its own, without the triggers behind it.
    conn.execute_batch("DROP TRIGGER book_relations_index_dropped")
        .unwrap();
    let tx = conn.transaction().unwrap();
    crate::sync::merge::cascade_delete(&tx, crate::sync::merge::entity::BOOK, "b1", 2).unwrap();
    tx.commit().unwrap();
    assert_eq!(counts(&conn, "b1"), [0; 4]);
    assert_eq!(counts(&conn, "b2"), [1, 1, 1, 2]);
}

#[test]
fn giving_up_an_index_removes_its_rows_from_all_four_tables() {
    for statement in [
        // `index::ensure_index`, `index::force_reindex`, a replaced file.
        "UPDATE book_index_state SET status = 'building' WHERE book_id = 'b1'",
        "DELETE FROM book_index_state WHERE book_id = 'b1'",
        "UPDATE books SET source_sha256 = 'other' WHERE id = 'b1'",
    ] {
        let (_dir, db) = library(false);
        seed(&db, "b1", false);
        seed(&db, "b2", false);
        {
            let conn = db.conn.lock().unwrap();
            index::guard_source_changes(&conn).unwrap();
            conn.execute(statement, []).unwrap();
            assert_eq!(counts(&conn, "b1"), [0; 4], "{statement}");
            assert_eq!(counts(&conn, "b2"), [1, 1, 1, 2], "{statement}");
        }
    }
}

#[test]
fn rows_never_reach_a_snapshot() {
    let (_dir, db) = library(false);
    let dump = || {
        serde_json::to_string(&crate::sync::snapshot::dump_state(&db.reader()).unwrap()).unwrap()
    };
    let before = dump();
    seed(&db, "b1", false);
    assert_eq!(dump(), before);
}

/// Gives the chunks of b1 text to quote from, 100 UTF-16 units each.
fn with_text(txt: bool) -> (tempfile::TempDir, Db) {
    let (dir, db) = library(txt);
    let text = format!("{:<100}", "“Ann” is Bob's aunt.");
    assert_eq!(text.encode_utf16().count(), 100);
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE book_chunks SET text = ?1", params![text])
        .unwrap();
    (dir, db)
}

/// “Ann” is Bob's aunt: 19 UTF-16 units, more bytes.
fn evidence(chunk: &str) -> Evidence {
    Evidence {
        chunk_id: chunk.into(),
        bytes: 0.."“Ann” is Bob's aunt".len(),
    }
}

fn relation(chunk: &str) -> NewRelation {
    NewRelation {
        kind: "relative".into(),
        a_printed: "Ann".into(),
        b_printed: "Bob".into(),
        tie_word: "aunt".into(),
        note: None,
        note_language: None,
        said_by: None,
        basis: "stated".into(),
        quote: evidence(chunk),
    }
}

fn save(db: &Db, key: &str, last: &str, result: &PassageResult<'_>) -> AppResult<bool> {
    let passage = Passage {
        key,
        first_chunk_id: "b1-c0",
        last_chunk_id: last,
    };
    save_passage(&mut db.conn.lock().unwrap(), "b1", &passage, result)
}

fn done(relations: &[NewRelation]) -> PassageResult<'_> {
    PassageResult::Done {
        relations,
        model: "m",
        prompt_version: 1,
    }
}

#[test]
fn a_reader_inside_a_chunk_or_section_has_not_finished_it() {
    let (_dir, db) = library(false);
    seed(&db, "b1", false);
    let reader = |section, chunk_index| {
        ReadUpTo::reader_at(SpoilerCutoff::SectionPrefix {
            section,
            chunk_index,
        })
    };
    assert_eq!(seen(&db, reader(0, 1))[0], 0);
    assert_eq!(seen(&db, reader(1, 2)), [1, 0, 1, 1]);
    assert_eq!(seen(&db, reader(1, 3)), [1, 1, 1, 2]);
    let section = |section| ReadUpTo::reader_at(SpoilerCutoff::Section(section));
    assert_eq!(seen(&db, section(0)), [0, 0, 0, 0]);
    assert_eq!(seen(&db, section(1)), [1, 0, 1, 1]);
}

#[test]
fn a_saved_row_takes_its_quote_and_place_from_the_text() {
    let (_dir, db) = with_text(true);
    let mut implied = relation("b1-c0");
    implied.tie_word = String::new();
    let rows = [relation("b1-c1"), implied];
    assert!(save(&db, "p0", "b1-c1", &done(&rows)).unwrap());
    let at = |offset| {
        let upto = ReadUpTo::reader_at(SpoilerCutoff::Character(offset));
        relations(&db.reader(), "b1", upto).unwrap()
    };
    assert_eq!(at(118).len(), 0);
    let stated = at(119).remove(0);
    assert_eq!(stated.quote, "“Ann” is Bob's aunt");
    assert_eq!((stated.char_start, stated.char_end), (Some(100), Some(119)));
    // Quoted in chunk 0, but only implied: known at the end of the passage.
    assert_eq!(at(199).len(), 1);
    assert_eq!(at(200).len(), 2);
}

/// The model reads the whole passage, so a row may carry what comes after its
/// quote. Chunk 0 has the quote, chunk 1 the words, both of one passage.
#[test]
fn what_the_text_shows_only_after_the_quote_waits_for_the_passages_end() {
    for txt in [false, true] {
        let row = |change: fn(&mut NewRelation)| {
            let mut row = relation("b1-c0");
            change(&mut row);
            let (_dir, db) = with_text(txt);
            let sql = "UPDATE book_chunks SET text = ?1 WHERE id = 'b1-c1'";
            let later = format!("{:<100}", "Annabel Hale told Zoe.");
            db.conn.lock().unwrap().execute(sql, [later]).unwrap();
            assert!(save(&db, "p0", "b1-c1", &done(&[row])).unwrap());
            let at = |end: bool| {
                let position = match txt {
                    true => SpoilerCutoff::Character(if end { 200 } else { 199 }),
                    false => SpoilerCutoff::SectionPrefix {
                        section: 0,
                        chunk_index: end.into(),
                    },
                };
                let upto = ReadUpTo::Position(position);
                relations(&db.reader(), "b1", upto).unwrap().pop()
            };
            (at(false), at(true).unwrap())
        };
        assert!(row(|_| ()).0.is_some(), "everything by the quote's end");
        assert!(row(|row| row.said_by = Some("Bob".into())).0.is_some());
        for change in [
            (|row| row.a_printed = "Annabel".into()) as fn(&mut NewRelation),
            |row| row.b_printed = "Zoe".into(),
            |row| row.said_by = Some("Zoe".into()),
            |row| row.said_by = Some("Nobody the book names".into()),
        ] {
            assert_eq!(row(change).0, None);
        }
        let (before, after) = row(|row| row.note = Some("Ann 是姨妈".into()));
        assert_eq!(before.unwrap().note, None);
        assert_eq!(after.note.as_deref(), Some("Ann 是姨妈"));
    }
}

#[test]
fn part_of_another_word_is_not_a_name() {
    let printed = |text: &str, name: &str| find_word(text, name, text.len());
    assert!(printed("Ann, his aunt", "Ann") && !printed("Annabel", "Ann"));
    assert!(printed("Иван пришёл", "Иван") && !printed("Иванов пришёл", "Иван"));
    assert!(printed("René, dit-il", "René") && !printed("René", "Ren"));
    assert!(printed("他叫行者來", "行者"));
    // Cut short by the end of the quote, it is still the longer word.
    assert!(!find_word("so Annabel", "Ann", "so Ann".len()));
    assert!(!find_word("then Ann", "Ann", "then".len()));
}

#[test]
fn a_name_printed_earlier_in_the_book_is_known_and_a_lost_passage_keeps_its_note() {
    let (_dir, db) = with_text(false);
    let sql = "UPDATE book_chunks SET text = 'Zoe and Annabel.' WHERE id = 'b1-c0'";
    db.conn.lock().unwrap().execute(sql, []).unwrap();
    let mut known = relation("b1-c2");
    known.a_printed = "Zoe".into();
    known.note = Some("note".into());
    let passage = Passage {
        key: "p1",
        first_chunk_id: "b1-c2",
        last_chunk_id: "b1-c3",
    };
    let mut conn = db.conn.lock().unwrap();
    assert!(save_passage(&mut conn, "b1", &passage, &done(&[known])).unwrap());
    conn.execute("DELETE FROM book_relation_passages", [])
        .unwrap();
    drop(conn);
    let row = |upto| relations(&db.reader(), "b1", upto).unwrap().remove(0);
    assert_eq!(row(prefix(1, 2)).note, None);
    assert_eq!(row(prefix(1, 3)).note, None);
    assert!(row(ReadUpTo::WholeBook).note.is_some());
}

#[test]
fn a_chunk_whose_offsets_do_not_line_up_shows_its_rows_late_not_early() {
    let (_dir, db) = with_text(true);
    let sql = "UPDATE book_chunks SET char_end = 205 WHERE id = 'b1-c1'";
    db.conn.lock().unwrap().execute(sql, []).unwrap();
    assert!(save(&db, "p0", "b1-c1", &done(&[relation("b1-c1")])).unwrap());
    let at = |offset| ReadUpTo::Position(SpoilerCutoff::Character(offset));
    assert_eq!(seen(&db, at(204))[0], 0);
    assert_eq!(seen(&db, at(205))[0], 1);
}

#[test]
fn a_passage_is_saved_once_and_a_failed_one_can_be_asked_again() {
    let (_dir, db) = with_text(false);
    let state = || {
        passages(&db.reader(), "b1", ReadUpTo::WholeBook)
            .unwrap()
            .into_iter()
            .map(|passage| (passage.key, passage.done))
            .collect::<Vec<_>>()
    };
    let mut implied = relation("b1-c0");
    implied.tie_word = String::new();
    let rows = [relation("b1-c0"), implied];
    assert!(save(&db, "p0", "b1-c1", &PassageResult::Failed).unwrap());
    assert_eq!(state(), [("p0".to_string(), false)]);
    assert!(save(&db, "p0", "b1-c1", &done(&rows)).unwrap());
    // The same passage finishing twice, or failing late, changes nothing.
    assert!(!save(&db, "p0", "b1-c1", &done(&[])).unwrap());
    assert!(!save(&db, "p0", "b1-c1", &PassageResult::Failed).unwrap());
    assert_eq!(state(), [("p0".to_string(), true)]);
    assert_eq!(seen(&db, ReadUpTo::WholeBook)[0], 2);

    // Another cut of the same text replaces the rows and their changes.
    let sql = "INSERT INTO book_relation_changes
               SELECT 'x-' || id, id, book_id, 'false', 'q', NULL, 1, 2, NULL, NULL FROM book_relations";
    db.conn.lock().unwrap().execute(sql, []).unwrap();
    assert!(save(&db, "v2", "b1-c0", &done(&[])).unwrap());
    assert_eq!(state(), [("v2".to_string(), true)]);
    assert_eq!(seen(&db, ReadUpTo::WholeBook), [0, 0, 0, 1]);
}

#[test]
fn one_quote_outside_the_passage_saves_none_of_it() {
    let (_dir, db) = with_text(false);
    let mut beyond = relation("b1-c1");
    beyond.quote.bytes = 0..9_999;
    let mut empty = relation("b1-c1");
    empty.quote.bytes = 0..0;
    for bad in [relation("b1-c2"), relation("b2-c1"), beyond, empty] {
        let rows = [relation("b1-c0"), bad];
        assert!(save(&db, "p0", "b1-c1", &done(&rows)).is_err());
        assert_eq!(seen(&db, ReadUpTo::WholeBook), [0; 4]);
    }
}

#[test]
fn an_answer_to_a_rebuilt_or_deleted_book_writes_nothing() {
    let rebuilt = "UPDATE book_index_state SET status = 'building';
                   UPDATE book_chunks SET id = 'new-' || id;
                   UPDATE book_index_state SET status = 'ready';";
    let building = "UPDATE book_index_state SET status = 'building';";
    for change in [Some(rebuilt), Some(building), None] {
        let (_dir, db) = with_text(false);
        {
            let mut conn = db.conn.lock().unwrap();
            if let Some(sql) = change {
                conn.execute_batch(sql).unwrap();
            } else {
                let tx = conn.transaction().unwrap();
                crate::sync::merge::cascade_delete(&tx, "book", "b1", 2).unwrap();
                tx.commit().unwrap();
            }
        }
        assert!(!save(&db, "p0", "b1-c1", &done(&[relation("b1-c0")])).unwrap());
        assert!(!save(&db, "p0", "b1-c1", &PassageResult::Failed).unwrap());
        let mut conn = db.conn.lock().unwrap();
        assert!(!save_passage_names(&mut conn, "b1", "p0", "b1-c0", &[]).unwrap());
        assert_eq!(counts(&conn, "b1"), [0; 4]);
    }
}
