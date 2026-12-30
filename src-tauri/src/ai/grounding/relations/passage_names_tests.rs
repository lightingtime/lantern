use std::cell::RefCell;

use rusqlite::params;

use super::*;
use crate::ai::grounding::relations::checks::PassageChunk;
use crate::ai::grounding::relations::collect::{cut_sections, unread_before};
use crate::ai::grounding::relations::store::{
    save_passage, Evidence, NewRelation, Passage, PassageResult,
};

/// A book of the given sections, a chunk each; every one that prints both
/// names says that Ann and Bob are friends.
fn library(sections: &[(i64, &str)]) -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 1, 1)",
        )
        .unwrap();
    index(&db, sections, "c");
    (dir, db)
}

fn index(db: &Db, sections: &[(i64, &str)], id: &str) {
    let mut conn = db.conn.lock().unwrap();
    conn.execute_batch(
        "DELETE FROM book_index_state; DELETE FROM book_chunks;
         INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
         VALUES ('b', 'sha', 1, 1, 'ready', 1)",
    )
    .unwrap();
    for (at, text) in sections {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
             VALUES (?1 || ?2, 'b', ?2, ?2, ?3, '', 3000, 1)",
            params![id, at, text],
        )
        .unwrap();
    }
    for cut in cut_sections(&conn, "b", 1).unwrap() {
        let chunk = &cut.chunks[0];
        let row = NewRelation {
            kind: "friend".into(),
            a_printed: "Bob".into(),
            b_printed: "Ann".into(),
            tie_word: String::new(),
            note: None,
            note_language: None,
            said_by: None,
            basis: "stated".into(),
            quote: Evidence {
                chunk_id: chunk.id.clone(),
                bytes: 0..chunk.text.len(),
            },
        };
        let tied = chunk.text.contains("knew");
        let rows = if tied { vec![row] } else { Vec::new() };
        let key = crate::ai::grounding::relations::collect::passage_key(&cut);
        let passage = Passage {
            key: &key,
            first_chunk_id: &chunk.id,
            last_chunk_id: &chunk.id,
        };
        let done = PassageResult::Done {
            relations: &rows,
            model: "m",
            prompt_version: 1,
        };
        save_passage(&mut conn, "b", &passage, &done).unwrap();
    }
}

/// `chunk:name[(sort)][=other]`, with `?` for a name of two people and the chunk it
/// has been in print from.
fn on_file(db: &Db) -> Vec<String> {
    let conn = db.reader();
    let mut statement = conn
        .prepare(
            "SELECT p.first_chunk_index || ':' || n.name || iif(n.several, '?', '')
                 || iif(n.sort = '', '', '(' || n.sort || ')')
                 || iif(n.other_name = '', '', '=' || n.other_name) || '@' || n.since_chunk
             FROM book_passage_names n JOIN book_relation_passages p USING (book_id, passage_key)
             ORDER BY 1",
        )
        .unwrap();
    let rows = statement.query_map([], |row| row.get(0)).unwrap();
    rows.collect::<Result<_, _>>().unwrap()
}

/// Run once; what was asked, and what it came to.
async fn asked(db: &Db, run: Run<'_>, answer: fn() -> AppResult<String>) -> (Vec<String>, Outcome) {
    let questions = RefCell::new(Vec::new());
    let ask = |messages: Vec<ChatMessage>| {
        questions.borrow_mut().push(messages[1].content.clone());
        async move { answer() }
    };
    let outcome = ask_names(db, "b", run, 1, || {}, &ask).await.unwrap();
    (questions.into_inner(), outcome)
}

fn read(answer: &str) -> Option<Vec<String>> {
    let text =
        "Mr. Darcy bowed. Darcy smiled at Lizzy, whom Miss Bingley called Eliza. 三藏 is 玄奘. \
         None knew. Unknown to all, 没有人不确定, 沒有人不確定, 無天.";
    let cut = Cut::of(vec![PassageChunk {
        id: "c".into(),
        text: text.into(),
    }]);
    let names = ["Mr. Darcy", "Lizzy", "三藏"].map(String::from);
    let said = read_answer(answer, &names, &cut)?;
    let show = |said: Said| match said.several {
        true => "several".to_string(),
        false => said.others.join("+"),
    };
    Some(said.into_iter().map(show).collect())
}

#[test]
fn an_answer_is_read_however_its_lines_are_dressed() {
    let plain = ["Darcy", "Eliza", "玄奘"].map(String::from).to_vec();
    for answer in [
        "1. Darcy\n2. Eliza\n3. 玄奘",
        "1. Mr. Darcy: Darcy\n2. **Lizzy** | Eliza\n3. 三藏：玄奘",
        "Here you are:\n1) Darcy | none\n2) Eliza, Lizzy\n3) \"玄奘\"",
        // Neither printed nor a name.
        "1. Darcy | Fitzwilliam\n2. Eliza | the lady\n3. 玄奘、御弟",
    ] {
        assert_eq!(read(answer).as_ref(), Some(&plain), "{answer}");
    }
    let doubtful = "1. several\n2. none\n3. none\n2. Eliza";
    assert_eq!(read(doubtful).unwrap(), ["several", "", ""]);
    // The name itself is "none"; what says nothing is not.
    assert_eq!(read("1. Mr. Darcy\n2. Lizzy\n3. 没有").unwrap(), [""; 3]);
    assert_eq!(read("1. None\n2. None.\n3. 沒有").unwrap(), [""; 3]);
    assert_eq!(
        read("1. none (only Darcy)\n2. none\n3. 無天").unwrap()[2],
        "無天"
    );
    let others =
        "1. none (Lizzy, Miss Bingley, and Eliza are others)\n2. none: Darcy, Eliza\n3. none";
    assert_eq!(read(others).unwrap(), [""; 3]);
    // In doubt after all: "no other names" would tell two people apart.
    let doubt = "1. none; not sure whether Eliza is his\n2. none\n3. none";
    assert_eq!(read(doubt).unwrap(), ["several", "", ""]);
    let vague = [
        "1. I'm not sure\n2. Lizzy: unknown\n3. 不确定",
        "1. Unknown\n2. bowed\n3. 不確定",
        "1. several: Darcy, Eliza\n2. unclear, Eliza\n3. several (玄奘, 無天, Eliza)",
    ];
    for answer in vague {
        assert_eq!(read(answer).unwrap(), ["several"; 3], "{answer}");
    }
}

#[test]
fn the_sort_of_a_name_is_read_and_never_costs_the_names() {
    let text = "Gatsby, Jay, called Given or Full. Mr. J. Gatz, Dolly.";
    let cut = Cut::of(vec![PassageChunk {
        id: "c".into(),
        text: text.into(),
    }]);
    let read = |name: &str, line: &str| {
        let said = read_answer(&format!("1. {line}"), &[name.to_string()], &cut).unwrap();
        let others = match said[0].several {
            true => "several".to_string(),
            false => said[0].others.join("+"),
        };
        (said[0].sort, others)
    };
    for (line, sort, others) in [
        ("shared. Jay | Mr. J. Gatz", "shared", "Jay+Mr. J. Gatz"),
        ("Gatsby. shared. Jay", "shared", "Jay"),
        ("Gatsby: shared: Jay", "shared", "Jay"),
        ("shared. Gatsby: Jay", "shared", "Jay"),
        ("**Shared**. Jay", "shared", "Jay"),
        ("**Gatsby** - **full**. none", "full", ""),
        ("given | Jay", "given", "Jay"),
        ("given. none", "given", ""),
        ("shared. several", "shared", "several"),
        // Only the sort: the passage was asked and didn't settle the rest.
        ("shared", "shared", "several"),
        ("full.", "full", "several"),
        // No sort, or none of the three.
        ("none", "", ""),
        ("none.", "", ""),
        ("several.", "", "several"),
        ("Jay", "", "Jay"),
        ("family. Jay", "", "Jay"),
        // Nor is this one, but it is an answer.
        ("family.", "", "several"),
        ("both.", "", "several"),
        ("multiple. Jay", "", "several"),
        ("given/shared. Jay", "", "several"),
        ("given or shared. none", "", "several"),
        ("multiple. Jay | Dolly", "", "several"),
        ("Gatsby: both: Jay, Dolly", "", "several"),
        ("given/shared. Jay | Dolly", "", "several"),
        ("given / shared. Jay | Dolly", "", "several"),
        ("given, shared. Jay | Dolly", "", "several"),
        ("given (or shared). Jay | Dolly", "", "several"),
        ("shared. multiple: Jay | Dolly", "shared", "several"),
        ("**Both**: Jay | Dolly", "", "several"),
        ("shared. not certain | Jay | Dolly", "shared", "several"),
        ("Jay | Fitz", "", "Jay"),
        ("Gatsby. family. Jay | Dolly", "", "Jay+Dolly"),
        // People called so.
        ("Given | Dolly", "", "Given+Dolly"),
        ("given. Given | Full", "given", "Given+Full"),
        ("full. Full", "full", "Full"),
        ("Gatsby. none", "", ""),
    ] {
        assert_eq!(read("Gatsby", line), (sort, others.to_string()), "{line}");
    }
    assert_eq!(read("J", "J. Gatz"), ("", "J. Gatz".into()));
    assert_eq!(read("Mr. J", "Mr. J. Gatz"), ("", "Mr. J. Gatz".into()));
    assert_eq!(read("Full", "Full. given. Jay"), ("given", "Jay".into()));
    assert_eq!(read("Full", "Full: Jay"), ("", "Jay".into()));
}

#[test]
fn a_list_written_again_replaces_the_draft_and_one_line_does_not() {
    let text = "Gatsby, Jay and Daisy.";
    let cut = Cut::of(vec![PassageChunk {
        id: "c".into(),
        text: text.into(),
    }]);
    let read = |answer: &str| -> Vec<String> {
        let names = ["Gatsby", "Daisy"].map(String::from);
        let said = read_answer(answer, &names, &cut).unwrap();
        let show = |s: Said| format!("{} {} {}", s.sort, s.several, s.others.join("+"));
        said.into_iter().map(show).collect()
    };
    let last = ["shared false Jay", "given false "];
    let list = "1. shared. Jay\n2. given. none";
    let draft = "1. Gatsby: full? He is Jay, too.\n2. Daisy: given. Others: none";
    assert_eq!(read(&format!("{draft}\n\nFinal:\n{list}")), last);
    // A second list that breaks off, or one line said twice: what both say.
    let two = ["\n1. full. none", "\n1. full. several"];
    assert_eq!(read(&format!("{list}{}", two[0]))[0], " false ");
    assert_eq!(read(&format!("{list}{}", two[1]))[0], " true ");
    assert_eq!(read(&format!("{list}\n2. full. none"))[1], " false ");
}

#[test]
fn an_answer_that_leaves_a_name_out_is_none() {
    // What Haiku wrote when the prompt had an example with a 3 in it.
    for answer in [
        "3. none",
        "",
        "1. Darcy\n2. Eliza",
        "I can't tell.",
        "1. Darcy\n2.\n3. none",
    ] {
        assert_eq!(read(answer), None, "{answer}");
    }
}

#[test]
fn a_longer_name_that_begins_with_the_one_asked_about_stays_whole() {
    let text = "Elizabeth Bennet rose. Elizabeth and Jean-Paul Marat left; Jean stayed.";
    let cut = Cut::of(vec![PassageChunk {
        id: "c".into(),
        text: text.into(),
    }]);
    let names = ["Elizabeth", "Jean"].map(String::from);
    for answer in [
        "1. Elizabeth Bennet\n2. Jean-Paul Marat",
        "1. Elizabeth: Elizabeth Bennet\n2. **Jean** - Jean-Paul Marat",
    ] {
        let said = read_answer(answer, &names, &cut).unwrap();
        assert_eq!(said[0].others, ["Elizabeth Bennet"], "{answer}");
        assert_eq!(said[1].others, ["Jean-Paul Marat"], "{answer}");
    }
}

#[tokio::test]
async fn a_name_from_an_earlier_chapter_is_not_asked_about() {
    let (_dir, db) = library(&[(0, "Bob knew Ann."), (1, "They knew it.")]);
    let answer = || Ok("1. none\n2. none".to_string());
    let (questions, outcome) = asked(&db, Run::WholeBook, answer).await;
    assert_eq!(questions.len(), 1);
    assert!(outcome.failure.is_none());
    let all = store::ReadUpTo::WholeBook;
    assert!(!unread_before(&db.reader(), "b", all).unwrap());
}

#[tokio::test]
async fn a_passage_is_asked_once_and_holds_for_itself() {
    let sections = [
        (0, "Bob knew Ann, or Annie."),
        (1, "Nobody."),
        (2, "Ann knew Bob."),
    ];
    let (_dir, db) = library(&sections);
    let answer = || Ok("1. given. none\n2. shared. Annie | none".to_string());
    let (questions, outcome) = asked(&db, Run::WholeBook, answer).await;
    assert!(outcome.wrote && outcome.failure.is_none());
    // The names in the order of the text; nothing of a passage without any.
    assert!(questions[0].ends_with("Names:\n1. Bob\n2. Ann"));
    assert!(questions[1].ends_with("Names:\n1. Ann\n2. Bob"));
    assert_eq!(questions.len(), 2);
    let saved = [
        "0:Ann(shared)@0",
        "0:Ann=Annie@0",
        "0:Bob(given)@0",
        "2:Ann(given)@0",
        "2:Bob(shared)@0",
    ];
    assert_eq!(on_file(&db), saved);

    // Not asked again, and not on an index made anew either.
    let never = || unreachable!("paid for already");
    asked(&db, Run::WholeBook, never).await;
    index(&db, &sections, "new");
    assert_eq!(on_file(&db), [""; 0]);
    asked(&db, Run::Restore, never).await;
    assert_eq!(on_file(&db), saved);
}

#[tokio::test]
async fn what_failed_is_unknown_and_not_a_passage_without_other_names() {
    let (_dir, db) = library(&[(0, "Bob knew Ann.")]);
    let missing = |db: &Db| {
        let conn = db.reader();
        crate::ai::grounding::relations::collect::unread_before(
            &conn,
            "b",
            store::ReadUpTo::WholeBook,
        )
        .unwrap()
    };
    // No answer at all: the next run asks.
    let offline = || Err(AppError::Other("offline".into()));
    let (_, outcome) = asked(&db, Run::WholeBook, offline).await;
    assert!(!outcome.wrote && outcome.failure.is_some());
    assert!(on_file(&db).is_empty() && missing(&db));

    // A useless one: only the reader's own press buys another.
    let useless = || Ok("1. none".to_string());
    let (_, outcome) = asked(&db, Run::WholeBook, useless).await;
    assert!(!outcome.wrote && outcome.failure.is_some());
    assert_eq!(on_file(&db), ["0:@0"]);
    assert!(!missing(&db));
    let follow = Run::Follow { names: &[] };
    let (questions, _) = asked(&db, follow, || unreachable!("given up")).await;
    assert!(questions.is_empty());
    let (questions, _) = asked(&db, Run::WholeBook, || Ok("1. none\n2. none".into())).await;
    assert_eq!(questions.len(), 1);
    assert_eq!(on_file(&db), ["0:Ann@0", "0:Bob@0"]);
}

#[tokio::test]
async fn a_long_silence_is_on_file_and_what_comes_later_is_not() {
    let (_dir, db) = library(&[
        (0, "Bob knew Ann."),
        (200, "Bob spoke of Annabel."),
        (400, "Ann knew Bob."),
        (900, "Ann."),
    ]);
    asked(&db, Run::WholeBook, || Ok("1. none\n2. none".into())).await;
    let saved = ["0:Ann@0", "0:Bob@0", "400:Ann@400", "400:Bob@0"];
    assert_eq!(on_file(&db), saved);
}
