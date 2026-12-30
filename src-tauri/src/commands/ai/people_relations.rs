//! `book_people_relations`: the saved relationships of a book up to where the
//! reader is, for the person card and the relationship graph. Local reads
//! only; nothing here asks a model.

use serde::Serialize;
use tauri::State;

use crate::ai::grounding::relations::{
    collect,
    store::ReadUpTo,
    view::{self, PeopleRelations},
};
use crate::ai::grounding::retrieve::SpoilerCutoff;
use crate::ai::grounding::spoiler;
use crate::commands::auto_analysis;
use crate::db::Db;
use crate::error::{AppError, AppResult};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookPeopleRelations {
    #[serde(flatten)]
    found: PeopleRelations,
    /// Whom the text the reader pressed names, if it names one of `people`.
    picked: Option<String>,
    /// The ids of those it could mean, when that is not certain.
    could_be: Vec<String>,
    /// "safe" or "wholeBook".
    scope: &'static str,
    /// Text the reader has read is still to be asked about.
    unread: bool,
    /// Whether relationships are being collected at all.
    collecting: bool,
}

/// Where the reader is, or all of the book. As everywhere, what is on the
/// screen counts as read (`live_position_cutoff`).
#[derive(Default)]
struct Place<'a> {
    current_location: Option<&'a str>,
    visible_context: Option<&'a str>,
    whole_book: bool,
}

fn read(
    db: &Db,
    book_id: &str,
    place: &Place<'_>,
    picked: Option<&str>,
) -> AppResult<BookPeopleRelations> {
    let whole_book = place.whole_book || !spoiler::resolve_cutoff(db, book_id)?.active;
    let conn = db.reader();
    let (upto, being_read) = if whole_book {
        (ReadUpTo::WholeBook, None)
    } else {
        let position = spoiler::live_position_cutoff(
            &conn,
            book_id,
            place.current_location,
            place.visible_context,
        )?;
        let section = match position {
            SpoilerCutoff::SectionPrefix { section, .. } => Some(section),
            _ => None,
        };
        (ReadUpTo::reader_at(position), section)
    };
    let mut found = view::people_relations(&conn, book_id, upto, whole_book)?;
    // An EPUB file without an entry in the contents is called by its first
    // heading, which can stand past the reader.
    for tie in &mut found.relations {
        if Some(tie.section_index) == being_read {
            tie.section_title = None;
        }
    }
    let unread = match collect::unread_before(&conn, book_id, upto) {
        // No text to ask about yet is no failure: all of it is to come.
        Err(AppError::Other(code)) if code == "AI_INDEX_NOT_READY" => true,
        other => other?,
    };
    Ok(BookPeopleRelations {
        picked: picked.and_then(|text| view::person_of(&found.people, text)),
        could_be: picked.map_or_else(Vec::new, |text| view::could_be(&found.people, text)),
        found,
        scope: if whole_book { "wholeBook" } else { "safe" },
        unread,
        collecting: auto_analysis::is_enabled(&conn, collect::JOB_ID),
    })
}

/// Asked for again after every passage that is done, so off the main thread.
#[tauri::command(async)]
pub fn book_people_relations(
    book_id: String,
    current_location: Option<String>,
    visible_context: Option<String>,
    whole_book: bool,
    picked: Option<String>,
    db: State<'_, Db>,
) -> AppResult<BookPeopleRelations> {
    crate::sync::validation::validate_entity_id(&book_id)?;
    let place = Place {
        current_location: current_location.as_deref(),
        visible_context: visible_context.as_deref(),
        whole_book,
    };
    read(&db, &book_id, &place, picked.as_deref())
}

#[cfg(test)]
#[path = "people_relations_tests.rs"]
mod tests;
