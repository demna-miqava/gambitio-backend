import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, move, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { createGame } from "../src/services/gameService.js";
import { claimAfterMs } from "../src/services/liveGameService.js";
import { gameSocketTimings } from "../src/routes/ws/game.js";

describe(
  "a player leaving a live game",
  { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" },
  () => {
    let app: FastifyInstance;
    let baseUrl: string;
    let white: { id: number; clerkId: string };
    let black: { id: number; clerkId: string };
    const sockets: TestSocket[] = [];

    const open = async (path: string, clerkId: string, at = baseUrl) => {
      const socket = await connect(at, path, clerkId);
      sockets.push(socket);
      return socket;
    };
    const newGame = (time = 180) =>
      app.pg.transact((tx) => createGame(tx, { whiteId: white.id, blackId: black.id, time, increment: 0 }));
    /** Both players at the board with a move each played, so the clock runs */
    const started = async (time = 180) => {
      const game = await newGame(time);
      const w = await open(`/game/${game.id}`, white.clerkId);
      const b = await open(`/game/${game.id}`, black.clerkId);
      await w.next("initial_game_state");
      await b.next("initial_game_state");
      w.send(move("e2e4"));
      await b.next("move");
      b.send(move("e7e5"));
      await w.next("move", (m) => m.move.lan === "e7e5");
      return { game, w, b };
    };
    const goneKey = (gameId: number, userId: number) => `gone:game:${gameId}:${userId}`;
    /** As if the player had left `ms` ago (and the last move was played before that) */
    const backdate = async (gameId: number, userId: number, ms: number) => {
      await app.pg.query(
        `UPDATE games SET "lastMoveAt" = "lastMoveAt" - make_interval(secs => $2) WHERE id = $1`,
        [gameId, ms / 1000]
      );
      await app.redis.set(goneKey(gameId, userId), String(Date.now() - ms));
    };
    const connection = (userId: number, connected: boolean) => (m: any) =>
      m.data.userId === userId && m.data.connected === connected;

    before(async () => {
      ({ app, baseUrl } = await startTestApp());
    });
    after(async () => {
      await app.close();
    });
    beforeEach(async () => {
      await Promise.all(sockets.splice(0).map((s) => s.close()));
      await resetDb(app);
      white = await createUser(app, "white");
      black = await createUser(app, "black");
    });

    test("the wait is longer for slower games", () => {
      assert.deepEqual([60, 180, 600].map(claimAfterMs), [15_000, 30_000, 60_000]);
    });

    test("the opponent hears it, and can claim the win once they have stayed away", async () => {
      const { game, w, b } = await started();
      await b.close();
      const left = await w.next("player_connection", connection(black.id, false));
      assert.equal(left.data.claimAfterMs, 30_000);
      assert.ok(left.data.goneForMs < 1_000);

      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "CLAIM_TOO_EARLY");
      assert.equal((await app.pg.query(`SELECT status FROM games WHERE id = $1`, [game.id])).rows[0].status, "in_progress");

      await backdate(game.id, black.id, 30_500);
      w.send({ type: "claim_win" });
      const ended = await w.next("game_ended");
      assert.deepEqual([ended.result, ended.reason, ended.winnerId], ["white_win", "abandonment", white.id]);
      assert.ok(ended.ratingChanges.whiteRatingChange > 0);
      const { rows } = await app.pg.query(`SELECT status, "endReason", "winnerId" FROM games WHERE id = $1`, [game.id]);
      assert.deepEqual(rows[0], { status: "finished", endReason: "abandonment", winnerId: white.id });
    });

    test("a player who comes back can't be claimed against, and everyone hears they are back", async () => {
      const { game, w, b } = await started();
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      await backdate(game.id, black.id, 120_000);

      const again = await open(`/game/${game.id}`, black.clerkId);
      const state = await again.next("initial_game_state");
      assert.deepEqual(state.data.away, []);
      assert.equal(state.data.claimAfterMs, 30_000);
      await w.next("player_connection", connection(black.id, true));

      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "OPPONENT_CONNECTED");
      // The claimer's screen is put right
      await w.next("player_connection", connection(black.id, true));
      assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 0);
    });

    test("a second tab keeps the player at the board", async () => {
      const { game, w, b } = await started();
      const tab = await open(`/game/${game.id}`, black.clerkId);
      await tab.next("initial_game_state");
      await b.close();
      await w.none("player_connection");
      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "OPPONENT_CONNECTED");

      await tab.close();
      await w.next("player_connection", connection(black.id, false));
    });

    test("someone opening the game sees who is away, and for how long", async () => {
      const { game, w, b } = await started();
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      await backdate(game.id, black.id, 12_000);

      const watcher = await createUser(app, "watcher");
      const s = await open(`/game/${game.id}`, watcher.clerkId);
      const { away } = (await s.next("initial_game_state")).data;
      assert.equal(away.length, 1);
      assert.equal(away[0].userId, black.id);
      assert.ok(away[0].goneForMs >= 12_000 && away[0].goneForMs < 15_000);
      // Only the players can claim
      s.send({ type: "claim_win" });
      assert.equal((await s.next("error")).data.code, "NOT_A_PLAYER");
    });

    test("no claim before both sides have moved", async () => {
      const game = await newGame();
      const w = await open(`/game/${game.id}`, white.clerkId);
      const b = await open(`/game/${game.id}`, black.clerkId);
      await w.next("initial_game_state");
      await b.next("initial_game_state");
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      await backdate(game.id, black.id, 120_000);
      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "CLAIM_NOT_ALLOWED");
    });

    test("leaving a finished game is not announced", async () => {
      const { w, b } = await started();
      b.send({ type: "resign" });
      await w.next("game_ended");
      await b.close();
      await w.none("player_connection");
      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "GAME_OVER");
    });
    test("each change has a higher number than the one before, and the state says how far it reflects", async () => {
      const { game, w, b } = await started();
      await b.close();
      const left = await w.next("player_connection", connection(black.id, false));
      const again = await open(`/game/${game.id}`, black.clerkId);
      const state = await again.next("initial_game_state");
      const back = await w.next("player_connection", connection(black.id, true));
      assert.ok(back.data.seq > left.data.seq, `${back.data.seq} > ${left.data.seq}`);
      assert.ok(state.data.awaySeq >= back.data.seq);
      // What a (re)connecting client is told matches: one more leave, seen by a newcomer
      await again.close();
      const gone = await w.next("player_connection", connection(black.id, false));
      const watcher = await createUser(app, "watcher");
      const seen = (await (await open(`/game/${game.id}`, watcher.clerkId)).next("initial_game_state")).data;
      assert.equal(seen.awaySeq, gone.data.seq);
      assert.equal(seen.away[0].userId, black.id);
    });

    test("a mark left behind doesn't lose the game for a player who is back and moving", async () => {
      // Black plays through another server, so this one only knows of them through Redis
      const other = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId);
        const b = await open(`/game/${game.id}`, black.clerkId, other.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        // Black's return was never recorded (Redis failed as they reconnected):
        // not in the players set, and still marked as gone long ago
        await app.redis.del(`players:game:${game.id}`);
        await backdate(game.id, black.id, 120_000);
        w.send(move("g1f3"));
        await b.next("move");
        b.send(move("b8c6"));
        await w.next("move", (m) => m.move.lan === "b8c6");

        w.send({ type: "claim_win" });
        assert.equal((await w.next("error")).data.code, "OPPONENT_CONNECTED");
        await w.next("player_connection", connection(black.id, true));
        assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 0);
        assert.equal((await app.pg.query(`SELECT status FROM games WHERE id = $1`, [game.id])).rows[0].status, "in_progress");
      } finally {
        await other.app.close();
      }
    });

    test("a player whose socket Redis never heard of can't be claimed against, whoever moved last", async () => {
      const { game, w, b } = await started();
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      await backdate(game.id, black.id, 120_000);

      // Redis fails every time Black's socket is registered
      const addMembership = app.hub.addMembership;
      app.hub.addMembership = async function (...args) {
        if (String(args[1]).startsWith("players:")) throw new Error("Redis is down");
        return addMembership.apply(app.hub, args);
      };
      try {
        const again = await open(`/game/${game.id}`, black.clerkId);
        await again.next("initial_game_state");
        // Black to move after White's reply: the last move isn't Black's
        w.send(move("g1f3"));
        await again.next("move");
        again.send(move("b8c6"));
        await w.next("move", (m) => m.move.lan === "b8c6");
        w.send(move("f1c4"));
        await again.next("move", (m) => m.move.lan === "f1c4");
        await backdate(game.id, black.id, 120_000);

        w.send({ type: "claim_win" });
        assert.equal((await w.next("error")).data.code, "OPPONENT_CONNECTED");
        assert.equal((await app.pg.query(`SELECT status FROM games WHERE id = $1`, [game.id])).rows[0].status, "in_progress");
        // And once they really go, the wait starts from then, not from the old mark
        await again.close();
        const left = await w.next("player_connection", connection(black.id, false));
        assert.ok(left.data.goneForMs < 1_000, `from now: ${left.data.goneForMs}`);
        w.send({ type: "claim_win" });
        assert.equal((await w.next("error")).data.code, "CLAIM_TOO_EARLY");
      } finally {
        app.hub.addMembership = addMembership;
      }
    });

    test("a player who hasn't opened the game yet isn't said to have left it", async () => {
      const other = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId);
        await w.next("initial_game_state");
        // Paired, and Black's tab is still loading
        await app.liveGames.noteAbsentPlayers();
        await w.none("player_connection", 200);
        assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 0);
        // Still nothing with one move made
        const b = await open(`/game/${game.id}`, black.clerkId, other.baseUrl);
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        await app.redis.del(`instance:${other.app.hub.instanceId}`);
        await app.liveGames.noteAbsentPlayers();
        await w.none("player_connection", 200);
      } finally {
        await other.app.close();
      }
    });

    test("a player who connects while they are being marked isn't left marked", async () => {
      const other = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId);
        const b = await open(`/game/${game.id}`, black.clerkId, other.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        // The first look misses Black (they are just connecting); by the look after the write they are there
        const memberUserIds = app.hub.memberUserIds;
        let looks = 0;
        app.hub.memberUserIds = async function (...args) {
          return looks++ === 0 ? [] : memberUserIds.apply(app.hub, args);
        };
        try {
          await app.liveGames.noteAbsentPlayers();
        } finally {
          app.hub.memberUserIds = memberUserIds;
        }
        assert.ok(looks >= 2);
        await w.none("player_connection", 200);
        assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 0);
      } finally {
        await other.app.close();
      }
    });

    test("a player whose socket couldn't be counted is counted on a later try", async () => {
      const { game, w, b } = await started();
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      await backdate(game.id, black.id, 120_000);

      const addMembership = app.hub.addMembership;
      let failures = 2;
      app.hub.addMembership = async function (...args) {
        if (failures-- > 0) throw new Error("Redis is down");
        return addMembership.apply(app.hub, args);
      };
      const before = gameSocketTimings.countRetryMs;
      gameSocketTimings.countRetryMs = 50;
      try {
        const again = await open(`/game/${game.id}`, black.clerkId);
        // The board still loads
        await again.next("initial_game_state");
        await w.next("player_connection", connection(black.id, true));
        w.send({ type: "claim_win" });
        assert.equal((await w.next("error")).data.code, "OPPONENT_CONNECTED");
      } finally {
        app.hub.addMembership = addMembership;
        gameSocketTimings.countRetryMs = before;
      }
    });

    test("a claim that couldn't see the opponent leave starts the wait instead of ending the game", async () => {
      const { game, w, b } = await started();
      await b.close();
      await w.next("player_connection", connection(black.id, false));
      // As after a crash: nobody recorded that Black left
      await app.redis.del(goneKey(game.id, black.id));
      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "CLAIM_TOO_EARLY");
      assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 1);
      await backdate(game.id, black.id, 31_000);
      w.send({ type: "claim_win" });
      assert.equal((await w.next("game_ended")).reason, "abandonment");
    });

    test("a shutdown's pause doesn't count towards the wait, and who never returns can still be claimed against", async () => {
      // A server of its own, since it shuts down
      const old = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId, old.baseUrl);
        const b = await open(`/game/${game.id}`, black.clerkId, old.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        // Black left 5 seconds before the deploy, which took the server away for a minute
        await b.close();
        await w.next("player_connection", connection(black.id, false));
        await backdate(game.id, black.id, 65_000);
        assert.equal(await old.app.liveGames.pauseForShutdown(), 1);
        await w.close();
      } finally {
        await old.app.close();
      }
      const { rows } = await app.pg.query<{ id: number }>(`SELECT id FROM games`);
      const gameId = rows[0]!.id;

      // White comes back to the next server: the game resumes, and Black's wait starts over
      const w = await open(`/game/${gameId}`, white.clerkId);
      const state = (await w.next("initial_game_state")).data;
      assert.deepEqual(state.away.map((p: { userId: number }) => p.userId), [black.id]);
      assert.ok(state.away[0].goneForMs < 5_000, `restarted: ${state.away[0].goneForMs}`);
      w.send({ type: "claim_win" });
      assert.equal((await w.next("error")).data.code, "CLAIM_TOO_EARLY");
      // Black never returns
      await backdate(gameId, black.id, 31_000);
      w.send({ type: "claim_win" });
      assert.equal((await w.next("game_ended")).reason, "abandonment");
    });

    test("a player whose server shut down unmarked is marked when the game resumes", async () => {
      const old = await startTestApp();
      let gameId: number;
      try {
        const game = await newGame();
        gameId = game.id;
        const w = await open(`/game/${game.id}`, white.clerkId, old.baseUrl);
        const b = await open(`/game/${game.id}`, black.clerkId, old.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        await old.app.liveGames.pauseForShutdown();
      } finally {
        // The server closes the sockets itself: nobody is marked as having left
        await old.app.close();
      }
      assert.equal(await app.redis.exists(goneKey(gameId, black.id)), 0);
      assert.equal(await app.redis.exists(goneKey(gameId, white.id)), 0);

      const w = await open(`/game/${gameId}`, white.clerkId);
      const state = (await w.next("initial_game_state")).data;
      assert.deepEqual(state.away.map((p: { userId: number }) => p.userId), [black.id]);
      // And Black coming back clears it
      const b = await open(`/game/${gameId}`, black.clerkId);
      assert.deepEqual((await b.next("initial_game_state")).data.away, []);
      await w.next("player_connection", connection(black.id, true));
    });

    test("a player lost with a crashed server is noticed by the sweep", async () => {
      const other = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId);
        const b = await open(`/game/${game.id}`, black.clerkId, other.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        // While Black is there, nothing is noted
        await app.liveGames.noteAbsentPlayers();
        await w.none("player_connection", 150);
        // The other server dies: its liveness key is gone, its socket entries stay behind
        await app.redis.del(`instance:${other.app.hub.instanceId}`);
        await app.liveGames.noteAbsentPlayers();
        const left = await w.next("player_connection", connection(black.id, false));
        assert.equal(left.data.claimAfterMs, 30_000);
        // Once, not on every pass
        await app.liveGames.noteAbsentPlayers();
        await w.none("player_connection", 150);
      } finally {
        await other.app.close();
      }
    });

    test("leaving a game that ended on another server is not recorded", async () => {
      const other = await startTestApp();
      try {
        const game = await newGame();
        const w = await open(`/game/${game.id}`, white.clerkId);
        const b = await open(`/game/${game.id}`, black.clerkId, other.baseUrl);
        await w.next("initial_game_state");
        await b.next("initial_game_state");
        w.send(move("e2e4"));
        await b.next("move");
        b.send(move("e7e5"));
        await w.next("move", (m) => m.move.lan === "e7e5");
        // Ended here; the other server still holds Black's socket as a player's
        w.send({ type: "resign" });
        await b.next("game_ended");
        await b.close();
        await w.none("player_connection");
        assert.equal(await app.redis.exists(goneKey(game.id, black.id)), 0);
      } finally {
        await other.app.close();
      }
    });
  }
);
