import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { FriendRepository } from "../src/repositories/friendRepository.js";

describe("friends: requests, suggestions and unfriending", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const sockets: TestSocket[] = [];
  let alice: { id: number; clerkId: string };
  let bob: { id: number; clerkId: string };

  const call = (method: "GET" | "POST" | "DELETE", url: string, clerkId: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${clerkId}` }, ...(payload && { payload }) });
  const befriend = (a: number, b: number) =>
    app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [a, b]);
  const notifications = async (clerkId: string) => {
    const socket = await connect(baseUrl, "/notifications", clerkId);
    sockets.push(socket);
    return socket;
  };

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
  });
  after(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await app.close();
  });
  beforeEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    alice = await createUser(app, "alice");
    bob = await createUser(app, "bobby");
  });

  // The service checks "already friends" before it gets here; this is the
  // request that passed that check just before the two became friends
  test("a request can't be stored between two players who became friends meanwhile", async () => {
    await befriend(bob.id, alice.id);
    const friends = new FriendRepository(app);
    await assert.rejects(
      friends.createFriendRequest(alice.id, "alice", null, bob.id, "bobby", null),
      (error: any) => error.code === "FRIENDSHIP_EXISTS" && error.statusCode === 409
    );
    assert.equal((await app.pg.query(`SELECT 1 FROM friend_requests`)).rowCount, 0);

    // Between players who aren't friends it is stored as before
    const carol = await createUser(app, "carol");
    const created = await friends.createFriendRequest(alice.id, "alice", null, carol.id, "carol", null);
    assert.equal(created?.receiverId, carol.id);
  });

  test("players with a request waiting either way aren't offered to add again", async () => {
    const carol = await createUser(app, "carol");
    const names = async (clerkId: string, q?: string) =>
      (await call("GET", `/api/friends/suggestions${q ? `?q=${q}` : ""}`, clerkId))
        .json()
        .data.map((u: { username: string }) => u.username)
        .sort();
    assert.deepEqual(await names(alice.clerkId), ["bobby", "carol"]);
    assert.deepEqual(await names(alice.clerkId, "bobby"), ["bobby"]);

    assert.equal((await call("POST", "/api/friend-requests", alice.clerkId, { receiverId: bob.id })).statusCode, 201);
    // Neither the one who asked nor the one asked
    assert.deepEqual(await names(alice.clerkId), ["carol"]);
    assert.deepEqual(await names(alice.clerkId, "bobby"), []);
    assert.deepEqual(await names(bob.clerkId), ["carol"]);
    assert.deepEqual(await names(bob.clerkId, "alice"), []);
    // Someone else still finds both
    assert.deepEqual(await names(carol.clerkId), ["alice", "bobby"]);
  });

  test("unfriending tells both about the challenge and the duel invites that went with it", async () => {
    await befriend(alice.id, bob.id);
    const na = await notifications(alice.clerkId);
    const nb = await notifications(bob.clerkId);
    na.send({ type: "challenge_sent", data: { challengedId: bob.id, color: "white", time: 300, increment: 3 } });
    await nb.next("challenge_received");
    const sent = await app.puzzleDuels.invite(alice.id, bob.id);
    await nb.next("duel_invite");

    assert.equal((await call("DELETE", `/api/friends/${bob.id}`, alice.clerkId)).statusCode, 200);

    assert.deepEqual((await nb.next("challenge_cancelled")).data, { challengerId: alice.id });
    assert.deepEqual((await na.next("challenge_declined")).data, { challengedId: bob.id, reason: "expired" });
    assert.deepEqual((await nb.next("duel_invite_closed")).data, { inviteId: sent.id, status: "cancelled" });
    assert.equal((await app.pg.query(`SELECT 1 FROM challenges`)).rowCount, 0);
    assert.equal((await app.pg.query(`SELECT 1 FROM puzzle_duel_invites WHERE status = 'pending'`)).rowCount, 0);
  });

  test("an invite the unfriended player sent is declined, and invites with other friends stay", async () => {
    const carol = await createUser(app, "carol");
    await befriend(alice.id, bob.id);
    await befriend(alice.id, carol.id);
    const fromBob = await app.puzzleDuels.invite(bob.id, alice.id);
    const toCarol = await app.puzzleDuels.invite(alice.id, carol.id);
    const nb = await notifications(bob.clerkId);

    assert.equal((await call("DELETE", `/api/friends/${bob.id}`, alice.clerkId)).statusCode, 200);
    assert.deepEqual((await nb.next("duel_invite_closed")).data, { inviteId: fromBob.id, status: "declined" });
    const { rows } = await app.pg.query(`SELECT id FROM puzzle_duel_invites WHERE status = 'pending'`);
    assert.deepEqual(rows, [{ id: toCarol.id }]);
  });

  test("with Redis down, sending a request says to try again instead of failing outright", async () => {
    const exists = app.redis.exists;
    (app.redis as { exists: unknown }).exists = () => Promise.reject(new Error("Redis is down"));
    try {
      const res = await call("POST", "/api/friend-requests", alice.clerkId, { receiverId: bob.id });
      assert.equal(res.statusCode, 503, res.body);
      assert.equal(res.json().code, "SERVICE_UNAVAILABLE");
    } finally {
      (app.redis as { exists: unknown }).exists = exists;
    }
    assert.equal((await call("POST", "/api/friend-requests", alice.clerkId, { receiverId: bob.id })).statusCode, 201);
  });
});
