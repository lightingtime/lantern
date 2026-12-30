import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { CitedSource } from "../../hooks/useAiChat";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import { tieSource } from "../person-card/relation-rows";
import { PeopleGraphPanel } from "./PeopleGraphPanel";
import { cardEntity, personNow, type SavedPeopleRelations } from "./saved-relations";

export interface GraphSubject {
  personId: string;
  wholeBook: boolean;
}

interface ReaderPeopleGraphProps {
  bookId: string;
  /** Whom the reader opened the graph on, a new object every time; null while it is closed. */
  subject: GraphSubject | null;
  /** Pixels at the right that stay free for the card, on a wide window. */
  cardWidth: number;
  /** Where the reader is now. */
  readPosition(): { location: string | null; viewportText: string | undefined };
  onPointerDownCapture(): void;
  onClose(): void;
  onOpenPerson(name: string): void;
  /** Resolve true only after the reader has completed the jump. */
  onShowSentence(source: CitedSource): Promise<boolean>;
}

/** Rows of several passages that finish together are read once. */
const REREAD_MS = 300;

/** The relationship graph over the page of an open book, with what is saved up to where the reader is. */
export function ReaderPeopleGraph({ bookId, subject, cardWidth, readPosition, onPointerDownCapture, onClose, onOpenPerson, onShowSentence }: ReaderPeopleGraphProps) {
  const narrow = useIsNarrow();
  const [asked, setAsked] = useState(subject);
  /** What is on screen: it stays while the panel leaves. */
  const [shown, setShown] = useState<{ subject: GraphSubject; saved: SavedPeopleRelations | null; failed: boolean } | null>(null);
  if (asked !== subject) {
    setAsked(subject);
    if (subject) {
      // Turning to somebody else beside an open graph keeps the graph.
      const saved = asked?.wholeBook === subject.wholeBook ? shown?.saved ?? null : null;
      setShown({ subject, saved, failed: false });
    }
  }

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!subject) return;
    let gone = false;
    let timer: number | undefined;
    let reads = 0;
    const read = () => {
      const turn = ++reads;
      // Two reads may overlap, and only the later one counts.
      const current = () => !gone && turn === reads;
      const { location, viewportText } = readPosition();
      invoke<SavedPeopleRelations>("book_people_relations", {
        bookId, wholeBook: subject.wholeBook, picked: null, currentLocation: location, visibleContext: viewportText ?? null,
      }).then(
        (saved) => { if (current()) setShown({ subject, saved, failed: false }); },
        () => { if (current()) setShown((now) => (now ? { ...now, failed: !now.saved } : now)); },
      );
    };
    read();
    const unlisten = listen(`ai-relations-${bookId}`, () => {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        read();
      }, REREAD_MS);
    });
    return () => {
      gone = true;
      window.clearTimeout(timer);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [attempt, bookId, readPosition, subject]);

  // Mounted closed, so that the sheet slides in when it opens.
  const panel = (
    <PeopleGraphPanel
      open={subject !== null}
      onClose={onClose}
      focus={shown?.subject ?? null}
      saved={shown?.saved ?? null}
      onRetry={shown?.failed ? () => {
        setShown({ ...shown, failed: false });
        setAttempt((count) => count + 1);
      } : undefined}
      onOpenPerson={(id) => {
        const people = shown?.saved?.people ?? [];
        const person = personNow(people, id);
        if (person) onOpenPerson(cardEntity(people, person));
      }}
      onShowSentence={(relation) => onShowSentence(tieSource(relation))}
    />
  );
  return (
    <div
      onPointerDownCapture={onPointerDownCapture}
      className={narrow ? "contents" : "pointer-events-none absolute bottom-(--spacing-safe-bottom) left-0 top-(--spacing-safe-top) z-30"}
      style={narrow ? undefined : { right: cardWidth }}
    >
      {panel}
    </div>
  );
}
