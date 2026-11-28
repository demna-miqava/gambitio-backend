-- Casual quick pairing: a player searching for an opponent can ask for an
-- unrated game. Rated and casual searches are separate pools (a player who
-- asked for a rated game is never given a casual one, or the other way
-- round), and a casual game changes no ratings, leaderboard counters or
-- stats, like a casual friend challenge (migration 035).
--
-- The column defaults to true, so the code from before this migration keeps
-- working with it in place (it never writes it, and every search it adds
-- stays rated). Run it before deploying the code that uses it.
--
-- Pairing is still by the rating of the game's time control: a casual game
-- should be as even as a rated one.

ALTER TABLE matchmaking ADD COLUMN rated boolean NOT NULL DEFAULT true;

-- The pool a pairing looks in: same time control, same kind, rating window
DROP INDEX matchmaking_pool_idx;
CREATE INDEX matchmaking_pool_idx ON matchmaking ("time", increment, rated, rating);
