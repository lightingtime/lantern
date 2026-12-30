use rusqlite::params;
use tempfile::TempDir;

use super::*;

fn test_db() -> (TempDir, Db) {
    let directory = TempDir::new().unwrap();
    let db = Db::init(directory.path()).unwrap();
    (directory, db)
}

fn insert_book(db: &Db, id: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO books (
                 id, title, author, file_path, source_format, render_format,
                 status, progress, created_at, updated_at
             ) VALUES (?1, 'Title', 'Author', 'books/b.epub', 'epub', 'epub', 'unread', 0, 1, 1)",
            params![id],
        )
        .unwrap();
}

fn set(db: &Db, key: &str, value: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![key, value],
        )
        .unwrap();
}

fn choose_background(db: &Db) {
    set(db, crate::ai::router::BACKGROUND_PROFILE_KEY, "profile-1");
}

fn follow(db: &Db, book_id: &str, entry: Entry) {
    update_ledger(db, |ledger| {
        ledger.insert(book_id.to_string(), entry);
    })
    .unwrap();
}

fn chunks(db: &Db, book_id: &str, lines: &[Option<&str>]) {
    let conn = db.conn.lock().unwrap();
    for (index, line) in lines.iter().enumerate() {
        conn.execute(
            "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
                 text, snippet, token_estimate, created_at, context_line)
             VALUES (?1, ?2, ?3, 0, 'One', 'text', 'text', 10, 1, ?4)",
            params![format!("{book_id}-{index}"), book_id, index as i64, line],
        )
        .unwrap();
    }
}

fn difficulty(db: &Db, book_id: &str, status: &str) {
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO book_difficulty (book_id, status) VALUES (?1, ?2)",
            params![book_id, status],
        )
        .unwrap();
}

fn statuses(db: &Db) -> Vec<ShelfAutoStatus> {
    load_statuses(db, None, &RunnerView::default()).unwrap()
}

fn states(status: &ShelfAutoStatus) -> Vec<(String, AutoState)> {
    status
        .items
        .iter()
        .map(|item| (item.job.clone(), item.state))
        .collect()
}

#[test]
fn nothing_is_said_without_a_background_model() {
    let (_dir, db) = test_db();
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_new_book_waits_with_every_import_job_counted() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    let list = statuses(&db);
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].state, AutoState::Queued);
    assert_eq!(
        states(&list[0]),
        vec![
            (DIFFICULTY.to_string(), AutoState::Queued),
            (context::JOB_ID.to_string(), AutoState::Queued),
            (aliases::JOB_ID.to_string(), AutoState::Queued),
            ("pregloss".to_string(), AutoState::Queued),
            ("sentence_gloss".to_string(), AutoState::Queued),
        ]
    );
}

#[test]
fn a_chinese_book_counts_weave_instead_of_the_english_aids() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    db.conn
        .lock()
        .unwrap()
        .execute("UPDATE books SET language = 'zh-CN' WHERE id = 'book'", [])
        .unwrap();
    follow(&db, "book", Entry::default());
    let jobs: Vec<String> = statuses(&db)[0]
        .items
        .iter()
        .map(|item| item.job.clone())
        .collect();
    assert_eq!(
        jobs,
        vec![DIFFICULTY, context::JOB_ID, aliases::JOB_ID, "weave"]
    );
}

#[test]
fn a_reading_aid_under_way_shows_its_sections() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    let mut entry = Entry::default();
    entry.progress.insert("pregloss".to_string(), [12, 30]);
    follow(&db, "book", entry);
    let runner = RunnerView {
        current: Some("book".to_string()),
        job: Some("pregloss".to_string()),
        section: None,
    };
    let list = load_statuses(&db, None, &runner).unwrap();
    let pregloss = list[0]
        .items
        .iter()
        .find(|item| item.job == "pregloss")
        .unwrap();
    assert_eq!(pregloss.state, AutoState::Running);
    assert_eq!((pregloss.done, pregloss.total), (Some(12), Some(30)));
}

#[test]
fn the_book_the_runner_is_on_reads_as_running_with_its_chunk_count() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    chunks(&db, "book", &[Some("a"), Some(""), None, None]);
    follow(&db, "book", Entry::default());
    let runner = RunnerView {
        current: Some("book".to_string()),
        job: None,
        section: None,
    };
    let list = load_statuses(&db, None, &runner).unwrap();
    assert_eq!(list[0].state, AutoState::Running);
    let context = &list[0].items[1];
    // The `''` sentinel was asked and is never asked again: done.
    assert_eq!((context.done, context.total), (Some(2), Some(4)));
}

#[test]
fn a_switched_off_job_is_left_out_and_all_off_says_nothing() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    follow(&db, "book", Entry::default());
    crate::commands::auto_analysis::set_enabled_inner(&db, aliases::JOB_ID, false).unwrap();
    let list = statuses(&db);
    assert_eq!(list[0].items.len(), 4);
    for job in ALL_JOBS {
        crate::commands::auto_analysis::set_enabled_inner(&db, job, false).unwrap();
    }
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_stop_names_its_error_and_outranks_waiting() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    let mut entry = Entry::default();
    entry
        .failed
        .insert(context::JOB_ID.to_string(), "AI error: quota".to_string());
    follow(&db, "book", entry);
    let list = statuses(&db);
    assert_eq!(list[0].state, AutoState::Failed);
    assert_eq!(list[0].items[1].error.as_deref(), Some("AI error: quota"));
}

#[test]
fn a_too_short_count_and_an_unindexable_book_drop_out_of_the_total() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "short");
    difficulty(&db, "short", "too_short");
    follow(&db, "short", Entry::default());
    insert_book(&db, "scan");
    follow(
        &db,
        "scan",
        Entry {
            skipped: ALL_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        },
    );
    let list = statuses(&db);
    assert_eq!(
        list.len(),
        1,
        "a book with nothing that applies says nothing"
    );
    assert_eq!(list[0].book_id, "short");
    assert_eq!(
        list[0].items.len(),
        4,
        "difficulty is left out, the four AI jobs stay"
    );
}

#[test]
fn done_shows_until_opened_then_the_book_leaves_the_ledger() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    chunks(&db, "book", &[Some("a")]);
    follow(
        &db,
        "book",
        Entry {
            done: ALL_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        },
    );
    assert_eq!(statuses(&db)[0].state, AutoState::Done);
    assert!(mark_seen(&db, "book").unwrap());
    assert!(statuses(&db).is_empty());
    assert!(read_ledger(&db.reader()).is_empty());
}

#[test]
fn a_book_opened_while_running_leaves_as_soon_as_it_finishes() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "done");
    follow(&db, "book", Entry::default());
    mark_seen(&db, "book").unwrap();
    assert_eq!(statuses(&db)[0].state, AutoState::Queued);
    update_ledger(&db, |ledger| {
        ledger.get_mut("book").unwrap().done = ALL_JOBS.iter().map(|job| job.to_string()).collect();
    })
    .unwrap();
    assert!(statuses(&db).is_empty());
}

#[test]
fn a_deleted_book_is_forgotten() {
    let (_dir, db) = test_db();
    choose_background(&db);
    follow(&db, "gone", Entry::default());
    assert!(statuses(&db).is_empty());
    assert!(read_ledger(&db.reader()).is_empty());
}

#[test]
fn asking_for_some_books_answers_only_for_those() {
    let (_dir, db) = test_db();
    choose_background(&db);
    for id in ["a", "b"] {
        insert_book(&db, id);
        follow(&db, id, Entry::default());
    }
    let list = load_statuses(&db, Some(&["b".to_string()]), &RunnerView::default()).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].book_id, "b");
}

#[test]
fn the_ledger_stays_off_the_sync_whitelist() {
    assert!(!crate::sync::events::is_syncable_setting(false, LEDGER_KEY));
}

/// The real runner against a fake OpenAI-shaped model: a refused key stops
/// the book with the error the shelf shows, and after 「重试」 the same book
/// runs through. Chat answers one fixed line, so the alias pass may reject
/// it; the locators and the reading aids still finish.
fn failure(kind: &str) -> AppError {
    AppError::Ai(format!(
        r#"AI_ROUTE_FAILED {{"kind":"{kind}","services":[]}}"#
    ))
}

fn pass(wrote: bool, kind: &str) -> Pass {
    Pass {
        missing: true,
        wrote,
        error: Some(failure(kind)),
    }
}

#[test]
fn a_broken_off_job_waits_longer_each_time_then_goes_on_without_the_rest() {
    let mut entry = Entry::default();
    let job = context::JOB_ID;
    for (tries, wait) in RETRY_WAITS_MS.iter().enumerate() {
        settle(&mut entry, job, &pass(false, "interrupted"), 1_000);
        assert_eq!(entry.retry[job].tries as usize, tries + 1);
        assert_eq!(entry.retry[job].at, 1_000 + wait);
        assert!(!entry.is_due(job, 1_000));
        assert!(entry.is_due(job, 1_000 + wait));
    }
    let mut progressed = entry.clone();
    settle(&mut progressed, job, &pass(true, "interrupted"), 0);
    assert_eq!(progressed.retry[job].tries, 1, "getting on starts it over");

    settle(&mut entry, job, &pass(false, "interrupted"), 0);
    assert!(entry.retry.is_empty() && entry.failed.is_empty());
    assert!(entry.has_done(job) && entry.partial.contains_key(job));

    entry.try_again();
    assert!(entry.is_due(job, 0) && entry.partial.is_empty());
}

#[test]
fn being_offline_uses_up_no_tries_and_the_reader_is_asked_only_for_what_is_theirs() {
    let job = context::JOB_ID;
    let mut entry = Entry::default();
    settle(&mut entry, job, &pass(false, "interrupted"), 0);
    for _ in 0..50 {
        settle(&mut entry, job, &pass(false, "network"), 0);
    }
    settle(&mut entry, job, &pass(false, "still_busy"), 0);
    assert_eq!(entry.retry[job].tries, 1);
    assert_eq!(entry.retry[job].at, BUSY_WAIT_MS);

    settle(&mut entry, job, &pass(true, "network"), 0);
    assert_eq!(entry.retry[job].tries, 0, "it got something done first");

    for kind in ["quota", "credential_invalid", "model_not_found"] {
        let mut entry = Entry::default();
        settle(&mut entry, job, &pass(true, kind), 0);
        assert!(entry.failed.contains_key(job), "{kind}");
        assert!(!entry.is_due(job, i64::MAX));
    }
    let mut entry = Entry::default();
    settle(&mut entry, job, &pass(true, "policy"), 0);
    assert!(entry.partial.contains_key(job), "a refusal is not repeated");
}

#[test]
fn a_waiting_job_reads_as_retrying_and_a_skipped_one_leaves_the_book_ready() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    difficulty(&db, "book", "failed");
    let mut entry = Entry {
        done: ALL_JOBS.iter().skip(1).map(|job| job.to_string()).collect(),
        ..Entry::default()
    };
    settle(&mut entry, context::JOB_ID, &pass(false, "interrupted"), 0);
    follow(&db, "book", entry.clone());
    let list = statuses(&db);
    assert_eq!(list[0].state, AutoState::Retrying);
    assert_eq!(list[0].items[1].state, AutoState::Retrying);
    assert!(list[0].items[1].error.is_some());

    settle(&mut entry, context::JOB_ID, &pass(false, "policy"), 0);
    follow(&db, "book", entry);
    let list = statuses(&db);
    assert_eq!(list[0].state, AutoState::Done);
    assert_eq!(list[0].items[0].state, AutoState::Skipped);
    assert_eq!(list[0].items[1].state, AutoState::Skipped);
}

#[test]
fn a_job_waiting_to_retry_shows_over_the_ones_queued_behind_it() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    let mut entry = Entry::default();
    settle(&mut entry, context::JOB_ID, &pass(false, "interrupted"), 0);
    follow(&db, "book", entry);
    let list = statuses(&db);
    assert!(list[0].items.iter().any(|item| item.state == AutoState::Queued));
    assert_eq!(list[0].state, AutoState::Retrying);
}

#[test]
fn only_a_job_the_book_still_gets_sets_a_timer_and_never_a_due_one() {
    let (_dir, db) = test_db();
    insert_book(&db, "book");
    let mut entry = Entry::default();
    settle(&mut entry, context::JOB_ID, &pass(false, "interrupted"), 0);
    follow(&db, "book", entry.clone());
    follow(&db, "gone", entry.clone());
    let now = 10 * BUSY_WAIT_MS;
    let soon = now + RETRY_WAITS_MS[0];
    assert_eq!(next_try(&db, "book", now), Some(soon), "overdue, not at once");
    assert_eq!(next_try(&db, "gone", now), None, "no longer on the shelf");

    crate::commands::auto_analysis::set_enabled_inner(&db, context::JOB_ID, false).unwrap();
    assert_eq!(next_try(&db, "book", now), None, "switched off");
    crate::commands::auto_analysis::set_enabled_inner(&db, context::JOB_ID, true).unwrap();
    entry.skip(context::JOB_ID);
    follow(&db, "book", entry);
    assert_eq!(next_try(&db, "book", now), None, "does not apply any more");
}

#[test]
fn preparing_the_whole_book_again_takes_up_what_was_skipped() {
    let (_dir, db) = test_db();
    choose_background(&db);
    insert_book(&db, "book");
    let mut entry = Entry::default();
    settle(&mut entry, context::JOB_ID, &pass(false, "policy"), 0);
    settle(&mut entry, "pregloss", &pass(false, "interrupted"), 0);
    follow(&db, "book", entry);
    queue_whole_book_inner(&db, &["book".to_string()]).unwrap();
    let entry = read_ledger(&db.reader()).remove("book").unwrap();
    assert!(entry.is_due(context::JOB_ID, 0) && entry.is_due("pregloss", 0));
}

#[test]
fn only_the_settings_an_aid_is_cached_by_count_as_its_own() {
    let (_dir, db) = test_db();
    let read = || ["weave", "sentence_gloss", "pregloss"].map(|job| answer_settings(&db, job));
    let before = read();
    set(&db, "explanation_mode", "english_by_level");
    let after = read();
    assert_eq!(before[0], after[0], "weave goes by none of them");
    assert_ne!(before[1], after[1]);
    assert_ne!(before[2], after[2]);
}

#[test]
fn only_a_minority_of_gaps_is_gone_back_for() {
    assert!(!worth_filling((0, 9)));
    assert!(worth_filling((3, 9)));
    assert!(!worth_filling((9, 0)), "a changed language is not a gap");
}

mod flow {
    mod chapters;

    use std::io::Write;
    use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
    use std::sync::Arc;

    use tauri::Manager;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::secrets::Secrets;
    use crate::sync::writer::SyncWriter;

    /// Both answers about the title 「活着【必读】」: 必读 may go.
    const TITLE: u8 = 9;
    const REFUSE: u8 = 0;
    const ANSWER: u8 = 1;
    /// A finished reply the reading aids cannot read.
    const BABBLE: u8 = 2;
    /// Answers all but the second chapter, which it refuses to read.
    const REFUSE_CHAPTER_TWO: u8 = 3;
    /// Answers until the key stops working at the second chapter.
    const KEY_GONE_AT_CHAPTER_TWO: u8 = 4;
    /// Reads the book for relationships and finds none.
    const NO_TIES: u8 = 6;
    /// The same, but it takes its time.
    const NO_TIES_SLOWLY: u8 = 7;
    /// The same, but it refuses the first chapter at once.
    const NO_TIES_REFUSE_ONE: u8 = 8;
    /// Answers the chapters, refuses the overview.
    const REFUSE_OVERVIEW: u8 = 5;

    /// Cannot be read on the first chapter, and refuses the second.
    const BABBLE_THEN_REFUSE: u8 = 10;
    /// `ANSWER`, no relationships in the passages asked about, and vectors
    /// where they are asked for.
    const EMPTY_OR_NONE: u8 = 11;

    #[derive(Default)]
    struct Fake {
        mode: AtomicU8,
        calls: AtomicUsize,
    }

    fn head_of(request: &str) -> &str {
        request.lines().next().unwrap_or_default()
    }

    /// One vector for each text of an embedding request.
    fn vectors_for(request: &str) -> String {
        let (_, body) = request.split_once("\r\n\r\n").unwrap();
        let body: serde_json::Value = serde_json::from_str(body).unwrap();
        let mut vector = vec![0.0; crate::ai::grounding::vector::DEFAULT_EMBEDDING_DIMENSIONS];
        vector[0] = 1.0;
        let data: Vec<_> = (0..body["input"].as_array().unwrap().len())
            .map(|index| serde_json::json!({ "index": index, "embedding": vector }))
            .collect();
        serde_json::json!({ "data": data }).to_string()
    }

    async fn fake_model(fake: Arc<Fake>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let fake = Arc::clone(&fake);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 8192];
                    loop {
                        let read = stream.read(&mut buffer).await.unwrap_or(0);
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..read]);
                        let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                            continue;
                        };
                        let head = String::from_utf8_lossy(&request[..end]).to_lowercase();
                        let length = head
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .map(|value| value.trim().parse::<usize>().unwrap())
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                    fake.calls.fetch_add(1, Ordering::SeqCst);
                    let mode = fake.mode.load(Ordering::SeqCst);
                    let request = String::from_utf8_lossy(&request);
                    let chapter_two = request.contains("Chapter 2, paragraph 0");
                    let chapter_one = request.contains("Chapter 1, paragraph 0");
                    if mode == NO_TIES_SLOWLY || (mode == NO_TIES_REFUSE_ONE && !chapter_one) {
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    }
                    let overview = request.contains("coherent book overview");
                    let response = if ([REFUSE_CHAPTER_TWO, BABBLE_THEN_REFUSE].contains(&mode) && chapter_two)
                        || (mode == NO_TIES_REFUSE_ONE && chapter_one)
                        || (mode == REFUSE_OVERVIEW && overview)
                    {
                        let body = r#"{"error":{"message":"refused","type":"invalid_request_error","code":"content_filter"}}"#;
                        format!(
                            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                    } else if mode == REFUSE || (mode == KEY_GONE_AT_CHAPTER_TWO && chapter_two) {
                        let body = r#"{"error":{"message":"Incorrect API key provided","type":"invalid_request_error","code":"invalid_api_key"}}"#;
                        format!(
                            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                    } else if mode == EMPTY_OR_NONE && head_of(&request).contains("/embeddings ") {
                        let body = vectors_for(&request);
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                    } else {
                        let reply = match mode {
                            BABBLE | BABBLE_THEN_REFUSE => "Mr. Bennet at Longbourn",
                            EMPTY_OR_NONE if request.contains("write NONE") => "NONE",
                            NO_TIES | NO_TIES_SLOWLY | NO_TIES_REFUSE_ONE => "NONE",
                            TITLE => r#"{"pieces":[{"n":1,"kind":"name"},{"n":2,"kind":"praise"}],"sure":true,"answers":[{"n":1,"apart":false}]}"#,
                            _ => "{\"items\":[]}",
                        };
                        let delta = serde_json::json!({"choices": [{"delta": {"content": reply}}]});
                        let body = format!("data: {delta}\n\ndata: [DONE]\n\n");
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
                });
            }
        });
        base
    }

    fn write_book(directory: &std::path::Path, chapters: usize) {
        let paragraph = |chapter: usize, n: usize| {
            format!("<p>Chapter {chapter}, paragraph {n}: it is a truth universally acknowledged that a single man in possession of a good fortune must be in want of a wife, however little known the feelings or views of such a man may be.</p>")
        };
        let chapter = |number: usize| {
            format!(
                "<html><body>{}</body></html>",
                (0..30).map(|n| paragraph(number, n)).collect::<String>()
            )
        };
        std::fs::create_dir_all(directory.join("books")).unwrap();
        let file = std::fs::File::create(directory.join("books/book.epub")).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        let each = |line: fn(usize) -> String| (1..=chapters).map(line).collect::<String>();
        let items = each(|n| format!("<item id=\"c{n}\" href=\"{n}.xhtml\" media-type=\"application/xhtml+xml\"/>"));
        let spine = each(|n| format!("<itemref idref=\"c{n}\"/>"));
        let package = format!("<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title><dc:language>en</dc:language></metadata><manifest>{items}</manifest><spine>{spine}</spine></package>");
        for (name, contents) in [
            ("mimetype", "application/epub+zip"),
            ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
            ("OEBPS/content.opf", package.as_str()),
        ] {
            zip.start_file(name, options).unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        for number in 1..=chapters {
            zip.start_file(format!("OEBPS/{number}.xhtml"), options).unwrap();
            zip.write_all(chapter(number).as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    async fn run_until_finished(app: &tauri::AppHandle<tauri::test::MockRuntime>, book_id: &str) {
        for _ in 0..600 {
            match run_book(app, book_id).await.unwrap() {
                Ran::Finished => return,
                Ran::NotReady => tokio::time::sleep(std::time::Duration::from_millis(100)).await,
            }
        }
        panic!("the book never got its turn");
    }

    fn state_of(db: &Db, job: &str) -> AutoItem {
        let list = load_statuses(db, None, &RunnerView::default()).unwrap();
        list[0]
            .items
            .iter()
            .find(|item| item.job == job)
            .unwrap()
            .clone()
    }

    type TestApp = tauri::App<tauri::test::MockRuntime>;

    async fn flow_book(fake: Arc<Fake>) -> (TempDir, Db, TestApp) {
        let directory = TempDir::new().unwrap();
        write_book(directory.path(), 2);
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let base = fake_model(Arc::clone(&fake)).await;
        let profile = crate::ai::router::create_profile_with_api_mode(
            &db,
            "Fake".into(),
            "custom".into(),
            "api_key".into(),
            Some(base),
            "chat_completions".into(),
            "model-a".into(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        crate::ai::router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".into(),
            "secret".into(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(&format!(
                "INSERT INTO books (id, title, author, language, file_path, source_format, render_format,
                     source_file_path, status, progress, created_at, updated_at)
                 VALUES ('flow-book', 'Test', 'Author', 'en', 'books/book.epub', 'epub', 'epub',
                     'books/book.epub', 'unread', 0, 1, 1);
                 INSERT INTO settings (key, value) VALUES ('ai_background_profile_id', '{}');",
                profile.id
            ))
            .unwrap();
        let app = tauri::test::mock_app();
        app.manage(db.clone());
        app.manage(secrets);
        app.manage(SyncWriter::new("dev-A".to_string()));
        (directory, db, app)
    }

    #[tokio::test]
    async fn a_whole_book_run_cleans_the_title_once_and_a_failure_leaves_it_for_later() {
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let retitle = |title: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET title = ?1, original_title = ?1", [title])
                .unwrap();
        };
        let title = || -> String {
            db.reader()
                .query_row("SELECT title FROM books", [], |row| row.get(0))
                .unwrap()
        };
        let handled = || {
            let ledger = read_ledger(&db.reader());
            ledger["flow-book"].done.contains(&"book_title".to_string())
        };
        let calls = || fake.calls.swap(0, Ordering::SeqCst);
        retitle("活着【必读】");

        // A book only followed, not asked for as a whole, keeps its title.
        follow(&db, "flow-book", Entry::default());
        tidy_title(app.handle(), "flow-book").await;
        assert_eq!((handled(), calls()), (false, 0));

        // A refused key: the title waits, and the book is not called stopped.
        queue_whole_book_inner(&db, &["flow-book".to_string()]).unwrap();
        tidy_title(app.handle(), "flow-book").await;
        assert_eq!(title(), "活着【必读】");
        assert!(!handled());
        assert_ne!(statuses(&db)[0].state, AutoState::Failed);

        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
                 UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
            )
            .unwrap();
        // Words instead of an answer: the title waits as well.
        fake.mode.store(BABBLE, Ordering::SeqCst);
        tidy_title(app.handle(), "flow-book").await;
        assert!(!handled());

        fake.mode.store(TITLE, Ordering::SeqCst);
        calls();
        tidy_title(app.handle(), "flow-book").await;
        assert_eq!((title().as_str(), handled(), calls()), ("活着", true, 2));
        tidy_title(app.handle(), "flow-book").await;
        assert_eq!(calls(), 0, "asked once");
    }

    #[tokio::test]
    async fn a_title_that_may_have_been_edited_is_only_suggested_and_asked_about_once() {
        let fake = Arc::new(Fake::default());
        fake.mode.store(TITLE, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE books SET title = '活着【必读】', original_title = NULL;
                 UPDATE book_field_clocks SET updated_at = updated_at + 86400000;",
            )
            .unwrap();
        for calls in [2, 0] {
            queue_whole_book_inner(&db, &["flow-book".to_string()]).unwrap();
            tidy_title(app.handle(), "flow-book").await;
            assert_eq!(fake.calls.swap(0, Ordering::SeqCst), calls);
        }
        let title: String = db
            .reader()
            .query_row("SELECT title FROM books", [], |row| row.get(0))
            .unwrap();
        assert_eq!(title, "活着【必读】");
        let offered = crate::commands::book_title::suggested_book_title(
            "flow-book".to_string(),
            app.state::<Db>(),
        );
        assert_eq!(offered.unwrap().as_deref(), Some("活着"));
    }

    #[tokio::test]
    async fn marks_around_a_whole_title_go_without_asking_a_model() {
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        db.conn
            .lock()
            .unwrap()
            .execute_batch("UPDATE books SET title = '《围城》', original_title = '《围城》'")
            .unwrap();
        queue_whole_book_inner(&db, &["flow-book".to_string()]).unwrap();
        tidy_title(app.handle(), "flow-book").await;
        let titles: (String, String) = db
            .reader()
            .query_row("SELECT title, original_title FROM books", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(titles, ("围城".to_string(), "《围城》".to_string()));
        assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_refused_key_stops_the_book_and_a_retry_runs_it_through() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        follow(&db, "flow-book", Entry::default());

        // Waiting before its turn.
        assert_eq!(statuses(&db)[0].state, AutoState::Queued);

        run_until_finished(app.handle(), "flow-book").await;
        let list = statuses(&db);
        assert_eq!(list[0].state, AutoState::Failed, "{list:?}");
        let context = state_of(&db, context::JOB_ID);
        assert_eq!(context.state, AutoState::Failed);
        assert!(context.error.is_some());

        // 「重试」 with a working key.
        fake.mode.store(ANSWER, Ordering::SeqCst);
        // The reader puts in a working key: the stored one is usable again.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
                 UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
            )
            .unwrap();
        update_ledger(&db, |ledger| {
            ledger.get_mut("flow-book").unwrap().try_again()
        })
        .unwrap();
        run_until_finished(app.handle(), "flow-book").await;
        let context = state_of(&db, context::JOB_ID);
        assert_eq!(context.state, AutoState::Done, "{context:?}");
        assert_eq!(context.done, context.total);
        for job in ["pregloss", "sentence_gloss"] {
            let item = state_of(&db, job);
            assert!(
                item.state == AutoState::Done,
                "{job} ran through the whole book: {item:?}"
            );
            assert_eq!(item.done, item.total);
        }
        assert!(
            statuses(&db)[0]
                .items
                .iter()
                .all(|item| item.job != "weave"),
            "an English book does not count the Chinese aid"
        );
    }

    /// Make every waiting job due, as the timer does.
    fn time_passes(db: &Db) {
        update_ledger(db, |ledger| {
            for retry in ledger.get_mut("flow-book").unwrap().retry.values_mut() {
                retry.at = 0;
            }
        })
        .unwrap();
    }

    #[tokio::test]
    async fn an_aid_with_gaps_is_tried_again_skipped_and_later_filled() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(BABBLE, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        crate::commands::auto_analysis::set_enabled_inner(&db, aliases::JOB_ID, false).unwrap();
        follow(&db, "flow-book", Entry::default());

        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, context::JOB_ID).state, AutoState::Done);
        for job in ["pregloss", "sentence_gloss"] {
            assert_eq!(state_of(&db, job).state, AutoState::Retrying);
        }

        // Not due yet: another run leaves it alone and pays for nothing.
        let calls = fake.calls.load(Ordering::SeqCst);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(fake.calls.load(Ordering::SeqCst), calls);

        for _ in RETRY_WAITS_MS {
            assert_eq!(state_of(&db, "pregloss").state, AutoState::Retrying);
            time_passes(&db);
            run_until_finished(app.handle(), "flow-book").await;
        }
        for job in ["pregloss", "sentence_gloss"] {
            let item = state_of(&db, job);
            assert_eq!(item.state, AutoState::Skipped);
            assert!(item.done < item.total, "{item:?}");
        }

        fake.mode.store(ANSWER, Ordering::SeqCst);
        update_ledger(&db, |ledger| {
            ledger.get_mut("flow-book").unwrap().try_again()
        })
        .unwrap();
        run_until_finished(app.handle(), "flow-book").await;
        for job in ["pregloss", "sentence_gloss"] {
            let item = state_of(&db, job);
            assert_eq!((item.state, item.done), (AutoState::Done, item.total));
        }

        // Everything is answered: going through again asks for nothing.
        fake.calls.store(0, Ordering::SeqCst);
        follow(&db, "flow-book", Entry::default());
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, "pregloss").state, AutoState::Done);
        assert_eq!(fake.calls.load(Ordering::SeqCst), 1, "the search vectors alone");
    }

    #[tokio::test]
    async fn a_book_an_older_version_called_ready_gets_only_its_gaps_filled() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(ANSWER, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        follow(&db, "flow-book", Entry::default());
        run_until_finished(app.handle(), "flow-book").await;
        let gap = |sql: &str| db.conn.lock().unwrap().execute(sql, []).unwrap();
        assert_eq!(
            gap("DELETE FROM pregloss_cache WHERE rowid = (SELECT MAX(rowid) FROM pregloss_cache)"),
            1
        );
        // As 4.3.0 wrote it: everything done, and no word of the gap.
        let old = |whole_book| Entry {
            whole_book,
            done: WHOLE_BOOK_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        };
        let calls = fake.calls.load(Ordering::SeqCst);

        follow(&db, "flow-book", old(false));
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(fake.calls.load(Ordering::SeqCst), calls, "not asked for by hand");

        follow(&db, "flow-book", old(true));
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(fake.calls.load(Ordering::SeqCst), calls + 1);
        assert_eq!(state_of(&db, "pregloss").state, AutoState::Done);

        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(fake.calls.load(Ordering::SeqCst), calls + 1, "checked once");
    }

    #[tokio::test]
    async fn a_ready_book_that_cannot_be_read_any_more_stays_ready() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (directory, db, app) = flow_book(Arc::clone(&fake)).await;
        std::fs::remove_file(directory.path().join("books/book.epub")).unwrap();
        difficulty(&db, "flow-book", "done");
        follow(
            &db,
            "flow-book",
            Entry {
                whole_book: true,
                done: WHOLE_BOOK_JOBS.iter().map(|job| job.to_string()).collect(),
                ..Entry::default()
            },
        );
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(statuses(&db)[0].state, AutoState::Done);
        assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_run_that_did_not_look_for_gaps_does_not_say_it_did() {
        let _turn = context::lock_context_run_for_test().await;
        let (_directory, db, app) = flow_book(Arc::new(Fake::default())).await;
        let earlier = Entry {
            done: ALL_JOBS.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        };
        follow(&db, "flow-book", earlier.clone());
        // Asked for by hand while the earlier run is under way.
        queue_whole_book_inner(&db, &["flow-book".to_string()]).unwrap();
        let secrets = app.state::<Secrets>().inner().clone();
        run_reading_aids(app.handle(), &db, &secrets, "flow-book", &earlier)
            .await
            .unwrap();
        assert!(!read_ledger(&db.reader())["flow-book"].gaps_checked);
    }

    /// 「整理整本书」, with the other jobs done.
    fn press(db: &Db) {
        queue_whole_book_inner(db, &["flow-book".to_string()]).unwrap();
        update_ledger(db, |ledger| {
            let entry = ledger.get_mut("flow-book").unwrap();
            WHOLE_BOOK_JOBS[..6].iter().for_each(|job| entry.finish(job));
            entry.gaps_checked = true;
        })
        .unwrap();
    }

    fn listed(db: &Db) -> bool {
        let list = statuses(db);
        list[0].items.iter().any(|item| item.job == RELATIONS_JOB)
    }

    fn switch(db: &Db, on: bool) {
        crate::commands::auto_analysis::set_enabled_inner(db, RELATIONS_JOB, on).unwrap();
    }

    #[tokio::test]
    async fn relationships_are_collected_only_when_the_whole_book_is_asked_for_with_them_on() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(NO_TIES, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let calls = || fake.calls.swap(0, Ordering::SeqCst);
        let switch = |on| switch(&db, on);
        let press = || press(&db);
        let listed = || listed(&db);

        // As the version before wrote it: prepared, and no word of the job.
        let prepared = Entry {
            whole_book: true,
            gaps_checked: true,
            done: WHOLE_BOOK_JOBS[..6].iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        };
        follow(&db, "flow-book", prepared);
        run_until_finished(app.handle(), "flow-book").await;
        assert!(calls() == 0 && !listed());

        // Asked for with the switch off: turning it on later starts nothing.
        switch(false);
        press();
        switch(true);
        run_until_finished(app.handle(), "flow-book").await;
        assert!(calls() == 0 && !listed());

        press();
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Queued);
        fake.mode.store(BABBLE, Ordering::SeqCst);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Retrying);
        let passages = calls();
        assert!(passages > 0);

        fake.mode.store(NO_TIES, Ordering::SeqCst);
        time_passes(&db);
        run_until_finished(app.handle(), "flow-book").await;
        let item = state_of(&db, RELATIONS_JOB);
        assert_eq!(item.state, AutoState::Done, "{:?}", item.error);
        assert_eq!(calls(), passages);

        // Asked for again once the index was made anew: taken up, and paid for already.
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM book_relation_passages", [])
            .unwrap();
        press();
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
        let kept: i64 = db
            .reader()
            .query_row("SELECT COUNT(*) FROM book_relation_passages", [], |row| row.get(0))
            .unwrap();
        assert!(calls() == 0 && kept > 0);
    }

    #[tokio::test]
    async fn an_index_made_anew_during_a_run_brings_the_relationships_back() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(NO_TIES_REFUSE_ONE, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let passages = || -> i64 {
            let count = "SELECT COUNT(*) FROM book_relation_passages WHERE state = 'done'";
            db.reader().query_row(count, [], |row| row.get(0)).unwrap()
        };
        press(&db);
        let meanwhile = async {
            while fake.calls.load(Ordering::SeqCst) < 2 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            let gone = "DELETE FROM book_index_state; DELETE FROM book_chunks;";
            db.conn.lock().unwrap().execute_batch(gone).unwrap();
        };
        tokio::join!(run_until_finished(app.handle(), "flow-book"), meanwhile);
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Retrying);
        assert_eq!(passages(), 0);

        fake.mode.store(NO_TIES, Ordering::SeqCst);
        fake.calls.store(0, Ordering::SeqCst);
        time_passes(&db);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
        // The second chapter's answer was on file; only the refused one is asked for.
        assert_eq!((passages(), fake.calls.load(Ordering::SeqCst)), (2, 1));
    }

    #[tokio::test]
    async fn an_index_made_anew_after_the_job_brings_the_relationships_back_once() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        // One chapter answered; one refused, and in the end given up.
        fake.mode.store(NO_TIES_REFUSE_ONE, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let calls = || fake.calls.swap(0, Ordering::SeqCst);
        let passages = || -> i64 {
            let count = "SELECT COUNT(*) FROM book_relation_passages";
            db.reader().query_row(count, [], |row| row.get(0)).unwrap()
        };
        let rebuild = || {
            let gone = "DELETE FROM book_index_state; DELETE FROM book_chunks;";
            db.conn.lock().unwrap().execute_batch(gone).unwrap();
            index::ensure_index(&db, "flow-book").unwrap();
        };
        let reopened = || reopen_relations(&db, "flow-book").unwrap();
        let mark = |mark: Option<&str>| {
            let mark = mark.map(str::to_string);
            let set = |ledger: &mut Ledger| {
                ledger.get_mut("flow-book").unwrap().relations_index = mark.clone();
            };
            update_ledger(&db, set).unwrap();
        };
        press(&db);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Skipped);
        assert_eq!((calls(), passages(), reopened()), (2, 2, false));

        for finished_by_an_older_version in [false, false, true] {
            rebuild();
            if finished_by_an_older_version {
                mark(None);
            }
            assert_eq!((passages(), reopened()), (0, true));
            run_until_finished(app.handle(), "flow-book").await;
            assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
            assert_eq!((calls(), passages(), reopened()), (0, 2, false));
        }

        // Finished by an older version, and nothing gone: looked at once.
        mark(None);
        assert!(!reopened());
        assert!(read_ledger(&db.reader())["flow-book"].relations_index.is_some());

        // A passage no service answered for is given up without a word on
        // file: missing, but nothing to open the job again for.
        let unasked = "DELETE FROM book_relation_passages WHERE state = 'failed'";
        db.conn.lock().unwrap().execute(unasked, []).unwrap();
        assert!(!reopened());

        // Not with the switch off, and not for an order taken back.
        rebuild();
        switch(&db, false);
        assert!(!reopened());
        switch(&db, true);
        assert!(!reopened());
    }

    #[tokio::test]
    async fn pressing_again_while_the_rows_come_back_is_not_lost() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        // The first chapter is refused, the second answers slowly.
        fake.mode.store(NO_TIES_REFUSE_ONE, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let calls = || fake.calls.swap(0, Ordering::SeqCst);
        press(&db);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(calls(), 2);

        // The second chapter's answer is gone, so that bringing the rows back
        // takes one request, and there is a time to press in.
        let gone = "DELETE FROM book_index_state; DELETE FROM book_chunks;
                    DELETE FROM ai_result_cache WHERE kind = 'relations' AND output = 'NONE';";
        db.conn.lock().unwrap().execute_batch(gone).unwrap();
        index::ensure_index(&db, "flow-book").unwrap();
        assert!(reopen_relations(&db, "flow-book").unwrap());
        let meanwhile = async {
            while fake.calls.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            press(&db);
        };
        tokio::join!(run_until_finished(app.handle(), "flow-book"), meanwhile);
        assert_eq!(calls(), 1);
        let settled = || read_ledger(&db.reader())["flow-book"].has_done(RELATIONS_JOB);
        assert!(!settled());

        // The turn the press queued: only the refused chapter is asked again.
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(calls(), 1);
        assert!(settled());
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(calls(), 0);
    }

    #[tokio::test]
    async fn another_text_is_not_paid_for_without_being_asked_for() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(NO_TIES, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        press(&db);
        run_until_finished(app.handle(), "flow-book").await;
        fake.calls.store(0, Ordering::SeqCst);

        // No answer on file is about any of its passages.
        let gone = "DELETE FROM book_index_state; DELETE FROM book_chunks;
                    UPDATE ai_result_cache SET input_sha256 = 'of the old text ' || rowid;";
        db.conn.lock().unwrap().execute_batch(gone).unwrap();
        index::ensure_index(&db, "flow-book").unwrap();
        on_index_ready(app.handle(), &db, "flow-book");
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
        assert_eq!(fake.calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn switching_the_relationships_off_takes_the_order_back() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let calls = || fake.calls.swap(0, Ordering::SeqCst);

        // While it waits for its turn, and while it waits for its next try.
        press(&db);
        for mode in [NO_TIES, BABBLE] {
            fake.mode.store(mode, Ordering::SeqCst);
            if mode == BABBLE {
                run_until_finished(app.handle(), "flow-book").await;
                assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Retrying);
                assert!(calls() > 0);
            }
            switch(&db, false);
            assert!(!listed(&db));
            switch(&db, true);
            run_until_finished(app.handle(), "flow-book").await;
            assert!(calls() == 0 && !listed(&db));
            press(&db);
        }
    }

    #[tokio::test]
    async fn pressing_again_during_a_run_pays_for_nothing_twice() {
        let _turn = context::lock_context_run_for_test().await;
        let mut paid = Vec::new();
        for again in [false, true] {
            let fake = Arc::new(Fake::default());
            fake.mode.store(NO_TIES_SLOWLY, Ordering::SeqCst);
            let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
            press(&db);
            let meanwhile = async {
                while again && fake.calls.load(Ordering::SeqCst) == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                if again {
                    press(&db);
                }
            };
            tokio::join!(run_until_finished(app.handle(), "flow-book"), meanwhile);
            assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
            paid.push(fake.calls.load(Ordering::SeqCst));
        }
        assert!(paid[0] > 0);
        assert_eq!(paid[0], paid[1]);
    }

    #[tokio::test]
    async fn an_order_made_during_a_run_whose_own_was_taken_back_stands() {
        let _turn = context::lock_context_run_for_test().await;
        for again in [false, true] {
            let fake = Arc::new(Fake::default());
            fake.mode.store(NO_TIES_SLOWLY, Ordering::SeqCst);
            let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
            press(&db);
            let meanwhile = async {
                while fake.calls.load(Ordering::SeqCst) == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
                switch(&db, false);
                switch(&db, true);
                if again {
                    press(&db);
                }
            };
            tokio::join!(run_until_finished(app.handle(), "flow-book"), meanwhile);
            assert_eq!(listed(&db), again);
            let entry = read_ledger(&db.reader()).remove("flow-book").unwrap();
            assert!(!entry.has_done(RELATIONS_JOB) && !entry.partial.contains_key(RELATIONS_JOB));
            if again {
                assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Queued);
                run_until_finished(app.handle(), "flow-book").await;
                assert_eq!(state_of(&db, RELATIONS_JOB).state, AutoState::Done);
            }
        }
    }

    #[tokio::test]
    async fn a_chapter_without_a_summary_is_skipped_and_later_the_only_one_asked_for() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(REFUSE_CHAPTER_TWO, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        // Its requests are not the ones counted here.
        crate::commands::auto_analysis::set_enabled_inner(&db, RELATIONS_JOB, false).unwrap();
        let entry = |done: &[&str]| Entry {
            whole_book: true,
            done: done.iter().map(|job| job.to_string()).collect(),
            ..Entry::default()
        };
        follow(&db, "flow-book", entry(&WHOLE_BOOK_JOBS[..4]));
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, SUMMARY_JOB).state, AutoState::Skipped);
        let overview = summarize::load_book_overview(&db, "flow-book").unwrap();
        assert_eq!(overview.unwrap().sections.len(), 1, "no opening lines instead");

        fake.mode.store(ANSWER, Ordering::SeqCst);
        fake.calls.store(0, Ordering::SeqCst);
        queue_whole_book_inner(&db, &["flow-book".to_string()]).unwrap();
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, SUMMARY_JOB).state, AutoState::Done);
        assert_eq!(fake.calls.load(Ordering::SeqCst), 3, "chapter, overview, aliases");

        // As 4.3.0 left a chapter past its limit: the opening lines, done.
        let last = book_text(&db).pop().unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE book_summaries SET content = ?1 WHERE scope = 'section' AND section_index = ?2",
                params![summarize::short_section_summary(&last), last[0].section_index],
            )
            .unwrap();
        follow(&db, "flow-book", entry(&WHOLE_BOOK_JOBS));
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, SUMMARY_JOB).state, AutoState::Done);
        let overview = summarize::load_book_overview(&db, "flow-book").unwrap().unwrap();
        assert!(overview.sections.iter().all(|section| !section.content.starts_with("Chapter")));
    }

    /// The chunks of `flow-book`, chapter by chapter.
    fn book_text(db: &Db) -> Vec<Vec<summarize::SummaryChunk>> {
        let conn = db.reader();
        let mut statement = conn
            .prepare(
                "SELECT section_index, text FROM book_chunks ORDER BY section_index, chunk_index",
            )
            .unwrap();
        let chunks: Vec<_> = statement
            .query_map([], |row| {
                Ok(summarize::SummaryChunk {
                    section_index: row.get(0)?,
                    section_title: None,
                    text: row.get(1)?,
                    token_estimate: 0,
                })
            })
            .unwrap()
            .map(Result::unwrap)
            .collect();
        chunks
            .chunk_by(|a, b| a.section_index == b.section_index)
            .map(<[_]>::to_vec)
            .collect()
    }

    #[tokio::test]
    async fn a_book_removed_during_a_summary_run_is_not_read_on() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(ANSWER, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let secrets = app.state::<Secrets>().inner().clone();
        index::ensure_index(&db, "flow-book").unwrap();
        // The first saved chapter takes the book with it.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER gone AFTER INSERT ON ai_result_cache
                 BEGIN DELETE FROM book_index_state; END;",
            )
            .unwrap();
        let result = summarize::generate_book_summaries(
            app.handle(), &db, &secrets, "flow-book", "run", summarize::Run::Fill,
        )
        .await;
        assert!(result.is_err());
        assert_eq!(fake.calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn what_a_broken_off_summary_run_wrote_is_kept_and_not_paid_for_again() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let secrets = app.state::<Secrets>().inner().clone();
        index::ensure_index(&db, "flow-book").unwrap();
        let run = async |mode: u8| {
            // A key the reader has put right.
            db.conn
                .lock()
                .unwrap()
                .execute_batch(
                    "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
                     UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
                )
                .unwrap();
            fake.mode.store(mode, Ordering::SeqCst);
            fake.calls.store(0, Ordering::SeqCst);
            let result = summarize::generate_book_summaries(
                app.handle(), &db, &secrets, "flow-book", "run", summarize::Run::Rewrite { overwrite_edited: false },
            )
            .await;
            (result, fake.calls.load(Ordering::SeqCst))
        };
        let chapters = || -> i64 {
            db.reader()
                .query_row(
                    "SELECT COUNT(*) FROM book_summaries WHERE scope = 'section'",
                    [],
                    |row| row.get(0),
                )
                .unwrap()
        };

        assert!(run(REFUSE_OVERVIEW).await.0.is_err());
        assert_eq!(chapters(), 2);
        let (result, calls) = run(ANSWER).await;
        assert!(result.unwrap().is_none());
        assert_eq!(calls, 1, "only the overview");

        // Written anew by hand, and the key goes half way.
        assert!(run(KEY_GONE_AT_CHAPTER_TWO).await.0.is_err());
        assert!(summarize::unfinished(&db.reader(), "flow-book").unwrap());
        assert_eq!(run(ANSWER).await.1, 2, "the second chapter and the overview");
        assert!(!summarize::unfinished(&db.reader(), "flow-book").unwrap());
        assert_eq!(run(ANSWER).await.1, 3, "a new rewrite asks for all of it");

        // A key gone half way, then another language: all of it is new.
        assert!(run(KEY_GONE_AT_CHAPTER_TWO).await.0.is_err());
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('language', 'zh')",
                [],
            )
            .unwrap();
        assert_eq!(run(ANSWER).await.1, 3);

        // One chapter filled in, but no overview of it: that is still to do.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "DELETE FROM ai_result_cache;
                 DELETE FROM book_summaries WHERE scope = 'section' AND section_index = (
                     SELECT MAX(section_index) FROM book_chunks);",
            )
            .unwrap();
        assert!(run(REFUSE_OVERVIEW).await.0.is_err());
        assert_eq!(chapters(), 2);
        assert!(summarize::unfinished(&db.reader(), "flow-book").unwrap());
        assert_eq!(run(ANSWER).await.1, 1, "only the overview");
        assert!(!summarize::unfinished(&db.reader(), "flow-book").unwrap());

        // A chapter that fails keeps its summary, and the caller hears of it.
        let (result, _) = run(REFUSE_CHAPTER_TWO).await;
        assert!(result.unwrap().is_some());
        assert_eq!(chapters(), 2);
    }

    /// Synced rows are stamped by a clock that can be ahead of the device's.
    #[tokio::test]
    async fn a_rewrite_asks_for_all_of_it_when_the_sync_clock_is_ahead() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let secrets = app.state::<Secrets>().inner().clone();
        index::ensure_index(&db, "flow-book").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO _sync_clock (id, last_ts) VALUES (1, ?1)",
                params![crate::time::now_ms() + 3_600_000],
            )
            .unwrap();
        let run = async |mode: u8| {
            db.conn
                .lock()
                .unwrap()
                .execute_batch(
                    "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL;
                     UPDATE ai_profiles SET state = 'active', cooldown_until = NULL;",
                )
                .unwrap();
            fake.mode.store(mode, Ordering::SeqCst);
            fake.calls.store(0, Ordering::SeqCst);
            let result = summarize::generate_book_summaries(
                app.handle(), &db, &secrets, "flow-book", "run", summarize::Run::Rewrite { overwrite_edited: false },
            )
            .await;
            (result.is_ok(), fake.calls.load(Ordering::SeqCst))
        };

        assert_eq!(run(ANSWER).await, (true, 3));
        assert_eq!(run(ANSWER).await, (true, 3), "a rewrite asks for all of it");
        assert!(!run(KEY_GONE_AT_CHAPTER_TWO).await.0);
        assert_eq!(run(ANSWER).await, (true, 2), "the second chapter and the overview");

        // The rows alone do not say the first chapter is written: its answer does.
        assert!(!run(KEY_GONE_AT_CHAPTER_TWO).await.0);
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE book_summaries SET updated_at = 1", [])
            .unwrap();
        assert_eq!(run(ANSWER).await, (true, 2), "nothing is paid for twice");

        // 4.3.0 broke off with the first chapter answered, and noted a time the
        // older chapters are later than: only the answer counts.
        assert!(!run(KEY_GONE_AT_CHAPTER_TWO).await.0);
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "UPDATE book_summaries SET updated_at = 9000000000000;
                 UPDATE settings SET value = SUBSTR(value, 2) WHERE key LIKE 'summary_rewrite_%';",
            )
            .unwrap();
        assert_eq!(run(ANSWER).await, (true, 2), "the second chapter and the overview");
        assert!(!summarize::unfinished(&db.reader(), "flow-book").unwrap());
    }

    #[tokio::test]
    async fn summaries_nobody_asked_for_follow_the_reader_and_a_run_by_hand_does_the_rest() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(ANSWER, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let secrets = app.state::<Secrets>().inner().clone();
        index::ensure_index(&db, "flow-book").unwrap();
        // Ten chapters: the second one eight times more.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8)
                 INSERT INTO book_chunks (id, book_id, chunk_index, section_index, text, snippet,
                     token_estimate, created_at)
                 SELECT id || '-' || i, book_id, chunk_index + i * 1000, section_index + i,
                     text || i, snippet, token_estimate, 0
                 FROM book_chunks, n WHERE section_index = (SELECT MAX(section_index) FROM book_chunks);",
            )
            .unwrap();
        let read_to = |cfi: &str| {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET current_cfi = ?1", params![cfi])
                .unwrap();
        };
        let due = || {
            summarize::get_book_ai_state(&db, "flow-book")
                .unwrap()
                .summaries_due
        };
        let run = async |what: summarize::Run| {
            fake.calls.store(0, Ordering::SeqCst);
            summarize::generate_book_summaries(
                app.handle(), &db, &secrets, "flow-book", "run", what,
            )
            .await
            .unwrap();
            fake.calls.load(Ordering::SeqCst)
        };

        let follow = || summarize::Run::Follow(summarize::Turn::now("flow-book").unwrap());
        read_to("epubcfi(/6/2!/4/2:0)");
        assert_eq!(run(follow()).await, 5, "the first four chapters, the overview");
        assert_eq!(due(), None);
        assert_eq!(run(follow()).await, 0, "nothing new, no new overview");
        read_to("epubcfi(/6/8!/4/2:0)");
        assert_eq!(due(), Some(3));
        assert_eq!(run(follow()).await, 4, "three more, the overview");
        // Seven chapters are written, three of them read: with the spoiler
        // guard on, a discussion gets those three and no overview.
        let resolution =
            crate::ai::grounding::spoiler::resolve_cutoff(&db, "flow-book").unwrap();
        let seen = summarize::load_section_overview_before_current(
            &db,
            "flow-book",
            resolution.cutoff.unwrap(),
        )
        .unwrap()
        .unwrap();
        assert_eq!(seen.content, "");
        let chapters: Vec<_> = seen.sections.iter().map(|one| one.section_index).collect();
        assert_eq!(chapters, [0, 1, 2]);
        assert_eq!(due(), None);
        assert!(summarize::unfinished(&db.reader(), "flow-book").unwrap());
        // A rewrite broken off in another language is not begun again unasked.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, '5 xx of-old')",
                params![summarize::rewrite_key("flow-book")],
            )
            .unwrap();
        assert_eq!(run(follow()).await, 0, "answers on file will do");
        fake.calls.store(0, Ordering::SeqCst);
        // Two at once: the second finds everything written, and one nobody
        // asked for does not begin.
        let (one, two, turn) = tokio::join!(
            summarize::generate_book_summaries(
                app.handle(), &db, &secrets, "flow-book", "one", summarize::Run::Fill,
            ),
            summarize::generate_book_summaries(
                app.handle(), &db, &secrets, "flow-book", "two", summarize::Run::Fill,
            ),
            async { summarize::Turn::now("flow-book").is_none() },
        );
        assert!(one.unwrap().is_none() && two.unwrap().is_none() && turn);
        assert_eq!(fake.calls.load(Ordering::SeqCst), 4, "the last three, the overview");
        assert!(!summarize::unfinished(&db.reader(), "flow-book").unwrap());

        // A rewrite 4.3.0 left with every chapter answered: following the
        // reader keeps the answers for the chapters further on.
        fake.mode.store(REFUSE_OVERVIEW, Ordering::SeqCst);
        let rewrite = summarize::Run::Rewrite { overwrite_edited: false };
        assert!(summarize::generate_book_summaries(
            app.handle(), &db, &secrets, "flow-book", "run", rewrite,
        )
        .await
        .is_err());
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE settings SET value = SUBSTR(value, 2) WHERE key = ?1",
                params![summarize::rewrite_key("flow-book")],
            )
            .unwrap();
        fake.mode.store(ANSWER, Ordering::SeqCst);
        assert_eq!(run(follow()).await, 1, "only the overview");
        assert!(summarize::unfinished(&db.reader(), "flow-book").unwrap());
        assert_eq!(run(summarize::Run::Fill).await, 0, "nothing is paid for twice");
        assert!(!summarize::unfinished(&db.reader(), "flow-book").unwrap());

        // A new version words its requests differently, so no answer on file
        // matches any more: a book whose summaries are written asks nothing.
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM ai_result_cache", [])
            .unwrap();
        assert_eq!(run(follow()).await, 0, "written summaries stand");
        assert_eq!(run(summarize::Run::Fill).await, 0, "written summaries stand");
    }

    #[tokio::test]
    async fn one_part_of_the_aliases_failing_is_later_the_only_one_asked_for() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        index::ensure_index(&db, "flow-book").unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for section in 0..3 {
                conn.execute(
                    "INSERT INTO book_summaries (id, book_id, scope, section_index, content, language,
                         source_sha256, created_at, updated_at, user_edited)
                     VALUES (?1, 'flow-book', 'section', ?1, ?2, 'en', 'x', 1, 1, 0)",
                    params![
                        section,
                        format!("Chapter {}, paragraph 0. {}", section + 1, "word ".repeat(9_000))
                    ],
                )
                .unwrap();
            }
        }
        let run = async |mode: u8| {
            fake.mode.store(mode, Ordering::SeqCst);
            fake.calls.store(0, Ordering::SeqCst);
            let secrets = app.state::<Secrets>();
            let result =
                aliases::complete_person_aliases(app.handle(), &db, &secrets, "flow-book").await;
            (result.is_ok(), fake.calls.load(Ordering::SeqCst))
        };
        assert_eq!(run(REFUSE_CHAPTER_TWO).await, (false, 3), "the third is asked for too");
        assert_eq!(run(ANSWER).await, (true, 1));
        assert_eq!(run(ANSWER).await, (true, 0));
    }

    #[tokio::test]
    async fn aliases_wait_for_summaries_that_are_to_be_tried_again() {
        let _turn = context::lock_context_run_for_test().await;
        let fake = Arc::new(Fake::default());
        fake.mode.store(ANSWER, Ordering::SeqCst);
        let (_directory, db, app) = flow_book(Arc::clone(&fake)).await;
        let retry = Retry {
            tries: 1,
            at: crate::time::now_ms() + 60_000,
            error: "x".to_string(),
        };
        let entry = Entry {
            whole_book: true,
            gaps_checked: true,
            done: WHOLE_BOOK_JOBS[..4].iter().map(|job| job.to_string()).collect(),
            retry: [(SUMMARY_JOB.to_string(), retry)].into(),
            ..Entry::default()
        };
        follow(&db, "flow-book", entry);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, aliases::JOB_ID).state, AutoState::Queued);
        time_passes(&db);
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, SUMMARY_JOB).state, AutoState::Done);
        assert_eq!(state_of(&db, aliases::JOB_ID).state, AutoState::Done);

        // Nor are they made while the reader has something to put right first,
        // unless the summaries came from somewhere else.
        let stopped = || {
            update_ledger(&db, |ledger| {
                let entry = ledger.get_mut("flow-book").unwrap();
                entry.done.retain(|job| job != SUMMARY_JOB && job != aliases::JOB_ID);
                entry.failed.insert(SUMMARY_JOB.to_string(), "x".to_string());
            })
            .unwrap();
        };
        stopped();
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, aliases::JOB_ID).state, AutoState::Done);
        stopped();
        db.conn
            .lock()
            .unwrap()
            .execute("DELETE FROM book_summaries", [])
            .unwrap();
        run_until_finished(app.handle(), "flow-book").await;
        assert_eq!(state_of(&db, aliases::JOB_ID).state, AutoState::Queued);
    }
}
