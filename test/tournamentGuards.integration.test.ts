import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import type { CreateTournamentInput } from "../src/services/tournamentService.js";
import { tournamentRepository } from "../src/repositories/tournamentRepository.js";

type User = { id: number; clerkId: string };

describe("arena tournaments: names, limits and a late start", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let a: User;
  let b: User;
  const sockets: TestSocket[] = [];

  const request = async (user: User, method: "GET" | "POST", path: string, body?: object) => {
    const res = await fetch(`http://${baseUrl}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${user.clerkId}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
  };
  const input = (over: Partial<CreateTournamentInput> = {}): CreateTournamentInput => ({
    name: "Friday Blitz",
    time: 180,
    increment: 0,
    minutes: 30,
    startsAt: new Date(),
    rated: true,
    maxPlayers: 100,
    ...over,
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
    a = await createUser(app, "anna");
    b = await createUser(app, "boris");
  });

  test("a name nobody can see is refused, however long", async () => {
    const startsAt = new Date(Date.now() + 600_000).toISOString();
    for (const name of ["‍‍‍‍", "️️️", " ‌ ‍ ️ "]) {
      const refused = await request(a, "POST", "/tournaments", { name, time: 180, minutes: 30, startsAt });
      assert.deepEqual([refused.status, refused.body.code], [400, "INVALID_TOURNAMENT_NAME"], JSON.stringify(name));
    }
    assert.equal((await app.pg.query(`SELECT 1 FROM tournaments`)).rows.length, 0);
    // An emoji made with a joiner is a name like any other
    const fine = await request(a, "POST", "/tournaments", { name: "Club \u{1F468}‍\u{1F469}", time: 180, minutes: 30, startsAt });
    assert.equal(fine.status, 201);
  });

  test("the day's count is taken with no transaction open", async () => {
    const multi = app.redis.multi;
    const openTransactions: number[] = [];
    (app.redis as any).multi = (...args: unknown[]) => {
      const chain = (multi as any).apply(app.redis, args);
      const exec = chain.exec.bind(chain);
      chain.exec = async (...execArgs: unknown[]) => {
        const { rows } = await app.pg.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND state LIKE 'idle in transaction%'`
        );
        openTransactions.push(rows[0]!.n);
        return exec(...execArgs);
      };
      return chain;
    };
    try {
      await app.tournaments.create(a.id, input({ startsAt: new Date(Date.now() + 600_000) }));
    } finally {
      (app.redis as any).multi = multi;
    }
    assert.ok(openTransactions.length > 0);
    assert.deepEqual(new Set(openTransactions), new Set([0]));
    assert.equal(await app.redis.get(`tournaments:created:${a.id}`), "1");
  });

  test("two creates at once count as the one that was created", async () => {
    const results = await Promise.allSettled(
      [0, 1].map(() => app.tournaments.create(a.id, input({ startsAt: new Date(Date.now() + 600_000) })))
    );
    const refused = results.filter((r) => r.status === "rejected");
    assert.equal(refused.length, 1);
    assert.equal(((refused[0] as PromiseRejectedResult).reason as { code?: string }).code, "TOURNAMENT_LIMIT");
    assert.equal(await app.redis.get(`tournaments:created:${a.id}`), "1");
  });

  test("a tournament that starts late still runs its whole length", async () => {
    const startsAt = new Date();
    const { tournament } = await app.tournaments.create(a.id, input({ startsAt, minutes: 30 }));
    // Alone at the start: it waits for a second player
    assert.equal(await app.tournaments.start(tournament.id, new Date(startsAt.getTime() + 1_000)), "scheduled");
    await app.tournaments.join(tournament.id, b.id);
    const late = new Date(startsAt.getTime() + 4 * 60_000);
    assert.equal(await app.tournaments.start(tournament.id, late), "running");

    const row = (await tournamentRepository.find(app.pg, tournament.id))!;
    assert.equal(row.startedAt!.getTime(), late.getTime());
    assert.equal(row.endsAt.getTime(), late.getTime() + 30 * 60_000);
    assert.equal(row.endsAt.getTime() - row.startsAt.getTime(), 30 * 60_000);
    // Still on when the time first given for its end comes
    const firstEnd = new Date(startsAt.getTime() + 30 * 60_000);
    assert.equal(await app.tournaments.finish(tournament.id, firstEnd), false);
    assert.equal(await app.tournaments.finish(tournament.id, new Date(row.endsAt.getTime())), true);
  });

  test("the list can't be paged without end", async () => {
    assert.equal((await request(a, "GET", "/tournaments?status=finished&page=1000&limit=50")).status, 200);
    assert.equal((await request(a, "GET", "/tournaments?status=finished&page=1001&limit=50")).status, 400);
  });

  test("a lobby that can't be read for a moment isn't reported as a tournament that isn't there", async () => {
    const { tournament } = await app.tournaments.create(a.id, input({ startsAt: new Date(Date.now() + 600_000) }));
    const find = tournamentRepository.find;
    tournamentRepository.find = async () => {
      throw new Error("the database is away");
    };
    let socket: TestSocket;
    try {
      socket = await connect(baseUrl, `/tournament/${tournament.id}`, a.clerkId);
      sockets.push(socket);
      const error = await socket.next("error");
      // The app gives up on a tournament that isn't there; this one it tries again
      assert.notEqual(error.data.code, "TOURNAMENT_NOT_FOUND");
      await new Promise<void>((resolve) => {
        if (socket.ws.readyState === socket.ws.CLOSED) return resolve();
        socket.ws.once("close", () => resolve());
      });
    } finally {
      tournamentRepository.find = find;
    }
    // And one that really isn't there is still said to be
    const missing = await connect(baseUrl, "/tournament/999999", a.clerkId);
    sockets.push(missing);
    assert.equal((await missing.next("error")).data.code, "TOURNAMENT_NOT_FOUND");
  });
});
