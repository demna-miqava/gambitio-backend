-- Per-move remaining clock in milliseconds for the side that just moved
-- (index 0 = ply 1 / White's 1st move, index 1 = ply 2 / Black's 1st move, ...).
-- NULL on older games and untimed bot games.
SET LOCAL lock_timeout = '3s';
ALTER TABLE games ADD COLUMN "moveClocksMs" integer[];
