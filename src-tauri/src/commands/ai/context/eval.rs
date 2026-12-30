//! The AI eval's view of the real assembler (`scripts/ai-eval/`).
//!
//! `run-eval.mjs --emit-requests` writes each scenario as the request the
//! reader's side would send; [`dump_eval_prompts`] imports the scenario's
//! fixture book into a fresh library, indexes it the way the app does, runs
//! the same [`assemble_chat`] `ai_chat` runs, and writes the messages it
//! would send. `run-eval.mjs --rust-prompts` (or `--rust`) then checks those
//! real prompts. No network: the intent tie-break and the query
//! embedding answer "none", which is also what the app does when they fail.
//!
//! A request's `entry` picks the assembler: `learning_card` and `explain`
//! run [`assemble_learning_card`] and [`assemble_explain`] against a library
//! holding only the scenario's settings, profile and lookup record; `translation`,
//! `xray` and `chat` run against the staged fixture book; `pregloss`,
//! `sentence_gloss` and `weave` run their real `ensure_chunks` pipeline with a
//! capturing closure.
//!
//! ```sh
//! node scripts/ai-eval/run-eval.mjs --emit-requests /tmp/req.json
//! LANTERN_EVAL_REQUESTS=/tmp/req.json LANTERN_EVAL_OUT=/tmp/prompts.json \
//!   cargo test --lib commands::ai::context::eval -- --ignored
//! node scripts/ai-eval/run-eval.mjs --dry-run --fail-on-defect --rust-prompts /tmp/prompts.json
//! ```

use std::cell::RefCell;
use std::future::Future;
use std::path::{Path, PathBuf};

use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::super::{person_card, person_intro};
use super::chat::{assemble_chat, ChatEnv, ChatEnvelope};
use crate::ai::grounding::index::{ensure_index, IndexStatus};
use crate::ai::grounding::query_rewrite::AntiLeakageContext;
use crate::ai::grounding::segment::{segment_for_fts, SegmentMode};
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::commands::ai::chat::{ready_index_source_hash, AliasDisclosurePayload};
use crate::commands::ai::explain::{assemble_explain, ExplainInput};
use crate::commands::ai::intent::TurnPreparation;
use crate::commands::ai::learning_card::{assemble_learning_card, LearningCardInput};
use crate::commands::ai::ChatMessage;
use crate::commands::pregloss::{self, chunk_section};
use crate::commands::translation::{assemble_translation, TranslationEnvelope};
use crate::commands::{sentence_gloss, weave};
use crate::db::Db;
use crate::error::AppError;
use futures::executor::block_on;

/// The app's environment with every network call answering "none".
struct OfflineEnv;

impl ChatEnv for OfflineEnv {
    fn prepare_turn(
        &self,
        _: &str,
        _: Option<&str>,
        _: &AntiLeakageContext<'_>,
    ) -> impl Future<Output = TurnPreparation> + Send {
        std::future::ready(TurnPreparation::default())
    }
    fn query_embedding(&self, _: &str, _: String) -> impl Future<Output = Option<Vec<f32>>> + Send {
        std::future::ready(None)
    }
    fn alias_disclosed(&self, _: &AliasDisclosurePayload) {}
    fn grounding_status(&self, _: &str) {}
    fn schedule_index(&self, _: &str) {}
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalBook {
    id: String,
    title: String,
    author: Option<String>,
    format: String,
    fixture_path: String,
    epub_path: Option<String>,
}

fn default_entry() -> String {
    "chat".to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalRequest {
    id: String,
    #[serde(default = "default_entry")]
    entry: String,
    book: EvalBook,
    /// "ready" (index the fixture), "building"/"missing" (leave unindexed) or
    /// "unsupported" (let the indexer refuse the format).
    index_status: String,
    language: String,
    spoiler_guard: bool,
    /// The section the reader is in; the reading position (and so the
    /// spoiler cutoff) is the start of it.
    reading_section_index: Option<i64>,
    /// The scenario's own reading position, when it gives one.
    reading_cfi: Option<String>,
    progress: Option<i64>,
    /// Sentences from other books in the library, for a word's examples.
    #[serde(default)]
    library_quotes: Vec<LibraryQuote>,
    /// Optional pre-seeded book overview and section summaries.
    #[serde(default)]
    book_summaries: Option<EvalBookSummaries>,
    /// Optional override for `ai_full_text_threshold_tokens` so short fixtures
    /// can exercise the medium/long-book overview + retrieval path.
    #[serde(default)]
    full_text_threshold_tokens: Option<usize>,
    /// Optional reader profile text (`profile.user_text`) for chat scenarios.
    #[serde(default)]
    profile: Option<String>,
    /// The previous answer was given against this same index snapshot.
    #[serde(default)]
    previous_snapshot_matches: bool,
    chat: Option<EvalChat>,
    translation: Option<EvalTranslation>,
    xray: Option<EvalXray>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalTranslation {
    text: String,
    context: Option<String>,
    book_title: Option<String>,
    book_author: Option<String>,
    chapter: Option<String>,
    target_language: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalXray {
    entity: String,
    visible_context: Option<String>,
    current_location: Option<String>,
    #[serde(default)]
    whole_book: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryQuote {
    book_id: String,
    book_title: String,
    section_index: i64,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalSectionSummary {
    section_index: i64,
    title: Option<String>,
    content: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalBookSummaries {
    book_overview: String,
    #[serde(default)]
    sections: Vec<EvalSectionSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalChat {
    messages: Vec<EvalMessage>,
    book_title: Option<String>,
    book_author: Option<String>,
    current_chapter: Option<String>,
    current_section_index: Option<i64>,
    previous_route: Option<String>,
    previous_section_index: Option<i64>,
    previous_section_end_index: Option<i64>,
    spoiler_override: Option<bool>,
    viewport_text: Option<String>,
    focus_word: Option<String>,
}

/// A background reading aid's scenario (`pregloss`, `sentence_gloss`,
/// `weave`): one section of the book, under the reader's settings.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReadingAidRequest {
    id: String,
    entry: String,
    book: EvalBook,
    language: String,
    cefr: Option<String>,
    explanation_mode: Option<String>,
    section_index: i64,
    /// Seeded as vocabulary words being learned, most recent first.
    #[serde(default)]
    vocab_hint: Vec<String>,
}

#[derive(Deserialize)]
struct EvalMessage {
    role: String,
    content: String,
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn stage_library(dir: &Path, request: &EvalRequest) -> Db {
    let cfi = request.reading_cfi.clone().or_else(|| {
        request
            .reading_section_index
            .map(|section| format!("epubcfi(/6/{}!/4/2/1:0)", (section + 1) * 2))
    });
    let db = import_book(dir, &request.book, request.progress.unwrap_or(0), cfi);
    {
        let conn = db.conn.lock().unwrap();
        for (key, value) in [
            ("language", request.language.as_str()),
            (
                "ai_spoiler_guard",
                if request.spoiler_guard {
                    "true"
                } else {
                    "false"
                },
            ),
        ] {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![key, value],
            )
            .unwrap();
        }
        if let Some(threshold) = request.full_text_threshold_tokens {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_full_text_threshold', ?1)",
                params![threshold.to_string()],
            )
            .unwrap();
        }
        if let Some(profile) = request.profile.as_deref() {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('profile.user_text', ?1)",
                params![profile],
            )
            .unwrap();
        }
    }
    // Anything but "ready" stays unindexed: the reader has no index to
    // ground on yet, whatever the reason.
    if request.index_status == "ready" {
        assert_eq!(
            ensure_index(&db, &request.book.id).unwrap(),
            IndexStatus::Ready,
            "{}: indexing {} failed",
            request.id,
            request.book.id
        );
    }
    seed_library_quotes(&db, &request.library_quotes);
    if let Some(summaries) = &request.book_summaries {
        seed_book_summaries(&db, &request.book.id, &request.language, summaries);
    }
    db
}

fn seed_book_summaries(db: &Db, book_id: &str, language: &str, summaries: &EvalBookSummaries) {
    let source_sha256 = ready_index_source_hash(db, book_id)
        .unwrap_or(None)
        .unwrap_or_else(|| format!("{book_id}-source"));
    let conn = db.conn.lock().unwrap();
    conn.execute(
        "INSERT INTO book_summaries
             (id, book_id, scope, section_index, section_title, content, language, model,
              source_sha256, created_at, updated_at, user_edited, updated_by_device)
         VALUES (?1, ?2, 'book', NULL, NULL, ?3, ?4, 'eval-mock', ?5, 0, 0, 0, 'eval')",
        params![
            format!("{book_id}-summary-book"),
            book_id,
            summaries.book_overview,
            language,
            source_sha256,
        ],
    )
    .unwrap();
    for section in &summaries.sections {
        conn.execute(
            "INSERT INTO book_summaries
                 (id, book_id, scope, section_index, section_title, content, language, model,
                  source_sha256, created_at, updated_at, user_edited, updated_by_device)
             VALUES (?1, ?2, 'section', ?3, ?4, ?5, ?6, 'eval-mock', ?7, 0, 0, 0, 'eval')",
            params![
                format!("{book_id}-summary-sec-{}", section.section_index),
                book_id,
                section.section_index,
                section.title,
                section.content,
                language,
                source_sha256,
            ],
        )
        .unwrap();
    }
}

/// Copies the scenario's fixture book into a fresh library and adds it.
fn import_book(dir: &Path, book: &EvalBook, progress: i64, cfi: Option<String>) -> Db {
    let (source, format) = match (&book.epub_path, book.format.as_str()) {
        (Some(epub), "epub") => (epub.as_str(), "epub"),
        _ => (book.fixture_path.as_str(), book.format.as_str()),
    };
    let extension = Path::new(source)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("bin");
    let staged = format!("books/{}.{extension}", book.id);
    std::fs::create_dir_all(dir.join("books")).unwrap();
    std::fs::copy(repo_root().join(source), dir.join(&staged))
        .unwrap_or_else(|error| panic!("copy {source}: {error}"));
    let db = Db::init(dir).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (
                 id, title, author, file_path, format, source_format, render_format,
                 source_file_path, source_sha256, status, progress, current_cfi,
                 created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?5, ?4, ?6, 'reading', ?7, ?8,
                       0, 0)",
            params![
                book.id,
                book.title,
                book.author.as_deref().unwrap_or_default(),
                staged,
                format,
                format!("{}-source", book.id),
                progress,
                cfi,
            ],
        )
        .unwrap();
    }
    db
}

/// Each quote becomes one chunk of a finished book in the library, so the
/// real cross-book search finds it.
fn seed_library_quotes(db: &Db, quotes: &[LibraryQuote]) {
    let conn = db.conn.lock().unwrap();
    for (index, quote) in quotes.iter().enumerate() {
        conn.execute(
            "INSERT INTO books (
                 id, title, author, file_path, format, render_format, status, progress,
                 current_cfi, pages, created_at, updated_at
             ) VALUES (?1, ?2, '', '/nonexistent', 'epub', 'epub', 'finished', 100, ?3,
                       ?4, 0, 0)",
            params![
                quote.book_id,
                quote.book_title,
                format!("epubcfi(/6/{}!/4/2/1:0)", (quote.section_index + 2) * 2),
                quote.section_index + 2,
            ],
        )
        .unwrap();
        let id = format!("{}-quote-{index}", quote.book_id);
        conn.execute(
            "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id)
             VALUES (?1, '', ?2, ?3)",
            params![
                segment_for_fts(&quote.text, SegmentMode::Index),
                id,
                quote.book_id
            ],
        )
        .unwrap();
        let fts_rowid = conn.last_insert_rowid();
        conn.execute(
            "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_href, section_title,
                  char_start, char_end, text, snippet, token_estimate, created_at, fts_rowid)
             VALUES (?1, ?2, ?3, ?4, NULL, NULL, NULL, NULL, ?5, ?5, 20, 0, ?6)",
            params![
                id,
                quote.book_id,
                index as i64,
                quote.section_index,
                quote.text,
                fts_rowid
            ],
        )
        .unwrap();
    }
}

fn serialize_messages(raw: &[ChatMessage]) -> Vec<Value> {
    // The router's split for prompt caching (`system_cache_variable`) is
    // joined back into the one system message every provider receives.
    let mut messages: Vec<Value> = Vec::new();
    for message in raw {
        if message.role == "system_cache_variable" {
            if let Some(system) = messages.first_mut() {
                let joined = format!(
                    "{}{}",
                    system["content"].as_str().unwrap_or(""),
                    message.content
                );
                system["content"] = Value::String(joined);
                continue;
            }
        }
        messages.push(json!({ "role": message.role, "content": message.content }));
    }
    messages
}

async fn assemble(request: &EvalRequest) -> Value {
    let dir = tempfile::TempDir::new().unwrap();
    let db = stage_library(dir.path(), request);
    match request.entry.as_str() {
        "translation" => {
            let translation = request
                .translation
                .as_ref()
                .unwrap_or_else(|| panic!("{}: missing translation payload", request.id));
            let messages = assemble_translation(
                &db,
                TranslationEnvelope {
                    text: translation.text.clone(),
                    context: translation.context.clone(),
                    book_id: request.book.id.clone(),
                    book_title: translation.book_title.clone(),
                    book_author: translation.book_author.clone(),
                    chapter: translation.chapter.clone(),
                    weave_replacements: None,
                },
                &translation.target_language,
            );
            json!({
                "route": "ai_translate_passage",
                "spoilerGuardActive": false,
                "messages": serialize_messages(&messages),
            })
        }
        "xray" => {
            let xray = request
                .xray
                .as_ref()
                .unwrap_or_else(|| panic!("{}: missing xray payload", request.id));
            let card = person_card::gather(
                &db,
                &person_card::CardAsk {
                    book_id: request.book.id.clone(),
                    entity: xray.entity.clone(),
                    visible_context: xray.visible_context.clone(),
                    current_location: xray.current_location.clone(),
                    whole_book: xray.whole_book,
                },
            )
            .unwrap_or_else(|error| panic!("{}: {error}", request.id));
            json!({
                "route": "ai_person_intro",
                "spoilerGuardActive": card.cutoff_active,
                "messages": serialize_messages(&person_intro::request_for(&card)),
            })
        }
        "chat" => {
            let chat = request
                .chat
                .as_ref()
                .unwrap_or_else(|| panic!("{}: missing chat payload", request.id));
            let previous_source_hash = if request.previous_snapshot_matches {
                ready_index_source_hash(&db, &request.book.id).unwrap_or(None)
            } else {
                None
            };
            let assembly = assemble_chat(
                &db,
                &OfflineEnv,
                ChatEnvelope {
                    messages: chat
                        .messages
                        .iter()
                        .map(|message| ChatMessage {
                            role: message.role.clone(),
                            content: message.content.clone(),
                        })
                        .collect(),
                    book_id: Some(request.book.id.clone()),
                    book_title: chat.book_title.clone(),
                    book_author: chat.book_author.clone(),
                    current_chapter: chat.current_chapter.clone(),
                    current_section_index: chat.current_section_index,
                    previous_route: chat.previous_route.clone(),
                    previous_section_index: chat.previous_section_index,
                    previous_section_end_index: chat.previous_section_end_index,
                    previous_source_hash,
                    spoiler_override: chat.spoiler_override,
                    viewport_text: chat.viewport_text.clone(),
                    focus_word: chat.focus_word.clone(),
                    ..ChatEnvelope::default()
                },
            )
            .await
            .unwrap_or_else(|error| panic!("{}: {error}", request.id));
            json!({
                "route": assembly.result.route,
                "spoilerGuardActive": assembly.result.spoiler_guard.active,
                "effectiveSectionIndex": assembly.result.section_index,
                "messages": serialize_messages(&assembly.api_messages),
            })
        }
        other => panic!("{}: unsupported eval entry {other:?}", request.id),
    }
}

/// The reader's settings a learning card or explain scenario runs under.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct EvalLearner {
    language: Option<String>,
    cefr: Option<String>,
    explanation_mode: Option<String>,
    explanation_style: Option<String>,
    translation_language: Option<String>,
    /// The reader profile's own text, when the scenario gives one.
    profile: Option<String>,
}

/// The reader's own record for the looked-up word (`lookup.rs`).
#[derive(Deserialize)]
struct EvalLookupMemory {
    looked_up_times: i64,
    days_since_last_lookup: i64,
    previous_definition: Option<String>,
    mastery: Option<String>,
    reviews: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalLearningCardRequest {
    id: String,
    #[serde(default)]
    learner: EvalLearner,
    lookup_memory: Option<EvalLookupMemory>,
    text: String,
    context: Option<String>,
    #[serde(default)]
    occurrence: Option<String>,
    kind: String,
    book_title: Option<String>,
    book_author: Option<String>,
    chapter: Option<String>,
    /// The reader's card configuration; empty means the defaults.
    #[serde(default)]
    card_config: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalExplainRequest {
    id: String,
    #[serde(default)]
    learner: EvalLearner,
    passage: String,
    surrounding: Option<String>,
    book_title: Option<String>,
    book_author: Option<String>,
    chapter: Option<String>,
}

/// A fixed "now", so a record's `days_since_last_lookup` comes out as given.
const EVAL_NOW_MS: i64 = 1_800_000_000_000;
const DAY_MS: i64 = 86_400_000;

/// A library holding nothing but the reader: settings, profile and the word's
/// record. Learning cards and explanations read no book text from it.
fn stage_learner(
    dir: &Path,
    learner: &EvalLearner,
    memory: Option<(&str, &EvalLookupMemory)>,
) -> Db {
    let db = Db::init(dir).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        let settings = [
            ("language", &learner.language),
            ("cefr_level", &learner.cefr),
            ("explanation_mode", &learner.explanation_mode),
            ("explanation_style", &learner.explanation_style),
            ("translation_language", &learner.translation_language),
            ("profile.user_text", &learner.profile),
        ];
        for (key, value) in settings {
            if let Some(value) = value {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params![key, value],
                )
                .unwrap();
            }
        }
        if let Some((word, memory)) = memory {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress,
                                    created_at, updated_at)
                 VALUES ('eval-earlier-book', 'Earlier Book', '', '/nonexistent', 'epub',
                         'reading', 0, 0, 0)",
                [],
            )
            .unwrap();
            let last = EVAL_NOW_MS - memory.days_since_last_lookup * DAY_MS;
            conn.execute(
                "INSERT INTO lookup_records
                 (id, book_id, lookup_text, normalized_text, cfi, definition,
                  created_at, last_looked_up_at, lookup_count)
                 VALUES ('eval-lookup', 'eval-earlier-book', ?1, ?2, 'epubcfi(/6/2!/4/2/1:0)',
                         ?3, ?4, ?4, ?5)",
                params![
                    word,
                    crate::sync::events::normalize_learning_term(word),
                    memory.previous_definition.as_deref().unwrap_or_default(),
                    last,
                    memory.looked_up_times,
                ],
            )
            .unwrap();
            if let Some(mastery) = &memory.mastery {
                conn.execute(
                    "INSERT INTO vocab_words
                     (id, book_id, word, definition, mastery, review_count, created_at, updated_at)
                     VALUES ('eval-vocab', 'eval-earlier-book', ?1, '', ?2, ?3, 0, 0)",
                    params![word, mastery, memory.reviews.unwrap_or(0)],
                )
                .unwrap();
            }
        }
    }
    db
}

fn messages_json(messages: &[ChatMessage]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| json!({ "role": message.role, "content": message.content }))
        .collect()
}

fn assemble_learning_card_request(request: &EvalLearningCardRequest) -> Value {
    let dir = tempfile::TempDir::new().unwrap();
    let db = stage_learner(
        dir.path(),
        &request.learner,
        request
            .lookup_memory
            .as_ref()
            .map(|memory| (request.text.as_str(), memory)),
    );
    let (messages, _) = assemble_learning_card(
        &db,
        &LearningCardInput {
            text: &request.text,
            context: request.context.as_deref(),
            occurrence: request.occurrence.as_deref(),
            kind: &request.kind,
            book_title: request.book_title.as_deref(),
            book_author: request.book_author.as_deref(),
            chapter: request.chapter.as_deref(),
            card_config: &request.card_config,
            weave_replacements: None,
        },
        EVAL_NOW_MS,
    )
    .unwrap_or_else(|error| panic!("{}: {error}", request.id));
    json!({
        "route": format!("learning_card:{}", request.kind),
        "spoilerGuardActive": false,
        "effectiveSectionIndex": null,
        "messages": messages_json(&messages),
    })
}

/// Runs the entry's own `ensure_chunks` on the section's first chunk, with
/// a model call that fails (so nothing is cached), and returns the messages
/// it would have sent. The settings, the vocabulary hint and the level are
/// read from the library the way the app reads them.
fn assemble_reading_aid(request: &ReadingAidRequest) -> Value {
    let dir = tempfile::TempDir::new().unwrap();
    let db = import_book(dir.path(), &request.book, 0, None);
    {
        let conn = db.conn.lock().unwrap();
        let settings = [
            ("language", Some(request.language.as_str())),
            ("cefr_level", request.cefr.as_deref()),
            ("explanation_mode", request.explanation_mode.as_deref()),
        ];
        for (key, value) in settings {
            if let Some(value) = value {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    params![key, value],
                )
                .unwrap();
            }
        }
        let newest = request.vocab_hint.len() as i64;
        for (index, word) in request.vocab_hint.iter().enumerate() {
            conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, mastery, created_at, updated_at)
                 VALUES (?1, NULL, ?1, '', 'new', ?2, ?2)",
                params![word, newest - index as i64],
            )
            .unwrap();
        }
    }
    let BookSource::Ready(source) = resolve_readable_source(&db, &request.book.id).unwrap() else {
        panic!("{}: {} is not readable", request.id, request.book.id);
    };
    let sections = extract_source_text(&db, &request.book.id, &source).unwrap();
    let section = sections
        .iter()
        .find(|section| section.section_index == request.section_index)
        .unwrap_or_else(|| panic!("{}: no section {}", request.id, request.section_index));
    let sent: RefCell<Option<Vec<ChatMessage>>> = RefCell::new(None);
    let capture = |messages: Vec<ChatMessage>| {
        sent.borrow_mut().get_or_insert(messages);
        std::future::ready(Err::<String, _>(AppError::Other("eval: no model".into())))
    };
    let (book_id, section_index) = (request.book.id.as_str(), request.section_index);
    match request.entry.as_str() {
        "pregloss" => {
            let chunks = chunk_section(&section.blocks, pregloss::CHUNK_TOKEN_BUDGET);
            block_on(pregloss::ensure_chunks(
                &db,
                book_id,
                section_index,
                &chunks[..1],
                capture,
            ))
            .map(drop)
        }
        "sentence_gloss" => {
            let chunks = chunk_section(&section.blocks, pregloss::CHUNK_TOKEN_BUDGET);
            block_on(sentence_gloss::ensure_chunks(
                &db,
                book_id,
                section_index,
                &chunks[..1],
                capture,
            ))
        }
        "weave" => {
            let chunks = chunk_section(&section.blocks, weave::CHUNK_TOKEN_BUDGET);
            let hint = weave::vocab_hint(&db.reader()).unwrap();
            let level = weave::reader_level(&db);
            block_on(weave::ensure_chunks(
                &db,
                book_id,
                section_index,
                &chunks[..1],
                &hint,
                level,
                capture,
            ))
            .map(drop)
        }
        other => panic!("{}: unknown entry {other}", request.id),
    }
    .unwrap_or_else(|error| panic!("{}: {error}", request.id));
    let messages = sent
        .into_inner()
        .unwrap_or_else(|| panic!("{}: nothing was sent", request.id));
    json!({
        "route": format!("{}_section", request.entry),
        "spoilerGuardActive": false,
        "messages": messages_json(&messages),
    })
}

fn assemble_explain_request(request: &EvalExplainRequest) -> Value {
    let dir = tempfile::TempDir::new().unwrap();
    let db = stage_learner(dir.path(), &request.learner, None);
    let messages = assemble_explain(
        &db,
        &ExplainInput {
            passage: &request.passage,
            surrounding: request.surrounding.as_deref(),
            book_title: request.book_title.as_deref(),
            book_author: request.book_author.as_deref(),
            chapter: request.chapter.as_deref(),
            weave_replacements: None,
        },
    );
    json!({
        "route": "explain",
        "spoilerGuardActive": false,
        "effectiveSectionIndex": null,
        "messages": messages_json(&messages),
    })
}

/// One request through the assembler its `entry` names.
fn assemble_any(request: Value) -> (String, Value) {
    let entry = request
        .get("entry")
        .and_then(Value::as_str)
        .unwrap_or("chat")
        .to_string();
    match entry.as_str() {
        "learning_card" => {
            let request: EvalLearningCardRequest = serde_json::from_value(request).unwrap();
            let prompt = assemble_learning_card_request(&request);
            (request.id, prompt)
        }
        "explain" => {
            let request: EvalExplainRequest = serde_json::from_value(request).unwrap();
            let prompt = assemble_explain_request(&request);
            (request.id, prompt)
        }
        "pregloss" | "sentence_gloss" | "weave" => {
            let request: ReadingAidRequest = serde_json::from_value(request).unwrap();
            let prompt = assemble_reading_aid(&request);
            (request.id, prompt)
        }
        _ => {
            let request: EvalRequest = serde_json::from_value(request).unwrap();
            let prompt = tauri::async_runtime::block_on(assemble(&request));
            (request.id, prompt)
        }
    }
}
#[test]
#[ignore = "driven by scripts/ai-eval/run-eval.mjs; needs LANTERN_EVAL_REQUESTS and LANTERN_EVAL_OUT"]
fn dump_eval_prompts() {
    let requests_path =
        std::env::var("LANTERN_EVAL_REQUESTS").expect("LANTERN_EVAL_REQUESTS is not set");
    let out_path = std::env::var("LANTERN_EVAL_OUT").expect("LANTERN_EVAL_OUT is not set");
    let requests: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(&requests_path).unwrap()).unwrap();
    let mut out = Map::new();
    for request in requests {
        let (id, prompt) = assemble_any(request);
        out.insert(id, prompt);
    }
    std::fs::write(&out_path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
}

#[test]
fn learning_card_eval_injects_profile_in_stable_prefix_and_omits_when_empty() {
    let base = EvalLearningCardRequest {
        id: "eval-card-profile".to_string(),
        learner: EvalLearner {
            language: Some("zh".to_string()),
            cefr: Some("B2".to_string()),
            explanation_mode: Some("adaptive_bilingual".to_string()),
            explanation_style: Some("thorough".to_string()),
            translation_language: Some("zh".to_string()),
            profile: Some("我读英文小说偏爱哥特氛围，查词时希望点出词根和语气色彩。".to_string()),
        },
        lookup_memory: Some(EvalLookupMemory {
            looked_up_times: 2,
            days_since_last_lookup: 3,
            previous_definition: Some("难以忍受的".to_string()),
            mastery: Some("learning".to_string()),
            reviews: Some(1),
        }),
        text: "insufferable".to_string(),
        context: Some(
            "I know not how it was, but, with the first glimpse of the building, a sense of insufferable gloom pervaded my spirit."
                .to_string(),
        ),
        occurrence: None,
        kind: "word".to_string(),
        book_title: Some("The House of Usher".to_string()),
        book_author: Some("Edgar Allan Poe".to_string()),
        chapter: Some("Chapter 1".to_string()),
        card_config: String::new(),
    };

    let with_profile = assemble_learning_card_request(&base);
    let system_with = with_profile["messages"][0]["content"].as_str().unwrap();
    let profile_end = system_with
        .find("[/Reader profile]")
        .expect("profile block must be injected")
        + "[/Reader profile]".len();
    let book_at = system_with
        .find("The House of Usher")
        .expect("book reference must be present");
    let memory_at = system_with
        .find("\"looked_up_times\":2")
        .expect("lookup memory must be present");
    assert!(system_with.contains("我读英文小说偏爱哥特氛围，查词时希望点出词根和语气色彩。"));
    assert!(profile_end < book_at && book_at < memory_at);

    let without_profile = assemble_learning_card_request(&EvalLearningCardRequest {
        learner: EvalLearner {
            profile: None,
            ..base.learner
        },
        ..base
    });
    let system_without = without_profile["messages"][0]["content"].as_str().unwrap();
    assert!(!system_without.contains("[Reader profile]"));
}

#[test]
fn free_chat_eval_keeps_profile_and_cefr_out_even_when_configured() {
    let request = EvalRequest {
        id: "eval-free-chat-no-profile".to_string(),
        entry: "chat".to_string(),
        book: EvalBook {
            id: "fixture-pregloss-usher".to_string(),
            title: "The House of Usher".to_string(),
            author: Some("Edgar Allan Poe".to_string()),
            format: "epub".to_string(),
            fixture_path: "tests/fixtures/e2e/pregloss-usher.txt".to_string(),
            epub_path: Some("tests/fixtures/e2e/pregloss-usher.epub".to_string()),
        },
        index_status: "ready".to_string(),
        language: "zh".to_string(),
        spoiler_guard: true,
        reading_section_index: Some(0),
        reading_cfi: None,
        progress: Some(30),
        library_quotes: Vec::new(),
        book_summaries: None,
        full_text_threshold_tokens: None,
        profile: Some("我偏好结合词根和语气色彩理解英文词。".to_string()),
        previous_snapshot_matches: false,
        chat: Some(EvalChat {
            messages: vec![EvalMessage {
                role: "user".to_string(),
                content: "这一段营造了怎样的气氛？".to_string(),
            }],
            book_title: Some("The House of Usher".to_string()),
            book_author: Some("Edgar Allan Poe".to_string()),
            current_chapter: Some("Chapter 1".to_string()),
            current_section_index: Some(0),
            previous_route: None,
            previous_section_index: None,
            previous_section_end_index: None,
            spoiler_override: None,
            viewport_text: Some(
                "During the whole of a dull, dark, and soundless day in the autumn of the year."
                    .to_string(),
            ),
            focus_word: None,
        }),
        translation: None,
        xray: None,
    };

    let assembled = tauri::async_runtime::block_on(assemble(&request));
    let system = assembled["messages"][0]["content"].as_str().unwrap();
    assert!(!system.contains("[Reader profile]"));
    assert!(!system.contains("我偏好结合词根和语气色彩理解英文词。"));
    assert!(!system.contains("Learner level:"));
    assert!(!system.contains("CEFR"));
}
