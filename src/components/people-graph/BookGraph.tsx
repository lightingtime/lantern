import { useCallback, useLayoutEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useGesture } from "@use-gesture/react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Segmented from "../ui/Segmented";
import { bringIn, cameraOnAll, carriedOver, layoutBook, movedBy, onScreen, openingCamera, zoomedAt, type Block, type Camera } from "./book-layout";
import { DETAILS, isNarrow, otherEnd, personToward, pillWidth, PILL_HEIGHT, type GraphPerson, type GraphRelation, type GraphSize, type Spot } from "./ego-layout";
import { DetailsButton, GroupKey, LineKinds, PillName, TieKey } from "./graph-parts";
import { DASH, GROUP_CLASS, nameClass, PAGE_KEYS, TIE_CLASS, tieGroup } from "./graph-constants";
import { groupsAround } from "./groups";
import { useRelationWords } from "./relation-words";
import { layoutTies, NAME_HEIGHT } from "./ties-layout";
import { useLetGo } from "./use-let-go";

interface BookGraphProps {
  /** The person in the middle, who decides everybody's group and place. */
  currentId: string;
  /** Already cut at the reading position, unless the reader asked for the whole book. */
  people: readonly GraphPerson[];
  relations: readonly GraphRelation[];
  onOpenPerson: (id: string) => void;
  /** How somebody is connected to the current person. */
  onPath: (id: string) => void;
  onOpenRelation: (id: string) => void;
  /** Everybody with every tie drawn, instead of in blocks. */
  allTies: boolean;
  onAllTies: (allTies: boolean) => void;
}

const STEP = 1.4;
const at = ({ x, y }: Spot) => `translate(${x}px, ${y}px) translate(-50%, -50%)`;
const GLIDE = "transition-transform duration-[var(--motion-base)] ease-[var(--ease-out-soft)] motion-reduce:transition-none";

/** 「查看详情」 under a name, or over it at the bottom of the panel. */
function besides({ x, y }: Spot, zoom: number, size: GraphSize, height: number) {
  const off = (height / 2) * zoom + 4;
  return {
    ...DETAILS,
    left: Math.max(8, Math.min(size.width - DETAILS.width - 8, x - DETAILS.width / 2)),
    top: y + off + DETAILS.height + 4 > size.height ? y - off - DETAILS.height : y + off,
  };
}

/**
 * Everyone at once, each with their name, on a sheet to drag and zoom. People
 * stand in blocks by what they are to the person in the middle. Lines would
 * cross everywhere, so there are none until somebody is selected, and then
 * only theirs. A tap selects, as around one person, and moves nobody.
 *
 * With `allTies` it is one big picture instead: everybody and every tie, with
 * its word on the line, in places that don't change with the middle person.
 */
export function BookGraph({ currentId, people, relations, onOpenPerson, onPath, onOpenRelation, allTies, onAllTies }: BookGraphProps) {
  const { t } = useTranslation();
  const { words, onLine } = useRelationWords();
  const hintId = useId();
  const stage = useRef<HTMLDivElement>(null);
  const pills = useRef(new Map<string, HTMLButtonElement>());
  const [size, setSize] = useState<GraphSize | null>(null);
  const [moved, setCamera] = useState<Camera | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  /** Whether the sheet glides to where it goes. It must not lag behind a finger. */
  const [glides, setGlides] = useState(false);
  /** The person it opened on. */
  const [openedOn, setOpenedOn] = useState(currentId);
  const [lastTies, setLastTies] = useState(allTies);
  const [lastCentre, setLastCentre] = useState(currentId);
  if (lastCentre !== currentId) {
    setLastCentre(currentId);
    setPicked(null);
  }
  // Somebody else in the middle is another sheet, seen from its opening again. The picture of every tie stays as it is.
  const sameSheet = lastTies === allTies && (allTies || openedOn === currentId);
  if (!sameSheet) {
    setLastTies(allTies);
    setOpenedOn(currentId);
    setCamera(null);
    setPicked(null);
    setGlides(true);
  }

  const names = useMemo(() => new Map(people.map((person) => [person.id, person])), [people]);
  const groups = useMemo(() => groupsAround(currentId, relations), [currentId, relations]);
  const measured = size !== null;
  const narrow = measured && isNarrow(size.width);
  const web = useMemo(() => {
    if (!allTies || !measured) return null;
    // Whoever has no tie yet is not in it: they would come and go with the person in the middle.
    const tied = new Set(relations.flatMap(({ a, b }) => [a, b]));
    return layoutTies(people.filter(({ id }) => tied.has(id)), relations, onLine, narrow);
  }, [allTies, people, relations, onLine, measured, narrow]);
  const blocks = useMemo(() => (!allTies && size ? layoutBook(currentId, people, relations, groups, size) : null), [allTies, currentId, people, relations, groups, size]);
  const book = size && (web ?? blocks);
  const [shownBook, setShownBook] = useState(book);
  // The same person in the middle, but other places: a new size, or a later read.
  if (book !== shownBook) {
    setShownBook(book);
    if (book && shownBook && moved && sameSheet) setCamera(carriedOver(moved, shownBook, book, size!, picked));
  }
  const all = book && cameraOnAll(book, size!);
  // On a phone the picture of every tie would open with people cut off at the side, and nothing to say so.
  const home = book && (web && narrow ? cameraOnAll(book, size!) : openingCamera(book, size!, openedOn));
  const camera = moved ?? home;
  const selectedId = picked !== null && book?.spots.has(picked) ? picked : null;

  useLayoutEffect(() => {
    const element = stage.current!;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width > 0 && height > 0) {
        setSize((last) => (last?.width === width && last.height === height ? last : { width, height }));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const flyTo = (to: Camera) => {
    setGlides(true);
    setCamera(to);
  };
  const furthest = all?.zoom ?? 1;
  const change = (next: (last: Camera) => Camera) => {
    setGlides(false);
    if (home) setCamera((last) => next(last ?? home));
  };
  useGesture({
    onDrag: ({ delta: [dx, dy], pinching, cancel, tap }) => {
      if (pinching) cancel();
      else if (!tap && book) change((last) => movedBy(last, dx, dy, book));
    },
    onWheel: ({ event, delta: [dx, dy], last: over }) => {
      event.preventDefault();
      // The end of a scroll comes with the last event once more.
      if (over) return;
      if (!event.ctrlKey) {
        if (book) change((last) => movedBy(last, -dx, -dy, book));
        return;
      }
      // A trackpad pinch in Chromium, or Ctrl with a mouse wheel, whose notches are far bigger.
      const box = stage.current!.getBoundingClientRect();
      const point = { x: event.clientX - box.left, y: event.clientY - box.top };
      const factor = Math.exp(-Math.max(-30, Math.min(30, event.deltaY)) / 100);
      if (size) change((last) => zoomedAt(last, factor, point, size, furthest));
    },
    onPinch: ({ event, origin: [x, y], movement: [scale], first, memo }) => {
      event.preventDefault();
      const box = stage.current!.getBoundingClientRect();
      const point = { x: x - box.left, y: y - box.top };
      const before = first || !memo ? { scale: 1, point } : memo as { scale: number; point: Spot };
      if (size && book) {
        change((last) => movedBy(
          zoomedAt(last, scale / before.scale, point, size, furthest),
          point.x - before.point.x, point.y - before.point.y, book,
        ));
      }
      return { scale, point };
    },
  }, {
    target: stage,
    eventOptions: { passive: false },
    drag: { filterTaps: true, pointer: { capture: false, keys: false } },
    pinch: { pinchOnWheel: false },
  });

  const zoomBy = (factor: number) => {
    if (camera && size) flyTo(zoomedAt(camera, factor, { x: size.width / 2, y: size.height / 2 }, size, furthest));
  };
  const focusPerson = (id: string) => pills.current.get(id)?.focus({ preventScroll: true });
  useLetGo(selectedId !== null, stage, () => {
    focusPerson(selectedId!);
    setPicked(null);
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !book || !camera || !size) return;
    if (event.key === "+" || event.key === "=") zoomBy(STEP);
    else if (event.key === "-") zoomBy(1 / STEP);
    else if (event.key.startsWith("Arrow")) {
      const from = (event.target as HTMLElement).dataset.person ?? reachable ?? currentId;
      const next = personToward(book.spots, from, event.key);
      if (next !== undefined) {
        focusPerson(next);
        const whole = bringIn(camera, book.spots.get(next)!, size);
        if (whole !== camera) flyTo(whole);
      }
    } else if (event.target !== event.currentTarget || !PAGE_KEYS.has(event.key)) return;
    // The reader behind turns pages with these keys.
    event.preventDefault();
    event.stopPropagation();
  };

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const pressed = event.target as Element;
    const pill = pressed.closest<HTMLElement>("[data-person]");
    const id = pill?.dataset.person;
    if (id === undefined) {
      if (pressed === event.currentTarget) setPicked(null);
      return;
    }
    // WebKit does not focus a button on click.
    pill?.focus({ preventScroll: true });
    if (id === selectedId) {
      onOpenPerson(id);
      return;
    }
    setPicked(id);
    if (!book || !camera || !size) return;
    // Half off the panel there is no room beside them for the button.
    const whole = bringIn(camera, book.spots.get(id)!, size);
    if (whole !== camera) flyTo(whole);
  };

  // Someone can leave with a later read while the keyboard is on them.
  const pillRef = useCallback((pill: HTMLButtonElement) => {
    const id = pill.dataset.person!;
    pills.current.set(id, pill);
    return () => {
      if (pill === document.activeElement) stage.current?.focus({ preventScroll: true });
      pills.current.delete(id);
    };
  }, []);

  // The button about the selection goes with it, perhaps while the keyboard is on it.
  const extraRef = useCallback((extra: HTMLSpanElement) => () => {
    if (extra.contains(document.activeElement)) stage.current?.focus({ preventScroll: true });
  }, []);

  // Under every name: what they are to the person selected, or else to the one in the middle.
  const seenFrom = selectedId ?? currentId;
  const reachable = book?.spots.has(seenFrom) ? seenFrom : book?.spots.keys().next().value;
  const own = (book?.relations ?? []).filter(({ a, b }) => a === seenFrom || b === seenFrom);
  const underName = new Map(own.map((relation) => [otherEnd(relation, seenFrom), words(relation, seenFrom)]));
  const nameHeight = web ? NAME_HEIGHT : PILL_HEIGHT;
  const selectedSpot = selectedId !== null && book && camera ? onScreen(book.spots.get(selectedId)!, camera, size!) : undefined;
  const buttonShown = selectedSpot
    && selectedSpot.x > 0 && selectedSpot.y > 0 && selectedSpot.x < size!.width && selectedSpot.y < size!.height;
  // Not drawn again for every step of a drag.
  const lines = useMemo(() => {
    if (!book || (!web && selectedId === null)) return null;
    const isOwn = ({ a, b }: GraphRelation) => a === selectedId || b === selectedId;
    const drawn = web ? [...book.relations].sort((p, q) => Number(isOwn(p)) - Number(isOwn(q))) : book.relations.filter(isOwn);
    return (
      <>
        <svg aria-hidden="true" className="absolute left-0 top-0 size-px overflow-visible stroke-accent-text">
          {drawn.map((relation) => {
            const [from, to] = [book.spots.get(relation.a)!, book.spots.get(relation.b)!];
            const ends = { x1: from.x, y1: from.y, x2: to.x, y2: to.y };
            const [faded, strong] = [selectedId !== null && !isOwn(relation), selectedId !== null && isOwn(relation)];
            return (
              <g key={relation.id} className={web ? `${TIE_CLASS[tieGroup(relation)]} ${faded ? "opacity-20" : ""}` : undefined}>
                <line {...ends} strokeWidth={(relation.kind === "inferred" ? 2.2 : 1.6) + (web && strong ? 1 : 0)} strokeDasharray={DASH[relation.kind]} strokeLinecap="round" />
                {faded ? null : <line {...ends} stroke="transparent" strokeWidth={16} className="pointer-events-auto cursor-pointer" onClick={() => onOpenRelation(relation.id)} />}
              </g>
            );
          })}
        </svg>
        {web ? drawn.map((relation) => {
          const own = selectedId !== null && isOwn(relation);
          const [from, to] = [book.spots.get(relation.a)!, book.spots.get(relation.b)!];
          // Without room it is shown once somebody at its end is selected.
          const spot = web.words.get(relation.id) ?? (own ? { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } : undefined);
          return spot && (selectedId === null || own) ? (
            <span key={relation.id} aria-hidden="true" className="absolute left-0 top-0 whitespace-nowrap rounded-sm bg-bg-surface px-1 text-caption text-text-secondary" style={{ transform: at(spot) }}>
              {own ? words(relation, selectedId) : onLine(relation)}
            </span>
          ) : null;
        }) : null}
      </>
    );
  }, [book, web, selectedId, words, onLine, onOpenRelation]);
  const title = ({ kind }: Block) => t(`peopleGraph.group.${kind}`);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1">
        <div
          ref={stage}
          role="group"
          data-graph-stage=""
          tabIndex={-1}
          aria-label={t("peopleGraph.bookLabel")}
          aria-describedby={hintId}
          className="absolute inset-0 cursor-grab touch-none select-none overflow-hidden outline-none active:cursor-grabbing"
          onKeyDown={onKeyDown}
          onScroll={({ currentTarget }) => {
            // The browser scrolls a half-hidden name into view when it gets the keyboard; here only the camera moves.
            currentTarget.scrollTop = 0;
            currentTarget.scrollLeft = 0;
          }}
          onClick={onClick}
        >
          {book && camera ? (
            <div
              className={`pointer-events-none absolute left-0 top-0 size-0 ${glides ? GLIDE : ""}`}
              style={{ transform: `translate(${size!.width / 2 - camera.x * camera.zoom}px, ${size!.height / 2 - camera.y * camera.zoom}px) scale(${camera.zoom})`, transformOrigin: "0 0" }}
            >
              {book.blocks.map((block) => {
                const { kind, left, top, width, height } = block;
                return (
                  // A layer of its own: on iPhone a heading stayed on screen when its block went.
                  <div key={kind} aria-hidden="true" className="absolute will-change-transform" style={{ left, top, width, height }}>
                    <div className={`absolute inset-0 rounded-card opacity-30 ${kind === "other" ? "bg-bg-input" : GROUP_CLASS[kind].ground}`} />
                    <p className="absolute inset-x-0 bottom-full truncate pb-1 text-center text-caption font-semibold text-text-secondary">{title(block)}</p>
                  </div>
                );
              })}
              {lines}
              {[...book.spots].map(([id, spot]) => {
                const person = names.get(id)!;
                const selected = id === selectedId;
                const group = groups.get(id);
                const word = underName.get(id);
                const faded = selectedId !== null && !selected && !underName.has(id);
                const label = [person.name, id !== currentId && t(`peopleGraph.group.${group ?? "other"}`), word].filter(Boolean).join(" · ");
                return (
                  <button
                    key={id}
                    ref={pillRef}
                    type="button"
                    data-person={id}
                    tabIndex={id === reachable ? 0 : -1}
                    aria-pressed={selected}
                    aria-current={id === currentId || undefined}
                    aria-label={label}
                    title={label}
                    className={`pointer-events-auto isolate absolute left-0 top-0 flex flex-col items-center justify-center px-1 ${GLIDE} ${nameClass({ group, centre: id === currentId, selected, faded })}`}
                    style={{ width: web?.widths.get(id) ?? pillWidth(size!.width), height: nameHeight, transform: at(spot) }}
                  >
                    {/* Dimmed, but not see-through: lines pass behind. */}
                    {faded ? <span className="absolute inset-0 -z-10 rounded-menu bg-bg-surface opacity-60" /> : null}
                    <PillName>{person.name}</PillName>
                    {word && !web ? <span className={`max-w-full truncate text-caption ${selectedId === null ? "text-text-secondary" : "font-medium text-text-primary"}`}>{word}</span> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          {buttonShown && selectedId !== null ? (
            <DetailsButton
              key={selectedId}
              person={names.get(selectedId)!}
              style={besides(selectedSpot, camera!.zoom, size!, nameHeight)}
              onOpenPerson={onOpenPerson}
            />
          ) : null}
        </div>
      </div>
      <p id={hintId} className="sr-only">{t("peopleGraph.bookKeys")}</p>
      {/* One line that scrolls: a second one would change the size of the sheet under a selection. */}
      <div className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pt-3 [&>*]:shrink-0">
        <Segmented
          label={t("peopleGraph.bookView")}
          options={[
            { value: "blocks", label: t("peopleGraph.bookBlocks") },
            { value: "ties", label: t("peopleGraph.bookTies") },
          ]}
          value={allTies ? "ties" : "blocks"}
          onChange={(next) => onAllTies(next === "ties")}
        />
        <Button size="sm" variant="secondary" aria-label={t("peopleGraph.closer")} onClick={() => zoomBy(STEP)}>+</Button>
        <Button size="sm" variant="secondary" aria-label={t("peopleGraph.further")} onClick={() => zoomBy(1 / STEP)}>−</Button>
        <Button size="sm" variant="secondary" onClick={() => all && flyTo(all)}>{t("peopleGraph.all")}</Button>
        {selectedId !== null && selectedId !== currentId ? (
          <span ref={extraRef}>
            <Button size="sm" variant="secondary" onClick={() => onPath(selectedId)}>{t("peopleGraph.pathTo")}</Button>
          </span>
        ) : home && book.spots.has(currentId) && (moved || openedOn !== currentId) ? (
          <span ref={extraRef}>
            <Button size="sm" variant="secondary" onClick={() => flyTo(openingCamera(book, size!, currentId))}>{t("peopleGraph.backToCurrent", { name: names.get(currentId)?.name ?? "" })}</Button>
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-caption text-text-muted">
        <GroupKey shown={new Set(groups.values())} />
        {web ? <TieKey shown={new Set(web.relations.map(tieGroup))} /> : null}
        <LineKinds />
        {web ? <span>{t("peopleGraph.tiesCount", { people: web.spots.size, count: web.relations.length })}</span> : null}
      </div>
    </div>
  );
}
