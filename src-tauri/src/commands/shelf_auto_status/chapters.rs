//! 「整理这本书」 for some chapters of a book rather than all of it.
//!
//! Chapter by chapter: the reading aids, the passage locators and the
//! summary; the overview once, after the last. The people and their
//! relationships need the whole book and are left out.
//!
//! Which chapters were asked for and which are ready is one local setting per
//! book, not part of the ledger. A job in the ledger's `done` stands for the
//! whole book, so chapters noted there would keep 「整理整本书」 from doing the
//! rest; and an older version, which knows nothing of chapters, would read a
//! ledger entry as a book to be prepared as a whole.
//!
//! The search vectors are left to the index manager and to opening the book:
//! bringing them up to date sends off whatever of the whole book lacks one.
//!
//! What was paid for is not asked for again: each part looks at its own cache.

use std::collections::BTreeSet;

use super::*;

mod numbering;
pub(super) mod status;

const PREFIX: &str = "shelf_chapters_";

/// The two jobs an order is made of, as its `Entry` has them.
pub(super) const CHAPTERS: &str = "chapters";
pub(super) const OVERVIEW: &str = "overview";

/// The setting that holds a book's chapters. Deleted with the book.
pub(crate) fn key(book_id: &str) -> String {
    format!("{PREFIX}{book_id}")
}

/// Chapters are section indexes (`extract::SectionText`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Chapters {
    /// The text the indexes belong to. Of another text nothing here holds.
    pub(super) text: String,
    /// Chapters with nothing missing.
    #[serde(default)]
    pub(super) ready: BTreeSet<i64>,
    /// The chapters of the last order, those that are ready by now included.
    #[serde(default)]
    pub(super) asked: BTreeSet<i64>,
    /// How that order stands: tries, waits and stops go by the ledger's rules.
    #[serde(default)]
    pub(super) order: Entry,
    /// Another for every order, so that a pass knows its own when it ends.
    #[serde(default)]
    id: String,
}

impl Chapters {
    fn new_order(&mut self) {
        self.order = Entry::default();
        self.id = uuid::Uuid::new_v4().to_string();
    }

    /// Not at its end, whatever keeps it from that.
    fn open(&self) -> bool {
        !self.asked.is_empty()
            && [CHAPTERS, OVERVIEW].iter().any(|job| !self.order.has_done(job))
    }

    /// Still to be gone on with by itself.
    pub(super) fn unfinished(&self) -> bool {
        self.open() && !self.order.paused && self.order.failed.is_empty()
    }
}

pub(super) fn read(conn: &Connection, book_id: &str) -> AppResult<Option<Chapters>> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key(book_id)],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

fn write(conn: &Connection, book_id: &str, chapters: &Chapters) -> AppResult<()> {
    let value =
        serde_json::to_string(chapters).map_err(|error| AppError::Other(error.to_string()))?;
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = ?2",
        params![key(book_id), value],
    )?;
    Ok(())
}

/// Read, change and write a book's chapters under the write lock. `None` when
/// it has none: a book deleted meanwhile does not get them back.
pub(super) fn update<T>(
    db: &Db,
    book_id: &str,
    change: impl FnOnce(&mut Chapters) -> T,
) -> AppResult<Option<T>> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let Some(mut chapters) = read(&conn, book_id)? else {
        return Ok(None);
    };
    let before = chapters.clone();
    let result = change(&mut chapters);
    if chapters != before {
        write(&conn, book_id, &chapters)?;
    }
    Ok(Some(result))
}

/// The text the book's index was made from, once that is ready.
fn indexed_text(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT source_sha256 FROM book_index_state WHERE book_id = ?1 AND status = 'ready'",
            params![book_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten()
        .filter(|text| !text.is_empty()))
}

/// The whole book was asked for, and every chapter is part of it. Not while it
/// rests.
fn in_whole_book(conn: &Connection, book_id: &str) -> bool {
    read_ledger(conn).get(book_id).is_some_and(|entry| entry.whole_book && !entry.paused)
}

/// Ask for `sections`; whether there is anything to do. Chapters that are
/// ready are passed over, and an order that is not at its end is added to.
/// `sections` reads them from the index that the order is then noted for.
pub(super) fn ask(
    db: &Db,
    book_id: &str,
    sections: impl FnOnce(&Connection) -> AppResult<Vec<i64>>,
) -> AppResult<bool> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if in_whole_book(&conn, book_id) || !background_chosen(&conn) {
        return Ok(false);
    }
    let text = indexed_text(&conn, book_id)?
        .ok_or_else(|| AppError::Other("AI_INDEX_NOT_READY".to_string()))?;
    let mut chapters = read(&conn, book_id)?
        .filter(|chapters| chapters.text == text)
        .unwrap_or_else(|| Chapters {
            text,
            ..Chapters::default()
        });
    let in_book = conn
        .prepare("SELECT DISTINCT section_index FROM book_chunks WHERE book_id = ?1")?
        .query_map(params![book_id], |row| row.get(0))?
        .collect::<Result<BTreeSet<i64>, _>>()?;
    let wanted: Vec<i64> = sections(&conn)?
        .into_iter()
        .filter(|section| in_book.contains(section) && !chapters.ready.contains(section))
        .collect();
    if wanted.is_empty() {
        return Ok(false);
    }
    // What the reader paused is not started by asking for something else.
    if chapters.order.has_done(CHAPTERS) || chapters.order.paused {
        chapters.asked.clear();
    }
    chapters.asked.extend(wanted);
    chapters.new_order();
    write(&conn, book_id, &chapters)?;
    Ok(true)
}

/// What the menu says about a book, in the numbers of `numbering`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterChoice {
    /// The numbers are pages, not chapters.
    pub pages: bool,
    /// The last number. With less than two there is no range to choose.
    pub count: i64,
    /// Where 「接着往后」 begins: the first chapter from the one being read on
    /// that is neither ready nor being prepared. `None` when none is left.
    pub next: Option<i64>,
}

pub(super) fn choice(conn: &Connection, book_id: &str) -> AppResult<ChapterChoice> {
    let Some(text) = indexed_text(conn, book_id)? else {
        return Ok(ChapterChoice { pages: false, count: 0, next: None });
    };
    let (numbers, pages) = numbering::of_book(conn, book_id)?;
    let noted = read(conn, book_id)?.filter(|noted| noted.text == text).unwrap_or_default();
    let taken = |section: &i64| {
        noted.ready.contains(section) || (noted.unfinished() && noted.asked.contains(section))
    };
    let reading = numbering::number_at(&numbers, pages, spoiler::reading_section(conn, book_id)?);
    let count = numbers.len() as i64;
    let left = |number: &i64| !numbers[*number as usize - 1].iter().all(taken);
    let next = (reading..=count).find(left).filter(|_| !in_whole_book(conn, book_id));
    Ok(ChapterChoice { pages, count, next })
}

/// For the menu 「整理这本书」. A book that is not indexed has no chapters yet.
#[tauri::command(async)]
pub fn get_book_chapter_choice(book_id: String, db: State<'_, Db>) -> AppResult<ChapterChoice> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    choice(&db.reader(), &book_id)
}

/// The sections of the numbers `first` to `last`.
pub(super) fn sections_of(conn: &Connection, book_id: &str, first: i64, last: i64) -> AppResult<Vec<i64>> {
    let (numbers, _) = numbering::of_book(conn, book_id)?;
    let numbered = numbers.into_iter().zip(1..);
    let asked = numbered.filter(|(_, number)| (first..=last).contains(number));
    Ok(asked.flat_map(|(sections, _)| sections).collect())
}

/// Prepare the chapters `first` to `last` of a book, as `numbering` counts
/// them. Whether anything was left to do for them.
#[tauri::command(async)]
pub fn prepare_book_chapters(
    book_id: String,
    first: i64,
    last: i64,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<bool> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    // Not indexed yet, or by a run that could not read the file's hash.
    if indexed_text(&db.reader(), &book_id)?.is_none() {
        index::ensure_index(&db, &book_id)?;
    }
    let asked = ask(&db, &book_id, |conn| sections_of(conn, &book_id, first, last))?;
    if asked {
        push(&app, book_id);
    }
    Ok(asked)
}

/// The whole book was asked for, and does what is left of the order. The
/// chapters that are ready stay noted.
pub(super) fn take_over(db: &Db, book_id: &str) -> AppResult<()> {
    update(db, book_id, |chapters| {
        chapters.asked.clear();
        chapters.new_order();
    })?;
    Ok(())
}

/// 「重试」, and 「继续」 (`paused_too`): whether the order has anything to take up
/// again.
pub(super) fn try_again(db: &Db, book_id: &str, paused_too: bool) -> AppResult<bool> {
    let again = update(db, book_id, |chapters| {
        let order = &chapters.order;
        let whole = order.partial.is_empty() && order.has_done(CHAPTERS) && order.has_done(OVERVIEW);
        if chapters.asked.is_empty() || whole || (order.paused && !paused_too) {
            return false;
        }
        chapters.new_order();
        true
    })?;
    Ok(again.unwrap_or(false))
}

/// The books that have chapters noted.
fn books(conn: &Connection) -> AppResult<Vec<String>> {
    let mut statement =
        conn.prepare("SELECT id FROM books WHERE ?1 || id IN (SELECT key FROM settings)")?;
    let books = statement
        .query_map(params![PREFIX], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    Ok(books)
}

/// The books whose order is to be gone on with at launch.
pub(super) fn unfinished(db: &Db) -> AppResult<Vec<String>> {
    let conn = db.reader();
    if !background_chosen(&conn) {
        return Ok(Vec::new());
    }
    let mut unfinished = Vec::new();
    for book_id in books(&conn)? {
        if read(&conn, &book_id)?.is_some_and(|chapters| chapters.unfinished()) {
            unfinished.push(book_id);
        }
    }
    Ok(unfinished)
}

/// Whether the book has an order that is not at its end. One for a text that
/// was replaced since is no order any more.
pub(super) fn has_open(conn: &Connection, book_id: &str) -> AppResult<bool> {
    let text = indexed_text(conn, book_id)?;
    let ours = |chapters: &Chapters| text.as_ref().is_none_or(|text| *text == chapters.text);
    Ok(read(conn, book_id)?.is_some_and(|chapters| chapters.open() && ours(&chapters)))
}

/// 「暂停」: whether there was anything to pause.
pub(super) fn rest(db: &Db, book_id: &str) -> AppResult<bool> {
    let rests = update(db, book_id, |chapters| {
        let open = chapters.unfinished();
        chapters.order.paused |= open;
        open
    })?;
    Ok(rests.unwrap_or(false))
}

pub(super) fn next_try(conn: &Connection, book_id: &str) -> Option<i64> {
    let chapters = read(conn, book_id).ok().flatten()?;
    if chapters.order.paused {
        return None;
    }
    chapters.order.retry.values().map(|retry| retry.at).min()
}

/// The book's text could not be indexed: the order stops until 「重试」.
pub(super) fn cannot_be_read(db: &Db, book_id: &str) -> AppResult<()> {
    update(db, book_id, |chapters| {
        if chapters.unfinished() {
            let error = "AI_INDEX_NOT_READY".to_string();
            chapters.order.retry.clear();
            chapters.order.failed.insert(CHAPTERS.to_string(), error);
        }
    })?;
    Ok(())
}

/// Go on with the book's order. `None` when it never had one. The index must
/// be ready.
pub(super) async fn run<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
) -> AppResult<Option<Ran>> {
    let Some(chapters) = read(&db.reader(), book_id)? else {
        return Ok(None);
    };
    if chapters.asked.is_empty() || chapters.order.paused {
        return Ok(Some(Ran::Finished));
    }
    // The whole book was asked for, and the app closed before it took over.
    let whole_book = read_ledger(&db.reader())
        .get(book_id)
        .is_some_and(|entry| entry.whole_book && !entry.paused);
    if whole_book {
        take_over(db, book_id)?;
        return Ok(Some(Ran::Finished));
    }
    match indexed_text(&db.reader(), book_id)? {
        Some(text) if text == chapters.text => {}
        // Nobody asked to pay for another text.
        Some(_) => {
            take_over(db, book_id)?;
            return Ok(Some(Ran::Finished));
        }
        None => return Ok(Some(Ran::NotReady)),
    }
    if chapters.order.is_due(CHAPTERS, crate::time::now_ms()) {
        if let Ran::NotReady = run_chapters(app, db, secrets, book_id, &chapters).await? {
            return Ok(Some(Ran::NotReady));
        }
    }
    let due = standing(&db.reader(), book_id, &chapters)?.is_some_and(|now| {
        now.order.has_done(CHAPTERS) && now.order.is_due(OVERVIEW, crate::time::now_ms())
    });
    if !due {
        // The text was replaced meanwhile: the next turn takes the order back.
        let replaced = read(&db.reader(), book_id)?
            .is_some_and(|now| now.id == chapters.id && !now.asked.is_empty())
            && standing(&db.reader(), book_id, &chapters)?.is_none();
        return Ok(Some(if replaced { Ran::NotReady } else { Ran::Finished }));
    }
    let run = summarize::Run::Overview;
    let error = summaries(app, db, secrets, book_id, run)
        .await
        .unwrap_or_else(Some);
    let pass = Pass {
        missing: error.is_some(),
        wrote: false,
        error,
    };
    end_pass(db, book_id, &chapters, OVERVIEW, |_| pass)?;
    emit(app, book_id);
    Ok(Some(Ran::Finished))
}

/// The order as it is now, unless it rests, `ours` was replaced or taken
/// back, or the book has another text: nobody asked to pay for that one.
fn standing(conn: &Connection, book_id: &str, ours: &Chapters) -> AppResult<Option<Chapters>> {
    let now = read(conn, book_id)?
        .filter(|now| now.id == ours.id && !now.asked.is_empty() && !now.order.paused);
    Ok(match now {
        Some(now) if indexed_text(conn, book_id)?.as_ref() == Some(&now.text) => Some(now),
        _ => None,
    })
}

/// Write down what a pass came to, if its order still stands.
pub(super) fn end_pass(
    db: &Db,
    book_id: &str,
    ours: &Chapters,
    job: &str,
    pass: impl FnOnce(&Chapters) -> Pass,
) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    if let Some(mut now) = standing(&conn, book_id, ours)? {
        let pass = pass(&now);
        if pass.cut_short() {
            return Ok(());
        }
        settle(&mut now.order, job, &pass, crate::time::now_ms());
        write(&conn, book_id, &now)?;
    }
    Ok(())
}

async fn summaries<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    run: summarize::Run,
) -> AppResult<Option<AppError>> {
    let request_id = format!("chapter-summary-{book_id}");
    let run = summarize::generate_book_summaries(app, db, secrets, book_id, &request_id, run);
    Box::pin(run).await
}

/// What a chapter, or a pass over the order, came to so far.
#[derive(Default)]
struct Tally {
    missing: bool,
    /// Another try may mend some of what is missing.
    again: bool,
    wrote: bool,
    error: Option<AppError>,
}

impl Tally {
    /// Of several failures, one that another try may mend is the one to keep.
    fn failed(&mut self, error: Option<AppError>) {
        self.missing = true;
        let refused = error.as_ref().is_some_and(|error| remedy(error) == Remedy::Skip);
        if !refused || !self.again {
            self.error = error;
        }
        self.again |= !refused;
    }

    fn add(&mut self, chapter: Tally) {
        self.wrote |= chapter.wrote;
        if chapter.missing {
            self.failed(chapter.error);
        }
    }
}

enum End {
    /// Through all its parts; `Tally::missing` says whether they are whole.
    Through,
    /// Every other chapter would end the same way.
    Halt,
    /// Not now: another run holds the passage locators' one slot, or the
    /// order no longer stands.
    Leave,
}

/// One pass over the chapters that are not ready, in the book's order.
async fn run_chapters<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    ours: &Chapters,
) -> AppResult<Ran> {
    use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};

    let language: Option<String> = db.reader().query_row(
        "SELECT language FROM books WHERE id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    let jobs: Vec<&str> = READING_JOBS
        .into_iter()
        .filter(|job| fits_language(job, language.as_deref()))
        .collect();
    let mut tally = Tally::default();
    let source = resolve_readable_source(db, book_id).and_then(|source| match source {
        BookSource::Ready(source) => extract_source_text(db, book_id, &source),
        _ => Err(AppError::Other("AI_INDEX_NOT_READY".to_string())),
    });
    let mut broke_off = source.is_err();
    let sections = source.unwrap_or_else(|error| {
        tally.failed(Some(error));
        Vec::new()
    });
    let calls = CallFailures::default();
    let mut tried = BTreeSet::new();
    let mut failed_in_a_row = 0;
    let mut looked = false;
    loop {
        let next = standing(&db.reader(), book_id, ours)?.and_then(|now| {
            let mut left = now.asked.difference(&now.ready);
            left.find(|section| !broke_off && !tried.contains(*section)).copied()
        });
        with_runner(|runner| runner.section = next);
        let Some(section) = next else {
            end_pass(db, book_id, ours, CHAPTERS, |now| Pass {
                missing: !now.asked.is_subset(&now.ready),
                wrote: tally.wrote,
                error: tally.error.take(),
            })?;
            emit(app, book_id);
            return Ok(Ran::Finished);
        };
        emit(app, book_id);
        let text_of = sections.iter().filter(|one| one.section_index == section);
        let text_of: Vec<SectionText> = text_of.cloned().collect();
        if !looked && jobs.contains(&pregloss::JOB_ID) {
            looked = true;
            crate::sync::ai_notes::lookup::look_first(app, db, book_id).await;
        }
        let mut chapter = Tally::default();
        let end = Box::pin(run_chapter(
            app, db, secrets, book_id, ours, section, &text_of, &jobs, &calls, !tally.missing,
            &mut chapter,
        ))
        .await?;
        let refused = chapter.error.as_ref().is_some_and(|error| remedy(error) == Remedy::Skip);
        let whole = !chapter.missing;
        tally.add(chapter);
        match end {
            End::Through if whole => {
                failed_in_a_row = 0;
                let conn = db
                    .conn
                    .lock()
                    .map_err(|error| AppError::Other(error.to_string()))?;
                // Ready is ready, whatever became of the order meanwhile.
                let same = indexed_text(&conn, book_id)?.as_ref() == Some(&ours.text);
                let now = read(&conn, book_id)?.filter(|now| same && now.text == ours.text);
                if let Some(mut now) = now {
                    now.ready.insert(section);
                    write(&conn, book_id, &now)?;
                }
            }
            // A refused passage says nothing about the next chapter.
            End::Through if refused => {}
            End::Through => {
                failed_in_a_row += 1;
                broke_off = failed_in_a_row >= SECTION_FAILURE_BUDGET;
            }
            End::Halt => broke_off = true,
            End::Leave => return Ok(Ran::NotReady),
        }
        tried.insert(section);
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_chapter<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    ours: &Chapters,
    section: i64,
    text: &[SectionText],
    jobs: &[&str],
    calls: &CallFailures,
    nothing_failed: bool,
    tally: &mut Tally,
) -> AppResult<End> {
    let stands = || Ok::<_, AppError>(standing(&db.reader(), book_id, ours)?.is_some());
    for job in jobs {
        if !stands()? {
            return Ok(End::Leave);
        }
        let part = aid_chunks(job, text);
        let gaps = || Ok::<_, AppError>(in_all(&aid_gaps(db, book_id, job, &part)?).0);
        let before = gaps()?;
        let Some((_, chunks)) = part.first().filter(|_| before > 0) else {
            continue;
        };
        let hint = if *job == weave::JOB_ID {
            weave::vocab_hint(&db.reader())?
        } else {
            Vec::new()
        };
        let settings = answer_settings(db, job);
        let filled =
            fill_aid(app, db, secrets, calls, book_id, job, section, chunks, &hint).await;
        let after = gaps()?;
        // Filed under settings the reader has changed since: not a gap.
        if after == 0 || (filled.error.is_none() && answer_settings(db, job) != settings) {
            tally.wrote = true;
            continue;
        }
        tally.wrote |= after < before;
        tally.failed(filled.error);
        if filled.halt {
            return Ok(End::Halt);
        }
    }

    let locators_on =
        || crate::commands::auto_analysis::is_enabled(&db.reader(), context::JOB_ID);
    let gaps = || -> AppResult<i64> {
        Ok(db.reader().query_row(
            "SELECT COUNT(*) - COUNT(context_line) FROM book_chunks
             WHERE book_id = ?1 AND section_index = ?2",
            params![book_id, section],
            |row| row.get(0),
        )?)
    };
    let before = gaps()?;
    if before > 0 && locators_on() {
        while context::running_book().is_some() {
            // Coming back to the chapter would ask again at once for what
            // failed: then the wait is here.
            if nothing_failed && !tally.missing {
                return Ok(End::Leave);
            }
            tokio::time::sleep(NOT_READY_RETRY).await;
            if !stands()? {
                return Ok(End::Leave);
            }
        }
        if !stands()? {
            return Ok(End::Leave);
        }
        let outcome =
            context::ensure_section_context_lines(app, db, secrets, book_id, section).await;
        let after = gaps()?;
        tally.wrote |= after < before;
        let halt = outcome.is_err();
        let error = outcome.unwrap_or_else(Some);
        if after > 0 && error.is_some() {
            tally.failed(error);
            if halt {
                return Ok(End::Halt);
            }
        } else if after > 0 && locators_on() {
            // Another run got in first.
            if nothing_failed && !tally.missing {
                return Ok(End::Leave);
            }
            tally.failed(None);
            return Ok(End::Halt);
        }
    }

    let unwritten = || -> AppResult<bool> {
        Ok(summarize::missing_sections(&db.reader(), book_id)?.contains(&section))
    };
    if !stands()? {
        return Ok(End::Leave);
    }
    if unwritten()? {
        let answers = || paid::count(&db.reader(), book_id, paid::Kind::Summary);
        let before = answers()?;
        let run = summarize::Run::Chapter(section);
        let outcome = summaries(app, db, secrets, book_id, run).await;
        tally.wrote |= answers()? > before;
        let halt = outcome.is_err();
        if unwritten()? {
            tally.failed(outcome.unwrap_or_else(Some));
            if halt {
                return Ok(End::Halt);
            }
        }
    }
    Ok(End::Through)
}
