/** "Stated" by the book, "said" by a character, or "inferred" from the plot. */
export type RelationKind = "stated" | "said" | "inferred";

export interface GraphPerson {
  id: string;
  name: string;
}

export interface GraphRelation {
  id: string;
  a: string;
  b: string;
  /** What `b` is to `a`: shown under `b` while `a` is in the middle. */
  wordFromA: string;
  wordFromB: string;
  kind: RelationKind;
  /** The saved type; `a` is the `type` of `b`. */
  type?: string;
  /** The story ended it: the words say so. */
  past?: boolean;
  /** Who said it, for `kind: "said"`. */
  speaker?: string;
  sectionTitle: string;
  quote?: string;
}

export function otherEnd(relation: GraphRelation, id: string): string {
  return relation.a === id ? relation.b : relation.a;
}

export function wordSeenFrom(relation: GraphRelation, id: string): string {
  return relation.a === id ? relation.wordFromA : relation.wordFromB;
}

export interface Spot {
  x: number;
  y: number;
}

export interface GraphSize {
  width: number;
  height: number;
}

/** Below this width the ring becomes a three-column grid. */
const NARROW_BELOW = 640;
export const PILL_HEIGHT = 48;
const EDGE = 8;
const BUTTON_GAP = 4;
/** A line shorter than this shows too few dashes or dots to tell them from a whole line. */
const SHORT_LINE = 24;

export function isNarrow(width: number): boolean {
  return width < NARROW_BELOW;
}

export function pillWidth(width: number): number {
  return isNarrow(width) ? Math.max(0, Math.min(114, (width - 4 * EDGE) / 3)) : 150;
}

// Column and row of the grid places a narrow panel uses for n people, clockwise from the top.
const GRID_PLACES = [[1, 0], [2, 0], [2, 1], [2, 2], [1, 2], [0, 2], [0, 1], [0, 0]];
const GRID_PICKS = [[], [0], [2, 6], [0, 3, 5], [1, 3, 5, 7], [0, 1, 3, 5, 7], [1, 2, 3, 5, 6, 7], [0, 1, 2, 3, 5, 6, 7], [0, 1, 2, 3, 4, 5, 6, 7]];
/** The same without the two places beside the middle, as far as the others are enough. */
const SPREAD_PICKS = [[], [0], [0, 4], [0, 3, 5], [1, 3, 5, 7], [0, 1, 3, 5, 7], [0, 1, 3, 4, 5, 7], GRID_PICKS[7], GRID_PICKS[8]];

function places(count: number, { width, height }: GraphSize): Spot[] {
  const centre = { x: width / 2, y: height / 2 };
  const reachX = centre.x - pillWidth(width) / 2 - EDGE;
  const reachY = centre.y - PILL_HEIGHT / 2 - EDGE;
  if (isNarrow(width)) {
    // On a small phone nothing but a stub of a line fits beside the middle, so names go over and under it.
    const spread = reachX - pillWidth(width) < SHORT_LINE && reachY >= PILL_HEIGHT + SHORT_LINE;
    // With 7 or 8 people two stay beside it: one a little up, one a little down, and clear of the lines to the corners.
    const corner = (reachY * (reachX - pillWidth(width) / 2)) / reachX;
    const lift = spread ? Math.max(0, corner - PILL_HEIGHT / 2 - EDGE) : 0;
    // Six fit the same way, which leaves room for a line between any two of them.
    const beside = (1 - PILL_HEIGHT / Math.max(PILL_HEIGHT, lift)) * Math.hypot(reachX, lift);
    const picks = spread && !(count === 6 && beside >= SHORT_LINE) ? SPREAD_PICKS : GRID_PICKS;
    return picks[count].map((pick) => {
      const [column, row] = GRID_PLACES[pick];
      return {
        x: centre.x + (column - 1) * reachX,
        y: centre.y + (row - 1) * reachY + (row === 1 ? (column - 1) * lift : 0),
      };
    });
  }
  return Array.from({ length: count }, (_, index) => {
    const angle = -Math.PI / 2 + ((index + (count % 2 ? 0 : 0.5)) * 2 * Math.PI) / count;
    return { x: centre.x + reachX * Math.cos(angle), y: centre.y + reachY * Math.sin(angle) };
  });
}

/** The most people (12, or 8 in a narrow panel) this size can hold with no pill on another. */
export function capacity(size: GraphSize): number {
  const width = pillWidth(size.width);
  for (let count = isNarrow(size.width) ? 8 : 12; count > 0; count -= 1) {
    const spots = [{ x: size.width / 2, y: size.height / 2 }, ...places(count, size)];
    const clear = spots.every((p, i) => spots.slice(i + 1).every((q) =>
      Math.abs(p.x - q.x) >= width || Math.abs(p.y - q.y) >= PILL_HEIGHT));
    if (clear) return count;
  }
  return 0;
}

function cross(p: Spot, q: Spot, r: Spot, s: Spot): boolean {
  const side = (a: Spot, b: Spot, c: Spot) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  return side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0;
}

function runsBehind(p: Spot, q: Spot, pill: Spot, width: number): boolean {
  const x = width / 2;
  const y = PILL_HEIGHT / 2;
  return cross(p, q, { x: pill.x - x, y: pill.y - y }, { x: pill.x + x, y: pill.y + y })
    || cross(p, q, { x: pill.x - x, y: pill.y + y }, { x: pill.x + x, y: pill.y - y });
}

export interface EgoLayout {
  size: GraphSize;
  centreId: string;
  /** Everyone drawn, the centre included. */
  spots: ReadonlyMap<string, Spot>;
  /** Neighbours drawn, in the caller's order, each with the relation that ties them to the centre. */
  near: { person: GraphPerson; relation: GraphRelation }[];
  /** Relations among the neighbours. `behind`: the line passes behind somebody else's name. */
  between: { relation: GraphRelation; behind: boolean }[];
  /** Known neighbours there was no room for. */
  hidden: number;
}

type Near = EgoLayout["near"];

/** The same people around the same person, on the same kind of panel: every seat is still there. */
function samePlaces(near: Near, centreId: string, size: GraphSize, before?: EgoLayout | null): before is EgoLayout {
  return !!before && before.centreId === centreId && before.near.length === near.length
    && isNarrow(before.size.width) === isNarrow(size.width) && near.every(({ person }) => before.spots.has(person.id));
}

/** Which seat each neighbour starts from: their own, or the free one nearest to where they were. */
function seated(
  near: Near, seats: Spot[], wanted: (Spot | undefined)[], centreId: string, size: GraphSize, before?: EgoLayout | null,
): number[] {
  if (samePlaces(near, centreId, size, before)) {
    const old = places(near.length, before.size);
    return near.map(({ person }) => {
      const spot = before.spots.get(person.id)!;
      return old.findIndex(({ x, y }) => x === spot.x && y === spot.y);
    });
  }
  const free = new Set(seats.keys());
  const take = (want: Spot | undefined) => {
    const far = (index: number) => (want ? Math.hypot(seats[index].x - want.x, seats[index].y - want.y) : 0);
    const index = [...free].reduce((best, next) => (far(next) < far(best) ? next : best));
    free.delete(index);
    return index;
  };
  const kept = wanted.map((want) => (want ? take(want) : undefined));
  return kept.map((index) => index ?? take(undefined));
}

/**
 * Places the people around one person. The places are fixed, so names never
 * overlap; what is chosen is who sits where: people already on screen stay as
 * close as they can to where they were, the person just left goes to the side
 * they came from, and lines cross as little as possible.
 *
 * The first relation of a pair wins, and one whose person is not in `people`
 * is left out: it may name someone the reader has not met.
 */
export function layoutAround(
  centreId: string,
  people: readonly GraphPerson[],
  relations: readonly GraphRelation[],
  size: GraphSize,
  before?: EgoLayout | null,
): EgoLayout {
  const known = new Map(people.map((person) => [person.id, person]));
  const neighbours = new Map<string, EgoLayout["near"][number]>();
  if (known.has(centreId)) {
    for (const relation of relations) {
      if (relation.a !== centreId && relation.b !== centreId) continue;
      const person = known.get(otherEnd(relation, centreId));
      if (person && person.id !== centreId && !neighbours.has(person.id)) {
        neighbours.set(person.id, { person, relation });
      }
    }
  }
  const near = [...neighbours.values()].slice(0, capacity(size));
  const seat = new Map(near.map(({ person }, index) => [person.id, index]));
  const pairs = new Map<string, GraphRelation>();
  for (const relation of relations) {
    const key = [relation.a, relation.b].sort().join("\u0000");
    if (relation.a !== relation.b && seat.has(relation.a) && seat.has(relation.b) && !pairs.has(key)) {
      pairs.set(key, relation);
    }
  }
  const links = [...pairs.values()].map((relation) => [seat.get(relation.a)!, seat.get(relation.b)!]);

  const centre = { x: size.width / 2, y: size.height / 2 };
  const was = (id: string): Spot | undefined => {
    const spot = before?.spots.get(id);
    if (!spot || !before) return undefined;
    return { x: (spot.x * size.width) / before.size.width, y: (spot.y * size.height) / before.size.height };
  };
  const centreWas = was(centreId);
  const wanted = near.map(({ person }) => {
    const spot = was(person.id);
    if (!spot) return undefined;
    if (!centreWas || person.id !== before?.centreId) return { ...spot, weight: 1 };
    return { x: centre.x + spot.x - centreWas.x, y: centre.y + spot.y - centreWas.y, weight: 3 };
  });

  const seats = places(near.length, size);
  const order = seated(near, seats, wanted, centreId, size, before);
  const at = (index: number) => seats[order[index]];
  const reach = size.width + size.height;
  const cost = () => {
    let total = 0;
    wanted.forEach((want, index) => {
      if (want) total += (want.weight * 8 * Math.hypot(at(index).x - want.x, at(index).y - want.y)) / reach;
    });
    links.forEach(([a, b], index) => {
      total += (1.5 * Math.hypot(at(a).x - at(b).x, at(a).y - at(b).y)) / reach;
      for (const [c, d] of links.slice(index + 1)) if (cross(at(a), at(b), at(c), at(d))) total += 0.6;
    });
    return total;
  };
  const swap = (i: number, j: number) => {
    [order[i], order[j]] = [order[j], order[i]];
  };
  let best = cost();
  // Same people around the same person: nobody has a reason to move.
  for (let round = 0, better = !samePlaces(near, centreId, size, before); better && round < 40; round += 1) {
    better = false;
    for (let i = 0; i < order.length; i += 1) {
      for (let j = i + 1; j < order.length; j += 1) {
        swap(i, j);
        const next = cost();
        if (next < best - 1e-9) {
          best = next;
          better = true;
        } else swap(i, j);
      }
    }
  }

  const spots = new Map<string, Spot>(near.map(({ person }, index) => [person.id, at(index)]));
  if (known.has(centreId)) spots.set(centreId, centre);
  const between = [...pairs.values()].map((relation) => ({
    relation,
    behind: [...spots].some(([id, spot]) => id !== relation.a && id !== relation.b
      && runsBehind(spots.get(relation.a)!, spots.get(relation.b)!, spot, pillWidth(size.width))),
  }));
  return { size, centreId, spots, near, between, hidden: neighbours.size - near.length };
}

const ARROWS: Record<string, Spot> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/** Who an arrow key goes to from one person. Undefined: not an arrow, or nobody that way. */
export function personToward(spots: ReadonlyMap<string, Spot>, fromId: string, key: string): string | undefined {
  const arrow = ARROWS[key];
  const from = spots.get(fromId);
  if (!arrow || !from) return undefined;
  let nearest: string | undefined;
  let least = Infinity;
  for (const [id, spot] of spots) {
    const x = spot.x - from.x;
    const y = spot.y - from.y;
    const along = x * arrow.x + y * arrow.y;
    const score = along + 2.2 * Math.abs(x * arrow.y + y * arrow.x);
    if (id !== fromId && along > 4 && score < least) {
      least = score;
      nearest = id;
    }
  }
  return nearest;
}

interface Box extends Spot {
  /** Half the width and half the height around the middle. */
  halfWidth: number;
  halfHeight: number;
}

/** The small 「查看详情」 beside a selected person. */
export const DETAILS = { width: 76, height: 28 };
const LINE_WORD_HEIGHT = 20;

const overlaps = (a: Box, b: Box) =>
  Math.abs(a.x - b.x) < a.halfWidth + b.halfWidth && Math.abs(a.y - b.y) < a.halfHeight + b.halfHeight;

const along = (a: Spot, b: Spot, share: number): Spot => ({ x: a.x + (b.x - a.x) * share, y: a.y + (b.y - a.y) * share });

export interface SelectionLayout {
  /** 「查看详情」, in the panel. */
  details: { left: number; top: number; width: number; height: number };
  /** The middle of each word on its line, in the other person's half; null when the line has no clear stretch for it. */
  words: (Spot | null)[];
}

/**
 * Where 「查看详情」 beside a selected person goes, and the words on that person's
 * lines. The button takes the side where it covers the least, counting the
 * people it is about several times; the words then keep clear of it, of the
 * names, and of each other. No word is drawn wider than a person's name.
 */
export function layoutSelection(
  { size, spots }: Pick<EgoLayout, "size" | "spots">,
  selectedId: string,
  lines: readonly { relation: GraphRelation; word: string }[],
): SelectionLayout {
  const chosen = spots.get(selectedId)!;
  const width = pillWidth(size.width);
  const pills = [...spots].map(([id, spot]) => ({ id, ...spot, halfWidth: width / 2, halfHeight: PILL_HEIGHT / 2 }));
  const ends = new Set(lines.map(({ relation }) => otherEnd(relation, selectedId)));
  const halfWidth = DETAILS.width / 2;
  const halfHeight = DETAILS.height / 2;
  const clamp = (value: number, half: number, full: number) => Math.max(half + EDGE, Math.min(full - half - EDGE, value));
  const side = (x: number, y: number) => ({
    x: clamp(x, halfWidth, size.width), y: clamp(y, halfHeight, size.height), halfWidth, halfHeight,
  });
  const beside = width / 2 + BUTTON_GAP + halfWidth;
  const under = PILL_HEIGHT / 2 + BUTTON_GAP + halfHeight;
  const sides = [
    ...[0, -40, 40].flatMap((shift) => [side(chosen.x + shift, chosen.y + under), side(chosen.x + shift, chosen.y - under)]),
    side(chosen.x + beside, chosen.y), side(chosen.x - beside, chosen.y),
  ];
  const covered = (box: Box) => {
    let total = 0;
    for (const pill of pills) if (overlaps(box, pill)) total += pill.id === selectedId ? 50 : ends.has(pill.id) ? 6 : 2;
    for (const id of ends) {
      for (let step = 1; step < 10; step += 1) {
        const spot = along(chosen, spots.get(id)!, step / 10);
        if (overlaps(box, { ...spot, halfWidth: 0, halfHeight: 0 })) total += 0.3;
      }
    }
    return total;
  };
  const button = sides.reduce((best, next) => (covered(next) < covered(best) ? next : best));

  const taken: Box[] = [...pills, button];
  const words = lines.map(({ relation, word }) => {
    const half = Math.min(width, word.length * 12 + 12) / 2;
    // The word says what the other person is, so it keeps to their half of the line that can be seen:
    // from the edge of the selected name to theirs, or to the edge of the panel.
    const other = spots.get(otherEnd(relation, selectedId))!;
    const start = Math.min(width / 2 / Math.abs(other.x - chosen.x), PILL_HEIGHT / 2 / Math.abs(other.y - chosen.y));
    const reach = (from: number, to: number, full: number) => (to < 0 ? from / (from - to) : to > full ? (full - from) / (to - from) : 1);
    const visible = Math.min(reach(chosen.x, other.x, size.width), reach(chosen.y, other.y, size.height));
    const end = Math.min(visible, 1 - start);
    for (const share of visible < 1 ? [0.95, 0.9, 0.85, 0.8, 0.7, 0.6, 0.5] : [0.5, 0.6, 0.7, 0.8, 0.9]) {
      if (end <= start) return null;
      const box = { ...along(chosen, other, start + (end - start) * share), halfWidth: half, halfHeight: LINE_WORD_HEIGHT / 2 };
      const inside = box.x > half && box.x < size.width - half && box.y > EDGE && box.y < size.height - EDGE;
      if (!inside || taken.some((other) => overlaps(box, other))) continue;
      taken.push(box);
      return { x: box.x, y: box.y };
    }
    return null;
  });
  return {
    details: { left: button.x - halfWidth, top: button.y - halfHeight, ...DETAILS },
    words,
  };
}
