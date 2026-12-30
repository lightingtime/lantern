import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { animateCompositor, cancelCompositorAnimation, COMPOSITOR_CURVES, motionDuration, motionEasing, prefersReducedMotion } from "../motion";
import { Presence, usePresenceState } from "../presence";
import {
  layoutAround,
  layoutSelection,
  otherEnd,
  personToward,
  pillWidth,
  PILL_HEIGHT,
  type EgoLayout,
  type GraphPerson,
  type GraphRelation,
  type GraphSize,
  type Spot,
} from "./ego-layout";
import { DetailsButton, GroupKey, LineKinds, PillName } from "./graph-parts";
import { DASH, nameClass, PAGE_KEYS } from "./graph-constants";
import { groupsAround, type PersonGroup } from "./groups";
import { useRelationWords } from "./relation-words";
import { useLetGo } from "./use-let-go";

interface PeopleGraphProps {
  centreId: string;
  /** Where Backspace goes. */
  previousCentreId?: string;
  /** Everything here is already cut at the reading position; nothing else is ever hinted at. */
  people: readonly GraphPerson[];
  relations: readonly GraphRelation[];
  /** 「查看详情」: open this person's card. */
  onOpenPerson: (id: string) => void;
  /** Backspace, back to the last person: the graph follows once the caller passes the new `centreId`. */
  onCentre: (id: string) => void;
  onOpenRelation: (id: string) => void;
}

const transformAt = (spot: Spot, width: number) =>
  `translate(${spot.x - width / 2}px, ${spot.y - PILL_HEIGHT / 2}px)`;

function Pill({ person, group, word, wordFromSelected, label, spot, width, centre, selected, faded, tabStop, onPick, pills }: {
  person: GraphPerson;
  group?: PersonGroup;
  word?: string;
  /** The word is about the selected person, not the one in the middle. */
  wordFromSelected: boolean;
  label: string;
  spot: Spot;
  width: number;
  centre: boolean;
  selected: boolean;
  faded: boolean;
  tabStop: boolean;
  onPick: () => void;
  pills: RefObject<Map<string, HTMLButtonElement>>;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const closing = usePresenceState() === "closing";
  useLayoutEffect(() => {
    const element = ref.current!;
    const all = pills.current;
    if (closing) {
      animateCompositor(element, [{ opacity: 1 }, { opacity: 0 }], {
        durationMs: prefersReducedMotion() ? 0 : motionDuration("exit"),
        easing: COMPOSITOR_CURVES.linear,
        fill: "forwards",
      });
      return;
    }
    // Back before the exit was over: it would otherwise stay invisible.
    cancelCompositorAnimation(element);
    all.set(person.id, element);
    return () => {
      all.delete(person.id);
    };
  }, [closing, person.id, pills]);
  return (
    <button
      ref={ref}
      type="button"
      data-person={person.id}
      tabIndex={tabStop ? 0 : -1}
      aria-label={label}
      aria-current={centre || undefined}
      aria-pressed={selected}
      title={person.name}
      className={`absolute left-0 top-0 flex flex-col items-center justify-center px-1 ${nameClass({ group, centre, selected, faded })}`}
      style={{ width, height: PILL_HEIGHT, transform: transformAt(spot, width) }}
      onClick={onPick}
    >
      <PillName>{person.name}</PillName>
      {word ? <span className={`max-w-full truncate text-caption ${wordFromSelected ? "font-medium text-text-primary" : "text-text-secondary"}`}>{word}</span> : null}
    </button>
  );
}

/**
 * The people around one person. A tap only selects: that person's lines stand
 * out with their words, and a small button beside them opens their card.
 */
export function PeopleGraph({ centreId, previousCentreId, people, relations, onOpenPerson, onCentre, onOpenRelation }: PeopleGraphProps) {
  const { t } = useTranslation();
  const { words, source } = useRelationWords();
  const hintId = useId();
  const stage = useRef<HTMLDivElement>(null);
  const pills = useRef(new Map<string, HTMLButtonElement>());
  const lines = useRef(new Map<SVGLineElement, GraphRelation>());
  const live = useRef<{ size: GraphSize; spots: ReadonlyMap<string, Spot> } | null>(null);
  const centredOn = useRef<string | null>(null);
  const [size, setSize] = useState<GraphSize | null>(null);
  const [drawn, setDrawn] = useState<{ inputs: unknown[]; layout: EgoLayout } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [kept, setKept] = useState<ReadonlyMap<string, GraphPerson>>(new Map());

  // The next layout starts from the last one, so it is derived state, settled in this render.
  const inputs = [centreId, people, relations, size];
  if (size && (!drawn || inputs.some((input, index) => input !== drawn.inputs[index]))) {
    const next = layoutAround(centreId, people, relations, size, drawn?.layout);
    setDrawn({ inputs, layout: next });
    if (drawn?.layout.centreId !== centreId || (selectedId && !next.spots.has(selectedId))) setSelectedId(null);
    setKept(new Map([...kept, ...people.filter((person) => next.spots.has(person.id)).map((person) => [person.id, person] as const)]));
  }
  const layout = drawn?.layout;
  const groups = useMemo(() => groupsAround(centreId, relations), [centreId, relations]);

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

  useLayoutEffect(() => {
    if (!layout) return;
    const start = live.current;
    const { spots } = layout;
    live.current = layout;
    // The keyboard goes with the person in the middle, and never stays on someone who left.
    const focused = document.activeElement;
    const focusedId = focused instanceof HTMLElement ? focused.dataset.person : undefined;
    if (focused && stage.current!.contains(focused)
      && (centredOn.current !== layout.centreId || (focusedId !== undefined && !spots.has(focusedId)))) {
      pills.current.get(layout.centreId)?.focus({ preventScroll: true });
    }
    centredOn.current = layout.centreId;
    const drawLines = (now: ReadonlyMap<string, Spot>) => {
      for (const [line, relation] of lines.current) {
        const a = now.get(relation.a)!;
        const b = now.get(relation.b)!;
        line.setAttribute("x1", String(a.x));
        line.setAttribute("y1", String(a.y));
        line.setAttribute("x2", String(b.x));
        line.setAttribute("y2", String(b.y));
      }
    };
    if (!start || start.size !== layout.size || prefersReducedMotion()) {
      // A move cut short by a resize must not leave anything halfway.
      for (const id of spots.keys()) cancelCompositorAnimation(pills.current.get(id) ?? null);
      drawLines(spots);
      return;
    }

    const width = pillWidth(layout.size.width);
    const origin = start.spots.get(layout.centreId) ?? spots.get(layout.centreId);
    let clock: Animation | null = null;
    for (const [id, spot] of spots) {
      const element = pills.current.get(id);
      const from = start.spots.get(id) ?? origin;
      if (!element || !from) continue;
      clock = animateCompositor(element, [
        { transform: transformAt(from, width), opacity: start.spots.has(id) ? 1 : 0 },
        { transform: transformAt(spot, width), opacity: 1 },
      ], { durationMs: motionDuration("base"), easing: motionEasing("out-soft") }) ?? clock;
    }
    if (!clock || !origin) {
      drawLines(spots);
      return;
    }
    // The lines follow the pills: same progress, read from the pills' own animation.
    let frame = 0;
    const follow = () => {
      const progress = clock.effect?.getComputedTiming().progress ?? 1;
      const now = new Map([...spots].map(([id, to]) => {
        const from = start.spots.get(id) ?? origin;
        return [id, { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress }];
      }));
      live.current = { size: layout.size, spots: now };
      drawLines(now);
      if (progress < 1) frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [layout]);

  useLetGo(selectedId !== null, stage, () => {
    pills.current.get(selectedId!)?.focus({ preventScroll: true });
    setSelectedId(null);
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // From blank space or the button, the keys start at the person in question.
    const id = (event.target as HTMLElement).dataset.person ?? selectedId ?? centreId;
    if (!layout || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Backspace") {
      if (previousCentreId !== undefined) onCentre(previousCentreId);
    } else if (event.key.startsWith("Arrow")) {
      const next = personToward(layout.spots, id, event.key);
      if (next !== undefined) pills.current.get(next)?.focus({ preventScroll: true });
    } else if (event.target !== event.currentTarget || !PAGE_KEYS.has(event.key)) return;
    // The reader behind turns pages with these keys.
    event.preventDefault();
    event.stopPropagation();
  };

  const nearById = new Map(layout?.near.map((item) => [item.person.id, item.relation]));
  const centreName = kept.get(centreId)?.name ?? "";
  const touches = (relation: GraphRelation) => relation.a === selectedId || relation.b === selectedId;
  // A line behind somebody's name is confusing until one of its ends is selected.
  const between = layout?.between.filter((item) => !item.behind || touches(item.relation)) ?? [];
  const related = new Set([...(layout?.near ?? []), ...between].map((item) => item.relation).filter(touches).flatMap(({ a, b }) => [a, b]));
  const selected = selectedId !== null ? kept.get(selectedId) : undefined;
  const ownLines = selectedId === null ? [] : between.filter((item) => touches(item.relation))
    .map(({ relation }) => ({ relation, word: words(relation, selectedId) }));
  const placed = layout && selected ? layoutSelection(layout, selected.id, ownLines) : null;
  // A word with no room on its line goes under the other person's name instead.
  const underName = new Map(ownLines.filter((_, index) => !placed?.words[index])
    .map(({ relation, word }) => [otherEnd(relation, selectedId!), word]));
  const pick = (id: string) => {
    // WebKit does not focus a button on click.
    pills.current.get(id)?.focus({ preventScroll: true });
    if (id === selectedId) onOpenPerson(id);
    else setSelectedId(id);
  };
  const line = (relation: GraphRelation, spoke: boolean) => {
    const a = layout!.spots.get(relation.a)!;
    const b = layout!.spots.get(relation.b)!;
    const ends = { x1: a.x, y1: a.y, x2: b.x, y2: b.y };
    const colour = touches(relation) ? "stroke-accent-text" : spoke && selectedId === null ? "stroke-text-muted" : "stroke-border";
    const ref = (node: SVGLineElement) => {
      lines.current.set(node, relation);
      return () => {
        lines.current.delete(node);
      };
    };
    // Not in a <g>: once the svg has changed size, WebKit leaves old pieces of the lines moved inside one.
    return (
      <Fragment key={relation.id}>
        <line ref={ref} {...ends} className={colour} strokeWidth={relation.kind === "inferred" ? 2.2 : spoke || touches(relation) ? 1.6 : 1} strokeDasharray={DASH[relation.kind]} strokeLinecap="round" />
        <line ref={ref} {...ends} stroke="transparent" strokeWidth={16} className="pointer-events-auto cursor-pointer" onClick={() => onOpenRelation(relation.id)} />
      </Fragment>
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={stage}
        role="group"
        data-graph-stage=""
        tabIndex={-1}
        aria-label={t("peopleGraph.label", { name: centreName })}
        aria-describedby={hintId}
        className="relative min-h-0 flex-1 overflow-hidden outline-none"
        onKeyDown={onKeyDown}
        onClick={(event) => {
          if (event.target === event.currentTarget) setSelectedId(null);
        }}
      >
        {layout ? (
          <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full">
            {between.map(({ relation }) => line(relation, false))}
            {layout.near.map(({ relation }) => line(relation, true))}
          </svg>
        ) : null}
        {layout ? [...kept.values()].map((person) => {
          const spot = layout.spots.get(person.id);
          const relation = nearById.get(person.id);
          const word = relation && words(relation, centreId);
          return (
            <Presence
              key={person.id}
              open={spot !== undefined}
              onExited={() => setKept((last) => new Map([...last].filter(([id]) => id !== person.id)))}
            >
              {spot ? (
                <Pill
                  person={person}
                  group={groups.get(person.id)}
                  word={underName.get(person.id) ?? word}
                  wordFromSelected={underName.has(person.id)}
                  label={[person.name, word, relation && source(relation)].filter(Boolean).join(" · ")}
                  spot={spot}
                  width={pillWidth(layout.size.width)}
                  centre={person.id === centreId}
                  selected={person.id === selectedId}
                  faded={selectedId !== null && person.id !== selectedId && !related.has(person.id)}
                  tabStop={person.id === (selectedId ?? centreId)}
                  onPick={() => pick(person.id)}
                  pills={pills}
                />
              ) : null}
            </Presence>
          );
        }) : null}
        {ownLines.map(({ relation, word }, index) => placed?.words[index] ? (
          <span
            key={relation.id}
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 truncate rounded-full bg-bg-surface px-1.5 text-caption text-accent-text"
            style={{ maxWidth: pillWidth(layout!.size.width), transform: `translate(${placed.words[index].x}px, ${placed.words[index].y}px) translate(-50%, -50%)` }}
          >
            {word}
          </span>
        ) : null)}
        {placed && selected ? (
          <DetailsButton
            key={selected.id}
            person={selected}
            style={placed.details}
            onOpenPerson={onOpenPerson}
          />
        ) : null}
      </div>
      <p id={hintId} className="sr-only">{t("peopleGraph.keys")}</p>
      <p aria-live="polite" className="sr-only">
        {layout ? t("peopleGraph.centred", { name: centreName, count: layout.near.length }) : null}
      </p>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-caption text-text-muted">
        <GroupKey shown={new Set(layout?.near.map(({ person }) => groups.get(person.id)))} />
        <LineKinds />
        {layout && layout.hidden > 0 ? <span>{t("peopleGraph.more", { count: layout.hidden })}</span> : null}
        {layout ? (
          <span>
            {t(layout.near.length === 0 ? "peopleGraph.alone"
              : between.length < layout.between.length ? "peopleGraph.tapForLines" : "peopleGraph.noLine")}
          </span>
        ) : null}
      </div>
    </div>
  );
}
