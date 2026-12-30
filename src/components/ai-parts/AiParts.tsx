import { Component, createRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle } from "../icons.ts";
import Spinner from "../ui/Spinner";
import { useWaitDelay } from "../ui/wait-delay";
import { measurePlaces, settlePlaces, type PlacesBefore } from "./places";
import type { PartsTail, PlannedPart } from "./reveal-plan";
import { useRevealPlan } from "./useRevealPlan";

/** A part with nothing to show for this long says that it is still being written. */
const SLOW_MS = 8000;
/** A wait this long is announced to a screen reader. */
const ANNOUNCE_MS = 2000;

export interface AiPart extends PlannedPart {
  /** Left out when the part draws its own heading inside `render`. */
  heading?: ReactNode;
  headingAction?: ReactNode;
  /** Height in px held while the part is written; text streams inside it. */
  reserve?: number;
  /**
   * The part's body. Rendered in the same position in every phase, so nodes that
   * streamed can stay. Return null for `place` to get the plain grey lines.
   */
  render(phase: "place" | "stream" | "content"): ReactNode;
  /** Without it an empty part is left out, heading and all. */
  emptyText?: string;
  failedText?: string;
  onRetry?(): void;
}

interface AiPartsProps {
  /** What the card is about. A new key starts over: what is written shows at once. */
  cardKey: string;
  /** Read out in the status text: 「正在整理 …」. */
  name: string;
  /** In reading order. Keep the array stable between changes (`useMemo`). */
  parts: readonly AiPart[];
  tail: PartsTail;
  /** Shown once instead of the failure lines when every AI part failed. */
  failureNotice?: ReactNode;
  className?: string;
  sectionClassName?: string;
}

/** Reads the places before React changes them, and settles them after. */
class Places extends Component<{ signature: string; busy: boolean; className: string; children: ReactNode }> {
  private readonly root = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: { signature: string }): PlacesBefore | null {
    return this.root.current && previous.signature !== this.props.signature ? measurePlaces(this.root.current) : null;
  }

  componentDidUpdate(_props: unknown, _state: unknown, before: PlacesBefore | null) {
    if (this.root.current && before) settlePlaces(this.root.current, before);
  }

  render() {
    // The scroll position is corrected by hand (`places.ts`), on every engine alike.
    return (
      <div ref={this.root} aria-busy={this.props.busy} className={`[overflow-anchor:none] ${this.props.className}`}>
        {this.props.children}
      </div>
    );
  }
}

/** Two lines, when a part names no height of its own. */
const DEFAULT_RESERVE = 48;

function GreyLines({ reserve }: { reserve: number }) {
  if (!useWaitDelay()) return null;
  const lines = Math.max(1, Math.min(8, Math.round(reserve / 24)));
  return (
    <div aria-hidden="true" className="ai-block-in">
      {Array.from({ length: lines }, (_, index) => (
        <div key={index} className="flex h-6 items-center">
          <div
            className="h-2.5 animate-pulse rounded-sm bg-border motion-reduce:animate-none"
            style={{ width: index === lines - 1 ? "55%" : index % 2 ? "88%" : "96%" }}
          />
        </div>
      ))}
    </div>
  );
}

function SlowNote() {
  const { t } = useTranslation();
  return useWaitDelay(SLOW_MS)
    ? <span className="ai-block-in ml-auto text-caption text-text-muted">{t("aiParts.stillWriting")}</span>
    : null;
}

/** Mounted while the card is unfinished, so every wait is timed from its own start. */
function WorkingStatus({ name }: { name: string }) {
  const { t } = useTranslation();
  return useWaitDelay(ANNOUNCE_MS) ? t("aiParts.working", { name }) : null;
}

function PartLine({ part, retrying }: { part: AiPart; retrying: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex min-h-9 items-center gap-2 text-caption text-text-muted">
      {retrying ? <Spinner size="sm" /> : <AlertCircle size={14} className="shrink-0 text-danger-text" aria-hidden="true" />}
      <span className="min-w-0 break-words">
        {retrying ? t("aiParts.retrying") : part.failedText ?? t("aiParts.failed")}
      </span>
      {!retrying && part.onRetry ? (
        <button type="button" onClick={part.onRetry} className="tap-44 shrink-0 font-medium text-accent-text hover:opacity-70">
          {t("common.retry")}
        </button>
      ) : null}
    </div>
  );
}

function PartsCard({ cardKey, name, parts, tail, failureNotice, className = "", sectionClassName = "" }: AiPartsProps) {
  const { t } = useTranslation();
  const { views, finished } = useRevealPlan(cardKey, parts, tail);

  const aiViews = views.filter((_, index) => parts[index].origin === "ai");
  const allFailed = Boolean(failureNotice) && finished
    && aiViews.length > 0 && aiViews.every((view) => view.show === "failed");
  const slowId = views.find((view) => view.show === "place")?.id;
  const outcome = views.every((view) => view.arrival === "still")
    ? ""
    : t(views.some((view) => view.show === "failed") ? "aiParts.someFailed" : "aiParts.done", { name });

  return (
    <>
      <Places
        signature={views.map((view) => `${view.id}:${view.show}`).join()}
        busy={!finished}
        className={className}
      >
        {views.map(({ id, show, arrival, joined }, index) => {
          const part = parts[index];
          if (allFailed && part.origin === "ai") {
            return id === aiViews[0].id
              ? <section key={id} data-part={id} className={sectionClassName}>{failureNotice}</section>
              : null;
          }
          if (show === "absent" || joined || (show === "empty" && !part.emptyText)) return null;
          const phase = show === "place" || show === "stream" || show === "content" ? show : null;
          const body = phase ? part.render(phase) : null;
          const lines = show === "place" && body == null;
          const height = show === "place" || show === "stream" ? part.reserve ?? (lines ? DEFAULT_RESERVE : undefined) : undefined;
          const arrives = part.heading !== undefined && arrival === "new" && phase !== "place";
          return (
            <section key={id} data-part={id} data-part-show={show} className={sectionClassName}>
              {part.heading !== undefined ? (
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="text-caption font-semibold text-text-muted">{part.heading}</h3>
                  {id === slowId ? <SlowNote /> : null}
                  {part.headingAction ? <div className="ml-auto">{part.headingAction}</div> : null}
                </div>
              ) : null}
              <div
                data-part-body
                aria-hidden={show === "stream" || undefined}
                className={`${show === "stream" ? "select-none overflow-hidden" : ""} ${arrives ? "ai-block-in" : ""}`}
                style={{ height }}
              >
                {body}
                {lines ? <GreyLines reserve={height ?? DEFAULT_RESERVE} /> : null}
                {show === "empty" ? <p className="flex min-h-9 items-center text-caption text-text-muted">{part.emptyText}</p> : null}
                {show === "failed" || show === "retrying" ? <PartLine part={part} retrying={show === "retrying"} /> : null}
              </div>
            </section>
          );
        })}
      </Places>
      <div role="status" className="sr-only">{finished ? outcome : <WorkingStatus name={name} />}</div>
    </>
  );
}

/**
 * A card that several AI requests fill. It keeps each part's place, fills them
 * in reading order, and never holds a finished part longer than two seconds
 * (`reveal-plan.ts`). The caller owns the requests and what is saved.
 */
export default function AiParts(props: AiPartsProps) {
  return <PartsCard key={props.cardKey} {...props} />;
}
