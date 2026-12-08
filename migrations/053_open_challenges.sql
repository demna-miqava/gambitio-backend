-- Shareable open challenge links (/challenge/<token>): one active link per
-- creator, claimable by any signed-in player with the URL.
SET LOCAL lock_timeout = '3s';

CREATE TABLE open_challenges (
  id serial PRIMARY KEY,
  token text NOT NULL UNIQUE,
  "challengerId" integer NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  time integer NOT NULL CHECK (time > 0),
  increment integer NOT NULL DEFAULT 0 CHECK (increment >= 0),
  "challengerTime" integer,
  "challengedTime" integer,
  "challengerColor" text NOT NULL DEFAULT 'random'
    CHECK ("challengerColor" IN ('white', 'black', 'random')),
  "bestOf" smallint NOT NULL DEFAULT 1 CHECK ("bestOf" IN (1, 2, 3, 5)),
  rated boolean NOT NULL DEFAULT true,
  "openingId" text,
  "matchMinutes" smallint CHECK ("matchMinutes" IS NULL OR ("matchMinutes" BETWEEN 1 AND 120 AND "bestOf" = 1)),
  "createdAt" timestamptz NOT NULL DEFAULT now(),
  "expiresAt" timestamptz NOT NULL,
  CONSTRAINT open_challenges_time_odds CHECK (
    ("challengerTime" IS NULL AND "challengedTime" IS NULL)
    OR ("challengerTime" > 0 AND "challengedTime" > 0 AND "challengerTime" <> "challengedTime")
  )
);
