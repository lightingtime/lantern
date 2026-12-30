import type { Book } from "../hooks/useBooks";
import type { PrepareBook } from "../hooks/usePrepareBook";
import type { ShelfAutoActions, ShelfAutoView } from "../hooks/useShelfAutoStatus";

export interface BookCardMemoProps {
  book: Book;
  index: number;
  staggerEntrance: boolean;
  entranceSize: number | null;
  sortable: boolean;
  located: boolean;
  columns?: 2 | 3;
  titleClass: string;
  authorClass: string;
  autoLine: ShelfAutoView | null;
  coverage: string | null;
  onOpen: (book: Book, event: React.MouseEvent<HTMLElement>) => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>, book: Book) => void;
  onLongPress: (book: Book, x: number, y: number, cover: HTMLElement | null) => void;
  actions: ShelfAutoActions;
  onPrepare: PrepareBook;
}

export function bookCardPropsEqual(previous: BookCardMemoProps, next: BookCardMemoProps): boolean {
  const a = previous.autoLine;
  const b = next.autoLine;
  const sameStatus = a === b || (a !== null && b !== null && a.bookId === b.bookId && a.state === b.state && a.items === b.items && a.wholeBook === b.wholeBook && a.paused === b.paused && a.chapters === b.chapters && a.hold === b.hold && a.finished === b.finished);
  return previous.book === next.book && previous.index === next.index && previous.staggerEntrance === next.staggerEntrance &&
    previous.entranceSize === next.entranceSize && previous.sortable === next.sortable && previous.located === next.located &&
    previous.columns === next.columns && previous.titleClass === next.titleClass && previous.authorClass === next.authorClass &&
    sameStatus && previous.coverage === next.coverage && previous.onOpen === next.onOpen &&
    previous.onContextMenu === next.onContextMenu && previous.onLongPress === next.onLongPress && previous.actions === next.actions &&
    previous.onPrepare === next.onPrepare;
}
