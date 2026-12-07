# Deploying Gambitio

One Cloudflare Worker serves the built frontend and forwards `/api` (REST and
WebSockets) to this backend, which runs in a Cloudflare Container. Postgres
(Neon) and Redis (Upstash) are hosted outside Cloudflare. See
`wrangler.jsonc` and `worker/index.ts`.

## 1. Accounts and services

1. **Cloudflare** – a domain on your account (Containers need the Workers
   Paid plan). Docker must be running locally: `wrangler deploy` builds the
   image from `Dockerfile`.
2. **Neon** – create a project in the region closest to your players. Copy
   the **pooled** connection string (host contains `-pooler`), with
   `?sslmode=require`.
3. **Upstash Redis** – create a database in a nearby region and copy the
   `rediss://` URL (TLS). Each backend instance sends two heartbeat commands
   every 25 seconds, plus a few commands per connection, game move and page
   view; check the plan's command limit. With one instance, messages to
   sockets aren't sent through Redis at all.
4. **Clerk** – create a *production* instance for your domain and finish its
   DNS setup. You need its `pk_live_...` and `sk_live_...` keys, and its JWT
   public key (dashboard, **API keys**, "JWT public key": the PEM text
   starting `-----BEGIN PUBLIC KEY-----`).

## 2. Configuration

- `wrangler.jsonc`: set `routes[0].pattern` to your domain (no `https://`) and
  `vars.SITE_ORIGIN` to the same domain with `https://`.
- `../gambitio-frontend/.env.production`: set
  `VITE_CLERK_PUBLISHABLE_KEY=pk_live_...` (public, fine to commit).
- Secrets (stored by Cloudflare, never in files):

  ```bash
  npx wrangler secret put POSTGRES_CONNECTION_STRING   # Neon pooled URL
  npx wrangler secret put REDIS_URL                    # Upstash rediss:// URL
  npx wrangler secret put CLERK_PUBLISHABLE_KEY        # pk_live_...
  npx wrangler secret put CLERK_SECRET_KEY             # sk_live_...
  npx wrangler secret put CLERK_JWT_KEY                # the PEM public key (paste all lines)
  ```

  `CLERK_JWT_KEY` is optional but recommended: with it the backend checks
  session tokens locally and never calls Clerk to do so. Without it, the
  backend fetches Clerk's signing keys itself (at most once a minute for an
  unknown key, plus a refresh every few minutes). If the value is
  malformed the backend refuses to start, and `npx wrangler tail` shows
  `CLERK_JWT_KEY: must be the PEM public key...`. A value stored as one line
  with literal `\n` escapes is accepted.

- A secret added or changed later doesn't reach a backend that is already
  running (it keeps the settings it started with for as long as anyone has
  the site open). After `wrangler secret put`, raise `BACKEND_GENERATION` in
  `wrangler.jsonc` by one and deploy: requests then go to freshly created
  backends and the old ones are stopped. For example, to add `CLERK_JWT_KEY`
  to a running site:

  ```bash
  npx wrangler secret put CLERK_JWT_KEY    # paste the PEM from the Clerk dashboard
  # wrangler.jsonc: "BACKEND_GENERATION": "<current + 1>"
  npm run deploy
  ```

  If you rotate the instance's keys in Clerk later, put the new public key
  the same way (secret, generation, deploy): a backend with the old
  `CLERK_JWT_KEY` rejects every new session token.
- Optional, for web push notifications (challenges, friend requests, "your
  game has started"). Without these two secrets push is simply off and the
  switch in Settings says so. Make one key pair and keep it: changing it
  later drops every browser's subscription.

  ```bash
  npm run generate-vapid-keys                          # prints a public and a private key
  npx wrangler secret put VAPID_PUBLIC_KEY
  npx wrangler secret put VAPID_PRIVATE_KEY
  npx wrangler secret put VAPID_SUBJECT                # optional: mailto:you@example.com (default: the site's address)
  ```

  To check after deploying: `curl https://<your domain>/api/push/key` shows the
  public key, or `null` if the backend doesn't have the keys.

## 3. Database

Migrations are not run by the deploy. Run them from your machine against the
production database before the first deploy, and again whenever
`migrations/` gains a file (before deploying the code that needs it):

```bash
POSTGRES_CONNECTION_STRING='postgres://...neon...' npx tsx scripts/migrate.ts
```

It only applies files not yet recorded in `schema_migrations`, so re-running
is safe. Each file is applied under a database lock: a second run started
meanwhile waits for it and then skips what the first one applied.

Migration 014 needs the `pg_trgm` extension (available on Neon) and builds
indexes on `users`, `games` and `friend_requests`. Each migration runs in one
transaction, so the indexes are built without `CONCURRENTLY`: writes to those
tables wait until it finishes. On a small database that's a moment; on a
large one, run it when nobody is playing. The same goes for migration 048
(an index on `solved_puzzles`), 050 (one on `users`) and 051 (one on
`game_chat_messages`, a small table). Migrations 048 to 051 give up after
waiting three seconds for a lock rather than hold up writes behind them: if
one fails that way, run the command again.

Optional, the full puzzle set (see README):

```bash
POSTGRES_CONNECTION_STRING='postgres://...' npx tsx scripts/import-lichess-puzzles.ts ./lichess_db_puzzle.csv --limit 200000
```

## 4. Deploy

```bash
npm run deploy
```

This refuses to run without a `pk_live_` key, builds the frontend, then
builds the container image and deploys the Worker.

## 5. Check after deploying

- Sign up, finish profile setup, and play a game between two browsers
  (one private window): moves, clocks, resign, rematch.
- Close one player's tab mid-game and confirm the opponent sees them marked
  as disconnected and, once the wait is over (15 seconds in bullet, 30 in
  blitz, a minute in rapid), can claim the win; left alone, the game is
  settled by the clock.
- `npx wrangler tail` shows Worker and container logs.

## Scaling

- `wrangler.jsonc` runs the `basic` instance type (1/4 vCPU, 1 GiB).
- Containers are limited to Western Europe (`constraints.regions`), next to
  Neon and Upstash in Frankfurt. If you move the database, move this too:
  each move makes several database round trips. `npx wrangler containers
  instances <app id>` shows where instances run (`npx wrangler containers
  list` gives the id).
- `vars.BACKEND_INSTANCES` (default `"1"`, at most `max_instances`) sets how
  many containers share the load. With more than one, `worker/index.ts`
  sends all of a game's sockets to the same instance (by game id; a
  tournament lobby's and a study room's likewise) and other requests by
  client IP; the instances coordinate through Postgres and Redis.
  Each one is billed separately. Rate limits and small caches are kept per
  instance. Instances tell each other they're alive on the Redis channel
  every 25 seconds; one that hears nobody else stops sending socket
  messages through Redis, and a new one announces itself as it starts.
- An idle instance sends no queries (Neon can suspend). Containers sleep 5
  minutes after the last connection closes and start again on the next
  request (a few seconds). They are billed while awake, so the frontend
  closes the notifications socket of a tab hidden for 5 minutes
  (`NOTIFICATIONS_HIDDEN_CLOSE_MS`); that player then counts as offline until
  they come back to the tab.
- A tab opened before a release keeps running the old frontend until it is
  reloaded. When a release changes how the notifications socket behaves, raise
  `NOTIFICATIONS_CLIENT_VERSION` (frontend, `constants/websocket.ts`) and
  `MIN_NOTIFICATIONS_CLIENT` (`worker/clientVersion.ts`) together: the Worker
  then refuses old tabs' notifications sockets without waking the container.

## Known limits

- Deleting an account deletes the Clerk user from the backend
  (`DELETE /api/users/me`). Users deleted directly in the Clerk dashboard keep
  their Gambitio profile; there is no Clerk webhook yet.
