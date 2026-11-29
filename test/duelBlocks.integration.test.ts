import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { isRatedPool } from "../src/services/puzzleService.js";
import { createGame } from "../src/services/gameService.js";
import { judgeDuelMove } from "../src/game/puzzleDuel.js";

const skip = !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set";

type User = { id: number; clerkId: string };

const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
/** In the unrated half, as duels need (ids end in an odd character code: "a") */
const TEST_PUZZLES = Array.from({ length: 30 }, (_, i) => ({
  id: `zdblk${String(i).padStart(2, "0")}a`,
  fen: START,
  moves: "e2e4 e7e5 g1f3",
  rating: 600 + i * 45,
}));

test("a duel move that isn't UCI is refused, whatever the solution is", () => {
  const fen = "8/P6k/8/8/8/8/8/K7 w - - 0 1";
  for (const sent of ["a7a8x", "a7a8qq", "a7a8Q", "a7a8k", "", "a7", "a7a8n\u0000"]) {
    assert.equal(judgeDuelMove(fen, ["a7a8n"], [], sent), null, JSON.stringify(sent));
  }
  // The documented rule stays: a promotion on the right squares counts as the solution's
  assert.deepEqual(judgeDuelMove(fen, ["a7a8n"], [], "a7a8q"), { kind: "solved", move: "a7a8n" });
  assert.deepEqual(judgeDuelMove(fen, ["a7a8n"], [], "a7a8n"), { kind: "solved", move: "a7a8n" });
});

describe("puzzle duels and reports: blocks, locks and connections", { skip }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const sockets: TestSocket[] = [];
  let alice: User;
  let bob: User;
  let carol: User;

  const request = (method: "GET" | "POST" | "PUT", url: string, who: User, payload?: object) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${who.clerkId}` }, ...(payload && { payload }) });
  const befriend = (a: User, b: User) =>
    app.pg.query(`INSERT INTO friends ("userOneId", "userTwoId") VALUES ($1, $2)`, [a.id, b.id]);
  const notifications = async (who: User) => {
    const socket = await connect(baseUrl, "/notifications", who.clerkId);
    sockets.push(socket);
    return socket;
  };
  const invite = (from: User, to: User) => request("POST", "/api/puzzle-duels/invites", from, { recipientId: to.id });
  const inviteStatus = async (id: number) =>
    (await app.pg.query<{ status: string }>(`SELECT status FROM puzzle_duel_invites WHERE id = $1`, [id])).rows[0]!
      .status;

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
    for (const p of TEST_PUZZLES) {
      assert.equal(isRatedPool(p.id), false);
      await app.pg.query(
        `INSERT INTO puzzles (id, fen, moves, rating, themes) VALUES ($1, $2, $3, $4, '{}') ON CONFLICT (id) DO NOTHING`,
        [p.id, p.fen, p.moves, p.rating]
      );
    }
  });
  after(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    await app.pg.query(`DELETE FROM puzzles WHERE id LIKE 'zdblk%'`);
    await app.close();
  });
  beforeEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    alice = await createUser(app, "alice");
    bob = await createUser(app, "bob");
    carol = await createUser(app, "carol");
    await befriend(alice, bob);
  });

  test("a block closes the duel invites waiting between the two, and both are told", async () => {
    await befriend(alice, carol);
    const sent = (await invite(alice, bob)).json().data.id as number;
    const received = (await invite(bob, alice)).json().data.id as number;
    const other = (await invite(alice, carol)).json().data.id as number;
    const aliceInbox = await notifications(alice);
    const bobInbox = await notifications(bob);

    assert.equal((await request("PUT", `/api/blocks/${bob.id}`, alice)).statusCode, 204);

    // As if Alice had withdrawn hers and declined his
    assert.equal(await inviteStatus(sent), "cancelled");
    assert.equal(await inviteStatus(received), "declined");
    assert.equal(await inviteStatus(other), "pending");
    for (const inbox of [aliceInbox, bobInbox]) {
      const closed = [await inbox.next("duel_invite_closed"), await inbox.next("duel_invite_closed")];
      assert.deepEqual(
        closed.map((m) => `${m.data.inviteId}:${m.data.status}`).sort(),
        [`${sent}:cancelled`, `${received}:declined`].sort()
      );
    }
    const open = (await request("GET", "/api/puzzle-duels/invites", alice)).json().data;
    assert.deepEqual(open.outgoing.map((i: { id: number }) => i.id), [other]);
    assert.equal(open.incoming.length, 0);
    // Neither can be accepted any more
    assert.equal((await request("POST", `/api/puzzle-duels/invites/${sent}/accept`, bob)).statusCode, 404);
  });

  test("an invite racing a block waits for it and is refused", async () => {
    // The block as ModerationService.block takes it: both players' rows, then the block row
    const tx = await app.pg.connect();
    let status: number | undefined;
    let code: string | undefined;
    try {
      await tx.query("BEGIN");
      await tx.query(`SELECT 1 FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`, [
        [alice.id, bob.id],
      ]);
      await tx.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [bob.id, alice.id]);
      const inviting = invite(alice, bob).then((res) => {
        status = res.statusCode;
        code = res.json().code;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(status, undefined, "the invite waits for the block");
      await tx.query("COMMIT");
      await inviting;
    } finally {
      await tx.query("ROLLBACK").catch(() => {});
      tx.release();
    }
    assert.equal(status, 403);
    assert.equal(code, "NOT_FRIENDS");
    const { rows } = await app.pg.query(`SELECT 1 FROM puzzle_duel_invites`);
    assert.equal(rows.length, 0);
  });

  test("accepting while an old duel's clock has run out needs one connection, and announces after it commits", async () => {
    await befriend(bob, carol);
    // Bob and Carol's duel, over on the clock but not ended yet
    const first = (await invite(carol, bob)).json().data.id as number;
    const started = await request("POST", `/api/puzzle-duels/invites/${first}/accept`, bob);
    assert.equal(started.statusCode, 200, started.body);
    const oldDuel = started.json().data.duelId as number;
    await app.pg.query(
      `UPDATE puzzle_duels SET "startsAt" = now() - interval '4 minutes', "endsAt" = now() - interval '1 second'
       WHERE id = $1`,
      [oldDuel]
    );
    const second = (await invite(alice, bob)).json().data.id as number;
    const bobInbox = await notifications(bob);
    const carolInbox = await notifications(carol);

    // Every connection of the pool but one is busy
    const held = await Promise.all(Array.from({ length: app.config.PG_POOL_MAX - 1 }, () => app.pg.connect()));
    let accepted;
    try {
      accepted = await Promise.race([
        request("POST", `/api/puzzle-duels/invites/${second}/accept`, bob),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
      ]);
    } finally {
      for (const client of held) client.release();
    }
    assert.ok(accepted, "the accept waited for a second connection");
    assert.equal(accepted.statusCode, 200, accepted.body);

    const { rows } = await app.pg.query<{ id: number; status: string }>(
      `SELECT id, status FROM puzzle_duels ORDER BY id`
    );
    assert.deepEqual(
      rows.map((r) => r.status),
      ["finished", "active"]
    );
    // Both players of the old duel hear it ended; Bob also that the new one started
    assert.equal((await carolInbox.next("duel_ended")).data.duelId, oldDuel);
    assert.equal((await bobInbox.next("duel_ended")).data.duelId, oldDuel);
    assert.equal((await bobInbox.next("duel_started")).data.duelId, accepted.json().data.duelId);
  });

  test("an accept that fails leaves a late duel as it was, with nothing announced", async () => {
    await befriend(alice, carol);
    // The sender's (Alice's) duel with Carol, over on the clock but not ended yet
    const first = (await invite(carol, alice)).json().data.id as number;
    const oldDuel = (await request("POST", `/api/puzzle-duels/invites/${first}/accept`, alice)).json().data
      .duelId as number;
    await app.pg.query(
      `UPDATE puzzle_duels SET "startsAt" = now() - interval '4 minutes', "endsAt" = now() - interval '1 second'
       WHERE id = $1`,
      [oldDuel]
    );
    await app.pg.query(`UPDATE puzzle_duel_invites SET status = 'expired' WHERE id = $1`, [first]);
    // Alice invites Bob (which ends her old duel); put its clock back, as if
    // it ran out only now, and start a game for Bob so his accept fails
    const second = (await invite(alice, bob)).json().data.id as number;
    await app.pg.query(
      `UPDATE puzzle_duels SET status = 'active', "endedAt" = NULL, "endReason" = NULL, "winnerId" = NULL WHERE id = $1`,
      [oldDuel]
    );
    await app.pg.transact((tx) => createGame(tx, { whiteId: bob.id, blackId: carol.id, time: 300, increment: 0 }));
    const carolInbox = await notifications(carol);

    // The sender's late duel is ended first, then Bob's game refuses the accept
    const refused = await request("POST", `/api/puzzle-duels/invites/${second}/accept`, bob);
    assert.equal(refused.json().code, "IN_GAME", refused.body);
    const { rows } = await app.pg.query<{ status: string }>(`SELECT status FROM puzzle_duels WHERE id = $1`, [oldDuel]);
    assert.equal(rows[0]!.status, "active");
    await carolInbox.none("duel_ended");

    // The usual ways still end it
    await app.puzzleDuels.finishIfOver(oldDuel);
    assert.equal((await carolInbox.next("duel_ended")).data.duelId, oldDuel);
  });

  test("a repeated report doesn't use up the day's reports, and the count is taken outside the transaction", async () => {
    const report = () => request("POST", "/api/reports", alice, { reportedId: bob.id, reason: "other" });
    assert.equal((await report()).statusCode, 201);
    for (let i = 0; i < 3; i++) assert.equal((await report()).json().code, "ALREADY_REPORTED");
    assert.equal(await app.redis.get(`reports:${alice.id}`), "1");

    // With the reporter's row locked (as the insert locks it), a new report
    // still reaches Redis: the count isn't taken under that lock
    const tx = await app.pg.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(`SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, [alice.id]);
      const pending = request("POST", "/api/reports", alice, { reportedId: carol.id, reason: "other" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await app.redis.get(`reports:${alice.id}`), "2");
      await tx.query("COMMIT");
      assert.equal((await pending).statusCode, 201);
    } finally {
      await tx.query("ROLLBACK").catch(() => {});
      tx.release();
    }
  });
});
