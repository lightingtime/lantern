// Explicit extensions: the node test runner loads this module directly.
import { parseAiFailure } from "../../utils/aiFailure.ts";
import { PASSING_KINDS } from "../../utils/aiAutoRetry.ts";
import { answeringModelOf, type AnsweringModel } from "./formatMisses.ts";
import { LearningCardStreamParser, settleCard } from "./streaming.ts";
import type { CardDesignConfigV1, LearningCardKind, LearningCardResult, LearningModuleId } from "./types.ts";

/**
 * How one learning card is asked for.
 *
 * Every request carries the same instructions and context again, so splitting
 * costs tokens. Measured on 2026-12-24 with Haiku 5.5 and GPT Luna (three
 * cards per size, so only a rough guide): up to 13 modules, one request reads
 * as well as two. At 21, three requests finished sooner on both and the main
 * explanation came out longer.
 */
export const SPLIT_ABOVE = 13;
export const MAX_MODULES_PER_REQUEST = 7;
export const MAX_REQUESTS = 3;

/**
 * Which modules go in which request. Dealt out in turn rather than cut into
 * blocks, so the requests fill the card from the top together.
 */
export function planCardRequests(ids: readonly LearningModuleId[]): LearningModuleId[][] {
  if (ids.length === 0) return [];
  const count = ids.length <= SPLIT_ABOVE ? 1 : Math.min(MAX_REQUESTS, Math.ceil(ids.length / MAX_MODULES_PER_REQUEST));
  return Array.from({ length: count }, (_, start) => ids.filter((_id, index) => index % count === start));
}

export function enabledModuleIds(config: CardDesignConfigV1, kind: LearningCardKind): LearningModuleId[] {
  return config.cards[kind].modules.filter((module) => module.enabled).map((module) => module.id);
}

/** The card design with only `ids` switched on for `kind`. */
function configFor(config: CardDesignConfigV1, kind: LearningCardKind, ids: readonly LearningModuleId[]) {
  const card = config.cards[kind];
  return {
    ...config,
    cards: {
      ...config.cards,
      [kind]: {
        ...card,
        modules: card.modules.map((module) => ({ ...module, enabled: module.enabled && ids.includes(module.id) })),
      },
    },
  };
}

/** What the card asks about, as `ai_learning_card` takes it. */
export interface CardQuestion {
  text: string;
  context?: string | null;
  /** Which of several places in `context` is meant (`SelectionSentenceContext.occurrence`). */
  occurrence?: string | null;
  weaveReplacements?: unknown;
  kind: LearningCardKind;
  bookTitle?: string | null;
  bookAuthor?: string | null;
  chapter?: string | null;
  config: CardDesignConfigV1;
}

export interface CardAnswer extends LearningCardResult {
  /** Requested modules this answer lost; what the model left out on purpose is not in it. */
  missing?: LearningModuleId[];
  provenance?: { profileId?: string; provider?: string; model?: string };
}

interface StreamChunk {
  delta: string;
  reasoning_delta?: string;
  done: boolean;
}

/** Tauri's `invoke` and `listen`, handed in so a test can stand in for both. */
export interface CardTransport {
  invoke: <T>(command: string, args: Record<string, unknown>) => Promise<T>;
  listen: (event: string, onChunk: (chunk: StreamChunk) => void) => Promise<() => void>;
  createId: () => string;
}

export interface AskCardOptions {
  question: CardQuestion;
  ids: readonly LearningModuleId[];
  signal: AbortSignal;
  /** The reader pressed a button for this: the route tries resting models too. */
  retry?: boolean;
  profileId?: string | null;
  /** Modules as they finish, from whichever request they came. */
  onModules?: (modules: LearningCardResult["modules"]) => void;
  /**
   * The modules still being written, whenever that changes. One the model wrote
   * past is not among them: it left it out, or lost it and is asked again.
   */
  onWaiting?: (ids: LearningModuleId[]) => void;
  /** The first request's reasoning; several at once would read as noise. */
  onReasoning?: (delta: string) => void;
  /** Answer text has begun, on any request. */
  onAnswering?: () => void;
  /** The first request's stream, for the line when another model wrote it. */
  onStream?: (eventName: string) => void;
}

export interface CardOutcome {
  /** Every module that arrived. `complete` is false while any is `missing`. */
  card: CardAnswer;
  /** What to ask for again. */
  missing: LearningModuleId[];
  /** Why a request failed outright, when one did. */
  failure: unknown;
  /** Each model that answered, and whether its answer lost something. */
  answers: { by: AnsweringModel; lost: boolean }[];
}

/** Failures worth one more try without the reader: they pass, or the model slipped. */
function mayPass(error: unknown): boolean {
  if (String(error).includes("LEARNING_CARD_PROTOCOL_")) return true;
  const kind = parseAiFailure(error)?.kind ?? "";
  return PASSING_KINDS.has(kind) || kind === "network" || kind === "interrupted";
}

/**
 * Asks for the modules in `ids` and settles once every request has. It never
 * rejects: what arrived is kept, and `failure` and `missing` say what did not.
 *
 * What an answer lost is asked for once more, alone: small models misplace a
 * bracket in about one card of five, and the next answer is usually whole. So
 * is one request of several that fails in a way that passes. Both wait for the
 * others — a service that takes one request at a time refuses the second, and
 * by then it is free. A card that failed whole is left to the reader.
 */
export async function askCard(transport: CardTransport, options: AskCardOptions): Promise<CardOutcome> {
  const { question, ids, signal } = options;
  const groups = planCardRequests(ids);
  const answers: CardOutcome["answers"] = [];
  let modules: LearningCardResult["modules"] = {};
  let provenance: CardAnswer["provenance"];

  const waiting = new Set<LearningModuleId>();
  const stopWaiting = (over: readonly LearningModuleId[]) => {
    if (signal.aborted || !over.some((id) => waiting.has(id))) return;
    for (const id of over) waiting.delete(id);
    options.onWaiting?.([...waiting]);
  };
  const show = (arrived: LearningCardResult["modules"], group: readonly LearningModuleId[]) => {
    if (signal.aborted || Object.keys(arrived).length === 0) return;
    modules = { ...modules, ...arrived };
    options.onModules?.(arrived);
    stopWaiting(group.slice(0, 1 + group.reduce((last, id, index) => (arrived[id] ? index : last), -1)));
  };

  const ask = async (group: LearningModuleId[], lead: boolean, retry: boolean) => {
    const requestId = transport.createId();
    const eventName = `ai-learning-card-chunk-${requestId}`;
    const parser = new LearningCardStreamParser(new Set(group));
    const streamed: LearningCardResult["modules"] = {};
    const cancel = () => {
      transport.invoke("ai_cancel", { requestId }).catch(() => {});
    };
    let unlisten: (() => void) | undefined;
    for (const id of group) waiting.add(id);
    options.onWaiting?.([...waiting]);
    try {
      if (lead) options.onStream?.(eventName);
      unlisten = await transport.listen(eventName, (chunk) => {
        if (signal.aborted || chunk.done) return;
        if (!chunk.delta) {
          if (lead && chunk.reasoning_delta) options.onReasoning?.(chunk.reasoning_delta);
          return;
        }
        options.onAnswering?.();
        const arrived = parser.push(chunk.delta);
        Object.assign(streamed, arrived);
        show(arrived, group);
      });
      // Not `throwIfAborted`: Safari 15.1 (macOS 12.0) does not have it.
      if (signal.aborted) throw new Error("AI_CANCELLED");
      signal.addEventListener("abort", cancel, { once: true });
      const response = await transport.invoke<CardAnswer>("ai_learning_card", {
        text: question.text,
        context: question.context ?? null,
        occurrence: question.occurrence ?? null,
        weaveReplacements: question.weaveReplacements ?? null,
        kind: question.kind,
        bookTitle: question.bookTitle || null,
        bookAuthor: question.bookAuthor || null,
        chapter: question.chapter || null,
        cardConfig: JSON.stringify(configFor(question.config, question.kind, group)),
        requestId,
        retry,
        profileId: options.profileId ?? null,
        partOfCard: group.length < enabledModuleIds(question.config, question.kind).length,
      });
      show(settleCard(response, streamed).modules, group);
      if (lead || !provenance) provenance = response.provenance ?? provenance;
      if (response.provenance?.profileId) {
        answers.push({
          by: { profileId: response.provenance.profileId, model: response.provenance.model ?? "" },
          lost: response.complete === false,
        });
      }
      return { group, lead, missing: response.complete === false ? response.missing ?? group : [], failure: null };
    } catch (failure) {
      // A card the model wrote but nothing of which could be read.
      const missedBy = answeringModelOf(failure instanceof Error ? failure.message : String(failure));
      if (missedBy) answers.push({ by: missedBy, lost: true });
      return { group, lead, missing: group.filter((id) => !streamed[id]), failure };
    } finally {
      stopWaiting(group);
      signal.removeEventListener("abort", cancel);
      unlisten?.();
    }
  };

  const settled = await Promise.all(groups.map((group, index) => ask(group, index === 0, options.retry ?? false)));
  if (settled.some((part) => part.failure === null)) {
    for (const [index, part] of settled.entries()) {
      if (signal.aborted) break;
      if (part.missing.length === 0) continue;
      if (part.failure === null) {
        // The card did arrive; a second try that fails changes nothing.
        settled[index] = { ...(await ask(part.missing, part.lead, false)), failure: null };
      } else if (mayPass(part.failure)) {
        settled[index] = await ask(part.missing, part.lead, true);
      }
    }
  }

  let missing = ids.filter((id) => settled.some((part) => part.missing.includes(id)));
  let failure = settled.find((part) => part.failure !== null && part.missing.length > 0)?.failure ?? null;
  if (ids.length === 0) {
    failure = new Error("LEARNING_CARD_ALL_MODULES_DISABLED");
  } else if (
    missing.length === 0 && Object.keys(modules).length === 0
    && ids.length >= enabledModuleIds(question.config, question.kind).length
  ) {
    // One share of a card may have nothing to say; a whole card may not.
    missing = [...ids];
    failure = new Error("LEARNING_CARD_PROTOCOL_EMPTY");
  }
  return {
    card: {
      version: 1,
      kind: question.kind,
      sourceText: question.text,
      modules,
      complete: missing.length === 0 && failure === null,
      provenance,
    },
    missing,
    failure,
    answers,
  };
}

/** The card, for a caller that would rather have none than part of one. */
export function wholeCard({ card, missing, failure }: CardOutcome): CardAnswer {
  if (missing.length > 0 || failure !== null) throw failure ?? new Error("LEARNING_CARD_INCOMPLETE");
  return card;
}

/**
 * One entry per model, lost when any of its answers lost something: a card
 * split into three is still one card in a model's record.
 */
export function answersByModel(answers: CardOutcome["answers"]): CardOutcome["answers"] {
  const byProfile = new Map<string, CardOutcome["answers"][number]>();
  for (const { by, lost } of answers) {
    const key = `${by.profileId} ${by.model}`;
    byProfile.set(key, { by, lost: lost || (byProfile.get(key)?.lost ?? false) });
  }
  return [...byProfile.values()];
}
