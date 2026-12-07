/**
 * Turning away tabs that still run an old build of the frontend. A tab keeps
 * the code it loaded until it is reloaded, and its notifications socket
 * reconnects by itself for as long as the tab exists, so after a release an
 * old tab forgotten in the background goes on holding a socket the old way.
 *
 * The frontend names its build's socket behaviour in the socket's address
 * (?v=<number>, NOTIFICATIONS_CLIENT_VERSION in its constants/websocket.ts);
 * tabs from before that send nothing, which counts as 1. A socket below
 * MIN_NOTIFICATIONS_CLIENT is refused by the Worker itself, before the
 * backend is asked: the old tab keeps retrying (every 30s or so), but the
 * container never hears of it and can sleep.
 *
 * To shut out today's tabs after another such change, raise both numbers in
 * the same release. A refused tab that someone is using has no notifications
 * (challenges fail with "Not connected") until it reloads, which it does by
 * itself on the next page it has to fetch.
 *
 * Kept apart from index.ts, with no Cloudflare imports, so the tests can run it.
 */

/**
 * 2: a tab hidden for five minutes lets go of its notifications socket
 * (the frontend's NOTIFICATIONS_HIDDEN_CLOSE_MS). Version 1 held it for as
 * long as the tab existed, keeping the container awake around the clock.
 */
export const MIN_NOTIFICATIONS_CLIENT = 2;

const NOTIFICATIONS_SOCKET = "/api/ws/notifications";

/** Whether the request is a notifications socket from a build that is no longer served. */
export function isOutdatedClient(url: string): boolean {
  const { pathname, searchParams } = new URL(url);
  if (pathname !== NOTIFICATIONS_SOCKET) return false;
  const version = Number(searchParams.get("v") ?? "1");
  return !(Number.isInteger(version) && version >= MIN_NOTIFICATIONS_CLIENT);
}
