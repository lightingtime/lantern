/**
 * Adaptive thinking-depth capability helpers for the model settings UI.
 *
 * Mirrors the Level 2 offline classification in `src-tauri/src/ai/reasoning.rs`
 * so the UI renders the right controls on frame 0 without flickering fake pills
 * for non-reasoning models while `ai_reasoning_effort_options` resolves, and so
 * Lantern's reading-scenario recommendation (`关闭（推荐）` / `低（推荐）`) stays
 * in lockstep with backend routing.
 */
import type { AiEffortHints } from "./ai-profile.ts";
import type { AiRole } from "./ai-roles.ts";

export type ReasoningCategory =
  | "non_reasoning"
  | "hybrid"
  | "pure_reasoning"
  | "fixed_reasoning"
  | "unknown";

export interface OfflineReasoningCapability {
  category: ReasoningCategory;
  supported: boolean;
  options: string[];
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

const MODEL_VENDOR_PREFIXES = [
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
] as const;

const LEVEL_ORDER: readonly string[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "enabled",
  "high",
  "x-high",
  "xhigh",
  "max",
];

function baseUrlHost(baseUrl: string | null | undefined): string {
  const raw = baseUrl?.trim() ?? "";
  if (!raw) return "";
  const afterScheme = raw.includes("://") ? raw.slice(raw.indexOf("://") + 3) : raw;
  const authority = afterScheme.split("/")[0] ?? "";
  const hostPort = authority.includes("@") ? authority.slice(authority.lastIndexOf("@") + 1) : authority;
  const host = hostPort.startsWith("[")
    ? hostPort.slice(0, hostPort.indexOf("]") + 1)
    : hostPort.split(":")[0] ?? "";
  return host.trim().toLowerCase();
}

export function normalizeModelId(model: string): string {
  let value = model.trim().toLowerCase();
  if (value.startsWith("models/")) value = value.slice("models/".length);
  const slash = value.lastIndexOf("/");
  if (slash >= 0 && slash < value.length - 1) value = value.slice(slash + 1);
  for (const prefix of MODEL_VENDOR_PREFIXES) {
    if (value.startsWith(prefix)) {
      value = value.slice(prefix.length);
      break;
    }
  }
  const colon = value.indexOf(":");
  if (colon > 0) value = value.slice(0, colon);
  return value;
}

function parseClaudeModel(model: string): { family: string; major: number; minor: number } | null {
  const lower = model.toLowerCase();
  const idx = lower.indexOf("claude-");
  if (idx < 0) return null;
  const tokens = lower.slice(idx + "claude-".length).split(/[-.@:]/).filter(Boolean);
  if (tokens.length === 0) return null;
  const asVersion = (token: string | undefined): number | null => {
    if (!token || token.length > 2 || !/^\d+$/.test(token)) return null;
    return Number(token);
  };
  let pos = 0;
  let family = "";
  if (asVersion(tokens[0]) == null) {
    family = tokens[0];
    pos = 1;
  }
  const major = asVersion(tokens[pos]);
  if (major == null) return null;
  const minor = asVersion(tokens[pos + 1]) ?? 0;
  return { family, major, minor };
}

export function classifyModelOffline(
  provider: string,
  baseUrl: string | null | undefined,
  model: string,
): OfflineReasoningCapability {
  const norm = normalizeModelId(model);
  if (!norm) {
    return { category: "unknown", supported: true, options: ["low", "medium", "high"] };
  }
  const host = baseUrlHost(baseUrl);
  const isOllama = provider === "ollama" || (host === "localhost" && (baseUrl ?? "").includes(":11434"));

  // Fixed single-tier pure reasoning (no Off, no effort levels).
  if (
    norm === "deepseek-reasoner"
    || norm.startsWith("deepseek-reasoner-")
    || norm === "deepseek-r1"
    || norm.startsWith("deepseek-r1-")
    || norm === "qwq"
    || norm.startsWith("qwq-")
    || norm.startsWith("glm-z1")
    || norm.startsWith("doubao-1-5-thinking")
    || norm.startsWith("doubao-1.5-thinking")
    || norm.startsWith("doubao-thinking")
    || norm.startsWith("gemini-2.0-flash-thinking")
    || norm === "o1-mini"
    || norm.startsWith("o1-mini-")
    || norm === "o1-preview"
    || norm.startsWith("o1-preview-")
    || norm.startsWith("kimi-k2-thinking")
  ) {
    return { category: "fixed_reasoning", supported: false, options: [] };
  }

  // OpenAI non-reasoning
  if (
    norm === "gpt-4o"
    || norm.startsWith("gpt-4o-")
    || norm === "chatgpt-4o"
    || norm.startsWith("chatgpt-4o-")
    || norm === "gpt-4.1"
    || norm.startsWith("gpt-4.1-")
    || norm === "gpt-4-turbo"
    || norm.startsWith("gpt-4-turbo-")
    || norm === "gpt-4"
    || norm.startsWith("gpt-4-")
    || norm === "gpt-4.5"
    || norm.startsWith("gpt-4.5-")
    || norm.startsWith("gpt-3.5")
  ) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // OpenAI pure reasoning
  if (
    norm === "o1"
    || norm.startsWith("o1-")
    || norm === "o3"
    || norm.startsWith("o3-")
    || norm === "o4-mini"
    || norm.startsWith("o4-mini-")
    || norm === "o4"
    || norm.startsWith("o4-")
    || norm === "gpt-5"
    || norm.startsWith("gpt-5-")
    || norm.startsWith("gpt-5.")
  ) {
    return { category: "pure_reasoning", supported: true, options: ["low", "medium", "high"] };
  }

  // Anthropic Claude
  const claude = parseClaudeModel(norm);
  if (claude) {
    if (
      claude.family === "fable"
      || claude.family === "mythos"
      || (claude.family === "opus" && (claude.major > 5 || (claude.major === 5 && claude.minor >= 5)))
    ) {
      return { category: "pure_reasoning", supported: true, options: ["low", "medium", "high"] };
    }
    if ((claude.major === 3 && claude.minor >= 7) || claude.major >= 4) {
      return { category: "hybrid", supported: true, options: ["none", "low", "medium", "high"] };
    }
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // Google Gemini
  if (norm.startsWith("gemini-")) {
    if (
      norm.startsWith("gemini-2.5-flash")
      || norm.startsWith("gemini-3-flash")
      || norm.startsWith("gemini-3.0-flash")
      || norm.startsWith("gemini-3.5-flash-0")
      || norm === "gemini-3.5-flash"
    ) {
      return { category: "hybrid", supported: true, options: ["none", "low", "medium", "high"] };
    }
    if (
      norm.startsWith("gemini-2.5-pro")
      || norm.startsWith("gemini-3-pro")
      || norm.startsWith("gemini-3.0-pro")
      || norm.startsWith("gemini-3.1-")
      || norm.startsWith("gemini-3.5-")
      || norm.startsWith("gemini-3.6-")
      || norm.startsWith("gemini-3.7-")
      || norm.startsWith("gemini-3.8-")
      || norm.startsWith("gemini-4-")
    ) {
      return { category: "pure_reasoning", supported: true, options: ["low", "medium", "high"] };
    }
    if (norm.startsWith("gemini-1.") || norm.startsWith("gemini-2.0-")) {
      return { category: "non_reasoning", supported: false, options: [] };
    }
  }

  // DeepSeek
  if (
    norm === "deepseek-chat"
    || norm.startsWith("deepseek-chat-")
    || norm === "deepseek-v3"
    || norm.startsWith("deepseek-v3-")
    || norm.startsWith("deepseek-v2")
    || norm.startsWith("deepseek-coder")
  ) {
    return { category: "non_reasoning", supported: false, options: [] };
  }
  if (
    norm === "deepseek-v4"
    || norm.startsWith("deepseek-v4-")
    || norm === "deepseek-flash"
    || norm.startsWith("deepseek-flash-")
    || norm === "deepseek-pro"
    || norm.startsWith("deepseek-pro-")
  ) {
    return { category: "hybrid", supported: true, options: ["none", "low", "medium", "high"] };
  }

  // Alibaba Qwen
  if (norm === "qwen3" || norm.startsWith("qwen3-") || norm.startsWith("qwen3.")) {
    return {
      category: "hybrid",
      supported: true,
      options: isOllama ? ["none", "enabled"] : ["none", "low", "medium", "high"],
    };
  }
  if (
    norm === "qwen-plus"
    || norm.startsWith("qwen-plus-")
    || norm === "qwen-max"
    || norm.startsWith("qwen-max-")
    || norm === "qwen-turbo"
    || norm.startsWith("qwen-turbo-")
    || norm === "qwen-long"
    || norm.startsWith("qwen-long-")
    || norm.startsWith("qwen2")
    || norm.startsWith("qwen1")
    || norm.startsWith("qwen-vl")
  ) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // Zhipu GLM
  if (norm.startsWith("glm-4.5") || norm.startsWith("glm-4-5") || norm.startsWith("glm-4.6")) {
    return { category: "hybrid", supported: true, options: ["none", "enabled"] };
  }
  if (norm === "glm-4" || norm.startsWith("glm-4-") || norm.startsWith("glm-3")) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // ByteDance Doubao
  if (norm.startsWith("doubao-seed-1-6") || norm.startsWith("doubao-seed-1.6")) {
    return { category: "hybrid", supported: true, options: ["none", "enabled"] };
  }
  if (
    norm.startsWith("doubao-1-5-pro")
    || norm.startsWith("doubao-1.5-pro")
    || norm.startsWith("doubao-1-5-lite")
    || norm.startsWith("doubao-1.5-lite")
    || norm.startsWith("doubao-pro")
    || norm.startsWith("doubao-lite")
  ) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // xAI Grok
  if (norm.startsWith("grok-3-mini")) {
    return { category: "pure_reasoning", supported: true, options: ["low", "high"] };
  }
  if (norm === "grok-4" || norm.startsWith("grok-4-")) {
    return { category: "pure_reasoning", supported: true, options: ["low", "medium", "high"] };
  }
  if (norm === "grok-3" || norm.startsWith("grok-3-") || norm.startsWith("grok-2")) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  // Common open-weights non-reasoning
  if (
    norm.startsWith("llama-3")
    || norm.startsWith("llama3")
    || norm.startsWith("llama-4")
    || norm.startsWith("llama4")
    || norm.startsWith("mistral-")
    || norm.startsWith("mixtral-")
    || norm.startsWith("gemma-")
    || norm.startsWith("gemma2")
    || norm.startsWith("gemma3")
    || norm.startsWith("phi-3")
    || norm.startsWith("moonshot-v1")
  ) {
    return { category: "non_reasoning", supported: false, options: [] };
  }

  return { category: "unknown", supported: true, options: ["low", "medium", "high"] };
}

export function inferOfflineEffortHints(
  provider: string,
  baseUrl: string | null | undefined,
  model: string,
): AiEffortHints {
  const cap = classifyModelOffline(provider, baseUrl, model);
  if (cap.category === "unknown") {
    return { options: cap.options, updated_at: null, source: "generic", supported: true };
  }
  return {
    options: cap.options,
    updated_at: null,
    source: "catalog",
    supported: cap.supported,
  };
}

/**
 * Reading-scenario recommended effort for a model based on its assigned Lantern roles:
 * - Dedicated discussion slot (`discussion` only): `low` (or `enabled` for toggle-only models).
 * - General / fast lookup / background / unassigned: `none` for hybrid, `low` for pure reasoning.
 * - Unknown (`generic`) or unsupported models: `null`.
 */
export function recommendedEffortForRole(
  hints: AiEffortHints,
  roles: readonly AiRole[] = [],
): string | null {
  if (!hints.supported || hints.options.length === 0 || hints.source === "generic") {
    return null;
  }
  const has = (level: string) => hints.options.includes(level);
  const lowestNonZero = (): string | null => {
    for (const candidate of ["low", "minimal", "medium", "enabled"]) {
      if (has(candidate)) return candidate;
    }
    return hints.options.find((opt) => opt !== "none") ?? null;
  };
  const isDedicatedDiscussion =
    roles.includes("discussion") && !roles.includes("lookup") && !roles.includes("background");

  if (isDedicatedDiscussion) {
    return lowestNonZero();
  }
  return has("none") ? "none" : lowestNonZero();
}

export interface EffortControlModel {
  visible: boolean;
  options: { value: string; label: string }[];
  value: string;
  recommended: string | null;
}

/**
 * Compute the exact UI control state for `AiModelDetail`:
 * - Non-reasoning / fixed-tier models → `visible: false` (0 DOM placeholder).
 * - Real supported levels ordered lowest → highest, followed by `default` (`跟随默认`).
 * - Recommended level carries `（推荐）` / `(Rec.)` and is active when no explicit choice is saved.
 */
export function buildEffortControl({
  hints,
  currentEffort,
  roles = [],
  t,
}: {
  hints: AiEffortHints;
  currentEffort: string | null | undefined;
  roles?: readonly AiRole[];
  t: Translate;
}): EffortControlModel {
  const saved = currentEffort?.trim() || null;
  const hasExplicitNonDefault = Boolean(saved && saved !== "default");
  const visible = hints.supported || hasExplicitNonDefault;
  if (!visible) {
    return { visible: false, options: [], value: "default", recommended: null };
  }

  const levels = hints.options.filter((level) => level !== "" && level !== "default");
  if (hasExplicitNonDefault && saved && !levels.includes(saved)) {
    levels.push(saved);
  }
  levels.sort((a, b) => {
    const ai = LEVEL_ORDER.indexOf(a);
    const bi = LEVEL_ORDER.indexOf(b);
    if (ai === -1 && bi === -1) return 0;
    if (ai === -1) return 1;
    if (bi === -1) return -1;
    return ai - bi;
  });

  const recommended = recommendedEffortForRole(hints, roles);
  const labelFor = (level: string) => {
    const base = t(`settings.models.effortLevel.${level}`, { defaultValue: level });
    return level === recommended ? t("settings.models.effortRecommended", { label: base }) : base;
  };

  const options = [
    ...levels.map((level) => ({ value: level, label: labelFor(level) })),
    { value: "default", label: t("settings.models.effortLevel.default") },
  ];

  const value = saved ?? recommended ?? "default";
  return { visible: true, options, value, recommended };
}

/** Convert a UI capsule selection into the stored `ai_profiles.reasoning_effort` value. */
export function toStoredEffort(nextValue: string, recommended: string | null): string | null {
  if (nextValue === "default") {
    return recommended ? "default" : null;
  }
  return nextValue || null;
}
