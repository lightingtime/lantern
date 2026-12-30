use std::sync::Mutex;

use rusqlite::params;

use super::*;
use crate::ai::grounding::relations::store::{
    changes, relations, save_passage, Evidence, NewRelation, Passage, PassageResult,
};
use crate::ai::grounding::retrieve::SpoilerCutoff;

const BOOK: [&str; 4] = [
    "Darcy ruined Wickham, said Wickham. Charlotte was the friend of Elizabeth.",
    "Darcy danced. Elizabeth talked to Charlotte.",
    "“He squandered it all,” wrote Darcy of Wickham.",
    "Elizabeth met Darcy and Wickham.",
];

/// A book of one chunk a chapter, and what its passages were found to show.
/// The last chapter's passage has not been asked about.
fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 1, 1);",
        )
        .unwrap();
    index(&db, "first");
    passages(&db, 0..3);
    (dir, db)
}

fn index(db: &Db, cut: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute("DELETE FROM book_index_state", []).unwrap();
    conn.execute("DELETE FROM book_chunks", []).unwrap();
    conn.execute(
        "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
         VALUES ('b', 'sha', 1, 4, 'ready', 1)",
        [],
    )
    .unwrap();
    for (at, text) in BOOK.iter().enumerate() {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
             VALUES (?1 || ?2, 'b', ?2, ?2, ?3, '', 1000, 1)",
            params![cut, at as i64, text],
        )
        .unwrap();
    }
}

fn row(
    kind: &str,
    a: &str,
    b: &str,
    said_by: Option<&str>,
    chunk: &str,
    quote: &str,
) -> NewRelation {
    let at = BOOK[0].find(quote).unwrap();
    NewRelation {
        kind: kind.to_string(),
        a_printed: a.to_string(),
        b_printed: b.to_string(),
        tie_word: if kind == "friend" { "friend" } else { "" }.to_string(),
        note: None,
        note_language: None,
        said_by: said_by.map(str::to_string),
        basis: "stated".to_string(),
        quote: Evidence {
            chunk_id: chunk.to_string(),
            bytes: at..at + quote.len(),
        },
    }
}

/// The first chapter shows two relationships, one of them twice.
fn passages(db: &Db, chapters: std::ops::Range<usize>) {
    let cuts = cut_sections(&db.reader(), "b", 1).unwrap();
    for (at, cut) in cuts
        .iter()
        .enumerate()
        .filter(|(at, _)| chapters.contains(at))
    {
        let id = &cut.chunks[0].id;
        let harm = |quote| row("enemy", "Darcy", "Wickham", Some("Wickham"), id, quote);
        let found = [
            harm("Darcy ruined Wickham"),
            harm("ruined Wickham"),
            row(
                "friend",
                "Charlotte",
                "Elizabeth",
                None,
                id,
                "Charlotte was the friend of Elizabeth.",
            ),
        ];
        let passage = Passage {
            key: &crate::ai::grounding::relations::collect::passage_key(cut),
            first_chunk_id: id,
            last_chunk_id: id,
        };
        let result = PassageResult::Done {
            relations: if at == 0 { &found } else { &[] },
            model: "m",
            prompt_version: 1,
        };
        assert!(save_passage(&mut db.conn.lock().unwrap(), "b", &passage, &result).unwrap());
    }
}

/// Run, answering by the chapter; what was sent, and what came of it.
async fn run(db: &Db, answer: impl Fn(&str) -> AppResult<String>) -> (Vec<String>, Outcome) {
    let sent = Mutex::new(Vec::new());
    let ask = |messages: Vec<ChatMessage>| {
        let answer = answer(&messages[1].content);
        sent.lock().unwrap().push(messages[1].content.clone());
        async { answer }
    };
    let outcome = follow_changes(db, "b", 1, || {}, ask).await.unwrap();
    (sent.into_inner().unwrap(), outcome)
}

fn letter(message: &str) -> AppResult<String> {
    Ok(if message.contains("squandered") {
        "1. doubted: \"He squandered it all\"".to_string()
    } else {
        "1. same".to_string()
    })
}

fn statuses(db: &Db, upto: ReadUpTo) -> Vec<String> {
    let changes = changes(&db.reader(), "b", upto).unwrap();
    changes.into_iter().map(|change| change.status).collect()
}

#[tokio::test]
async fn a_chapter_is_asked_about_once_when_all_before_its_end_is_there() {
    let (_dir, db) = library();
    let (sent, outcome) = run(&db, letter).await;
    assert_eq!(sent.len(), 2);
    assert!(outcome.wrote && outcome.failure.is_none());
    // Both rows the note stands for.
    assert_eq!(statuses(&db, ReadUpTo::WholeBook), ["doubted", "doubted"]);

    // Nothing is asked or written twice.
    let (sent, outcome) = run(&db, letter).await;
    assert!(sent.is_empty() && !outcome.wrote);

    // The last chapter follows once its passage was asked about.
    passages(&db, 3..4);
    assert_eq!(run(&db, letter).await.0.len(), 1);
}

#[tokio::test]
async fn a_change_is_known_only_when_its_chapter_is_read() {
    let (_dir, db) = library();
    run(&db, letter).await;
    for (section, wanted) in [(1, 0), (2, 0), (3, 2)] {
        let at = ReadUpTo::reader_at(SpoilerCutoff::Section(section));
        assert_eq!(statuses(&db, at).len(), wanted, "in section {section}");
    }
}

#[tokio::test]
async fn an_index_made_anew_takes_the_answers_on_file() {
    let (_dir, db) = library();
    run(&db, letter).await;
    index(&db, "second");
    assert!(statuses(&db, ReadUpTo::WholeBook).is_empty());
    passages(&db, 0..3);
    let (sent, outcome) = run(&db, letter).await;
    assert!(sent.is_empty() && outcome.wrote);
    assert_eq!(statuses(&db, ReadUpTo::WholeBook), ["doubted", "doubted"]);
}

#[tokio::test]
async fn a_failed_request_is_asked_again_and_a_refused_one_is_not() {
    let (_dir, db) = library();
    let refuse = |kind: &str| {
        let failure = serde_json::json!({"kind": kind, "services": []});
        Err(AppError::Ai(format!("AI_ROUTE_FAILED {failure}")))
    };
    let (sent, outcome) = run(&db, |_| refuse("credential_invalid")).await;
    assert!(!sent.is_empty() && outcome.failure.is_some());
    let (sent, outcome) = run(&db, |_| refuse("policy")).await;
    assert_eq!((sent.len(), outcome.failure.is_some()), (2, false));
    assert!(run(&db, letter).await.0.is_empty());
}

#[tokio::test]
async fn an_index_rebuilt_during_a_refused_request_is_noticed() {
    let (_dir, db) = library();
    let (sent, outcome) = run(&db, |message| {
        // The last chapter there is to ask about, and no other request is out.
        if message.contains("squandered") {
            index(&db, "second");
            return Ok("I can't help with that.".to_string());
        }
        letter(message)
    })
    .await;
    assert_eq!(sent.len(), 2);
    let failure = outcome.failure.unwrap().to_string();
    assert_eq!(failure, not_ready().to_string());
}

#[tokio::test]
async fn an_answer_for_a_book_rebuilt_or_deleted_meanwhile_changes_nothing() {
    for gone in ["index", "book"] {
        let (_dir, db) = library();
        let (_, outcome) = run(&db, |message| {
            if gone == "index" {
                index(&db, "second");
            } else {
                let conn = db.conn.lock().unwrap();
                conn.execute_batch(
                    "DELETE FROM book_index_state; DELETE FROM book_chunks; DELETE FROM books;",
                )
                .unwrap();
            }
            letter(message)
        })
        .await;
        assert!(outcome.failure.is_some() && !outcome.wrote);
        assert!(statuses(&db, ReadUpTo::WholeBook).is_empty());
    }
}

#[test]
fn a_chapter_is_asked_only_about_earlier_ties_of_people_who_both_appear() {
    let (_dir, db) = library();
    let parts = parts(&db, "b").unwrap();
    let sent: Vec<_> = parts
        .iter()
        .map(|part| part.messages()[1].content.clone())
        .collect();
    assert_eq!(
        sent,
        [
            "Notes:\n1. Charlotte and Elizabeth are friends, in the book's word “friend”\n\nPassage:\nDarcy danced. Elizabeth talked to Charlotte.",
            "Notes:\n1. Darcy and Wickham are enemies, or Darcy has seriously harmed Wickham (said by Wickham)\n\nPassage:\n“He squandered it all,” wrote Darcy of Wickham.",
        ]
    );
}

#[test]
fn a_change_for_a_relationship_that_is_gone_is_left_out() {
    let (_dir, db) = library();
    let ids: Vec<String> = relations(&db.reader(), "b", ReadUpTo::WholeBook)
        .unwrap()
        .into_iter()
        .map(|relation| relation.id)
        .chain(["gone".to_string()])
        .collect();
    let change = |id: &String, status| NewChange {
        relation_id: id.clone(),
        status,
        quote: Evidence {
            chunk_id: "first2".to_string(),
            bytes: 0..10,
        },
    };
    let save = |found: &[NewChange]| {
        store::save_changes(&mut db.conn.lock().unwrap(), "b", "first2", &ids, found).unwrap()
    };
    assert_eq!(
        save(&[change(&ids[0], "ended"), change(&ids[3], "ended")]),
        Some(true)
    );
    assert_eq!(statuses(&db, ReadUpTo::WholeBook), ["ended"]);
    // Another answer about the same chapter takes the place of the first.
    assert_eq!(save(&[change(&ids[0], "false")]), Some(true));
    assert_eq!(statuses(&db, ReadUpTo::WholeBook), ["false"]);
    assert_eq!(save(&[]), Some(true));
    assert!(statuses(&db, ReadUpTo::WholeBook).is_empty());
}

#[test]
fn only_a_clear_word_with_words_of_the_passage_is_a_change() {
    let (_dir, db) = library();
    let part = &parts(&db, "b").unwrap()[1];
    let read = |answer: &str| {
        let changes = read_changes(answer, part).unwrap_or_default();
        changes.first().map(|change| change.status)
    };
    let note = &part.notes[0].0;
    for answer in [
        "1. doubted He squandered it all",
        "1. **Doubted** — “He squandered it all”",
        "1. doubted\n\"He squandered it all\"",
        &format!("1. {note}: doubted, \"He squandered it all\""),
    ] {
        assert_eq!(read(answer), Some("doubted"), "{answer}");
    }
    for answer in ["", "I can't help with that.", "2. same"] {
        assert!(read_changes(answer, part).is_none(), "{answer}");
    }
    for answer in [
        "1. same He squandered it all",
        "1. confirmed He squandered it all",
        "1. not doubted He squandered it all",
        "1. doubted",
        "1. doubted He spent it all",
        "1. ended: all",
        "2. doubted He squandered it all",
        "0. doubted He squandered it all",
        "1. doubted He squandered it all\n1. same",
    ] {
        assert_eq!(read(answer), None, "{answer}");
    }
}
