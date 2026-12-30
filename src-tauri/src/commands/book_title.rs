//! Clean a book's title when the reader asks for 「整理整本书」: a file often
//! calls itself 「书名：宣传语【畅销百万册】」, and the shelf should say 书名.
//!
//! The rule is "replace only when sure, otherwise leave it". What tells one
//! book from another cannot be listed in code (「权力的游戏」 looks just like a
//! slogan), so the title changes only when three things agree:
//!
//! 1. A model sorts the title's numbered pieces and is sure (`propose`). It
//!    never writes a title: the new one is the old one with pieces taken out
//!    (`without`), so it cannot translate, correct or complete.
//! 2. No removed piece counts a volume or names an edition (`is_numbered`).
//!    This is the only wording the code knows. Do not grow it: a case it
//!    misses belongs in the prompts.
//! 3. Asked separately, without seeing the first answer, the model finds no
//!    removed piece that could tell the book from another (`confirms`).
//!
//! Only a title nobody has written since the book came in is changed
//! (`untouched_clock`), so putting the old title back also sticks. The old
//! title is kept in `books.original_title` on this device.
//!
//! Where nobody can tell whether a title was edited (`TitleClock`), the shorter
//! one is only kept as a suggestion that Edit Info offers (`Suggestion`).

use std::ops::Range;

use rusqlite::{params, Connection, OptionalExtension, Transaction};

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::ai::ChatMessage;
use super::books::normalize_book_title;
use crate::ai::router::{self, AiRequestPurpose, AiRetryMode};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::events::EventBody;
use crate::sync::writer::SyncWriter;

/// The calls' tag in `ai_usage_records.feature`, and the ledger's mark that
/// this book's title has been handled.
pub const JOB_ID: &str = "book_title";

/// Only a stop for a runaway answer; a reply itself is under 300 tokens.
const MAX_TOKENS: u32 = 2_000;

/// Longer than any real title: not worth asking about.
const MAX_TITLE_CHARS: usize = 300;

const SORT_PROMPT: &str = include_str!("book_title/sort_prompt.txt");
const CHECK_PROMPT: &str = include_str!("book_title/check_prompt.txt");

const REMOVABLE: [&str; 4] = ["praise", "describes", "label", "author"];
const OPEN: &str = "【[（(《〈「『〔";
const CLOSE: &str = "】]）)》〉」』〕";
const LOOSE: &str = "：:｜|—–_，；-";

fn is_cjk(character: char) -> bool {
    matches!(character, '\u{3400}'..='\u{9fff}' | '\u{3040}'..='\u{30ff}' | '\u{ac00}'..='\u{d7af}')
}

/// Where the pieces are that a title can lose. English words are never pieces
/// of their own: only punctuation, or a space beside a Chinese character, ends
/// one. A work named inside brackets (「电视剧《天道》原著」) ends none, and a
/// country mark stays with its name (「[英]道金斯」).
fn spans(title: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    let mut start = 0;
    let mut open = 0usize;
    for (position, character) in title.char_indices() {
        let end = position + character.len_utf8();
        let before = title[..position].chars().next_back();
        let after = title[end..].chars().next();
        let both = |test: fn(char) -> bool| before.is_some_and(test) && after.is_some_and(test);
        let either = |test: fn(char) -> bool| before.is_some_and(test) || after.is_some_and(test);
        let ends = match character {
            ':' => !both(|c| c.is_ascii_digit()),
            '-' => both(char::is_whitespace) || either(is_cjk),
            c if c.is_whitespace() => {
                let left = title[..position].trim_end().chars().next_back();
                let right = title[end..].trim_start().chars().next();
                left.is_some_and(is_cjk) || right.is_some_and(is_cjk)
            }
            '《' | '》' => open == 0,
            c => OPEN.contains(c) || CLOSE.contains(c) || LOOSE.contains(c),
        };
        if ends && !"《》".contains(character) {
            if OPEN.contains(character) {
                open += 1;
            } else if CLOSE.contains(character) {
                open = open.saturating_sub(1);
                let mut mark = title[start..position].chars();
                let one = mark.next().filter(|c| is_cjk(*c) && !is_count(*c));
                let opened = title[..start].chars().next_back();
                if one.is_some()
                    && mark.next().is_none()
                    && opened.is_some_and(|c| is_pair(c, character))
                    && after.is_some_and(is_cjk)
                {
                    start -= opened.map_or(0, char::len_utf8);
                    continue;
                }
            }
        }
        if ends {
            found.push(start..position);
            start = end;
        }
    }
    found.push(start..title.len());
    found
        .into_iter()
        .map(|span| {
            let piece = &title[span.clone()];
            let start = span.start + piece.len() - piece.trim_start().len();
            start..start + piece.trim().len()
        })
        .filter(|span| !span.is_empty())
        .collect()
}

fn pieces(title: &str) -> Vec<&str> {
    spans(title).into_iter().map(|span| &title[span]).collect()
}

/// The title inside 《》, when those marks wrap all of it.
fn unwrapped(title: &str) -> Option<&str> {
    let inner = title.trim().strip_prefix('《')?.strip_suffix('》')?.trim();
    (!inner.is_empty() && !inner.contains(['《', '》'])).then_some(inner)
}

/// `title` with the pieces at `gone` taken out, together with the brackets and
/// separators that only served them. `None` when that would leave a bracket
/// open or change what stays.
fn without(title: &str, gone: &[usize]) -> Option<String> {
    let spans = spans(title);
    let mut left = String::new();
    let mut from = 0;
    for &index in gone {
        let span = spans.get(index)?;
        left.push_str(title.get(from..span.start)?);
        from = span.end;
        left = close_gap(&left, title, &mut from)?;
    }
    left.push_str(&title[from..]);
    let new = left.trim_matches(|c: char| c.is_whitespace() || LOOSE.contains(c));
    let new = unwrapped(new).unwrap_or(new);

    let mut kept: Vec<&str> = pieces(title);
    let mut index = 0;
    kept.retain(|_| {
        index += 1;
        !gone.contains(&(index - 1))
    });
    // 「2001」 without "A Space Odyssey" names nothing.
    let whole = pieces(new) == kept && is_balanced(new);
    (whole && new.chars().any(char::is_alphabetic)).then(|| new.to_string())
}

fn is_pair(open: char, close: char) -> bool {
    let place = |set: &str, side| set.chars().position(|c| c == side);
    place(OPEN, open).is_some_and(|at| place(CLOSE, close) == Some(at))
}

fn is_balanced(title: &str) -> bool {
    let mut open = Vec::new();
    title.chars().all(|c| {
        if OPEN.contains(c) {
            open.push(c);
        }
        !CLOSE.contains(c) || open.pop().is_some_and(|before| is_pair(before, c))
    }) && open.is_empty()
}

/// Join what stands before and after a removed piece. Moves `from` past what
/// is dropped on the right.
fn close_gap(left: &str, title: &str, from: &mut usize) -> Option<String> {
    let mut left = left.trim_end();
    loop {
        let right = title[*from..].trim_start();
        let after = right.chars().next();
        let before = left.chars().next_back();
        let is = |side: Option<char>, set: &str| side.is_some_and(|c| set.contains(c));
        let skip = |c: Option<char>| title.len() - right.len() + c.map_or(0, char::len_utf8);
        let shorter = before.map_or(left, |c| left[..left.len() - c.len_utf8()].trim_end());
        if is(before, OPEN) {
            if is(after, LOOSE) {
                *from = skip(after);
            } else if is(after, CLOSE) {
                if !is_pair(before?, after?) {
                    return None;
                }
                left = shorter;
                *from = skip(after);
            } else {
                *from = skip(None);
                return after.map(|_| left.to_string());
            }
        } else if is(before, LOOSE) {
            left = shorter;
        } else if before.is_none() {
            if is(after, CLOSE) {
                return None;
            }
            *from = skip(None);
            if !is(after, LOOSE) {
                return Some(String::new());
            }
            *from = skip(after);
        } else if after.is_none() || is(after, CLOSE) || is(after, LOOSE) || is(after, OPEN) {
            return Some(left.to_string());
        } else {
            *from = skip(None);
            return Some(format!("{left} "));
        }
    }
}

fn is_figure(c: char) -> bool {
    c.is_ascii_digit() || matches!(c, '０'..='９' | 'Ⅰ'..='ⅿ')
}

fn is_count(c: char) -> bool {
    is_figure(c) || "零一二三四五六七八九十百两上中下".contains(c)
}

/// Whether a piece counts a volume or names an edition: 第二部, 全3册, 卷上,
/// 修订版, Book Two, 2nd Edition, 「某某 2」, "Something II".
fn is_numbered(piece: &str) -> bool {
    const COUNTS: [&str; 13] = [
        "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "first",
        "second", "third",
    ];
    let chars: Vec<char> = piece.chars().collect();
    let unit = |c: char| "卷册冊部集季辑輯篇编編".contains(c);
    if chars.iter().all(|c| is_count(*c))
        || chars
            .windows(2)
            .any(|pair| unit(pair[0]) && is_count(pair[1]) || is_count(pair[0]) && unit(pair[1]))
        || piece.replace("出版", "").contains('版')
    {
        return true;
    }

    let lower = piece.to_lowercase();
    let words: Vec<&str> = lower
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    let roman = |word: &str| word.chars().all(|c| matches!(c, 'i' | 'v' | 'x'));
    let counted = |word: &str| {
        word.chars().all(|c| c.is_ascii_digit()) || roman(word) || COUNTS.contains(&word)
    };
    let part = |word: &str| {
        let word = word.trim_end_matches('s');
        ["volume", "vol", "book", "part", "season", "episode"].contains(&word)
    };
    if words.contains(&"edition")
        || words
            .windows(2)
            .any(|pair| part(pair[0]) && counted(pair[1]) || counted(pair[0]) && part(pair[1]))
    {
        return true;
    }
    // A small number at the end reads as a volume, but 「豆瓣9.5」 is a rating.
    let digits = chars.iter().rev().take_while(|c| is_figure(**c)).count();
    let mut before = chars.iter().rev().skip(digits);
    let rating = before.next() == Some(&'.') && before.next().is_some_and(char::is_ascii_digit);
    (1..=3).contains(&digits) && !rating || words.last().is_some_and(|word| roman(word))
}

/// A shorter title, not yet checked by the second question.
#[derive(Debug, PartialEq)]
struct Proposal {
    title: String,
    removed: Vec<String>,
}

/// The JSON object in a model's reply, whatever stands around it.
fn parse<T: DeserializeOwned>(reply: &str) -> Option<T> {
    let json = reply.get(reply.find('{')?..=reply.rfind('}')?)?;
    serde_json::from_str(json).ok()
}

/// A reply that is no answer (a refusal in words, a piece left out): the title
/// may be asked about again, unlike one the model answered "leave it" for.
fn unreadable() -> AppError {
    AppError::Other("BOOK_TITLE_REPLY_UNREADABLE".to_string())
}

/// Read the answer to the first question (`sort_messages`).
fn propose(title: &str, reply: &str) -> AppResult<Option<Proposal>> {
    #[derive(Deserialize)]
    struct Sorted {
        n: usize,
        kind: String,
    }
    #[derive(Deserialize)]
    struct Reply {
        pieces: Vec<Sorted>,
        sure: bool,
    }
    let reply: Reply = parse(reply).ok_or_else(unreadable)?;
    let pieces = pieces(title);
    let in_order = reply.pieces.iter().map(|piece| piece.n);
    if !in_order.eq(1..=pieces.len()) {
        return Err(unreadable());
    }
    if !reply.sure || !reply.pieces.iter().any(|piece| piece.kind == "name") {
        return Ok(None);
    }
    let gone: Vec<usize> = reply
        .pieces
        .iter()
        .filter(|piece| REMOVABLE.contains(&piece.kind.as_str()))
        .map(|piece| piece.n - 1)
        .collect();
    if gone.is_empty() || gone.iter().any(|&index| is_numbered(pieces[index])) {
        return Ok(None);
    }
    Ok(without(title, &gone).map(|title| Proposal {
        title,
        removed: gone.iter().map(|&at| pieces[at].to_string()).collect(),
    }))
}

/// Read the answer to the second question (`check_messages`): true only when
/// it says of every removed piece that it tells no books apart.
fn confirms(proposal: &Proposal, reply: &str) -> AppResult<bool> {
    #[derive(Deserialize)]
    struct Answer {
        n: usize,
        apart: bool,
    }
    #[derive(Deserialize)]
    struct Reply {
        answers: Vec<Answer>,
    }
    let reply: Reply = parse(reply).ok_or_else(unreadable)?;
    let in_order = reply.answers.iter().map(|answer| answer.n);
    if !in_order.eq(1..=proposal.removed.len()) {
        return Err(unreadable());
    }
    Ok(reply.answers.iter().all(|answer| !answer.apart))
}

fn numbered_list<S: AsRef<str>>(pieces: &[S]) -> Vec<serde_json::Value> {
    let numbered = pieces.iter().enumerate();
    numbered
        .map(|(index, piece)| json!({ "n": index + 1, "text": piece.as_ref() }))
        .collect()
}

fn ask(prompt: &str, data: serde_json::Value) -> Vec<ChatMessage> {
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: prompt.to_string(),
        },
        ChatMessage {
            role: "user".to_string(),
            content: data.to_string(),
        },
    ]
}

fn sort_messages(title: &str, author: &str, language: Option<&str>) -> Vec<ChatMessage> {
    let pieces = numbered_list(&pieces(title));
    let data = json!({ "title": title, "author": author, "language": language, "pieces": pieces });
    ask(SORT_PROMPT, data)
}

fn check_messages(title: &str, author: &str, proposal: &Proposal) -> Vec<ChatMessage> {
    let removed = numbered_list(&proposal.removed);
    let data =
        json!({ "title": title, "author": author, "short": proposal.title, "removed": removed });
    ask(CHECK_PROMPT, data)
}

/// The title the book came with, when the shelf shows another one: what
/// 「恢复原书名」 puts back. Known only on the device that imported or cleaned it.
#[tauri::command(async)]
pub fn original_book_title(book_id: String, db: State<'_, Db>) -> AppResult<Option<String>> {
    original_title(&db.reader(), &book_id)
}

fn original_title(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    let titles: Option<(Option<String>, String)> = conn
        .query_row(
            "SELECT original_title, title FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    // The dialog saves a title without the spaces around it.
    Ok(titles.and_then(|(original, title)| {
        let original = original?.trim().to_string();
        (!original.is_empty() && original != title.trim()).then_some(original)
    }))
}

/// Before a reader's title is written: when it is the suggested one, keep the
/// long title as the original, as cleaning does (`replace_title`), so it can
/// be put back and the same file still finds its book on import.
pub(crate) fn keep_original(conn: &Connection, book_id: &str, new: &str) -> AppResult<()> {
    if let Some(made) = read_suggestion(conn, book_id)? {
        if made.short == new {
            conn.execute(
                "UPDATE books SET original_title = title
                 WHERE id = ?1 AND title = ?2 AND original_title IS NULL",
                params![book_id, made.title],
            )?;
        }
    }
    Ok(())
}

/// How long an import may take between dating the book and storing it.
const IMPORT_MS: i64 = 60_000;

/// The clock of a title that shows no edit since the book came in.
struct TitleClock {
    at: i64,
    /// It dates from the import, so there was no edit. Otherwise nobody can
    /// tell, and the title may only get a suggestion.
    from_import: bool,
}

/// `None` when somebody has written the title.
///
/// Every field clock of a book starts at one shared stamp, and no write stamps
/// the title together with the page count, description or cover, so a clock
/// that still matches one of those has not moved. Migration 077 set the clocks
/// of older books from the whole row, which hides an earlier edit, here or on
/// a device that has not synced it yet: only a clock that also dates from the
/// import is proof. The title must be the one the file came with where that is
/// known. Anything else unclear counts as edited.
fn title_clock(conn: &Connection, book_id: &str) -> AppResult<Option<TitleClock>> {
    Ok(conn
        .query_row(
            "SELECT t.updated_at, abs(t.updated_at - b.created_at) <= ?2
             FROM book_field_clocks t JOIN books b ON b.id = t.book_id
             WHERE t.book_id = ?1 AND t.field = 'title'
               AND COALESCE(b.original_title, b.title) = b.title
               AND EXISTS (SELECT 1 FROM book_field_clocks o
                    WHERE o.book_id = t.book_id AND o.updated_at = t.updated_at
                      AND o.updated_by_device = t.updated_by_device
                      AND o.field IN ('pages', 'description', 'cover_path'))",
            params![book_id, IMPORT_MS],
            |row| {
                Ok(TitleClock {
                    at: row.get(0)?,
                    from_import: row.get(1)?,
                })
            },
        )
        .optional()?)
}

/// The title's clock, if nobody has written the title since the book came in.
fn untouched_clock(conn: &Connection, book_id: &str) -> AppResult<Option<i64>> {
    let clock = title_clock(conn, book_id)?;
    Ok(clock
        .filter(|clock| clock.from_import)
        .map(|clock| clock.at))
}

/// Device-local setting with a book's `Suggestion`. Not on the sync whitelist;
/// goes with the book (`merge::cascade_delete_book`).
pub(crate) fn suggestion_key(book_id: &str) -> String {
    format!("book_title_suggestion_{book_id}")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Suggestion {
    /// The title it was made for: it says nothing about another one.
    title: String,
    short: String,
}

fn read_suggestion(conn: &Connection, book_id: &str) -> AppResult<Option<Suggestion>> {
    let value: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![suggestion_key(book_id)],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

fn save_suggestion(db: &Db, book_id: &str, suggestion: &Suggestion) -> AppResult<()> {
    let value =
        serde_json::to_string(suggestion).map_err(|error| AppError::Other(error.to_string()))?;
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    // The book may have been removed while the model ran.
    conn.execute(
        "INSERT INTO settings (key, value)
         SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM books WHERE id = ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![suggestion_key(book_id), value, book_id],
    )?;
    Ok(())
}

/// The shorter title Edit Info offers for a book whose title was left alone
/// because it may have been edited.
#[tauri::command(async)]
pub fn suggested_book_title(book_id: String, db: State<'_, Db>) -> AppResult<Option<String>> {
    suggested_title(&db.reader(), &book_id)
}

/// Not offered once the title has been written, which includes a reader who
/// took the suggestion and then went back.
fn suggested_title(conn: &Connection, book_id: &str) -> AppResult<Option<String>> {
    let Some(Suggestion { title, short }) = read_suggestion(conn, book_id)? else {
        return Ok(None);
    };
    let current: Option<String> = conn
        .query_row(
            "SELECT title FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?;
    let fits = current.as_ref() == Some(&title)
        && title_clock(conn, book_id)?.is_some()
        && !taken(conn, book_id, &title, &short)?;
    Ok(fits.then_some(short))
}

/// Whether another book on the shelf goes by `new`, alone or as one piece of
/// its title: beside 「三体：死神永生」, 「三体」 would no longer say which book
/// this is. A second copy of this same book does not count.
fn taken(conn: &Connection, book_id: &str, old: &str, new: &str) -> AppResult<bool> {
    let wanted = normalize_book_title(new);
    if wanted.is_none() {
        return Ok(true);
    }
    let before = normalize_book_title(old);
    let mut statement =
        conn.prepare("SELECT title, COALESCE(original_title, '') FROM books WHERE id != ?1")?;
    let mut rows = statement.query(params![book_id])?;
    while let Some(row) = rows.next()? {
        let (title, original): (String, String) = (row.get(0)?, row.get(1)?);
        let copy = [&title, &original]
            .iter()
            .any(|name| normalize_book_title(name) == before);
        let named = std::iter::once(title.as_str()).chain(pieces(&title));
        if !copy && named.map(normalize_book_title).any(|name| name == wanted) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Write the new title, unless the title moved while the model was thinking.
///
/// The write is stamped just after the title's birth, not now: any edit a
/// person made, even one on another device that has not arrived yet, is later
/// and wins.
fn replace_title(
    db: &Db,
    sync: &SyncWriter,
    book_id: &str,
    old: &str,
    new: &str,
) -> AppResult<bool> {
    let stamp = |tx: &Transaction, now: i64| {
        Ok(untouched_clock(tx, book_id)?.map_or(now, |clock| clock.saturating_add(1)))
    };
    sync.with_stamped_tx(db, stamp, |tx, _, events| {
        if untouched_clock(tx, book_id)?.is_none() || taken(tx, book_id, old, new)? {
            return Ok(false);
        }
        // The clocks move with the event (`book_fields::stamp_local_event`).
        let changed = tx.execute(
            "UPDATE books SET title = ?1, original_title = ?2 WHERE id = ?3 AND title = ?2",
            params![new, old, book_id],
        )?;
        if changed == 0 {
            return Ok(false);
        }
        events.push(EventBody::BookMetadataSet {
            book: book_id.to_string(),
            field: "title".into(),
            value: serde_json::Value::String(new.to_string()),
        });
        Ok(true)
    })
}

/// Look at one book's title once. `Err` means the model gave no answer and the
/// title may be tried again; every `Ok` is a final answer.
pub async fn clean_title<R: Runtime>(app: &AppHandle<R>, book_id: &str) -> AppResult<()> {
    let db = app.state::<Db>().inner().clone();
    let (clock, title, author, language): (TitleClock, String, String, Option<String>) = {
        let conn = db.reader();
        let Some(clock) = title_clock(&conn, book_id)? else {
            return Ok(());
        };
        conn.query_row(
            "SELECT title, author, language FROM books WHERE id = ?1",
            params![book_id],
            |row| Ok((clock, row.get(0)?, row.get(1)?, row.get(2)?)),
        )?
    };
    if title.chars().count() > MAX_TITLE_CHARS {
        return Ok(());
    }
    let new = if pieces(&title).len() > 1 {
        let sorted = answer(
            app,
            &db,
            &sort_messages(&title, &author, language.as_deref()),
        )
        .await?;
        let Some(proposal) = propose(&title, &sorted)? else {
            return Ok(());
        };
        // Known already: no need for the second question.
        if taken(&db.reader(), book_id, &title, &proposal.title)? {
            return Ok(());
        }
        let check = check_messages(&title, &author, &proposal);
        let checked = crate::ai::pause::go_through(answer(app, &db, &check)).await?;
        confirms(&proposal, &checked)?.then_some(proposal.title)
    } else {
        // Nothing to take out but the marks around it: no model needed.
        unwrapped(&title).map(str::to_string)
    };
    let Some(new) = new else { return Ok(()) };
    if !clock.from_import {
        return save_suggestion(&db, book_id, &Suggestion { title, short: new });
    }
    if replace_title(&db, &app.state::<SyncWriter>(), book_id, &title, &new)? {
        let _ = app.emit(
            "book-metadata-changed",
            json!({ "id": book_id, "title": new, "author": author }),
        );
    }
    Ok(())
}

async fn answer<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    messages: &[ChatMessage],
) -> AppResult<String> {
    let secrets = app.state::<Secrets>().inner().clone();
    let completion = router::complete_with_failover(
        app,
        db,
        &secrets,
        messages,
        Some(MAX_TOKENS),
        AiRequestPurpose::BackgroundAnalysis,
        AiRetryMode::Automatic,
        None,
        None,
        "user",
        JOB_ID,
    )
    .await?;
    Ok(completion.text)
}

#[cfg(test)]
mod tests;
