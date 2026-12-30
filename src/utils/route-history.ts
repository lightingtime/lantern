import { UNSAFE_createBrowserHistory as createBrowserHistory } from "react-router";
import { prefersReducedMotion } from "../components/motion";
import { routeMotion, runRouteTransition, shouldSkipRouteTransition, viewTransitionsAvailable, waitForRouteCommit } from "../components/route-motion";
import { getCachedBook } from "../hooks/useBooks";
import {
  isNativeBookTransitionAvailable,
  parseCornerRadiusPx,
  runNativeBookClose,
  runNativeBookOpen,
} from "../services/native-ios-chrome/book-transition";
import { bookCoverSrc } from "./book-cover";
import { recordRouteEntry } from "./reader-exit";
import { cancelBookOpenMorph, isBookOpenMorphActive, readBookOpenBackground, runBookOpenMorph } from "./book-open-morph";
import {
  acquireBookMorphIsolation,
  beginBookReturnMorph,
  cancelBookReturnMorph,
  readReaderBackground,
  resolveCoverFromDom,
  runBookReturnMorph,
  settleBookReturnMorph,
} from "./book-return-morph";
import { findCloseCoverElement, getBookCoverSnapshot, nameBookCover, type BookCoverSnapshot } from "./book-transition";

type BrowserHistory = ReturnType<typeof createBrowserHistory>;
type Listener = Parameters<BrowserHistory["listen"]>[0];

function fallbackCoverSnapshot(bookId: string): BookCoverSnapshot | null {
  const book = getCachedBook(bookId);
  if (!book) return null;
  return {
    coverSrc: bookCoverSrc(book),
    title: book.title,
    borderRadius: "",
  };
}

/**
 * The router's history, with every location change played as a page
 * transition.
 *
 * Wrapping `listen` is the one place every navigation passes through — a
 * `navigate()` anywhere in the app, `navigate(-1)`, the mouse's back button —
 * and it runs before the router has re-rendered anything, which is what a
 * view transition or pure-GPU cover return morph needs.
 *
 * Under a finger, push and pop stay the touch slide `App` plays with
 * `element.animate` (unchanged from before this file existed); `book-open`
 * is the compositor cover flight of `book-open-morph.ts` (desktop keeps the O3
 * View Transition with frozen glass backdrop), and `book-close` runs
 * the pure-GPU compositor cover-return flight (`book-return-morph.ts`) without
 * `startViewTransition` full-screen snapshot stalls.
 */
/** The router's own entry number, which it keeps in `history.state.idx`. */
function currentIdx(): number {
  const idx = (window.history.state as { idx?: number } | null)?.idx;
  return typeof idx === "number" ? idx : 0;
}

export function createTransitionHistory({ standalone }: { standalone: boolean }): BrowserHistory {
  const history = createBrowserHistory({ window, v5Compat: true });
  const listen = history.listen.bind(history);
  let lastPath = history.location.pathname;
  let lastHref = `${history.location.pathname}${history.location.search}${history.location.hash}`;

  recordRouteEntry(currentIdx(), history.location.pathname, "REPLACE");
  history.listen = (listener: Listener) => listen((update) => {
    recordRouteEntry(currentIdx(), update.location.pathname, update.action);
    const from = lastPath;
    const to = update.location.pathname;
    const toHref = `${to}${update.location.search}${update.location.hash}`;
    // A rapid second tap on the same cover while its open flight is already
    // running must not cancel the in-flight animation into a hard flash.
    if (toHref === lastHref && isBookOpenMorphActive()) {
      return;
    }
    // Applies a route change a running open flight still held back, before this one.
    cancelBookOpenMorph();
    cancelBookReturnMorph();
    lastPath = to;
    lastHref = toHref;
    const kind = routeMotion(update.action, from, to, { standalone });
    const coarse = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    if (!kind || (coarse && (kind === "push" || kind === "pop"))) {
      listener(update);
      return;
    }
    // iPhone native 120 Hz snapshot-overlay transitions (single-sweep full-bleed
    // open + symmetric close, with crisp fade under Reduce Motion). iPad, Mac,
    // Android, and plain browsers keep the existing web paths below unchanged.
    if (isNativeBookTransitionAvailable() && (kind === "book-open" || kind === "book-close")) {
      const reducedMotion = prefersReducedMotion();
      if (kind === "book-open") {
        const bookId = decodeURIComponent(to.split("/")[2] ?? "");
        const book = getCachedBook(bookId);
        const sourceEl = bookId ? findCloseCoverElement(bookId) : null;
        const rect = sourceEl?.getBoundingClientRect() ?? null;
        const cached = getBookCoverSnapshot(bookId);
        const domSnapshot = resolveCoverFromDom(sourceEl);
        const fallback = fallbackCoverSnapshot(bookId);
        const started = runNativeBookOpen({
          bookId,
          sourceRect: rect
            ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
            : null,
          cornerRadius: parseCornerRadiusPx(
            domSnapshot?.borderRadius || cached?.borderRadius || fallback?.borderRadius,
          ),
          paperColor: readBookOpenBackground(bookId),
          coverPath: book?.cover_thumb ?? book?.cover_data ?? null,
          coverSrc: cached?.coverSrc || domSnapshot?.coverSrc || fallback?.coverSrc || null,
          title: cached?.title || domSnapshot?.title || fallback?.title || "",
          author: book?.author ?? "",
          reducedMotion,
          acquireIsolation: acquireBookMorphIsolation,
          updateRoute: async () => {
            const committed = waitForRouteCommit();
            listener(update);
            await committed;
          },
          onFinish: () => nameBookCover(null),
        });
        if (started) return;
      } else {
        const bookId = decodeURIComponent(from.split("/")[2] ?? "");
        const book = getCachedBook(bookId);
        const cached = getBookCoverSnapshot(bookId);
        const fallback = fallbackCoverSnapshot(bookId);
        const started = runNativeBookClose({
          bookId,
          paperColor: readReaderBackground(),
          coverPath: book?.cover_thumb ?? book?.cover_data ?? null,
          coverSrc: cached?.coverSrc || fallback?.coverSrc || null,
          title: cached?.title || fallback?.title || "",
          author: book?.author ?? "",
          cornerRadius: parseCornerRadiusPx(cached?.borderRadius || fallback?.borderRadius),
          reducedMotion,
          acquireIsolation: acquireBookMorphIsolation,
          onBegin: beginBookReturnMorph,
          onSettle: settleBookReturnMorph,
          updateRoute: async () => {
            const committed = waitForRouteCommit();
            listener(update);
            await committed;
          },
          resolveTarget: () => {
            const targetEl = bookId ? findCloseCoverElement(bookId) : null;
            const rect = targetEl?.getBoundingClientRect() ?? null;
            const domSnapshot = resolveCoverFromDom(targetEl);
            const liveBook = getCachedBook(bookId);
            return {
              targetRect: rect
                ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
                : null,
              cornerRadius: parseCornerRadiusPx(
                domSnapshot?.borderRadius || cached?.borderRadius || fallback?.borderRadius,
              ),
              coverPath: liveBook?.cover_thumb ?? liveBook?.cover_data ?? null,
              coverSrc: cached?.coverSrc || domSnapshot?.coverSrc || fallback?.coverSrc || null,
              title: cached?.title || domSnapshot?.title || fallback?.title || "",
              hideTarget: targetEl
                ? () => {
                    const prevVisibility = targetEl.style.visibility;
                    targetEl.style.visibility = "hidden";
                    return () => {
                      targetEl.style.visibility = prevVisibility;
                    };
                  }
                : undefined,
            };
          },
          onFinish: () => nameBookCover(null),
        });
        if (started) return;
      }
    }
    // Book open/close under reduced motion cuts immediately with zero animation.
    if (shouldSkipRouteTransition(kind)) {
      nameBookCover(null);
      listener(update);
      return;
    }
    // Book close runs as a pure-GPU cached cover flight (works even without
    // View Transitions and avoids full-page iframe snapshot freezes).
    if (kind === "book-close") {
      const bookId = decodeURIComponent(from.split("/")[2] ?? "");
      runBookReturnMorph({
        bookId,
        fallbackCover: fallbackCoverSnapshot(bookId),
        updateRoute: async () => {
          const committed = waitForRouteCommit();
          listener(update);
          await committed;
        },
        onFinish: () => nameBookCover(null),
      });
      return;
    }
    // Book open under a finger: the reverse cover flight, pure WAAPI on the
    // compositor. No full-page snapshot and nothing frozen while the reader
    // route commits; works on WebKit builds without view transitions too.
    if (kind === "book-open" && coarse) {
      const bookId = decodeURIComponent(to.split("/")[2] ?? "");
      runBookOpenMorph({
        bookId,
        fallbackCover: fallbackCoverSnapshot(bookId),
        updateRoute: async () => {
          const committed = waitForRouteCommit();
          listener(update);
          await committed;
        },
        onFinish: () => nameBookCover(null),
      });
      return;
    }
    // No view transitions (macOS 12): cut immediately for non-book-close routes.
    if (!viewTransitionsAvailable()) {
      nameBookCover(null);
      listener(update);
      return;
    }
    const releaseMorphIsolation = kind === "book-open" ? acquireBookMorphIsolation() : null;
    runRouteTransition(
      kind,
      async () => {
        const committed = waitForRouteCommit();
        listener(update);
        await committed;
      },
      {
        onFinish: () => {
          releaseMorphIsolation?.();
          nameBookCover(null);
        },
      },
    );
  });
  return history;
}
