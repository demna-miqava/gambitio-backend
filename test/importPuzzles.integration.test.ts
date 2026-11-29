import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { importFile, refreshThemeCounts } from "../scripts/import-lichess-puzzles.js";
import { TEST_POSTGRES_URL } from "./helpers.js";

describe("puzzle import", { skip: !TEST_POSTGRES_URL && "TEST_POSTGRES_URL not set" }, () => {
  let dir: string;
  let db: pg.Client;

  before(async () => {
    db = new pg.Client({ connectionString: TEST_POSTGRES_URL });
    await db.connect();
    dir = await mkdtemp(path.join(os.tmpdir(), "gambitio-import-"));
  });
  after(async () => {
    await db.query(`RESET statement_timeout`);
    await db.query(`DELETE FROM puzzles WHERE id LIKE 'imp-%'`);
    await refreshThemeCounts(db);
    await db.end();
    await rm(dir, { recursive: true, force: true });
  });

  // PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags
  const row = (id: string, rating: string) =>
    `${id},rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1,e2e4 e7e5,${rating},80,90,100,opening short,https://lichess.org/x,`;

  const header = "PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags";
  const run = async (lines: string[]) => {
    const file = path.join(dir, "puzzles.csv");
    await writeFile(file, [header, ...lines].join("\n"));
    const out = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    const log = console.log;
    console.log = () => {};
    try {
      await importFile(db, file, Infinity);
    } finally {
      process.stdout.write = out;
      console.log = log;
    }
  };
  const imported = async () =>
    (await db.query(`SELECT id, rating FROM puzzles WHERE id LIKE 'imp-%' ORDER BY id`)).rows;

  test("a row whose rating isn't a whole number is skipped, not its whole batch", async () => {
    await run([row("imp-a0", "1500"), row("imp-b0", "abc"), row("imp-c0", "1500.5"), row("imp-d0", "1600")]);
    assert.deepEqual(await imported(), [
      { id: "imp-a0", rating: 1500 },
      { id: "imp-d0", rating: 1600 },
    ]);
  });

  test("a batch that waits longer than the session's statement timeout still goes in", async () => {
    await run([row("imp-a0", "1500")]);
    // Someone else holds the row the batch is about to update, for longer
    // than the timeout this session has (as when it is the role's default)
    const other = new pg.Client({ connectionString: TEST_POSTGRES_URL });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query(`SELECT 1 FROM puzzles WHERE id = 'imp-a0' FOR UPDATE`);
      setTimeout(() => void other.query("COMMIT").catch(() => {}), 600);
      await db.query(`SET statement_timeout = 200`);
      await run([row("imp-a0", "1700")]);
    } finally {
      await db.query(`RESET statement_timeout`);
      await other.end();
    }
    assert.deepEqual((await imported())[0], { id: "imp-a0", rating: 1700 });
  });
});
