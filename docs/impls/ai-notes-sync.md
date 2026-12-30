# Word notes and sentence translations between a reader's devices

What the AI prepared for a chapter on one device (难词预注, 难句译文) appears on the reader's other
devices, so it is not paid for twice. It needs library sync, through iCloud or a cloud drive.
`sync::ai_notes::ENABLED` turns the whole of it on; it goes on in its own change, with the text in
`docs/privacy.md`.

## How it works

- One file per book and device, `ai-notes/<book id>.<device id>.json.gz`, in the library's sync folder.
  Only that device writes it. The device id is the random one the sync logs use.
- A file holds the chunk each answer belongs to (section, content hash, start), the time, and the
  answer: the word with its meaning, or the sentence with its translation, and their level and kind.
  The hash carries the variant the answer was made for (`en:`, `en-B1:`, `zh-A2:`), so a file shows the
  explanation language and a level below B1. Nothing about the AI service is in it.
- A row is used only where the chunk's text, the variant and the prompt version are the same. A row already in the library is
  never changed by a file.
- `rev` in the file only goes up. The transfer layer and the relay between iCloud and a drive keep
  the higher one.
- **Writing** (`publisher.rs`, `files.rs`): 20 s after the last new answer, or every 5 minutes while they
  keep coming. Every file is checked at start and every 10 minutes.
- **Reading**: after each pass of the ordinary sync, and when asking first.
- **Asking first** (`lookup.rs`): before the AI is asked for missing chunks, the sync folder and the drive
  are looked at once more, for 8 s at most and once in 10 minutes for a book. The page is already
  open and shows what is there; only the filling in waits. Offline there is no wait. A failing drive
  is left alone until its next try is due.
- **Deleting**: a file goes only when a deletion of its book is on record and the book is gone here.
  Nothing is deleted because a folder or the library is empty, missing or unreadable.

Sizes are capped at 8 MB packed and 64 MB unpacked per file. A book above that is not written.

## Limits a reader can notice

- Every device needs a version with this feature. Older versions ignore the files. A device on an older
  version that relays between iCloud and a drive does not pass them on.
- Two devices preparing the same chapter within a few minutes of each other can both ask the AI.
- Devices with a different explanation language do not use each other's answers. Word notes are also
  not shared between devices whose English levels differ, if either is below B1.
- Answers not sent yet when Lantern is closed, up to 5 minutes of them, are sent at its next start.
- Answers that arrive while a chapter is open show when the chapter is opened again.
- The same book imported separately on two devices is two books and shares nothing.
- MOBI and AZW3 books are left out: each device converts them itself, and the text can differ.
- English words woven into Chinese books (中文书换英文词) are not included.
- Notes of a deleted book can stay in the sync folder for up to 30 days, and longer while Lantern
  waits for the reader to confirm deletions on the drive.
- Turning sync off leaves the files in iCloud or on the drive, like the rest of the library.

## Not tested

Real iCloud, a real cloud drive and real devices. The tests use folders, a local WebDAV server and
invented answers.

## Undo

Revert the change that turned `ENABLED` on; it takes the privacy text back too. Files are then no
longer written, read or deleted, and what was taken in stays usable. Files already in iCloud or on
a drive stay there, also those of books deleted later: say so in `docs/privacy.md`. Migration 109
stays: a column on both caches, two tables, and triggers that keep those tables up to date.
