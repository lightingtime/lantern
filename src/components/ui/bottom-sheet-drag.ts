/**
 * Where a bottom sheet settles when the finger lets go of its grabber or hands
 * off from a scrolled-to-top content container.
 *
 * Pure so the thresholds and state machine have unit tests; `BottomSheet` feeds
 * it what the pointer/touch events measured and applies the answer.
 *
 * Scroll-to-dismiss handoff (`scrollTop === 0`) draws on the state-machine
 * approach of `Temzasse/react-modal-sheet` (MIT License, Copyright (c) 2020
 * Teemu Taskula, https://github.com/Temzasse/react-modal-sheet).
 */

import { SPRING_TOKENS } from "../motion.ts";

export type SheetDetent = "half" | "full";
export type SheetDragSource = "handle" | "content";
export type SheetSurfaceKind = "solid" | "frosted";

export interface SheetReleaseInput {
  /** Whether the sheet has two stops, or only "open" and "closed". */
  detents: boolean;
  /** The stop the drag started from. */
  detent: SheetDetent;
  /** The sheet's height (px) when the drag started. */
  startHeight: number;
  /** How far the finger travelled, px, down positive. */
  dy: number;
  /** Finger speed at release, px/ms, down positive. */
  velocity: number;
  /** Height of the box the sheet rises into (the viewport above the keyboard). */
  containerHeight: number;
  /** The half stop's height, px, when a keyboard raises it (`halfStopHeight`). */
  half?: number;
  /**
   * Whether an upward drag/flick may expand a `half` sheet to `full`.
   * True on the grabber handle; false on content scroll-handoff so canceling a
   * pull-down returns cleanly to the starting stop.
   */
  allowExpand?: boolean;
}

/** A flick this fast decides on its own, however short the drag. */
export const FLICK_VELOCITY = 0.5;
/** A plain drag has to travel this far down past the lowest stop to close. */
export const CLOSE_DISTANCE = 80;
/** Mirrors the sheet's `h-[55%]`. */
export const HALF_FRACTION = 0.55;
/** Mirrors the sheet's `min-h` while one of its text fields has focus. */
export const TYPING_HALF_FLOOR = 232;
/** What the tall stop leaves uncovered at the top, on top of the safe area. */
export const FULL_TOP_GAP = 12;
/** Critically-damped angular frequency (rad/s) for sheet entrance and detent settles. */
export const SHEET_ENTER_SPRING_OMEGA = SPRING_TOKENS.snappyOmega;
/** Faster critically-damped frequency for exits: shorter than entrance, zero overshoot. */
export const SHEET_EXIT_SPRING_OMEGA = SPRING_TOKENS.sheetExitOmega;
/** Minimum vertical pull (px) at scrollTop === 0 before content hands off to sheet drag. */
export const SCROLL_HANDOFF_SLOP = 6;
/** Tolerance (px) for treating subpixel scrollTop values as scrolled to top. */
export const SCROLL_TOP_EPSILON = 0.5;

/**
 * The half stop's height. With a keyboard up on a small phone 55% of what is
 * left is shorter than the header, a quote and the message box, so a sheet
 * being typed in has a floor.
 */
export function halfStopHeight(container: number, typing: boolean): number {
  const half = container * HALF_FRACTION;
  return typing ? Math.max(half, Math.min(TYPING_HALF_FLOOR, container - FULL_TOP_GAP)) : half;
}

export function resolveSheetRelease(input: SheetReleaseInput): SheetDetent | "close" {
  const { detents, detent, startHeight, velocity, containerHeight, allowExpand = true } = input;
  const dy = allowExpand ? input.dy : Math.max(0, input.dy);
  const flickDown = velocity > FLICK_VELOCITY;
  const flickUp = velocity < -FLICK_VELOCITY;

  if (!detents) {
    return flickDown || dy > CLOSE_DISTANCE ? "close" : detent;
  }

  const half = input.half ?? halfStopHeight(containerHeight, false);
  const end = startHeight - dy;

  if (flickUp) return allowExpand ? "full" : detent;
  if (flickDown) {
    // A flick down from the tall stop lands on half, not straight off-screen:
    // one gesture, one step, the same as the drag that brought it up.
    return detent === "full" && end > half * 0.6 ? "half" : "close";
  }
  if (end < half - CLOSE_DISTANCE) return "close";
  const full = containerHeight;
  return end > (half + full) / 2 ? "full" : "half";
}

/**
 * The sheet's size under the finger: its height (detented sheets grow and
 * shrink between their stops) and how far it has slid down past the lowest
 * one. A sheet without detents keeps its height, so `height` is where it
 * started. Content-handoff drags clamp upward travel at `dy = 0`.
 */
export function sheetDragGeometry(
  drag: { startHeight: number; container: number; dy: number; source?: SheetDragSource; half?: number },
  detents: boolean,
): { height: number; shift: number } {
  const effectiveDy = drag.source === "content" ? Math.max(0, drag.dy) : drag.dy;
  if (!detents) return { height: drag.startHeight, shift: Math.max(0, effectiveDy) };
  const half = drag.half ?? halfStopHeight(drag.container, false);
  const target = Math.min(drag.container - FULL_TOP_GAP, drag.startHeight - effectiveDy);
  const height = Math.max(Math.min(half, drag.startHeight), target);
  return { height, shift: Math.max(0, height - target) };
}

/** Converts finger release speed (`px/ms`, down positive) to spring units/s along `travelPx`. */
export function sheetSpringVelocity(velocityPxPerMs: number, travelPx: number): number {
  if (!Number.isFinite(velocityPxPerMs) || Math.abs(travelPx) <= 0.5) return 0;
  return (velocityPxPerMs * 1000) / travelPx;
}

/**
 * Non-iOS (macOS / Windows / Linux / Android) reading-page sheets stay solid
 * opaque paper; iOS/iPadOS native-chrome reading-page sheets (when summoned
 * from the native reader menu, maple 2026-12-15) and non-reader Web sheets
 * wear Tier-2 frosted glass.
 */
export function resolveSheetSurface({
  inline,
  inReaderHost,
  allowReaderFrost = false,
}: {
  readonly inline: boolean;
  readonly inReaderHost: boolean;
  readonly allowReaderFrost?: boolean;
}): SheetSurfaceKind {
  if (inline || inReaderHost) {
    return allowReaderFrost ? "frosted" : "solid";
  }
  return "frosted";
}

export type ScrollHandoffPhase = "pending" | "horizontal" | "blocked" | "dragging";

export interface ScrollHandoffState {
  phase: ScrollHandoffPhase;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  /** True when every scrollable ancestor was already at `scrollTop <= 0` on touchstart. */
  startedAtTop: boolean;
  /** Coordinates where `scrollTop` first reached 0 (null while scrolled down). */
  topReachedX: number | null;
  topReachedY: number | null;
}

export type ScrollHandoffStep =
  | { readonly action: "pass" }
  | { readonly action: "engage"; readonly anchorY: number }
  | { readonly action: "drag" };

export function createScrollHandoff(
  x: number,
  y: number,
  scrollTop: number,
  blocked = false,
): ScrollHandoffState {
  const atTop = scrollTop <= SCROLL_TOP_EPSILON;
  return {
    phase: blocked ? "blocked" : "pending",
    startX: x,
    startY: y,
    lastX: x,
    lastY: y,
    startedAtTop: atTop,
    topReachedX: atTop ? x : null,
    topReachedY: atTop ? y : null,
  };
}

/**
 * Advances the content scroll-to-dismiss state machine for one touchmove frame.
 *
 * When `scrollTop > SCROLL_TOP_EPSILON`, returns `{ action: "pass" }` in O(1)
 * without touching styles or preventing default scrolling. Once the scroller
 * reaches the top and the finger continues pulling down past `SCROLL_HANDOFF_SLOP`,
 * returns `{ action: "engage", anchorY }` so `BottomSheet` starts dragging with
 * a 0px jump from that exact touch point.
 */
export function stepScrollHandoff(
  state: ScrollHandoffState,
  x: number,
  y: number,
  scrollTop: number,
): ScrollHandoffStep {
  if (state.phase === "blocked" || state.phase === "horizontal") {
    state.lastX = x;
    state.lastY = y;
    return { action: "pass" };
  }
  if (state.phase === "dragging") {
    state.lastX = x;
    state.lastY = y;
    return { action: "drag" };
  }

  // O(1) fast path while scrolled down: let native momentum scroll run unobstructed.
  if (scrollTop > SCROLL_TOP_EPSILON) {
    state.topReachedX = null;
    state.topReachedY = null;
    state.lastX = x;
    state.lastY = y;
    return { action: "pass" };
  }

  const stepDy = y - state.lastY;
  state.lastX = x;
  state.lastY = y;

  // Lock out sheet drag if a gesture starting at top moves horizontally first.
  if (state.startedAtTop) {
    const totalDx = Math.abs(x - state.startX);
    const totalDy = Math.abs(y - state.startY);
    if (totalDx >= SCROLL_HANDOFF_SLOP && totalDx > totalDy) {
      state.phase = "horizontal";
      return { action: "pass" };
    }
  }

  // Finger moving upward: scroll the content downward rather than pulling the sheet.
  if (stepDy < 0) {
    state.topReachedX = null;
    state.topReachedY = null;
    return { action: "pass" };
  }

  // Anchor the exact frame where scrollTop reached 0 so prior scroll travel never counts as pull-down.
  if (state.topReachedY === null || state.topReachedX === null) {
    state.topReachedX = x;
    state.topReachedY = y;
    return { action: "pass" };
  }

  const pullDown = y - state.topReachedY;
  const pullSide = Math.abs(x - state.topReachedX);
  if (pullDown >= SCROLL_HANDOFF_SLOP && pullDown >= pullSide) {
    state.phase = "dragging";
    return { action: "engage", anchorY: y };
  }

  return { action: "pass" };
}

/**
 * How far a detented sheet has risen, 0 to 1, for the page behind it
 * (`sheet-recede.ts`): the tall stop is 1, the half stop `HALF_FRACTION`.
 * While dragging it follows the visible height from where the drag started,
 * so the page moves with the finger from the first frame and settles to the
 * stop's value when the finger lets go.
 */
export function sheetRecedeProgress(
  detent: SheetDetent,
  drag?: { startHeight: number; visibleHeight: number },
): number {
  const rest = detent === "full" ? 1 : HALF_FRACTION;
  if (!drag || drag.startHeight <= 0) return rest;
  return Math.min(1, Math.max(0, (rest * drag.visibleHeight) / drag.startHeight));
}

/** Which detent stop a live drag height currently sits in (half vs full), for越档 haptic tick. */
export function sheetDetentZone(
  visibleHeight: number,
  containerHeight: number,
  half = halfStopHeight(containerHeight, false),
): SheetDetent {
  return visibleHeight > (half + containerHeight) / 2 ? "full" : "half";
}

export interface SheetScrimDismissInput {
  readonly phase: "pointerdown" | "click";
  readonly coarsePointer: boolean;
  readonly open: boolean;
  readonly onScrim: boolean;
  /** True when the press began inside the sheet panel rather than on the scrim. */
  readonly startedInsideSheet: boolean;
}

/**
 * Decides whether a scrim event should dismiss `BottomSheet`.
 *
 * On desktop (`coarsePointer: false`), pressing the scrim dismisses immediately
 * on `pointerdown` as before. On touch (`coarsePointer: true`), dismissing on
 * `pointerdown` lets the closing scrim go `pointer-events-none` before finger
 * lift, so WebKit delivers the trailing `click` straight to the book text
 * underneath; waiting for `click` consumes the tap on the scrim itself.
 */
export function shouldDismissSheetOnScrimEvent({
  phase,
  coarsePointer,
  open,
  onScrim,
  startedInsideSheet,
}: SheetScrimDismissInput): boolean {
  if (!open || !onScrim) return false;
  if (!coarsePointer) return phase === "pointerdown";
  return phase === "click" && !startedInsideSheet;
}

export interface SheetCloseShieldInput {
  readonly coarsePointer: boolean;
  readonly closing: boolean;
  /** True while a touch that began during `closing` has not finished its `click`. */
  readonly shieldHolding: boolean;
}

/**
 * On coarse pointers, keeps a transparent tap shield over the viewport while
 * the sheet animates out (and until any press started mid-exit finishes) so no
 * tap during dismissal falls through to the reader underneath. Fine pointers
 * keep non-blocking exits unchanged.
 */
export function shouldShowSheetCloseShield({
  coarsePointer,
  closing,
  shieldHolding,
}: SheetCloseShieldInput): boolean {
  return coarsePointer && (closing || shieldHolding);
}
