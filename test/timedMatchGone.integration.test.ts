import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";

const skip = !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set";

describe("timed matches: a player whose account is gone", { skip }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let alice: { id: number; clerkId: string };
  let bob: { id: number; clerkId: string };
  const sockets: TestSocket[] = [];
  const open = async (path: string, clerkId: string) => {
    const socket = await connect(baseUrl, path, clerkId);
    sockets.push(socket);
    return socket;
  };

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    app.series.stop();
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    alice = await createUser(app, "alice");
    bob = await createUser(app, "bobby");
  });

  test("the match ends where it stands instead of failing to start its next game on every sweep", async () => {
    const na = await open("/notifications", alice.clerkId);
    const nb = await open("/notifications", bob.clerkId);
    na.send({
      type: "challenge_sent",
      data: { challengedId: bob.id, time: 180, increment: 0, color: "white", matchMinutes: 15 },
    });
    const received = await nb.next("challenge_received");
    nb.send({ type: "challenge_accepted", data: { challengerId: alice.id, version: received.data.version } });
    const gameId: number = (await na.next("match_created")).data.gameId;
    // Game 1 to Alice; the next one is left to the sweep
    await app.liveGames.resign(gameId, bob.id);
    app.series.stop();
    const seriesId: number = (await app.pg.query(`SELECT "seriesId" FROM games WHERE id = $1`, [gameId])).rows[0].seriesId;

    // Bob's account goes with the match still open
    await app.pg.query(`UPDATE users SET "clerkId" = NULL WHERE id = $1`, [bob.id]);
    await app.pg.query(`UPDATE games SET "endedAt" = now() - interval '1 minute' WHERE id = $1`, [gameId]);
    await app.series.sweepTimedMatches();

    const series = (await app.pg.query(`SELECT status, "endReason", "winnerId" FROM series WHERE id = $1`, [seriesId]))
      .rows[0];
    assert.deepEqual(series, { status: "finished", endReason: "abandoned", winnerId: alice.id });
    assert.equal((await app.pg.query(`SELECT 1 FROM games WHERE "seriesId" = $1`, [seriesId])).rows.length, 1);
    const told = await na.next("series_updated", (m) => m.data.series.status === "finished");
    assert.equal(told.data.series.id, seriesId);
    // Nothing left for the next sweep to try
    const { rows: open_ } = await app.pg.query(`SELECT 1 FROM series WHERE status = 'active'`);
    assert.equal(open_.length, 0);
  });
});
