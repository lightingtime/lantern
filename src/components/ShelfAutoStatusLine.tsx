import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Check } from "./icons";
import Spinner from "./ui/Spinner";
import Button from "./ui/Button";
import BottomSheet from "./ui/BottomSheet";
import { pushKeyLayer } from "./layer-stack";
import { Presence, presencePortal } from "./presence";
import { openSettings } from "./settings-open";
import { useCoarsePointer } from "../hooks/useCoarsePointer";
import {
  formatShelfAutoDoneLine,
  formatShelfCardProgress,
  skippedPartsOf,
  type ShelfAutoActions,
  type ShelfAutoItem,
  type ShelfAutoView,
} from "../hooks/useShelfAutoStatus";
import { chapterUnit } from "../utils/shelfChapters";
import ShelfChapterDetails, { ReadyRing, type OnPrepare } from "./ShelfChapterDetails";
import { aiFailureOf, aiFailureSentence } from "../utils/aiFailure";

/** The wait mark: the progress ring's track, dashed. Same 12px slot as the small spinner. */
function WaitRing() {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0 text-text-muted">
      <circle cx="6" cy="6" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 2.2" />
    </svg>
  );
}

/**
 * The line under a book's title while background work gets it ready: 整理中
 * 3/5 · 等待整理 · 稍后接着整理 · 已暂停 · 整理好了 · 整理停下了 · 查看. A button of its own (the
 * cover still opens the book) that opens the per-job list.
 *
 * `compact` is the phone's three-across shelf, where 「整理中 3/5」 becomes
 * 「3/5」 and the stop 「停下了」.
 */
export default function ShelfAutoStatusLine({
  view,
  title,
  compact = false,
  actions,
  onPrepare,
  className = "",
}: {
  view: ShelfAutoView;
  title: string;
  compact?: boolean;
  actions: ShelfAutoActions;
  onPrepare: OnPrepare;
  className?: string;
}) {
  const { t, i18n } = useTranslation();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { chapters } = view;
  // How far the chosen chapters are; of a book at rest or ready, in grey.
  const chaptersLine = chapters && chapters.count > 0 && !(compact && view.paused) && (view.paused || view.state === "running" || view.state === "done")
    ? t(`shelfAuto.range.line.${compact ? "short" : view.paused ? "paused" : view.state}`, {
      done: view.state === "done" ? chapters.ready : chapters.done,
      total: view.state === "done" ? chapters.count : chapters.total,
      unit: chapterUnit(chapters, t),
    })
    : null;
  const runningLine = chaptersLine ?? (view.paused ? t("shelfAuto.paused") : null) ?? (view.state === "running" ? formatShelfCardProgress(view, t, i18n.language, compact) : null);
  const spokenLine = runningLine ?? (view.state === "done" ? formatShelfAutoDoneLine(view, t) : t(`shelfAuto.state.${view.state}`));

  let content: React.ReactNode;
  if (view.paused || (chapters && view.state === "done")) {
    content = (
      <>
        {chapters && chapters.count > 0
          ? view.state === "done"
            ? <ReadyRing done={chapters.ready} total={chapters.count} />
            : <ReadyRing done={chapters.done} total={chapters.total} />
          : <WaitRing />}
        <span className="truncate tabular-nums">{runningLine}</span>
      </>
    );
  } else if (view.state === "running") {
    content = (
      <>
        <Spinner size="sm" className="text-accent-text" fallback={<WaitRing />} />
        <span className="truncate tabular-nums">
          {runningLine}
        </span>
      </>
    );
  } else if (view.state === "queued" || view.state === "retrying") {
    content = (
      <>
        <WaitRing />
        <span className="truncate">{t(`shelfAuto.${view.state}${compact ? "Short" : ""}`)}</span>
      </>
    );
  } else if (view.state === "done") {
    content = (
      <span className="flex min-w-0 items-center gap-1 text-success-text">
        <Check size={12} className="shrink-0" />
        <span className="truncate tabular-nums">{formatShelfAutoDoneLine(view, t, compact)}</span>
      </span>
    );
  } else {
    content = (
      <span className="truncate text-danger-text">
        {compact ? t("shelfAuto.stoppedShort") : (
          <>
            {t("shelfAuto.stopped")}
            {" · "}
            <span className="underline underline-offset-2">{t("shelfAuto.look")}</span>
          </>
        )}
      </span>
    );
  }

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        data-shelf-auto={view.state}
        aria-haspopup="dialog"
        aria-label={`${t("shelfAuto.heading")}: ${spokenLine}`}
        onClick={(event) => {
          event.stopPropagation();
          setAnchor(event.currentTarget.getBoundingClientRect());
        }}
        onContextMenu={(event) => event.stopPropagation()}
        className={`flex h-5 min-w-0 max-w-full cursor-pointer items-center gap-1.5 text-caption text-text-secondary hover:text-text-primary ${className}`}
      >
        {content}
      </button>
      <Presence>{anchor && (
        <ShelfAutoDetails
          view={view}
          title={title}
          anchor={anchor}
          onClose={() => {
            setAnchor(null);
            buttonRef.current?.focus();
          }}
          actions={actions}
          onPrepare={onPrepare}
        />
      )}</Presence>
    </>
  );
}

function itemValue(item: ShelfAutoItem, t: (key: string, values?: Record<string, unknown>) => string) {
  if (item.state === "done") return <span className="text-success-text">{t("shelfAuto.item.done")}</span>;
  if (item.state === "failed") return <span className="text-danger-text">{t("shelfAuto.item.stopped")}</span>;
  if (item.state === "retrying") return <span>{t("shelfAuto.item.retrying")}</span>;
  if (item.state === "skipped") {
    return <span className="tabular-nums">{skippedPartsOf(item, t) ?? t("shelfAuto.item.skipped")}</span>;
  }
  if (item.total) {
    const key = item.job === "grounding_context" ? "shelfAuto.item.passages" : "shelfAuto.item.chapters";
    return <span className="tabular-nums">{t(key, { done: item.done ?? 0, total: item.total })}</span>;
  }
  return <span>{t(item.state === "running" ? "shelfAuto.item.running" : "shelfAuto.item.queued")}</span>;
}

function jobTitleKey(job: string): string {
  return job === "difficulty" ? "shelfAuto.job.difficulty" : `settings.autoAnalysis.job.${job}.title`;
}

/**
 * The per-job list: what is done, how far, what is waiting, and why it
 * stopped. A popover beside the line on a desktop, a bottom sheet on a phone.
 */
function ShelfAutoDetails({
  view,
  title,
  anchor,
  onClose,
  actions: given,
  onPrepare,
}: {
  view: ShelfAutoView;
  title: string;
  anchor: DOMRect;
  onClose: () => void;
  actions: ShelfAutoActions;
  onPrepare: OnPrepare;
}) {
  const { t } = useTranslation();
  const coarse = useCoarsePointer();
  const total = view.items.length;
  const { chapters } = view;
  // Each button is an answer: the panel goes, and the line says what came of it.
  const actions = {
    retry: (id: string) => { onClose(); given.retry(id); },
    pause: (id: string) => { onClose(); given.pause(id); },
    goOn: (id: string) => { onClose(); given.goOn(id); },
  };
  const stoppedOn = view.items.find((item) => item.state === view.state && item.error);
  const skipped = view.items.some((item) => item.state === "skipped");
  const error = stoppedOn?.error ?? chapters?.error;
  // Not the model's doing: the file gave no text (`chapters::cannot_be_read`).
  const unreadable = error === "AI_INDEX_NOT_READY";
  const reason = view.hold
    ? aiFailureSentence({ kind: view.hold.kind as never, code: null, services: [view.hold] }, t)
    : unreadable
      ? t("shelfAuto.unreadable")
      : error
        ? aiFailureSentence(aiFailureOf(error), t)
        : null;
  const toSettings = () => {
    onClose();
    openSettings(view.hold ? { section: "services", view: "models" } : "autoAnalysis");
  };

  const body = chapters ? (
    <ShelfChapterDetails view={view} chapters={chapters} reason={reason} actions={actions}
      onPrepare={(run) => { onClose(); onPrepare(run); }} onSettings={unreadable && !view.hold ? undefined : toSettings} />
  ) : (
    <div className="flex flex-col">
      <p className="text-caption text-text-secondary">
        {t("shelfAuto.summary", { done: view.finished, total })}
      </p>
      <ul className="mt-2">
        {view.items.map((item) => (
          <li key={item.job} className="flex items-center justify-between gap-3 border-t border-border py-2 text-callout">
            <span className="min-w-0 truncate text-text-primary">{t(jobTitleKey(item.job))}</span>
            <span className="shrink-0 text-text-secondary">{itemValue(item, t)}</span>
          </li>
        ))}
      </ul>
      {view.paused && <p className="mt-2 text-caption text-text-secondary">{t("shelfAuto.pausedNote")}</p>}
      {(view.paused || view.state === "running" || view.state === "queued") && (
        <div className="mt-3 flex justify-end">
          <Button variant="secondary" size="sm" onClick={() => (view.paused ? actions.goOn : actions.pause)(view.bookId)}>
            {t(view.paused ? "shelfAuto.goOn" : "shelfAuto.pause")}
          </Button>
        </div>
      )}
      {view.state === "retrying" && !view.paused && (
        <>
          {reason && <p className="mt-2 text-caption text-text-secondary">{reason}</p>}
          <p className="mt-1 text-caption text-text-secondary">{t("shelfAuto.retryingNote")}</p>
          <div className="mt-3 flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => actions.retry(view.bookId)}>
              {t("shelfAuto.retryNow")}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => actions.pause(view.bookId)}>
              {t("shelfAuto.pause")}
            </Button>
          </div>
        </>
      )}
      {view.state === "done" && skipped && (
        <>
          <p className="mt-2 text-caption text-text-secondary">{t("shelfAuto.skippedNote")}</p>
          <div className="mt-3 flex justify-end">
            <Button variant="secondary" size="sm" onClick={() => actions.retry(view.bookId)}>
              {t("common.retry")}
            </Button>
          </div>
        </>
      )}
      {view.state === "failed" && !view.paused && (
        <>
          {reason && <p className="mt-2 text-caption text-danger-text">{reason}</p>}
          <div className="mt-3 flex justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={toSettings}
            >
              {t("ai.failure.action.settings")}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => actions.retry(view.bookId)}>
              {t("common.retry")}
            </Button>
          </div>
        </>
      )}
    </div>
  );

  if (coarse) {
    return (
      <BottomSheet open onClose={onClose} title={title}>
        <div className="px-4 pb-4">{body}</div>
      </BottomSheet>
    );
  }
  return <DetailsPopover anchor={anchor} title={title} onClose={onClose}>{body}</DetailsPopover>;
}

const POPOVER_WIDTH = 300;
const EDGE = 8;

function DetailsPopover({
  anchor,
  title,
  onClose,
  children,
}: {
  anchor: DOMRect;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const [top, setTop] = useState(anchor.bottom + 6);
  const left = Math.max(EDGE, Math.min(anchor.left, window.innerWidth - POPOVER_WIDTH - EDGE));

  // Below the line, or above it when there is no room underneath.
  useLayoutEffect(() => {
    const height = ref.current?.offsetHeight ?? 0;
    if (anchor.bottom + 6 + height > window.innerHeight - EDGE) {
      setTop(Math.max(EDGE, anchor.top - 6 - height));
    }
  }, [anchor]);

  useEffect(() => {
    const onClose = () => closeRef.current();
    const popLayer = pushKeyLayer({ onEscape: onClose });
    // `pointerdown`, as the shelf's context menu does: a touch's synthetic
    // mouse burst must not read as a press outside.
    const outside = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside);
    ref.current?.focus();
    return () => {
      popLayer();
      document.removeEventListener("pointerdown", outside);
    };
  }, []);

  return presencePortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={`${title} · ${t("shelfAuto.heading")}`}
      tabIndex={-1}
      className="motion-pop surface-menu fixed z-(--layer-popover) p-4 outline-none"
      style={{ left, top, width: POPOVER_WIDTH }}
    >
      <h3 className="truncate font-serif text-subhead font-semibold text-text-primary">{title}</h3>
      {children}
    </div>,
    document.body,
  );
}
