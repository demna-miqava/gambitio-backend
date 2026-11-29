import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { createJobs } from "../src/jobs.js";
import { CHALLENGE_TTL_MS } from "../src/services/challengeService.js";
import { TOURNAMENT_TICK_MS } from "../src/services/tournamentService.js";

/** Lets passes that already started finish (setImmediate isn't mocked) */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Just what createJobs touches, with a counter for every database pass. */
function fakeApp() {
  const calls = { clockSweep: 0, challenges: 0, series: 0, chat: 0, matchmaking: 0, tournaments: 0, timed: 0, duels: 0 };
  const state = {
    needsClockSweep: false,
    liveDeadlinesPending: false,
    othersAlive: false,
    attachedCount: 0,
    searching: 0,
    tournamentDue: false,
    timedMatchOn: false,
    duelsOn: false,
  };
  const app = {
    log: { error: () => {} },
    pg: {
      query: async () => {
        calls.clockSweep++;
        return { rows: [], rowCount: 0 };
      },
    },
    liveGames: {
      get needsClockSweep() {
        return state.needsClockSweep;
      },
      get liveDeadlinesPending() {
        return state.liveDeadlinesPending;
      },
      armLiveDeadlines: async () => {
        state.liveDeadlinesPending = false;
      },
      startDeadlineTimers: async () => {},
      resolveDeadline: async (_id: number) => {},
      forgetEndedGames: async () => {},
      noteAbsentPlayers: async () => {},
      stop: () => {},
    },
    hub: {
      get othersAlive() {
        return state.othersAlive;
      },
      get attachedCount() {
        return state.attachedCount;
      },
      presenceCount: () => state.searching,
    },
    matchmaking: { sweep: async () => void calls.matchmaking++, removeLeftovers: async () => {} },
    challenges: { expireStale: async () => void calls.challenges++ },
    series: {
      expireStale: async () => void calls.series++,
      loadTimedMatches: async () => {},
      get needsTimedSweep() {
        return state.timedMatchOn;
      },
      sweepTimedMatches: async () => void calls.timed++,
      stop: () => {},
    },
    gameChat: { sweep: async () => void calls.chat++ },
    puzzleDuels: {
      startTimers: () => {},
      stop: () => {},
      get needsSweep() {
        return state.duelsOn;
      },
      sweep: async () => void calls.duels++,
    },
    tournaments: {
      loadOpen: async () => {},
      get needsTick() {
        return state.tournamentDue;
      },
      tick: async () => void calls.tournaments++,
    },
  };
  return { app: app as unknown as FastifyInstance, calls, state };
}

test("one idle tab doesn't make the sweeps query the database", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 0 });
  const { app, calls, state } = fakeApp();
  const jobs = createJobs(app);
  jobs.start();
  try {
    // Someone has the site open; no games, no other instance, no challenges
    state.attachedCount = 1;
    // Past the window left open at startup for a previous process's challenges
    t.mock.timers.tick(CHALLENGE_TTL_MS + 2 * 60_000);
    const settled = { ...calls };
    t.mock.timers.tick(25 * 60_000);
    await flush();
    assert.equal(calls.clockSweep, settled.clockSweep, "no clock sweep");
    assert.equal(calls.challenges, settled.challenges, "no challenge sweep");
    assert.equal(calls.matchmaking, 0);
    assert.equal(calls.tournaments, 0, "no tournament tick");
    assert.equal(calls.timed, 0, "no timed match sweep");
    assert.equal(calls.duels, 0, "no puzzle duel sweep");
    // 37 minutes in: once, soon after the start (its pace is in jobsStartup.test.ts)
    assert.equal(calls.series, 1, "the series sweep runs only every half hour");

    // A live game, or another instance: the clock sweep runs
    state.needsClockSweep = true;
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(calls.clockSweep, settled.clockSweep + 1);
    state.needsClockSweep = false;
    state.othersAlive = true;
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(calls.clockSweep, settled.clockSweep + 2);

    // A puzzle duel or invite on this instance: its sweep runs, and stops
    // with it (with another instance alive it runs too, as above: that
    // instance's duels need ending if it goes away)
    state.othersAlive = false;
    const duelsBefore = calls.duels;
    state.duelsOn = true;
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(calls.duels, duelsBefore + 1);
    state.duelsOn = false;
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(calls.duels, duelsBefore + 1);
    state.othersAlive = true;

    // A tournament running or about to start: its tick runs, and stops with it
    state.tournamentDue = true;
    t.mock.timers.tick(TOURNAMENT_TICK_MS);
    await flush();
    assert.equal(calls.tournaments, 1);
    state.tournamentDue = false;
    t.mock.timers.tick(10 * TOURNAMENT_TICK_MS);
    await flush();
    assert.equal(calls.tournaments, 1);

    // A timed match on: its sweep runs, and stops with it
    state.timedMatchOn = true;
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(calls.timed, 1);
    state.timedMatchOn = false;
    t.mock.timers.tick(60_000);
    await flush();
    assert.equal(calls.timed, 1);

    // A challenge stored here: the challenge sweep runs until it can have expired
    jobs.noteChallenge();
    t.mock.timers.tick(30_000);
    await flush();
    assert.equal(calls.challenges, settled.challenges + 1);
    t.mock.timers.tick(CHALLENGE_TTL_MS + 2 * 30_000);
    await flush();
    const afterWindow = calls.challenges;
    t.mock.timers.tick(5 * 60_000);
    await flush();
    assert.equal(calls.challenges, afterWindow, "and then stops");
  } finally {
    jobs.stop();
    mock.timers.reset();
  }
});

test("the clock sweep retries a failed startup read of the live games", async () => {
  const { app, state } = fakeApp();
  const jobs = createJobs(app);
  state.liveDeadlinesPending = true;
  await jobs.runClockSweep();
  assert.equal(state.liveDeadlinesPending, false, "armLiveDeadlines ran");
});

test("one game that fails to resolve doesn't hold up the rest of the clock sweep", async () => {
  const { app } = fakeApp();
  const resolved: number[] = [];
  const fake = app as unknown as {
    pg: { query: () => Promise<{ rows: { id: number }[] }> };
    liveGames: { resolveDeadline: (id: number) => Promise<void> };
  };
  fake.pg.query = async () => ({ rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
  fake.liveGames.resolveDeadline = async (id) => {
    if (id === 1) throw new Error("lock timeout");
    resolved.push(id);
  };
  await createJobs(app).runClockSweep();
  assert.deepEqual(resolved, [2, 3]);
});

test("stop waits for a pass under way, and a second start starts nothing more", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { app, state } = fakeApp();
  let starts = 0;
  let finish!: () => void;
  const fake = app as unknown as {
    liveGames: { startDeadlineTimers: () => Promise<void>; forgetEndedGames: () => Promise<void> };
  };
  fake.liveGames.startDeadlineTimers = async () => void starts++;
  fake.liveGames.forgetEndedGames = () => new Promise<void>((resolve) => (finish = resolve));
  const jobs = createJobs(app);
  jobs.start();
  jobs.start();
  assert.equal(starts, 1);
  try {
    state.needsClockSweep = true;
    t.mock.timers.tick(10_000);
    let stopped = false;
    const stopping = jobs.stop().then(() => (stopped = true));
    await flush();
    assert.equal(stopped, false, "the sweep is still running");
    finish();
    await stopping;
    assert.equal(stopped, true);
  } finally {
    mock.timers.reset();
  }
});
