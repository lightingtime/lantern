import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import type { FoliateView } from "../../pages/reader/foliate-types";
import type { CardChip } from "../../pages/reader/answer-fold";
import type { PanelSelectionSource } from "../../hooks/usePanelTextSelection";
import { COPIED_FEEDBACK_MS } from "../../utils/clipboard";
import { enqueueByKey, noteQueueKey } from "../../utils/write-queue";
import { aiFailureSentence, type AiFailure } from "../../utils/aiFailure";
import {
  selectionSentenceContextOf,
  type ReaderInteraction,
  type SelectionSentenceContext,
  type SerializableRect,
} from "../reader-interaction";
import BottomSheet from "../ui/BottomSheet";
import { saveVocabWord } from "../vocab/collect";
import { serializeCardSnapshot } from "../vocab/cardSnapshot";
import {
  cachedLearningCardResult,
  learningCardCacheEnvelope,
  learningCardCacheSignature,
} from "./cache";
import { readingAssistReplacementsOf } from "../../services/aiHandoff";
import { getResponsiveLearningCardWidth, learningCardFailure } from "./config";
import { useIsFrontMobileCard } from "./mobileCardStack";
import { cardPosition, clampCardPoint, measureCardPage, spreadSlot, type CardPage, type CardPoint } from "./placement";
import { NO_INSETS } from "../anchored-placement";
import { readWindowInsets } from "../viewport-bounds";
import { cardVocabFields, moduleText, projection } from "./projection.ts";
import { formatLearningCardAnalysis } from "./ai-summary.ts";
import { focusWordFor } from "../focus-word";
import type {
  CardDesignConfigV1,
  LearningCardActionId,
  LearningCardNote,
  LearningCardResult,
  LearningModuleId,
  WordMemoryHint,
} from "./types";
import LearningCardView from "./LearningCardView";
import type { CardWriting } from "./LearningCardModules";
import { useRouteSwitch } from "../../hooks/useRouteSwitch";
import { answersByModel, askCard, enabledModuleIds, type CardAnswer } from "./requests";
import { cardTransport } from "./transport";
import {
  anotherModelToTry,
  noteCardAnswer,
  type AnsweringModel,
} from "./formatMisses";
import type { AiProfile } from "../settings/ai-profile";
import { isProfileConfigComplete } from "../settings/ai-draft-profiles";
import { getSetting } from "../../hooks/useSettings";
import { getFocusableElements, trapTabKey } from "../focus-trap";

interface BackendNote {
  id: string;
  content: string;
  updated_at: number;
  scope: "book" | "global";
}

interface LearningCardControllerProps {
  interaction: ReaderInteraction;
  /**
   * Omitted when the card was opened somewhere that is not a book — the quiz
   * paper's grade view is the only such surface today. The AI call itself never
   * needed a book, so the card still works: what goes away is everything
   * addressed *by* book — the lookup cache, the context notes, the memory hint —
   * and a save filed under this book (see `docs/impls/archive/quiz-word-lookup.md` §一).
   */
  bookId?: string;
  bookTitle?: string;
  bookAuthor?: string;
  chapter?: string;
  config: CardDesignConfigV1;
  readerRect?: SerializableRect | DOMRect | null;
  viewRef?: React.RefObject<FoliateView | null>;
  stackIndex?: number;
  elevated?: boolean;
  /**
   * Folded into the reader's bookmark ear because a page turn took its
   * sentence away. The card stays mounted, so an answer being written keeps
   * arriving, but it is hidden and out of reach until it is unfolded. A sheet
   * on a coarse pointer does not fold.
   */
  folded?: boolean;
  /** Told whenever the answer starts or finishes being written. */
  onLoadingChange?: (loading: boolean, chip?: CardChip) => void;
  onClose: () => void;
  onFocus?: () => void;
  onLookupWord?: (event: ReactMouseEvent<HTMLElement>) => void;
  onSelectText?: (source: PanelSelectionSource) => void;
  /**
   * `source` is the card as it stands on screen, so the hand-off can be drawn
   * as the card moving into the right card. Absent on a bottom sheet, which
   * has no place of its own to move from.
   */
  onAskAi: (
    quote: string,
    location?: string,
    analysis?: string,
    source?: HTMLElement | null,
    sentenceContext?: SelectionSentenceContext,
    focusWord?: string,
  ) => void;
  onViewAllNotes?: () => void;
  onLookupSuccess?: (interaction: ReaderInteraction) => void;
  /** Passed through to a save from this card: `"quiz"` for the quiz paper. */
  vocabSource?: string;
  /** Display-only provenance stored beside a bookless save. */
  vocabSourceLabel?: string;
}

export default function LearningCardController({
  interaction,
  bookId,
  bookTitle,
  bookAuthor,
  chapter,
  config,
  readerRect,
  viewRef,
  stackIndex = 0,
  elevated = false,
  folded = false,
  onLoadingChange,
  onClose,
  onFocus,
  onLookupWord,
  onSelectText,
  onAskAi,
  onViewAllNotes,
  onLookupSuccess,
  vocabSource,
  vocabSourceLabel,
}: LearningCardControllerProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();
  // Mirrors `index.css`'s `touch:` variant: which presentation to render, not
  // just which classes to apply, so it is read once here rather than sniffed
  // from viewport width. See `mobileCardStack.ts` for what "front" means once
  // more than one card is open under a finger.
  const coarsePointer = useCoarsePointer();
  const isFrontMobileCard = useIsFrontMobileCard(stackIndex, coarsePointer);
  const [retry, setRetry] = useState(0);
  // What the card was opened with. The reader turns pages, crosses into the
  // next chapter and saves settings while a card is open; none of that changes
  // the question this card asked, and asking it again would throw away the
  // answer being written (and pay for it twice). Only a new design — a value,
  // not a new object — or a retry asks again.
  const [opened] = useState(() => ({ bookTitle, bookAuthor, chapter }));
  const configJson = useMemo(() => JSON.stringify(config), [config]);
  // Told when the answer lands; a new callback from the reader is not a new
  // question either.
  const onLookupSuccessRef = useRef(onLookupSuccess);
  useEffect(() => {
    onLookupSuccessRef.current = onLookupSuccess;
  }, [onLookupSuccess]);
  /**
   * The model this card was sent to by its "look up again with <model>"
   * button. Later retries of the same card stay with it.
   */
  const [pinnedProfileId, setPinnedProfileId] = useState<string | null>(null);
  /**
   * Set on a card that lost something when its model has been losing cards
   * lately (`formatMisses.ts`): one sentence saying so, with another model to
   * try once when there is one.
   */
  const [formatHint, setFormatHint] = useState<{ tryModel: AnsweringModel | null } | null>(null);
  const [result, setResult] = useState<CardAnswer>({
    version: 1,
    kind: interaction.kind,
    sourceText: interaction.text,
    modules: {},
  });
  const [loading, setLoading] = useState(true);
  /** What is still being written, and a key that is new when the whole card is asked for again. */
  const [writing, setWriting] = useState<CardWriting>({ key: 0, ids: [] });
  const [thinking, setThinking] = useState(false);
  const [reasoning, setReasoning] = useState("");
  const [error, setError] = useState<string | null>(null);
  /**
   * Set when the failure was the AI route itself rather than the card protocol.
   * The view needs the failure, not just the message, to offer the one thing
   * the reader can do about it: top up, open Settings, or retry.
   */
  const [aiFailure, setAiFailure] = useState<AiFailure | null>(null);
  /**
   * The card failed, but modules had already finished streaming into it. Those
   * modules are complete and correct — the answer only came apart afterwards —
   * so they stay on screen and the failure is reported as a strip beneath them
   * instead of replacing them.
   */
  const [partial, setPartial] = useState(false);
  /** What the last answer lost, and what the card already has beside it. */
  const lostRef = useRef<{
    ids: LearningModuleId[];
    modules: LearningCardResult["modules"];
    question: string;
  } | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [model, setModel] = useState<string | null>(null);
  /** The running card's stream, for the line when another model wrote it. */
  const [streamEvent, setStreamEvent] = useState<string | null>(null);
  const routeSwitch = useRouteSwitch(streamEvent);
  const [notes, setNotes] = useState<LearningCardNote[]>([]);
  const [noteEditorOpen, setNoteEditorOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteId, setNoteId] = useState<string | null>(null);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteScope, setNoteScope] = useState<"book" | "global">("book");
  const [collected, setCollected] = useState(false);
  const [memoryHint, setMemoryHint] = useState<WordMemoryHint | null>(null);
  const [copied, setCopied] = useState(false);

  const refreshNotes = useCallback(async () => {
    // Notes are anchored in a book. Without one there is nothing to list and
    // nothing to write, so the whole notes affordance stands down (see the
    // `note` action state below).
    if (!bookId) {
      setNotes([]);
      return;
    }
    const values = await invoke<BackendNote[]>("list_context_notes", {
      bookId,
      word: interaction.kind === "word" ? interaction.text : null,
      location: interaction.kind === "word" ? null : interaction.location,
    });
    setNotes(values.map((note) => ({
      id: note.id,
      content: note.content,
      updatedAt: note.updated_at,
      scope: note.scope,
    })));
  }, [bookId, interaction.kind, interaction.location, interaction.text]);

  useEffect(() => {
    setResult({ version: 1, kind: interaction.kind, sourceText: interaction.text, modules: {} });
    setLoading(true);
    setThinking(false);
    setError(null);
    setAiFailure(null);
    setPartial(false);
    setFromCache(false);
    setModel(null);
    setFormatHint(null);
    setStreamEvent(null);
    const design = JSON.parse(configJson) as CardDesignConfigV1;
    const card = design.cards[interaction.kind];
    const replacements = readingAssistReplacementsOf(interaction);
    // Saved cards are also found by passage, so a word that stands in it twice
    // is told apart here.
    const occurrence = interaction.sentenceContext?.occurrence;
    const cacheSignature = learningCardCacheSignature(
      card,
      [replacements && JSON.stringify(replacements), occurrence].filter(Boolean).join("|"),
    );
    // A retry after part of the card was lost asks for that part alone; what
    // the reader already has stays. Trying another model asks it for the whole
    // card, so its answer is not patched into the one that disappointed.
    const question = JSON.stringify([cacheSignature, interaction.text, interaction.context ?? null, pinnedProfileId]);
    const kept = lostRef.current?.question === question ? lostRef.current : null;
    const ids = kept?.ids ?? enabledModuleIds(design, interaction.kind);
    if (kept) {
      setResult((current) => ({ ...current, modules: kept.modules }));
    } else {
      setReasoning("");
    }
    setWriting(({ key }) => ({ key: kept ? key : key + 1, ids }));
    const controller = new AbortController();
    const { signal } = controller;
    // Reasoning arrives token by token. Coalescing a frame's worth of it into
    // one update keeps a model that thinks for a minute from re-rendering the
    // card thousands of times, exactly as the chat stream does.
    let pendingReasoning = "";
    let reasoningFrame: number | null = null;
    const flushReasoning = () => {
      reasoningFrame = null;
      if (signal.aborted || !pendingReasoning) return;
      const delta = pendingReasoning;
      pendingReasoning = "";
      setReasoning((current) => current + delta);
    };

    // A model that keeps missing the card's format is worth one sentence on
    // the card it just got wrong — and, when discussions go to a different
    // model, an offer to try that one instead.
    const countAnswer = async (by: AnsweringModel, lost: boolean) => {
      if (!noteCardAnswer(by, lost)) return;
      const [profiles, discussionProfileId] = await Promise.all([
        invoke<AiProfile[]>("ai_list_profiles"),
        getSetting("ai_reading_profile_id"),
      ]).catch((): [AiProfile[], null] => [[], null]);
      if (signal.aborted) return;
      const other = anotherModelToTry(profiles, discussionProfileId, by, isProfileConfigComplete);
      setFormatHint({ tryModel: other ? { profileId: other.id, model: other.model } : null });
    };

    const run = async () => {
      // The lookup cache is keyed by book, so a bookless card asks the model
      // every time rather than reading somebody else's cached answer.
      if (retry === 0 && bookId) {
        const cached = await invoke<{ result_json?: string | null } | null>("get_cached_lookup", {
          bookId,
          lookupText: interaction.text,
          cfi: interaction.location || null,
          contextSentence: interaction.context || null,
        }).catch(() => null);
        const reusable = cachedLearningCardResult(
          cached?.result_json,
          interaction.kind,
          cacheSignature,
        );
        if (signal.aborted) return;
        if (reusable) {
          setResult(reusable);
          setLoading(false);
          setFromCache(true);
          if (interaction.kind === "word") onLookupSuccessRef.current?.(interaction);
          return;
        }
      }

      // A cache miss is the point where an AI request actually begins. Show
      // the reasoning region immediately, even when this provider has not
      // emitted its first reasoning token yet. Not when only the lost parts are
      // asked for: it would push down the text the reader is in.
      setThinking(!kept);
      const { card: answered, missing, failure, answers } = await askCard(cardTransport, {
        question: {
          text: interaction.text,
          context: interaction.context,
          occurrence,
          weaveReplacements: replacements,
          kind: interaction.kind,
          bookTitle: opened.bookTitle,
          bookAuthor: opened.bookAuthor,
          chapter: opened.chapter,
          config: design,
        },
        ids,
        signal,
        // A hand-pressed retry means "try anyway": the route stops treating
        // a resting model as out of play for this one request.
        retry: retry > 0,
        profileId: pinnedProfileId,
        onStream: setStreamEvent,
        onReasoning: kept ? undefined : (delta) => {
          // A model that reasons before it answers sends nothing but
          // reasoning for as long as it thinks — up to a minute on some.
          // Showing that beats a spinner indistinguishable from a hang.
          pendingReasoning += delta;
          if (reasoningFrame === null) reasoningFrame = requestAnimationFrame(flushReasoning);
        },
        onAnswering: () => {
          flushReasoning();
          setThinking(false);
        },
        onWaiting: (waiting) => setWriting(({ key }) => ({ key, ids: waiting })),
        onModules: (arrived) => {
          setResult((current) => ({ ...current, modules: { ...current.modules, ...arrived } }));
        },
      });
      if (signal.aborted) return;
      for (const { by, lost } of answersByModel(answers)) void countAnswer(by, lost);
      const finished: CardAnswer = {
        ...answered,
        modules: { ...kept?.modules, ...answered.modules },
      };
      const partial = Object.keys(finished.modules).length > 0;
      setLoading(false);
      setThinking(false);
      if (partial) {
        setResult(finished);
        setModel(finished.provenance?.model || null);
      }
      // Part of the card never reached the reader. What did is worth showing,
      // but it must not become the cached answer for the next lookup, and a
      // retry asks for the rest alone.
      lostRef.current = partial && missing.length > 0
        ? { ids: missing, modules: finished.modules, question }
        : null;
      if (missing.length > 0 || failure !== null) {
        if (failure === null) {
          setError(t("learningCard.sectionsMissing"));
        } else {
          const message = failure instanceof Error ? failure.message : String(failure);
          const { key, aiFailure: routeFailure } = learningCardFailure(message);
          setAiFailure(routeFailure);
          setError(routeFailure ? aiFailureSentence(routeFailure, t) : key ? t(key) : message);
        }
        setPartial(partial);
        if (partial && failure === null && interaction.kind === "word") onLookupSuccessRef.current?.(interaction);
        return;
      }
      if (interaction.kind === "word") onLookupSuccessRef.current?.(interaction);
      // Same reason as the read above: a lookup record belongs to a book.
      if (!bookId) return;
      const projected = projection(finished);
      invoke("save_lookup_record", {
        bookId,
        lookupText: interaction.text,
        contextSentence: interaction.context || null,
        chapter: opened.chapter || null,
        cfi: interaction.location || null,
        definition: projected.definition,
        contextExplanation: projected.contextExplanation,
        resultJson: learningCardCacheEnvelope(finished, cacheSignature),
        providerProfileId: finished.provenance?.profileId || null,
        model: finished.provenance?.model || null,
      }).then(() => {
        window.dispatchEvent(new CustomEvent("lookup-record-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
      }).catch(() => {});
    };

    void run();
    return () => {
      if (reasoningFrame !== null) cancelAnimationFrame(reasoningFrame);
      controller.abort();
    };
  }, [bookId, configJson, interaction, opened, pinnedProfileId, retry, t]);

  useEffect(() => {
    refreshNotes().catch(() => {});
    if (interaction.kind === "word") {
      // Without a book the question changes from "is this word saved out of
      // this book" to "is it in the vocabulary list at all" — which is also the
      // rule a bookless save deduplicates by.
      const exists = bookId
        ? invoke<string | null>("check_vocab_exists", { bookId, word: interaction.text })
        : invoke<boolean>("check_vocab_exists_global", { word: interaction.text });
      exists.then((found) => setCollected(Boolean(found))).catch(() => {});
      // Read on mount, before this lookup's own record is written, so the
      // counts here are the ones the prompt was built from. The hint is built
      // from reading history, so a card opened outside a book has none.
      if (bookId) {
        invoke<WordMemoryHint | null>("word_memory_hint", { word: interaction.text })
          .then(setMemoryHint)
          .catch(() => {});
      }
    }
  }, [bookId, interaction.kind, interaction.text, refreshNotes]);

  // `mounted` is in the dependency list, not decoration: on a coarse pointer a
  // card that is not the front one renders `null`, so `wrapperRef.current` is
  // still null the first time this runs. It is null even for the front card —
  // `mobileCardStack` registers in a layout effect, which is after the render
  // that reads the registry, so the first render of every card answers "not
  // front". Without a dependency that changes when the wrapper appears, this
  // effect would arm nothing and never run again: no focus, no Escape, no Tab
  // trap, for as long as the sheet is open.
  const mounted = !coarsePointer || isFrontMobileCard;
  // `folded` is in the list for the same reason: a card the ear brings back
  // must take focus again, or its Escape listener never hears a key.
  // `onClose` is not: the reader passes a new one on every render, and taking
  // focus back then pulls it out of a note being typed beside the card.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper || folded) return;
    // The card itself takes focus, not its first control.
    //
    // Focusing the first control (the pronounce button, as it happens) drew a
    // focus ring around it the moment any card opened — a highlight on a button
    // the reader never pointed at, on every lookup and every cached card. The
    // card is a `tabIndex={-1}` container, so focus can rest on it: Escape and
    // the Tab trap work from the first keystroke, and the first Tab moves to the
    // first control, which is where a ring belongs.
    wrapper.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      // The wrapper is part of the ring so Shift+Tab off the first control
      // lands back on the card rather than escaping to the page behind it.
      trapTabKey(event, wrapper, { elements: [wrapper, ...getFocusableElements(wrapper)] });
    };
    wrapper.addEventListener("keydown", onKeyDown);
    return () => wrapper.removeEventListener("keydown", onKeyDown);
  }, [mounted, folded]);

  const bounds = readerRect ?? null;
  const [textRect, setTextRect] = useState<CardPage | null>(null);
  const placed = useRef(false);
  const lastPage = useRef(textRect);
  // A paginator reflow can finish after the pane has resized. Coalesce its
  // relocates and let a turn fold the card before resolving another CFI.
  useLayoutEffect(() => {
    const view = viewRef?.current;
    if (!view || coarsePointer || folded) return;
    let frame = 0;
    const refresh = () => {
      const next = measureCardPage(view, interaction, lastPage.current);
      if (!next) return;
      lastPage.current = next;
      setTextRect(next);
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(refresh);
    };
    refresh();
    if (!lastPage.current || view.renderer?.scrolled) return;
    view.addEventListener("relocate", schedule);
    return () => {
      cancelAnimationFrame(frame);
      view.removeEventListener("relocate", schedule);
    };
  }, [viewRef, coarsePointer, folded, interaction, bounds]);
  const readerWidth = bounds?.width ?? window.innerWidth;
  const slot = spreadSlot(textRect, readerWidth);
  const chip = !slot ? undefined : loading ? "pending" : error ? "failed" : "ready";
  useEffect(() => {
    onLoadingChange?.(loading, chip);
  }, [loading, chip, onLoadingChange]);
  const availableWidth = slot ?? readerWidth;
  const width = getResponsiveLearningCardWidth(
    interaction.kind,
    config.cards[interaction.kind],
    availableWidth,
  );
  // The window's own chrome (macOS traffic lights, a phone's status bar): the
  // reader pane runs underneath it, so the card has to be told to stay off it.
  const [insets] = useState(() => (coarsePointer ? NO_INSETS : readWindowInsets()));
  const initialPosition = coarsePointer
    ? { left: 0, top: 0, maxHeight: 0 }
    : cardPosition(interaction, bounds, width, stackIndex, textRect, insets);
  const [position, setPosition] = useState<CardPoint>(() => ({
    left: initialPosition.left,
    top: initialPosition.top,
  }));
  const positionRef = useRef(position);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origin: CardPoint;
  } | null>(null);

  const updatePosition = useCallback((next: CardPoint) => {
    const cardRect = wrapperRef.current?.getBoundingClientRect();
    const clamped = clampCardPoint(
      next,
      bounds,
      cardRect?.width ?? width,
      cardRect?.height ?? initialPosition.maxHeight,
      readWindowInsets(),
    );
    positionRef.current = clamped;
    setPosition((current) => (
      current.left === clamped.left && current.top === clamped.top ? current : clamped
    ));
  }, [bounds, initialPosition.maxHeight, width]);

  useEffect(() => {
    // Same reason as `initialPosition` above: on coarse pointer the sheet
    // owns its own position, so there is no pixel clamp to re-run when the
    // card resizes.
    if (coarsePointer) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const clampCurrent = () => updatePosition(positionRef.current);
    const observer = new ResizeObserver(clampCurrent);
    observer.observe(wrapper);
    window.addEventListener("resize", clampCurrent);
    clampCurrent();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", clampCurrent);
    };
  }, [coarsePointer, updatePosition]);

  // A drag belongs to this layout. A new spread or a reopened card gets its own slot.
  useLayoutEffect(() => {
    if (folded || !textRect || (placed.current && !slot)) return;
    placed.current = true;
    updatePosition({ left: initialPosition.left, top: initialPosition.top });
  }, [folded, textRect, slot, initialPosition.left, initialPosition.top, updatePosition]);

  const onDragPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: positionRef.current,
    };
  }, []);

  const onDragPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    updatePosition({
      left: drag.origin.left + event.clientX - drag.startX,
      top: drag.origin.top + event.clientY - drag.startY,
    });
  }, [updatePosition]);

  const onDragPointerEnd = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  // A salvaged card has real modules in it, so its actions stay usable: the
  // reader can collect or copy the part that arrived. Only a card with nothing
  // in it disables them.
  const unusable = loading || (Boolean(error) && !partial);
  const actionStates = useMemo(() => ({
    collect: { collected, disabled: unusable },
    ask_ai: { disabled: unusable },
    // A note is anchored in a book; there is nowhere to hang one without it.
    note: { disabled: !bookId },
    copy: { copied, disabled: unusable },
  }), [bookId, collected, copied, unusable]);

  const onAction = useCallback(async (action: LearningCardActionId) => {
    if (action === "ask_ai") {
      onAskAi(
        interaction.text,
        interaction.location,
        formatLearningCardAnalysis(result),
        coarsePointer ? null : wrapperRef.current,
        selectionSentenceContextOf(interaction),
        focusWordFor(result.sourceText || interaction.text),
      );
      return;
    }
    if (action === "note") {
      setNoteId(null);
      setNoteDraft("");
      setNoteScope("book");
      setNoteEditorOpen(true);
      return;
    }
    if (action === "copy") {
      const content = [interaction.text, ...Object.values(result.modules).map(moduleText)].filter(Boolean).join("\n\n");
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
      return;
    }
    if (action === "collect") {
      // `definition` is one short line above the word; the card's own text is
      // the long form and belongs in `context_explanation`. Storing the card
      // in `definition` (as this did) put a module heading over every saved
      // word and corrupted the vocabulary list, review cards and export with
      // it. The card's summary is offered as the gloss and used only if it is
      // already short enough. `cardVocabFields` is shared with the vocabulary
      // panel's regenerate, which has to land on the same two values.
      const fields = cardVocabFields(result);
      await saveVocabWord({
        bookId: bookId ?? null,
        word: interaction.text,
        gloss: fields.gloss,
        contextSentence: interaction.context || null,
        contextExplanation: fields.contextExplanation,
        cfi: interaction.location || null,
        cardSnapshot: serializeCardSnapshot(result),
        source: vocabSource,
        sourceLabel: vocabSourceLabel,
      });
      setCollected(true);
      window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
    }
  }, [bookId, coarsePointer, interaction, onAskAi, result, vocabSource, vocabSourceLabel]);

  const saveNote = useCallback(async () => {
    if (!noteDraft.trim() || !bookId) return;
    setNoteSaving(true);
    try {
      await enqueueByKey(noteQueueKey(noteId, bookId, interaction.location), () =>
        invoke("save_note", {
          id: noteId,
          bookId,
          anchorKind: interaction.kind === "word" ? "word" : "selection",
          word: interaction.kind === "word" ? interaction.text : null,
          scope: interaction.kind === "word" ? noteScope : "book",
          location: interaction.location || null,
          selectedText: interaction.text,
          content: noteDraft.trim(),
        }),
      );
      setNoteEditorOpen(false);
      setNoteDraft("");
      setNoteId(null);
      await refreshNotes();
    } finally {
      setNoteSaving(false);
    }
  }, [bookId, interaction, noteDraft, noteId, noteScope, refreshNotes]);

  // A note typed and not saved when the card closes is saved as it closes:
  // dismissing the card is not throwing the note away. 取消 and 保存 both
  // empty the editor first, so neither ends up here.
  const pendingNoteRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    pendingNoteRef.current = noteEditorOpen && noteDraft.trim() && bookId
      ? () => {
        void enqueueByKey(noteQueueKey(noteId, bookId, interaction.location), () =>
          invoke("save_note", {
            id: noteId,
            bookId,
            anchorKind: interaction.kind === "word" ? "word" : "selection",
            word: interaction.kind === "word" ? interaction.text : null,
            scope: interaction.kind === "word" ? noteScope : "book",
            location: interaction.location || null,
            selectedText: interaction.text,
            content: noteDraft.trim(),
          }),
        ).catch((error) => console.error("Failed to save the note on close:", error));
      }
      : null;
  });
  useEffect(() => () => {
    const saveOnClose = pendingNoteRef.current;
    saveOnClose?.();
  }, []);

  const view = (
    <LearningCardView
      result={result}
      config={config}
      availableWidth={availableWidth}
      maxHeight={coarsePointer ? undefined : initialPosition.maxHeight}
      loading={loading}
      writing={writing}
      thinking={thinking}
      reasoning={reasoning}
      error={error}
      partial={partial}
      aiFailure={aiFailure}
      notes={notes}
      noteEditorOpen={noteEditorOpen}
      noteDraft={noteDraft}
      noteSaving={noteSaving}
      noteScope={noteScope}
      onNoteScopeChange={setNoteScope}
      actionStates={actionStates}
      onAction={onAction}
      onClose={onClose}
      // A bottom sheet does not free-drag: there is nowhere else for it to go
      // and no pixel position for a drag to write back to (see `coarsePointer`
      // above). Leaving these undefined also drops `LearningCardView`'s own
      // drag handle from the header on touch.
      onDragPointerDown={coarsePointer ? undefined : onDragPointerDown}
      onDragPointerMove={coarsePointer ? undefined : onDragPointerMove}
      onDragPointerEnd={coarsePointer ? undefined : onDragPointerEnd}
      onRetry={() => setRetry((value) => value + 1)}
      onRefresh={fromCache ? () => setRetry((value) => value + 1) : undefined}
      formatHint={formatHint ? { tryModel: formatHint.tryModel?.model ?? null } : null}
      onTryModel={formatHint?.tryModel ? () => {
        setPinnedProfileId(formatHint.tryModel?.profileId ?? null);
        setRetry((value) => value + 1);
      } : undefined}
      // A cached card was written before this record was read, so claiming
      // the record shaped it would be a guess. Only a fresh answer earns it.
      memoryHint={fromCache ? null : memoryHint}
      receipt={{ model, cached: fromCache, withBook: Boolean(bookTitle) }}
      routeSwitch={fromCache ? null : routeSwitch}
      onLookupWord={onLookupWord}
      onSelectText={onSelectText}
      onNoteDraftChange={setNoteDraft}
      onNoteSave={saveNote}
      onNoteCancel={() => { setNoteEditorOpen(false); setNoteDraft(""); setNoteId(null); }}
      onNoteEdit={(note) => { setNoteId(note.id); setNoteDraft(note.content); setNoteScope(note.scope ?? "book"); setNoteEditorOpen(true); }}
      onNoteDelete={(note) => {
        enqueueByKey(noteQueueKey(note.id), () =>
          invoke("delete_note", { id: note.id }),
        ).then(refreshNotes).catch(() => {});
      }}
      onViewAllNotes={onViewAllNotes}
      sheetPresentation={coarsePointer}
    />
  );

  if (coarsePointer) {
    // Cards stay resident once opened — the desktop cascade keeps every one of
    // them on screen — but a phone only has room for one sheet. `isFrontMobileCard`
    // picks the most recently opened card still open; everything behind it stays
    // mounted (still streaming, if it was) but renders nothing.
    //
    // Closing the front card does not blank the screen: `onClose` only removes
    // this one card from `useLearningCards`' array, so the next render hands
    // "front" to whichever card was open before it. That is a deliberate choice
    // over discarding every older card the moment a new one opens — an in-flight
    // AI answer the reader has not finished reading is not something an
    // accidental second tap should throw away, and the five-card cap already in
    // `useLearningCards` exists for exactly this kind of accumulation.
    if (!isFrontMobileCard) return null;
    return (
      <BottomSheet inline open onClose={onClose} manageFocus={false} scroll={false}>
        <div
          ref={wrapperRef}
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col outline-none"
          onPointerDown={onFocus}
        >
          {view}
        </div>
      </BottomSheet>
    );
  }

  return (
    <div
      ref={wrapperRef}
      tabIndex={-1}
      // Folding goes toward the ear on the right edge: a short fade and a few
      // pixels' drift, and the same way back.
      className={[
        "motion-pop fixed outline-none transition-[opacity,translate,scale,visibility] duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] motion-reduce:transition-none",
        // The card last touched sits one above its siblings on the float layer.
        elevated ? "z-[calc(var(--layer-float)+1)]" : "z-(--layer-float)",
        folded && slot ? "scale-90 origin-bottom-right" : "",
        folded ? "invisible pointer-events-none translate-x-3 opacity-0" : "",
      ].join(" ")}
      style={{ left: position.left, top: position.top }}
      onPointerDown={onFocus}
      inert={folded}
      aria-hidden={folded || undefined}
    >
      {view}
    </div>
  );
}
