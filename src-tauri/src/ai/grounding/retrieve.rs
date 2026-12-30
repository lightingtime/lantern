use std::collections::{BTreeMap, HashMap, HashSet};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::chunk::estimate_tokens;
use super::segment::{is_cjk, segment_for_fts, SegmentMode};
#[cfg(test)]
use super::{CHUNK_TARGET_TOKENS, RETRIEVAL_TOP_K};
use crate::error::AppResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpoilerCutoff {
    Character(i64),
    Section(i64),
    /// Sections before `section` are fully visible; within `section`, only
    /// chunks with `chunk_index <= chunk_index` are visible. Built from the
    /// reader's live viewport text by the character card (`commands/ai/person_card.rs`), which
    /// uses it to admit the read-so-far prefix of the current EPUB section
    /// instead of excluding it wholesale, and by chat
    /// (`spoiler::resolve_chat_cutoff`), which uses it to stop admitting the
    /// unread tail of the current chapter. The two differ only in where they
    /// land when the viewport text can't be located: the card tightens, chat keeps
    /// the wider `Section`.
    SectionPrefix {
        section: i64,
        chunk_index: i64,
    },
}

impl SpoilerCutoff {
    /// Section/character-granularity check. A `SectionPrefix` cutoff is
    /// treated conservatively here (as if it excluded the whole boundary
    /// section) because the one remaining caller of this method —
    /// section-overview filtering (`summarize::filter_section_overviews`) —
    /// only has section-level data, not a chunk_index. That is also the
    /// semantically correct behavior there: a section overview is an
    /// AI-written summary of the *whole* section, so it cannot be given a
    /// chunk-precise prefix the way raw chunk text can — there being no
    /// chunk_index to resolve it with is a symptom of that, not just an
    /// accident of what the query happens to select. Every other caller with
    /// a real per-chunk `chunk_index` on hand (`retrieve_ranked`'s candidate
    /// building, `retrieve_section_range_with_budget`, `vector_ranks`) uses
    /// `allows_complete_chunk_at` instead, so `SectionPrefix` only ever
    /// falls back to whole-section exclusion where a boundary genuinely
    /// cannot be drawn at chunk granularity.
    pub fn allows_complete_chunk(self, section_index: i64, char_end: Option<i64>) -> bool {
        self.allows_complete_chunk_at(section_index, i64::MAX, char_end)
    }

    /// Chunk-precise variant of `allows_complete_chunk`, used where a real
    /// `chunk_index` is available.
    pub(crate) fn allows_complete_chunk_at(
        self,
        section_index: i64,
        chunk_index: i64,
        char_end: Option<i64>,
    ) -> bool {
        match self {
            Self::Character(offset) => char_end.is_some_and(|end| end <= offset),
            Self::Section(section) => section_index <= section,
            Self::SectionPrefix {
                section,
                chunk_index: boundary,
            } => section_index < section || (section_index == section && chunk_index <= boundary),
        }
    }

    fn sql_parts(self) -> (i64, i64, i64) {
        match self {
            Self::Character(offset) => (1, offset, 0),
            Self::Section(section) => (2, section, 0),
            Self::SectionPrefix {
                section,
                chunk_index,
            } => (3, section, chunk_index),
        }
    }
}

fn cutoff_sql_parts(cutoff: Option<SpoilerCutoff>) -> (i64, i64, i64) {
    cutoff.map(SpoilerCutoff::sql_parts).unwrap_or((0, 0, 0))
}

#[derive(Debug, Clone, PartialEq)]
pub struct RetrievedChunk {
    pub chunk_id: String,
    pub chunk_index: i64,
    pub section_index: i64,
    pub section_href: Option<String>,
    pub section_title: Option<String>,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
    pub snippet: String,
    pub text: String,
    pub token_estimate: usize,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CitedSource {
    pub marker: String,
    pub chunk_id: String,
    pub section_index: i64,
    pub section_href: Option<String>,
    pub section_title: Option<String>,
    pub snippet: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_snippet: Option<String>,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
}

impl RetrievedChunk {
    pub fn cited_source(&self, marker: String) -> CitedSource {
        CitedSource {
            marker,
            chunk_id: self.chunk_id.clone(),
            section_index: self.section_index,
            section_href: self.section_href.clone(),
            section_title: self.section_title.clone(),
            snippet: self.snippet.clone(),
            fallback_snippet: None,
            char_start: self.char_start,
            char_end: self.char_end,
        }
    }
}

fn strip_english_possessives(token: &str) -> String {
    let chars: Vec<char> = token.chars().collect();
    let mut out = String::with_capacity(token.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        let is_apos = matches!(ch, '\'' | '\u{2019}' | '\u{2018}');
        if is_apos && i > 0 && chars[i - 1].is_alphanumeric() {
            if i + 1 < chars.len()
                && matches!(chars[i + 1], 's' | 'S')
                && (i + 2 == chars.len() || !chars[i + 2].is_alphanumeric())
            {
                // Drop `'s` / `’s` possessive suffix and replace with a token boundary.
                out.push(' ');
                i += 2;
                continue;
            }
            if i + 1 == chars.len() || !chars[i + 1].is_alphanumeric() {
                // Drop trailing plural possessive apostrophe (e.g. `sailors'`).
                out.push(' ');
                i += 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn fts_query(query_text: &str) -> String {
    let segmented = segment_for_fts(query_text, SegmentMode::Query);
    let mut seen = HashSet::new();
    let mut unique = Vec::new();
    for ws_token in segmented.split_whitespace() {
        if ws_token.chars().any(is_cjk) {
            // CJK characters are multi-byte in UTF-8, so a lone CJK character
            // (e.g. "梦") has len >= 3 and intentionally survives while a lone
            // ASCII letter is dropped below.
            if ws_token.len() >= 2 && seen.insert(ws_token.to_lowercase()) {
                unique.push(format!("\"{}\"", ws_token.replace('"', "\"\"")));
            }
            continue;
        }
        let stripped = strip_english_possessives(ws_token);
        for piece in stripped.split(|c: char| !c.is_alphanumeric()) {
            if piece.chars().count() >= 2 && seen.insert(piece.to_lowercase()) {
                unique.push(format!("\"{}\"", piece.replace('"', "\"\"")));
            }
        }
    }
    unique.join(" OR ")
}

/// The `book_chunks` columns `row_to_chunk` reads, named once so the four
/// queries that feed it cannot drift apart.
const CHUNK_COLUMNS: &str = "id, chunk_index, section_index, section_href, section_title, char_start, char_end, text, snippet, token_estimate";

fn row_to_chunk(row: &rusqlite::Row<'_>, score: f64) -> rusqlite::Result<RetrievedChunk> {
    Ok(RetrievedChunk {
        chunk_id: row.get("id")?,
        chunk_index: row.get("chunk_index")?,
        section_index: row.get("section_index")?,
        section_href: row.get("section_href")?,
        section_title: row.get("section_title")?,
        char_start: row.get("char_start")?,
        char_end: row.get("char_end")?,
        text: row.get("text")?,
        snippet: row.get("snippet")?,
        token_estimate: row.get::<_, i64>("token_estimate")? as usize,
        score,
    })
}

fn truncate_to_budget(value: &str, budget: usize) -> String {
    if estimate_tokens(value) <= budget {
        return value.to_string();
    }
    let mut end = 0;
    for (index, character) in value.char_indices() {
        let next = index + character.len_utf8();
        if estimate_tokens(&value[..next]) > budget {
            break;
        }
        end = next;
    }
    value[..end].trim_end().to_string()
}

/// Query FTS5, add immediate reading-order neighbors, then merge and budget
/// excerpts. Lower SQLite BM25 scores are better.
pub(crate) fn lexical_ranks_with_limit(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    top_k: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<(String, f64)>> {
    let query = fts_query(query_text);
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let (cutoff_kind, cutoff_value, cutoff_chunk_index) = cutoff_sql_parts(cutoff);
    let hits = conn
        .prepare(
            // Weights are positional over every column, UNINDEXED ones
            // included: text, context, title, chunk_id, book_id. Context lines
            // score at 0.6 and cleaned section titles at 0.3 so both assist
            // matches without outranking a chunk whose own prose says the
            // words. The two UNINDEXED columns take 0.0; they hold identifiers,
            // and a UUID that happens to tokenise like a query term is noise.
            "SELECT book_chunks_fts.chunk_id, bm25(book_chunks_fts, 1.0, 0.6, 0.3, 0.0, 0.0) AS score
             FROM book_chunks_fts
             JOIN book_chunks ON book_chunks.id = book_chunks_fts.chunk_id
               AND book_chunks.book_id = book_chunks_fts.book_id
             WHERE book_chunks_fts MATCH ?1 AND book_chunks_fts.book_id = ?2
               AND (?3 = 0
                 OR (?3 = 1 AND book_chunks.char_end <= ?4)
                 OR (?3 = 2 AND book_chunks.section_index <= ?4)
                 OR (?3 = 3 AND (book_chunks.section_index < ?4
                     OR (book_chunks.section_index = ?4 AND book_chunks.chunk_index <= ?6))))
             ORDER BY score LIMIT ?5",
        )?
        .query_map(
            params![
                query,
                book_id,
                cutoff_kind,
                cutoff_value,
                top_k as i64,
                cutoff_chunk_index
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?)),
        )?
        .collect::<Result<Vec<_>, _>>()?;
    if hits.is_empty() {
        return Ok(Vec::new());
    }
    Ok(hits)
}

pub(crate) fn retrieve_ranked(
    conn: &Connection,
    book_id: &str,
    hits: &[(String, f64)],
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    retrieve_ranked_with_neighbors(conn, book_id, hits, budget_tokens, cutoff, usize::MAX)
}

/// Assemble retrieved excerpts from pre-ranked `(chunk_id, score)` hits
/// ordered best-first (lower score is better).
///
/// Only the first `neighbor_expand_top_n` valid hits pull in their immediate
/// `±1` same-section neighbors; later hits are included as standalone chunks
/// (consecutive chunks in the same section still merge into one excerpt).
pub(crate) fn retrieve_ranked_with_neighbors(
    conn: &Connection,
    book_id: &str,
    hits: &[(String, f64)],
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
    neighbor_expand_top_n: usize,
) -> AppResult<Vec<RetrievedChunk>> {
    if hits.is_empty() {
        return Ok(Vec::new());
    }

    let mut chunks_by_id = HashMap::new();
    {
        let mut statement = conn.prepare(&format!(
            "SELECT {CHUNK_COLUMNS} FROM book_chunks WHERE id = ?1 AND book_id = ?2",
        ))?;
        for (id, score) in hits {
            let chunk = statement
                .query_row(params![id, book_id], |row| row_to_chunk(row, *score))
                .optional()?;
            let Some(chunk) = chunk else {
                continue;
            };
            if cutoff.is_some_and(|value| {
                !value.allows_complete_chunk_at(
                    chunk.section_index,
                    chunk.chunk_index,
                    chunk.char_end,
                )
            }) {
                continue;
            }
            chunks_by_id.insert(id.clone(), chunk);
        }
    }

    // Each expanded index remembers the section of the hit that pulled it
    // in. `chunk_index` runs across the whole book, so ±1 from the last chunk
    // of a section lands in the *next* section; admitting it would splice
    // that chapter's opening into this one's excerpt, which is what the
    // citation then points at.
    let mut expanded_scores: BTreeMap<i64, (f64, HashSet<i64>)> = BTreeMap::new();
    let mut valid_rank = 0usize;
    for (id, score) in hits {
        if let Some(hit) = chunks_by_id.get(id) {
            let range = if valid_rank < neighbor_expand_top_n {
                (hit.chunk_index - 1)..=(hit.chunk_index + 1)
            } else {
                hit.chunk_index..=hit.chunk_index
            };
            valid_rank += 1;
            for index in range {
                if index >= 0 {
                    expanded_scores
                        .entry(index)
                        .and_modify(|old| {
                            old.0 = old.0.min(*score);
                            old.1.insert(hit.section_index);
                        })
                        .or_insert((*score, HashSet::from([hit.section_index])));
                }
            }
        }
    }
    // Retain score lookup by id to avoid relying on the uniqueness of BM25 values.
    let hit_scores = hits.iter().cloned().collect::<HashMap<_, _>>();
    let mut candidates: BTreeMap<i64, RetrievedChunk> = BTreeMap::new();
    let mut statement = conn.prepare(&format!(
        "SELECT {CHUNK_COLUMNS} FROM book_chunks WHERE book_id = ?1 AND chunk_index = ?2",
    ))?;
    for (index, (fallback_score, expected_sections)) in expanded_scores {
        let maybe_chunk = statement
            .query_row(params![book_id, index], |row| {
                row_to_chunk(row, fallback_score)
            })
            .optional()?;
        let Some(mut chunk) = maybe_chunk else {
            continue;
        };
        // Only a section some hit actually asked for: a chunk index at the
        // edge of a section is also the ±1 neighbor of a chunk in the
        // adjacent section, and pulling that chunk in would splice the next
        // chapter's opening into this section's excerpt and citation.
        if !expected_sections.contains(&chunk.section_index) {
            continue;
        }
        if cutoff.is_some_and(|value| {
            !value.allows_complete_chunk_at(chunk.section_index, chunk.chunk_index, chunk.char_end)
        }) {
            continue;
        }
        if let Some(score) = hit_scores.get(&chunk.chunk_id) {
            chunk.score = *score;
        }
        candidates.insert(index, chunk);
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    let mut merged = Vec::new();
    let mut current: Option<RetrievedChunk> = None;
    let mut current_last_index: Option<i64> = None;
    for chunk in candidates.into_values() {
        match current.as_mut() {
            // Consecutive chunks only merge within one section: a merged
            // excerpt is cited by its first chunk's section.
            Some(existing)
                if current_last_index == Some(chunk.chunk_index - 1)
                    && existing.section_index == chunk.section_index =>
            {
                existing.text.push('\n');
                existing.text.push_str(&chunk.text);
                existing.token_estimate += chunk.token_estimate;
                existing.score = existing.score.min(chunk.score);
                existing.char_start = match (existing.char_start, chunk.char_start) {
                    (Some(left), Some(right)) => Some(left.min(right)),
                    (left, right) => left.or(right),
                };
                existing.char_end = match (existing.char_end, chunk.char_end) {
                    (Some(left), Some(right)) => Some(left.max(right)),
                    (left, right) => left.or(right),
                };
                current_last_index = Some(chunk.chunk_index);
            }
            Some(_) => {
                merged.push(current.take().expect("current exists"));
                current_last_index = Some(chunk.chunk_index);
                current = Some(chunk);
            }
            None => {
                current_last_index = Some(chunk.chunk_index);
                current = Some(chunk);
            }
        }
    }
    if let Some(chunk) = current {
        merged.push(chunk);
    }

    let best_chunk_id = merged
        .iter()
        .min_by(|left, right| left.score.total_cmp(&right.score))
        .map(|chunk| chunk.chunk_id.clone())
        .unwrap_or_default();
    let mut total = merged
        .iter()
        .map(|chunk| chunk.token_estimate)
        .sum::<usize>();
    while merged.len() > 1 && total > budget_tokens {
        let worst = merged
            .iter()
            .enumerate()
            .filter(|(_, chunk)| chunk.chunk_id != best_chunk_id)
            .max_by(|(_, left), (_, right)| left.score.total_cmp(&right.score))
            .map(|(index, _)| index)
            .unwrap_or_else(|| merged.len() - 1);
        total -= merged[worst].token_estimate;
        merged.remove(worst);
    }
    if merged.len() == 1 && merged[0].token_estimate > budget_tokens {
        merged[0].text = truncate_to_budget(&merged[0].text, budget_tokens);
        merged[0].token_estimate = estimate_tokens(&merged[0].text);
    }
    merged.sort_by_key(|chunk| chunk.chunk_index);
    Ok(merged)
}

/// SQL LIMIT safety net for `top_k_for_budget`. Real books have far fewer
/// FTS-matching chunks than this for any single query; it only guards
/// against a pathological budget value inflating the candidate query.
#[cfg(test)]
const MAX_RETRIEVAL_TOP_K: usize = 6_000;

/// Convert a token budget into an FTS candidate-hit limit. `retrieve()` used
/// to always ask SQL for `RETRIEVAL_TOP_K` (12) hits regardless of
/// `budget_tokens`, which made raising a caller's budget a no-op once the
/// caller already had 12 relevant hits available: `retrieve_ranked`'s
/// score-based trimming can only choose among what SQL handed it. Size the
/// candidate limit off the budget instead, with headroom (x3) for neighbor
/// expansion — each hit can pull in up to two adjacent chunks — so enough
/// raw candidates are fetched that the budget, not this limit, ends up being
/// the binding constraint. `RETRIEVAL_TOP_K` remains the floor so today's
/// small budgets keep today's behavior.
#[cfg(test)]
pub(crate) fn top_k_for_budget(budget_tokens: usize) -> usize {
    let by_budget = budget_tokens
        .div_ceil(CHUNK_TARGET_TOKENS.max(1))
        .saturating_mul(3);
    by_budget.clamp(RETRIEVAL_TOP_K, MAX_RETRIEVAL_TOP_K)
}

#[cfg(test)]
pub fn retrieve(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    let hits = lexical_ranks_with_limit(
        conn,
        book_id,
        query_text,
        top_k_for_budget(budget_tokens),
        cutoff,
    )?;
    retrieve_ranked(conn, book_id, &hits, budget_tokens, cutoff)
}

pub fn retrieve_with_limit(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    top_k: usize,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    let hits = lexical_ranks_with_limit(conn, book_id, query_text, top_k, cutoff)?;
    retrieve_ranked(conn, book_id, &hits, budget_tokens, cutoff)
}

/// Lexical-only question retrieval honoring an explicit hit cap and selective
/// `±1` neighbor expansion (mirroring `vector::hybrid_retrieve_with_policy`).
pub(crate) fn retrieve_with_policy(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    max_hits: usize,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
    neighbor_expand_top_n: usize,
) -> AppResult<Vec<RetrievedChunk>> {
    let hits = lexical_ranks_with_limit(conn, book_id, query_text, max_hits, cutoff)?;
    retrieve_ranked_with_neighbors(
        conn,
        book_id,
        &hits,
        budget_tokens,
        cutoff,
        neighbor_expand_top_n,
    )
}

pub fn total_book_tokens(conn: &Connection, book_id: &str) -> AppResult<usize> {
    let total: i64 = conn.query_row(
        "SELECT COALESCE(SUM(token_estimate), 0) FROM book_chunks WHERE book_id = ?1",
        params![book_id],
        |row| row.get(0),
    )?;
    Ok(total.max(0) as usize)
}

pub fn retrieve_all(
    conn: &Connection,
    book_id: &str,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    let mut statement = conn.prepare(&format!(
        "SELECT {CHUNK_COLUMNS} FROM book_chunks WHERE book_id = ?1 ORDER BY chunk_index",
    ))?;
    let chunks = statement
        .query_map(params![book_id], |row| row_to_chunk(row, 0.0))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(crate::error::AppError::from)?;
    Ok(chunks
        .into_iter()
        // Every chunk here carries its real `chunk_index`, so
        // `allows_complete_chunk_at` is used instead of the conservative
        // `allows_complete_chunk` (see `SpoilerCutoff::allows_complete_chunk`'s
        // doc comment). This path feeds chat's full-book-text injection, so
        // a `SectionPrefix` cutoff must admit the read-so-far prefix of the
        // boundary section rather than dropping it wholesale.
        .filter(|chunk| {
            cutoff.is_none_or(|value| {
                value.allows_complete_chunk_at(
                    chunk.section_index,
                    chunk.chunk_index,
                    chunk.char_end,
                )
            })
        })
        .collect())
}

/// The result of loading one reading section under an input-token budget.
///
/// `total_*` counts every indexed chunk in the section, `visible_*` counts
/// chunks remaining after the spoiler cutoff, and `selected_*` describes the
/// chunks returned under the input-token budget. `truncated` is a budget
/// truncation flag; `spoiler_limited` is kept separate so a caller never
/// mistakes a protected prefix for a complete chapter.
#[derive(Debug, Clone, PartialEq)]
pub struct SectionRetrieval {
    pub chunks: Vec<RetrievedChunk>,
    pub total_chunks: usize,
    pub total_tokens: usize,
    pub visible_chunks: usize,
    pub visible_tokens: usize,
    pub selected_chunks: usize,
    pub selected_tokens: usize,
    pub truncated: bool,
    pub spoiler_limited: bool,
}

#[cfg(test)]
pub fn retrieve_section_with_budget(
    conn: &Connection,
    book_id: &str,
    section_index: i64,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<SectionRetrieval> {
    retrieve_section_range_with_budget(
        conn,
        book_id,
        section_index,
        Some(section_index),
        budget_tokens,
        cutoff,
    )
}

/// Load a logical reading unit spanning one or more raw spine/page sections.
/// The caller supplies the boundary resolved from the reader TOC; a missing
/// end means that the unit continues to the end of the indexed book. Callers
/// that only know one raw section should pass `Some(section_start)`.
pub fn retrieve_section_range_with_budget(
    conn: &Connection,
    book_id: &str,
    section_start: i64,
    section_end: Option<i64>,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<SectionRetrieval> {
    retrieve_section_evidence(
        conn,
        book_id,
        section_start,
        section_end,
        budget_tokens,
        cutoff,
        None,
    )
}

pub(crate) fn retrieve_section_evidence(
    conn: &Connection,
    book_id: &str,
    section_start: i64,
    section_end: Option<i64>,
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
    prefix: Option<&super::spoiler::EvidencePrefix>,
) -> AppResult<SectionRetrieval> {
    let section_end = match section_end {
        Some(value) if value >= section_start => Some(value),
        Some(_) => Some(section_start),
        None => None,
    };
    let mut statement = conn.prepare(&format!(
        "SELECT {CHUNK_COLUMNS}
         FROM book_chunks
         WHERE book_id = ?1 AND section_index >= ?2
           AND (?3 IS NULL OR section_index <= ?3)
         ORDER BY chunk_index",
    ))?;
    let all_chunks = statement
        .query_map(params![book_id, section_start, section_end], |row| {
            row_to_chunk(row, 0.0)
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let total_chunks = all_chunks.len();
    let total_tokens = all_chunks.iter().fold(0usize, |total, chunk| {
        total.saturating_add(chunk.token_estimate)
    });
    let mut clipped = false;
    let chunks = all_chunks
        .into_iter()
        // Character cutoffs require a complete chunk. Passing a chunk that
        // crosses the cursor would expose unread text from its tail. Uses
        // `allows_complete_chunk_at` (not the conservative
        // `allows_complete_chunk`) because every chunk here already carries
        // its real `chunk_index`, so a `SectionPrefix` cutoff — e.g. from
        // chat's current-section route — can admit the read-so-far prefix of
        // the boundary section instead of excluding it wholesale.
        .filter(|chunk| {
            cutoff.is_none_or(|value| {
                value.allows_complete_chunk_at(
                    chunk.section_index,
                    chunk.chunk_index,
                    chunk.char_end,
                )
            })
        })
        .filter_map(|mut chunk| {
            let length = chunk.text.len();
            let keep = prefix.is_none_or(|p| p.clip(&mut chunk));
            clipped |= length != chunk.text.len();
            keep.then_some(chunk)
        })
        .collect::<Vec<_>>();

    let visible_chunks = chunks.len();
    let visible_tokens = chunks.iter().fold(0usize, |total, chunk| {
        total.saturating_add(chunk.token_estimate)
    });
    let mut selected = Vec::new();
    let mut total = 0usize;
    for mut chunk in chunks {
        if total.saturating_add(chunk.token_estimate) <= budget_tokens {
            total = total.saturating_add(chunk.token_estimate);
            selected.push(chunk);
            continue;
        }
        if selected.is_empty() && budget_tokens > 0 {
            chunk.text = truncate_to_budget(&chunk.text, budget_tokens);
            chunk.snippet = truncate_to_budget(&chunk.snippet, budget_tokens);
            chunk.token_estimate = estimate_tokens(&chunk.text);
            selected.push(chunk);
        }
        break;
    }
    let selected_chunks = selected.len();
    let selected_tokens = selected.iter().fold(0usize, |total, chunk| {
        total.saturating_add(chunk.token_estimate)
    });
    Ok(SectionRetrieval {
        chunks: selected,
        total_chunks,
        total_tokens,
        visible_chunks,
        visible_tokens,
        selected_chunks,
        selected_tokens,
        truncated: selected_chunks < visible_chunks || selected_tokens < visible_tokens,
        spoiler_limited: clipped || visible_chunks < total_chunks || visible_tokens < total_tokens,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::grounding::segment::{segment_for_fts, SegmentMode};

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE book_chunks (id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER, section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER, text TEXT, snippet TEXT, token_estimate INTEGER); CREATE VIRTUAL TABLE book_chunks_fts USING fts5(seg_text, chunk_id UNINDEXED, book_id UNINDEXED);").unwrap();
        for (index, text) in [
            "Alpha setup.",
            "The rare signal appears here.",
            "Neighbor context.",
            "Unrelated material.",
            "宝玉 appears in a Chinese name.",
        ]
        .iter()
        .enumerate()
        {
            let id = format!("c{index}");
            conn.execute("INSERT INTO book_chunks VALUES (?1, 'book', ?2, 0, NULL, 'Chapter', ?2, ?2, ?3, ?3, 20)", params![id, index as i64, text]).unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts VALUES (?1, ?2, 'book')",
                params![segment_for_fts(text, SegmentMode::Index), id],
            )
            .unwrap();
        }
        conn
    }

    #[test]
    fn retrieves_hit_with_neighbors_and_merges_by_reading_order() {
        let result = retrieve(&setup(), "book", "rare signal", 500, None).unwrap();
        assert_eq!(result.len(), 1);
        assert!(result[0].text.contains("Alpha setup."));
        assert!(result[0].text.contains("Neighbor context."));
    }

    #[test]
    fn supports_two_character_chinese_queries() {
        let result = retrieve(&setup(), "book", "宝玉", 500, None).unwrap();
        assert!(result.iter().any(|chunk| chunk.text.contains("宝玉")));
    }

    #[test]
    fn empty_and_non_matching_queries_are_empty() {
        let conn = setup();
        assert!(retrieve(&conn, "book", "", 100, None).unwrap().is_empty());
        assert!(retrieve(&conn, "book", "not-present", 100, None)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn returns_all_chunks_in_reading_order() {
        let result = retrieve_all(&setup(), "book", None).unwrap();
        assert_eq!(result.len(), 5);
        assert_eq!(result[0].chunk_id, "c0");
        assert_eq!(total_book_tokens(&setup(), "book").unwrap(), 100);
    }

    #[test]
    fn lexical_hits_and_neighbors_respect_character_cutoff() {
        let conn = setup();
        let result = retrieve(
            &conn,
            "book",
            "rare signal",
            500,
            Some(SpoilerCutoff::Character(1)),
        )
        .unwrap();
        assert_eq!(result.len(), 1);
        assert!(result[0].text.contains("rare signal"));
        assert!(!result[0].text.contains("Neighbor context"));

        let blocked = retrieve(
            &conn,
            "book",
            "Neighbor context",
            500,
            Some(SpoilerCutoff::Character(1)),
        )
        .unwrap();
        assert!(blocked.is_empty());
    }

    #[test]
    fn full_text_retrieval_respects_character_cutoff() {
        let result = retrieve_all(&setup(), "book", Some(SpoilerCutoff::Character(2))).unwrap();
        assert_eq!(
            result
                .iter()
                .map(|chunk| chunk.chunk_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c0", "c1", "c2"]
        );
    }

    #[test]
    fn character_cutoff_rejects_chunks_crossing_the_read_cursor() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET char_start = CASE WHEN chunk_index = 1 THEN 0 ELSE char_start END,
             char_end = CASE WHEN chunk_index = 1 THEN 10 ELSE char_end END",
            [],
        )
        .unwrap();

        let all = retrieve_all(&conn, "book", Some(SpoilerCutoff::Character(5))).unwrap();
        assert!(!all.iter().any(|chunk| chunk.chunk_id == "c1"));
        let searched = retrieve(
            &conn,
            "book",
            "rare signal",
            500,
            Some(SpoilerCutoff::Character(5)),
        )
        .unwrap();
        assert!(searched.is_empty());
    }

    /// `chunk_index` is global per book (`index::rebuild` numbers chunks
    /// across every section), so the "next" chunk after the last chunk of a
    /// chapter is the first chunk of the following chapter. Expansion must
    /// not stitch that text into the current excerpt: the merged chunk keeps
    /// the first chunk's `section_index` and `section_href`, so the excerpt
    /// and its citation would claim chapter N while quoting chapter N+1.
    #[test]
    fn hits_on_both_sides_of_a_section_boundary_stay_separate_excerpts() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index = 0 THEN 0 ELSE 1 END",
            [],
        )
        .unwrap();

        let result = retrieve(&conn, "book", "alpha signal", 500, None).unwrap();
        for chunk in &result {
            if chunk.section_index == 0 {
                assert!(
                    !chunk.text.contains("rare signal"),
                    "section 1 text cited as section 0: {result:?}"
                );
            }
        }
    }

    #[test]
    fn neighbor_expansion_stays_inside_the_hit_section() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index = 0 THEN 0 ELSE 1 END",
            [],
        )
        .unwrap();

        let result = retrieve(&conn, "book", "rare signal", 500, None).unwrap();
        assert!(
            result
                .iter()
                .all(|chunk| !chunk.text.contains("Alpha setup.")),
            "text from section 0 leaked into a section 1 excerpt: {result:?}"
        );
    }

    #[test]
    fn section_cutoff_filters_hits_neighbors_and_full_text() {
        let conn = setup();
        conn.execute("UPDATE book_chunks SET section_index = chunk_index", [])
            .unwrap();
        let result = retrieve(
            &conn,
            "book",
            "rare signal",
            500,
            Some(SpoilerCutoff::Section(1)),
        )
        .unwrap();
        assert_eq!(result.len(), 1);
        assert!(result[0].text.contains("rare signal"));
        assert!(!result[0].text.contains("Neighbor context"));

        let all = retrieve_all(&conn, "book", Some(SpoilerCutoff::Section(1))).unwrap();
        assert_eq!(
            all.iter()
                .map(|chunk| chunk.chunk_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c0", "c1"]
        );
    }

    #[test]
    fn retrieve_section_isolated_and_character_cutoff_safe() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index < 2 THEN 0 ELSE 1 END,
             char_start = CASE WHEN chunk_index = 3 THEN 10 ELSE chunk_index END,
             char_end = CASE WHEN chunk_index = 3 THEN 30 ELSE chunk_index + 1 END",
            [],
        )
        .unwrap();

        let section = retrieve_section_with_budget(&conn, "book", 0, 500, None)
            .unwrap()
            .chunks;
        assert_eq!(
            section
                .iter()
                .map(|chunk| chunk.chunk_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c0", "c1"]
        );

        let protected =
            retrieve_section_with_budget(&conn, "book", 1, 500, Some(SpoilerCutoff::Character(5)))
                .unwrap()
                .chunks;
        assert_eq!(
            protected
                .iter()
                .map(|chunk| chunk.chunk_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c2", "c4"]
        );
    }

    #[test]
    fn retrieve_section_range_merges_adjacent_raw_sections_in_reading_order() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index < 2 THEN 3 ELSE 4 END",
            [],
        )
        .unwrap();
        let result =
            retrieve_section_range_with_budget(&conn, "book", 3, Some(4), 500, None).unwrap();
        assert_eq!(
            result
                .chunks
                .iter()
                .map(|chunk| chunk.chunk_id.as_str())
                .collect::<Vec<_>>(),
            vec!["c0", "c1", "c2", "c3", "c4"]
        );
        let to_end = retrieve_section_range_with_budget(&conn, "book", 3, None, 500, None).unwrap();
        assert_eq!(to_end.chunks.len(), 5);
    }

    #[test]
    fn retrieve_section_preserves_order_and_truncates_an_oversized_first_chunk() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index < 2 THEN 0 ELSE 1 END,
             token_estimate = CASE WHEN chunk_index = 0 THEN 20 ELSE 2 END",
            [],
        )
        .unwrap();
        conn.execute(
            "UPDATE book_chunks SET text = ?1, snippet = ?1 WHERE chunk_index = 0",
            params!["one two three four five six seven eight nine ten"],
        )
        .unwrap();

        let result = retrieve_section_with_budget(&conn, "book", 0, 5, None)
            .unwrap()
            .chunks;
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].chunk_id, "c0");
        assert!(result[0].token_estimate <= 5);
        assert!(result[0].text.split_whitespace().count() < 10);
    }

    #[test]
    fn section_retrieval_reports_when_the_budget_drops_the_tail() {
        let conn = setup();
        conn.execute(
            "UPDATE book_chunks SET section_index = CASE WHEN chunk_index < 2 THEN 0 ELSE 1 END,
             token_estimate = CASE WHEN chunk_index < 2 THEN 20 ELSE 2 END",
            [],
        )
        .unwrap();

        let result = retrieve_section_with_budget(&conn, "book", 0, 25, None).unwrap();
        assert_eq!(result.total_chunks, 2);
        assert_eq!(result.total_tokens, 40);
        assert_eq!(result.visible_chunks, 2);
        assert_eq!(result.visible_tokens, 40);
        assert_eq!(result.selected_chunks, 1);
        assert_eq!(result.selected_tokens, 20);
        assert!(result.truncated);
        assert!(!result.spoiler_limited);
        assert_eq!(result.chunks[0].chunk_id, "c0");
    }

    #[test]
    fn section_retrieval_reports_cutoff_limited_visible_scope() {
        let conn = setup();
        let result =
            retrieve_section_with_budget(&conn, "book", 0, 100, Some(SpoilerCutoff::Character(0)))
                .unwrap();
        assert_eq!(result.total_chunks, 5);
        assert_eq!(result.total_tokens, 100);
        assert_eq!(result.visible_chunks, 1);
        assert_eq!(result.visible_tokens, 20);
        assert_eq!(result.selected_chunks, 1);
        assert_eq!(result.selected_tokens, 20);
        assert!(!result.truncated);
        assert!(result.spoiler_limited);
        assert_eq!(result.chunks[0].chunk_id, "c0");
    }

    #[test]
    fn section_retrieval_reports_empty_scope_without_false_flags() {
        let conn = setup();
        let result = retrieve_section_with_budget(&conn, "book", 99, 100, None).unwrap();
        assert_eq!(result.total_chunks, 0);
        assert_eq!(result.total_tokens, 0);
        assert_eq!(result.visible_chunks, 0);
        assert_eq!(result.visible_tokens, 0);
        assert_eq!(result.selected_chunks, 0);
        assert_eq!(result.selected_tokens, 0);
        assert!(!result.truncated);
        assert!(!result.spoiler_limited);
        assert!(result.chunks.is_empty());
    }

    #[test]
    fn top_k_for_budget_scales_up_with_a_floor_and_a_ceiling() {
        // Tiny budgets still get today's floor, so small-budget behavior is
        // unchanged.
        assert_eq!(top_k_for_budget(0), RETRIEVAL_TOP_K);
        assert_eq!(top_k_for_budget(350), RETRIEVAL_TOP_K);
        // A large budget asks SQL for proportionally more candidates.
        assert!(top_k_for_budget(96_000) > RETRIEVAL_TOP_K);
        assert_eq!(top_k_for_budget(96_000), 96_000_usize.div_ceil(350) * 3);
        // A pathological budget can't overflow or blow past the safety net.
        assert_eq!(top_k_for_budget(usize::MAX), MAX_RETRIEVAL_TOP_K);
    }

    #[test]
    fn large_budget_returns_far_more_than_the_old_fixed_top_k_when_more_hits_exist() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE book_chunks (id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER, section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER, text TEXT, snippet TEXT, token_estimate INTEGER); CREATE VIRTUAL TABLE book_chunks_fts USING fts5(seg_text, chunk_id UNINDEXED, book_id UNINDEXED);").unwrap();
        // 20 distinct matching chunks, spaced far enough apart (step of 10)
        // that ±1 neighbor expansion never touches another real chunk, so
        // each hit surfaces as its own RetrievedChunk instead of merging.
        for i in 0..20 {
            let chunk_index = i * 10;
            let id = format!("c{i}");
            let text = format!("Gandalf appears in passage number {i}.");
            conn.execute(
                "INSERT INTO book_chunks VALUES (?1, 'book', ?2, 0, NULL, 'Chapter', ?2, ?2, ?3, ?3, 20)",
                params![id, chunk_index, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts VALUES (?1, ?2, 'book')",
                params![segment_for_fts(&text, SegmentMode::Index), id],
            )
            .unwrap();
        }

        // A small budget still only fits a handful of the 20 matches (5 * 20
        // tokens = 100), same as today.
        let small = retrieve(&conn, "book", "gandalf", 100, None).unwrap();
        assert!(small.len() <= 5);
        assert!(small.len() < 20);

        // A large budget (well over what the old fixed top_k of 12 would
        // have allowed through) must surface every matching chunk, proving
        // the budget — not a hidden fixed hit cap — is now the binding
        // constraint.
        let large = retrieve(&conn, "book", "gandalf", 5_000, None).unwrap();
        assert!(
            large.len() > RETRIEVAL_TOP_K,
            "expected more than the old fixed top_k of {RETRIEVAL_TOP_K}, got {}",
            large.len()
        );
        assert_eq!(large.len(), 20);
    }

    #[test]
    fn section_prefix_cutoff_admits_the_prefix_and_blocks_the_rest_end_to_end() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE book_chunks (id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER, section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER, text TEXT, snippet TEXT, token_estimate INTEGER); CREATE VIRTUAL TABLE book_chunks_fts USING fts5(seg_text, chunk_id UNINDEXED, book_id UNINDEXED);").unwrap();
        let rows: [(i64, i64, &str); 9] = [
            (0, 0, "Alpha appears early."),
            (0, 1, "Beta continues early."),
            (1, 2, "Gamma section one."),
            (1, 3, "Delta section one."),
            (1, 4, "The rare signal here in section one."),
            (1, 5, "Epsilon after the signal."),
            (1, 6, "Zeta later still."),
            (2, 7, "Theta section two."),
            (2, 8, "Iota section two."),
        ];
        for (section_index, chunk_index, text) in rows {
            let id = format!("c{chunk_index}");
            conn.execute(
                "INSERT INTO book_chunks VALUES (?1, 'book', ?2, ?3, NULL, 'Chapter', ?2, ?2, ?4, ?4, 20)",
                params![id, chunk_index, section_index, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts VALUES (?1, ?2, 'book')",
                params![segment_for_fts(text, SegmentMode::Index), id],
            )
            .unwrap();
        }

        // Boundary: section 1, up through (global) chunk_index 4.
        let cutoff = Some(SpoilerCutoff::SectionPrefix {
            section: 1,
            chunk_index: 4,
        });

        // The hit chunk itself (chunk_index 4, at the boundary) is admitted
        // and merges with its allowed left neighbor (chunk_index 3), but its
        // right neighbor (chunk_index 5, past the boundary in the same
        // section) must not leak into the merged excerpt even though ±1
        // neighbor expansion touches it.
        let boundary = retrieve(&conn, "book", "rare signal", 500, cutoff).unwrap();
        assert_eq!(boundary.len(), 1);
        assert!(boundary[0].text.contains("The rare signal"));
        assert!(boundary[0].text.contains("Delta section one."));
        assert!(!boundary[0].text.contains("Epsilon after the signal"));

        // Sections before the boundary section are fully visible regardless
        // of their own chunk_index values.
        let earlier = retrieve(&conn, "book", "Alpha", 500, cutoff).unwrap();
        assert_eq!(earlier.len(), 1);
        assert!(earlier[0].text.contains("Alpha appears early."));

        // Sections after the boundary section are excluded entirely.
        let later = retrieve(&conn, "book", "Theta", 500, cutoff).unwrap();
        assert!(later.is_empty());
    }

    #[test]
    fn fts_query_strips_possessives_splits_punctuation_dedups_and_keeps_cjk() {
        assert_eq!(
            fts_query("Collins's letter, Darcy’s estate, and sailors' ship?"),
            "\"Collins\" OR \"letter\" OR \"Darcy\" OR \"estate\" OR \"and\" OR \"sailors\" OR \"ship\""
        );
        assert_eq!(fts_query("Darcy darcy DARCY's"), "\"Darcy\"");
        assert_eq!(
            fts_query("宝玉和黛玉"),
            "\"宝玉\" OR \"玉和\" OR \"和黛\" OR \"黛玉\""
        );
        assert_eq!(fts_query("梦"), "\"梦\"");
        assert_eq!(fts_query("a I !?"), "");
    }

    #[test]
    fn porter_tokenizer_matches_english_stems_and_preserves_cjk_bigrams() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE book_chunks (
                 id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER,
                 section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER,
                 text TEXT, snippet TEXT, token_estimate INTEGER
             );
             CREATE VIRTUAL TABLE book_chunks_fts USING fts5(
                 seg_text, seg_context, seg_title, chunk_id UNINDEXED, book_id UNINDEXED,
                 tokenize = 'porter unicode61 remove_diacritics 2'
             );",
        )
        .unwrap();
        let rows = [
            (
                "c0",
                0_i64,
                "She was running rapidly along the corridor.",
                "",
                "",
            ),
            ("c1", 1_i64, "贾宝玉在怡红院中读书。", "", ""),
            (
                "c2",
                2_i64,
                "An ordinary hallway with no mention of the jewel.",
                "",
                "VII. THE ADVENTURE OF THE BLUE CARBUNCLE",
            ),
            (
                "c3",
                3_i64,
                "The blue carbuncle glittered inside the goose.",
                "",
                "",
            ),
        ];
        for (id, idx, text, ctx, title) in rows {
            conn.execute(
                "INSERT INTO book_chunks VALUES (?1, 'book', ?2, ?2, NULL, ?3, ?2, ?2, ?4, ?4, 20)",
                params![id, idx, title, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                 VALUES (?1, ?2, ?3, ?4, 'book')",
                params![
                    segment_for_fts(text, SegmentMode::Index),
                    segment_for_fts(ctx, SegmentMode::Index),
                    segment_for_fts(title, SegmentMode::Index),
                    id
                ],
            )
            .unwrap();
        }

        // Porter stemmer: "runs" matches "running"
        let stem_hits = lexical_ranks_with_limit(&conn, "book", "runs", 10, None).unwrap();
        assert_eq!(stem_hits.first().map(|h| h.0.as_str()), Some("c0"));

        // CJK 2-grams work losslessly under porter unicode61
        let cjk_hits = lexical_ranks_with_limit(&conn, "book", "怡红院", 10, None).unwrap();
        assert_eq!(cjk_hits.first().map(|h| h.0.as_str()), Some("c1"));

        // seg_title finds c2, while c3 (prose match) outranks c2 (title-only match)
        let title_hits =
            lexical_ranks_with_limit(&conn, "book", "blue carbuncle", 10, None).unwrap();
        let ids: Vec<&str> = title_hits.iter().map(|h| h.0.as_str()).collect();
        assert_eq!(ids, vec!["c3", "c2"]);
    }

    #[test]
    fn retrieve_ranked_with_neighbors_expands_only_top_five_and_merges_adjacent_tail_hits() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE book_chunks (
                 id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER,
                 section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER,
                 text TEXT, snippet TEXT, token_estimate INTEGER
             );",
        )
        .unwrap();
        // 80 consecutive chunks in section 0 so every hit has both -1 and +1 neighbors.
        for idx in 0..80_i64 {
            let id = format!("c{idx}");
            let text = format!("MARKER_{idx:02} body text.");
            conn.execute(
                "INSERT INTO book_chunks VALUES (?1, 'book', ?2, 0, NULL, 'Chapter', ?2, ?2, ?3, ?3, 100)",
                params![id, idx, text],
            )
            .unwrap();
        }
        // Top 5 hits at spaced indices 5, 10, 15, 20, 25 (each should pull ±1 neighbors).
        // Ranks 6..=7 at spaced indices 30, 35 (standalone, no non-hit neighbors).
        // Ranks 8..=9 at consecutive indices 40, 41 (no non-hit neighbors 39/42,
        // but c40 and c41 must still merge into one excerpt).
        let hits: Vec<(String, f64)> = [5, 10, 15, 20, 25, 30, 35, 40, 41]
            .into_iter()
            .enumerate()
            .map(|(rank, idx)| (format!("c{idx}"), -(100.0 - rank as f64)))
            .collect();

        let excerpts = retrieve_ranked_with_neighbors(
            &conn,
            "book",
            &hits,
            crate::ai::grounding::RETRIEVAL_BUDGET_TOKENS,
            None,
            crate::ai::grounding::CHAT_NEIGHBOR_EXPAND_TOP_N,
        )
        .unwrap();
        let all_text: String = excerpts
            .iter()
            .map(|chunk| chunk.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");

        // Top 5 hits must include both their -1 and +1 same-section neighbors.
        for center in [5, 10, 15, 20, 25] {
            for idx in [center - 1, center, center + 1] {
                let marker = format!("MARKER_{idx:02}");
                assert!(
                    all_text.contains(&marker),
                    "expected top-5 hit/neighbor {marker} in excerpts"
                );
            }
        }
        // Ranks 6..=9 must include the hit itself, NEVER non-hit neighbors.
        for hit in [30, 35, 40, 41] {
            assert!(all_text.contains(&format!("MARKER_{hit:02}")));
        }
        for excluded in [29, 31, 34, 36, 39, 42] {
            let marker = format!("MARKER_{excluded:02}");
            assert!(
                !all_text.contains(&marker),
                "rank >5 non-hit neighbor {marker} must not be expanded"
            );
        }
        // Consecutive tail hits c40 and c41 must still merge into a single excerpt.
        assert!(
            excerpts
                .iter()
                .any(|c| c.text.contains("MARKER_40") && c.text.contains("MARKER_41")),
            "adjacent same-section tail hits should still merge"
        );
    }

    #[test]
    fn retrieve_with_policy_caps_hits_at_max_hits_and_expands_top_n_only() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE book_chunks (
                 id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER,
                 section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER,
                 text TEXT, snippet TEXT, token_estimate INTEGER
             );
             CREATE VIRTUAL TABLE book_chunks_fts USING fts5(
                 seg_text, seg_context, seg_title, chunk_id UNINDEXED, book_id UNINDEXED,
                 tokenize = 'porter unicode61 remove_diacritics 2'
             );",
        )
        .unwrap();
        // 30 matching hits spaced by 5, each flanked by non-matching neighbor chunks.
        for h in 0..30_i64 {
            let center = h * 5 + 1;
            for (offset, text) in [
                (-1, format!("NEIGHBOR_LEFT_{h}")),
                (0, format!("Pemberley passage number {h}.")),
                (1, format!("NEIGHBOR_RIGHT_{h}")),
            ] {
                let idx = center + offset;
                let id = format!("c{idx}");
                conn.execute(
                    "INSERT INTO book_chunks VALUES (?1, 'book', ?2, 0, NULL, 'Chapter', ?2, ?2, ?3, ?3, 100)",
                    params![id, idx, text],
                )
                .unwrap();
                conn.execute(
                    "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                     VALUES (?1, '', '', ?2, 'book')",
                    params![segment_for_fts(&text, SegmentMode::Index), id],
                )
                .unwrap();
            }
        }

        let excerpts = retrieve_with_policy(
            &conn,
            "book",
            "Pemberley",
            crate::ai::grounding::CHAT_RETRIEVAL_MAX_HITS,
            crate::ai::grounding::RETRIEVAL_BUDGET_TOKENS,
            None,
            crate::ai::grounding::CHAT_NEIGHBOR_EXPAND_TOP_N,
        )
        .unwrap();
        // Exactly 20 spaced hits survive (never 30), and exactly 5 of them carry neighbors.
        assert_eq!(
            excerpts.len(),
            crate::ai::grounding::CHAT_RETRIEVAL_MAX_HITS
        );
        let expanded = excerpts
            .iter()
            .filter(|c| c.text.contains("NEIGHBOR_LEFT_") && c.text.contains("NEIGHBOR_RIGHT_"))
            .count();
        assert_eq!(expanded, crate::ai::grounding::CHAT_NEIGHBOR_EXPAND_TOP_N);
    }

    #[test]
    fn bm25_weights_rank_prose_above_context_above_section_title() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE book_chunks (
                 id TEXT PRIMARY KEY, book_id TEXT, chunk_index INTEGER, section_index INTEGER,
                 section_href TEXT, section_title TEXT, char_start INTEGER, char_end INTEGER,
                 text TEXT, snippet TEXT, token_estimate INTEGER
             );
             CREATE VIRTUAL TABLE book_chunks_fts USING fts5(
                 seg_text, seg_context, seg_title, chunk_id UNINDEXED, book_id UNINDEXED,
                 tokenize = 'porter unicode61 remove_diacritics 2'
             );",
        )
        .unwrap();

        // Give every column the same token length (3 tokens) across all three chunks
        // so BM25 differences come purely from the column weights (1.0, 0.6, 0.3).
        let rows = [
            (
                "prose-hit",
                0_i64,
                "alpha amber beta",
                "delta echo foxtrot",
                "golf hotel india",
            ),
            (
                "ctx-hit",
                1_i64,
                "alpha gamma beta",
                "delta amber foxtrot",
                "golf hotel india",
            ),
            (
                "title-hit",
                2_i64,
                "alpha gamma beta",
                "delta echo foxtrot",
                "golf amber india",
            ),
        ];
        for (id, idx, text, ctx, title) in rows {
            conn.execute(
                "INSERT INTO book_chunks VALUES (?1, 'book', ?2, ?2, NULL, ?3, ?2, ?2, ?4, ?4, 20)",
                params![id, idx, title, text],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                 VALUES (?1, ?2, ?3, ?4, 'book')",
                params![
                    segment_for_fts(text, SegmentMode::Index),
                    segment_for_fts(ctx, SegmentMode::Index),
                    segment_for_fts(title, SegmentMode::Index),
                    id
                ],
            )
            .unwrap();
        }

        let hits = lexical_ranks_with_limit(&conn, "book", "amber", 10, None).unwrap();
        let ids: Vec<&str> = hits.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, vec!["prose-hit", "ctx-hit", "title-hit"]);
    }
}
