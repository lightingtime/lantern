//! 「整理这本书」 for some chapters: `shelf_auto_status::chapters`.

use super::*;
use crate::commands::shelf_auto_status::chapters::{self, Chapters, CHAPTERS, OVERVIEW};

mod pause;

const BOOK: &str = "flow-book";

struct Shelf {
    directory: TempDir,
    db: Db,
    app: TestApp,
    fake: Arc<Fake>,
}

/// `flow-book` with four chapters, indexed, and a model that answers. The
/// relationships are off: their requests are not the ones counted here.
async fn shelf() -> Shelf {
    let fake = Arc::new(Fake::default());
    fake.mode.store(ANSWER, Ordering::SeqCst);
    let (directory, db, app) = flow_book(Arc::clone(&fake)).await;
    write_book(directory.path(), 4);
    // Another test's book can hold the one indexing slot.
    while index::ensure_index(&db, BOOK).unwrap() != index::IndexStatus::Ready {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    crate::commands::auto_analysis::set_enabled_inner(&db, RELATIONS_JOB, false).unwrap();
    Shelf { directory, db, app, fake }
}

impl Shelf {
    fn ask(&self, sections: &[i64]) -> bool {
        chapters::ask(&self.db, BOOK, |_| Ok(sections.to_vec())).unwrap()
    }

    fn whole_book(&self) {
        queue_whole_book_inner(&self.db, &[BOOK.to_string()]).unwrap();
    }

    fn noted(&self) -> Chapters {
        chapters::read(&self.db.reader(), BOOK).unwrap().unwrap()
    }

    fn asked(&self) -> Vec<i64> {
        self.noted().asked.into_iter().collect()
    }

    fn ready(&self) -> Vec<i64> {
        self.noted().ready.into_iter().collect()
    }

    fn wait_is_over(&self) {
        self.change(|chapters| {
            chapters.order.retry.values_mut().for_each(|retry| retry.at = 0);
        });
    }

    fn wait_for_a_try(&self) {
        self.change(|chapters| {
            let retry = Retry { tries: 1, at: i64::MAX, error: String::new() };
            chapters.order.retry.insert(CHAPTERS.to_string(), retry);
        });
    }

    fn change(&self, change: impl FnOnce(&mut Chapters)) {
        chapters::update(&self.db, BOOK, change).unwrap();
    }

    /// Runs the book to its end; how many requests that took.
    async fn run(&self) -> usize {
        self.fake.calls.store(0, Ordering::SeqCst);
        run_until_finished(self.app.handle(), BOOK).await;
        self.fake.calls.load(Ordering::SeqCst)
    }

    fn sql(&self, sql: &str) {
        self.db.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn count(&self, sql: &str) -> i64 {
        self.db.reader().query_row(sql, [], |row| row.get(0)).unwrap()
    }
}

#[tokio::test]
async fn an_order_takes_what_is_not_ready_and_one_not_at_its_end_is_added_to() {
    let shelf = shelf().await;
    assert!(shelf.ask(&[0, 1]) && shelf.ask(&[1, 2, 9]));
    assert_eq!(shelf.asked(), [0, 1, 2], "9 is not in the book");
    // Its chapters are done: the next order starts anew.
    shelf.change(|chapters| {
        chapters.ready.extend([0, 1]);
        chapters.order.finish(CHAPTERS);
    });
    assert!(!shelf.ask(&[0, 1]));
    assert!(shelf.ask(&[1, 2, 3]));
    assert_eq!(shelf.asked(), [2, 3]);
    assert!(!shelf.noted().order.has_done(CHAPTERS));
}

#[tokio::test]
async fn an_order_is_gone_on_with_at_launch_unless_it_is_done_or_stopped() {
    let shelf = shelf().await;
    let open = || !chapters::unfinished(&shelf.db).unwrap().is_empty();
    assert!(!open());
    shelf.ask(&[0]);
    assert!(open());
    let now = crate::time::now_ms();
    assert!(next_try(&shelf.db, BOOK, now).is_none());
    shelf.change(|chapters| settle(&mut chapters.order, CHAPTERS, &pass(false, "protocol"), now));
    assert!(open() && next_try(&shelf.db, BOOK, now).is_some());

    chapters::cannot_be_read(&shelf.db, BOOK).unwrap();
    assert!(!open() && next_try(&shelf.db, BOOK, now).is_none());
    assert!(chapters::try_again(&shelf.db, BOOK, false).unwrap() && open());

    shelf.change(|chapters| {
        chapters.order.finish(CHAPTERS);
        chapters.order.finish(OVERVIEW);
    });
    assert!(!open() && !chapters::try_again(&shelf.db, BOOK, false).unwrap());
    // Given up on some of it: 「重试」 takes that up again.
    shelf.change(|chapters| {
        chapters.order.partial.insert(CHAPTERS.to_string(), "x".to_string());
    });
    assert!(!open() && chapters::try_again(&shelf.db, BOOK, false).unwrap() && open());
}

#[tokio::test]
async fn an_order_stands_for_nothing_in_the_ledger_and_the_whole_book_takes_it_over() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    shelf.ask(&[0]);
    shelf.change(|chapters| {
        chapters.ready.insert(0);
    });
    assert!(read_ledger(&shelf.db.reader()).is_empty());
    assert!(shelf.ask(&[1]));
    shelf.whole_book();
    assert!(shelf.asked().is_empty());
    assert!(shelf.noted().ready.contains(&0));
    assert!(!shelf.ask(&[2]), "part of the whole book");
    assert!(shelf.run().await > 0);
    let ledger = read_ledger(&shelf.db.reader());
    for job in [SUMMARY_JOB, aliases::JOB_ID, context::JOB_ID, "pregloss", "sentence_gloss"] {
        assert!(ledger[BOOK].has_done(job), "{job}");
    }
}

#[tokio::test]
async fn nothing_is_noted_for_a_deleted_book_or_without_a_model() {
    let shelf = shelf().await;
    shelf.sql("UPDATE settings SET key = 'off' WHERE key = 'ai_background_profile_id'");
    assert!(!shelf.ask(&[0]));
    assert_eq!(shelf.count("SELECT COUNT(*) FROM settings WHERE key LIKE 'shelf_chapters_%'"), 0);
    shelf.sql("UPDATE settings SET key = 'ai_background_profile_id' WHERE key = 'off'");
    // Of another text nothing holds.
    shelf.ask(&[0]);
    shelf.change(|chapters| {
        chapters.text = "older".to_string();
        chapters.ready.insert(1);
    });
    assert_eq!(shelf.run().await, 0);
    assert!(shelf.asked().is_empty() && shelf.ask(&[1]));
    assert_eq!((shelf.asked(), shelf.noted().ready.len()), (vec![1], 0));
    {
        let mut conn = shelf.db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::sync::merge::cascade_delete(&tx, "book", BOOK, 1).unwrap();
        tx.commit().unwrap();
    }
    assert!(chapters::read(&shelf.db.reader(), BOOK).unwrap().is_none());
    assert!(chapters::update(&shelf.db, BOOK, |_| ()).unwrap().is_none());
    assert_eq!(shelf.run().await, 0);
    assert!(chapters::ask(&shelf.db, BOOK, |_| Ok(vec![0])).is_err());
}

/// The two parts of a chapter that until now were only made for a whole book.
#[tokio::test]
async fn a_chapter_gets_its_locators_and_summary_alone_and_the_book_only_the_rest() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    let secrets = shelf.app.state::<Secrets>().inner().clone();
    let (app, db) = (shelf.app.handle(), &shelf.db);
    let calls = || shelf.fake.calls.swap(0, Ordering::SeqCst) as i64;
    let lines = "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NOT NULL";
    let left = context::ensure_section_context_lines(app, db, &secrets, BOOK, 1).await;
    assert!(left.unwrap().is_none());
    let one = calls();
    assert!(one > 0);
    assert_eq!(shelf.count(&format!("{lines} AND section_index = 1")), one);
    assert_eq!(shelf.count(lines), one);
    context::ensure_context_lines(app, db, &secrets, BOOK, None).await.unwrap();
    assert_eq!(calls() + one, shelf.count("SELECT COUNT(*) FROM book_chunks"));
    // Indexed anew, one chapter comes first: what was paid for the others is
    // still there for the whole book.
    shelf.sql("DELETE FROM book_index_state");
    while index::ensure_index(db, BOOK).unwrap() != index::IndexStatus::Ready {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    shelf.sql("UPDATE book_chunks SET context_line = NULL, context_input_sha256 = NULL");
    context::ensure_section_context_lines(app, db, &secrets, BOOK, 1).await.unwrap();
    assert_eq!(shelf.count(lines), one);
    context::ensure_context_lines(app, db, &secrets, BOOK, None).await.unwrap();
    assert_eq!(shelf.count(lines), shelf.count("SELECT COUNT(*) FROM book_chunks"));
    assert_eq!(calls(), 0);

    let summary = async |run: summarize::Run| {
        let left = summarize::generate_book_summaries(app, db, &secrets, BOOK, "run", run).await;
        assert!(left.unwrap().is_none());
        calls()
    };
    use summarize::Run::{Chapter, Fill, Overview};
    let overview = || summarize::load_book_overview(db, BOOK).unwrap();
    assert_eq!(summary(Overview).await, 0, "no chapter to make it from");
    assert_eq!(summary(Chapter(1)).await, 1);
    assert!(overview().is_none());
    assert_eq!(summary(Overview).await, 1);
    assert_eq!(overview().unwrap().sections.len(), 1);
    assert_eq!((summary(Chapter(1)).await, summary(Overview).await), (0, 0));
    // One more chapter: the overview is behind, until it is written again.
    assert_eq!(summary(Chapter(2)).await, 1);
    assert!(summarize::unfinished(&db.reader(), BOOK).unwrap());
    assert_eq!((summary(Overview).await, summary(Overview).await), (1, 0));
    assert_eq!(summary(Fill).await, 3, "two chapters and the overview");
    assert_eq!(summary(Fill).await, 0);

    // The reader's own rewrite, broken off with only chapters left that they
    // had edited, before it or since: it can still be gone on with.
    let rewrite = async || {
        let run = summarize::Run::Rewrite { overwrite_edited: true };
        let done = summarize::generate_book_summaries(app, db, &secrets, BOOK, "run", run).await;
        (done.is_ok(), calls())
    };
    let edit = "UPDATE book_summaries SET user_edited = 1, content = 'mine' WHERE section_index > 0";
    let later = "UPDATE book_summaries SET updated_at = updated_at + 86400000 WHERE section_index > 0";
    for edits in [[edit, ""], [edit, later]] {
        shelf.sql(edits[0]);
        shelf.fake.mode.store(KEY_GONE_AT_CHAPTER_TWO, Ordering::SeqCst);
        assert!(!rewrite().await.0);
        shelf.sql(edits[1]);
        shelf.sql(
            "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
             UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
        );
        shelf.fake.mode.store(ANSWER, Ordering::SeqCst);
        summary(Overview).await;
        assert_eq!(shelf.count("SELECT COUNT(*) FROM book_summaries WHERE content = 'mine'"), 3);
        assert!(summarize::unfinished(&db.reader(), BOOK).unwrap());
        assert_eq!(rewrite().await, (true, 4), "not the first chapter again");
    }
}

#[test]
fn chapters_stay_on_this_device_and_older_forms_of_them_load() {
    assert!(!crate::sync::events::is_syncable_setting(false, &chapters::key("book")));
    let read: Chapters = serde_json::from_str(r#"{"text":"t","ready":[1]}"#).unwrap();
    assert!(read.ready.contains(&1) && !read.unfinished());
}

#[tokio::test]
async fn some_chapters_then_the_whole_book_pays_for_each_part_once() {
    let _turn = context::lock_context_run_for_test().await;
    let whole = shelf().await;
    whole.whole_book();
    let at_once = whole.run().await;

    let shelf = shelf().await;
    assert!(shelf.ask(&[1, 2]));
    let some = shelf.run().await;
    assert_eq!(shelf.ready(), [1, 2]);
    assert!(!shelf.noted().unfinished());
    for (what, sql) in [
        ("word notes", "SELECT COUNT(*) FROM pregloss_cache WHERE section_index NOT IN (1, 2)"),
        ("translations", "SELECT COUNT(*) FROM sentence_gloss_cache WHERE section_index NOT IN (1, 2)"),
        ("locators", "SELECT COUNT(*) FROM book_chunks WHERE context_line IS NOT NULL AND section_index NOT IN (1, 2)"),
        ("summaries", "SELECT COUNT(*) FROM book_summaries WHERE scope = 'section' AND section_index NOT IN (1, 2)"),
        ("people", "SELECT COUNT(*) FROM ai_result_cache WHERE kind = 'person_aliases'"),
    ] {
        assert_eq!(shelf.count(sql), 0, "{what} of chapters nobody asked for");
    }
    assert_eq!(
        shelf.count("SELECT COUNT(*) FROM book_summaries WHERE scope = 'section'"),
        2
    );
    assert!(summarize::load_book_overview(&shelf.db, BOOK).unwrap().is_some());
    // Nothing of it stands for the whole book.
    assert!(read_ledger(&shelf.db.reader()).is_empty());

    // The order's own overview is the one request that comes on top.
    shelf.whole_book();
    let rest = shelf.run().await;
    assert_eq!(some + rest, at_once + 1);
    for item in &statuses(&shelf.db)[0].items {
        let left_out = item.job == DIFFICULTY;
        assert!(left_out || item.state == AutoState::Done, "{item:?}");
    }
    assert!(read_ledger(&shelf.db.reader())[BOOK].has_done(aliases::JOB_ID));
    assert!(!shelf.ask(&[0]), "part of the whole book");
}

#[tokio::test]
async fn overlapping_orders_pay_once_and_a_ready_chapter_is_passed_over() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    assert!(shelf.ask(&[0]));
    let one = shelf.run().await;
    assert!(shelf.ask(&[0, 1]));
    assert_eq!(shelf.noted().asked.into_iter().collect::<Vec<_>>(), [1]);
    assert_eq!(shelf.run().await, one);
    assert!(!shelf.ask(&[0, 1]));
    assert!(!shelf.ask(&[9]), "not in the book");
    // Asked for before the first order has run: one order, one overview.
    assert!(shelf.ask(&[2]) && shelf.ask(&[2, 3]));
    assert_eq!(shelf.run().await, 2 * one - 1);
    assert_eq!(shelf.run().await, 0);
}

#[tokio::test]
async fn a_failed_chapter_is_not_ready_and_is_given_up_on_by_the_ledgers_rules() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    // Words the reading aids cannot read: tried again, then skipped.
    shelf.fake.mode.store(BABBLE, Ordering::SeqCst);
    shelf.ask(&[0]);
    for _ in RETRY_WAITS_MS {
        shelf.run().await;
        assert!(shelf.noted().order.retry.contains_key(CHAPTERS));
        assert_eq!(shelf.run().await, 0, "not due yet");
        assert!(next_try(&shelf.db, BOOK, crate::time::now_ms()).is_some());
        shelf.wait_is_over();
    }
    shelf.run().await;
    assert!(shelf.noted().order.partial.contains_key(CHAPTERS));
    assert!(shelf.ready().is_empty());
    assert!(next_try(&shelf.db, BOOK, crate::time::now_ms()).is_none());

    // 「重试」 asks for what is missing alone.
    shelf.fake.mode.store(ANSWER, Ordering::SeqCst);
    assert!(chapters::try_again(&shelf.db, BOOK, false).unwrap());
    assert!(shelf.run().await > 0);
    assert_eq!(shelf.ready(), [0]);
    assert!(!chapters::try_again(&shelf.db, BOOK, false).unwrap());
}

#[tokio::test]
async fn a_refused_chapter_does_not_keep_the_others_from_being_ready() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    shelf.fake.mode.store(REFUSE_CHAPTER_TWO, Ordering::SeqCst);
    shelf.ask(&[0, 1, 2]);
    shelf.run().await;
    assert_eq!(shelf.ready(), [0, 2]);
    assert!(!shelf.noted().unfinished());
    shelf.fake.mode.store(ANSWER, Ordering::SeqCst);
    assert!(shelf.ask(&[0, 1, 2]), "the one that is missing");
    shelf.run().await;
    assert_eq!(shelf.ready(), [0, 1, 2]);
}

#[tokio::test]
async fn a_key_gone_half_way_stops_the_order_and_it_goes_on_from_there() {
    let _turn = context::lock_context_run_for_test().await;
    let shelf = shelf().await;
    shelf.fake.mode.store(KEY_GONE_AT_CHAPTER_TWO, Ordering::SeqCst);
    shelf.ask(&[0, 1, 2]);
    shelf.run().await;
    assert_eq!(shelf.ready(), [0]);
    assert!(shelf.noted().order.failed.contains_key(CHAPTERS));
    assert!(chapters::unfinished(&shelf.db).unwrap().is_empty(), "waits for the reader");

    shelf.sql(
        "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
         UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
    );
    shelf.fake.mode.store(ANSWER, Ordering::SeqCst);
    assert!(chapters::try_again(&shelf.db, BOOK, false).unwrap());
    // As at a launch: what is on file says which book and which chapters.
    assert_eq!(chapters::unfinished(&shelf.db).unwrap(), [BOOK]);
    shelf.run().await;
    assert_eq!(shelf.ready(), [0, 1, 2]);
    assert!(chapters::unfinished(&shelf.db).unwrap().is_empty());
}

#[tokio::test]
async fn a_followed_book_gets_both_its_chapters_and_what_the_switches_give_it() {
    let _turn = context::lock_context_run_for_test().await;
    let followed = shelf().await;
    follow(&followed.db, BOOK, Entry::default());
    let alone = followed.run().await;
    let both = shelf().await;
    follow(&both.db, BOOK, Entry::default());
    assert!(both.ask(&[1]));
    // The summary of the chapter and the overview are all that is added.
    assert_eq!(both.run().await, alone + 2);
    assert_eq!(both.ready(), [1]);
    for job in ALL_JOBS.into_iter().filter(|job| *job != weave::JOB_ID) {
        assert!(read_ledger(&both.db.reader())[BOOK].has_done(job), "{job}");
    }
    assert_eq!(both.run().await, 0);
}

/// Runs the book, and does `change` once its first chapter is ready.
async fn change_during_run(shelf: &Shelf, change: impl Fn()) {
    let meanwhile = async {
        while shelf.noted().ready.is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        change();
    };
    tokio::join!(shelf.run(), meanwhile);
}

#[tokio::test]
async fn an_order_made_during_a_run_is_not_ended_by_it_and_the_whole_book_takes_it_over() {
    let _turn = context::lock_context_run_for_test().await;
    let added = shelf().await;
    added.ask(&[0, 1]);
    change_during_run(&added, || assert!(added.ask(&[3]))).await;
    added.run().await;
    assert_eq!(added.ready(), [0, 1, 3]);
    assert!(!added.noted().unfinished());

    let taken = shelf().await;
    taken.ask(&[0, 1, 2, 3]);
    change_during_run(&taken, || taken.whole_book()).await;
    assert!(taken.asked().is_empty() && taken.ready().len() < 4);

    // 「重试」 during a pass that then fails: the failure is not the new order's.
    let again = shelf().await;
    again.ask(&[0]);
    let ours = again.noted();
    assert!(chapters::try_again(&again.db, BOOK, false).unwrap());
    let refused = || pass(false, "auth");
    chapters::end_pass(&again.db, BOOK, &ours, CHAPTERS, |_| refused()).unwrap();
    assert_eq!(again.noted().order, Entry::default());
}

#[tokio::test]
async fn a_book_deleted_or_given_another_text_during_a_run_is_left_alone() {
    let _turn = context::lock_context_run_for_test().await;
    let replaced = shelf().await;
    replaced.ask(&[0, 1, 2]);
    change_during_run(&replaced, || {
        write_book(replaced.directory.path(), 5);
        replaced.sql("UPDATE book_index_state SET source_sha256 = 'another'")
    })
    .await;
    assert!(replaced.asked().is_empty() && replaced.ready().len() < 3);

    let deleted = shelf().await;
    deleted.ask(&[0, 1, 2]);
    let delete = || {
        let mut conn = deleted.db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        crate::sync::merge::cascade_delete(&tx, "book", BOOK, 1).unwrap();
        tx.commit().unwrap();
    };
    change_during_run(&deleted, delete).await;
    for table in ["ai_result_cache", "book_summaries", "book_chunks"] {
        assert_eq!(deleted.count(&format!("SELECT COUNT(*) FROM {table}")), 0, "{table}");
    }
    assert!(chapters::read(&deleted.db.reader(), BOOK).unwrap().is_none());
}

#[tokio::test]
async fn a_refusal_does_not_end_the_order_for_chapters_that_deserve_another_try() {
    let _turn = context::lock_context_run_for_test().await;
    let mended = shelf().await;
    mended.fake.mode.store(BABBLE_THEN_REFUSE, Ordering::SeqCst);
    mended.ask(&[0, 1]);
    mended.run().await;
    assert!(mended.noted().order.retry.contains_key(CHAPTERS));

    // Refused, and then the locators' slot is taken: the rest is still done.
    let waits = shelf().await;
    waits.fake.mode.store(REFUSE_CHAPTER_TWO, Ordering::SeqCst);
    waits.ask(&[1, 2]);
    let slot = context::hold_run_for_test();
    let free = async {
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        drop(slot);
    };
    tokio::join!(waits.run(), free);
    assert_eq!(waits.ready(), [2]);
}

#[tokio::test]
async fn the_menu_goes_on_after_what_is_ready_or_being_prepared() {
    let shelf = shelf().await;
    let choice = || chapters::choice(&shelf.db.reader(), BOOK).unwrap();
    let next = || choice().next;
    assert_eq!((choice().pages, choice().count, next()), (false, 4, Some(1)));
    shelf.sql("UPDATE books SET current_cfi = 'epubcfi(/6/4!/4/2)'");
    assert_eq!(next(), Some(2), "from the chapter being read");
    let sections = |first, last| {
        chapters::sections_of(&shelf.db.reader(), BOOK, first, last).unwrap()
    };
    assert_eq!((sections(2, 3), sections(4, 9), sections(0, 0)), (vec![1, 2], vec![3], vec![]));
    assert!(shelf.ask(&sections(2, 3)));
    assert_eq!(next(), Some(4));
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert_eq!(next(), Some(2), "a new order takes the place of a paused one");
    shelf.change(|chapters| chapters.ready.extend([1, 2, 3]));
    assert_eq!(next(), None);
    shelf.change(|chapters| chapters.ready.clear());
    shelf.whole_book();
    assert_eq!(next(), None, "all of it is being prepared");
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert_eq!(next(), Some(2));
    shelf.sql("DELETE FROM book_index_state");
    assert_eq!((choice().count, next()), (0, None));

    // A PDF read at a page that has no text: from there on, never back.
    let shelf = self::shelf().await;
    shelf.sql("UPDATE books SET format = 'pdf', render_format = 'pdf'");
    shelf.sql("DELETE FROM book_chunks WHERE section_index = 1");
    let at = |page: i64| {
        shelf.sql(&format!("UPDATE books SET current_cfi = 'epubcfi(/6/{})'", page * 2));
        let choice = chapters::choice(&shelf.db.reader(), BOOK).unwrap();
        (choice.pages, choice.count, choice.next)
    };
    assert_eq!((at(2), at(9)), ((true, 4, Some(3)), (true, 4, None)));
}

#[tokio::test]
async fn the_shelf_says_how_far_the_chosen_chapters_are() {
    let shelf = shelf().await;
    let said = |runner: &RunnerView| shelf_statuses(&shelf.db, None, runner).unwrap().pop();
    let now = || {
        let status = said(&RunnerView::default()).unwrap();
        (status.state, status.paused, status.chapters.unwrap())
    };
    assert_eq!(said(&RunnerView::default()), None);
    shelf.ask(&[1, 2]);
    shelf.change(|chapters| {
        chapters.ready.insert(1);
    });
    let runner = RunnerView {
        current: Some(BOOK.to_string()),
        section: Some(2),
        ..RunnerView::default()
    };
    let status = said(&runner).unwrap();
    let chapters = status.chapters.unwrap();
    assert_eq!((status.state, status.items.len()), (AutoState::Running, 0));
    assert_eq!((chapters.asked_ranges, chapters.total), (vec![[2, 3]], 2));
    assert_eq!((chapters.done, chapters.current), (1, Some(3)));
    assert_eq!((chapters.ready, chapters.count, chapters.ready_ranges), (1, 4, vec![[2, 2]]));
    assert_eq!(now().0, AutoState::Queued);
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert_eq!((now().0, now().1), (AutoState::Queued, true));

    // The whole book speaks for itself, unless it rests while chapters go on.
    shelf.whole_book();
    assert_eq!(said(&RunnerView::default()).unwrap().chapters, None);
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert!(said(&RunnerView::default()).unwrap().paused);
    shelf.ask(&[2]);
    assert_eq!((now().0, now().1, now().2.total), (AutoState::Queued, false, 1));
    shelf.run().await;
    assert_eq!(said(&RunnerView::default()).unwrap().chapters, None);
    shelf.sql("DELETE FROM settings WHERE key = 'shelf_auto_status'");
    let (state, _, chapters) = now();
    assert_eq!((state, chapters.ready, chapters.ready_ranges), (AutoState::Done, 2, vec![[2, 3]]));
    shelf.change(|chapters| {
        chapters.ready.insert(0);
        chapters.text = "another".to_string();
    });
    assert_eq!(said(&RunnerView::default()), None, "of another text");
}

#[tokio::test]
async fn what_the_shelf_says_is_what_goes_on() {
    let shelf = shelf().await;
    let now = || {
        let status = shelf_statuses(&shelf.db, None, &RunnerView::default()).unwrap().pop().unwrap();
        (status.state, status.paused, status.chapters.map(|chapters| chapters.total))
    };
    shelf.whole_book();
    assert!(rest(&shelf.db, BOOK).unwrap());
    shelf.ask(&[1, 2]);
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert_eq!(now(), (AutoState::Queued, true, Some(2)), "both rest: the chapters speak");
    take_up(&shelf.db, &[BOOK.to_string()], true).unwrap();
    assert_eq!(now(), (AutoState::Queued, false, Some(2)), "and it is they that go on");
    shelf.run().await;
    let (_, paused, chapters) = now();
    assert_eq!((paused, chapters), (true, None), "then the whole book, still at rest");

    // An order for a text that was replaced since stands in nobody's way.
    shelf.ask(&[3]);
    assert!(rest(&shelf.db, BOOK).unwrap());
    shelf.change(|chapters| chapters.text = "another".to_string());
    assert_eq!((now().1, now().2), (true, None));
    take_up(&shelf.db, &[BOOK.to_string()], true).unwrap();
    assert_eq!((now().1, now().2), (false, None), "the whole book goes on");
}

#[tokio::test]
async fn an_order_without_an_index_still_says_how_it_stands() {
    let shelf = shelf().await;
    let now = || {
        let status = shelf_statuses(&shelf.db, None, &RunnerView::default()).unwrap().pop();
        status.map(|status| (status.state, status.paused, status.chapters.unwrap()))
    };
    shelf.ask(&[1]);
    shelf.sql("UPDATE book_index_state SET status = 'building'");
    let (state, _, chapters) = now().unwrap();
    assert_eq!((state, chapters.count, chapters.total), (AutoState::Queued, 0, 0));
    chapters::cannot_be_read(&shelf.db, BOOK).unwrap();
    let (state, _, chapters) = now().unwrap();
    assert_eq!((state, chapters.error.as_deref()), (AutoState::Failed, Some("AI_INDEX_NOT_READY")));
    chapters::try_again(&shelf.db, BOOK, false).unwrap();
    rest(&shelf.db, BOOK).unwrap();
    assert!(now().unwrap().1);
    shelf.change(|chapters| chapters.asked.clear());
    assert!(now().is_none());
}

#[tokio::test]
async fn a_book_given_up_waiting_for_is_woken_by_its_text() {
    let shelf = shelf().await;
    let waits = || left_waiting(&shelf.db, BOOK);
    assert!(!waits());
    shelf.ask(&[1]);
    assert!(waits());
    shelf.wait_for_a_try();
    assert!(!waits(), "the timer starts it");
    shelf.whole_book();
    assert!(waits());
    assert!(rest(&shelf.db, BOOK).unwrap());
    assert!(!waits(), "the reader paused it");
    shelf.whole_book();
    shelf.run().await;
    assert!(!waits(), "done");
}
