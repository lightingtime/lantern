use futures::StreamExt;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Runtime};

use crate::ai::chunk_sink::emit_chunk;
use crate::commands::ai::{AiStreamChunk, ChatMessage};
use crate::error::{AppError, AppResult};

const MIN_CACHEABLE_STABLE_TOKENS: usize = 1_024;

/// How Anthropic prompt-cache `cache_control` breakpoints are placed on a call.
///
/// Only the Anthropic channel honors this hint; OpenAI-compatible and OAuth
/// channels auto-cache shared prefixes on their own and ignore it by
/// construction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromptCacheMode {
    /// Auto-cache the stable `system` prompt only once it reaches
    /// `MIN_CACHEABLE_STABLE_TOKENS`; never mark `messages`.
    Auto,
    /// Force a `cache_control` breakpoint on the stable `system` prompt even
    /// below `MIN_CACHEABLE_STABLE_TOKENS`, while leaving `messages` unmarked.
    /// Use for single-turn batched or repeated background jobs whose system
    /// instructions repeat across calls while each `user` payload is unique.
    SystemOnly,
    /// Cache both the stable `system` prompt and the shared conversation
    /// prefix in `messages` (the last assistant turn + final turn, the shared
    /// chapter-prefix `user` message in a two-user chunk request, or the sole
    /// turn when retries/continuations replay it verbatim).
    ConversationPrefix,
}

impl From<bool> for PromptCacheMode {
    fn from(cache_last_message: bool) -> Self {
        if cache_last_message {
            Self::ConversationPrefix
        } else {
            Self::Auto
        }
    }
}

/// Rewrites a plain-string `"content"` field into the array form carrying an
/// `ephemeral` `cache_control` breakpoint. Anthropic reads a breakpoint as
/// "cache everything up to and including this block," so each call site
/// below is choosing where a shared prefix ends, not just marking "this one
/// message."
///
/// Content that is already in array form (a merged `user_image` message) gets
/// the breakpoint on its last block instead — re-wrapping it as a string
/// would silently drop the image blocks. No current caller combines images
/// with `cache`, but the two flags arrive independently, so this must not
/// corrupt the request when they meet.
fn mark_cache_control(message: &mut serde_json::Value) {
    if let Some(blocks) = message["content"].as_array_mut() {
        if let Some(last) = blocks.last_mut() {
            last["cache_control"] = serde_json::json!({ "type": "ephemeral" });
        }
        return;
    }
    let text = message["content"].as_str().unwrap_or_default().to_string();
    message["content"] = serde_json::json!([
        { "type": "text", "text": text, "cache_control": { "type": "ephemeral" } }
    ]);
}

fn request_body(
    model: &str,
    temperature: f64,
    messages: &[ChatMessage],
    max_tokens: Option<u32>,
    effort: Option<&str>,
    // Explicit per-call prompt-cache mode (see `PromptCacheMode`):
    // - `Auto`: auto-cache `system` only once it meets `MIN_CACHEABLE_STABLE_TOKENS`.
    // - `SystemOnly`: force a breakpoint on `system` even below the size
    //   threshold without marking any `user`/`assistant` turn — used by
    //   single-turn batched/repeated background jobs whose `user` text is
    //   unique per call.
    // - `ConversationPrefix`: mark both `system` and the shared prefix in
    //   `messages` (last assistant turn + final turn for forked continuations
    //   such as quiz generation, or the preceding `user` turn in a two-user
    //   chunk-grounding request). Anthropic allows up to 4 breakpoints per
    //   request; this uses at most 3 (system + shared-prefix assistant turn +
    //   final message).
    cache_mode: impl Into<PromptCacheMode>,
) -> serde_json::Value {
    let cache_mode = cache_mode.into();
    let stable = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<String>();
    let variable = messages
        .iter()
        .filter(|message| message.role == "system_cache_variable")
        .map(|message| message.content.as_str())
        .collect::<String>();
    let cache_system = !stable.is_empty()
        && (crate::ai::grounding::chunk::estimate_tokens(&stable) >= MIN_CACHEABLE_STABLE_TOKENS
            || matches!(
                cache_mode,
                PromptCacheMode::SystemOnly | PromptCacheMode::ConversationPrefix
            ));
    let system = if cache_system {
        let mut blocks = vec![
            serde_json::json!({ "type": "text", "text": stable, "cache_control": { "type": "ephemeral" } }),
        ];
        if !variable.is_empty() {
            blocks.push(serde_json::json!({ "type": "text", "text": variable }));
        }
        serde_json::Value::Array(blocks)
    } else {
        serde_json::json!(format!("{stable}{variable}"))
    };
    let mut api_messages: Vec<serde_json::Value> =
        crate::ai::merge_image_messages(messages.iter().filter(|message| {
            !matches!(message.role.as_str(), "system" | "system_cache_variable")
        }))
        .into_iter()
        .map(|message| {
            if message.images.is_empty() {
                // Image-free messages keep plain-string content, byte-identical
                // to what this channel sent before images existed.
                return serde_json::json!({ "role": message.role, "content": message.text });
            }
            let mut blocks: Vec<serde_json::Value> = message
                .images
                .iter()
                .filter_map(|uri| crate::ai::parse_image_data_uri(uri))
                .map(|(media_type, data)| {
                    serde_json::json!({
                        "type": "image",
                        "source": { "type": "base64", "media_type": media_type, "data": data },
                    })
                })
                .collect();
            if !message.text.is_empty() {
                blocks.push(serde_json::json!({ "type": "text", "text": message.text }));
            }
            serde_json::json!({ "role": "user", "content": blocks })
        })
        .collect();
    // A cut-off answer carries on from the prompt form: a prefilled assistant
    // turn is refused while the model thinks.
    crate::ai::continuation::finish(&mut api_messages, false);
    if cache_mode == PromptCacheMode::ConversationPrefix {
        let len = api_messages.len();
        if len > 0 {
            // The last assistant turn *before* the final message is the
            // shared-prefix breakpoint a forked continuation needs (see the
            // doc comment on `cache_last_message` above). Searching only
            // `[..len - 1]` means: if the final message already *is* an
            // assistant turn, it only gets marked once, by the final-message
            // branch below, rather than twice.
            if let Some(index) = api_messages[..len - 1]
                .iter()
                .enumerate()
                .rev()
                .find(|(_, message)| message["role"] == "assistant")
                .map(|(index, _)| index)
            {
                mark_cache_control(&mut api_messages[index]);
                mark_cache_control(&mut api_messages[len - 1]);
            } else if len > 1
                && api_messages[len - 2]["role"] == "user"
                && api_messages[len - 1]["role"] == "user"
            {
                // Chunk-grounding requests have a fixed chapter-prefix user
                // message followed by a variable passage user message. With
                // no shared assistant turn, only the preceding user message is
                // the shared-prefix boundary; marking the unique passage at
                // `len - 1` would pay cache-write overhead on text never reread.
                mark_cache_control(&mut api_messages[len - 2]);
            } else {
                mark_cache_control(&mut api_messages[len - 1]);
            }
        }
    }
    let mut body = serde_json::json!({
        "model": model,
        "max_tokens": max_tokens.unwrap_or(4096),
        "system": system,
        "messages": api_messages,
        "stream": true,
    });
    // Newer Claude models refuse any sampling parameter outright (see
    // `rejects_sampling_params`); everyone else gets the profile's value.
    if !crate::ai::rejects_sampling_params(model) {
        // The profile form shares OpenAI's 0..=2 range, but the Messages API
        // only accepts 0..=1 and rejects the whole request otherwise.
        body["temperature"] = serde_json::json!(temperature.clamp(0.0, 1.0));
    }
    crate::ai::reasoning::apply_anthropic_reasoning(&mut body, model, effort);
    body
}

/// The output limit every Claude model accepts.
const SMALLEST_OUTPUT_LIMIT: u64 = 4_096;

#[allow(clippy::too_many_arguments)]
pub async fn stream_chat<R: Runtime>(
    app: &AppHandle<R>,
    base_url: &str,
    api_key: &str,
    model: &str,
    temperature: f64,
    messages: &[ChatMessage],
    use_bearer_auth: bool,
    event_name: &str,
    max_tokens_override: Option<u32>,
    effort: Option<&str>,
    cache_mode: impl Into<PromptCacheMode>,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
) -> AppResult<()> {
    let client = crate::ai::http_client();
    let url = crate::ai::compat_endpoint(base_url, "messages");

    let mut body = request_body(
        model,
        temperature,
        messages,
        max_tokens_override,
        effort,
        cache_mode,
    );

    // A model id the rules in `rejects_sampling_params` do not know (a
    // gateway's alias, a model newer than this build) can still refuse the
    // temperature. A 400 that blames it is not billed, so one more request
    // without it beats an AI service that fails on every call.
    let response = loop {
        let mut request = client
            .post(&url)
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json");

        if use_bearer_auth {
            request = request.bearer_auth(api_key);
        } else {
            request = request.header("x-api-key", api_key);
        }

        let response =
            tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.json(&body).send())
                .await
                .map_err(|_| AppError::Ai("AI_FIRST_BYTE_TIMEOUT".to_string()))?
                .map_err(|e| AppError::Ai(e.to_string()))?;

        if response.status().is_success() {
            crate::ai::rate_limit::observe_headers(response.headers());
            break response;
        }
        let (status, retry_after, error_body) = crate::ai::read_error_response(response).await;
        if body.get("temperature").is_some()
            && crate::ai::body_rejects_field(status, &error_body, "temperature")
        {
            log::warn!("ai: Anthropic refused the temperature for {model}, sending without it");
            if let Some(object) = body.as_object_mut() {
                object.remove("temperature");
            }
            continue;
        }
        // Older models answer in at most 4,096 tokens and refuse a request that
        // asks for more room; a shorter answer beats none. Not with a thinking
        // budget, which has to stay below the limit.
        if body["max_tokens"].as_u64() > Some(SMALLEST_OUTPUT_LIMIT)
            && body.get("thinking").is_none()
            && crate::ai::body_rejects_field(status, &error_body, "max_tokens")
        {
            log::warn!("ai: {model} refused the output limit, sending {SMALLEST_OUTPUT_LIMIT}");
            body["max_tokens"] = serde_json::json!(SMALLEST_OUTPUT_LIMIT);
            continue;
        }
        return Err(crate::ai::http_status_error_from_body(
            "Anthropic",
            status,
            retry_after,
            &error_body,
        ));
    };

    let mut stream = response.bytes_stream();
    let mut decoder = crate::ai::sse::SseDecoder::new();
    let mut state = ChatStreamState::default();

    while let Some(chunk) = tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, stream.next())
        .await
        .map_err(|_| AppError::Ai("AI_STREAM_IDLE_TIMEOUT".to_string()))?
    {
        let chunk = chunk.map_err(crate::ai::stream_interrupted)?;
        for data in decoder.push(&chunk)? {
            if process_data(app, event_name, &data, &emitted, &usage, &mut state)? {
                return Ok(());
            }
        }
    }

    for data in decoder.finish()? {
        if process_data(app, event_name, &data, &emitted, &usage, &mut state)? {
            return Ok(());
        }
    }

    Err(AppError::Ai("AI_STREAM_INCOMPLETE".to_string()))
}

#[derive(Default)]
struct ChatStreamState {
    saw_text: bool,
    saw_tool_use: bool,
    stop_reason: Option<String>,
}

/// The same verdicts the OpenAI-shaped channels apply to their finish reason:
/// a stream that was cut off (or refused) is not a complete answer, and a
/// stream that never produced text is not an answer at all. Without this an
/// Anthropic reply truncated at `max_tokens` was reported as success.
fn validate_completion(state: &ChatStreamState) -> AppResult<()> {
    match state.stop_reason.as_deref() {
        Some("max_tokens") => return Err(AppError::Ai("AI_RESPONSE_INCOMPLETE".to_string())),
        Some("refusal") => return Err(crate::ai::content_refused()),
        _ => {}
    }
    if state.saw_text {
        return Ok(());
    }
    Err(AppError::Ai(if state.saw_tool_use {
        "AI_TOOL_CALL_UNSUPPORTED".to_string()
    } else {
        "AI_EMPTY_RESPONSE".to_string()
    }))
}

fn process_data<R: Runtime>(
    app: &AppHandle<R>,
    event_name: &str,
    data: &str,
    emitted: &AtomicBool,
    usage: &Mutex<Option<serde_json::Value>>,
    state: &mut ChatStreamState,
) -> AppResult<bool> {
    let parsed: serde_json::Value = serde_json::from_str(data)
        .map_err(|_| AppError::Ai("AI_STREAM_PROTOCOL_ERROR: invalid JSON event".to_string()))?;
    match parsed["type"].as_str().unwrap_or("") {
        // Anthropic splits usage across two events: `message_start` carries
        // input tokens (and any cache accounting), `message_delta` carries
        // the final output token count once generation stops. Both get
        // merged into the same accumulator — see `usage::merge_into`.
        "message_start" => {
            if let Some(value) = parsed["message"].get("usage") {
                crate::ai::usage::merge_into(usage, value.clone());
            }
        }
        "message_delta" => {
            if let Some(value) = parsed.get("usage") {
                crate::ai::usage::merge_into(usage, value.clone());
            }
            if let Some(reason) = parsed["delta"]["stop_reason"].as_str() {
                state.stop_reason = Some(reason.to_string());
            }
        }
        "content_block_start" => {
            if parsed["content_block"]["type"] == "tool_use" {
                state.saw_tool_use = true;
            }
        }
        "content_block_delta" => {
            if let Some(thinking) = parsed["delta"]["thinking"]
                .as_str()
                .filter(|value| !value.is_empty())
            {
                emitted.store(true, Ordering::Relaxed);
                emit_chunk(
                    app,
                    event_name,
                    AiStreamChunk {
                        delta: String::new(),
                        reasoning_delta: Some(thinking.to_string()),
                        sources: None,
                        done: false,
                        error: None,
                    },
                );
            }
            if let Some(text) = parsed["delta"]["text"]
                .as_str()
                .filter(|value| !value.is_empty())
            {
                emitted.store(true, Ordering::Relaxed);
                if !text.trim().is_empty() {
                    state.saw_text = true;
                }
                emit_chunk(
                    app,
                    event_name,
                    AiStreamChunk {
                        delta: text.to_string(),
                        reasoning_delta: None,
                        sources: None,
                        done: false,
                        error: None,
                    },
                );
            }
        }
        // Anthropic streams overloaded/rate-limit failures as an error event.
        // Surface the real code so the router cools the right credential rather
        // than reporting a generic AI_STREAM_INCOMPLETE.
        "error" => {
            return Err(crate::ai::stream_event_error("Anthropic", &parsed["error"]));
        }
        "message_stop" => {
            validate_completion(state)?;
            emit_chunk(
                app,
                event_name,
                AiStreamChunk {
                    delta: String::new(),
                    reasoning_delta: None,
                    sources: None,
                    done: true,
                    error: None,
                },
            );
            return Ok(true);
        }
        _ => {}
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn system(content: String, role: &str) -> ChatMessage {
        ChatMessage {
            role: role.to_string(),
            content,
        }
    }

    #[test]
    fn a_continuation_is_the_answers_turn_then_the_instruction() {
        let body = request_body(
            "model",
            0.2,
            &[
                system("stable".into(), "system"),
                system("question".into(), "user"),
                system(
                    "The answer so fa".into(),
                    crate::ai::continuation::ASSISTANT_PREFIX,
                ),
            ],
            None,
            None,
            true,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[1]["role"], "assistant");
        // Marked as the prefix the next continuation shares.
        assert_eq!(messages[1]["content"][0]["text"], "The answer so fa");
        assert_eq!(
            messages[1]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert!(messages[1].get("prefix").is_none());
        assert_eq!(messages[2]["role"], "user");
        let instruction = serde_json::to_string(&messages[2]["content"]).unwrap();
        assert!(instruction.contains("Continue it from the exact point"));
    }

    #[test]
    fn cache_control_is_emitted_for_large_stable_prefixes() {
        let stable = "token ".repeat(1_100);
        let body = request_body(
            "model",
            0.2,
            &[
                system(stable, "system"),
                system(" excerpts".into(), "system_cache_variable"),
            ],
            None,
            None,
            false,
        );
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(body["system"][1]["text"], " excerpts");
    }

    #[test]
    fn small_prefix_keeps_one_uncached_system_string() {
        let body = request_body(
            "model",
            0.2,
            &[
                system("stable".into(), "system"),
                system(" variable".into(), "system_cache_variable"),
            ],
            None,
            None,
            false,
        );
        assert_eq!(body["system"], "stable variable");
    }

    #[test]
    fn full_text_stable_prefix_is_cacheable_without_a_variable_suffix() {
        let body = request_body(
            "model",
            0.2,
            &[system("token ".repeat(1_100), "system")],
            None,
            None,
            false,
        );
        assert_eq!(body["system"].as_array().unwrap().len(), 1);
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn reasoning_effort_uses_the_anthropic_spelling() {
        let body = request_body(
            "model",
            0.2,
            &[system("stable".into(), "system")],
            None,
            Some("x-high"),
            false,
        );
        assert_eq!(body["output_config"]["effort"], "xhigh");
        assert!(body["thinking"].is_null());
    }

    #[test]
    fn none_effort_disables_thinking_instead_of_sending_a_level() {
        // Anthropic rejects `effort: "none"`; the equivalent request is one
        // that turns thinking off.
        let body = request_body(
            "model",
            0.2,
            &[system("stable".into(), "system")],
            None,
            Some("none"),
            false,
        );
        assert_eq!(body["thinking"]["type"], "disabled");
        assert!(body["output_config"].is_null());
    }

    #[test]
    fn cache_last_message_marks_the_final_turn_even_without_a_system_prompt() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user".into(),
                    content: "first turn".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "first reply".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "second turn".into(),
                },
            ],
            None,
            None,
            true,
        );
        // No system messages at all: there is nothing to cache there, but the
        // last message still gets marked.
        assert_eq!(body["system"], "");
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "first turn");
        // The lone assistant turn sits before the final message, so it gets
        // its own breakpoint too — the shared-prefix mark a forked
        // continuation needs (see `cache_last_message`'s doc comment).
        assert_eq!(messages[1]["content"][0]["text"], "first reply");
        assert_eq!(
            messages[1]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(messages[2]["content"][0]["text"], "second turn");
        assert_eq!(
            messages[2]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn cache_last_message_also_caches_a_system_prompt_below_the_size_threshold() {
        // The size-based auto-cache (`cache_control_is_emitted_for_large_stable_prefixes`)
        // only kicks in past `MIN_CACHEABLE_STABLE_TOKENS`. An explicit cache
        // request rides along on a short system prompt too, since the caller
        // (e.g. quiz generation's two-phase pipeline) knows it will be reread
        // on the very next turn regardless of size.
        let body = request_body(
            "model",
            0.2,
            &[
                system("short and stable".into(), "system"),
                ChatMessage {
                    role: "assistant".into(),
                    content: "phase one output".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "now write the explanations".into(),
                },
            ],
            None,
            None,
            true,
        );
        assert_eq!(body["system"][0]["text"], "short and stable");
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        let messages = body["messages"].as_array().unwrap();
        // Same shared-prefix marking as above: the assistant turn ("phase
        // one output") is also the last common turn a forked continuation
        // (e.g. 明答校验 vs. 解析生成, both continuing from here) would need
        // a breakpoint on.
        assert_eq!(messages[0]["content"][0]["text"], "phase one output");
        assert_eq!(
            messages[0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(
            messages[1]["content"][0]["text"],
            "now write the explanations"
        );
        assert_eq!(
            messages[1]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn cache_last_message_leaves_earlier_assistant_turns_unmarked() {
        // Three assistant turns; only the last one (the shared-prefix
        // breakpoint) and the final message should get `cache_control` — an
        // earlier assistant turn is not a fork point any caller in this
        // pipeline needs, and marking it would spend one of Anthropic's 4
        // breakpoints on nothing.
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user".into(),
                    content: "turn 1".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "reply 1".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "turn 2".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "reply 2".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "turn 3".into(),
                },
            ],
            None,
            None,
            true,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "turn 1");
        assert_eq!(messages[1]["content"], "reply 1");
        assert_eq!(messages[2]["content"], "turn 2");
        assert_eq!(messages[3]["content"][0]["text"], "reply 2");
        assert_eq!(
            messages[3]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(messages[4]["content"][0]["text"], "turn 3");
        assert_eq!(
            messages[4]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[test]
    fn consecutive_user_chunks_cache_only_the_shared_chapter_prefix() {
        let make_body = |passage: &str| {
            request_body(
                "model",
                0.2,
                &[
                    system("short system".into(), "system"),
                    system("book and chapter".into(), "user"),
                    system("fixed chapter text".into(), "user"),
                    system(passage.into(), "user"),
                ],
                None,
                None,
                true,
            )
        };

        let first = make_body("passage one");
        let second = make_body("passage two");
        for body in [&first, &second] {
            let messages = body["messages"].as_array().unwrap();
            assert_eq!(messages.len(), 3);
            assert_eq!(messages[0]["content"], "book and chapter");
            assert_eq!(messages[1]["content"][0]["text"], "fixed chapter text");
            assert_eq!(
                messages[1]["content"][0]["cache_control"]["type"],
                "ephemeral"
            );
            assert!(
                messages[2]["content"].is_string(),
                "variable passage turn must stay plain text without a cache breakpoint"
            );
            let breakpoint_count = body["system"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|block| !block["cache_control"].is_null())
                .count()
                + messages
                    .iter()
                    .flat_map(|message| message["content"].as_array().into_iter().flatten())
                    .filter(|block| !block["cache_control"].is_null())
                    .count();
            assert!(breakpoint_count <= 2);
        }
        assert_eq!(first["messages"][1], second["messages"][1]);
        assert_eq!(first["messages"][2]["content"], "passage one");
        assert_eq!(second["messages"][2]["content"], "passage two");
    }

    #[test]
    fn two_user_chunk_request_marks_only_chapter_prefix_not_passage() {
        let body = request_body(
            "model",
            0.2,
            &[
                system("system rules".into(), "system"),
                system("Book · Section\n\nFull chapter prefix".into(), "user"),
                system("Passage to describe:\nSingle chunk".into(), "user"),
            ],
            Some(120),
            None,
            true,
        );
        assert_eq!(body["system"][0]["cache_control"]["type"], "ephemeral");
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(
            messages[0]["content"][0]["text"],
            "Book · Section\n\nFull chapter prefix"
        );
        assert_eq!(
            messages[0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(messages[1]["content"], "Passage to describe:\nSingle chunk");
    }

    #[test]
    fn consecutive_user_chunks_keep_the_original_shape_when_cache_is_disabled() {
        let body = request_body(
            "model",
            0.2,
            &[
                system("book and chapter".into(), "user"),
                system("fixed chapter text".into(), "user"),
                system("passage".into(), "user"),
            ],
            None,
            None,
            false,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "book and chapter");
        assert_eq!(messages[1]["content"], "fixed chapter text");
        assert_eq!(messages[2]["content"], "passage");
        assert!(messages
            .iter()
            .all(|message| message["content"].is_string()));
    }

    #[test]
    fn cache_last_message_does_not_double_mark_when_the_final_message_is_itself_assistant() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user".into(),
                    content: "turn 1".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "reply 1".into(),
                },
            ],
            None,
            None,
            true,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages[0]["content"], "turn 1");
        // Only one breakpoint: the final message, marked once, not twice.
        assert_eq!(messages[1]["content"][0]["text"], "reply 1");
        assert_eq!(
            messages[1]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert_eq!(messages[1]["content"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn user_image_messages_merge_into_one_multimodal_user_turn() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user_image".into(),
                    content: "data:image/jpeg;base64,AAA".into(),
                },
                ChatMessage {
                    role: "user_image".into(),
                    content: "data:image/png;base64,BBB".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "extract the words".into(),
                },
            ],
            None,
            None,
            false,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        let blocks = messages[0]["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["source"]["type"], "base64");
        assert_eq!(blocks[0]["source"]["media_type"], "image/jpeg");
        assert_eq!(blocks[0]["source"]["data"], "AAA");
        assert_eq!(blocks[1]["source"]["media_type"], "image/png");
        assert_eq!(blocks[1]["source"]["data"], "BBB");
        assert_eq!(
            blocks[2],
            serde_json::json!({ "type": "text", "text": "extract the words" })
        );
    }

    #[test]
    fn cache_last_message_on_a_multimodal_turn_marks_the_last_block_and_keeps_images() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user_image".into(),
                    content: "data:image/jpeg;base64,AAA".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "extract the words".into(),
                },
            ],
            None,
            None,
            true,
        );
        let blocks = body["messages"][0]["content"].as_array().unwrap();
        // The image block survives, the breakpoint lands on the final block.
        assert_eq!(blocks[0]["type"], "image");
        assert_eq!(blocks[0]["source"]["data"], "AAA");
        assert!(blocks[0]["cache_control"].is_null());
        assert_eq!(blocks[1]["text"], "extract the words");
        assert_eq!(blocks[1]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn temperature_is_clamped_to_the_supported_range() {
        // The profile form and the settings slider share the OpenAI range
        // (0..=2), but the Messages API rejects anything above 1.0 with a 400
        // — every request on that profile fails, not just this one.
        let body = request_body(
            "model",
            1.5,
            &[system("stable".into(), "system")],
            None,
            None,
            false,
        );
        assert_eq!(body["temperature"], 1.0);
        let body = request_body(
            "model",
            0.3,
            &[system("stable".into(), "system")],
            None,
            None,
            false,
        );
        assert_eq!(body["temperature"], 0.3);
    }

    #[test]
    fn newer_claude_models_get_no_temperature_and_older_ones_keep_it() {
        // Claude Sonnet 5.5 answers a request carrying `temperature` with a
        // 400 ("`temperature` is deprecated for this model"), which made the
        // connection test and every feature fail on that model.
        for model in [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "claude-opus-4-7",
            "claude-sonnet-5",
        ] {
            let body = request_body(
                model,
                0.3,
                &[system("s".into(), "system")],
                None,
                None,
                false,
            );
            assert!(
                body.get("temperature").is_none(),
                "{model} must not get a temperature"
            );
        }
        for model in [
            "claude-opus-4-6",
            "claude-sonnet-4-6",
            "claude-haiku-4-5",
            "claude-3-5-sonnet-20241022",
            "deepseek-chat",
        ] {
            let body = request_body(
                model,
                0.3,
                &[system("s".into(), "system")],
                None,
                None,
                false,
            );
            assert_eq!(body["temperature"], 0.3, "{model} keeps its temperature");
        }
    }

    #[test]
    fn no_thinking_becomes_the_nearest_request_each_model_accepts() {
        let none = |model: &str| {
            request_body(
                model,
                0.3,
                &[system("s".into(), "system")],
                None,
                Some("none"),
                false,
            )
        };
        // Older models: thinking off outright.
        assert_eq!(none("claude-sonnet-4-6")["thinking"]["type"], "disabled");
        assert_eq!(none("claude-opus-5")["thinking"]["type"], "disabled");
        // Sonnet 5.5 refuses `disabled`; `between_tools` is its off switch.
        let body = none("claude-sonnet-5-5");
        assert_eq!(body["thinking"]["type"], "between_tools");
        assert!(body.get("output_config").is_none());
        // Opus 5.5, Sonnet 5.6 and Fable cannot stop thinking (Sonnet 5.6
        // refuses `between_tools` too): lowest effort instead.
        for model in [
            "claude-opus-5-5",
            "claude-sonnet-5-6",
            "us.anthropic.claude-sonnet-5-6",
            "claude-fable-5-2",
        ] {
            let body = none(model);
            assert!(body.get("thinking").is_none(), "{model}");
            assert_eq!(body["output_config"]["effort"], "low", "{model}");
        }
    }

    /// Serves `responses` in order and hands back each request's body.
    async fn body_capturing_server(
        responses: Vec<(&'static str, String)>,
    ) -> (String, Arc<Mutex<Vec<serde_json::Value>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&bodies);
        tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut request = Vec::new();
                let mut buffer = [0_u8; 8192];
                let (head_end, length) = loop {
                    let read = stream.read(&mut buffer).await.unwrap();
                    request.extend_from_slice(&buffer[..read]);
                    if let Some(at) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&request[..at]).to_ascii_lowercase();
                        let length = head
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .and_then(|value| value.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        break (at + 4, length);
                    }
                };
                while request.len() < head_end + length {
                    let read = stream.read(&mut buffer).await.unwrap();
                    request.extend_from_slice(&buffer[..read]);
                }
                captured
                    .lock()
                    .unwrap()
                    .push(serde_json::from_slice(&request[head_end..head_end + length]).unwrap());
                let content_type = if status.starts_with("200") {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (format!("http://{address}"), bodies)
    }

    fn sse_text_answer(text: &str) -> String {
        [
            r#"{"type":"message_start","message":{"usage":{"input_tokens":3}}}"#.to_string(),
            format!(r#"{{"type":"content_block_delta","index":0,"delta":{{"type":"text_delta","text":{text:?}}}}}"#),
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}"#.to_string(),
            r#"{"type":"message_stop"}"#.to_string(),
        ]
        .iter()
        .map(|data| format!("data: {data}\n\n"))
        .collect()
    }

    #[tokio::test]
    async fn an_unknown_model_that_refuses_the_temperature_is_asked_again_without_it() {
        let refusal = r#"{"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}"#;
        let (base_url, bodies) = body_capturing_server(vec![
            ("400 Bad Request", refusal.to_string()),
            ("200 OK", sse_text_answer("OK")),
        ])
        .await;
        let app = tauri::test::mock_app();
        let result = stream_chat(
            app.handle(),
            &base_url,
            "test-key",
            "gateway-alias-for-a-new-claude",
            0.3,
            &[ChatMessage {
                role: "user".into(),
                content: "hi".into(),
            }],
            false,
            "test-event",
            Some(16),
            None,
            false,
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
        )
        .await;
        assert!(result.is_ok(), "{result:?}");
        let bodies = bodies.lock().unwrap();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0]["temperature"], 0.3);
        assert!(bodies[1].get("temperature").is_none());
    }

    #[tokio::test]
    async fn a_model_with_a_smaller_output_limit_is_asked_again_within_it() {
        let refusal = r#"{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: 8000 > 4096, which is the maximum allowed number of output tokens for claude-3-haiku-20240307"}}"#;
        let (base_url, bodies) = body_capturing_server(vec![
            ("400 Bad Request", refusal.to_string()),
            ("200 OK", sse_text_answer("OK")),
        ])
        .await;
        let app = tauri::test::mock_app();
        let result = stream_chat(
            app.handle(),
            &base_url,
            "test-key",
            "claude-3-haiku-20240307",
            0.3,
            &[ChatMessage {
                role: "user".into(),
                content: "hi".into(),
            }],
            false,
            "test-event",
            Some(8_000),
            None,
            false,
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
        )
        .await;
        assert!(result.is_ok(), "{result:?}");
        let bodies = bodies.lock().unwrap();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[1]["max_tokens"], 4_096);
    }

    #[tokio::test]
    async fn another_refusal_is_not_retried_and_names_the_refused_field() {
        let refusal = r#"{"type":"error","error":{"type":"invalid_request_error","message":"thinking.type: Input tag 'disabled' found using 'type' does not match any of the expected tags"}}"#;
        let (base_url, bodies) =
            body_capturing_server(vec![("400 Bad Request", refusal.to_string())]).await;
        let app = tauri::test::mock_app();
        let error = stream_chat(
            app.handle(),
            &base_url,
            "test-key",
            "claude-opus-4-6",
            0.3,
            &[ChatMessage {
                role: "user".into(),
                content: "hi".into(),
            }],
            false,
            "test-event",
            Some(16),
            None,
            false,
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
        )
        .await
        .unwrap_err()
        .to_string();
        assert_eq!(bodies.lock().unwrap().len(), 1);
        assert!(error.contains("status=400"), "{error}");
        assert!(error.contains("param=thinking.type"), "{error}");
        assert!(
            !error.contains("Input tag"),
            "provider prose must not leak: {error}"
        );
    }

    #[test]
    fn truncated_response_is_an_error_not_success() {
        let app = tauri::test::mock_app();
        let emitted = AtomicBool::new(false);
        let usage = Mutex::new(None);
        let mut state = ChatStreamState::default();
        for event in [
            r#"{"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}"#,
            r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"half an ans"}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":64}}"#,
        ] {
            let _ = process_data(app.handle(), "bh", event, &emitted, &usage, &mut state);
        }
        let result = process_data(
            app.handle(),
            "bh",
            r#"{"type":"message_stop"}"#,
            &emitted,
            &usage,
            &mut state,
        );
        assert!(
            result.is_err(),
            "a stream cut off by max_tokens must not be reported as a complete answer"
        );
    }

    #[test]
    fn empty_stream_is_an_error_not_a_done() {
        let app = tauri::test::mock_app();
        let emitted = AtomicBool::new(false);
        let usage = Mutex::new(None);
        let mut state = ChatStreamState::default();
        for event in [
            r#"{"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}"#,
            r#"{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"n","input":{}}}"#,
            r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}"#,
        ] {
            let _ = process_data(app.handle(), "bh", event, &emitted, &usage, &mut state);
        }
        let result = process_data(
            app.handle(),
            "bh",
            r#"{"type":"message_stop"}"#,
            &emitted,
            &usage,
            &mut state,
        );
        assert!(
            result.is_err(),
            "a stream that never produced text must not end as a successful empty answer"
        );
    }

    #[test]
    fn error_event_surfaces_provider_code() {
        let error = crate::ai::stream_event_error(
            "Anthropic",
            &serde_json::json!({ "type": "overloaded_error" }),
        );
        assert!(error.to_string().contains("type=overloaded_error"));
    }

    #[test]
    fn system_only_cache_mode_marks_system_but_never_unique_user_turns() {
        let system_prompt = "You classify batches of reading records into JSON categories.";
        let batch_one = request_body(
            "claude-sonnet-4-6",
            0.2,
            &[
                system(system_prompt.into(), "system"),
                ChatMessage {
                    role: "user".into(),
                    content: "Batch 1 unique chapter excerpt that will never be re-sent.".into(),
                },
            ],
            Some(256),
            None,
            PromptCacheMode::SystemOnly,
        );
        let batch_two = request_body(
            "claude-sonnet-4-6",
            0.2,
            &[
                system(system_prompt.into(), "system"),
                ChatMessage {
                    role: "user".into(),
                    content: "Batch 2 completely different chapter excerpt.".into(),
                },
            ],
            Some(256),
            None,
            PromptCacheMode::SystemOnly,
        );

        assert_eq!(batch_one["system"], batch_two["system"]);
        assert_eq!(
            batch_one["system"][0]["cache_control"]["type"], "ephemeral",
            "SystemOnly must mark the repeated system prompt for caching"
        );
        for body in [&batch_one, &batch_two] {
            let messages = body["messages"].as_array().unwrap();
            assert_eq!(messages.len(), 1);
            assert!(
                messages[0]["content"].is_string(),
                "SystemOnly must leave unique single-turn user content unmarked: {body}"
            );
        }

        // Contrast: ConversationPrefix (the old `true` flag) still marks the
        // sole message when retries/continuations intentionally replay it.
        let replay = request_body(
            "claude-sonnet-4-6",
            0.2,
            &[
                system(system_prompt.into(), "system"),
                ChatMessage {
                    role: "user".into(),
                    content: "Replayed input on retry.".into(),
                },
            ],
            Some(256),
            None,
            PromptCacheMode::ConversationPrefix,
        );
        assert_eq!(
            replay["messages"][0]["content"][0]["cache_control"]["type"],
            "ephemeral"
        );
    }

    #[tokio::test]
    async fn routed_background_call_with_system_only_marks_only_system_over_wire() {
        let (base_url, bodies) = body_capturing_server(vec![
            ("200 OK", sse_text_answer("batch-1-ok")),
            ("200 OK", sse_text_answer("batch-2-ok")),
        ])
        .await;
        let dir = tempfile::TempDir::new().unwrap();
        let db = crate::db::Db::init(dir.path()).unwrap();
        let secrets = crate::secrets::Secrets::init_in_memory().unwrap();
        let profile = crate::ai::router::create_profile_with_api_mode(
            &db,
            "Anthropic Mock".to_string(),
            "anthropic".to_string(),
            "api_key".to_string(),
            Some(base_url),
            "auto".to_string(),
            "claude-sonnet-4-6".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        crate::ai::router::add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".to_string(),
            "test-secret".to_string(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_background_profile_id', ?1)",
                [&profile.id],
            )
            .unwrap();
        let app = tauri::test::mock_app();
        for user_text in ["Unique chunk A", "Unique chunk B"] {
            let messages = [
                system("Shared background system prompt".into(), "system"),
                ChatMessage {
                    role: "user".into(),
                    content: user_text.into(),
                },
            ];
            let completion = crate::ai::router::complete_with_failover_cached(
                app.handle(),
                &db,
                &secrets,
                &messages,
                Some(64),
                crate::ai::router::AiRequestPurpose::BackgroundUtility,
                crate::ai::router::AiRetryMode::Automatic,
                None,
                None,
                "auto",
                "test_background",
                PromptCacheMode::SystemOnly,
                None,
            )
            .await
            .unwrap();
            assert!(completion.text.starts_with("batch-"));
        }

        let captured = bodies.lock().unwrap();
        assert_eq!(captured.len(), 2);
        assert_eq!(captured[0]["system"], captured[1]["system"]);
        assert_eq!(
            captured[0]["system"][0]["cache_control"]["type"],
            "ephemeral"
        );
        assert!(
            captured[0]["messages"][0]["content"].is_string(),
            "first call's unique user message must not carry cache_control"
        );
        assert!(
            captured[1]["messages"][0]["content"].is_string(),
            "second call's unique user message must not carry cache_control"
        );
    }
}
