-- Player search by the start of a name (GET /users/search, as the player
-- types in the search field).
--
-- The unique index on lower(username) is in the database's own collation,
-- which a "starts with" search can't use as a range: Postgres walked it from
-- the first name on and checked every one, so "z" read nearly every user to
-- find six. In the "C" collation names that start with the same letters sit
-- side by side in byte order, and the search is a short range scan that
-- stops after the names it needs, already in the order they are shown in.
--
-- Migrations run inside a transaction, so this can't be built CONCURRENTLY:
-- it blocks writes to users (sign-ups, rating changes at the end of a game)
-- until the migration commits. The lock timeout makes the migration give up
-- (and roll back, to be run again) rather than wait behind a long query
-- with every write to users queued behind it.
SET LOCAL lock_timeout = '3s';
CREATE INDEX users_username_lower_c_idx ON users (lower(username) COLLATE "C");
