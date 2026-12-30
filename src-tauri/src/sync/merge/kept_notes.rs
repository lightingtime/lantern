//! Note preservation across book deletion.
//! Callers supply the original edit clock even for a preservation fallback.
#![allow(dead_code)] // P7 binds these helpers to replay behind SYNC_REPAIR_ENABLED.

use super::{cascade_delete, entity, insert_tombstone, is_tombstoned, NotePayload};
use crate::db::CachedSql;
use crate::error::{AppError, AppResult};
use crate::sync::validation::{validate_entity_id, validate_note_payload};
use rusqlite::{params, OptionalExtension, Transaction};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Policy {
    Unknown,
    Keep,
    Drop,
}

fn policy(tx: &Transaction, book: &str) -> AppResult<Option<Policy>> {
    Ok(tx
        .query_row_cached(
            "SELECT note_policy FROM _tombstones WHERE entity='book' AND id=?1",
            [book],
            |r| {
                Ok(match r.get::<_, Option<String>>(0)?.as_deref() {
                    Some("keep") => Policy::Keep,
                    Some("drop") => Policy::Drop,
                    _ => Policy::Unknown,
                })
            },
        )
        .optional()?)
}

// Serde only for `_parked_notes`: a snapshot row parks as its edit.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) enum Value {
    Note(NotePayload),
    Blank(String),
}

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct Edit {
    pub value: Value,
    pub retained_from: Option<String>,
    pub legacy_proof: bool,
    pub updated_at: i64,
    pub updated_by_device: String,
}

impl Edit {
    fn id(&self) -> &str {
        match &self.value {
            Value::Note(n) => &n.id,
            Value::Blank(id) => id,
        }
    }

    fn validate(&self) -> AppResult<()> {
        if let Some(book) = &self.retained_from {
            validate_entity_id(book)?;
        } else if self.legacy_proof || matches!(self.value, Value::Blank(_)) {
            return Err(invalid());
        }
        match &self.value {
            Value::Blank(id) => validate_entity_id(id),
            Value::Note(n) => {
                if self.retained_from.is_some() && (n.scope != "detached" || n.location.is_some()) {
                    return Err(invalid());
                }
                validate_note_payload(n)
            }
        }
    }

    fn project(&mut self) -> AppResult<()> {
        let Value::Note(n) = &mut self.value else {
            return Ok(());
        };
        if n.scope == "global" {
            n.book_id = None;
        } else {
            n.book_id = None;
            n.location = None;
            n.scope = "detached".into();
            if n.anchor_kind == "position" {
                if n.content.trim().is_empty() {
                    self.value = Value::Blank(n.id.clone());
                } else {
                    n.anchor_kind = "selection".into();
                }
            }
        }
        self.validate()
    }
}

fn invalid() -> AppError {
    AppError::Other("SYNC_NOTE_INVALID".into())
}

pub(crate) fn load(tx: &Transaction, id: &str) -> AppResult<Option<Edit>> {
    let visible = tx
        .query_row_cached(
            "SELECT book_id,anchor_kind,normalized_word,scope,location,selected_text,content,
                content_format,created_at,retained_from,legacy_proof,updated_at,updated_by_device
         FROM notes WHERE id=?1",
            [id],
            |r| {
                Ok(Edit {
                    value: Value::Note(NotePayload {
                        id: id.into(),
                        book_id: r.get(0)?,
                        anchor_kind: r.get(1)?,
                        normalized_word: r.get(2)?,
                        scope: r.get(3)?,
                        location: r.get(4)?,
                        selected_text: r.get(5)?,
                        content: r.get(6)?,
                        content_format: r.get(7)?,
                        created_at: r.get(8)?,
                    }),
                    retained_from: r.get(9)?,
                    legacy_proof: r.get(10)?,
                    updated_at: r.get(11)?,
                    updated_by_device: r.get(12)?,
                })
            },
        )
        .optional()?;
    if visible.is_some() {
        return Ok(visible);
    }
    Ok(tx.query_row_cached(
        "SELECT retained_from,legacy_proof,updated_at,updated_by_device FROM blank_positions WHERE note_id=?1",
        [id], |r| Ok(Edit {
            value: Value::Blank(id.into()), retained_from: r.get(0)?, legacy_proof: r.get(1)?,
            updated_at: r.get(2)?, updated_by_device: r.get(3)?,
        })).optional()?)
}

fn clear(tx: &Transaction, id: &str) -> AppResult<()> {
    tx.execute_cached("DELETE FROM notes WHERE id=?1", [id])?;
    tx.execute_cached("DELETE FROM blank_positions WHERE note_id=?1", [id])?;
    Ok(())
}

pub(crate) fn delete_note(tx: &Transaction, id: &str, ts: i64) -> AppResult<()> {
    clear(tx, id)?;
    insert_tombstone(tx, entity::NOTE, id, ts)
}

fn store(tx: &Transaction, edit: &Edit) -> AppResult<()> {
    clear(tx, edit.id())?;
    match &edit.value {
        Value::Blank(id) => tx.execute_cached(
            "INSERT INTO blank_positions(note_id,retained_from,legacy_proof,updated_at,updated_by_device)
             VALUES (?1,?2,?3,?4,?5)",
            params![id, edit.retained_from, edit.legacy_proof, edit.updated_at, edit.updated_by_device],
        )?,
        Value::Note(n) => tx.execute_cached(
            "INSERT INTO notes(id,book_id,anchor_kind,normalized_word,scope,location,selected_text,
             content,content_format,created_at,retained_from,legacy_proof,updated_at,updated_by_device)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
            params![n.id,n.book_id,n.anchor_kind,n.normalized_word,n.scope,n.location,n.selected_text,
                n.content,n.content_format,n.created_at,edit.retained_from,edit.legacy_proof,
                edit.updated_at,edit.updated_by_device],
        )?,
    };
    Ok(())
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    Done,
    Defer,
}

/// Defer tells replay to retry after a policy or per-ID legacy proof arrives.
pub(crate) fn merge(tx: &Transaction, edit: Edit) -> AppResult<Outcome> {
    edit.validate()?;
    let id = edit.id();
    if is_tombstoned(tx, entity::NOTE, id)? || is_tombstoned(tx, entity::BOOKMARK, id)? {
        clear(tx, id)?;
        return Ok(Outcome::Done);
    }
    let current = load(tx, id)?;
    let old = current.as_ref();
    let mut winner = old
        .filter(|o| {
            (o.updated_at, &o.updated_by_device) >= (edit.updated_at, &edit.updated_by_device)
        })
        .unwrap_or(&edit)
        .clone();

    // Provenance belongs to the ID, independently of which edit won.
    let mut origin = None;
    for e in old.into_iter().chain([&edit]) {
        let book = match &e.value {
            Value::Note(n) if n.scope == "book" => n.book_id.as_deref(),
            _ => e.retained_from.as_deref(),
        };
        if let Some(book) = book {
            if origin.is_some_and(|other| other != book) {
                return Err(invalid());
            }
            origin = Some(book);
        }
    }
    if let Value::Note(n) = &winner.value {
        if n.scope == "global" {
            if let Some(book) = &n.book_id {
                if policy(tx, book)?.is_some() {
                    winner.project()?;
                }
            }
            if old != Some(&winner) {
                store(tx, &winner)?;
            }
            return Ok(Outcome::Done);
        }
    }
    if let Some(book) = origin {
        let proof = edit.legacy_proof || old.is_some_and(|e| e.legacy_proof);
        match policy(tx, book)? {
            Some(Policy::Drop) => {
                if old.is_some_and(|e| {
                    e.retained_from.is_some()
                        || matches!(&e.value, Value::Note(n) if n.scope == "book")
                }) {
                    clear(tx, id)?;
                }
                return Ok(Outcome::Done);
            }
            Some(Policy::Unknown) if !proof => return Ok(Outcome::Defer),
            None if edit.retained_from.is_some() => return Ok(Outcome::Defer),
            None => {}
            Some(_) => {
                winner.retained_from = Some(book.into());
                winner.legacy_proof = proof;
                winner.project()?;
            }
        }
    }
    if old != Some(&winner) {
        store(tx, &winner)?;
    }
    Ok(Outcome::Done)
}

pub(crate) fn delete_book(tx: &Transaction, book: &str, ts: i64, choice: Policy) -> AppResult<()> {
    insert_tombstone(tx, entity::BOOK, book, ts)?;
    let choice = match choice {
        Policy::Unknown => None,
        Policy::Keep => Some("keep"),
        Policy::Drop => Some("drop"),
    };
    tx.execute_cached(
        "UPDATE _tombstones SET note_policy=?2 WHERE entity='book' AND id=?1
         AND (note_policy IS NULL OR ?2='drop')",
        params![book, choice],
    )?;
    match policy(tx, book)? {
        Some(Policy::Keep) => {
            let mut stmt = tx.prepare("SELECT id FROM notes WHERE book_id=?1 AND scope='book'")?;
            let ids = stmt
                .query_map([book], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for id in ids {
                if let Some(edit) = load(tx, &id)? {
                    merge(tx, edit)?;
                }
            }
        }
        Some(Policy::Drop) => {
            tx.execute_cached("DELETE FROM notes WHERE retained_from=?1", [book])?;
            tx.execute_cached("DELETE FROM blank_positions WHERE retained_from=?1", [book])?;
        }
        _ => {}
    }
    cascade_delete(tx, entity::BOOK, book, ts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use rusqlite::Connection;

    fn run(test: impl FnOnce(&Transaction)) {
        let mut db = Connection::open_in_memory().unwrap();
        Db::run_migrations_on_scratch(&db).unwrap();
        db.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        let tx = db.transaction().unwrap();
        test(&tx);
    }

    fn edit(kind: &str, content: &str, ts: i64, device: &str) -> Edit {
        Edit {
            value: Value::Note(NotePayload {
                id: "n".into(),
                book_id: Some("b".into()),
                anchor_kind: kind.into(),
                normalized_word: (kind == "word").then(|| "term".into()),
                scope: "book".into(),
                location: Some("loc".into()),
                selected_text: (kind == "selection").then(|| "quote".into()),
                content: content.into(),
                content_format: "plain_text".into(),
                created_at: 1,
            }),
            retained_from: None,
            legacy_proof: false,
            updated_at: ts,
            updated_by_device: device.into(),
        }
    }

    fn note(e: &mut Edit) -> &mut NotePayload {
        let Value::Note(n) = &mut e.value else {
            panic!()
        };
        n
    }

    fn apply(tx: &Transaction, e: &Edit) {
        assert_eq!(merge(tx, e.clone()).unwrap(), Outcome::Done);
    }

    fn get(tx: &Transaction) -> Edit {
        load(tx, "n").unwrap().unwrap()
    }

    fn keep(tx: &Transaction) {
        delete_book(tx, "b", 100, Policy::Keep).unwrap();
    }

    #[test]
    fn keep_compares_original_clocks_in_both_orders() {
        for before in [true, false] {
            for (ts, device, wins) in [
                (5, "z", false),
                (10, "a", false),
                (10, "z", true),
                (15, "a", true),
                (150, "a", true),
            ] {
                run(|tx| {
                    let initial = edit("selection", "first", 10, "m");
                    let other = edit("selection", "latest", ts, device);
                    apply(tx, &initial);
                    if before {
                        apply(tx, &other);
                    }
                    keep(tx);
                    apply(tx, &other);
                    apply(tx, &initial);
                    keep(tx);
                    let mut expected = if wins { other } else { initial };
                    expected.retained_from = Some("b".into());
                    let n = note(&mut expected);
                    n.scope = "detached".into();
                    n.book_id = None;
                    n.location = None;
                    assert_eq!(get(tx), expected);
                });
            }
        }
    }

    #[test]
    fn stale_input_projects_a_newer_stored_row_and_detached_edits_keep_origin() {
        run(|tx| {
            keep(tx);
            store(tx, &edit("word", "newer", 20, "x")).unwrap();
            apply(tx, &edit("word", "stale", 10, "a"));
            let mut kept = get(tx);
            assert_eq!(note(&mut kept).normalized_word.as_deref(), Some("term"));
            assert_eq!(note(&mut kept).scope, "detached");
            assert_eq!(note(&mut kept).content, "newer");
            kept.updated_at = 21;
            note(&mut kept).content = "changed".into();
            let mut ordinary = kept.clone();
            ordinary.retained_from = None;
            apply(tx, &ordinary);
            assert_eq!(get(tx), kept);
        });
    }

    #[test]
    fn blank_and_written_positions_share_one_clock() {
        for before in [false, true] {
            run(|tx| {
                let blank = edit("position", " \t\u{2003}", 20, "m");
                let written = edit("position", "  text  ", 20, "a");
                if before {
                    apply(tx, &blank);
                } else {
                    apply(tx, &written);
                }
                keep(tx);
                apply(tx, &blank);
                apply(tx, &written);
                let marker = get(tx);
                assert_eq!(marker.value, Value::Blank("n".into()));
                assert_eq!(marker.updated_at, 20);
                assert_eq!(marker.retained_from.as_deref(), Some("b"));
                assert_eq!(
                    tx.query_row("SELECT count(*) FROM notes", [], |r| r.get::<_, i64>(0))
                        .unwrap(),
                    0
                );
                apply(tx, &edit("position", "  text  ", 20, "z"));
                apply(tx, &marker);
                let mut row = get(tx);
                assert_eq!(note(&mut row).content, "  text  ");
                assert_eq!(note(&mut row).anchor_kind, "selection");
                assert_eq!(note(&mut row).location, None);
                assert_eq!(
                    tx.query_row("SELECT count(*) FROM blank_positions", [], |r| r
                        .get::<_, i64>(0))
                        .unwrap(),
                    0
                );
            });
        }
    }

    #[test]
    fn drop_dominates_keep_and_unknown_independently_of_timestamp() {
        for first in [false, true] {
            run(|tx| {
                let scoped = edit("selection", "sensitive", 30, "a");
                let mut fallback = scoped.clone();
                fallback.retained_from = Some("b".into());
                fallback.project().unwrap();
                if first {
                    delete_book(tx, "b", 1, Policy::Drop).unwrap();
                }
                keep(tx);
                apply(tx, &scoped);
                let mut blank = edit("position", "", 40, "a");
                note(&mut blank).id = "blank".into();
                apply(tx, &blank);
                delete_book(tx, "b", 1, Policy::Drop).unwrap();
                delete_book(tx, "b", 200, Policy::Unknown).unwrap();
                apply(tx, &fallback);
                apply(tx, &blank);
                assert_eq!(policy(tx, "b").unwrap(), Some(Policy::Drop));
                assert_eq!(
                    super::super::tombstone_timestamp(tx, entity::BOOK, "b").unwrap(),
                    Some(200)
                );
                assert!(load(tx, "n").unwrap().is_none());
                assert!(load(tx, "blank").unwrap().is_none());
            });
        }
    }

    #[test]
    fn unknown_requires_proof_for_this_id_only() {
        run(|tx| {
            let scoped = edit("selection", "latest", 20, "b");
            let mut fallback = edit("selection", "first", 10, "a");
            fallback.retained_from = Some("b".into());
            fallback.project().unwrap();
            assert_eq!(merge(tx, fallback.clone()).unwrap(), Outcome::Defer);
            apply(tx, &scoped);
            delete_book(tx, "b", 30, Policy::Unknown).unwrap();
            assert_eq!(merge(tx, scoped.clone()).unwrap(), Outcome::Defer);
            assert_eq!(merge(tx, fallback.clone()).unwrap(), Outcome::Defer);
            assert!(load(tx, "n").unwrap().is_none());
            fallback.legacy_proof = true;
            apply(tx, &fallback);
            apply(tx, &scoped);
            let mut row = get(tx);
            assert!(row.legacy_proof);
            assert_eq!(note(&mut row).content, "latest");
            let mut other = scoped;
            note(&mut other).id = "other".into();
            assert_eq!(merge(tx, other).unwrap(), Outcome::Defer);
            assert!(load(tx, "other").unwrap().is_none());
            delete_book(tx, "b", 2, Policy::Drop).unwrap();
            apply(tx, &fallback);
            assert!(load(tx, "n").unwrap().is_none());
        });
    }

    #[test]
    fn globals_survive_and_empty_quoted_selection_is_visible() {
        for before in [false, true] {
            run(|tx| {
                let mut global = edit("word", "meaning", 10, "a");
                note(&mut global).scope = "global".into();
                if before {
                    apply(tx, &global);
                }
                keep(tx);
                apply(tx, &global);
                note(&mut global).book_id = None;
                assert_eq!(get(tx), global);
                let mut quote = edit("selection", "", 5, "a");
                note(&mut quote).id = "q".into();
                apply(tx, &quote);
                let mut kept = load(tx, "q").unwrap().unwrap();
                assert_eq!(note(&mut kept).selected_text.as_deref(), Some("quote"));
                delete_book(tx, "b", 50, Policy::Drop).unwrap();
                assert_eq!(get(tx), global);
            });
        }
    }

    #[test]
    fn note_and_pre_065_bookmark_deletes_win_forever() {
        for content in ["", "written"] {
            for tag in [entity::NOTE, entity::BOOKMARK] {
                run(|tx| {
                    keep(tx);
                    let input = edit("position", content, 20, "a");
                    apply(tx, &input);
                    let retained = get(tx);
                    if tag == entity::BOOKMARK {
                        tx.execute(
                            "INSERT INTO _tombstones(entity,id,ts) VALUES ('bookmark','n',1)",
                            [],
                        )
                        .unwrap();
                    } else {
                        delete_note(tx, "n", 1).unwrap();
                        assert!(load(tx, "n").unwrap().is_none());
                    }
                    apply(tx, &retained);
                    apply(tx, &input);
                    assert!(load(tx, "n").unwrap().is_none());
                });
            }
        }
    }

    #[test]
    fn retry_blank_fallback_after_keep_and_clear_stale_rows_on_drop() {
        run(|tx| {
            let marker = Edit {
                value: Value::Blank("n".into()),
                retained_from: Some("b".into()),
                legacy_proof: false,
                updated_at: 20,
                updated_by_device: "a".into(),
            };
            assert_eq!(merge(tx, marker.clone()).unwrap(), Outcome::Defer);
            assert!(load(tx, "n").unwrap().is_none());
            keep(tx);
            apply(tx, &marker);
            let older = edit("position", "old", 10, "a");
            apply(tx, &older);
            assert_eq!(get(tx), marker);
            delete_book(tx, "b", 30, Policy::Drop).unwrap();
            assert!(load(tx, "n").unwrap().is_none());
            store(tx, &older).unwrap();
            apply(tx, &marker);
            assert!(load(tx, "n").unwrap().is_none());
        });
    }

    #[test]
    fn malformed_input_cannot_be_laundered_by_projection() {
        run(|tx| {
            keep(tx);
            let mut bad = edit("position", "", 1, "a");
            note(&mut bad).location = None;
            assert!(merge(tx, bad.clone()).is_err());
            note(&mut bad).book_id = None;
            note(&mut bad).scope = "detached".into();
            bad.retained_from = Some("b".into());
            assert!(merge(tx, bad).is_err());
            assert!(load(tx, "n").unwrap().is_none());
        });
    }
}
