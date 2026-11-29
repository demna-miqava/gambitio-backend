import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";

type User = { id: number; clerkId: string };

describe("challenges and blocks made at the same moment", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let a: User;
  let b: User;
  const sockets: TestSocket[] = [];
  const notifications = async (user: User) => {
    const socket = await connect(baseUrl, "/notifications", user.clerkId);
    sockets.push(socket);
    return socket;
  };
  const count = async (table: "challenges" | "games" | "series") =>
    (await app.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;
  const code = (action: Promise<unknown>) => action.then(() => "done", (error) => error.code as string);
  /** The block's row alone, as it is for a challenge that got in while the block was being made */
  const blockRow = (blocker: User, blocked: User) =>
    app.pg.query(`INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2)`, [blocker.id, blocked.id]);
  const send = (from: User, name: string, to: User) =>
    app.challenges.send({ id: from.id, username: name, avatarUrl: null }, {
      challengedId: to.id,
      color: "white",
      time: 300,
      increment: 0,
    });

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
    a = await createUser(app, "alice");
    b = await createUser(app, "bobby");
  });

  test("a timed match that doesn't start leaves its sweep off", async () => {
    await notifications(a);
    assert.equal(app.series.needsTimedSweep, false);
    // An opening that has since been dropped: the game is refused after the
    // match's row was written, and all of it is rolled back
    await app.pg.query(
      `INSERT INTO challenges ("challengerId", "challengedId", "challengerUsername", "challengedUsername", time,
         "matchMinutes", "openingId")
       VALUES ($1, $2, 'alice', 'bobby', 180, 15, 'no-such-opening')`,
      [a.id, b.id]
    );
    assert.equal(await code(app.challenges.accept(b.id, a.id)), "UNKNOWN_OPENING");
    assert.deepEqual([await count("series"), await count("games")], [0, 0]);
    assert.equal(app.series.needsTimedSweep, false);
  });

  for (const direction of ["the challenger", "the challenged player"] as const) {
    test(`a challenge is not accepted once ${direction} has blocked the other`, async () => {
      const na = await notifications(a);
      const nb = await notifications(b);
      await send(a, "alice", b);
      await nb.next("challenge_received");
      await (direction === "the challenger" ? blockRow(a, b) : blockRow(b, a));

      assert.equal(await code(app.challenges.accept(b.id, a.id)), "CHALLENGE_NOT_FOUND");
      assert.deepEqual([await count("games"), await count("challenges")], [0, 0]);
      // Both hear what a block tells them: the challenge is gone
      assert.equal((await nb.next("challenge_cancelled")).data.challengerId, a.id);
      assert.equal((await na.next("challenge_declined")).data.challengedId, b.id);
      await na.none("match_created", 100);
    });
  }

  test("a block made while a challenge is being sent leaves no challenge behind", async () => {
    await notifications(a);
    const nb = await notifications(b);
    // Bobby blocks Alice after her challenge got past the first look at the
    // blocks (whether he is online is looked up after it)
    const isPresent = app.hub.isPresent;
    let blocked = false;
    app.hub.isPresent = async (...args) => {
      if (!blocked) {
        blocked = true;
        await blockRow(b, a);
      }
      return isPresent.apply(app.hub, args);
    };
    try {
      assert.equal(await code(send(a, "alice", b)), "CHALLENGES_OFF");
    } finally {
      app.hub.isPresent = isPresent;
    }
    assert.equal(blocked, true);
    assert.equal(await count("challenges"), 0);
    await nb.none("challenge_received", 100);
  });
});
