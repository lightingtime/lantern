import type { PageTurnAnimation } from "./ReaderSettings";
import { MOTION_TOKENS, readCssDurationMs } from "./motion.ts";

export type PageTurnTransitionAnimation = PageTurnAnimation | "none";

const pageTurnQueues = new WeakMap<HTMLElement, Promise<void>>();

type NativeTurnKind = "text" | "foliate" | null;

function nativeTurnKind(viewport: HTMLElement, animation: PageTurnAnimation): NativeTurnKind {
  if (viewport.querySelector(".text-book-reader")) {
    return animation === "slide" ? "text" : null;
  }
  const view = viewport.querySelector("foliate-view") as (Element & {
    renderer?: Element | null;
  }) | null;
  // Reflowable EPUB (`foliate-paginator`) runs P2 cover, P1 slide, and P3 light
  // natively on the GPU compositor without full-screen View Transition snapshots.
  return view?.renderer?.localName === "foliate-paginator" ? "foliate" : null;
}

export function supportsDocumentViewTransitions(doc: Document = document): boolean {
  return typeof (doc as Document & { startViewTransition?: unknown }).startViewTransition === "function";
}

export function prefersReducedMotion(view: Window | null = window): boolean {
  return view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** A page-turn token (`--page-turn`, `--page-turn-cover`, `--page-turn-light` in index.css) in milliseconds. */
function turnMs(
  viewport: HTMLElement,
  name: "--page-turn" | "--page-turn-cover" | "--page-turn-light",
  fallback: number,
): number {
  return readCssDurationMs(name, fallback, { root: viewport.ownerDocument.documentElement });
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

/** Animation waits that `finishActivePageTurn` may end early, per viewport. */
const finishableWaits = new WeakMap<HTMLElement, Set<() => void>>();
/** Viewports whose current turn was asked to finish; its later steps skip their waits too. */
const finishingViewports = new WeakSet<HTMLElement>();

/** Waits out an animation step unless the reader has already asked for the next page. */
function animationWait(viewport: HTMLElement, milliseconds: number): Promise<void> {
  if (finishingViewports.has(viewport)) return Promise.resolve();
  return new Promise((resolve) => {
    let waits = finishableWaits.get(viewport);
    if (!waits) {
      waits = new Set();
      finishableWaits.set(viewport, waits);
    }
    const done = () => {
      window.clearTimeout(timer);
      waits.delete(done);
      resolve();
    };
    const timer = window.setTimeout(done, milliseconds);
    waits.add(done);
  });
}

/** Viewports with a page turn running right now. */
const turningViewports = new Set<HTMLElement>();

/**
 * Lands whatever page turn is running on its target page now: foliate's own
 * slide, cover or curl (`finishTurn` on the paginator) and the CSS
 * transitions this module runs for fixed-layout pages. The text reader's
 * smooth scroll is left to finish, since its next turn measures from where
 * that scroll stops.
 */
export function finishActivePageTurn(): void {
  for (const viewport of turningViewports) {
    const view = viewport.querySelector("foliate-view") as (Element & {
      renderer?: { finishTurn?: () => void } | null;
    }) | null;
    view?.renderer?.finishTurn?.();
    finishingViewports.add(viewport);
    const waits = finishableWaits.get(viewport);
    if (waits) for (const done of [...waits]) done();
  }
}

async function runManualSlide(
  viewport: HTMLElement,
  direction: "previous" | "next",
  turn: () => void | Promise<void>,
  style: "slide" | "light" = "slide",
): Promise<void> {
  const outClass = `reader-page-${style}-out-${direction}`;
  const inClass = `reader-page-${style}-in-${direction}`;
  const total = style === "light"
    ? turnMs(viewport, "--page-turn-light", MOTION_TOKENS.reader.pageTurnLightMs)
    : turnMs(viewport, "--page-turn", MOTION_TOKENS.reader.pageTurnMs);
  viewport.classList.add(outClass);
  await animationWait(viewport, total / 3);
  await turn();
  viewport.classList.remove(outClass);
  viewport.classList.add(inClass);
  await animationWait(viewport, (total * 2) / 3);
}

async function performPageTurnTransition({
  animation,
  direction,
  viewport,
  turn,
}: {
  animation: PageTurnTransitionAnimation;
  direction: "previous" | "next";
  viewport: HTMLElement | null;
  turn: () => void | Promise<void>;
}): Promise<void> {
  // A finish request belongs to the turn that was running when it came.
  if (viewport) finishingViewports.delete(viewport);
  const reducedMotion = prefersReducedMotion(viewport?.ownerDocument.defaultView ?? window);
  if (!viewport || reducedMotion || animation === "none") {
    await turn();
    return;
  }

  const nativeTurn = nativeTurnKind(viewport, animation);
  if (nativeTurn) {
    await turn();
    if (nativeTurn === "text") {
      // Text scrollTo() is synchronous, so wait for smooth scrolling before a
      // queued rapid press computes its next spread.
      await wait(turnMs(viewport, "--page-turn", MOTION_TOKENS.reader.pageTurnMs));
    }
    return;
  }

  // Fixed-layout PDF and TXT non-slide modes use lightweight CSS transitions
  // without calling `document.startViewTransition` (avoiding 3× full-screen snapshots).
  viewport.dataset.pageTurnActive = "true";
  const clear = () => {
    delete viewport.dataset.pageTurnActive;
    viewport.classList.remove(
      "reader-page-cover-next",
      "reader-page-cover-previous",
      "reader-page-slide-out-next",
      "reader-page-slide-out-previous",
      "reader-page-slide-in-next",
      "reader-page-slide-in-previous",
      "reader-page-light-out-next",
      "reader-page-light-out-previous",
      "reader-page-light-in-next",
      "reader-page-light-in-previous",
    );
  };

  try {
    if (animation === "cover") {
      await turn();
      const cls = direction === "next" ? "reader-page-cover-next" : "reader-page-cover-previous";
      viewport.classList.add(cls);
      await animationWait(viewport, turnMs(viewport, "--page-turn-cover", MOTION_TOKENS.reader.pageTurnCoverMs));
      return;
    }
    if (animation === "light") {
      await runManualSlide(viewport, direction, turn, "light");
      return;
    }
    await runManualSlide(viewport, direction, turn, "slide");
  } finally {
    clear();
  }
}

export function runPageTurnTransition(options: {
  animation: PageTurnTransitionAnimation;
  direction: "previous" | "next";
  viewport: HTMLElement | null;
  turn: () => void | Promise<void>;
}): Promise<void> {
  const { viewport } = options;
  if (!viewport) return performPageTurnTransition(options);

  const previous = pageTurnQueues.get(viewport) ?? Promise.resolve();
  const scheduled = previous
    .catch(() => {})
    .then(async () => {
      turningViewports.add(viewport);
      try {
        await performPageTurnTransition(options);
      } finally {
        turningViewports.delete(viewport);
      }
    });
  pageTurnQueues.set(viewport, scheduled);
  void scheduled.finally(() => {
    if (pageTurnQueues.get(viewport) === scheduled) pageTurnQueues.delete(viewport);
  }).catch(() => {});
  return scheduled;
}
