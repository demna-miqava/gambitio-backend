import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { AppError } from "../src/errors/AppError.js";

const skip = !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set";

type User = { id: number; clerkId: string };

describe("study rooms: blocks, membership and what a socket may do", { skip }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let alice: User;
  let bob: User;
  let carol: User;
  const sockets: TestSocket[] = [];

  const open = async (path: string, who: User) => {
    const socket = await connect(baseUrl, path, who.clerkId);
    sockets.push(socket);
    return socket;
  };
  const request = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, who: User, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${who.clerkId}` }, ...(payload && { payload }) });
  const befriend = (a: User, b: User) =>
    app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [a.id, b.id]);
  const newRoom = async (owner: User, name = "Review") =>
    (await request("POST", "/api/study", owner, { name, moves: ["e4", "e5"] })).json().room.id as number;
  const invite = (roomId: number, by: User, who: User) =>
    request("POST", `/api/study/${roomId}/members`, by, { userId: who.id });
  const memberIds = async (roomId: number) =>
    (
      await app.pg.query<{ userId: number }>(
        `SELECT "userId" FROM study_room_members WHERE "roomId" = $1 ORDER BY "userId"`,
        [roomId]
      )
    ).rows.map((r) => r.userId);
  const version = async (roomId: number) =>
    (await app.pg.query<{ version: number }>(`SELECT version FROM study_rooms WHERE id = $1`, [roomId])).rows[0]!
      .version;
  const closed = (socket: TestSocket) =>
    new Promise<number>((resolve) => {
      if (socket.ws.readyState === WebSocket.CLOSED) return resolve(-1);
      socket.ws.once("close", (code) => resolve(code));
    });
  const codeOf = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error) => (error instanceof AppError ? error.code : String(error))
    );

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    alice = await createUser(app, "alice");
    bob = await createUser(app, "bobby");
    carol = await createUser(app, "carol");
  });

  test("blocking someone takes them out of the blocker's own rooms and closes their sockets there", async () => {
    await befriend(alice, bob);
    await befriend(carol, bob);
    await befriend(carol, alice);
    const mine = await newRoom(alice);
    const carols = await newRoom(carol, "Carol's");
    assert.equal((await invite(mine, alice, bob)).statusCode, 201);
    assert.equal((await invite(carols, carol, bob)).statusCode, 201);
    assert.equal((await invite(carols, carol, alice)).statusCode, 201);

    const sa = await open(`/study/${mine}`, alice);
    const sb = await open(`/study/${mine}`, bob);
    await sa.next("study_state");
    await sb.next("study_state");
    const bobClosed = closed(sb);

    assert.equal((await request("PUT", `/api/blocks/${bob.id}`, alice)).statusCode, 204);

    assert.deepEqual(await memberIds(mine), [alice.id]);
    // As when the owner removes someone: nothing says "blocked"
    await sb.next("removed");
    assert.equal(await bobClosed, 4003);
    const members = await sa.next("members", (m) => m.members.length === 1);
    assert.deepEqual(members.members.map((m: { id: number }) => m.id), [alice.id]);
    assert.equal((await request("GET", `/api/study/${mine}`, bob)).statusCode, 404);
    // A room someone else owns keeps both
    assert.deepEqual(await memberIds(carols), [alice.id, bob.id, carol.id].sort((a, b) => a - b));
  });

  test("nobody can invite a player into a room whose owner they have a block with", async () => {
    await befriend(carol, bob);
    await befriend(carol, alice);
    const room = await newRoom(alice);
    assert.equal((await invite(room, alice, carol)).statusCode, 201);
    await app.pg.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [alice.id, bob.id]);

    // Carol is Bob's friend and a member, but the room is Alice's
    const refused = await invite(room, carol, bob);
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().code, "INVITE_NOT_ALLOWED");
    assert.deepEqual(await memberIds(room), [alice.id, carol.id].sort((a, b) => a - b));

    // The other way round too: Bob blocked the owner
    await app.pg.query(`DELETE FROM user_blocks`);
    await app.pg.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [bob.id, alice.id]);
    assert.equal((await invite(room, carol, bob)).json().code, "INVITE_NOT_ALLOWED");

    // And a block between inviter and invitee reads as not being friends
    await app.pg.query(`DELETE FROM user_blocks`);
    await app.pg.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [bob.id, carol.id]);
    assert.equal((await invite(room, carol, bob)).json().code, "NOT_FRIENDS");

    await app.pg.query(`DELETE FROM user_blocks`);
    assert.equal((await invite(room, carol, bob)).statusCode, 201);
  });

  test("an invite racing a block by the owner waits for it and is refused", async () => {
    await befriend(carol, bob);
    await befriend(carol, alice);
    const room = await newRoom(alice);
    assert.equal((await invite(room, alice, carol)).statusCode, 201);

    // The block as ModerationService.block takes it: both players' rows, then the block row
    const tx = await app.pg.connect();
    let outcome: string | null | undefined;
    try {
      await tx.query("BEGIN");
      await tx.query(`SELECT 1 FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`, [
        [alice.id, bob.id],
      ]);
      await tx.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [alice.id, bob.id]);
      const inviting = codeOf(app.study.invite(room, { id: carol.id, username: "carol" }, bob.id)).then(
        (code) => (outcome = code)
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(outcome, undefined, "the invite waits for the block");
      await tx.query("COMMIT");
      await inviting;
    } finally {
      await tx.query("ROLLBACK").catch(() => {});
      tx.release();
    }
    assert.equal(outcome, "INVITE_NOT_ALLOWED");
    assert.deepEqual(await memberIds(room), [alice.id, carol.id].sort((a, b) => a - b));
  });

  test("someone outside the room learns nothing about the invitee from an invite", async () => {
    const room = await newRoom(alice);
    // Bob isn't in the room: the same answer for an account that exists, one that doesn't and a deleted one
    const deleted = await createUser(app, "gone");
    await app.pg.query(`UPDATE users SET "clerkId" = NULL WHERE id = $1`, [deleted.id]);
    for (const userId of [carol.id, 999_999, deleted.id]) {
      const res = await request("POST", `/api/study/${room}/members`, bob, { userId });
      assert.equal(res.statusCode, 404, res.body);
      assert.equal(res.json().code, "STUDY_NOT_FOUND");
    }
    // A member still hears that a missing account can't be invited
    const res = await request("POST", `/api/study/${room}/members`, alice, { userId: 999_999 });
    assert.equal(res.json().code, "NOT_FRIENDS");
  });

  test("comments are cleaned like chat before they are stored and sent on", async () => {
    await befriend(alice, bob);
    const room = await newRoom(alice);
    await invite(room, alice, bob);
    const sa = await open(`/study/${room}`, alice);
    const sb = await open(`/study/${room}`, bob);
    await sa.next("study_state");
    await sb.next("study_state");

    // A right-to-left override, a NUL, an escape sequence and a zero-width space
    sb.send({ type: "comment", nodeId: "root", text: "  good‮ move\u0000 \u001B[31mred​\nnext line  " });
    const seen = await sa.next("node");
    assert.equal(seen.node.comment, "good move [31mred\nnext line");
    const { rows } = await app.pg.query<{ comment: string }>(
      `SELECT state->'nodes'->'root'->>'comment' AS comment FROM study_rooms WHERE id = $1`,
      [room]
    );
    assert.equal(rows[0]!.comment, "good move [31mred\nnext line");
    assert.equal(sb.messages.filter((m) => m.type === "error").length, 0);
  });

  test("NUL bytes are refused at the door instead of failing in Postgres", async () => {
    const created = await request("POST", "/api/study", alice, { name: "Bad\u0000name" });
    assert.equal(created.statusCode, 400, created.body);
    const room = await newRoom(alice);
    const renamed = await request("PATCH", `/api/study/${room}`, alice, { name: "Bad\u0000name" });
    assert.equal(renamed.statusCode, 400, renamed.body);

    const sa = await open(`/study/${room}`, alice);
    await sa.next("study_state");
    for (const message of [
      { type: "goto", nodeId: "n1\u0000" },
      { type: "move", nodeId: "\u0000", uci: "g1f3" },
      { type: "delete", nodeId: "x\u0000y" },
    ]) {
      sa.send(message);
      const error = await sa.next("error");
      assert.equal(error.data.code, "INVALID_MESSAGE", JSON.stringify(error));
    }
    // Real ids still work
    sa.send({ type: "goto", nodeId: "n1" });
    assert.equal((await sa.next("cursor")).cursor, "n1");
  });

  test("a socket that isn't a member's gets nothing done, however fast it sends", async (t) => {
    const room = await newRoom(alice);
    const before = await version(room);
    const apply = app.study.apply.bind(app.study);
    let applied = 0;
    app.study.apply = (...args) => {
      applied += 1;
      return apply(...args);
    };
    t.after(() => {
      app.study.apply = apply;
    });
    const ws = new WebSocket(`ws://${baseUrl}/api/ws/study/${room}`, ["gambitio", `auth.${bob.clerkId}`]);
    const messages: { type: string; data?: { code?: string } }[] = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    const done = new Promise<void>((resolve) => ws.once("close", () => resolve()));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    // Sent the moment the socket opens, before the membership check answers
    for (let i = 0; i < 20; i++) ws.send(JSON.stringify({ type: "comment", nodeId: "root", text: `spam ${i}` }));
    await done;
    await new Promise((resolve) => setTimeout(resolve, 200));

    // One refusal for the room, none for the messages: they were never read
    assert.deepEqual(
      messages.map((m) => m.data?.code),
      ["STUDY_NOT_FOUND"]
    );
    assert.equal(await version(room), before);
    assert.equal(applied, 0);
  });

  test("a non-member's change doesn't wait for (or take) the room's row lock", async () => {
    const room = await newRoom(alice);
    const tx = await app.pg.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(`SELECT 1 FROM study_rooms WHERE id = $1 FOR UPDATE`, [room]);
      const refused = codeOf(app.study.apply(room, bob.id, { type: "comment", nodeId: "root", text: "hello" }));
      const outcome = await Promise.race([
        refused,
        new Promise<string>((resolve) => setTimeout(() => resolve("waited for the lock"), 1_000)),
      ]);
      assert.equal(outcome, "STUDY_NOT_FOUND");
    } finally {
      await tx.query("ROLLBACK").catch(() => {});
      tx.release();
    }
    // A member's change still goes through once the lock is free
    assert.equal(await codeOf(app.study.apply(room, alice.id, { type: "comment", nodeId: "root", text: "hello" })), null);
  });

  test("replaying the move the room is already on changes nothing", async () => {
    const room = await newRoom(alice);
    const sa = await open(`/study/${room}`, alice);
    await sa.next("study_state");

    await app.study.apply(room, alice.id, { type: "move", nodeId: "root", uci: "e2e4" });
    assert.equal((await sa.next("cursor")).cursor, "n1");
    const after = await version(room);

    await app.study.apply(room, alice.id, { type: "move", nodeId: "root", uci: "e2e4" });
    assert.equal(await version(room), after);
    await sa.none("cursor");
  });
});
