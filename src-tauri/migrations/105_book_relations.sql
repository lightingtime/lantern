-- Relationships between a book's people (src/ai/grounding/relations/store.rs).
--
-- Device-local derived data, like the rest of grounding: no sync events, not
-- in snapshots, never in the sync container. No credential, only a model name.
--
-- Every row carries the position of the quote that shows it, and is read only
-- up to a position. Which names are one person is never stored with a
-- relationship: that is worked out when reading, from the name links before
-- the reader's position, so a row cannot give away a later identity.

CREATE TABLE IF NOT EXISTS book_relations (
  id             TEXT PRIMARY KEY,
  book_id        TEXT NOT NULL,
  type           TEXT NOT NULL,
  a_printed      TEXT NOT NULL,   -- as the passage prints the name
  b_printed      TEXT NOT NULL,
  tie_word       TEXT NOT NULL,   -- '' when the passage names no tie
  note           TEXT,
  note_language  TEXT,
  said_by        TEXT,            -- the character who claims it; NULL = the story
  basis          TEXT NOT NULL,   -- stated | said | inferred, decided by code
  quote          TEXT NOT NULL,
  chunk_id       TEXT NOT NULL,
  section_index  INTEGER NOT NULL,
  chunk_index    INTEGER NOT NULL,
  char_start     INTEGER,         -- book-wide, as in book_chunks: TXT only
  char_end       INTEGER,
  model          TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_book_relations_order ON book_relations(book_id, chunk_index);

-- What a later chapter does to a relationship. Its own row because it has its
-- own position: before it, the relationship reads as it always did.
CREATE TABLE IF NOT EXISTS book_relation_changes (
  id            TEXT PRIMARY KEY,
  relation_id   TEXT NOT NULL,
  book_id       TEXT NOT NULL,
  status        TEXT NOT NULL,    -- doubted | false | ended | changed
  quote         TEXT NOT NULL,
  said_by       TEXT,
  section_index INTEGER NOT NULL,
  chunk_index   INTEGER NOT NULL,
  char_start    INTEGER,
  char_end      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_book_relation_changes_order
  ON book_relation_changes(book_id, chunk_index);
CREATE INDEX IF NOT EXISTS idx_book_relation_changes_relation
  ON book_relation_changes(relation_id);

-- Whether two printed names are one person, and where the book shows it.
CREATE TABLE IF NOT EXISTS book_name_links (
  book_id       TEXT NOT NULL,
  name_a        TEXT NOT NULL,
  name_b        TEXT NOT NULL,
  verdict       TEXT NOT NULL,    -- same | different | unsure
  quote         TEXT NOT NULL,
  section_index INTEGER NOT NULL,
  chunk_index   INTEGER NOT NULL,
  char_end      INTEGER,
  PRIMARY KEY (book_id, name_a, name_b)
);

-- Which passages were asked about, so one without relationships is not asked
-- again.
CREATE TABLE IF NOT EXISTS book_relation_passages (
  book_id           TEXT NOT NULL,
  passage_key       TEXT NOT NULL,
  section_index     INTEGER NOT NULL,
  first_chunk_index INTEGER NOT NULL,
  last_chunk_index  INTEGER NOT NULL,
  state             TEXT NOT NULL, -- done | failed
  PRIMARY KEY (book_id, passage_key)
);

-- Positions are only true of the index they were read from. Clearing the rows
-- in the statement that gives an index up leaves no moment, and no caller,
-- with old positions over new text. That includes an older version of the app
-- opening this library: it knows nothing of these tables, but it still fires
-- the triggers. A book delete drops the index state too.
CREATE TRIGGER IF NOT EXISTS book_relations_index_rebuilt
AFTER UPDATE OF status ON book_index_state WHEN NEW.status <> 'ready' BEGIN
  DELETE FROM book_relations WHERE book_id = NEW.book_id;
  DELETE FROM book_relation_changes WHERE book_id = NEW.book_id;
  DELETE FROM book_name_links WHERE book_id = NEW.book_id;
  DELETE FROM book_relation_passages WHERE book_id = NEW.book_id;
END;
CREATE TRIGGER IF NOT EXISTS book_relations_index_dropped
AFTER DELETE ON book_index_state BEGIN
  DELETE FROM book_relations WHERE book_id = OLD.book_id;
  DELETE FROM book_relation_changes WHERE book_id = OLD.book_id;
  DELETE FROM book_name_links WHERE book_id = OLD.book_id;
  DELETE FROM book_relation_passages WHERE book_id = OLD.book_id;
END;
