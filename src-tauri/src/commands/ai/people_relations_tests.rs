use rusqlite::params;

use super::*;

/// Three sections of one chunk; Ann and Bob in the first, Carl in the second.
fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let conn = db.conn.lock().unwrap();
    conn.execute_batch(
        "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
         VALUES ('b', 'T', 'A', 'books/b.epub', 'epub', 'reading', 0, 1, 1);
         INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
         VALUES ('b', 'sha', 1, 3, 'ready', 1);",
    )
    .unwrap();
    for (index, a) in [(0, "Ann"), (1, "Carl")] {
        conn.execute(
            "INSERT INTO book_relations VALUES ('r' || ?1, 'b', 'parent', ?2, 'Bob', 'parent', NULL,
                 NULL, NULL, 'stated', 'q', 'c' || ?1, ?1, ?1, NULL, NULL, 'm', 1, 1)",
            params![index, a],
        )
        .unwrap();
    }
    for index in 0..3 {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet,
                 token_estimate, created_at)
             VALUES ('c' || ?1, 'b', ?1, ?1, 'Words of section ' || ?1, '', 8, 1)",
            params![index],
        )
        .unwrap();
    }
    drop(conn);
    (dir, db)
}

fn at(location: &str) -> Place<'_> {
    Place {
        current_location: Some(location),
        ..Place::default()
    }
}

/// The spine's second section.
const SECOND: &str = "epubcfi(/6/4!/4/2:9)";

#[test]
fn a_reader_gets_what_lies_before_the_part_they_are_in() {
    let (_dir, db) = library();
    let found = read(&db, "b", &at(SECOND), Some("Ann's")).unwrap();
    assert_eq!(found.scope, "safe");
    assert_eq!(found.found.relations.len(), 1);
    assert_eq!(found.picked.as_deref(), Some("Ann"));
    // Carl is in the section being read, or after it: not known, and not hinted at.
    let carl = read(&db, "b", &at(SECOND), Some("Carl")).unwrap();
    assert_eq!(carl.picked, None);
    // On the third section's page, the second is behind the reader.
    let next = read(&db, "b", &at("epubcfi(/6/6!/4/2:9)"), None).unwrap();
    assert_eq!(next.found.relations.len(), 2);
    // No position at all shows nothing.
    let nowhere = read(&db, "b", &Place::default(), None).unwrap();
    assert!(nowhere.found.people.is_empty());
}

#[test]
fn a_heading_of_the_section_being_read_is_not_shown() {
    let (_dir, db) = library();
    let conn = db.conn.lock().unwrap();
    // The second section has two chunks, and the reader is in its last one.
    conn.execute_batch(
        "UPDATE book_chunks SET section_index = 1 WHERE id = 'c2';
         UPDATE book_chunks SET section_title = 'Title ' || section_index;",
    )
    .unwrap();
    drop(conn);
    let titles = |whole_book| {
        let place = Place {
            visible_context: Some("Words of section 2"),
            whole_book,
            ..at(SECOND)
        };
        let mut ties = read(&db, "b", &place, None).unwrap().found.relations;
        ties.sort_by_key(|tie| tie.section_index);
        ties.into_iter()
            .map(|tie| tie.section_title)
            .collect::<Vec<_>>()
    };
    let title = |text: &str| Some(text.to_string());
    assert_eq!(titles(false), [title("Title 0"), None]);
    assert_eq!(titles(true), [title("Title 0"), title("Title 1")]);
}

#[test]
fn the_whole_book_is_read_when_asked_for_or_when_the_guard_is_off() {
    let (_dir, db) = library();
    let whole = Place {
        whole_book: true,
        ..at(SECOND)
    };
    let found = read(&db, "b", &whole, None).unwrap();
    assert_eq!((found.scope, found.found.relations.len()), ("wholeBook", 2));

    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_spoiler_guard', 'false')",
        [],
    )
    .unwrap();
    drop(conn);
    let found = read(&db, "b", &at(SECOND), None).unwrap();
    assert_eq!((found.scope, found.found.relations.len()), ("wholeBook", 2));
}

#[test]
fn a_book_without_its_text_ready_is_empty_and_no_error() {
    let (_dir, db) = library();
    let conn = db.conn.lock().unwrap();
    conn.execute_batch("DELETE FROM book_relations; DELETE FROM book_index_state;")
        .unwrap();
    drop(conn);
    let found = read(&db, "b", &at(SECOND), Some("Ann")).unwrap();
    assert!(found.found.people.is_empty());
    assert!(found.unread);
}

#[test]
fn it_says_whether_anything_is_still_to_come() {
    let (_dir, db) = library();
    assert!(read(&db, "b", &at(SECOND), None).unwrap().unread);
    assert!(read(&db, "b", &at(SECOND), None).unwrap().collecting);
    auto_analysis::set_enabled_for_test(&db, collect::JOB_ID, false);
    assert!(!read(&db, "b", &at(SECOND), None).unwrap().collecting);
}
