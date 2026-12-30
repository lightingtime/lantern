-- Bookkeeping for the `ai-notes/` files that carry word notes and sentence
-- translations between a reader's devices (src/sync/ai_notes.rs). Rows already
-- in the two caches stay as they are; they were made here, so they are shared
-- once sharing is on. Device-local, none of it syncs.

-- 1: the row came from another device, which publishes it itself.
ALTER TABLE pregloss_cache ADD COLUMN from_sync INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sentence_gloss_cache ADD COLUMN from_sync INTEGER NOT NULL DEFAULT 0;

-- This device's own file, per book with rows made here. `changed` counts
-- writes, `published` is the count the file last took in, `stamp` the size and
-- time of that file, `written` the clock when it was written.
CREATE TABLE IF NOT EXISTS ai_notes_own (
  book_id   TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  changed   INTEGER NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  rev       INTEGER NOT NULL DEFAULT 0,
  stamp     TEXT NOT NULL DEFAULT '',
  written   INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO ai_notes_own (book_id, changed)
  SELECT id, 1 FROM books
   WHERE id IN (SELECT book_id FROM pregloss_cache UNION SELECT book_id FROM sentence_gloss_cache);

-- Files already read in, so that a quiet sync reads none again.
CREATE TABLE IF NOT EXISTS ai_notes_read (
  path    TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  stamp   TEXT NOT NULL
);

-- A row made here, new or in place of one that came from elsewhere, is counted.
CREATE TRIGGER IF NOT EXISTS ai_notes_word_added AFTER INSERT ON pregloss_cache WHEN NEW.from_sync = 0 BEGIN
  INSERT INTO ai_notes_own (book_id, changed) SELECT id, 1 FROM books WHERE id = NEW.book_id
    ON CONFLICT(book_id) DO UPDATE SET changed = changed + 1;
END;
CREATE TRIGGER IF NOT EXISTS ai_notes_word_replaced AFTER UPDATE OF items_json ON pregloss_cache WHEN NEW.from_sync = 0 BEGIN
  INSERT INTO ai_notes_own (book_id, changed) SELECT id, 1 FROM books WHERE id = NEW.book_id
    ON CONFLICT(book_id) DO UPDATE SET changed = changed + 1;
END;
CREATE TRIGGER IF NOT EXISTS ai_notes_sentence_added AFTER INSERT ON sentence_gloss_cache WHEN NEW.from_sync = 0 BEGIN
  INSERT INTO ai_notes_own (book_id, changed) SELECT id, 1 FROM books WHERE id = NEW.book_id
    ON CONFLICT(book_id) DO UPDATE SET changed = changed + 1;
END;
CREATE TRIGGER IF NOT EXISTS ai_notes_sentence_replaced AFTER UPDATE OF items_json ON sentence_gloss_cache WHEN NEW.from_sync = 0 BEGIN
  INSERT INTO ai_notes_own (book_id, changed) SELECT id, 1 FROM books WHERE id = NEW.book_id
    ON CONFLICT(book_id) DO UPDATE SET changed = changed + 1;
END;

-- Foreign keys are off in the app, and 4.4.1 does not know these tables.
CREATE TRIGGER IF NOT EXISTS ai_notes_book_deleted AFTER DELETE ON books BEGIN
  DELETE FROM ai_notes_own WHERE book_id = OLD.id;
  DELETE FROM ai_notes_read WHERE book_id = OLD.id;
END;
