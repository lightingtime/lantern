import { useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import { X } from "../icons.ts";
import { Presence, usePresenceState } from "../presence";
import BottomSheet from "../ui/BottomSheet";
import Button from "../ui/Button";
import Segmented from "../ui/Segmented";
import Select from "../ui/Select";
import Spinner from "../ui/Spinner";
import { useKeyLayer } from "../use-key-layer";
import { BookGraph } from "./BookGraph";
import { PeopleGraph } from "./PeopleGraph";
import { PeoplePath } from "./PeoplePath";
import { useRelationWords } from "./relation-words";
import { personNow, toGraph, type SavedPeopleRelations, type SavedRelation } from "./saved-relations";
import { stepTo, trailNow } from "./trail";
import { EscapeFirst, useLetGo } from "./use-let-go";

interface PeopleGraphPanelProps {
  open: boolean;
  onClose: () => void;
  /** Whom it opens on, and moves to with every new object. Null only while it is closed. */
  focus: { personId: string; wholeBook: boolean } | null;
  /** Null until the first read is done. A later read may replace it while the panel is open. */
  saved: SavedPeopleRelations | null;
  /** The first read failed. */
  onRetry?: () => void;
  onOpenPerson: (id: string) => void;
  /** 「看这一句」: go to where the book shows this tie. Resolves false when it could not be found. */
  onShowSentence: (relation: SavedRelation) => Promise<boolean>;
}

type View = "near" | "path" | "all";

/**
 * The relationship graph beside the person card: around one person, how that
 * person and another are connected, or everyone met so far. It floats over the page and fills the nearest
 * positioned box to an even margin, so opening it moves no text; on a phone it is a sheet.
 */
export function PeopleGraphPanel(props: PeopleGraphPanelProps) {
  const { t } = useTranslation();
  const narrow = useIsNarrow();
  const { open, onClose } = props;
  useKeyLayer(open && !narrow, { onEscape: onClose });
  const close = (
    <button
      type="button"
      aria-label={t("common.close")}
      onClick={onClose}
      className="tap-44 grid size-7 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
    >
      <X size={16} />
    </button>
  );
  if (narrow) {
    return (
      <BottomSheet open={open} onClose={onClose} title={t("peopleGraph.title")} detents initialDetent="full" scroll={false} inline>
        <Graphs {...props} corner={close} />
      </BottomSheet>
    );
  }
  return (
    <Presence open={open}>
      <section
        aria-label={t("peopleGraph.title")}
        className="motion-float surface-panel bg-bg-surface pointer-events-auto absolute inset-4 z-30 flex flex-col overflow-hidden"
      >
        <div className="flex h-[45px] shrink-0 items-center justify-between pl-4 pr-3">
          <h2 className="text-callout font-semibold text-text-primary">{t("peopleGraph.title")}</h2>
          {close}
        </div>
        <Graphs {...props} />
      </section>
    </Presence>
  );
}

function Graphs({ open, focus, saved, onRetry, onOpenPerson, onShowSentence, corner }: PeopleGraphPanelProps & { corner?: ReactNode }) {
  const { t } = useTranslation();
  const { source, words } = useRelationWords();
  const [view, setView] = useState<View>("near");
  /** 「全部关系」, one picture of every tie. */
  const [allTies, setAllTies] = useState(false);
  const [trail, setTrail] = useState<string[]>(focus ? [focus.personId] : []);
  /** Whose connection to the person in the middle is shown under 「关系路径」. */
  const [otherId, setOtherId] = useState<string | null>(null);
  const [relationId, setRelationId] = useState<string | null>(null);
  /** The tie whose sentence could not be gone to. */
  const [missedId, setMissedId] = useState<string | null>(null);
  const [lastFocus, setLastFocus] = useState(focus);
  const root = useRef<HTMLDivElement>(null);
  // `open` alone misses it: a panel on its way out keeps the props it had.
  const leaving = usePresenceState() !== "open";
  const graph = useMemo(() => saved && toGraph(t, saved), [saved, t]);
  const chosen = saved?.relations.find(({ id }) => id === relationId);
  const chosenSource = graph?.relations.find(({ id }) => id === relationId);

  const known = saved?.people ?? [];
  const path = saved ? trailNow(known, trail) : trail;
  const centre = saved ? personNow(known, path[path.length - 1] ?? "") : undefined;
  // Escape closes the sentence under the graph first, whoever is selected, and the graph only after it.
  const sentenceOpen = open && !leaving && Boolean(centre && chosen && chosenSource);
  const closeSentence = () => setRelationId(null);
  useLetGo(sentenceOpen, root, closeSentence);
  // The same list as long as nothing changed: the picture of every tie is laid out anew for a new one.
  const people = useMemo(() => {
    const tied = graph?.people ?? [];
    return !centre || tied.some(({ id }) => id === centre.id) ? tied : [...tied, { id: centre.id, name: centre.name }];
  }, [graph, centre]);
  const goTo = (id: string) => {
    setRelationId(null);
    // Opening the other of the two turns the question around.
    if (personNow(known, otherId ?? "")?.id === id) setOtherId(path[path.length - 1] ?? null);
    setTrail(stepTo(path, id));
  };
  // Asked for again, on somebody else or on the same person after the graph had moved on.
  if (lastFocus !== focus) {
    setLastFocus(focus);
    // The same graph over another part of the book stays on whoever it had moved to.
    const sameGraph = lastFocus && focus && lastFocus.personId === focus.personId && lastFocus.wholeBook !== focus.wholeBook;
    const next = !sameGraph && focus && (personNow(known, focus.personId)?.id ?? focus.personId);
    if (next && next !== path[path.length - 1]) goTo(next);
  }

  if (!saved && onRetry) {
    return (
      <div role="alert" className="grid min-h-0 flex-1 place-content-center justify-items-center gap-3 text-callout text-text-muted">
        {t("peopleGraph.failed")}
        <Button size="sm" variant="secondary" onClick={onRetry}>{t("common.retry")}</Button>
      </div>
    );
  }
  if (!saved || !graph) {
    return <div className="grid min-h-0 flex-1 place-items-center"><Spinner /></div>;
  }

  if (!centre) {
    return <p className="grid min-h-0 flex-1 place-items-center px-6 text-center text-callout text-text-muted">{t("peopleGraph.alone")}</p>;
  }

  const openPerson = (id: string) => {
    goTo(id);
    onOpenPerson(id);
  };
  const other = personNow(known, otherId ?? "");
  // They left with a later read, or turned out to be the person in the middle.
  if (otherId !== null && (!other || other.id === centre.id)) setOtherId(null);
  const others = people.filter(({ id }) => id !== centre.id);

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col">
      <div className="relative flex shrink-0 justify-center px-4 pb-2">
        <Segmented<View>
          label={t("peopleGraph.view")}
          options={[
            { value: "near", label: t("peopleGraph.viewNear") },
            { value: "path", label: t("peopleGraph.viewPath") },
            { value: "all", label: t(saved.scope === "wholeBook" ? "peopleGraph.viewBook" : "peopleGraph.viewSoFar") },
          ]}
          value={view}
          onChange={(next) => {
            setRelationId(null);
            setView(next);
          }}
        />
        {corner ? <div className="absolute right-3 top-1">{corner}</div> : null}
      </div>
      {saved.unread && saved.collecting ? (
        <p role="status" className="shrink-0 px-4 pb-2 text-center text-caption text-text-muted">{t("peopleGraph.unread")}</p>
      ) : null}
      {/* A drag moves the sheet of people, and must not pull the panel down with it. */}
      <div className="min-h-0 flex-1" data-sheet-no-drag={view === "all" ? "" : undefined}>
        <EscapeFirst.Provider value={sentenceOpen ? closeSentence : null}>
        {view === "path" ? (
          <div className="h-full overflow-y-auto">
            <div className="flex flex-wrap items-center justify-center gap-2 px-4 pt-2 text-body text-text-primary">
              <span className="font-semibold">{t("peopleGraph.pathBefore", { name: centre.name })}</span>
              <Select
                className="min-w-40 max-w-60 flex-1"
                menuMaxHeight={316}
                label={t("peopleGraph.pathOther")}
                hideLabel
                placeholder={t("peopleGraph.pathOther")}
                value={other && other.id !== centre.id ? other.id : ""}
                options={others.map(({ id, name }) => ({ value: id, label: name }))}
                onChange={(id) => {
                  setRelationId(null);
                  setOtherId(id);
                }}
              />
              <span className="font-semibold">{t("peopleGraph.pathAfter")}</span>
            </div>
            <div className="mx-auto max-w-sm">
              {other && other.id !== centre.id ? (
                <PeoplePath
                  fromId={centre.id}
                  toId={other.id}
                  people={people}
                  relations={graph.relations}
                  onOpenPerson={openPerson}
                  onOpenRelation={setRelationId}
                />
              ) : <p className="p-4 text-center text-body text-text-muted">{t("peopleGraph.pathHint")}</p>}
            </div>
          </div>
        ) : view === "near" ? (
          <PeopleGraph
            centreId={centre.id}
            previousCentreId={path[path.length - 2]}
            people={people}
            relations={graph.relations}
            onOpenPerson={openPerson}
            onCentre={goTo}
            onOpenRelation={setRelationId}
          />
        ) : (
          <BookGraph
            currentId={centre.id}
            people={people}
            relations={graph.relations}
            onOpenPerson={openPerson}
            onPath={(id) => {
              setRelationId(null);
              setOtherId(id);
              setView("path");
            }}
            onOpenRelation={setRelationId}
            allTies={allTies}
            onAllTies={(next) => {
              setRelationId(null);
              setAllTies(next);
            }}
          />
        )}
        </EscapeFirst.Provider>
      </div>
      {chosen && chosenSource ? (
        <div aria-live="polite" className="flex shrink-0 items-start gap-3 border-t border-border-light px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="mb-1 text-caption font-medium text-text-secondary">
              {[chosenSource.a, chosenSource.b].map((id) => people.find((person) => person.id === id)?.name ?? id).join(` · ${words(chosenSource, chosenSource.a)} · `)}
            </p>
            <p className="line-clamp-4 select-text text-callout text-text-primary">{chosen.quote}</p>
            <p className="mt-1 text-caption text-text-muted">{source(chosenSource)}</p>
            {missedId === chosen.id ? <p role="alert" className="mt-1 text-caption text-danger-text">{t("readerXray.navigationFailed")}</p> : null}
          </div>
          <Button size="sm" variant="secondary" onClick={() => {
            setMissedId(null);
            void onShowSentence(chosen).then((arrived) => { if (!arrived) setMissedId(chosen.id); });
          }}>{t("peopleGraph.showSentence")}</Button>
          <button
            type="button"
            aria-label={t("peopleGraph.closeSentence")}
            onClick={closeSentence}
            className="tap-44 grid size-7 shrink-0 place-items-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary"
          >
            <X size={16} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
