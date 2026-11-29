import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

// Postgres text can't hold a NUL: one in a parameter is an error from the
// database (a 500) unless the request is refused before it gets there
describe("a NUL byte in text is refused as a bad request", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let user: { id: number; clerkId: string };

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    user = await createUser(app, "tester");
  });

  const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${user.clerkId}` }, ...(payload && { payload }) });

  test("searches by name", async () => {
    for (const url of [
      "/api/friends/suggestions?q=ab%00",
      "/api/friends/opponents?q=a%00b",
      "/api/users/search?q=a%00",
      `/api/users/${user.id}/friends?q=a%00`,
      "/api/users/check-username?username=a%00b",
    ]) {
      const res = await call("GET", url);
      assert.equal(res.statusCode, 400, `${url}: ${res.body}`);
    }
    // The same searches without one still answer
    for (const url of [
      "/api/friends/suggestions?q=ab",
      "/api/friends/opponents?q=ab",
      "/api/users/search?q=ab",
      `/api/users/${user.id}/friends?q=ab`,
      "/api/users/check-username?username=ab",
    ]) {
      assert.equal((await call("GET", url)).statusCode, 200, url);
    }
  });

  test("repertoire lines", async () => {
    const named = await call("POST", "/api/repertoire", { color: "white", name: "Ital\u0000ian", moves: ["e4"] });
    assert.equal(named.statusCode, 400, named.body);
    const moved = await call("POST", "/api/repertoire", { color: "white", name: "Italian", moves: ["e4\u0000"] });
    assert.equal(moved.statusCode, 400, moved.body);

    const line = await call("POST", "/api/repertoire", { color: "white", name: "Italian", moves: ["e4"] });
    assert.equal(line.statusCode, 201, line.body);
    const renamed = await call("PATCH", `/api/repertoire/${line.json().line.id}`, { name: "\u0000" });
    assert.equal(renamed.statusCode, 400, renamed.body);
  });
});
