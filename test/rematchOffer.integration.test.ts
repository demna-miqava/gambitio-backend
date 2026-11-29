import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, move, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { createGame } from "../src/services/gameService.js";

type User = { id: number; clerkId: string };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe(
  "answering a rematch offer",
  { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" },
  () => {
    let app: FastifyInstance;
    let baseUrl: string;
    // A second server: while it runs, a player without a socket here may be on the site through it
    let other: { app: FastifyInstance; baseUrl: string };
    let white: User;
    let black: User;
    const sockets: TestSocket[] = [];

    const open = async (path: string, clerkId: string, at = baseUrl) => {
      const socket = await connect(at, path, clerkId);
      sockets.push(socket);
      return socket;
    };
    const rematchState = async (gameId: number) =>
      (await app.pg.query(`SELECT "rematchRequestedBy", "rematchGameId" FROM games WHERE id = $1`, [gameId])).rows[0];
    const gameCount = async () => (await app.pg.query(`SELECT count(*)::int AS n FROM games`)).rows[0].n;
    /**
     * A finished game with White's rematch offer standing and White gone
     * from the game's page: only Black's socket is left on it here
     */
    const offered = async () => {
      const game = await app.pg.transact((tx) =>
        createGame(tx, { whiteId: white.id, blackId: black.id, time: 180, increment: 0 })
      );
      const w = await open(`/game/${game.id}`, white.clerkId);
      const b = await open(`/game/${game.id}`, black.clerkId);
      await w.next("initial_game_state");
      await b.next("initial_game_state");
      w.send(move("e2e4"));
      await b.next("move", (m) => m.move.lan === "e2e4");
      b.send(move("e7e5"));
      await w.next("move", (m) => m.move.lan === "e7e5");
      b.send({ type: "resign" });
      await w.next("game_ended");
      await b.next("game_ended");
      w.send({ type: "rematch_request" });
      await b.next("rematch_request");
      await w.close();
      await sleep(100);
      assert.equal(app.hub.othersAlive, true);
      return { game, b };
    };
    /** White with the site open through the other server (and no socket on this one) */
    const whiteElsewhere = async () => {
      await open("/notifications", white.clerkId, other.baseUrl);
      // The socket opens before its presence is written
      for (let tries = 0; !(await app.hub.isPresent("notifications", white.id)); tries++) {
        assert.ok(tries < 100, "White's presence on the other server never showed");
        await sleep(20);
      }
    };
    /** Replaces the hub's presence lookup until the returned function is called. */
    const stubPresence = (lookup: typeof app.hub.isPresent) => {
      const isPresent = app.hub.isPresent;
      app.hub.isPresent = lookup;
      return () => {
        app.hub.isPresent = isPresent;
      };
    };

    before(async () => {
      ({ app, baseUrl } = await startTestApp());
    });
    after(async () => {
      await app.close();
    });
    beforeEach(async () => {
      await resetDb(app);
      // Started after the reset, which clears Redis and with it a server's sign of life
      other = await startTestApp();
      white = await createUser(app, "whitey");
      black = await createUser(app, "blacky");
    });
    afterEach(async () => {
      await Promise.all(sockets.splice(0).map((s) => s.close()));
      await other.app.close();
    });

    test("an offer whose sender is on the site through another server is accepted", async () => {
      const { game, b } = await offered();
      await whiteElsewhere();
      b.send({ type: "rematch_response", data: { accepted: true } });
      const found = await b.next("match_found");
      assert.equal((await rematchState(game.id)).rematchGameId, found.data.gameId);
      assert.equal(await gameCount(), 2);
    });

    test("an offer whose sender is nowhere on the site is withdrawn", async () => {
      const { game, b } = await offered();
      b.send({ type: "rematch_response", data: { accepted: true } });
      assert.equal((await b.next("rematch_canceled")).data.reason, "opponent_left");
      assert.deepEqual(await rematchState(game.id), { rematchRequestedBy: null, rematchGameId: null });
      assert.equal(await gameCount(), 1);
    });

    test("when Redis can't say whether the sender is still there, the offer stands and can be answered again", async () => {
      const { game, b } = await offered();
      await whiteElsewhere();
      const restore = stubPresence(async () => {
        throw new Error("Redis is down");
      });
      try {
        b.send({ type: "rematch_response", data: { accepted: true } });
        const failed = await b.next("error");
        assert.equal(failed.data.code, "SERVICE_UNAVAILABLE");
        // The client lets the answer be sent again by the request the error names
        assert.equal(failed.data.request.type, "rematch_response");
        await b.none("rematch_canceled", 150);
        assert.deepEqual(await rematchState(game.id), { rematchRequestedBy: white.id, rematchGameId: null });
        assert.equal(await gameCount(), 1);

        // Offering back is the other way to accept: the same holds
        b.send({ type: "rematch_request" });
        assert.equal((await b.next("error")).data.code, "SERVICE_UNAVAILABLE");
        assert.deepEqual(await rematchState(game.id), { rematchRequestedBy: white.id, rematchGameId: null });
      } finally {
        restore();
      }

      b.send({ type: "rematch_response", data: { accepted: true } });
      await b.next("match_found");
      assert.equal(await gameCount(), 2);
    });

    test("Redis is asked about the sender while the game's row isn't locked", async () => {
      const { game, b } = await offered();
      await whiteElsewhere();
      const isPresent = app.hub.isPresent.bind(app.hub);
      const lockedDuringLookup: boolean[] = [];
      const restore = stubPresence(async (kind, userId) => {
        // NOWAIT fails at once if a transaction holds the row
        lockedDuringLookup.push(
          await app.pg.query(`SELECT id FROM games WHERE id = $1 FOR UPDATE NOWAIT`, [game.id]).then(
            () => false,
            () => true
          )
        );
        return isPresent(kind, userId);
      });
      try {
        b.send({ type: "rematch_response", data: { accepted: true } });
        await b.next("match_found");
      } finally {
        restore();
      }
      assert.deepEqual(lockedDuringLookup, [false]);
    });

    test("a series game the series has moved past can't be rematched, even by an accept already under way", async () => {
      // Game 1 of a best of three, finished, with Black's offer of the next game standing
      const nw = await open("/notifications", white.clerkId);
      const nb = await open("/notifications", black.clerkId);
      nw.send({
        type: "challenge_sent",
        data: { challengedId: black.id, color: "white", time: 180, increment: 0, bestOf: 3 },
      });
      const received = await nb.next("challenge_received");
      nb.send({ type: "challenge_accepted", data: { challengerId: white.id, version: received.data.version } });
      const firstId: number = (await nw.next("match_created")).data.gameId;
      const b = await open(`/game/${firstId}`, black.clerkId);
      await b.next("initial_game_state");
      await app.liveGames.resign(firstId, white.id);
      await app.liveGames.requestRematch(firstId, black.id);
      const { rows } = await app.pg.query<{ seriesId: number }>(`SELECT "seriesId" FROM games WHERE id = $1`, [firstId]);
      const seriesId = rows[0]!.seriesId;

      // White's accept stops at the queue rows (a search of White's, held by a pairing pass)
      await app.pg.query(`INSERT INTO matchmaking ("userId", rating, time, increment) VALUES ($1, 1200, 60, 0)`, [
        white.id,
      ]);
      const holder = await app.pg.connect();
      let accepting: Promise<string>;
      try {
        await holder.query("BEGIN");
        await holder.query(`SELECT id FROM matchmaking WHERE "userId" = $1 FOR UPDATE`, [white.id]);
        accepting = app.liveGames.respondToRematch(firstId, white.id, true).then(
          () => "started",
          (error) => error.code
        );
        for (let waiting = 0; waiting === 0; ) {
          await sleep(20);
          waiting = (
            await app.pg.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
               WHERE wait_event_type = 'Lock' AND query ILIKE '%matchmaking%' AND datname = current_database()`
            )
          ).rows[0].n;
        }
        // Meanwhile the series goes on with a game 2 (as from a challenge), which ends at once
        const second = await app.pg.transact((tx) =>
          createGame(tx, {
            whiteId: black.id,
            blackId: white.id,
            time: 180,
            increment: 0,
            series: { id: seriesId, game: 2 },
          })
        );
        await app.liveGames.abort(second.id, white.id);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }

      assert.equal(await accepting, "REMATCH_UNAVAILABLE");
      assert.equal(await gameCount(), 2, "no third game started");
      assert.equal((await rematchState(firstId)).rematchGameId, null);
    });
  }
);
