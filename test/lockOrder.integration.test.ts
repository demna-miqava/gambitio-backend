import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { dequeuePlayers, dropChallengesOf } from "../src/services/gameService.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type User = { id: number; clerkId: string };

/**
 * Queue rows and open challenges are locked several at a time by the paths
 * that start a game or clear them out. Each test here holds the row with the
 * lower id, lets one of those paths run into it, and then takes the row with
 * the higher id: the order a tournament's pairing pass locks queue rows in.
 * A path that took the higher one first deadlocks with that (Postgres ends
 * one of the two with 40P01 after its deadlock_timeout, a second).
 *
 * The rows are inserted higher id first, so reading the table in the order
 * it is stored (what a plain DELETE does) meets them in the opposite order.
 */
describe("lock order on queue rows and challenges", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let a: User;
  let b: User;
  let c: User;
  let d: User;
  const sockets: TestSocket[] = [];
  const open = async (path: string, user: User) => {
    const socket = await connect(baseUrl, path, user.clerkId);
    sockets.push(socket);
    return socket;
  };

  const LOW = 1001;
  const HIGH = 1002;

  /** Backends of this database waiting for a lock right now */
  const lockWaiters = async () =>
    (
      await app.pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`
      )
    ).rows[0]!.n;

  /**
   * Holds the row LOW of `table`, starts `work`, and once it is waiting
   * takes the row HIGH too. Fails if either side is ended by a deadlock (or
   * `work` never ran into the held row).
   */
  const againstIdOrder = async (table: "matchmaking" | "challenges", work: () => Promise<unknown>) => {
    const holder = await app.pg.connect();
    try {
      await holder.query("BEGIN");
      const { rowCount } = await holder.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [LOW]);
      assert.equal(rowCount, 1);
      const done = work();
      // Looked at below; this only keeps a failure from going unhandled meanwhile
      done.catch(() => {});
      for (let tries = 0; (await lockWaiters()) === 0; tries++) {
        assert.ok(tries < 150, "the path under test never waited for the held row");
        await sleep(20);
      }
      await holder.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR UPDATE`, [HIGH]);
      await holder.query("COMMIT");
      await done;
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  };

  const queue = (user: User, id: number, age = "0 seconds") =>
    app.pg.query(
      `INSERT INTO matchmaking (id, "userId", rating, time, increment, "createdAt")
       VALUES ($1, $2, 1200, 60, 0, now() - $3::interval)`,
      [id, user.id, age]
    );
  const challenge = (from: User, to: User, id: number, age = "0 seconds") =>
    app.pg.query(
      `INSERT INTO challenges (id, "challengerId", "challengedId", "challengerUsername", "challengedUsername", time, "createdAt")
       VALUES ($1, $2, $3, 'from', 'to', 60, now() - $4::interval)`,
      [id, from.id, to.id, age]
    );
  const count = async (table: "matchmaking" | "challenges" | "games") =>
    (await app.pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n;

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
    c = await createUser(app, "carol");
    d = await createUser(app, "david");
  });

  test("taking players out of the queue locks their rows in id order", async () => {
    await queue(a, HIGH);
    await queue(b, LOW);
    await againstIdOrder("matchmaking", () => app.pg.transact((tx) => dequeuePlayers(tx, [a.id, b.id])));
    assert.equal(await count("matchmaking"), 0);
  });

  test("accepting a challenge locks the two players' queue rows in id order", async () => {
    await queue(a, HIGH);
    await queue(b, LOW);
    await challenge(a, b, 1);
    await open("/notifications", a);
    await againstIdOrder("matchmaking", () => app.challenges.accept(b.id, a.id));
    assert.deepEqual([await count("matchmaking"), await count("games")], [0, 1]);
  });

  test("dropping the open challenges of players who start a game locks them in id order", async () => {
    await challenge(a, c, HIGH);
    await challenge(d, b, LOW);
    await againstIdOrder("challenges", () => app.pg.transact((tx) => dropChallengesOf(tx, [a.id, b.id])));
    assert.equal(await count("challenges"), 0);
  });

  test("accepting a challenge locks the two players' other challenges in id order", async () => {
    await challenge(a, c, HIGH);
    await challenge(d, b, LOW);
    await challenge(a, b, 1003);
    await open("/notifications", a);
    await againstIdOrder("challenges", () => app.challenges.accept(b.id, a.id));
    assert.deepEqual([await count("challenges"), await count("games")], [0, 1]);
  });

  test("a pairing locks the two players' open challenges in id order", async () => {
    await challenge(a, c, HIGH);
    await challenge(d, b, LOW);
    const sa = await open("/matchmaking?time=60&increment=0", a);
    await sa.next("searching");
    await againstIdOrder("challenges", async () => {
      const sb = await open("/matchmaking?time=60&increment=0", b);
      await Promise.all([sa.next("match_found", undefined, 5_000), sb.next("match_found", undefined, 5_000)]);
    });
    assert.deepEqual([await count("challenges"), await count("games")], [0, 1]);
  });

  test("withdrawing everything a player sent locks the challenges in id order", async () => {
    await challenge(a, c, HIGH);
    await challenge(a, d, LOW);
    await againstIdOrder("challenges", () => app.challenges.withdrawAllFrom(a.id, "offline"));
    assert.equal(await count("challenges"), 0);
  });

  test("expiring old challenges locks them in id order", async () => {
    await challenge(a, c, HIGH, "11 minutes");
    await challenge(d, b, LOW, "11 minutes");
    await challenge(a, b, 1003);
    await againstIdOrder("challenges", () => app.challenges.expireStale());
    assert.equal(await count("challenges"), 1);
  });

  test("the sweep drops searches that waited too long in id order", async () => {
    await queue(a, HIGH, "11 minutes");
    await queue(b, LOW, "11 minutes");
    await againstIdOrder("matchmaking", () => app.matchmaking.sweep());
    assert.equal(await count("matchmaking"), 0);
  });
});
