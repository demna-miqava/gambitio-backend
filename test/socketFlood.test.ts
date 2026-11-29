import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import {
  keepAuthenticated,
  onValidatedMessage,
  RAW_FLOOD_CLOSE_CODE,
  RAW_VIOLATIONS_TO_CLOSE,
} from "../src/realtime/socket.js";
import { gameClientMessageSchema, studyClientMessageSchema } from "../src/schemas/wsSchemas.js";

/** As much of a ws socket as the limiters use */
class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closedWith: number | undefined;
  send(payload: string) {
    this.sent.push(payload);
  }
  close(code?: number) {
    if (this.readyState !== 1) return;
    this.closedWith = code;
    this.readyState = 3;
    this.emit("close");
  }
}

const log = { error() {}, warn() {} } as unknown as FastifyBaseLogger;

/** A signed-in socket whose handler counts what reached it */
function open(clerkId: string, schema: z.ZodType = studyClientMessageSchema, verifyToken = async () => clerkId) {
  const socket = new FakeSocket();
  const ws = socket as unknown as WebSocket;
  let verified = 0;
  keepAuthenticated(ws, {
    clerkId,
    verifyToken: async () => {
      verified += 1;
      return verifyToken();
    },
    log,
  });
  let handled = 0;
  onValidatedMessage(ws, schema, log, async () => void (handled += 1));
  const emit = (text: string) => socket.emit("message", Buffer.from(text));
  return {
    socket,
    emit,
    send: (message: object) => emit(JSON.stringify(message)),
    handled: () => handled,
    verified: () => verified,
    refused: () => socket.sent.filter((m) => m.includes("RATE_LIMITED")).length,
    invalid: () => socket.sent.filter((m) => m.includes("INVALID_MESSAGE")).length,
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("a flood of frames on one socket", () => {
  test("is dropped unparsed past the raw allowance, then the socket is closed", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_flood");
    // 16 kB each, not JSON: every one that is read costs a parse and an answer
    const frame = "x".repeat(16 * 1024);
    let sentBeforeClose = 0;
    for (let i = 0; i < 5_000 && s.socket.readyState === 1; i++) {
      s.emit(frame);
      sentBeforeClose += 1;
    }
    await flush();
    // 128 kB of allowance: 8 frames were read, the rest dropped without an answer
    assert.equal(s.socket.sent.length, 8);
    assert.equal(s.socket.closedWith, RAW_FLOOD_CLOSE_CODE);
    assert.equal(sentBeforeClose, 8 + RAW_VIOLATIONS_TO_CLOSE);
    // Nothing is read on a socket that is closing
    s.send({ type: "goto", nodeId: "a" });
    assert.equal(s.socket.sent.length, 8);
    assert.equal(s.handled(), 0);
  });

  test("small frames are counted too, and session refreshes are no way round it", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_auth_flood");
    // Past the pause between two verifications (the mocked clock starts at 0)
    t.mock.timers.tick(2_000);
    for (let i = 0; i < 5_000 && s.socket.readyState === 1; i++) s.send({ type: "auth", token: "t" });
    await flush();
    assert.equal(s.socket.closedWith, RAW_FLOOD_CLOSE_CODE);
    assert.equal(s.verified(), 1, "one verification, as before");

    const g = open("clerk_small_flood");
    for (let i = 0; i < 5_000 && g.socket.readyState === 1; i++) g.send({ type: "goto", nodeId: "a" });
    await flush();
    assert.equal(g.socket.closedWith, RAW_FLOOD_CLOSE_CODE);
    // 200 frames were read: 20 within the socket's limit, the others answered
    // RATE_LIMITED. The 20 were still waiting when the socket closed
    assert.equal(g.refused(), 180);
    assert.equal(g.handled(), 0);
  });

  test("a steady stream over the raw rate is dropped but not closed for a few strays", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_steady");
    // 120 a second for a minute: 20 a second over, far from 500 in 10 s
    for (let i = 0; i < 60 * 120; i++) {
      t.mock.timers.tick(1000 / 120);
      s.send({ type: "goto", nodeId: "a" });
    }
    await flush();
    assert.equal(s.socket.closedWith, undefined);
    assert.ok(s.handled() + s.refused() < 60 * 120);
  });
});

describe("the busiest real clients never meet the raw limit", () => {
  test("an arrow key held in a study room, with comments, arrows and a session refresh", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_busy_study");
    const comment = { type: "comment", nodeId: "a", text: "世".repeat(1_000) };
    const shapes = {
      type: "shapes",
      nodeId: "a",
      shapes: Array.from({ length: 40 }, () => ({ orig: "a1", dest: "h8", brush: "green" })),
    };
    let frames = 0;
    // Two minutes of key repeat at 60 a second (twice the usual fastest)
    for (let tick = 0; tick < 120 * 60; tick++) {
      t.mock.timers.tick(1000 / 60);
      s.send({ type: "goto", nodeId: "a" });
      frames += 1;
      // Every second: a full comment and a full board of arrows as well
      if (tick % 60 === 0) {
        s.send(comment);
        s.send(shapes);
        frames += 2;
      }
      // And a session token as long as the server accepts
      if (tick % 600 === 0) s.send({ type: "auth", token: "t".repeat(8_000) });
    }
    await flush();
    assert.equal(s.socket.closedWith, undefined);
    // Every frame was read: handled, or refused with an answer the client acts on
    assert.equal(s.handled() + s.refused(), frames);
    assert.equal(s.invalid(), 0);
  });

  test("bullet with premoves, chat and the clock hint on a game socket", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_busy_game", gameClientMessageSchema);
    let frames = 0;
    // Ten messages a second for a minute, a 500 character chat line each second
    for (let tick = 0; tick < 600; tick++) {
      t.mock.timers.tick(100);
      s.send({ type: "move", move: { from: "e2", to: "e4" }, thinkMs: 100, ply: tick });
      frames += 1;
      if (tick % 10 === 0) {
        s.send({ type: "chat", text: "世".repeat(500) });
        s.send({ type: "timeout" });
        frames += 2;
      }
    }
    await flush();
    assert.equal(s.socket.closedWith, undefined);
    assert.equal(s.handled() + s.refused(), frames);
  });

  test("everything queued while offline sent at once on reconnecting", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const s = open("clerk_reconnect_flush");
    for (let i = 0; i < 600; i++) s.send({ type: "goto", nodeId: "a" });
    await flush();
    assert.equal(s.socket.closedWith, undefined, "one burst isn't a flood");
    // And the socket works again a moment later
    t.mock.timers.tick(3_000);
    const before = s.handled();
    s.send({ type: "goto", nodeId: "a" });
    await flush();
    assert.equal(s.handled(), before + 1);
  });
});

describe("messages waiting when the socket closes", () => {
  const slow = (schema: z.ZodType, clerkId: string) => {
    const socket = new FakeSocket();
    const ws = socket as unknown as WebSocket;
    keepAuthenticated(ws, { clerkId, verifyToken: async () => clerkId, log });
    let started = 0;
    let release: () => void = () => {};
    onValidatedMessage(ws, schema, log, () => {
      started += 1;
      return started === 1 ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
    });
    return {
      socket,
      send: (message: object) => socket.emit("message", Buffer.from(JSON.stringify(message))),
      started: () => started,
      release: () => release(),
    };
  };

  test("are not run for a study socket", async () => {
    const s = slow(studyClientMessageSchema, "clerk_closed_study");
    for (let i = 0; i < 10; i++) s.send({ type: "goto", nodeId: "a" });
    await flush();
    assert.equal(s.started(), 1);
    s.socket.close(4003);
    s.release();
    await flush();
    assert.equal(s.started(), 1);
  });

  test("are still played for a live game: the move arrived before the connection dropped", async () => {
    const s = slow(gameClientMessageSchema, "clerk_closed_game");
    for (let i = 0; i < 3; i++) s.send({ type: "move", move: { from: "e2", to: "e4" } });
    await flush();
    assert.equal(s.started(), 1);
    s.socket.close();
    s.release();
    await flush();
    assert.equal(s.started(), 3);
  });
});
