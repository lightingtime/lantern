import { MIN_TWO_COLUMN_SLOT } from "../reader-settings.ts";
import type { FoliateView } from "../../pages/reader/foliate-types";
import { serializableRect, viewportRectForRange, type ReaderInteraction, type SerializableRect } from "../reader-interaction.ts";
import { NO_INSETS, clampInto, safeBounds, type Insets } from "../anchored-placement.ts";

/**
 * Where a learning card opens, as data.
 *
 * Split out of `LearningCardController` so the geometry can be tested without a
 * React tree. Only measureCardPage reads the live paginator and chapter DOM.
 */

export interface CardPoint {
  left: number;
  top: number;
}

export interface CardPlacement extends CardPoint {
  maxHeight: number;
}

/** Clearance the card keeps from the reader's edges and from the text column. */
export const CARD_MARGIN = 12;

// Cards already open keep their place, so each new one is nudged down-right to
// leave the earlier headers reachable when two words sit on the same line.
export const STACK_STEP = 22;
export const STACK_STEP_LIMIT = 3;

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * The reader pane, cut back to the part of the window a card may use — off the
 * macOS title bar, the phone's status bar and home indicator — by the same rule
 * every other text-anchored card follows (`anchored-placement.ts`). The reader
 * pane itself runs under the title bar, so without this a card opened near the
 * top of the page lands on the traffic lights.
 */
function boundsOrWindow(
  rect: SerializableRect | DOMRect | null | undefined,
  insets: Insets = NO_INSETS,
): Bounds {
  const box = safeBounds(
    { width: window.innerWidth, height: window.innerHeight },
    insets,
    rect ?? null,
    0,
  );
  return { ...box, width: box.right - box.left, height: box.bottom - box.top };
}

/**
 * The card's left edge when it can stand in a blank margin instead of over the
 * page, or `null` when neither margin is wide enough to hold it whole.
 *
 * The reader's column is capped at a comfortable line length, so on a wide
 * window the surplus width ends up as blank strips either side of the text —
 * often several hundred pixels each. A card parked in one of those covers
 * nothing the reader is trying to read, which beats any amount of care about
 * where near the word it lands.
 *
 * Right first, then left. Not because right is better — the reader asked for
 * "whichever side does not cover the text" — but because the choice has to be
 * *stable*: picking the side nearer the clicked word would flip the card across
 * the page depending on where in a line the word happens to fall. Right is
 * where these have always opened, so preferring it keeps the common case
 * unchanged and uses the left strip exactly when the right one has been eaten
 * by an open side panel.
 */
export function marginDock(
  reader: Bounds,
  textRect: SerializableRect | DOMRect | null | undefined,
  width: number,
  margin = CARD_MARGIN,
): number | null {
  if (!textRect) return null;
  // Hug the text rather than the window edge: the card stays associated with
  // the word, and the outer end of the strip is the part nobody looks at.
  const needed = width + margin * 2;
  if (reader.right - textRect.right >= needed) return textRect.right + margin;
  if (textRect.left - reader.left >= needed) return textRect.left - margin - width;
  return null;
}

export type CardPage = SerializableRect & { spreadLineHeight?: number; anchorOnLeft?: boolean };

export function measureCardPage(
  view: FoliateView | null,
  interaction: Pick<ReaderInteraction, "anchorRect" | "location">,
  previous?: CardPage | null,
): CardPage | null {
  const renderer = view?.renderer;
  const rect = renderer?.pageRect;
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const page = { ...serializableRect(rect), anchorOnLeft: previous?.anchorOnLeft };
  if (renderer.scrolled || renderer.heads?.length !== 2) return page;
  const content = renderer.getContents()[0];
  const doc: Document | undefined = content?.doc;
  const style = doc?.body && doc.defaultView?.getComputedStyle(doc.body);
  if (!style || style.writingMode !== "horizontal-tb") return page;
  const gutter = (page.left + page.right) / 2;
  const opening = interaction.anchorRect;
  let anchorOnLeft = previous?.anchorOnLeft ?? (opening.left + opening.width / 2 < gutter);
  // After reflow the same word can move to the other column. An offscreen
  // word has no useful viewport coordinate, so keep its last visible side.
  if (previous && view && doc && interaction.location) {
    try {
      const target = view.resolveCFI(interaction.location);
      if (target.index === content.index) {
        const anchor = viewportRectForRange(target.anchor(doc));
        const x = anchor.left + anchor.width / 2;
        if (anchor.width > 0 && x >= page.left && x < page.right) anchorOnLeft = x < gutter;
      }
    } catch {
      // The section may have been replaced during a page turn.
    }
  }
  return { ...page, spreadLineHeight: parseFloat(style.lineHeight), anchorOnLeft };
}

/** The paginator may show one column even when the reader requested two. */
export function spreadSlot(
  page: CardPage | null | undefined,
  readerWidth: number,
): number | null {
  if (!page?.spreadLineHeight || readerWidth < MIN_TWO_COLUMN_SLOT * 2) return null;
  return Math.min(page.width, readerWidth) / 2;
}

/**
 * Where a card opens for one interaction.
 *
 * `textRect` is the page area in viewport coordinates — the band the text is
 * laid out in. Omitted (PDF, fixed-layout, the plain-text reader) the card
 * falls back to opening beside the word, which is what it always did.
 */
export function cardPosition(
  interaction: { anchorRect: SerializableRect },
  readerRect: SerializableRect | DOMRect | null | undefined,
  width: number,
  stackIndex = 0,
  textRect?: CardPage | null,
  insets: Insets = NO_INSETS,
): CardPlacement {
  const reader = boundsOrWindow(readerRect, insets);
  const margin = CARD_MARGIN;
  const availableHeight = Math.max(0, reader.height - margin * 2);
  const maxHeight = Math.min(window.innerHeight * 0.75, availableHeight);

  const cascade = Math.min(stackIndex, STACK_STEP_LIMIT) * STACK_STEP;
  const slot = spreadSlot(textRect, reader.width);
  if (slot && textRect?.spreadLineHeight) {
    const gutter = (textRect.left + textRect.right) / 2;
    const onRight = textRect.anchorOnLeft
      ?? (interaction.anchorRect.left + interaction.anchorRect.width / 2 < gutter);
    // Reading continues at the top of the right page while the answer arrives.
    const offset = onRight ? 4 * textRect.spreadLineHeight : 0;
    // Very short windows still need room for the header and scrollable answer.
    const bottom = reader.bottom - margin;
    const top = Math.max(reader.top + margin, Math.min(textRect.top + offset + cascade, bottom - 200));
    return {
      left: gutter + (onRight ? slot : -slot) / 2 - width / 2,
      top,
      maxHeight: Math.max(0, Math.min(maxHeight, bottom - top)),
    };
  }

  const docked = marginDock(reader, textRect, width, margin);
  const preferredRight = interaction.anchorRect.right + 8;
  const preferredLeft = interaction.anchorRect.left - width - 8;
  const left = docked ?? (
    preferredRight + width <= reader.right - margin
      ? preferredRight
      : preferredLeft >= reader.left + margin
        ? preferredLeft
        : Math.max(reader.left + margin, Math.min(
            interaction.anchorRect.left,
            reader.right - width - margin,
          ))
  );

  const below = reader.bottom - interaction.anchorRect.bottom - margin;
  const above = interaction.anchorRect.top - reader.top - margin;
  const top = below >= Math.min(360, maxHeight) || below >= above
    ? Math.min(interaction.anchorRect.bottom + 8, reader.bottom - maxHeight - margin)
    : Math.max(reader.top + margin, interaction.anchorRect.top - maxHeight - 8);

  return {
    // A docked card cascades downward only. Stepping it sideways too would walk
    // the stack straight back onto the text the dock exists to keep clear.
    left: docked === null ? left + cascade : left,
    top: Math.max(reader.top + margin, top) + cascade,
    maxHeight,
  };
}

export function clampCardPoint(
  point: CardPoint,
  readerRect: SerializableRect | DOMRect | null | undefined,
  cardWidth: number,
  cardHeight: number,
  insets: Insets = NO_INSETS,
): CardPoint {
  const reader = boundsOrWindow(readerRect, insets);
  const margin = CARD_MARGIN;
  return clampInto(point, { width: cardWidth, height: cardHeight }, {
    left: reader.left + margin,
    top: reader.top + margin,
    right: Math.max(reader.left + margin, reader.right - margin),
    bottom: Math.max(reader.top + margin, reader.bottom - margin),
  });
}
