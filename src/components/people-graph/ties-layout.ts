import { forceLink, forceManyBody, forceSimulation, forceX, forceY, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { onePerPair, type BookLayout } from "./book-layout.ts";
import type { GraphPerson, GraphRelation, Spot } from "./ego-layout.ts";

/** A name here stands alone, without a word under it. */
export const NAME_HEIGHT = 30;
const NAME_GAP = 8;
const WIDEST = 170;
const WORD_HEIGHT = 18;
const EDGE = 14;
const TICKS = 200;
/** Fixed, and not the panel's own size: a line of text opening under the picture, or a dragged window edge, must move nobody. */
const WIDE_SHEET = { width: 1100, height: 620 };
const NARROW_SHEET = { width: 760, height: 820 };
/** Where a word may stand on its line, the middle first. */
const ALONG = [0.5, 0.42, 0.58, 0.34, 0.66, 0.26, 0.74, 0.18, 0.82];

export interface TiesLayout extends BookLayout {
  /** How wide each name is. */
  widths: ReadonlyMap<string, number>;
  /** Where the word on a line stands, by the relation's id. A word without room is left out. */
  words: ReadonlyMap<string, Spot>;
}

interface Name extends SimulationNodeDatum {
  id: string;
  x: number;
  y: number;
  width: number;
  ties: number;
}

interface Line extends SimulationLinkDatum<Name> {
  source: Name;
  target: Name;
  relation: GraphRelation;
  wordWidth: number;
}

/** About as wide as it is set: a Chinese sign is twice a Latin one. */
function textWidth(text: string, size: number): number {
  let width = 0;
  for (const sign of text) width += sign > "\u2e7f" ? size : size * 0.56;
  return width;
}

/** Whether a line runs behind the name of somebody who is not at its ends. */
function runsBehind({ source, target }: Line, name: Name): boolean {
  if (name === source || name === target) return false;
  const halfWidth = name.width / 2 + 3;
  const halfHeight = NAME_HEIGHT / 2 + 3;
  const [x, y] = [source.x - name.x, source.y - name.y];
  const [dx, dy] = [target.x - source.x, target.y - source.y];
  // Asked for every name and line, over and over: most are far apart.
  if (Math.min(x, x + dx) > halfWidth || Math.max(x, x + dx) < -halfWidth) return false;
  if (Math.min(y, y + dy) > halfHeight || Math.max(y, y + dy) < -halfHeight) return false;
  // Else it misses only when all four corners are on one side of it.
  return Math.abs(x * dy - y * dx) < halfWidth * Math.abs(dy) + halfHeight * Math.abs(dx);
}

function cross(one: Line, other: Line): boolean {
  const ends = [one.source, one.target];
  if (ends.includes(other.source) || ends.includes(other.target)) return false;
  const side = (a: Name, b: Name, c: Name) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  return side(one.source, one.target, other.source) * side(one.source, one.target, other.target) < 0
    && side(other.source, other.target, one.source) * side(other.source, other.target, one.target) < 0;
}

/** Pushes names off each other, the shorter way. How many still touched. */
function pushApart(names: readonly Name[]): number {
  let touching = 0;
  names.forEach((a, index) => {
    for (let next = index + 1; next < names.length; next += 1) {
      const b = names[next];
      const dy = b.y - a.y;
      const overY = NAME_HEIGHT + NAME_GAP - Math.abs(dy);
      // A hair of overlap is only rounding.
      if (overY <= 0.01) continue;
      const dx = b.x - a.x;
      const overX = (a.width + b.width) / 2 + NAME_GAP - Math.abs(dx);
      if (overX <= 0.01) continue;
      touching += 1;
      if (overX / 2 < overY) {
        const shift = ((dx < 0 ? -1 : 1) * overX) / 2;
        a.x -= shift;
        b.x += shift;
      } else {
        const shift = ((dy < 0 ? -1 : 1) * overY) / 2;
        a.y -= shift;
        b.y += shift;
      }
    }
  });
  return touching;
}

function placeWords(names: readonly Name[], lines: readonly Line[]): Map<string, Spot> {
  type Box = { x: number; y: number; width: number; height: number };
  const taken: Box[] = names.map(({ x, y, width }) => ({ x, y, width: width + 4, height: NAME_HEIGHT + 4 }));
  const words = new Map<string, Spot>();
  for (const { source, target, relation, wordWidth: width } of [...lines].sort((p, q) => p.wordWidth - q.wordWidth)) {
    for (const share of ALONG) {
      const box = { x: source.x + (target.x - source.x) * share, y: source.y + (target.y - source.y) * share, width, height: WORD_HEIGHT };
      if (taken.some((other) => Math.abs(other.x - box.x) < (other.width + width) / 2 && Math.abs(other.y - box.y) < (other.height + WORD_HEIGHT) / 2)) continue;
      taken.push(box);
      words.set(relation.id, { x: box.x, y: box.y });
      break;
    }
  }
  return words;
}

/**
 * Everybody and every tie on one sheet. Where they stand depends on who is
 * tied to whom, and on nobody in the middle. The same
 * input always gives the same sheet: of a few tries the clearest is taken.
 */
export function layoutTies(
  people: readonly GraphPerson[],
  relations: readonly GraphRelation[],
  wordOn: (relation: GraphRelation) => string,
  narrow: boolean,
): TiesLayout {
  const names: Name[] = [...new Map(people.map((person) => [person.id, person])).values()]
    .map(({ id, name }) => ({ id, x: 0, y: 0, width: Math.min(WIDEST, textWidth(name, 13) + 22), ties: 0 }));
  const byId = new Map(names.map((name) => [name.id, name]));
  const pairs = onePerPair(relations, new Set(byId.keys()));
  const lines = pairs.map((relation): Line => ({
    source: byId.get(relation.a)!, target: byId.get(relation.b)!, relation, wordWidth: textWidth(wordOn(relation), 12) + 8,
  }));
  for (const { source, target } of lines) {
    source.ties += 1;
    target.ties += 1;
  }
  names.sort((p, q) => q.ties - p.ties);

  const panel = narrow ? NARROW_SHEET : WIDE_SHEET;
  const area = names.reduce((sum, { width }) => sum + (width + NAME_GAP) * (NAME_HEIGHT + NAME_GAP), 0);
  /** One try: names on the sheet of this zoom, from this turn of the opening spiral. Null when they do not fit. */
  const attempt = (zoom: number, turn: number) => {
    const sheet = { width: (panel.width - 2 * EDGE) / zoom, height: (panel.height - 2 * EDGE) / zoom };
    const room = Math.sqrt((sheet.width * sheet.height) / Math.max(1, names.length));
    names.forEach((name, index) => {
      const angle = index * 2.39996 + turn;
      const reach = 0.42 * Math.sqrt((index + 0.5) / names.length);
      Object.assign(name, { x: reach * Math.cos(angle) * sheet.width, y: reach * Math.sin(angle) * sheet.height, vx: 0, vy: 0 });
    });
    const keepIn = () => {
      for (const name of names) {
        const [x, y] = [(sheet.width - name.width) / 2, (sheet.height - NAME_HEIGHT) / 2];
        name.x = Math.max(-x, Math.min(x, name.x));
        name.y = Math.max(-y, Math.min(y, name.y));
      }
    };
    const stepAside = () => {
      for (const line of lines) {
        for (const name of names) {
          if (!runsBehind(line, name)) continue;
          const [dx, dy] = [line.target.x - line.source.x, line.target.y - line.source.y];
          const length = Math.hypot(dx, dy) || 1;
          const shift = ((name.x - line.source.x) * dy - (name.y - line.source.y) * dx < 0 ? -8 : 8) / length;
          name.x += dy * shift;
          name.y -= dx * shift;
        }
      }
    };
    let tick = 0;
    forceSimulation(names)
      .force("ties", forceLink<Name, Line>(lines).distance(room * 0.8).strength(({ source, target }) => 0.7 / Math.min(source.ties, target.ties)))
      .force("room", forceManyBody().strength(-room * 3.2).distanceMax(room * 6))
      .force("x", forceX(0).strength(0.02))
      .force("y", forceY(0).strength(0.04))
      .force("names", () => {
        tick += 1;
        if (tick > TICKS / 2 && tick % 5 === 0) stepAside();
        pushApart(names);
        keepIn();
      })
      .stop()
      .tick(TICKS);
    let touching = 1;
    for (let round = 0; round < 200 && touching > 0; round += 1) {
      touching = pushApart(names);
      keepIn();
    }
    if (touching > 0) return null;
    const words = placeWords(names, lines);
    const count = Math.max(1, lines.length);
    let [behind, crossings, length] = [0, 0, 0];
    lines.forEach((line, index) => {
      length += Math.hypot(line.source.x - line.target.x, line.source.y - line.target.y);
      for (const name of names) if (runsBehind(line, name)) behind += 1;
      for (let before = 0; before < index; before += 1) if (cross(line, lines[before])) crossings += 1;
    });
    const score = 2 * zoom + (words.size - 1.2 * behind - 0.5 * crossings - (1.5 * length) / Math.hypot(sheet.width, sheet.height)) / count;
    return { score, sheet, words, spots: names.map(({ id, x, y }) => [id, { x, y }] as const) };
  };

  // The names cover this share of the sheet; the rest is for lines and words.
  const fitting = Math.sqrt((panel.width * panel.height) / Math.max(1, area));
  // Every try costs the square of the cast.
  const turns = names.length > 120 ? [0] : names.length > 40 ? [0, 2.1] : [0, 0.9, 1.9, 2.8, 3.7, 4.7];
  const shares = names.length > 120 ? [0.5] : [0.66, 0.54];
  const tries = shares.flatMap((share) => turns.map((turn) => attempt(Math.min(1, fitting * share), turn))).filter((made) => made !== null);
  let last = shares[shares.length - 1];
  while (tries.length === 0) {
    last *= 0.8;
    const made = attempt(Math.min(1, fitting * last), 0);
    if (made) tries.push(made);
  }
  const { sheet, words, spots } = tries.reduce((best, next) => (next.score > best.score ? next : best));
  return { spots: new Map(spots), blocks: [], relations: pairs, sheet, words, widths: new Map(names.map(({ id, width }) => [id, width])) };
}
