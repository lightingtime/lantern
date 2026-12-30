use rusqlite::{params, Connection, OptionalExtension};

use super::retrieve::SpoilerCutoff;
use crate::db::Db;
use crate::error::AppResult;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpoilerResolution {
    pub active: bool,
    pub cutoff: Option<SpoilerCutoff>,
    pub progress: i32,
}

pub(crate) fn parse_text_offset(value: &str) -> Option<i64> {
    if let Some(rest) = value.strip_prefix("textloc:v2:") {
        return rest.split(':').next()?.parse::<i64>().ok();
    }
    value.strip_prefix("textloc:")?.parse::<i64>().ok()
}

/// Parse a text-book location using the `end` offset of `textloc:v2:start:end`
/// so content visible in the lower half of the viewport counts as read. Falls
/// back to `start` when `end` is absent or invalid, and supports legacy
/// `textloc:<offset>`.
pub(crate) fn parse_text_offset_end(value: &str) -> Option<i64> {
    if let Some(rest) = value.strip_prefix("textloc:v2:") {
        let mut parts = rest.split(':');
        let start = parts.next()?.parse::<i64>().ok()?;
        let end = parts.next().and_then(|part| part.parse::<i64>().ok());
        return Some(end.map_or(start, |end| end.max(start)));
    }
    value.strip_prefix("textloc:")?.parse::<i64>().ok()
}

/// Choose the live reader CFI when present and non-blank; otherwise fall back
/// to the persisted DB `current_cfi`.
pub(crate) fn select_effective_cfi<'a>(
    live_cfi: Option<&'a str>,
    db_cfi: Option<&'a str>,
) -> Option<&'a str> {
    live_cfi
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| db_cfi.map(str::trim).filter(|value| !value.is_empty()))
}

pub(crate) fn parse_spine_section(value: &str) -> Option<i64> {
    let prefix = value.strip_prefix("epubcfi(/6/")?;
    let number = prefix
        .split(|character: char| !character.is_ascii_digit())
        .next()?
        .parse::<i64>()
        .ok()?;
    (number >= 2 && number % 2 == 0).then_some(number / 2 - 1)
}

pub(crate) fn cutoff_for_position(render_format: &str, current_cfi: Option<&str>) -> SpoilerCutoff {
    let current_cfi = current_cfi.unwrap_or_default();
    if render_format == "text" {
        SpoilerCutoff::Character(parse_text_offset(current_cfi).unwrap_or(0).max(0))
    } else {
        SpoilerCutoff::Section(parse_spine_section(current_cfi).unwrap_or(0).max(0))
    }
}

pub(crate) fn cutoff_for_chat_position(
    render_format: &str,
    current_cfi: Option<&str>,
) -> SpoilerCutoff {
    let current_cfi = current_cfi.unwrap_or_default();
    if render_format == "text" {
        SpoilerCutoff::Character(parse_text_offset_end(current_cfi).unwrap_or(0).max(0))
    } else {
        SpoilerCutoff::Section(parse_spine_section(current_cfi).unwrap_or(0).max(0))
    }
}

fn normalize_for_match(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MatchAnchor {
    // Only the start-anchored tests still read a viewport from its top: every
    // live entry anchors to the end of what is on screen.
    #[cfg_attr(not(test), allow(dead_code))]
    Start,
    End,
}

const FUZZY_MAX_HAYSTACK_CHARS: usize = 60_000;
const FUZZY_PROBE_CHARS: usize = 96;

fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2A6DF}'
            | '\u{3005}'
    )
}

fn is_kana_or_bopomofo(ch: char) -> bool {
    matches!(
        ch,
        '\u{3040}'..='\u{309F}'
            | '\u{30A0}'..='\u{30FF}'
            | '\u{3100}'..='\u{312F}'
            | '\u{31A0}'..='\u{31BF}'
            | '\u{31F0}'..='\u{31FF}'
            | '\u{FF65}'..='\u{FF9F}'
            | '\u{02C7}'
            | '\u{02CA}'
            | '\u{02CB}'
            | '\u{02D9}'
    )
}

fn is_pinyin_tone_char(ch: char) -> bool {
    matches!(
        ch,
        'ā' | 'á'
            | 'ǎ'
            | 'à'
            | 'ē'
            | 'é'
            | 'ě'
            | 'è'
            | 'ī'
            | 'í'
            | 'ǐ'
            | 'ì'
            | 'ō'
            | 'ó'
            | 'ǒ'
            | 'ò'
            | 'ū'
            | 'ú'
            | 'ǔ'
            | 'ù'
            | 'ǖ'
            | 'ǘ'
            | 'ǚ'
            | 'ǜ'
            | 'ü'
            | 'Ā'
            | 'Á'
            | 'Ǎ'
            | 'À'
            | 'Ē'
            | 'É'
            | 'Ě'
            | 'È'
            | 'Ī'
            | 'Í'
            | 'Ǐ'
            | 'Ì'
            | 'Ō'
            | 'Ó'
            | 'Ǒ'
            | 'Ò'
            | 'Ū'
            | 'Ú'
            | 'Ǔ'
            | 'Ù'
            | 'Ǖ'
            | 'Ǘ'
            | 'Ǚ'
            | 'Ǜ'
            | 'Ü'
    )
}

fn is_ruby_annotation_body(slice: &[char]) -> bool {
    if slice.is_empty() || slice.len() > 24 {
        return false;
    }
    let non_space: Vec<char> = slice
        .iter()
        .copied()
        .filter(|ch| !ch.is_whitespace())
        .collect();
    if non_space.is_empty() {
        return false;
    }
    if non_space.iter().all(|&ch| is_kana_or_bopomofo(ch)) {
        return true;
    }
    let has_tone = non_space.iter().any(|&ch| is_pinyin_tone_char(ch));
    has_tone
        && non_space
            .iter()
            .all(|&ch| ch.is_ascii_alphabetic() || is_pinyin_tone_char(ch) || ch == '\'')
}

fn strip_ruby_annotations(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::with_capacity(value.len());
    let mut index = 0;
    let mut in_interlinear_ruby = false;
    let mut last_emitted: Option<char> = None;

    while index < chars.len() {
        let ch = chars[index];
        match ch {
            '\u{FFF9}' => {
                index += 1;
                continue;
            }
            '\u{FFFA}' => {
                in_interlinear_ruby = true;
                index += 1;
                continue;
            }
            '\u{FFFB}' => {
                in_interlinear_ruby = false;
                index += 1;
                continue;
            }
            _ if in_interlinear_ruby => {
                index += 1;
                continue;
            }
            _ => {}
        }

        let closing = match ch {
            '(' => Some(')'),
            '（' => Some('）'),
            '《' => Some('》'),
            _ => None,
        };
        if let Some(close_ch) = closing.filter(|_| last_emitted.is_some_and(is_cjk_char)) {
            let search_end = (index + 1 + 25).min(chars.len());
            if let Some(rel_close) = chars[index + 1..search_end]
                .iter()
                .position(|&candidate| candidate == close_ch)
            {
                let inner = &chars[index + 1..index + 1 + rel_close];
                if is_ruby_annotation_body(inner) {
                    index += rel_close + 2;
                    continue;
                }
            }
        }

        out.push(ch);
        if !ch.is_whitespace() {
            last_emitted = Some(ch);
        }
        index += 1;
    }
    out
}

/// Loose normalization for fallback matching when live DOM text and indexed
/// chunk text disagree on whitespace, full/half-width forms, typographic
/// punctuation, or ruby/furigana annotations.
fn normalize_loose(value: &str) -> Vec<char> {
    let cleaned = strip_ruby_annotations(value);
    let mut out = Vec::with_capacity(cleaned.len());
    for ch in cleaned.chars() {
        if ch.is_whitespace()
            || matches!(
                ch,
                '\u{00AD}' | '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}'
            )
        {
            continue;
        }
        let mapped = match ch {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
            '。' | '…' => '.',
            '、' => ',',
            '“' | '”' | '「' | '」' | '『' | '』' => '"',
            '‘' | '’' => '\'',
            '—' | '–' | '―' => '-',
            other => other,
        };
        for lower in mapped.to_lowercase() {
            out.push(lower);
        }
    }
    out
}

fn find_subslice(haystack: &[char], needle: &[char]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

/// Semi-global Levenshtein (Seller's algorithm): finds the best approximate
/// match of `needle` inside `haystack`, returning `(start, end_exclusive)` in
/// char indices when edit distance is within the allowed threshold.
fn fuzzy_find_subslice(haystack: &[char], needle: &[char]) -> Option<(usize, usize)> {
    let m = needle.len();
    let n = haystack.len();
    if m < 4 || n == 0 || n > FUZZY_MAX_HAYSTACK_CHARS {
        return None;
    }
    let max_errors = if m < 12 { m / 4 } else { m / 3 };
    if max_errors == 0 {
        return None;
    }

    let mut prev_dp = vec![0_usize; n + 1];
    let mut curr_dp = vec![0_usize; n + 1];
    let mut prev_start: Vec<usize> = (0..=n).collect();
    let mut curr_start = vec![0_usize; n + 1];

    for (i, &needle_ch) in needle.iter().enumerate() {
        curr_dp[0] = i + 1;
        curr_start[0] = 0;
        for (j, &hay_ch) in haystack.iter().enumerate() {
            let sub = prev_dp[j] + usize::from(needle_ch != hay_ch);
            let del = prev_dp[j + 1] + 1;
            let ins = curr_dp[j] + 1;
            if sub <= del && sub <= ins {
                curr_dp[j + 1] = sub;
                curr_start[j + 1] = prev_start[j];
            } else if del <= ins {
                curr_dp[j + 1] = del;
                curr_start[j + 1] = prev_start[j + 1];
            } else {
                curr_dp[j + 1] = ins;
                curr_start[j + 1] = curr_start[j];
            }
        }
        std::mem::swap(&mut prev_dp, &mut curr_dp);
        std::mem::swap(&mut prev_start, &mut curr_start);
    }

    let mut best: Option<(usize, usize, usize)> = None;
    for (j, (&errors, &start)) in prev_dp.iter().zip(prev_start.iter()).enumerate().skip(1) {
        if errors <= max_errors
            && start < j
            && best.is_none_or(|(best_errors, _, _)| errors < best_errors)
        {
            best = Some((errors, start, j));
        }
    }
    best.map(|(_, start, end)| (start, end))
}

fn locate_visible_context_chunk_with_anchor(
    chunks: &[(i64, String)],
    visible_context: &str,
    anchor: MatchAnchor,
) -> Option<i64> {
    let needle = normalize_for_match(visible_context);
    if needle.is_empty() {
        return None;
    }
    let mut haystack = String::new();
    let mut chunk_offsets = Vec::with_capacity(chunks.len());
    for (chunk_index, text) in chunks {
        let normalized = normalize_for_match(text);
        if normalized.is_empty() {
            continue;
        }
        if !haystack.is_empty() {
            haystack.push(' ');
        }
        chunk_offsets.push((haystack.len(), *chunk_index));
        haystack.push_str(&normalized);
    }
    if let Some(match_start) = haystack.find(&needle) {
        let target = match anchor {
            MatchAnchor::Start => match_start,
            MatchAnchor::End => match_start + needle.len() - 1,
        };
        return chunk_offsets
            .iter()
            .rev()
            .find(|(start, _)| *start <= target)
            .map(|(_, chunk_index)| *chunk_index);
    }

    let loose_needle = normalize_loose(visible_context);
    if loose_needle.is_empty() {
        return None;
    }
    let mut loose_haystack = Vec::new();
    let mut loose_offsets = Vec::with_capacity(chunks.len());
    for (chunk_index, text) in chunks {
        let normalized = normalize_loose(text);
        if normalized.is_empty() {
            continue;
        }
        loose_offsets.push((loose_haystack.len(), *chunk_index));
        loose_haystack.extend(normalized);
    }
    if loose_haystack.is_empty() {
        return None;
    }
    let span = if let Some(start) = find_subslice(&loose_haystack, &loose_needle) {
        Some((start, start + loose_needle.len()))
    } else {
        let probe = if loose_needle.len() > FUZZY_PROBE_CHARS {
            match anchor {
                MatchAnchor::Start => &loose_needle[..FUZZY_PROBE_CHARS],
                MatchAnchor::End => &loose_needle[loose_needle.len() - FUZZY_PROBE_CHARS..],
            }
        } else {
            &loose_needle[..]
        };
        fuzzy_find_subslice(&loose_haystack, probe)
    };
    let (match_start, match_end) = span?;
    let target = match anchor {
        MatchAnchor::Start => match_start,
        MatchAnchor::End => match_end.saturating_sub(1),
    };
    loose_offsets
        .iter()
        .rev()
        .find(|(start, _)| *start <= target)
        .map(|(_, chunk_index)| *chunk_index)
}

/// Pure: locate which chunk contains the START of `visible_context` inside
/// `chunks` (chunk_index, text pairs, ordered by chunk_index and belonging
/// to one section), matching after whitespace normalization and falling back
/// to loose/fuzzy normalization. Returns `None` when `visible_context` is
/// empty or cannot be found.
#[cfg(test)]
pub(crate) fn locate_visible_context_chunk(
    chunks: &[(i64, String)],
    visible_context: &str,
) -> Option<i64> {
    locate_visible_context_chunk_with_anchor(chunks, visible_context, MatchAnchor::Start)
}

/// Pure: locate which chunk contains the END of `visible_context` inside
/// `chunks`, so text visible in the lower half of the reader's viewport counts
/// as read for chat spoiler protection.
pub(crate) fn locate_visible_context_end_chunk(
    chunks: &[(i64, String)],
    visible_context: &str,
) -> Option<i64> {
    locate_visible_context_chunk_with_anchor(chunks, visible_context, MatchAnchor::End)
}

pub(crate) fn section_chunk_texts(
    conn: &Connection,
    book_id: &str,
    section: i64,
) -> rusqlite::Result<Vec<(i64, String)>> {
    conn.prepare(
        "SELECT chunk_index, text FROM book_chunks WHERE book_id = ?1 AND section_index = ?2 ORDER BY chunk_index",
    )?
    .query_map(params![book_id, section], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
    })?
    .collect()
}

/// Locate the chunk containing the END of `visible_context` within `section`'s
/// indexed chunks, used by chat, X-Ray and the 「本章」 list so sentences in the
/// lower half of the visible viewport count as already read.
pub(crate) fn locate_section_end_chunk_index(
    conn: &Connection,
    book_id: &str,
    section: i64,
    visible_context: Option<&str>,
) -> Option<i64> {
    let visible_context = visible_context
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let chunks = section_chunk_texts(conn, book_id, section).ok()?;
    locate_visible_context_end_chunk(&chunks, visible_context)
}

/// The cutoff for something shown beside the page rather than asked of it
/// (the 「本章」 people list): from the reader's live `location` instead of the
/// saved one, on chat's reading (`resolve_chat_cutoff_with_cfi`) — a TXT
/// location counts to the end of the screen, and an EPUB position is pinned to
/// the chunk holding the end of `viewport_text` — but failing closed: an EPUB
/// position that cannot be pinned admits nothing of the current section,
/// where chat would admit all of it, because nothing here is asked for — it is
/// just shown.
pub(crate) fn live_position_cutoff(
    conn: &Connection,
    book_id: &str,
    location: Option<&str>,
    viewport_text: Option<&str>,
) -> AppResult<SpoilerCutoff> {
    let render_format: String = conn
        .query_row(
            "SELECT COALESCE(render_format, format) FROM books WHERE id = ?1",
            params![book_id],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_default();
    let cutoff = cutoff_for_chat_position(&render_format, location);
    Ok(match cutoff {
        SpoilerCutoff::Section(section) if render_format == "epub" => {
            SpoilerCutoff::SectionPrefix {
                section,
                chunk_index: locate_section_end_chunk_index(conn, book_id, section, viewport_text)
                    .unwrap_or(-1),
            }
        }
        other => other,
    })
}

struct BookPosition {
    render_format: String,
    current_cfi: Option<String>,
    progress: i32,
}

fn read_book_position(conn: &Connection, book_id: &str) -> AppResult<Option<BookPosition>> {
    Ok(conn
        .query_row(
            "SELECT COALESCE(render_format, format), current_cfi, progress FROM books WHERE id = ?1",
            params![book_id],
            |row| {
                Ok(BookPosition {
                    render_format: row.get(0)?,
                    current_cfi: row.get(1)?,
                    progress: row.get(2)?,
                })
            },
        )
        .optional()?)
}

/// The chapter the reader is in, whatever the spoiler guard says. A position
/// that names no chapter (a PDF's) is placed by how much of the book is read.
pub(crate) fn reading_section(conn: &Connection, book_id: &str) -> AppResult<i64> {
    let Some(position) = read_book_position(conn, book_id)? else {
        return Ok(0);
    };
    let cfi = position.current_cfi.unwrap_or_default();
    if let Some(section) = parse_spine_section(&cfi) {
        return Ok(section);
    }
    let at = parse_text_offset(&cfi).filter(|_| position.render_format == "text");
    let section: Option<i64> = match at {
        Some(offset) => conn.query_row(
            "SELECT MAX(section_index) FROM book_chunks WHERE book_id = ?1 AND char_start <= ?2",
            params![book_id, offset],
            |row| row.get(0),
        )?,
        None => conn.query_row(
            "SELECT MAX(section_index) FROM book_chunks WHERE book_id = ?1
               AND chunk_index <= (SELECT MAX(chunk_index) FROM book_chunks WHERE book_id = ?1)
                                  * ?2 / 100",
            params![book_id, position.progress.clamp(0, 100)],
            |row| row.get(0),
        )?,
    };
    Ok(section.unwrap_or(0))
}

/// Whether the spoiler guard is enabled: the single global `ai_spoiler_guard`
/// setting (defaulting to enabled when absent). Legacy per-book
/// `book_spoiler_guard_*` rows are cleaned by migration 097 and ignored here so
/// they can never shadow the global toggle.
fn guard_enabled(conn: &Connection) -> AppResult<bool> {
    let global_enabled = conn
        .query_row(
            "SELECT value FROM settings WHERE key = 'ai_spoiler_guard'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|value| value != "false")
        .unwrap_or(true);
    Ok(global_enabled)
}

pub fn resolve_cutoff(db: &Db, book_id: &str) -> AppResult<SpoilerResolution> {
    let conn = db.reader();
    let enabled = guard_enabled(&conn)?;
    Ok(match read_book_position(&conn, book_id)? {
        Some(position) if enabled => SpoilerResolution {
            active: true,
            cutoff: Some(cutoff_for_position(
                &position.render_format,
                position.current_cfi.as_deref(),
            )),
            progress: position.progress.clamp(0, 100),
        },
        Some(position) => SpoilerResolution {
            active: false,
            cutoff: None,
            progress: position.progress.clamp(0, 100),
        },
        None => SpoilerResolution {
            active: false,
            cutoff: None,
            progress: 0,
        },
    })
}

/// A chat-only, verbatim prefix. Ranked retrieval can merge neighbors into
/// one citation identified by its *first* chunk, so retain each possible start.
pub(crate) struct EvidencePrefix {
    section: i64,
    starts: std::collections::BTreeMap<i64, usize>,
    first_safe_byte: usize,
    verified_before: bool,
    text: String,
}

impl EvidencePrefix {
    fn locate(
        section: i64,
        chunks: Vec<(i64, String)>,
        viewport: &str,
        before: Option<&str>,
    ) -> Option<Self> {
        let compact = |text: &str| {
            text.chars()
                .filter(|c| !c.is_whitespace())
                .collect::<String>()
        };
        let needle = compact(viewport);
        if needle.is_empty() {
            return None;
        }
        let mut text = String::new();
        let mut starts = std::collections::BTreeMap::new();
        for (index, chunk) in chunks {
            if !starts.is_empty() {
                text.push('\n');
            }
            starts.insert(index, text.len());
            text.push_str(&chunk);
        }
        let normalized = compact(&text);
        // An earlier occurrence may be absent from the index. Without a
        // matching DOM prefix, only the displayed passage itself is safe.
        let verified = before.map(compact).filter(|prefix| {
            normalized
                .strip_prefix(prefix)
                .is_some_and(|tail| tail.starts_with(&needle))
        });
        let start = match &verified {
            Some(prefix) => prefix.len(),
            None => normalized.find(&needle)?,
        };
        let mut chars = text
            .char_indices()
            .filter(|(_, c)| !c.is_whitespace())
            .skip(normalized[..start].chars().count())
            .peekable();
        let first_safe_byte = if verified.is_some() {
            0
        } else {
            chars.peek()?.0
        };
        let (offset, last) = chars.nth(needle.chars().count() - 1)?;
        text.truncate(offset + last.len_utf8());
        starts.retain(|_, start| *start < text.len());
        Some(Self {
            section,
            starts,
            first_safe_byte,
            verified_before: verified.is_some(),
            text,
        })
    }

    /// Quotes exclude the boundary itself. A fallback text match proves
    /// nothing about earlier chunks, even when the match starts at byte 0.
    pub(crate) fn quote_boundary(&self) -> SpoilerCutoff {
        if self.verified_before {
            self.cutoff()
        } else {
            SpoilerCutoff::Section(self.section)
        }
    }

    fn cutoff(&self) -> SpoilerCutoff {
        SpoilerCutoff::SectionPrefix {
            section: self.section,
            chunk_index: self.starts.last_key_value().map_or(-1, |(&i, _)| i),
        }
    }

    pub(crate) fn clip(&self, chunk: &mut super::RetrievedChunk) -> bool {
        if chunk.section_index != self.section {
            return chunk.section_index < self.section;
        }
        let Some(start) = self.starts.get(&chunk.chunk_index) else {
            return false;
        };
        let safe = &self.text[*start..];
        // A rebuilt index or a different merge layout must not turn an old
        // byte count into permission to send different text.
        if !chunk.text.starts_with(safe) && !safe.starts_with(&chunk.text) {
            return false;
        }
        let skip = self.first_safe_byte.saturating_sub(*start);
        if skip >= chunk.text.len() {
            return false;
        }
        if skip > 0 || chunk.text.len() > safe.len() {
            chunk.text.truncate(safe.len());
            chunk.text.drain(..skip);
            chunk.token_estimate = super::chunk::estimate_tokens(&chunk.text);
        }
        // An EPUB without a TOC may take its title from a later heading.
        chunk.section_title = None;
        if !chunk.text.starts_with(&chunk.snippet) {
            chunk.snippet = chunk.text.chars().take(super::SNIPPET_MAX_CHARS).collect();
        }
        true
    }
}

/// Foliate's buildRange removes the whole start path when the range
/// starts at the beginning of the common element. For section validation
/// only, make the implied first child explicit and validate both paths.
fn foliate_element_start(cfi: &str) -> Option<String> {
    let mut path = cfi.strip_prefix("epubcfi(/6")?;
    super::quotes::take_cfi_step(&mut path)?;
    path = path.strip_prefix('!')?;
    loop {
        let step = super::quotes::take_cfi_step(&mut path)?;
        if step <= 0 || step % 2 != 0 {
            return None;
        }
        if !path.starts_with('/') {
            break;
        }
    }
    let parent = &cfi[..cfi.len() - path.len()];
    let end = path.strip_prefix(",,/")?;
    Some(format!("{parent},/1:0,/{end}"))
}

/// Other users of the coarse position resolver keep their own fallback.
/// Discussion evidence requires a proven end even within the last chunk.
pub(crate) fn discussion_evidence(
    db: &Db,
    book_id: &str,
    live_cfi: Option<&str>,
    live_section: Option<i64>,
    original: Option<&str>,
    before: Option<&str>,
    override_guard: bool,
) -> AppResult<(SpoilerResolution, Option<EvidencePrefix>)> {
    let conn = db.reader();
    let position = read_book_position(&conn, book_id)?;
    let active = !override_guard && guard_enabled(&conn)?;
    let mut resolution = SpoilerResolution {
        active,
        cutoff: active.then_some(SpoilerCutoff::Section(-1)),
        progress: position.as_ref().map_or(0, |p| p.progress.clamp(0, 100)),
    };
    let Some(position) = position.filter(|_| active) else {
        return Ok((resolution, None));
    };
    let format = position.render_format.as_str();
    let cfi = select_effective_cfi(live_cfi, position.current_cfi.as_deref());
    let expanded = cfi
        .filter(|_| format == "epub")
        .and_then(foliate_element_start);
    let cfi = expanded.as_deref().or(cfi);
    let (pages, last_section, last_end): (Option<i64>, Option<i64>, Option<i64>) = conn.query_row(
        "SELECT b.pages, c.section_index, c.char_end FROM books b
         LEFT JOIN book_chunks c ON c.book_id=b.id WHERE b.id=?1 ORDER BY c.chunk_index DESC LIMIT 1",
        [book_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let upper_bound = match format {
        "text" => last_end.unwrap_or(-1),
        "epub" if pages.is_none() => last_section.unwrap_or(-1),
        _ => i64::MAX,
    };
    let Some(valid) = super::quotes::quote_cutoff_within(format, cfi, pages, upper_bound) else {
        return Ok((resolution, None));
    };
    let SpoilerCutoff::Section(section) = valid else {
        // The shared validator checks both TXT endpoints but returns the
        // start for quotes. Discussion admits complete blocks to the end.
        let end = cfi.and_then(parse_text_offset_end).unwrap_or(0);
        if let Some(section) = live_section {
            let in_section: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM book_chunks WHERE book_id=?1 AND section_index=?2
                    AND char_start<=?3 AND char_end>=?3)",
                params![book_id, section, end],
                |row| row.get(0),
            )?;
            if !in_section {
                return Ok((resolution, None));
            }
        }
        resolution.cutoff = Some(SpoilerCutoff::Character(end));
        return Ok((resolution, None));
    };
    if live_section.is_some_and(|index| index != section) {
        return Ok((resolution, None));
    }
    if format == "pdf" {
        resolution.cutoff = Some(valid);
        return Ok((resolution, None));
    }
    let prefix = original
        .filter(|text| !text.trim().is_empty())
        .and_then(|text| {
            let chunks = section_chunk_texts(&conn, book_id, section).ok()?;
            EvidencePrefix::locate(section, chunks, text, before)
        });
    resolution.cutoff = Some(prefix.as_ref().map_or(
        SpoilerCutoff::SectionPrefix {
            section,
            chunk_index: -1,
        },
        EvidencePrefix::cutoff,
    ));
    Ok((resolution, prefix))
}

/// Chat's entry point for resolving the spoiler cutoff: same enablement and
/// position lookup as `resolve_cutoff`, but for EPUB additionally tries to
/// tighten a whole-chapter `Section` cutoff down to a `SectionPrefix`
/// bounded at the chunk containing `viewport_text` — the text the reader's
/// screen is currently showing, captured client-side at send time. This is
/// the same technique the character card uses (`live_position_cutoff`), both
/// through `locate_section_end_chunk_index`.
///
/// Unlike the card, which fails closed to a stricter whole-section exclusion
/// when it cannot locate the text (it has no query of its own to fall back
/// on beyond a single entity), chat keeps its existing `Section` cutoff —
/// today's permissive chapter-level behavior — whenever the tightening
/// can't be made: non-EPUB formats, no viewport text, or text that can't be
/// located in the current section's indexed chunks. A retrieval query still
/// guards every chat answer, so under-locating here should not additionally
/// punish the user by hiding the whole chapter.
///
/// Only `Section` cutoffs are ever narrowed; `Character` (txt/PDF) passes
/// through unchanged, since it is already exact.
#[cfg(test)]
pub fn resolve_chat_cutoff(
    db: &Db,
    book_id: &str,
    viewport_text: Option<&str>,
) -> AppResult<SpoilerResolution> {
    resolve_chat_cutoff_inner(db, book_id, None, viewport_text, false)
}

/// Chat's live entry point: prefers the reader's live `current_cfi` over the
/// persisted database `current_cfi`, takes the `end` offset for TXT
/// `textloc:v2:start:end`, and anchors EPUB viewport matching to the end of
/// the visible text.
pub fn resolve_chat_cutoff_with_cfi(
    db: &Db,
    book_id: &str,
    current_cfi: Option<&str>,
    viewport_text: Option<&str>,
) -> AppResult<SpoilerResolution> {
    resolve_chat_cutoff_inner(db, book_id, current_cfi, viewport_text, true)
}

fn resolve_chat_cutoff_inner(
    db: &Db,
    book_id: &str,
    live_cfi: Option<&str>,
    viewport_text: Option<&str>,
    use_text_end: bool,
) -> AppResult<SpoilerResolution> {
    let conn = db.reader();
    let enabled = guard_enabled(&conn)?;
    let Some(position) = read_book_position(&conn, book_id)? else {
        return Ok(SpoilerResolution {
            active: false,
            cutoff: None,
            progress: 0,
        });
    };
    if !enabled {
        return Ok(SpoilerResolution {
            active: false,
            cutoff: None,
            progress: position.progress.clamp(0, 100),
        });
    }
    let effective_cfi = select_effective_cfi(live_cfi, position.current_cfi.as_deref());
    let mut cutoff = if use_text_end {
        cutoff_for_chat_position(&position.render_format, effective_cfi)
    } else {
        cutoff_for_position(&position.render_format, effective_cfi)
    };
    if position.render_format == "epub" {
        if let SpoilerCutoff::Section(section) = cutoff {
            if let Some(chunk_index) =
                locate_section_end_chunk_index(&conn, book_id, section, viewport_text)
            {
                cutoff = SpoilerCutoff::SectionPrefix {
                    section,
                    chunk_index,
                };
            }
        }
    }
    Ok(SpoilerResolution {
        active: true,
        cutoff: Some(cutoff),
        progress: position.progress.clamp(0, 100),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn parses_text_epub_and_pdf_locations() {
        assert_eq!(
            cutoff_for_position("text", Some("textloc:v2:12345:12350")),
            SpoilerCutoff::Character(12345)
        );
        assert_eq!(
            cutoff_for_position("epub", Some("epubcfi(/6/8!/4/2:9)")),
            SpoilerCutoff::Section(3)
        );
        assert_eq!(
            cutoff_for_position("pdf", Some("epubcfi(/6/12)")),
            SpoilerCutoff::Section(5)
        );
        assert_eq!(cutoff_for_position("epub", None), SpoilerCutoff::Section(0));
    }

    #[test]
    fn locates_visible_context_within_a_single_chunk() {
        let chunks = vec![
            (0_i64, "Alice walked into the room.".to_string()),
            (1_i64, "She smiled and sat down.".to_string()),
            (2_i64, "Bob was already there.".to_string()),
        ];
        assert_eq!(
            locate_visible_context_chunk(&chunks, "She smiled and sat down."),
            Some(1)
        );
    }

    #[test]
    fn locates_visible_context_after_whitespace_normalization() {
        let chunks = vec![
            (0_i64, "Alice walked into the room.".to_string()),
            (1_i64, "She   smiled\nand  sat down.".to_string()),
        ];
        // The reader's extracted snippet uses different whitespace than the
        // indexer's stored chunk text; normalization must still match.
        assert_eq!(
            locate_visible_context_chunk(&chunks, "She smiled and sat down."),
            Some(1)
        );
    }

    #[test]
    fn locate_visible_context_uses_the_start_of_the_match_to_pick_the_chunk() {
        let chunks = vec![
            (0_i64, "...she stepped into the room.".to_string()),
            (1_i64, "Bob turned to greet her.".to_string()),
        ];
        // The needle spans the chunk boundary; it starts inside chunk 0, so
        // chunk 0 is the containing chunk even though the match tails into
        // chunk 1's text.
        assert_eq!(
            locate_visible_context_chunk(&chunks, "the room. Bob turned"),
            Some(0)
        );
    }

    #[test]
    fn locate_visible_context_returns_none_when_absent_or_empty() {
        let chunks = vec![(0_i64, "Alice walked into the room.".to_string())];
        assert_eq!(
            locate_visible_context_chunk(&chunks, "a phrase that is not here"),
            None
        );
        assert_eq!(locate_visible_context_chunk(&chunks, "   "), None);
        assert_eq!(locate_visible_context_chunk(&[], "anything"), None);
    }

    fn test_db() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn insert_book(db: &Db, book_id: &str, render_format: &str, current_cfi: Option<&str>) {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books
                 (id, title, author, file_path, format, render_format, current_cfi, progress,
                  created_at, updated_at)
             VALUES (?1, 'Title', 'Author', '/tmp/book', ?2, ?2, ?3, 0, '2024-01-01', '2024-01-01')",
            params![book_id, render_format, current_cfi],
        )
        .unwrap();
    }

    fn insert_chunk(db: &Db, book_id: &str, section: i64, chunk_index: i64, text: &str) {
        let conn = db.conn.lock().unwrap();
        let id = format!("{book_id}-c{section}-{chunk_index}");
        conn.execute(
            "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_href, section_title,
                  char_start, char_end, text, snippet, token_estimate, created_at)
             VALUES (?1, ?2, ?3, ?4, NULL, 'Chapter', NULL, NULL, ?5, ?5, 20, 0)",
            params![id, book_id, chunk_index, section, text],
        )
        .unwrap();
    }

    #[test]
    fn chat_cutoff_tightens_an_epub_section_to_the_located_chunk() {
        let (_dir, db) = test_db();
        insert_book(&db, "book", "epub", Some("epubcfi(/6/8!/4/2:9)"));
        insert_chunk(&db, "book", 3, 10, "Alice arrived at the manor.");
        insert_chunk(&db, "book", 3, 11, "She began to explore the halls.");
        insert_chunk(&db, "book", 3, 12, "Something moved in the shadows.");

        let resolution =
            resolve_chat_cutoff(&db, "book", Some("began to explore the halls")).unwrap();
        assert!(resolution.active);
        assert_eq!(
            resolution.cutoff,
            Some(SpoilerCutoff::SectionPrefix {
                section: 3,
                chunk_index: 11
            })
        );
    }

    #[test]
    fn chat_cutoff_falls_back_to_the_permissive_section_when_unlocatable() {
        let (_dir, db) = test_db();
        insert_book(&db, "book", "epub", Some("epubcfi(/6/8!/4/2:9)"));
        insert_chunk(&db, "book", 3, 10, "Alice arrived at the manor.");
        insert_chunk(&db, "book", 3, 11, "She began to explore the halls.");

        // No viewport text at all.
        assert_eq!(
            resolve_chat_cutoff(&db, "book", None).unwrap().cutoff,
            Some(SpoilerCutoff::Section(3))
        );
        // Viewport text supplied but does not match anything indexed in the
        // section — falling back to `Section` (not xray's stricter
        // whole-section exclusion) keeps chat's existing, wider context.
        assert_eq!(
            resolve_chat_cutoff(&db, "book", Some("a sentence that was never indexed"))
                .unwrap()
                .cutoff,
            Some(SpoilerCutoff::Section(3))
        );
        // The section has no indexed chunks at all.
        insert_book(&db, "empty-section", "epub", Some("epubcfi(/6/2!/4/2:9)"));
        assert_eq!(
            resolve_chat_cutoff(&db, "empty-section", Some("anything"))
                .unwrap()
                .cutoff,
            Some(SpoilerCutoff::Section(0))
        );
    }

    #[test]
    fn chat_cutoff_never_tightens_non_epub_formats() {
        let (_dir, db) = test_db();
        insert_book(&db, "text-book", "text", Some("textloc:v2:100:105"));
        insert_chunk(
            &db,
            "text-book",
            0,
            0,
            "Some text on this text-format page.",
        );
        assert_eq!(
            resolve_chat_cutoff(
                &db,
                "text-book",
                Some("Some text on this text-format page.")
            )
            .unwrap()
            .cutoff,
            Some(SpoilerCutoff::Character(100))
        );

        let (_dir2, db2) = test_db();
        insert_book(&db2, "pdf-book", "pdf", Some("epubcfi(/6/8!/4/2:9)"));
        insert_chunk(&db2, "pdf-book", 3, 10, "Alice arrived at the manor.");
        assert_eq!(
            resolve_chat_cutoff(&db2, "pdf-book", Some("Alice arrived at the manor."))
                .unwrap()
                .cutoff,
            Some(SpoilerCutoff::Section(3))
        );
    }

    #[test]
    fn chat_cutoff_respects_the_spoiler_guard_being_off() {
        let (_dir, db) = test_db();
        insert_book(&db, "book", "epub", Some("epubcfi(/6/8!/4/2:9)"));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('ai_spoiler_guard', 'false')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .unwrap();
        }
        let resolution = resolve_chat_cutoff(&db, "book", Some("anything")).unwrap();
        assert!(!resolution.active);
        assert_eq!(resolution.cutoff, None);
    }

    #[test]
    fn guard_defaults_on_when_absent_and_ignores_legacy_per_book_overrides() {
        let (_dir, db) = test_db();
        insert_book(&db, "book", "epub", Some("epubcfi(/6/8!/4/2:9)"));
        // Migration 097 leaves `ai_spoiler_guard` absent for untouched installs;
        // missing row must default to ON (`active == true`).
        assert!(resolve_cutoff(&db, "book").unwrap().active);

        // Even if a legacy `book_spoiler_guard_<id>` row is present, it must not
        // override the global setting in either direction.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('book_spoiler_guard_book', 'off')",
                [],
            )
            .unwrap();
        }
        assert!(
            resolve_cutoff(&db, "book").unwrap().active,
            "legacy per-book 'off' must not override default-on global guard"
        );
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value)
                 VALUES ('ai_spoiler_guard', 'false'), ('book_spoiler_guard_book', 'on')",
                [],
            )
            .unwrap();
        }
        let off = resolve_cutoff(&db, "book").unwrap();
        assert!(
            !off.active,
            "legacy per-book 'on' must not override global 'false'"
        );
        assert_eq!(off.cutoff, None);
    }

    #[test]
    fn locate_visible_context_end_chunk_anchors_to_match_end_across_chunks() {
        let chunks = vec![
            (0_i64, "...she stepped into the room.".to_string()),
            (1_i64, "Bob turned to greet her.".to_string()),
            (2_i64, "Later that evening, a storm broke.".to_string()),
        ];
        // Viewport text spans chunk 0 into chunk 1: anchoring to the end
        // admits chunk 1 (lower half of screen) without admitting chunk 2.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "the room. Bob turned"),
            Some(1)
        );
        // Single-chunk match must not bleed into the following chunk.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "...she stepped into the room."),
            Some(0)
        );
    }

    #[test]
    fn locate_visible_context_end_chunk_handles_fullwidth_whitespace_and_ruby_variants() {
        let chunks = vec![
            (0_i64, "第一章开始。Hello, World!".to_string()),
            (1_i64, "漢字を読む物語が静かに始まる。".to_string()),
            (2_i64, "尾声在这里。".to_string()),
        ];
        // Full-width ASCII, ideographic spaces, and extra spaces between CJK chars.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "第 一 章　开始。Ｈｅｌｌｏ，　Ｗｏｒｌｄ！"),
            Some(0)
        );
        // Parenthesized ruby/furigana annotations in viewport text.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "漢字（かんじ）を読む物語が静かに始まる。"),
            Some(1)
        );
    }

    #[test]
    fn locate_visible_context_end_chunk_handles_fuzzy_inline_ruby_and_footnotes() {
        let chunks = vec![
            (0_i64, "Alice arrived at the manor before dusk.".to_string()),
            (1_i64, "She began to explore the quiet halls.".to_string()),
            (2_i64, "漢字を読む物語が静かに始まる。".to_string()),
        ];
        // Footnote superscript marker present in DOM but stripped by indexer.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "She began¹ to explore the quiet halls."),
            Some(1)
        );
        // Unparenthesized inline furigana leaked into DOM textContent.
        assert_eq!(
            locate_visible_context_end_chunk(&chunks, "漢字かんじを読よむ物語が静かに始まる。"),
            Some(2)
        );
    }

    #[test]
    fn parse_text_offset_end_prefers_end_of_textloc_v2_range() {
        assert_eq!(parse_text_offset_end("textloc:v2:100:250"), Some(250));
        assert_eq!(parse_text_offset_end("textloc:v2:100"), Some(100));
        assert_eq!(parse_text_offset_end("textloc:42"), Some(42));
        assert_eq!(parse_text_offset_end("invalid"), None);
    }

    #[test]
    fn select_effective_cfi_prefers_non_empty_live_cfi_over_db_cfi() {
        assert_eq!(
            select_effective_cfi(Some("epubcfi(/6/12!/4/2:0)"), Some("epubcfi(/6/4!/4/2:0)")),
            Some("epubcfi(/6/12!/4/2:0)")
        );
        assert_eq!(
            select_effective_cfi(Some("   "), Some("epubcfi(/6/4!/4/2:0)")),
            Some("epubcfi(/6/4!/4/2:0)")
        );
        assert_eq!(
            select_effective_cfi(None, Some("epubcfi(/6/4!/4/2:0)")),
            Some("epubcfi(/6/4!/4/2:0)")
        );
        assert_eq!(select_effective_cfi(None, None), None);
    }

    #[test]
    fn chat_cutoff_with_cfi_prefers_live_cfi_and_anchors_viewport_end() {
        let (_dir, db) = test_db();
        // DB still holds stale section 1, while live CFI has moved to section 3.
        insert_book(&db, "book", "epub", Some("epubcfi(/6/4!/4/2:0)"));
        insert_chunk(&db, "book", 3, 10, "Alice arrived at the manor.");
        insert_chunk(&db, "book", 3, 11, "She began to explore the halls.");
        insert_chunk(&db, "book", 3, 12, "Something moved in the shadows.");

        let resolution = resolve_chat_cutoff_with_cfi(
            &db,
            "book",
            Some("epubcfi(/6/8!/4/2:9)"),
            Some("at the manor. She began to explore"),
        )
        .unwrap();
        assert!(resolution.active);
        assert_eq!(
            resolution.cutoff,
            Some(SpoilerCutoff::SectionPrefix {
                section: 3,
                chunk_index: 11,
            })
        );
    }

    #[test]
    fn chat_cutoff_with_cfi_uses_textloc_v2_end_offset_for_text_books() {
        let (_dir, db) = test_db();
        insert_book(&db, "text-book", "text", Some("textloc:v2:100:105"));
        let resolution =
            resolve_chat_cutoff_with_cfi(&db, "text-book", Some("textloc:v2:200:350"), None)
                .unwrap();
        assert!(resolution.active);
        assert_eq!(resolution.cutoff, Some(SpoilerCutoff::Character(350)));
    }

    #[test]
    fn live_position_cutoff_reads_a_position_the_way_chat_does() {
        let (_dir, db) = test_db();
        insert_book(&db, "txt", "text", None);
        insert_book(&db, "ep", "epub", None);
        insert_chunk(&db, "ep", 3, 10, "Alice arrived at the manor.");
        insert_chunk(&db, "ep", 3, 11, "She began to explore the halls.");
        insert_chunk(&db, "ep", 3, 12, "Something moved in the shadows.");
        let conn = db.reader();
        // TXT: the end of what is on screen, not its start.
        assert_eq!(
            live_position_cutoff(&conn, "txt", Some("textloc:v2:100:180"), None).unwrap(),
            SpoilerCutoff::Character(180)
        );
        // EPUB: the chunk holding the END of the viewport is admitted.
        assert_eq!(
            live_position_cutoff(
                &conn,
                "ep",
                Some("epubcfi(/6/8!/4/2:9)"),
                Some("Alice arrived at the manor. She began to explore the halls.")
            )
            .unwrap(),
            SpoilerCutoff::SectionPrefix {
                section: 3,
                chunk_index: 11
            }
        );
        // Not located: nothing of the current section (fails closed).
        assert_eq!(
            live_position_cutoff(
                &conn,
                "ep",
                Some("epubcfi(/6/8!/4/2:9)"),
                Some("never indexed")
            )
            .unwrap(),
            SpoilerCutoff::SectionPrefix {
                section: 3,
                chunk_index: -1
            }
        );
    }

    #[test]
    fn the_chapter_being_read_is_found_for_every_kind_of_book() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('b', 'T', 'A', 'books/b', 'epub', 'reading', 50, 1, 1);
             WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 9)
             INSERT INTO book_chunks (id, book_id, chunk_index, section_index, char_start, text,
                 snippet, token_estimate, created_at)
             SELECT i, 'b', i, i, i * 100, 'x', 'x', 1, 1 FROM n;",
        )
        .unwrap();
        let at = |format: &str, cfi: &str| {
            conn.execute(
                "UPDATE books SET render_format = ?1, current_cfi = ?2",
                params![format, cfi],
            )
            .unwrap();
            reading_section(&conn, "b").unwrap()
        };
        assert_eq!(at("epub", "epubcfi(/6/14!/4/2:0)"), 6);
        assert_eq!(at("text", "textloc:250"), 2);
        assert_eq!(at("pdf", "page:5"), 4, "half of the book");
        assert_eq!(reading_section(&conn, "gone").unwrap(), 0);
    }
}
