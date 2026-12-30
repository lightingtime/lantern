import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft } from "./icons.ts";
import DictionaryPanel from "./DictionaryPanel";
import ReaderChapterPanel from "./ReaderChapterPanel";
import ReaderNotesPanel from "./ReaderNotesPanel";
import ReaderXrayPanel, { type XraySubject } from "./ReaderXrayPanel";
import PanelTabs, { type PanelTab } from "./ui/PanelTabs";
import type { TracesTab } from "../pages/reader/side-panel";

interface ReaderTracesPanelProps {
  tab: TracesTab;
  onTabChange: (tab: TracesTab) => void;
  notesProps: ComponentProps<typeof ReaderNotesPanel>;
  vocabProps: ComponentProps<typeof DictionaryPanel>;
  xrayProps: ComponentProps<typeof ReaderXrayPanel>;
  /** Wide only: 「本章」 and the way back to it from a whole-book list. */
  chapterProps?: Omit<ComponentProps<typeof ReaderChapterPanel>, "onOpenPerson">;
}

/**
 * 划线笔记 / "Highlights & Notes" (internal id: traces): everything the reader
 * left in this book, docked in one panel
 * with three tabs — 笔记, 生词, 语境. Each tab mounts only its own component,
 * the "one active at a time" behaviour they have always had.
 *
 * There used to be five. 书签 and 划线 were separate tabs beside 笔记, which
 * asked the reader to know which of the three had produced the thing they were
 * looking for before they could go look for it. They are one list now — see
 * `ReaderNotesPanel` — and the three that remain are three genuinely different
 * questions: what I marked, what I looked up, what this book has said so far.
 *
 * On a wide screen the panel opens on 「本章」 instead (`ReaderChapterPanel`,
 * design §12): this chapter's traces as one list, with these three tabs one
 * link away as the whole book's.
 *
 * Unmounting 语境 on a tab change is fine and deliberate: what it shows
 * is on file in the backend, so reopening the tab on the same subject restores
 * it without another AI call.
 */
export default function ReaderTracesPanel({ tab, onTabChange, notesProps, vocabProps, xrayProps, chapterProps }: ReaderTracesPanelProps) {
  const { t } = useTranslation();

  // Someone opened from 「本章」's people. The list stays mounted under the
  // card, so going back finds it where it was left.
  const [person, setPerson] = useState<XraySubject | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const bookId = xrayProps.bookId;
  useEffect(() => setPerson(null), [bookId, tab]);
  useEffect(() => {
    if (!person) openerRef.current?.focus({ preventScroll: true });
  }, [person]);

  if (tab === "chapter" && chapterProps) {
    const { readPosition } = chapterProps;
    return (
      <div className="relative flex h-full flex-col bg-bg-muted">
        <div className={`min-h-0 flex-1 ${person ? "invisible" : ""}`}>
          <ReaderChapterPanel
            {...chapterProps}
            onOpenPerson={(name) => {
              openerRef.current = document.activeElement as HTMLElement | null;
              // Not a pick in the text, so there is no sentence to go back to;
              // what is on screen says how much of the chapter has been read.
              setPerson({ text: name, context: readPosition?.().viewportText ?? "", location: "" });
            }}
          />
        </div>
        {person && (
          <div className="absolute inset-0 flex flex-col">
            <BackToChapter autoFocus onClick={() => setPerson(null)}>{t("reader.side.chapter")}</BackToChapter>
            <div className="min-h-0 flex-1">
              <ReaderXrayPanel {...xrayProps} interaction={person} onClear={() => setPerson(null)} />
            </div>
          </div>
        )}
      </div>
    );
  }

  const tabs: readonly PanelTab<TracesTab>[] = [
    { id: "notes", label: t("reader.traces.tab.notes") },
    { id: "vocab", label: t("reader.traces.tab.vocab") },
    { id: "xray", label: t("reader.traces.tab.xray") },
  ];

  return (
    <div className="flex h-full flex-col bg-bg-muted">
      {chapterProps && (
        <BackToChapter onClick={() => onTabChange("chapter")}>{t("reader.side.chapter")}</BackToChapter>
      )}
      <PanelTabs tabs={tabs} active={tab === "chapter" ? "notes" : tab} onChange={onTabChange} label={t("reader.traces.tabsLabel")} />
      <div className="min-h-0 flex-1">
        {(tab === "notes" || tab === "chapter") && <ReaderNotesPanel {...notesProps} />}
        {tab === "vocab" && <DictionaryPanel {...vocabProps} />}
        {tab === "xray" && <ReaderXrayPanel {...xrayProps} />}
      </div>
    </div>
  );
}

function BackToChapter({ children, ...props }: { autoFocus?: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="flex shrink-0 cursor-pointer items-center gap-1.5 px-4 pt-2.5 text-caption text-text-muted hover:text-text-primary"
      {...props}
    >
      <ArrowLeft size={14} />
      {children}
    </button>
  );
}
