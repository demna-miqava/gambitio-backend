import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createJobs } from "../src/jobs.js";

/** Lets passes that already started finish (setImmediate isn't mocked) */
const flush = () => new Promise((resolve) => setImmediate(resolve));
const MINUTE = 60_000;

/** Just what createJobs touches: the startup work can be held open, the two slow passes are counted. */
function fakeApp() {
  const calls = { series: 0, chat: 0 };
  const state = { attachedCount: 0 };
  const errors: string[] = [];
  const startup: Record<"deadlines" | "leftovers" | "timedMatches" | "tournaments", () => Promise<void>> = {
    deadlines: async () => {},
    leftovers: async () => {},
    timedMatches: async () => {},
    tournaments: async () => {},
  };
  const app = {
    log: { error: (_: object, message: string) => void errors.push(message) },
    pg: { query: async () => ({ rows: [], rowCount: 0 }) },
    liveGames: {
      needsClockSweep: false,
      liveDeadlinesPending: false,
      armLiveDeadlines: async () => {},
      startDeadlineTimers: () => startup.deadlines(),
      resolveDeadline: async () => {},
      forgetEndedGames: async () => {},
      noteAbsentPlayers: async () => {},
      stop: () => {},
    },
    hub: {
      othersAlive: false,
      get attachedCount() {
        return state.attachedCount;
      },
      presenceCount: () => 0,
    },
    matchmaking: { sweep: async () => {}, removeLeftovers: () => startup.leftovers() },
    challenges: { expireStale: async () => {} },
    series: {
      expireStale: async () => void calls.series++,
      loadTimedMatches: () => startup.timedMatches(),
      needsTimedSweep: false,
      sweepTimedMatches: async () => {},
      stop: () => {},
    },
    gameChat: { sweep: async () => void calls.chat++ },
    puzzleDuels: { startTimers: () => {}, stop: () => {}, needsSweep: false, sweep: async () => {} },
    tournaments: { loadOpen: () => startup.tournaments(), needsTick: false, tick: async () => {} },
  };
  return { app: app as unknown as FastifyInstance, calls, state, startup, errors };
}

test("stop waits for the work started at startup", async () => {
  for (const job of ["deadlines", "leftovers", "timedMatches", "tournaments"] as const) {
    const { app, startup } = fakeApp();
    let finish!: () => void;
    startup[job] = () => new Promise<void>((resolve) => (finish = resolve));
    const jobs = createJobs(app);
    jobs.start();
    let stopped = false;
    const stopping = jobs.stop().then(() => (stopped = true));
    await flush();
    assert.equal(stopped, false, `${job} is still running`);
    finish();
    await stopping;
    assert.equal(stopped, true);
  }
});

test("startup work that fails is logged, and holds up neither the start nor the stop", async () => {
  const { app, startup, errors } = fakeApp();
  startup.deadlines = async () => {
    throw new Error("database asleep");
  };
  startup.tournaments = async () => {
    throw new Error("database asleep");
  };
  const jobs = createJobs(app);
  jobs.start();
  await jobs.stop();
  assert.deepEqual(errors, ["Arming game deadline timers failed", "Reading the open tournaments failed"]);
});

test("the series and chat sweeps run soon after the start, then at their own pace", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const { app, calls, state } = fakeApp();
  const jobs = createJobs(app);
  jobs.start();
  try {
    state.attachedCount = 1;
    // A process that lives 14 minutes (the container sleeps after 15 idle ones) has run both
    t.mock.timers.tick(MINUTE);
    await flush();
    assert.deepEqual(calls, { series: 1, chat: 1 }, "within a minute of the start");
    t.mock.timers.tick(13 * MINUTE);
    await flush();
    assert.deepEqual(calls, { series: 1, chat: 1 }, "and not again before they are due");

    // A process that stays up: every half hour, every hour
    for (let minute = 14; minute < 61; minute++) {
      t.mock.timers.tick(MINUTE);
      await flush();
    }
    assert.deepEqual(calls, { series: 3, chat: 2 }, "61 minutes in");
  } finally {
    await jobs.stop();
    mock.timers.reset();
  }
});

test("a sweep that came due with nobody connected runs once somebody is, not a period later", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const { app, calls, state } = fakeApp();
  const jobs = createJobs(app);
  jobs.start();
  try {
    // Nobody connected: the database is left alone
    for (let minute = 0; minute < 45; minute++) {
      t.mock.timers.tick(MINUTE);
      await flush();
    }
    assert.deepEqual(calls, { series: 0, chat: 0 });
    state.attachedCount = 1;
    t.mock.timers.tick(MINUTE);
    await flush();
    assert.deepEqual(calls, { series: 1, chat: 1 });
  } finally {
    await jobs.stop();
    mock.timers.reset();
  }
});
