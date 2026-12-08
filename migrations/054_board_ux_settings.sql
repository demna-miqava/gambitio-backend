-- Board UX & accessibility preferences: piece set, board theme, blindfold mode,
-- and always-visible keyboard move input.
SET LOCAL lock_timeout = '3s';

ALTER TABLE user_settings
  ADD COLUMN "pieceSet" text NOT NULL DEFAULT 'merida'
    CHECK ("pieceSet" IN ('merida', 'cburnett', 'alpha', 'neo')),
  ADD COLUMN "boardTheme" text NOT NULL DEFAULT 'wood'
    CHECK ("boardTheme" IN ('wood', 'slate', 'forest', 'ocean', 'sand')),
  ADD COLUMN "blindfoldModeEnabled" boolean NOT NULL DEFAULT false,
  ADD COLUMN "keyboardMoveInputEnabled" boolean NOT NULL DEFAULT false;
