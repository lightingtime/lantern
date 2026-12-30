//! Independent vocabulary field clocks. Callers supply validated groups in the
//! same transaction as the word insert or edit. Wire adapters land in P11.
#![allow(dead_code)]

use super::{entity, is_tombstoned};
use crate::db::CachedSql;
use crate::error::{AppError, AppResult};
use crate::sync::snapshot::VocabRow;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub(crate) const GROUPS: [&str; 5] = ["definition", "explanation", "card", "membership", "review"];

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Evidence {
    Add,
    Inferred,
    Explicit,
}

impl Evidence {
    fn name(self) -> &'static str {
        match self {
            Self::Add => "add",
            Self::Inferred => "inferred",
            Self::Explicit => "explicit",
        }
    }
}

// Field order is the recovery order. The aggregate deliberately ignores evidence.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub(crate) struct Clock {
    pub evidence: Evidence,
    pub ts: i64,
    pub device: String,
}

// Typed lexicographic ties: None < Some, strings by UTF-8 bytes, numbers by
// value. SQLite normalizes signed zero. Never compare serialized JSON objects.
#[derive(Clone, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
pub(crate) struct Review {
    pub mastery: String,
    pub mastery_source: String,
    pub mastery_reason: Option<String>,
    pub review_count: i64,
    pub review_interval_days: i64,
    pub next_review_at: Option<i64>,
    pub last_reviewed_at: Option<i64>,
    pub last_review_rating: Option<String>,
    pub fsrs_stability: Option<f64>,
    pub fsrs_difficulty: Option<f64>,
    pub fsrs_version: i64,
}

#[derive(Clone, Debug, PartialEq, PartialOrd, Serialize, Deserialize)]
pub(crate) enum Field {
    Definition(String),
    Explanation(Option<String>),
    Card(Option<String>),
    Membership {
        list_status: String,
        confirmed_at: Option<i64>,
    },
    Review(Review),
}

pub(crate) fn shadow(conn: &rusqlite::Connection, id: &str) -> AppResult<Option<Review>> {
    let raw: Option<String> = conn
        .query_row_cached(
            "SELECT review_json FROM vocab_review_shadow WHERE word_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    raw.map(|json| {
        serde_json::from_str(&json)
            .map_err(|_| AppError::Other("Invalid vocabulary review shadow".into()))
    })
    .transpose()
}

// Read before stamping any sibling so every copy starts from the same floor.
pub(crate) fn review_stamp(tx: &Transaction, id: &str, now: i64) -> AppResult<i64> {
    let prior: Option<i64> = tx.query_row_cached(
        "SELECT MAX(c.ts) FROM vocab_words w JOIN vocab_field_clocks c ON c.word_id=w.id
         WHERE w.word=(SELECT word FROM vocab_words WHERE id=?1) COLLATE NOCASE
         AND c.field_group='review'",
        [id],
        |row| row.get(0),
    )?;
    Ok(now.max(prior.unwrap_or_default().saturating_add(1)))
}

fn synced_review(tx: &rusqlite::Connection, id: &str) -> AppResult<Review> {
    if let Some(review) = shadow(tx, id)? {
        return Ok(review);
    }
    Ok(tx.query_row_cached(
        "SELECT mastery, mastery_source, mastery_reason, review_count, review_interval_days,
                        next_review_at, last_reviewed_at, last_review_rating, fsrs_stability,
                        fsrs_difficulty, fsrs_version FROM vocab_words WHERE id=?1",
        [id],
        |r| {
            Ok(Review {
                mastery: r.get(0)?,
                mastery_source: r.get(1)?,
                mastery_reason: r.get(2)?,
                review_count: r.get(3)?,
                review_interval_days: r.get(4)?,
                next_review_at: r.get(5)?,
                last_reviewed_at: r.get(6)?,
                last_review_rating: r.get(7)?,
                fsrs_stability: r.get(8)?,
                fsrs_difficulty: r.get(9)?,
                fsrs_version: r.get(10)?,
            })
        },
    )?)
}

pub(crate) fn clear_auto_reviews(tx: &Transaction) -> AppResult<()> {
    let mut stmt = tx.prepare("SELECT id FROM vocab_words WHERE mastery_source='auto'")?;
    for id in stmt.query_map([], |r| r.get::<_, String>(0))? {
        let id = id?;
        let review = serde_json::to_string(&synced_review(tx, &id)?)
            .map_err(|_| AppError::Other("Invalid vocabulary review".into()))?;
        if tx.execute_cached(
            "INSERT INTO vocab_review_shadow(word_id,review_json,ts,device,evidence)
             SELECT word_id,?2,ts,device,evidence FROM vocab_field_clocks
             WHERE word_id=?1 AND field_group='review'",
            params![id, review],
        )? != 1
        {
            return Err(AppError::Other("Missing vocabulary review clock".into()));
        }
    }
    tx.execute(
        "UPDATE vocab_words SET mastery='new',mastery_source='manual',mastery_reason=NULL
                WHERE mastery_source='auto'",
        [],
    )?;
    Ok(())
}

impl Field {
    fn name(&self) -> &'static str {
        match self {
            Self::Definition(_) => "definition",
            Self::Explanation(_) => "explanation",
            Self::Card(_) => "card",
            Self::Membership { .. } => "membership",
            Self::Review(_) => "review",
        }
    }

    fn present(&self) -> bool {
        !matches!(self, Self::Explanation(None) | Self::Card(None))
    }

    fn validate(&self) -> AppResult<()> {
        if let Self::Review(r) = self {
            if [r.fsrs_stability, r.fsrs_difficulty]
                .into_iter()
                .flatten()
                .any(|n| !n.is_finite())
            {
                return Err(AppError::Other("Non-finite vocabulary review".into()));
            }
        }
        Ok(())
    }

    fn read(&self, tx: &rusqlite::Connection, id: &str) -> AppResult<Self> {
        Ok(match self {
            Self::Definition(_) => tx.query_row_cached(
                "SELECT definition FROM vocab_words WHERE id=?1",
                [id],
                |r| Ok(Self::Definition(r.get(0)?)),
            )?,
            Self::Explanation(_) => tx.query_row_cached(
                "SELECT context_explanation FROM vocab_words WHERE id=?1",
                [id],
                |r| Ok(Self::Explanation(r.get(0)?)),
            )?,
            Self::Card(_) => tx.query_row_cached(
                "SELECT card_snapshot FROM vocab_words WHERE id=?1",
                [id],
                |r| Ok(Self::Card(r.get(0)?)),
            )?,
            Self::Membership { .. } => tx.query_row_cached(
                "SELECT list_status, confirmed_at FROM vocab_words WHERE id=?1",
                [id],
                |r| {
                    Ok(Self::Membership {
                        list_status: r.get(0)?,
                        confirmed_at: r.get(1)?,
                    })
                },
            )?,
            Self::Review(_) => Self::Review(synced_review(tx, id)?),
        })
    }

    fn write(&self, tx: &Transaction, id: &str) -> AppResult<()> {
        match self {
            Self::Definition(value) => tx.execute_cached(
                "UPDATE vocab_words SET definition=?2 WHERE id=?1",
                params![id, value],
            )?,
            Self::Explanation(value) => tx.execute_cached(
                "UPDATE vocab_words SET context_explanation=?2 WHERE id=?1",
                params![id, value],
            )?,
            Self::Card(value) => tx.execute_cached(
                "UPDATE vocab_words SET card_snapshot=?2 WHERE id=?1",
                params![id, value],
            )?,
            Self::Membership {
                list_status,
                confirmed_at,
            } => tx.execute_cached(
                "UPDATE vocab_words SET list_status=?2, confirmed_at=?3 WHERE id=?1",
                params![id, list_status, confirmed_at],
            )?,
            Self::Review(r) => tx.execute_cached(
                "UPDATE vocab_words SET mastery=?2, mastery_source=?3, mastery_reason=?4,
                 review_count=?5, review_interval_days=?6, next_review_at=?7,
                 last_reviewed_at=?8, last_review_rating=?9, fsrs_stability=?10,
                 fsrs_difficulty=?11, fsrs_version=?12 WHERE id=?1",
                params![
                    id,
                    r.mastery,
                    r.mastery_source,
                    r.mastery_reason,
                    r.review_count,
                    r.review_interval_days,
                    r.next_review_at,
                    r.last_reviewed_at,
                    r.last_review_rating,
                    r.fsrs_stability,
                    r.fsrs_difficulty,
                    r.fsrs_version
                ],
            )?,
        };
        Ok(())
    }
}

pub(crate) fn clock(tx: &Transaction, id: &str, group: &str) -> AppResult<Option<Clock>> {
    Ok(tx.query_row_cached(
        "SELECT evidence, ts, device FROM vocab_field_clocks WHERE word_id=?1 AND field_group=?2",
        params![id, group], |r| {
            let evidence = match r.get::<_, String>(0)?.as_str() {
                "add" => Evidence::Add,
                "inferred" => Evidence::Inferred,
                "explicit" => Evidence::Explicit,
                _ => return Err(rusqlite::Error::InvalidQuery),
            };
            Ok(Clock { evidence, ts: r.get(1)?, device: r.get(2)? })
        }).optional()?)
}

pub(crate) fn dump_clocks(
    conn: &rusqlite::Connection,
    id: &str,
) -> AppResult<BTreeMap<String, Clock>> {
    let mut stmt = conn.prepare(
        "SELECT field_group, evidence, ts, device FROM vocab_field_clocks WHERE word_id=?1",
    )?;
    let rows = stmt.query_map([id], |r| {
        let evidence = match r.get::<_, String>(1)?.as_str() {
            "add" => Evidence::Add,
            "inferred" => Evidence::Inferred,
            "explicit" => Evidence::Explicit,
            _ => return Err(rusqlite::Error::InvalidQuery),
        };
        Ok((
            r.get::<_, String>(0)?,
            Clock {
                evidence,
                ts: r.get(2)?,
                device: r.get(3)?,
            },
        ))
    })?;
    Ok(rows.collect::<Result<BTreeMap<_, _>, _>>()?)
}

#[derive(Debug, PartialEq)]
pub(crate) enum Outcome {
    Deleted,
    Missing,
    Unchanged,
    Changed,
}

/// Equal text can conceal a later inferred edit. Keep its evidence in the
/// private table, but only offer recovery once the live value differs.
pub(crate) fn recovery_alternatives(
    conn: &rusqlite::Connection,
    id: &str,
) -> AppResult<Vec<(Field, Clock)>> {
    let mut stmt = conn.prepare_cached(
        "SELECT alternative FROM _sync_repair_conflicts WHERE entity='vocab' AND entity_id=?1",
    )?;
    let mut alternatives = Vec::new();
    for json in stmt.query_map([id], |r| r.get::<_, String>(0))? {
        let (field, clock): (Field, Clock) = serde_json::from_str(&json?)
            .map_err(|_| AppError::Other("Invalid vocabulary alternative".into()))?;
        if field != field.read(conn, id)? {
            alternatives.push((field, clock));
        }
    }
    Ok(alternatives)
}

pub(crate) fn merge_recording_conflicts(
    tx: &Transaction,
    id: &str,
    initial: Option<&VocabRow>,
    fields: &[(Field, Clock)],
) -> AppResult<()> {
    merge(tx, id, initial, fields, |field, clock| {
        let alternative = serde_json::to_string(&(field, clock))
            .map_err(|_| AppError::Other("Invalid vocabulary alternative".into()))?;
        tx.execute_cached(
            "INSERT INTO _sync_repair_conflicts(entity,entity_id,book_id,alternative)
             SELECT 'vocab',id,book_id,?2 FROM vocab_words WHERE id=?1
             ON CONFLICT(entity,entity_id,alternative) DO NOTHING",
            params![id, alternative],
        )?;
        Ok(())
    })?;
    Ok(())
}

/// For adds and snapshots supply the immutable row and all five groups. For
/// partial events omit untouched groups entirely. A missing word needs replay.
/// The repair pass can retain an ambiguous loser before the winning write.
pub(crate) fn merge(
    tx: &Transaction,
    id: &str,
    initial: Option<&VocabRow>,
    fields: &[(Field, Clock)],
    mut retain: impl FnMut(&Field, &Clock) -> AppResult<()>,
) -> AppResult<Outcome> {
    if is_tombstoned(tx, entity::VOCAB, id)? {
        return Ok(Outcome::Deleted);
    }
    let parent = tx
        .query_row_cached("SELECT book_id FROM vocab_words WHERE id=?1", [id], |r| {
            r.get::<_, Option<String>>(0)
        })
        .optional()?;
    for book in parent
        .iter()
        .flatten()
        .chain(initial.and_then(|r| r.book_id.as_ref()))
    {
        if is_tombstoned(tx, entity::BOOK, book)? {
            return Ok(Outcome::Deleted);
        }
    }
    let inserting = parent.is_none();
    if inserting {
        let Some(row) = initial else {
            return Ok(Outcome::Missing);
        };
        let groups = fields
            .iter()
            .map(|(f, _)| f.name())
            .collect::<std::collections::BTreeSet<_>>();
        if groups.len() != 5 {
            return Err(AppError::Other("Incomplete vocabulary groups".into()));
        }
        tx.execute_cached(
            "INSERT INTO vocab_words (id,book_id,word,context_sentence,cfi,source,source_label,
               created_at,definition,updated_at,updated_by_device)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                id,
                row.book_id,
                row.word,
                row.context_sentence,
                row.cfi,
                row.source,
                row.source_label,
                row.created_at,
                row.definition,
                row.updated_at,
                row.updated_by_device
            ],
        )?;
    }

    let mut changed = false;
    for (field, incoming) in fields {
        field.validate()?;
        let group = field.name();
        // Empty optional slots get a clock on creation for a complete snapshot
        // map. They never suppress a real contribution, even an older one.
        if initial.is_none() && !field.present() {
            continue;
        }
        let normalized;
        let field = if let Field::Membership {
            list_status,
            confirmed_at,
        } = field
        {
            let at = match list_status.as_str() {
                "watchlist" => None,
                "confirmed" if incoming.evidence == Evidence::Explicit => Some(incoming.ts),
                "confirmed" => match confirmed_at {
                    Some(t) => Some(*t),
                    None => Some(tx.query_row_cached(
                        "SELECT created_at FROM vocab_words WHERE id=?1",
                        [id],
                        |r| r.get(0),
                    )?),
                },
                _ => return Err(AppError::Other("Invalid vocabulary membership".into())),
            };
            normalized = Field::Membership {
                list_status: list_status.clone(),
                confirmed_at: at,
            };
            &normalized
        } else {
            field
        };

        if !inserting {
            let old = clock(tx, id, group)?
                .ok_or_else(|| AppError::Other("Missing vocabulary clock".into()))?;
            let current = field.read(tx, id)?;
            current.validate()?;
            // Two empty snapshot slots take the larger clock. A real value
            // always wins against absence, regardless of the placeholder.
            if !field.present() && (current.present() || incoming <= &old) {
                continue;
            }
            if current.present() {
                let wins = incoming > &old || (incoming == &old && field > &current);
                let ambiguous = incoming == &old
                    || (incoming.evidence == Evidence::Inferred
                        && old.evidence == Evidence::Inferred)
                    || (incoming.evidence != old.evidence
                        && incoming.evidence != Evidence::Add
                        && old.evidence != Evidence::Add
                        && (incoming.ts, &incoming.device).cmp(&(old.ts, &old.device))
                            != incoming.evidence.cmp(&old.evidence));
                if ambiguous && (field != &current || incoming.evidence != old.evidence) {
                    if wins {
                        retain(&current, &old)?;
                    } else {
                        retain(field, incoming)?;
                    }
                }
                if !wins {
                    continue;
                }
            }
        }
        field.write(tx, id)?;
        save_clock(tx, id, group, incoming)?;
        changed = true;
    }
    if !changed {
        return Ok(Outcome::Unchanged);
    }
    refresh_aggregate(tx, id)?;
    Ok(Outcome::Changed)
}

fn save_clock(tx: &Transaction, id: &str, group: &str, incoming: &Clock) -> AppResult<()> {
    if group == "review" {
        tx.execute_cached("DELETE FROM vocab_review_shadow WHERE word_id=?1", [id])?;
    }
    tx.execute_cached(
        "INSERT INTO vocab_field_clocks(word_id,field_group,ts,device,evidence)
             VALUES (?1,?2,?3,?4,?5) ON CONFLICT(word_id,field_group) DO UPDATE SET
             ts=excluded.ts, device=excluded.device, evidence=excluded.evidence",
        params![
            id,
            group,
            incoming.ts,
            incoming.device,
            incoming.evidence.name()
        ],
    )?;
    Ok(())
}

fn refresh_aggregate(tx: &Transaction, id: &str) -> AppResult<()> {
    tx.execute_cached(
        "UPDATE vocab_words SET (updated_at,updated_by_device)=(
            SELECT ts,device FROM vocab_field_clocks WHERE word_id=?1
            ORDER BY ts DESC,device DESC LIMIT 1) WHERE id=?1",
        [id],
    )?;
    Ok(())
}

// Commands already wrote the values. Stamp exactly what they will publish,
// including when queueing is disabled. Keep unrelated events at their own time.
pub(crate) fn stamp_local(
    tx: &Transaction,
    body: &crate::sync::events::EventBody,
    now: i64,
    device: &str,
    latest: i64,
) -> AppResult<i64> {
    use crate::sync::events::{DefinitionDisplacement, EventBody::*};
    let mut groups = Vec::with_capacity(5);
    let mut evidence = Evidence::Explicit;
    let id = match body {
        VocabAdd(word) => {
            groups.extend(GROUPS);
            evidence = Evidence::Add;
            &word.id
        }
        VocabMasterySet { id, .. } => {
            groups.push("review");
            id
        }
        VocabDefinitionSet {
            id,
            displaced_explanation,
            ..
        } => {
            groups.push("definition");
            if matches!(
                displaced_explanation,
                Some(DefinitionDisplacement::Moved(_))
            ) {
                groups.push("explanation");
            }
            id
        }
        VocabListStatusSet {
            id, card_snapshot, ..
        } => {
            groups.push("membership");
            if card_snapshot.is_some() {
                groups.push("card");
            }
            id
        }
        VocabCardSet {
            id,
            context_explanation,
            card_snapshot,
            ..
        } => {
            groups.push("definition");
            if context_explanation.is_some() {
                groups.push("explanation");
            }
            if card_snapshot.is_some() {
                groups.push("card");
            }
            id
        }
        _ => return Ok(now),
    };
    let book: Option<String> =
        tx.query_row_cached("SELECT book_id FROM vocab_words WHERE id=?1", [id], |r| {
            r.get(0)
        })?;
    if is_tombstoned(tx, entity::VOCAB, id)?
        || book
            .as_deref()
            .map(|b| is_tombstoned(tx, entity::BOOK, b))
            .transpose()?
            .unwrap_or(false)
    {
        return Err(AppError::Other("Deleted vocabulary word or book".into()));
    }
    let mut ts = now;
    if evidence == Evidence::Explicit {
        for group in &groups {
            let old = clock(tx, id, group)?
                .ok_or_else(|| AppError::Other("Missing vocabulary clock".into()))?;
            ts = ts.max(old.ts.saturating_add(1));
        }
    }
    if ts > latest {
        return Err(AppError::Other("SYNC_VOCAB_CLOCKS_INVALID".into()));
    }
    crate::sync::validation::vocab_clock(ts, device, evidence)?;
    if matches!(body, VocabListStatusSet { .. }) {
        tx.execute_cached(
            "UPDATE vocab_words SET confirmed_at=?2 WHERE id=?1 AND list_status='confirmed'",
            params![id, ts],
        )?;
    }
    let incoming = Clock {
        ts,
        device: device.into(),
        evidence,
    };
    for group in groups {
        save_clock(tx, id, group, &incoming)?;
    }
    refresh_aggregate(tx, id)?;
    Ok(ts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::merge::{cascade_delete, insert_tombstone};
    use Evidence::*;

    fn db() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::Db::run_migrations_on_scratch(&conn).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        conn
    }

    fn stamp(evidence: Evidence, ts: i64, device: &str) -> Clock {
        Clock {
            evidence,
            ts,
            device: device.into(),
        }
    }

    fn row() -> VocabRow {
        serde_json::from_value(serde_json::json!({
            "word":"word","definition":"initial","mastery":"new","review_count":0,
            "source":"quiz","source_label":"day one","list_status":"watchlist",
            "created_at":1,"updated_at":2,"updated_by_device":"a"
        }))
        .unwrap()
    }

    fn review() -> Review {
        Review {
            mastery: "new".into(),
            mastery_source: "manual".into(),
            mastery_reason: None,
            review_count: 0,
            review_interval_days: 0,
            next_review_at: None,
            last_reviewed_at: None,
            last_review_rating: None,
            fsrs_stability: None,
            fsrs_difficulty: None,
            fsrs_version: 1,
        }
    }

    fn scheduled() -> Review {
        Review {
            mastery: "known".into(),
            mastery_source: "auto".into(),
            mastery_reason: Some("reason".into()),
            review_count: 7,
            review_interval_days: 4,
            next_review_at: Some(600),
            last_reviewed_at: Some(20),
            last_review_rating: Some("good".into()),
            fsrs_stability: Some(2.5),
            fsrs_difficulty: Some(4.5),
            fsrs_version: 2,
        }
    }

    fn membership(status: &str, at: Option<i64>) -> Field {
        Field::Membership {
            list_status: status.into(),
            confirmed_at: at,
        }
    }

    fn full(c: Clock) -> Vec<(Field, Clock)> {
        [
            Field::Definition("initial".into()),
            Field::Explanation(None),
            Field::Card(None),
            membership("watchlist", None),
            Field::Review(review()),
        ]
        .into_iter()
        .map(|f| (f, c.clone()))
        .collect()
    }

    fn add(tx: &Transaction) -> Outcome {
        merge(tx, "v", Some(&row()), &full(stamp(Add, 2, "a")), |_, _| {
            Ok(())
        })
        .unwrap()
    }

    fn apply(tx: &Transaction, fields: &[(Field, Clock)]) -> Outcome {
        merge(tx, "v", None, fields, |_, _| Ok(())).unwrap()
    }

    fn check(tx: &Transaction, expected: &Field, c: &Clock) {
        assert_eq!(&expected.read(tx, "v").unwrap(), expected);
        assert_eq!(clock(tx, "v", expected.name()).unwrap().as_ref(), Some(c));
    }

    fn aggregate(tx: &Transaction) -> (i64, String) {
        tx.query_row(
            "SELECT updated_at,updated_by_device FROM vocab_words WHERE id='v'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap()
    }

    #[test]
    fn three_replicas_converge_in_all_six_orders() {
        let mut conn = db();
        let a = stamp(Explicit, 10, "a");
        let b = stamp(Explicit, 20, "b");
        let c = stamp(Explicit, 8, "c");
        let replicas = [
            vec![(Field::Definition("revised".into()), a.clone())],
            vec![(Field::Review(scheduled()), b.clone())],
            vec![
                (Field::Definition("stale".into()), c.clone()),
                (Field::Card(Some("card".into())), c.clone()),
                (Field::Explanation(Some("context".into())), c.clone()),
                (membership("confirmed", None), c.clone()),
            ],
        ];
        for order in [
            [0, 1, 2],
            [0, 2, 1],
            [1, 0, 2],
            [1, 2, 0],
            [2, 0, 1],
            [2, 1, 0],
        ] {
            let tx = conn.transaction().unwrap();
            assert_eq!(add(&tx), Outcome::Changed);
            for i in order {
                apply(&tx, &replicas[i]);
                assert_eq!(apply(&tx, &replicas[i]), Outcome::Unchanged);
            }
            assert_eq!(add(&tx), Outcome::Unchanged);
            check(&tx, &replicas[0][0].0, &a);
            check(&tx, &replicas[1][0].0, &b);
            check(&tx, &replicas[2][1].0, &c);
            check(&tx, &replicas[2][2].0, &c);
            check(&tx, &membership("confirmed", Some(8)), &c);
            assert_eq!(aggregate(&tx), (20, "b".into()));
        }
    }

    #[test]
    fn inferred_and_proven_ties_keep_one_whole_review_and_report_the_loser() {
        let mut conn = db();
        for evidence in [Inferred, Explicit] {
            for reverse in [true, false] {
                let tx = conn.transaction().unwrap();
                add(&tx);
                let c = stamp(evidence, 20, "b");
                let mut left = scheduled();
                left.fsrs_stability = None;
                left.fsrs_version = 99;
                let low = Field::Review(left);
                let high = Field::Review(scheduled());
                let mut inputs = [
                    vec![
                        (low.clone(), c.clone()),
                        (Field::Definition("a".into()), c.clone()),
                    ],
                    vec![
                        (high.clone(), c.clone()),
                        (Field::Definition("é".into()), c.clone()),
                    ],
                ];
                if reverse {
                    inputs.reverse();
                }
                let mut saved = vec![];
                for input in inputs {
                    merge(&tx, "v", None, &input, |f, s| {
                        saved.push((f.clone(), s.clone()));
                        Ok(())
                    })
                    .unwrap();
                }
                assert_eq!(
                    saved,
                    vec![(low, c.clone()), (Field::Definition("a".into()), c.clone())]
                );
                check(&tx, &high, &c);
                check(&tx, &Field::Definition("é".into()), &c);
            }
        }
    }

    #[test]
    fn historical_edit_beats_later_inference_and_inference_beats_add() {
        let mut conn = db();
        for reverse in [false, true] {
            let tx = conn.transaction().unwrap();
            let legacy = stamp(Inferred, 20, "b");
            let edit = stamp(Explicit, 10, "a");
            let revised = Field::Definition("revised".into());
            let mut snapshot = full(legacy.clone());
            snapshot[4].0 = Field::Review(scheduled());
            let mut saved = vec![];
            let mut retain = |f: &Field, c: &Clock| {
                saved.push((f.clone(), c.clone()));
                Ok(())
            };
            if reverse {
                add(&tx);
                apply(&tx, &[(revised.clone(), edit.clone())]);
            }
            merge(&tx, "v", Some(&row()), &snapshot, &mut retain).unwrap();
            merge(
                &tx,
                "v",
                None,
                &[(revised.clone(), edit.clone())],
                &mut retain,
            )
            .unwrap();
            let mut duplicate = row();
            duplicate.word = "other".into();
            duplicate.source_label = None;
            assert_eq!(
                merge(
                    &tx,
                    "v",
                    Some(&duplicate),
                    &full(stamp(Add, 100, "z")),
                    &mut retain
                )
                .unwrap(),
                Outcome::Unchanged
            );
            assert_eq!(
                saved,
                vec![(Field::Definition("initial".into()), legacy.clone())]
            );
            assert!(tx
                .query_row(
                    "SELECT word='word' AND source_label='day one' FROM vocab_words",
                    [],
                    |r| r.get::<_, bool>(0)
                )
                .unwrap());
            check(&tx, &revised, &edit);
            check(&tx, &Field::Review(scheduled()), &legacy);
            assert_eq!(aggregate(&tx), (20, "b".into()));
        }
    }

    #[test]
    fn absent_modules_neither_clear_nor_advance_and_reset_clears_every_review_field() {
        let mut conn = db();
        let tx = conn.transaction().unwrap();
        let mut initial = full(stamp(Add, 2, "a"));
        initial[3].0 = membership("confirmed", None);
        merge(&tx, "v", Some(&row()), &initial, |_, _| Ok(())).unwrap();
        check(&tx, &membership("confirmed", Some(1)), &stamp(Add, 2, "a"));
        let a = stamp(Explicit, 20, "a");
        let b = stamp(Explicit, 20, "b");
        let later = stamp(Explicit, 50, "z");
        let card = Field::Card(Some("saved".into()));
        let explanation = Field::Explanation(Some("context".into()));
        apply(
            &tx,
            &[
                (card.clone(), a.clone()),
                (explanation.clone(), a.clone()),
                (Field::Review(scheduled()), a.clone()),
            ],
        );
        assert_eq!(
            apply(
                &tx,
                &[
                    (Field::Explanation(None), later.clone()),
                    (Field::Card(None), later)
                ]
            ),
            Outcome::Unchanged
        );
        apply(&tx, &[(Field::Review(review()), b.clone())]);
        check(&tx, &card, &a);
        check(&tx, &explanation, &a);
        check(&tx, &Field::Review(review()), &b);
        assert_eq!(aggregate(&tx), (20, "b".into()));
        let mut bad = review();
        bad.fsrs_difficulty = Some(f64::INFINITY);
        assert!(merge(
            &tx,
            "v",
            None,
            &[(Field::Review(bad), stamp(Explicit, 30, "b"))],
            |_, _| Ok(())
        )
        .is_err());
        check(&tx, &Field::Review(review()), &b);
    }

    #[test]
    fn missing_target_defers_and_permanent_deletes_block_recreation() {
        let mut conn = db();
        let tx = conn.transaction().unwrap();
        let patch = [(Field::Definition("late".into()), stamp(Explicit, 50, "z"))];
        assert_eq!(apply(&tx, &patch), Outcome::Missing);
        insert_tombstone(&tx, entity::BOOK, "book", 4).unwrap();
        let mut scoped = row();
        scoped.book_id = Some("book".into());
        scoped.source = "book".into();
        assert_eq!(
            merge(
                &tx,
                "v",
                Some(&scoped),
                &full(stamp(Add, 2, "a")),
                |_, _| Ok(())
            )
            .unwrap(),
            Outcome::Deleted
        );
        assert_eq!(add(&tx), Outcome::Changed);
        cascade_delete(&tx, entity::VOCAB, "v", 5).unwrap();
        assert_eq!(
            tx.query_row("SELECT COUNT(*) FROM vocab_field_clocks", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        insert_tombstone(&tx, entity::VOCAB, "v", 5).unwrap();
        assert_eq!(add(&tx), Outcome::Deleted);
        assert_eq!(apply(&tx, &patch), Outcome::Deleted);
    }
}
