import { randomInt } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { AppError } from "../errors/AppError.js";
import { blocksBetween } from "../repositories/blockRepository.js";
import { gameRepository } from "../repositories/gameRepository.js";
import { PROVISIONAL_COLUMNS } from "../repositories/userRepository.js";
import { getTimeControl, ratingColumns, type PlayerColor, type TimeControl } from "../models/common.js";
import { openingAllowsRating, openingSummary } from "../game/openings.js";
import { newShareToken, SHARE_TOKEN_PATTERN } from "../utils/shareToken.js";
import { withinLimit } from "../utils/rateLimit.js";
import type { RealtimeHub } from "../realtime/hub.js";
import { timeControlLabel } from "./pushService.js";
import { seriesRepository } from "./seriesService.js";
import {
  AlreadyInGameError,
  announceGameStart,
  createGame,
  dequeueSql,
  dropChallengesOf,
  lockPlayers,
  matchCreatedMessages,
  matchFoundData,
} from "./gameService.js";
import type { DroppedChallenge } from "./challengeService.js";
import type { CreateOpenChallengeBody } from "../schemas/openChallengeSchemas.js";

/** Open challenge links remain valid for 24 hours unless accepted or cancelled. */
export const OPEN_CHALLENGE_TTL_MS = 24 * 60 * 60_000;

export type OpenChallengeColor = "white" | "black" | "random";

interface OpenChallengeRow {
  id: number;
  token: string;
  challengerId: number;
  time: number;
  increment: number;
  challengerTime: number | null;
  challengedTime: number | null;
  challengerColor: OpenChallengeColor;
  bestOf: number;
  rated: boolean;
  openingId: string | null;
  matchMinutes: number | null;
  createdAt: Date;
  expiresAt: Date;
}

interface OpenChallengeJoinedRow extends OpenChallengeRow {
  challengerUsername: string;
  challengerAvatarUrl: string | null;
  bulletRating: number;
  blitzRating: number;
  rapidRating: number;
  bulletProvisional: boolean;
  blitzProvisional: boolean;
  rapidProvisional: boolean;
}

export interface OpenChallengeResponse {
  token: string;
  createdAt: Date;
  expiresAt: Date;
  time: number;
  increment: number;
  type: TimeControl;
  challengerTime: number | null;
  challengedTime: number | null;
  /** Challenger's side ("white", "black", or "random") */
  challengerColor: OpenChallengeColor;
  bestOf: number;
  rated: boolean;
  opening: { id: string; eco: string; name: string } | null;
  matchMinutes: number | null;
  challenger: {
    id: number;
    username: string;
    avatarUrl: string | null;
    rating: number;
    provisional: boolean;
    online: boolean;
    inGame: boolean;
  };
}

const PROVISIONAL_FOR_USER = PROVISIONAL_COLUMNS;

const notFound = () =>
  new AppError("This challenge link has expired, been cancelled, or already been accepted.", "OPEN_CHALLENGE_NOT_FOUND", 404);

function ratingForRow(row: OpenChallengeJoinedRow): { rating: number; provisional: boolean } {
  const tc = getTimeControl(row.time);
  if (tc === "bullet") return { rating: row.bulletRating, provisional: row.bulletProvisional };
  if (tc === "blitz") return { rating: row.blitzRating, provisional: row.blitzProvisional };
  return { rating: row.rapidRating, provisional: row.rapidProvisional };
}

/**
 * Shareable open challenge links (/challenge/<token>): any signed-in player
 * with the URL can accept and start a live game immediately without being
 * friends first. One active link per creator.
 */
export class OpenChallengeService {
  constructor(
    private fastify: FastifyInstance,
    private hub: RealtimeHub
  ) {}

  private async toResponse(row: OpenChallengeJoinedRow): Promise<OpenChallengeResponse> {
    const [online, activeGameId] = await Promise.all([
      this.hub.isPresent("notifications", row.challengerId),
      gameRepository.findActiveGameIdForUser(this.fastify.pg, row.challengerId),
    ]);
    const { rating, provisional } = ratingForRow(row);
    return {
      token: row.token,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
      time: row.time,
      increment: row.increment,
      type: getTimeControl(row.time),
      challengerTime: row.challengerTime,
      challengedTime: row.challengedTime,
      challengerColor: row.challengerColor,
      bestOf: row.bestOf,
      rated: row.rated,
      opening: openingSummary(row.openingId),
      matchMinutes: row.matchMinutes,
      challenger: {
        id: row.challengerId,
        username: row.challengerUsername,
        avatarUrl: row.challengerAvatarUrl,
        rating,
        provisional,
        online,
        inGame: activeGameId !== null,
      },
    };
  }

  /** Creates (or replaces) the signed-in user's active open challenge link. */
  async create(userId: number, input: CreateOpenChallengeBody): Promise<OpenChallengeResponse> {
    const allowed = await withinLimit(this.fastify.redis, `open-challenge:create:${userId}`, 30, 60 * 60);
    if (!allowed) {
      throw new AppError("You've created too many challenge links recently. Try again shortly.", "RATE_LIMITED", 429);
    }

    const activeGameId = await gameRepository.findActiveGameIdForUser(this.fastify.pg, userId);
    if (activeGameId !== null) throw new AlreadyInGameError(activeGameId);

    const hasOdds = input.ownTime !== undefined && input.opponentTime !== undefined;
    const time = hasOdds ? Math.max(input.ownTime!, input.opponentTime!) : input.time;
    const openingId = input.openingId ?? null;
    const matchMinutes = input.matchMinutes ?? null;
    const rated =
      !hasOdds && openingAllowsRating(openingId, { bestOf: input.bestOf, matchMinutes }) && input.rated;
    const token = newShareToken();
    const expiresAt = new Date(Date.now() + OPEN_CHALLENGE_TTL_MS);

    const { rows } = await this.fastify.pg.query<OpenChallengeJoinedRow>(
      `WITH saved AS (
         INSERT INTO open_challenges (
           token, "challengerId", time, increment, "challengerTime", "challengedTime",
           "challengerColor", "bestOf", rated, "openingId", "matchMinutes", "createdAt", "expiresAt"
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), $12)
         ON CONFLICT ("challengerId") DO UPDATE SET
           token = EXCLUDED.token,
           time = EXCLUDED.time,
           increment = EXCLUDED.increment,
           "challengerTime" = EXCLUDED."challengerTime",
           "challengedTime" = EXCLUDED."challengedTime",
           "challengerColor" = EXCLUDED."challengerColor",
           "bestOf" = EXCLUDED."bestOf",
           rated = EXCLUDED.rated,
           "openingId" = EXCLUDED."openingId",
           "matchMinutes" = EXCLUDED."matchMinutes",
           "createdAt" = now(),
           "expiresAt" = EXCLUDED."expiresAt"
         RETURNING *
       )
       SELECT s.*, u.username AS "challengerUsername", u."avatarUrl" AS "challengerAvatarUrl",
         u."bulletRating", u."blitzRating", u."rapidRating", ${PROVISIONAL_FOR_USER}
       FROM saved s JOIN users u ON u.id = s."challengerId"`,
      [
        token,
        userId,
        time,
        input.increment,
        hasOdds ? input.ownTime! : null,
        hasOdds ? input.opponentTime! : null,
        input.color,
        input.bestOf,
        rated,
        openingId,
        matchMinutes,
        expiresAt,
      ]
    );
    const row = rows[0];
    if (!row) throw new AppError("User not found", "USER_NOT_FOUND", 404);
    return this.toResponse(row);
  }

  /** The signed-in user's currently active open challenge link, or null. */
  async getMine(userId: number): Promise<OpenChallengeResponse | null> {
    const { rows } = await this.fastify.pg.query<OpenChallengeJoinedRow>(
      `SELECT s.*, u.username AS "challengerUsername", u."avatarUrl" AS "challengerAvatarUrl",
         u."bulletRating", u."blitzRating", u."rapidRating", ${PROVISIONAL_FOR_USER}
       FROM open_challenges s
       JOIN users u ON u.id = s."challengerId"
       WHERE s."challengerId" = $1 AND s."expiresAt" > now() AND u."clerkId" IS NOT NULL`,
      [userId]
    );
    const row = rows[0];
    return row ? this.toResponse(row) : null;
  }

  /** Public lookup by token (no sign-in required). */
  async getByToken(token: string): Promise<OpenChallengeResponse | null> {
    if (!SHARE_TOKEN_PATTERN.test(token)) return null;
    const { rows } = await this.fastify.pg.query<OpenChallengeJoinedRow>(
      `SELECT s.*, u.username AS "challengerUsername", u."avatarUrl" AS "challengerAvatarUrl",
         u."bulletRating", u."blitzRating", u."rapidRating", ${PROVISIONAL_FOR_USER}
       FROM open_challenges s
       JOIN users u ON u.id = s."challengerId"
       WHERE s.token = $1 AND s."expiresAt" > now() AND u."clerkId" IS NOT NULL`,
      [token]
    );
    const row = rows[0];
    return row ? this.toResponse(row) : null;
  }

  /** Cancels the signed-in user's open challenge link. */
  async cancel(userId: number, token: string): Promise<boolean> {
    if (!SHARE_TOKEN_PATTERN.test(token)) return false;
    const { rowCount } = await this.fastify.pg.query(
      `DELETE FROM open_challenges WHERE "challengerId" = $1 AND token = $2`,
      [userId, token]
    );
    return (rowCount ?? 0) > 0;
  }

  /**
   * Atomically claims an open challenge link and starts a live game (and
   * optional series/timed match). Respects gameService's strict lock order
   * (matchmaking -> users in id order -> challenges/open_challenges) so it
   * never deadlocks with matchmaking, direct challenges or rematches.
   */
  async accept(acceptorId: number, token: string): Promise<{ gameId: number }> {
    if (!SHARE_TOKEN_PATTERN.test(token)) throw notFound();

    const { rows: preview } = await this.fastify.pg.query<{ challengerId: number }>(
      `SELECT "challengerId" FROM open_challenges WHERE token = $1 AND "expiresAt" > now()`,
      [token]
    );
    const initial = preview[0];
    if (!initial) throw notFound();
    const challengerId = initial.challengerId;
    if (challengerId === acceptorId) {
      throw new AppError("You can't accept your own challenge link", "CANNOT_ACCEPT_OWN_CHALLENGE", 400);
    }

    let dropped: DroppedChallenge[] = [];
    let matchEndsAt: Date | null = null;

    const game = await this.fastify.pg.transact(async (tx) => {
      // Lock order step 1: dequeue both players from matchmaking
      await tx.query(`WITH ${dequeueSql("$1")} SELECT 1`, [[challengerId, acceptorId]]);

      // Lock order step 2: lock both users in ascending id order
      const players = await lockPlayers(tx, [challengerId, acceptorId]);
      if (!players.has(challengerId) || !players.has(acceptorId)) {
        throw notFound();
      }

      // Check blocks between the two players (keep link intact if blocked)
      const blocks = await blocksBetween(tx, challengerId, acceptorId);
      if (blocks.byFirst || blocks.bySecond) throw notFound();

      // Check active live games (keep link intact if either player is busy)
      const [challengerGameId, acceptorGameId] = await Promise.all([
        gameRepository.findActiveGameIdForUser(tx, challengerId),
        gameRepository.findActiveGameIdForUser(tx, acceptorId),
      ]);
      if (acceptorGameId !== null) throw new AlreadyInGameError(acceptorGameId);
      if (challengerGameId !== null) {
        throw new AppError("The challenger is currently in another game", "OPPONENT_UNAVAILABLE", 409);
      }

      // Atomically claim the open challenge link
      const { rows: claimedRows } = await tx.query<OpenChallengeRow>(
        `DELETE FROM open_challenges
         WHERE token = $1 AND "challengerId" = $2 AND "expiresAt" > now()
         RETURNING *`,
        [token, challengerId]
      );
      const challenge = claimedRows[0];
      if (!challenge) throw notFound();

      // Drop acceptor's own open challenge link (if any) and both players' direct challenges
      await tx.query(`DELETE FROM open_challenges WHERE "challengerId" = $1`, [acceptorId]);
      dropped = await dropChallengesOf(tx, [challengerId, acceptorId]);

      const challengerColor: PlayerColor =
        challenge.challengerColor === "random"
          ? randomInt(2) === 0
            ? "white"
            : "black"
          : challenge.challengerColor;
      const challengerIsWhite = challengerColor === "white";
      const odds =
        challenge.challengerTime !== null && challenge.challengedTime !== null
          ? { challengerTime: challenge.challengerTime, challengedTime: challenge.challengedTime }
          : null;

      const series =
        challenge.bestOf > 1 || challenge.matchMinutes !== null
          ? await seriesRepository.create(tx, {
              challengerId,
              challengedId: acceptorId,
              challengerColor,
              bestOf: challenge.bestOf,
              time: challenge.time,
              increment: challenge.increment,
              odds,
              rated: challenge.rated,
              openingId: challenge.openingId,
              matchMinutes: challenge.matchMinutes,
            })
          : null;
      matchEndsAt = series?.endsAt ?? null;

      return createGame(
        tx,
        {
          whiteId: challengerIsWhite ? challengerId : acceptorId,
          blackId: challengerIsWhite ? acceptorId : challengerId,
          time: challenge.time,
          increment: challenge.increment,
          odds: odds && {
            whiteTime: challengerIsWhite ? odds.challengerTime : odds.challengedTime,
            blackTime: challengerIsWhite ? odds.challengedTime : odds.challengerTime,
          },
          rated: challenge.rated,
          openingId: challenge.openingId,
          ...(series && { series: { id: series.id, game: 1 } }),
        },
        { locked: players }
      );
    });

    if (matchEndsAt) this.fastify.series.noteTimedMatch(matchEndsAt);

    await announceGameStart(this.fastify, { games: [game], messages: matchCreatedMessages(game), dropped });

    const data = matchFoundData(game, challengerId);
    void this.fastify.push.notify(
      challengerId,
      {
        title: `${data.opponentUsername} accepted your challenge link`,
        body: `Your ${timeControlLabel(game.time, game.increment)} game has started.`,
        url: `/game/${game.id}`,
        tag: `game-${game.id}`,
      },
      60
    );

    return { gameId: game.id };
  }
}

export { ratingColumns };
