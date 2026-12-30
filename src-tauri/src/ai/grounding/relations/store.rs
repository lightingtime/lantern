//! The relationship tables (migrations 105, 107 and 108).
//!
//! Every read takes how far the reader has got, with the whole book as a
//! choice somebody wrote down, so no caller can forget to say. And every
//! position comes from the indexed text, never from the caller or the model: a
//! row names a chunk and a byte range in it, and the quote and its place are
//! read from there.

use std::ops::Range;

use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::ai::grounding::quotes::before_boundary;
use crate::ai::grounding::retrieve::SpoilerCutoff;
use crate::ai::grounding::segment::is_cjk;
use crate::error::{AppError, AppResult};

/// How far a read may see. A cutoff is as fine as `SpoilerCutoff` is: an EPUB
/// prefix admits the whole chunk it names. For a reader's own position use
/// `reader_at`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadUpTo {
    WholeBook,
    Position(SpoilerCutoff),
}

impl ReadUpTo {
    /// What a reader at this position has certainly read. A position says
    /// which chunk (or, for want of better, which section) they are in, not
    /// how much of it is behind them, so that one is left out. Everything
    /// shown to a reader goes through here.
    pub(crate) fn reader_at(position: SpoilerCutoff) -> Self {
        Self::Position(before_boundary(position))
    }

    pub(crate) fn admits(
        self,
        section_index: i64,
        chunk_index: i64,
        char_end: Option<i64>,
    ) -> bool {
        match self {
            Self::WholeBook => true,
            Self::Position(cutoff) => {
                cutoff.allows_complete_chunk_at(section_index, chunk_index, char_end)
            }
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Relation {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) a_printed: String,
    pub(crate) b_printed: String,
    pub(crate) tie_word: String,
    pub(crate) note: Option<String>,
    pub(crate) note_language: Option<String>,
    pub(crate) said_by: Option<String>,
    pub(crate) basis: String,
    pub(crate) quote: String,
    pub(crate) chunk_id: String,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
    pub(crate) char_start: Option<i64>,
    pub(crate) char_end: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RelationChange {
    pub(crate) relation_id: String,
    pub(crate) status: String,
    pub(crate) quote: String,
    pub(crate) said_by: Option<String>,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PassageState {
    pub(crate) key: String,
    pub(crate) done: bool,
}

/// Rows of one table in reading order, without those past `upto`. The query
/// must select `section_index`, `chunk_index` and `char_end`.
fn read<T>(
    conn: &Connection,
    sql: &str,
    book_id: &str,
    upto: ReadUpTo,
    row_to: impl Fn(&Row<'_>) -> rusqlite::Result<T>,
) -> AppResult<Vec<T>> {
    let mut statement = conn.prepare_cached(sql)?;
    let mut rows = statement.query(params![book_id])?;
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        if upto.admits(
            row.get("section_index")?,
            row.get("chunk_index")?,
            row.get("char_end")?,
        ) {
            found.push(row_to(row)?);
        }
    }
    Ok(found)
}

pub(crate) fn relations(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<Relation>> {
    // With each row, where the passage it was read from ends.
    let sql = "SELECT r.*, e.section_index AS end_section, e.chunk_index AS end_chunk,
                      e.char_end AS end_char
               FROM book_relations r
               LEFT JOIN book_chunks q ON q.id = r.chunk_id
               LEFT JOIN book_relation_passages p ON p.book_id = r.book_id AND p.state = 'done'
                    AND q.chunk_index BETWEEN p.first_chunk_index AND p.last_chunk_index
               LEFT JOIN book_chunks e ON e.book_id = p.book_id
                    AND e.chunk_index = p.last_chunk_index
               WHERE r.book_id = ?1
               ORDER BY r.chunk_index, r.char_start, r.rowid";
    read(conn, sql, book_id, upto, |row| {
        // The note is the model's own wording, after all of the passage.
        let note_due = match row.get("end_section")? {
            Some(section) => upto.admits(section, row.get("end_chunk")?, row.get("end_char")?),
            None => upto == ReadUpTo::WholeBook,
        };
        let note = |text: Option<String>| text.filter(|_| note_due);
        Ok(Relation {
            id: row.get("id")?,
            kind: row.get("type")?,
            a_printed: row.get("a_printed")?,
            b_printed: row.get("b_printed")?,
            tie_word: row.get("tie_word")?,
            note: note(row.get("note")?),
            note_language: row.get("note_language")?,
            said_by: row.get("said_by")?,
            basis: row.get("basis")?,
            quote: row.get("quote")?,
            chunk_id: row.get("chunk_id")?,
            section_index: row.get("section_index")?,
            chunk_index: row.get("chunk_index")?,
            char_start: row.get("char_start")?,
            char_end: row.get("char_end")?,
        })
    })
}

pub(crate) fn changes(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<RelationChange>> {
    let sql = "SELECT * FROM book_relation_changes WHERE book_id = ?1
               ORDER BY chunk_index, char_start, rowid";
    read(conn, sql, book_id, upto, |row| {
        Ok(RelationChange {
            relation_id: row.get("relation_id")?,
            status: row.get("status")?,
            quote: row.get("quote")?,
            said_by: row.get("said_by")?,
            section_index: row.get("section_index")?,
            chunk_index: row.get("chunk_index")?,
        })
    })
}

/// What the passages say of their names, each with the last chunk of its
/// passage. An answer comes from all of the passage, so it counts from there.
pub(super) fn passage_names(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<(i64, PassageName)>> {
    let sql = "SELECT n.*, e.section_index, e.chunk_index, e.char_end
               FROM book_passage_names n
               JOIN book_relation_passages p ON p.book_id = n.book_id
                    AND p.passage_key = n.passage_key AND p.state = 'done'
               JOIN book_chunks e ON e.book_id = p.book_id AND e.chunk_index = p.last_chunk_index
               WHERE n.book_id = ?1 ORDER BY e.chunk_index, n.name, n.other_name";
    read(conn, sql, book_id, upto, |row| {
        let name = PassageName {
            name: row.get("name")?,
            other_name: row.get("other_name")?,
            sort: row.get("sort")?,
            several: row.get("several")?,
            since_chunk: row.get("since_chunk")?,
        };
        Ok((row.get("chunk_index")?, name))
    })
}

/// The first and last chunk of every passage, in reading order.
pub(super) fn passage_spans(conn: &Connection, book_id: &str) -> AppResult<Vec<(i64, i64)>> {
    let mut statement = conn.prepare_cached(
        "SELECT first_chunk_index, last_chunk_index FROM book_relation_passages
         WHERE book_id = ?1 AND state = 'done' ORDER BY first_chunk_index",
    )?;
    let spans = statement.query_map([book_id], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(spans.collect::<Result<_, _>>()?)
}

/// Passages the reader has got into: placed by their first chunk, because a
/// passage half read already matters to what the reader may be shown.
pub(crate) fn passages(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
) -> AppResult<Vec<PassageState>> {
    let sql = "SELECT p.passage_key, p.state, c.section_index, c.chunk_index, c.char_end
               FROM book_relation_passages p
               JOIN book_chunks c ON c.book_id = p.book_id AND c.chunk_index = p.first_chunk_index
               WHERE p.book_id = ?1 ORDER BY c.chunk_index";
    read(conn, sql, book_id, upto, |row| {
        Ok(PassageState {
            key: row.get("passage_key")?,
            done: row.get::<_, String>("state")? == "done",
        })
    })
}

/// Whether a passage was asked about: `true` once it is done, `false` when
/// what came back could not be used.
pub(super) fn passage_state(
    conn: &Connection,
    book_id: &str,
    key: &str,
) -> AppResult<Option<bool>> {
    Ok(conn
        .prepare_cached(
            "SELECT state = 'done' FROM book_relation_passages
             WHERE book_id = ?1 AND passage_key = ?2",
        )?
        .query_row(params![book_id, key], |row| row.get(0))
        .optional()?)
}

/// The names in the relationships read from one passage, each once.
pub(super) fn names_in_passage(
    conn: &Connection,
    book_id: &str,
    key: &str,
) -> AppResult<Vec<String>> {
    let rows = "SELECT r.a_printed, r.b_printed, r.said_by FROM book_relations r
         JOIN book_chunks c ON c.id = r.chunk_id
         JOIN book_relation_passages p ON p.book_id = r.book_id AND p.passage_key = ?2
              AND c.chunk_index BETWEEN p.first_chunk_index AND p.last_chunk_index
         WHERE r.book_id = ?1";
    let sql = format!(
        "WITH rows AS ({rows}) SELECT a_printed FROM rows UNION SELECT b_printed FROM rows
         UNION SELECT said_by FROM rows WHERE said_by IS NOT NULL"
    );
    let mut statement = conn.prepare_cached(&sql)?;
    let names = statement.query_map(params![book_id, key], |row| row.get(0))?;
    Ok(names.collect::<Result<_, _>>()?)
}

/// Whether a passage was asked whose its names are: `true` with an answer,
/// `false` when what came back could not be used.
pub(super) fn names_state(conn: &Connection, book_id: &str, key: &str) -> AppResult<Option<bool>> {
    Ok(conn
        .prepare_cached(
            "SELECT MAX(name) <> '' FROM book_passage_names
             WHERE book_id = ?1 AND passage_key = ?2",
        )?
        .query_row(params![book_id, key], |row| row.get(0))?)
}

/// The chunks that print `name`, in reading order.
pub(super) fn chunks_with(conn: &Connection, book_id: &str, name: &str) -> AppResult<Vec<i64>> {
    let mut statement = conn.prepare_cached(
        "SELECT chunk_index, text FROM book_chunks
         WHERE book_id = ?1 AND instr(text, ?2) > 0 ORDER BY chunk_index",
    )?;
    let mut rows = statement.query(params![book_id, name])?;
    let mut found = Vec::new();
    while let Some(row) = rows.next()? {
        if find_word(&row.get::<_, String>(1)?, name, usize::MAX) {
            found.push(row.get(0)?);
        }
    }
    Ok(found)
}

/// One row of `book_passage_names`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PassageName {
    pub(crate) name: String,
    /// Another name of the same person, or empty for the row of `name` itself.
    pub(crate) other_name: String,
    /// What sort of name `name` is (`passage_names::SORTS`), on its own row
    /// only. Empty when the passage doesn't say.
    pub(crate) sort: String,
    pub(crate) several: bool,
    pub(crate) since_chunk: i64,
}

/// Save what a passage says of its names; without rows, that nothing usable
/// came back. `false`, with nothing written, when the text it was read from is
/// no longer the book's index.
pub(super) fn save_passage_names(
    conn: &mut Connection,
    book_id: &str,
    key: &str,
    first_chunk_id: &str,
    rows: &[PassageName],
) -> AppResult<bool> {
    let tx = conn.transaction()?;
    if !is_current(&tx, book_id, first_chunk_id)? || passage_state(&tx, book_id, key)? != Some(true)
    {
        return Ok(false);
    }
    tx.execute(
        "DELETE FROM book_passage_names WHERE book_id = ?1 AND passage_key = ?2",
        params![book_id, key],
    )?;
    let nothing = PassageName {
        name: String::new(),
        other_name: String::new(),
        sort: String::new(),
        several: false,
        since_chunk: 0,
    };
    let unusable = rows.is_empty().then_some(&nothing);
    for row in rows.iter().chain(unusable) {
        tx.execute(
            "INSERT INTO book_passage_names
                 (book_id, passage_key, name, other_name, several, since_chunk, sort)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                book_id,
                key,
                row.name,
                row.other_name,
                row.several,
                row.since_chunk,
                row.sort
            ],
        )?;
    }
    tx.commit()?;
    Ok(true)
}

/// Where in the indexed text a quote stands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Evidence {
    pub(crate) chunk_id: String,
    /// Bytes of the chunk's text.
    pub(crate) bytes: Range<usize>,
}

/// A run of whole chunks of one section, as it was asked about.
pub(crate) struct Passage<'a> {
    pub(crate) key: &'a str,
    pub(crate) first_chunk_id: &'a str,
    pub(crate) last_chunk_id: &'a str,
}

pub(crate) struct NewRelation {
    pub(crate) kind: String,
    pub(crate) a_printed: String,
    pub(crate) b_printed: String,
    pub(crate) tie_word: String,
    pub(crate) note: Option<String>,
    pub(crate) note_language: Option<String>,
    pub(crate) said_by: Option<String>,
    pub(crate) basis: String,
    pub(crate) quote: Evidence,
}

pub(crate) enum PassageResult<'a> {
    Failed,
    Done {
        relations: &'a [NewRelation],
        model: &'a str,
        prompt_version: i64,
    },
}

struct Chunk {
    section_index: i64,
    chunk_index: i64,
    char_start: Option<i64>,
    char_end: Option<i64>,
    text: String,
}

/// A chunk of the index as it stands. `None` once the book was rebuilt or
/// deleted: chunk ids are new with every rebuild.
fn current_chunk(tx: &Connection, book_id: &str, id: &str) -> AppResult<Option<Chunk>> {
    Ok(tx
        .prepare_cached(
            "SELECT c.section_index, c.chunk_index, c.char_start, c.char_end, c.text
             FROM book_chunks c JOIN book_index_state s ON s.book_id = c.book_id
             WHERE c.id = ?1 AND c.book_id = ?2 AND s.status = 'ready'",
        )?
        .query_row(params![id, book_id], |row| {
            Ok(Chunk {
                section_index: row.get(0)?,
                chunk_index: row.get(1)?,
                char_start: row.get(2)?,
                char_end: row.get(3)?,
                text: row.get(4)?,
            })
        })
        .optional()?)
}

pub(super) fn is_current(conn: &Connection, book_id: &str, chunk_id: &str) -> AppResult<bool> {
    Ok(current_chunk(conn, book_id, chunk_id)?.is_some())
}

fn outside() -> AppError {
    AppError::Other("quote is not in the text it was read from".into())
}

impl Chunk {
    fn quote(&self, bytes: &Range<usize>) -> AppResult<&str> {
        let quote = self.text.get(bytes.clone());
        quote.filter(|quote| !quote.is_empty()).ok_or_else(outside)
    }

    /// Book-wide UTF-16 offsets of a byte range of the text. Blocks are
    /// trimmed and rejoined when a chunk is cut, so the two only line up when
    /// the lengths agree; otherwise the whole chunk's range stands in, which
    /// shows a row a little late and never early.
    fn offsets(&self, bytes: &Range<usize>) -> (Option<i64>, Option<i64>) {
        let units = |text: &str| text.encode_utf16().count() as i64;
        match (self.char_start, self.char_end) {
            (Some(start), Some(end)) if end - start == units(&self.text) => (
                Some(start + units(&self.text[..bytes.start])),
                Some(start + units(&self.text[..bytes.end])),
            ),
            whole => whole,
        }
    }
}

/// Where `text` prints `name`: as a word of its own, except where the script
/// runs its words together.
pub(crate) fn name_at<'a>(text: &'a str, name: &'a str) -> impl Iterator<Item = usize> + 'a {
    let letter = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() && !is_cjk(c));
    let split = move |left: Option<char>, right: Option<char>| !(letter(left) && letter(right));
    text.match_indices(name)
        .map(|(at, _)| at)
        .filter(move |at| {
            let after = at + name.len();
            !name.is_empty()
                && split(text[..*at].chars().next_back(), name.chars().next())
                && split(name.chars().next_back(), text[after..].chars().next())
        })
}

/// Whether `text` prints `name` by byte `end`.
pub(crate) fn find_word(text: &str, name: &str, end: usize) -> bool {
    name_at(text, name)
        .next()
        .is_some_and(|at| at + name.len() <= end)
}

/// Whether the book prints `name` before byte `end` of `chunk`.
fn printed_by(
    conn: &Connection,
    book_id: &str,
    name: &str,
    chunk: &Chunk,
    end: usize,
) -> AppResult<bool> {
    Ok(
        find_word(&chunk.text, name, end)
            || printed_before(conn, book_id, name, chunk.chunk_index)?,
    )
}

/// Whether the book prints `name` in a chunk before this one.
pub(super) fn printed_before(
    conn: &Connection,
    book_id: &str,
    name: &str,
    chunk_index: i64,
) -> AppResult<bool> {
    let mut statement = conn.prepare_cached(
        "SELECT text FROM book_chunks
         WHERE book_id = ?1 AND chunk_index < ?2 AND instr(text, ?3) > 0
         ORDER BY chunk_index DESC",
    )?;
    let mut rows = statement.query(params![book_id, chunk_index, name])?;
    while let Some(row) = rows.next()? {
        if find_word(&row.get::<_, String>(0)?, name, usize::MAX) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Save what one passage gave, replacing whatever earlier passages said about
/// the same chunks. `false`, with nothing written, when the text it was read
/// from is no longer the book's index, or the passage is already done.
pub(crate) fn save_passage(
    conn: &mut Connection,
    book_id: &str,
    passage: &Passage<'_>,
    result: &PassageResult<'_>,
) -> AppResult<bool> {
    let tx = conn.transaction()?;
    let (Some(first), Some(last)) = (
        current_chunk(&tx, book_id, passage.first_chunk_id)?,
        current_chunk(&tx, book_id, passage.last_chunk_id)?,
    ) else {
        return Ok(false);
    };
    let done: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM book_relation_passages
         WHERE book_id = ?1 AND passage_key = ?2 AND state = 'done')",
        params![book_id, passage.key],
        |row| row.get(0),
    )?;
    if done {
        return Ok(false);
    }
    let range = first.chunk_index..=last.chunk_index;
    let state = if let PassageResult::Done {
        relations,
        model,
        prompt_version,
    } = result
    {
        let span = params![book_id, first.chunk_index, last.chunk_index];
        // By where they are quoted too: an implied tie counts from the end of
        // its passage, which may lie past these chunks.
        let covered = "SELECT id FROM book_relations WHERE book_id = ?1
             AND (chunk_index BETWEEN ?2 AND ?3 OR chunk_id IN (SELECT id FROM book_chunks
                  WHERE book_id = ?1 AND chunk_index BETWEEN ?2 AND ?3))";
        tx.execute(
            &format!("DELETE FROM book_relation_changes WHERE relation_id IN ({covered})"),
            span,
        )?;
        tx.execute(
            &format!("DELETE FROM book_relations WHERE id IN ({covered})"),
            span,
        )?;
        tx.execute(
            "DELETE FROM book_passage_names WHERE book_id = ?1 AND passage_key IN
                 (SELECT passage_key FROM book_relation_passages WHERE book_id = ?1
                  AND first_chunk_index <= ?3 AND last_chunk_index >= ?2)",
            span,
        )?;
        tx.execute(
            "DELETE FROM book_relation_passages WHERE book_id = ?1
             AND first_chunk_index <= ?3 AND last_chunk_index >= ?2",
            span,
        )?;
        for relation in *relations {
            let chunk = current_chunk(&tx, book_id, &relation.quote.chunk_id)?
                .filter(|chunk| range.contains(&chunk.chunk_index));
            let Some(chunk) = chunk else {
                return Err(outside());
            };
            let quote = chunk.quote(&relation.quote.bytes)?;
            let (char_start, mut char_end) = chunk.offsets(&relation.quote.bytes);
            let mut chunk_index = chunk.chunk_index;
            // The model read all of the passage. A tie it only implies may rest
            // on what follows the quote, and so may a name the book has not
            // printed by then: those are known once all of it is read.
            let mut known = !relation.tie_word.is_empty();
            for name in [&relation.a_printed, &relation.b_printed]
                .into_iter()
                .chain(&relation.said_by)
            {
                known = known && printed_by(&tx, book_id, name, &chunk, relation.quote.bytes.end)?;
            }
            if !known {
                (chunk_index, char_end) = (last.chunk_index, last.char_end);
            }
            tx.prepare_cached(
                "INSERT INTO book_relations (id, book_id, type, a_printed, b_printed, tie_word,
                     note, note_language, said_by, basis, quote, chunk_id, section_index,
                     chunk_index, char_start, char_end, model, prompt_version, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)",
            )?
            .execute(params![
                uuid::Uuid::new_v4().to_string(),
                book_id,
                relation.kind,
                relation.a_printed,
                relation.b_printed,
                relation.tie_word,
                relation.note,
                relation.note_language,
                relation.said_by,
                relation.basis,
                quote,
                relation.quote.chunk_id,
                chunk.section_index,
                chunk_index,
                char_start,
                char_end,
                model,
                prompt_version,
                crate::time::now_ms(),
            ])?;
        }
        "done"
    } else {
        "failed"
    };
    tx.execute(
        "INSERT INTO book_relation_passages
             (book_id, passage_key, section_index, first_chunk_index, last_chunk_index, state)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(book_id, passage_key) DO UPDATE SET state = excluded.state",
        params![
            book_id,
            passage.key,
            first.section_index,
            first.chunk_index,
            last.chunk_index,
            state
        ],
    )?;
    tx.commit()?;
    Ok(true)
}

/// What a later part of the book does to one relationship.
#[derive(Debug, Clone)]
pub(super) struct NewChange {
    pub(super) relation_id: String,
    pub(super) status: &'static str,
    pub(super) quote: Evidence,
}

/// Save what one part of the book does to the relationships it was `asked`
/// about, replacing what it was said to do before. It counts from the end of
/// the part, the chunk `last_chunk_id`: the model read all of it. Whether
/// anything is different now; `None`, with nothing written, when the text is
/// no longer the book's index.
pub(super) fn save_changes(
    conn: &mut Connection,
    book_id: &str,
    last_chunk_id: &str,
    asked: &[String],
    found: &[NewChange],
) -> AppResult<Option<bool>> {
    let tx = conn.transaction()?;
    let Some(last) = current_chunk(&tx, book_id, last_chunk_id)? else {
        return Ok(None);
    };
    let mut wanted = Vec::new();
    for change in found {
        // Read again meanwhile, a passage has other rows.
        let earlier: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM book_relations
             WHERE id = ?1 AND book_id = ?2 AND chunk_index < ?3)",
            params![change.relation_id, book_id, last.chunk_index],
            |row| row.get(0),
        )?;
        let chunk = current_chunk(&tx, book_id, &change.quote.chunk_id)?
            .filter(|chunk| chunk.chunk_index <= last.chunk_index);
        let Some(chunk) = chunk else {
            return Err(outside());
        };
        let quote = chunk.quote(&change.quote.bytes)?.to_string();
        if earlier && asked.contains(&change.relation_id) {
            wanted.push((change.relation_id.clone(), change.status.to_string(), quote));
        }
    }
    let mut on_file: Vec<(String, String, String)> = tx
        .prepare_cached(
            "SELECT relation_id, status, quote FROM book_relation_changes
             WHERE book_id = ?1 AND chunk_index = ?2",
        )?
        .query_map(params![book_id, last.chunk_index], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?
        .collect::<rusqlite::Result<_>>()?;
    on_file.retain(|(id, ..)| asked.contains(id));
    on_file.sort();
    wanted.sort();
    if on_file == wanted {
        return Ok(Some(false));
    }
    for (id, ..) in &on_file {
        tx.execute(
            "DELETE FROM book_relation_changes
             WHERE book_id = ?1 AND chunk_index = ?2 AND relation_id = ?3",
            params![book_id, last.chunk_index, id],
        )?;
    }
    for (relation_id, status, quote) in &wanted {
        tx.execute(
            "INSERT INTO book_relation_changes
                 (id, relation_id, book_id, status, quote, section_index, chunk_index, char_end)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                uuid::Uuid::new_v4().to_string(),
                relation_id,
                book_id,
                status,
                quote,
                last.section_index,
                last.chunk_index,
                last.char_end
            ],
        )?;
    }
    tx.commit()?;
    Ok(Some(true))
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
