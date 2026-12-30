/**
 * Bottom sheet with unified compositor-spring entrance/exit/settle and
 * `scrollTop === 0` content scroll-to-dismiss handoff.
 *
 * Scroll-to-dismiss handoff draws on `Temzasse/react-modal-sheet`
 * (MIT License, Copyright (c) 2020 Teemu Taskula,
 * https://github.com/Temzasse/react-modal-sheet).
 */
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal, flushSync } from "react-dom";
import { useKeyLayer } from "../use-key-layer";
import { focusFirstElement, trapTabKey } from "../focus-trap";
import { COMPOSITOR_TIMING, prefersReducedMotion } from "../motion";
import { presencePortal } from "../presence";
import {
  createScrollHandoff,
  FULL_TOP_GAP,
  HALF_FRACTION,
  halfStopHeight,
  resolveSheetRelease,
  resolveSheetSurface,
  SHEET_ENTER_SPRING_OMEGA,
  SHEET_EXIT_SPRING_OMEGA,
  sheetDetentZone,
  sheetDragGeometry,
  sheetRecedeProgress,
  sheetSpringVelocity,
  shouldDismissSheetOnScrimEvent,
  shouldShowSheetCloseShield,
  stepScrollHandoff,
  type ScrollHandoffState,
  type SheetDetent,
  type SheetDragSource,
} from "./bottom-sheet-drag";
import { triggerHaptic } from "../../services/haptics";
import { platform } from "../../services/platform";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import { runCompositorSpring, type CompositorSpring, type SpringTrack } from "../compositor-spring";
import { setSheetRecede, SheetHostContext } from "./sheet-recede";

interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  /** Heading above the option list. Omitted entirely when the caller has no good title text — see `Select`. */
  title?: string;
  /** Second, muted line under the title. */
  description?: string;
  /**
   * Off for a caller that already traps focus on its own root — the learning
   * card does, on the wrapper it puts `tabIndex={-1}` on. Two traps over one
   * dialog is not twice as safe: this one listens on `document` in the capture
   * phase, so it would eat the Escape the caller's own listener is waiting for,
   * and Tab would be answered by whichever trap ran first.
   */
  manageFocus?: boolean;
  /**
   * Off when the children own their scrolling. The default single scroll
   * region is right for a list of options; a card with its own sticky header
   * and internal panes needs the height handed to it instead.
   */
  scroll?: boolean;
  /**
   * Two heights instead of "as tall as the content": about half the screen and
   * nearly all of it. The grabber drags between them, and below half closes.
   * For panels that are a place to work (the reader's assistant, contents,
   * notes) rather than a list to pick one thing from.
   */
  detents?: boolean;
  /** Where a detented sheet opens. */
  initialDetent?: SheetDetent;
  /**
   * Render where it is declared instead of portaling to `document.body`. The
   * reader sets its theme as CSS variables on its own shell, and a sheet
   * portaled past that shell would wear the app's colours over the book's.
   * When the screen provides a `SheetHostContext` box (the reader does), the
   * sheet goes there: still inside the shell, but outside the page that
   * recedes behind it.
   */
  inline?: boolean;
  /**
   * Stay mounted (hidden) while closed, so whatever the children hold — a
   * scroll position, search results, a half-typed question — is still there
   * the next time the sheet opens.
   */
  keepMounted?: boolean;
  /** The dialog element itself, for callers that layer their own Escape handling against it. */
  sheetRef?: (node: HTMLDivElement | null) => void;
  children: ReactNode;
}


/**
 * A sheet that rises from the bottom edge: the touch presentation for pickers
 * that are a dropdown (`OptionMenu`) under a mouse — see `Select` — and for
 * anything else that is a floating box on a desktop and has nowhere to float
 * on a phone. Scrim + sheet, portaled to `document.body` the same way every
 * other dialog in the app is (`ConfirmDialog`, `DensityHelpDialog`): there is
 * no shared portal-root component to route through, just
 * `createPortal(..., document.body)` called at the point of use.
 *
 * Everything a sheet looks like — the scrim, the corner radius, the grabber,
 * the height ceiling, the layer it sits on, how it moves — lives here and only
 * here. What callers genuinely differ on (focus, scrolling, one height or two,
 * where it mounts) are props rather than a second copy of this file: sheets
 * that disagree about their own geometry are sheets a reader can tell apart,
 * which is the one thing they must never be.
 */
export default function BottomSheet({
  open,
  onClose,
  title,
  description,
  manageFocus = true,
  scroll = true,
  detents = false,
  initialDetent = "half",
  inline = false,
  keepMounted = false,
  sheetRef: sheetRefProp,
  children,
}: BottomSheetProps) {
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrimRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();
  const host = useContext(SheetHostContext);
  const coarsePointer = useCoarsePointer();

  // `present`: in the DOM and visible (open, or still falling away).
  // `raised`: drives `.motion-recede` on the page behind a detented sheet; the
  // sheet itself and its scrim run on `runCompositorSpring`.
  const [present, setPresent] = useState(open);
  const [raised, setRaised] = useState(false);
  const [detent, setDetent] = useState<SheetDetent>(initialDetent);
  // One of the sheet's own fields has focus, which raises the half stop.
  // State, not `:has()`: Safari 15 has no such selector.
  const [typing, setTyping] = useState(false);
  // On coarse pointers, a press that started on the close shield outlives the
  // exit animation until its `click` lands (or a short cap), so a late finger-up
  // cannot fall through to the page underneath.
  const [shieldHolding, setShieldHolding] = useState(false);
  const shieldReleaseTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const scrimPressStartedInsideRef = useRef(false);
  const clearShieldTimer = () => {
    if (shieldReleaseTimerRef.current !== null) {
      window.clearTimeout(shieldReleaseTimerRef.current);
      shieldReleaseTimerRef.current = null;
    }
  };
  const clearExitTimer = () => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  };
  const scheduleShieldRelease = (delayMs: number) => {
    clearShieldTimer();
    shieldReleaseTimerRef.current = window.setTimeout(() => {
      shieldReleaseTimerRef.current = null;
      setShieldHolding(false);
    }, delayMs);
  };
  // The stop the sheet is at or settling to (ahead of `detent` while a settle
  // toward a lower stop is still running).
  const detentRef = useRef<SheetDetent>(initialDetent);
  // The live drag, kept out of React so a pointermove/touchmove re-renders
  // nothing: where the finger started and how far it has come (px, down
  // positive), and how much of the sheet showed when it started so a drag never
  // jumps. While a finger is down the sheet is `height` tall (the tallest it
  // can get, for a detented sheet) and only its `translateY` follows the finger.
  const dragRef = useRef<SheetDrag | null>(null);
  const settleRef = useRef<CompositorSpring | null>(null);
  const motionRef = useRef<CompositorSpring | null>(null);
  const exitHintRef = useRef<SheetExitHint | null>(null);
  const prevAnimatedOpenRef = useRef(false);
  const dragDetentZoneRef = useRef<SheetDetent | null>(null);
  const handoffRef = useRef<SheetScrollHandoff | null>(null);
  const [recedeOwner] = useState(() => ({}));

  /** Puts the sheet back at its resting stop with no drag height or offset. */
  const clearDragStyle = (el: HTMLElement) => {
    el.style.height = "";
    el.style.transform = "translate3d(0, 0px, 0)";
  };

  const startDrag = (clientY: number, timeStamp: number, source: SheetDragSource): boolean => {
    const el = sheetRef.current;
    if (!open || !el) return false;
    // A finger landing mid-entrance or mid-settle catches the sheet where it is drawn.
    motionRef.current?.stop();
    motionRef.current = null;
    settleRef.current?.stop();
    settleRef.current = null;
    if (scrimRef.current) scrimRef.current.style.opacity = "1";
    const scrimRect = scrimRef.current?.getBoundingClientRect();
    const container = scrimRect?.height ?? window.innerHeight;
    const scrimBottom = scrimRect?.bottom ?? window.innerHeight;
    const rect = el.getBoundingClientRect();
    const startHeight = Math.max(0, scrimBottom - rect.top);
    // Read afresh: a focused field taken off the page sends no blur.
    const typingNow = typingIn(el);
    setTyping(typingNow);
    const half = halfStopHeight(container, typingNow);
    dragDetentZoneRef.current = detents ? sheetDetentZone(startHeight, container, half) : null;
    // The tallest the drag can make it, laid out once now; the finger then
    // moves only `translateY` (no layout per frame).
    const height = detents ? Math.max(startHeight, container - FULL_TOP_GAP) : rect.height;
    if (detents) el.style.height = `${height}px`;
    el.style.transform = `translate3d(0, ${height - startHeight}px, 0)`;
    dragRef.current = {
      source,
      startY: clientY,
      startHeight,
      container,
      half,
      height,
      dy: 0,
      lastY: clientY,
      lastT: timeStamp,
      velocity: 0,
      active: true,
    };
    return true;
  };

  const moveDrag = (clientY: number, timeStamp: number) => {
    const drag = dragRef.current;
    const el = sheetRef.current;
    if (!drag?.active || !el) return;
    const dt = Math.max(1, timeStamp - drag.lastT);
    drag.dy = clientY - drag.startY;
    drag.velocity = (clientY - drag.lastY) / dt;
    drag.lastY = clientY;
    drag.lastT = timeStamp;
    const geometry = sheetDragGeometry(drag, detents);
    const visibleHeight = geometry.height - geometry.shift;
    el.style.transform = `translate3d(0, ${drag.height - visibleHeight}px, 0)`;
    if (detents) {
      const nextZone = sheetDetentZone(visibleHeight, drag.container, drag.half);
      if (dragDetentZoneRef.current !== null && nextZone !== dragDetentZoneRef.current) {
        dragDetentZoneRef.current = nextZone;
        triggerHaptic("select");
      }
      setSheetRecede(recedeOwner, {
        progress: sheetRecedeProgress(detentRef.current, { startHeight: drag.startHeight, visibleHeight }),
        dragging: true,
      });
    }
  };

  const endDrag = () => {
    const drag = dragRef.current;
    const el = sheetRef.current;
    if (!drag?.active || !el) return;
    drag.active = false;
    const startDetent = detentRef.current;
    const outcome = resolveSheetRelease({
      detents,
      detent: startDetent,
      startHeight: drag.startHeight,
      dy: drag.dy,
      velocity: drag.velocity,
      containerHeight: drag.container,
      half: drag.half,
      allowExpand: drag.source === "handle",
    });
    const lastZone = dragDetentZoneRef.current;
    dragDetentZoneRef.current = null;
    const geometry = sheetDragGeometry(drag, detents);
    const visibleHeight = geometry.height - geometry.shift;
    if (outcome === "close") {
      // Carry the release position & downward speed into the exit compositor spring.
      exitHintRef.current = {
        fromY: drag.height - visibleHeight,
        toY: drag.height,
        velocity: Math.max(0, drag.velocity),
      };
      dragRef.current = null;
      if (detents) setSheetRecede(recedeOwner, { progress: 0, dragging: false });
      onClose();
      return;
    }
    if (detents && outcome !== startDetent && lastZone === startDetent) triggerHaptic("select");
    detentRef.current = outcome;
    if (detents) setSheetRecede(recedeOwner, { progress: sheetRecedeProgress(outcome), dragging: false });

    // Settle on the phone spring from the release speed, on the compositor.
    // Growing (or staying): take the stop's height now and spring up from
    // where the finger left the top edge. Shrinking: keep the tall box until
    // the top edge has landed, then take the stop's height in one frame.
    const halfHeight = drag.half;
    const shrinking = detents && outcome === "half" && visibleHeight > halfHeight;
    let fromY: number;
    let toY: number;
    if (shrinking) {
      fromY = drag.height - visibleHeight;
      toY = drag.height - halfHeight;
    } else {
      flushSync(() => setDetent(outcome));
      el.style.height = "";
      // Where the top edge rests at the new stop: its box now, less the drag offset still applied.
      const restTop = el.getBoundingClientRect().top - (drag.height - visibleHeight);
      const scrimBottom = scrimRef.current?.getBoundingClientRect().bottom ?? window.innerHeight;
      fromY = Math.max(0, scrimBottom - visibleHeight - restTop);
      toY = 0;
    }
    const travel = toY - fromY;
    const settle = runCompositorSpring({
      tracks: [{ el, frame: (p) => ({ transform: `translate3d(0, ${Math.round((fromY + travel * p) * 100) / 100}px, 0)` }) }],
      from: 0,
      to: 1,
      velocity: sheetSpringVelocity(drag.velocity, travel),
      omega: SHEET_ENTER_SPRING_OMEGA,
      onFinish: () => {
        settleRef.current = null;
        if (shrinking) flushSync(() => setDetent(outcome));
        clearDragStyle(el);
        if (dragRef.current === drag) dragRef.current = null;
      },
    });
    settleRef.current = settle.running() ? settle : null;
  };

  const dragActionsRef = useRef({ startDrag, moveDrag, endDrag });
  useLayoutEffect(() => {
    dragActionsRef.current = { startDrag, moveDrag, endDrag };
  });

  useLayoutEffect(() => {
    scrimPressStartedInsideRef.current = false;
    if (open) {
      clearExitTimer();
      clearShieldTimer();
      setShieldHolding(false);
      if (!present) {
        setDetent(initialDetent);
        detentRef.current = initialDetent;
        setPresent(true);
        return;
      }
      if (prevAnimatedOpenRef.current) return;
      prevAnimatedOpenRef.current = true;
      setDetent(initialDetent);
      detentRef.current = initialDetent;
      dragRef.current = null;
      exitHintRef.current = null;

      const el = sheetRef.current;
      const scrim = scrimRef.current;
      const wasAnimating = Boolean(motionRef.current?.running());
      motionRef.current?.stop();
      motionRef.current = null;
      settleRef.current?.stop();
      settleRef.current = null;
      // A drag that closed a kept-mounted sheet left its tall drag height inline.
      el?.style.removeProperty("height");

      if (prefersReducedMotion()) {
        if (el) el.style.transform = "translate3d(0, 0px, 0)";
        if (scrim) scrim.style.opacity = "1";
        setRaised(true);
        return;
      }

      if (el && typeof el.animate === "function") {
        const scrimRect = scrim?.getBoundingClientRect();
        const scrimBottom = scrimRect?.bottom ?? window.innerHeight;
        const rect = el.getBoundingClientRect();
        const boxHeight = rect.height || el.offsetHeight || window.innerHeight * HALF_FRACTION;
        const fromY = wasAnimating
          ? Math.max(0, rect.top - (scrimBottom - boxHeight))
          : boxHeight;
        const curOpacity = scrim ? Number.parseFloat(scrim.style.opacity) : 0;
        const fromOpacity = wasAnimating && Number.isFinite(curOpacity)
          ? Math.min(1, Math.max(0, curOpacity))
          : 0;
        const tracks: SpringTrack[] = [
          {
            el,
            frame: (p) => ({ transform: `translate3d(0, ${Math.round(fromY * (1 - p) * 100) / 100}px, 0)` }),
          },
        ];
        if (scrim) {
          tracks.push({
            el: scrim,
            frame: (p) => ({ opacity: Math.min(1, Math.max(0, Math.round((fromOpacity + (1 - fromOpacity) * p) * 1000) / 1000)) }),
          });
        }
        const spring = runCompositorSpring({
          tracks,
          from: 0,
          to: 1,
          velocity: 0,
          omega: SHEET_ENTER_SPRING_OMEGA,
          onFinish: () => {
            if (motionRef.current === spring) motionRef.current = null;
            el.style.transform = "translate3d(0, 0px, 0)";
            if (scrim) scrim.style.opacity = "1";
          },
        });
        motionRef.current = spring.running() ? spring : null;
      } else {
        if (el) el.style.transform = "translate3d(0, 0px, 0)";
        if (scrim) scrim.style.opacity = "1";
      }

      let innerFrame = 0;
      const outerFrame = requestAnimationFrame(() => {
        innerFrame = requestAnimationFrame(() => setRaised(true));
      });
      return () => {
        cancelAnimationFrame(outerFrame);
        cancelAnimationFrame(innerFrame);
      };
    }

    if (!present || !prevAnimatedOpenRef.current) return;
    prevAnimatedOpenRef.current = false;
    setRaised(false);
    dragRef.current = null;
    handoffRef.current = null;

    const el = sheetRef.current;
    const scrim = scrimRef.current;
    settleRef.current?.stop();
    settleRef.current = null;
    motionRef.current?.stop();
    motionRef.current = null;
    const exitHint = exitHintRef.current;
    exitHintRef.current = null;

    if (prefersReducedMotion()) {
      el?.style.removeProperty("height");
      setPresent(false);
      return;
    }

    if (el && typeof el.animate === "function") {
      const scrimRect = scrim?.getBoundingClientRect();
      const scrimBottom = scrimRect?.bottom ?? window.innerHeight;
      const rect = el.getBoundingClientRect();
      const boxHeight = rect.height || el.offsetHeight || window.innerHeight * HALF_FRACTION;
      const visibleHeight = Math.max(0, scrimBottom - rect.top);
      const fromY = exitHint ? exitHint.fromY : Math.max(0, boxHeight - visibleHeight);
      const toY = exitHint ? exitHint.toY : Math.max(boxHeight, fromY + visibleHeight);
      const travel = toY - fromY;
      if (travel <= 0.5) {
        el.style.removeProperty("height");
        setPresent(false);
        return;
      }
      const curOpacity = scrim ? Number.parseFloat(scrim.style.opacity) : 1;
      const fromOpacity = Number.isFinite(curOpacity) ? Math.min(1, Math.max(0, curOpacity)) : 1;
      const tracks: SpringTrack[] = [
        {
          el,
          frame: (p) => ({ transform: `translate3d(0, ${Math.round((fromY + travel * p) * 100) / 100}px, 0)` }),
        },
      ];
      if (scrim) {
        tracks.push({
          el: scrim,
          frame: (p) => ({ opacity: Math.min(1, Math.max(0, Math.round(fromOpacity * (1 - p) * 1000) / 1000)) }),
        });
      }
      const spring = runCompositorSpring({
        tracks,
        from: 0,
        to: 1,
        velocity: exitHint ? sheetSpringVelocity(exitHint.velocity, travel) : 0,
        omega: SHEET_EXIT_SPRING_OMEGA,
        onFinish: () => {
          if (motionRef.current === spring) motionRef.current = null;
          el.style.removeProperty("height");
          setPresent(false);
        },
      });
      motionRef.current = spring.running() ? spring : null;
      return;
    }

    clearExitTimer();
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      setPresent(false);
    }, COMPOSITOR_TIMING.sheetExitMs);
  }, [open, present, initialDetent]);

  // Capture the trigger on open and hand focus back to it on close, the same
  // shape as ReaderExportDialog's openerRef — a cleanup function fires on both
  // unmount and on the next run of this effect, which for a boolean dependency
  // means exactly "when `open` goes back to false".
  useEffect(() => {
    if (!open || !manageFocus) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstElement(sheetRef.current);
    return () => openerRef.current?.focus();
  }, [open, manageFocus]);

  // A layer of its own (layer-stack.ts), like OptionMenu: Escape dismisses
  // the sheet and goes no further; Tab stays inside it.
  useKeyLayer(open && manageFocus, {
    onEscape: onClose,
    onTab: (event) => trapTabKey(event, sheetRef.current),
  });

  // Content scroll-to-dismiss handoff: attached only to the sheet's own body
  // container while open, with an O(1) fast path whenever `scrollTop > 0` so
  // long lists scroll natively at full frame rate without calling `preventDefault()`.
  useEffect(() => {
    const body = bodyRef.current;
    if (!open || !present || !body || typeof body.addEventListener !== "function") return;

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        handoffRef.current = null;
        return;
      }
      const touch = event.touches[0];
      const blocked = isBlockedSheetDragTarget(event.target);
      const scrollers = blocked ? [] : collectVerticalScrollers(event.target, body);
      handoffRef.current = {
        scrollers,
        state: createScrollHandoff(touch.clientX, touch.clientY, maxScrollTop(scrollers), blocked),
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const handoff = handoffRef.current;
      if (!handoff || event.touches.length !== 1) return;
      const { state, scrollers } = handoff;
      if (state.phase === "blocked" || state.phase === "horizontal") return;
      const touch = event.touches[0];
      const scrollTop = state.phase === "dragging" ? 0 : maxScrollTop(scrollers);
      const step = stepScrollHandoff(state, touch.clientX, touch.clientY, scrollTop);
      if (step.action === "pass") return;
      if (event.cancelable) event.preventDefault();
      if (step.action === "engage") {
        if (!dragActionsRef.current.startDrag(step.anchorY, event.timeStamp, "content")) {
          state.phase = "blocked";
          return;
        }
      }
      dragActionsRef.current.moveDrag(touch.clientY, event.timeStamp);
    };

    const onTouchEnd = () => {
      const handoff = handoffRef.current;
      handoffRef.current = null;
      if (handoff?.state.phase === "dragging") {
        dragActionsRef.current.endDrag();
      }
    };

    body.addEventListener("touchstart", onTouchStart, { passive: true });
    body.addEventListener("touchmove", onTouchMove, { passive: false });
    body.addEventListener("touchend", onTouchEnd, { passive: true });
    body.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      body.removeEventListener("touchstart", onTouchStart);
      body.removeEventListener("touchmove", onTouchMove);
      body.removeEventListener("touchend", onTouchEnd);
      body.removeEventListener("touchcancel", onTouchEnd);
      handoffRef.current = null;
    };
  }, [open, present]);

  // A detented sheet is a place to work, and the page behind it steps back
  // (`.motion-recede`): by how far the sheet has risen. At rest React reports
  // the stop; while a finger drags, the pointer/touch handlers report it directly.
  // Pickers (no detents) leave the page where it is.
  const recede = !detents || !present ? null : { progress: !raised ? 0 : sheetRecedeProgress(detent) };
  const recedeProgress = recede?.progress;
  useLayoutEffect(() => {
    if (recedeProgress === undefined) return;
    setSheetRecede(recedeOwner, { progress: recedeProgress, dragging: false });
  }, [recedeOwner, recedeProgress]);
  useEffect(() => () => {
    settleRef.current?.stop();
    settleRef.current = null;
    motionRef.current?.stop();
    motionRef.current = null;
    clearExitTimer();
    clearShieldTimer();
  }, []);
  const receding = recede !== null;
  useEffect(() => {
    if (!receding) return;
    return () => setSheetRecede(recedeOwner, null);
  }, [recedeOwner, receding]);

  if (!present && !keepMounted && !shieldHolding) return null;

  const visible = open || present;

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || (event.pointerType === "mouse" && event.button !== 0)) return;
    if (!startDrag(event.clientY, event.timeStamp, "handle")) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer tracks; the drag still works while
      // the finger stays on the handle.
    }
  };
  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    moveDrag(event.clientY, event.timeStamp);
  };
  const handlePointerEnd = () => {
    endDrag();
  };

  const closing = !open && present;
  const showCloseShield = shouldShowSheetCloseShield({ coarsePointer, closing, shieldHolding });
  const allowReaderFrost = typeof document !== "undefined"
    && document.documentElement?.dataset?.nativeChrome === "true";
  const surfaceKind = resolveSheetSurface({
    inline,
    inReaderHost: host !== null,
    allowReaderFrost,
  });
  // The floor while a field has focus is `halfStopHeight`; keep the two alike.
  const heightClass = detents
    ? detent === "full"
      ? "h-[calc(100%-var(--spacing-safe-top)-12px)]"
      : typing ? "h-[55%] min-h-[min(232px,calc(100%-12px))]" : "h-[55%]"
    : "max-h-[85vh]";
  // At the tall stop on a Mac the window's traffic lights lie over the sheet's
  // top left corner, so its title starts under their row: 24px = the gap above
  // the sheet (12), the handle's top padding (8) and the grabber (4). It glides
  // there, because the stop changes in one step when a drag ends. (A sheet
  // without a title brings its own header, which already stands clear.)
  const clearsLights = detents && platform.hasTitleBarInset;
  const titleTop = clearsLights && detent === "full" ? "pt-[max(8px,calc(var(--spacing-titlebar)-24px))]" : "pt-2";
  const titleGlide = clearsLights
    ? " transition-[padding] duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] motion-reduce:transition-none"
    : "";
  const scrimStyle = visible ? { backfaceVisibility: "hidden" as const } : undefined;
  // Entrance, exit, drag, and detent settles all write `transform` directly on
  // `sheetRef` (compositor-only `translate3d`), so React re-renders mid-gesture
  // never clobber live drag or spring frames.
  const sheetStyle = { backfaceVisibility: "hidden" as const };

  const sheet = (
    <div
      ref={scrimRef}
      inert={closing}
      style={scrimStyle}
      className={visible
        ? `fixed inset-0 z-(--layer-popover) bg-overlay ${closing ? "pointer-events-none" : ""} ${coarsePointer && open ? "cursor-pointer" : ""}`
        : "hidden"}
      onPointerDown={(event) => {
        if (!open) return;
        const onScrim = event.target === event.currentTarget;
        if (coarsePointer) {
          scrimPressStartedInsideRef.current = !onScrim;
          return;
        }
        if (shouldDismissSheetOnScrimEvent({
          phase: "pointerdown",
          coarsePointer,
          open,
          onScrim,
          startedInsideSheet: false,
        })) {
          onClose();
        }
      }}
      onPointerCancel={() => {
        scrimPressStartedInsideRef.current = false;
      }}
      onClick={(event) => {
        if (!coarsePointer || !open) return;
        const startedInsideSheet = scrimPressStartedInsideRef.current;
        scrimPressStartedInsideRef.current = false;
        if (shouldDismissSheetOnScrimEvent({
          phase: "click",
          coarsePointer,
          open,
          onScrim: event.target === event.currentTarget,
          startedInsideSheet,
        })) {
          event.stopPropagation();
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={(node) => {
          sheetRef.current = node;
          sheetRefProp?.(node);
        }}
        // A kept-mounted sheet that is closed is not a dialog: other layers
        // look for `[role="dialog"][aria-modal="true"]` to decide whether
        // something sits above them (ReaderSettings' Escape, for one).
        role={visible ? "dialog" : undefined}
        aria-modal={visible || undefined}
        aria-labelledby={title ? titleId : undefined}
        aria-describedby={description ? descriptionId : undefined}
        data-sheet-detent={detents ? detent : undefined}
        data-sheet-surface={surfaceKind}
        // Stops a tap inside the sheet from reading as an outside click to an
        // ancestor popover it happens to be portaled past (e.g. ReaderSettings) —
        // the same defensive stopPropagation OptionMenu uses for the same reason,
        // now on `pointerdown` to match what those ancestors listen for.
        onPointerDown={(event) => {
          event.stopPropagation();
          if (coarsePointer) scrimPressStartedInsideRef.current = true;
        }}
        onFocus={(event) => setTyping(typingIn(event.currentTarget))}
        onBlur={(event) => setTyping(typingIn(event.currentTarget))}
        style={sheetStyle}
        className={`absolute inset-x-0 bottom-0 flex ${heightClass} flex-col rounded-t-[20px] ${
          surfaceKind === "solid" ? "bg-bg-surface shadow-context" : "sheet-frosted"
        } motion-reduce:transition-none${
          scroll ? "" : " overflow-hidden pb-[calc(var(--spacing-safe-bottom)+8px)]"
        }`}
      >
        {/* The handle: grabber plus title, a strip tall enough to catch a
            thumb. `touch-none` so the browser hands the vertical drag to us
            instead of scrolling the page behind the sheet. */}
        <div
          data-sheet-handle
          className="shrink-0 cursor-grab touch-none select-none pt-2 active:cursor-grabbing"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        >
          <div className="mx-auto h-1 w-[38px] rounded-full bg-border" aria-hidden="true" />
          {title ? (
            <h2 id={titleId} className={`px-[18px] pb-1 ${titleTop} text-subhead font-semibold tracking-[-0.2px] text-text-primary${titleGlide}`}>
              {title}
            </h2>
          ) : (
            <div className="h-2" aria-hidden="true" />
          )}
        </div>
        {description && (
          <p id={descriptionId} className="shrink-0 px-[18px] pb-2.5 text-body leading-[1.6] text-text-muted">
            {description}
          </p>
        )}
        <div
          ref={bodyRef}
          data-sheet-body=""
          className={
            scroll
              ? "min-h-0 overflow-y-auto overscroll-contain pb-[calc(var(--spacing-safe-bottom)+8px)]"
              : "flex min-h-0 flex-1 flex-col"
          }
        >
          {children}
        </div>
      </div>
    </div>
  );

  const closeShield = showCloseShield ? (
    <div
      aria-hidden="true"
      data-sheet-close-shield=""
      className="fixed inset-0 z-(--layer-popover) cursor-pointer touch-none"
      onTouchStart={(event) => event.stopPropagation()}
      onTouchEnd={(event) => event.stopPropagation()}
      onPointerDown={(event) => {
        event.stopPropagation();
        event.preventDefault();
        setShieldHolding(true);
        scheduleShieldRelease(400);
      }}
      onPointerUp={(event) => {
        event.stopPropagation();
        event.preventDefault();
        scheduleShieldRelease(80);
      }}
      onPointerCancel={(event) => {
        event.stopPropagation();
        event.preventDefault();
        scheduleShieldRelease(0);
      }}
      onClick={(event) => {
        event.stopPropagation();
        event.preventDefault();
        clearShieldTimer();
        setShieldHolding(false);
      }}
    />
  ) : null;

  const content = closeShield ? (
    <>
      {sheet}
      {closeShield}
    </>
  ) : sheet;

  if (!inline) return createPortal(content, document.body);
  return host ? presencePortal(content, host) : content;
}

const SHEET_NO_DRAG_SELECTOR = 'input[type="range"], [role="slider"], [data-sheet-no-drag]';

function isBlockedSheetDragTarget(target: EventTarget | null): boolean {
  const node = target && typeof (target as Node).nodeType === "number"
    ? ((target as Node).nodeType === 1 ? (target as HTMLElement) : (target as Node).parentElement)
    : null;
  return Boolean(node && typeof node.closest === "function" && node.closest(SHEET_NO_DRAG_SELECTOR));
}

function isVerticallyScrollable(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  if (typeof getComputedStyle !== "function") return true;
  const overflowY = getComputedStyle(el).overflowY;
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

function collectVerticalScrollers(target: EventTarget | null, boundary: HTMLElement): HTMLElement[] {
  const scrollers: HTMLElement[] = [];
  let node = target && typeof (target as Node).nodeType === "number"
    ? ((target as Node).nodeType === 1 ? (target as HTMLElement) : (target as Node).parentElement)
    : null;
  while (node) {
    if (isVerticallyScrollable(node)) scrollers.push(node);
    if (node === boundary) break;
    node = node.parentElement;
  }
  return scrollers;
}

function maxScrollTop(scrollers: readonly HTMLElement[]): number {
  let top = 0;
  for (let i = 0; i < scrollers.length; i += 1) {
    if (scrollers[i].scrollTop > top) top = scrollers[i].scrollTop;
  }
  return top;
}

interface SheetScrollHandoff {
  readonly scrollers: HTMLElement[];
  readonly state: ScrollHandoffState;
}

interface SheetExitHint {
  readonly fromY: number;
  readonly toY: number;
  /** px/ms, down positive. */
  readonly velocity: number;
}

/** Whether one of the sheet's own text fields has focus, so a keyboard may be up. */
function typingIn(sheet: HTMLElement): boolean {
  const field = document.activeElement;
  return /^(INPUT|TEXTAREA)$/.test(field?.tagName ?? "") && sheet.contains(field);
}

interface SheetDrag {
  readonly source: SheetDragSource;
  readonly startY: number;
  /** How much of the sheet showed above the bottom edge when the finger landed. */
  readonly startHeight: number;
  readonly container: number;
  /** The half stop, px, as the sheet rested when the drag began. */
  readonly half: number;
  /** The sheet's inline height for the drag (the tallest a detented drag can reach). */
  readonly height: number;
  dy: number;
  lastY: number;
  lastT: number;
  /** px/ms, down positive. */
  velocity: number;
  /** False once the finger has lifted (a settle may still be running). */
  active: boolean;
}
