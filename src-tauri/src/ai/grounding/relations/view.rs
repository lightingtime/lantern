//! The saved relationships as a reader may see them: people, each with the
//! names the book has shown to be theirs, and the ties between them.
//!
//! Everything here comes from reads cut at one position, so nothing says that
//! more is saved further on. Who is who (`whose`) is worked out on every read,
//! because a join the reader has not got to yet must not show in an earlier row,
//! unless the two names look alike and give nothing away.

use std::collections::HashMap;

use rusqlite::{params, Connection};
use serde::Serialize;

use super::alias_joins::by_alias;
use super::checks::SAME_PERSON;
use super::groups::Sort;
use super::names::{alike, by_form, split_title};
use super::store::{self, ReadUpTo, Relation, RelationChange};
use super::whose::Whose;
use crate::ai::grounding::aliases::{foldable_name_text, name_occurs};
use crate::error::AppResult;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Person {
    /// The first of their names the rows print that is nobody else's. Two
    /// people can turn out to be one, and earlier passages can come in later,
    /// so whoever keeps an id finds its person again by `names`: it is one of
    /// them, unless somebody else has each of them too. Then it is a name and
    /// the chunk it first stands in.
    pub(crate) id: String,
    /// The fullest name the reader has met.
    pub(crate) name: String,
    pub(crate) names: Vec<String>,
    /// The names of the rows that mean them, each with its chunk.
    #[serde(skip)]
    pub(crate) said_in: Vec<(String, i64)>,
}

/// What the story later says of a tie.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TieChange {
    /// doubted, false, ended or changed.
    pub(crate) status: String,
    pub(crate) quote: String,
    pub(crate) speaker: Option<String>,
    /// Where it stands among the changes read.
    #[serde(skip)]
    order: usize,
    /// Chunk, and place in it.
    #[serde(skip)]
    at: (i64, i64),
}

/// One tie: `a` is the `type` of `b`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tie {
    pub(crate) id: String,
    pub(crate) a: String,
    pub(crate) b: String,
    #[serde(rename = "type")]
    pub(crate) tie_type: String,
    /// The book's own word for it; empty when the text names none.
    pub(crate) tie_word: String,
    /// stated, said or inferred.
    pub(crate) kind: String,
    pub(crate) speaker: Option<String>,
    pub(crate) note: Option<String>,
    pub(crate) quote: String,
    pub(crate) chunk_id: String,
    pub(crate) section_index: i64,
    pub(crate) chunk_index: i64,
    pub(crate) char_start: Option<i64>,
    pub(crate) char_end: Option<i64>,
    pub(crate) section_title: Option<String>,
    pub(crate) section_href: Option<String>,
    pub(crate) change: Option<TieChange>,
    #[serde(skip)]
    at: (i64, i64),
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeopleRelations {
    pub(crate) people: Vec<Person>,
    pub(crate) relations: Vec<Tie>,
}

/// `knows_all`: the reader may see the whole book, even if the rows wanted
/// here stop at `upto`.
pub(crate) fn people_relations(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
    knows_all: bool,
) -> AppResult<PeopleRelations> {
    // One snapshot: a passage saved in between would bring names or changes
    // for rows that were not read.
    let conn = conn.unchecked_transaction()?;
    let (mut rows, mut whose) = read_names(&conn, book_id, upto, knows_all)?;
    // All that is on file, for what the rows read so far leave open: whether
    // two who look like one are, and whose a tie is. Nothing else of it shows.
    let later = match upto {
        ReadUpTo::WholeBook => None,
        ReadUpTo::Position(_) => Some(read_names(&conn, book_id, ReadUpTo::WholeBook, true)?),
    };
    if let Some((_, later)) = &later {
        whose.join_as_later(later);
    }
    let borne_out = match &later {
        Some((all, later)) => borne_out(&rows, &whose, all, later),
        None => borne_out(&rows, &whose, &rows, &whose),
    };
    let changes = store::changes(&conn, book_id, upto)?;
    let (people, of) = list_people(&rows, &whose);
    let place_in_chunk = |chunk_index: i64, quote: &str| -> AppResult<Option<i64>> {
        // Only a change makes the order inside one chunk matter.
        if !changes
            .iter()
            .any(|change| change.chunk_index == chunk_index)
        {
            return Ok(None);
        }
        // The last place the words stand, as when a row is saved.
        let mut texts = conn.prepare_cached(
            "SELECT text FROM book_chunks WHERE book_id = ?1 AND chunk_index = ?2",
        )?;
        let mut texts = texts.query(params![book_id, chunk_index])?;
        let at = match texts.next()? {
            Some(row) => row.get::<_, String>(0)?.rfind(quote),
            None => None,
        };
        Ok(at.map(|at| at as i64))
    };
    let mut borne_out = borne_out.into_iter();
    rows.retain(|_| borne_out.next().unwrap_or(true));
    let known = Known {
        people: &people,
        of,
        whose: &whose,
    };
    let mut relations = ties(&known, rows, &changes, place_in_chunk)?;
    let mut place = conn.prepare(
        "SELECT section_title, section_href FROM book_chunks WHERE book_id = ?1 AND id = ?2",
    )?;
    for tie in &mut relations {
        let mut found = place.query(params![book_id, tie.chunk_id])?;
        if let Some(row) = found.next()? {
            tie.section_title = row.get(0)?;
            tie.section_href = row.get(1)?;
        }
    }
    Ok(PeopleRelations { people, relations })
}

/// The rows up to a position, and who is who in them.
fn read_names(
    conn: &Connection,
    book_id: &str,
    upto: ReadUpTo,
    knows_all: bool,
) -> AppResult<(Vec<Relation>, Whose)> {
    let rows = store::relations(conn, book_id, upto)?;
    let mut links = by_form(&rows);
    links.extend(by_alias(conn, book_id, knows_all, &rows)?);
    let said = store::passage_names(conn, book_id, upto)?;
    let spans = store::passage_spans(conn, book_id)?;
    let whose = Whose::new(&rows, spans, &said, &links);
    Ok((rows, whose))
}

/// For each of `rows`, whether it is known whose tie it is. Where a passage
/// uses one name for two people, or leaves open whose it is, a tie said of it
/// may be the other's: "He was my godfather" is about the late Mr. Darcy. It
/// counts only if one of `all` rows says the same where the names are clear,
/// and those who would show it, by `whose`, are the same people in `later`.
fn borne_out(rows: &[Relation], whose: &Whose, all: &[Relation], later: &Whose) -> Vec<bool> {
    let ends = |row: &Relation| {
        let a = later.at(row.chunk_index, &row.a_printed)?;
        let b = later.at(row.chunk_index, &row.b_printed)?;
        Some(((a.0, b.0), a.1 || b.1))
    };
    let found = whose.found_in(later);
    let shown = |row: &Relation, name: &str| {
        let (person, _) = whose.at(row.chunk_index, name)?;
        found.get(&person).copied()
    };
    let is_borne_out = |row: &Relation| match ends(row) {
        Some((mine, true)) => {
            let says_so = |other: &Relation| {
                ends(other).is_some_and(|(theirs, is_open)| {
                    let same =
                        same_tie(&row.kind, (mine, &row.tie_word), (theirs, &other.tie_word));
                    !is_open && row.kind == other.kind && same
                })
            };
            shown(row, &row.a_printed) == Some(mine.0)
                && shown(row, &row.b_printed) == Some(mine.1)
                && all.iter().any(says_so)
        }
        _ => true,
    };
    rows.iter().map(is_borne_out).collect()
}

/// The people the rows name, in the order the book brings them, and where each
/// person of `whose` is among them.
fn list_people(rows: &[Relation], whose: &Whose) -> (Vec<Person>, HashMap<usize, usize>) {
    let mut of = HashMap::new();
    // Each with what the rows call them, how many times, and where.
    type Found<'a> = (usize, Vec<(&'a str, usize)>, Vec<(String, i64)>);
    let mut found: Vec<Found> = Vec::new();
    for row in rows {
        for name in [&row.a_printed, &row.b_printed] {
            let Some((person, _)) = whose.at(row.chunk_index, name) else {
                continue;
            };
            let at = *of.entry(person).or_insert_with(|| {
                found.push((person, Vec::new(), Vec::new()));
                found.len() - 1
            });
            let (_, called, said_in) = &mut found[at];
            said_in.push((name.clone(), row.chunk_index));
            match called.iter_mut().find(|(known, _)| known == name) {
                Some((_, times)) => *times += 1,
                None => called.push((name, 1)),
            }
        }
    }
    let people = found.into_iter().map(|(person, called, said_in)| {
        let mut names: Vec<String> = called.iter().map(|(name, _)| name.to_string()).collect();
        // Two people can have a name in common, and then it is nobody's id.
        let id = names.iter().find(|name| whose.only(name).is_some());
        let id = id.map_or_else(
            || format!("{} ({})", said_in[0].0, said_in[0].1),
            String::clone,
        );
        let more = whose.names_of(person);
        let more: Vec<_> = more.filter(|name| !names.contains(name)).cloned().collect();
        names.extend(more);
        Person {
            id,
            name: fullest(&called, whose).to_string(),
            names,
            said_in,
        }
    });
    (people.collect(), of)
}

/// Whom the names of the rows mean.
struct Known<'a> {
    people: &'a [Person],
    of: HashMap<usize, usize>,
    whose: &'a Whose,
}

impl Known<'_> {
    fn person(&self, chunk: i64, name: &str) -> Option<&Person> {
        let (person, _) = self.whose.at(chunk, name)?;
        self.of.get(&person).map(|at| &self.people[*at])
    }

    /// The name to show for who said something. A change is said in a chapter
    /// of its own, whose names nobody was asked about.
    fn speaker(&self, chunk: Option<i64>, name: Option<&String>) -> Option<String> {
        let name = name?;
        let person = match chunk {
            Some(chunk) => self.person(chunk, name),
            None => {
                let person = self
                    .whose
                    .only(name)
                    .and_then(|person| self.of.get(&person));
                person.map(|at| &self.people[*at])
            }
        };
        Some(person.map_or(name, |person| &person.name).clone())
    }
}

/// The name to show: a full one if there is one, else what the rows call them
/// most often, "Mr. Darcy" rather than a "Fitz" that comes once. Where no
/// passage was asked, one without a title, then the longest.
fn fullest<'a>(called: &[(&'a str, usize)], whose: &Whose) -> &'a str {
    let sort = |name: &str| whose.sort_of(name);
    let is_asked = called.iter().any(|(name, _)| sort(name).is_some());
    let rank = |(name, times): &&(&str, usize)| {
        let (title, words) = split_title(name);
        let is_full = sort(name) == Some(Sort::Full);
        (
            // "lady Lucas" is a slip of the book's.
            !name.starts_with(char::is_lowercase),
            is_full,
            title.is_none() && (is_full || !is_asked),
            if is_asked { *times } else { 0 },
            words.len(),
            name.chars().count(),
        )
    };
    called.iter().max_by_key(rank).map_or("", |(name, _)| *name)
}

/// The rows as ties between people. The book says most things more than once:
/// one row stands for them all, the plainest and then the first.
fn ties(
    known: &Known<'_>,
    rows: Vec<Relation>,
    changes: &[RelationChange],
    place_in_chunk: impl Fn(i64, &str) -> AppResult<Option<i64>>,
) -> AppResult<Vec<Tie>> {
    let mut found: Vec<Tie> = Vec::new();
    for row in rows {
        if row.kind == SAME_PERSON {
            continue;
        }
        let person = |name| known.person(row.chunk_index, name).map(|p| p.id.clone());
        let (Some(a), Some(b)) = (person(&row.a_printed), person(&row.b_printed)) else {
            continue;
        };
        if a == b {
            continue;
        }
        // Changes come in reading order, and the last one holds.
        let change = changes
            .iter()
            .enumerate()
            .rfind(|(_, change)| change.relation_id == row.id);
        let change = match change {
            Some((order, change)) => Some(TieChange {
                status: change.status.clone(),
                quote: change.quote.clone(),
                speaker: known.speaker(None, change.said_by.as_ref()),
                order,
                at: (
                    change.chunk_index,
                    // It counts from the end of its chapter, past its words.
                    place_in_chunk(change.chunk_index, &change.quote)?.unwrap_or(i64::MAX),
                ),
            }),
            None => None,
        };
        let tie = Tie {
            a,
            b,
            speaker: known.speaker(Some(row.chunk_index), row.said_by.as_ref()),
            change,
            at: (
                row.chunk_index,
                // Words not in this chunk stand in one before it.
                place_in_chunk(row.chunk_index, &row.quote)?.unwrap_or(0),
            ),
            id: row.id,
            tie_type: row.kind,
            tie_word: row.tie_word,
            kind: row.basis,
            note: row.note,
            quote: row.quote,
            chunk_id: row.chunk_id,
            section_index: row.section_index,
            chunk_index: row.chunk_index,
            char_start: row.char_start,
            char_end: row.char_end,
            section_title: None,
            section_href: None,
        };
        match found.iter_mut().find(|other| says_the_same(other, &tie)) {
            // In place, so that the list does not move under the reader.
            Some(other) if stands_for(&tie, other) => *other = tie,
            Some(_) => {}
            None => found.push(tie),
        }
    }
    Ok(found)
}

/// Whether a tie read later says it better than the one before: the plainest
/// does, except that what the story takes back or changes is never hidden.
fn stands_for(tie: &Tie, before: &Tie) -> bool {
    let changed_at = |tie: &Tie| tie.change.as_ref().map(|change| change.order);
    let plainness = |tie: &Tie| match tie.kind.as_str() {
        "stated" => 0,
        "said" => 1,
        _ => 2,
    };
    match (changed_at(tie), changed_at(before)) {
        (None, None) => plainness(tie) < plainness(before),
        (tie, before) => tie > before,
    }
}

/// Whether two ties would read the same, `other` being the later one.
fn says_the_same(one: &Tie, other: &Tie) -> bool {
    // Said again after the story took it back, it is news.
    let after = |change: &TieChange| other.at > change.at;
    if one.tie_type != other.tie_type || one.change.as_ref().is_some_and(after) {
        return false;
    }
    same_tie(
        &one.tie_type,
        ((&one.a, &one.b), &one.tie_word),
        ((&other.a, &other.b), &other.tie_word),
    )
}

/// Whether two ties of one type, each with its ends and the book's word for it,
/// are the same.
fn same_tie<T: PartialEq>(
    tie_type: &str,
    ((a, b), word): ((T, T), &str),
    ((other_a, other_b), other_word): ((T, T), &str),
) -> bool {
    let same_way = a == other_a && b == other_b;
    let turned = a == other_b && b == other_a;
    match tie_type {
        "spouse" | "sibling" | "friend" | "enemy" => same_way || turned,
        // An aunt and a cousin are both relatives.
        "relative" => {
            (same_way || turned) && foldable_name_text(word) == foldable_name_text(other_word)
        }
        _ => same_way,
    }
}

/// The two parts of an id that is no name: a name that is somebody else's too,
/// and a chunk where it means this person.
pub(crate) fn name_and_chunk(id: &str) -> Option<(&str, i64)> {
    let (name, chunk) = id.strip_suffix(')')?.rsplit_once(" (")?;
    Some((name, chunk.parse().ok()?))
}

/// Whom the reader means by the text they pressed: a name exactly, or else a
/// shorter or longer form of one. Nobody when it could be two people, and a
/// family name could be anybody's who has it. A box in the list or the graph
/// is asked for by its id where its name is somebody else's too. That id stays
/// good when passages that come in later give the person another one.
pub(crate) fn person_of(people: &[Person], picked: &str) -> Option<String> {
    who_is(people, picked).ok()
}

/// Whom the text could mean when `person_of` can't tell: the ids of everybody
/// it fits, and nobody when it means one person or fits none.
pub(crate) fn could_be(people: &[Person], picked: &str) -> Vec<String> {
    who_is(people, picked).err().unwrap_or_default()
}

/// The person, or else the ids of those it could be.
fn who_is(people: &[Person], picked: &str) -> Result<String, Vec<String>> {
    if let Some(person) = people.iter().find(|person| person.id == picked) {
        return Ok(person.id.clone());
    }
    if let Some((name, chunk)) = name_and_chunk(picked) {
        let is_there = |said: &(String, i64)| said.0 == name && said.1 == chunk;
        let person = people.iter().find(|one| one.said_in.iter().any(is_there));
        return person.map(|person| person.id.clone()).ok_or_else(Vec::new);
    }
    let picked = picked.trim().replace('\u{2019}', "'");
    let picked = picked
        .strip_suffix("'s")
        .or_else(|| picked.strip_suffix('\''))
        .unwrap_or(&picked);
    let wanted = foldable_name_text(picked);
    if wanted.is_empty() {
        return Err(Vec::new());
    }
    let fitting = |fits: &dyn Fn(&str) -> bool| -> Vec<&Person> {
        let has_one = |person: &&Person| person.names.iter().any(|name| fits(name));
        people.iter().filter(has_one).collect()
    };
    let ids = |found: &[&Person]| found.iter().map(|person| person.id.clone()).collect();
    let exact = fitting(&|name| foldable_name_text(name) == wanted);
    if let [person] = exact[..] {
        return Ok(person.id.clone());
    }
    // The words of a name alone: without its title, and without the dots
    // between the parts of a foreign name in Chinese.
    let bare = |name: &str| foldable_name_text(&split_title(name).1.join(" "));
    let core = bare(picked);
    if core.is_empty() {
        return Err(ids(&exact));
    }
    let a_form = |name: &str| {
        let name_text = bare(name);
        alike(name, picked) && (name_occurs(&name_text, &core) || name_occurs(&core, &name_text))
    };
    let alike = fitting(&a_form);
    let any = fitting(&|name| a_form(name) || name_occurs(&bare(name), &core));
    match (&alike[..], any.len()) {
        ([person], 1) => Ok(person.id.clone()),
        _ if !exact.is_empty() => Err(ids(&exact)),
        // Everybody with the name in theirs, but not Mr. Bennet for "Miss Bennet".
        _ => Err(ids(&fitting(&|name| {
            let (title, own) = (split_title(picked).0, split_title(name).0);
            a_form(name)
                || name_occurs(&bare(name), &core)
                    && (title.is_none() || own.is_none() || title == own)
        }))),
    }
}

#[cfg(test)]
#[path = "view_tests.rs"]
mod tests;
