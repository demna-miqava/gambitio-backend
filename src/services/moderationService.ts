import type { FastifyInstance } from "fastify";
import type { Queryable } from "../db.js";
import { AppError } from "../errors/AppError.js";
import { topics, type RealtimeHub } from "../realtime/hub.js";
import { friendsUpdatedMessage } from "./friendService.js";
import { withinLimit } from "../utils/rateLimit.js";
import { stripInvisibleText } from "../game/chatText.js";

/** Same values as the CHECK in migrations/028_blocks_and_reports.sql */
export const REPORT_REASONS = ["cheating", "abusive_chat", "unsporting", "offensive_name", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_DETAILS_MAX_LENGTH = 1000;

/**
 * Report details as stored: invisible and control characters removed as in
 * chat (terminal escape sequences included: reports are read in a terminal,
 * scripts/reports.ts), line breaks kept (at most one blank line in a row),
 * other whitespace runs made one space, trimmed. Null when nothing is left.
 */
export function cleanReportDetails(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const text = stripInvisibleText(raw)
    .replace(/\r\n?|[\u000B\u000C\u2028\u2029]/g, "\n")
    .replace(/[^\S\n]+/gu, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) return null;
  // Normalising can lengthen a few characters; the column counts code points
  const chars = [...text];
  return chars.length > REPORT_DETAILS_MAX_LENGTH ? chars.slice(0, REPORT_DETAILS_MAX_LENGTH).join("").trim() : text;
}

/**
 * Text written by players, made safe to print in a terminal: control and
 * invisible characters (which could move the cursor, rewrite earlier lines,
 * change colours or reorder what is shown) are printed as \u{...} escapes.
 * Line breaks stay when `multiline` is set. Reports are cleaned when they
 * are stored; this also covers rows stored before that, and chat excerpts.
 */
export function escapeForTerminal(text: string, { multiline = false } = {}): string {
  return text.replace(
    /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200E\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\uD800-\uDFFF]|[\u{E0000}-\u{E007F}]/gu,
    (char) =>
      multiline && char === "\n" ? char : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`
  );
}

/** Most players one account can have blocked */
const MAX_BLOCKS = 500;
/** Reports one account can file per day, so the queue can't be flooded */
const REPORTS_PER_DAY = { max: 20, windowSeconds: 24 * 60 * 60 };
/** A second report of the same player within this long is refused */
const REPEAT_REPORT_HOURS = 24;
/** Chat messages kept with a report */
const CHAT_EXCERPT_LIMIT = 200;

export interface BlockedUser {
  id: number;
  username: string;
  avatarUrl: string | null;
  blockedAt: Date;
}

/**
 * Blocking and reporting players (migration 028).
 *
 * Who is blocking or reporting always comes from the authenticated request,
 * never from its body.
 */
export class ModerationService {
  constructor(
    private fastify: FastifyInstance,
    private hub: RealtimeHub
  ) {}

  /** The players a user has blocked, most recent first. */
  async listBlocked(userId: number): Promise<BlockedUser[]> {
    const { rows } = await this.fastify.pg.query<BlockedUser>(
      `SELECT u.id, u.username, u."avatarUrl", b."createdAt" AS "blockedAt"
       FROM user_blocks b JOIN users u ON u.id = b."blockedId"
       WHERE b."blockerId" = $1
       ORDER BY b."createdAt" DESC, u.id`,
      [userId]
    );
    return rows;
  }

  /**
   * Blocks a player. Also ends their friendship, withdraws the friend
   * requests, challenges and puzzle duel invites between the two and takes
   * the blocked player out of the blocker's own study rooms, in the same
   * transaction, so nothing from before the block is left to answer.
   * Blocking someone who is already blocked changes nothing.
   */
  async block(blockerId: number, blockedId: number): Promise<void> {
    if (blockerId === blockedId) throw new AppError("You can't block yourself", "SELF_BLOCK", 400);

    const dropped = await this.fastify.pg.transact(async (tx) => {
      // Both players' rows, lowest id first. Sending and accepting friend
      // requests lock them too (FOR SHARE, FriendRepository), so none can
      // land between this block and the deletes below; and two blocks by the
      // same player take turns, so they can't both slip under the limit
      const { rows: players } = await tx.query<{ id: number; live: boolean }>(
        `SELECT id, "clerkId" IS NOT NULL AS live -- not a deleted account
         FROM users WHERE id = ANY($1::int[]) ORDER BY id FOR NO KEY UPDATE`,
        [[blockerId, blockedId]]
      );
      if (!players.some((p) => p.id === blockedId && p.live)) {
        throw new AppError("User not found", "USER_NOT_FOUND", 404);
      }

      const { rows: inserted } = await tx.query(
        `INSERT INTO user_blocks ("blockerId", "blockedId")
         SELECT $1, $2
         WHERE (SELECT COUNT(*) FROM user_blocks WHERE "blockerId" = $1) < $3
            OR EXISTS (SELECT 1 FROM user_blocks WHERE "blockerId" = $1 AND "blockedId" = $2)
         ON CONFLICT DO NOTHING
         RETURNING 1`,
        [blockerId, blockedId, MAX_BLOCKS]
      );
      if (inserted.length === 0) {
        const { rows: existing } = await tx.query(
          `SELECT 1 FROM user_blocks WHERE "blockerId" = $1 AND "blockedId" = $2`,
          [blockerId, blockedId]
        );
        if (existing.length === 0) {
          throw new AppError(
            `You can block up to ${MAX_BLOCKS} players. Unblock someone first.`,
            "BLOCK_LIMIT_REACHED",
            409
          );
        }
      }

      const { rowCount: friendships } = await tx.query(
        `DELETE FROM friends
         WHERE ("userOneId" = $1 AND "userTwoId" = $2) OR ("userOneId" = $2 AND "userTwoId" = $1)`,
        [blockerId, blockedId]
      );
      const { rows: requests } = await tx.query<{ senderId: number }>(
        `DELETE FROM friend_requests
         WHERE ("senderId" = $1 AND "receiverId" = $2) OR ("senderId" = $2 AND "receiverId" = $1)
         RETURNING "senderId"`,
        [blockerId, blockedId]
      );
      const { rows: challenges } = await tx.query<{ challengerId: number; challengedId: number }>(
        // In id order, as every path that drops several challenges (dropChallengesSql)
        `WITH open AS MATERIALIZED (
           SELECT id FROM challenges
           WHERE ("challengerId" = $1 AND "challengedId" = $2) OR ("challengerId" = $2 AND "challengedId" = $1)
           ORDER BY id FOR UPDATE
         )
         DELETE FROM challenges c USING open o WHERE c.id = o.id
         RETURNING c."challengerId", c."challengedId"`,
        [blockerId, blockedId]
      );
      // Table games waiting for one of them to confirm: declined, so the
      // game stays the recorder's alone (src/services/tableGameService.ts)
      const { rows: tableGames } = await tx.query<{ gameId: number; friendId: number; recorderId: number }>(
        `UPDATE table_game_requests SET status = 'declined'
         WHERE status = 'pending'
           AND (("recorderId" = $1 AND "friendId" = $2) OR ("recorderId" = $2 AND "friendId" = $1))
         RETURNING "gameId", "friendId", "recorderId"`,
        [blockerId, blockedId]
      );
      // Puzzle duel invites waiting between the two, closed as the blocker
      // would have: withdrawn if they sent it, declined if they got it
      const { rows: duelInvites } = await tx.query<{ id: number; status: string }>(
        `UPDATE puzzle_duel_invites
         SET status = CASE WHEN "senderId" = $1 THEN 'cancelled' ELSE 'declined' END
         WHERE status = 'pending'
           AND (("senderId" = $1 AND "recipientId" = $2) OR ("senderId" = $2 AND "recipientId" = $1))
         RETURNING id, status`,
        [blockerId, blockedId]
      );
      // The blocked player leaves the study rooms the blocker owns, as if
      // removed by the owner. Rooms someone else owns are left as they are
      const { rows: rooms } = await tx.query<{ roomId: number }>(
        `DELETE FROM study_room_members m USING study_rooms r
         WHERE r.id = m."roomId" AND r."ownerId" = $1 AND m."userId" = $2
         RETURNING m."roomId"`,
        [blockerId, blockedId]
      );
      return { wereFriends: (friendships ?? 0) > 0, requests, challenges, tableGames, duelInvites, rooms };
    });

    // What the blocked player sees is what they would see had the blocker
    // unfriended them, declined or withdrawn: nothing says "blocked"
    const tell = (userId: number, message: object) =>
      this.hub
        .publish(topics.notifications(userId), message)
        .catch((err) => this.fastify.log.error({ err, userId }, "Failed to publish after a block"));
    if (dropped.wereFriends) {
      await tell(blockedId, friendsUpdatedMessage("removed", { id: blockerId }));
    }
    for (const { senderId } of dropped.requests) {
      await tell(
        blockedId,
        friendsUpdatedMessage(senderId === blockedId ? "request_declined" : "request_cancelled", {
          id: blockerId,
        })
      );
    }
    for (const { challengerId, challengedId } of dropped.challenges) {
      await tell(challengedId, { type: "challenge_cancelled", data: { challengerId } });
      // "expired": the sender's waiting state clears without naming a decline
      await tell(challengerId, { type: "challenge_declined", data: { challengedId, reason: "expired" } });
    }
    for (const { gameId, friendId, recorderId } of dropped.tableGames) {
      await this.fastify.tableGames.announce(friendId, recorderId, gameId, false);
    }
    for (const { id, status } of dropped.duelInvites) {
      // As PuzzleDuelService.decline and cancel tell both sides
      const closed = { type: "duel_invite_closed", data: { inviteId: id, status } };
      await tell(blockedId, closed);
      await tell(blockerId, closed);
    }
    for (const { roomId } of dropped.rooms) await this.fastify.study.announceRemoval(roomId, blockedId);
    await this.changed(blockerId);
  }

  /** Unblocking someone who isn't blocked changes nothing. */
  async unblock(blockerId: number, blockedId: number): Promise<void> {
    const { rowCount } = await this.fastify.pg.query(
      `DELETE FROM user_blocks WHERE "blockerId" = $1 AND "blockedId" = $2`,
      [blockerId, blockedId]
    );
    if (rowCount) await this.changed(blockerId);
  }

  /**
   * After a block or unblock: the blocker's other tabs reload their lists,
   * and a game the two are playing opens or closes its chat for both.
   */
  private async changed(blockerId: number): Promise<void> {
    await this.hub
      .publish(topics.notifications(blockerId), { type: "blocks_updated", data: {} })
      .catch((err) => this.fastify.log.error({ err }, "Failed to publish a block change"));
    await this.fastify.gameChat
      .announceStatus(blockerId)
      .catch((err) => this.fastify.log.error({ err }, "Failed to announce chat status after a block"));
  }

  /**
   * Files a report. With a game, both players must have played in it, and
   * its chat is copied onto the report (chat is deleted an hour after the
   * game). With a study room instead (migration 041), the reporter must be
   * in it (and not kept out of it as a player of its live game), and the
   * reported player must be in it too or have written in its chat, which
   * is copied the same way. With a game's spectator chat (migration 045),
   * the reporter mustn't be playing in the game and the reported player must
   * have written in that chat, which is copied. One player can be reported
   * once a day by the same account.
   */
  async report(
    reporterId: number,
    input: {
      reportedId: number;
      reason: ReportReason;
      details?: string | undefined;
      gameId?: number | undefined;
      studyRoomId?: number | undefined;
      spectatorGameId?: number | undefined;
    }
  ): Promise<{ id: number }> {
    const { reportedId, reason, gameId, studyRoomId, spectatorGameId } = input;
    if ([gameId, studyRoomId, spectatorGameId].filter((v) => v !== undefined).length > 1) {
      throw new AppError("A report is about one game, study room or spectator chat", "INVALID_REPORT", 400);
    }
    if (reporterId === reportedId) throw new AppError("You can't report yourself", "SELF_REPORT", 400);
    const details = cleanReportDetails(input.details);

    const { rows: target } = await this.fastify.pg.query(
      `SELECT 1 FROM users WHERE id = $1 AND "clerkId" IS NOT NULL -- not a deleted account`,
      [reportedId]
    );
    if (target.length === 0) throw new AppError("User not found", "USER_NOT_FOUND", 404);

    if (gameId !== undefined) {
      const { rows: game } = await this.fastify.pg.query(
        `SELECT 1 FROM games
         WHERE id = $1 AND (("whiteId" = $2 AND "blackId" = $3) OR ("whiteId" = $3 AND "blackId" = $2))
           -- Table games (migration 040) have no chat or play online to report
           AND NOT "tableGame"`,
        [gameId, reporterId, reportedId]
      );
      if (game.length === 0) {
        throw new AppError("That isn't a game between you and this player", "NOT_YOUR_GAME", 400);
      }
    }

    if (studyRoomId !== undefined && !(await this.fastify.study.canReportFrom(studyRoomId, reporterId, reportedId))) {
      throw new AppError("That isn't a study room you share with this player", "NOT_YOUR_ROOM", 400);
    }

    if (
      spectatorGameId !== undefined &&
      !(await this.fastify.spectatorChat.canReportFrom(spectatorGameId, reporterId, reportedId))
    ) {
      throw new AppError("This player hasn't written in that game's spectator chat", "NOT_IN_SPECTATOR_CHAT", 400);
    }

    const assertNotRepeated = async (db: Queryable) => {
      const { rows: recent } = await db.query(
        `SELECT 1 FROM user_reports
         WHERE "reporterId" = $1 AND "reportedId" = $2
           AND "createdAt" > now() - make_interval(hours => $3)
         LIMIT 1`,
        [reporterId, reportedId, REPEAT_REPORT_HOURS]
      );
      if (recent.length > 0) {
        throw new AppError(
          "You've already reported this player. We'll look into it.",
          "ALREADY_REPORTED",
          409
        );
      }
    };
    // Before the daily count, so a repeat doesn't use it up; and the count
    // (Redis) before the transaction, so no row lock is held while it is asked
    await assertNotRepeated(this.fastify.pg);
    const allowed = await withinLimit(
      this.fastify.redis,
      `reports:${reporterId}`,
      REPORTS_PER_DAY.max,
      REPORTS_PER_DAY.windowSeconds
    );
    if (!allowed) {
      throw new AppError("You've sent a lot of reports today. Try again tomorrow.", "REPORT_RATE_LIMITED", 429);
    }

    return this.fastify.pg.transact(async (tx) => {
      // The reporter's row: two reports of theirs at once are checked one
      // after the other, so a double submit doesn't file the same one twice
      await tx.query(`SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE`, [reporterId]);
      await assertNotRepeated(tx);

      const { rows } = await tx.query<{ id: number }>(
        // The latest messages of the game's chat, the room's, or the game's
        // spectator chat (at most one is given)
        `INSERT INTO user_reports ("reporterId", "reportedId", reason, details, "gameId", "studyRoomId",
           "spectatorGameId", "chatExcerpt")
         VALUES ($1, $2, $3, $4, $5::int, $7::int, $8::int, COALESCE(
           (SELECT jsonb_agg(jsonb_build_object('userId', m."senderId", 'text', m.body, 'at', m."createdAt")
                             ORDER BY m.id)
            FROM (SELECT id, "senderId", body, "createdAt" FROM game_chat_messages
                  WHERE "gameId" = $5::int ORDER BY id DESC LIMIT $6) m),
           (SELECT jsonb_agg(jsonb_build_object('userId', m."senderId", 'text', m.body, 'at', m."createdAt")
                             ORDER BY m.id)
            FROM (SELECT id, "senderId", body, "createdAt" FROM study_chat_messages
                  WHERE "roomId" = $7::int ORDER BY id DESC LIMIT $6) m),
           -- Many people write here, so each message keeps its writer's name too
           (SELECT jsonb_agg(jsonb_build_object('userId', m."senderId", 'username', m.username, 'text', m.body,
                                                'at', m."createdAt") ORDER BY m.id)
            FROM (SELECT c.id, c."senderId", u.username, c.body, c."createdAt"
                  FROM spectator_chat_messages c JOIN users u ON u.id = c."senderId"
                  WHERE c."gameId" = $8::int ORDER BY c.id DESC LIMIT $6) m)))
         RETURNING id`,
        [
          reporterId,
          reportedId,
          reason,
          details,
          gameId ?? null,
          CHAT_EXCERPT_LIMIT,
          studyRoomId ?? null,
          spectatorGameId ?? null,
        ]
      );
      return { id: rows[0]!.id };
    });
  }
}
