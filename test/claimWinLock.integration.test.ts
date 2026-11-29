import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, move, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { createGame } from "../src/services/gameService.js";

describe(
  "claiming the win and the game's row lock",
  { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" },
  () => {
    let app: FastifyInstance;
    let baseUrl: string;
    const sockets: TestSocket[] = [];

    before(async () => {
      ({ app, baseUrl } = await startTestApp());
    });
    after(async () => {
      await app.close();
    });
    beforeEach(async () => {
      await Promise.all(sockets.splice(0).map((s) => s.close()));
      await resetDb(app);
    });

    test("a refused claim reads the opponent's state under the lock and writes their mark after it", async () => {
      const white = await createUser(app, "whitey");
      const black = await createUser(app, "blacky");
      const game = await app.pg.transact((tx) =>
        createGame(tx, { whiteId: white.id, blackId: black.id, time: 180, increment: 0 })
      );
      const w = await connect(baseUrl, `/game/${game.id}`, white.clerkId);
      const b = await connect(baseUrl, `/game/${game.id}`, black.clerkId);
      sockets.push(w, b);
      await w.next("initial_game_state");
      await b.next("initial_game_state");
      w.send(move("e2e4"));
      await b.next("move", (m) => m.move.lan === "e2e4");
      b.send(move("e7e5"));
      await w.next("move", (m) => m.move.lan === "e7e5");
      await b.close();
      await w.next("player_connection", (m) => m.data.userId === black.id && !m.data.connected);
      // As after a crash: nobody recorded that Black left, so the claim marks them itself
      await app.redis.del(`gone:game:${game.id}:${black.id}`);

      // Each look at the players set: was the game's row locked by a transaction then?
      const memberUserIds = app.hub.memberUserIds;
      const locked: boolean[] = [];
      app.hub.memberUserIds = async function (...args) {
        locked.push(
          await app.pg.query(`SELECT id FROM games WHERE id = $1 FOR UPDATE NOWAIT`, [game.id]).then(
            () => false,
            () => true
          )
        );
        return memberUserIds.apply(app.hub, args);
      };
      try {
        const code = await app.liveGames.claimWin(game.id, white.id).then(
          () => "claimed",
          (error) => error.code
        );
        assert.equal(code, "CLAIM_TOO_EARLY");
      } finally {
        app.hub.memberUserIds = memberUserIds;
      }
      // The decision's own read, then the one that follows the mark being written
      assert.deepEqual(locked, [true, false]);
      assert.equal(await app.redis.exists(`gone:game:${game.id}:${black.id}`), 1);
    });
  }
);
