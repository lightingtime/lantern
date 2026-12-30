use super::super::person_card::tests::{library, pressed, save_relation};
use super::*;
use crate::ai::grounding::relations::store::ReadUpTo;

fn card(db: &Db, entity: &str, chapter: usize, context: &str) -> Gathered {
    gather(db, &pressed(entity, chapter, Some(context))).unwrap()
}

fn sent(card: &Gathered) -> String {
    request_for(card).pop().unwrap().content
}

fn answer(db: &Db, card: &Gathered) {
    keep(db, "b", card, "any".to_string(), "person\nAn officer.").unwrap();
}

fn kept(db: &Db, card: &Gathered) -> bool {
    on_file(db, "b", card).unwrap().is_some()
}

#[test]
fn the_introduction_is_asked_for_again_only_with_a_new_passage() {
    let (_dir, db) = library();
    let first = card(&db, "Mr. Wickham", 1, "it rained");
    assert!(!kept(&db, &first));
    answer(&db, &first);
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let related = card(&db, "Mr. Wickham", 1, "it rained");
    assert_ne!(sent(&first), sent(&related));
    let intro = on_file(&db, "b", &related).unwrap().unwrap();
    assert_eq!((&*intro.kind, &*intro.text), ("person", "An officer."));
    // Read on, to where there is one more passage with the name.
    assert!(!kept(
        &db,
        &card(&db, "Mr. Wickham", 3, "Mr. Wickham danced.")
    ));
}

#[test]
fn a_fuller_name_found_meanwhile_does_not_ask_again() {
    let (_dir, db) = library();
    answer(&db, &card(&db, "Wickham", 1, "it rained"));
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let named = card(&db, "Wickham", 1, "it rained");
    assert_eq!(named.title, "Mr. Wickham");
    assert!(kept(&db, &named));
    // Somebody else in the same passages is somebody else.
    assert!(!kept(&db, &card(&db, "Mr. Denny", 1, "it rained")));
}

#[test]
fn going_back_never_shows_what_was_written_further_on() {
    let (_dir, db) = library();
    // Within one passage: read on is fine, turned back is not.
    let page = |end: &str| card(&db, "Colonel Forster", 5, end);
    answer(
        &db,
        &page("Colonel Forster was there. The colonel sat down."),
    );
    assert!(kept(&db, &page("The colonel sat down. Later he ran away.")));
    assert!(!kept(&db, &page("Colonel Forster was there.")));
    // Building the index again gives every passage a new id.
    let conn = db.conn.lock().unwrap();
    conn.execute("UPDATE book_chunks SET id = 'new' || id", [])
        .unwrap();
    drop(conn);
    assert!(kept(&db, &page("The colonel sat down.")));
}

#[test]
fn going_back_into_a_finished_passage_does_not_show_what_came_after() {
    // The only passage with the name, then the second of two.
    for passages in [1, 2] {
        let (_dir, db) = library();
        if passages == 2 {
            let conn = db.conn.lock().unwrap();
            let named = "UPDATE book_chunks SET text = 'Colonel Forster wrote.' WHERE id = 'c1'";
            conn.execute(named, []).unwrap();
        }
        let after = card(&db, "Colonel Forster", 6, "Mr. Wickham married Lydia.");
        assert_eq!(after.texts.len(), passages);
        assert!(after.now_reading.is_none());
        answer(&db, &after);
        assert!(kept(&db, &after));

        let middle = card(&db, "Colonel Forster", 5, "Colonel Forster was there.");
        assert_eq!(middle.texts.len(), passages - 1);
        assert_eq!(known_by(&middle, "x"), known_by(&after, "x"));
        assert!(!kept(&db, &middle), "{passages}");
        // Asked again there, it is on file for both, and not paid for again.
        std::thread::sleep(std::time::Duration::from_millis(2));
        keep(&db, "b", &middle, "other".to_string(), "person\nA colonel.").unwrap();
        for card in [&middle, &after] {
            let intro = on_file(&db, "b", card).unwrap().unwrap();
            assert_eq!(intro.text, "A colonel.");
        }
    }
}

#[test]
fn facts_reach_no_further_than_the_passages_they_are_sent_with() {
    let (_dir, db) = library();
    // Known only from a passage without the name in it: not sent, since the
    // same introduction would show before that passage too.
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_relation_changes (id, relation_id, book_id, status, quote,
             section_index, chunk_index)
         SELECT 'x', id, 'b', 'ended', '', 1, 1 FROM book_relations",
        [],
    )
    .unwrap();
    drop(conn);
    let here = card(&db, "Mr. Wickham", 2, "“He was my godfather,”");
    assert_eq!(here.sources.len(), 1);
    assert!(sent(&here).contains("Mr. Denny is a friend of Mr. Wickham\n"));
}

#[test]
fn one_unreadable_passage_is_no_failure_of_the_card() {
    let told = |reason: &str| worth_telling(Some(AppError::Ai(reason.to_string()))).is_err();
    assert!(!told("AI_EMPTY_RESPONSE"));
    assert!(told("AI_AUTH_FAILED"));
    assert!(worth_telling(None).is_ok());
}

#[test]
fn an_answer_is_read_with_or_without_its_first_word() {
    let intro = |answer: &str| read_intro(answer).map(|intro| (intro.kind, intro.text));
    let of = |kind: &str, text: &str| Some((kind.to_string(), text.to_string()));
    assert_eq!(intro("person\n\n他是军官。"), of("person", "他是军官。"));
    assert_eq!(intro("**Term**\n限定继承。"), of("term", "限定继承。"));
    assert_eq!(
        intro("他是军官。\n很讨人喜欢。"),
        of("person", "他是军官。\n很讨人喜欢。")
    );
    assert_eq!(intro("person"), None);
    assert_eq!(intro("  "), None);
}

#[test]
fn what_the_story_took_back_is_not_a_fact_and_a_guess_is_marked_as_one() {
    let (_dir, db) = library();
    let friend = ("Mr. Denny", "Mr. Wickham");
    save_relation(&db, 0, "friend", friend, "Mr. Denny");
    let read = || view::people_relations(&db.reader(), "b", ReadUpTo::WholeBook, true).unwrap();
    let mut known = read();
    let plain = "Mr. Denny is a friend of Mr. Wickham";
    assert_eq!(facts_about(&known, "Mr. Wickham"), [plain]);
    known.relations[0].kind = "inferred".to_string();
    let guess = facts_about(&known, "Mr. Wickham");
    assert_eq!(guess, [format!("{plain} (not certain)")]);

    let id = known.relations[0].id.clone();
    let after = |status: &str, chunk: i64| {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO book_relation_changes (id, relation_id, book_id, status, quote,
                 section_index, chunk_index) VALUES (?1, ?2, 'b', ?1, '', ?3, ?3)",
            rusqlite::params![status, id, chunk],
        )
        .unwrap();
        drop(conn);
        facts_about(&read(), "Mr. Wickham")
    };
    assert_eq!(after("doubted", 1), [format!("{plain} (not certain)")]);
    assert_eq!(after("ended", 2), [format!("{plain} (this is over)")]);
    assert!(after("false", 3).is_empty());
}

#[test]
fn a_name_two_people_have_brings_neither_of_them_the_others_facts() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    save_relation(&db, 3, "enemy", ("Mr. Wickham", "Lydia"), "danced");
    for (passage, full) in [("c0", "George Wickham"), ("c3", "Henry Wickham")] {
        let conn = db.conn.lock().unwrap();
        for (name, other, sort) in [
            ("Mr. Wickham", "", "shared"),
            ("Mr. Wickham", full, ""),
            (full, "", "full"),
            (full, "Mr. Wickham", ""),
        ] {
            conn.execute(
                "INSERT INTO book_passage_names VALUES ('b', ?1, ?2, ?3, 0, 0, ?4)",
                [passage, name, other, sort],
            )
            .unwrap();
        }
    }
    // Neither the one read of first, nor both.
    let either = card(&db, "Mr. Wickham", 6, "Mr. Wickham");
    assert!(!sent(&either).contains("Mr. Denny is a friend"));
    let henry = card(&db, "Henry Wickham", 6, "Henry Wickham");
    assert_eq!(henry.names, ["Henry Wickham"]);
    assert!(!sent(&henry).contains("Mr. Denny is a friend"));

    // Read by that name alone he has a box, and the box has a card.
    let forster = ("Mr. Wickham", "Colonel Forster");
    save_relation(&db, 5, "friend", forster, "Colonel Forster");
    let third = card(&db, "Mr. Wickham (5)", 6, "Mr. Wickham");
    assert_eq!(
        (&*third.title, &*third.pressed),
        ("Mr. Wickham", "Mr. Wickham")
    );
    assert_eq!(third.names, ["Mr. Wickham"]);
    assert!(!third.texts.is_empty() && !sent(&third).contains("(5)"));
}

#[test]
fn a_box_opened_by_its_id_is_never_told_of_as_the_other_one() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    let conn = db.conn.lock().unwrap();
    conn.execute_batch(
        "INSERT INTO book_passage_names VALUES
             ('b', 'c0', 'Mr. Wickham', 'George Wickham', 0, 0, ''),
             ('b', 'c0', 'Mr. Wickham', '', 0, 0, 'shared'),
             ('b', 'c0', 'George Wickham', 'Mr. Wickham', 0, 0, ''),
             ('b', 'c0', 'George Wickham', '', 0, 0, 'full')",
    )
    .unwrap();
    drop(conn);
    // The last passage with the name is before the row that tells of him.
    let brothers = ("Mr. Wickham", "George Wickham");
    save_relation(&db, 6, "sibling", brothers, "Lydia");
    let conn = db.conn.lock().unwrap();
    let unnamed = "UPDATE book_chunks SET text = 'He married Lydia.' WHERE id = 'c6'";
    conn.execute(unnamed, []).unwrap();
    drop(conn);
    let mut ask = pressed("Mr. Wickham (6)", 6, None);
    ask.whole_book = true;
    let brother = gather(&db, &ask).unwrap();
    assert_eq!(brother.title, "Mr. Wickham");
    assert!(!brother.texts.is_empty() && !brother.known.people.is_empty());
    assert!(!sent(&brother).contains("Mr. Denny is a friend"));
    assert!(!sent(&brother).contains("George"));

    // An id that means nobody is still not shown, nor searched for.
    ask.entity = "Mr. Wickham (3)".to_string();
    let nobody = gather(&db, &ask).unwrap();
    assert_eq!(nobody.title, "Mr. Wickham");
    assert!(!nobody.texts.is_empty() && !sent(&nobody).contains("is a friend"));
}

#[test]
fn a_passage_cut_before_its_answers_brings_nobody_elses_facts() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Mr. Wickham"), "Mr. Denny");
    save_relation(&db, 3, "sibling", ("Mr. Wickham", "Lydia"), "danced");
    let conn = db.conn.lock().unwrap();
    // The second passage goes on to c5, and only there are its answers known.
    // Its row counts from c3.
    conn.execute_batch(
        "UPDATE book_relation_passages SET last_chunk_index = 5 WHERE passage_key = 'c3';
         UPDATE book_chunks SET text = 'Henry Wickham, Mr. Wickham, danced with Lydia.'
             WHERE id = 'c3';
         INSERT INTO book_passage_names VALUES
             ('b', 'c0', 'Mr. Wickham', 'George Wickham', 0, 0, ''),
             ('b', 'c0', 'George Wickham', 'Mr. Wickham', 0, 0, ''),
             ('b', 'c0', 'Mr. Wickham', '', 0, 0, 'shared'),
             ('b', 'c0', 'George Wickham', '', 0, 0, 'full'),
             ('b', 'c3', 'Mr. Wickham', 'Henry Wickham', 0, 0, ''),
             ('b', 'c3', 'Henry Wickham', 'Mr. Wickham', 0, 0, ''),
             ('b', 'c3', 'Mr. Wickham', '', 0, 0, 'shared'),
             ('b', 'c3', 'Henry Wickham', '', 0, 0, 'full')",
    )
    .unwrap();
    drop(conn);
    for entity in ["Mr. Wickham (3)", "Henry Wickham"] {
        let mut ask = pressed(entity, 6, None);
        ask.whole_book = true;
        let henry = gather(&db, &ask).unwrap();
        assert_eq!(henry.names, ["Henry Wickham"]);
        // Back at c3 the two still look like one.
        let at_once = |one: &view::Person| one.said_in.len() == 2;
        assert!(henry.known.people.iter().any(at_once));
        assert!(!sent(&henry).contains("Mr. Denny is a friend"));
    }
}

#[test]
fn somebody_new_is_not_told_of_as_whoever_had_a_name_like_theirs() {
    let (_dir, db) = library();
    save_relation(&db, 0, "friend", ("Mr. Denny", "Wickham"), "Mr. Denny");
    // His row stands at the end of its passage, after the last text with his name.
    save_relation(&db, 6, "enemy", ("Henry Wickham", "Lydia"), "Lydia");
    let conn = db.conn.lock().unwrap();
    let named = "UPDATE book_chunks SET text = 'Henry Wickham wrote.' WHERE id = 'c5'";
    conn.execute(named, []).unwrap();
    drop(conn);
    let mut ask = pressed("Henry Wickham", 6, None);
    ask.whole_book = true;
    let henry = gather(&db, &ask).unwrap();
    assert_eq!(henry.title, "Henry Wickham");
    assert!(!sent(&henry).contains("Mr. Denny is a friend"));
}

fn chinese(db: &Db) -> Gathered {
    let conn = db.conn.lock().unwrap();
    let set = "INSERT OR REPLACE INTO settings (key, value) VALUES ('language', 'zh-CN')";
    conn.execute(set, []).unwrap();
    drop(conn);
    card(db, "Mr. Wickham", 1, "it rained")
}

/// `write` with these answers, and how many were asked for.
async fn written(
    db: &Db,
    card: &Gathered,
    answers: &[Result<&str, &str>],
) -> (AppResult<PersonIntro>, usize) {
    let asked = std::cell::Cell::new(0);
    let intro = write(db, "b", card, |_| {
        let answer = answers[asked.replace(asked.get() + 1)];
        let answer = answer.map(|text| (text.to_string(), "m".to_string()));
        async move { answer.map_err(|reason| AppError::Ai(reason.to_string())) }
    })
    .await;
    (intro, asked.get())
}

const ENGLISH: &str = "person\nMr. Wickham is an officer who has just come to Meryton.";
const CHINESE: &str = "Mr. Wickham 是刚到 Meryton 的军官。";

#[test]
fn the_wanted_language_is_the_last_thing_said() {
    let (_dir, db) = library();
    let english = card(&db, "Mr. Wickham", 1, "it rained");
    assert!(sent(&english).ends_with("Write the introduction in English."));
    let request = request_for(&chinese(&db));
    let ending = "Write the introduction in Chinese (Simplified), 简体中文.";
    assert!(request[1].content.ends_with(ending));
    assert!(request[0].content.contains("only in Chinese (Simplified)"));
}

#[tokio::test]
async fn an_introduction_in_the_wrong_language_is_translated_and_kept_so() {
    let (_dir, db) = library();
    let card = chinese(&db);
    let (intro, asked) = written(&db, &card, &[Ok(ENGLISH), Ok(CHINESE)]).await;
    let intro = intro.unwrap();
    assert_eq!((&*intro.kind, &*intro.text, asked), ("person", CHINESE, 2));
    assert_eq!(on_file(&db, "b", &card).unwrap(), Some(intro));
}

#[tokio::test]
async fn an_introduction_in_the_right_language_is_asked_for_once() {
    let (_dir, db) = library();
    let english = card(&db, "Mr. Wickham", 1, "it rained");
    let (intro, asked) = written(&db, &english, &[Ok(ENGLISH)]).await;
    assert!(ENGLISH.ends_with(&intro.unwrap().text) && asked == 1);
    assert!(kept(&db, &english));
    let card = chinese(&db);
    assert!(!kept(&db, &card));
    let answer = format!("person\n{CHINESE}");
    let (intro, asked) = written(&db, &card, &[Ok(&answer)]).await;
    assert_eq!((&*intro.unwrap().text, asked), (CHINESE, 1));
    assert!(kept(&db, &card));
}

#[tokio::test]
async fn an_introduction_left_in_the_wrong_language_is_shown_and_not_kept() {
    let (_dir, db) = library();
    let card = chinese(&db);
    let still = "Mr. Wickham is an officer.";
    for second in [Ok(still), Ok(""), Err("AI_RATE_LIMITED")] {
        let (intro, asked) = written(&db, &card, &[Ok(ENGLISH), second]).await;
        assert!(ENGLISH.ends_with(&intro.unwrap().text) && asked == 2);
        assert!(!kept(&db, &card));
    }
    // Too short to be judged worth a second request, but no final answer.
    let short = written(&db, &card, &[Ok("unknown\nNot mentioned yet.")]).await;
    assert_eq!(
        (&*short.0.unwrap().text, short.1),
        ("Not mentioned yet.", 1)
    );
    assert!(!kept(&db, &card));
    let stopped = [Ok(ENGLISH), Err("AI_REQUEST_CANCELLED")];
    assert!(written(&db, &card, &stopped).await.0.is_err());
    assert!(!kept(&db, &card));
}

#[tokio::test]
async fn nothing_more_is_sent_for_a_book_gone_meanwhile() {
    let (_dir, db) = library();
    let card = chinese(&db);
    let ask = |_| async { Ok((ENGLISH.to_string(), "m".to_string())) };
    let gone = write(&db, "gone", &card, ask).await.unwrap_err();
    assert!(gone.to_string().contains("BOOK_NOT_FOUND"));
}
