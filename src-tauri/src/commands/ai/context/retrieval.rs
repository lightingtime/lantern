//! Retrieval for a question about the book, shared by chat and X-Ray: resolve
//! the names in it (taught and automatic aliases, under the reading cutoff),
//! then search the index — hybrid when the book has vectors, BM25 otherwise —
//! or, when the caller decided the whole book fits, take all of it.

use super::super::chat::retrieval_queries;
use super::chat::ChatEnv;
use crate::ai::grounding::{
    self,
    aliases::AliasResolution,
    query_rewrite::{
        AntiLeakageContext, FirstPassRetrievalSignal, QueryRewrite, WeightedQueryVector,
    },
    retrieve::SpoilerCutoff,
    RetrievedChunk,
};
use crate::db::Db;
use crate::error::{AppError, AppResult};

/// Owned book metadata enabling adaptive Round-2 book-blind query rewriting
/// when no fast cloud model is configured and Round-1 retrieval proves weak.
/// Never passed into the rewrite prompt — used strictly for target language
/// selection and post-generation anti-leakage scrubbing.
#[derive(Debug, Clone, Default)]
pub(in crate::commands::ai) struct AdaptiveRewriteConfig {
    pub book_lang: Option<String>,
    pub book_title: Option<String>,
    pub book_author: Option<String>,
}

/// How one question is searched.
#[derive(Debug, Clone)]
pub(in crate::commands::ai) struct RetrievalPlan {
    /// Token budget for the excerpts.
    pub budget: usize,
    /// Reading-protection cutoff; `None` searches the whole book.
    pub cutoff: Option<SpoilerCutoff>,
    /// The reader turned vector retrieval on (`ai_vector_retrieval`).
    pub vector_enabled: bool,
    /// Inject the whole book (up to the cutoff) instead of searching.
    pub full_text: bool,
    /// Optional upfront book-blind `T+K+H` query rewrite (fast cloud model path).
    /// `None` or empty keeps Round-1 on the single-query path.
    pub rewrite: Option<QueryRewrite>,
    /// When `Some` and `rewrite` is absent, runs Round-1 retrieval on the
    /// original question first and invokes a standalone book-blind rewrite
    /// only if Round-1 proves weak (`is_first_pass_retrieval_weak`).
    pub adaptive_rewrite: Option<AdaptiveRewriteConfig>,
    /// AI-written words the question is about. They widen the search only:
    /// names in them are never disclosed as the reader's own.
    pub quoted_reply: Option<String>,
}

/// Find the excerpts that answer `question`, and who its names were taken to
/// mean. `on_aliases` hears the resolution as soon as it is known and again if
/// description matching (which needs the query vector) adds to it, so a
/// caller can tell the reader before the search finishes.
pub(in crate::commands::ai) async fn retrieve_for_question<E: ChatEnv>(
    db: &Db,
    env: &E,
    book_id: &str,
    question: &str,
    plan: RetrievalPlan,
    on_aliases: &mut (dyn FnMut(&AliasResolution) + Send),
) -> AppResult<(Vec<RetrievedChunk>, AliasResolution)> {
    let RetrievalPlan {
        budget,
        cutoff,
        vector_enabled,
        full_text,
        rewrite,
        adaptive_rewrite,
        quoted_reply,
    } = plan;
    let with_quote = |query: String| match quoted_reply.as_deref() {
        Some(quoted) => format!("{query} {quoted}"),
        None => query,
    };
    let active_rewrite = rewrite.filter(|rw| !rw.is_empty());
    // Zero-model-call, so it runs whatever strategy this turn uses: the reader
    // gets the same "who did you mean" disclosure either way (only the lexical
    // arm below ever consults it).
    let mut alias_resolution = {
        let conn = db.reader();
        grounding::aliases::resolve_with_cutoff(&conn, book_id, question, cutoff)?
    };
    on_aliases(&alias_resolution);
    let (vector_query, lexical_query) = retrieval_queries(question, &alias_resolution);
    let vector_query = with_quote(vector_query);
    let mut lexical_query = with_quote(lexical_query);
    let (query_vector, weighted_vectors) = if vector_enabled && !full_text {
        let batch_inputs = active_rewrite
            .as_ref()
            .map(|rw| rw.vector_inputs(&vector_query))
            .filter(|inputs| inputs.len() > 1);
        if let Some(inputs) = batch_inputs {
            (None, env.query_embeddings_batch(book_id, inputs).await)
        } else {
            (
                env.query_embedding(book_id, vector_query.clone()).await,
                None,
            )
        }
    } else {
        if !full_text {
            env.maybe_upgrade_context_lines(book_id);
        }
        (None, None)
    };
    // Pass two. `kind = 'description'` rows ("那个爱占小便宜的牧师") cannot be
    // found by the substring scan above, so they are matched by cosine
    // similarity — only possible once the query vector exists. When there is
    // no vector (full text, vector retrieval off, an unembedded book, a failed
    // embedding call) description matching does not happen this turn; it is
    // never worth a second network call.
    let primary_vector = query_vector.as_deref().or_else(|| {
        weighted_vectors
            .as_ref()
            .and_then(|vectors| vectors.first())
            .map(|first| first.vector.as_slice())
    });
    let matched_descriptions = match primary_vector {
        // The vector holds the AI's quoted words too: a description only the
        // answer used must not be disclosed as someone the reader named.
        Some(vector) if quoted_reply.is_none() => {
            let conn = db.reader();
            grounding::aliases::resolve_descriptions_with_cutoff(
                &conn,
                book_id,
                vector,
                &mut alias_resolution,
                cutoff,
            )
            .unwrap_or_else(|error| {
                log::warn!("description alias resolution failed: {error}");
                false
            })
        }
        _ => false,
    };
    if matched_descriptions {
        // Pass two only adds canonicals, so the lexical query is recomputed by
        // the same rule. `vector_query` is not: the embedding is already made,
        // and by `retrieval_queries`' contract it was never the expansion.
        lexical_query = with_quote(retrieval_queries(question, &alias_resolution).1);
        on_aliases(&alias_resolution);
    }
    let (effective_lexical_query, lexical_weight) = match active_rewrite.as_ref() {
        Some(rw) => (rw.fts_query_text(&lexical_query), rw.lexical_weight()),
        None => (
            lexical_query.clone(),
            grounding::query_rewrite::WEIGHT_LEXICAL,
        ),
    };
    let round1_db = db.clone();
    let round1_book_id = book_id.to_string();
    let round1_query_vector = query_vector.clone();
    let (mut excerpts, first_pass_signal) = tauri::async_runtime::spawn_blocking(move || {
        if !full_text {
            grounding::index::ensure_book_fts_current(&round1_db, &round1_book_id)?;
        }
        let conn = round1_db.reader();
        if full_text {
            return Ok::<(Vec<RetrievedChunk>, Option<FirstPassRetrievalSignal>), AppError>((
                grounding::retrieve::retrieve_all(&conn, &round1_book_id, cutoff)?,
                None,
            ));
        }
        if let Some(weighted_vectors) = weighted_vectors {
            match grounding::query_rewrite::hybrid_retrieve_multi_with_lexical_weight(
                &conn,
                &round1_book_id,
                &effective_lexical_query,
                lexical_weight,
                &weighted_vectors,
                budget,
                cutoff,
            ) {
                Ok(excerpts) => return Ok((excerpts, None)),
                Err(error) => {
                    log::warn!("grounding multi-query retrieval failed, using BM25: {error}");
                }
            }
        } else if let Some(query_vector) = round1_query_vector {
            match grounding::vector::hybrid_retrieve_with_signal(
                &conn,
                &round1_book_id,
                &effective_lexical_query,
                &query_vector,
                budget,
                cutoff,
            ) {
                Ok((excerpts, signal)) => return Ok((excerpts, Some(signal))),
                Err(error) => {
                    log::warn!("grounding hybrid retrieval failed, using BM25: {error}");
                }
            }
        }
        let lexical = grounding::retrieve::lexical_ranks_with_limit(
            &conn,
            &round1_book_id,
            &effective_lexical_query,
            grounding::CHAT_RETRIEVAL_MAX_HITS,
            cutoff,
        )?;
        let signal = grounding::query_rewrite::first_pass_signal(&lexical, &[]);
        let excerpts = grounding::retrieve::retrieve_ranked_with_neighbors(
            &conn,
            &round1_book_id,
            &lexical,
            budget,
            cutoff,
            grounding::CHAT_NEIGHBOR_EXPAND_TOP_N,
        )?;
        Ok((excerpts, Some(signal)))
    })
    .await
    .map_err(|error| AppError::Other(error.to_string()))??;

    // Adaptive fallback when no fast cloud model was configured: invoke a
    // standalone book-blind rewrite ONLY when Round-1 retrieval was weak, then
    // re-rank with Multi-Query RRF reusing Round-1's original query embedding.
    if active_rewrite.is_none() && !full_text {
        if let (Some(adaptive_cfg), Some(signal)) = (adaptive_rewrite, first_pass_signal) {
            if grounding::query_rewrite::is_first_pass_retrieval_weak(signal) {
                let anti_leakage = AntiLeakageContext {
                    book_title: adaptive_cfg.book_title.as_deref(),
                    book_author: adaptive_cfg.book_author.as_deref(),
                    forbidden_terms: &[],
                };
                let rewrite = env
                    .rewrite_query(question, adaptive_cfg.book_lang.as_deref(), &anti_leakage)
                    .await;
                if !rewrite.is_empty() {
                    let rw_lexical_query = rewrite.fts_query_text(&lexical_query);
                    let rw_lexical_weight = rewrite.lexical_weight();
                    let round2_vectors = if let Some(orig_vector) = query_vector {
                        let extra_inputs = rewrite.extra_vector_inputs();
                        let extra_vectors = if extra_inputs.is_empty() {
                            None
                        } else {
                            env.query_embeddings_batch(book_id, extra_inputs).await
                        };
                        let mut combined =
                            Vec::with_capacity(1 + extra_vectors.as_ref().map_or(0, Vec::len));
                        combined.push(WeightedQueryVector {
                            vector: orig_vector,
                            weight: if extra_vectors.as_ref().is_some_and(|v| !v.is_empty()) {
                                rewrite.original_vector_weight()
                            } else {
                                1.0
                            },
                        });
                        if let Some(extra) = extra_vectors {
                            combined.extend(extra);
                        }
                        Some(combined)
                    } else {
                        None
                    };
                    let round2_db = db.clone();
                    let round2_book_id = book_id.to_string();
                    let round2 = tauri::async_runtime::spawn_blocking(move || {
                        let conn = round2_db.reader();
                        if let Some(weighted_vectors) = round2_vectors {
                            grounding::query_rewrite::hybrid_retrieve_multi_with_lexical_weight(
                                &conn,
                                &round2_book_id,
                                &rw_lexical_query,
                                rw_lexical_weight,
                                &weighted_vectors,
                                budget,
                                cutoff,
                            )
                        } else {
                            grounding::retrieve::retrieve_with_policy(
                                &conn,
                                &round2_book_id,
                                &rw_lexical_query,
                                grounding::CHAT_RETRIEVAL_MAX_HITS,
                                budget,
                                cutoff,
                                grounding::CHAT_NEIGHBOR_EXPAND_TOP_N,
                            )
                        }
                    })
                    .await
                    .map_err(|error| AppError::Other(error.to_string()))?;
                    match round2 {
                        Ok(next) if !next.is_empty() => excerpts = next,
                        Ok(_) => {}
                        Err(error) => {
                            log::warn!(
                                "adaptive second-pass retrieval failed, keeping first-pass results: {error}"
                            );
                        }
                    }
                }
            }
        }
    }
    Ok((excerpts, alias_resolution))
}

#[cfg(test)]
mod tests {
    use std::future::Future;

    use rusqlite::params;

    use super::*;
    use crate::ai::grounding::query_rewrite::AntiLeakageContext;
    use crate::ai::grounding::segment::{segment_for_fts, SegmentMode};
    use crate::commands::ai::chat::AliasDisclosurePayload;
    use crate::commands::ai::intent::TurnPreparation;

    /// No network; `0` is what the embedding model answers, when it does.
    #[derive(Default)]
    struct Offline(Option<Vec<f32>>);

    impl ChatEnv for Offline {
        fn prepare_turn(
            &self,
            _: &str,
            _: Option<&str>,
            _: &AntiLeakageContext<'_>,
        ) -> impl Future<Output = TurnPreparation> + Send {
            std::future::ready(TurnPreparation::default())
        }
        fn query_embedding(
            &self,
            _: &str,
            _: String,
        ) -> impl Future<Output = Option<Vec<f32>>> + Send {
            std::future::ready(self.0.clone())
        }
        fn alias_disclosed(&self, _: &AliasDisclosurePayload) {}
        fn grounding_status(&self, _: &str) {}
        fn schedule_index(&self, _: &str) {}
    }

    fn library() -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, render_format,
                                    progress, created_at, updated_at)
                 VALUES ('b1', 'Pride and Prejudice', 'Jane Austen', '/tmp/b1', 'epub', 'epub',
                         0, 0, 0)",
                [],
            )
            .unwrap();
            // Leave a chunk gap between c0 and the unrelated chunk so
            // `retrieve_ranked`'s ±1 same-section neighbor merge keeps c0
            // separate while `full_text` still sees both section-0 chunks.
            for (index, section, text) in [
                (0, 0, "Mr. Darcy walked into the room and said nothing."),
                (2, 0, "The weather at Netherfield was fine."),
                (3, 3, "Mr. Darcy wrote a long letter."),
            ] {
                let id = format!("c{index}");
                conn.execute(
                    "INSERT INTO book_chunks_fts (seg_text, seg_context, chunk_id, book_id)
                     VALUES (?1, '', ?2, 'b1')",
                    params![segment_for_fts(text, SegmentMode::Index), id],
                )
                .unwrap();
                let fts_rowid = conn.last_insert_rowid();
                conn.execute(
                    "INSERT INTO book_chunks
                         (id, book_id, chunk_index, section_index, section_title, text, snippet,
                          token_estimate, created_at, fts_rowid)
                     VALUES (?1, 'b1', ?2, ?3, 'Chapter', ?4, ?4, 20, 0, ?5)",
                    params![id, index, section, text, fts_rowid],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO book_person_aliases
                     (id, book_id, canonical, alias, source, mentions, created_at)
                 VALUES ('a1', 'b1', 'Mr. Darcy', '达西', 'user', 2, 0)",
                [],
            )
            .unwrap();
        }
        (dir, db)
    }

    fn plan(cutoff: Option<SpoilerCutoff>) -> RetrievalPlan {
        RetrievalPlan {
            budget: grounding::RETRIEVAL_BUDGET_TOKENS,
            cutoff,
            vector_enabled: true,
            full_text: false,
            rewrite: None,
            adaptive_rewrite: None,
            quoted_reply: None,
        }
    }

    #[test]
    fn a_name_from_the_alias_table_finds_the_person_under_the_cutoff() {
        let (_dir, db) = library();
        let mut heard = 0;
        let (excerpts, resolution) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline::default(),
            "b1",
            "达西",
            plan(Some(SpoilerCutoff::Section(0))),
            &mut |_| heard += 1,
        ))
        .unwrap();
        assert_eq!(heard, 1);
        assert!(resolution.expanded_query.contains("Mr. Darcy"));
        let texts: Vec<&str> = excerpts.iter().map(|chunk| chunk.text.as_str()).collect();
        assert!(texts.contains(&"Mr. Darcy walked into the room and said nothing."));
        assert!(
            !texts.contains(&"Mr. Darcy wrote a long letter."),
            "{texts:?}"
        );
    }

    #[test]
    fn quoted_words_widen_the_search_but_not_the_names_or_the_cutoff() {
        let (_dir, db) = library();
        let search = |quoted_reply: Option<&str>| {
            tauri::async_runtime::block_on(retrieve_for_question(
                &db,
                &Offline::default(),
                "b1",
                "为什么这么说？",
                RetrievalPlan {
                    quoted_reply: quoted_reply.map(str::to_string),
                    ..plan(Some(SpoilerCutoff::Section(0)))
                },
                &mut |_| {},
            ))
            .unwrap()
        };
        assert!(search(None).0.is_empty());
        let (excerpts, resolution) = search(Some("Darcy walked in, then wrote a letter. 达西"));
        let texts: Vec<&str> = excerpts.iter().map(|chunk| chunk.text.as_str()).collect();
        assert!(texts.contains(&"Mr. Darcy walked into the room and said nothing."));
        assert!(!texts.contains(&"Mr. Darcy wrote a long letter."));
        assert!(resolution.matched.is_empty());
    }

    #[test]
    fn a_description_only_the_quoted_answer_used_is_not_disclosed() {
        let (_dir, db) = library();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO book_person_aliases
                     (id, book_id, canonical, alias, source, mentions, created_at, kind)
                 VALUES ('d1', 'b1', 'Mr. Collins', '那个总在拍马屁的牧师', 'user', 2, 0, 'description')",
                [],
            )
            .unwrap();
            grounding::vector::ensure_alias_vector_table(&conn, 4).unwrap();
            conn.execute(
                "INSERT INTO book_alias_vectors (alias_id, book_id, embedding)
                 VALUES ('d1', 'b1', '[1.0, 0.0, 0.0, 0.0]')",
                [],
            )
            .unwrap();
        }
        let matched = |quoted_reply: Option<&str>| {
            tauri::async_runtime::block_on(retrieve_for_question(
                &db,
                &Offline(Some(vec![1.0, 0.0, 0.0, 0.0])),
                "b1",
                "为什么这么说？",
                RetrievalPlan {
                    quoted_reply: quoted_reply.map(str::to_string),
                    ..plan(None)
                },
                &mut |_| {},
            ))
            .unwrap()
            .1
            .matched
            .len()
        };
        assert_eq!(matched(None), 1);
        assert_eq!(matched(Some("那个总在拍马屁的牧师")), 0);
    }

    #[test]
    fn full_text_takes_the_whole_book_up_to_the_cutoff() {
        let (_dir, db) = library();
        let (excerpts, _) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline::default(),
            "b1",
            "anything",
            RetrievalPlan {
                full_text: true,
                ..plan(Some(SpoilerCutoff::Section(0)))
            },
            &mut |_| {},
        ))
        .unwrap();
        assert_eq!(excerpts.len(), 2);
    }

    #[test]
    fn post_migration_question_rebuilds_only_queried_book_before_background_fts_finishes() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (id, title) in [("b1", "Pride and Prejudice"), ("b2", "Frankenstein")] {
                conn.execute(
                    "INSERT INTO books (id, title, author, file_path, format, render_format,
                                        progress, created_at, updated_at)
                     VALUES (?1, ?2, 'Author', '/tmp/book', 'epub', 'epub', 0, 0, 0)",
                    params![id, title],
                )
                .unwrap();
            }
            // Simulate an upgraded DB right after migration 095: `book_chunks_fts`
            // is empty, `fts_rowid` is NULL, `fts_rebuild_state` is empty, and
            // `book_chunks` retains its paid `context_line` values.
            conn.execute(
                "INSERT INTO book_chunks
                     (id, book_id, chunk_index, section_index, section_title, text, snippet,
                      token_estimate, created_at, context_line, fts_rowid)
                 VALUES
                 ('c1', 'b1', 0, 0, 'Chapter 1',
                  'He was walking through the gardens of Pemberley.', 'He was walking', 20, 0,
                  'Mr. Darcy reflecting on Elizabeth''s refusal', NULL),
                 ('c2', 'b2', 0, 0, 'Chapter 1',
                  'The monster vanished across the frozen glacier.', 'The monster', 20, 0,
                  'Victor Frankenstein chasing his creation', NULL)",
                [],
            )
            .unwrap();
            conn.execute("DELETE FROM book_chunks_fts", []).unwrap();
            conn.execute("DELETE FROM fts_rebuild_state", []).unwrap();
        }

        // Question arrives before the background whole-library rebuild finishes:
        // must not return 0 hits, and must rebuild only `b1` (leaving `b2` for
        // the background job).
        let (excerpts, _) = tauri::async_runtime::block_on(retrieve_for_question(
            &db,
            &Offline::default(),
            "b1",
            "Darcy’s Pemberley",
            plan(None),
            &mut |_| {},
        ))
        .unwrap();
        assert_eq!(excerpts.len(), 1);
        assert_eq!(excerpts[0].chunk_id, "c1");

        let conn = db.reader();
        let b1_fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = 'b1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let b2_fts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM book_chunks_fts WHERE book_id = 'b2'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let preserved_ctx: Option<String> = conn
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'c1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(b1_fts, 1);
        assert_eq!(
            b2_fts, 0,
            "foreground retrieval must rebuild only the queried book, not block on the whole library"
        );
        assert_eq!(
            preserved_ctx.as_deref(),
            Some("Mr. Darcy reflecting on Elizabeth's refusal")
        );
    }
}
