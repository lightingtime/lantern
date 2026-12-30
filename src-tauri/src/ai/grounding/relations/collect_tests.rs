use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use super::*;
use crate::ai::grounding::relations::store::{relations, Relation};
use crate::commands::shelf_auto_status::Remedy;

const SISTERS: &str = r#"{"type":"sibling","a":"Jane","b":"Elizabeth","word":"sister","by":"narrator","quote":"Jane was the sister of Elizabeth."}"#;

/// A book of six sections, a passage each; every one says Jane has a sister,
/// and section 1 names Mr. Darcy too. The reader is in section 2.
fn library() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::init(dir.path()).unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO books (id, title, author, file_path, status, progress, current_cfi, created_at, updated_at)
                 VALUES ('b', 'T', 'A', 'books/b.epub', 'reading', 0, 'epubcfi(/6/6!/4/2:0)', 1, 1);
             INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature,
                     enabled, priority, created_at, updated_at)
                 VALUES ('bg', 'bg', 'custom', 'api_key', 'http://127.0.0.1:9', 'model-a', 0.2, 1, 0, 0, 0);
             INSERT INTO settings (key, value) VALUES ('ai_background_profile_id', 'bg');",
        )
        .unwrap();
    index(&db, "first");
    (dir, db)
}

/// Index the book, or index it again: the same text under new chunk ids.
fn index(db: &Db, cut: &str) {
    let conn = db.conn.lock().unwrap();
    conn.execute("DELETE FROM book_index_state", []).unwrap();
    conn.execute("DELETE FROM book_chunks", []).unwrap();
    conn.execute(
        "INSERT INTO book_index_state (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
         VALUES ('b', 'sha', 1, 6, 'ready', 1)",
        [],
    )
    .unwrap();
    for section in 0..6_i64 {
        let darcy = if section == 1 {
            " Mr. Darcy called."
        } else {
            ""
        };
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
             VALUES (?1 || ?2, 'b', ?2, ?2, 'Part ' || ?2 || '. Jane was the sister of Elizabeth.' || ?3, '', 1000, 1)",
            params![cut, section, darcy],
        )
        .unwrap();
    }
}

fn collected(db: &Db) -> Vec<Relation> {
    relations(&db.reader(), "b", ReadUpTo::WholeBook).unwrap()
}

/// Which sections were asked about, in order.
#[derive(Default)]
struct Asked(Mutex<Vec<usize>>);

impl Asked {
    fn note(&self, messages: &[ChatMessage]) -> usize {
        let section = messages[1].content["Part ".len()..][..1].parse().unwrap();
        self.0.lock().unwrap().push(section);
        section
    }

    fn take(&self) -> Vec<usize> {
        std::mem::take(&mut self.0.lock().unwrap())
    }
}

/// Run with an answer for each section, one request at a time.
async fn run(
    db: &Db,
    run: Run<'_>,
    asked: &Asked,
    answer: impl Fn(usize) -> AppResult<String>,
) -> Outcome {
    collect_with(
        db,
        "b",
        run,
        1,
        || {},
        |messages| {
            let answer = answer(asked.note(&messages));
            async { answer }
        },
    )
    .await
    .unwrap()
}

/// A request no service answered, for this reason.
fn refuse(kind: &str) -> AppResult<String> {
    let failure = serde_json::json!({"kind": kind, "services": []});
    Err(AppError::Ai(format!("AI_ROUTE_FAILED {failure}")))
}

#[test]
fn passages_are_whole_chunks_of_one_section_up_to_the_limit() {
    let (_dir, db) = library();
    let conn = db.conn.lock().unwrap();
    // Four chunks of 1,000 tokens in the first section, two in the second.
    conn.execute("UPDATE book_chunks SET section_index = chunk_index / 4", [])
        .unwrap();
    let cuts = cut_book(&conn, "b").unwrap();
    let shape: Vec<_> = cuts
        .iter()
        .map(|cut| (cut.section_index, cut.first_chunk_index, cut.chunks.len()))
        .collect();
    assert_eq!(shape, [(0, 0, 3), (0, 3, 1), (1, 4, 2)]);
    conn.execute("UPDATE book_index_state SET status = 'building'", [])
        .unwrap();
    assert!(cut_book(&conn, "b").is_err());
}

#[tokio::test]
async fn following_the_reader_starts_with_the_person_and_stops_ahead_of_them() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let darcy = ["Darcy".to_string()];
    let names = Run::Follow { names: &darcy };
    let outcome = run(&db, names, &asked, |_| Ok(SISTERS.into())).await;
    assert!(outcome.wrote && outcome.failure.is_none());
    // Darcy's passage, the rest read so far from the nearest back, then ahead.
    assert_eq!(asked.take(), [1, 2, 0, 3, 4, 5]);
    assert_eq!(collected(&db).len(), 6);

    // Nothing is asked about twice.
    run(&db, names, &asked, |_| unreachable!("must not be asked")).await;
    run(&db, Run::WholeBook, &asked, |_| {
        unreachable!("must not be asked")
    })
    .await;
    assert_eq!(asked.take(), [0; 0]);
}

#[tokio::test]
async fn a_reader_at_the_start_leaves_later_chapters_unasked() {
    let (_dir, db) = library();
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE books SET current_cfi = 'epubcfi(/6/2!/4/2:0)'", [])
        .unwrap();
    let asked = Asked::default();
    run(&db, Run::Follow { names: &[] }, &asked, |_| {
        Ok("NONE".into())
    })
    .await;
    assert_eq!(asked.take(), [0, 1, 2, 3]);
    run(&db, Run::WholeBook, &asked, |_| Ok("NONE".into())).await;
    assert_eq!(asked.take(), [4, 5]);
}

#[tokio::test]
async fn an_unusable_answer_is_left_alone_until_the_whole_book_is_asked_for() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let follow = Run::Follow { names: &[] };
    let answer = |section| match section {
        1 => Ok("I cannot help with that.".to_string()),
        2 => refuse("policy"),
        3 => Err(AppError::Ai(
            r#"AI_ROUTE_FAILED {"kind":"protocol","cut_off":true,"services":[]}"#.into(),
        )),
        _ => Ok(SISTERS.to_string()),
    };
    let outcome = run(&db, follow, &asked, answer).await;
    assert!(outcome.failure.is_some() && outcome.wrote);
    assert_eq!(asked.take().len(), 6);
    assert_eq!(collected(&db).len(), 3);

    run(&db, follow, &asked, answer).await;
    assert_eq!(asked.take(), [0; 0]);
    // The clock may have been set back since: by its time, those answers are
    // made while this run goes on.
    let later = crate::time::now_ms() + 50;
    let set_back = "UPDATE ai_result_cache SET created_at = ?1";
    db.conn.lock().unwrap().execute(set_back, [later]).unwrap();
    let slowly = |_| {
        std::thread::sleep(Duration::from_millis(100));
        Ok(SISTERS.to_string())
    };
    let outcome = run(&db, Run::WholeBook, &asked, slowly).await;
    assert!(outcome.failure.is_none());
    assert_eq!(asked.take(), [1, 2, 3]);
    assert_eq!(collected(&db).len(), 6);
}

#[tokio::test]
async fn offline_the_run_stops_and_the_next_one_takes_up_the_rest() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let outcome = run(&db, Run::WholeBook, &asked, |section| match section {
        0 => Ok(SISTERS.into()),
        _ => refuse("network"),
    })
    .await;
    assert!(outcome.failure.is_some() && outcome.wrote);
    assert!(outcome.failure.unwrap().to_string().contains("network"));
    assert_eq!(asked.take(), [0, 1, 2]);
    assert!(unread_before(&db.reader(), "b", ReadUpTo::WholeBook).unwrap());

    run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    assert_eq!(asked.take(), [1, 2, 3, 4, 5]);
    assert_eq!(unasked(&db.reader(), "b").unwrap(), (0, 0));
}

#[tokio::test]
async fn stopped_in_the_middle_it_keeps_what_was_done() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let stuck = collect_with(
        &db,
        "b",
        Run::WholeBook,
        1,
        || {},
        |messages| {
            let section = asked.note(&messages);
            async move {
                if section == 2 {
                    std::future::pending::<()>().await;
                }
                Ok(SISTERS.to_string())
            }
        },
    );
    let stopped = tokio::time::timeout(std::time::Duration::from_millis(500), stuck).await;
    assert!(stopped.is_err());
    assert_eq!(asked.take(), [0, 1, 2]);
    assert_eq!(collected(&db).len(), 2);

    // As after a restart: only the rest is asked about.
    run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    assert_eq!(asked.take(), [2, 3, 4, 5]);
    assert_eq!(collected(&db).len(), 6);
}

#[tokio::test]
async fn the_same_passage_asked_for_twice_at_once_is_one_request() {
    for (answer, rows) in [(SISTERS, 6), ("I cannot help with that.", 0)] {
        let (_dir, db) = library();
        let (calls, saved) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let one = || {
            collect_with(
                &db,
                "b",
                Run::WholeBook,
                4,
                || {
                    saved.fetch_add(1, Ordering::Relaxed);
                },
                |_| async {
                    calls.fetch_add(1, Ordering::Relaxed);
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    Ok(answer.to_string())
                },
            )
        };
        let (first, second) = tokio::join!(one(), one());
        assert_eq!(first.unwrap().failure.is_some(), rows == 0);
        assert_eq!(second.unwrap().failure.is_some(), rows == 0);
        assert_eq!(calls.into_inner(), 6);
        assert!(saved.into_inner() >= rows);
        assert_eq!(collected(&db).len(), rows);
    }
}

#[tokio::test]
async fn a_passage_another_run_failed_on_meanwhile_is_not_asked_about_again() {
    let (_dir, db) = library();
    let (slow, quick) = (Asked::default(), Asked::default());
    // The first run is held up at its first passage; the second goes past it.
    let go = tokio::sync::Notify::new();
    let first = collect_with(
        &db,
        "b",
        Run::WholeBook,
        1,
        || {},
        |messages| {
            let section = slow.note(&messages);
            let go = &go;
            async move {
                if section == 0 {
                    go.notified().await;
                }
                Ok("NONE".to_string())
            }
        },
    );
    let second = async {
        // Follows from the end back, so that it meets the first run last.
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE books SET current_cfi = 'epubcfi(/6/12!/4/2:0)'", [])
            .unwrap();
        let follow = Run::Follow { names: &[] };
        let wake = |section| {
            if section == 1 {
                go.notify_one();
            }
            Ok("I cannot help with that.".to_string())
        };
        run(&db, follow, &quick, wake).await
    };
    let (first, second) = tokio::join!(first, second);
    assert!(first.unwrap().failure.is_some() && second.failure.is_some());
    assert_eq!(slow.take(), [0]);
    assert_eq!(quick.take(), [5, 4, 3, 2, 1]);

    // A run that starts after that is a new try.
    a_moment_later(&db);
    run(&db, Run::WholeBook, &slow, |_| Ok("NONE".into())).await;
    assert_eq!(slow.take(), [1, 2, 3, 4, 5]);
}

/// Wherever in a run another one's unusable answer lands, it is not bought
/// again; whether the passage had failed on an earlier day makes no difference.
#[tokio::test]
async fn an_unusable_answer_during_a_run_is_that_runs_answer_too() {
    const UNUSABLE: &str = "I cannot help with that.";
    for failed_before in [false, true] {
        for lands in ["after the list", "while waiting"] {
            let (_dir, db) = library();
            let other = Asked::default();
            if failed_before {
                run(&db, Run::WholeBook, &other, |_| Ok(UNUSABLE.into())).await;
                other.take();
                a_moment_later(&db);
            }
            let fail = || run(&db, Run::WholeBook, &other, |_| Ok(UNUSABLE.into()));

            let cuts = still_to_ask(&db.reader(), "b", Run::WholeBook).unwrap();
            assert_eq!(cuts.len(), 6);
            if lands == "after the list" {
                fail().await;
            }
            let (asked, calls) = (Asked::default(), CallFailures::default());
            let ask = |messages: Vec<ChatMessage>| {
                asked.note(&messages);
                async { Ok("NONE".to_string()) }
            };
            let one = |cut| ask_one(&db, "b", Run::WholeBook, cut, "m", &calls, &ask);
            if lands == "while waiting" {
                let held = turn(&db, "b", &cuts[0].key);
                let guard = held.lock().await;
                let waits = one(&cuts[0]);
                let fails = async {
                    tokio::task::yield_now().await; // the other one is in line now
                    let key = paid::Key {
                        kind: paid::Kind::Relations,
                        input_sha256: cuts[0].key.clone(),
                        model: "m".to_string(),
                    };
                    paid::store(&db.conn.lock().unwrap(), "b", &key, UNUSABLE).unwrap();
                    drop(guard);
                };
                assert!(!tokio::join!(waits, fails).0.unwrap().wrote);
            } else {
                for cut in &cuts {
                    assert!(!one(cut).await.unwrap().wrote, "{lands}");
                }
                assert_eq!(other.take().len(), 6);
            }
            assert_eq!(
                asked.take(),
                [0; 0],
                "{lands}, failed before: {failed_before}"
            );
        }
    }
}

/// What is on file was answered a while ago.
fn a_moment_later(db: &Db) {
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "UPDATE ai_result_cache SET created_at = created_at - 1000",
        [],
    )
    .unwrap();
}

#[tokio::test]
async fn an_index_made_anew_or_another_model_is_no_reason_to_ask_again() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let follow = Run::Follow { names: &[] };
    let answer = |section| match section {
        1 => Ok("I cannot help with that.".to_string()),
        2 => refuse("policy"),
        _ => Ok(SISTERS.to_string()),
    };
    run(&db, follow, &asked, answer).await;
    assert_eq!(asked.take().len(), 6);
    a_moment_later(&db);
    index(&db, "second");
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE ai_profiles SET model = 'model-b'", [])
        .unwrap();
    assert!(run(&db, follow, &asked, answer).await.failure.is_some());
    assert_eq!(asked.take(), [0; 0]);
    assert_eq!(collected(&db).len(), 4);
    // The two that came to nothing are tried again when somebody asks.
    run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    assert_eq!(asked.take(), [1, 2]);
}

#[tokio::test]
async fn an_unusable_answer_for_an_index_rebuilt_meanwhile_is_not_bought_again() {
    let (_dir, db) = library();
    let (calls, sent) = (AtomicUsize::new(0), tokio::sync::Notify::new());
    let go = tokio::sync::Notify::new();
    let collect = || {
        collect_with(
            &db,
            "b",
            Run::WholeBook,
            6,
            || {},
            |_| async {
                // All six of the first run are on their way before any comes back.
                if calls.fetch_add(1, Ordering::Relaxed) == 5 {
                    sent.notify_one();
                }
                if calls.load(Ordering::Relaxed) <= 6 {
                    go.notified().await;
                }
                Ok("I cannot help with that.".to_string())
            },
        )
    };
    let first = collect();
    let second = async {
        sent.notified().await;
        index(&db, "second");
        let answers = async {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            for _ in 0..6 {
                go.notify_one();
                tokio::task::yield_now().await;
            }
            go.notify_waiters();
        };
        tokio::join!(collect(), answers).0
    };
    let (first, second) = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        tokio::join!(first, second)
    })
    .await
    .unwrap();
    assert!(first.unwrap().failure.is_some());
    assert!(second.unwrap().failure.is_some());
    assert_eq!(calls.into_inner(), 6);
}

#[tokio::test]
async fn a_refused_key_stops_the_run_and_marks_nothing_failed() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let outcome = run(&db, Run::WholeBook, &asked, |_| {
        refuse("credential_invalid")
    })
    .await;
    assert!(!outcome.wrote && outcome.failure.is_some());
    assert_eq!(asked.take(), [0]);
    let follow = Run::Follow { names: &[] };
    run(&db, follow, &asked, |_| Ok(SISTERS.into())).await;
    assert_eq!(asked.take().len(), 6);
}

#[tokio::test]
async fn an_answer_for_a_book_deleted_meanwhile_leaves_nothing() {
    let (_dir, db) = library();
    let asked = Asked::default();
    run(&db, Run::WholeBook, &asked, |_| {
        let conn = db.conn.lock().unwrap();
        for table in ["book_index_state", "book_chunks", "books"] {
            conn.execute(&format!("DELETE FROM {table}"), []).unwrap();
        }
        Ok(SISTERS.into())
    })
    .await;
    assert_eq!(asked.take(), [0]);
    assert!(collected(&db).is_empty());
    assert_eq!(
        paid::count(&db.reader(), "b", paid::Kind::Relations).unwrap(),
        0
    );
}

#[tokio::test]
async fn a_rebuilt_index_uses_what_was_paid_for() {
    let (_dir, db) = library();
    let asked = Asked::default();
    run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    asked.take();
    index(&db, "second");
    assert!(collected(&db).is_empty());
    run(&db, Run::WholeBook, &asked, |_| {
        unreachable!("must not be asked")
    })
    .await;
    assert_eq!(asked.take(), [0; 0]);
    let rows = collected(&db);
    assert_eq!(rows.len(), 6);
    assert!(rows.iter().all(|row| row.chunk_id.starts_with("second")));
}

#[tokio::test]
async fn an_answer_that_comes_after_a_rebuild_is_not_saved_under_the_old_text() {
    let (_dir, db) = library();
    let asked = Asked::default();
    let outcome = run(&db, Run::WholeBook, &asked, |section| {
        if section == 0 {
            index(&db, "second");
        }
        Ok(SISTERS.into())
    })
    .await;
    // The old cut is given up; what was paid for is there for the next run.
    assert!(outcome.failure.is_some() && !outcome.wrote);
    assert_eq!(asked.take(), [0]);
    assert!(collected(&db).is_empty());
    run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    assert_eq!(asked.take(), [1, 2, 3, 4, 5]);
    assert_eq!(collected(&db).len(), 6);
}

#[tokio::test]
async fn a_few_words_are_not_sent() {
    let (_dir, db) = library();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE book_chunks SET token_estimate = 12 WHERE chunk_index = 0",
            [],
        )
        .unwrap();
    let asked = Asked::default();
    let outcome = run(&db, Run::WholeBook, &asked, |_| Ok(SISTERS.into())).await;
    assert!(outcome.failure.is_none());
    assert_eq!(asked.take(), [1, 2, 3, 4, 5]);
}

#[tokio::test]
async fn no_service_or_a_wrong_address_leaves_the_passage_unasked() {
    let (_dir, db) = library();
    let cuts = still_to_ask(&db.reader(), "b", Run::WholeBook).unwrap();
    for kind in ["network", "credential_invalid", "protocol"] {
        let calls = CallFailures::default();
        let ask = |_| async { refuse(kind) };
        let one = ask_one(&db, "b", Run::WholeBook, &cuts[0], "m", &calls, &ask).await;
        assert!(one.is_err());
        let conn = db.reader();
        assert_eq!(
            store::passage_state(&conn, "b", &cuts[0].key).unwrap(),
            None
        );
        let on_file = paid::asked(&conn, "b", paid::Kind::Relations, &cuts[0].key).unwrap();
        assert!(on_file.is_none(), "{kind}");
    }
}

#[tokio::test]
async fn a_run_no_longer_wanted_sends_nothing_that_was_still_waiting() {
    let (_dir, db) = library();
    // The service takes two at once; the other four wait for their turn.
    let (slots, sent) = (tokio::sync::Semaphore::new(2), AtomicUsize::new(0));
    let wanted = AtomicBool::new(true);
    let run = collect_with(
        &db,
        "b",
        Run::WholeBook,
        6,
        || {},
        |_| async {
            let _slot = slots.acquire().await.unwrap();
            if sent.fetch_add(1, Ordering::Relaxed) == 1 {
                wanted.store(false, Ordering::Relaxed);
            }
            tokio::time::sleep(STILL_WANTED_EVERY * 4).await;
            Ok(SISTERS.to_string())
        },
    );
    let outcome = while_wanted(run, || wanted.load(Ordering::Relaxed)).await;
    assert!(outcome.is_err());
    tokio::time::sleep(STILL_WANTED_EVERY).await;
    assert_eq!(sent.into_inner(), 2);
    assert!(unread_before(&db.reader(), "b", ReadUpTo::WholeBook).unwrap());
}

#[tokio::test]
async fn when_nothing_can_be_saved_nothing_more_is_asked() {
    let (_dir, db) = library();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER full BEFORE INSERT ON ai_result_cache
             BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
        )
        .unwrap();
    // The service takes two at once; the other four wait for their turn.
    let (slots, sent) = (tokio::sync::Semaphore::new(2), AtomicUsize::new(0));
    let outcome = collect_with(
        &db,
        "b",
        Run::WholeBook,
        6,
        || {},
        |_| async {
            let _slot = slots.acquire().await.unwrap();
            sent.fetch_add(1, Ordering::Relaxed);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(SISTERS.to_string())
        },
    )
    .await
    .unwrap();
    assert!(matches!(outcome.failure, Some(AppError::Db(_))));
    assert_eq!(sent.into_inner(), 2);
}

#[tokio::test]
async fn a_refused_passage_does_not_keep_later_chapters_from_being_followed() {
    for (kind, followed) in [
        ("policy", 5),
        // No answer: the chapters before it can still be followed.
        ("interrupted", 2),
        ("credential_invalid", 0),
    ] {
        let (_dir, db) = library();
        let notes = AtomicUsize::new(0);
        let ask = |messages: Vec<ChatMessage>| {
            let text = &messages[1].content;
            let answer = if text.starts_with("Notes:") {
                notes.fetch_add(1, Ordering::SeqCst);
                Ok("1. same".to_string())
            } else if text.starts_with("Part 3") {
                refuse(kind)
            } else {
                Ok(SISTERS.to_string())
            };
            async { answer }
        };
        let outcome = all_steps(&db, "b", Run::WholeBook, 1, || {}, &ask, &ask)
            .await
            .unwrap();
        assert_eq!(notes.load(Ordering::SeqCst), followed, "{kind}");
        assert!(outcome.wrote && outcome.failure.is_some());
    }
}

#[tokio::test]
async fn only_what_a_chapter_changes_is_asked_of_a_model_that_thinks() {
    let (_dir, db) = library();
    let sent = Mutex::new(Vec::new());
    let sent = &sent;
    let asks = |thinks: bool| {
        move |messages: Vec<ChatMessage>| {
            let about_changes = messages[1].content.starts_with("Notes:");
            sent.lock().unwrap().push((about_changes, thinks));
            async move { Ok(if about_changes { "1. same" } else { SISTERS }.to_string()) }
        }
    };
    all_steps(&db, "b", Run::WholeBook, 1, || {}, asks(false), asks(true))
        .await
        .unwrap();
    let sent = sent.lock().unwrap();
    assert!(sent.contains(&(true, true)) && sent.contains(&(false, false)));
    assert!(sent
        .iter()
        .all(|(about_changes, thinks)| about_changes == thinks));
}

#[tokio::test]
async fn a_refusal_does_not_hide_what_stops_the_run() {
    let cut_off = r#"AI_ROUTE_FAILED {"kind":"protocol","cut_off":true,"services":[]}"#;
    for unsaved in [false, true] {
        let (_dir, db) = library();
        let notes = AtomicUsize::new(0);
        let asked = AtomicUsize::new(0);
        let ask = |messages: Vec<ChatMessage>| {
            let nth = asked.fetch_add(1, Ordering::SeqCst);
            if messages[1].content.starts_with("Notes:") {
                notes.fetch_add(1, Ordering::SeqCst);
            }
            if unsaved && nth == 4 {
                let conn = db.conn.lock().unwrap();
                conn.execute_batch(
                    "CREATE TRIGGER full BEFORE INSERT ON ai_result_cache
                     BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
                )
                .unwrap();
            }
            async move {
                // Sent together, the one cut off comes back after the refused key.
                match nth {
                    0..=2 => Ok(SISTERS.to_string()),
                    3 if !unsaved => refuse("credential_invalid"),
                    _ => {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        Err(AppError::Ai(cut_off.to_string()))
                    }
                }
            }
        };
        let outcome = all_steps(&db, "b", Run::WholeBook, 2, || {}, &ask, &ask)
            .await
            .unwrap();
        assert!(outcome.stopped && outcome.failure.is_some());
        assert_eq!(notes.load(Ordering::SeqCst), 0, "unsaved: {unsaved}");
        if unsaved {
            assert!(matches!(outcome.failure, Some(AppError::Db(_))));
        } else {
            let error = outcome.failure.unwrap();
            let kind = router::route_failure_kind(&error);
            assert_eq!(kind, Some("credential_invalid"));
        }
    }
}

#[tokio::test]
async fn a_chapter_refused_does_not_change_why_a_passage_is_missing() {
    let (_dir, db) = library();
    let ask = |messages: Vec<ChatMessage>| {
        let text = &messages[1].content;
        let answer = if text.starts_with("Notes:") {
            refuse("policy")
        } else if text.starts_with("Part 3") {
            Ok("I cannot help with that.".to_string())
        } else {
            Ok(SISTERS.to_string())
        };
        async { answer }
    };
    let outcome = all_steps(&db, "b", Run::WholeBook, 1, || {}, &ask, &ask)
        .await
        .unwrap();
    // The passage's answer could not be read, so it is tried again.
    assert_eq!(remedy(outcome.failure.as_ref().unwrap()), Remedy::Again);
    assert!(!outcome.stopped && outcome.failure.is_some());
}

/// The index is made anew while the run is out: the rows are gone, and only
/// another try brings them back. A refusal in the same run, whether it came
/// before or after, must not end the job as "nothing more to be had".
#[tokio::test]
async fn an_index_made_anew_is_not_hidden_by_a_refusal() {
    let mut wrong = Vec::new();
    for step in ["passages", "names", "changes"] {
        for refusal in ["first", "last"] {
            let (_dir, db) = library();
            let nth = AtomicUsize::new(0);
            let ask = |messages: Vec<ChatMessage>| {
                let (now, answer) = match messages[1].content.split_once(':') {
                    Some(("Notes", _)) => ("changes", "1. same"),
                    Some(("Passage", _)) => ("names", "1. none\n2. none"),
                    _ => ("passages", SISTERS),
                };
                let nth = if now == step {
                    nth.fetch_add(1, Ordering::SeqCst)
                } else {
                    usize::MAX
                };
                let db = &db;
                async move {
                    match (nth, refusal) {
                        (0, "first") => refuse("policy"),
                        (1, "last") => {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                            refuse("policy")
                        }
                        (0 | 1, _) => {
                            tokio::time::sleep(Duration::from_millis(5)).await;
                            index(db, "second");
                            Ok(answer.to_string())
                        }
                        _ => Ok(answer.to_string()),
                    }
                }
            };
            let outcome = all_steps(&db, "b", Run::WholeBook, 2, || {}, &ask, &ask)
                .await
                .unwrap();
            assert!(collected(&db).len() < 6, "the rows are gone");
            let error = outcome.failure.unwrap().to_string();
            if !error.contains("AI_INDEX_NOT_READY") {
                wrong.push(format!("{step}, refusal {refusal}: {error}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// Two failures of a run come to the same whichever ends first, and one that
/// can still be made good is never given up for one that can't.
#[test]
fn of_two_failures_the_one_that_asks_for_more_decides() {
    let route = |kind: &str| refuse(kind).unwrap_err();
    let again = [
        "AI_INDEX_NOT_READY",
        "AI_EMPTY_RESPONSE",
        "AI_BATCH_STOPPED",
        "disk full",
    ];
    let both = |a: AppError, b: AppError| {
        let mut outcome = Outcome::broken(a);
        outcome.add(Outcome::broken(b));
        outcome.failure.unwrap().to_string()
    };
    for again in again {
        let make = || AppError::Other(again.to_string());
        for (other, decides) in [
            ("policy", again),
            ("network", "network"),
            ("still_busy", "still_busy"),
            ("credential_invalid", "credential_invalid"),
            ("quota", "quota"),
        ] {
            assert!(both(make(), route(other)).contains(decides));
            assert!(both(route(other), make()).contains(decides));
        }
    }
    for (less, more) in [("network", "still_busy"), ("still_busy", "quota")] {
        assert!(both(route(less), route(more)).contains(more));
        assert!(both(route(more), route(less)).contains(more));
    }
}

/// Every kind of step keeps what the ones before it did.
#[tokio::test]
async fn a_later_step_that_breaks_off_does_not_forget_what_was_written() {
    let (_dir, db) = library();
    let answered = AtomicUsize::new(0);
    let saved = || {
        // The last passage is in; the index goes before the chapters.
        if answered.fetch_add(1, Ordering::SeqCst) == 5 {
            let conn = db.conn.lock().unwrap();
            conn.execute("DELETE FROM book_index_state", []).unwrap();
            conn.execute("DELETE FROM book_chunks", []).unwrap();
        }
    };
    let ask = |_| async { Ok(SISTERS.to_string()) };
    let outcome = all_steps(&db, "b", Run::WholeBook, 1, saved, &ask, &ask)
        .await
        .unwrap();
    assert!(outcome.wrote);
    assert_eq!(
        outcome.failure.unwrap().to_string(),
        not_ready().to_string()
    );
}
