-- What a player's computer review of one of their games came to: each
-- side's accuracy (0 to 100, null for a side that made no judged move).
--
-- The review itself runs in the player's browser (Stockfish), so the server
-- can't check these numbers. They are therefore kept per reviewer, and only
-- ever shown back to the player who sent them (GET /users/:userId/games
-- adds the signed-in player's own row to each game): nobody can put a
-- number on someone else's screen. Only a game's two players can save one
-- for it (PUT /games/:id/review), so a player has at most one row per game
-- they played.
--
-- The two foreign keys take a lock on games and on users that waits for
-- (and holds up) writes to them for the instant the table is made. They are
-- taken here in the order the app writes the two (a game's row, then its
-- players' rows, as when a game ends), so the migration can't deadlock with
-- a game finishing, and with a timeout, so it gives up (and rolls back, to
-- be run again) rather than wait behind a long query with every move and
-- result queued behind it.
SET LOCAL lock_timeout = '3s';
LOCK TABLE games, users IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE game_reviews (
    "userId" integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    "gameId" integer NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    "whiteAccuracy" real CHECK ("whiteAccuracy" BETWEEN 0 AND 100),
    "blackAccuracy" real CHECK ("blackAccuracy" BETWEEN 0 AND 100),
    "updatedAt" timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY ("userId", "gameId")
);
-- Deleting a game cascades here by game id
CREATE INDEX game_reviews_game_idx ON game_reviews ("gameId");
