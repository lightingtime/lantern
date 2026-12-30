//! What the shelf says about a book of which only some chapters were asked
//! for. In the numbers of `numbering`, never in sections.

use super::*;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterStatus {
    /// The numbers are pages, not chapters.
    pub pages: bool,
    /// How many the book has, and how many of them are ready. All numbers are
    /// 0 and all runs empty while the book has no index to count by.
    pub count: i64,
    pub ready: i64,
    /// Those that are ready: first and last of each run.
    pub ready_ranges: Vec<[i64; 2]>,
    /// The last order, how many it is and how many of them are ready. Empty
    /// when the whole book took it over.
    pub asked_ranges: Vec<[i64; 2]>,
    pub total: i64,
    pub done: i64,
    /// The one being worked on.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<i64>,
    /// Where 「接着往后」 begins, as in `ChapterChoice`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<i64>,
    /// What stopped the order, or keeps it waiting.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// First and last of each run of `numbers`, which go up.
fn runs(numbers: &[i64]) -> Vec<[i64; 2]> {
    let mut runs: Vec<[i64; 2]> = Vec::new();
    for number in numbers {
        match runs.last_mut().filter(|run| run[1] + 1 == *number) {
            Some(run) => run[1] = *number,
            None => runs.push([*number, *number]),
        }
    }
    runs
}

/// `None` when there is nothing to say, or when it is the whole book that
/// speaks: it does as soon as it was asked for, unless it rests and an order
/// is open. That one speaks although it rests too, because 「继续」 is for it
/// first (`take_up`).
fn status_of(
    conn: &Connection,
    book_id: &str,
    whole_book: Option<&Entry>,
    runner: &RunnerView,
) -> AppResult<Option<ShelfAutoStatus>> {
    let Some(noted) = read(conn, book_id)? else {
        return Ok(None);
    };
    let order = &noted.order;
    if whole_book.is_some_and(|whole_book| !whole_book.paused || !noted.open())
        || (noted.asked.is_empty() && noted.ready.is_empty())
    {
        return Ok(None);
    }
    let text = indexed_text(conn, book_id)?;
    let countable = text.is_some();
    // Of another text nothing here holds. Without an index an order that is
    // still open has its state to tell, and one at its end has nothing.
    if text.map_or(!noted.open(), |text| text != noted.text) {
        return Ok(None);
    }
    let ChapterChoice { pages, count, next } = choice(conn, book_id)?;
    // An index in the making has only part of the chapters.
    let numbers = if countable { numbering::of_book(conn, book_id)?.0 } else { Vec::new() };
    let of = |wanted: &dyn Fn(&Vec<i64>) -> bool| -> Vec<i64> {
        let numbered = numbers.iter().zip(1..).filter(|(number, _)| wanted(number));
        numbered.map(|(_, number)| number).collect()
    };
    // A page without text is not something that was done.
    let is_ready = |number: &Vec<i64>| {
        !number.is_empty() && number.iter().all(|section| noted.ready.contains(section))
    };
    let is_asked = |number: &Vec<i64>| number.iter().any(|section| noted.asked.contains(section));
    let ready = of(&is_ready);
    let asked = of(&is_asked);
    let running = runner.current.as_deref() == Some(book_id);
    let failed = order.failed.values().next();
    let retry = order.retry.values().next();
    let state = if order.paused {
        AutoState::Queued
    } else if failed.is_some() {
        AutoState::Failed
    } else if noted.unfinished() && running && countable {
        AutoState::Running
    } else if retry.is_some() {
        AutoState::Retrying
    } else if noted.unfinished() {
        AutoState::Queued
    } else {
        AutoState::Done
    };
    let current = runner.section.filter(|_| state == AutoState::Running);
    let chapters = ChapterStatus {
        pages,
        count,
        ready: ready.len() as i64,
        ready_ranges: runs(&ready),
        asked_ranges: runs(&asked),
        total: asked.len() as i64,
        done: of(&|number| is_asked(number) && is_ready(number)).len() as i64,
        current: current.and_then(|section| of(&|number| number.contains(&section)).first().copied()),
        next,
        error: failed.or(retry.map(|retry| &retry.error)).cloned(),
    };
    Ok(Some(ShelfAutoStatus {
        book_id: book_id.to_string(),
        state,
        items: Vec::new(),
        whole_book: false,
        paused: order.paused,
        chapters: Some(chapters),
    }))
}

/// Put what is to be said about chapters into `statuses`, in place of what
/// the ledger says about the same book.
pub(in super::super) fn add_to(
    statuses: &mut Vec<ShelfAutoStatus>,
    conn: &Connection,
    book_ids: Option<&[String]>,
    runner: &RunnerView,
) -> AppResult<()> {
    if !background_chosen(conn) {
        return Ok(());
    }
    let ledger = read_ledger(conn);
    for book_id in books(conn)? {
        if book_ids.is_some_and(|ids| !ids.contains(&book_id)) {
            continue;
        }
        let whole_book = ledger.get(&book_id).filter(|entry| entry.whole_book);
        if let Some(status) = status_of(conn, &book_id, whole_book, runner)? {
            statuses.retain(|status| status.book_id != book_id);
            statuses.push(status);
        }
    }
    Ok(())
}
