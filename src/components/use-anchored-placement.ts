import { useLayoutEffect, type RefObject } from "react";
import { MIN_CLEAR_HEIGHT, placeAnchored, type Align, type RectLike, type Side } from "./anchored-placement";
import { anchorTransformOrigin } from "./motion";
import { readFloatingBounds } from "./viewport-bounds";

export interface AnchoredPlacementOptions {
  side?: Side;
  align?: Align;
  gap?: number;
  /** Narrow the usable space to this container (it is still kept off the window chrome). */
  within?: RectLike | null;
  /** Point the entry animation's transform origin at the anchor. */
  growFromAnchor?: boolean;
  /**
   * Shrink the card rather than cover the anchor. It has to scroll inside,
   * and carries `data-cut` while it is shorter than what it holds: "tall", or
   * "low" when it is lower than `MIN_CLEAR_HEIGHT`.
   */
  keepClear?: boolean;
}

/**
 * Keep a `position: fixed` element placed against `anchor` by the shared rule
 * in `anchored-placement.ts`.
 *
 * Writes `left`/`top` straight onto the element before paint, so the element's
 * own `style` prop should leave both out. Re-places whenever the element
 * resizes (streamed content, a toggled section) and when the window does, so
 * there is never a frame where the stored position describes a box that has
 * since grown past the edge.
 *
 * Measures layout size (`offsetWidth`/`offsetHeight`), not
 * `getBoundingClientRect()`: these cards enter with a scale animation, and a
 * rect read mid-animation is a few percent short of the box that settles.
 */
export function useAnchoredPlacement(
  ref: RefObject<HTMLElement | null>,
  anchor: RectLike,
  { side = "below", align = "start", gap, within, growFromAnchor = false, keepClear = false }: AnchoredPlacementOptions = {},
): void {
  const { left: aLeft, top: aTop, right: aRight, bottom: aBottom } = anchor;
  const wLeft = within?.left;
  const wTop = within?.top;
  const wRight = within?.right;
  const wBottom = within?.bottom;

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const anchorBox = { left: aLeft, top: aTop, right: aRight, bottom: aBottom };
    const withinBox = wLeft === undefined || wTop === undefined || wRight === undefined || wBottom === undefined
      ? null
      : { left: wLeft, top: wTop, right: wRight, bottom: wBottom };
    const place = () => {
      // Measured at its full size, or a card once cut could never grow back.
      if (keepClear) {
        element.style.maxHeight = "";
        element.style.maxWidth = "";
        element.removeAttribute("data-cut");
      }
      const bounds = readFloatingBounds(withinBox);
      const measureAndPlace = () => placeAnchored({
        anchor: anchorBox,
        size: { width: element.offsetWidth, height: element.offsetHeight },
        bounds,
        side,
        align,
        gap,
        keepClear,
      });
      let placed = measureAndPlace();
      if (placed.maxWidth !== undefined) {
        // Narrower, its text wraps into more lines: place the box it becomes.
        element.style.maxWidth = `${placed.maxWidth}px`;
        placed = measureAndPlace();
      }
      const height = element.offsetHeight;
      const { left, top, maxHeight } = placed;
      if (maxHeight !== undefined) element.style.maxHeight = `${maxHeight}px`;
      if (keepClear && (maxHeight !== undefined || height + 1 > bounds.bottom - bounds.top)) {
        element.setAttribute("data-cut", element.offsetHeight < MIN_CLEAR_HEIGHT ? "low" : "tall");
      }
      element.style.left = `${left}px`;
      element.style.top = `${top}px`;
      if (growFromAnchor) {
        anchorTransformOrigin(
          element,
          { x: (aLeft + aRight) / 2, y: (aTop + aBottom) / 2 },
          { left, top },
        );
      }
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(element);
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [ref, aLeft, aTop, aRight, aBottom, wLeft, wTop, wRight, wBottom, side, align, gap, growFromAnchor, keepClear]);
}
