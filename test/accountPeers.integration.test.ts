import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";

describe("deleting an account tells the people it leaves", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const sockets: TestSocket[] = [];
  let leaver: { id: number; clerkId: string };
  let stayer: { id: number; clerkId: string };

  const open = async (path: string, clerkId: string) => {
    const socket = await connect(baseUrl, path, clerkId);
    sockets.push(socket);
    return socket;
  };
  const request = (method: "GET" | "POST" | "DELETE", url: string, clerkId: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${clerkId}` }, ...(payload && { payload }) });
  const deleteAccount = async (clerkId: string) => {
    assert.equal((await request("DELETE", "/api/users/me", clerkId)).statusCode, 204);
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
    leaver = await createUser(app, "leaver");
    stayer = await createUser(app, "stayer");
    await app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [leaver.id, stayer.id]);
  });

  test("the opponent of an unfinished series is told it ended", async () => {
    const { rows } = await app.pg.query<{ id: number }>(
      `INSERT INTO series ("playerOneId", "playerTwoId", "playerOneStartsWhite", "bestOf", time)
       VALUES ($1, $2, true, 3, 180) RETURNING id`,
      [leaver.id, stayer.id]
    );
    const ns = await open("/notifications", stayer.clerkId);
    await deleteAccount(leaver.clerkId);
    const update = await ns.next("series_updated");
    assert.equal(update.data.series.id, rows[0]!.id);
    assert.equal(update.data.series.status, "finished");
    assert.equal(update.data.series.winnerId, stayer.id);
  });

  test("duel invites to and from the account close on the other side's screen", async () => {
    const third = await createUser(app, "third");
    await app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [leaver.id, third.id]);
    const sent = await app.puzzleDuels.invite(leaver.id, stayer.id);
    const received = await app.puzzleDuels.invite(third.id, leaver.id);
    const ns = await open("/notifications", stayer.clerkId);
    const nt = await open("/notifications", third.clerkId);

    await deleteAccount(leaver.clerkId);
    assert.deepEqual((await ns.next("duel_invite_closed")).data, { inviteId: sent.id, status: "cancelled" });
    assert.deepEqual((await nt.next("duel_invite_closed")).data, { inviteId: received.id, status: "declined" });
    const { rows } = await app.pg.query(`SELECT count(*)::int AS n FROM puzzle_duel_invites WHERE status = 'pending'`);
    assert.equal(rows[0].n, 0);
  });

  test("the members of someone else's study room see them leave", async () => {
    const roomId: number = (await request("POST", "/api/study", stayer.clerkId, { name: "Review", moves: ["e4"] })).json()
      .room.id;
    assert.equal(
      (await request("POST", `/api/study/${roomId}/members`, stayer.clerkId, { userId: leaver.id })).statusCode,
      201
    );
    const room = await open(`/study/${roomId}`, stayer.clerkId);

    await deleteAccount(leaver.clerkId);
    const members = await room.next("members");
    assert.deepEqual(
      members.members.map((m: { id: number }) => m.id),
      [stayer.id]
    );
    const { rows } = await app.pg.query(`SELECT "userId" FROM study_room_members WHERE "roomId" = $1`, [roomId]);
    assert.deepEqual(rows, [{ userId: stayer.id }]);
  });
});
