import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";

type User = { id: number; clerkId: string };

describe("matchmaking: who is paired", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const sockets: TestSocket[] = [];
  const search = async (user: User) => {
    const socket = await connect(baseUrl, "/matchmaking?time=60&increment=0", user.clerkId);
    sockets.push(socket);
    await socket.next("searching");
    return socket;
  };
  const queued = async () =>
    (await app.pg.query<{ userId: number }>(`SELECT "userId" FROM matchmaking ORDER BY id`)).rows.map((r) => r.userId);
  /** Makes a player's search look `seconds` old, which is what widens their rating window */
  const waited = (user: User, seconds: number) =>
    app.pg.query(`UPDATE matchmaking SET "createdAt" = now() - make_interval(secs => $2) WHERE "userId" = $1`, [
      user.id,
      seconds,
    ]);

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await Promise.all(sockets.splice(0).map((s) => s.close()));
    await resetDb(app);
  });

  test("a player who has waited long doesn't take one who has just started and is far from them", async () => {
    const strong = await createUser(app, "strong", 2000);
    const fresh = await createUser(app, "fresh", 1500);
    const ss = await search(strong);
    // 45 seconds: a window of 500 points, which reaches 1500
    await waited(strong, 45);
    const sf = await search(fresh);
    await app.matchmaking.sweep();
    await ss.none("match_found");
    await sf.none("match_found", 50);
    assert.deepEqual(await queued(), [strong.id, fresh.id]);

    // Once the other has waited as long, each is within the other's window
    await waited(fresh, 45);
    await app.matchmaking.sweep();
    await Promise.all([ss.next("match_found"), sf.next("match_found")]);
    assert.deepEqual(await queued(), []);
  });

  test("players within each other's first window are paired at once", async () => {
    const a = await createUser(app, "alice", 1500);
    const b = await createUser(app, "bobby", 1549);
    const sa = await search(a);
    const sb = await search(b);
    await Promise.all([sa.next("match_found"), sb.next("match_found")]);
  });

  test("a search goes on past a row of opponents who are gone", async () => {
    const b = await createUser(app, "bobby");
    const sb = await search(b);
    // Searches left behind by an instance that crashed, all older than
    // Bobby's: more of them than one look at the queue takes in
    for (let n = 0; n < 7; n++) {
      const ghost = await createUser(app, `ghost${n}`);
      await app.pg.query(
        `INSERT INTO matchmaking ("userId", rating, time, increment, "createdAt")
         VALUES ($1, 1200, 60, 0, now() - make_interval(secs => $2))`,
        [ghost.id, 30 - n]
      );
    }
    const a = await createUser(app, "alice");
    const sa = await search(a);
    await Promise.all([sa.next("match_found"), sb.next("match_found")]);
    assert.deepEqual(await queued(), []);
  });

  test("a search goes on past opponents another pairing is holding", async () => {
    // Five connected searches, older than everyone else's, each being
    // paired by someone else right now (their rows are locked)
    const busy: number[] = [];
    for (let n = 0; n < 5; n++) {
      const other = await createUser(app, `busy${n}`);
      busy.push(other.id);
      await app.pg.query(
        `INSERT INTO matchmaking ("userId", rating, time, increment, "createdAt")
         VALUES ($1, 1200, 60, 0, now() - make_interval(secs => $2))`,
        [other.id, 30 - n]
      );
    }
    const isPresent = app.hub.isPresent;
    app.hub.isPresent = async (topic, userId) => busy.includes(userId) || isPresent.call(app.hub, topic, userId);
    const holder = await app.pg.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM matchmaking WHERE "userId" = ANY($1) FOR UPDATE`, [busy]);

      const b = await createUser(app, "bobby");
      const sb = await search(b);
      const a = await createUser(app, "alice");
      const sa = await search(a);
      await Promise.all([sa.next("match_found"), sb.next("match_found")]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      app.hub.isPresent = isPresent;
    }
    assert.deepEqual(await queued(), busy);
  });

  test("whether an opponent is still connected is looked up with no transaction open", async () => {
    const b = await createUser(app, "bobby");
    const sb = await search(b);
    const a = await createUser(app, "alice");

    const isPresent = app.hub.isPresent;
    const openTransactions: number[] = [];
    app.hub.isPresent = async (...args) => {
      const { rows } = await app.pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND state LIKE 'idle in transaction%'`
      );
      openTransactions.push(rows[0]!.n);
      return isPresent.apply(app.hub, args);
    };
    try {
      const sa = await search(a);
      await Promise.all([sa.next("match_found"), sb.next("match_found")]);
    } finally {
      app.hub.isPresent = isPresent;
    }
    assert.ok(openTransactions.length > 0);
    assert.deepEqual(new Set(openTransactions), new Set([0]));
  });
});
