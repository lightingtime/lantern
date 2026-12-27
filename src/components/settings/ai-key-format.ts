/**
 * Whether a pasted API key looks like one from the service it was pasted for.
 *
 * A hint, never a gate: the key is saved and checked either way, and the
 * service has the last word. What this catches is the common mix-up before
 * any request goes out — a Claude sign-in token or an Admin key pasted where
 * an API key belongs, one service's key pasted into another's field.
 *
 * Prefixes, checked 12-07:
 * - Anthropic: API keys begin `sk-ant-api`; `sk-ant-oat` is the token a
 *   Claude sign-in (`claude setup-token`) gives, which the API key header does
 *   not take; `sk-ant-admin` is an Admin API key, which "can't call Claude"
 *   (https://platform.claude.com/docs/en/manage-claude/authentication).
 * - OpenAI and DeepSeek: `sk-` (OpenAI's project and service-account keys
 *   carry more after it, `sk-proj-`, `sk-svcacct-`). The two cannot be told
 *   apart by their keys, so neither is flagged as the other.
 * - Google Gemini: Google AI Studio authorization keys start with `AQ.` (default
 *   since 2026-05-28) and legacy standard keys start with `AIza`.
 * Custom (OpenAI-compatible) services and local model servers: a relay issues
 * keys in any shape, so nothing is checked.
 */

export type KeyFormatProblem =
  /** A Claude sign-in token, not an API key. */
  | "loginToken"
  /** An Anthropic Admin API key: manages an organization, cannot call Claude. */
  | "adminKey"
  /** Looks like a key from the named other service. */
  | "otherService"
  /** Not shaped like this service's keys at all. */
  | "unexpected";

export interface KeyFormatCheck {
  problem: KeyFormatProblem;
  /** For `otherService`: the provider the key looks like it is from. */
  looksLike?: "anthropic" | "openai";
}

const CHECKED = new Set(["anthropic", "openai", "deepseek", "gemini"]);

export function keyFormatCheck(provider: string, key: string): KeyFormatCheck | null {
  const value = key.trim();
  if (!CHECKED.has(provider) || value.length < 8) return null;
  const anthropicShaped = value.startsWith("sk-ant-");
  if (provider === "anthropic") {
    if (value.startsWith("sk-ant-api")) return null;
    if (value.startsWith("sk-ant-oat")) return { problem: "loginToken" };
    if (value.startsWith("sk-ant-admin")) return { problem: "adminKey" };
    if (anthropicShaped) return null;
    if (value.startsWith("sk-")) return { problem: "otherService", looksLike: "openai" };
    return { problem: "unexpected" };
  }
  if (provider === "gemini") {
    if (value.startsWith("AQ.") || value.startsWith("AIza")) return null;
    if (anthropicShaped) return { problem: "otherService", looksLike: "anthropic" };
    if (value.startsWith("sk-")) return { problem: "otherService", looksLike: "openai" };
    return { problem: "unexpected" };
  }
  if (anthropicShaped) return { problem: "otherService", looksLike: "anthropic" };
  if (value.startsWith("sk-")) return null;
  return { problem: "unexpected" };
}
