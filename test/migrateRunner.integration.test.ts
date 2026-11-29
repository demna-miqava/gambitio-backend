import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { migrate } from "../scripts/migrate.js";
import { TEST_POSTGRES_URL } from "./helpers.js";

// Runs the runner against the test database with its own folder of files
// (named so they sort after the real ones and are easy to remove again)
describe("migration runner", { skip: !TEST_POSTGRES_URL && "TEST_POSTGRES_URL not set" }, () => {
  let dir: string;
  let db: pg.Client;
  const quiet = () => {};
  const clean = async () => {
    await db.query(`DROP TABLE IF EXISTS migrate_runner_test`);
    await db.query(`DELETE FROM schema_migrations WHERE name LIKE 'zz_runner_test_%'`);
  };
  const recorded = async () =>
    (await db.query(`SELECT name FROM schema_migrations WHERE name LIKE 'zz_runner_test_%' ORDER BY name`)).rows.map(
      (r) => r.name
    );

  before(async () => {
    db = new pg.Client({ connectionString: TEST_POSTGRES_URL });
    await db.connect();
  });
  after(async () => {
    await clean();
    await db.end();
  });
  beforeEach(async () => {
    await clean();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(path.join(os.tmpdir(), "gambitio-migrate-"));
  });
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("two runs at once apply each file once, and both finish", async () => {
    // Slow enough that the second run starts while the first is applying it
    await writeFile(
      path.join(dir, "zz_runner_test_1.sql"),
      `CREATE TABLE migrate_runner_test (n integer NOT NULL);
       INSERT INTO migrate_runner_test VALUES (1);
       SELECT pg_sleep(0.4);`
    );
    await writeFile(path.join(dir, "zz_runner_test_2.sql"), `INSERT INTO migrate_runner_test VALUES (2);`);

    await Promise.all([migrate(TEST_POSTGRES_URL!, quiet, dir), migrate(TEST_POSTGRES_URL!, quiet, dir)]);

    assert.deepEqual(await recorded(), ["zz_runner_test_1.sql", "zz_runner_test_2.sql"]);
    const { rows } = await db.query(`SELECT n FROM migrate_runner_test ORDER BY n`);
    assert.deepEqual(rows, [{ n: 1 }, { n: 2 }]);
  });

  test("a file that fails is rolled back whole, named in the error, and can be run again", async () => {
    const file = path.join(dir, "zz_runner_test_1.sql");
    await writeFile(file, `CREATE TABLE migrate_runner_test (n integer NOT NULL); SELECT 1 / 0;`);
    await assert.rejects(migrate(TEST_POSTGRES_URL!, quiet, dir), /Migration zz_runner_test_1\.sql failed: division by zero/);
    assert.deepEqual(await recorded(), []);
    assert.equal((await db.query(`SELECT to_regclass('migrate_runner_test') AS t`)).rows[0].t, null);

    await writeFile(file, `CREATE TABLE migrate_runner_test (n integer NOT NULL);`);
    await migrate(TEST_POSTGRES_URL!, quiet, dir);
    assert.deepEqual(await recorded(), ["zz_runner_test_1.sql"]);
  });

  test("losing the connection in the middle of a file still reports that file", async () => {
    await writeFile(
      path.join(dir, "zz_runner_test_1.sql"),
      `CREATE TABLE migrate_runner_test (n integer NOT NULL); SELECT pg_terminate_backend(pg_backend_pid());`
    );
    await assert.rejects(migrate(TEST_POSTGRES_URL!, quiet, dir), /Migration zz_runner_test_1\.sql failed/);
    assert.deepEqual(await recorded(), []);
    assert.equal((await db.query(`SELECT to_regclass('migrate_runner_test') AS t`)).rows[0].t, null);
  });
});
