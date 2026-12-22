import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createUser, integrationEnabled, resetDb, startTestApp } from "./helpers.js";
import { SettingsRepository } from "../src/repositories/settingsRepository.js";

describe("settings updates", { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" }, () => {
  let app: FastifyInstance;
  let user: { id: number; clerkId: string };

  before(async () => {
    ({ app } = await startTestApp());
  });
  after(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(app);
    user = await createUser(app, "setter");
  });

  test("a field left undefined is left as it is, not written as NULL", async () => {
    const settings = new SettingsRepository(app);
    const before = await settings.createDefaultSettings(user.id);
    const saved = await settings.updateSettings(user.id, { soundsEnabled: false, premovesEnabled: undefined });
    assert.deepEqual(saved, { ...before, soundsEnabled: false });
    // Nothing but undefined fields: the settings as they are
    assert.equal((await settings.updateSettings(user.id, { colorPalette: undefined })).soundsEnabled, false);
  });

  test("only the settings' own columns can be named", async () => {
    const settings = new SettingsRepository(app);
    const saved = await settings.updateSettings(user.id, {
      focusModeEnabled: true,
      userId: 999,
      'soundsEnabled" = false, "colorPalette': "ink",
    } as never);
    assert.equal(saved.userId, user.id);
    assert.equal(saved.focusModeEnabled, true);
    assert.equal(saved.soundsEnabled, true);
    const { rows } = await app.pg.query(`SELECT "userId" FROM user_settings`);
    assert.deepEqual(rows, [{ userId: user.id }]);
  });

  test("the route still updates what it is sent and refuses unknown fields", async () => {
    const patch = (payload: object) =>
      app.inject({ method: "PATCH", url: "/api/settings", headers: { authorization: `Bearer ${user.clerkId}` }, payload });
    const ok = await patch({ gameChatAllowedFrom: "nobody", colorPalette: "ink", bestMoveArrowEnabled: false });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json().data.gameChatAllowedFrom, "nobody");
    assert.equal(ok.json().data.colorPalette, "ink");
    assert.equal(ok.json().data.bestMoveArrowEnabled, false);
    assert.equal((await patch({ userId: 5 })).statusCode, 400);
  });
});
