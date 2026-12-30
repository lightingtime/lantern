-- Where a new word's once-per-book Chinese hint lives. Places of a single
-- character may stand inside a compound (气 in 活气), which is not swapped any
-- more; the word would keep its hint there and show it nowhere. They are
-- forgotten, so the next swap of the word carries the hint again.
-- Device-local, does not sync.
DELETE FROM weave_anchor WHERE length(quote) = 1;
