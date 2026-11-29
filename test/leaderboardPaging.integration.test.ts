import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

describe("leaderboard paging", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
  });

  const listed = async (name: string, rating: number) => {
    const user = await createUser(app, name);
    await app.pg.query(`UPDATE users SET "blitzRating" = $2, "highestBlitzRating" = $2, "blitzGames" = 1 WHERE id = $1`, [
      user.id,
      rating,
    ]);
    return user;
  };
  const get = async (clerkId: string, query: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/api/leaderboard?variant=blitz&${query}`,
      headers: { authorization: `Bearer ${clerkId}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const pageKeys = () => app.redis.keys("leaderboard:v2:global:*");

  test("pages past the last one are empty without a cache entry each", async () => {
    const a = await listed("alpha", 1500);
    await listed("bravo", 1400);
    await listed("charlie", 1300);

    for (const query of ["page=2&limit=3", "page=50&limit=2", "page=1000&limit=100", "page=7&limit=1"]) {
      const body = await get(a.clerkId, query);
      assert.deepEqual(body.data, [], query);
      assert.equal(body.pagination.total, 3, query);
      assert.equal(body.me.rank, 1, query);
    }
    assert.deepEqual(await pageKeys(), []);

    // Pages that exist are cached as before
    assert.equal((await get(a.clerkId, "page=2&limit=2")).data.length, 1);
    assert.deepEqual(await pageKeys(), ["leaderboard:v2:global:blitz:2:2"]);
  });

  test("the total never contradicts the page or the caller's own place", async () => {
    const a = await listed("alpha", 1500);
    await listed("bravo", 1400);
    // Counted now: two listed players, cached for a minute
    assert.equal((await get(a.clerkId, "limit=1")).pagination.total, 2);

    // Listed since: last, so on a third page the cached count doesn't know of
    const c = await listed("charlie", 1300);
    const own = await get(c.clerkId, "page=3&limit=1");
    assert.equal(own.me.page, 3);
    assert.deepEqual(own.data.map((e: { username: string }) => e.username), ["charlie"]);
    assert.deepEqual(own.pagination, { page: 3, limit: 1, total: 3, totalPages: 3 });

    // The first page of someone else, with the old count still cached: the
    // rows it holds say there are at least that many
    await app.redis.del(await pageKeys());
    const first = await get(a.clerkId, "limit=3");
    assert.equal(first.data.length, 3);
    assert.deepEqual(first.pagination, { page: 1, limit: 3, total: 3, totalPages: 1 });
  });
});
