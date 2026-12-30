import { useTranslation } from "react-i18next";
import { fitRidgeBars, type RidgeBar } from "./book-open-card-view";

/**
 * The bar-only half of the Book Open Card's "which chapter is hardest" block
 * (`docs/impls/archive/book-open-card-mockup.html` §6).
 *
 * Deliberately just the bars: which sentence goes above them ("hardest
 * around X" vs "nothing stands out") differs by caller and by
 * `RidgeState.kind`, and belongs to whichever component is already reading
 * that state to pick its copy.
 */
interface RidgeChartProps {
  bars: RidgeBar[];
  /** The bar to name on the axis, right under it. */
  peak?: { sectionOrder: number; label: string };
  showAxisLabels?: boolean;
  className?: string;
}

const TIER_CLASS: Record<RidgeBar["tier"], string> = {
  hi: "bg-accent",
  mid: "bg-accent/45",
  none: "bg-border",
};

/** Rough width: a Chinese character takes the room of two Latin letters. */
function labelUnits(label: string): number {
  return [...label].reduce((sum, char) => sum + (/[\u2e80-\uffef]/.test(char) ? 2 : 1), 0);
}

export default function RidgeChart({
  bars,
  peak,
  showAxisLabels = true,
  className = "",
}: RidgeChartProps) {
  const { t } = useTranslation();
  if (bars.length === 0) return null;
  const fitted = fitRidgeBars(bars);
  // The peak stands for its group, so it is always one of the fitted bars.
  const peakIndex = peak ? fitted.findIndex((bar) => bar.sectionOrder === peak.sectionOrder) : -1;
  const peakAt = peakIndex >= 0 ? (peakIndex + 0.5) / fitted.length : null;
  // A short 「第 43 章」 leaves room for both ends unless it is near one. A long
  // name needs the row to itself, held inside the chart.
  const long = labelUnits(peak?.label ?? "") > 12;
  const atStart = peakAt !== null && peakAt < (long ? 0.35 : 0.2);
  const atEnd = peakAt !== null && peakAt > (long ? 0.65 : 0.8);

  return (
    <div className={className}>
      <div className="flex h-[30px] items-stretch gap-[2px]" role="img" aria-hidden="true">
        {fitted.map((bar) => (
          <div
            key={bar.sectionOrder}
            title={bar.chapterTitle ?? undefined}
            className="relative flex h-full min-w-[2px] flex-1 flex-col justify-end"
          >
            <div
              className={`w-full rounded-t-[2px] ${TIER_CLASS[bar.tier]}`}
              style={{ height: `${bar.heightPercent}%` }}
            />
          </div>
        ))}
      </div>
      {showAxisLabels ? (
        <div className="relative mt-1.5 flex min-h-3.5 justify-between text-micro text-text-muted">
          <span>{atStart || (long && peakAt !== null) ? null : t("bookOpenCard.chapterAxisStart")}</span>
          {peak && peakAt !== null ? (
            <span
              className={`absolute top-0 ${long ? (atStart || atEnd ? "max-w-[75%]" : "max-w-[60%]") : ""} truncate font-semibold text-accent-text ${atStart ? "left-0" : atEnd ? "right-0" : "-translate-x-1/2"}`}
              style={atStart || atEnd ? undefined : { left: `${peakAt * 100}%` }}
            >
              {peak.label}
            </span>
          ) : null}
          <span>{atEnd || (long && peakAt !== null) ? null : t("bookOpenCard.chapterAxisEnd")}</span>
        </div>
      ) : null}
    </div>
  );
}
