// Which part of an AI card shows what, when several requests fill it.
//
// The parts come in reading order. A part shows once every part before it has
// settled (written, empty or failed), so a later answer that lands first does
// not stand alone under a gap. It waits at most HOLD_CAP_MS for that; then it
// takes its own place and the missing part keeps its place above it. Parts
// that were there on the first frame, and local or saved ones, never wait.
// What has been shown is never taken back.

export const HOLD_CAP_MS = 2000;

export interface PlannedPart {
  id: string;
  /** `local` and `saved` parts never wait for the parts before them. */
  origin: "local" | "saved" | "ai";
  status: "waiting" | "streaming" | "ok" | "empty" | "failed";
  /** Parts one request carries: neighbours that fail together share one line. */
  group?: string;
}

/** `reserve`: every part has its place from the start. `next`: only the first unfinished one. */
export type PartsTail = "reserve" | "next";

export interface PartView {
  id: string;
  show: "place" | "stream" | "content" | "empty" | "failed" | "retrying" | "absent";
  /** How it arrived: there from the first frame, streamed in, or whole. */
  arrival: "still" | "stream" | "new";
  /** Its failure line is drawn by the part before it. */
  joined: boolean;
}

export interface RevealMemory {
  settledAt: Record<string, number>;
  shown: Record<string, PartView["arrival"]>;
  /** Shown before and asked for again: one line stands in until the new answer. */
  again: Record<string, true>;
}

const settled = (part: PlannedPart) => part.status !== "waiting" && part.status !== "streaming";

/** Unsettled, though it was on screen: a retry, or a stream that started over. */
const askedAgain = (memory: RevealMemory, { id, status }: PlannedPart) =>
  id in memory.again || (id in memory.shown && (id in memory.settledAt || status === "waiting"));

export function startReveal(parts: readonly PlannedPart[]): RevealMemory {
  const memory: RevealMemory = { settledAt: {}, shown: {}, again: {} };
  for (const part of parts) {
    if (!settled(part)) continue;
    memory.shown[part.id] = "still";
    memory.settledAt[part.id] = 0;
  }
  return memory;
}

/** Take in the parts as they are at `now`. Returns `memory` itself when nothing changed. */
export function advanceReveal(memory: RevealMemory, parts: readonly PlannedPart[], now: number): RevealMemory {
  const next: RevealMemory = {
    settledAt: { ...memory.settledAt }, shown: { ...memory.shown }, again: { ...memory.again },
  };
  let changed = false;
  let blocked = false;
  for (const part of parts) {
    const { id, origin, status } = part;
    if (!settled(part)) {
      if (!next.again[id] && askedAgain(next, part)) { next.again[id] = true; changed = true; }
      if (id in next.settledAt) { delete next.settledAt[id]; changed = true; }
      if (status === "streaming" && !blocked && !next.shown[id]) { next.shown[id] = "stream"; changed = true; }
      blocked = true;
      continue;
    }
    if (!(id in next.settledAt)) { next.settledAt[id] = now; changed = true; }
    if (!next.shown[id] && (!blocked || origin !== "ai" || now >= next.settledAt[id] + HOLD_CAP_MS)) {
      next.shown[id] = "new";
      changed = true;
    }
    if (next.again[id]) {
      delete next.again[id];
      next.shown[id] = "new";
      changed = true;
    }
  }
  return changed ? next : memory;
}

/** When the next held part is due, or null when none is held. */
export function nextRevealAt(memory: RevealMemory, parts: readonly PlannedPart[]): number | null {
  const due = parts
    .filter((part) => settled(part) && !memory.shown[part.id] && part.id in memory.settledAt)
    .map((part) => memory.settledAt[part.id] + HOLD_CAP_MS);
  return due.length ? Math.min(...due) : null;
}

export function viewParts(memory: RevealMemory, parts: readonly PlannedPart[], tail: PartsTail): PartView[] {
  const views = parts.map((part): PartView => {
    const arrival = memory.shown[part.id] ?? "new";
    const shown = part.id in memory.shown;
    const show = !settled(part)
      ? askedAgain(memory, part) ? "retrying" : part.status === "streaming" && shown ? "stream" : "place"
      : !shown ? "place" : part.status === "ok" ? "content" : part.status === "empty" ? "empty" : "failed";
    return { id: part.id, show, arrival, joined: false };
  });
  const line = (view?: PartView) => view?.show === "failed" || view?.show === "retrying";
  views.forEach((view, index) => {
    view.joined = line(view) && line(views[index - 1])
      && parts[index].group !== undefined && parts[index].group === parts[index - 1].group;
  });
  if (tail === "next") {
    // A place is needed for the first unfinished part, and above anything shown.
    const first = views.findIndex((view) => view.show === "place");
    const last = views.reduce((at, view, index) => (view.show === "place" ? at : index), -1);
    views.forEach((view, index) => {
      if (view.show === "place" && index > Math.max(first, last)) view.show = "absent";
    });
  }
  return views;
}

/** Every part has settled and is on screen. */
export function revealFinished(memory: RevealMemory, parts: readonly PlannedPart[]): boolean {
  return parts.every((part) => settled(part) && part.id in memory.shown);
}
