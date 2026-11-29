import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

// Seed puzzles in the rated half: seed02 (650), seed04 (750), seed06 (1300,
// solved by b3g8 f8g8 h6f7). Added here, all rated-half ids (they end in "0"):
// srv-a0 (1460), srv-b0 (1470), srv-z0 (2800)
describe("rated puzzles are the ones the server gave", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let user: { id: number; clerkId: string };

  before(async () => {
    ({ app } = await startTestApp());
    await app.pg.query(`DELETE FROM puzzles WHERE id LIKE 'srv-%'`);
    await app.pg.query(
      `INSERT INTO puzzles (id, fen, moves, rating, themes)
       SELECT v.id, p.fen, p.moves, v.rating, p.themes
       FROM (VALUES ('srv-a0', 1460), ('srv-b0', 1470), ('srv-z0', 2800)) AS v(id, rating), puzzles p
       WHERE p.id = 'seed06'`
    );
  });
  after(async () => {
    await app.pg.query(`DELETE FROM puzzles WHERE id LIKE 'srv-%'`);
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    user = await createUser(app, "solver");
  });

  const auth = (clerkId: string) => ({ authorization: `Bearer ${clerkId}` });
  const rated = async (clerkId: string, params: Record<string, string> = {}) => {
    const res = await app.inject({
      method: "GET",
      url: `/api/puzzles?${new URLSearchParams({ mode: "rated", ...params })}`,
      headers: auth(clerkId),
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as { data: { id: string }[]; nextCursor: string | null };
    return { ids: body.data.map((p) => p.id), nextCursor: body.nextCursor };
  };
  const solve = (clerkId: string, id: string) =>
    app.inject({
      method: "POST",
      url: `/api/puzzles/${id}/check`,
      headers: auth(clerkId),
      payload: { moves: ["b3g8", "h6f7"] },
    });
  const setPuzzleRating = (id: number, rating: number) =>
    app.pg.query(`UPDATE users SET "puzzleRating" = $2, "highestPuzzleRating" = $2 WHERE id = $1`, [id, rating]);
  const ratingRow = async (id: number) =>
    (await app.pg.query(`SELECT "puzzleRating", "puzzleAttempts" FROM users WHERE id = $1`, [id])).rows[0];

  test("a puzzle the rated feed never gave the user doesn't change their rating, then or later", async () => {
    const res = await solve(user.clerkId, "srv-z0");
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().result, "solved");
    assert.deepEqual(res.json().attempt, {
      rated: false,
      puzzleRating: 1500,
      highestPuzzleRating: 1500,
      ratingChange: 0,
    });
    assert.deepEqual(await ratingRow(user.id), { puzzleRating: 1500, puzzleAttempts: 0 });

    // Its solution is out: the feed doesn't give it afterwards, and it stays unrated
    const { rows } = await app.pg.query(`SELECT "puzzleId", "ratingChange" FROM puzzle_attempts`);
    assert.deepEqual(rows, [{ puzzleId: "srv-z0", ratingChange: 0 }]);
    assert.ok(!(await rated(user.clerkId, { limit: "50" })).ids.includes("srv-z0"));
    assert.equal((await solve(user.clerkId, "srv-z0")).json().attempt.rated, false);
    assert.deepEqual(await ratingRow(user.id), { puzzleRating: 1500, puzzleAttempts: 0 });
  });

  test("a revealed puzzle that wasn't given is no rated miss either", async () => {
    const res = await app.inject({ method: "POST", url: "/api/puzzles/srv-a0/reveal", headers: auth(user.clerkId) });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().attempt.rated, false);
    assert.deepEqual(await ratingRow(user.id), { puzzleRating: 1500, puzzleAttempts: 0 });
  });

  test("a puzzle given to someone else isn't rated for you", async () => {
    const other = await createUser(app, "other");
    assert.deepEqual((await rated(other.clerkId, { limit: "1" })).ids, ["srv-a0"]);
    assert.equal((await solve(user.clerkId, "srv-a0")).json().attempt.rated, false);
    assert.equal((await solve(other.clerkId, "srv-a0")).json().attempt.rated, true);
  });

  test("only the page itself counts as given, not the row that says there's a next page", async () => {
    assert.deepEqual((await rated(user.clerkId, { limit: "1" })).ids, ["srv-a0"]);
    assert.equal((await solve(user.clerkId, "srv-b0")).json().attempt.rated, false);
    assert.equal((await solve(user.clerkId, "srv-a0")).json().attempt.rated, true);
  });

  test("a cursor far above the rating doesn't pick the puzzles", async () => {
    // Asked to start just under the 2800 puzzle: placed by the rating instead
    assert.deepEqual((await rated(user.clerkId, { limit: "1", cursor: "2799:0" })).ids, ["srv-a0"]);
    assert.equal((await solve(user.clerkId, "srv-z0")).json().attempt.rated, false);
    assert.deepEqual(await ratingRow(user.id), { puzzleRating: 1500, puzzleAttempts: 0 });
  });

  test("a cursor near the rating is followed; past that the page restarts near the rating without repeats", async () => {
    const page1 = await rated(user.clerkId, { limit: "1" });
    assert.deepEqual(page1.ids, ["srv-a0"]);
    assert.equal(page1.nextCursor, "1460:srv-a0");
    const page2 = await rated(user.clerkId, { limit: "1", cursor: page1.nextCursor! });
    assert.deepEqual(page2.ids, ["srv-b0"]);

    // The rating fell far below the cursor meanwhile: the next page is near
    // the new rating, and holds nothing the client already has
    await setPuzzleRating(user.id, 1000);
    const page3 = await rated(user.clerkId, { limit: "2", cursor: page2.nextCursor! });
    assert.deepEqual(page3.ids, ["seed06", "srv-z0"]);
  });

  test("a rated page that can't be noted isn't served, so its puzzles don't end up unrated for good", async () => {
    const multi = app.redis.multi;
    app.redis.multi = (() => {
      throw new Error("redis down");
    }) as typeof multi;
    try {
      const res = await app.inject({ method: "GET", url: "/api/puzzles?mode=rated&limit=1", headers: auth(user.clerkId) });
      assert.equal(res.statusCode, 503, res.body);
    } finally {
      app.redis.multi = multi;
    }
    assert.equal((await app.pg.query(`SELECT 1 FROM puzzle_attempts`)).rowCount, 0);
    // Asking again once Redis is back serves it, and it is rated
    assert.deepEqual((await rated(user.clerkId, { limit: "1" })).ids, ["srv-a0"]);
    assert.equal((await solve(user.clerkId, "srv-a0")).json().attempt.rated, true);
  });

  test("the puzzles given are kept for a while, a bounded number of them", async () => {
    await rated(user.clerkId, { limit: "50" });
    const key = `puzzles:served:${user.id}`;
    assert.deepEqual(await app.redis.zRange(key, 0, -1), ["srv-a0", "srv-b0", "srv-z0"]);
    const ttl = await app.redis.ttl(key);
    assert.ok(ttl > 0 && ttl <= 7 * 24 * 60 * 60, `ttl ${ttl}`);

    // Older entries make room: 100 are kept
    await app.redis.zAdd(key, Array.from({ length: 150 }, (_, i) => ({ score: 1, value: `old${i}` })));
    await rated(user.clerkId, { limit: "1" });
    assert.equal(await app.redis.zCard(key), 100);
    assert.notEqual(await app.redis.zScore(key, "srv-a0"), null);
  });
});
