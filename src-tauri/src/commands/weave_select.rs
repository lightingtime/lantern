//! Which weave candidates to draw in a Chinese book, decided locally.
//!
//! The model's superset is cut down by the same internal estimate pregloss
//! uses (θ, `commands::pregloss_select`), the reader's per-word verdicts and
//! the vocabulary book. Every candidate is one of two kinds
//! (docs: /mnt/project-files/annotation-split-2026-12-08/):
//!
//! - a **new** word, a little above the reader (they know it with 10–70%
//!   probability, or said they don't know it): learnt from the Chinese around
//!   it, so it carries the small Chinese hint once per book;
//! - a **base** word the reader knows (70–99.5%), or a whole simple sentence:
//!   drawn without a hint, it is the English the reader reads fluently.
//!
//! The reader's `weave_mode` selects progressively more and harder words and
//! sentences. The page sets each mode's sentence share and caps total swaps.
//!
//! | priority | what | Chinese hint |
//! | --- | --- | --- |
//! | 0 | a confirmed, non-mastered word in the vocabulary book | once per book if `new` or recently forgotten / low-stability `learning`; never for consolidating words |
//! | 1 | new: a word the reader said they don't know | once per book |
//! | 2 | new: an edge word already used in an earlier chapter | once per book |
//! | 3 | new: a word at the reader's edge, easy enough to guess | once per book |
//! | 4 | base: a word the reader knows | never |
//! | 5 | base: a whole sentence | never |
//!
//! "Once per book" is the anchor: the first place the word was drawn keeps
//! the small Chinese hint above it, and nowhere else does. The page decides
//! where that is (it is the one that knows what fits a sentence) and claims it
//! here; first claim wins.
//!
//! One Chinese word maps to one English word for the whole book: the mapping
//! from the earliest chapter the model saw it in wins over later ones.

use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::pregloss_select::{
    lemma_key, level_rank, load_estimate, overrides, probability_known, Estimate,
};
use crate::commands::sentence_gloss::{sentence_key, FEEDBACK_SENSE};
use crate::commands::weave::{WeaveItem, PROMPT_VERSION};
use crate::db::Db;
use crate::error::AppResult;
use crate::word_frequency::{lookup_with, FormIndex};

/// Minimum probability of knowing a word in each approach.
const REVIEW_MIN: f64 = 0.85;
const MIXED_MIN: f64 = 0.2;
const STRETCH_MIN: f64 = 0.1;
/// From here up a word counts as known: a base word, not a new one.
const BASE_KNOWN: f64 = 0.7;
/// Above this a word is too easy even to be worth reading in English.
const MAX_KNOWN: f64 = 0.995;
/// New words not seen in an earlier chapter, at most, per chapter: few, so
/// each comes back often enough to be learnt.
const MAX_FRESH_NEW_PER_SECTION: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WeaveMode {
    /// 巩固: easiest known words and sentences.
    Consolidate,
    /// 混合: known and edge words, and a wider sentence band; the default.
    Mixed,
    /// 进阶: harder edge words and sentences.
    Stretch,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VisibleWeave {
    /// All harder approaches can use the same candidate, even after a
    /// settings change while this cache read or fill was in flight.
    pub min_mode: WeaveMode,
    pub quote: String,
    pub english: String,
    pub lemma: String,
    pub level: String,
    pub priority: u8,
    pub guess: u8,
    pub in_vocab: bool,
    /// A word a little above the reader: the page keeps these few.
    pub is_new: bool,
    /// A whole sentence: `quote` is the Chinese sentence.
    pub sentence: bool,
    /// The anchor is in this section: draw the hint at this occurrence of
    /// `quote` (0-based, among all its occurrences in the section's text).
    pub gloss_ordinal: Option<i64>,
    /// No anchor anywhere yet: the first place the page draws it gets the
    /// hint, and the page claims it.
    pub needs_anchor: bool,
    pub chunk_char_start: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub quote: String,
    pub section_index: i64,
    pub ordinal: i64,
}

/// FSRS stability (in days) below which a `learning` vocabulary word still
/// carries a one-time Chinese hint on its first weave occurrence.
const WEAVE_VOCAB_LOW_STABILITY_DAYS: f64 = 3.0;

/// Everything `select` needs to know about the reader and the book.
pub struct Context<'a> {
    pub estimate: &'a Estimate,
    /// (lemma, sense) → known, from `pregloss_feedback`.
    pub overrides: &'a HashMap<(String, String), bool>,
    /// Lowercased confirmed, non-mastered vocabulary-book words (Priority 0).
    pub vocab: &'a HashSet<String>,
    /// Subset of `vocab` words that are `new` or recently forgotten / low-stability
    /// `learning` and therefore allowed a one-time Chinese hint on first appearance.
    pub vocab_hints: &'a HashSet<String>,
    /// Lemmas the book already drew in earlier sections.
    pub used_before: &'a HashSet<String>,
    pub anchors: &'a HashMap<String, Anchor>,
    pub section_index: i64,
    pub mode: WeaveMode,
}

fn difficulty(item: &WeaveItem, rank: Option<u32>) -> f64 {
    match rank {
        Some(rank) => (rank.max(1) as f64).ln(),
        None => level_rank(&item.level).ln(),
    }
}

fn priority(
    item: &WeaveItem,
    context: &Context<'_>,
    in_vocab: bool,
    rank: Option<u32>,
) -> Option<(u8, WeaveMode)> {
    if item.sentence {
        if context
            .overrides
            .get(&(sentence_key(&item.english), FEEDBACK_SENSE.to_string()))
            == Some(&true)
        {
            return None;
        }
        // Keep candidates for planWeave to toggle locally in every mode.
        return Some((5, WeaveMode::Consolidate));
    }
    if in_vocab {
        return Some((0, WeaveMode::Consolidate));
    }
    match context.overrides.get(&(item.lemma.clone(), String::new())) {
        Some(false) => return Some((1, WeaveMode::Mixed)),
        Some(true) => return Some((4, WeaveMode::Consolidate)),
        None => {}
    }
    let known = probability_known(context.estimate.effective(), difficulty(item, rank));
    if !(STRETCH_MIN..=MAX_KNOWN).contains(&known) {
        return None;
    }
    let min_mode = if known >= REVIEW_MIN {
        WeaveMode::Consolidate
    } else if known >= MIXED_MIN {
        WeaveMode::Mixed
    } else {
        WeaveMode::Stretch
    };
    if known >= BASE_KNOWN {
        Some((4, min_mode))
    } else if item.guess >= 3 {
        None
    } else if context.used_before.contains(&item.lemma) {
        Some((2, min_mode))
    } else {
        Some((3, min_mode))
    }
}

pub fn select(
    items: impl IntoIterator<Item = (Option<i64>, WeaveItem)>,
    context: &Context<'_>,
    rank_of: impl Fn(&str) -> Option<u32>,
) -> Vec<VisibleWeave> {
    let mut seen = HashSet::new();
    let mut mixed = HashSet::new();
    let mut candidates: Vec<_> = items
        .into_iter()
        .filter_map(|(chunk_char_start, item)| {
            if !seen.insert(item.quote.clone()) {
                return None;
            }
            let in_vocab = !item.sentence
                && (context.vocab.contains(&item.lemma)
                    || context.vocab.contains(&item.english.to_lowercase()));
            let vocab_hint = in_vocab
                && (context.vocab_hints.contains(&item.lemma)
                    || context.vocab_hints.contains(&item.english.to_lowercase()));
            let (priority, mut min_mode) = priority(&item, context, in_vocab, rank_of(&item.lemma))?;
            if priority == 3 && min_mode == WeaveMode::Mixed {
                if mixed.len() < MAX_FRESH_NEW_PER_SECTION {
                    mixed.insert(item.lemma.clone());
                } else if !mixed.contains(&item.lemma) {
                    min_mode = WeaveMode::Stretch;
                }
            }
            if min_mode > context.mode {
                return None;
            }
            let is_new = (1..=3).contains(&priority);
            let hinted = is_new || vocab_hint;
            let anchor = context.anchors.get(&item.lemma);
            let gloss_ordinal = anchor
                .filter(|anchor| {
                    hinted
                        && anchor.section_index == context.section_index
                        && anchor.quote == item.quote
                })
                .map(|anchor| anchor.ordinal);
            Some(VisibleWeave {
                min_mode,
                needs_anchor: hinted && anchor.is_none(),
                gloss_ordinal,
                in_vocab,
                is_new,
                sentence: item.sentence,
                priority,
                guess: item.guess,
                chunk_char_start,
                quote: item.quote,
                english: item.english,
                lemma: item.lemma,
                level: item.level,
            })
        })
        .collect();

    // Reserve Mixed's lemmas first, even when Stretch-only words come
    // earlier in the chapter. Both approaches can then share one response.
    candidates.retain(|item| {
        if item.priority != 3 || mixed.contains(&item.lemma) {
            return true;
        }
        mixed.len() < 2 * MAX_FRESH_NEW_PER_SECTION && mixed.insert(item.lemma.clone())
    });
    candidates
}

fn person_names(conn: &Connection, book_id: &str) -> AppResult<Vec<String>> {
    let mut statement = conn.prepare(
        "SELECT canonical, alias FROM book_person_aliases
         WHERE book_id = ?1 AND kind = 'name'",
    )?;
    let rows = statement.query_map(params![book_id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for row in rows {
        let (canonical, alias) = row?;
        for raw in [canonical, alias] {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
                names.push(trimmed.to_string());
            }
        }
    }
    Ok(names)
}

/// A word quote is part of a person's name, or holds one. A one-character
/// alias (a surname such as 林) only blocks a quote equal to it: as a
/// substring it would knock out every ordinary word sharing the character.
fn matches_person_name(quote: &str, names: &[String]) -> bool {
    names.iter().any(|name| {
        name.contains(quote) || (name.chars().count() >= 2 && quote.contains(name.as_str()))
    })
}

/// Every cached item of the book, in reading order, tagged with its section
/// and its chunk's start. A chunk not yet asked at the current prompt version
/// shows its newest older answer meanwhile, so upgrading the prompt never
/// blanks a page that had words on it.
fn book_items(conn: &Connection, book_id: &str) -> AppResult<Vec<(i64, Option<i64>, WeaveItem)>> {
    let names = person_names(conn, book_id)?;
    let mut statement = conn.prepare(
        "SELECT section_index, chunk_char_start, chunk_hash, prompt_version, items_json
         FROM weave_cache
         WHERE book_id = ?1 AND prompt_version <= ?2
         ORDER BY section_index, chunk_char_start, chunk_hash, prompt_version DESC",
    )?;
    let rows = statement.query_map(params![book_id, PROMPT_VERSION], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, Option<i64>>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(4)?,
        ))
    })?;
    let mut items = Vec::new();
    let mut taken: HashSet<(i64, String)> = HashSet::new();
    for row in rows {
        let (section, start, hash, json) = row?;
        if !taken.insert((section, hash)) {
            continue;
        }
        let parsed: Vec<WeaveItem> = serde_json::from_str(&json).unwrap_or_default();
        items.extend(parsed.into_iter().filter_map(|item| {
            if !item.sentence && !names.is_empty() && matches_person_name(&item.quote, &names) {
                return None;
            }
            Some((section, start, item))
        }));
    }
    Ok(items)
}

/// Whether part of the book was answered by an older prompt version: opening
/// it then asks the shelf runner to bring the whole book up to date.
pub(crate) fn has_outdated_rows(conn: &Connection, book_id: &str) -> AppResult<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM weave_cache WHERE book_id = ?1 AND prompt_version < ?2 LIMIT 1",
            params![book_id, PROMPT_VERSION],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// One section's items with the book-wide mapping applied, plus the lemmas
/// earlier sections drew.
pub fn section_items(
    book: Vec<(i64, Option<i64>, WeaveItem)>,
    section_index: i64,
) -> (Vec<(Option<i64>, WeaveItem)>, HashSet<String>) {
    let mut canonical: HashMap<String, WeaveItem> = HashMap::new();
    let mut used_before = HashSet::new();
    let mut here = Vec::new();
    for (section, start, item) in book {
        if section < section_index && !item.sentence {
            used_before.insert(item.lemma.clone());
        }
        let mapped = canonical
            .entry(item.quote.clone())
            .or_insert_with(|| item.clone())
            .clone();
        if section == section_index {
            here.push((start, mapped));
        }
    }
    (here, used_before)
}

fn vocab_needs_gentle_hint(
    mastery: &str,
    review_count: i64,
    last_review_rating: Option<&str>,
    fsrs_stability: Option<f64>,
) -> bool {
    match mastery {
        "new" => true,
        "learning" => {
            review_count == 0
                || last_review_rating == Some("again")
                || fsrs_stability.is_some_and(|stability| stability < WEAVE_VOCAB_LOW_STABILITY_DAYS)
        }
        _ => false,
    }
}

/// Confirmed, non-mastered vocabulary-book words for Priority 0, plus the
/// subset of them that still need a one-time Chinese hint (`new`, or
/// recently forgotten / low-stability `learning`).
fn vocab_words(conn: &Connection) -> AppResult<(HashSet<String>, HashSet<String>)> {
    let mut statement = conn.prepare(
        "SELECT lower(trim(word)), mastery, review_count, last_review_rating, fsrs_stability
         FROM vocab_words
         WHERE list_status = 'confirmed'
         ORDER BY updated_at DESC, id ASC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
            row.get::<_, Option<String>>(3)?,
            row.get::<_, Option<f64>>(4)?,
        ))
    })?;
    let mut seen = HashSet::new();
    let mut words = HashSet::new();
    let mut hints = HashSet::new();
    for row in rows {
        let (word, mastery, review_count, last_review_rating, fsrs_stability) = row?;
        if word.is_empty() || !seen.insert(word.clone()) {
            continue;
        }
        if mastery == "mastered" {
            continue;
        }
        if vocab_needs_gentle_hint(
            &mastery,
            review_count,
            last_review_rating.as_deref(),
            fsrs_stability,
        ) {
            hints.insert(word.clone());
        }
        words.insert(word);
    }
    Ok((words, hints))
}

fn anchors(conn: &Connection, book_id: &str) -> AppResult<HashMap<String, Anchor>> {
    let mut statement = conn.prepare(
        "SELECT lemma, quote, section_index, ordinal FROM weave_anchor WHERE book_id = ?1",
    )?;
    let rows = statement.query_map(params![book_id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            Anchor {
                quote: row.get(1)?,
                section_index: row.get(2)?,
                ordinal: row.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<Result<_, _>>()?)
}

pub(crate) fn visible_for(
    db: &Db,
    book_id: &str,
    section_index: i64,
) -> AppResult<Vec<VisibleWeave>> {
    let (book, estimate, overrides, (vocab, vocab_hints), anchors) = {
        let conn = db.reader();
        (
            book_items(&conn, book_id)?,
            load_estimate(&conn)?,
            overrides(&conn)?,
            vocab_words(&conn)?,
            anchors(&conn, book_id)?,
        )
    };
    let (items, used_before) = section_items(book, section_index);
    let context = Context {
        estimate: &estimate,
        overrides: &overrides,
        vocab: &vocab,
        vocab_hints: &vocab_hints,
        used_before: &used_before,
        anchors: &anchors,
        section_index,
        mode: WeaveMode::Stretch,
    };
    let forms = FormIndex::new(db);
    Ok(select(items, &context, |lemma| {
        lookup_with(&forms, lemma)
            .ok()
            .flatten()
            .map(|entry| entry.rank)
    }))
}

/// The weave items to draw in one section, from the local cache only —
/// never calls a model. Re-run after feedback or a vocabulary change.
#[tauri::command(async)]
pub fn weave_visible(
    book_id: String,
    section_index: i64,
    db: State<'_, Db>,
) -> AppResult<Vec<VisibleWeave>> {
    visible_for(&db, &book_id, section_index)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorClaim {
    pub lemma: String,
    pub quote: String,
    pub ordinal: i64,
}

fn claim(db: &Db, book_id: &str, section_index: i64, claims: &[AnchorClaim]) -> AppResult<()> {
    let conn = db
        .conn
        .lock()
        .map_err(|error| crate::error::AppError::Other(error.to_string()))?;
    let now = crate::time::now_ms();
    for claim in claims {
        let lemma = lemma_key(&claim.lemma);
        if lemma.is_empty() || claim.quote.is_empty() || claim.ordinal < 0 {
            continue;
        }
        conn.execute(
            "INSERT OR IGNORE INTO weave_anchor
             (book_id, lemma, quote, section_index, ordinal, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                book_id,
                lemma,
                claim.quote,
                section_index,
                claim.ordinal,
                now
            ],
        )?;
    }
    Ok(())
}

/// Records where a word's once-per-book Chinese hint lives. First claim wins.
#[tauri::command]
pub fn weave_claim_anchors(
    book_id: String,
    section_index: i64,
    anchors: Vec<AnchorClaim>,
    db: State<'_, Db>,
) -> AppResult<()> {
    claim(&db, &book_id, section_index, &anchors)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn item(quote: &str, lemma: &str, level: &str, guess: u8) -> WeaveItem {
        WeaveItem {
            quote: quote.to_string(),
            english: lemma.to_string(),
            lemma: lemma.to_string(),
            level: level.to_string(),
            guess,
            sentence: false,
        }
    }

    fn sentence(quote: &str, english: &str) -> WeaveItem {
        WeaveItem {
            quote: quote.to_string(),
            english: english.to_string(),
            lemma: String::new(),
            level: "A2".to_string(),
            guess: 1,
            sentence: true,
        }
    }

    fn ranks(lemma: &str) -> Option<u32> {
        match lemma {
            "door" => Some(300),
            "hesitate" => Some(3_000),
            "heavy" => Some(1_200),
            "quiet" => Some(1_800),
            "gaunt" => Some(14_000),
            _ => None,
        }
    }

    fn settled() -> Estimate {
        Estimate {
            evidence: 20,
            ..Estimate::seeded("B1")
        }
    }

    struct World {
        estimate: Estimate,
        overrides: HashMap<(String, String), bool>,
        vocab: HashSet<String>,
        vocab_hints: HashSet<String>,
        used_before: HashSet<String>,
        anchors: HashMap<String, Anchor>,
        mode: WeaveMode,
    }

    impl World {
        fn new() -> Self {
            Self {
                estimate: settled(),
                overrides: HashMap::new(),
                vocab: HashSet::new(),
                vocab_hints: HashSet::new(),
                used_before: HashSet::new(),
                anchors: HashMap::new(),
                mode: WeaveMode::Mixed,
            }
        }

        fn run(&self, items: Vec<WeaveItem>, section_index: i64) -> Vec<VisibleWeave> {
            let context = Context {
                estimate: &self.estimate,
                overrides: &self.overrides,
                vocab: &self.vocab,
                vocab_hints: &self.vocab_hints,
                used_before: &self.used_before,
                anchors: &self.anchors,
                section_index,
                mode: self.mode,
            };
            select(
                items.into_iter().map(|item| (Some(0), item)),
                &context,
                ranks,
            )
        }
    }

    fn summary(visible: &[VisibleWeave]) -> Vec<String> {
        visible
            .iter()
            .map(|item| format!("{}:{}", item.lemma, item.priority))
            .collect()
    }

    fn edge_words() -> Vec<WeaveItem> {
        vec![
            item("门", "door", "A1", 1),
            item("犹豫", "hesitate", "B1", 1),
            item("憔悴", "gaunt", "C1", 1),
            item("沉重", "heavy", "A2", 3),
            item("安静", "quiet", "A2", 2),
            sentence("屋里很安静。", "It was quiet in the room."),
        ]
    }

    #[test]
    fn known_words_are_base_edge_words_are_new_and_too_hard_ones_left_alone() {
        let world = World::new();
        let visible = world.run(edge_words(), 0);
        // door/heavy/quiet are known (base, no hint); hesitate sits at the
        // reader's edge (new, hinted once); gaunt is too hard to guess.
        assert_eq!(
            summary(&visible),
            vec!["door:4", "hesitate:3", "heavy:4", "quiet:4", ":5"]
        );
        let hesitate = &visible[1];
        assert!(hesitate.is_new && hesitate.needs_anchor && hesitate.gloss_ordinal.is_none());
        assert!(visible
            .iter()
            .filter(|item| item.lemma != "hesitate")
            .all(|item| !item.is_new && !item.needs_anchor));
        assert!(visible[4].sentence);
    }

    #[test]
    fn harder_modes_add_harder_words_without_losing_sentences() {
        let mut world = World::new();
        world.mode = WeaveMode::Consolidate;
        assert_eq!(
            summary(&world.run(edge_words(), 0)),
            vec!["door:4", "heavy:4", ":5"]
        );
        world.mode = WeaveMode::Mixed;
        assert_eq!(
            summary(&world.run(edge_words(), 0)),
            vec!["door:4", "hesitate:3", "heavy:4", "quiet:4", ":5"]
        );
        world.mode = WeaveMode::Stretch;
        assert_eq!(
            summary(&world.run(edge_words(), 0)),
            vec![
                "door:4",
                "hesitate:3",
                "gaunt:3",
                "heavy:4",
                "quiet:4",
                ":5"
            ]
        );
        let visible = world.run(edge_words(), 0);
        let modes: Vec<_> = visible.iter().map(|item| item.min_mode).collect();
        use WeaveMode::{Consolidate, Mixed, Stretch};
        assert_eq!(
            modes,
            [Consolidate, Mixed, Stretch, Consolidate, Mixed, Consolidate]
        );
    }

    #[test]
    fn earlier_stretch_words_do_not_crowd_out_mixed_lemmas() {
        let mut world = World::new();
        world.estimate = Estimate::seeded("B1");
        world.mode = WeaveMode::Stretch;
        let items = (0..24)
            .map(|i| {
                let level = if i < 16 { "B2" } else { "B1" };
                item(&format!("词{i}"), &format!("word{i}"), level, 1)
            })
            .collect();
        let visible = world.run(items, 0);
        assert_eq!(visible.len(), 16);
        assert!(visible[..8].iter().all(|i| i.min_mode == WeaveMode::Stretch));
        assert!(visible[8..].iter().all(|i| i.min_mode == WeaveMode::Mixed));
    }

    #[test]
    fn a_chapter_introduces_only_a_few_fresh_new_words() {
        let world = World::new();
        let quotes = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸"];
        let items: Vec<_> = quotes
            .iter()
            .enumerate()
            .map(|(index, quote)| {
                let mut item = item(quote, "hesitate", "B1", 1);
                item.lemma = format!("word{index}");
                item.english = item.lemma.clone();
                item
            })
            .collect();
        // Unknown to the frequency list, ranked by their B1 level: new words.
        let visible = world.run(items, 0);
        assert_eq!(visible.len(), MAX_FRESH_NEW_PER_SECTION);
        assert!(visible.iter().all(|item| item.priority == 3));
    }

    #[test]
    fn vocabulary_words_always_come_first_and_never_carry_chinese() {
        let mut world = World::new();
        world.vocab.insert("gaunt".into());
        let visible = world.run(vec![item("憔悴", "gaunt", "C1", 3)], 0);
        assert_eq!(summary(&visible), vec!["gaunt:0"]);
        assert!(visible[0].in_vocab);
        assert!(!visible[0].needs_anchor);
        assert_eq!(visible[0].gloss_ordinal, None);
    }

    #[test]
    fn verdicts_and_earlier_chapters_reorder_the_rest() {
        let mut world = World::new();
        world
            .overrides
            .insert(("gaunt".into(), String::new()), false);
        world.overrides.insert(("door".into(), String::new()), true);
        world.used_before.insert("hesitate".into());
        let visible = world.run(
            vec![
                item("憔悴", "gaunt", "C1", 3),
                item("门", "door", "A1", 1),
                item("犹豫", "hesitate", "B1", 1),
            ],
            0,
        );
        assert_eq!(summary(&visible), vec!["gaunt:1", "door:4", "hesitate:2"]);
        // A word the reader knows is drawn without a hint, so it needs no anchor.
        assert!(!visible[1].needs_anchor);
    }

    #[test]
    fn the_hint_stays_where_it_was_first_drawn() {
        let mut world = World::new();
        world.anchors.insert(
            "hesitate".into(),
            Anchor {
                quote: "犹豫".into(),
                section_index: 2,
                ordinal: 1,
            },
        );
        let here = world.run(vec![item("犹豫", "hesitate", "B1", 1)], 2);
        assert_eq!(here[0].gloss_ordinal, Some(1));
        assert!(!here[0].needs_anchor);
        let later = world.run(vec![item("犹豫", "hesitate", "B1", 1)], 3);
        assert_eq!(later[0].gloss_ordinal, None);
        assert!(!later[0].needs_anchor);
        // Another Chinese word for the same English shares the one hint.
        let synonym = world.run(vec![item("迟疑", "hesitate", "B1", 1)], 2);
        assert_eq!(synonym[0].gloss_ordinal, None);
        assert!(!synonym[0].needs_anchor);
    }

    #[test]
    fn one_chinese_word_keeps_one_english_word_for_the_whole_book() {
        let mut later = item("犹豫", "waver", "C1", 2);
        later.english = "waver".into();
        let book = vec![
            (0, Some(0), item("安静", "quiet", "A2", 1)),
            (1, Some(0), item("犹豫", "hesitate", "B1", 1)),
            (3, Some(0), later),
            (3, Some(500), item("沉重", "heavy", "A2", 1)),
        ];
        let (here, used_before) = section_items(book, 3);
        let english: Vec<_> = here.iter().map(|(_, item)| item.english.as_str()).collect();
        assert_eq!(english, vec!["hesitate", "heavy"]);
        assert_eq!(here[1].0, Some(500));
        assert!(used_before.contains("quiet") && used_before.contains("hesitate"));
        assert!(!used_before.contains("heavy"));
    }

    #[test]
    fn anchors_are_first_come_first_served() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('book1', '测试', '作者', 'books/test.epub', 'reading', 0, 0, 0)",
                [],
            )
            .unwrap();
        let claim_at = |section: i64, ordinal: i64| {
            claim(
                &db,
                "book1",
                section,
                &[AnchorClaim {
                    lemma: "Hesitate".into(),
                    quote: "犹豫".into(),
                    ordinal,
                }],
            )
            .unwrap();
        };
        claim_at(4, 2);
        claim_at(1, 0);
        let stored = anchors(&db.reader(), "book1").unwrap();
        assert_eq!(
            stored.get("hesitate"),
            Some(&Anchor {
                quote: "犹豫".into(),
                section_index: 4,
                ordinal: 2
            })
        );
    }

    #[test]
    fn a_one_character_alias_only_blocks_itself() {
        let names = vec!["林".to_string(), "林安静".to_string()];
        assert!(matches_person_name("林", &names));
        assert!(matches_person_name("安静", &names));
        assert!(!matches_person_name("树林", &names));
    }

    fn setup_book_db() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        for id in ["book1", "book2"] {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES (?1, '测试', '作者', 'books/test.epub', 'reading', 0, 0, 0)",
                params![id],
            )
            .unwrap();
        }
        drop(conn);
        (dir, db)
    }

    fn seed_weave_cache(
        conn: &Connection,
        book_id: &str,
        section_index: i64,
        chunk_hash: &str,
        prompt_version: i64,
        items: &[WeaveItem],
    ) {
        let json = serde_json::to_string(items).unwrap();
        conn.execute(
            "INSERT INTO weave_cache
               (book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5, 0)",
            params![book_id, section_index, chunk_hash, prompt_version, json],
        )
        .unwrap();
    }

    fn seed_person_alias(
        conn: &Connection,
        id: &str,
        book_id: &str,
        canonical: &str,
        alias: &str,
        kind: &str,
    ) {
        conn.execute(
            "INSERT INTO book_person_aliases
               (id, book_id, canonical, alias, source, mentions, created_at, kind)
             VALUES (?1, ?2, ?3, ?4, 'auto', 1, 0, ?5)",
            params![id, book_id, canonical, alias, kind],
        )
        .unwrap();
    }

    #[test]
    fn changing_modes_keeps_cached_v2_sentences_for_the_reader_switch() {
        let (_dir, db) = setup_book_db();
        {
            let conn = db.conn.lock().unwrap();
            seed_weave_cache(
                &conn,
                "book1",
                0,
                "c1",
                2,
                &[
                    sentence("门忽然打开了。", "The door suddenly opened."),
                    item("独立书店", "independent bookshop", "B2", 1),
                ],
            );
        }
        for mode in ["consolidate", "mixed", "stretch"] {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params!["weave_mode", mode],
                )
                .unwrap();
            let visible = visible_for(&db, "book1", 0).unwrap();
            assert_eq!(summary(&visible), vec![":5", "independent bookshop:3"]);
            assert!(visible[0].sentence);
            let json = serde_json::to_value(visible).unwrap();
            assert_eq!(json[0]["minMode"], "consolidate");
            assert_eq!(json[1]["minMode"], "stretch");
        }
    }

    #[test]
    fn person_names_and_aliases_are_dropped_for_words_but_kept_for_sentences() {
        let (_dir, db) = setup_book_db();
        {
            let conn = db.conn.lock().unwrap();
            seed_person_alias(&conn, "a1", "book1", "林安静", "小安", "name");
            seed_person_alias(&conn, "a2", "book1", "张三", "三哥", "name");
            seed_person_alias(&conn, "a3", "book1", "林安静", "沉重", "description");
            seed_person_alias(&conn, "a4", "book2", "犹豫", "迟疑", "name");
            seed_weave_cache(
                &conn,
                "book1",
                0,
                "c1",
                1,
                &[
                    item("林安静", "quiet", "A2", 1),
                    item("安静", "quiet", "A2", 1),
                    item("小安", "peace", "A2", 1),
                    item("老三哥", "brother", "A2", 1),
                    item("沉重", "heavy", "A2", 1),
                    item("犹豫", "hesitate", "B1", 1),
                    sentence(
                        "林安静和小安推开了门。",
                        "Lin Anjing and Xiao An opened the door.",
                    ),
                ],
            );
        }
        let items = book_items(&db.reader(), "book1").unwrap();
        let quotes: Vec<_> = items
            .iter()
            .map(|(_, _, item)| item.quote.as_str())
            .collect();
        assert_eq!(quotes, vec!["沉重", "犹豫", "林安静和小安推开了门。"]);

        let visible = visible_for(&db, "book1", 0).unwrap();
        let visible_quotes: Vec<_> = visible.iter().map(|item| item.quote.as_str()).collect();
        assert!(visible_quotes.contains(&"沉重"));
        assert!(visible_quotes.contains(&"犹豫"));
        assert!(visible_quotes.contains(&"林安静和小安推开了门。"));
        assert!(!visible_quotes.contains(&"林安静"));
        assert!(!visible_quotes.contains(&"安静"));
        assert!(!visible_quotes.contains(&"小安"));
        assert!(!visible_quotes.contains(&"老三哥"));
    }

    #[test]
    fn empty_person_aliases_table_leaves_items_unchanged() {
        let (_dir, db) = setup_book_db();
        {
            let conn = db.conn.lock().unwrap();
            seed_weave_cache(
                &conn,
                "book1",
                0,
                "c1",
                PROMPT_VERSION,
                &[
                    item("安静", "quiet", "A2", 1),
                    item("沉重", "heavy", "A2", 1),
                    sentence("屋里很安静。", "It was quiet in the room."),
                ],
            );
        }
        let items = book_items(&db.reader(), "book1").unwrap();
        let quotes: Vec<_> = items
            .iter()
            .map(|(_, _, item)| item.quote.as_str())
            .collect();
        assert_eq!(quotes, vec!["安静", "沉重", "屋里很安静。"]);

        let visible = visible_for(&db, "book1", 0).unwrap();
        let visible_quotes: Vec<_> = visible.iter().map(|item| item.quote.as_str()).collect();
        assert_eq!(visible_quotes, vec!["安静", "沉重", "屋里很安静。"]);
    }

    #[test]
    fn vocab_words_excludes_mastered_and_watchlist_and_tiers_gentle_hints() {
        let (_dir, db) = setup_book_db();
        {
            let conn = db.conn.lock().unwrap();
            // Confirmed mastered -> excluded from Priority 0 (returns to normal pool).
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, list_status, created_at, updated_at)
                 VALUES ('v-mastered', 'book1', 'gaunt', 'thin', 'mastered', 5, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Watchlist word -> excluded from Priority 0.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, list_status, created_at, updated_at)
                 VALUES ('v-watch', 'book1', 'waver', 'hesitate', 'new', 0, 'watchlist', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed new -> Priority 0 + gentle first-time hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, list_status, created_at, updated_at)
                 VALUES ('v-new', 'book1', 'lantern', 'lamp', 'new', 0, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed learning with `again` rating -> Priority 0 + gentle hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, last_review_rating, fsrs_stability, list_status, created_at, updated_at)
                 VALUES ('v-again', 'book1', 'solitude', 'alone', 'learning', 3, 'again', 4.5, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed learning with low FSRS stability (< 3.0) -> Priority 0 + gentle hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, last_review_rating, fsrs_stability, list_status, created_at, updated_at)
                 VALUES ('v-low-stab', 'book1', 'reverie', 'daydream', 'learning', 2, 'good', 1.8, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed learning with zero reviews -> Priority 0 + gentle hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, list_status, created_at, updated_at)
                 VALUES ('v-zero-rev', 'book1', 'candour', 'frankness', 'learning', 0, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed consolidating learning (reviewed, good, stability >= 3.0) -> Priority 0, NO hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, last_review_rating, fsrs_stability, list_status, created_at, updated_at)
                 VALUES ('v-stable', 'book1', 'steady', 'firm', 'learning', 3, 'good', 6.0, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
            // Confirmed familiar -> Priority 0, NO hint.
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, review_count, last_review_rating, fsrs_stability, list_status, created_at, updated_at)
                 VALUES ('v-familiar', 'book1', 'quiet', 'calm', 'familiar', 4, 'good', 12.0, 'confirmed', 100, 200)",
                [],
            )
            .unwrap();
        }
        let (vocab, hints) = vocab_words(&db.reader()).unwrap();
        assert!(!vocab.contains("gaunt"));
        assert!(!vocab.contains("waver"));
        for active in ["lantern", "solitude", "reverie", "candour", "steady", "quiet"] {
            assert!(vocab.contains(active), "expected {active} in Priority 0 vocab");
        }
        for hinted in ["lantern", "solitude", "reverie", "candour"] {
            assert!(hints.contains(hinted), "expected {hinted} to carry gentle hint");
        }
        for unhinted in ["steady", "quiet"] {
            assert!(!hints.contains(unhinted), "expected {unhinted} to stay active-recall without hint");
        }
    }

    #[test]
    fn select_gives_gentle_hint_to_hinted_vocab_words_and_keeps_mastered_out_of_priority_zero() {
        let mut world = World::new();
        // "gaunt" is mastered (not in world.vocab) -> C1 with guess=3 drops out of Priority 0.
        // "lantern" is confirmed new -> Priority 0 with needs_anchor = true.
        // "steady" is consolidating -> Priority 0 with needs_anchor = false.
        world.vocab.insert("lantern".into());
        world.vocab_hints.insert("lantern".into());
        world.vocab.insert("steady".into());
        let visible = world.run(
            vec![
                item("憔悴", "gaunt", "C1", 3),
                item("灯笼", "lantern", "C1", 3),
                item("稳固", "steady", "C1", 3),
                item("门", "door", "A1", 1),
            ],
            0,
        );
        assert_eq!(summary(&visible), vec!["lantern:0", "steady:0", "door:4"]);
        assert!(visible[0].in_vocab && !visible[0].is_new && visible[0].needs_anchor);
        assert!(visible[1].in_vocab && !visible[1].is_new && !visible[1].needs_anchor);

        // Once claimed, the hinted vocab word renders its hint only at the anchor occurrence.
        world.anchors.insert(
            "lantern".into(),
            Anchor {
                quote: "灯笼".into(),
                section_index: 0,
                ordinal: 2,
            },
        );
        let claimed = world.run(vec![item("灯笼", "lantern", "C1", 3)], 0);
        assert_eq!(claimed[0].gloss_ordinal, Some(2));
        assert!(!claimed[0].needs_anchor);
    }

    #[test]
    fn sentence_known_override_hides_only_that_swapped_sentence() {
        let mut world = World::new();
        world.overrides.insert(
            (
                sentence_key("The door was locked."),
                FEEDBACK_SENSE.to_string(),
            ),
            true,
        );
        world.overrides.insert(
            (
                sentence_key("She opened the window."),
                FEEDBACK_SENSE.to_string(),
            ),
            false,
        );
        let visible = world.run(
            vec![
                sentence("门锁上了。", "The door was locked."),
                sentence("她推开了窗户。", "She opened the window."),
                item("门", "door", "A1", 1),
            ],
            0,
        );
        let quotes: Vec<&str> = visible.iter().map(|entry| entry.quote.as_str()).collect();
        assert_eq!(quotes, vec!["她推开了窗户。", "门"]);
    }

    #[test]
    fn visible_for_hides_sentence_after_sentence_feedback() {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let now = crate::time::now_ms();
        let items_json = serde_json::to_string(&vec![
            sentence("门锁上了。", "The door was locked."),
            sentence("她推开了窗户。", "She opened the window."),
            item("门", "door", "A1", 1),
        ])
        .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
                 VALUES ('book1', 'Test', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO weave_cache (book_id, section_index, chunk_hash, prompt_version, chunk_char_start, items_json, created_at)
                 VALUES ('book1', 0, 'h1', ?1, 0, ?2, ?3)",
                params![PROMPT_VERSION, items_json, now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO pregloss_feedback (lemma, sense, known, source, book_id, difficulty, updated_at, updated_by_device)
                 VALUES (?1, ?2, 1, 'know_button', 'book1', 2.0, ?3, 'dev-1')",
                params![sentence_key("The door was locked."), FEEDBACK_SENSE, now],
            )
            .unwrap();
        }
        let visible = visible_for(&db, "book1", 0).unwrap();
        assert!(visible.iter().all(|entry| entry.quote != "门锁上了。"));
        assert!(visible.iter().any(|entry| entry.quote == "她推开了窗户。"));
        assert!(visible.iter().any(|entry| entry.quote == "门"));
    }
}
