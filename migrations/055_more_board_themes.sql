-- Five more board themes for Settings → Board: moss, clay, obsidian, cobalt,
-- and espresso. Drops the unnamed CHECK from migration 054 and replaces it
-- with a named constraint so future additions are straightforward.
SET LOCAL lock_timeout = '3s';

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT c.conname INTO constraint_name
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (c.conkey)
  WHERE t.relname = 'user_settings'
    AND c.contype = 'c'
    AND a.attname = 'boardTheme'
  LIMIT 1;

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE user_settings DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE user_settings
  ADD CONSTRAINT user_settings_board_theme_check
    CHECK ("boardTheme" IN (
      'wood', 'slate', 'forest', 'ocean', 'sand',
      'moss', 'clay', 'obsidian', 'cobalt', 'espresso'
    ));
