import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";

const skip = !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set";

describe("the Origin of a WebSocket handshake", { skip }, () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let clerkId: string;

  /** "open", or the HTTP status the handshake was refused with */
  const handshake = (origin?: string) =>
    new Promise<"open" | number>((resolve, reject) => {
      const ws = new WebSocket(`ws://${baseUrl}/api/ws/notifications`, ["gambitio", `auth.${clerkId}`], {
        ...(origin !== undefined && { origin }),
      });
      ws.once("open", () => {
        ws.close();
        resolve("open");
      });
      ws.once("unexpected-response", (_request, response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      ws.once("error", reject);
    });

  before(async () => {
    ({ app, baseUrl } = await startTestApp());
    await resetDb(app);
    ({ clerkId } = await createUser(app, "alice"));
  });
  after(async () => {
    await app.close();
  });

  test("the site's own pages and clients that send none are let in; another site's page is not", async () => {
    // FRONTEND_URL of the test app
    assert.equal(await handshake("http://localhost:5173"), "open");
    // Not a browser (the tests' own sockets, scripts): no Origin at all
    assert.equal(await handshake(), "open");
    assert.equal(await handshake("https://evil.example"), 403);
    assert.equal(await handshake("null"), 403);
  });
});
