import { parseAiFailure, type AiFailure } from "../utils/aiFailure.ts";

/** `person_card` refuses a longer subject. */
const XRAY_ENTITY_MAX_CHARS = 256;

/**
 * Whether a selection can be somebody's name or a term. A clause or a sentence
 * is neither: its card could only say that it found nothing.
 */
export function mayNamePerson(text: string): boolean {
  // The book's file may break a line inside a name.
  const name = text.replace(/\s+/g, " ").replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "")
    .replace(/, (?:Jr|Sr|Esq|Ph\.? ?D|[A-Z](?:\.? ?[A-Z])*)$/, "");
  // The stop of "Mr.", "Prof." and an initial belongs to a name; one after an ordinary word ends a sentence.
  if (!name || /[,;:!?，。；：！？]|(?:^|[^\p{L}])\p{Ll}{4,}\.\s|\p{L}{7,}\.\s/u.test(name)) return false;
  if (/\p{Script=Han}/u.test(name)) {
    const parts = name.split(/[·・•‧]/);
    return parts.length <= 5 && parts.every((part) => Array.from(part).length <= (parts.length > 1 ? 8 : 12));
  }
  return name.split(" ").length <= 5;
}

/** One person or term opened in the card. The last step of a trail is on screen. */
export interface XrayStep {
  entity: string;
  wholeBook: boolean;
  /** The name the card settled on, once it was there. */
  title?: string;
  /** The read-so-far step a whole-book one replaced, to return to if it fails. */
  readSoFar?: XrayStep;
}

export function xrayStepName(step: XrayStep): string {
  // A person whose name is somebody else's too is asked for as "Mr. Dashwood (10)".
  return step.title || step.entity.replace(/ \(\d+\)$/, "");
}

/**
 * What a sentence picked from the card is about, for the reader and the AI to
 * read alike: how the reader came to this person, what the sentence describes
 * and how far into the book the card was written from. Names are cut short, so
 * that a quote has room for all three (`aiAboutText`).
 */
export function xrayAbout(trail: readonly XrayStep[], scope: string, subject?: string): string {
  const short = (text: string, max: number) => {
    const letters = Array.from(text);
    return letters.length > max ? `${letters.slice(0, max).join("")}…` : text;
  };
  const path = trail.slice(-4).map((step) => short(xrayStepName(step), 48)).join(" › ");
  return [path, subject && short(subject, 160), scope].filter(Boolean).join(" · ");
}

/**
 * The name in what the reader picked: a right click in speech takes the quote
 * marks and the full stop along (“Bingley.”), and nobody is known by those. The
 * stop of an initial or a short form stays (J. P., Jr.).
 */
export function pickedName(text: string): string {
  const words = text.replace(/\s+/g, " ").trim();
  const inner = words.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, "");
  if (!inner) return words;
  const stop = words.startsWith(`${inner}.`, words.indexOf(inner));
  return stop && /(?:^|[^\p{L}])(?:\p{Lu}|[JS]r|Esq)$/u.test(inner) ? `${inner}.` : inner;
}

function isXrayStepFor(step: XrayStep, entity: string): boolean {
  const wanted = entity.toLocaleLowerCase();
  return [step.entity, step.title].some((name) => name?.trim().toLocaleLowerCase() === wanted);
}

/**
 * Open `name` from the card on screen, in that card's scope. Returns the same
 * trail when there is nowhere to go.
 */
export function openXrayStep(trail: readonly XrayStep[], name: string): readonly XrayStep[] {
  const entity = Array.from(name.trim()).slice(0, XRAY_ENTITY_MAX_CHARS).join("");
  const from: XrayStep | undefined = trail[trail.length - 1];
  if (!from || !entity || isXrayStepFor(from, entity)) return trail;
  return [...trail, { entity, wholeBook: from.wholeBook }];
}

/**
 * Whether the reader is still at, or has read on from, `origin`. `compare`
 * orders the start of `origin` against the end of the page on screen. Equal is
 * a no: one page ends exactly where the next begins. So is null, an order that
 * cannot be told.
 */
export function isAtOrPastXrayOrigin(
  origin: string,
  current: string,
  compare: (left: string, right: string) => number | null,
): boolean {
  if (origin === current) return true;
  const order = compare(origin, current);
  return order !== null && order < 0;
}

/** Navigation callbacks must explicitly acknowledge a completed jump. */
export function didXrayNavigationSucceed(value: unknown): value is true {
  return value === true;
}

export type XrayLoadErrorKind = "ai" | "indexBuilding" | "indexFailed" | "indexUnsupported" | "generic";

export interface XrayLoadErrorPresentation {
  kind: XrayLoadErrorKind;
  /** Set only when `kind` is "ai", so the caller can draw the shared
   * `AiFailureNotice` (which service, why, and what to do) instead of
   * duplicating it under `readerXray.*`. */
  aiFailure: AiFailure | null;
}

/**
 * The card fails for reasons that need different UI: a missing/disabled AI
 * provider (or a cooling-down key) needs a settings link, a still-building
 * index needs a wait-and-retry, a failed or unsupported index needs neither.
 * Collapsing all of these into one generic "try again later" message (as the
 * card used to) actively misleads whichever case isn't "the index wasn't
 * ready yet" — most visibly when no AI provider is configured at all, where
 * retrying can never help.
 */
export function classifyXrayLoadError(raw: string): XrayLoadErrorPresentation {
  const aiFailure = parseAiFailure(raw);
  if (aiFailure) return { kind: "ai", aiFailure };
  if (raw.includes("XRAY_INDEX_BUILDING")) return { kind: "indexBuilding", aiFailure: null };
  if (raw.includes("XRAY_INDEX_FAILED")) return { kind: "indexFailed", aiFailure: null };
  if (raw.includes("XRAY_INDEX_UNSUPPORTED")) return { kind: "indexUnsupported", aiFailure: null };
  return { kind: "generic", aiFailure: null };
}

/**
 * Auto-retry cadence for the "index still building" state: poll every 5s,
 * capped at 12 attempts (60s total). Long enough to ride out most mid-size
 * book indexing runs without the user having to notice and click retry
 * themselves; short enough that a genuinely stalled index falls back to the
 * existing manual retry affordance instead of polling forever.
 */
export const XRAY_INDEX_BUILDING_POLL_INTERVAL_MS = 5000;
export const XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS = 12;

/**
 * Whether the "index still building" auto-retry loop should schedule another
 * attempt. Polling only makes sense while the classification stays
 * `indexBuilding` — a different kind (including no error at all, meaning the
 * load just succeeded) means the situation changed and the loop must stop
 * rather than plowing ahead with a stale reason. The attempt cap exists so a
 * genuinely stalled index doesn't poll forever.
 */
export function shouldContinueXrayIndexBuildingPoll(
  kind: XrayLoadErrorKind | null,
  attemptsSoFar: number,
): boolean {
  return kind === "indexBuilding" && attemptsSoFar < XRAY_INDEX_BUILDING_POLL_MAX_ATTEMPTS;
}
