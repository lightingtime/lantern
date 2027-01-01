import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight } from "./icons.ts";
import Block from "./ui/Block";
import { pushKeyLayer } from "./layer-stack";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import { avatarInitials } from "../utils/avatar-initials";
import { motionDuration, prefersReducedMotion } from "./motion";
import { LANGUAGE_OPTIONS } from "./settings/languageOptions";
import { isServicesViewAvailable, type ServicesView } from "./settings/services-views";
import {
  availableHomes,
  hasPaneList,
  homeEntry,
  SETTINGS_HOME_GROUPS,
  type SettingsHome,
  type SettingsPane,
} from "./settings/settings-sections";
import { platform } from "../services/platform";
import { getAllSettings } from "../hooks/useSettings";
import { applySettingsChange, listenForSettingsChanged } from "./settings-events";
import {
  openSettingsFromDrawer,
  preloadSettingsModal,
  registerSettingsDrawer,
  type DrawerRelayState,
} from "./settings-open";
import {
  DRAWER_EDGE_ZONE_PX,
  drawerDeskRightPadding,
  drawerDeskScrimOpacity,
  drawerDeskTransform,
  drawerStageTransform,
  drawerTravelWidth,
} from "./phone-drawer-motion";
import { runCompositorSpring, type CompositorSpring, type SpringTrack } from "./compositor-spring";
import {
  acquireDrawerDragging,
  HorizontalSwipeController,
  isSwipeIgnoredTarget,
  PHONE_SPRING_OMEGA,
  SWIPE_HORIZONTAL_DOMINANCE,
  SWIPE_STAGE_HORIZONTAL_DOMINANCE,
  type SwipePointInput,
} from "./phone-swipe-engine";
import {
  isNativeChromeActive,
  sendDrawerGestureMessage,
} from "../services/native-ios-chrome/core.ts";
import {
  drawerRelocatedWorkspace,
  getActiveWorkspaceFilter,
  subscribeActiveWorkspaceFilter,
} from "../services/native-ios-chrome/tab-bar.ts";
import { requestLibraryAction } from "./library-actions";
import { WORKSPACES } from "./workspaces";

interface PhoneDrawerProps {
  rootRef: RefObject<HTMLDivElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  userName: string;
}

interface DeskSummaryState {
  settings: Record<string, string>;
  modelsReady: boolean | null;
  syncOn: boolean | null;
}

const EDGE_ZONE_STYLE = { width: DRAWER_EDGE_ZONE_PX } as const;
const TOUCH_POINTER_SUPPRESS_MS = 400;

function isPaneAvailable(pane: SettingsPane): boolean {
  if (pane.section === "mcp") return platform.hasMcpIntegration;
  if (pane.section === "services" && pane.view) return isServicesViewAvailable(pane.view as ServicesView);
  return true;
}

/**
 * Scheme 1 「推页桌面 · 满屏接力」 — the phone's push-page settings drawer on Home.
 *
 * Swiping right from the left edge or anywhere on Home (outside horizontal
 * scrollers, inputs, sliders, or book-drag handles) — or tapping the Home
 * avatar button — pushes the Home stage right as a rounded 0.92× paper card,
 * revealing the `.settings-scope` Settings Desk underneath.
 *
 * 120Hz Compositor Architecture:
 * - Unified `HorizontalSwipeController` (`IDLE -> PENDING -> HORIZONTAL | VERTICAL`).
 *   Touch listeners on the Home root are all passive, so shelf scrolling never
 *   waits on JS; only the left-edge strip and the peeking-card close area (both
 *   `touch-action: none`) carry a non-passive `touchmove`.
 * - Initial `8px` slop is compensated (`originX = touch.clientX`) for a 0.0px
 *   first-frame glide; touching mid-settle catches the drawn `translate3d`
 *   position with zero jump.
 * - After release (or a tap) the closed-form critically-damped spring
 *   (`ω₀ = 28 rad/s`), seeded with the exponentially-weighted finger velocity,
 *   is sampled into Web Animations keyframes (`compositor-spring.ts`) so the
 *   settle runs on the compositor, not on a main-thread rAF loop.
 * - Reference-counted `data-drawer-dragging="true"` freezes background stage
 *   `backdrop-filter`, hover transitions, and hit-testing during drag/spring
 *   frames while mutating ONLY `transform: translate3d(...) scale(...)` and
 *   `opacity` with zero React `setState` per frame.
 */
const PhoneDrawer = memo(function PhoneDrawer({ rootRef, stageRef, userName }: PhoneDrawerProps) {
  const { t, i18n } = useTranslation();
  const deskRef = useRef<HTMLDivElement>(null);
  const deskInnerRef = useRef<HTMLDivElement>(null);
  const deskScrimRef = useRef<HTMLDivElement>(null);
  const edgeRef = useRef<HTMLDivElement>(null);
  const closeAreaRef = useRef<HTMLButtonElement>(null);

  const [open, setOpenState] = useState(false);
  const openRef = useRef(false);
  const [subPageOpen, setSubPageOpen] = useState(false);
  const subPageOpenRef = useRef(false);
  const [refreshTick, setRefreshTick] = useState(0);

  // Single batched summary state so all settings values settle in one commit
  // and real rows never flash into skeletons when the drawer opens.
  const [summary, setSummary] = useState<DeskSummaryState>({
    settings: {},
    modelsReady: null,
    syncOn: null,
  });

  const initialViewportWidth = typeof window !== "undefined" ? window.innerWidth : 393;
  const viewportWidthRef = useRef(initialViewportWidth);
  const travelRef = useRef(drawerTravelWidth(initialViewportWidth));
  const reducedMotionRef = useRef(prefersReducedMotion());
  const relayRef = useRef<DrawerRelayState>({ mode: "idle" });

  // Live compositor refs mutated on 120Hz frames with zero React renders.
  const liveFractionRef = useRef(0);
  const liveRelayProgressRef = useRef(0);
  const activeDomRef = useRef(false);
  const stageWillChangeRef = useRef(false);
  const stageInertRef = useRef(false);
  const closeInteractiveRef = useRef(false);
  const stageTransitionRef = useRef("");
  const deskScrimOpacityRef = useRef("0");
  const openerFocusRef = useRef<HTMLElement | null>(null);

  const settleRef = useRef<CompositorSpring | null>(null);
  const relaySettleRef = useRef<CompositorSpring | null>(null);
  const closeCleanupTimerRef = useRef<number | null>(null);
  const releaseDraggingRef = useRef<(() => void) | null>(null);
  const nativeGestureDirtyRef = useRef(false);

  const [swipe] = useState(() => new HorizontalSwipeController({ width: () => 1 }));

  const holdDraggingIsolation = useCallback(() => {
    if (!releaseDraggingRef.current) {
      releaseDraggingRef.current = acquireDrawerDragging();
    }
  }, []);

  const releaseDraggingIsolation = useCallback(() => {
    const release = releaseDraggingRef.current;
    if (release) {
      releaseDraggingRef.current = null;
      release();
    }
  }, []);

  /** Freezes any settle where it is drawn and records that position as live. */
  const stopSettles = useCallback(() => {
    const settle = settleRef.current;
    settleRef.current = null;
    if (settle?.running()) liveFractionRef.current = settle.stop();
    const relaySettle = relaySettleRef.current;
    relaySettleRef.current = null;
    if (relaySettle?.running()) liveRelayProgressRef.current = relaySettle.stop();
  }, []);

  const cancelAnimations = useCallback(() => {
    stopSettles();
    if (closeCleanupTimerRef.current !== null) {
      window.clearTimeout(closeCleanupTimerRef.current);
      closeCleanupTimerRef.current = null;
    }
  }, [stopSettles]);

  const setStageWillChange = useCallback((enabled: boolean) => {
    if (stageWillChangeRef.current === enabled) return;
    stageWillChangeRef.current = enabled;
    const stage = stageRef.current;
    if (stage) stage.style.willChange = enabled ? "transform" : "";
  }, [stageRef]);

  const setStageInert = useCallback((inert: boolean) => {
    if (stageInertRef.current === inert) return;
    stageInertRef.current = inert;
    const stage = stageRef.current;
    if (stage) stage.inert = inert;
  }, [stageRef]);

  const setCloseInteractive = useCallback((interactive: boolean) => {
    if (closeInteractiveRef.current === interactive) return;
    closeInteractiveRef.current = interactive;
    const closeArea = closeAreaRef.current;
    if (closeArea) closeArea.style.pointerEvents = interactive ? "auto" : "none";
  }, []);

  const setEdgeInteractive = useCallback((interactive: boolean) => {
    const edge = edgeRef.current;
    if (edge) edge.style.pointerEvents = interactive ? "auto" : "none";
  }, []);

  const commitOpenState = useCallback((nextOpen: boolean) => {
    if (openRef.current === nextOpen) return;
    openRef.current = nextOpen;
    setOpenState(nextOpen);
  }, []);

  const syncStaticLayoutMetrics = useCallback(() => {
    const vw = window.innerWidth || 393;
    const travel = drawerTravelWidth(vw);
    const reduced = reducedMotionRef.current;
    viewportWidthRef.current = vw;
    travelRef.current = travel;
    const deskInner = deskInnerRef.current;
    const closeArea = closeAreaRef.current;
    if (deskInner) {
      deskInner.style.paddingRight = reduced ? "16px" : `${drawerDeskRightPadding(vw)}px`;
    }
    if (closeArea) {
      closeArea.style.left = `${travel}px`;
      closeArea.dataset.reduced = reduced ? "true" : "false";
    }
  }, []);

  const resetDomToRest = useCallback(() => {
    cancelAnimations();
    releaseDraggingIsolation();
    if (isNativeChromeActive() && (nativeGestureDirtyRef.current || activeDomRef.current || openRef.current)) {
      nativeGestureDirtyRef.current = false;
      sendDrawerGestureMessage({ channel: "drawer", t: "cancel", to: 0 });
      sendDrawerGestureMessage({ channel: "drawer", t: "state", open: false });
    }
    activeDomRef.current = false;
    liveFractionRef.current = 0;
    liveRelayProgressRef.current = 0;
    relayRef.current = { mode: "idle" };
    stageWillChangeRef.current = false;
    stageInertRef.current = false;
    closeInteractiveRef.current = false;
    stageTransitionRef.current = "";
    deskScrimOpacityRef.current = "0";
    setEdgeInteractive(true);

    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    const closeArea = closeAreaRef.current;
    if (root) delete root.dataset.drawerActive;
    if (stage) {
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.willChange = "";
      stage.style.zIndex = "";
      stage.inert = false;
    }
    if (desk) {
      desk.style.visibility = "hidden";
      desk.style.transition = "";
      desk.style.opacity = "";
      desk.style.transform = "";
      desk.style.willChange = "";
      desk.style.zIndex = "";
      desk.style.width = "";
    }
    if (deskScrim) {
      deskScrim.style.transition = "";
      deskScrim.style.opacity = "0";
    }
    if (closeArea) {
      closeArea.style.pointerEvents = "none";
      closeArea.style.transition = "";
      closeArea.style.opacity = "0";
    }
  }, [cancelAnimations, releaseDraggingIsolation, rootRef, setEdgeInteractive, stageRef]);

  const ensureActiveDom = useCallback((reduced: boolean) => {
    const root = rootRef.current;
    const stage = stageRef.current;
    const desk = deskRef.current;
    if (!root || !stage || !desk) return;
    if (activeDomRef.current) return;
    activeDomRef.current = true;
    root.dataset.drawerActive = "true";
    desk.style.visibility = "visible";

    if (reduced) {
      stage.classList.remove("phone-drawer-stage-elevated");
      stage.style.transition = "";
      stage.style.transform = "";
      stage.style.transformOrigin = "";
      stage.style.willChange = "";
      stage.style.zIndex = "";
      desk.style.zIndex = "30";
      desk.style.width = `${travelRef.current}px`;
      desk.style.transform = "";
      return;
    }

    desk.style.zIndex = "0";
    desk.style.width = "";
    desk.style.opacity = "1";
    desk.style.transition = "none";
    stage.style.zIndex = "20";
    stage.style.transformOrigin = "left center";
    stage.style.transition = "none";
    stageTransitionRef.current = "none";
    stage.classList.add("phone-drawer-stage-elevated");
  }, [rootRef, stageRef]);

  const onOpenSettled = useCallback(() => {
    setStageWillChange(false);
    releaseDraggingIsolation();
    if (isNativeChromeActive() && openRef.current) {
      nativeGestureDirtyRef.current = true;
      sendDrawerGestureMessage({ channel: "drawer", t: "state", open: true });
    }
    const desk = deskRef.current;
    if (desk) desk.style.willChange = "";
    const deskActive = openRef.current && !subPageOpenRef.current && relayRef.current.mode === "idle";
    setStageInert(deskActive);
    setCloseInteractive(deskActive);
    setEdgeInteractive(!deskActive);
    if (deskActive) {
      // Defer chunk preload and focus measurement until after the opening spring
      // lands so neither parses JS nor calls getClientRects() mid-animation.
      preloadSettingsModal();
      if (desk && !desk.contains(document.activeElement)) {
        openerFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        focusFirstElement(desk);
      }
    }
  }, [releaseDraggingIsolation, setCloseInteractive, setEdgeInteractive, setStageInert, setStageWillChange]);

  /**
   * Hot path for drag & spring frames: mutates ONLY compositor properties
   * (`transform: translate3d(...) scale(...)` on stage/desk and `opacity` on
   * deskScrim). Zero layout reads/writes, zero `borderRadius`, zero `filter`.
   */
  const paintCompositorFrame = useCallback((fraction: number, relayProgress: number, moving: boolean) => {
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    const closeArea = closeAreaRef.current;
    if (!stage || !desk) return;

    const reduced = reducedMotionRef.current;
    ensureActiveDom(reduced);

    if (reduced) {
      desk.style.transition = moving ? "none" : "opacity var(--motion-instant) linear";
      desk.style.opacity = String(fraction);
      if (closeArea) {
        closeArea.style.transition = moving ? "none" : "opacity var(--motion-instant) linear";
        closeArea.style.opacity = String(fraction);
      }
      return;
    }

    setStageWillChange(moving);
    if (stageTransitionRef.current !== "none") {
      stageTransitionRef.current = "none";
      stage.style.transition = "none";
    }
    stage.style.transform = drawerStageTransform(fraction, relayProgress, viewportWidthRef.current, false);

    if (relayProgress > 0 || desk.style.transform !== "") {
      desk.style.transition = "none";
      desk.style.willChange = moving && relayProgress > 0 ? "transform" : "";
      desk.style.transform = drawerDeskTransform(fraction, relayProgress, false);
    }
    if (deskScrim) {
      const nextScrim = String(drawerDeskScrimOpacity(relayProgress, false));
      if (deskScrimOpacityRef.current !== nextScrim) {
        deskScrimOpacityRef.current = nextScrim;
        deskScrim.style.transition = "none";
        deskScrim.style.opacity = nextScrim;
      }
    }
  }, [ensureActiveDom, setStageWillChange, stageRef]);

  /**
   * The relay layers (Home card, desk, desk scrim) as compositor-spring tracks,
   * keyed on relay progress (0 = on the desk, 1 = sub-page full screen).
   */
  const relayTracks = useCallback((): SpringTrack[] => {
    const stage = stageRef.current;
    const desk = deskRef.current;
    const deskScrim = deskScrimRef.current;
    if (!stage || !desk || reducedMotionRef.current) return [];
    const vw = viewportWidthRef.current;
    // The scrim's inline opacity is about to change under the cache: repaint it next time.
    deskScrimOpacityRef.current = "";
    const tracks: SpringTrack[] = [
      { el: stage, frame: (p) => ({ transform: drawerStageTransform(1, p, vw, false) }) },
      { el: desk, frame: (p) => ({ transform: drawerDeskTransform(1, p, false) }) },
    ];
    if (deskScrim) tracks.push({ el: deskScrim, frame: (p) => ({ opacity: drawerDeskScrimOpacity(p, false) }) });
    return tracks;
  }, [stageRef]);

  const paintRelay = useCallback((relay: DrawerRelayState) => {
    const stage = stageRef.current;
    const desk = deskRef.current;
    if (!stage || !desk) return;

    const reduced = reducedMotionRef.current;
    if (reduced) {
      if (relay.mode === "idle") {
        const deskOnTop = openRef.current && !subPageOpenRef.current;
        setStageInert(deskOnTop);
        setCloseInteractive(deskOnTop);
        setEdgeInteractive(!deskOnTop);
      } else {
        setStageInert(false);
        setCloseInteractive(false);
      }
      return;
    }

    stopSettles();

    liveFractionRef.current = 1;
    ensureActiveDom(false);

    if (relay.mode === "dragging") {
      holdDraggingIsolation();
      const progress = Math.max(0, Math.min(1, 1 - relay.fraction));
      liveRelayProgressRef.current = progress;
      paintCompositorFrame(1, progress, true);
      setStageInert(false);
      setCloseInteractive(false);
      return;
    }

    const targetProgress = relay.mode === "pushed" ? 1 : 0;
    const shouldAnimate =
      (relay.mode === "pushed" || relay.mode === "returning") &&
      Boolean(relay.animate) &&
      Math.abs(liveRelayProgressRef.current - targetProgress) > 0.001;

    if (!shouldAnimate) {
      liveRelayProgressRef.current = targetProgress;
      paintCompositorFrame(1, targetProgress, false);
      desk.style.willChange = "";
      releaseDraggingIsolation();
      const deskOnTop = openRef.current && !subPageOpenRef.current && relay.mode === "idle";
      setStageInert(deskOnTop);
      setCloseInteractive(deskOnTop);
      setEdgeInteractive(!deskOnTop);
      return;
    }

    holdDraggingIsolation();
    setStageInert(false);
    setCloseInteractive(false);

    const pos = liveRelayProgressRef.current;
    paintCompositorFrame(1, pos, true);
    const settle = runCompositorSpring({
      tracks: relayTracks(),
      from: pos,
      to: targetProgress,
      reducedMotion: false,
      onFinish: () => {
        relaySettleRef.current = null;
        liveRelayProgressRef.current = targetProgress;
        paintCompositorFrame(1, targetProgress, false);
        desk.style.willChange = "";
        releaseDraggingIsolation();
        const deskOnTop = openRef.current && !subPageOpenRef.current && relayRef.current.mode === "idle";
        setStageInert(deskOnTop);
        setCloseInteractive(deskOnTop);
        setEdgeInteractive(!deskOnTop);
      },
    });
    relaySettleRef.current = settle.running() ? settle : null;
  }, [
    ensureActiveDom,
    holdDraggingIsolation,
    paintCompositorFrame,
    relayTracks,
    releaseDraggingIsolation,
    setCloseInteractive,
    setEdgeInteractive,
    setStageInert,
    stageRef,
    stopSettles,
  ]);

  const startSpringSettle = useCallback((targetOpen: boolean, releaseVelocityPxPerSec: number) => {
    cancelAnimations();
    commitOpenState(targetOpen);
    const targetFraction = targetOpen ? 1 : 0;
    const reduced = reducedMotionRef.current;

    if (reduced) {
      releaseDraggingIsolation();
      if (isNativeChromeActive()) {
        nativeGestureDirtyRef.current = targetOpen;
        sendDrawerGestureMessage({
          channel: "drawer",
          t: "settle",
          from: liveFractionRef.current,
          to: targetFraction,
          velocity: 0,
          omega: PHONE_SPRING_OMEGA,
          reducedMotion: true,
        });
        sendDrawerGestureMessage({ channel: "drawer", t: "state", open: targetOpen });
      }
      if (!targetOpen) {
        if (!activeDomRef.current) {
          resetDomToRest();
          return;
        }
        setStageInert(false);
        setCloseInteractive(false);
        setEdgeInteractive(true);
        const desk = deskRef.current;
        const closeArea = closeAreaRef.current;
        if (desk) {
          desk.style.transition = "opacity var(--motion-instant) linear";
          desk.style.opacity = "0";
        }
        if (closeArea) {
          closeArea.style.transition = "opacity var(--motion-instant) linear";
          closeArea.style.opacity = "0";
        }
        closeCleanupTimerRef.current = window.setTimeout(() => {
          if (!openRef.current && swipe.getPhase() !== "HORIZONTAL") resetDomToRest();
        }, motionDuration("instant") + 20);
        return;
      }
      liveFractionRef.current = 1;
      paintCompositorFrame(1, 0, false);
      onOpenSettled();
      return;
    }

    const travel = Math.max(1, travelRef.current);
    const pos = liveFractionRef.current;
    const vel = releaseVelocityPxPerSec / travel;

    // Already at target with negligible momentum: settle synchronously.
    if (Math.abs(pos - targetFraction) <= 0.0008 && Math.abs(vel) < 0.05) {
      if (targetOpen) {
        liveFractionRef.current = 1;
        paintCompositorFrame(1, 0, false);
        onOpenSettled();
      } else {
        resetDomToRest();
      }
      return;
    }

    holdDraggingIsolation();
    setCloseInteractive(false);
    if (!targetOpen) {
      setStageInert(false);
      setEdgeInteractive(true);
    }

    paintCompositorFrame(pos, 0, true);
    if (isNativeChromeActive()) {
      nativeGestureDirtyRef.current = true;
      sendDrawerGestureMessage({
        channel: "drawer",
        t: "settle",
        from: pos,
        to: targetFraction,
        velocity: vel,
        omega: PHONE_SPRING_OMEGA,
        reducedMotion: false,
      });
    }
    const stage = stageRef.current;
    const vw = viewportWidthRef.current;
    const settle = runCompositorSpring({
      tracks: stage ? [{ el: stage, frame: (p) => ({ transform: drawerStageTransform(p, 0, vw, false) }) }] : [],
      from: pos,
      to: targetFraction,
      velocity: vel,
      reducedMotion: false,
      onFinish: () => {
        settleRef.current = null;
        if (targetOpen) {
          liveFractionRef.current = 1;
          paintCompositorFrame(1, 0, false);
          onOpenSettled();
        } else {
          liveFractionRef.current = 0;
          resetDomToRest();
        }
      },
    });
    settleRef.current = settle.running() ? settle : null;
  }, [
    cancelAnimations,
    commitOpenState,
    holdDraggingIsolation,
    onOpenSettled,
    paintCompositorFrame,
    releaseDraggingIsolation,
    resetDomToRest,
    setCloseInteractive,
    setEdgeInteractive,
    setStageInert,
    stageRef,
    swipe,
  ]);

  const setOpen = useCallback((nextOpen: boolean) => {
    swipe.reset();
    startSpringSettle(nextOpen, 0);
  }, [startSpringSettle, swipe]);

  // Wire layout metrics, viewport resize, and reduced-motion preference once.
  useLayoutEffect(() => {
    syncStaticLayoutMetrics();
    if (openRef.current) {
      liveFractionRef.current = 1;
      paintCompositorFrame(1, liveRelayProgressRef.current, false);
      onOpenSettled();
    } else {
      resetDomToRest();
    }

    const onResize = () => {
      syncStaticLayoutMetrics();
      if (activeDomRef.current && settleRef.current === null && relaySettleRef.current === null) {
        paintCompositorFrame(
          liveFractionRef.current,
          liveRelayProgressRef.current,
          swipe.getPhase() === "HORIZONTAL",
        );
      }
    };

    const motionQuery =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMotionChange = () => {
      reducedMotionRef.current = motionQuery ? motionQuery.matches : false;
      activeDomRef.current = false;
      syncStaticLayoutMetrics();
      if (openRef.current) {
        liveFractionRef.current = 1;
        paintCompositorFrame(1, liveRelayProgressRef.current, false);
        onOpenSettled();
      } else {
        resetDomToRest();
      }
    };

    window.addEventListener("resize", onResize);
    motionQuery?.addEventListener("change", onMotionChange);
    return () => {
      window.removeEventListener("resize", onResize);
      motionQuery?.removeEventListener("change", onMotionChange);
      resetDomToRest();
    };
  }, [onOpenSettled, paintCompositorFrame, resetDomToRest, swipe, syncStaticLayoutMetrics]);

  // Register this drawer as the narrow Home `"root"` settings surface + relay receiver.
  useEffect(() => {
    return registerSettingsDrawer({
      open: () => {
        relayRef.current = { mode: "idle" };
        liveRelayProgressRef.current = 0;
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        setOpen(true);
      },
      closeImmediate: () => {
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        relayRef.current = { mode: "idle" };
        liveRelayProgressRef.current = 0;
        swipe.reset();
        commitOpenState(false);
        resetDomToRest();
      },
      setRelay: (next) => {
        if (!subPageOpenRef.current) return;
        relayRef.current = next;
        paintRelay(next);
      },
      // Keyed on the settings screen's fraction, like `setRelay({ mode: "dragging" })`.
      relayTracks: () =>
        subPageOpenRef.current
          ? relayTracks().map((track) => ({
              el: track.el,
              frame: (fraction: number) => track.frame(Math.max(0, Math.min(1, 1 - fraction))),
            }))
          : [],
      notifySubPageClosed: () => {
        subPageOpenRef.current = false;
        setSubPageOpen(false);
        relayRef.current = { mode: "idle" };
        liveRelayProgressRef.current = 0;
        paintRelay({ mode: "idle" });
        setRefreshTick((n) => n + 1);
      },
    });
  }, [commitOpenState, paintRelay, relayTracks, resetDomToRest, setOpen, swipe]);

  // Pre-warm settings summaries once on mount (and refresh after returning from
  // a sub-page) in a single batched commit so opening the drawer never triggers
  // skeleton flashes or mid-animation React re-renders.
  useEffect(() => {
    if (subPageOpen) return;
    let live = true;
    const loadSummaries = async () => {
      const [allSettings, profiles, syncStatus] = await Promise.all([
        getAllSettings().catch(() => null),
        invoke<{ enabled: boolean }[]>("ai_list_profiles").catch(() => null),
        platform.syncMethod !== "none"
          ? invoke<{ sync_enabled: boolean }>("sync_status").catch(() => null)
          : Promise.resolve(null),
      ]);
      if (!live) return;
      setSummary((prev) => ({
        settings: allSettings ?? prev.settings,
        modelsReady: profiles ? profiles.some((profile) => profile.enabled) : prev.modelsReady,
        syncOn: syncStatus ? syncStatus.sync_enabled : prev.syncOn,
      }));
    };
    void loadSummaries();
    const unlisten = listenForSettingsChanged((values) => {
      if (live) {
        setSummary((prev) => ({
          ...prev,
          settings: applySettingsChange(prev.settings, values),
        }));
      }
    });
    return () => {
      live = false;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [subPageOpen, refreshTick]);

  // Unified 120Hz Touch + Pointer Gesture Wiring:
  // - Every touch listener on `rootRef` (the whole Home, shelf scroller
  //   included) is passive, so WebKit never holds a scroll for JS.
  // - The non-passive `touchmove` lives only on the left-edge strip and the
  //   peeking-card close area. WebKit decides at touchstart, from the listener
  //   regions under the finger, whether that touch's moves wait for JS; a
  //   listener added during touchstart would come too late, so these two small
  //   strips (both `touch-action: none`) carry it from mount. A touch that
  //   starts there can `preventDefault()` once `HORIZONTAL` locks.
  // - Before direction lock (`PENDING`) or once `VERTICAL` locks, `touchmove`
  //   bails in O(1).
  // - Synthetic PointerEvents (including headless E2E tests and narrow desktop
  //   windows) route through the exact same state machine while duplicate
  //   touch-originated pointer events are suppressed.
  useEffect(() => {
    swipe.configure({ width: () => travelRef.current });

    let swallowClickUntil = 0;
    let activeTouchId: number | null = null;
    let touchActive = false;
    let lastTouchEndAt = 0;
    let nativeLocked = false;
    let startedInEdgeZone = false;

    const isIn = (el: Element | null, target: EventTarget | null) =>
      target instanceof Node && Boolean(el?.contains(target));

    const canStartFromStage = (target: EventTarget | null): boolean => {
      if (!(target instanceof Element)) return false;
      const stage = stageRef.current;
      if (!stage || !stage.contains(target)) return false;
      return !isSwipeIgnoredTarget(target, stage);
    };

    const beginCandidate = (input: SwipePointInput, target: EventTarget | null): boolean => {
      swallowClickUntil = 0;
      nativeLocked = false;
      startedInEdgeZone = !openRef.current && input.x <= DRAWER_EDGE_ZONE_PX;
      if (subPageOpenRef.current) return false;

      // Mid-flight spring catch: freeze at the exact live `translate3d` fraction
      // and hand off to finger control with 0.0px jump in either direction.
      const settle = settleRef.current;
      const settlePosition = settle?.running() ? settle.position() : -1;
      if (settle && settlePosition > 0 && settlePosition < 1 && isIn(rootRef.current, target)) {
        settleRef.current = null;
        liveFractionRef.current = settle.stop();
        if (isNativeChromeActive()) {
          nativeGestureDirtyRef.current = true;
          sendDrawerGestureMessage({
            channel: "drawer",
            t: "progress",
            value: liveFractionRef.current,
          });
        }
        return swipe.begin(input, {
          baseFraction: liveFractionRef.current,
          allowBothDirections: true,
          horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
        });
      }

      if (openRef.current) {
        if (isIn(deskRef.current, target) || isIn(closeAreaRef.current, target) || isIn(stageRef.current, target)) {
          return swipe.begin(input, {
            baseFraction: 1,
            horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
          });
        }
        return false;
      }

      if (isIn(edgeRef.current, target)) {
        return swipe.begin(input, {
          baseFraction: 0,
          horizontalDominance: SWIPE_HORIZONTAL_DOMINANCE,
        });
      }

      if (canStartFromStage(target)) {
        return swipe.begin(input, {
          baseFraction: 0,
          horizontalDominance: SWIPE_STAGE_HORIZONTAL_DOMINANCE,
        });
      }

      return false;
    };

    const applyMove = (input: SwipePointInput, isTouch: boolean): boolean => {
      const result = swipe.move(input);
      if (result.phase !== "HORIZONTAL") return false;
      swallowClickUntil = performance.now() + 80;
      if (relayRef.current.mode !== "idle") {
        relayRef.current = { mode: "idle" };
        liveRelayProgressRef.current = 0;
      }
      if (closeCleanupTimerRef.current !== null) {
        window.clearTimeout(closeCleanupTimerRef.current);
        closeCleanupTimerRef.current = null;
      }
      holdDraggingIsolation();
      setCloseInteractive(false);
      liveFractionRef.current = result.fraction;
      if (isNativeChromeActive()) {
        nativeGestureDirtyRef.current = true;
        if (isTouch) {
          // Arm Swift's 120 Hz passive UIPanGestureRecognizer once on axis lock
          // so the drag phase crosses JS -> Swift with zero per-frame IPC.
          if (!nativeLocked) {
            nativeLocked = true;
            sendDrawerGestureMessage({
              channel: "drawer",
              t: "lock",
              base: result.fraction,
              originX: input.x,
              travel: Math.max(1, travelRef.current),
            });
          }
        } else {
          // Synthetic PointerEvent fallback when no native UIKit touch is active.
          sendDrawerGestureMessage({
            channel: "drawer",
            t: "progress",
            value: result.fraction,
          });
        }
      }
      // Direct synchronous compositor write on the input frame (zero 1-frame rAF lag).
      paintCompositorFrame(result.fraction, 0, true);
      return true;
    };

    const finishGesture = (result: ReturnType<HorizontalSwipeController["end"]>) => {
      const wasNativeLocked = nativeLocked;
      const wasEdgeStart = startedInEdgeZone;
      nativeLocked = false;
      startedInEdgeZone = false;
      if (!result) return;
      if (result.wasHorizontal) swallowClickUntil = performance.now() + 80;
      if (!result.wasHorizontal && !result.wasInterruptedCatch) {
        if (isNativeChromeActive() && (wasNativeLocked || wasEdgeStart)) {
          sendDrawerGestureMessage({
            channel: "drawer",
            t: "cancel",
            to: openRef.current ? 1 : 0,
          });
        }
        return;
      }
      liveFractionRef.current = result.fraction;
      startSpringSettle(result.target === 1, result.velocityPxPerSec);
    };

    const findTouch = (list: TouchList, id: number): Touch | null => {
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].identifier === id) return list[i];
      }
      return null;
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || activeTouchId !== null) return;
      const touch = event.touches[0];
      const accepted = beginCandidate(
        { id: touch.identifier, x: touch.clientX, y: touch.clientY },
        event.target,
      );
      if (!accepted) return;
      activeTouchId = touch.identifier;
      touchActive = true;
    };

    // The edge strip's non-passive listener runs first; the root's passive one
    // then sees the same event and must not apply the move twice.
    let handledMove: TouchEvent | null = null;
    const onTouchMove = (event: TouchEvent) => {
      if (event === handledMove) return;
      handledMove = event;
      if (activeTouchId === null || subPageOpenRef.current) return;
      if (swipe.getPhase() === "VERTICAL") return;
      const touch = findTouch(event.touches, activeTouchId);
      if (!touch) return;
      const horizontal = applyMove({ id: activeTouchId, x: touch.clientX, y: touch.clientY }, true);
      if (horizontal && event.cancelable) {
        event.preventDefault();
      }
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      if (!touch) return;
      const id = activeTouchId;
      activeTouchId = null;
      touchActive = false;
      lastTouchEndAt = performance.now();
      if (!subPageOpenRef.current) {
        finishGesture(swipe.end({ id, x: touch.clientX, y: touch.clientY }));
      } else {
        swipe.reset();
      }
    };

    const onTouchCancel = (event: TouchEvent) => {
      if (activeTouchId === null) return;
      const touch = findTouch(event.changedTouches, activeTouchId);
      const id = activeTouchId;
      activeTouchId = null;
      touchActive = false;
      lastTouchEndAt = performance.now();
      if (!subPageOpenRef.current) {
        finishGesture(swipe.cancel(touch ? touch.identifier : id));
      } else {
        swipe.reset();
      }
    };

    const shouldSkipPointer = (event: PointerEvent) =>
      touchActive || (event.pointerType === "touch" && performance.now() - lastTouchEndAt < TOUCH_POINTER_SUPPRESS_MS);

    const onPointerDown = (event: PointerEvent) => {
      if (shouldSkipPointer(event)) return;
      beginCandidate({ id: event.pointerId, x: event.clientX, y: event.clientY }, event.target);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      if (swipe.getActiveId() !== event.pointerId) return;
      applyMove({ id: event.pointerId, x: event.clientX, y: event.clientY }, false);
    };
    const onPointerUp = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      if (swipe.getActiveId() !== event.pointerId) return;
      finishGesture(swipe.end({ id: event.pointerId, x: event.clientX, y: event.clientY }));
    };
    const onPointerCancel = (event: PointerEvent) => {
      if (shouldSkipPointer(event) || subPageOpenRef.current) return;
      if (swipe.getActiveId() !== event.pointerId) return;
      finishGesture(swipe.cancel(event.pointerId));
    };
    const onClick = (event: MouseEvent) => {
      if (swallowClickUntil === 0) return;
      const now = performance.now();
      const shouldSwallow = now <= swallowClickUntil;
      swallowClickUntil = 0;
      if (!shouldSwallow) return;
      event.stopPropagation();
      event.preventDefault();
    };

    const touchHost: EventTarget = rootRef.current ?? window;
    const edgeHosts: HTMLElement[] = [];
    if (edgeRef.current) edgeHosts.push(edgeRef.current);
    if (closeAreaRef.current) edgeHosts.push(closeAreaRef.current);
    touchHost.addEventListener("touchstart", onTouchStart as EventListener, { passive: true });
    touchHost.addEventListener("touchmove", onTouchMove as EventListener, { passive: true });
    for (const el of edgeHosts) el.addEventListener("touchmove", onTouchMove, { passive: false });
    touchHost.addEventListener("touchend", onTouchEnd as EventListener, { passive: true });
    touchHost.addEventListener("touchcancel", onTouchCancel as EventListener, { passive: true });
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("click", onClick, true);
    return () => {
      swipe.reset();
      touchHost.removeEventListener("touchstart", onTouchStart as EventListener);
      touchHost.removeEventListener("touchmove", onTouchMove as EventListener);
      for (const el of edgeHosts) el.removeEventListener("touchmove", onTouchMove);
      touchHost.removeEventListener("touchend", onTouchEnd as EventListener);
      touchHost.removeEventListener("touchcancel", onTouchCancel as EventListener);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("click", onClick, true);
    };
  }, [holdDraggingIsolation, paintCompositorFrame, rootRef, setCloseInteractive, stageRef, startSpringSettle, swipe]);

  // Keyboard layer when the Settings Desk itself is on top (suspended while a
  // SettingsModal sub-page sits above it so Escape steps back inside the modal).
  useEffect(() => {
    if (!open || subPageOpen) return;
    const desk = deskRef.current;
    const pop = pushKeyLayer({
      onEscape: () => setOpen(false),
      onTab: (event) => trapTabKey(event, desk),
    });
    return () => {
      pop();
      if (!subPageOpenRef.current && desk?.contains(document.activeElement)) {
        openerFocusRef.current?.focus({ preventScroll: true });
        openerFocusRef.current = null;
      }
    };
  }, [open, subPageOpen, setOpen]);

  const homes = useMemo(() => availableHomes(isPaneAvailable), []);
  const rootGroups = useMemo(
    () =>
      SETTINGS_HOME_GROUPS
        .map((ids) => homes.filter((home) => ids.includes(home.id)))
        .filter((group) => group.length > 0),
    [homes],
  );
  const nativeChrome = isNativeChromeActive();
  const relocatedWorkspace = useMemo(
    () => (nativeChrome ? drawerRelocatedWorkspace(WORKSPACES) : null),
    [nativeChrome],
  );
  const activeWorkspaceFilter = useSyncExternalStore(
    subscribeActiveWorkspaceFilter,
    getActiveWorkspaceFilter,
    getActiveWorkspaceFilter,
  );
  const isRelocatedActive = Boolean(relocatedWorkspace?.owns(activeWorkspaceFilter));
  const RelocatedIcon = relocatedWorkspace?.icon;

  const displayName = userName || summary.settings.user_name || t("settings.general.displayNameDefault");

  const rowValue = (home: SettingsHome): string | undefined => {
    if (home.id === "general") {
      const language = summary.settings.language || i18n.language;
      return LANGUAGE_OPTIONS.find((option) => option.value === language)?.label;
    }
    if (home.id === "learning") return summary.settings.cefr_level || undefined;
    if (home.id === "ai" && summary.modelsReady !== null) {
      return t(summary.modelsReady ? "settings.rootValue.modelsConnected" : "settings.rootValue.modelsNone");
    }
    if (home.id === "library" && summary.syncOn !== null) {
      return t(summary.syncOn ? "settings.rootValue.syncOn" : "settings.rootValue.syncOff");
    }
    return undefined;
  };

  const openHomeEntry = (home: SettingsHome) => {
    subPageOpenRef.current = true;
    setSubPageOpen(true);
    if (hasPaneList(home)) {
      if (home.id === "advanced") {
        openSettingsFromDrawer({ destination: "advanced" });
      } else {
        openSettingsFromDrawer({ listHome: home.id });
      }
      return;
    }
    const entry = homeEntry(home);
    openSettingsFromDrawer({
      destination: entry.view ? { section: entry.section, view: entry.view } : entry.section,
    });
  };

  const openDisplayName = () => {
    subPageOpenRef.current = true;
    setSubPageOpen(true);
    openSettingsFromDrawer({ destination: "general", focusDisplayName: true });
  };

  return (
    <>
      {/* Left-edge drag strip, active across all five Home tabs when the drawer is closed. */}
      <div
        ref={edgeRef}
        aria-hidden="true"
        style={EDGE_ZONE_STYLE}
        className="fixed inset-y-0 left-0 z-40 touch-none"
      />

      {/* Settings Desk underneath the pushed Home card (or fading in under reduced motion). */}
      <div
        ref={deskRef}
        role="dialog"
        aria-modal={open && !subPageOpen ? "true" : undefined}
        aria-hidden={!open || subPageOpen ? "true" : undefined}
        aria-label={t("settings.title")}
        inert={!open || subPageOpen}
        style={{ visibility: "hidden" }}
        className="settings-scope overflow-clip-safe fixed inset-0 z-0 flex flex-col bg-bg-page outline-none"
      >
        <div
          ref={deskInnerRef}
          // A narrow Mac window has this layout too, with its buttons top left.
          className={`min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain pl-[max(16px,var(--spacing-safe-left))] pb-[calc(var(--spacing-safe-bottom)+24px)] ${
            platform.hasTitleBarInset ? "pt-titlebar" : "pt-[calc(var(--spacing-safe-top)+12px)]"
          }`}
        >
          <div className="mb-4 flex items-center justify-between gap-2 px-0.5">
            <h2 className="text-headline font-semibold tracking-[-0.3px] text-text-primary">
              {t("settings.title")}
            </h2>
            <button
              type="button"
              data-haptic="light"
              data-settings-profile=""
              onClick={openDisplayName}
              aria-label={t("drawer.editDisplayName")}
              className="pressable flex min-h-10 max-w-[160px] cursor-pointer items-center gap-2 rounded-full bg-bg-surface py-1.5 pl-1.5 pr-3 text-left hover:bg-bg-input active:bg-bg-input"
            >
              <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-text-primary font-serif text-caption font-semibold text-bg-page">
                {avatarInitials(displayName)}
              </span>
              <span className="min-w-0 truncate text-body font-medium text-text-primary">
                {displayName}
              </span>
            </button>
          </div>

          {relocatedWorkspace && RelocatedIcon && (
            <Block className="mb-3.5">
              <button
                type="button"
                data-haptic="select"
                data-press="none"
                data-drawer-workspace={relocatedWorkspace.filter}
                aria-current={isRelocatedActive ? "page" : undefined}
                onClick={() => {
                  requestLibraryAction({ type: "filter", filter: relocatedWorkspace.filter });
                  setOpen(false);
                }}
                className={`flex min-h-12 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left text-callout font-medium touch:text-subhead ${
                  isRelocatedActive
                    ? "bg-accent-bg text-accent-text"
                    : "text-text-primary hover:bg-bg-input active:bg-bg-input"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`flex size-7 shrink-0 items-center justify-center rounded-item ${
                    isRelocatedActive
                      ? "bg-bg-surface text-accent-text"
                      : "bg-accent-bg text-accent-text"
                  }`}
                >
                  <RelocatedIcon size={16} strokeWidth={2} />
                </span>
                <span className="min-w-0 truncate">{t(relocatedWorkspace.labelKey)}</span>
                {isRelocatedActive && (
                  <span
                    aria-hidden="true"
                    className="ml-auto size-2 shrink-0 rounded-full bg-accent"
                  />
                )}
                <ChevronRight
                  size={16}
                  aria-hidden="true"
                  className={`${isRelocatedActive ? "ml-1.5 " : "ml-auto "}shrink-0 ${
                    isRelocatedActive ? "text-accent-text/70" : "text-text-muted/55"
                  }`}
                />
              </button>
            </Block>
          )}

          {rootGroups.map((group) => (
            <Block key={group[0].id} divided className="mb-3.5 last:mb-0">
              {group.map((home) => {
                const Icon = home.icon;
                const value = rowValue(home);
                return (
                  <button
                    key={home.id}
                    type="button"
                    data-haptic="light"
                    data-press="none"
                    data-settings-home={home.id}
                    onClick={() => openHomeEntry(home)}
                    className="flex min-h-12 w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left text-callout font-medium text-text-primary hover:bg-bg-input active:bg-bg-input touch:text-subhead"
                  >
                    <span
                      aria-hidden="true"
                      // design-exempt: white glyph on fixed earth-tone settings icon tile in both light and dark
                      className="flex size-7 shrink-0 items-center justify-center rounded-item text-white"
                      style={{ backgroundColor: home.tile }}
                    >
                      <Icon size={16} strokeWidth={2} />
                    </span>
                    <span className="min-w-0 truncate">{t(home.labelKey)}</span>
                    {value && (
                      <span className="ml-auto max-w-[120px] shrink-0 truncate pl-2 text-body font-normal text-text-muted">
                        {value}
                      </span>
                    )}
                    <ChevronRight
                      size={16}
                      aria-hidden="true"
                      className={`${value ? "" : "ml-auto "}shrink-0 text-text-muted/55`}
                    />
                  </button>
                );
              })}
            </Block>
          ))}
        </div>

        {/* Compositor-only dimming scrim for sub-page relay (replaces `filter: brightness(...)`). */}
        <div
          ref={deskScrimRef}
          aria-hidden="true"
          style={{ opacity: 0 }}
          className="phone-drawer-desk-scrim pointer-events-none absolute inset-0 z-10"
        />
      </div>

      {/* Tap/drag hit area over the peeking Home card (and warm scrim under reduced motion). */}
      <button
        ref={closeAreaRef}
        type="button"
        data-haptic="select"
        data-press="none"
        tabIndex={open && !subPageOpen ? 0 : -1}
        aria-hidden={!open || subPageOpen}
        aria-label={t("drawer.returnHome")}
        onClick={() => setOpen(false)}
        style={{ pointerEvents: "none", opacity: 0 }}
        className="phone-drawer-close-area fixed inset-y-0 right-0 z-30 cursor-pointer touch-none"
      />
    </>
  );
});

export default PhoneDrawer;
