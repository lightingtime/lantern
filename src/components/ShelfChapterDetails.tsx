import { useTranslation } from "react-i18next";

import Button from "./ui/Button";
import { prepareWholeBookLabel, type ShelfAutoActions, type ShelfAutoView, type ShelfChapters } from "../hooks/useShelfAutoStatus";
import { chapterRunsLabel, chapterUnit, nextRun, readyOfOrder } from "../utils/shelfChapters";

/** Get chapters ready, or the whole book (`null`). */
export type OnPrepare = (chapters: [number, number] | null) => void;
type PanelActions = Pick<ShelfAutoActions, "retry" | "pause" | "goOn">;

const share = (part: number, whole: number) => `${whole > 0 ? (part / whole) * 100 : 0}%`;

/** How much of the book is ready, as a grey ring: green is for the whole book. */
export function ReadyRing({ done, total }: { done: number; total: number }) {
  const length = 2 * Math.PI * 4.75;
  // One chapter of a long book is still to be seen.
  const part = done > 0 && total > 0 ? Math.max(done / total, 0.04) * length : 0;
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0 -rotate-90" fill="none" strokeWidth="1.5">
      <circle cx="6" cy="6" r="4.75" className="stroke-current opacity-30" />
      <circle cx="6" cy="6" r="4.75" className="stroke-current" strokeDasharray={`${part} ${length}`} />
    </svg>
  );
}

/** What the panel under the shelf's line says about chosen chapters. */
export default function ShelfChapterDetails({
  view,
  chapters,
  reason,
  actions,
  onPrepare,
  onSettings,
}: {
  view: ShelfAutoView;
  chapters: ShelfChapters;
  reason: string | null;
  actions: PanelActions;
  onPrepare: OnPrepare;
  /** Left out when no setting would help. */
  onSettings?: () => void;
}) {
  const { t } = useTranslation();
  const { bookId } = view;
  const unit = chapterUnit(chapters, t);
  if (view.state === "done") return <Ready view={view} chapters={chapters} actions={actions} onPrepare={onPrepare} />;

  // Without an index there is nothing to count: only how the order stands.
  const counted = chapters.count > 0;
  const ready = readyOfOrder(chapters);
  const heading = view.paused ? "paused" : view.state === "running" ? "doing" : view.state === "failed" ? "stopped" : "waiting";
  return (
    <div className="flex flex-col">
      <p className="text-caption text-text-secondary">
        {counted
          ? t(`shelfAuto.range.${heading}`, { chapters: chapterRunsLabel(chapters, chapters.askedRanges, t) })
          : t(view.paused ? "shelfAuto.paused" : `shelfAuto.state.${view.state}`)}
      </p>
      {counted && (
        <>
          <div className="mt-3 flex items-baseline justify-between gap-3">
            <span className="text-title font-semibold tabular-nums text-text-primary">
              {t("shelfAuto.range.count", { done: chapters.done, total: chapters.total, unit })}
            </span>
            {view.state === "running" && !view.paused && chapters.current !== undefined && (
              <span className="text-caption tabular-nums text-text-secondary">
                {t("shelfAuto.range.current", { number: chapters.current, unit })}
              </span>
            )}
          </div>
          <div className="mt-2 h-1 overflow-hidden rounded-full bg-bg-input">
            <div
              className={`h-full rounded-full ${view.paused ? "bg-text-muted" : "bg-accent"}`}
              style={{ width: share(chapters.done, chapters.total) }}
            />
          </div>
        </>
      )}
      {ready.length > 0 && (
        <p className="mt-3 text-caption text-text-secondary">
          {t("shelfAuto.range.readable", { chapters: chapterRunsLabel(chapters, ready, t) })}
        </p>
      )}
      {reason && (
        <p className={`mt-2 text-caption ${view.state === "failed" ? "text-danger-text" : "text-text-secondary"}`}>{reason}</p>
      )}
      {(view.paused || view.state !== "failed") && (
        <p className="mt-1 text-caption text-text-secondary">
          {t(view.paused ? "shelfAuto.pausedNote" : view.state === "retrying" ? "shelfAuto.retryingNote" : "shelfAuto.pauseNote")}
        </p>
      )}
      <div className="mt-3 flex justify-end gap-2">
        {view.state === "failed" && !view.paused && onSettings && (
          <Button variant="ghost" size="sm" onClick={onSettings}>{t("ai.failure.action.settings")}</Button>
        )}
        {view.state === "retrying" && !view.paused && (
          <Button variant="ghost" size="sm" onClick={() => actions.retry(bookId)}>{t("shelfAuto.retryNow")}</Button>
        )}
        {view.paused ? (
          <Button variant="secondary" size="sm" onClick={() => actions.goOn(bookId)}>{t("shelfAuto.goOn")}</Button>
        ) : view.state === "failed" ? (
          <Button variant="secondary" size="sm" onClick={() => actions.retry(bookId)}>{t("common.retry")}</Button>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => actions.pause(bookId)}>{t("shelfAuto.pause")}</Button>
        )}
      </div>
    </div>
  );
}

/** The order is at its end: which part of the book is ready. */
function Ready({ view, chapters, actions, onPrepare }: {
  view: ShelfAutoView;
  chapters: ShelfChapters;
  actions: PanelActions;
  onPrepare: OnPrepare;
}) {
  const { t, i18n } = useTranslation();
  const { count, ready, readyRanges } = chapters;
  const unit = chapterUnit(chapters, t);
  const next = nextRun(chapters);
  const skipped = chapters.total - chapters.done;
  const row = "flex items-baseline justify-between gap-3 border-t border-border py-2 text-callout";
  return (
    <div className="flex flex-col">
      <p className="text-caption text-text-secondary">{t("shelfAuto.range.readyOf", { done: ready, total: count, unit })}</p>
      <div className="relative mt-3 h-1.5 overflow-hidden rounded-full bg-bg-input" aria-hidden="true">
        {readyRanges.map(([first, last]) => (
          <span
            key={first}
            className="absolute inset-y-0 min-w-1 rounded-full bg-success"
            style={{ left: share(first - 1, count), width: share(last - first + 1, count) }}
          />
        ))}
      </div>
      <div className="mt-1 mb-2 flex justify-between text-caption tabular-nums text-text-muted" aria-hidden="true">
        <span>1</span>
        <span>{count}</span>
      </div>
      {ready > 0 && (
        <div className={row}>
          <span className="min-w-0 tabular-nums text-text-primary">{chapterRunsLabel(chapters, readyRanges, t)}</span>
          <span className="shrink-0 text-success-text">{t("shelfAuto.item.done")}</span>
        </div>
      )}
      {count > ready && (
        <div className={row}>
          <span className="tabular-nums text-text-primary">{t("shelfAuto.range.rest", { amount: count - ready, unit })}</span>
          <span className="shrink-0 text-text-secondary">{t("shelfAuto.range.notYet")}</span>
        </div>
      )}
      {skipped > 0 && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-caption text-text-secondary">{t("shelfAuto.skippedNote")}</p>
          <Button variant="ghost" size="sm" onClick={() => actions.retry(view.bookId)}>{t("common.retry")}</Button>
        </div>
      )}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => onPrepare(null)}>
          {prepareWholeBookLabel(t, i18n.language)}
        </Button>
        {next && (
          <Button variant="secondary" size="sm" onClick={() => onPrepare(next)}>
            {t("shelfAuto.range.next", { amount: next[1] - next[0] + 1, unit })}
          </Button>
        )}
      </div>
    </div>
  );
}
