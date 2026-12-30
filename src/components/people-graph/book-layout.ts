import { isNarrow, otherEnd, PILL_HEIGHT, pillWidth, type GraphPerson, type GraphRelation, type GraphSize, type Spot } from "./ego-layout.ts";
import type { PersonGroup } from "./groups.ts";

const CLOSEST = 2.5;
const GAP = 8;
/** Room for a block's title, above its names. */
const TITLE = 28;
const BELOW = 16;
const EDGE = 8;
/** On a wide panel names can still be read at this zoom, and the sheet opens no smaller. */
const READABLE = 0.8;

/** Whoever has no tie of a kind that makes a group. */
export type BlockKind = PersonGroup | "other";
type Slot = BlockKind | "centre";

/** As in a family tree: the older above, the younger below. A narrow panel has one block to a row. */
const WIDE: Slot[][] = [["elder", "foe"], ["peer", "centre", "partner"], ["friend", "younger"], ["other"]];
const NARROW: Slot[][] = [["elder"], ["centre"], ["partner"], ["peer"], ["younger"], ["friend"], ["foe"], ["other"]];

export interface Block {
  kind: BlockKind;
  /** The ground behind the names; the title stands above it. */
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface BookLayout {
  /** The middle of everyone's name. The sheet is centred on 0, 0, and its unit is a pixel at zoom 1. */
  spots: ReadonlyMap<string, Spot>;
  blocks: readonly Block[];
  /** The first relation of each pair, both people being here. */
  relations: readonly GraphRelation[];
  sheet: GraphSize;
}

/** Which part of the sheet is in view: the sheet's point in the middle of the panel, and the zoom. */
export interface Camera extends Spot {
  zoom: number;
}

interface Placed {
  slot: Slot;
  ids: string[];
  columns: number;
}

/** The first relation of each two people who are both known. */
export function onePerPair(relations: readonly GraphRelation[], known: ReadonlySet<string>): GraphRelation[] {
  const pairs = new Map<string, GraphRelation>();
  for (const relation of relations) {
    const key = [relation.a, relation.b].sort().join("\u0000");
    if (relation.a !== relation.b && known.has(relation.a) && known.has(relation.b) && !pairs.has(key)) pairs.set(key, relation);
  }
  return [...pairs.values()];
}

const rowsOf = ({ ids, columns }: Placed) => Math.ceil(ids.length / columns);

/**
 * Everyone's name on one sheet, in a block for each group around the person
 * in the middle. The same input always gives the same sheet, and nobody is
 * left out. Within a block those tied to the middle come first, then the best
 * connected.
 */
export function layoutBook(
  currentId: string,
  people: readonly GraphPerson[],
  relations: readonly GraphRelation[],
  groups: ReadonlyMap<string, PersonGroup>,
  size: GraphSize,
): BookLayout {
  const known = new Set(people.map(({ id }) => id));
  const pairs = onePerPair(relations, known);
  const ties = new Map<string, number>();
  const own = new Set<string>();
  for (const relation of pairs) {
    for (const id of [relation.a, relation.b]) ties.set(id, (ties.get(id) ?? 0) + 1);
    if (relation.a === currentId || relation.b === currentId) own.add(otherEnd(relation, currentId));
  }
  const members = new Map<Slot, string[]>();
  for (const id of known) {
    const slot = id === currentId ? "centre" : groups.get(id) ?? "other";
    members.set(slot, [...members.get(slot) ?? [], id]);
  }
  for (const ids of members.values()) {
    ids.sort((p, q) => Number(own.has(q)) - Number(own.has(p)) || (ties.get(q) ?? 0) - (ties.get(p) ?? 0));
  }

  const narrow = isNarrow(size.width);
  const step = { x: pillWidth(size.width) + GAP, y: PILL_HEIGHT + GAP };
  const pad = narrow ? 12 : 26;
  const widthOf = ({ columns }: Placed) => columns * step.x + pad;
  const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0);
  /** Every row of blocks as low as it gets within this width. */
  const arrange = (limit: number) => {
    const rows = (narrow ? NARROW : WIDE).flatMap((slots) => {
      const row = slots.flatMap((slot): Placed[] => (members.has(slot) ? [{ slot, ids: members.get(slot)!, columns: 1 }] : []));
      if (row.length === 0) return [];
      for (;;) {
        const tallest = row.reduce((most, next) => (rowsOf(next) > rowsOf(most) ? next : most));
        if (rowsOf(tallest) < 2 || total(row.map(widthOf)) + step.x > limit) break;
        tallest.columns += 1;
      }
      return [{ row, width: total(row.map(widthOf)), names: Math.max(...row.map(rowsOf)) * step.y }];
    });
    const sheet = { width: Math.max(0, ...rows.map(({ width }) => width)), height: total(rows.map(({ names }) => names + TITLE + BELOW)) };
    return { rows, sheet, zoom: wholeZoom(sheet, size) };
  };
  let best = arrange(size.width - 2 * EDGE);
  // A wide and low sheet may show more of a big cast at once, but it is only ever dragged up and down.
  for (let share = 0.95; !narrow && share >= READABLE; share -= 0.05) {
    const next = arrange((size.width - 2 * EDGE) / share);
    if (next.zoom > best.zoom + 0.01) best = next;
  }

  const spots = new Map<string, Spot>();
  const blocks: Block[] = [];
  let y = -best.sheet.height / 2;
  for (const { row, width, names } of best.rows) {
    let x = -width / 2;
    for (const block of row) {
      const inner = block.columns * step.x;
      const height = rowsOf(block) * step.y;
      const [left, top] = [x + pad / 2, y + TITLE + (names - height) / 2];
      if (block.slot !== "centre") blocks.push({ kind: block.slot, left: left - GAP / 2, top: top - GAP / 2, width: inner + GAP, height: height + GAP });
      block.ids.forEach((id, index) => {
        const line = Math.floor(index / block.columns);
        // A last line that is not full stands in the middle.
        const missing = block.columns - Math.min(block.columns, block.ids.length - line * block.columns);
        spots.set(id, { x: left + ((index % block.columns) + missing / 2 + 0.5) * step.x, y: top + (line + 0.5) * step.y });
      });
      x += widthOf(block);
    }
    y += names + TITLE + BELOW;
  }
  return { spots, blocks, relations: pairs, sheet: best.sheet };
}

function wholeZoom(sheet: GraphSize, size: GraphSize): number {
  return Math.min(1, Math.max(1, size.width - 2 * EDGE) / Math.max(1, sheet.width), Math.max(1, size.height - 2 * EDGE) / Math.max(1, sheet.height));
}

/** 「全部」, and where the picture of every tie opens on a phone: the whole sheet in view. */
export function cameraOnAll({ sheet }: BookLayout, size: GraphSize): Camera {
  return { x: 0, y: 0, zoom: wholeZoom(sheet, size) };
}

/**
 * Where the sheet opens: as a whole if the names stay readable, and else on
 * the person in the middle, from the top of the sheet when that shows them too.
 */
export function openingCamera(book: BookLayout, size: GraphSize, currentId: string): Camera {
  const { sheet, spots } = book;
  const zoom = Math.max(isNarrow(size.width) ? 1 : READABLE, wholeZoom(sheet, size));
  const centre = spots.get(currentId) ?? { x: 0, y: 0 };
  const half = size.height / 2 / zoom;
  const top = half - sheet.height / 2;
  const fromTop = centre.y + PILL_HEIGHT <= top + half;
  // As near to the person as it gets without empty paper under the last block.
  const y = fromTop ? top : Math.min(centre.y, -top);
  const spare = Math.max(0, (sheet.width - (size.width - 2 * EDGE) / zoom) / 2);
  return { x: Math.max(-spare, Math.min(spare, centre.x)), y: sheet.height <= 2 * half ? 0 : y, zoom };
}

export function onScreen(spot: Spot, camera: Camera, size: GraphSize): Spot {
  return { x: size.width / 2 + (spot.x - camera.x) * camera.zoom, y: size.height / 2 + (spot.y - camera.y) * camera.zoom };
}

/** The camera moved just far enough for a name half off the panel to stand on it whole. */
export function bringIn(camera: Camera, spot: Spot, size: GraphSize): Camera {
  const { x, y } = onScreen(spot, camera, size);
  const inside = (value: number, half: number, length: number) => Math.max(half + EDGE, Math.min(length - half - EDGE, value));
  const dx = x - inside(x, (pillWidth(size.width) / 2) * camera.zoom, size.width);
  const dy = y - inside(y, (PILL_HEIGHT / 2) * camera.zoom, size.height);
  return dx === 0 && dy === 0 ? camera : { x: camera.x + dx / camera.zoom, y: camera.y + dy / camera.zoom, zoom: camera.zoom };
}

/** Zooms by `factor` while the sheet stays put under one point of the panel. */
export function zoomedAt(camera: Camera, factor: number, point: Spot, size: GraphSize, furthest: number): Camera {
  const zoom = Math.min(CLOSEST, Math.max(Math.min(furthest, camera.zoom), camera.zoom * factor));
  const shift = 1 / camera.zoom - 1 / zoom;
  return { x: camera.x + (point.x - size.width / 2) * shift, y: camera.y + (point.y - size.height / 2) * shift, zoom };
}

/** Dragging the sheet by some pixels. Its middle never leaves the sheet, so nobody gets lost on empty paper. */
export function movedBy(camera: Camera, dx: number, dy: number, { sheet }: BookLayout): Camera {
  const within = (value: number, full: number) => Math.max(-full / 2, Math.min(full / 2, value));
  return { x: within(camera.x - dx / camera.zoom, sheet.width), y: within(camera.y - dy / camera.zoom, sheet.height), zoom: camera.zoom };
}

/**
 * The camera on a sheet laid out anew, for another panel size or after a
 * later read: whoever was looked at, the person selected or else the one
 * nearest to the middle, stays where they were as far as the sheet allows.
 */
export function carriedOver(camera: Camera, before: BookLayout, after: BookLayout, size: GraphSize, selectedId: string | null): Camera {
  const off = (id: string) => Math.hypot(before.spots.get(id)!.x - camera.x, before.spots.get(id)!.y - camera.y);
  const stayed = [...before.spots.keys()].filter((id) => after.spots.has(id));
  if (stayed.length === 0) return cameraOnAll(after, size);
  const selected = selectedId !== null && stayed.includes(selectedId);
  const anchor = selected ? selectedId : stayed.reduce((best, id) => (off(id) < off(best) ? id : best));
  const [was, is] = [before.spots.get(anchor)!, after.spots.get(anchor)!];
  const moved = movedBy({ x: camera.x + is.x - was.x, y: camera.y + is.y - was.y, zoom: camera.zoom }, 0, 0, after);
  return selected ? bringIn(moved, is, size) : moved;
}
