//! `ai_explain` — the passage-level explanation command and its prompt.

use tauri::{AppHandle, State};

use super::context::learner::LearnerSettings;
use super::learning_card::{
    append_reading_assist_rule, validate_reading_assist_replacements, ReadingAssistReplacements,
};
use super::prompt::{book_reference_block, sentences_explanation_strategy};
use super::stream::{ensure_stream_credentials_ready, spawn_routed_stream};
use super::ChatMessage;
use crate::db::Db;
use crate::error::AppResult;
use crate::secrets::Secrets;

/// Build the system prompt for sentence/passage explanation.
///
/// Brevity is enforced by the prompt itself (2–3 sentences, no preamble) —
/// deliberately no `max_tokens` cap, which would truncate mid-sentence.
/// Unlike `ai_lookup`, there is no translation-gloss branch: that is a
/// word-level concept and makes no sense for a whole passage. The only
/// language handling comes from the shared explanation mode and CEFR level.
fn explain_system_prompt(explanation_mode: &str, cefr: &str, explanation_style: &str) -> String {
    format!(
        "{}\n\nYou are a reading assistant embedded in an ebook reader. The user selected a sentence or passage and wants to understand it in context.\n\nIn 2–3 sentences, explain what it means and why it matters here — clarify any difficult phrasing, allusion, or tone. Be direct and concise. Do not restate the passage, add headers or labels, or pad with preamble. Plain prose only — no headings, lists, tables, or block quotes. You may put a short language form under discussion in `backticks`, and may wrap the one phrase that unlocks the passage in ==double equal signs==; both optional, at most once or twice.",
        sentences_explanation_strategy(explanation_mode, cefr, explanation_style),
    )
}

/// What the reader's side sends to explain one passage.
pub(super) struct ExplainInput<'a> {
    pub passage: &'a str,
    pub surrounding: Option<&'a str>,
    pub book_title: Option<&'a str>,
    pub book_author: Option<&'a str>,
    pub chapter: Option<&'a str>,
    pub weave_replacements: Option<&'a ReadingAssistReplacements>,
}

/// The messages `ai_explain` sends. Reads the reader's settings and profile;
/// no network. The AI eval runs this too (`context/eval.rs`).
pub(super) fn assemble_explain(db: &Db, input: &ExplainInput<'_>) -> Vec<ChatMessage> {
    let learner = LearnerSettings::load(db);
    let mut user_content = format!("Passage: \"{}\"", input.passage);
    if let Some(ctx) = input.surrounding {
        if !ctx.is_empty() && ctx != input.passage {
            user_content.push_str(&format!("\nSurrounding text: \"{}\"", ctx));
        }
    }
    let mut system_prompt =
        explain_system_prompt(&learner.explanation_mode, &learner.cefr, &learner.style);
    if let Some(reference) =
        book_reference_block(input.book_title, input.book_author, input.chapter)
    {
        system_prompt.push_str("\n\n");
        system_prompt.push_str(&reference);
    }
    // The same rule as a discussion turn with a passage attached: the reader
    // asked about a passage, so who they are shapes the answer.
    if let Some(profile) =
        crate::commands::profile::injection_block(db, &learner.language).unwrap_or(None)
    {
        // The block opens with its own blank line.
        system_prompt.push_str(&profile);
    }
    if let Some(replacements) =
        append_reading_assist_rule(&mut system_prompt, input.weave_replacements)
    {
        replacements.append_reference(&mut user_content);
    }
    vec![
        ChatMessage {
            role: "system".to_string(),
            content: system_prompt,
        },
        ChatMessage {
            role: "user".to_string(),
            content: user_content,
        },
    ]
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn ai_explain(
    passage: String,
    surrounding: Option<String>,
    book_title: Option<String>,
    book_author: Option<String>,
    chapter: Option<String>,
    weave_replacements: Option<ReadingAssistReplacements>,
    request_id: String,
    // `true` only when the user asked again after a failure, so the router may
    // look past a cooldown it recorded itself.
    retry: Option<bool>,
    app: AppHandle,
    db: State<'_, Db>,
    secrets: State<'_, Secrets>,
) -> AppResult<()> {
    if let Some(replacements) = weave_replacements.as_ref() {
        validate_reading_assist_replacements(replacements)?;
    }
    let messages = assemble_explain(
        &db,
        &ExplainInput {
            passage: &passage,
            surrounding: surrounding.as_deref(),
            book_title: book_title.as_deref(),
            book_author: book_author.as_deref(),
            chapter: chapter.as_deref(),
            weave_replacements: weave_replacements.as_ref(),
        },
    );

    let event_name = format!("ai-lookup-chunk-{}", request_id);

    ensure_stream_credentials_ready(&db, &secrets)?;
    spawn_routed_stream(
        app,
        db.inner().clone(),
        secrets.inner().clone(),
        messages,
        event_name,
        None,
        crate::ai::router::AiRequestPurpose::Utility,
        crate::ai::router::retry_mode(retry),
        request_id,
        "user",
        "explain",
        false,
    );

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explain_prompt_asks_for_brevity_and_no_headers() {
        let p = explain_system_prompt("english_by_level", "B1", "thorough");
        assert!(p.contains("2–3 sentences"), "must request a short answer");
        assert!(
            p.contains("headers or labels"),
            "must forbid headers/labels"
        );
        assert!(p.contains("in context"), "must be context-aware");
    }

    #[test]
    fn explain_prompt_english_emits_english_directive() {
        let p = explain_system_prompt("english_by_level", "A2", "thorough");
        assert!(p.contains("Write explanations in English at CEFR A2."));
    }

    #[test]
    fn chinese_mode_explains_in_chinese() {
        let prompt = explain_system_prompt("chinese", "B2", "thorough");
        assert!(prompt.starts_with("Write explanations in clear Chinese (Simplified)."));
    }

    #[test]
    fn explain_prompt_never_has_translation_gloss() {
        // The word-level "brief translation of the word/phrase" preamble from
        // ai_lookup must not leak into the passage-level explain prompt.
        for mode in ["english_by_level", "chinese", "adaptive_bilingual"] {
            let p = explain_system_prompt(mode, "B1", "thorough");
            assert!(
                !p.to_lowercase().contains("translation of the"),
                "explain must not carry ai_lookup's word-gloss logic (mode={mode})"
            );
        }
    }

    fn library(settings: &[(&str, &str)]) -> (tempfile::TempDir, Db) {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            for (key, value) in settings {
                conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                    rusqlite::params![key, value],
                )
                .unwrap();
            }
        }
        (dir, db)
    }

    #[test]
    fn explain_prompt_never_mentions_card_fields() {
        for mode in ["english_by_level", "chinese", "adaptive_bilingual"] {
            for level in ["A1", "B1", "B2", "C1", "C2"] {
                for style in ["thorough", "essential"] {
                    let p = explain_system_prompt(mode, level, style);
                    for word in ["details", "module", "target_translation"] {
                        assert!(!p.contains(word), "{mode}/{level}/{style}: {word}");
                    }
                    assert!(p.contains("One point per sentence."));
                }
            }
        }
    }

    #[test]
    fn explain_reads_the_learner_settings_and_profile() {
        let (_dir, db) = library(&[
            ("explanation_mode", "english_by_level"),
            ("cefr_level", "C1"),
            ("explanation_style", "essential"),
            ("language", "zh-CN"),
            (
                "profile.user_text",
                "I read Victorian novels for the atmosphere.",
            ),
        ]);
        let messages = assemble_explain(
            &db,
            &ExplainInput {
                passage: "a sense of insufferable gloom",
                surrounding: Some(
                    "With the first glimpse, a sense of insufferable gloom pervaded my spirit.",
                ),
                book_title: Some("The House of Usher"),
                book_author: Some("Edgar Allan Poe"),
                chapter: Some("Chapter 1"),
                weave_replacements: None,
            },
        );
        let system = &messages[0].content;
        assert!(system.contains("Write explanations in English at CEFR C1."));
        assert!(system.contains("Explanation style: essential."));
        assert!(system.contains("Edgar Allan Poe"));
        assert!(system.contains("I read Victorian novels for the atmosphere."));
        assert!(messages[1]
            .content
            .contains("Surrounding text: \"With the first glimpse"));
    }

    #[test]
    fn explain_leaves_the_profile_out_when_it_is_off() {
        let (_dir, db) = library(&[
            (
                "profile.user_text",
                "I read Victorian novels for the atmosphere.",
            ),
            ("profile.enabled", "false"),
        ]);
        let messages = assemble_explain(
            &db,
            &ExplainInput {
                passage: "gloom",
                surrounding: None,
                book_title: None,
                book_author: None,
                chapter: None,
                weave_replacements: None,
            },
        );
        assert!(!messages[0].content.contains("Victorian"));
    }

    #[test]
    fn explain_keeps_sentence_mapping_outside_the_selected_word() {
        let (_dir, db) = library(&[]);
        let input = ExplainInput {
            passage: "period",
            surrounding: None,
            book_title: None,
            book_author: None,
            chapter: None,
            weave_replacements: None,
        };
        let plain = assemble_explain(&db, &input);
        assert_eq!(plain[1].content, r#"Passage: "period""#);
        let data = ReadingAssistReplacements {
            pairs: vec![super::super::learning_card::LearningCardReplacement {
                english: "Each period lasts 10,800 years.".into(),
                original: "每會該一萬八百歲。".into(),
                kind: "sentence".into(),
                selected: Some("period".into()),
            }],
            order: vec![[0, 1]],
            omitted_occurrence_count: 0,
        };
        let mapped = assemble_explain(
            &db,
            &ExplainInput {
                weave_replacements: Some(&data),
                ..input
            },
        );
        let rule = super::super::learning_card::READING_ASSIST_SOURCE_RULE;
        let schema = super::super::learning_card::READING_ASSIST_FORMAT;
        assert_eq!(
            mapped[0].content,
            format!("{}\n\n{rule}{schema}", plain[0].content)
        );
        assert!(mapped[1].content.starts_with(&plain[1].content));
        assert!(mapped[1].content.contains("每會該一萬八百歲。"));
        assert!(mapped[1]
            .content
            .contains("Each period lasts 10,800 years."));
    }
}
