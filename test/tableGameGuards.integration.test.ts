import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { Chess } from "chess.js";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

const skip = !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set";
type User = { id: number; clerkId: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const pgnOf = (...sans: string[]) => {
  const chess = new Chess();
  for (const san of sans) chess.move(san);
  return chess.pgn();
};

describe("table mode: saving without Redis, and confirming", { skip }, () => {
  let app: FastifyInstance;
  let ann: User;
  let ben: User;

  /** Ann recorded a game where she was black and won by mate */
  const save = (opponent: object) =>
    app.inject({
      method: "POST",
      url: "/api/games/table",
      headers: { authorization: `Bearer ${ann.clerkId}` },
      payload: {
        pgn: pgnOf("f3", "e5", "g4", "Qh4#"),
        result: "black_win",
        endReason: "checkmate",
        color: "black",
        whiteTime: 300,
        blackTime: 300,
        increment: 3,
        opponent,
      },
    });
  /** A game Ann saved naming Ben, waiting for him to confirm */
  const pending = async (): Promise<number> => {
    await app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [ann.id, ben.id]);
    return (await save({ kind: "friend", userId: ben.id })).json().id;
  };
  const code = (action: Promise<unknown>) => action.then(() => "done", (error) => error.code as string);
  const listed = async (user: User) =>
    (await app.pg.query(`SELECT "listedGames" FROM users WHERE id = $1`, [user.id])).rows[0].listedGames;
  const whiteId = async (gameId: number) =>
    (await app.pg.query(`SELECT "whiteId" FROM games WHERE id = $1`, [gameId])).rows[0].whiteId;

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    ann = await createUser(app, "annie");
    ben = await createUser(app, "benny");
  });

  test("a game is saved even when the day's count can't be kept", async () => {
    const multi = app.redis.multi;
    (app.redis as any).multi = () => {
      throw new Error("Redis is away");
    };
    try {
      const saved = await save({ kind: "guest", name: "Grandpa" });
      assert.equal(saved.statusCode, 201, saved.body);
    } finally {
      (app.redis as any).multi = multi;
    }
    assert.equal((await app.pg.query(`SELECT 1 FROM games WHERE "tableGame"`)).rows.length, 1);
  });

  test("an account that is gone can't put itself on a game", async () => {
    const gameId = await pending();
    await app.pg.query(`UPDATE users SET "clerkId" = NULL WHERE id = $1`, [ben.id]);
    assert.equal(await code(app.tableGames.confirm(ben.id, gameId)), "TABLE_REQUEST_NOT_FOUND");
    assert.deepEqual([await whiteId(gameId), await listed(ben)], [null, 0]);
  });

  test("confirming a game whose side is taken counts nothing", async () => {
    const gameId = await pending();
    await app.pg.query(`UPDATE games SET "whiteId" = $2 WHERE id = $1`, [gameId, ann.id]);
    assert.equal(await code(app.tableGames.confirm(ben.id, gameId)), "TABLE_REQUEST_NOT_FOUND");
    assert.deepEqual([await whiteId(gameId), await listed(ben)], [ann.id, 0]);
  });

  test("confirming takes the player's row before the request, as a block does", async () => {
    const gameId = await pending();
    const blocking = await app.pg.connect();
    let confirmed: Promise<string>;
    try {
      await blocking.query("BEGIN");
      await blocking.query(`SELECT 1 FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`, [
        [ann.id, ben.id],
      ]);
      confirmed = code(app.tableGames.confirm(ben.id, gameId));
      for (let tries = 0; ; tries++) {
        const { rows } = await app.pg.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`
        );
        if (rows[0]!.n > 0) break;
        assert.ok(tries < 150, "confirming never waited for the player's row");
        await sleep(20);
      }
      // What the block does next. Taken in the other order, the two would
      // each hold what the other waits for, and one would be ended (40P01)
      await blocking.query(`UPDATE table_game_requests SET status = 'declined' WHERE "gameId" = $1`, [gameId]);
      await blocking.query("COMMIT");
    } finally {
      await blocking.query("ROLLBACK").catch(() => {});
      blocking.release();
    }
    assert.equal(await confirmed, "TABLE_REQUEST_NOT_FOUND");
    assert.deepEqual([await whiteId(gameId), await listed(ben)], [null, 0]);
  });
});
