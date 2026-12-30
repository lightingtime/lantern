// The one movement of a card whose parts settle: the settled part takes its
// real height in one frame, and what is below glides from where it was.
import { animateCompositor, cancelCompositorAnimation, motionDuration, motionEasing, prefersReducedMotion } from "../motion";

interface Place { rect: DOMRect; streaming: boolean; faded: Map<HTMLElement, number> }
export interface PlacesBefore { places: Map<HTMLElement, Place>; root: DOMRect }

const sections = (root: HTMLElement) =>
  [...root.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el.dataset.part !== undefined);
const bodyOf = (el: HTMLElement) => el.querySelector<HTMLElement>("[data-part-body]");
/** A part's heading line, if it has one, and its body. */
const rowsOf = (el: HTMLElement) => [...el.children].filter((row): row is HTMLElement => row instanceof HTMLElement);

export function measurePlaces(root: HTMLElement): PlacesBefore {
  return {
    places: new Map(sections(root).map((el) => [el, {
      rect: el.getBoundingClientRect(),
      streaming: el.dataset.partShow === "stream",
      faded: new Map(rowsOf(el).map((row) => [row, Number(getComputedStyle(row).opacity)] as const)
        .filter(([, opacity]) => opacity < 1)),
    }])),
    root: root.getBoundingClientRect(),
  };
}

function scrollerOf(root: HTMLElement): HTMLElement | null {
  for (let el: HTMLElement | null = root; el; el = el.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

/** Call in the commit that changed the parts, with the places measured before it. */
export function settlePlaces(root: HTMLElement, { places, root: old }: PlacesBefore): void {
  const kept = sections(root).filter((el) => places.has(el));
  for (const el of kept) {
    cancelCompositorAnimation(el);
    rowsOf(el).forEach(cancelCompositorAnimation);
  }
  const scroller = scrollerOf(root);
  const scrolled = Boolean(scroller && scroller.scrollTop > 0);
  const viewTop = scroller?.getBoundingClientRect().top ?? 0;
  const selection = window.getSelection();
  const reading = scrolled || Boolean(selection && !selection.isCollapsed && root.contains(selection.anchorNode));

  const inView = kept.filter((el) => !scrolled || places.get(el)!.rect.bottom > viewTop);
  const grown = new Set<HTMLElement>();
  for (const el of inView) {
    const { rect, streaming } = places.get(el)!;
    const delta = el.getBoundingClientRect().height - rect.height;
    const body = bodyOf(el);
    if (delta > 0.5 && !streaming) grown.add(el);
    if (delta < -0.5 && reading && body) {
      // Someone is reading here: leave the gap rather than move the text.
      body.style.minHeight = `${body.getBoundingClientRect().height - delta}px`;
    }
  }
  if (scroller && scrolled && old.top < viewTop) {
    // Whatever changed, came or went above the view: keep the first part in view
    // (or what follows the card) still. Measured, so it is right too where the
    // engine has already corrected the scroll itself.
    scroller.scrollTop += inView[0]
      ? inView[0].getBoundingClientRect().top - places.get(inView[0])!.rect.top
      : root.getBoundingClientRect().bottom - old.bottom;
  }
  if (prefersReducedMotion()) return;

  const timing = { durationMs: motionDuration("base"), easing: motionEasing("in-out-soft") };
  const moves = inView.map((el) => [el, places.get(el)!.rect.top - el.getBoundingClientRect().top] as const);
  const wait = (row: HTMLElement | null, from: number) =>
    animateCompositor(row, [{ opacity: from }, { opacity: from, offset: 0.7 }, { opacity: 1 }], { ...timing, easing: "linear" });
  moves.forEach(([el, dy], index) => {
    if (Math.abs(dy) >= 0.5) {
      animateCompositor(el, [{ transform: `translateY(${dy}px)` }, { transform: "none" }], timing);
    }
    if (index === moves.length - 1) return;
    // What is below still covers the new room: open it first, then fill it.
    const { faded } = places.get(el)!;
    const body = bodyOf(el);
    if (grown.has(el) && body && !faded.has(body)) wait(body, 0);
    // One still waiting when another part settles goes on waiting: what is
    // below it starts its glide again.
    faded.forEach((opacity, row) => wait(row, opacity));
  });
  // A part that was not there before stands where the ones below it still are.
  const lastDown = moves.filter(([, dy]) => dy <= -0.5).pop()?.[0];
  if (!lastDown) return;
  const all = sections(root);
  for (const el of all.slice(0, all.indexOf(lastDown))) {
    if (!places.has(el)) rowsOf(el).forEach((row) => wait(row, 0));
  }
}
