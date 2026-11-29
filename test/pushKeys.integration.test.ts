import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import type { FastifyInstance } from "fastify";
import webpush from "web-push";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";
import { hasUsableKeys } from "../src/services/pushService.js";

const goodKeys = () => ({ p256dh: createECDH("prime256v1").generateKeys("base64url"), auth: "a".repeat(22) });
// 65 bytes that start like an uncompressed point but aren't on the curve
const offCurve = "B".repeat(87);

describe("push keys", () => {
  test("only keys a message can be encrypted for are usable", () => {
    assert.equal(hasUsableKeys(goodKeys()), true);
    assert.equal(hasUsableKeys({ ...goodKeys(), auth: `${"a".repeat(22)}==` }), true);
    assert.equal(hasUsableKeys({ ...goodKeys(), p256dh: offCurve }), false);
    assert.equal(hasUsableKeys({ ...goodKeys(), p256dh: "B".repeat(80) }), false);
    // 21 characters are 15 bytes
    assert.equal(hasUsableKeys({ ...goodKeys(), auth: "a".repeat(21) }), false);
    // What the check stands in for: web-push refuses the same keys locally
    assert.throws(() => webpush.encrypt(offCurve, "a".repeat(22), "{}", "aes128gcm"));
    assert.doesNotThrow(() => {
      const keys = goodKeys();
      webpush.encrypt(keys.p256dh, keys.auth, "{}", "aes128gcm");
    });
  });
});

describe("push subscriptions with keys", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  const sent: string[] = [];
  /** Endpoints that can't be reached: an error with no answer from the push service */
  const unreachable = new Set<string>();
  const endpointFor = (name: string) => `https://fcm.googleapis.com/fcm/send/${name}`;

  before(async () => {
    ({ app } = await startTestApp({
      // Encrypts like the real sender (which fails on bad keys before any
      // request), without contacting a push service
      pushSender: async (subscription, payload) => {
        webpush.encrypt(subscription.p256dh, subscription.auth, payload, "aes128gcm");
        if (unreachable.has(subscription.endpoint)) throw new Error("Socket timeout");
        sent.push(subscription.endpoint);
      },
    }));
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    sent.length = 0;
    unreachable.clear();
  });

  const subscribe = (clerkId: string, payload: object) =>
    app.inject({
      method: "POST",
      url: "/api/push/subscriptions",
      headers: { authorization: `Bearer ${clerkId}` },
      payload,
    });
  const stored = async () =>
    (await app.pg.query<{ id: number; endpoint: string }>(`SELECT id, endpoint FROM push_subscriptions ORDER BY id`)).rows;

  test("keys nothing can be encrypted for aren't saved", async () => {
    const a = await createUser(app, "alice");
    const bad = await subscribe(a.clerkId, { endpoint: endpointFor("x"), keys: { ...goodKeys(), p256dh: offCurve } });
    assert.equal(bad.statusCode, 400, bad.body);
    assert.equal(bad.json().code, "PUSH_KEYS_INVALID");
    // 16 characters are 12 bytes: too short a secret
    const short = await subscribe(a.clerkId, { endpoint: endpointFor("x"), keys: { ...goodKeys(), auth: "a".repeat(16) } });
    assert.equal(short.statusCode, 400, short.body);
    assert.deepEqual(await stored(), []);
    assert.equal((await subscribe(a.clerkId, { endpoint: endpointFor("x"), keys: goodKeys() })).statusCode, 201);
  });

  test("a subscription saved with unusable keys is dropped at the first notification; an unreachable one is kept", async () => {
    const a = await createUser(app, "alice");
    await app.pg.query(
      `INSERT INTO push_subscriptions ("userId", endpoint, p256dh, auth) VALUES ($1, $2, $3, $4), ($1, $5, $6, $7)`,
      [a.id, endpointFor("broken"), offCurve, "a".repeat(22), endpointFor("short-secret"), goodKeys().p256dh, "a".repeat(16)]
    );
    await subscribe(a.clerkId, { endpoint: endpointFor("laptop"), keys: goodKeys() });
    await subscribe(a.clerkId, { endpoint: endpointFor("phone"), keys: goodKeys() });
    unreachable.add(endpointFor("phone"));

    for (const tag of ["n1", "n2", "n3", "n4"]) {
      await app.push.notify(a.id, { title: "t", body: "b", url: "/home", tag });
    }
    assert.deepEqual((await stored()).map((r) => r.endpoint), [endpointFor("laptop"), endpointFor("phone")]);
    assert.equal(sent.length, 4);
  });

  test("saving a subscription again keeps its id and takes none from the sequence", async () => {
    const a = await createUser(app, "alice");
    const b = await createUser(app, "bobby");
    const first = { endpoint: endpointFor("laptop"), keys: goodKeys() };
    await subscribe(a.clerkId, first);
    const [row] = await stored();
    for (let i = 0; i < 3; i++) assert.equal((await subscribe(a.clerkId, first)).statusCode, 201);
    // Signing in as someone else on the same browser moves the row, as before
    assert.equal((await subscribe(b.clerkId, { ...first, keys: goodKeys() })).statusCode, 201);
    assert.deepEqual(await stored(), [row]);
    const { rows } = await app.pg.query<{ userId: number }>(`SELECT "userId" FROM push_subscriptions`);
    assert.equal(rows[0]!.userId, b.id);

    await subscribe(a.clerkId, { endpoint: endpointFor("phone"), keys: goodKeys() });
    assert.equal((await stored())[1]!.id, row!.id + 1);
  });

  test("a NUL in an endpoint is refused, not sent to the database", async () => {
    const a = await createUser(app, "alice");
    const endpoint = `${endpointFor("x")}\u0000`;
    const saved = await subscribe(a.clerkId, { endpoint, keys: goodKeys() });
    assert.equal(saved.statusCode, 400, saved.body);
    const removed = await app.inject({
      method: "POST",
      url: "/api/push/unsubscribe",
      headers: { authorization: `Bearer ${a.clerkId}` },
      payload: { endpoint },
    });
    assert.equal(removed.statusCode, 400, removed.body);
  });
});
