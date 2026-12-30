-- What sort of name each name is (src/ai/grounding/relations/passage_names.rs):
-- 'full', 'given' or 'shared', on the row of the name itself (other_name = '').
-- '' = the answer didn't say, or was given before this was asked.
ALTER TABLE book_passage_names ADD COLUMN sort TEXT NOT NULL DEFAULT '';
