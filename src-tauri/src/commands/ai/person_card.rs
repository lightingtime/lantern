//! The character card: what is on file about a person or term the reader
//! pressed. No request is made here; `person_intro` makes the card's only one.
//!
//! Who is what to whom comes from `grounding::relations`, already saved with
//! the place each row was read from. Everything here is cut at the reader's
//! position before a word of it is shown or sent.

use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use tauri::{AppHandle, State};

use super::person_intro::{self, PersonIntro};
use crate::ai::grounding::relations::store::{name_at, ReadUpTo};
use crate::ai::grounding::relations::view;
use crate::ai::grounding::retrieve::SpoilerCutoff;
use crate::ai::grounding::{index, spoiler, CitedSource, IndexStatus};
use crate::db::Db;
use crate::error::{AppError, AppResult};

const CONTEXT_MAX_CHARS: usize = 2_000;
/// Who this is, from where they come in; where they stand, from where the
/// reader has got to.
const FIRST_PASSAGES: usize = 2;
const LAST_PASSAGES: usize = 3;
/// Enough of the end of the screen to find it by.
const CONTEXT_END_CHARS: usize = 60;
/// Characters of a sentence shown on either side of the name.
const SNIPPET_CHARS: usize = 120;

/// What the reader pressed, and where they were.
#[derive(Debug, Default, Clone)]
pub(in crate::commands::ai) struct CardAsk {
    pub book_id: String,
    pub entity: String,
    pub visible_context: Option<String>,
    pub current_location: Option<String>,
    pub whole_book: bool,
}

/// The card's first frame. Made without a request.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonCard {
    pub title: String,
    pub scope: &'static str,
    /// 「这是谁」, when it is on file already.
    pub intro: Option<PersonIntro>,
    /// Nothing the reader has read is about this: there is nothing to ask.
    pub nothing_read: bool,
    pub sources: Vec<CitedSource>,
}

struct Passage {
    source: CitedSource,
    index: i64,
    text: String,
}

/// One card, worked out: what it shows, and what an introduction is written from.
pub(in crate::commands::ai) struct Gathered {
    pub cutoff_active: bool,
    pub language: String,
    pub title: String,
    pub pressed: String,
    /// The id they were asked for by, where a name could be somebody else's.
    pub id: Option<String>,
    /// Every name the reader knows this person by.
    pub names: Vec<String>,
    /// Where the relationships read so far name them, and how.
    pub said_in: Vec<(String, i64)>,
    pub sources: Vec<CitedSource>,
    /// The passages in full, in reading order.
    pub texts: Vec<String>,
    /// What was known by the end of the last of `texts`, so that an
    /// introduction never says more than the passages it is kept under.
    pub known: view::PeopleRelations,
    pub now_reading: Option<NowReading>,
}

/// The part already read of the passage the reader is in, for somebody new.
pub(in crate::commands::ai) struct NowReading {
    /// All of the passage, read or not: to know it by, never to show or send.
    /// `None` when the text on screen can't be found in the index.
    pub whole: Option<String>,
    pub text: String,
}

impl Gathered {
    /// Nothing the reader has read is about this.
    pub fn nothing_read(&self) -> bool {
        self.texts.is_empty() && self.now_reading.is_none()
    }
}

fn in_view(names: &[String], text: &str) -> bool {
    names
        .iter()
        .any(|name| name_at(text, name).next().is_some())
}

/// The sentence around the first of `names`, a long one cut short.
fn snippet(names: &[String], text: &str) -> String {
    let Some((at, len)) = names
        .iter()
        .filter_map(|name| Some((name_at(text, name).next()?, name.len())))
        .min()
    else {
        return text.chars().take(SNIPPET_CHARS).collect();
    };
    // A full stop after a short word may be the one of "Mr." or an initial.
    let stop = |index: usize, c: char| match c {
        '\n' | '。' | '！' | '？' | '!' | '?' => true,
        '.' => {
            let word = text[..index].rsplit(char::is_whitespace).next();
            word.is_some_and(|word| word.chars().count() > 3)
        }
        _ => false,
    };
    let mut start = text[..at]
        .char_indices()
        .rev()
        .take(SNIPPET_CHARS)
        .take_while(|&(index, c)| !stop(index, c))
        .last()
        .map_or(at, |(index, _)| index);
    // Cut short, it starts and ends on a whole word where the text has spaces.
    // The apostrophe of "don't" is part of its word.
    let inside_word = |index: usize| {
        let letter = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
        let apostrophe = |c: Option<char>| matches!(c, Some('\'' | '’'));
        let mut before = text[..index].chars().rev();
        let mut after = text[index..].chars();
        let (last, first) = (before.next(), after.next());
        (letter(last) || apostrophe(last) && letter(before.next()))
            && (letter(first) || apostrophe(first) && letter(after.next()))
    };
    if inside_word(start) {
        if let Some(space) = text[start..at].find(char::is_whitespace) {
            start += space;
        }
    }
    let mut end = at + len;
    for (index, c) in text[end..].char_indices().take(SNIPPET_CHARS) {
        let index = at + len + index;
        end = index + c.len_utf8();
        if stop(index, c) {
            break;
        }
    }
    if inside_word(end) {
        if let Some(space) = text[at + len..end].rfind(char::is_whitespace) {
            end = at + len + space;
        }
    }
    text[start..end].trim().to_string()
}

/// The part of `text` up to the end of `context`, which is on the reader's
/// screen and may start before `text` does. Spaces are left out of the
/// comparison, and words printed twice count as the first of the two.
fn read_part<'a>(text: &'a str, context: &str) -> Option<&'a str> {
    let mut wanted: Vec<char> = context.chars().filter(|c| !c.is_whitespace()).collect();
    wanted.drain(..wanted.len().saturating_sub(CONTEXT_END_CHARS));
    let signs: Vec<(usize, char)> = text
        .char_indices()
        .filter(|(_, c)| !c.is_whitespace())
        .collect();
    if wanted.is_empty() {
        return None;
    }
    let found = signs
        .windows(wanted.len())
        .find(|window| window.iter().map(|(_, c)| c).eq(&wanted))?;
    let (index, last) = found[found.len() - 1];
    Some(&text[..index + last.len_utf8()])
}

/// Every passage up to `upto` that prints one of `names`, in reading order.
fn passages(
    conn: &rusqlite::Connection,
    book_id: &str,
    names: &[String],
    upto: ReadUpTo,
) -> AppResult<Vec<Passage>> {
    let names_json =
        serde_json::to_string(names).map_err(|error| AppError::Other(error.to_string()))?;
    let mut statement = conn.prepare_cached(
        "SELECT id, section_index, chunk_index, section_href, section_title, char_start,
                char_end, text
         FROM book_chunks
         WHERE book_id = ?1
           AND EXISTS (SELECT 1 FROM json_each(?2) WHERE instr(text, value) > 0)
         ORDER BY chunk_index",
    )?;
    let mut rows = statement.query(params![book_id, names_json])?;
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        let (section_index, index, char_end) = (row.get(1)?, row.get(2)?, row.get(6)?);
        let text: String = row.get(7)?;
        if !upto.admits(section_index, index, char_end) || !in_view(names, &text) {
            continue;
        }
        found.push(Passage {
            source: CitedSource {
                marker: format!("S{}", found.len() + 1),
                chunk_id: row.get(0)?,
                section_index,
                section_href: row.get(3)?,
                section_title: row.get(4)?,
                snippet: snippet(names, &text),
                fallback_snippet: None,
                char_start: row.get(5)?,
                char_end,
            },
            index,
            text,
        });
    }
    Ok(found)
}

pub(super) fn schedule_index(app: &AppHandle, book_id: &str) {
    let priority = crate::background_jobs::Priority::Waiting;
    index::schedule_index(app.clone(), book_id.to_string(), priority);
}

/// `XRAY_INDEX_*` when the book has no index to read from yet.
pub(super) fn need_index(db: &Db, book_id: &str, schedule_index: impl Fn(&str)) -> AppResult<()> {
    match index::index_status(db, book_id)? {
        IndexStatus::Ready if index::ready_source_sha256(db, book_id)?.is_some() => {}
        IndexStatus::Ready | IndexStatus::Missing => {
            schedule_index(book_id);
            return Err(AppError::Other("XRAY_INDEX_BUILDING".to_string()));
        }
        IndexStatus::Building => return Err(AppError::Other("XRAY_INDEX_BUILDING".to_string())),
        IndexStatus::Failed => return Err(AppError::Other("XRAY_INDEX_FAILED".to_string())),
        IndexStatus::Unsupported => {
            return Err(AppError::Other("XRAY_INDEX_UNSUPPORTED".to_string()))
        }
    }
    Ok(())
}

pub(in crate::commands::ai) fn gather(db: &Db, ask: &CardAsk) -> AppResult<Gathered> {
    let book_id = ask.book_id.as_str();
    let context: Option<String> = ask
        .visible_context
        .as_deref()
        .map(|text| text.trim().chars().take(CONTEXT_MAX_CHARS).collect())
        .filter(|text: &String| !text.is_empty());
    let cutoff_active = !ask.whole_book && spoiler::resolve_cutoff(db, book_id)?.active;
    let conn = db.reader();
    let stored: Option<String> = conn
        .query_row(
            "SELECT current_cfi FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| AppError::Other("BOOK_NOT_FOUND".to_string()))?;
    let language = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'language'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_else(|| "en".to_string());
    // The reader's live position wins over the last autosave, as in chat.
    let location =
        spoiler::select_effective_cfi(ask.current_location.as_deref(), stored.as_deref());
    let position = spoiler::live_position_cutoff(&conn, book_id, location, context.as_deref())?;
    let upto = if cutoff_active {
        ReadUpTo::reader_at(position)
    } else {
        ReadUpTo::WholeBook
    };

    let known = view::people_relations(&conn, book_id, upto, !cutoff_active)?;
    let person = view::person_of(&known.people, &ask.entity);
    let person = person.and_then(|id| known.people.iter().find(|person| person.id == id));
    // An id is no text of the book: never to search for, nor to show.
    let id = view::name_and_chunk(&ask.entity);
    let pressed = id.map_or(ask.entity.as_str(), |(name, _)| name).to_string();
    let (title, names) = match person {
        Some(person) => {
            // A "George" that is somebody else's too would bring his passages.
            let theirs = |name: &&String| {
                let mut others = known.people.iter().filter(|other| other.id != person.id);
                (id.is_none() && **name == pressed)
                    || !others.any(|other| other.names.contains(name))
            };
            let mut names: Vec<String> = person.names.iter().filter(theirs).cloned().collect();
            // Every name can be somebody else's too, and then the passages with
            // it are all there is.
            if names.is_empty() || (id.is_none() && !names.contains(&pressed)) {
                names.push(pressed.clone());
            }
            (person.name.clone(), names)
        }
        None => (pressed.clone(), vec![pressed.clone()]),
    };
    let said_in = person.map_or_else(Vec::new, |person| person.said_in.clone());
    let mut found = passages(&conn, book_id, &names, upto)?;
    let mut now_reading = None;
    if cutoff_active && found.len() < FIRST_PASSAGES {
        // Somebody new: the passage the reader is in, as far as they have read
        // it, says more than the sentence they pressed.
        let by = match position {
            SpoilerCutoff::SectionPrefix { chunk_index, .. } => {
                Some(("chunk_index = ?2", chunk_index))
            }
            SpoilerCutoff::Character(at) => Some(("char_start <= ?2 AND char_end > ?2", at)),
            SpoilerCutoff::Section(_) => None,
        };
        if let (Some((place, at)), Some(context)) = (by, &context) {
            let whole: Option<String> = conn
                .query_row(
                    &format!("SELECT text FROM book_chunks WHERE book_id = ?1 AND {place}"),
                    params![book_id, at],
                    |row| row.get(0),
                )
                .optional()?;
            now_reading = whole.and_then(|whole| {
                let text = read_part(&whole, context)?.to_string();
                in_view(&names, &text).then_some(NowReading {
                    whole: Some(whole),
                    text,
                })
            });
        }
    }
    if found.is_empty() && now_reading.is_none() {
        now_reading = context
            .filter(|context| in_view(&names, context))
            .map(|text| NowReading { whole: None, text });
    }
    if found.len() > FIRST_PASSAGES + LAST_PASSAGES {
        found.drain(FIRST_PASSAGES..found.len() - LAST_PASSAGES);
    }
    if let (true, SpoilerCutoff::SectionPrefix { section, .. }) = (cutoff_active, position) {
        // Without a table of contents a chapter goes by its first heading,
        // which may stand after the reader.
        let here = found
            .iter_mut()
            .filter(|passage| passage.source.section_index == section);
        here.for_each(|passage| passage.source.section_title = None);
    }
    let known = match found.last() {
        Some(Passage { source, index, .. }) => {
            let there = SpoilerCutoff::SectionPrefix {
                section: source.section_index,
                chunk_index: *index,
            };
            view::people_relations(&conn, book_id, ReadUpTo::Position(there), !cutoff_active)?
        }
        None => view::PeopleRelations::default(),
    };
    let (sources, texts) = found
        .into_iter()
        .map(|passage| (passage.source, passage.text))
        .unzip();
    Ok(Gathered {
        cutoff_active,
        language,
        id: id.map(|_| ask.entity.clone()),
        pressed,
        title,
        names,
        said_in,
        sources,
        texts,
        known,
        now_reading,
    })
}

pub(super) fn checked(ask: CardAsk) -> AppResult<CardAsk> {
    crate::sync::validation::validate_entity_id(&ask.book_id)?;
    let entity = ask.entity.trim().to_string();
    let location = ask.current_location.as_ref();
    if entity.is_empty()
        || entity.chars().count() > 256
        || location.is_some_and(|value| value.len() > 4_096)
    {
        return Err(AppError::Other("XRAY_REQUEST_INVALID".to_string()));
    }
    Ok(CardAsk { entity, ..ask })
}

#[tauri::command(async)]
pub fn person_card(
    book_id: String,
    entity: String,
    visible_context: Option<String>,
    current_location: Option<String>,
    whole_book: bool,
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<PersonCard> {
    let ask = checked(CardAsk {
        book_id,
        entity,
        visible_context,
        current_location,
        whole_book,
    })?;
    need_index(&db, &ask.book_id, |book_id| schedule_index(&app, book_id))?;
    let card = gather(&db, &ask)?;
    Ok(PersonCard {
        intro: person_intro::on_file(&db, &ask.book_id, &card)?,
        scope: if card.cutoff_active {
            "safe"
        } else {
            "wholeBook"
        },
        nothing_read: card.nothing_read(),
        title: card.title,
        sources: card.sources,
    })
}

#[cfg(test)]
#[path = "person_card_tests.rs"]
pub(super) mod tests;
