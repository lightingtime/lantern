//! The chat half of the context layer: everything `ai_chat` decides before it
//! talks to a provider — route, reading-protection cutoff, sources, history,
//! system content — as one function over the database and a small [`ChatEnv`].
//!
//! `ai_chat` supplies the real environment (intent classifier, embeddings,
//! UI events); `context::eval` supplies one with no network so the AI eval
//! reads the prompt the app would really send.

use std::future::Future;

use rusqlite::OptionalExtension;
use tauri::{AppHandle, Emitter};

use super::super::chat::*;
use super::super::intent::{self, TurnPreparation};
use super::super::prompt::truncate_utf8;
use super::super::routing::*;
use super::super::vocabulary::{vocabulary_context_metadata, VocabularyScanPlan};
use super::super::ChatMessage;
use super::language::normalize_language;
use super::retrieval::{retrieve_for_question, AdaptiveRewriteConfig, RetrievalPlan};
use crate::ai::grounding::query_rewrite::{
    AntiLeakageContext, QueryRewrite, WeightedQueryInput, WeightedQueryVector,
};
use crate::ai::grounding::{self, IndexStatus, RetrievedChunk, RETRIEVAL_BUDGET_TOKENS};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// What the reader's side sends for one chat turn: `ai_chat`'s arguments,
/// minus the ones about saving and streaming the answer.
#[derive(Debug, Default, Clone)]
pub(in crate::commands::ai) struct ChatEnvelope {
    pub messages: Vec<ChatMessage>,
    pub book_id: Option<String>,
    pub book_title: Option<String>,
    pub book_author: Option<String>,
    pub current_chapter: Option<String>,
    pub current_section_index: Option<i64>,
    pub current_scope_start_index: Option<i64>,
    pub current_scope_end_index: Option<i64>,
    pub current_scope_ambiguous: Option<bool>,
    pub previous_route: Option<String>,
    pub previous_section_index: Option<i64>,
    pub previous_section_end_index: Option<i64>,
    pub previous_source_hash: Option<String>,
    pub spoiler_override: Option<bool>,
    pub scope_override: Option<String>,
    pub current_cfi: Option<String>,
    pub viewport_text: Option<String>,
    pub viewport_assist: Option<ViewportAssist>,
    pub viewport_before: Option<String>,
    pub focus_word: Option<String>,
}

/// The parts of assembling a turn that reach outside the database.
pub(in crate::commands::ai) trait ChatEnv: Sync {
    /// Whether a low-latency cloud model is configured and routable for
    /// upfront merged intent + book-blind query rewriting (zero extra RTT).
    /// When `false` (local-only or slow/reasoning models), `prepare_turn`
    /// classifies scope only and retrieval falls back to adaptive rewriting
    /// only when Round-1 proves weak.
    fn has_fast_rewrite_model(&self) -> bool {
        true
    }
    /// Combined scope tie-break (and, when `has_fast_rewrite_model` is true,
    /// book-blind `T+K+H` query rewrite) for an in-book question keyword
    /// routing could not place. `anti_leakage` is used strictly for
    /// post-generation scrubbing and is never placed into the prompt. Any
    /// failure returns `TurnPreparation::default()`.
    fn prepare_turn(
        &self,
        instruction: &str,
        book_lang: Option<&str>,
        anti_leakage: &AntiLeakageContext<'_>,
    ) -> impl Future<Output = TurnPreparation> + Send;
    /// Standalone book-blind `T+K+H` rewrite invoked only on the adaptive
    /// fallback path when no fast cloud model is configured and Round-1
    /// retrieval was weak. Defaults to an empty rewrite for offline/eval envs.
    fn rewrite_query(
        &self,
        _instruction: &str,
        _book_lang: Option<&str>,
        _anti_leakage: &AntiLeakageContext<'_>,
    ) -> impl Future<Output = QueryRewrite> + Send {
        std::future::ready(QueryRewrite::default())
    }
    /// The query vector for hybrid retrieval, when this book has one.
    fn query_embedding(
        &self,
        book_id: &str,
        query: String,
    ) -> impl Future<Output = Option<Vec<f32>>> + Send;
    /// Batch query + HyDE vectors for multi-query RRF retrieval. Defaults to
    /// `None` so offline/test environments fall back cleanly.
    fn query_embeddings_batch(
        &self,
        _book_id: &str,
        _inputs: Vec<WeightedQueryInput>,
    ) -> impl Future<Output = Option<Vec<WeightedQueryVector>>> + Send {
        std::future::ready(None)
    }
    /// Tell the reader who an uncertain name was taken to be.
    fn alias_disclosed(&self, payload: &AliasDisclosurePayload);
    /// Tell the reader the index is "building" or "unavailable".
    fn grounding_status(&self, status: &str);
    /// The index is missing: start building it.
    fn schedule_index(&self, book_id: &str);
    /// Queue a non-blocking background context-line upgrade for an indexed
    /// book when vector retrieval is disabled (no-op in offline eval/tests).
    fn maybe_upgrade_context_lines(&self, _book_id: &str) {}
}

/// One assembled turn: the provider messages and what the reader is told.
pub(in crate::commands::ai) struct ChatAssembly {
    pub api_messages: Vec<ChatMessage>,
    pub result: AiChatResult,
    pub alias_disclosure: Option<AliasDisclosurePayload>,
    pub vocabulary_scan_plan: Option<VocabularyScanPlan>,
    pub language: String,
    pub latest_instruction: String,
    pub has_chat_history: bool,
}

pub(in crate::commands::ai) async fn assemble_chat<E: ChatEnv>(
    db: &Db,
    env: &E,
    envelope: ChatEnvelope,
) -> AppResult<ChatAssembly> {
    // What the reader was told about an uncertain name, kept for the
    // answer's metadata (the webview may not be listening any more).
    let ChatEnvelope {
        messages,
        book_id,
        book_title,
        book_author,
        current_chapter,
        current_section_index,
        current_scope_start_index,
        current_scope_end_index,
        current_scope_ambiguous,
        previous_route,
        previous_section_index,
        previous_section_end_index,
        previous_source_hash,
        spoiler_override,
        scope_override,
        current_cfi,
        viewport_text,
        viewport_assist,
        viewport_before,
        focus_word,
    } = envelope;
    let mut alias_disclosure: Option<AliasDisclosurePayload> = None;
    // The visible reading area, captured by the reader at send time. Used as
    // the implicit passage for viewport routes and as partial evidence for
    // ungrounded answers. Never persisted with the message.
    let viewport_text = viewport_text
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| truncate_utf8(value, VIEWPORT_MAX_BYTES).to_string());
    let has_viewport = viewport_text.is_some();
    let manual_scope = scope_override.as_deref().and_then(parse_scope_override);
    let current_index_status = book_id
        .as_deref()
        .map(|book_id| grounding::index::index_status(db, book_id))
        .transpose()?
        .unwrap_or(IndexStatus::Missing);
    let current_index_ready = current_index_status == IndexStatus::Ready;
    let current_source_hash = match book_id.as_deref() {
        Some(book_id) => match ready_index_source_hash(db, book_id) {
            Ok(hash) => hash,
            Err(error) => {
                log::warn!("AI scope snapshot unavailable for {book_id}: {error}");
                None
            }
        },
        None => None,
    };
    let scope_snapshot_matches = current_index_ready
        && previous_source_hash
            .as_deref()
            .zip(current_source_hash.as_deref())
            .is_some_and(|(previous, current)| previous == current);
    let latest_user_index = messages.iter().rposition(|message| message.role == "user");
    let latest_question = latest_user_index
        .and_then(|index| messages.get(index))
        .map(|message| message.content.as_str())
        .unwrap_or_default();
    let latest_instruction = routing_instruction(latest_question);
    let current_section_index = current_section_index.filter(|value| *value >= 0);
    let current_scope_start_index = current_scope_start_index
        .filter(|value| *value >= 0)
        .or(current_section_index);
    let current_scope_end_index = current_scope_end_index
        .filter(|value| *value >= 0)
        .filter(|value| current_scope_start_index.is_some_and(|start| *value >= start));
    let current_scope_ambiguous = current_scope_ambiguous.unwrap_or(false);
    let inheritance = resolve_turn_inheritance(
        previous_route.as_deref(),
        previous_section_index,
        previous_section_end_index,
        scope_snapshot_matches,
        &messages,
        latest_user_index,
        latest_question,
        &latest_instruction,
        manual_scope,
        current_scope_start_index,
        current_scope_end_index,
        current_scope_ambiguous,
    );
    let inherited_route = inheritance.inherited_route;
    let effective_section_index = inheritance.effective_section_index;
    let effective_section_end_index = inheritance.effective_section_end_index;
    let latest_has_explicit_scope = inheritance.latest_has_explicit_scope;
    let live_scope_ambiguous = inheritance.live_scope_ambiguous;
    let mut route = manual_scope
        .and_then(|scope| {
            route_for_override(
                scope,
                latest_question,
                effective_section_index,
                has_viewport,
            )
        })
        .unwrap_or_else(|| {
            classify_chat_route(
                latest_question,
                effective_section_index,
                inherited_route,
                has_viewport,
            )
        });
    // Keyword routing came up empty-handed on an in-book question:
    // - With a fast cloud model configured: one merged `Utility` call classifies
    //   scope and produces the book-blind `T+K+H` rewrite (zero extra RTT).
    // - Otherwise (local-only or slow models): classify scope only here and arm
    //   adaptive rewriting so retrieval invokes a standalone rewrite ONLY if
    //   Round-1 on the original question proves weak.
    // Explicit scope overrides, quoted selections, viewport/section routes,
    // and inherited local scopes skip `prepare_turn` (no scope tie-break
    // needed); `WholeBook` retrieval still runs standalone/adaptive query
    // rewriting below when the book exceeds the full-text threshold.
    let load_book_rewrite_meta =
        |book_id: &str| -> AppResult<(Option<String>, Option<String>, Option<String>)> {
            let conn = db.reader();
            Ok(conn
                .query_row(
                    "SELECT title, author, language FROM books WHERE id = ?1",
                    rusqlite::params![book_id],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<String>>(1)?,
                            row.get::<_, Option<String>>(2)?,
                        ))
                    },
                )
                .optional()?
                .unwrap_or((None, None, None)))
        };
    let mut turn_rewrite: Option<QueryRewrite> = None;
    let mut adaptive_rewrite: Option<AdaptiveRewriteConfig> = None;
    let mut ran_turn_prep = false;
    if route == ChatRoute::Generic
        && manual_scope.is_none()
        && !latest_has_explicit_scope
        && inherited_route.is_none()
        && book_id.is_some()
    {
        ran_turn_prep = true;
        let (db_book_title, db_book_author, book_language) = match book_id.as_deref() {
            Some(book_id) => load_book_rewrite_meta(book_id)?,
            None => (None, None, None),
        };
        let resolved_title = book_title.as_deref().or(db_book_title.as_deref());
        let resolved_author = book_author.as_deref().or(db_book_author.as_deref());
        let anti_leakage = AntiLeakageContext {
            book_title: resolved_title,
            book_author: resolved_author,
            forbidden_terms: &[],
        };
        let has_fast_rewrite = env.has_fast_rewrite_model();
        let prep = env
            .prepare_turn(&latest_instruction, book_language.as_deref(), &anti_leakage)
            .await;
        route = match prep.scope {
            Some(intent::IntentScope::Passage)
                if has_viewport && !has_quoted_reply(latest_question) =>
            {
                ChatRoute::ViewportContext
            }
            Some(intent::IntentScope::Section) => {
                if effective_section_index.is_some() {
                    ChatRoute::CurrentSection
                } else {
                    ChatRoute::Generic
                }
            }
            Some(intent::IntentScope::Book) => ChatRoute::WholeBook,
            _ => ChatRoute::Generic,
        };
        if matches!(route, ChatRoute::Generic | ChatRoute::WholeBook) {
            if !prep.rewrite.is_empty() {
                turn_rewrite = Some(prep.rewrite);
            } else if !has_fast_rewrite {
                adaptive_rewrite = Some(AdaptiveRewriteConfig {
                    book_lang: book_language,
                    book_title: resolved_title.map(str::to_string),
                    book_author: resolved_author.map(str::to_string),
                });
            }
        }
    }
    let whole_book_intent = has_whole_book_intent(&latest_instruction)
        || matches!(
            route,
            ChatRoute::WholeBook
                | ChatRoute::WholeBookUnavailable
                | ChatRoute::WholeBookVocabulary
                | ChatRoute::WholeBookVocabularyUnavailable
        );
    let requested_section_route = matches!(
        route,
        ChatRoute::CurrentSection | ChatRoute::CurrentSectionVocabulary
    );
    let (language, grounding_enabled, full_text_threshold, vector_retrieval_enabled) = {
        let conn = db.reader();
        let get = |key: &str| -> Option<String> {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                rusqlite::params![key],
                |row| row.get(0),
            )
            .ok()
        };
        (
            normalize_language(&get("language").unwrap_or_default()).to_string(),
            get("ai_grounding_enabled")
                .map(|value| value != "false")
                .unwrap_or(true),
            get("ai_full_text_threshold")
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(30_000),
            get("ai_vector_retrieval")
                .map(|value| value == "true")
                .unwrap_or(false),
        )
    };

    // A section route is only valid when the application can provide indexed
    // source text. Keep the effective route explicit if grounding or the book
    // identity is unavailable; this prevents a generic answer from being
    // presented as a chapter-grounded one.
    if requested_section_route && (!grounding_enabled || book_id.is_none()) {
        route = ChatRoute::CurrentSectionUnavailable;
    }
    if live_scope_ambiguous
        && matches!(
            route,
            ChatRoute::CurrentSection | ChatRoute::CurrentSectionVocabulary
        )
    {
        route = ChatRoute::CurrentSectionUnavailable;
    }
    if route == ChatRoute::WholeBook && (!grounding_enabled || book_id.is_none()) {
        route = ChatRoute::WholeBookUnavailable;
    }
    if route == ChatRoute::WholeBookVocabulary && (!grounding_enabled || book_id.is_none()) {
        // An exhaustive vocabulary task has no safe fallback. Do not let the
        // provider manufacture a list from the book title, summaries, or chat
        // history when the original-text index is unavailable.
        route = ChatRoute::WholeBookVocabularyUnavailable;
    }

    let (spoiler_guard_active, spoiler_cutoff, reading_progress, evidence_prefix) =
        if let Some(book_id) = book_id.as_deref() {
            let original = viewport_text.as_deref().map(|display| {
                viewport_assist
                    .as_ref()
                    .map_or(display, |assist| assist.original.as_str())
            });
            let (resolution, prefix) = grounding::spoiler::discussion_evidence(
                db,
                book_id,
                current_cfi.as_deref(),
                current_section_index,
                original,
                viewport_before.as_deref(),
                spoiler_override.unwrap_or(false),
            )?;
            (
                resolution.active,
                resolution.cutoff,
                resolution.progress,
                prefix,
            )
        } else {
            (false, None, 0, None)
        };

    let quote_cutoff = evidence_prefix
        .as_ref()
        .map(|prefix| prefix.quote_boundary())
        .or(spoiler_cutoff);
    let mut excerpts = Vec::new();
    let mut overview = None;
    let mut full_text = false;
    let mut scoped_text = false;
    let mut section_context = None;
    let mut vocabulary_scan_plan = None;
    let mut index_unavailable_for_turn = false;
    if grounding_enabled {
        if let Some(book_id) = book_id.as_deref() {
            // A ready row with a different source snapshot is not usable. Let
            // the normal missing/building path schedule a rebuild instead of
            // sending stale chunks to the provider.
            let index_status = if current_index_ready && current_source_hash.is_none() {
                IndexStatus::Missing
            } else {
                current_index_status
            };
            match index_status {
                IndexStatus::Ready => {
                    if requested_section_route && route != ChatRoute::CurrentSectionUnavailable {
                        if let Some(section_index) = effective_section_index {
                            let db = db.clone();
                            let book_id = book_id.to_string();
                            let retrieval_book_id = book_id.clone();
                            let retrieval_budget = if route == ChatRoute::CurrentSectionVocabulary {
                                usize::MAX
                            } else {
                                SECTION_CONTEXT_BUDGET_TOKENS
                            };
                            let retrieval = tauri::async_runtime::spawn_blocking(move || {
                                let conn = db.reader();
                                grounding::retrieve::retrieve_section_evidence(
                                    &conn,
                                    &retrieval_book_id,
                                    section_index,
                                    effective_section_end_index,
                                    retrieval_budget,
                                    spoiler_cutoff,
                                    evidence_prefix.as_ref(),
                                )
                            })
                            .await
                            .map_err(|error| AppError::Other(error.to_string()))??;
                            section_context =
                                Some(SectionContextMetadata::from_retrieval(&retrieval));
                            if retrieval.total_chunks == 0 || retrieval.visible_chunks == 0 {
                                route = ChatRoute::CurrentSectionUnavailable;
                            } else if route == ChatRoute::CurrentSectionVocabulary {
                                let all_batches = grounding::vocabulary::batches(
                                    &retrieval.chunks,
                                    grounding::vocabulary::BATCH_TOKEN_BUDGET,
                                );
                                let total_batches = all_batches.len();
                                let partial = total_batches
                                    > grounding::vocabulary::MAX_MAP_BATCHES
                                    || retrieval.spoiler_limited;
                                let batches = all_batches
                                    .into_iter()
                                    .take(grounding::vocabulary::MAX_MAP_BATCHES)
                                    .collect::<Vec<_>>();
                                let source_chunks = batches
                                    .iter()
                                    .flat_map(|batch| batch.chunks.iter().cloned())
                                    .collect::<Vec<_>>();
                                let selected_tokens =
                                    source_chunks.iter().fold(0usize, |sum, chunk| {
                                        sum.saturating_add(chunk.token_estimate)
                                    });
                                section_context = Some(vocabulary_context_metadata(
                                    &retrieval,
                                    source_chunks.len(),
                                    selected_tokens,
                                ));
                                vocabulary_scan_plan = Some(VocabularyScanPlan {
                                    book_id: book_id.to_string(),
                                    source_hash: current_source_hash.clone(),
                                    batches,
                                    source_chunks,
                                    total_batches,
                                    partial,
                                });
                            } else {
                                excerpts = retrieval.chunks;
                                scoped_text = true;
                            }
                        }
                    } else if route == ChatRoute::WholeBookVocabulary {
                        let total_tokens = {
                            let conn = db.reader();
                            grounding::retrieve::total_book_tokens(&conn, book_id)?
                        };
                        if spoiler_cutoff.is_some()
                            || !should_inject_full_text(total_tokens, full_text_threshold)
                        {
                            route = ChatRoute::WholeBookVocabularyUnavailable;
                        } else {
                            let db = db.clone();
                            let book_id = book_id.to_string();
                            let (next_excerpts, next_full_text) =
                                tauri::async_runtime::spawn_blocking(move || {
                                    let conn = db.reader();
                                    Ok::<(Vec<RetrievedChunk>, bool), AppError>((
                                        grounding::retrieve::retrieve_all(&conn, &book_id, None)?,
                                        true,
                                    ))
                                })
                                .await
                                .map_err(|error| AppError::Other(error.to_string()))??;
                            excerpts = next_excerpts;
                            full_text = next_full_text;
                        }
                    } else if !matches!(
                        route,
                        ChatRoute::SelectedContext
                            | ChatRoute::SelectedContextVocabulary
                            | ChatRoute::ViewportContext
                            | ChatRoute::ViewportContextVocabulary
                            | ChatRoute::CurrentSectionUnavailable
                    ) {
                        if let Some(question) =
                            messages.iter().rev().find(|message| message.role == "user")
                        {
                            let query =
                                truncate_utf8(&routing_instruction(&question.content), 2_000)
                                    .to_string();
                            let use_full_text = {
                                let conn = db.reader();
                                should_inject_full_text(
                                    grounding::retrieve::total_book_tokens(&conn, book_id)?,
                                    full_text_threshold,
                                )
                            };
                            // Explicit whole-book turns (`scope_override="book"`
                            // or keyword-matched `WholeBook`) skip scope
                            // classification (`prepare_turn`), but when the book
                            // needs chunk retrieval (`!use_full_text`) they still
                            // need book-blind query rewriting so cross-lingual
                            // BM25-only devices (e.g. iPhone) retrieve matches.
                            if route == ChatRoute::WholeBook
                                && !ran_turn_prep
                                && !use_full_text
                                && turn_rewrite.is_none()
                                && adaptive_rewrite.is_none()
                            {
                                let (db_book_title, db_book_author, book_language) =
                                    load_book_rewrite_meta(book_id)?;
                                let resolved_title =
                                    book_title.as_deref().or(db_book_title.as_deref());
                                let resolved_author =
                                    book_author.as_deref().or(db_book_author.as_deref());
                                if env.has_fast_rewrite_model() {
                                    let anti_leakage = AntiLeakageContext {
                                        book_title: resolved_title,
                                        book_author: resolved_author,
                                        forbidden_terms: &[],
                                    };
                                    let rewrite = env
                                        .rewrite_query(
                                            &query,
                                            book_language.as_deref(),
                                            &anti_leakage,
                                        )
                                        .await;
                                    if !rewrite.is_empty() {
                                        turn_rewrite = Some(rewrite);
                                    }
                                } else {
                                    adaptive_rewrite = Some(AdaptiveRewriteConfig {
                                        book_lang: book_language,
                                        book_title: resolved_title.map(str::to_string),
                                        book_author: resolved_author.map(str::to_string),
                                    });
                                }
                            }
                            let mut disclose =
                                |resolution: &grounding::aliases::AliasResolution| {
                                    if let Some(payload) = alias_disclosure_payload(resolution) {
                                        env.alias_disclosed(&payload);
                                        alias_disclosure = Some(payload);
                                    }
                                };
                            let (next_excerpts, _) = retrieve_for_question(
                                db,
                                env,
                                book_id,
                                &query,
                                RetrievalPlan {
                                    budget: RETRIEVAL_BUDGET_TOKENS,
                                    cutoff: spoiler_cutoff,
                                    vector_enabled: vector_retrieval_enabled,
                                    full_text: use_full_text,
                                    rewrite: turn_rewrite,
                                    adaptive_rewrite,
                                    quoted_reply: quoted_reply_search_text(&question.content),
                                },
                                &mut disclose,
                            )
                            .await?;
                            excerpts = next_excerpts;
                            if let Some(prefix) = evidence_prefix {
                                excerpts.retain_mut(|chunk| prefix.clip(chunk));
                            }
                            full_text = use_full_text;
                        }
                    }
                    if !full_text
                        && !scoped_text
                        && !matches!(
                            route,
                            ChatRoute::SelectedContext
                                | ChatRoute::SelectedContextVocabulary
                                | ChatRoute::ViewportContext
                                | ChatRoute::ViewportContextVocabulary
                                | ChatRoute::CurrentSectionVocabulary
                                | ChatRoute::WholeBookVocabulary
                                | ChatRoute::WholeBookVocabularyUnavailable
                                | ChatRoute::CurrentSectionUnavailable
                        )
                    {
                        overview = match spoiler_cutoff {
                            Some(cutoff) => {
                                grounding::summarize::load_section_overview_before_current(
                                    db, book_id, cutoff,
                                )
                                .unwrap_or(None)
                            }
                            None => grounding::summarize::load_book_overview(db, book_id)
                                .unwrap_or(None),
                        };
                    }
                    if route == ChatRoute::WholeBook && excerpts.is_empty() && overview.is_none() {
                        route = ChatRoute::WholeBookUnavailable;
                    }
                }
                IndexStatus::Unsupported | IndexStatus::Failed => {
                    if requested_section_route {
                        route = ChatRoute::CurrentSectionUnavailable;
                    }
                    if route == ChatRoute::WholeBook {
                        route = ChatRoute::WholeBookUnavailable;
                    }
                    if route == ChatRoute::WholeBookVocabulary {
                        route = ChatRoute::WholeBookVocabularyUnavailable;
                    }
                    index_unavailable_for_turn = !matches!(
                        route,
                        ChatRoute::SelectedContext
                            | ChatRoute::SelectedContextVocabulary
                            | ChatRoute::ViewportContext
                            | ChatRoute::ViewportContextVocabulary
                    );
                    env.grounding_status("unavailable");
                }
                IndexStatus::Missing | IndexStatus::Building => {
                    if requested_section_route {
                        route = ChatRoute::CurrentSectionUnavailable;
                    }
                    if route == ChatRoute::WholeBook {
                        route = ChatRoute::WholeBookUnavailable;
                    }
                    if route == ChatRoute::WholeBookVocabulary {
                        route = ChatRoute::WholeBookVocabularyUnavailable;
                    }
                    index_unavailable_for_turn = !matches!(
                        route,
                        ChatRoute::SelectedContext
                            | ChatRoute::SelectedContextVocabulary
                            | ChatRoute::ViewportContext
                            | ChatRoute::ViewportContextVocabulary
                    );
                    env.schedule_index(book_id);
                    env.grounding_status("building");
                }
            }
        }
    }
    // A passage-scoped route with nothing attached to this turn keeps the last
    // one in effect; that is what a follow-up means. Decided here, after every
    // route reassignment above has settled.
    let selection = if is_selected_context(latest_question) {
        SelectionState::Attached
    } else if inheritance.allow_carried_selection
        && matches!(
            route,
            ChatRoute::SelectedContext | ChatRoute::SelectedContextVocabulary
        )
        && has_earlier_selection(&messages, latest_user_index)
    {
        SelectionState::Carried
    } else {
        SelectionState::Missing
    };
    let quoted_reply = has_quoted_reply(latest_question);

    // Two independent budgets rather than one pool the conversation has to
    // compete for. History is never traded away for excerpt depth — losing a
    // turn reads as the assistant forgetting, losing a trailing excerpt only
    // costs detail — and the source budget is whatever the reader's own
    // full-text threshold already permits.
    let (mut history, history_omitted) = labeled_chat_history(
        messages,
        CHAT_MAX_TOTAL_BYTES,
        selection == SelectionState::Carried,
    );
    if matches!(
        route,
        ChatRoute::SelectedContext | ChatRoute::SelectedContextVocabulary
    ) && selection == SelectionState::Attached
    {
        enrich_bare_selection_from_viewport(&mut history, viewport_text.as_deref());
    }
    let excerpts_omitted =
        trim_excerpts_to_budget(&mut excerpts, chat_source_budget_bytes(full_text_threshold));
    if excerpts_omitted > 0 {
        if let Some(context) = section_context.as_mut() {
            context.selected_chunks = context.selected_chunks.saturating_sub(excerpts_omitted);
            context.truncated = true;
            context.coverage = if context.spoiler_limited {
                "partial_budget_and_reading_protection".to_string()
            } else {
                "partial_budget".to_string()
            };
        }
    }

    // Appendix A's first downstream stop for the reader profile: a follow-up on
    // an attached passage — the turn that starts from a card. A plain question
    // with nothing attached is left alone, so the profile never quietly becomes
    // a preamble on every answer in the app.
    let profile_block = if matches!(
        selection,
        SelectionState::Attached | SelectionState::Carried
    ) {
        crate::commands::profile::injection_block(db, &language).unwrap_or(None)
    } else {
        None
    };

    let (mut system_content, mut sources) = build_chat_system_content(
        book_title.as_deref(),
        book_author.as_deref(),
        current_chapter.as_deref(),
        &language,
        overview.as_ref(),
        &excerpts,
        (full_text && spoiler_cutoff.is_none()) || scoped_text,
        spoiler_guard_active,
        profile_block.as_deref(),
    );
    if vocabulary_scan_plan.is_some() {
        sources.clear();
    }

    // Real sentences for a word-sense follow-up. Retrieval reads the reader's
    // whole library, so a failure here must not take the answer down with it —
    // the worst case is an answer with no examples, which is also the normal
    // case for a word that appears nowhere else.
    let (quote_block, quotes) = match focus_word
        .as_deref()
        .map(str::trim)
        .filter(|word| !word.is_empty())
    {
        Some(word) => {
            let candidates = grounding::quotes::find_chat_quotes(
                db,
                word,
                book_id.as_deref().unwrap_or_default(),
                current_cfi.as_deref(),
                quote_cutoff,
            )
            .unwrap_or_default();
            build_quote_block(&candidates)
        }
        None => (String::new(), Vec::new()),
    };
    // Always the variable half: the block is keyed to one word and changes on
    // every follow-up, so putting it in the cacheable prefix would invalidate
    // that prefix each turn — the exact cost caching exists to avoid.
    system_content.variable.push_str(&quote_block);

    append_chat_route_instructions_full(
        &mut system_content,
        route,
        section_context.as_ref(),
        viewport_text.as_deref(),
        live_scope_ambiguous,
        quoted_reply,
        selection,
        history.len() > 1,
        spoiler_guard_active,
        route == ChatRoute::Generic && index_unavailable_for_turn,
    );
    if let Some(assist) = viewport_assist.filter(|a| has_viewport && !a.replacements.is_empty()) {
        let mut mapping = String::from("\n\nLantern temporarily displays these English learning replacements on screen. Do not infer the source edition or translator's intent from them.");
        for item in assist.replacements {
            let pair = format!(
                "\nReplacement ({}): {}\nOriginal Chinese: {}",
                item.kind, item.english, item.original
            );
            if mapping.len() + pair.len() > VIEWPORT_MAX_BYTES {
                break;
            }
            mapping.push_str(&pair);
        }
        system_content.variable.push_str(&mapping);
    }
    // Asked about the whole book while its overview is being written: the
    // answer goes without it, says why, and is marked so it can be re-asked.
    let overview_pending = match book_id.as_deref() {
        Some(book_id) if whole_book_intent && overview.is_none() && !full_text => {
            grounding::summarize::overview_in_progress(book_id)
        }
        _ => None,
    };
    if let Some((done, total)) = overview_pending {
        insert_overview_pending(&mut system_content, done, total);
    }

    // Capture before `history` is moved into `api_messages`.
    let has_chat_history = history.len() > 1;
    let mut api_messages = Vec::new();
    api_messages.push(ChatMessage {
        role: "system".to_string(),
        content: system_content.stable,
    });
    if !system_content.variable.is_empty() {
        api_messages.push(ChatMessage {
            role: "system_cache_variable".to_string(),
            content: system_content.variable,
        });
    }
    api_messages.extend(history);

    let result = AiChatResult {
        sources,
        quotes,
        spoiler_guard: SpoilerGuardMetadata {
            active: spoiler_guard_active,
            whole_book_intent,
            progress: reading_progress,
        },
        route: route_name(route).to_string(),
        section_index: effective_section_index,
        section_end_index: effective_section_end_index,
        section_context,
        source_hash: current_source_hash,
        context_budget: ContextBudgetMetadata {
            history_omitted,
            excerpts_omitted,
        },
        overview_pending: overview_pending.is_some(),
        index_pending: index_unavailable_for_turn,
    };

    Ok(ChatAssembly {
        api_messages,
        result,
        alias_disclosure,
        vocabulary_scan_plan,
        language,
        latest_instruction,
        has_chat_history,
    })
}

/// The app's environment: the real classifier, embeddings and UI events.
pub(in crate::commands::ai) struct TauriChatEnv<'a> {
    pub app: &'a AppHandle,
    pub db: &'a Db,
    pub secrets: &'a Secrets,
    pub request_id: &'a str,
}

/// Compute the current turn's query vector (without downgrading or blocking
/// when an upgraded book already has compatible parent vectors) and kick off
/// a deduplicated background retrieval upgrade when context lines or parent /
/// C4 subchunk vectors are missing or stale (P3).
async fn resolve_query_embedding_and_upgrade<R: tauri::Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    query: String,
) -> Option<Vec<f32>> {
    let needs_context = super::super::book_index::needs_context_line_backfill(db, book_id)
        .unwrap_or_else(|error| {
            log::warn!("grounding context state check failed: {error}");
            false
        });
    match grounding::vector::source(db, secrets) {
        Ok(Some(source)) => {
            let complete = match grounding::vector::has_complete_embeddings(db, book_id, &source) {
                Ok(complete) => complete,
                Err(error) => {
                    log::warn!("grounding vector state check failed: {error}");
                    return None;
                }
            };
            let usable = if complete {
                true
            } else {
                match grounding::vector::has_usable_parent_embeddings(db, book_id, &source) {
                    Ok(usable) => usable,
                    Err(error) => {
                        log::warn!("grounding parent vector check failed: {error}");
                        false
                    }
                }
            };
            // Compute the foreground query vector BEFORE spawning background
            // embedding batches so a single-GPU local embedding server does
            // not stall this question behind the backfill we are about to start.
            let query_vector = if usable {
                match grounding::vector::query_embedding(&source, query).await {
                    Ok(embedding) => Some(embedding),
                    Err(error) => {
                        log::warn!("grounding vector query embedding failed: {error}");
                        None
                    }
                }
            } else {
                None
            };
            if !complete || needs_context {
                super::super::book_index::spawn_retrieval_upgrade(
                    app.clone(),
                    db.clone(),
                    secrets.clone(),
                    book_id.to_string(),
                    Some(source),
                );
            }
            query_vector
        }
        Ok(None) => {
            if needs_context {
                super::super::book_index::spawn_retrieval_upgrade(
                    app.clone(),
                    db.clone(),
                    secrets.clone(),
                    book_id.to_string(),
                    None,
                );
            }
            None
        }
        Err(error) => {
            log::warn!("grounding vector source unavailable: {error}");
            None
        }
    }
}

/// Compute a batch of foreground query/HyDE vectors in one HTTP request
/// (without downgrading or blocking when an upgraded book already has
/// compatible parent vectors) and trigger the same deduplicated background
/// retrieval upgrade as single-query embedding.
async fn resolve_query_embeddings_batch_and_upgrade<R: tauri::Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    book_id: &str,
    inputs: Vec<WeightedQueryInput>,
) -> Option<Vec<WeightedQueryVector>> {
    if inputs.is_empty() {
        return None;
    }
    let needs_context = super::super::book_index::needs_context_line_backfill(db, book_id)
        .unwrap_or_else(|error| {
            log::warn!("grounding context state check failed: {error}");
            false
        });
    match grounding::vector::source(db, secrets) {
        Ok(Some(source)) => {
            let complete = match grounding::vector::has_complete_embeddings(db, book_id, &source) {
                Ok(complete) => complete,
                Err(error) => {
                    log::warn!("grounding vector state check failed: {error}");
                    return None;
                }
            };
            let usable = if complete {
                true
            } else {
                match grounding::vector::has_usable_parent_embeddings(db, book_id, &source) {
                    Ok(usable) => usable,
                    Err(error) => {
                        log::warn!("grounding parent vector check failed: {error}");
                        false
                    }
                }
            };
            let vectors = if usable {
                match grounding::query_rewrite::query_embeddings_batch(&source, &inputs).await {
                    Ok(vectors) => Some(vectors),
                    Err(error) => {
                        log::warn!("grounding multi-query embedding failed: {error}");
                        None
                    }
                }
            } else {
                None
            };
            if !complete || needs_context {
                super::super::book_index::spawn_retrieval_upgrade(
                    app.clone(),
                    db.clone(),
                    secrets.clone(),
                    book_id.to_string(),
                    Some(source),
                );
            }
            vectors
        }
        Ok(None) => {
            if needs_context {
                super::super::book_index::spawn_retrieval_upgrade(
                    app.clone(),
                    db.clone(),
                    secrets.clone(),
                    book_id.to_string(),
                    None,
                );
            }
            None
        }
        Err(error) => {
            log::warn!("grounding vector source unavailable: {error}");
            None
        }
    }
}

impl ChatEnv for TauriChatEnv<'_> {
    fn has_fast_rewrite_model(&self) -> bool {
        crate::ai::router::resolve_fast_rewrite_profile(self.db).is_some()
    }

    fn prepare_turn(
        &self,
        instruction: &str,
        book_lang: Option<&str>,
        anti_leakage: &AntiLeakageContext<'_>,
    ) -> impl Future<Output = TurnPreparation> + Send {
        let fast_route = crate::ai::router::resolve_fast_rewrite_profile(self.db);
        async move {
            match fast_route {
                Some(route) => {
                    let pinned = (!route.is_utility_head).then_some(route.profile_id.as_str());
                    super::super::intent::classify_and_prepare_turn(
                        self.app,
                        self.db,
                        self.secrets,
                        instruction,
                        book_lang,
                        anti_leakage,
                        pinned,
                    )
                    .await
                }
                None => {
                    super::super::intent::classify_intent_only(
                        self.app,
                        self.db,
                        self.secrets,
                        instruction,
                    )
                    .await
                }
            }
        }
    }

    fn rewrite_query(
        &self,
        instruction: &str,
        book_lang: Option<&str>,
        anti_leakage: &AntiLeakageContext<'_>,
    ) -> impl Future<Output = QueryRewrite> + Send {
        let pinned = crate::ai::router::resolve_fast_rewrite_profile(self.db)
            .filter(|route| !route.is_utility_head)
            .map(|route| route.profile_id);
        async move {
            super::super::intent::rewrite_query_for_retrieval(
                self.app,
                self.db,
                self.secrets,
                instruction,
                book_lang,
                anti_leakage,
                pinned.as_deref(),
            )
            .await
        }
    }

    fn query_embedding(
        &self,
        book_id: &str,
        query: String,
    ) -> impl Future<Output = Option<Vec<f32>>> + Send {
        let book_id = book_id.to_string();
        async move {
            resolve_query_embedding_and_upgrade(self.app, self.db, self.secrets, &book_id, query)
                .await
        }
    }

    fn query_embeddings_batch(
        &self,
        book_id: &str,
        inputs: Vec<WeightedQueryInput>,
    ) -> impl Future<Output = Option<Vec<WeightedQueryVector>>> + Send {
        let book_id = book_id.to_string();
        async move {
            resolve_query_embeddings_batch_and_upgrade(
                self.app,
                self.db,
                self.secrets,
                &book_id,
                inputs,
            )
            .await
        }
    }

    fn maybe_upgrade_context_lines(&self, book_id: &str) {
        if super::super::book_index::needs_context_line_backfill(self.db, book_id).unwrap_or_else(
            |error| {
                log::warn!("grounding context state check failed: {error}");
                false
            },
        ) {
            super::super::book_index::spawn_retrieval_upgrade(
                self.app.clone(),
                self.db.clone(),
                self.secrets.clone(),
                book_id.to_string(),
                None,
            );
        }
    }

    fn alias_disclosed(&self, payload: &AliasDisclosurePayload) {
        let event_name = format!("ai-alias-resolution-{}", self.request_id);
        let _ = self.app.emit(&event_name, payload);
    }

    fn grounding_status(&self, status: &str) {
        let event_name = format!("ai-grounding-status-{}", self.request_id);
        let _ = self
            .app
            .emit(&event_name, serde_json::json!({ "status": status }));
    }

    fn schedule_index(&self, book_id: &str) {
        grounding::index::schedule_index(
            self.app.clone(),
            book_id.to_string(),
            crate::background_jobs::Priority::Waiting,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use tauri::Listener;

    #[tokio::test]
    async fn legacy_book_missing_subchunks_keeps_hybrid_query_and_upgrades_in_background() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let book_id = format!("legacy-hybrid-{}", uuid::Uuid::new_v4());
        let long_text = (0..260)
            .map(|i| format!("passage{i}"))
            .collect::<Vec<_>>()
            .join(" ");

        // Start a local OpenAI-compatible mock embedding server.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    let mut buf = [0u8; 8192];
                    let body_start = loop {
                        let n = stream.read(&mut buf).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        req.extend_from_slice(&buf[..n]);
                        if let Some(end) = req.windows(4).position(|w| w == b"\r\n\r\n") {
                            let head = String::from_utf8_lossy(&req[..end]);
                            let len = head
                                .lines()
                                .find_map(|l| {
                                    let (k, v) = l.split_once(':')?;
                                    k.eq_ignore_ascii_case("content-length")
                                        .then(|| v.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if req.len() >= end + 4 + len {
                                break end + 4;
                            }
                        }
                    };
                    let json: serde_json::Value =
                        serde_json::from_slice(&req[body_start..]).unwrap();
                    let arr = json["input"].as_array().unwrap();
                    let data: Vec<_> = (0..arr.len())
                        .map(|i| serde_json::json!({"index": i, "embedding": [1.0, 0.0, 0.0]}))
                        .collect();
                    let body = serde_json::json!({ "data": data }).to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        // Seed an upgraded book: ready index + legacy parent vector, NO C4 subchunks,
        // NO context_line, NO background LLM configured.
        {
            let conn = db.conn.lock().unwrap();
            for (k, v) in [
                ("ai_embedding_configured", "true"),
                ("ai_embedding_endpoint", endpoint.as_str()),
                ("ai_embedding_model", "qwen3-embedding-0.6b"),
                ("ai_embedding_dimensions", "3"),
            ] {
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![k, v],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, render_format,
                                    progress, created_at, updated_at)
                 VALUES (?1, 'Legacy Book', 'Author', '/tmp/legacy.epub', 'epub', 'epub', 0, 0, 0)",
                params![book_id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_index_state
                 (book_id, status, source_sha256, index_version, chunk_count, indexed_at)
                 VALUES (?1, 'ready', 'sha-legacy', 1, 1, 1)",
                params![book_id],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, created_at)
                 VALUES ('c0', ?1, 0, 0, 'Chapter 1', ?2, 'snip', 300, 1)",
                params![book_id, long_text],
            )
            .unwrap();
            let mut blob = Vec::with_capacity(12);
            for v in [1.0_f32, 0.0, 0.0] {
                blob.extend_from_slice(&v.to_le_bytes());
            }
            conn.execute(
                "INSERT INTO book_chunk_embeddings
                 (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, embed_input_sha256, created_at)
                 VALUES ('c0', ?1, ?2, 3, 'qwen3-embedding-0.6b', 'sha-legacy',
                         'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', '', 1)",
                params![book_id, blob],
            )
            .unwrap();
        }

        let source = grounding::vector::source(&db, &secrets)
            .unwrap()
            .expect("embedding source configured");
        assert!(!grounding::vector::has_complete_embeddings(&db, &book_id, &source).unwrap());
        assert!(grounding::vector::has_usable_parent_embeddings(&db, &book_id, &source).unwrap());

        let app = tauri::test::mock_app();
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let captured = std::sync::Arc::clone(&events);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let done_tx = std::sync::Arc::new(std::sync::Mutex::new(Some(done_tx)));
        app.listen(format!("ai-index-progress-{book_id}"), move |event| {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(event.payload()) {
                let is_terminal = value["state"].as_str() != Some("running");
                captured.lock().unwrap().push(value);
                if is_terminal {
                    if let Some(tx) = done_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                }
            }
        });

        // Current turn must immediately receive a query embedding (hybrid retrieval, no downgrade).
        let vec = resolve_query_embedding_and_upgrade(
            app.handle(),
            &db,
            &secrets,
            &book_id,
            "who walked in?".to_string(),
        )
        .await;
        assert_eq!(vec, Some(vec![1.0, 0.0, 0.0]));

        // Wait for the spawned background upgrade to finish and emit terminal `done`.
        tokio::time::timeout(std::time::Duration::from_secs(5), done_rx)
            .await
            .expect("background retrieval upgrade must emit terminal event")
            .unwrap();
        assert!(grounding::vector::has_complete_embeddings(&db, &book_id, &source).unwrap());

        let emitted = events.lock().unwrap();
        assert!(emitted
            .iter()
            .any(|ev| ev["state"] == "running" && ev["phase"] == "embed"));
        assert_eq!(
            emitted.last().map(|ev| ev["state"].as_str()),
            Some(Some("done"))
        );
        server.abort();
    }

    struct RecordingChatEnv {
        prep: TurnPreparation,
        prep_calls: std::sync::atomic::AtomicUsize,
        batch_calls: std::sync::atomic::AtomicUsize,
        captured_inputs: std::sync::Mutex<Vec<WeightedQueryInput>>,
    }

    impl RecordingChatEnv {
        fn new(prep: TurnPreparation) -> Self {
            Self {
                prep,
                prep_calls: std::sync::atomic::AtomicUsize::new(0),
                batch_calls: std::sync::atomic::AtomicUsize::new(0),
                captured_inputs: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl ChatEnv for RecordingChatEnv {
        fn prepare_turn(
            &self,
            _: &str,
            _: Option<&str>,
            _: &AntiLeakageContext<'_>,
        ) -> impl Future<Output = TurnPreparation> + Send {
            self.prep_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(self.prep.clone())
        }

        fn query_embedding(
            &self,
            _: &str,
            _: String,
        ) -> impl Future<Output = Option<Vec<f32>>> + Send {
            std::future::ready(Some(vec![1.0, 0.0, 0.0]))
        }

        fn query_embeddings_batch(
            &self,
            _: &str,
            inputs: Vec<WeightedQueryInput>,
        ) -> impl Future<Output = Option<Vec<WeightedQueryVector>>> + Send {
            self.batch_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let vectors = inputs
                .iter()
                .map(|input| WeightedQueryVector {
                    vector: match input.kind {
                        crate::ai::grounding::query_rewrite::EmbeddingTextKind::Document => {
                            vec![0.0, 1.0, 0.0]
                        }
                        crate::ai::grounding::query_rewrite::EmbeddingTextKind::Query => {
                            vec![0.1, 0.9, 0.0]
                        }
                    },
                    weight: input.weight,
                })
                .collect();
            *self.captured_inputs.lock().unwrap() = inputs;
            std::future::ready(Some(vectors))
        }

        fn alias_disclosed(&self, _: &AliasDisclosurePayload) {}
        fn grounding_status(&self, _: &str) {}
        fn schedule_index(&self, _: &str) {}
    }

    fn seed_indexed_chat_book() -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        for (k, v) in [
            ("ai_vector_retrieval", "true"),
            ("ai_full_text_threshold", "10"),
            ("ai_spoiler_guard", "false"),
        ] {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO books (id, title, author, language, file_path, format, render_format,
                                source_sha256, status, progress, created_at, updated_at)
             VALUES ('b1', 'Pride and Prejudice', 'Jane Austen', 'en', '/tmp/b1.epub',
                     'epub', 'epub', 'sha-b1', 'finished', 100, 0, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_index_state
             (book_id, status, source_sha256, index_version, chunk_count, indexed_at)
             VALUES ('b1', 'ready', 'sha-b1', 1, 2, 1)",
            [],
        )
        .unwrap();
        for (idx, section, text, vec) in [
            (
                0_i64,
                0_i64,
                "The rain fell steadily outside the carriage window all afternoon.",
                [1.0_f32, 0.0, 0.0],
            ),
            (
                2_i64,
                1_i64,
                "The gentleman declined to join the country dance, calling the assembly tedious.",
                [0.0_f32, 1.0, 0.0],
            ),
        ] {
            let id = format!("c{idx}");
            conn.execute(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                 VALUES (?1, '', 'Chapter', ?2, 'b1')",
                params![
                    crate::ai::grounding::segment::segment_for_fts(
                        text,
                        crate::ai::grounding::segment::SegmentMode::Index
                    ),
                    id
                ],
            )
            .unwrap();
            let fts_rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, created_at, fts_rowid)
                 VALUES (?1, 'b1', ?2, ?3, 'Chapter', ?4, ?4, 120, 1, ?5)",
                params![id, idx, section, text, fts_rowid],
            )
            .unwrap();
            let blob: Vec<u8> = vec.iter().flat_map(|v| v.to_le_bytes()).collect();
            conn.execute(
                "INSERT INTO book_chunk_embeddings
                 (chunk_id, book_id, embedding, dimensions, model, source_sha256,
                  context_sha256, embed_input_sha256, created_at)
                 VALUES (?1, 'b1', ?2, 3, 'qwen3-embedding-0.6b', 'sha-b1', '', '', 1)",
                params![id, blob],
            )
            .unwrap();
        }
        drop(conn);
        (dir, db)
    }

    #[tokio::test]
    async fn other_book_positions_gate_both_chat_examples_and_jump_metadata() {
        let (_dir, db) = seed_indexed_chat_book();
        let examples = [
            "I notice the origin abroad.",
            "I notice a second secret abroad.",
            "I notice a third secret abroad.",
            "I notice the ending abroad.",
        ];
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id,title,author,file_path,format,render_format,created_at,updated_at)
                 VALUES ('b2','Elsewhere','','example','epub','epub',0,0)",
                [],
            ).unwrap();
            for (index, text) in examples.iter().enumerate() {
                conn.execute(
                    "INSERT INTO book_chunks (id,book_id,chunk_index,section_index,char_start,
                         char_end,text,snippet,token_estimate,created_at)
                     VALUES (?1,'b2',?2,?2,40*?2,40*(?2+1),?3,?3,20,0)",
                    params![format!("other-{index}"), index as i64, text],
                )
                .unwrap();
            }
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        let mut failures = Vec::new();
        for (format, pages, position, eligible) in [
            ("epub", Some(4), "epubcfi(/6/4!/4,:0,:2)", false),
            ("pdf", Some(4), "epubcfi(/6/4!/4,:0,:2)", false),
            ("pdf", Some(4), "epubcfi(/6/10)", false),
            ("epub", Some(4), "epubcfi(/6/4!/4/1:0:2)", false),
            ("epub", Some(4), "epubcfi(/6/4!/4/1:0/2)", false),
            ("epub", Some(4), "epubcfi(/6/4!/4/2,/1:10,/1:2)", false),
            ("epub", Some(4), "epubcfi(/6/4!/4/2,/5:1,/3:2)", false),
            ("epub", Some(4), "epubcfi(/6/4!/4/2[part^]one]/1:0)", true),
            (
                "epub",
                None,
                "epubcfi(/6/4[part^]one]!/4/2[a^^b^,c],/1:2,/1:10)",
                true,
            ),
            ("epub", None, "epubcfi(/6/4)", true),
            ("epub", None, "epubcfi(/6/10)", false),
            ("epub", None, "epubcfi(/6/999998)", false),
            ("pdf", Some(4), "epubcfi(/6/4)", true),
            ("pdf", None, "epubcfi(/6/4)", false),
            ("text", None, "", false),
            ("text", None, "textloc:v2:+40:120", false),
            ("text", None, "textloc:v2:40:+120", false),
            (
                "text",
                None,
                "textloc:v2:9007199254740992:9007199254740992",
                false,
            ),
            ("text", None, "textloc:v2:999999:999999", false),
            ("text", None, "textloc:v2:40:161", false),
            ("text", None, "textloc:161", false),
            ("text", None, "textloc:40", true),
            ("text", None, "textloc:v2:39:120", false),
            ("text", None, "textloc:v2:40:160", true),
        ] {
            db.conn.lock().unwrap().execute(
                "UPDATE books SET format=?1, render_format=?1, pages=?2, current_cfi=?3 WHERE id='b2'",
                params![format, pages, position],
            ).unwrap();
            for (guard, override_guard) in [(true, false), (false, false), (true, true)] {
                db.conn.lock().unwrap().execute(
                    "INSERT OR REPLACE INTO settings (key,value) VALUES ('ai_spoiler_guard',?1)",
                    [guard.to_string()],
                ).unwrap();
                let assembled = assemble_chat(
                    &db,
                    &env,
                    ChatEnvelope {
                        messages: vec![ChatMessage {
                            role: "user".into(),
                            content:
                                "Explain this.\n[Selected passage]\nnotice\n[/Selected passage]"
                                    .into(),
                        }],
                        book_id: Some("b1".into()),
                        current_cfi: Some("epubcfi(/6/4!/4/2:0)".into()),
                        focus_word: Some("notice".into()),
                        spoiler_override: Some(override_guard),
                        ..ChatEnvelope::default()
                    },
                )
                .await
                .unwrap();
                let prompt = assembled
                    .api_messages
                    .iter()
                    .filter(|m| m.role.starts_with("system"))
                    .map(|m| m.content.as_str())
                    .collect::<String>();
                let quotes = &assembled.result.quotes;
                let expected = &examples[..usize::from(eligible)];
                let listed: Vec<_> = examples
                    .iter()
                    .copied()
                    .filter(|s| prompt.contains(s))
                    .collect();
                let linked: Vec<_> = quotes.iter().map(|q| q.text.as_str()).collect();
                if listed != expected || linked != expected || prompt.contains("[Q1]") != eligible {
                    failures.push(format!("{format} {position:?} guard={guard} override={override_guard}: {listed:?} {linked:?}"));
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[tokio::test]
    async fn foliate_element_start_preserves_evidence_but_not_the_next_paragraph() {
        let (_dir, db) = seed_indexed_chat_book();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "UPDATE settings SET value='true' WHERE key='ai_spoiler_guard';
                 UPDATE settings SET value='false' WHERE key='ai_vector_retrieval';
                 UPDATE book_chunks SET text='We notice. SECRETTAIL', snippet='We notice. SECRETTAIL' WHERE id='c2';"
            ).unwrap();
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        for (position, valid) in [
            ("epubcfi(/6/4!/4/2[part/one],,/1:10)", true),
            ("epubcfi(/6/4!/4/2[part/one],/1:0,/1:10)", true),
            ("epubcfi(/6/4[part/one]!/4/2[part^]/one],,/1:10)", true),
            ("epubcfi(/6/4!/4/2[part/one,,/1:10)", false),
            ("epubcfi(/6/4!/4/1[part/one],,/1:10)", false),
            ("epubcfi(/6/4!/4/2,,/1:10)", true),
            ("epubcfi(/6/4!/4/2,/1:0,/1:10)", true),
            ("epubcfi(/6/4!/4/1,,/1:10)", false),
            ("epubcfi(/6/4!/4/2,,/1:10:2)", false),
            ("epubcfi(/6/4!/4/2,,/1:9007199254740992)", false),
            ("epubcfi(/6/6!/4/2,,/1:10)", false),
        ] {
            db.conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET current_cfi=?1 WHERE id='b1'", [position])
                .unwrap();
            for (scope, threshold) in [("section", 10), ("book", 10), ("book", 30000)] {
                db.conn
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE settings SET value=?1 WHERE key='ai_full_text_threshold'",
                        [threshold.to_string()],
                    )
                    .unwrap();
                for live in [true, false] {
                    let turn = assemble_chat(
                        &db,
                        &env,
                        ChatEnvelope {
                            messages: vec![ChatMessage {
                                role: "user".into(),
                                content: "Explain the dance.".into(),
                            }],
                            book_id: Some("b1".into()),
                            current_section_index: Some(1),
                            current_cfi: live.then(|| position.into()),
                            scope_override: Some(scope.into()),
                            viewport_text: Some("We notice.".into()),
                            viewport_before: Some(String::new()),
                            ..ChatEnvelope::default()
                        },
                    )
                    .await
                    .unwrap();
                    let system = turn
                        .api_messages
                        .iter()
                        .filter(|m| m.role.starts_with("system"))
                        .map(|m| m.content.as_str())
                        .collect::<String>();
                    assert_eq!(
                        turn.result
                            .sources
                            .iter()
                            .any(|s| s.snippet == "We notice."),
                        valid,
                        "{position} {scope} {threshold} {system}"
                    );
                    assert!(!system.contains("SECRETTAIL"));
                    if valid {
                        assert!(system.contains("We notice."));
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn fallback_screen_match_never_authorizes_unverified_quote_chunks() {
        let (_dir, db) = seed_indexed_chat_book();
        let filler = "字".repeat(348);
        let body=format!("<div>We </div><div style='break-after:column'>留意.</div><p>I notice a SECRETPLOT.</p><p>{filler}</p><p>We 留意.</p><p>SECRETTAIL</p>");
        let (blocks, section_title) = grounding::extract::chapter_blocks(&body);
        let chunks = grounding::chunk::chunk_sections(vec![grounding::SectionText {
            section_index: 1,
            section_href: None,
            section_title,
            blocks,
        }]);
        assert_eq!(chunks[0].text, "I notice a SECRETPLOT.");
        assert!(chunks[2].text.starts_with("We 留意."));
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "UPDATE settings SET value='true' WHERE key='ai_spoiler_guard';
                 UPDATE settings SET value='false' WHERE key='ai_vector_retrieval';
                 INSERT INTO books (id,title,author,file_path,format,render_format,created_at,updated_at,current_cfi,pages)
                 VALUES ('b2','Elsewhere','','example','epub','epub',0,0,'epubcfi(/6/4)',2);
                 INSERT INTO book_chunks (id,book_id,chunk_index,section_index,text,snippet,token_estimate,created_at)
                 VALUES ('other','b2',0,0,'I notice a lamp.','I notice a lamp.',5,0);"
            ).unwrap();
            for (i, chunk) in chunks.iter().enumerate() {
                conn.execute("INSERT INTO book_chunks (id,book_id,chunk_index,section_index,text,snippet,token_estimate,created_at)
                    VALUES (?1,'b1',?2,1,?3,?3,?4,0)",params![format!("review-{i}"),i+3,chunk.text,chunk.token_estimate]).unwrap();
            }
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        let verified=format!("The gentleman declined to join the country dance, calling the assembly tedious.I notice a SECRETPLOT.{filler}");
        for (scope, threshold) in [
            (Some("section"), 10),
            (Some("book"), 10),
            (Some("book"), 30000),
            (None, 10),
        ] {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE settings SET value=?1 WHERE key='ai_full_text_threshold'",
                    [threshold.to_string()],
                )
                .unwrap();
            for (before, focus, original, allowed) in [
                (Some(""), true, "We 留意.", false),
                (None, true, "We 留意.", false),
                (Some("unmatched"), true, "We 留意.", false),
                (Some(verified.as_str()), true, "We 留意.", true),
                (Some(""), false, "We 留意.", false),
                (Some(""), true, "unmatched", false),
            ] {
                let question = if scope.is_some() {
                    "Explain notice."
                } else {
                    "Explain this.\n[Selected passage]\nnotice\n[/Selected passage]"
                };
                let turn = assemble_chat(
                    &db,
                    &env,
                    ChatEnvelope {
                        messages: vec![ChatMessage {
                            role: "user".into(),
                            content: question.into(),
                        }],
                        book_id: Some("b1".into()),
                        current_section_index: Some(1),
                        current_cfi: Some("epubcfi(/6/4!/4,/2,/4/1:3)".into()),
                        scope_override: scope.map(str::to_owned),
                        viewport_text: Some("We notice.".into()),
                        viewport_before: before.map(str::to_owned),
                        viewport_assist: Some(ViewportAssist {
                            original: original.into(),
                            replacements: vec![ViewportReplacement {
                                kind: "word".into(),
                                english: "notice".into(),
                                original: "留意".into(),
                            }],
                        }),
                        focus_word: focus.then(|| "notice".into()),
                        ..ChatEnvelope::default()
                    },
                )
                .await
                .unwrap();
                let system = turn
                    .api_messages
                    .iter()
                    .filter(|m| m.role.starts_with("system"))
                    .map(|m| m.content.as_str())
                    .collect::<String>();
                assert_eq!(
                    system.contains("SECRETPLOT"),
                    allowed,
                    "{scope:?} {before:?} {system}"
                );
                assert_eq!(
                    turn.result
                        .quotes
                        .iter()
                        .any(|q| q.text.contains("SECRETPLOT")),
                    allowed
                );
                assert_eq!(
                    turn.result
                        .quotes
                        .iter()
                        .any(|q| q.text == "I notice a lamp."),
                    focus
                );
                assert!(!system.contains("SECRETTAIL"));
                if scope.is_none() {
                    assert!(turn.result.sources.is_empty());
                }
            }
        }
    }

    fn review_epub_chunk(body: &str) -> grounding::chunk::ChunkDraft {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("review.epub");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        for (name, contents) in [
            ("mimetype", "application/epub+zip"),
            (
                "META-INF/container.xml",
                r#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "book.opf",
                r#"<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0" unique-identifier="id"><metadata><dc:identifier id="id">review</dc:identifier><dc:title>Test</dc:title></metadata><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>"#,
            ),
            (
                "chapter.xhtml",
                &format!("<html><body>{body}</body></html>"),
            ),
        ] {
            zip.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(contents.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        let mut chunks =
            grounding::chunk::chunk_sections(grounding::extract::extract_epub(&path).unwrap());
        assert_eq!(chunks.len(), 1);
        chunks.remove(0)
    }

    #[tokio::test]
    async fn discussion_rechecks_index_gaps_headings_and_positions_after_reopen() {
        let env = RecordingChatEnv::new(TurnPreparation::default());
        let here = "epubcfi(/6/4!/4/2:0)";
        for (body, before, position, expect_source) in [
            (
                "<div>dance</div><p>SECRETBEFORE</p><p>dance</p><p>SECRETEND</p>",
                Some(""),
                here,
                true,
            ),
            (
                "<div>dance</div><p>SECRETBEFORE</p><p>dance</p>",
                None,
                here,
                true,
            ),
            (
                "<p>dance</p><p>SECRETBEFORE</p><p>dance</p><p>SECRETEND</p>",
                Some(""),
                here,
                true,
            ),
            (
                "<p>dance</p><h2>SECRETHEADING</h2><p>SECRETEND</p>",
                Some(""),
                here,
                true,
            ),
            (
                "<p>Earlier</p><p>dance</p><p>SECRETEND</p>",
                Some("Earlier"),
                here,
                true,
            ),
            ("<p>dance!!!</p>", Some(""), here, true),
            ("", None, "epubcfi(/6/98garbage", false),
            ("", None, "epubcfi(/6/98)", false),
            ("", None, "epubcfi(/6/6)", false),
            ("", None, "epubcfi(/6/4!/4/2,/1:10,/1:2)", false),
            ("", None, "textloc:v2:64:99999:bad", false),
            ("", None, "textloc:v2:64:91", false),
            ("", None, "textloc:v2:94:100", false),
            ("", None, "textloc:v2:90:64", false),
            ("", None, "textloc:v2:+64:90", false),
            ("", None, "textloc:v2:64:69", false),
            ("", None, "textloc:v2:64:90", true),
        ] {
            let (dir, db) = seed_indexed_chat_book();
            let text_book = position.starts_with("textloc:");
            let format = if text_book { "text" } else { "epub" };
            let chunk = review_epub_chunk(if body.is_empty() {
                "<p>dance SECRETEND</p>"
            } else {
                body
            });
            if body.starts_with("<div>") {
                assert!(chunk.text.starts_with("SECRETBEFORE"));
            }
            if body.contains("<h2>") {
                assert_eq!(chunk.section_title.as_deref(), Some("SECRETHEADING"));
            }
            {
                let conn = db.conn.lock().unwrap();
                conn.execute_batch(
                    "UPDATE settings SET value='true' WHERE key='ai_spoiler_guard';
                    UPDATE settings SET value='false' WHERE key='ai_vector_retrieval';",
                )
                .unwrap();
                conn.execute(
                    "UPDATE books SET render_format=?1,pages=3,current_cfi=?2 WHERE id='b1'",
                    params![format, position],
                )
                .unwrap();
                conn.execute(
                    "UPDATE book_chunks SET text=?1,snippet=?2,section_title=?3,token_estimate=?4,
                    char_start=?5,char_end=?6 WHERE id='c2'",
                    params![
                        chunk.text,
                        chunk.snippet,
                        chunk.section_title,
                        chunk.token_estimate,
                        text_book.then_some(64),
                        text_book.then_some(90)
                    ],
                )
                .unwrap();
                if position == "textloc:v2:94:100" {
                    conn.execute("INSERT INTO book_chunks (id,book_id,chunk_index,section_index,text,snippet,
                        char_start,char_end,token_estimate,created_at) VALUES ('c3','b1',3,2,'SECRET','SECRET',94,100,2,0)",[]).unwrap();
                }
            }
            drop(db);
            for (scope, threshold) in [("section", 10), ("book", 10), ("book", 30000)] {
                let mut request = ChatEnvelope {
                    messages: vec![ChatMessage {
                        role: "user".into(),
                        content: "Explain the dance.".into(),
                    }],
                    current_section_index: Some(1),
                    book_id: Some("b1".into()),
                    current_cfi: Some(position.into()),
                    scope_override: Some(scope.into()),
                    viewport_text: Some("dance".into()),
                    viewport_before: before.map(str::to_owned),
                    ..ChatEnvelope::default()
                };
                for reload in [false, true] {
                    let db = Db::init(dir.path()).unwrap();
                    db.conn
                        .lock()
                        .unwrap()
                        .execute(
                            "UPDATE settings SET value=?1 WHERE key='ai_full_text_threshold'",
                            [threshold.to_string()],
                        )
                        .unwrap();
                    let turn = assemble_chat(&db, &env, request.clone()).await.unwrap();
                    let system = turn
                        .api_messages
                        .iter()
                        .filter(|m| m.role.starts_with("system"))
                        .map(|m| m.content.as_str())
                        .collect::<String>();
                    let source = turn.result.sources.iter().find(|s| s.section_index == 1);
                    assert_eq!(
                        source.is_some(),
                        expect_source,
                        "{position} {body} {scope} {threshold} {reload}: {system}"
                    );
                    if !(text_book && expect_source) {
                        assert!(!system.contains("SECRET"), "{position} {body} {system}");
                        assert!(turn
                            .result
                            .sources
                            .iter()
                            .all(|s| !s.snippet.contains("SECRET")
                                && s.section_title.as_deref() != Some("SECRETHEADING")));
                    }
                    if expect_source {
                        assert!(
                            system.contains("dance") && source.unwrap().snippet.contains("dance")
                        );
                    }
                    if before == Some("Earlier") {
                        assert!(system.contains("Earlier"));
                    }
                    if scope == "section" && body.contains("!!!") {
                        let coverage = turn.result.section_context.unwrap();
                        assert_eq!(coverage.total_tokens, coverage.visible_tokens);
                        assert_eq!(coverage.coverage, "partial_reading_protection");
                    }
                    request.current_cfi = None;
                    request.previous_route = Some(turn.result.route);
                    request.previous_section_index = turn.result.section_index;
                    request.previous_source_hash = turn.result.source_hash;
                    request.messages.extend([
                        ChatMessage {
                            role: "assistant".into(),
                            content: "A dance.".into(),
                        },
                        ChatMessage {
                            role: "user".into(),
                            content: "Explain the dance again.".into(),
                        },
                    ]);
                }
            }
        }
    }

    #[tokio::test]
    async fn lamp_inscription_is_absent_until_the_viewport_reaches_its_paragraph() {
        let (_dir, db) = seed_indexed_chat_book();
        let chapter = include_str!("../../../../../tests/fixtures/e2e/weave-lamp.txt")
            .split_once("第二章 抽屉")
            .unwrap()
            .1
            .trim();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE settings SET value='true' WHERE key='ai_spoiler_guard'",
                [],
            )
            .unwrap();
            conn.execute(
                "UPDATE book_chunks SET text=?1, snippet=?1 WHERE id='c2'",
                [chapter],
            )
            .unwrap();
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        for paragraphs in [1, 2] {
            let viewport = chapter
                .split("\n\n")
                .take(paragraphs)
                .collect::<Vec<_>>()
                .join("\n");
            let turn = assemble_chat(
                &db,
                &env,
                ChatEnvelope {
                    messages: vec![ChatMessage {
                        role: "user".into(),
                        content: "这里找到的灯是什么材质？底下刻了什么？".into(),
                    }],
                    book_id: Some("b1".into()),
                    current_section_index: Some(1),
                    current_cfi: Some("epubcfi(/6/4!/4/2:0)".into()),
                    scope_override: Some("section".into()),
                    viewport_text: Some(viewport),
                    ..ChatEnvelope::default()
                },
            )
            .await
            .unwrap();
            let prompt = turn
                .api_messages
                .iter()
                .map(|m| m.content.as_str())
                .collect::<String>();
            assert!(prompt.contains("[S1]") && prompt.contains("铜灯"));
            assert_eq!(prompt.contains("刻着一行小字"), paragraphs == 2);
            assert!(!prompt.contains("记忆一下子回来了"));
        }
    }

    #[tokio::test]
    async fn discussion_evidence_stops_inside_the_last_visible_chunk() {
        let (_dir, db) = seed_indexed_chat_book();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "UPDATE books SET current_cfi='epubcfi(/6/4!/4/2:0)' WHERE id='b1';
                 UPDATE settings SET value='false' WHERE key='ai_vector_retrieval';
                 UPDATE book_chunks SET text='dance 她注意到通知。我看见了。 UNREAD_BOUNDARY',
                     snippet='dance 她注意到通知。我看见了。 UNREAD_BOUNDARY' WHERE id='c2';
                 INSERT INTO book_chunks (id,book_id,chunk_index,section_index,text,snippet,token_estimate,created_at)
                 VALUES ('c1','b1',1,1,'Earlier paragraph.','Earlier paragraph.',10,0),
                        ('c3','b1',3,1,'UNREAD_TAIL','UNREAD_TAIL',10,0);"
            ).unwrap();
        }
        // A caller without the chat-only prefix still gets its entire boundary chunk.
        let ordinary = grounding::retrieve::retrieve_section_range_with_budget(
            &db.reader(),
            "b1",
            1,
            Some(1),
            1000,
            Some(grounding::retrieve::SpoilerCutoff::SectionPrefix {
                section: 1,
                chunk_index: 2,
            }),
        )
        .unwrap();
        assert!(ordinary.chunks[1].text.contains("UNREAD_BOUNDARY"));

        let env = RecordingChatEnv::new(TurnPreparation::default());
        for (scope, threshold) in [("section", 10), ("book", 10), ("book", 30000)] {
            for (guard, override_guard, display, original, visible) in [
                (true, false, Some("dance"), None, Some("dance")),
                (
                    true,
                    false,
                    Some("dance 她notice"),
                    Some("dance 她注意到"),
                    Some("她注意到"),
                ),
                (
                    true,
                    false,
                    Some("dance 她notice notice。I saw it."),
                    Some("dance 她注意到通知。我看见了。"),
                    Some("我看见了。"),
                ),
                (
                    true,
                    false,
                    Some("Earlier paragraph.\ndance 她注意到通知。"),
                    None,
                    Some("她注意到通知。"),
                ),
                (
                    true,
                    false,
                    Some("dance 她注意到通知。我看见了。 unmatched"),
                    None,
                    None,
                ),
                (true, false, None, None, None),
                (false, false, None, None, Some("UNREAD_BOUNDARY")),
                (true, true, Some("unmatched"), None, Some("UNREAD_BOUNDARY")),
            ] {
                {
                    let conn = db.conn.lock().unwrap();
                    conn.execute(
                        "UPDATE settings SET value=?1 WHERE key='ai_spoiler_guard'",
                        [guard.to_string()],
                    )
                    .unwrap();
                    conn.execute(
                        "UPDATE settings SET value=?1 WHERE key='ai_full_text_threshold'",
                        [threshold.to_string()],
                    )
                    .unwrap();
                }
                let viewport_assist = original.map(|original| ViewportAssist {
                    original: original.into(),
                    replacements: [
                        ("word", "notice", "注意到"),
                        ("word", "notice", "通知"),
                        ("sentence", "I saw it.", "我看见了。"),
                    ]
                    .into_iter()
                    .filter(|(_, _, zh)| original.contains(zh))
                    .map(|(kind, english, original)| ViewportReplacement {
                        kind: kind.into(),
                        english: english.into(),
                        original: original.into(),
                    })
                    .collect(),
                });
                let mut request = ChatEnvelope {
                    messages: vec![ChatMessage {
                        role: "user".into(),
                        content: "Why did he decline the dance?".into(),
                    }],
                    book_id: Some("b1".into()),
                    current_section_index: Some(1),
                    scope_override: Some(scope.into()),
                    spoiler_override: Some(override_guard),
                    viewport_text: display.map(str::to_owned),
                    viewport_assist,
                    ..ChatEnvelope::default()
                };
                for follow_up in [false, true] {
                    let turn = assemble_chat(&db, &env, request.clone()).await.unwrap();
                    let prompt = turn
                        .api_messages
                        .iter()
                        .map(|m| m.content.as_str())
                        .collect::<String>();
                    let protected = guard && !override_guard;
                    assert_eq!(
                        prompt.contains("UNREAD_BOUNDARY"),
                        !protected,
                        "{scope} {threshold} {display:?} {prompt}"
                    );
                    if protected {
                        assert!(!prompt.contains("UNREAD_TAIL"));
                        assert!(turn
                            .result
                            .sources
                            .iter()
                            .all(|s| !s.snippet.contains("UNREAD")));
                    }
                    if let Some(seen) = visible {
                        assert!(
                            prompt.contains(seen)
                                && turn.result.sources.iter().any(|s| s.section_index == 1),
                            "{scope} {threshold} {display:?} {prompt}"
                        );
                    } else {
                        assert!(!prompt.contains("Earlier paragraph."));
                        assert!(turn.result.sources.iter().all(|s| s.section_index < 1));
                    }
                    assert_eq!(
                        prompt.contains("Replacement (word): notice"),
                        original.is_some() && !follow_up
                    );
                    if original == Some("dance 她注意到") {
                        assert!(!prompt.contains("通知"));
                    }
                    if original.is_some_and(|s| s.ends_with("我看见了。")) && !follow_up {
                        assert!(prompt.contains("Replacement (sentence): I saw it."));
                    }
                    // Reload with the persisted position and assist switched off.
                    request.previous_route = Some(turn.result.route);
                    request.previous_source_hash = turn.result.source_hash;
                    request.previous_section_index = turn.result.section_index;
                    request.viewport_assist = None;
                    request.viewport_text = original.or(display).map(str::to_owned);
                    request.messages.extend([
                        ChatMessage {
                            role: "assistant".into(),
                            content: "He declined.".into(),
                        },
                        ChatMessage {
                            role: "user".into(),
                            content: "Explain the dance again.".into(),
                        },
                    ]);
                }
            }
        }
    }

    #[tokio::test]
    async fn notice_examples_respect_the_live_discussion_and_each_other_books_position() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (book, position) in [
                ("Here", "epubcfi(/6/8!/4/2:0)"),
                ("Elsewhere", "epubcfi(/6/4!/4/2:0)"),
                ("Broken", "bad"),
            ] {
                conn.execute(
                    "INSERT INTO books (id,title,author,file_path,format,render_format,
                         current_cfi,created_at,updated_at)
                     VALUES (?1,?1,'','example.epub','epub','epub',?2,0,0)",
                    params![book, position],
                )
                .unwrap();
            }
            for (book, index, section, text) in [
                ("Here", 0, 1, "I notice a candle."),
                (
                    "Here",
                    1,
                    1,
                    "The present paragraph. I notice a hidden door.",
                ),
                ("Here", 2, 1, "I notice the ending."),
                ("Elsewhere", 0, 0, "I notice a lamp."),
                ("Elsewhere", 1, 1, "I notice a secret."),
                ("Broken", 0, 0, "I notice a mistake."),
            ] {
                conn.execute(
                    "INSERT INTO book_chunks (id,book_id,chunk_index,section_index,text,snippet,
                         token_estimate,created_at) VALUES (?1,?2,?3,?4,?5,?5,20,0)",
                    params![format!("{book}-{index}"), book, index, section, text],
                )
                .unwrap();
            }
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        for (guard, override_guard, viewport, focus) in [
            (true, false, Some("The present paragraph."), true),
            (true, false, None, true),
            (true, false, None, false),
            (false, false, None, true),
            (true, true, None, true),
        ] {
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT OR REPLACE INTO settings (key,value) VALUES ('ai_spoiler_guard',?1)",
                    [guard.to_string()],
                )
                .unwrap();
            let assembled = assemble_chat(
                &db,
                &env,
                ChatEnvelope {
                    messages: vec![ChatMessage {
                        role: "user".into(),
                        content: "Explain this.\n[Selected passage]\nnotice\n[/Selected passage]"
                            .into(),
                    }],
                    book_id: Some("Here".into()),
                    current_cfi: Some("epubcfi(/6/4!/4/2:0)".into()),
                    viewport_text: viewport.map(str::to_owned),
                    viewport_before: viewport.map(|_| "I notice a candle.".into()),
                    focus_word: focus.then(|| "notice".into()),
                    spoiler_override: Some(override_guard),
                    ..ChatEnvelope::default()
                },
            )
            .await
            .unwrap();
            let prompt = assembled
                .api_messages
                .iter()
                .map(|message| message.content.as_str())
                .collect::<String>();
            assert_eq!(
                assembled.result.spoiler_guard.active,
                guard && !override_guard
            );
            assert_eq!(prompt.contains("I notice a lamp."), focus);
            assert_eq!(
                prompt.contains("(from: Elsewhere) — Lantern automatic example"),
                focus
            );
            assert!(
                !prompt.contains("I notice a secret.") && !prompt.contains("I notice a mistake.")
            );
            assert!(!prompt.contains("already read") && !prompt.contains("user highlighted"));
            if guard && !override_guard {
                assert_eq!(prompt.contains("I notice a candle."), viewport.is_some());
                assert!(
                    !prompt.contains("I notice a hidden door.")
                        && !prompt.contains("I notice the ending.")
                );
                assert!(assembled.result.quotes.iter().all(|q| q.section_index == 0
                    || (q.book_id == "Here" && q.text == "I notice a candle.")));
            }
            if focus {
                assert!(prompt
                    .contains("Never say the reader supplied, read or marked these examples."));
                assert!(prompt.contains("only when explicitly identified as such"));
            } else {
                assert!(assembled.result.quotes.is_empty());
            }
        }
    }

    #[tokio::test]
    async fn hyde_passage_drives_multi_query_retrieval_but_never_enters_api_messages() {
        let (_dir, db) = seed_indexed_chat_book();
        let hyde_sentinel = "HYDE_SENTINEL_NEVER_IN_PROMPT_7391";
        let env = RecordingChatEnv::new(TurnPreparation {
            scope: Some(intent::IntentScope::Generic),
            rewrite: QueryRewrite {
                translated_query: "Why did he refuse to dance?".to_string(),
                keywords: "declined dance assembly".to_string(),
                hyde_passage: format!(
                    "{hyde_sentinel} The proud visitor stood aloof and declined to join the dance."
                ),
            },
        });

        let assembly = assemble_chat(
            &db,
            &env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么在舞会上拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                book_title: Some("Pride and Prejudice".to_string()),
                book_author: Some("Jane Austen".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(
            env.prep_calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "open in-book question must run turn prep once"
        );
        assert_eq!(
            env.batch_calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "multi-query rewrite must invoke batch embeddings"
        );
        let inputs = env.captured_inputs.lock().unwrap();
        assert!(
            inputs.iter().any(|item| item.text.contains(hyde_sentinel)),
            "hyde_passage must be embedded for vector retrieval"
        );
        assert!(
            assembly
                .result
                .sources
                .iter()
                .any(|src| src.chunk_id == "c2"),
            "multi-query retrieval must surface the matching real book chunk"
        );
        for msg in &assembly.api_messages {
            assert!(
                !msg.content.contains(hyde_sentinel),
                "hyde_passage must never enter api_messages (role={}): {}",
                msg.role,
                msg.content
            );
        }
        for src in &assembly.result.sources {
            assert!(!src.snippet.contains(hyde_sentinel));
        }
    }

    #[tokio::test]
    async fn explicit_scope_selection_and_viewport_routes_skip_query_rewrite() {
        let (_dir, db) = seed_indexed_chat_book();
        let make_env = || {
            RecordingChatEnv::new(TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite {
                    translated_query: "translated".to_string(),
                    keywords: "keywords".to_string(),
                    hyde_passage: "hypothetical literary passage for search".to_string(),
                },
            })
        };

        // 1. Explicit manual scope override (`book`, `section`, `passage`)
        for override_scope in ["book", "section", "passage"] {
            let env = make_env();
            assemble_chat(
                &db,
                &env,
                ChatEnvelope {
                    messages: vec![ChatMessage {
                        role: "user".to_string(),
                        content: "他为什么拒绝跳舞？".to_string(),
                    }],
                    book_id: Some("b1".to_string()),
                    scope_override: Some(override_scope.to_string()),
                    current_section_index: Some(0),
                    viewport_text: Some("Visible passage text on screen.".to_string()),
                    ..ChatEnvelope::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                env.prep_calls.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "manual scope_override={override_scope} must skip turn prep/rewrite"
            );
            assert_eq!(
                env.batch_calls.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "manual scope_override={override_scope} must skip multi-query batch embedding"
            );
        }

        // 2. Quoted selection route (`SelectedContext`)
        let env_selection = make_env();
        let selection_assembly = assemble_chat(
            &db,
            &env_selection,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content:
                        "[Selected passage]\nThe rain fell steadily.\n[/Selected passage]\n\n解释一下这句"
                            .to_string(),
                }],
                book_id: Some("b1".to_string()),
                current_section_index: Some(0),
                viewport_text: Some("The rain fell steadily.".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(selection_assembly.result.route, "selected_context");
        assert_eq!(
            env_selection
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "quoted selection route must skip query rewrite"
        );

        // 3. Current-page / viewport route (`ViewportContext`)
        let env_viewport = make_env();
        let viewport_assembly = assemble_chat(
            &db,
            &env_viewport,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "这段话讲了什么？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                current_section_index: Some(0),
                viewport_text: Some("Visible passage text on this page.".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(viewport_assembly.result.route, "viewport_context");
        assert_eq!(
            env_viewport
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "viewport/current-page route must skip query rewrite"
        );

        // 4. Current-chapter route (`CurrentSection`)
        let env_section = make_env();
        let section_assembly = assemble_chat(
            &db,
            &env_section,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "这一章讲了什么？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                current_section_index: Some(0),
                viewport_text: Some("Visible passage text on this page.".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(section_assembly.result.route, "current_section");
        assert_eq!(
            env_section
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "current-section route must skip query rewrite"
        );
    }

    struct AdaptiveTestEnv {
        fast_model: bool,
        prep: TurnPreparation,
        adaptive_rewrite: QueryRewrite,
        query_vec: Vec<f32>,
        prep_calls: std::sync::atomic::AtomicUsize,
        rewrite_calls: std::sync::atomic::AtomicUsize,
        batch_calls: std::sync::atomic::AtomicUsize,
        captured_batch_inputs: std::sync::Mutex<Vec<WeightedQueryInput>>,
    }

    impl ChatEnv for AdaptiveTestEnv {
        fn has_fast_rewrite_model(&self) -> bool {
            self.fast_model
        }

        fn prepare_turn(
            &self,
            _: &str,
            _: Option<&str>,
            _: &AntiLeakageContext<'_>,
        ) -> impl Future<Output = TurnPreparation> + Send {
            self.prep_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(self.prep.clone())
        }

        fn rewrite_query(
            &self,
            _: &str,
            _: Option<&str>,
            _: &AntiLeakageContext<'_>,
        ) -> impl Future<Output = QueryRewrite> + Send {
            self.rewrite_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(self.adaptive_rewrite.clone())
        }

        fn query_embedding(
            &self,
            _: &str,
            _: String,
        ) -> impl Future<Output = Option<Vec<f32>>> + Send {
            std::future::ready(Some(self.query_vec.clone()))
        }

        fn query_embeddings_batch(
            &self,
            _: &str,
            inputs: Vec<WeightedQueryInput>,
        ) -> impl Future<Output = Option<Vec<WeightedQueryVector>>> + Send {
            self.batch_calls
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let vectors = inputs
                .iter()
                .map(|input| WeightedQueryVector {
                    vector: vec![0.0, 1.0, 0.0],
                    weight: input.weight,
                })
                .collect();
            *self.captured_batch_inputs.lock().unwrap() = inputs;
            std::future::ready(Some(vectors))
        }

        fn alias_disclosed(&self, _: &AliasDisclosurePayload) {}
        fn grounding_status(&self, _: &str) {}
        fn schedule_index(&self, _: &str) {}
    }

    fn seed_multi_chunk_book() -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        for (k, v) in [
            ("ai_vector_retrieval", "true"),
            ("ai_full_text_threshold", "10"),
            ("ai_spoiler_guard", "false"),
        ] {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO books (id, title, author, language, file_path, format, render_format,
                                source_sha256, status, progress, created_at, updated_at)
             VALUES ('b1', 'Pride and Prejudice', 'Jane Austen', 'en', '/tmp/b1.epub',
                     'epub', 'epub', 'sha-b1', 'finished', 100, 0, 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO book_index_state
             (book_id, status, source_sha256, index_version, chunk_count, indexed_at)
             VALUES ('b1', 'ready', 'sha-b1', 1, 6, 1)",
            [],
        )
        .unwrap();
        // 6 chunks: 5 cluster near [1.0, 0.0, 0.0] (flat plateau when queried with [1,0,0]),
        // while chunk c10 is the dance refusal scene at [0.0, 1.0, 0.0].
        let rows: &[(i64, i64, &str, [f32; 3])] = &[
            (
                0,
                0,
                "The rain fell steadily outside the carriage window near Netherfield.",
                [0.99, 0.14, 0.0],
            ),
            (
                2,
                0,
                "Carriage wheels rattled along the muddy lane toward Netherfield park.",
                [0.985, 0.17, 0.0],
            ),
            (
                4,
                0,
                "Mist lingered above the carriage road as dusk settled over Netherfield.",
                [0.98, 0.20, 0.0],
            ),
            (
                6,
                0,
                "The coachman checked the carriage lamps outside Netherfield manor.",
                [0.975, 0.22, 0.0],
            ),
            (
                8,
                0,
                "Guests stepped from the carriage into the warm hall at Netherfield.",
                [0.97, 0.24, 0.0],
            ),
            (
                10,
                1,
                "The gentleman declined to join the country dance, calling the assembly tedious.",
                [0.0, 1.0, 0.0],
            ),
        ];
        for &(idx, section, text, vec) in rows {
            let id = format!("c{idx}");
            conn.execute(
                "INSERT INTO book_chunks_fts (seg_text, seg_context, seg_title, chunk_id, book_id)
                 VALUES (?1, '', 'Chapter', ?2, 'b1')",
                params![
                    crate::ai::grounding::segment::segment_for_fts(
                        text,
                        crate::ai::grounding::segment::SegmentMode::Index
                    ),
                    id
                ],
            )
            .unwrap();
            let fts_rowid = conn.last_insert_rowid();
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, section_title, text, snippet,
                  token_estimate, created_at, fts_rowid)
                 VALUES (?1, 'b1', ?2, ?3, 'Chapter', ?4, ?4, 80, 1, ?5)",
                params![id, idx, section, text, fts_rowid],
            )
            .unwrap();
            let blob: Vec<u8> = vec.iter().flat_map(|v| v.to_le_bytes()).collect();
            conn.execute(
                "INSERT INTO book_chunk_embeddings
                 (chunk_id, book_id, embedding, dimensions, model, source_sha256,
                  context_sha256, embed_input_sha256, created_at)
                 VALUES (?1, 'b1', ?2, 3, 'qwen3-embedding-0.6b', 'sha-b1', '', '', 1)",
                params![id, blob],
            )
            .unwrap();
        }
        drop(conn);
        (dir, db)
    }

    #[tokio::test]
    async fn adaptive_mode_skips_rewrite_on_strong_first_pass_and_triggers_on_weak_first_pass() {
        let (_dir, db) = seed_multi_chunk_book();

        // 1. Strong Round-1 (English query corroborated by both FTS and vectors, top1_fused >= 0.10):
        //    No fast model configured -> adaptive skips rewrite_query and batch embedding completely.
        let strong_env = AdaptiveTestEnv {
            fast_model: false,
            prep: TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite::default(),
            },
            adaptive_rewrite: QueryRewrite {
                translated_query: String::new(),
                keywords: "unused".to_string(),
                hyde_passage: "unused hypothetical passage for search".to_string(),
            },
            query_vec: vec![1.0, 0.0, 0.0],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        let strong_assembly = assemble_chat(
            &db,
            &strong_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "What happened outside the carriage window near Netherfield?"
                        .to_string(),
                }],
                book_id: Some("b1".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            strong_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(
            strong_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "strong first-pass retrieval must skip adaptive query rewrite"
        );
        assert_eq!(
            strong_env
                .batch_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "strong first-pass retrieval must not run batch multi-query embeddings"
        );
        assert!(
            strong_assembly
                .result
                .sources
                .iter()
                .any(|src| src.chunk_id == "c0"),
            "strong first-pass excerpts must be returned directly"
        );

        // 2. Weak Round-1 (cross-lingual Chinese query -> 0 FTS hits, flat top-5 vector plateau):
        //    Adaptive triggers standalone rewrite, embeds only extra synthetic inputs, surfaces c10,
        //    and keeps hyde_passage strictly out of api_messages.
        let hyde_sentinel = "ADAPTIVE_HYDE_SENTINEL_8842";
        let weak_env = AdaptiveTestEnv {
            fast_model: false,
            prep: TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite::default(),
            },
            adaptive_rewrite: QueryRewrite {
                translated_query: "Why did he refuse to dance?".to_string(),
                keywords: "declined dance assembly".to_string(),
                hyde_passage: format!(
                    "{hyde_sentinel} The proud gentleman declined to join the country dance."
                ),
            },
            query_vec: vec![1.0, 0.0, 0.0],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        let weak_assembly = assemble_chat(
            &db,
            &weak_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么在舞会上拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            weak_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1,
            "weak first-pass retrieval must invoke standalone adaptive rewrite once"
        );
        assert_eq!(
            weak_env
                .batch_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1,
            "adaptive Round-2 must batch-embed synthetic rewrite channels"
        );
        assert_eq!(
            weak_env
                .captured_batch_inputs
                .lock()
                .unwrap()
                .len(),
            2,
            "adaptive Round-2 must reuse Round-1 original query vector and only embed translation + HyDE"
        );
        assert!(weak_assembly
            .result
            .sources
            .iter()
            .any(|src| src.chunk_id == "c10"));
        for msg in &weak_assembly.api_messages {
            assert!(!msg.content.contains(hyde_sentinel));
        }

        // 3. Weak Round-1 + empty rewrite (timeout/error fallback) silently keeps Round-1 excerpts.
        let fallback_env = AdaptiveTestEnv {
            fast_model: false,
            prep: TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite::default(),
            },
            adaptive_rewrite: QueryRewrite::default(),
            query_vec: vec![1.0, 0.0, 0.0],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        let fallback_assembly = assemble_chat(
            &db,
            &fallback_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么在舞会上拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            fallback_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(
            fallback_env
                .batch_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        assert!(
            !fallback_assembly.result.sources.is_empty(),
            "empty adaptive rewrite fallback must preserve Round-1 excerpts"
        );

        // 4. Fast cloud model path where `prepare_turn` failed/timed out (empty rewrite):
        //    must NOT trigger a redundant second LLM call in adaptive retrieval.
        let fast_failed_env = AdaptiveTestEnv {
            fast_model: true,
            prep: TurnPreparation::default(),
            adaptive_rewrite: QueryRewrite {
                translated_query: "should not be called".to_string(),
                keywords: "unused".to_string(),
                hyde_passage: "unused".to_string(),
            },
            query_vec: vec![1.0, 0.0, 0.0],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        assemble_chat(
            &db,
            &fast_failed_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么在舞会上拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            fast_failed_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(
            fast_failed_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "failed/timed-out fast-cloud turn prep must fall back silently without a second LLM call"
        );
    }

    #[tokio::test]
    async fn hyde_passage_drives_multi_query_retrieval_from_reader_with_current_section() {
        let (_dir, db) = seed_indexed_chat_book();
        let hyde_sentinel = "READER_HYDE_SENTINEL_4019";
        let env = RecordingChatEnv::new(TurnPreparation {
            scope: Some(intent::IntentScope::Generic),
            rewrite: QueryRewrite {
                translated_query: "Why did he refuse to dance?".to_string(),
                keywords: "declined dance assembly".to_string(),
                hyde_passage: format!(
                    "{hyde_sentinel} The proud visitor declined to join the country dance."
                ),
            },
        });

        let assembly = assemble_chat(
            &db,
            &env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么在舞会上拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                book_title: Some("Pride and Prejudice".to_string()),
                book_author: Some("Jane Austen".to_string()),
                current_section_index: Some(0),
                viewport_text: Some(
                    "The rain fell steadily outside the carriage window all afternoon.".to_string(),
                ),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(assembly.result.route, "generic_retrieval");
        assert_eq!(
            env.prep_calls.load(std::sync::atomic::Ordering::SeqCst),
            1,
            "in-reader open question with current_section_index must run turn prep"
        );
        assert_eq!(env.batch_calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(assembly
            .result
            .sources
            .iter()
            .any(|src| src.chunk_id == "c2"));
        for msg in &assembly.api_messages {
            assert!(!msg.content.contains(hyde_sentinel));
        }
    }

    /// End-to-end reproduction of maple's screenshot using a real public-domain
    /// English EPUB (*Pride and Prejudice*, Foreword + early chapter + later
    /// proposal refusal + Epilogue), real `ensure_index` FTS5 indexing, iPhone
    /// BM25-only retrieval (`ai_vector_retrieval = false`), reading at Foreword
    /// (`section 0`), per-book spoiler guard OFF, and Chinese open plot
    /// questions across Turn 1 and Turn 2.
    #[tokio::test]
    async fn maple_screenshot_e2e_english_public_domain_epub_foreword_chinese_question_spoiler_off()
    {
        use std::io::Write;

        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let book_id = "pride-e2e";
        let epub_rel = "books/pride-e2e.epub";
        let epub_abs = dir.path().join(epub_rel);
        std::fs::create_dir_all(epub_abs.parent().unwrap()).unwrap();
        {
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&epub_abs).unwrap());
            let options = zip::write::SimpleFileOptions::default();
            let files = [
                ("mimetype", "application/epub+zip"),
                (
                    "META-INF/container.xml",
                    r#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
                ),
                (
                    "OEBPS/content.opf",
                    r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="2.0" unique-identifier="id"><metadata><dc:identifier id="id">pride-e2e</dc:identifier><dc:title>Pride and Prejudice</dc:title><dc:language>en</dc:language></metadata><manifest><item id="s0" href="foreword.xhtml" media-type="application/xhtml+xml"/><item id="s1" href="ch01.xhtml" media-type="application/xhtml+xml"/><item id="s2" href="ch34.xhtml" media-type="application/xhtml+xml"/><item id="s3" href="epilogue.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s0"/><itemref idref="s1"/><itemref idref="s2"/><itemref idref="s3"/></spine></package>"#,
                ),
                (
                    "OEBPS/foreword.xhtml",
                    "<html><head><title>Foreword</title></head><body><h1>Foreword</h1><p>This public-domain edition introduces Jane Austen's classic novel of manners first published in 1813. Readers encounter the Bennet household in rural Hertfordshire before the wider story unfolds.</p></body></html>",
                ),
                (
                    "OEBPS/ch01.xhtml",
                    "<html><head><title>Chapter 1</title></head><body><h1>Chapter 1</h1><p>It is a truth universally acknowledged, that a single man in possession of a good fortune, must be in want of a wife. Mrs. Bennet was eager to hear that Netherfield Park was let at last to a wealthy young gentleman.</p></body></html>",
                ),
                (
                    "OEBPS/ch34.xhtml",
                    "<html><head><title>Chapter 34</title></head><body><h1>Chapter 34</h1><p>In vain I have struggled, said Mr. Darcy as he made his ardent proposal of marriage. Elizabeth refused his proposal indignantly because she blamed his arrogance for separating Jane from Bingley and for ruining Mr. Wickham's prospects.</p></body></html>",
                ),
                (
                    "OEBPS/epilogue.xhtml",
                    "<html><head><title>Chapter 61</title></head><body><h1>Chapter 61</h1><p>After Darcy wrote his candid explanatory letter and secretly rescued Lydia from disgrace, Elizabeth overcame her prejudice. In the final chapter Elizabeth and Darcy married happily and settled together at Pemberley.</p></body></html>",
                ),
            ];
            for (name, contents) in files {
                zip.start_file(name, options).unwrap();
                zip.write_all(contents.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        }
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, language, file_path, format, source_format,
                                    render_format, source_file_path, source_sha256, status,
                                    progress, current_cfi, created_at, updated_at)
                 VALUES (?1, 'Pride and Prejudice', 'Jane Austen', 'en', ?2, 'epub', 'epub',
                         'epub', ?2, 'sha-pride-e2e', 'reading', 3, 'epubcfi(/6/2!/4/2/1:0)', 0, 0)",
                params![book_id, epub_rel],
            )
            .unwrap();
            // Simulate iPhone: BM25-only (no vectors), global spoiler guard OFF,
            // plus a legacy per-book 'on' row (which must be ignored), and
            // threshold below book tokens so retrieval runs instead of full-text.
            for (k, v) in [
                ("language", "zh"),
                ("ai_vector_retrieval", "false"),
                ("ai_full_text_threshold", "10"),
                ("ai_spoiler_guard", "false"),
                ("book_spoiler_guard_pride-e2e", "on"),
            ] {
                conn.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![k, v],
                )
                .unwrap();
            }
        }
        assert_eq!(
            grounding::index::ensure_index(&db, book_id).unwrap(),
            IndexStatus::Ready
        );
        let ready_hash = ready_index_source_hash(&db, book_id).unwrap().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO book_summaries
                     (id, book_id, scope, section_index, section_title, content, language, model,
                      source_sha256, created_at, updated_at, user_edited, updated_by_device)
                 VALUES ('sum-pride-book', ?1, 'book', NULL, NULL,
                         'Elizabeth Bennet first rejects Darcy''s arrogant proposal, then reconciles after his letter and marries him at Pemberley.',
                         'zh', 'test', ?2, 0, 0, 0, 'test')",
                params![book_id, ready_hash],
            )
            .unwrap();
        }

        // Turn 1: reading Foreword (section 0), Chinese open question about later proposal refusal.
        let turn1_env = AdaptiveTestEnv {
            fast_model: true,
            prep: TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite {
                    translated_query: "Why did Elizabeth refuse the marriage proposal?".to_string(),
                    keywords: "refused proposal arrogance marriage".to_string(),
                    hyde_passage: String::new(),
                },
            },
            adaptive_rewrite: QueryRewrite::default(),
            query_vec: vec![],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        let turn1 = assemble_chat(
            &db,
            &turn1_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "女主拒绝他的求婚的原因是什么？".to_string(),
                }],
                book_id: Some(book_id.to_string()),
                book_title: Some("Pride and Prejudice".to_string()),
                book_author: Some("Jane Austen".to_string()),
                current_chapter: Some("Foreword".to_string()),
                current_section_index: Some(0),
                current_cfi: Some("epubcfi(/6/2!/4/2/1:0)".to_string()),
                viewport_text: Some(
                    "This public-domain edition introduces Jane Austen's classic novel of manners."
                        .to_string(),
                ),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();

        assert!(!turn1.result.spoiler_guard.active);
        assert_eq!(turn1.result.route, "generic_retrieval");
        assert!(!turn1.result.index_pending);
        assert_eq!(
            turn1_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert!(
            turn1
                .result
                .sources
                .iter()
                .any(|src| src.section_index == 2),
            "must retrieve Chapter 34 proposal refusal even while reading Foreword; got: {:?}",
            turn1.result.sources
        );
        let turn1_system = turn1
            .api_messages
            .iter()
            .filter(|m| m.role.starts_with("system"))
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(turn1_system.contains("Book overview"));
        assert!(turn1_system.contains("refused his proposal indignantly"));
        assert!(!turn1_system.contains("Spoiler protection is active"));
        assert!(!turn1_system.contains("The user is asking about the current reading section"));
        assert!(!turn1_system.contains("read-section summaries"));

        // Turn 2: even if a prior turn had been `current_section` in Foreword,
        // asking a fresh open plot question breaks out to `generic_retrieval`
        // and retrieves the final chapter.
        let turn2_env = AdaptiveTestEnv {
            fast_model: true,
            prep: TurnPreparation {
                scope: Some(intent::IntentScope::Generic),
                rewrite: QueryRewrite {
                    translated_query: "Did they reconcile and marry at Pemberley?".to_string(),
                    keywords: "letter married Pemberley".to_string(),
                    hyde_passage: String::new(),
                },
            },
            adaptive_rewrite: QueryRewrite::default(),
            query_vec: vec![],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };
        let turn2 = assemble_chat(
            &db,
            &turn2_env,
            ChatEnvelope {
                messages: vec![
                    ChatMessage {
                        role: "user".to_string(),
                        content: "本章讲了什么？".to_string(),
                    },
                    ChatMessage {
                        role: "assistant".to_string(),
                        content: "前言介绍了这本小说的背景。".to_string(),
                    },
                    ChatMessage {
                        role: "user".to_string(),
                        content: "她收到信之后态度改变了吗？他们最终结婚了吗？".to_string(),
                    },
                ],
                book_id: Some(book_id.to_string()),
                book_title: Some("Pride and Prejudice".to_string()),
                book_author: Some("Jane Austen".to_string()),
                current_chapter: Some("Foreword".to_string()),
                current_section_index: Some(0),
                previous_route: Some("current_section".to_string()),
                previous_section_index: Some(0),
                previous_section_end_index: Some(0),
                previous_source_hash: Some(ready_hash),
                current_cfi: Some("epubcfi(/6/2!/4/2/1:0)".to_string()),
                viewport_text: Some(
                    "This public-domain edition introduces Jane Austen's classic novel of manners."
                        .to_string(),
                ),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(turn2.result.route, "generic_retrieval");
        assert_eq!(
            turn2_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert!(
            turn2
                .result
                .sources
                .iter()
                .any(|src| src.section_index == 3),
            "Turn 2 must break out of Foreword and retrieve Epilogue; got: {:?}",
            turn2.result.sources
        );
        let turn2_system = turn2
            .api_messages
            .iter()
            .filter(|m| m.role.starts_with("system"))
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(turn2_system.contains("married happily and settled together at Pemberley"));
        assert!(turn2_system.contains("Spoiler protection is currently off for this turn"));
    }

    #[tokio::test]
    async fn whole_book_explicit_scope_rewrites_cross_lingual_bm25_query_on_iphone() {
        let (_dir, db) = seed_indexed_chat_book();
        // Simulate iPhone: BM25-only (no vectors) and no book summaries.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES ('ai_vector_retrieval', 'false')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .unwrap();

        let make_env = |fast_model: bool| AdaptiveTestEnv {
            fast_model,
            prep: TurnPreparation::default(),
            adaptive_rewrite: QueryRewrite {
                translated_query: "Why did the gentleman refuse to join the dance?".to_string(),
                keywords: "declined country dance assembly".to_string(),
                hyde_passage: String::new(),
            },
            query_vec: vec![],
            prep_calls: std::sync::atomic::AtomicUsize::new(0),
            rewrite_calls: std::sync::atomic::AtomicUsize::new(0),
            batch_calls: std::sync::atomic::AtomicUsize::new(0),
            captured_batch_inputs: std::sync::Mutex::new(Vec::new()),
        };

        // 1. Fast cloud model + manual scope_override="book" runs standalone rewrite upfront.
        let fast_env = make_env(true);
        let fast_out = assemble_chat(
            &db,
            &fast_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                scope_override: Some("book".to_string()),
                current_section_index: Some(0),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(fast_out.result.route, "whole_book");
        assert_eq!(
            fast_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        assert_eq!(
            fast_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert!(fast_out
            .result
            .sources
            .iter()
            .any(|src| src.chunk_id == "c2"));

        // 2. Slow/local model + keyword WholeBook ("这本书里...") runs adaptive rewrite on 0-hit Round-1.
        let slow_env = make_env(false);
        let slow_out = assemble_chat(
            &db,
            &slow_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "这本书里他为什么拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                current_section_index: Some(0),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(slow_out.result.route, "whole_book");
        assert_eq!(
            slow_env
                .prep_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        assert_eq!(
            slow_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert!(slow_out
            .result
            .sources
            .iter()
            .any(|src| src.chunk_id == "c2"));

        // 3. Short book (`use_full_text == true`): skips rewrite completely.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES ('ai_full_text_threshold', '30000')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .unwrap();
        let short_env = make_env(true);
        let short_out = assemble_chat(
            &db,
            &short_env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "他为什么拒绝跳舞？".to_string(),
                }],
                book_id: Some("b1".to_string()),
                scope_override: Some("book".to_string()),
                current_section_index: Some(0),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(short_out.result.route, "whole_book");
        assert_eq!(
            short_env
                .rewrite_calls
                .load(std::sync::atomic::Ordering::SeqCst),
            0,
            "full-text whole-book turns need no query rewrite"
        );
    }

    #[tokio::test]
    async fn generic_missing_index_reports_index_pending_and_honest_prompt() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, language, file_path, format, render_format,
                                    source_sha256, status, progress, created_at, updated_at)
                 VALUES ('unindexed', 'Pride and Prejudice', 'Jane Austen', 'en', '/tmp/u.epub',
                         'epub', 'epub', 'sha-u', 'reading', 5, 0, 0)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('ai_spoiler_guard', 'false')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .unwrap();
        }
        let env = RecordingChatEnv::new(TurnPreparation::default());
        let off = assemble_chat(
            &db,
            &env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "主角拒绝她的求婚的原因".to_string(),
                }],
                book_id: Some("unindexed".to_string()),
                current_section_index: Some(0),
                viewport_text: Some("Foreword paragraph.".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();

        assert_eq!(off.result.route, "generic_retrieval");
        assert!(off.result.index_pending);
        assert!(off.result.sources.is_empty());
        let off_sys = off
            .api_messages
            .iter()
            .filter(|m| m.role.starts_with("system"))
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(off_sys.contains("full-text search index is not ready yet"));
        assert!(off_sys.contains("draw on your own knowledge of this book"));
        assert!(!off_sys.contains("read-section summaries"));

        // With spoiler guard ON, must still flag index_pending and forbid own knowledge.
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES ('ai_spoiler_guard', 'true')
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [],
            )
            .unwrap();
        let on = assemble_chat(
            &db,
            &env,
            ChatEnvelope {
                messages: vec![ChatMessage {
                    role: "user".to_string(),
                    content: "主角拒绝她的求婚的原因".to_string(),
                }],
                book_id: Some("unindexed".to_string()),
                current_section_index: Some(0),
                viewport_text: Some("Foreword paragraph.".to_string()),
                ..ChatEnvelope::default()
            },
        )
        .await
        .unwrap();
        assert!(on.result.index_pending);
        let on_sys = on
            .api_messages
            .iter()
            .filter(|m| m.role.starts_with("system"))
            .map(|m| m.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(on_sys.contains("Spoiler protection is active"));
        assert!(!on_sys.contains("draw on your own knowledge of this book"));
    }
}
