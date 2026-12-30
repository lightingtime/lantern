import { AlertCircle, BookOpen } from "../../components/icons";
import type { CardChip } from "./answer-fold";
import { useTranslation } from "react-i18next";

/**
 * The bookmark ear (design §12): a small tab on the right edge that keeps an
 * answer in reach. It holds the conversation when the right card is shut
 * while an answer is still being written, and learning cards whose sentence a
 * page turn took away (`answer-fold.ts`). Its dot breathes while what it holds
 * is still being written; a click brings it back.
 */
export default function ReaderBookmarkEar({
  holds,
  chip,
  writing,
  onOpen,
}: {
  holds: "conversation" | "cards";
  chip?: CardChip;
  writing: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const label = holds === "cards" ? t("reader.side.foldedCards") : t("reader.side.answerWaiting");
  if (chip) {
    const status = chip === "pending" ? t("ai.thinking")
      : chip === "ready" ? t("indexManager.stateShort.ready") : t("indexManager.stateShort.failed");
    const Icon = chip === "failed" ? AlertCircle : BookOpen;
    return (
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${label} · ${status}`}
        aria-live="polite"
        title={label}
        className="motion-pop absolute bottom-4 right-4 z-(--layer-float) flex h-9 cursor-pointer items-center gap-2 rounded-full border border-border bg-bg-surface px-3 shadow-popover transition-colors hover:bg-bg-muted"
      >
        <Icon size={16} aria-hidden />
        <span
          aria-hidden
          className={chip === "pending"
            ? "size-2 animate-pulse rounded-full border border-accent motion-reduce:animate-none"
            : chip === "ready" ? "size-2 rounded-full bg-accent" : "hidden"}
        />
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={label}
      title={label}
      className="absolute right-0 top-1/3 z-30 grid h-9 w-7 cursor-pointer place-items-center rounded-l-lg border border-r-0 border-border bg-bg-surface shadow-popover transition-colors hover:bg-bg-muted"
    >
      <span
        aria-hidden
        className={writing
          ? "size-2 rounded-full bg-accent animate-pulse motion-reduce:animate-none"
          : "size-2 rounded-full bg-accent"}
      />
    </button>
  );
}
