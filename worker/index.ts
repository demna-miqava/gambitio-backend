import { Container, getContainer } from "@cloudflare/containers";
import { backendHeaders } from "./clientRtt.js";
import { isOutdatedClient } from "./clientVersion.js";
import {
  challengeTokenFromPath,
  describeOpenChallenge,
  describeSharedGame,
  parseOpenChallenge,
  parseSharedGame,
  shareTokenFromPath,
  withShareMeta,
} from "./shareMeta.js";

/*
 * Gambitio on Cloudflare: this Worker serves the built frontend
 * (../gambitio-frontend/dist) and hands every /api request, WebSockets
 * included, to the Fastify backend running unchanged in a container.
 * Static files never reach this code; see "assets" in wrangler.jsonc. The
 * one page that does is a shared game (/share/<token>), which gets the
 * game written into its <head> for link previews (sharePage).
 */

interface Env {
  BACKEND: DurableObjectNamespace<Backend>;
  /** The built frontend ("assets" in wrangler.jsonc) */
  ASSETS: Fetcher;
  // Plain vars, from wrangler.jsonc
  SITE_ORIGIN: string;
  /** How many backend containers share the load (at most max_instances) */
  BACKEND_INSTANCES?: string;
  /** Which set of backend objects serves requests; see generationOf */
  BACKEND_GENERATION?: string;
  // Secrets, set with `npx wrangler secret put <NAME>`
  POSTGRES_CONNECTION_STRING: string;
  REDIS_URL: string;
  CLERK_PUBLISHABLE_KEY: string;
  CLERK_SECRET_KEY: string;
  /** Optional: Clerk's PEM public key, so tokens are checked without calling Clerk (see DEPLOY.md) */
  CLERK_JWT_KEY?: string;
  // Optional secrets: web push is off without the two keys (see DEPLOY.md)
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}

/**
 * The backend container (the Dockerfile next to wrangler.jsonc).
 *
 * Open WebSockets count as activity, so it stays up while anyone has the site
 * open and goes to sleep 5 minutes after the last person leaves; the next
 * request starts it again in a few seconds. A game whose players both left
 * is settled when it wakes: startup arms a deadline timer for every game in
 * progress, from the stored timestamps.
 *
 * The container is billed for the time it is awake, which is why this is
 * short, and why a tab left hidden closes its notifications socket (the
 * frontend's NOTIFICATIONS_HIDDEN_CLOSE_MS): one forgotten tab would
 * otherwise keep it up around the clock.
 */
export class Backend extends Container<Env> {
  defaultPort = 8080;
  sleepAfter = "5m";

  constructor(ctx: DurableObjectState<{}>, env: Env) {
    super(ctx, env);
    this.envVars = {
      NODE_ENV: "production",
      PORT: "8080",
      FRONTEND_URL: env.SITE_ORIGIN,
      POSTGRES_CONNECTION_STRING: env.POSTGRES_CONNECTION_STRING,
      REDIS_URL: env.REDIS_URL,
      CLERK_PUBLISHABLE_KEY: env.CLERK_PUBLISHABLE_KEY,
      CLERK_SECRET_KEY: env.CLERK_SECRET_KEY,
      ...(env.CLERK_JWT_KEY && { CLERK_JWT_KEY: env.CLERK_JWT_KEY }),
      ...(env.VAPID_PUBLIC_KEY &&
        env.VAPID_PRIVATE_KEY && {
          VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY,
          VAPID_PRIVATE_KEY: env.VAPID_PRIVATE_KEY,
          ...(env.VAPID_SUBJECT && { VAPID_SUBJECT: env.VAPID_SUBJECT }),
        }),
    };
  }

  /**
   * Asked by the Worker (retirePrevious) of this generation's first backend,
   * which always exists and is shared by every Worker isolate: whether the
   * previous generation should still be stopped. Yes for RETIRE_WINDOW_MS
   * from the first time any isolate asks (stored with this object, so it
   * holds across isolates and restarts), then no: the old containers are
   * long gone by then, and new isolates stop waking their objects for good.
   */
  async retiringPrevious(): Promise<boolean> {
    const now = Date.now();
    let since = await this.ctx.storage.get<number>(RETIRE_SINCE_KEY);
    if (since === undefined) {
      since = now;
      await this.ctx.storage.put(RETIRE_SINCE_KEY, since);
    }
    return now - since < RETIRE_WINDOW_MS;
  }
}

const RETIRE_SINCE_KEY = "retiringPreviousSince";
/**
 * How long after a generation's first request new Worker isolates still stop
 * the previous generation: covers an old container that an isolate still
 * running the previous version started again during the rollout.
 */
const RETIRE_WINDOW_MS = 10 * 60_000;

/** Small stable string hash (FNV-1a), to spread keys over instances. */
function hash(value: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Which backend container serves a request. With BACKEND_INSTANCES = 1 (the
 * default) that is always "main". With more, the backends stay correct (they
 * coordinate through Postgres and Redis), and requests are spread so each
 * instance's in-memory state is useful:
 *
 * - A game's sockets (both players and every spectator) go to one instance,
 *   chosen by game id: moves are delivered without a Redis hop, and the
 *   game's parsed position stays cached there. A tournament's lobby sockets
 *   and a study room's sockets go by their id in the same way.
 * - Everything else goes by the caller's IP, so a player's requests keep
 *   hitting the same per-instance caches and rate limits.
 */
export function instanceFor(request: Request, instances: number, generation = 1): string {
  if (instances <= 1) return instanceName(0, generation);
  const { pathname } = new URL(request.url);
  const game = /^\/api\/ws\/game\/(\d+)/.exec(pathname);
  // A tournament's lobby sockets go to one instance too, so the standings
  // reach them without a Redis hop; and a study room's, for its changes
  const tournament = game ? null : /^\/api\/ws\/tournament\/(\d+)/.exec(pathname);
  const study = game || tournament ? null : /^\/api\/ws\/study\/(\d+)/.exec(pathname);
  const key = game
    ? `game:${game[1]}`
    : tournament
      ? `tournament:${tournament[1]}`
      : study
        ? `study:${study[1]}`
        : `ip:${request.headers.get("cf-connecting-ip") ?? ""}`;
  return instanceName(hash(key) % instances, generation);
}

/** "main", "main-1", ... in generation 1; "g2-main", "g2-main-1", ... after that. */
export function instanceName(index: number, generation: number): string {
  const base = index === 0 ? "main" : `main-${index}`;
  return generation <= 1 ? base : `g${generation}-${base}`;
}

/**
 * BACKEND_GENERATION (wrangler.jsonc), a whole number from 1.
 *
 * A Backend object reads its secrets and settings once, when it is created,
 * and Cloudflare keeps it (and so its container) alive for as long as anyone
 * has the site open. A changed or added secret, or a change to the Backend
 * class itself, therefore doesn't reach a backend that is already running,
 * not even when a deploy replaces its container.
 *
 * Raising the generation and deploying makes this Worker, which is always
 * the current code, send every request to backends with new names: they are
 * created on the spot, with today's code and secrets. The previous
 * generation's containers are stopped (retirePrevious); people connected to
 * them reconnect to the new ones within a few seconds. The new containers
 * start before the old ones stop, so both run for a moment: the backend is
 * built for several instances at once (Postgres row locks, Redis), and the
 * old one pauses its games' clocks when it gets SIGTERM, which the new ones
 * leave paused until the players reconnect (LiveGameService.pauseForShutdown).
 */
export function generationOf(value: string | undefined): number {
  const n = Math.floor(Number(value ?? "1"));
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

let previousRetired = false;

/**
 * How long an old backend gets, after SIGTERM, to pause its games and close
 * its sockets before it is killed. It exits by itself in a second or two;
 * this stays well inside the 30s a Worker may keep running after its
 * response (ctx.waitUntil).
 */
const RETIRE_GRACE_MS = 10_000;

/**
 * Stops the previous generation's containers, once per Worker instance and
 * only in the first minutes of the new generation (Backend.retiringPrevious;
 * if that can't be asked, they are stopped anyway, as a stop is harmless).
 * They would otherwise run on, with the old settings, until the last person
 * connected to them left. Every one the old generation may have run (up to
 * MAX_INSTANCES, not just today's BACKEND_INSTANCES, which may have been
 * lowered in the same deploy). SIGTERM first, so the backend shuts down
 * cleanly (destroy() is a SIGKILL: games in progress would lose the downtime
 * from their clocks), then destroy() for one that didn't exit. Stopping one
 * that isn't running does nothing.
 */
async function retirePrevious(env: Env, generation: number): Promise<void> {
  if (previousRetired || generation <= 1) return;
  previousRetired = true;
  const failed = (error: unknown) => console.log("Stopping an old backend failed", String(error));
  const due = await getContainer(env.BACKEND, instanceName(0, generation))
    .retiringPrevious()
    .catch((error: unknown) => {
      failed(error);
      return true;
    });
  if (!due) return;
  const old = Array.from({ length: MAX_INSTANCES }, (_, index) =>
    getContainer(env.BACKEND, instanceName(index, generation - 1))
  );
  await Promise.all(old.map((backend) => backend.stop("SIGTERM").catch(failed)));
  await new Promise((resolve) => setTimeout(resolve, RETIRE_GRACE_MS));
  await Promise.all(old.map((backend) => backend.destroy().catch(failed)));
}

/**
 * The request as the backend gets it. Headers on an incoming request can't
 * be changed, so a changed one is a new Request built from it: same method,
 * URL, body and the rest, which keeps a WebSocket upgrade working (the
 * upgrade travels in its headers). See backendHeaders.
 */
function toBackend(request: Request): Request {
  const headers = backendHeaders(request.url, request.headers, request.cf?.clientTcpRtt);
  return headers ? new Request(request, { headers }) : request;
}

/**
 * How long a share page waits for the backend before it is sent without the
 * game in its <head>. A backend that was asleep takes a few seconds to
 * start; the page itself then loads the game the usual way.
 */
const SHARE_META_TIMEOUT_MS = 3_000;

/**
 * A page of the site that reaches the Worker (only /share/* does, see
 * run_worker_first in wrangler.jsonc): index.html, with the shared game's
 * players and result in its <head> so the link unfurls as that game. Any
 * failure on the way (no such game, a slow or failing backend) sends the
 * page as it is; the app then shows the game or says the link is off.
 */
async function sharePage(request: Request, env: Env, backend: { fetch(request: Request): Promise<Response> }): Promise<Response> {
  const page = await env.ASSETS.fetch(request);
  const url = new URL(request.url);
  const canPreview = request.method === "GET" || request.method === "HEAD";
  const shareToken = canPreview ? shareTokenFromPath(url.pathname) : null;
  const challengeToken = canPreview && !shareToken ? challengeTokenFromPath(url.pathname) : null;
  if ((!shareToken && !challengeToken) || !page.ok || !(page.headers.get("content-type") ?? "").includes("text/html")) {
    return page;
  }
  if (request.method === "HEAD") {
    // The same headers a GET gets (below), without asking the backend
    const headers = new Headers(page.headers);
    headers.delete("content-length");
    headers.delete("etag");
    headers.set("cache-control", "no-cache");
    headers.set("x-robots-tag", "noindex");
    return new Response(null, { status: page.status, headers });
  }

  let meta = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const headers = new Headers({ accept: "application/json" });
    // The backend's rate limit counts the visitor, not this Worker
    const ip = request.headers.get("cf-connecting-ip");
    if (ip) headers.set("cf-connecting-ip", ip);
    // The whole answer, body included, within the time; an answer that
    // comes too late is dropped
    const endpoint = shareToken
      ? `/api/shared-games/${shareToken}`
      : `/api/challenges/open/${challengeToken}`;
    const lookup = (async () => {
      const response = await backend.fetch(new Request(new URL(endpoint, url), { headers }));
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const json: unknown = await response.json();
      if (shareToken) {
        const game = parseSharedGame(json);
        return game ? describeSharedGame(game) : null;
      }
      const challenge = parseOpenChallenge(json);
      return challenge ? describeOpenChallenge(challenge) : null;
    })();
    lookup.catch(() => {});
    meta = await Promise.race([
      lookup,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SHARE_META_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.log("Share page sent without its preview", String(error));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const html = withShareMeta(await page.text(), {
    url: `${url.origin}${url.pathname}`,
    image: `${url.origin}/logo-mark.png`,
    meta,
  });
  // The page's own headers (public/_headers: CSP and the rest), minus the
  // ones that described the unchanged file
  const headers = new Headers(page.headers);
  headers.delete("content-length");
  headers.delete("etag");
  headers.set("cache-control", "no-cache");
  headers.set("x-robots-tag", "noindex");
  return new Response(html, { status: page.status, headers });
}

/** Must match max_instances in wrangler.jsonc: a higher BACKEND_INSTANCES would route to containers that can't start. */
const MAX_INSTANCES = 4;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Before anything that reaches a backend object: an old tab's retries
    // must not keep the container awake (clientVersion.ts)
    if (isOutdatedClient(request.url)) {
      return new Response("This tab runs an old version of Gambitio. Reload it.", { status: 426 });
    }
    const instances = Math.min(MAX_INSTANCES, Math.max(1, Math.floor(Number(env.BACKEND_INSTANCES ?? "1")) || 1));
    const generation = generationOf(env.BACKEND_GENERATION);
    ctx.waitUntil(retirePrevious(env, generation));
    const backend = getContainer(env.BACKEND, instanceFor(request, instances, generation));
    if (!new URL(request.url).pathname.startsWith("/api/")) return sharePage(request, env, backend);
    return backend.fetch(toBackend(request));
  },
} satisfies ExportedHandler<Env>;
