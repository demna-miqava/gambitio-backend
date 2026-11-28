import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

describe("player search", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let me: { id: number; clerkId: string };

  const search = async (q: string, as = me.clerkId) => {
    const res = await app.inject({
      url: `/api/users/search?q=${encodeURIComponent(q)}`,
      headers: { authorization: `Bearer ${as}` },
    });
    return { status: res.statusCode, body: res.json() as { data: { id: number; username: string; isFriend: boolean }[] } };
  };
  const names = async (q: string) => (await search(q)).body.data.map((p) => p.username);

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    me = await createUser(app, "searcher");
  });

  test("the exact name first, then names starting with it, then names containing it", async () => {
    for (const name of ["abobby", "bobby", "bob", "Bobcat", "zzbobzz", "carol"]) await createUser(app, name);
    assert.deepEqual(await names("bob"), ["bob", "bobby", "Bobcat", "abobby", "zzbobzz"]);
    assert.deepEqual(await names("BOB"), ["bob", "bobby", "Bobcat", "abobby", "zzbobzz"]);
    // Under three characters: only names that start with it
    assert.deepEqual(await names("bo"), ["bob", "bobby", "Bobcat"]);
    // The last name in the alphabet, and the end of a range: "bobz" is past "bobby", "boc" is not "bob…"
    for (const name of ["zzzz_top", "zzzy", "bobz", "boca"]) await createUser(app, name);
    assert.deepEqual(await names("zz"), ["zzbobzz", "zzzy", "zzzz_top"]);
    assert.deepEqual(await names("bob"), ["bob", "bobby", "Bobcat", "bobz", "abobby", "zzbobzz"]);
    assert.deepEqual(await names("nobody"), []);
  });

  test("at most six, and wildcards are plain characters", async () => {
    for (let i = 0; i < 9; i++) await createUser(app, `player_${i}`);
    await createUser(app, "playerX1");
    assert.equal((await names("player")).length, 6);
    // "_" is not "any character": playerX1 doesn't match
    const found = await names("player_");
    assert.equal(found.length, 6);
    assert.ok(found.every((name) => name.startsWith("player_")));
    assert.deepEqual(await names("%"), []);
    // Underscores alone, or around short runs: names that start with it, nothing wider
    await createUser(app, "__dash");
    await createUser(app, "x_a_b_x");
    assert.deepEqual(await names("_"), ["__dash"]);
    assert.deepEqual(await names("__d"), ["__dash"]);
    assert.deepEqual(await names("a_b"), []);
  });

  test("friends are found and marked; the searcher, deleted accounts and blocked players are left out", async () => {
    const friend = await createUser(app, "sam_friend");
    const stranger = await createUser(app, "sam_stranger");
    const blocked = await createUser(app, "sam_blocked");
    const blockedMe = await createUser(app, "sam_blockedme");
    const gone = await createUser(app, "sam_gone");
    await createUser(app, "sam_searcher2");
    await app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [
      Math.min(me.id, friend.id),
      Math.max(me.id, friend.id),
    ]);
    await app.pg.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2), ($3, $1)`, [
      me.id,
      blocked.id,
      blockedMe.id,
    ]);
    await app.pg.query(`UPDATE users SET "clerkId" = NULL WHERE id = $1`, [gone.id]);

    const { data } = (await search("sam")).body;
    assert.deepEqual(
      data.map((p) => [p.username, p.isFriend]),
      [
        ["sam_blockedme", false],
        ["sam_friend", true],
        ["sam_searcher2", false],
        ["sam_stranger", false],
      ]
    );
    assert.equal(data.find((p) => p.username === "sam_stranger")!.id, stranger.id);
    // "searcher" is the searcher's own name: only the other account with it shows
    assert.deepEqual(await names("searcher"), ["sam_searcher2"]);
  });

  test("a query is required, and bounded", async () => {
    assert.equal((await search("")).status, 400);
    assert.equal((await search("x".repeat(31))).status, 400);
    assert.equal((await search("a b")).status, 200);
    // Not confused with a profile id
    const res = await app.inject({ url: `/api/users/search`, headers: { authorization: `Bearer ${me.clerkId}` } });
    assert.equal(res.statusCode, 400);
  });
});
