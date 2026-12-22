-- Show or hide the best-move arrow on the board during engine analysis and game review.
SET LOCAL lock_timeout = '3s';

ALTER TABLE user_settings
  ADD COLUMN "bestMoveArrowEnabled" boolean NOT NULL DEFAULT true;
