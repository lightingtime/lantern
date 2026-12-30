import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useDndMonitor } from "@dnd-kit/core";
import type { Book } from "../hooks/useBooks";

interface Layout {
  width: number;
  columns: number;
  gap: number;
  estimate: number;
  heights: number[];
}

// Home restores scrollTop in its layout effect. Mount the matching covers
// in the same commit so the return morph can find its target immediately.
type RowRange = { first: number; last: number };
type Anchor = { index: number; delta: number };
const windows = new WeakMap<Book[], { layout: Layout; range: RowRange; anchor: Anchor }>();
const OVERSCAN = 2;

function offsetsFor(layout: Layout, count: number) {
  const offsets = [0];
  for (let row = 0; row < Math.ceil(count / layout.columns); row++) {
    offsets.push(offsets[row] + (layout.heights[row] ?? layout.estimate) + layout.gap);
  }
  return offsets;
}

function rowAt(offsets: number[], y: number) {
  let low = 0;
  let high = offsets.length - 1;
  while (low + 1 < high) {
    const mid = (low + high) >> 1;
    if (offsets[mid] <= y) low = mid;
    else high = mid;
  }
  return low;
}

interface Props {
  books: Book[];
  total: number;
  className: string;
  locatedBookId?: string | null;
  trailing?: ReactNode;
  children: (book: Book, index: number) => ReactNode;
}

// Keep one CSS grid. A spacer fills each run of unmounted rows, including
// between the viewport and a focused, dragged or import-located book.
export default function ShelfWindow({ books, total, className, locatedBookId, trailing, children }: Props) {
  const grid = useRef<HTMLDivElement>(null);
  const count = books.length + (trailing ? 1 : 0);
  const [layout, setLayout] = useState<Layout | undefined>(() => windows.get(books)?.layout);
  const [range, setRange] = useState(() => windows.get(books)?.range ?? { first: 0, last: 19 });
  const returning = useRef(Boolean(layout));
  const [focus, setFocus] = useState<number | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const anchor = useRef(windows.get(books)?.anchor ?? { index: 0, delta: 0 });
  const restore = useRef<number | null>(null);
  const bottomCount = useRef<number | null>(null);
  useDndMonitor({
    onDragStart: ({ active }) => setDrag(String(active.id)),
    onDragEnd: () => setDrag(null),
    onDragCancel: () => setDrag(null),
  });

  const columns = layout?.columns ?? 1;
  const offsets = layout ? offsetsFor(layout, count) : [];
  const rows = new Set<number>();
  const rowCount = Math.ceil(count / columns);
  for (let row = Math.min(range.first, rowCount - 1); row >= 0 && row <= range.last && row < rowCount; row++) {
    rows.add(row);
  }
  if (focus !== null && focus < count) rows.add(Math.floor(focus / columns));
  for (const id of [drag, locatedBookId]) {
    if (!id) continue;
    const index = books.findIndex(book => book.id === id);
    if (index >= 0) rows.add(Math.floor(index / columns));
  }

  // Let native Tab order choose the entry control, including the last
  // secondary button on reverse entry. Only pin a boundary for that key.
  useLayoutEffect(() => {
    const el = grid.current!;
    const prepare = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented || el.contains(document.activeElement)) return;
      const index = event.shiftKey ? count - 1 : 0;
      if (!el.querySelector(`[data-shelf-index="${index}"]`)) flushSync(() => setFocus(index));
    };
    const release = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Tab" && !el.contains(document.activeElement)) setFocus(null);
    };
    document.addEventListener("keydown", prepare);
    document.addEventListener("keyup", release);
    return () => {
      document.removeEventListener("keydown", prepare);
      document.removeEventListener("keyup", release);
    };
  }, [count]);

  useLayoutEffect(() => {
    const el = grid.current!;
    const scroll = el.closest<HTMLElement>("[data-shelf-scroll]")!;
    const cells = el.querySelectorAll<HTMLElement>("[data-shelf-index]");
    const update = () => {
      if (!layout || el.clientWidth !== layout.width) return;
      const top = scroll.getBoundingClientRect().top - el.getBoundingClientRect().top;
      let row = rowAt(offsets, top);
      // If the viewport starts in a gap, anchor the next visible cover.
      if (row + 1 < rowCount && top >= offsets[row + 1] - layout.gap) row++;
      anchor.current = { index: row * columns, delta: top - offsets[row] };
      windows.set(books, { layout, range, anchor: anchor.current });
      const first = Math.max(0, row - OVERSCAN);
      const last = rowAt(offsets, top + scroll.clientHeight) + OVERSCAN;
      if (first !== range.first || last !== range.last) setRange({ first, last });
    };
    const onScroll = () => {
      // Capture the edge before newly mounted rows replace their estimates.
      bottomCount.current = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1 ? count : null;
      update();
    };
    const measure = () => {
      const width = el.clientWidth;
      if (!width || !cells.length) return;
      const style = getComputedStyle(el);
      const nextColumns = style.gridTemplateColumns.split(" ").length;
      const gap = parseFloat(style.rowGap);
      // The book transition scales ancestors. Measure CSS layout pixels,
      // never the transformed screen bounds, for spacer heights.
      const firstHeight = parseFloat(getComputedStyle(cells[0]).height);
      if (!firstHeight) return;
      if (!layout || width !== layout.width || columns !== nextColumns || gap !== layout.gap) {
        const next = { width, columns: nextColumns, gap, heights: [], estimate: firstHeight };
        if (!layout) setRange({ first: 0, last: Math.ceil(scroll.clientHeight / firstHeight) + OVERSCAN });
        if (layout && anchor.current.index > 0) {
          const row = Math.floor(anchor.current.index / nextColumns);
          restore.current = row * (firstHeight + gap) + Math.min(firstHeight - 1, anchor.current.delta);
          setRange({ first: Math.max(0, row - OVERSCAN), last: row + Math.ceil(scroll.clientHeight / firstHeight) + OVERSCAN });
        }
        setLayout(next);
        return;
      }
      // Grid items stretch to the tallest card (progress/status can add a line).
      let heights: number[] | undefined;
      for (const cell of cells) {
        const index = Number(cell.dataset.shelfIndex);
        if (index % columns) continue;
        const height = parseFloat(getComputedStyle(cell).height);
        const row = index / columns;
        if (height && layout.heights[row] !== height) {
          heights ??= layout.heights.slice();
          heights[row] = height;
        }
      }
      const keepBottom = heights && bottomCount.current === count;
      if (keepBottom) {
        scroll.scrollTop = scroll.scrollHeight;
        restore.current = null;
      } else if (restore.current !== null) {
        scroll.scrollTop += el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + restore.current;
        restore.current = null;
      }
      if (bottomCount.current !== count) bottomCount.current = null;
      update();
      if (heights) {
        const next = { ...layout, heights };
        const row = anchor.current.index / columns;
        const top = offsetsFor(next, count)[row];
        if (!keepBottom && top !== offsets[row]) restore.current = top + anchor.current.delta;
        setLayout(next);
      }
    };
    if (!returning.current) measure();
    returning.current = false;
    const observer = new ResizeObserver(measure);
    observer.observe(scroll);
    observer.observe(el);
    for (const cell of cells) {
      if (Number(cell.dataset.shelfIndex) % columns === 0) observer.observe(cell);
    }
    scroll.addEventListener("scroll", onScroll);
    return () => {
      observer.disconnect();
      scroll.removeEventListener("scroll", onScroll);
    };
  });

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (drag || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const target = event.target as HTMLElement;
    const cell = target.closest<HTMLElement>("[data-shelf-index]");
    if (!cell) return;
    const index = Number(cell.dataset.shelfIndex);
    const tab = event.key === "Tab";
    const buttons = cell.querySelectorAll("button:enabled");
    if (tab && target !== buttons[event.shiftKey ? 0 : buttons.length - 1]) return;
    if (!tab && target !== buttons[0]) return;
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns, Tab: event.shiftKey ? -1 : 1 };
    const next = index + steps[event.key];
    if (!(next >= 0 && next < count)) return;
    const mounted = rows.has(Math.floor(next / columns));
    if (tab && mounted) return;
    event.preventDefault();
    if (!mounted) flushSync(() => setFocus(next));
    const controls = grid.current!.querySelectorAll<HTMLButtonElement>(`[data-shelf-index="${next}"] button:enabled`);
    controls[tab && event.shiftKey ? controls.length - 1 : 0]?.focus();
  }

  const items: ReactNode[] = [];
  let cursor = 0;
  function spacer(end: number) {
    if (!layout || cursor >= end) return;
    items.push(<div key={`gap-${cursor}`} aria-hidden="true" className="col-span-full"
      style={{ height: offsets[end] - offsets[cursor] - layout.gap }} />);
  }
  for (const row of [...rows].sort((a, b) => a - b)) {
    spacer(row);
    for (let i = row * columns; i < Math.min(count, (row + 1) * columns); i++) {
      const book = books[i];
      items.push(
        <div key={book?.id ?? "import"} className="grid min-w-0" data-shelf-index={i}
          role="listitem" aria-posinset={book ? i + 1 : total + 1} aria-setsize={total + (trailing ? 1 : 0)}>
          {book ? children(book, i) : trailing}
        </div>,
      );
    }
    cursor = row + 1;
  }
  spacer(rowCount);

  return (
    <div ref={grid} className={className} role="list" data-shelf-count={books.length}
      onFocus={event => {
        const cell = event.target.closest<HTMLElement>("[data-shelf-index]");
        if (cell) setFocus(Number(cell.dataset.shelfIndex));
      }}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(null); }}
      onKeyDown={onKeyDown}>
      {items}
    </div>
  );
}
