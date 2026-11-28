-- The puzzle streak (GET /api/puzzles/streak): the days in a row, in the
-- player's own time zone, on which they solved at least one puzzle. It reads
-- the player's solves of the last year by time, which the primary key
-- ("userId", "puzzleId") can only answer by reading every puzzle the player
-- has ever solved.
--
-- Migrations run inside a transaction, so this can't be built CONCURRENTLY:
-- it blocks new solves from being recorded until the migration commits (a
-- solve that waits longer than the app's statement timeout fails). On a
-- large table, run it when few puzzles are being solved. The lock timeout
-- makes the migration give up (and roll back, to be run again) rather than
-- wait behind a long query with every solve queued behind it.
SET LOCAL lock_timeout = '3s';
CREATE INDEX solved_puzzles_user_solved_idx ON solved_puzzles ("userId", "solvedAt" DESC);
