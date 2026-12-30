import { useCallback, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import type { GraphPerson } from "./ego-layout";
import { DASH, GROUP_CLASS, TIE_CLASS, TIE_GROUPS, type TieGroup } from "./graph-constants";
import { GROUPS, type PersonGroup } from "./groups";

/** The one step beside a selected person, inside a panel marked `data-graph-stage`. Small, because it covers lines and names. */
export function DetailsButton({ person, style, onOpenPerson }: { person: GraphPerson; style: CSSProperties; onOpenPerson: (id: string) => void }) {
  const { t } = useTranslation();
  // It can go while the keyboard is on it.
  const ref = useCallback((button: HTMLButtonElement) => () => {
    if (button === document.activeElement) {
      button.closest<HTMLElement>("[data-graph-stage]")?.focus({ preventScroll: true });
    }
  }, []);
  return (
    <button
      ref={ref}
      type="button"
      title={t("readerXray.openPerson", { name: person.name })}
      className="motion-float surface-menu absolute z-10 cursor-pointer truncate border border-border p-0 text-center text-caption font-medium text-accent-text hover:bg-bg-input"
      style={style}
      onClick={() => onOpenPerson(person.id)}
    >
      {t("peopleGraph.details")}
    </button>
  );
}

/** A person's name on their place. A long one is set smaller, so that a phone shows it whole. */
export function PillName({ children }: { children: string }) {
  return <span className={`max-w-full truncate font-semibold ${children.length > 13 ? "text-caption" : "text-body"}`}>{children}</span>;
}

/** What the colours in the picture mean; only those that are in it. */
export function GroupKey({ shown }: { shown: ReadonlySet<PersonGroup | undefined> }) {
  const { t } = useTranslation();
  const groups = GROUPS.filter((group) => shown.has(group));
  return groups.length === 0 ? null : (
    <span className="flex basis-full flex-wrap gap-x-4 gap-y-1">
      {groups.map((group) => (
        <span key={group} className="flex items-center gap-1.5">
          <span aria-hidden="true" className={`h-3 w-4 rounded-sm border ${GROUP_CLASS[group].name}`} />
          {t(`peopleGraph.group.${group}`)}
        </span>
      ))}
    </span>
  );
}

/** What a solid, a dashed and a dotted line mean. */
export function LineKinds() {
  const { t } = useTranslation();
  return (["stated", "said", "inferred"] as const).map((kind) => (
    <span key={kind} className="flex items-center gap-1.5">
      <svg aria-hidden="true" width="26" height="8" className="stroke-text-muted">
        <line x1="1" y1="4" x2="25" y2="4" strokeWidth="2" strokeDasharray={DASH[kind]} strokeLinecap="round" />
      </svg>
      {t(`peopleGraph.key.${kind}`)}
    </span>
  ));
}

/** What the colour of a line means; only those that are drawn. */
export function TieKey({ shown }: { shown: ReadonlySet<TieGroup> }) {
  const { t } = useTranslation();
  return (
    <span className="flex flex-wrap gap-x-4 gap-y-1">
      {t("peopleGraph.lines")}
      {TIE_GROUPS.filter((group) => shown.has(group)).map((group) => (
        <span key={group} className="flex items-center gap-1.5">
          <svg aria-hidden="true" width="26" height="8" className={TIE_CLASS[group]}>
            <line x1="1" y1="4" x2="25" y2="4" strokeWidth="3" strokeLinecap="round" />
          </svg>
          {t(`peopleGraph.line.${group}`)}
        </span>
      ))}
    </span>
  );
}
