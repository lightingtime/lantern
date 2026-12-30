# Shelf status line: background work on a new book

Decided by maple on 2026-12-07: direction 2, 「书名下状态行」 (mockup: https://claude.ai/artifact/VQh18rSA3JFBJnLAMAXqkT).
Two further decisions the same day: the `BookImported` jobs actually run on
import (they did not), and the reading aids run over the whole book, both on
import and when their switch is turned on later.

## What the reader sees

The line under a book's title and author, where reading progress sits:

| State | Line | Notes |
| --- | --- | --- |
| Running | small spinner + 整理中 3/5 | denominator = jobs that apply to this book and are on |
| Waiting | dashed ring + 等待整理 | queued behind another book, or its text is still being prepared |
| Done | ✓ 整理好了 | until the book is first opened; a book already being read goes straight back to its progress |
| Broke off | dashed ring + 稍后接着整理 | a job broke off (connection, busy service) and is tried again by itself |
| Stopped | 整理停下了 · 查看 (danger text) | only what the reader has to put right: no balance, a refused key, no model… |
| Anything else | unchanged | no background model, every switch off, or a book the shelf is not following |

The phone's three-across shelf shortens to 「3/5」, 「等待」, 「稍后」, 「停下了」.
The list view puts the same line at the row's right, beside the title.

The line is a button of its own (the cover still opens the book). It opens
the per-job list: title, 「后台整理 · 完成 3 项，共 5 项」, one row per job
(好了 · 12 / 30 章 · 120 / 640 段 · 等待 · 稍后再试 · 跳过 3 段 · 停下了). A job
tried again to its limit goes on without the parts it could not get: the book
is 「整理好了，跳过 3 段」 on its line (「有跳过」 when several jobs have gaps; the
phone keeps 「整理好了」), with a quiet note and 「重试」. A book waiting for its next try
says why, and offers 「现在再试」. A stopped book adds the
reason (the same sentence a failed request uses) and 「去设置」 / 「重试」.
Desktop: a popover under the line. Touch: a bottom sheet.

## Which jobs count

- `difficulty`: the local word count (no model), shown only alongside AI jobs.
- `grounding_context`, `person_aliases`: the `BookImported` jobs.
- `pregloss`, `sentence_gloss` (English books), `weave` (Chinese books): the
  reading aids, run section by section through the whole book. Opening a
  chapter before its turn still runs that chapter first; both paths share
  one cache, so nothing is paid for twice.
- `book_relations` (`src-tauri/src/ai/grounding/relations/`): counted for a book
  asked for with 「整理整本书」, when its switch is on. A book prepared before
  the job existed is not billed for it until that is pressed again.
- Not counted: `book_summary` (first discussion), `reading_review` (book
  finished), the daily and batch jobs.

## Backend

`src-tauri/src/commands/shelf_auto_status.rs`.

- **Runner.** One book at a time, in queue order. Waits for the local index
  (a conversion may still be running), then the two `BookImported` jobs, then
  the reading aids. Queued by import (`on_book_imported`), by turning on any
  counted switch or choosing the background model (`queue_shelf`: the shelf's
  books not marked finished, most recently touched first; a book already
  opened is followed as seen), by 「重试」, and at launch for what the last
  run left unfinished.
- **Ledger.** One device-local setting, `shelf_auto_status` (not on the sync
  whitelist): per book, the jobs done, stopped (with the error), skipped (no
  text, wrong language), section progress for the reading aids, and whether
  the book was opened. Chunk counts for the passage locators come from
  `book_chunks`; the word count from `book_difficulty`. No migration.
- **Chapters.** `shelf_auto_status/chapters.rs` prepares chosen chapters
  (`prepare_book_chapters`): reading aids, passage locators and summary,
  chapter by chapter, the overview once at the end, no people or relationships.
  Kept in one device-local setting per book, `shelf_chapters_<id>`, never in
  the ledger: a job in the ledger's `done` stands for the whole book, and
  4.4.1 and older would prepare a whole book for any entry they find.
- **Chapter numbers.** `chapters/numbering.rs` is the one rule for which number
  a chapter goes by: a file with only 「Part Two」 goes with the chapter after
  it, the publisher's pages at either end have none, and a PDF counts pages.
  `get_book_chapter_choice` gives the menu the count and where 「接着往后」 begins.
- **What the shelf says about chapters.** `chapters/status.rs` adds `chapters`
  to the status: how many are ready, which, how far the last order is. The
  whole book, once asked for, speaks in its place unless it rests.
- **The menu.** 「整理这本书」 in a book's menu (`PrepareBookSubmenu.tsx`) asks for
  the whole book, the next 20 or 50 chapters, or two typed numbers. Every
  screen asks through `usePrepareBook`, which says why when nothing comes of it.
  `prepareRows` (`utils/prepareRows.ts`) decides the lines for every menu: the
  web one, the native iOS one, the book page's 「…」 and, in a wide window, its
  button (`PrepareBookButton.tsx`). A line's id carries the
  numbers the reader saw. A finger types in `PrepareRangeSheet`, not in a menu.
- **Pause.** `pause_shelf_auto_status` marks the ledger entry or the chapter
  order as paused, so that neither a launch nor a timer takes it up, and ends
  the run: `ai/pause.rs` lets no new request out, while those on their way are
  answered and kept. `retry_shelf_auto_status` with `goOn`, or a new order, goes on; a plain
  retry, which the shelf also does by itself, leaves a paused book alone.
- **Read.** `list_shelf_auto_status(bookIds?)` answers for the whole shelf in
  one call, nothing at all without a background model. A book done and
  opened, or deleted, leaves the ledger there.
- **Event.** `shelf-auto-status` with `{ bookId }` whenever a followed book
  may have moved (progress at most every 0.8 s). The shelf refreshes that one
  card.
- `mark_shelf_auto_status_seen` (the reader opens a book; on desktop it also
  starts getting the book ready for 问整本书, when that is on) and
  `retry_shelf_auto_status`.

## Frontend

- `src/hooks/useShelfAutoStatus.ts`: the list, the event, and the hold
  (`backgroundHold`) folded in. When a hold clears, stopped books are retried:
  the hold's own sentence promises that work carries on.
- `src/components/ShelfAutoStatusLine.tsx`: the line and the details.
- `BookGrid` / `BookList` read it per card; `Reader` marks the book seen.

## Figma prompt

A bookshelf grid of paper covers with a serif title and a muted author under
each. Under some authors, one quiet caption line in place of the reading
progress bar: a small amber spinner and 「整理中 3/5」; a dashed grey ring and
「等待整理」; a green check and 「整理好了」; red text 「整理停下了 · 查看」 with
查看 underlined. Show the phone's three-across shelf where the line shortens
to 「3/5」 and 「停下了」. A small popover anchored under one line: the book's
title in serif, a muted summary 「后台整理 · 完成 3 项，共 5 项」, then rows with
a job name left and its state right (好了 in green, 12 / 30 章, 等待), divided
by hairlines; a stopped variant adds a red reason sentence and two small
buttons, 去设置 and 重试. Light (paper) and dark.
