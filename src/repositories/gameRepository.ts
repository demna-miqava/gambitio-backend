import type { Queryable, TxClient } from "../db.js";
import type { Game, LiveGame } from "../models/Game.js";
import type { EndReason, GameResult } from "../game/engine.js";
import { MAX_PAUSE_MS } from "../game/clock.js";
import { historySideWhere, type GameHistoryFilters } from "./gameHistory.js";

const GAME_COLUMNS = `
  id, "createdAt", pgn, fen, "winnerId", "numMoves", "whiteRating", "blackRating",
  "whiteProvisional", "blackProvisional",
  time, increment, "whiteTime", "blackTime", "whiteId", "blackId", "whiteUsername", "blackUsername",
  "whiteAvatarUrl", "blackAvatarUrl", status, result, "endReason", "endedAt",
  "whiteTimeLeftMs", "blackTimeLeftMs", "lastMoveAt", "deadlineAt",
  "drawOfferedBy", "rematchRequestedBy", "rematchGameId",
  "takebackRequestedBy", "takebackDeclinedFor",
  "whiteRatingChange", "blackRatingChange", "botId", rated, "seriesId", "seriesGame", "tournamentId",
  "openingId", "startPly",
  "whiteLagBudgetMs", "blackLagBudgetMs", "pausedAt", "drawDeclinedFor",
  "whiteRematchAsked", "blackRematchAsked", "tableGame", "moveClocksMs"`;

/** GAME_COLUMNS without the move list, position and per-move clocks, for lists. */
export const GAME_LIST_COLUMNS = GAME_COLUMNS.replace(/\bpgn, fen, /, "").replace(/, "moveClocksMs"/, "");
if (GAME_LIST_COLUMNS === GAME_COLUMNS || GAME_LIST_COLUMNS.includes("moveClocksMs")) {
  throw new Error("GAME_LIST_COLUMNS must drop pgn, fen and moveClocksMs");
}

export type GameListRow = Omit<Game, "pgn" | "fen" | "moveClocksMs">;

/**
 * GAME_COLUMNS without the move list and per-move clocks, for the lists of games
 * in progress: they show the position (fen) but never the moves, which grow with
 * every move and are most of a live row's size.
 */
const LIVE_LIST_COLUMNS = GAME_COLUMNS.replace(/\bpgn, /, "").replace(/, "moveClocksMs"/, "");
if (LIVE_LIST_COLUMNS === GAME_COLUMNS || LIVE_LIST_COLUMNS.includes("moveClocksMs")) {
  throw new Error("LIVE_LIST_COLUMNS must drop pgn and moveClocksMs");
}

export type LiveGameListRow = Omit<LiveGame, "pgn" | "moveClocksMs">;

export interface NewGame {
  whiteId: number;
  blackId: number;
  whiteUsername: string;
  blackUsername: string;
  whiteRating: number;
  blackRating: number;
  /** Whether each rating is provisional as the game starts */
  whiteProvisional: boolean;
  blackProvisional: boolean;
  whiteAvatarUrl: string | null;
  blackAvatarUrl: string | null;
  time: number;
  increment: number;
  /** Time odds: each side's starting clock (seconds). The game is then unrated. */
  odds?: { whiteTime: number; blackTime: number } | null;
  lastMoveAt: Date;
  deadlineAt: Date;
  seriesId?: number | null;
  seriesGame?: number | null;
  /** The arena tournament that paired the game */
  tournamentId?: number | null;
  /** False makes an even game unrated too (an unrated tournament). Default: rated unless it has odds */
  rated?: boolean;
  /** The opening the game starts from, already played (src/game/openings.ts) */
  opening?: { id: string; pgn: string; fen: string; ply: number } | null;
}

/** A finished game against a computer bot; one side is the bot (no user id). */
export interface NewTableGame {
  whiteId: number | null;
  blackId: number | null;
  whiteUsername: string;
  blackUsername: string;
  whiteRating: number;
  blackRating: number;
  whiteAvatarUrl: string | null;
  blackAvatarUrl: string | null;
  time: number;
  increment: number;
  whiteTime: number | null;
  blackTime: number | null;
  pgn: string;
  fen: string;
  numMoves: number;
  result: GameResult;
  endReason: EndReason;
  winnerId: number | null;
  moveClocksMs?: number[] | null;
}

export interface NewBotGame {
  botId: string;
  whiteId: number | null;
  blackId: number | null;
  whiteUsername: string;
  blackUsername: string;
  whiteRating: number;
  blackRating: number;
  whiteAvatarUrl: string | null;
  blackAvatarUrl: string | null;
  pgn: string;
  fen: string;
  numMoves: number;
  result: GameResult;
  endReason: EndReason;
  winnerId: number | null;
  moveClocksMs?: number[] | null;
}

/** What a move (or an accepted takeback) writes to the game row. */
export interface SavedMove {
  fen: string;
  pgn: string;
  numMoves: number;
  whiteTimeLeftMs: number;
  blackTimeLeftMs: number;
  lastMoveAt: Date;
  deadlineAt: Date;
  drawOfferedBy: number | null;
  drawDeclinedFor: number | null;
  whiteLagBudgetMs: number;
  blackLagBudgetMs: number;
  /** Remaining clock in ms for the side that just moved (appended to moveClocksMs) */
  moverClockMs?: number;
  /** Truncates moveClocksMs to this ply length (used on takebacks) */
  truncateClocksTo?: number;
}

/** An integer or NULL for inlining into SQL; anything else is a bug, so it throws. */
function sqlInt(value: number | null): string {
  if (value === null) return "NULL";
  if (!Number.isSafeInteger(value)) throw new Error(`Not an integer: ${value}`);
  return String(value);
}

/**
 * The UPDATE that stores a move, as one self-contained statement: values are
 * inlined (strings through the connection's escapeLiteral, numbers checked
 * to be integers) so it can go out in the same simple query as COMMIT,
 * which can't carry parameters. Saves a round trip on every move.
 */
export function saveMoveStatement(
  client: Pick<TxClient, "escapeLiteral">,
  gameId: number,
  update: SavedMove
): string {
  const text = (value: string) => client.escapeLiteral(value);
  const time = (value: Date) => {
    if (!Number.isFinite(value.getTime())) throw new Error("Invalid date");
    return `${text(value.toISOString())}::timestamptz`;
  };
  // Clock values come from arithmetic on stored integers, but are rounded so
  // a fraction can never make the statement fail
  const ms = (value: number) => sqlInt(Math.round(value));
  let clockHistorySql = "";
  if (update.moverClockMs !== undefined) {
    clockHistorySql = `, "moveClocksMs" = COALESCE("moveClocksMs", '{}'::integer[]) || ARRAY[${ms(update.moverClockMs)}]::integer[]`;
  } else if (update.truncateClocksTo !== undefined) {
    clockHistorySql =
      update.truncateClocksTo <= 0
        ? `, "moveClocksMs" = CASE WHEN "moveClocksMs" IS NULL THEN NULL ELSE '{}'::integer[] END`
        : `, "moveClocksMs" = CASE WHEN "moveClocksMs" IS NULL THEN NULL ELSE "moveClocksMs"[1:${sqlInt(update.truncateClocksTo)}] END`;
  }
  return `UPDATE games SET fen = ${text(update.fen)}, pgn = ${text(update.pgn)}, "numMoves" = ${sqlInt(update.numMoves)},
     "whiteTimeLeftMs" = ${ms(update.whiteTimeLeftMs)}, "blackTimeLeftMs" = ${ms(update.blackTimeLeftMs)},
     "lastMoveAt" = ${time(update.lastMoveAt)}, "deadlineAt" = ${time(update.deadlineAt)},
     "drawOfferedBy" = ${sqlInt(update.drawOfferedBy)}, "drawDeclinedFor" = ${sqlInt(update.drawDeclinedFor)},
     "whiteLagBudgetMs" = ${ms(update.whiteLagBudgetMs)}, "blackLagBudgetMs" = ${ms(update.blackLagBudgetMs)},
     "takebackRequestedBy" = NULL, "takebackDeclinedFor" = NULL${clockHistorySql}
   WHERE id = ${sqlInt(gameId)}`;
}

/**
 * Data access for games. Every method takes the connection to use, so callers
 * decide whether it runs inside a transaction.
 */
export const gameRepository = {
  async findById(db: Queryable, gameId: number): Promise<Game | null> {
    const { rows } = await db.query<Game>(
      `SELECT ${GAME_COLUMNS} FROM games WHERE id = $1`,
      [gameId]
    );
    return rows[0] ?? null;
  },

  /** The finished game behind a share link (migration 033), or null. */
  async findByShareToken(db: Queryable, token: string): Promise<Game | null> {
    const { rows } = await db.query<Game>(
      `SELECT ${GAME_COLUMNS} FROM games WHERE "shareToken" = $1 AND status = 'finished'`,
      [token]
    );
    return rows[0] ?? null;
  },

  /**
   * Gives a finished game `token` as its share link unless it has one
   * already, and returns the link it now has. Null when the game isn't one
   * `userId` may share: not theirs, not over, aborted, or not there at all.
   */
  async share(db: Queryable, gameId: number, userId: number, token: string): Promise<string | null> {
    const { rows } = await db.query<{ shareToken: string }>(
      `UPDATE games SET "shareToken" = COALESCE("shareToken", $3)
       WHERE id = $1 AND ("whiteId" = $2 OR "blackId" = $2)
         AND status = 'finished' AND result <> 'aborted'
         -- Table games show in history and review only (migration 040)
         AND NOT "tableGame"
       RETURNING "shareToken"`,
      [gameId, userId, token]
    );
    return rows[0]?.shareToken ?? null;
  },

  /** Turns a game's share link off. False when it isn't `userId`'s game. */
  async unshare(db: Queryable, gameId: number, userId: number): Promise<boolean> {
    const { rowCount } = await db.query(
      `UPDATE games SET "shareToken" = NULL WHERE id = $1 AND ("whiteId" = $2 OR "blackId" = $2)`,
      [gameId, userId]
    );
    return (rowCount ?? 0) > 0;
  },

  /**
   * Opens a transaction on `client` and locks the game row, in one round
   * trip: both statements go out as a single simple query, which can't
   * carry parameters, so the id is inlined (after checking it is a plain
   * positive integer). Returns null, with the transaction still open, if
   * there is no such game.
   */
  async beginAndLock(client: Queryable, gameId: number): Promise<Game | null> {
    if (!Number.isSafeInteger(gameId) || gameId <= 0) throw new Error(`Invalid game id ${gameId}`);
    const results = (await client.query(
      `BEGIN; SELECT ${GAME_COLUMNS} FROM games WHERE id = ${gameId} FOR UPDATE`
    )) as unknown as { rows: Game[] }[];
    return results[1]?.rows[0] ?? null;
  },

  /** Locks the row for the rest of the transaction; all game state changes go through this. */
  async lockById(db: Queryable, gameId: number): Promise<Game | null> {
    const { rows } = await db.query<Game>(
      `SELECT ${GAME_COLUMNS} FROM games WHERE id = $1 FOR UPDATE`,
      [gameId]
    );
    return rows[0] ?? null;
  },

  async insert(db: Queryable, game: NewGame): Promise<LiveGame> {
    const whiteStartMs = (game.odds?.whiteTime ?? game.time) * 1000;
    const blackStartMs = (game.odds?.blackTime ?? game.time) * 1000;
    const startPly = game.opening?.ply ?? 0;
    const initialMoveClocksMs = Array.from({ length: startPly }, (_, i) => (i % 2 === 0 ? whiteStartMs : blackStartMs));
    const { rows } = await db.query<LiveGame>(
      `INSERT INTO games (
        "whiteId", "blackId", "whiteUsername", "blackUsername",
        "whiteRating", "blackRating", "whiteAvatarUrl", "blackAvatarUrl",
        time, increment, status, "numMoves",
        "whiteTimeLeftMs", "blackTimeLeftMs", "lastMoveAt", "deadlineAt", "seriesId", "seriesGame",
        "whiteTime", "blackTime", rated, "whiteProvisional", "blackProvisional", "tournamentId",
        "openingId", "startPly", pgn, fen, "moveClocksMs"
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'in_progress', $26, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21, $22, $23, $27, $24, $25, $28)
      RETURNING ${GAME_COLUMNS}`,
      [
        game.whiteId,
        game.blackId,
        game.whiteUsername,
        game.blackUsername,
        game.whiteRating,
        game.blackRating,
        game.whiteAvatarUrl,
        game.blackAvatarUrl,
        game.time,
        game.increment,
        whiteStartMs,
        blackStartMs,
        game.lastMoveAt,
        game.deadlineAt,
        game.seriesId ?? null,
        game.seriesGame ?? null,
        game.odds?.whiteTime ?? null,
        game.odds?.blackTime ?? null,
        !game.odds && game.rated !== false,
        game.whiteProvisional,
        game.blackProvisional,
        game.tournamentId ?? null,
        game.opening?.id ?? null,
        game.opening?.pgn ?? null,
        game.opening?.fen ?? null,
        startPly,
        // Again, for "startPly" (a smallint, where "numMoves" is an integer)
        startPly,
        initialMoveClocksMs,
      ]
    );
    return rows[0]!;
  },

  /**
   * Stores a bot game that was played in the browser, already finished and
   * unrated (no rating changes, untimed). See migration 012.
   */
  async insertFinishedBotGame(db: Queryable, game: NewBotGame): Promise<Game> {
    const { rows } = await db.query<Game>(
      `INSERT INTO games (
        "botId", rated, "whiteId", "blackId", "whiteUsername", "blackUsername",
        "whiteRating", "blackRating", "whiteAvatarUrl", "blackAvatarUrl",
        time, increment, status, pgn, fen, "numMoves", result, "endReason", "winnerId", "endedAt"
      ) VALUES ($1, false, $2, $3, $4, $5, $6, $7, $8, $9, NULL, 0, 'finished', $10, $11, $12, $13, $14, $15, now())
      RETURNING ${GAME_COLUMNS}`,
      [
        game.botId,
        game.whiteId,
        game.blackId,
        game.whiteUsername,
        game.blackUsername,
        game.whiteRating,
        game.blackRating,
        game.whiteAvatarUrl,
        game.blackAvatarUrl,
        game.pgn,
        game.fen,
        game.numMoves,
        game.result,
        game.endReason,
        game.winnerId,
      ]
    );
    return rows[0]!;
  },

  /**
   * Stores a table game (migration 040): finished, unrated, timed. A guest's
   * side, or a friend's until they confirm, has no user id.
   */
  async insertFinishedTableGame(db: Queryable, game: NewTableGame): Promise<Game> {
    const { rows } = await db.query<Game>(
      `INSERT INTO games (
        "tableGame", rated, "whiteId", "blackId", "whiteUsername", "blackUsername",
        "whiteRating", "blackRating", "whiteAvatarUrl", "blackAvatarUrl",
        time, increment, "whiteTime", "blackTime", status, pgn, fen, "numMoves", result, "endReason", "winnerId",
        "moveClocksMs", "endedAt"
      ) VALUES (true, false, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'finished', $13, $14, $15, $16, $17,
        $18, $19, now())
      RETURNING ${GAME_COLUMNS}`,
      [
        game.whiteId,
        game.blackId,
        game.whiteUsername,
        game.blackUsername,
        game.whiteRating,
        game.blackRating,
        game.whiteAvatarUrl,
        game.blackAvatarUrl,
        game.time,
        game.increment,
        game.whiteTime,
        game.blackTime,
        game.pgn,
        game.fen,
        game.numMoves,
        game.result,
        game.endReason,
        game.winnerId,
        game.moveClocksMs ?? null,
      ]
    );
    return rows[0]!;
  },

  /** The table game a player saved under the browser's id for it (migration 041), if any. */
  async findTableGameByClientId(db: Queryable, recorderId: number, clientId: string): Promise<Game | null> {
    const { rows } = await db.query<Game>(
      `SELECT ${GAME_COLUMNS} FROM games
       WHERE id = (SELECT "gameId" FROM table_game_saves WHERE "recorderId" = $1 AND "clientId" = $2)`,
      [recorderId, clientId]
    );
    return rows[0] ?? null;
  },

  /** Notes the browser's id of a table game just stored, so the same save again finds it. */
  async recordTableGameClientId(db: Queryable, recorderId: number, clientId: string, gameId: number): Promise<void> {
    await db.query(`INSERT INTO table_game_saves ("recorderId", "clientId", "gameId") VALUES ($1, $2, $3)`, [
      recorderId,
      clientId,
      gameId,
    ]);
  },

  /**
   * Stores a new position: a move, or an accepted takeback. Either clears a
   * pending takeback request and a declined one's block (migration 021).
   * Runs the statement saveMoveStatement builds; LiveGameService sends that
   * together with COMMIT instead when nothing else follows it.
   */
  async saveMove(db: TxClient, gameId: number, update: SavedMove): Promise<void> {
    await db.query(saveMoveStatement(db, gameId, update));
  },

  /** Makes a game unrated (a tournament game nobody really played) and returns it as it now is. */
  async makeUnrated<G extends Game>(db: Queryable, game: G): Promise<G> {
    await db.query(`UPDATE games SET rated = false WHERE id = $1`, [game.id]);
    return { ...game, rated: false };
  },

  /** Marks the game finished. Returns false if it was already finished. */
  async finish(
    db: Queryable,
    gameId: number,
    fields: {
      result: string;
      endReason: string;
      winnerId: number | null;
      whiteTimeLeftMs: number | null;
      blackTimeLeftMs: number | null;
      whiteRatingChange: number;
      blackRatingChange: number;
    }
  ): Promise<boolean> {
    const { rowCount } = await db.query(
      `UPDATE games SET status = 'finished', result = $2, "endReason" = $3, "winnerId" = $4,
         "whiteTimeLeftMs" = $5, "blackTimeLeftMs" = $6, "whiteRatingChange" = $7,
         "blackRatingChange" = $8, "endedAt" = now(), "deadlineAt" = NULL, "drawOfferedBy" = NULL,
         "takebackRequestedBy" = NULL, "takebackDeclinedFor" = NULL, "drawDeclinedFor" = NULL,
         "pausedAt" = NULL
       WHERE id = $1 AND status = 'in_progress'`,
      [
        gameId,
        fields.result,
        fields.endReason,
        fields.winnerId,
        fields.whiteTimeLeftMs,
        fields.blackTimeLeftMs,
        fields.whiteRatingChange,
        fields.blackRatingChange,
      ]
    );
    return rowCount === 1;
  },

  /** New clock times (given time) without a move */
  async saveClock(
    db: Queryable,
    gameId: number,
    update: { whiteTimeLeftMs: number; blackTimeLeftMs: number; deadlineAt: Date }
  ): Promise<void> {
    await db.query(
      `UPDATE games SET "whiteTimeLeftMs" = $2, "blackTimeLeftMs" = $3, "deadlineAt" = $4
       WHERE id = $1`,
      [gameId, update.whiteTimeLeftMs, update.blackTimeLeftMs, update.deadlineAt]
    );
  },

  async setDrawOffer(db: Queryable, gameId: number, userId: number | null): Promise<void> {
    await db.query(`UPDATE games SET "drawOfferedBy" = $2 WHERE id = $1`, [gameId, userId]);
  },

  async setTakebackRequest(db: Queryable, gameId: number, userId: number): Promise<void> {
    await db.query(`UPDATE games SET "takebackRequestedBy" = $2 WHERE id = $1`, [gameId, userId]);
  },

  /** Clears the request; `requesterId` can't ask again until the next move. */
  async declineTakeback(db: Queryable, gameId: number, requesterId: number): Promise<void> {
    await db.query(
      `UPDATE games SET "takebackRequestedBy" = NULL, "takebackDeclinedFor" = $2 WHERE id = $1`,
      [gameId, requesterId]
    );
  },

  /** Clears the offer; `offererId` can't offer again until they move (migration 029). */
  async declineDraw(db: Queryable, gameId: number, offererId: number): Promise<void> {
    await db.query(`UPDATE games SET "drawOfferedBy" = NULL, "drawDeclinedFor" = $2 WHERE id = $1`, [
      gameId,
      offererId,
    ]);
  },

  /** Stores `color`'s rematch request, and that they have used their one request (migration 029). */
  async requestRematch(db: Queryable, gameId: number, userId: number, color: "white" | "black"): Promise<void> {
    const asked = color === "white" ? `"whiteRematchAsked"` : `"blackRematchAsked"`;
    await db.query(`UPDATE games SET "rematchRequestedBy" = $2, ${asked} = true WHERE id = $1`, [gameId, userId]);
  },

  async setRematchRequest(db: Queryable, gameId: number, userId: number | null): Promise<void> {
    await db.query(`UPDATE games SET "rematchRequestedBy" = $2 WHERE id = $1`, [gameId, userId]);
  },

  async setRematchGame(db: Queryable, gameId: number, rematchGameId: number): Promise<void> {
    await db.query(
      `UPDATE games SET "rematchGameId" = $2, "rematchRequestedBy" = NULL WHERE id = $1`,
      [gameId, rematchGameId]
    );
  },

  /** In-progress games are never bot games (migration 012), so this can't return one. */
  async findActiveGameIdForUser(db: Queryable, userId: number): Promise<number | null> {
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM games
       WHERE status = 'in_progress' AND ("whiteId" = $1 OR "blackId" = $1)
       LIMIT 1`,
      [userId]
    );
    return rows[0]?.id ?? null;
  },

  /** Just what's needed to tell whether a game's deadline has passed (no lock, no PGN). */
  async findDeadline(
    db: Queryable,
    gameId: number
  ): Promise<{
    status: Game["status"];
    deadlineAt: Date | null;
    pausedAt: Date | null;
    whiteId: number | null;
    blackId: number | null;
  } | null> {
    const { rows } = await db.query(
      `SELECT status, "deadlineAt", "pausedAt", "whiteId", "blackId" FROM games WHERE id = $1`,
      [gameId]
    );
    return rows[0] ?? null;
  },

  /** Which of these games are in progress with both sides' first moves made (the clock runs). */
  async findClockRunningIds(db: Queryable, gameIds: readonly number[]): Promise<number[]> {
    if (gameIds.length === 0) return [];
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM games
       WHERE id = ANY($1::int[]) AND status = 'in_progress' AND "numMoves" - "startPly" >= 2`,
      [gameIds]
    );
    return rows.map((r) => r.id);
  },

  /** Every game in progress with its deadline, to arm deadline timers at startup. */
  async findLiveDeadlines(db: Queryable): Promise<{ id: number; deadlineAt: Date | null }[]> {
    const { rows } = await db.query<{ id: number; deadlineAt: Date | null }>(
      `SELECT id, "deadlineAt" FROM games WHERE status = 'in_progress'`
    );
    return rows;
  },

  /**
   * Games whose deadline has passed. A paused game (migration 029) counts only
   * once even the longest resume would have passed it (see pausedDeadline in
   * src/game/clock.ts, which this repeats).
   */
  async findIdsPastDeadline(db: Queryable, now: Date, limit: number): Promise<number[]> {
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM games
       WHERE status = 'in_progress' AND "deadlineAt" <= $1
         AND ("pausedAt" IS NULL OR "deadlineAt" <= "pausedAt"
              OR "deadlineAt" + $3 * interval '1 millisecond' <= $1)
       ORDER BY "deadlineAt" LIMIT $2`,
      [now, limit, MAX_PAUSE_MS]
    );
    return rows.map((r) => r.id);
  },

  /**
   * Marks the in-progress games among `gameIds` paused as of `at`, for a
   * shutdown (see LiveGameService.pauseForShutdown). A game already paused
   * keeps its earlier time.
   */
  async pause(db: Queryable, gameIds: number[], at: Date): Promise<number> {
    if (gameIds.length === 0) return 0;
    const { rowCount } = await db.query(
      `UPDATE games SET "pausedAt" = $2
       WHERE id = ANY($1) AND status = 'in_progress' AND "pausedAt" IS NULL`,
      [gameIds, at]
    );
    return rowCount ?? 0;
  },

  /** In-progress games paused before `before`, to resume at startup. */
  async findPausedIds(db: Queryable, before: Date): Promise<number[]> {
    const { rows } = await db.query<{ id: number }>(
      `SELECT id FROM games WHERE status = 'in_progress' AND "pausedAt" < $1`,
      [before]
    );
    return rows.map((r) => r.id);
  },

  /** Ends a pause with the clock moved forward (see resumeShift in src/game/clock.ts). */
  async resume(db: Queryable, gameId: number, update: { lastMoveAt: Date; deadlineAt: Date | null }): Promise<void> {
    await db.query(`UPDATE games SET "lastMoveAt" = $2, "deadlineAt" = $3, "pausedAt" = NULL WHERE id = $1`, [
      gameId,
      update.lastMoveAt,
      update.deadlineAt,
    ]);
  },

  /**
   * Games in progress where a friend of the user plays, newest first. The
   * user's own games are left out. In-progress games are few, and the partial
   * indexes games_white_live_idx / games_black_live_idx cover exactly them.
   */
  async findLiveForFriends(db: Queryable, userId: number, limit: number): Promise<LiveGameListRow[]> {
    const { rows } = await db.query<LiveGameListRow>(
      `WITH friend_ids AS (
         SELECT "userTwoId" AS id FROM friends WHERE "userOneId" = $1
         UNION
         SELECT "userOneId" FROM friends WHERE "userTwoId" = $1
       )
       SELECT ${LIVE_LIST_COLUMNS} FROM games
       WHERE status = 'in_progress'
         AND ("whiteId" IN (SELECT id FROM friend_ids) OR "blackId" IN (SELECT id FROM friend_ids))
         AND "whiteId" <> $1 AND "blackId" <> $1
       ORDER BY "createdAt" DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows;
  },

  /** Games in progress with the highest average rating (ratings at game start). */
  async findTopLive(db: Queryable, limit: number): Promise<LiveGameListRow[]> {
    const { rows } = await db.query<LiveGameListRow>(
      `SELECT ${LIVE_LIST_COLUMNS} FROM games
       WHERE status = 'in_progress'
       ORDER BY ("whiteRating" + "blackRating") DESC, "createdAt" DESC
       LIMIT $1`,
      [limit]
    );
    return rows;
  },

  /**
   * One page of a user's games, newest first, bot games included. Aborted
   * games are hidden. Without pgn and fen: the history list doesn't show
   * them, and they are most of a row's size.
   *
   * Written as two scans, one per color, each walking its (player,
   * createdAt DESC) index and stopping after offset + limit rows. A single
   * WHERE "whiteId" = $1 OR "blackId" = $1 can't be read in index order, so
   * it would fetch and sort every game the user ever played.
   */
  async findPageByUserId(db: Queryable, userId: number, limit: number, offset: number): Promise<GameListRow[]> {
    const side = (column: string, extra = "") => `(
        SELECT ${GAME_LIST_COLUMNS} FROM games
        WHERE "${column}" = $1 ${extra} AND result IS DISTINCT FROM 'aborted'
        ORDER BY "createdAt" DESC, id DESC LIMIT $2)`;
    const { rows } = await db.query<GameListRow>(
      `SELECT * FROM (
         ${side("whiteId")}
         UNION ALL
         ${side("blackId", `AND "whiteId" IS DISTINCT FROM $1`)}
       ) page
       ORDER BY "createdAt" DESC, id DESC
       LIMIT $3 OFFSET $4`,
      [userId, offset + limit, limit, offset]
    );
    return rows;
  },

  /**
   * What goes with a history page beyond its rows: for each of these games,
   * the review `viewerId` saved for it (migration 049), and its PGN when
   * `moves` is set. One lookup by primary key per game; nothing is read
   * when there are no games.
   */
  async findListExtras(
    db: Queryable,
    gameIds: readonly number[],
    viewerId: number,
    moves: boolean
  ): Promise<Map<number, { whiteAccuracy: number | null; blackAccuracy: number | null; reviewed: boolean; pgn: string | null }>> {
    if (gameIds.length === 0) return new Map();
    const { rows } = await db.query<{
      id: number;
      whiteAccuracy: number | null;
      blackAccuracy: number | null;
      reviewed: boolean;
      pgn: string | null;
    }>(
      `SELECT g.id, r."whiteAccuracy", r."blackAccuracy", r."gameId" IS NOT NULL AS reviewed,
         CASE WHEN $3 THEN g.pgn END AS pgn
       FROM games g LEFT JOIN game_reviews r ON r."gameId" = g.id AND r."userId" = $2
       WHERE g.id = ANY($1::int[]) AND ($3 OR r."gameId" IS NOT NULL)`,
      [gameIds, viewerId, moves]
    );
    return new Map(rows.map(({ id, ...extras }) => [id, extras]));
  },

  /**
   * Saves what `userId`'s review of a game came to, replacing an earlier
   * one. False if the game isn't one they played, or isn't over.
   */
  async saveReview(
    db: Queryable,
    userId: number,
    gameId: number,
    accuracy: { white: number | null; black: number | null }
  ): Promise<boolean> {
    const { rowCount } = await db.query(
      `INSERT INTO game_reviews ("userId", "gameId", "whiteAccuracy", "blackAccuracy")
       SELECT $1, id, $3, $4 FROM games
       WHERE id = $2 AND status = 'finished' AND ("whiteId" = $1 OR "blackId" = $1)
       ON CONFLICT ("userId", "gameId") DO UPDATE SET
         "whiteAccuracy" = EXCLUDED."whiteAccuracy", "blackAccuracy" = EXCLUDED."blackAccuracy",
         "updatedAt" = now()`,
      [userId, gameId, accuracy.white, accuracy.black]
    );
    return (rowCount ?? 0) > 0;
  },

  /**
   * A page of the user's history with filters (gameHistory.ts): like
   * findPageByUserId, one side at a time, newest first, until it has
   * offset + limit matches. Not index-only (the list's columns aren't all
   * in games_{white,black}_history_idx): a rare filter reads the player's
   * games from the table until the page is full. The count below is the
   * part the index covers.
   */
  async findFilteredPageByUserId(
    db: Queryable,
    userId: number,
    filters: GameHistoryFilters,
    limit: number,
    offset: number
  ): Promise<GameListRow[]> {
    const params: unknown[] = [userId, offset + limit, limit, offset];
    const sides = (["white", "black"] as const)
      .map((side) => historySideWhere(side, filters, params))
      .filter((where): where is string => where !== null)
      .map(
        (where) => `(SELECT ${GAME_LIST_COLUMNS} FROM games WHERE ${where}
           ORDER BY "createdAt" DESC, id DESC LIMIT $2)`
      );
    const { rows } = await db.query<GameListRow>(
      `SELECT * FROM (${sides.join(" UNION ALL ")}) page
       ORDER BY "createdAt" DESC, id DESC
       LIMIT $3 OFFSET $4`,
      params
    );
    return rows;
  },

  /**
   * How many games match the filters: an index-only count over the user's
   * entries in games_{white,black}_history_idx (migration 044), however
   * long the history (about 6 ms for 60,000 games).
   */
  async countFilteredByUserId(db: Queryable, userId: number, filters: GameHistoryFilters): Promise<number> {
    const params: unknown[] = [userId];
    const sides = (["white", "black"] as const)
      .map((side) => historySideWhere(side, filters, params))
      .filter((where): where is string => where !== null)
      .map((where) => `(SELECT COUNT(*) FROM games WHERE ${where})`);
    const { rows } = await db.query<{ n: string }>(`SELECT ${sides.join(" + ")} AS n`, params);
    return Number(rows[0]?.n ?? 0);
  },

  /**
   * Games findPageByUserId can return: the user's finished, listed games,
   * kept as a counter on their row (migration 030, maintained by finishGame
   * and saveBotGame), plus the ones in progress (none or one; each side uses
   * its partial index on games in progress). Never reads the history itself.
   */
  async countByUserId(db: Queryable, userId: number): Promise<number> {
    const { rows } = await db.query<{ n: number }>(
      `SELECT u."listedGames" + (
           SELECT COUNT(*) FROM games
           WHERE status = 'in_progress' AND ("whiteId" = u.id OR "blackId" = u.id)
         )::int AS n
       FROM users u WHERE u.id = $1`,
      [userId]
    );
    return Number(rows[0]?.n ?? 0);
  },
};
