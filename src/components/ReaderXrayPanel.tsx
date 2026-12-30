import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowLeft, CircleHelp, RefreshCw, UserRound, X } from "./icons.ts";
import { useTranslation } from "react-i18next";

import type { CitedSource } from "../hooks/useAiChat";
import { effectiveSpoilerGuardEnabled } from "../hooks/aiChatRouting";
import { useSettings } from "../hooks/useSettings";
import { usePanelTextSelection } from "../hooks/usePanelTextSelection";
import { prepareWholeBookCommand, prepareWholeBookLabel } from "../hooks/useShelfAutoStatus";
import AiFailureNotice from "./AiFailureNotice";
import AiParts, { type AiPart } from "./ai-parts/AiParts";
import { loadFoliateModules, type CfiModule } from "../pages/reader/foliate-modules";
import { fetchAiConfigured } from "./onboarding/ai-configured";
import { cardEntity, PEOPLE_GRAPH_KEY, type SavedPerson } from "./people-graph/saved-relations";
import PersonChoices from "./person-card/PersonChoices";
import PersonRelations from "./person-card/PersonRelations";
import { keepRowOrder, relationRows, rowsHeight, tieSource } from "./person-card/relation-rows";
import { usePersonCard } from "./person-card/usePersonCard";
import type { ReaderInteraction } from "./reader-interaction";
import { parseTextLocation } from "./text-book-location";
import {
  classifyXrayLoadError,
  didXrayNavigationSucceed,
  isAtOrPastXrayOrigin,
  openXrayStep,
  shouldContinueXrayIndexBuildingPoll,
  XRAY_INDEX_BUILDING_POLL_INTERVAL_MS,
  xrayAbout,
  xrayStepName,
  type XrayStep,
  pickedName,
} from "./xray-card";
import SelectablePress from "./SelectablePress";
import Spinner from "./ui/Spinner";

/** What the card is about, and the text around it. No location: nothing was picked in the text. */
export type XraySubject = Pick<ReaderInteraction, "text" | "context" | "location">;

interface ReaderXrayPanelProps {
  bookId: string;
  interaction: XraySubject | null;
  getCurrentLocation(): string | null;
  progress: number;
  /** Drop the current subject and fall back to the entry screen. The tab itself stays open. */
  onClear(): void;
  /** Resolve true only after the reader has completed the jump. */
  onNavigate(source: CitedSource): boolean | Promise<boolean>;
  /** Resolve true only after the reader has completed the jump. */
  onNavigateCurrent(location: string): boolean | Promise<boolean>;
  /** Opens the relationship graph around this person. Without it there is no button. */
  onOpenGraph?(personId: string, wholeBook: boolean): void;
  /** The card the graph was opened from is gone. */
  onCloseGraph?(): void;
  /** The card now shows this part of the book, and an open graph goes with it. */
  onGraphScope?(wholeBook: boolean): void;
  /** Somebody to open next, picked in the graph; every new object is a new pick. */
  turnTo?: { name: string } | null;
}

/** Four lines of 24 px. */
const INTRO_PX = 96;

/**
 * 语境 (context): the fifth traces tab. This used to be a floating card docked
 * over the page, because as the AI panel's second tab it had no container of
 * its own and had to draw one — hence the rounded border, the shadow, the fixed
 * 386px width and the close X. As a traces tab the tab bar *is* the container,
 * so all of that chrome came off: it is a flush panel body at the panel's own
 * width, like every sibling tab.
 *
 * What the close X used to do, `onClear` does — drop the subject and fall back
 * to the entry screen. There is nothing left for it to close.
 */
export default function ReaderXrayPanel({
  bookId,
  interaction,
  getCurrentLocation,
  progress,
  onClear,
  onNavigate,
  onNavigateCurrent,
  onOpenGraph: openGraph,
  onCloseGraph,
  onGraphScope,
  turnTo = null,
}: ReaderXrayPanelProps) {
  const { t, i18n } = useTranslation();
  const { settings, loaded } = useSettings();
  const onOpenGraph = loaded && settings[PEOPLE_GRAPH_KEY] !== "false" ? openGraph : undefined;
  const spoilerGuardEnabled = effectiveSpoilerGuardEnabled(settings);
  // The people opened one from another; the last one is on screen.
  const [{ trail, visit }, setOpened] = useState<{ trail: readonly XrayStep[]; visit: number }>({ trail: [], visit: 0 });
  const [navigationError, setNavigationError] = useState(false);
  const [navigatingKey, setNavigatingKey] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [progressThen, setProgressThen] = useState(progress);
  const [preparing, setPreparing] = useState(false);
  /** The pick this trail started from, and where the reader was then. */
  const originRef = useRef<{ bookId: string; interaction: XraySubject | null; guard: boolean; location: string } | null>(null);
  const panelRef = useRef<HTMLElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  /** How far each card of the trail was scrolled, to go back to. */
  const scrollsRef = useRef<number[]>([]);
  const { selectionProps } = usePanelTextSelection(undefined, panelRef);
  const cfiModuleRef = useRef<CfiModule | null>(null);
  const pollAttemptRef = useRef(0);

  // Start of `origin` against the end of the page on screen: opening this panel
  // narrows the page and moves where it starts, which is not turning back.
  const comparePosition = useCallback((origin: string, page: string) => {
    const originText = parseTextLocation(origin);
    const pageText = parseTextLocation(page);
    if (originText && pageText) return originText.start - pageText.end;
    const cfi = cfiModuleRef.current;
    if (!cfi || !origin.startsWith("epubcfi(") || !page.startsWith("epubcfi(")) return null;
    try {
      return cfi.compare(cfi.collapse(origin), cfi.collapse(page, true));
    } catch {
      return null;
    }
  }, []);

  const step: XrayStep | undefined = trail[trail.length - 1];
  const readPosition = useCallback(async () => {
    await loadFoliateModules().then((modules) => { cfiModuleRef.current = modules.epubcfi; }).catch(() => {});
    const currentLocation = getCurrentLocation() || interaction?.location || null;
    return {
      currentLocation,
      // For an EPUB this sentence also marks how much of the chapter has been
      // read, so people opened from the card need it too. It is left out once
      // the reader has jumped back before it.
      visibleContext: interaction
        && isAtOrPastXrayOrigin(originRef.current?.location ?? "", currentLocation ?? "", comparePosition)
        ? interaction.context
        : null,
    };
  }, [comparePosition, getCurrentLocation, interaction]);
  const {
    card, known, intro, introError, collecting, collectError, error, fill, reload: refill, retryIntro, retryCollect,
  } = usePersonCard({ bookId, visit, entity: step?.entity ?? null, wholeBook: step?.wholeBook ?? false, readPosition });

  const show = useCallback((next: readonly XrayStep[]) => {
    setOpened((previous) => ({ trail: next, visit: previous.visit + 1 }));
    pollAttemptRef.current = 0;
    setProgressThen(progress);
    setConfirming(false);
    setNavigationError(false);
    setPreparing(false);
  }, [progress]);

  const reload = useCallback(() => {
    setProgressThen(progress);
    void refill();
  }, [progress, refill]);

  // Stable reference to the latest `reload` for the index-building poll below,
  // which must not restart its timer merely because `progress` ticked.
  const reloadByHand = useCallback(() => {
    pollAttemptRef.current = 0;
    reload();
  }, [reload]);

  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // A new pick in the book starts a new trail, back in the read-so-far scope.
  useEffect(() => {
    const origin = originRef.current;
    if (origin?.bookId === bookId && origin.interaction === interaction && origin.guard === spoilerGuardEnabled) return;
    originRef.current = {
      bookId,
      interaction,
      guard: spoilerGuardEnabled,
      location: getCurrentLocation() || interaction?.location || "",
    };
    scrollsRef.current = [];
    show(interaction ? [{ entity: pickedName(interaction.text), wholeBook: false }] : []);
  }, [bookId, getCurrentLocation, interaction, show, spoilerGuardEnabled]);

  useEffect(() => () => { originRef.current = null; }, []);

  // The way back names people as their cards do.
  const title = card?.title;
  useEffect(() => {
    if (!title) return;
    setOpened((previous) => {
      const last = previous.trail[previous.trail.length - 1];
      if (!last || last.title === title) return previous;
      return { ...previous, trail: [...previous.trail.slice(0, -1), { ...last, title }] };
    });
  }, [title, visit]);

  // The name just pressed is gone from the next card, so focus moves to the
  // panel: the next Tab lands on its first control.
  const go = useCallback((next: readonly XrayStep[]) => {
    if (next === trail) return;
    panelRef.current?.focus({ preventScroll: true });
    scrollsRef.current = [...scrollsRef.current.slice(0, trail.length - 1), scrollerRef.current?.scrollTop ?? 0].slice(0, next.length);
    show(next);
  }, [show, trail]);
  const openPerson = useCallback((name: string) => go(openXrayStep(trail, name)), [go, trail]);

  const turnedRef = useRef(turnTo);
  useEffect(() => {
    if (turnTo === turnedRef.current) return;
    turnedRef.current = turnTo;
    if (turnTo) openPerson(turnTo.name);
  }, [openPerson, turnTo]);

  const hasCard = step !== undefined;
  useEffect(() => () => onCloseGraph?.(), [bookId, hasCard, spoilerGuardEnabled, onCloseGraph]);
  // The graph shows the same part of the book as the card beside it.
  const cardScope = step?.wholeBook;
  useEffect(() => {
    if (cardScope !== undefined) onGraphScope?.(cardScope);
  }, [cardScope, onGraphScope]);

  const depth = trail.length;
  const filled = card !== null;
  useLayoutEffect(() => {
    if (filled && scrollerRef.current) scrollerRef.current.scrollTop = scrollsRef.current[depth - 1] ?? 0;
  }, [depth, filled, visit]);

  const errorPresentation = error !== null ? classifyXrayLoadError(error) : null;
  const errorKind = errorPresentation?.kind ?? null;

  // Auto-retry while the index is still building: poll quietly and replace the
  // hint the moment there is a card, with no action from the reader. `fill` is
  // a dependency on purpose: "still building" again is the same string.
  useEffect(() => {
    if (errorKind !== "indexBuilding") {
      if (errorKind || filled) pollAttemptRef.current = 0;
      return;
    }
    if (!shouldContinueXrayIndexBuildingPoll(errorKind, pollAttemptRef.current)) return;
    const timer = window.setTimeout(() => {
      pollAttemptRef.current += 1;
      reloadRef.current();
    }, XRAY_INDEX_BUILDING_POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [errorKind, fill, filled]);

  const aiFailure = useMemo(
    () => [introError, collectError].map((each) => each && classifyXrayLoadError(each).aiFailure).find(Boolean) || null,
    [collectError, introError],
  );
  const retryFailed = useCallback(() => {
    if (introError) retryIntro();
    if (collectError) retryCollect();
  }, [collectError, introError, retryCollect, retryIntro]);

  // Coming back from Settings with a service set up clears "not configured"
  // without another press.
  const notConfigured = aiFailure?.code === "AI_NOT_CONFIGURED";
  useEffect(() => {
    if (!notConfigured) return;
    let gone = false;
    const onFocus = () => {
      void fetchAiConfigured().then((configured) => { if (configured && !gone) retryFailed(); });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      gone = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [notConfigured, retryFailed]);

  // Rows keep the order they were first seen in while passages finish.
  const [rowOrder, setRowOrder] = useState<{ visit: number; ids: readonly string[] }>({ visit, ids: [] });
  const rows = useMemo(
    () => (known ? keepRowOrder(rowOrder.visit === visit ? rowOrder.ids : [], relationRows(t, known)) : []),
    [known, rowOrder, t, visit],
  );
  const rowIds = rows.map((row) => row.person.id).join("\u0000");
  useEffect(() => {
    setRowOrder({ visit, ids: rowIds ? rowIds.split("\u0000") : [] });
  }, [rowIds, visit]);

  const wholeBook = card ? card.scope === "wholeBook" : step?.wholeBook ?? false;
  // Only the word picked in the book has a sentence of its own to go back to.
  const pickedLocation = trail.length === 1 ? interaction?.location : undefined;
  const pickedContext = interaction?.context;
  const personId = known?.picked ?? null;
  // The name fits several people on file: the reader picks one, nobody guesses.
  const unsure = Boolean(known?.couldBe.length);
  const kind = personId || unsure ? "person" : intro?.kind;
  const stillReading = Boolean(known?.unread) && collecting;
  const empty = Boolean(card?.nothingRead) && rows.length === 0 && !unsure && !stillReading;
  const showUpdate = card?.scope === "safe" && progress > progressThen;
  const otherNames = known?.people.find((person) => person.id === personId)?.names.filter((name) => name !== title) ?? [];

  const navigate = useCallback(
    async (key: string, action: () => boolean | Promise<boolean>) => {
      if (navigatingKey) return;
      setNavigationError(false);
      setNavigatingKey(key);
      try {
        // Do not infer success from a resolved promise: a reader callback must
        // explicitly acknowledge that the target was reached. A successful jump
        // used to dismiss the card, because the card sat on top of the passage
        // it had just sent you to. Docked beside the page it obscures nothing,
        // so it stays — the way clicking a bookmark leaves the bookmarks tab up.
        if (!didXrayNavigationSucceed(await action())) setNavigationError(true);
      } catch {
        setNavigationError(true);
      } finally {
        setNavigatingKey(null);
      }
    },
    [navigatingKey],
  );

  const scopeLabel = wholeBook
    ? t("readerXray.scopeWholeBook")
    : t("readerXray.scopeSafe", { progress: progressThen });
  // The card is the AI's writing, except the passages it lists. A sentence that
  // does not name whom it describes says so in `subject`.
  const cardText = useCallback((subject?: string): Record<string, string> => ({
    "data-ai-surface": "person_card",
    "data-ai-about": xrayAbout(trail, scopeLabel, subject),
  }), [scopeLabel, trail]);

  const readSoFar = step?.readSoFar;
  const keepSafe = useMemo(() => (readSoFar ? (
    <button type="button" className="tap-44 mt-1 cursor-pointer text-caption text-accent-text hover:underline" onClick={() => go([...trail.slice(0, -1), readSoFar])}>
      {t("readerXray.keepSafe")}
    </button>
  ) : null), [go, readSoFar, t, trail]);
  const failureNotice = useMemo(() => (aiFailure ? (
    <>
      <AiFailureNotice failure={aiFailure} onRetry={retryFailed} />
      {keepSafe}
    </>
  ) : undefined), [aiFailure, keepSafe, retryFailed]);

  const parts = useMemo((): AiPart[] => {
    if (!card || !known) return [];
    const link = (person: SavedPerson, className: string) => (
      <PersonLink name={person.name} entity={cardEntity(known.people, person)} onOpen={openPerson} className={className}>{person.name}</PersonLink>
    );
    const missed = !collecting && (collectError !== null || known.unread) && known.collecting && !wholeBook;
    const relationsStatus = rows.length > 0 || unsure ? "ok" : stillReading ? "waiting" : missed ? "failed" : "empty";
    const found: AiPart[] = kind === "term" && rows.length === 0 && !unsure ? [] : [{
      id: "relations",
      origin: "ai",
      heading: t("readerXray.relations"),
      headingAction: onOpenGraph && personId && rows.length > 0 ? (
        <button type="button" className="tap-44 cursor-pointer text-caption text-accent-text hover:underline" onClick={() => onOpenGraph(personId, step?.wholeBook ?? false)}>
          {t("readerXray.viewGraph")}
        </button>
      ) : undefined,
      reserve: rowsHeight(3),
      status: relationsStatus,
      emptyText: !known.collecting && known.unread
        ? t("readerXray.relationsOff")
        : t(wholeBook ? "readerXray.noRelationsWhole" : "readerXray.noRelations"),
      failedText: t("readerXray.relationsFailed"),
      onRetry: aiFailure ? undefined : retryCollect,
      render: (phase) => (phase === "place" || (!personId && !unsure) ? null : (
        <>
          {personId ? (
            <PersonRelations
              personId={personId}
              rows={rows}
              textAbout={cardText}
              link={link}
              busyKey={navigatingKey}
              onJump={(tie) => void navigate(tie.id, () => onNavigate(tieSource(tie)))}
            />
          ) : <PersonChoices known={known} textAbout={cardText} link={link} />}
          {stillReading ? (
            <p className="flex min-h-9 select-none items-center gap-2 text-caption text-text-muted"><Spinner size="sm" />{t("readerXray.stillReading")}</p>
          ) : missed ? (
            <p className="flex min-h-9 select-none items-center gap-2 text-caption text-text-muted">
              {t("readerXray.someMissing")}
              {aiFailure ? null : (
                <button type="button" className="tap-44 cursor-pointer font-medium text-accent-text hover:opacity-70" onClick={retryCollect}>{t("common.retry")}</button>
              )}
            </p>
          ) : null}
        </>
      )),
    }];
    // Why one part failed. When all of them did, `failureNotice` stands for them.
    const allFailed = introError !== null && (found.length === 0 || relationsStatus === "failed");
    const why: AiPart[] = aiFailure && !allFailed ? [{
      id: "why",
      origin: "local",
      status: "ok",
      render: () => failureNotice,
    }] : [];
    return [
      // Nobody is introduced while the name could be several people's: the list below says so.
      ...(unsure ? [] : [{
        id: "who",
        origin: "ai",
        heading: t(kind === "term" ? "readerXray.definition" : "readerXray.summary"),
        reserve: INTRO_PX,
        status: intro ? "ok" : introError ? "failed" : card.nothingRead ? "empty" : "waiting",
        emptyText: t("readerXray.noIntro"),
        failedText: t("readerXray.introFailed"),
        onRetry: aiFailure ? undefined : retryIntro,
        render: (phase) => (phase !== "place" && intro ? <Clamped text={intro.text} {...cardText()} /> : null),
      } satisfies AiPart]),
      ...(introError ? why : []),
      ...found,
      ...(introError ? [] : why),
      ...(wholeBook && known.collecting && known.unread ? [{
        id: "whole",
        origin: "local" as const,
        status: "ok" as const,
        render: () => (
          <div className="flex select-none items-center gap-2 text-caption text-text-muted">
            <span className="min-w-0">{t(preparing ? "readerXray.preparingWholeBook" : "readerXray.partOfBook")}</span>
            {preparing ? null : (
              <button
                type="button"
                className="tap-44 ml-auto shrink-0 cursor-pointer font-medium text-accent-text hover:opacity-70"
                onClick={() => { void prepareWholeBookCommand(bookId).then(() => setPreparing(true)).catch(() => {}); }}
              >
                {prepareWholeBookLabel(t, i18n.language)}
              </button>
            )}
          </div>
        ),
      }] : []),
      {
        id: "earlier",
        origin: "local",
        status: "ok",
        heading: wholeBook
          ? t("readerXray.scopeWholeBook")
          : t(kind === "term" ? "readerXray.occurrencesTerm" : "readerXray.occurrencesPerson"),
        render: () => (
          <div className="grid gap-1.5">
            {pickedLocation ? (
              <SelectablePress
                disabled={navigatingKey !== null}
                busy={navigatingKey === "current"}
                className="rounded-md border border-accent/30 bg-accent-bg px-2.5 py-2 text-left text-caption text-text-secondary"
                onPress={() => void navigate("current", () => onNavigateCurrent(pickedLocation))}
              >
                <strong className="select-none mr-2 text-accent-text">{t("readerXray.current")}</strong><p data-ai-surface="book" className="inline">{pickedContext}</p>
              </SelectablePress>
            ) : null}
            {card.sources.map((source) => (
              <SelectablePress
                key={source.chunkId}
                disabled={navigatingKey !== null}
                busy={navigatingKey === source.chunkId}
                className="rounded-md bg-bg-input px-2.5 py-2 text-left text-caption text-text-secondary hover:bg-accent-bg"
                onPress={() => void navigate(source.chunkId, () => onNavigate(source))}
              >
                <strong className="select-none mr-2 text-text-muted">
                  {source.sectionTitle || t(wholeBook ? "readerXray.scopeWholeBook" : kind === "term" ? "readerXray.earlierTerm" : "readerXray.earlierPerson")}
                </strong><p data-ai-surface="book" className="inline">{source.snippet}</p>
              </SelectablePress>
            ))}
            {card.sources.length === 0 && !pickedLocation ? <p className="text-caption text-text-muted">{t("readerXray.noOccurrences")}</p> : null}
          </div>
        ),
      },
    ];
  }, [aiFailure, bookId, card, cardText, collectError, collecting, failureNotice, intro, introError, kind, known, navigate, navigatingKey, onNavigate, onNavigateCurrent, onOpenGraph, openPerson, personId, step?.wholeBook, pickedContext, pickedLocation, preparing, retryCollect, retryIntro, rows, stillReading, t, i18n.language, unsure, wholeBook]);

  const KindIcon = kind === "person" ? UserRound : CircleHelp;

  return (
    <aside
      ref={panelRef}
      {...selectionProps}
      {...cardText()}
      tabIndex={-1}
      aria-label={t("readerXray.title")}
      aria-busy={parts.length === 0 && Boolean(interaction) && !error}
      className={`flex h-full min-h-0 w-full flex-col bg-bg-muted outline-none ${card && !error && !confirming ? "" : "select-none"}`}
    >
      {/* The same 45px row every traces tab opens with. It carries the one piece
          of state this tab has — how far into the book the answer is allowed to
          read — plus the only two actions that outlive any single view. */}
      {interaction && !confirming ? (
        <div className="flex h-[45px] shrink-0 items-center gap-2 px-3">
          <span
            className={`inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full px-2.5 text-caption font-medium ${
              wholeBook ? "bg-danger/10 text-danger-text" : "bg-bg-input text-text-secondary"
            }`}
          >
            <span className={`size-1.5 rounded-full ${wholeBook ? "bg-danger" : "bg-emerald-600"}`} />
            {scopeLabel}
          </span>
          {card && !error ? (
            <button
              type="button"
              disabled={wholeBook}
              onClick={() => setConfirming(true)}
              className="ml-auto flex h-[28px] shrink-0 items-center rounded-lg border border-border px-2.5 text-caption font-medium text-accent-text hover:bg-accent-bg disabled:cursor-default disabled:border-transparent disabled:text-text-muted disabled:hover:bg-transparent"
            >
              {wholeBook ? t("readerXray.wholeBookActive") : t("readerXray.viewWholeBook")}
            </button>
          ) : null}
          {showUpdate && !error ? (
            <button
              type="button"
              title={t("readerXray.update")}
              aria-label={t("readerXray.update")}
              onClick={reloadByHand}
              className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
            >
              <RefreshCw size={16} />
            </button>
          ) : null}
        </div>
      ) : null}

      {trail.length > 1 && !confirming ? (
        <nav aria-label={t("readerXray.trail")} className="flex shrink-0 items-center gap-1.5 px-3 pb-2 text-caption">
          <button
            type="button"
            title={t("readerXray.backTo", { name: xrayStepName(trail[trail.length - 2]) })}
            aria-label={t("readerXray.backTo", { name: xrayStepName(trail[trail.length - 2]) })}
            className="tap-44 grid size-7 shrink-0 cursor-pointer place-items-center rounded-full text-accent-text hover:bg-bg-input"
            onClick={() => go(trail.slice(0, -1))}
          >
            <ArrowLeft size={14} />
          </button>
          {trail.slice(-3).map((item, index, shown) => {
            const position = trail.length - shown.length + index;
            const name = xrayStepName(item);
            return index === shown.length - 1 ? (
              <span key={position} aria-current="page" title={name} className="min-w-0 max-w-40 truncate text-text-muted">{name}</span>
            ) : (
              <span key={position} className="flex min-w-0 max-w-40 items-center gap-1.5">
                <button type="button" title={name} className="tap-44 min-w-0 cursor-pointer truncate text-accent-text hover:underline" onClick={() => go(trail.slice(0, position + 1))}>
                  {name}
                </button>
                <span aria-hidden className="text-text-muted">/</span>
              </span>
            );
          })}
        </nav>
      ) : null}

      {step && !confirming && !error && !empty ? (
        <div className={`flex shrink-0 items-start gap-3 border-b border-border px-4 pb-3.5 pt-3 ${kind === "term" ? "bg-[#FFF7EB]" : "bg-accent-bg"}`}>
          <KindIcon size={16} className="mt-0.5 shrink-0 text-accent-text" />
          <div className="min-w-0 flex-1">
            <div className="text-micro font-semibold uppercase tracking-[0.09em] text-accent-text">
              {t(kind === "person" ? "readerXray.person" : kind === "term" ? "readerXray.term" : "readerXray.title")}
            </div>
            <h2 className="mt-0.5 truncate text-title font-semibold leading-tight text-text-primary">{xrayStepName(step)}</h2>
            {otherNames.length > 0 ? <p className="mt-0.5 break-words text-caption text-text-muted">{t("readerXray.alsoCalled", { names: otherNames.slice(0, 4).join(" · ") })}</p> : null}
          </div>
          <button
            type="button"
            aria-label={t("readerXray.clear")}
            title={t("readerXray.clear")}
            className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
            onClick={onClear}
          >
            <X size={16} />
          </button>
        </div>
      ) : null}

      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto">
        {navigationError ? (
          <div role="alert" aria-live="assertive" className="select-none mx-4 mt-3 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-caption text-danger-text">
            <strong className="block">{t("readerXray.navigationFailed")}</strong>
            <span>{t("readerXray.navigationFailedHint")}</span>
          </div>
        ) : null}
        {!interaction ? (
          <div role="status" aria-live="polite" className="empty-state gap-2.5 px-10">
            <div className="grid size-[46px] place-items-center rounded-full bg-accent-bg">
              <CircleHelp size={20} className="text-accent-text" />
            </div>
            <p className="text-body font-semibold text-text-secondary">{t("readerXray.entryTitle")}</p>
            <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.entryHint")}</p>
          </div>
        ) : error && errorPresentation ? (
          <div role="alert" aria-live="assertive" className="empty-state gap-2.5 px-10">
            <div className={`grid size-[46px] place-items-center rounded-full ${errorPresentation.kind === "indexBuilding" ? "bg-bg-input text-text-muted" : "bg-danger/10 text-danger-text"}`}>
              {errorPresentation.kind === "indexBuilding"
                ? <Spinner size="lg" fallback={<AlertTriangle size={20} />} /> : <AlertTriangle size={20} />}
            </div>
            {errorPresentation.kind === "indexBuilding" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexBuildingTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexBuildingHint")}</p>
                <button type="button" className="mt-1 rounded-lg border border-border px-3 py-[7px] text-caption font-medium text-accent-text hover:bg-accent-bg" onClick={reloadByHand}>
                  {t("common.retry")}
                </button>
              </>
            ) : errorPresentation.kind === "indexFailed" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexFailedTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexFailedHint")}</p>
              </>
            ) : errorPresentation.kind === "indexUnsupported" ? (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.indexUnsupportedTitle")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.indexUnsupportedHint")}</p>
              </>
            ) : (
              <>
                <p className="text-body font-semibold text-text-secondary">{t("readerXray.failed")}</p>
                <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.failedHint")}</p>
                <button type="button" className="mt-1 rounded-lg border border-border px-3 py-[7px] text-caption font-medium text-accent-text hover:bg-accent-bg" onClick={reloadByHand}>
                  {t("common.retry")}
                </button>
              </>
            )}
            {keepSafe}
          </div>
        ) : confirming ? (
          <div className="px-4 py-5">
            <AlertTriangle size={32} className="text-danger-text" />
            <h3 className="mt-3.5 text-subhead font-semibold text-text-primary">{t("readerXray.spoilerTitle")}</h3>
            <p className="mt-2 text-caption leading-relaxed text-text-muted">{t("readerXray.spoilerHint")}</p>
            <div className="mt-4 rounded-lg bg-bg-input p-3 text-caption leading-relaxed text-text-secondary">
              <strong className="block text-text-primary">{t("readerXray.sessionOnly")}</strong>
              {t("readerXray.sessionOnlyHint")}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className="rounded-lg border border-border px-3 py-2 text-caption font-medium text-text-secondary hover:bg-bg-input" onClick={() => setConfirming(false)}>
                {t("readerXray.keepSafe")}
              </button>
              <button type="button" className="rounded-lg bg-danger px-3 py-2 text-caption font-medium text-on-danger" onClick={() => step && show([...trail.slice(0, -1), { ...step, wholeBook: true, readSoFar: step }])}>
                {t("readerXray.confirmWholeBook")}
              </button>
            </div>
          </div>
        ) : empty ? (
          <div role="status" aria-live="polite" className="empty-state gap-2.5 px-10">
            <div className="grid size-[46px] place-items-center rounded-full bg-bg-input">
              <CircleHelp size={20} className="text-text-muted" />
            </div>
            <p className="text-body font-semibold text-text-secondary">{t("readerXray.empty")}</p>
            <p className="max-w-[270px] text-caption leading-relaxed text-text-muted">{t("readerXray.emptyHint")}</p>
          </div>
        ) : parts.length > 0 ? (
          <AiParts
            cardKey={`${visit}:${fill}`}
            name={step ? xrayStepName(step) : ""}
            parts={parts}
            tail="reserve"
            className="divide-y divide-border-light px-4"
            sectionClassName="py-3.5"
            failureNotice={failureNotice}
          />
        ) : null}
      </div>
    </aside>
  );
}

/** Text of four lines at most, with the rest behind 「展开」. */
function Clamped({ text, ...about }: { text: string } & Record<string, string>) {
  const { t } = useTranslation();
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || open) return;
    const measure = () => setCut(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, text]);
  return (
    <>
      <p ref={ref} {...about} className={`whitespace-pre-line break-words text-body leading-6 text-text-secondary ${open ? "" : "line-clamp-4"}`}>{text}</p>
      {cut || open ? (
        <button type="button" aria-expanded={open} className="tap-44 cursor-pointer text-caption text-accent-text hover:underline" onClick={() => setOpen(!open)}>
          {t(open ? "readerXray.lessRelations" : "readerXray.readOn")}
        </button>
      ) : null}
    </>
  );
}

const selectedText = () => window.getSelection()?.toString() ?? "";

/**
 * A name inside the card's prose. Not a `<button>`: its text could not be
 * selected there. A press that selects text leaves the card alone, and so does the second half of
 * a double click, which would otherwise land on whatever the next card put
 * under the pointer.
 */
function PersonLink({ name, entity = name, onOpen, className = "", children }: {
  /** The name to open; without one this is plain text. */
  name?: string | null;
  /** What to ask for, where the name alone could be somebody else. */
  entity?: string | null;
  onOpen(name: string): void;
  className?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const selectedBeforeRef = useRef("");
  if (!name) return <span className={`text-text-primary ${className}`}>{children}</span>;
  return (
    <span
      role="link"
      tabIndex={0}
      title={t("readerXray.openPerson", { name })}
      className={`-mx-1 cursor-pointer select-text rounded-sm px-1 text-accent-text outline-none hover:bg-bg-input hover:underline focus-visible:ring-2 focus-visible:ring-accent/40 ${className}`}
      onPointerDown={() => { selectedBeforeRef.current = selectedText(); }}
      onClick={(event) => {
        const selected = selectedText();
        if (event.detail > 1 || (selected && selected !== selectedBeforeRef.current)) return;
        onOpen(entity || name);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        onOpen(entity || name);
      }}
    >
      {children}
    </span>
  );
}
