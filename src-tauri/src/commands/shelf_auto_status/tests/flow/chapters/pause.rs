//! 「暂停」 and 「继续」, for some chapters and for the whole book.

use super::*;

impl Shelf {
    /// Runs the book as `work` does, and pauses it at its `at`th request;
    /// how many it sent in all.
    async fn run_paused_at(&self, at: usize) -> usize {
        self.fake.calls.store(0, Ordering::SeqCst);
        let (pause, paused) = watch::channel(false);
        let run = crate::ai::pause::scope(paused, run_until_finished(self.app.handle(), BOOK));
        let press = async {
            while self.fake.calls.load(Ordering::SeqCst) < at {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            assert!(rest(&self.db, BOOK).unwrap());
            pause.send_replace(true);
        };
        tokio::join!(run, press);
        self.fake.calls.load(Ordering::SeqCst)
    }

    fn go_on(&self) -> (Vec<String>, Vec<String>) {
        take_up(&self.db, &[BOOK.to_string()], true).unwrap()
    }

    fn entry(&self) -> Entry {
        read_ledger(&self.db.reader()).remove(BOOK).unwrap_or_default()
    }

    /// Neither a launch, a timer nor a retry of what stopped takes the book up.
    async fn rests(&self) {
        assert!(!rest(&self.db, BOOK).unwrap(), "paused already");
        assert_eq!(take_up(&self.db, &[BOOK.to_string()], false).unwrap(), (vec![], vec![]));
        assert!(chapters::unfinished(&self.db).unwrap().is_empty());
        assert!(next_try(&self.db, BOOK, crate::time::now_ms()).is_none());
        assert_eq!(self.run().await, 0);
    }
}

#[tokio::test]
async fn chapters_paused_at_any_request_go_on_and_nothing_is_paid_for_twice() {
    let _turn = context::lock_context_run_for_test().await;
    let through = shelf().await;
    through.ask(&[0, 1]);
    let all = through.run().await;
    for at in 1..all {
        let shelf = shelf().await;
        shelf.ask(&[0, 1]);
        let first = shelf.run_paused_at(at).await;
        assert!(first < all || at + 1 >= all, "{at}: {first} of {all}");
        let order = shelf.noted().order;
        assert!(order.paused, "{at}");
        assert!(order.retry.is_empty() && order.partial.is_empty() && order.failed.is_empty());
        shelf.rests().await;
        assert_eq!(shelf.go_on(), (vec![], vec![BOOK.to_string()]));
        assert_eq!(first + shelf.run().await, all, "paused at {at}");
        assert_eq!(shelf.ready(), [0, 1]);
        assert!(!shelf.noted().unfinished());
    }
}

#[tokio::test]
async fn a_whole_book_paused_at_any_job_goes_on_and_nothing_is_paid_for_twice() {
    let _turn = context::lock_context_run_for_test().await;
    let with_ties = async || {
        let shelf = shelf().await;
        crate::commands::auto_analysis::set_enabled_inner(&shelf.db, RELATIONS_JOB, true).unwrap();
        shelf.fake.mode.store(EMPTY_OR_NONE, Ordering::SeqCst);
        shelf.whole_book();
        shelf
    };
    let through = with_ties().await;
    let all = through.run().await;
    // The vectors are paid for as well, so the count needs them to be kept.
    let vectors: i64 = through
        .db
        .reader()
        .query_row("SELECT count(*) FROM book_chunk_embeddings", [], |row| row.get(0))
        .unwrap();
    assert!(vectors > 0);
    let whole = through.entry();
    assert!(whole.has_done(RELATIONS_JOB) && whole.partial.is_empty());
    for at in (1..all).step_by(2) {
        let shelf = with_ties().await;
        let first = shelf.run_paused_at(at).await;
        let entry = shelf.entry();
        assert!(entry.paused && statuses(&shelf.db)[0].paused, "{at}");
        assert!(entry.retry.is_empty() && entry.partial.is_empty() && entry.failed.is_empty());
        shelf.rests().await;
        assert_eq!(shelf.go_on(), (vec![BOOK.to_string()], vec![]));
        assert_eq!(first + shelf.run().await, all, "paused at {at}");
        let entry = shelf.entry();
        for job in &whole.done {
            assert!(entry.has_done(job), "{job}, paused at {at}");
        }
    }
}

#[tokio::test]
async fn a_new_order_after_a_pause_does_only_what_it_says() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    shelf.ask(&[0, 1]);
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert!(shelf.ask(&[3]));
    assert_eq!(shelf.asked(), [3], "what was left of the paused order is dropped");

    // Some chapters while the whole book rests, and those alone go on.
    shelf.whole_book();
    assert!(!shelf.ask(&[2]));
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert!(shelf.ask(&[2]));
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert_eq!(shelf.go_on(), (vec![], vec![BOOK.to_string()]));
    shelf.run().await;
    assert_eq!(shelf.ready(), [2]);
    let entry = shelf.entry();
    assert!(entry.paused && entry.done.is_empty());
    // An order that ended without some of its parts is no order left.
    shelf.change(|chapters| {
        chapters.order.partial.insert(CHAPTERS.to_string(), "x".to_string());
    });
    // With no order left, it is the whole book's turn.
    assert_eq!(shelf.go_on(), (vec![BOOK.to_string()], vec![]));
    assert!(!shelf.entry().paused);
    shelf.whole_book();
    shelf.run().await;
    assert!(!rest(&shelf.db, BOOK).unwrap(), "nothing left to pause");
}

#[tokio::test]
async fn a_pause_between_the_two_questions_about_a_title_loses_neither() {
    let fake = Arc::new(Fake::default());
    fake.mode.store(TITLE, Ordering::SeqCst);
    let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
    let title = "UPDATE books SET title = '活着【必读】', original_title = '活着【必读】'";
    db.conn.lock().unwrap().execute_batch(title).unwrap();
    let (pause, paused) = watch::channel(true);
    let clean = || {
        let clean = crate::commands::book_title::clean_title(app.handle(), BOOK);
        crate::ai::pause::scope(paused.clone(), clean)
    };
    assert!(clean().await.is_err(), "not begun");
    assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    pause.send_replace(false);
    let press = async {
        while fake.calls.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }
        pause.send_replace(true);
    };
    let (cleaned, ()) = tokio::join!(clean(), press);
    cleaned.unwrap();
    assert_eq!(fake.calls.load(Ordering::SeqCst), 2);
    let title: String =
        db.reader().query_row("SELECT title FROM books", [], |row| row.get(0)).unwrap();
    assert_eq!(title, "活着");
}

/// Through the queue: the one test here that uses the app's one runner.
#[tokio::test]
async fn a_book_in_the_queue_or_at_work_is_paused_and_a_launch_leaves_it() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    let app = shelf.app.handle();
    let calls = || shelf.fake.calls.load(Ordering::SeqCst);
    let nap = || tokio::time::sleep(std::time::Duration::from_millis(5));
    let idle = async || {
        while with_runner(|runner| runner.active) {
            nap().await;
        }
    };
    shelf.whole_book();
    push(app, BOOK.to_string());
    while calls() == 0 {
        nap().await;
    }
    assert!(pause_book(app, &shelf.db, BOOK).unwrap());
    idle().await;
    let sent = calls();
    assert!(!shelf.entry().has_done(SUMMARY_JOB));
    resume(app.clone());
    idle().await;
    assert_eq!(calls(), sent);

    // Taken up again while the paused run is still ending: it runs after it.
    shelf.go_on();
    push(app, BOOK.to_string());
    while calls() == sent {
        nap().await;
    }
    assert!(pause_book(app, &shelf.db, BOOK).unwrap());
    shelf.go_on();
    push(app, BOOK.to_string());
    idle().await;
    assert!(shelf.entry().has_done(aliases::JOB_ID));

    // Some chapters of a book the ledger follows with nothing left to do.
    shelf.sql("DELETE FROM ai_result_cache; UPDATE book_chunks SET context_line = NULL");
    let done = ALL_JOBS.iter().map(|job| job.to_string()).collect();
    let skipped = vec![context::JOB_ID.to_string()];
    follow(&shelf.db, BOOK, Entry { done, skipped, ..Entry::default() });
    shelf.sql("DELETE FROM pregloss_cache; DELETE FROM sentence_gloss_cache");
    assert!(shelf.ask(&[0]));
    shelf.fake.calls.store(0, Ordering::SeqCst);
    push(app, BOOK.to_string());
    let lines = "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NOT NULL";
    while shelf.count(lines) == 0 {
        nap().await;
    }
    assert!(pause_book(app, &shelf.db, BOOK).unwrap());
    let sent = calls();
    idle().await;
    assert!(calls() <= sent + 1, "no more than the one on its way");
    assert!(shelf.noted().order.paused && !shelf.entry().paused);
}

#[tokio::test]
async fn nothing_but_the_reader_ends_a_pause() {
    use crate::commands::auto_analysis::set_enabled_inner;
    let shelf = shelf().await;
    shelf.whole_book();
    assert!(rest(&shelf.db, BOOK).unwrap());
    shelf.ask(&[1]);
    assert!(rest(&shelf.db, BOOK).unwrap());
    let before = (shelf.entry(), shelf.noted());
    for on in [false, true] {
        set_enabled_inner(&shelf.db, weave::JOB_ID, on).unwrap();
        set_enabled_inner(&shelf.db, context::JOB_ID, on).unwrap();
    }
    for (from, to) in [("ai_background_profile_id", "off"), ("off", "ai_background_profile_id")] {
        shelf.sql(&format!("UPDATE settings SET key = '{to}' WHERE key = '{from}'"));
        load_statuses(&shelf.db, None, &RunnerView::default()).unwrap();
    }
    shelf.sql("DELETE FROM book_index_state");
    while index::ensure_index(&shelf.db, BOOK).unwrap() != index::IndexStatus::Ready {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    on_index_ready(shelf.app.handle(), &shelf.db, BOOK);
    queue_weave_upgrade(shelf.app.handle(), BOOK);
    take_up(&shelf.db, &[BOOK.to_string()], false).unwrap();
    assert_eq!((shelf.entry(), shelf.noted()), before);
    assert_eq!(shelf.run().await, 0);
}

#[test]
fn a_ledger_without_a_pause_is_written_as_before() {
    let written = serde_json::to_string(&Entry::default()).unwrap();
    assert!(!written.contains("paused"));
    let entry: Entry = serde_json::from_str(r#"{"whole_book":true,"paused":true}"#).unwrap();
    assert!(entry.paused && !entry.is_due(SUMMARY_JOB, 0));
}
