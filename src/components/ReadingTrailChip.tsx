import { useState } from "react";
import { useTranslation } from "react-i18next";
import { trailTitles, type VisitedPlace } from "../services/reading-trail";
import { ChevronDown, ChevronRight, X } from "./icons";

/**
 * The places a question carries (`reading-trail.ts`): the books on one line,
 * and on a press every place with the sentence that goes along. Above the
 * composer it can be removed; on a sent question it only says what was sent.
 */
export default function ReadingTrailChip({ places, onDismiss }: {
  places: readonly VisitedPlace[];
  onDismiss?: () => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className={onDismiss
      ? "flex items-start gap-2 rounded-item border-l-2 border-accent bg-accent-bg px-2.5 py-2"
      : "border-l-2 border-accent pl-3 pt-0.5"}
    >
      <div className="min-w-0 flex-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full cursor-pointer items-center gap-1 text-left text-caption font-medium tracking-[-0.08px] text-text-muted hover:text-text-primary"
        >
          <Chevron size={12} className="shrink-0" />
          {t("aiPanel.trail.label", { count: places.length })}
        </button>
        {open ? (
          <ol className="mt-1 max-h-40 space-y-1 overflow-y-auto text-caption tracking-[-0.08px] text-text-muted">
            {places.map((place, index) => (
              <li key={index}>
                <span>{[place.title, place.chapter].filter(Boolean).join(" · ")}</span>
                {place.text && <p className="italic">{place.text}</p>}
              </li>
            ))}
          </ol>
        ) : (
          <p className="truncate text-caption tracking-[-0.08px] text-text-muted">{trailTitles(places).join(" · ")}</p>
        )}
      </div>
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          title={t("aiPanel.trail.dismiss")}
          aria-label={t("aiPanel.trail.dismiss")}
          className="tap-44 flex size-[18px] shrink-0 cursor-pointer items-center justify-center rounded-item hover:bg-bg-input"
        >
          <X size={14} className="text-text-muted" />
        </button>
      )}
    </div>
  );
}
