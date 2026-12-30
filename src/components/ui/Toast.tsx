import { useRef, type ReactNode } from "react";
import { Check } from "../icons.ts";
import {
  COMPOSITOR_CURVES,
  COMPOSITOR_TIMING,
  toastEnterKeyframes,
  toastExitKeyframes,
  type CompositorPresenceSpec,
} from "../motion";
import { useToastStack } from "../toast-stack";
import { presencePortal, usePresenceMotion, usePresenceState } from "../presence";

const TOAST_UP_MOTION: CompositorPresenceSpec = {
  enter: {
    keyframes: toastEnterKeyframes("up", false),
    reducedKeyframes: toastEnterKeyframes("up", true),
    durationMs: COMPOSITOR_TIMING.toastEnterMs,
    easing: COMPOSITOR_CURVES.enter,
  },
  exit: {
    keyframes: toastExitKeyframes("up"),
    durationMs: COMPOSITOR_TIMING.toastExitMs,
    easing: COMPOSITOR_CURVES.exit,
  },
};

const TOAST_DOWN_MOTION: CompositorPresenceSpec = {
  enter: {
    keyframes: toastEnterKeyframes("down", false),
    reducedKeyframes: toastEnterKeyframes("down", true),
    durationMs: COMPOSITOR_TIMING.toastEnterMs,
    easing: COMPOSITOR_CURVES.enter,
  },
  exit: {
    keyframes: toastExitKeyframes("down"),
    durationMs: COMPOSITOR_TIMING.toastExitMs,
    easing: COMPOSITOR_CURVES.exit,
  },
};

interface ToastProps {
  children: ReactNode;
  icon?: ReactNode;
  className?: string;
  /**
   * `row` — one line of text beside an icon, sized to its content. Every
   * transient confirmation in the app.
   *
   * `panel` — the same floating surface, but the caller owns everything inside
   * it: fixed width, stacked sections, its own dividers. The update prompt
   * needs this because it carries a scrollable changelog under its title row,
   * which the row layout's `items-center` and `whitespace-nowrap` cannot hold.
   */
  variant?: "row" | "panel";
}

// The entrance belongs on the surface rather than on the wrapper below: the
// wrapper is centred with `-translate-x-1/2`, and an animation there would
// overwrite the transform holding it in place.
const SURFACE =
  "surface-menu p-0 rounded-[18px]";

export default function Toast({ children, icon, className = "", variant = "row" }: ToastProps) {
  const stack = useToastStack();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const closing = usePresenceState() === "closing";
  usePresenceMotion(surfaceRef, stack ? TOAST_UP_MOTION : TOAST_DOWN_MOTION);
  const body =
    variant === "panel" ? (
      <div ref={surfaceRef} className={`overflow-hidden ${SURFACE}`}>{children}</div>
    ) : (
      <div ref={surfaceRef} className={`flex min-w-[260px] max-w-full items-center gap-3 py-2.5 pl-4 pr-3 ${SURFACE}`}>
        {icon ?? <Check size={14} className="shrink-0 text-success-text" />}
        <span className="flex-1 break-words text-body font-normal tracking-[-0.08px] text-text-secondary md:whitespace-nowrap">
          {children}
        </span>
      </div>
    );

  if (stack) {
    return presencePortal(
      <div role="status" aria-live="polite" className={`${closing ? "pointer-events-none" : "pointer-events-auto"} max-w-full ${className}`}>
        {body}
      </div>,
      stack,
    );
  }

  return (
    // 20px below whatever the device keeps for itself up there. On a phone
    // that is the notch or the Dynamic Island, which sits in front of the page
    // and would otherwise swallow the top half of the toast; in a window with
    // no inset the term is zero and this is plain `top-5`.
    // The native settings bar on iOS draws over the page, so there the toast
    // starts under it; its clearance is zero whenever that bar is not up.
    <div
      role="status"
      aria-live="polite"
      className={`fixed top-[max(calc(var(--spacing-safe-top)+1.25rem),calc(var(--native-settings-topbar-clearance,0px)+0.5rem))] left-1/2 z-(--layer-toast) max-w-[calc(100vw-2rem)] -translate-x-1/2 ${closing ? "pointer-events-none" : ""} ${className}`}
    >
      {body}
    </div>
  );
}
