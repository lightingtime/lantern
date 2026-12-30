//! Adaptive reasoning / thinking-depth capability detection, cross-provider
//! wire translation, 400/422 rejection caching, and `<think>` stream hygiene.
//!
//! Three-level resolution order:
//! 1. **Service metadata (Level 1)**: native capabilities reported by the
//!    endpoint's model list or model-info API (Anthropic `capabilities.effort`,
//!    OpenRouter / LiteLLM `reasoning.supported_efforts` & `supported_parameters`,
//!    Gemini native `thinking`, DeepSeek `effort.supported_levels`, Ollama
//!    `/api/show` `thinking.values` / `capabilities`).
//! 2. **Offline catalog (Level 2)**: zero-network classification by
//!    `(provider, base_url_host, normalized_model_id)` into `NonReasoning`,
//!    `Hybrid`, `PureReasoning`, `FixedReasoning`, or `Unknown`.
//! 3. **Runtime fallback (Level 3)**: cross-vendor protocol mapping plus
//!    HTTP 400/422 silent strip-and-retry backed by an in-memory rejection
//!    cache keyed by `(normalized_base_url, normalized_model_id)`.

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use serde_json::json;

use crate::ai::router::AiRequestPurpose;

/// Coarse reasoning family of a model in the offline catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningCategory {
    /// Ordinary non-reasoning model (`gpt-4o`, `claude-3-5-*`, `deepseek-chat`, …).
    /// UI hides the thinking-depth control completely (0 space).
    NonReasoning,
    /// Hybrid model that supports turning thinking off AND adjusting strength
    /// (or toggling on/off).
    Hybrid,
    /// Pure reasoning model that cannot disable thinking (`o1`, `o3`, `o4-mini`,
    /// `gpt-5*`, `gemini-2.5-pro*`, `grok-3-mini*`, …). UI must never render
    /// an Off button.
    PureReasoning,
    /// Fixed single-tier pure reasoning model (`deepseek-reasoner`, `deepseek-r1`,
    /// `qwq-*`, `o1-mini`, `o1-preview`, …). Cannot be turned off and takes no
    /// effort selector; UI hides the selector completely.
    FixedReasoning,
    /// Unrecognized model ID; falls back to generic behavior unless the service
    /// or a runtime rejection teaches otherwise.
    Unknown,
}

/// Offline catalog verdict for one `(provider, base_url, model)` tuple.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OfflineCapability {
    pub category: ReasoningCategory,
    pub supported: bool,
    pub options: Vec<String>,
}

/// Which wire dialect carries the reasoning parameter on an OpenAI-compatible
/// chat-completions endpoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompatReasoningDialect {
    /// Standard OpenAI `reasoning_effort` (`low` / `medium` / `high` / `none`).
    OpenAiEffort,
    /// Ollama `think: false | true`.
    OllamaThink,
    /// Alibaba Bailian / DashScope `enable_thinking: bool` + `thinking_budget`.
    DashScope,
    /// Zhipu BigModel (`glm-4.5*`) & ByteDance Ark (`doubao-seed-1-6*`):
    /// `thinking: { type: "disabled" | "enabled" }`.
    ThinkingTypeToggle,
    /// Google Gemini OpenAI-compatible endpoint (`reasoning_effort`, omitting
    /// `none` on pure-reasoning Pro models).
    GeminiCompat,
}

/// Whether the model uses Anthropic's extended thinking (`thinking: { type:
/// "enabled", budget_tokens }`) rather than newer adaptive `output_config.effort`.
pub(crate) fn claude_uses_budget_thinking(model: &str) -> bool {
    let Some(claude) = crate::ai::claude_model(model) else {
        return false;
    };
    if matches!(claude.family.as_str(), "fable" | "mythos") {
        return false;
    }
    (claude.major == 3 && claude.minor >= 7) || (claude.major == 4 && claude.minor <= 6)
}

/// Token budget for budget-based thinking APIs (Anthropic Claude 3.7–4.6,
/// DashScope Qwen3, Gemini native `thinkingBudget`).
pub(crate) fn thinking_budget_for(effort: &str) -> u32 {
    match effort {
        "minimal" | "low" => 1_024,
        "medium" | "enabled" => 4_096,
        "high" => 12_000,
        "x-high" | "xhigh" | "max" => 16_000,
        _ => 4_096,
    }
}

/// Extract the lowercased host portion of a base URL, if present.
pub(crate) fn base_url_host(base_url: Option<&str>) -> String {
    let Some(raw) = base_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return String::new();
    };
    let after_scheme = raw
        .split_once("://")
        .map(|(_, rest)| rest)
        .unwrap_or(raw);
    let authority = after_scheme.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if host_port.starts_with('[') {
        host_port.split(']').next().unwrap_or(host_port)
    } else {
        host_port.split(':').next().unwrap_or(host_port)
    };
    host.trim().to_ascii_lowercase()
}

/// Normalize a model ID for vendor-agnostic capability matching:
/// strips gateway vendor prefixes (`openai/`, `models/`, `us.anthropic.`),
/// Ollama `:tag` suffixes, and lowercases.
pub fn normalize_model_id(model: &str) -> String {
    let mut s = model.trim().to_ascii_lowercase();
    if let Some(rest) = s.strip_prefix("models/") {
        s = rest.to_string();
    }
    if let Some((_, tail)) = s.rsplit_once('/') {
        if !tail.is_empty() {
            s = tail.to_string();
        }
    }
    for prefix in [
        "us.anthropic.",
        "eu.anthropic.",
        "apac.anthropic.",
        "global.anthropic.",
        "anthropic.",
        "openai.",
        "google.",
        "deepseek.",
        "qwen.",
        "zhipu.",
        "bytedance.",
    ] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.to_string();
            break;
        }
    }
    // Strip Ollama quantization/size tags (`qwen3:8b`, `llama3.2:latest`),
    // while keeping anything before `:`.
    if let Some((head, _)) = s.split_once(':') {
        if !head.is_empty() {
            s = head.to_string();
        }
    }
    s
}

fn vec_strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn is_openrouter_host(host: &str) -> bool {
    host == "openrouter.ai" || host.ends_with(".openrouter.ai")
}

fn is_dashscope_host(host: &str) -> bool {
    host.contains("dashscope") || host.ends_with(".aliyuncs.com")
}

fn is_zhipu_host(host: &str) -> bool {
    host.contains("bigmodel.cn") || host == "api.z.ai" || host.ends_with(".z.ai")
}

fn is_volcengine_host(host: &str) -> bool {
    host.contains("volces.com") || host.contains("volcengine")
}

fn is_gemini_host(host: &str) -> bool {
    host == "generativelanguage.googleapis.com" || host.ends_with(".googleapis.com")
}

/// Level 2 offline capability classification.
pub fn classify_model_offline(
    provider: &str,
    base_url: Option<&str>,
    model: &str,
) -> OfflineCapability {
    let norm = normalize_model_id(model);
    if norm.is_empty() {
        return OfflineCapability {
            category: ReasoningCategory::Unknown,
            supported: true,
            options: vec_strings(&["low", "medium", "high"]),
        };
    }

    let host = base_url_host(base_url);
    let is_ollama = provider == "ollama" || (host == "localhost" && base_url.unwrap_or("").contains(":11434"));

    // --- Fixed single-tier pure reasoning (cannot turn off, no effort tiers) ---
    if norm == "deepseek-reasoner"
        || norm.starts_with("deepseek-reasoner-")
        || norm == "deepseek-r1"
        || norm.starts_with("deepseek-r1-")
        || norm == "qwq"
        || norm.starts_with("qwq-")
        || norm.starts_with("glm-z1")
        || norm.starts_with("doubao-1-5-thinking")
        || norm.starts_with("doubao-1.5-thinking")
        || norm.starts_with("doubao-thinking")
        || norm.starts_with("gemini-2.0-flash-thinking")
        || norm == "o1-mini"
        || norm.starts_with("o1-mini-")
        || norm == "o1-preview"
        || norm.starts_with("o1-preview-")
        || norm.starts_with("kimi-k2-thinking")
    {
        return OfflineCapability {
            category: ReasoningCategory::FixedReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- OpenAI models ---
    if norm == "gpt-4o"
        || norm.starts_with("gpt-4o-")
        || norm == "chatgpt-4o"
        || norm.starts_with("chatgpt-4o-")
        || norm == "gpt-4.1"
        || norm.starts_with("gpt-4.1-")
        || norm == "gpt-4-turbo"
        || norm.starts_with("gpt-4-turbo-")
        || norm == "gpt-4"
        || norm.starts_with("gpt-4-")
        || norm == "gpt-4.5"
        || norm.starts_with("gpt-4.5-")
        || norm.starts_with("gpt-3.5")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    if norm == "o1"
        || norm.starts_with("o1-")
        || norm == "o3"
        || norm.starts_with("o3-")
        || norm == "o4-mini"
        || norm.starts_with("o4-mini-")
        || norm == "o4"
        || norm.starts_with("o4-")
        || norm == "gpt-5"
        || norm.starts_with("gpt-5-")
        || norm.starts_with("gpt-5.")
    {
        return OfflineCapability {
            category: ReasoningCategory::PureReasoning,
            supported: true,
            options: vec_strings(&["low", "medium", "high"]),
        };
    }

    // --- Anthropic Claude ---
    if let Some(claude) = crate::ai::claude_model(&norm) {
        if matches!(claude.family.as_str(), "fable" | "mythos")
            || (claude.family == "opus" && (claude.major, claude.minor) >= (5, 5))
        {
            return OfflineCapability {
                category: ReasoningCategory::PureReasoning,
                supported: true,
                options: vec_strings(&["low", "medium", "high"]),
            };
        }
        if (claude.major == 3 && claude.minor >= 7) || claude.major >= 4 {
            return OfflineCapability {
                category: ReasoningCategory::Hybrid,
                supported: true,
                options: vec_strings(&["none", "low", "medium", "high"]),
            };
        }
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- Google Gemini ---
    if norm.starts_with("gemini-") {
        if norm.starts_with("gemini-2.5-flash")
            || norm.starts_with("gemini-3-flash")
            || norm.starts_with("gemini-3.0-flash")
            || norm.starts_with("gemini-3.5-flash-0")
            || norm == "gemini-3.5-flash"
        {
            return OfflineCapability {
                category: ReasoningCategory::Hybrid,
                supported: true,
                options: vec_strings(&["none", "low", "medium", "high"]),
            };
        }
        if norm.starts_with("gemini-2.5-pro")
            || norm.starts_with("gemini-3-pro")
            || norm.starts_with("gemini-3.0-pro")
            || norm.starts_with("gemini-3.1-")
            || norm.starts_with("gemini-3.5-")
            || norm.starts_with("gemini-3.6-")
            || norm.starts_with("gemini-3.7-")
            || norm.starts_with("gemini-3.8-")
            || norm.starts_with("gemini-4-")
        {
            return OfflineCapability {
                category: ReasoningCategory::PureReasoning,
                supported: true,
                options: vec_strings(&["low", "medium", "high"]),
            };
        }
        if norm.starts_with("gemini-1.") || norm.starts_with("gemini-2.0-") {
            return OfflineCapability {
                category: ReasoningCategory::NonReasoning,
                supported: false,
                options: Vec::new(),
            };
        }
    }

    // --- DeepSeek ---
    if norm == "deepseek-chat"
        || norm.starts_with("deepseek-chat-")
        || norm == "deepseek-v3"
        || norm.starts_with("deepseek-v3-")
        || norm.starts_with("deepseek-v2")
        || norm.starts_with("deepseek-coder")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }
    if norm == "deepseek-v4"
        || norm.starts_with("deepseek-v4-")
        || norm == "deepseek-flash"
        || norm.starts_with("deepseek-flash-")
        || norm == "deepseek-pro"
        || norm.starts_with("deepseek-pro-")
    {
        return OfflineCapability {
            category: ReasoningCategory::Hybrid,
            supported: true,
            options: vec_strings(&["none", "low", "medium", "high"]),
        };
    }

    // --- Alibaba Qwen ---
    if norm == "qwen3" || norm.starts_with("qwen3-") || norm.starts_with("qwen3.") {
        // Ollama exposes binary `think: false | true` for Qwen3.
        if is_ollama {
            return OfflineCapability {
                category: ReasoningCategory::Hybrid,
                supported: true,
                options: vec_strings(&["none", "enabled"]),
            };
        }
        return OfflineCapability {
            category: ReasoningCategory::Hybrid,
            supported: true,
            options: vec_strings(&["none", "low", "medium", "high"]),
        };
    }
    if norm == "qwen-plus"
        || norm.starts_with("qwen-plus-")
        || norm == "qwen-max"
        || norm.starts_with("qwen-max-")
        || norm == "qwen-turbo"
        || norm.starts_with("qwen-turbo-")
        || norm == "qwen-long"
        || norm.starts_with("qwen-long-")
        || norm.starts_with("qwen2")
        || norm.starts_with("qwen1")
        || norm.starts_with("qwen-vl")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- Zhipu GLM ---
    if norm.starts_with("glm-4.5") || norm.starts_with("glm-4-5") || norm.starts_with("glm-4.6") {
        // Zhipu GLM-4.5/4.6 only accepts `thinking: { type: "disabled" | "enabled" }` —
        // converge UI to honest Off / On rather than fake low/medium/high pills.
        return OfflineCapability {
            category: ReasoningCategory::Hybrid,
            supported: true,
            options: vec_strings(&["none", "enabled"]),
        };
    }
    if norm == "glm-4"
        || norm.starts_with("glm-4-")
        || norm.starts_with("glm-3")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- ByteDance Doubao ---
    if norm.starts_with("doubao-seed-1-6") || norm.starts_with("doubao-seed-1.6") {
        return OfflineCapability {
            category: ReasoningCategory::Hybrid,
            supported: true,
            options: vec_strings(&["none", "enabled"]),
        };
    }
    if norm.starts_with("doubao-1-5-pro")
        || norm.starts_with("doubao-1.5-pro")
        || norm.starts_with("doubao-1-5-lite")
        || norm.starts_with("doubao-1.5-lite")
        || norm.starts_with("doubao-pro")
        || norm.starts_with("doubao-lite")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- xAI Grok ---
    if norm.starts_with("grok-3-mini") {
        // xAI grok-3-mini only accepts `low` and `high` (cannot disable, no `medium`).
        return OfflineCapability {
            category: ReasoningCategory::PureReasoning,
            supported: true,
            options: vec_strings(&["low", "high"]),
        };
    }
    if norm == "grok-4" || norm.starts_with("grok-4-") {
        return OfflineCapability {
            category: ReasoningCategory::PureReasoning,
            supported: true,
            options: vec_strings(&["low", "medium", "high"]),
        };
    }
    if norm == "grok-3"
        || norm.starts_with("grok-3-")
        || norm.starts_with("grok-2")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    // --- Common non-reasoning open-weights / other vendors ---
    if norm.starts_with("llama-3")
        || norm.starts_with("llama3")
        || norm.starts_with("llama-4")
        || norm.starts_with("llama4")
        || norm.starts_with("mistral-")
        || norm.starts_with("mixtral-")
        || norm.starts_with("gemma-")
        || norm.starts_with("gemma2")
        || norm.starts_with("gemma3")
        || norm.starts_with("phi-3")
        || norm.starts_with("moonshot-v1")
    {
        return OfflineCapability {
            category: ReasoningCategory::NonReasoning,
            supported: false,
            options: Vec::new(),
        };
    }

    OfflineCapability {
        category: ReasoningCategory::Unknown,
        supported: true,
        options: vec_strings(&["low", "medium", "high"]),
    }
}

/// Choose the OpenAI-compatible wire dialect for `(provider, base_url, model)`.
pub fn compat_reasoning_dialect(
    provider: &str,
    base_url: &str,
    model: &str,
) -> CompatReasoningDialect {
    let host = base_url_host(Some(base_url));
    if provider == "ollama" {
        return CompatReasoningDialect::OllamaThink;
    }
    if is_openrouter_host(&host) {
        return CompatReasoningDialect::OpenAiEffort;
    }
    let norm = normalize_model_id(model);
    if is_dashscope_host(&host) || norm == "qwen3" || norm.starts_with("qwen3-") || norm.starts_with("qwen3.") {
        return CompatReasoningDialect::DashScope;
    }
    if is_zhipu_host(&host)
        || norm.starts_with("glm-4.5")
        || norm.starts_with("glm-4-5")
        || norm.starts_with("glm-4.6")
        || is_volcengine_host(&host)
        || norm.starts_with("doubao-seed-1-6")
        || norm.starts_with("doubao-seed-1.6")
    {
        return CompatReasoningDialect::ThinkingTypeToggle;
    }
    if is_gemini_host(&host) || norm.starts_with("gemini-") {
        return CompatReasoningDialect::GeminiCompat;
    }
    CompatReasoningDialect::OpenAiEffort
}

/// Ollama models whose `think` takes level names rather than a boolean.
/// https://docs.ollama.com/capabilities/thinking
fn ollama_names_think_levels(model: &str) -> bool {
    let norm = normalize_model_id(model);
    norm == "gpt-oss" || norm.starts_with("gpt-oss-") || norm.starts_with("gpt-oss:")
}

/// Apply reasoning parameters onto an OpenAI-compatible chat-completions JSON body.
/// Returns `true` if any reasoning field was injected.
pub fn apply_openai_compat_reasoning(
    body: &mut serde_json::Value,
    provider: &str,
    base_url: &str,
    model: &str,
    effort: Option<&str>,
) -> bool {
    let Some(effort) = effort.map(str::trim).filter(|e| !e.is_empty() && *e != "default") else {
        return false;
    };
    match compat_reasoning_dialect(provider, base_url, model) {
        CompatReasoningDialect::OllamaThink => {
            // `think` takes a boolean, or one of the level names a model lists
            // in `/api/show`. Only gpt-oss is known to name levels; any other
            // model may take booleans only (and a level saved before this
            // build could be anything), so it keeps getting `true`.
            body["think"] = match effort {
                "none" => json!(false),
                "low" | "medium" | "high" if ollama_names_think_levels(model) => json!(effort),
                _ => json!(true),
            };
            true
        }
        CompatReasoningDialect::DashScope => {
            if effort == "none" {
                body["enable_thinking"] = json!(false);
            } else {
                body["enable_thinking"] = json!(true);
                body["thinking_budget"] = json!(thinking_budget_for(effort));
            }
            true
        }
        CompatReasoningDialect::ThinkingTypeToggle => {
            let kind = if effort == "none" { "disabled" } else { "enabled" };
            body["thinking"] = json!({ "type": kind });
            true
        }
        CompatReasoningDialect::GeminiCompat => {
            let offline = classify_model_offline(provider, Some(base_url), model);
            // Pure-reasoning Gemini Pro models reject `none`; downgrade safely to `low`.
            let wire_effort = if effort == "none" && offline.category == ReasoningCategory::PureReasoning {
                "low"
            } else if effort == "enabled" {
                "medium"
            } else {
                effort
            };
            body["reasoning_effort"] = json!(wire_effort);
            true
        }
        CompatReasoningDialect::OpenAiEffort => {
            let wire_effort = if effort == "enabled" { "medium" } else { effort };
            body["reasoning_effort"] = json!(wire_effort);
            true
        }
    }
}

/// Apply reasoning parameters onto an OpenAI Responses API JSON body.
/// Returns `true` if `reasoning` was injected.
pub fn apply_openai_responses_reasoning(
    body: &mut serde_json::Value,
    effort: Option<&str>,
) -> bool {
    let Some(effort) = effort.map(str::trim).filter(|e| !e.is_empty() && *e != "default") else {
        return false;
    };
    let wire_effort = if effort == "enabled" { "medium" } else { effort };
    body["reasoning"] = json!({ "effort": wire_effort });
    true
}

/// Build Google Gemini native `generationConfig.thinkingConfig` payload for
/// `generateContent` / `streamGenerateContent` callers.
///
/// - `default` / `None`: returns `None` (let Gemini use its dynamic default).
/// - `none` on Flash / hybrid: `{ "thinkingBudget": 0 }`.
/// - `none` on Pro / pure reasoning (cannot disable): `{ "thinkingBudget": 1024 }`.
/// - `low` / `medium` / `high`: `{ "thinkingBudget": 1024 | 4096 | 12000 }`.
#[allow(dead_code)] // Native Gemini `generateContent` wire contract helper.
pub fn gemini_native_thinking_config(model: &str, effort: Option<&str>) -> Option<serde_json::Value> {
    let effort = effort.map(str::trim).filter(|e| !e.is_empty() && *e != "default")?;
    let offline = classify_model_offline("custom", Some("https://generativelanguage.googleapis.com"), model);
    if offline.category == ReasoningCategory::NonReasoning || offline.category == ReasoningCategory::FixedReasoning {
        return None;
    }
    let budget = if effort == "none" {
        if offline.category == ReasoningCategory::PureReasoning {
            1_024
        } else {
            0
        }
    } else {
        thinking_budget_for(effort)
    };
    Some(json!({ "thinkingBudget": budget }))
}

/// Apply Anthropic Claude thinking / effort parameters to a Messages API body,
/// enforcing Anthropic's two strict invariants when extended thinking is enabled:
/// 1. `max_tokens` MUST be strictly greater than `budget_tokens`.
/// 2. Incompatible sampling parameters (`temperature`, `top_k`, `top_p`) MUST
///    be omitted when `thinking.type == "enabled"`.
pub fn apply_anthropic_reasoning(
    body: &mut serde_json::Value,
    model: &str,
    effort: Option<&str>,
) {
    let Some(effort) = effort.map(str::trim).filter(|e| !e.is_empty() && *e != "default") else {
        return;
    };
    if effort == "none" {
        // Claude 3.7 defaults to thinking-off when `thinking` is omitted.
        let is_claude_37 = crate::ai::claude_model(model)
            .is_some_and(|c| c.major == 3 && c.minor == 7);
        if is_claude_37 {
            return;
        }
        match crate::ai::claude_no_thinking(model) {
            crate::ai::ClaudeNoThinking::Disabled => {
                body["thinking"] = json!({ "type": "disabled" });
            }
            crate::ai::ClaudeNoThinking::BetweenTools => {
                body["thinking"] = json!({ "type": "between_tools" });
            }
            crate::ai::ClaudeNoThinking::LowestEffort => {
                body["output_config"] = json!({ "effort": "low" });
            }
        }
        return;
    }

    if claude_uses_budget_thinking(model) {
        let budget = thinking_budget_for(effort);
        body["thinking"] = json!({
            "type": "enabled",
            "budget_tokens": budget,
        });
        let current_max = body["max_tokens"].as_u64().unwrap_or(4096) as u32;
        // Thinking is counted in `max_tokens`, so the answer room the caller asked
        // for (min 1024 tokens) always goes on top of the budget.
        let headroom = current_max.max(1_024);
        body["max_tokens"] = json!(budget.saturating_add(headroom));
        if let Some(obj) = body.as_object_mut() {
            obj.remove("temperature");
            obj.remove("top_k");
            obj.remove("top_p");
        }
        return;
    }

    let wire = if effort == "enabled" {
        "medium".to_string()
    } else {
        effort.replace('-', "")
    };
    body["output_config"] = json!({ "effort": wire });
}

/// Recommended effort for a Lantern reading scenario when the user has not
/// explicitly overridden the model's thinking depth.
///
/// - `Utility` / `BackgroundUtility` (instant word lookup, inline translation,
///   Pre-gloss, Weave): latency-critical → `none` for Hybrid, lowest tier
///   (`low` / `minimal`) for PureReasoning, `None` for NonReasoning/Fixed.
/// - `Chat` / `Analysis` / `BackgroundAnalysis`:
///   - Dedicated discussion slot (`is_dedicated_discussion = true`) or whole-book
///     analysis (`Analysis` / `BackgroundAnalysis`): `low` (or `enabled` for
///     binary-toggle Hybrid) so complex inference stays sharp without stalling.
///   - Shared general-purpose reading model on `Chat`: `none` for Hybrid (fast
///     instant Q&A), `low` for PureReasoning.
pub fn recommended_effort_for_purpose(
    options: &[String],
    supported: bool,
    is_generic: bool,
    purpose: AiRequestPurpose,
    is_dedicated_discussion: bool,
) -> Option<String> {
    if !supported || options.is_empty() || is_generic {
        return None;
    }
    let has = |target: &str| options.iter().any(|opt| opt == target);
    let lowest_nonzero = || -> Option<String> {
        for candidate in ["low", "minimal", "medium", "enabled"] {
            if has(candidate) {
                return Some(candidate.to_string());
            }
        }
        options.iter().find(|opt| opt.as_str() != "none").cloned()
    };

    match purpose {
        AiRequestPurpose::Utility | AiRequestPurpose::BackgroundUtility => {
            if has("none") {
                Some("none".to_string())
            } else {
                lowest_nonzero()
            }
        }
        AiRequestPurpose::Analysis | AiRequestPurpose::BackgroundAnalysis => lowest_nonzero(),
        AiRequestPurpose::Chat => {
            if is_dedicated_discussion {
                lowest_nonzero()
            } else if has("none") {
                Some("none".to_string())
            } else {
                lowest_nonzero()
            }
        }
    }
}

// ── Level 1 native capability helpers ───────────────────────────────────────

/// Extract capabilities from OpenRouter / LiteLLM `supported_parameters` when
/// `reasoning.supported_efforts` is absent.
///
/// Returns `Some((options, supported))` when `supported_parameters` is a
/// non-empty array of strings, or `None` when the field is absent.
pub(crate) fn capabilities_from_supported_parameters(
    provider: &str,
    base_url: Option<&str>,
    model_id: &str,
    item: &serde_json::Value,
) -> Option<(Vec<String>, bool)> {
    let params = item.get("supported_parameters")?.as_array()?;
    if params.is_empty() {
        return None;
    }
    let has_reasoning_param = params.iter().filter_map(serde_json::Value::as_str).any(|p| {
        matches!(
            p,
            "reasoning" | "include_reasoning" | "reasoning_effort" | "thinking"
        )
    });
    if !has_reasoning_param {
        return Some((Vec::new(), false));
    }
    let mandatory = item
        .pointer("/reasoning/mandatory")
        .and_then(serde_json::Value::as_bool);
    let offline = classify_model_offline(provider, base_url, model_id);
    match offline.category {
        ReasoningCategory::FixedReasoning => Some((Vec::new(), false)),
        ReasoningCategory::Hybrid => {
            if mandatory == Some(true) {
                let filtered: Vec<String> = offline
                    .options
                    .into_iter()
                    .filter(|opt| opt != "none")
                    .collect();
                Some((
                    if filtered.is_empty() {
                        vec_strings(&["low", "medium", "high"])
                    } else {
                        filtered
                    },
                    true,
                ))
            } else {
                Some((offline.options, true))
            }
        }
        ReasoningCategory::PureReasoning => Some((offline.options, true)),
        ReasoningCategory::NonReasoning | ReasoningCategory::Unknown => {
            let options = if mandatory == Some(false) {
                vec_strings(&["none", "low", "medium", "high"])
            } else {
                vec_strings(&["low", "medium", "high"])
            };
            Some((options, true))
        }
    }
}

/// Extract capabilities from a Google Gemini native `models` list payload:
/// `{ "models": [{ "name": "models/gemini-2.5-flash", "thinking": true }, ...] }`.
pub(crate) fn gemini_native_effort_reports(
    base_url: Option<&str>,
    value: &serde_json::Value,
) -> Vec<(String, Vec<String>, bool)> {
    let Some(items) = value.get("models").and_then(serde_json::Value::as_array) else {
        return Vec::new();
    };
    let mut reports = Vec::new();
    for item in items.iter().take(2_000) {
        let Some(thinking) = item.get("thinking").and_then(serde_json::Value::as_bool) else {
            continue;
        };
        let Some(raw_name) = item
            .get("name")
            .or_else(|| item.get("id"))
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 256)
        else {
            continue;
        };
        let stripped = raw_name.strip_prefix("models/").unwrap_or(raw_name);
        let (options, supported) = if !thinking {
            (Vec::new(), false)
        } else {
            let offline = classify_model_offline("custom", base_url, stripped);
            match offline.category {
                ReasoningCategory::Hybrid | ReasoningCategory::PureReasoning => {
                    (offline.options, true)
                }
                ReasoningCategory::FixedReasoning => (Vec::new(), false),
                _ => (vec_strings(&["low", "medium", "high"]), true),
            }
        };
        reports.push((stripped.to_string(), options.clone(), supported));
        if raw_name != stripped {
            reports.push((raw_name.to_string(), options, supported));
        }
    }
    reports
}

/// Parse Ollama `/api/show` JSON. Newer Ollama names what `think` takes in
/// `thinking.values` (`false` / `true`, or the model's own level names such
/// as gpt-oss's `low` / `medium` / `high`); older ones only list `"thinking"`
/// in `capabilities`. Returns `Some((options, supported))` when either is there.
/// https://docs.ollama.com/api-reference/show-model-details
pub(crate) fn parse_ollama_show_capabilities(
    model: &str,
    value: &serde_json::Value,
) -> Option<(Vec<String>, bool)> {
    if let Some(values) = value
        .pointer("/thinking/values")
        .and_then(serde_json::Value::as_array)
    {
        let mut options = Vec::new();
        if values.iter().any(|v| v.as_bool() == Some(false)) {
            options.push("none".to_string());
        }
        let mut levels: Vec<String> = values
            .iter()
            .filter_map(serde_json::Value::as_str)
            .map(|level| level.trim().to_ascii_lowercase())
            .filter(|level| {
                !level.is_empty()
                    && level.len() <= 32
                    && level
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    && !matches!(level.as_str(), "none" | "enabled" | "default")
            })
            .take(12)
            .collect();
        levels.dedup();
        if levels.is_empty() && !options.is_empty() && values.iter().any(|v| v.as_bool() == Some(true)) {
            levels.push("enabled".to_string());
        }
        if levels.is_empty() {
            // `[false]` alone: the model does not think. `[true]` alone: it
            // always thinks and has nothing to choose.
            return Some((Vec::new(), false));
        }
        options.extend(levels);
        return Some((options, true));
    }
    let caps = value.get("capabilities")?.as_array()?;
    let has_thinking = caps
        .iter()
        .filter_map(serde_json::Value::as_str)
        .any(|c| c.eq_ignore_ascii_case("thinking"));
    if !has_thinking {
        return Some((Vec::new(), false));
    }
    let offline = classify_model_offline("ollama", None, model);
    if offline.category == ReasoningCategory::FixedReasoning {
        return Some((Vec::new(), false));
    }
    Some((vec_strings(&["none", "enabled"]), true))
}

// ── Level 3 in-memory HTTP 400/422 rejection cache ──────────────────────────

fn rejected_reasoning_cache() -> &'static Mutex<HashSet<(String, String)>> {
    static CACHE: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashSet::new()))
}

fn cache_key(base_url: &str, model: &str) -> (String, String) {
    (
        base_url.trim().trim_end_matches('/').to_ascii_lowercase(),
        model.trim().to_ascii_lowercase(),
    )
}

/// Whether an HTTP 400/422 error message looks like a provider/relay rejecting
/// an injected reasoning parameter.
pub fn looks_like_reasoning_rejection(message: &str) -> bool {
    let text = message.to_ascii_lowercase();
    const PARAM_TERMS: [&str; 10] = [
        "reasoning_effort",
        "reasoning",
        "enable_thinking",
        "thinking_budget",
        "thinking_config",
        "thinking",
        "output_config",
        "think",
        "parameter",
        "extra_forbidden",
    ];
    const REJECT_TERMS: [&str; 9] = [
        "unsupported",
        "not supported",
        "unknown",
        "unrecognized",
        "invalid",
        "not permitted",
        "not allowed",
        "unexpected",
        "extra",
    ];
    PARAM_TERMS.iter().any(|p| text.contains(p))
        && REJECT_TERMS.iter().any(|r| text.contains(r))
}

/// Remember in memory that `(base_url, model)` rejected reasoning parameters so
/// subsequent requests skip injecting them without paying another 400 round-trip.
pub fn mark_reasoning_rejected(base_url: &str, model: &str) {
    if let Ok(mut cache) = rejected_reasoning_cache().lock() {
        cache.insert(cache_key(base_url, model));
    }
}

/// Whether `(base_url, model)` is cached in memory as rejecting reasoning params.
pub fn is_reasoning_rejected(base_url: &str, model: &str) -> bool {
    rejected_reasoning_cache()
        .lock()
        .ok()
        .is_some_and(|cache| cache.contains(&cache_key(base_url, model)))
}

/// Clear a cached rejection (called when the user forgets hints for an endpoint).
pub fn forget_reasoning_rejection(base_url: &str, model: &str) {
    if let Ok(mut cache) = rejected_reasoning_cache().lock() {
        cache.remove(&cache_key(base_url, model));
    }
}

#[cfg(test)]
pub(crate) fn clear_rejection_cache_for_test() {
    if let Ok(mut cache) = rejected_reasoning_cache().lock() {
        cache.clear();
    }
}

// ── Streaming `<think>...</think>` splitter & one-shot sanitizer ────────────

/// Splits inline `<think>...</think>` blocks out of streamed content deltas so
/// thinking prose routes to `reasoning_delta` instead of polluting JSON parsers
/// (Pre-gloss, Weave, Learning Cards) or reader translations.
///
/// Zero-latency for normal text that does not end in a partial `<think>` prefix.
#[derive(Debug, Default)]
pub struct ThinkTagSplitter {
    inside_think: bool,
    pending: String,
    trim_leading_newlines: bool,
    emitted_content: bool,
}

/// Output of pushing one chunk (or finishing) through [`ThinkTagSplitter`].
#[derive(Debug, Default, PartialEq, Eq)]
pub struct SplitDelta {
    pub reasoning: String,
    pub content: String,
}

const OPEN_TAG: &str = "<think>";
const CLOSE_TAG: &str = "</think>";

/// Length of the longest suffix of `text` that is a proper prefix of `tag`
/// (case-insensitive ASCII).
fn partial_tag_suffix_len(text: &str, tag: &str) -> usize {
    let bytes = text.as_bytes();
    let tag_bytes = tag.as_bytes();
    let max_len = bytes.len().min(tag_bytes.len().saturating_sub(1));
    for len in (1..=max_len).rev() {
        if bytes[bytes.len() - len..].eq_ignore_ascii_case(&tag_bytes[..len]) {
            return len;
        }
    }
    0
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len())
        .position(|window| window.eq_ignore_ascii_case(n))
}

impl ThinkTagSplitter {
    pub fn push(&mut self, chunk: &str) -> SplitDelta {
        let mut out = SplitDelta::default();
        if chunk.is_empty() {
            return out;
        }
        self.pending.push_str(chunk);

        loop {
            if self.inside_think {
                if let Some(at) = find_ascii_case_insensitive(&self.pending, CLOSE_TAG) {
                    out.reasoning.push_str(&self.pending[..at]);
                    let after = at + CLOSE_TAG.len();
                    self.pending.drain(..after);
                    self.inside_think = false;
                    self.trim_leading_newlines = true;
                    continue;
                }
                let keep = partial_tag_suffix_len(&self.pending, CLOSE_TAG);
                let emit_end = self.pending.len() - keep;
                if emit_end > 0 {
                    out.reasoning.push_str(&self.pending[..emit_end]);
                    self.pending.drain(..emit_end);
                }
                break;
            } else {
                if self.trim_leading_newlines {
                    let trimmed_len = self
                        .pending
                        .bytes()
                        .take_while(|b| matches!(b, b'\r' | b'\n'))
                        .count();
                    if trimmed_len > 0 {
                        self.pending.drain(..trimmed_len);
                    }
                    if !self.pending.is_empty() {
                        self.trim_leading_newlines = false;
                    }
                }
                if let Some(at) = find_ascii_case_insensitive(&self.pending, OPEN_TAG) {
                    let before = &self.pending[..at];
                    // If only whitespace preceded a leading `<think>`, drop it
                    // rather than emitting stray blank content before the answer.
                    if self.emitted_content || !before.trim().is_empty() {
                        out.content.push_str(before);
                        self.emitted_content = true;
                    }
                    let after = at + OPEN_TAG.len();
                    self.pending.drain(..after);
                    self.inside_think = true;
                    continue;
                }
                if !self.emitted_content {
                    let trimmed = self.pending.trim_start();
                    if trimmed.is_empty()
                        || (trimmed.len() < OPEN_TAG.len()
                            && trimmed
                                .as_bytes()
                                .eq_ignore_ascii_case(&OPEN_TAG.as_bytes()[..trimmed.len()]))
                    {
                        break;
                    }
                }
                let keep = partial_tag_suffix_len(&self.pending, OPEN_TAG);
                let emit_end = self.pending.len() - keep;
                if emit_end > 0 {
                    out.content.push_str(&self.pending[..emit_end]);
                    self.emitted_content = true;
                    self.pending.drain(..emit_end);
                }
                break;
            }
        }
        out
    }

    pub fn finish(&mut self) -> SplitDelta {
        let mut out = SplitDelta::default();
        if self.pending.is_empty() {
            return out;
        }
        let rest = std::mem::take(&mut self.pending);
        if self.inside_think {
            out.reasoning.push_str(&rest);
        } else {
            out.content.push_str(&rest);
        }
        out
    }
}

/// One-shot helper that strips `<think>...</think>` blocks from completed text
/// (defensive guard for non-streaming responses and structured JSON callers).
pub fn strip_think_blocks(text: &str) -> String {
    let mut splitter = ThinkTagSplitter::default();
    let mut out = splitter.push(text).content;
    out.push_str(&splitter.finish().content);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_catalog_classifies_all_four_categories() {
        // 1. Ordinary non-reasoning models → supported = false (0 UI placeholder)
        for (provider, model) in [
            ("openai", "gpt-4o"),
            ("openai", "gpt-4o-mini"),
            ("openai", "gpt-4.1"),
            ("openai", "gpt-4.1-mini"),
            ("anthropic", "claude-3-5-sonnet-20241022"),
            ("anthropic", "claude-3-5-haiku-20241022"),
            ("deepseek", "deepseek-chat"),
            ("custom", "qwen-plus"),
            ("custom", "qwen-max"),
            ("custom", "qwen-turbo"),
            ("custom", "gemini-2.0-flash"),
            ("custom", "glm-4-plus"),
            ("ollama", "llama3.2:latest"),
        ] {
            let cap = classify_model_offline(provider, None, model);
            assert_eq!(cap.category, ReasoningCategory::NonReasoning, "{model}");
            assert!(!cap.supported, "{model}");
            assert!(cap.options.is_empty(), "{model}");
        }

        // 2. Hybrid models → supported = true, includes `none`
        for (provider, model, expected_opts) in [
            ("anthropic", "claude-3-7-sonnet-20250219", vec!["none", "low", "medium", "high"]),
            ("anthropic", "claude-sonnet-4-5-20250929", vec!["none", "low", "medium", "high"]),
            ("anthropic", "claude-opus-4-6", vec!["none", "low", "medium", "high"]),
            ("custom", "models/gemini-2.5-flash", vec!["none", "low", "medium", "high"]),
            ("custom", "google/gemini-3-flash-preview", vec!["none", "low", "medium", "high"]),
            ("custom", "qwen3-32b", vec!["none", "low", "medium", "high"]),
            ("ollama", "qwen3:8b", vec!["none", "enabled"]),
            ("custom", "glm-4.5", vec!["none", "enabled"]),
            ("custom", "doubao-seed-1-6-250615", vec!["none", "enabled"]),
        ] {
            let cap = classify_model_offline(provider, None, model);
            assert_eq!(cap.category, ReasoningCategory::Hybrid, "{model}");
            assert!(cap.supported, "{model}");
            assert_eq!(cap.options, expected_opts, "{model}");
        }

        // 3. Pure reasoning models → supported = true, NEVER includes `none`
        for (provider, model, expected_opts) in [
            ("openai", "o1", vec!["low", "medium", "high"]),
            ("openai", "o3-mini", vec!["low", "medium", "high"]),
            ("openai", "o4-mini", vec!["low", "medium", "high"]),
            ("openai", "gpt-5", vec!["low", "medium", "high"]),
            ("openai", "openai/gpt-5-mini", vec!["low", "medium", "high"]),
            ("custom", "gemini-2.5-pro", vec!["low", "medium", "high"]),
            ("gemini", "gemini-3.8-flash", vec!["low", "medium", "high"]),
            ("gemini", "gemini-4-hydrogen", vec!["low", "medium", "high"]),
            ("custom", "x-ai/grok-3-mini", vec!["low", "high"]),
        ] {
            let cap = classify_model_offline(provider, None, model);
            assert_eq!(cap.category, ReasoningCategory::PureReasoning, "{model}");
            assert!(cap.supported, "{model}");
            assert!(!cap.options.contains(&"none".to_string()), "{model} must not offer none");
            assert_eq!(cap.options, expected_opts, "{model}");
        }

        // 4. Fixed single-tier pure reasoning → supported = false (no fake pills)
        for (provider, model) in [
            ("deepseek", "deepseek-reasoner"),
            ("custom", "deepseek/deepseek-r1-0528"),
            ("custom", "qwq-32b"),
            ("openai", "o1-mini"),
            ("openai", "o1-preview"),
        ] {
            let cap = classify_model_offline(provider, None, model);
            assert_eq!(cap.category, ReasoningCategory::FixedReasoning, "{model}");
            assert!(!cap.supported, "{model}");
            assert!(cap.options.is_empty(), "{model}");
        }
    }

    #[test]
    fn recommended_effort_adapts_to_lantern_reading_slots() {
        let hybrid = vec_strings(&["none", "low", "medium", "high"]);
        let pure = vec_strings(&["low", "medium", "high"]);
        let toggle = vec_strings(&["none", "enabled"]);

        // Fast lookup / pre-gloss / weave: hybrid → none, pure → low
        assert_eq!(
            recommended_effort_for_purpose(&hybrid, true, false, AiRequestPurpose::Utility, false).as_deref(),
            Some("none")
        );
        assert_eq!(
            recommended_effort_for_purpose(&pure, true, false, AiRequestPurpose::BackgroundUtility, false).as_deref(),
            Some("low")
        );
        assert_eq!(
            recommended_effort_for_purpose(&toggle, true, false, AiRequestPurpose::Utility, false).as_deref(),
            Some("none")
        );

        // Shared general reading model on Chat: hybrid → none, pure → low
        assert_eq!(
            recommended_effort_for_purpose(&hybrid, true, false, AiRequestPurpose::Chat, false).as_deref(),
            Some("none")
        );
        assert_eq!(
            recommended_effort_for_purpose(&pure, true, false, AiRequestPurpose::Chat, false).as_deref(),
            Some("low")
        );

        // Dedicated deep discussion slot: hybrid & pure → low; toggle → enabled
        assert_eq!(
            recommended_effort_for_purpose(&hybrid, true, false, AiRequestPurpose::Chat, true).as_deref(),
            Some("low")
        );
        assert_eq!(
            recommended_effort_for_purpose(&pure, true, false, AiRequestPurpose::Chat, true).as_deref(),
            Some("low")
        );
        assert_eq!(
            recommended_effort_for_purpose(&toggle, true, false, AiRequestPurpose::Chat, true).as_deref(),
            Some("enabled")
        );

        // Whole-book analysis: hybrid → low
        assert_eq!(
            recommended_effort_for_purpose(&hybrid, true, false, AiRequestPurpose::Analysis, false).as_deref(),
            Some("low")
        );

        // Generic / unsupported: no forced recommendation
        assert_eq!(
            recommended_effort_for_purpose(&pure, true, true, AiRequestPurpose::Chat, false),
            None
        );
        assert_eq!(
            recommended_effort_for_purpose(&[], false, false, AiRequestPurpose::Utility, false),
            None
        );
    }

    #[test]
    fn cross_vendor_protocol_mapping_is_exact() {
        // DashScope Qwen3
        let mut body = json!({ "model": "qwen3-32b" });
        assert!(apply_openai_compat_reasoning(
            &mut body,
            "custom",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "qwen3-32b",
            Some("none"),
        ));
        assert_eq!(body["enable_thinking"], false);
        assert!(body.get("thinking_budget").is_none());

        let mut body = json!({ "model": "qwen3-32b" });
        assert!(apply_openai_compat_reasoning(
            &mut body,
            "custom",
            "https://dashscope.aliyuncs.com/compatible-mode/v1",
            "qwen3-32b",
            Some("high"),
        ));
        assert_eq!(body["enable_thinking"], true);
        assert_eq!(body["thinking_budget"], 12_000);

        // Zhipu GLM-4.5 & Doubao Seed 1.6
        for (url, model) in [
            ("https://open.bigmodel.cn/api/paas/v4", "glm-4.5"),
            ("https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-1-6-250615"),
        ] {
            let mut off = json!({ "model": model });
            apply_openai_compat_reasoning(&mut off, "custom", url, model, Some("none"));
            assert_eq!(off["thinking"]["type"], "disabled");

            let mut on = json!({ "model": model });
            apply_openai_compat_reasoning(&mut on, "custom", url, model, Some("high"));
            assert_eq!(on["thinking"]["type"], "enabled");
            assert!(on.get("reasoning_effort").is_none());
        }

        // Ollama
        let mut ollama_off = json!({ "model": "qwen3:8b" });
        apply_openai_compat_reasoning(&mut ollama_off, "ollama", "http://localhost:11434", "qwen3:8b", Some("none"));
        assert_eq!(ollama_off["think"], false);

        let mut ollama_on = json!({ "model": "qwen3:8b" });
        apply_openai_compat_reasoning(&mut ollama_on, "ollama", "http://localhost:11434", "qwen3:8b", Some("enabled"));
        assert_eq!(ollama_on["think"], true);
        let mut ollama_level = json!({ "model": "gpt-oss:20b" });
        apply_openai_compat_reasoning(&mut ollama_level, "ollama", "http://localhost:11434", "gpt-oss:20b", Some("high"));
        assert_eq!(ollama_level["think"], "high");
        // A boolean-only model keeps `true` for any level, saved or offered.
        let mut ollama_bool = json!({ "model": "qwen3:8b" });
        apply_openai_compat_reasoning(&mut ollama_bool, "ollama", "http://localhost:11434", "qwen3:8b", Some("high"));
        assert_eq!(ollama_bool["think"], true);

        // Default injects nothing
        let mut def = json!({ "model": "o3" });
        assert!(!apply_openai_compat_reasoning(&mut def, "openai", "https://api.openai.com", "o3", Some("default")));
        assert!(def.get("reasoning_effort").is_none());

        // Gemini native thinkingConfig
        assert_eq!(
            gemini_native_thinking_config("gemini-2.5-flash", Some("none")),
            Some(json!({ "thinkingBudget": 0 }))
        );
        assert_eq!(
            gemini_native_thinking_config("gemini-2.5-flash", Some("medium")),
            Some(json!({ "thinkingBudget": 4_096 }))
        );
        assert_eq!(
            gemini_native_thinking_config("gemini-2.5-pro", Some("none")),
            Some(json!({ "thinkingBudget": 1_024 }))
        );
        assert_eq!(
            gemini_native_thinking_config("gemini-2.5-flash", Some("default")),
            None
        );
    }

    #[test]
    fn thinking_never_eats_into_the_answer_room() {
        for (asked, effort, sent) in [(4_000, "medium", 8_096), (8_000, "medium", 12_096), (8_000, "low", 9_024)] {
            let mut body = json!({ "model": "claude-haiku-4-5", "max_tokens": asked });
            apply_anthropic_reasoning(&mut body, "claude-haiku-4-5", Some(effort));
            assert_eq!(body["max_tokens"], sent, "{asked} at {effort}");
        }
    }

    #[test]
    fn anthropic_budget_thinking_guards_max_tokens_and_sampling_params() {
        let mut body = json!({
            "model": "claude-sonnet-4-5-20250929",
            "max_tokens": 4096,
            "temperature": 0.3,
            "top_k": 40,
            "top_p": 0.9,
        });
        apply_anthropic_reasoning(&mut body, "claude-sonnet-4-5-20250929", Some("high"));
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["thinking"]["budget_tokens"], 12_000);
        assert!(
            body["max_tokens"].as_u64().unwrap() > 12_000,
            "max_tokens must strictly exceed budget_tokens: {body}"
        );
        assert!(body.get("temperature").is_none(), "temperature must be stripped");
        assert!(body.get("top_k").is_none(), "top_k must be stripped");
        assert!(body.get("top_p").is_none(), "top_p must be stripped");

        // Claude 3.7 with off/default omits thinking and preserves temperature
        let mut c37_off = json!({
            "model": "claude-3-7-sonnet-20250219",
            "max_tokens": 4096,
            "temperature": 0.3,
        });
        apply_anthropic_reasoning(&mut c37_off, "claude-3-7-sonnet-20250219", Some("none"));
        assert!(c37_off.get("thinking").is_none());
        assert_eq!(c37_off["temperature"], 0.3);
    }

    #[test]
    fn level1_parsers_read_openrouter_gemini_and_ollama_metadata() {
        // OpenRouter / LiteLLM supported_parameters
        let or_reasoning = json!({
            "id": "anthropic/claude-sonnet-4",
            "supported_parameters": ["temperature", "max_tokens", "reasoning", "include_reasoning"]
        });
        assert_eq!(
            capabilities_from_supported_parameters("custom", Some("https://openrouter.ai/api/v1"), "anthropic/claude-sonnet-4", &or_reasoning),
            Some((vec_strings(&["none", "low", "medium", "high"]), true))
        );
        let or_plain = json!({
            "id": "custom/plain-chat",
            "supported_parameters": ["temperature", "max_tokens"]
        });
        assert_eq!(
            capabilities_from_supported_parameters("custom", Some("https://openrouter.ai/api/v1"), "custom/plain-chat", &or_plain),
            Some((Vec::new(), false))
        );

        // Gemini native models list
        let gemini = json!({
            "models": [
                { "name": "models/gemini-2.5-flash", "thinking": true },
                { "name": "models/gemini-2.5-pro", "thinking": true },
                { "name": "models/gemini-2.0-flash", "thinking": false }
            ]
        });
        let reports = gemini_native_effort_reports(Some("https://generativelanguage.googleapis.com/v1beta"), &gemini);
        assert!(reports.iter().any(|(id, opts, sup)| id == "gemini-2.5-flash" && *sup && opts.contains(&"none".to_string())));
        assert!(reports.iter().any(|(id, opts, sup)| id == "gemini-2.5-pro" && *sup && !opts.contains(&"none".to_string())));
        assert!(reports.iter().any(|(id, opts, sup)| id == "gemini-2.0-flash" && !*sup && opts.is_empty()));

        // Ollama /api/show capabilities
        let show_yes = json!({ "capabilities": ["completion", "tools", "thinking"] });
        assert_eq!(
            parse_ollama_show_capabilities("qwen3:8b", &show_yes),
            Some((vec_strings(&["none", "enabled"]), true))
        );
        let show_no = json!({ "capabilities": ["completion", "tools"] });
        assert_eq!(
            parse_ollama_show_capabilities("llama3.2:latest", &show_no),
            Some((Vec::new(), false))
        );

        // Newer Ollama: `thinking.values` names what `think` takes.
        let toggle = json!({
            "capabilities": ["completion", "thinking"],
            "thinking": { "values": [false, true], "default": true }
        });
        assert_eq!(
            parse_ollama_show_capabilities("gemma4:latest", &toggle),
            Some((vec_strings(&["none", "enabled"]), true))
        );
        let levels = json!({
            "capabilities": ["completion", "thinking"],
            "thinking": { "values": ["low", "medium", "high"], "default": "medium" }
        });
        assert_eq!(
            parse_ollama_show_capabilities("gpt-oss:20b", &levels),
            Some((vec_strings(&["low", "medium", "high"]), true))
        );
        let off_only = json!({ "capabilities": ["completion"], "thinking": { "values": [false] } });
        assert_eq!(
            parse_ollama_show_capabilities("llama3.2:latest", &off_only),
            Some((Vec::new(), false))
        );
    }

    #[test]
    fn think_tag_splitter_handles_split_chunks_and_protects_json() {
        let mut splitter = ThinkTagSplitter::default();
        let chunks = [
            "  <thi",
            "nk>Let me check {\"bad\": true} first.</th",
            "ink>\n\n{\"word\":\"lantern\",\"gloss\":\"灯笼\"}",
        ];
        let mut reasoning = String::new();
        let mut content = String::new();
        for chunk in chunks {
            let out = splitter.push(chunk);
            reasoning.push_str(&out.reasoning);
            content.push_str(&out.content);
        }
        let tail = splitter.finish();
        reasoning.push_str(&tail.reasoning);
        content.push_str(&tail.content);

        assert_eq!(reasoning, "Let me check {\"bad\": true} first.");
        assert_eq!(content, "{\"word\":\"lantern\",\"gloss\":\"灯笼\"}");
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(parsed["word"], "lantern");

        // Normal text with `<` passes through untouched.
        assert_eq!(strip_think_blocks("a < b and c > d"), "a < b and c > d");
    }
}
