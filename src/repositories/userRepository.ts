import type { FastifyInstance } from "fastify";
import type { Queryable } from "../db.js";
import type { User, UserResponse, CreateClerkUserData } from "../models/User.js";
import { TIME_CONTROLS, ratingColumns } from "../models/common.js";
import { provisionalSql } from "../utils/glicko2.js";

/** "<x>Provisional" for each time control, computed as of now (see provisionalSql). */
export const PROVISIONAL_COLUMNS = TIME_CONTROLS.map((timeControl) => {
  const columns = ratingColumns(timeControl);
  return `${provisionalSql(columns)} AS "${columns.provisional}"`;
}).join(",\n  ");

/** Peaks are never reported below the current rating (see migration 013). */
const USER_RESPONSE_COLUMNS = `id, "clerkId", username, "avatarUrl", "createdAt",
  "rapidRating", "blitzRating", "bulletRating",
  GREATEST("highestRapidRating", "rapidRating") AS "highestRapidRating",
  GREATEST("highestBlitzRating", "blitzRating") AS "highestBlitzRating",
  GREATEST("highestBulletRating", "bulletRating") AS "highestBulletRating",
  "puzzleRating", GREATEST("highestPuzzleRating", "puzzleRating") AS "highestPuzzleRating",
  ${PROVISIONAL_COLUMNS}`;

/** Escapes LIKE wildcards so a search for "a_b" or "50%" matches literally. */
const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

/** A player found by name (GET /users/search). */
export interface FoundPlayer {
  id: number;
  username: string;
  avatarUrl: string | null;
  isFriend: boolean;
}

export class UserRepository {
  constructor(private fastify: FastifyInstance) {}

  async findById(id: number): Promise<UserResponse | null> {
    const { rows } = await this.fastify.pg.query<UserResponse>(
      `SELECT ${USER_RESPONSE_COLUMNS} FROM users WHERE id = $1`,
      [id]
    );
    return rows[0] ?? null;
  }

  /** A profile with its friend count, in one round trip. */
  async findProfileById(id: number): Promise<(UserResponse & { friendCount: number }) | null> {
    const { rows } = await this.fastify.pg.query<UserResponse & { friendCount: number }>(
      `SELECT ${USER_RESPONSE_COLUMNS},
         (SELECT COUNT(*)::int FROM friends WHERE "userOneId" = $1 OR "userTwoId" = $1) AS "friendCount"
       FROM users WHERE id = $1`,
      [id]
    );
    return rows[0] ?? null;
  }

  async findByClerkId(clerkId: string): Promise<UserResponse | null> {
    const { rows } = await this.fastify.pg.query<UserResponse>(
      `SELECT ${USER_RESPONSE_COLUMNS} FROM users WHERE "clerkId" = $1`,
      [clerkId]
    );
    return rows[0] ?? null;
  }

  /** Case-insensitive, matching the unique index on lower(username). */
  async findByUsername(username: string): Promise<User | null> {
    const { rows } = await this.fastify.pg.query<User>(
      `SELECT * FROM users WHERE lower(username) = lower($1)`,
      [username]
    );
    return rows[0] ?? null;
  }

  /**
   * Players by name, for the search field: the player called exactly
   * `query` first, then names that start with it, then (when it has three
   * letters or digits in a row) names that contain it, each group A to Z,
   * `limit` in all. `query` is letters, digits and underscores only (the
   * route checks). The searcher's friends are included (and marked): unlike
   * friend suggestions, this is for finding anyone. Left out: the searcher,
   * deleted accounts, and players the searcher has blocked. Someone who
   * blocked the searcher still shows, as in FriendRepository.searchUsers.
   *
   * It runs on every pause in typing, so each part reads only what it
   * shows:
   * - exact: the unique index on lower(username);
   * - starts with: a range of users_username_lower_c_idx (migration 050),
   *   from the query to the query with its last character raised by one,
   *   read in order and stopped after `limit` names. Not ILIKE 'q%', which
   *   walked the whole of the other index for a prefix late in the alphabet;
   * - contains: the trigram index (migration 014), which needs three
   *   letters or digits in a row to narrow anything ("___" or "a_b" would
   *   read every user), so shorter runs skip this part.
   */
  async search(userId: number, query: string, limit: number): Promise<FoundPlayer[]> {
    const prefix = query.toLowerCase();
    const prefixEnd = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
    const visible = `id <> $1 AND "clerkId" IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub."blockerId" = $1 AND ub."blockedId" = users.id)`;
    const { rows } = await this.fastify.pg.query<Omit<FoundPlayer, "isFriend"> & { rank: number; isFriend: boolean }>(
      `SELECT m.id, m.username, m."avatarUrl", m.rank,
         EXISTS (SELECT 1 FROM friends f
                 WHERE (f."userOneId" = $1 AND f."userTwoId" = m.id)
                    OR (f."userTwoId" = $1 AND f."userOneId" = m.id)) AS "isFriend"
       FROM (
         (SELECT id, username, "avatarUrl", 0 AS rank FROM users
          WHERE lower(username) = $2 AND ${visible})
         UNION ALL
         (SELECT id, username, "avatarUrl", 1 AS rank FROM users
          WHERE lower(username) COLLATE "C" >= $2 AND lower(username) COLLATE "C" < $3 AND ${visible}
          ORDER BY lower(username) COLLATE "C" LIMIT $5)
         UNION ALL
         (SELECT id, username, "avatarUrl", 2 AS rank FROM users
          WHERE $6 AND username ILIKE $4 ESCAPE '\\' AND ${visible}
          ORDER BY lower(username) COLLATE "C" LIMIT $5)
       ) m
       ORDER BY m.rank, lower(m.username) COLLATE "C"`,
      [userId, prefix, prefixEnd, `%${escapeLike(query)}%`, limit, /[a-z0-9]{3}/.test(prefix)]
    );
    // A name can match more than one part: its best one counts
    const found = new Map<number, FoundPlayer>();
    for (const { rank: _, ...player } of rows) {
      if (!found.has(player.id)) found.set(player.id, player);
    }
    return [...found.values()].slice(0, limit);
  }

  async create(db: Queryable, userData: CreateClerkUserData): Promise<UserResponse> {
    const { rows } = await db.query<UserResponse>(
      `INSERT INTO users (
        "clerkId", email, username, "rapidRating", "blitzRating", "bulletRating",
        "highestRapidRating", "highestBlitzRating", "highestBulletRating"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING ${USER_RESPONSE_COLUMNS}`,
      [
        userData.clerkId,
        userData.email,
        userData.username,
        userData.rapidRating,
        userData.blitzRating,
        userData.bulletRating,
        userData.highestRapidRating,
        userData.highestBlitzRating,
        userData.highestBulletRating,
      ]
    );
    return rows[0]!;
  }
}
