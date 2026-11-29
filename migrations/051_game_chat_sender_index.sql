-- Deleting an account removes the messages it wrote in game chats
-- (DELETE FROM game_chat_messages WHERE "senderId" = ...), while it holds
-- the lock on the user's row. The table's only other index starts with
-- "gameId", so that read every message of every game. (The study and
-- spectator chats each have this index.)
--
-- Migrations run inside a transaction, so this can't be built CONCURRENTLY:
-- it blocks new chat messages until the migration commits. The table only
-- holds recent games' messages (older ones are swept), so that is a moment.
-- The lock timeout makes the migration give up (and roll back, to be run
-- again) rather than wait behind a long query with every message queued
-- behind it.
SET LOCAL lock_timeout = '3s';
CREATE INDEX game_chat_messages_sender_idx ON game_chat_messages ("senderId");
