import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { Chess } from "chess.js";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";
import { MAX_LINES_PER_USER, MAX_STREAK, nextDue } from "../src/game/repertoire.js";
import { MAX_DRILLS_PER_USER } from "../src/services/conversionDrillService.js";

test("a streak stops counting where its column ends", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  assert.equal(nextDue(now, true, MAX_STREAK - 1).streak, MAX_STREAK);
  assert.equal(nextDue(now, true, MAX_STREAK).streak, MAX_STREAK);
  assert.equal(nextDue(now, true, MAX_STREAK).dueAt.getTime() - now.getTime(), 60 * 24 * 60 * 60_000);
  assert.equal(MAX_STREAK, 32_767);
});

// Each saves one more than is left at once: without one-at-a-time per player
// they all count the same rows and all go in
describe("per-player limits hold for requests sent at once", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let user: { id: number; clerkId: string };
  let other: { id: number; clerkId: string };

  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: { authorization: `Bearer ${user.clerkId}` }, payload });
  const count = async (table: string) =>
    (await app.pg.query(`SELECT count(*)::int AS n FROM ${table} WHERE "userId" = $1`, [user.id])).rows[0].n;

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    await app.pg.query(`TRUNCATE conversion_drills, conversion_scans`);
    user = await createUser(app, "hoarder");
    other = await createUser(app, "other");
    // Several connections open, so the requests below really run side by side
    await Promise.all(Array.from({ length: 8 }, () => app.pg.query(`SELECT pg_sleep(0.02)`)));
  });

  test("repertoire lines", async () => {
    await app.pg.query(
      `INSERT INTO repertoire_lines ("userId", color, name, moves, plies)
       SELECT $1, 'white', 'line ' || n, 'filler' || n, 1 FROM generate_series(1, $2::int) n`,
      [user.id, MAX_LINES_PER_USER - 1]
    );
    const firstMoves = ["e4", "d4", "c4", "Nf3", "g3", "b3", "f4", "Nc3"];
    const answers = await Promise.all(
      firstMoves.map((san) => post("/api/repertoire", { color: "white", name: san, moves: [san] }))
    );
    const codes = answers.map((a) => a.statusCode).sort();
    assert.deepEqual(codes, [201, 409, 409, 409, 409, 409, 409, 409]);
    assert.ok(answers.filter((a) => a.statusCode === 409).every((a) => a.json().code === "REPERTOIRE_FULL"));
    assert.equal(await count("repertoire_lines"), MAX_LINES_PER_USER);
  });

  test("endgame exercises", async () => {
    await app.pg.query(
      `INSERT INTO endgame_progress ("userId", "exerciseId", attempts)
       SELECT $1, 'filler-' || n, 1 FROM generate_series(1, 499) n`,
      [user.id]
    );
    const answers = await Promise.all(
      Array.from({ length: 8 }, (_, i) => post(`/api/endgames/new-${i}/attempts`, { success: true, moves: 9 }))
    );
    assert.deepEqual(answers.map((a) => a.statusCode).sort(), [200, 409, 409, 409, 409, 409, 409, 409]);
    assert.equal(await count("endgame_progress"), 500);
    // One already there is still counted, at the limit
    assert.equal((await post("/api/endgames/filler-1/attempts", { success: false, moves: 3 })).json().progress.attempts, 2);
  });

  test("conversion drills, and attempts at one drill at once each count", async () => {
    const moves = "e4 e5 Nf3 Nc6 Bc4 Bc5 c3 Nf6 d3 d6 O-O O-O a4 a5 h3 h6 Re1 Re8 Nbd2 Be6".split(" ");
    const chess = new Chess();
    for (const san of moves) chess.move(san);
    // Games the player (White) lost: old ones that already have a drill, and new ones to scan
    const { rows: games } = await app.pg.query<{ id: number }>(
      `INSERT INTO games ("whiteId", "blackId", "whiteUsername", "blackUsername", "whiteRating", "blackRating",
         time, increment, status, result, "endReason", "numMoves", pgn, fen, "endedAt")
       SELECT $1, $2, 'hoarder', 'other', 1200, 1200, 180, 0, 'finished', 'black_win', 'resignation', $3, $4, '', now()
       FROM generate_series(1, $5::int)
       RETURNING id`,
      [user.id, other.id, moves.length, chess.pgn(), MAX_DRILLS_PER_USER - 1 + 6]
    );
    const fresh = games.slice(-6).map((g) => g.id);
    await app.pg.query(
      `INSERT INTO conversion_drills ("userId", "gameId", ply, fen, color, "evalCp")
       SELECT $1, id, 10, 'x', 'white', 400 FROM games WHERE id <> ALL($2::int[])`,
      [user.id, fresh]
    );

    const answers = await Promise.all(
      fresh.map((gameId) => post("/api/conversion-drills/scans", { gameId, drill: { ply: 10, eval: { cp: 350 } } }))
    );
    assert.ok(answers.every((a) => a.statusCode === 200), answers.map((a) => a.body).join("\n"));
    const added = answers.map((a) => a.json().drill).filter(Boolean);
    assert.equal(added.length, 1);
    assert.equal(await count("conversion_drills"), MAX_DRILLS_PER_USER);

    const drillId: number = added[0].id;
    const tries = await Promise.all(
      Array.from({ length: 5 }, () => post(`/api/conversion-drills/${drillId}/attempts`, { success: true, moves: 30 }))
    );
    assert.ok(tries.every((a) => a.statusCode === 200), tries.map((a) => a.body).join("\n"));
    const { rows } = await app.pg.query(`SELECT attempts, successes, streak FROM conversion_drills WHERE id = $1`, [drillId]);
    assert.deepEqual(rows, [{ attempts: 5, successes: 5, streak: 5 }]);
  });
});
