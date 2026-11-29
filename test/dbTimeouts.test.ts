import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { ensureSessionTimeouts } from "../src/db.js";

describe("ensureSessionTimeouts", () => {
  const quiet = { warn: () => {}, info: () => {} };
  /** A session that reports these settings and records every statement */
  const session = (settings: Record<string, string>) => {
    const statements: string[] = [];
    return {
      statements,
      query: async (text: string) => {
        statements.push(text);
        const name = /^SHOW (\w+)$/.exec(text)?.[1];
        return { rows: name ? [{ [name]: settings[name] ?? "0" }] : [], rowCount: name ? 1 : 0 };
      },
    };
  };
  const wanted = { statement_timeout: 5_000, idle_in_transaction_session_timeout: 10_000 };

  test("settings the session already has are left alone", async () => {
    const db = session({ statement_timeout: "5s", idle_in_transaction_session_timeout: "10s" });
    await ensureSessionTimeouts(db as never, wanted, quiet);
    assert.deepEqual(db.statements, ["SHOW statement_timeout", "SHOW idle_in_transaction_session_timeout"]);
  });

  test("a setting that didn't arrive becomes the role's default", async () => {
    const db = session({ statement_timeout: "0", idle_in_transaction_session_timeout: "10s" });
    await ensureSessionTimeouts(db as never, wanted, quiet);
    assert.deepEqual(db.statements.slice(2), ["ALTER ROLE CURRENT_USER SET statement_timeout = '5000ms'"]);
  });

  test("only the two timeouts ever reach the SQL, and only as whole numbers", async () => {
    const db = session({});
    const hostile = {
      statement_timeout: Number.NaN,
      idle_in_transaction_session_timeout: 10_000.5,
      "search_path = public; DROP TABLE users; --": 1,
    };
    await ensureSessionTimeouts(db as never, hostile as never, quiet);
    assert.deepEqual(db.statements, []);

    await ensureSessionTimeouts(db as never, { ...hostile, statement_timeout: 5_000 } as never, quiet);
    assert.deepEqual(db.statements, [
      "SHOW statement_timeout",
      "ALTER ROLE CURRENT_USER SET statement_timeout = '5000ms'",
    ]);
  });
});
