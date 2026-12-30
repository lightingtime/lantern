-- Which names one passage uses for one person
-- (src/ai/grounding/relations/passage_names.rs).
--
-- Device-local derived data like the tables of migration 105: no sync events,
-- not in snapshots, never in the sync container.
--
-- An answer belongs to its passage and to nothing else: "Tikhon" is the valet
-- in one chapter and a peasant in another. Who is one person across the book
-- is worked out when reading, from the passages before the reader's position.

CREATE TABLE IF NOT EXISTS book_passage_names (
  book_id     TEXT NOT NULL,
  passage_key TEXT NOT NULL,     -- as in book_relation_passages
  name        TEXT NOT NULL,     -- a name asked about; '' = no usable answer
  other_name  TEXT NOT NULL,     -- another name of theirs; '' = the row of `name` itself
  several     INTEGER NOT NULL,  -- 1 = two people's name here, or it is not clear whose
  -- For the last of the two names: the chunk it has been in print from
  -- without a long silence, up to this passage.
  since_chunk INTEGER NOT NULL,
  PRIMARY KEY (book_id, passage_key, name, other_name)
);

-- As in migration 105, so that an older version of the app clears them too.
CREATE TRIGGER IF NOT EXISTS book_passage_names_index_rebuilt
AFTER UPDATE OF status ON book_index_state WHEN NEW.status <> 'ready' BEGIN
  DELETE FROM book_passage_names WHERE book_id = NEW.book_id;
END;
CREATE TRIGGER IF NOT EXISTS book_passage_names_index_dropped
AFTER DELETE ON book_index_state BEGIN
  DELETE FROM book_passage_names WHERE book_id = OLD.book_id;
END;
