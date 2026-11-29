import { test } from "node:test";
import assert from "node:assert/strict";
import { pairArena, type WaitingPlayer } from "../src/game/arena.js";

const player = (userId: number, over: Partial<WaitingPlayer> = {}): WaitingPlayer => ({
  userId,
  score: 0,
  performance: 0,
  whites: 0,
  games: 0,
  lastOpponentId: null,
  waitingSince: 1_000,
  ...over,
});
const ids = (pairs: { whiteId: number; blackId: number }[]) =>
  pairs.map((p) => [p.whiteId, p.blackId].sort((a, b) => a - b));
const heads = () => true;
const between = (pairs: [number, number][]) => (a: number, b: number) =>
  pairs.some(([x, y]) => (x === a && y === b) || (x === b && y === a));

test("the last two don't meet again while the pair above them can take one each", () => {
  const waiting = [
    player(1, { score: 6 }),
    player(2, { score: 5 }),
    player(3, { score: 2, lastOpponentId: 4 }),
    player(4, { score: 0, lastOpponentId: 3 }),
  ];
  assert.deepEqual(ids(pairArena(waiting, { coin: heads })), [
    [1, 3],
    [2, 4],
  ]);
});

test("the last two, with a block between them, get a game each instead of both sitting out", () => {
  const waiting = [player(1, { score: 6 }), player(2, { score: 5 }), player(3, { score: 2 }), player(4)];
  assert.deepEqual(ids(pairArena(waiting, { blocked: between([[3, 4]]), coin: heads })), [
    [1, 3],
    [2, 4],
  ]);
});

test("a pair is split whichever way round its players fit", () => {
  const waiting = [
    player(1, { score: 6 }),
    player(2, { score: 5 }),
    player(3, { score: 2, lastOpponentId: 4 }),
    player(4, { score: 0, lastOpponentId: 3 }),
  ];
  assert.deepEqual(ids(pairArena(waiting, { blocked: between([[1, 3]]), coin: heads })), [
    [2, 3],
    [1, 4],
  ]);
});

test("when no pair above can take them, two who just played play again", () => {
  const waiting = [
    player(1, { score: 6 }),
    player(2, { score: 5 }),
    player(3, { score: 2, lastOpponentId: 4 }),
    player(4, { score: 0, lastOpponentId: 3 }),
  ];
  const blocked = between([
    [1, 3],
    [2, 3],
  ]);
  assert.deepEqual(ids(pairArena(waiting, { blocked, coin: heads })), [
    [1, 2],
    [3, 4],
  ]);
  // And two with a block between them still sit out
  const apart = between([
    [3, 4],
    [1, 3],
    [2, 3],
  ]);
  assert.deepEqual(ids(pairArena(waiting.map((p) => ({ ...p, lastOpponentId: null })), { blocked: apart, coin: heads })), [
    [1, 2],
  ]);
});

test("whatever the field, nobody is paired twice and no blocked pair is made", () => {
  // A small generator, so the fields are the same on every run
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % below;
  };
  for (let round = 0; round < 300; round++) {
    const n = 2 + random(9);
    const waiting = Array.from({ length: n }, (_, i) =>
      player(i + 1, { score: random(6), lastOpponentId: random(3) === 0 ? null : 1 + random(n), waitingSince: random(5) })
    );
    const blocks: [number, number][] = [];
    for (let k = random(4); k > 0; k--) blocks.push([1 + random(n), 1 + random(n)]);
    const blocked = between(blocks);
    const pairs = pairArena(waiting, { blocked, coin: heads });
    const seen = pairs.flatMap((p) => [p.whiteId, p.blackId]);
    assert.equal(new Set(seen).size, seen.length, `round ${round}`);
    for (const p of pairs) {
      assert.notEqual(p.whiteId, p.blackId, `round ${round}`);
      assert.equal(blocked(p.whiteId, p.blackId), false, `round ${round}`);
    }
  }
});
