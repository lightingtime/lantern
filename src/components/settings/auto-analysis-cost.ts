/**
 * What the automatic jobs cost over one whole book, and how the checklist
 * groups them.
 *
 * The figures are a measurement, not a guess: `src-tauri/src/commands/
 * book_cost_measure.rs` runs every book-sized job over *Pride and Prejudice*
 * (122 000 words, 65 sections) through the real prompts and router against a
 * fake provider (12-06, H3). Calls and input are exact; output follows the
 * stated rules in that file. Rerun it when a job's prompt or chunking changes
 * and copy the numbers here.
 *
 * Money is only ever a rough sum at a recognised model's official price
 * (`ai-prices.ts`); a model Lantern does not recognise gets token counts.
 */

import { CNY_PER_USD, costUsd, knownModel } from "./ai-prices.ts";

export interface BookTokenUse {
  /** Every input token sent, cached or not. */
  input: number;
  /** The part of `input` a provider's prompt cache serves. */
  cachedInput: number;
  output: number;
}

/** One novel the size of *Pride and Prejudice*, per job, every chapter opened once. */
export const BOOK_JOB_USE: Readonly<Record<string, BookTokenUse>> = {
  grounding_context: { input: 2_320_260, cachedInput: 1_916_032, output: 24_520 },
  book_summary: { input: 191_799, cachedInput: 0, output: 13_913 },
  person_aliases: { input: 306, cachedInput: 0, output: 501 },
  // 72 passages at the tokens per request Haiku 5.5 used on ten of them, its thinking included.
  // Plus an estimate for what each chapter changes: 200k in, 75k out.
  book_relations: { input: 452_000, cachedInput: 0, output: 197_000 },
  pregloss: { input: 200_875, cachedInput: 0, output: 222_796 },
  sentence_gloss: { input: 203_361, cachedInput: 0, output: 112_340 },
  reading_review: { input: 141, cachedInput: 0, output: 390 },
};

/** Words in the measured book, for 「以 12 万词的小说计」. */
export const MEASURED_BOOK_WORDS = 122_428;

/**
 * The checklist's three groups, in the reader's words: what runs while
 * reading, what a discussion leans on, what is built up over time. A job id
 * this build does not list falls into the last group rather than vanishing —
 * a switch the reader cannot see is a switch they cannot turn off.
 */
export const CHECKLIST_GROUPS = [
  { id: "reading", jobs: ["pregloss", "sentence_gloss", "weave", "book_relations"] },
  { id: "discussion", jobs: ["book_summary", "grounding_context", "person_aliases"] },
  { id: "accumulated", jobs: ["reading_review", "followup_difficulty", "user_profile", "review_pile_curation"] },
] as const;

export type ChecklistGroupId = (typeof CHECKLIST_GROUPS)[number]["id"];

export function groupJobs<T extends { id: string }>(jobs: readonly T[]): [ChecklistGroupId, T[]][] {
  const placed = new Set<string>();
  const groups = CHECKLIST_GROUPS.map(({ id, jobs: ids }) => {
    const members = ids.flatMap((jobId) => jobs.filter((job) => job.id === jobId));
    members.forEach((job) => placed.add(job.id));
    return [id, members] as [ChecklistGroupId, T[]];
  });
  const rest = jobs.filter((job) => !placed.has(job.id));
  groups[groups.length - 1][1].push(...rest);
  return groups.filter(([, members]) => members.length > 0);
}

/** Tokens one book costs with these jobs on. */
export function bookTokens(enabledJobIds: Iterable<string>): BookTokenUse {
  const sum: BookTokenUse = { input: 0, cachedInput: 0, output: 0 };
  for (const id of enabledJobIds) {
    const use = BOOK_JOB_USE[id];
    if (!use) continue;
    sum.input += use.input;
    sum.cachedInput += use.cachedInput;
    sum.output += use.output;
  }
  return sum;
}

/**
 * Yuan one book costs with these jobs on, at `modelId`'s official peak price
 * with the measured cache hits, or `null` when Lantern does not know the model.
 */
export function bookCostYuan(modelId: string, enabledJobIds: Iterable<string>): number | null {
  const model = knownModel(modelId);
  if (!model) return null;
  return costUsd(model, bookTokens(enabledJobIds)) * CNY_PER_USD;
}

export interface ContextLineProfileCandidate {
  id: string;
  provider: string;
  auth_mode?: string;
  base_url: string | null;
  model: string;
  enabled: boolean;
  priority?: number;
}

export interface ContextLineCredentialCandidate {
  profile_id: string;
  enabled: boolean;
  state: string;
}

/**
 * Mirrors `ai::router::is_local_endpoint` in Rust: localhost, 127.0.0.1, or
 * `[::1]` (with optional port). Never matches lookalike hostnames such as
 * `localhost.example.com`.
 */
export function isLocalEndpoint(address: string | null | undefined): boolean {
  const trimmed = address?.trim() ?? "";
  const sep = trimmed.indexOf("://");
  if (sep < 0) return false;
  const rest = trimmed.slice(sep + 3);
  const slash = rest.indexOf("/");
  const authority = (slash >= 0 ? rest.slice(0, slash) : rest).toLowerCase();
  return ["localhost", "127.0.0.1", "[::1]"].some(
    (host) => authority === host || authority.startsWith(`${host}:`),
  );
}

/**
 * Mirrors `ai::router::uses_local_model` in Rust: Ollama, LM Studio, or any
 * compatible profile pointing at a loopback endpoint.
 */
export function isLocalProfile(
  profile: Pick<ContextLineProfileCandidate, "provider" | "base_url">,
): boolean {
  const provider = profile.provider.trim().toLowerCase();
  if (provider === "ollama" || provider === "lmstudio") return true;
  return isLocalEndpoint(profile.base_url);
}

/**
 * Mirrors `ai::router::authenticates_without_keys` in Rust: Ollama, LM Studio,
 * or OpenAI OAuth sessions need no stored API-key row to run.
 */
export function authenticatesWithoutKeys(
  profile: Pick<ContextLineProfileCandidate, "provider" | "auth_mode">,
): boolean {
  const provider = profile.provider.trim().toLowerCase();
  const authMode = (profile.auth_mode ?? "").trim().toLowerCase();
  return provider === "ollama" || provider === "lmstudio" || (provider === "openai" && authMode === "oauth");
}

/**
 * Mirrors the credential gate in `ai::router::resolve_context_line_profile`:
 * `authenticates_without_keys || !credentials_for(db, id, i64::MAX).is_empty()`
 * where `credentials_for` requires `enabled = 1 AND state != 'invalid'` (with
 * `cutoff = i64::MAX` bypassing cooldowns).
 */
export function hasUsableContextLineCredential(
  profile: Pick<ContextLineProfileCandidate, "id" | "provider" | "auth_mode">,
  credentials?: readonly ContextLineCredentialCandidate[] | null,
): boolean {
  if (authenticatesWithoutKeys(profile)) return true;
  if (!credentials) return false;
  return credentials.some(
    (cred) => cred.profile_id === profile.id && cred.enabled && cred.state !== "invalid",
  );
}

/**
 * Enabled local profiles that still require an `ai_list_credentials` lookup to
 * confirm they have a usable key (e.g. a `custom` profile pointing at
 * `http://127.0.0.1:...`). Ollama and LM Studio are keyless and need no call.
 */
export function profilesNeedingCredentialCheck(
  profiles: readonly ContextLineProfileCandidate[],
): ContextLineProfileCandidate[] {
  return profiles.filter(
    (profile) => profile.enabled && isLocalProfile(profile) && !authenticatesWithoutKeys(profile),
  );
}

export type ContextLineBackgroundResolution =
  | { kind: "explicit"; profile: ContextLineProfileCandidate | null; local: boolean }
  | { kind: "auto_local"; profile: ContextLineProfileCandidate; local: true }
  | { kind: "needs_choice"; profile: null; local: false }
  | { kind: "no_profiles"; profile: null; local: false };

/**
 * Derive how context-line generation resolves its background model, matching
 * `ai::router::resolve_context_line_profile`:
 * 1. Explicit `ai_background_profile_id` always wins (even if unavailable).
 * 2. Otherwise the first enabled local profile that either authenticates
 *    without keys (Ollama / LM Studio) or has at least one enabled non-invalid
 *    credential is picked automatically at zero cost.
 * 3. Otherwise, if at least one enabled cloud profile exists, the backend
 *    waits (`AI_BACKGROUND_NOT_CONFIGURED`) and never falls back to the main
 *    discussion model.
 */
export function resolveContextLineBackground(
  profiles: readonly ContextLineProfileCandidate[],
  backgroundProfileId: string | undefined,
  credentials?: readonly ContextLineCredentialCandidate[] | null,
): ContextLineBackgroundResolution {
  const ordered = [...profiles]
    .filter((profile) => profile.enabled)
    .sort((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
  const chosenId = (backgroundProfileId ?? "").trim();
  if (chosenId) {
    const profile =
      ordered.find((item) => item.id === chosenId)
      ?? profiles.find((item) => item.id === chosenId)
      ?? null;
    return {
      kind: "explicit",
      profile,
      local: profile ? isLocalProfile(profile) : false,
    };
  }
  const autoLocal = ordered.find(
    (profile) => isLocalProfile(profile) && hasUsableContextLineCredential(profile, credentials),
  );
  if (autoLocal) {
    return { kind: "auto_local", profile: autoLocal, local: true };
  }
  if (ordered.some((profile) => !isLocalProfile(profile))) {
    return { kind: "needs_choice", profile: null, local: false };
  }
  return { kind: "no_profiles", profile: null, local: false };
}

/**
 * Whether to show the light nudge asking the reader to pick a background model.
 * Only shown when context lines are enabled, profiles have loaded, no explicit
 * background model is chosen, no ready local model is available, and at least
 * one cloud profile is enabled.
 */
export function shouldNudgeBackgroundModel(input: {
  profiles: readonly ContextLineProfileCandidate[] | null;
  backgroundProfileId: string | undefined;
  contextLinesEnabled: boolean;
  credentials?: readonly ContextLineCredentialCandidate[] | null;
}): boolean {
  if (!input.contextLinesEnabled || !input.profiles) return false;
  return resolveContextLineBackground(input.profiles, input.backgroundProfileId, input.credentials).kind === "needs_choice";
}

/** Background-model jobs run during whole-library indexing (`book_index.rs`). */
export const LIBRARY_INDEX_JOBS_WITH_CONTEXT = ["grounding_context", "book_summary", "person_aliases"] as const;
export const LIBRARY_INDEX_JOBS_WITHOUT_CONTEXT = ["book_summary", "person_aliases"] as const;

export type LibraryIndexCostEstimate =
  | { kind: "local"; bookCount: number }
  | { kind: "yuan"; bookCount: number; yuan: number; model: string }
  | { kind: "tokens"; bookCount: number; tokens: number; model: string }
  | { kind: "needs_background"; bookCount: number };

/**
 * Rough one-time background-model cost for indexing `bookCount` pending books
 * in Settings › Search model, reusing the measured per-book figures above.
 */
export function estimateLibraryIndexCost(input: {
  bookCount: number;
  profiles: readonly ContextLineProfileCandidate[];
  backgroundProfileId: string | undefined;
  contextLinesEnabled: boolean;
  credentials?: readonly ContextLineCredentialCandidate[] | null;
}): LibraryIndexCostEstimate | null {
  const { bookCount, profiles, backgroundProfileId, contextLinesEnabled, credentials } = input;
  if (bookCount <= 0) return null;
  const resolution = resolveContextLineBackground(profiles, backgroundProfileId, credentials);
  if (resolution.kind === "no_profiles") return null;
  if (resolution.kind === "needs_choice") {
    return { kind: "needs_background", bookCount };
  }
  if (resolution.local) {
    return { kind: "local", bookCount };
  }
  const profile = resolution.profile;
  if (!profile || !profile.enabled) return null;
  const jobs = contextLinesEnabled
    ? LIBRARY_INDEX_JOBS_WITH_CONTEXT
    : LIBRARY_INDEX_JOBS_WITHOUT_CONTEXT;
  const perBookYuan = bookCostYuan(profile.model, jobs);
  if (perBookYuan !== null) {
    return {
      kind: "yuan",
      bookCount,
      yuan: Math.max(perBookYuan * bookCount, 0.01),
      model: profile.model,
    };
  }
  const perBookTokens = bookTokens(jobs);
  return {
    kind: "tokens",
    bookCount,
    tokens: (perBookTokens.input + perBookTokens.output) * bookCount,
    model: profile.model,
  };
}

export interface IndexOptimizeSnapshot {
  phase: "context" | "embed";
  done: number;
  total: number;
  /** `0–1` when `total > 0`, or `null` for an indeterminate sweep. */
  fraction: number | null;
}

/**
 * Derive the slim search-optimization progress shown in the AI panel from an
 * `ai-index-progress-{bookId}` payload. Only `context` and `embed` while
 * `state === "running"` render here — `chunk` and `summarize` already have
 * their own status rows, and terminal states hide the bar.
 */
export function deriveIndexOptimizeProgress(
  progress: { state: string; phase: string; done: number; total: number } | null | undefined,
): IndexOptimizeSnapshot | null {
  if (!progress || progress.state !== "running") return null;
  if (progress.phase !== "context" && progress.phase !== "embed") return null;
  const total = Number.isFinite(progress.total) && progress.total > 0 ? progress.total : 0;
  const done = Number.isFinite(progress.done) && progress.done > 0 ? progress.done : 0;
  const fraction = total > 0 ? Math.min(1, Math.max(0, done / total)) : null;
  return { phase: progress.phase, done, total, fraction };
}
