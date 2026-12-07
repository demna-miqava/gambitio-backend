import { test } from "node:test";
import assert from "node:assert/strict";
import { isOutdatedClient, MIN_NOTIFICATIONS_CLIENT } from "../worker/clientVersion.js";

const SITE = "https://gambitio.example";

test("a notifications socket from a tab that predates versions is refused", () => {
  assert.equal(isOutdatedClient(`${SITE}/api/ws/notifications`), true);
});

test("a notifications socket from the current build goes through, and from a later one", () => {
  assert.equal(isOutdatedClient(`${SITE}/api/ws/notifications?v=${MIN_NOTIFICATIONS_CLIENT}`), false);
  assert.equal(isOutdatedClient(`${SITE}/api/ws/notifications?v=${MIN_NOTIFICATIONS_CLIENT + 1}`), false);
});

test("an older or unreadable version is refused", () => {
  for (const v of [String(MIN_NOTIFICATIONS_CLIENT - 1), "0", "-2", "", "abc", "2abc", "2.5", "Infinity"]) {
    assert.equal(isOutdatedClient(`${SITE}/api/ws/notifications?v=${encodeURIComponent(v)}`), true, v);
  }
});

test("nothing else is refused: other sockets, the API and pages carry no version", () => {
  for (const path of [
    "/api/ws/game/7",
    "/api/ws/matchmaking",
    "/api/ws/study/3",
    "/api/ws/tournament/5",
    "/api/users/me",
    "/api/notifications",
    "/share/abc",
    "/",
  ]) {
    assert.equal(isOutdatedClient(`${SITE}${path}`), false, path);
  }
});
