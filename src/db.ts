import type { PoolClient, QueryResultRow } from "pg";

/** Anything that can run a query: the pool or a transaction client. */
export interface Queryable {
  query<R extends QueryResultRow = any>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

export type TxClient = PoolClient;

export const UNIQUE_VIOLATION = "23505";

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === UNIQUE_VIOLATION
  );
}

/** A Postgres duration setting ("5s", "5000ms", "1min", "0") in milliseconds, or null if unreadable. */
export function parsePgDuration(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/.exec(value.trim());
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2] ?? "ms";
  const factor = { us: 0.001, ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 }[unit] ?? 1;
  return Math.round(n * factor);
}

/** The only settings ensureSessionTimeouts reads or writes: their names go into SQL as they are */
const SESSION_TIMEOUTS = ["statement_timeout", "idle_in_transaction_session_timeout"] as const;

/**
 * The pool asks for statement_timeout and idle_in_transaction_session_timeout
 * as connection settings. A connection pooler in transaction mode (Neon's,
 * PgBouncer) may drop those, leaving runaway queries unbounded. This checks
 * what a session really has and, if it differs, stores the values as the
 * role's defaults instead, which every later session gets whatever opened it.
 * Sessions already open keep what they have until they are closed: behind a
 * pooler those are the pooler's, and nothing here can reopen them.
 */
export async function ensureSessionTimeouts(
  db: Queryable,
  wanted: { statement_timeout: number; idle_in_transaction_session_timeout: number },
  log: { warn: (obj: object, msg: string) => void; info: (obj: object, msg: string) => void }
): Promise<void> {
  const missing: (typeof SESSION_TIMEOUTS)[number][] = [];
  for (const name of SESSION_TIMEOUTS) {
    const ms = wanted[name];
    // Not a duration Postgres would take: nothing to compare or to store
    if (!Number.isSafeInteger(ms) || ms < 0) continue;
    const { rows } = await db.query<Record<string, string>>(`SHOW ${name}`);
    const actual = parsePgDuration(rows[0]?.[name] ?? "");
    if (actual !== ms) missing.push(name);
  }
  if (missing.length === 0) return;
  log.warn({ missing }, "Connection settings were not applied (a pooler?); setting role defaults");
  for (const name of missing) {
    // Whole numbers (checked above); settings can't be bound as parameters
    await db.query(`ALTER ROLE CURRENT_USER SET ${name} = '${wanted[name]}ms'`);
  }
  log.info({ missing }, "Role defaults set; new sessions will have them");
}
