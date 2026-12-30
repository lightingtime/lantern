import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { CitedSource } from "../../hooks/useAiChat";
import { createUuid } from "../../utils/randomUuid";
import type { SavedPeopleRelations } from "../people-graph/saved-relations";

export interface PersonIntro {
  kind: "person" | "term" | "unknown";
  text: string;
}

/** `person_card`: everything about a person that needs no request. */
export interface PersonCard {
  title: string;
  scope: "safe" | "wholeBook";
  /** Written before, from the same passages. */
  intro: PersonIntro | null;
  /** Nothing read so far is about them, so there is nothing to ask. */
  nothingRead: boolean;
  sources: CitedSource[];
}

/** Where the reader is, read anew for every call. */
export interface CardPosition {
  currentLocation: string | null;
  visibleContext: string | null;
}

export interface PersonCardState {
  card: PersonCard | null;
  known: SavedPeopleRelations | null;
  intro: PersonIntro | null;
  introError: string | null;
  /** This card's own pass over the chapters read so far is under way. */
  collecting: boolean;
  collectError: string | null;
  /** Nothing could be shown at all: `XRAY_INDEX_*`, or the book is gone. */
  error: string | null;
  /** Counts the times the card was filled, so that the same error twice is news. */
  fill: number;
}

const EMPTY: PersonCardState = {
  card: null, known: null, intro: null, introError: null, collecting: false, collectError: null, error: null, fill: 0,
};

/** What the card on screen is waiting for, beside what it shows. */
interface Opened {
  visit: number;
  /** False when the card has moved on to somebody else meanwhile. */
  apply(change: Partial<PersonCardState>): boolean;
  anythingRead: boolean;
  /** The name fits several people. */
  unsure: boolean;
  introDue: boolean;
  /** Opened right after another card: a moment passes before anything is asked. */
  stepping: boolean;
  /** Counts the introductions asked for; the answer to an older one is dropped. */
  asked: number;
}

const CLOSED: Opened = { visit: -1, apply: () => false, anythingRead: false, unsure: false, introDue: false, stepping: false, asked: 0 };

/** People stepped past this quickly are not asked about. */
const QUICK_STEP_MS = 1000;
const QUICK_STEP_WAIT_MS = 250;
/** Rows of several passages that finish together are fetched once. */
const REFETCH_MS = 300;
/** Requests for people left behind run on and are kept; an older one is given up. */
const REQUESTS_KEPT = 2;

/**
 * Fills one character card: what is on file at once, then the introduction,
 * and the relationships of the chapters nobody has read out yet.
 */
export function usePersonCard({ bookId, visit, entity, wholeBook, readPosition }: {
  bookId: string;
  /** Changes with every card opened, also when it is about the same person. */
  visit: number;
  /** Null while no card is open. */
  entity: string | null;
  wholeBook: boolean;
  readPosition(): Promise<CardPosition>;
}) {
  const [state, setState] = useState({ ...EMPTY, visit });
  const generationRef = useRef(0);
  const openedAtRef = useRef(-Infinity);
  const requestsRef = useRef<Array<{ id: string; about: string }>>([]);
  const readPositionRef = useRef(readPosition);
  useEffect(() => { readPositionRef.current = readPosition; });

  /** `null` when the card has moved on to somebody else meanwhile. */
  const start = useCallback(() => {
    const generation = ++generationRef.current;
    return (change: Partial<PersonCardState>) => {
      if (generation !== generationRef.current) return false;
      setState((previous) => ({ ...previous, ...change }));
      return true;
    };
  }, []);

  const fetchKnown = useCallback(async () => invoke<SavedPeopleRelations>("book_people_relations", {
    bookId, picked: entity, wholeBook, ...await readPositionRef.current(),
  }), [bookId, entity, wholeBook]);

  const nowRef = useRef<Opened>({ ...CLOSED });

  const askIntro = useCallback(async () => {
    const now = nowRef.current;
    if (!now.apply({ introError: null, intro: null })) return;
    now.introDue = false;
    const asked = ++now.asked;
    const answer = (change: Partial<PersonCardState>) => { if (asked === now.asked) now.apply(change); };
    const requestId = createUuid();
    const about = `${entity}\u0000${wholeBook}`;
    requestsRef.current.push({ id: requestId, about });
    // One for the same card goes on: this one waits for its answer.
    const others = requestsRef.current.filter((request) => request.about !== about);
    for (const { id } of others.slice(0, Math.max(0, others.length + 1 - REQUESTS_KEPT))) {
      requestsRef.current = requestsRef.current.filter((request) => request.id !== id);
      void invoke("ai_cancel", { requestId: id }).catch(() => {});
    }
    try {
      const intro = await invoke<PersonIntro>("ai_person_intro", {
        bookId, entity, wholeBook, ...await readPositionRef.current(), requestId,
      });
      answer({ intro });
    } catch (error) {
      answer({ introError: String(error) });
    } finally {
      requestsRef.current = requestsRef.current.filter((request) => request.id !== requestId);
    }
  }, [bookId, entity, wholeBook]);

  /** Asks for the introduction the card still lacks, once it is clear whom the name means. */
  const introduce = useCallback(() => {
    const { introDue, unsure, stepping } = nowRef.current;
    if (introDue && !unsure && !stepping) void askIntro();
  }, [askIntro]);

  /** Every read of the relationships ends here. False when the card has moved on. */
  const showKnown = useCallback((apply: Opened["apply"], known: SavedPeopleRelations, change: Partial<PersonCardState> = {}) => {
    const unsure = known.couldBe.length > 0;
    // An introduction written for a name that fits several people describes one
    // of them as if that were certain. It goes, and so does one on its way.
    if (!apply({ ...change, known, ...(unsure ? { intro: null, introError: null } : {}) })) return false;
    const now = nowRef.current;
    now.unsure = unsure;
    if (unsure) {
      now.asked += 1;
      now.introDue = now.anythingRead;
    }
    introduce();
    return true;
  }, [introduce]);

  const collect = useCallback(async (apply: ReturnType<typeof start>, names: string[]) => {
    if (!apply({ collecting: true, collectError: null })) return;
    let collectError: string | null = null;
    try {
      await invoke("collect_person_relations", { bookId, names });
    } catch (error) {
      collectError = String(error);
    }
    const known = await fetchKnown().catch(() => null);
    // Chapters ahead of the reader are read too; that they failed is not news.
    if (known && !known.unread) collectError = null;
    const done = { collecting: false, collectError };
    if (known) showKnown(apply, known, done);
    else apply(done);
  }, [bookId, fetchKnown, showKnown]);

  const load = useCallback(async (startOver: boolean) => {
    const apply = start();
    const now: Opened = { ...CLOSED, visit, apply };
    nowRef.current = now;
    if (startOver) setState({ ...EMPTY, visit });
    if (!entity) return;
    const quick = performance.now() - openedAtRef.current < QUICK_STEP_MS;
    openedAtRef.current = performance.now();
    let card: PersonCard;
    let known: SavedPeopleRelations;
    try {
      [card, known] = await Promise.all([
        readPositionRef.current().then((position) => (
          invoke<PersonCard>("person_card", { bookId, entity, wholeBook, ...position })
        )),
        fetchKnown(),
      ]);
    } catch (error) {
      apply({ ...EMPTY, error: String(error), fill: generationRef.current });
      return;
    }
    const names = known.people.find((person) => person.id === known.picked)?.names ?? [];
    const collects = known.collecting && known.scope === "safe";
    now.anythingRead = !card.nothingRead;
    now.introDue = !card.intro && now.anythingRead;
    now.stepping = quick;
    if (!showKnown(apply, known, { ...EMPTY, card, intro: card.intro, collecting: collects && known.unread, fill: generationRef.current })) return;
    if (quick) await new Promise((resolve) => window.setTimeout(resolve, QUICK_STEP_WAIT_MS));
    if (!apply({})) return;
    now.stepping = false;
    introduce();
    // Also when nothing is missing so far: the next chapters are read ahead.
    if (collects) void collect(apply, [...new Set([entity, ...names])]);
  }, [bookId, collect, entity, fetchKnown, introduce, showKnown, start, visit, wholeBook]);

  useEffect(() => {
    void load(true);
    // What was asked for runs on and is kept, but nothing is painted any more.
    return () => { generationRef.current += 1; };
  }, [load]);

  // Whoever collects, this card or 「整理整本书」, says when a passage is done.
  useEffect(() => {
    if (!entity) return;
    let timer: number | undefined;
    let gone = false;
    const unlisten = listen(`ai-relations-${bookId}`, () => {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        const { apply } = nowRef.current;
        void fetchKnown().then((known) => { if (!gone) showKnown(apply, known); }).catch(() => {});
      }, REFETCH_MS);
    });
    return () => {
      gone = true;
      window.clearTimeout(timer);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [bookId, entity, fetchKnown, showKnown]);

  const reload = useCallback(() => load(false), [load]);
  // A retry pressed on one card is never run for the next one.
  const retryIntro = useCallback(() => {
    if (nowRef.current.visit === visit) void askIntro();
  }, [askIntro, visit]);
  const retryCollect = useCallback(() => {
    if (nowRef.current.visit === visit) void collect(nowRef.current.apply, entity ? [entity] : []);
  }, [collect, entity, visit]);
  // The render before the effect that starts over still holds the last person.
  const shown: PersonCardState = state.visit === visit ? state : EMPTY;
  return { ...shown, reload, retryIntro, retryCollect };
}
