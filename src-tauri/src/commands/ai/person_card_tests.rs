use super::*;
use crate::ai::grounding::relations::store::{
    save_passage, Evidence, NewRelation, Passage, PassageResult,
};

const BOOK: [&str; 7] = [
    "Mr. Wickham entered the room. Mr. Denny had brought him.",
    "Nobody was there that evening, and it rained.",
    "“He was my godfather,” said Mr. Wickham. Elizabeth listened.",
    "Mr. Wickham danced.\nMr. Wickham laughed.",
    "Then Mr. Wickham left. The entail was explained.",
    "Mr. Wickham came back. Colonel Forster was there. The colonel sat down. Later he ran away.",
    "Mr. Wickham married Lydia.",
];

/// One chunk a chapter.
pub(crate) fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, format, status, progress,
                 created_at, updated_at)
                 VALUES ('b', 'T', 'A', 'books/b.epub', 'epub', 'reading', 0, 1, 1);
             INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count,
                 status, indexed_at) VALUES ('b', 'sha', 1, 7, 'ready', 1);",
        )
        .unwrap();
        for (index, text) in BOOK.iter().enumerate() {
            conn.execute(
                "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
                     text, snippet, token_estimate, created_at)
                 VALUES ('c' || ?1, 'b', ?1, ?1, 'Chapter ' || (?1 + 1), ?2, '', 20, 1)",
                params![index as i64, text],
            )
            .unwrap();
        }
    }
    (dir, db)
}

pub(crate) fn save_relation(db: &Db, chunk: usize, kind: &str, names: (&str, &str), quote: &str) {
    let id = format!("c{chunk}");
    let at = BOOK[chunk].find(quote).unwrap();
    let relation = NewRelation {
        kind: kind.to_string(),
        a_printed: names.0.to_string(),
        b_printed: names.1.to_string(),
        tie_word: String::new(),
        note: None,
        note_language: None,
        said_by: None,
        basis: "stated".to_string(),
        quote: Evidence {
            chunk_id: id.clone(),
            bytes: at..at + quote.len(),
        },
    };
    let passage = Passage {
        key: &id,
        first_chunk_id: &id,
        last_chunk_id: &id,
    };
    let result = PassageResult::Done {
        relations: &[relation],
        model: "m",
        prompt_version: 1,
    };
    let mut conn = db.conn.lock().unwrap();
    assert!(save_passage(&mut conn, "b", &passage, &result).unwrap());
}

/// `entity` pressed in `chapter` with `context` on screen.
pub(crate) fn pressed(entity: &str, chapter: usize, context: Option<&str>) -> CardAsk {
    CardAsk {
        book_id: "b".to_string(),
        entity: entity.to_string(),
        visible_context: context.map(str::to_string),
        current_location: Some(format!("epubcfi(/6/{}!/4/2/1:0)", (chapter + 1) * 2)),
        whole_book: false,
    }
}

fn card(db: &Db, entity: &str, chapter: usize, context: Option<&str>) -> Gathered {
    gather(db, &pressed(entity, chapter, context)).unwrap()
}

fn chunks(card: &Gathered) -> Vec<&str> {
    let ids = card.sources.iter().map(|source| source.chunk_id.as_str());
    ids.collect()
}

/// All that may be sent of the book.
fn sent(card: &Gathered) -> String {
    let now_reading = card.now_reading.as_ref().map(|part| &part.text);
    format!("{:?}\n{now_reading:?}\n{:?}", card.texts, card.known)
}

#[test]
fn only_what_lies_before_the_passage_the_reader_is_in_is_shown_or_sent() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    save_relation(
        &db,
        6,
        "spouse",
        ("Mr. Wickham", "Lydia"),
        "Mr. Wickham married Lydia",
    );
    let card = card(&db, "Mr. Wickham", 4, Some("Then Mr. Wickham left."));
    assert_eq!(chunks(&card), ["c0", "c2", "c3"]);
    assert_eq!(card.known.relations.len(), 1);
    for later in ["Then Mr. Wickham left", "came back", "Lydia"] {
        assert!(!sent(&card).contains(later), "{later}");
    }
}

#[test]
fn the_whole_book_is_only_read_when_asked_for_or_the_guard_is_off() {
    let (_dir, db) = library();
    let ask = CardAsk {
        book_id: "b".to_string(),
        entity: "Mr. Wickham".to_string(),
        whole_book: true,
        ..Default::default()
    };
    let whole = gather(&db, &ask).unwrap();
    assert!(!whole.cutoff_active);
    // The first two and the last three of six.
    assert_eq!(chunks(&whole), ["c0", "c2", "c4", "c5", "c6"]);
    assert!(card(&db, "Mr. Wickham", 1, None).cutoff_active);
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO settings (key, value) VALUES ('ai_spoiler_guard', 'false')",
            [],
        )
        .unwrap();
    assert!(!card(&db, "Mr. Wickham", 1, None).cutoff_active);
}

#[test]
fn a_new_name_is_introduced_from_the_part_of_the_passage_already_read() {
    let (_dir, db) = library();
    let card = card(&db, "Colonel Forster", 5, Some("The colonel sat  down."));
    assert!(!card.nothing_read() && card.sources.is_empty());
    assert!(sent(&card).contains("Colonel Forster was there. The colonel sat down."));
    assert!(!sent(&card).contains("ran away"));
}

#[test]
fn a_position_that_cannot_be_placed_gives_nothing_of_this_chapter() {
    let (_dir, db) = library();
    let lost = card(
        &db,
        "Colonel Forster",
        5,
        Some("Words the index has not got."),
    );
    assert!(lost.nothing_read() && lost.sources.is_empty());
    let pressed = card(
        &db,
        "Colonel Forster",
        5,
        Some("Colonel Forster smiled at them."),
    );
    assert!(sent(&pressed).contains("smiled at them") && !sent(&pressed).contains("ran away"));
}

#[test]
fn a_snippet_is_the_sentence_with_the_name_and_can_be_found_in_the_text() {
    let names = ["Mr. Wickham".to_string()];
    let text = "It rained. Then Mr. Wickham and Mr. Denny left. The room was empty.";
    assert_eq!(
        snippet(&names, text),
        "Then Mr. Wickham and Mr. Denny left."
    );
    let long = format!("{} Mr. Wickham {}", "a b ".repeat(200), "c d ".repeat(200));
    let cut = snippet(&names, &long);
    assert!(long.contains(&cut) && cut.chars().count() < 400 && cut.contains("Mr. Wickham"));
    let chinese = snippet(&["行者".to_string()], "師父睡了。那行者跳起來。八戒笑了。");
    assert_eq!(chinese, "那行者跳起來。");
    let words = |count: usize| "seven letters ".repeat(count);
    let long = format!("{}Mr. Wickham {}", words(30), words(30));
    let cut = snippet(&names, &long);
    assert!(
        long.contains(&format!(" {cut} ")),
        "cut inside a word: {cut}"
    );
    // Wherever the cut falls in a word with an apostrophe.
    for word in ["don't ", "Lydia’s "] {
        for shift in 0..word.chars().count() {
            let pad = "x".repeat(shift);
            let long = format!(
                " {}{pad} Mr. Wickham {pad} {}",
                word.repeat(80),
                word.repeat(80)
            );
            let cut = snippet(&names, &long);
            assert!(
                long.contains(&format!(" {cut} ")),
                "cut inside a word: {cut}"
            );
        }
    }
}

#[test]
fn what_is_on_screen_is_found_also_when_it_starts_before_the_passage() {
    let end = "a page that began long before this passage did, with some more words. He";
    assert_eq!(read_part("He sat. He ran.", "He sat."), Some("He sat."));
    let text = format!("{end} sat. He ran.");
    let screen = format!("Earlier words. {end} sat.");
    assert_eq!(read_part(&text, &screen), Some(&*format!("{end} sat.")));
    assert_eq!(read_part(&text, "Never printed."), None);
}

#[test]
fn a_heading_of_the_chapter_being_read_is_not_shown() {
    let (_dir, db) = library();
    let move_to = |chunk: &str, section: i64| {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "UPDATE book_chunks SET section_index = ?2 WHERE id = ?1",
            params![chunk, section],
        )
        .unwrap();
    };
    move_to("c3", 4);
    let card = card(&db, "Mr. Wickham", 4, Some("Then Mr. Wickham left."));
    let titles = card
        .sources
        .iter()
        .map(|source| source.section_title.as_deref());
    assert_eq!(
        titles.collect::<Vec<_>>(),
        [Some("Chapter 1"), Some("Chapter 3"), None]
    );
}

#[test]
fn a_card_needs_a_finished_index_and_asks_for_a_missing_one() {
    let (_dir, db) = library();
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE books SET source_sha256 = 'sha'", [])
        .unwrap();
    let state = |status: &str| {
        let conn = db.conn.lock().unwrap();
        conn.execute("UPDATE book_index_state SET status = ?1", [status])
            .unwrap();
        drop(conn);
        let asked_for = std::cell::Cell::new(false);
        let found = need_index(&db, "b", |_| asked_for.set(true));
        (found.map_err(|error| error.to_string()), asked_for.get())
    };
    assert_eq!(state("ready"), (Ok(()), false));
    let failed = |code: &str| Err(code.to_string());
    assert_eq!(state("building"), (failed("XRAY_INDEX_BUILDING"), false));
    assert_eq!(state("failed"), (failed("XRAY_INDEX_FAILED"), false));
    assert_eq!(
        state("unsupported"),
        (failed("XRAY_INDEX_UNSUPPORTED"), false)
    );
    db.conn
        .lock()
        .unwrap()
        .execute("DELETE FROM book_index_state", [])
        .unwrap();
    let asked_for = std::cell::Cell::new(false);
    assert!(need_index(&db, "b", |_| asked_for.set(true)).is_err() && asked_for.get());
}
