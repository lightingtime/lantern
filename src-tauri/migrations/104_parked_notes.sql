-- Local delivery state only. A retained note edit whose origin book has no
-- known note policy waits here instead of blocking its peer's log. Rows never
-- expire: dropping one would lose a note the user kept.
CREATE TABLE IF NOT EXISTS _parked_notes (
    device TEXT NOT NULL,
    event_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    book TEXT NOT NULL,
    note TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
    event_json TEXT NOT NULL,
    PRIMARY KEY (device, event_id)
);
CREATE INDEX IF NOT EXISTS parked_notes_order ON _parked_notes(ts, device, event_id) WHERE ready = 1;
CREATE INDEX IF NOT EXISTS parked_notes_book ON _parked_notes(book);
CREATE INDEX IF NOT EXISTS parked_notes_note ON _parked_notes(note);

-- Wake on anything that can resolve the edit: the origin's delete or its
-- policy, a per-ID legacy proof stored with the note, or the note's delete.
CREATE TRIGGER IF NOT EXISTS parked_notes_tombstone AFTER INSERT ON _tombstones BEGIN
    UPDATE _parked_notes SET ready = 1 WHERE NEW.entity = 'book' AND book = NEW.id;
    UPDATE _parked_notes SET ready = 1 WHERE NEW.entity IN ('note', 'bookmark') AND note = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS parked_notes_policy AFTER UPDATE OF note_policy ON _tombstones
WHEN NEW.entity = 'book' AND NEW.note_policy IS NOT NULL BEGIN
    UPDATE _parked_notes SET ready = 1 WHERE book = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS parked_notes_note AFTER INSERT ON notes WHEN NEW.legacy_proof = 1 BEGIN
    UPDATE _parked_notes SET ready = 1 WHERE note = NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS parked_notes_blank AFTER INSERT ON blank_positions
WHEN NEW.legacy_proof = 1 BEGIN
    UPDATE _parked_notes SET ready = 1 WHERE note = NEW.note_id;
END;
