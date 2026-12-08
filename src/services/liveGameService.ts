import type { FastifyInstance } from "fastify";
import type { Chess } from "chess.js";
import type { TxClient } from "../db.js";
import { isLiveGame, type LiveGame, type RatingChanges } from "../models/Game.js";
import { getTimeControl } from "../models/common.js";
import { gameRepository, saveMoveStatement, type SavedMove } from "../repositories/gameRepository.js";
import {
  applyMoveTo,
  takebackPlies,
  timeoutOutcome,
  undoMoves,
  type MoveInput,
  type Outcome,
  winFor,
} from "../game/engine.js";
import {
  activeColor,
  addTime,
  afterMove,
  chargeMove,
  deadline,
  GIVE_TIME_MS,
  isClockRunning,
  isFlagged,
  LAG_SLACK_MS,
  pausedDeadline,
  remainingAt,
  resumeShift,
  type ClockState,
  type MoveTiming,
} from "../game/clock.js";
import { STARTING_FEN } from "../game/engine.js";
import { bothPlayersMoved, colorOf, finishGame, notAPlayer, opponentOf, tournamentGame } from "./gameService.js";
import { RematchService } from "./rematchService.js";
import { openingSummary } from "../game/openings.js";
import { AppError } from "../errors/AppError.js";
import { activeGameMessage, topics, type RealtimeHub } from "../realtime/hub.js";
import { invalidateStats } from "./statsService.js";
import { PositionCache } from "../game/positionCache.js";
import { KeyedThrottle } from "../utils/keyedThrottle.js";
import { DeadlineTimers } from "./deadlineTimers.js";
import type { DroppedChallenge } from "./challengeService.js";
import {
  inActiveTimedMatch,
  isTimedMatch,
  recordSeriesResult,
  seriesRepository,
  timedMatchError,
  type SeriesSummary,
} from "./seriesService.js";
import {
  lockTournamentPlayers,
  recordTournamentResult,
  type TournamentGameResult,
} from "./tournamentService.js";

/** What a game transaction does once it has committed. */
export interface TxEffects {
  /** Messages to publish */
  out: { topic: string; message: object }[];
  /** Players whose cached stats are now stale */
  staleStats: number[];
  /** Games that ended */
  ended: number[];
  /** Games whose deadline was set or moved */
  deadlines: { gameId: number; at: Date | null }[];
  /** Positions to cache for the next move (see PositionCache) */
  positions: { gameId: number; chess: Chess; pgn: string; ply: number }[];
  /** Tournaments whose standings a finished game changed, with the game's two players */
  tournaments: { id: number; userIds: number[] }[];
  /** Timed matches that go on after a game ended: their next game starts in a moment */
  timedMatches: { id: number; endsAt: Date | null }[];
  /** Open challenges deleted because their players went into a game: the other side hears they're gone */
  droppedChallenges: DroppedChallenge[];
  /** The players who went into that game (a rematch) */
  startedPlayers: number[];
  /** Games whose pause for a shutdown this transaction ended (see resumeLocked) */
  resumed: LiveGame[];
  /**
   * The transaction's last statement, sent in the same simple query as
   * COMMIT to save a round trip. Only for a statement nothing else follows
   * (see saveMoveStatement).
   */
  finalStatement?: string;
}

/**
 * LiveGameService's transaction runner (see run): locks the game, runs `fn`
 * and, once it has committed, carries out its effects.
 */
export type GameTransaction = (
  gameId: number,
  fn: (tx: TxClient, game: LiveGame, fx: TxEffects) => Promise<void>
) => Promise<void>;

/** How a move was timed: see LiveGameService.move. */
export interface LiveMoveTiming {
  receivedAt?: number;
  thinkMs?: number | undefined;
  ply?: number | undefined;
  /** The round trip the server measured to the mover (see RttProbe), if any */
  measuredRttMs?: number | undefined;
  /** What went into measuredRttMs, only for the lag log */
  rttSources?: { pingMs: number | undefined; tcpMs: number | undefined } | undefined;
}

/** A player's socket on this instance, as LiveGameService tracks it (see attachPlayer). */
export interface PlayerSocketHandle {
  /** The player whose socket this is, and the other player of the game */
  userId: number;
  opponentId: number;
  /** The game's starting clock in seconds (see claimAfterMs) */
  time: number;
  /** Stops per-socket work (the RTT probe) once the game is over */
  stop(): void;
}

/**
 * Claimed delay beyond what the server can measure that gets a log line
 * (at most every LAG_LOG_EVERY_PLIES per player and game), to tune the lag
 * constants in clock.ts and spot accounts that keep claiming it. So does
 * delay forgiven beyond what the TCP round trip backs: a client answering
 * pings late claims no more than it made the server measure.
 */
const LAG_LOG_EXCESS_MS = 300;
const LAG_LOG_EVERY_PLIES = 40;

/**
 * A game's spectator count goes out at most once per this long, the latest
 * count at the end of the window, so a crowd joining and leaving doesn't
 * send everyone a message per change.
 */
const SPECTATOR_COUNT_EVERY_MS = 2_000;

/**
 * How long the clock sweep keeps running, with no timer armed here, after
 * a failed read of the live games' deadlines (see armLiveDeadlines).
 */
const UNREAD_DEADLINES_SWEEP_MS = 5 * 60_000;

function clockOf(game: LiveGame): ClockState {
  return {
    whiteMs: game.whiteTimeLeftMs ?? (game.whiteTime ?? game.time) * 1000,
    blackMs: game.blackTimeLeftMs ?? (game.blackTime ?? game.time) * 1000,
    lastMoveAt: (game.lastMoveAt ?? game.createdAt).getTime(),
    ply: game.numMoves,
    startPly: game.startPly,
    whiteLagBudgetMs: game.whiteLagBudgetMs,
    blackLagBudgetMs: game.blackLagBudgetMs,
  };
}

/** Redis set of the sockets watching a game (not its players); see RealtimeHub.addMembership. */
export const spectatorsKey = (gameId: number) => `spectators:game:${gameId}`;

/**
 * Redis set of the players' sockets on a game in progress (see
 * RealtimeHub.addMembership): who of the two is at the board right now.
 */
export const playersKey = (gameId: number) => `players:game:${gameId}`;
/** When a player's last socket on a game in progress closed (ms), until they come back */
const goneKey = (gameId: number, userId: number) => `gone:game:${gameId}:${userId}`;
/**
 * Counts the changes to a game's gone marks. A mark is written or removed in
 * the same Redis transaction as the count goes up, so the numbers order the
 * changes as they happened, whichever server made them and whenever its
 * message arrives: clients keep the change with the highest number.
 */
const connectionSeqKey = (gameId: number) => `gone:game:${gameId}:seq`;
/** Longer than any game stays in progress with a player away (their clock runs) */
const GONE_TTL_MS = 6 * 60 * 60_000;

/**
 * How long a player must have been away from a game before the opponent may
 * claim the win (LiveGameService.claimWin), by the game's starting clock in
 * seconds: enough for a reload or a dropped connection to come back in any
 * time control, short enough that nobody sits through an opponent's whole
 * clock.
 */
export function claimAfterMs(time: number): number {
  switch (getTimeControl(time)) {
    case "bullet":
      return 15_000;
    case "blitz":
      return 30_000;
    case "rapid":
      return 60_000;
  }
}

/** A player's connection to a game changing, as sent to everyone on the game. */
const playerConnectionMessage = (data: {
  userId: number;
  connected: boolean;
  /** The change's number in the game (connectionSeqKey): a client drops one older than the last it took */
  seq: number;
  /** For a player who left: how long ago, and how long from leaving until the win can be claimed */
  goneForMs?: number;
  claimAfterMs?: number;
}) => ({ type: "player_connection", data });

const notFound = () => new AppError("Game not found", "GAME_NOT_FOUND", 404);
const claimTooEarly = () =>
  new AppError("Your opponent hasn't been away long enough yet", "CLAIM_TOO_EARLY", 409);
const opponentConnected = () => new AppError("Your opponent is back at the board", "OPPONENT_CONNECTED", 409);
const gameOver = () => new AppError("The game is over", "GAME_OVER", 409);
// Bot games are played in the browser and stored once finished; there is
// nothing live about them (no moves, clock or rematch here)
const botGame = () => new AppError("This game was played against the computer", "BOT_GAME", 409);
const takebackNotAllowed = () =>
  new AppError("There is no move of yours to take back yet", "TAKEBACK_NOT_ALLOWED", 409);
const drawDeclined = () =>
  new AppError("Your draw offer was declined; you can offer again after your next move", "DRAW_DECLINED", 409);
const drawTooEarly = () =>
  new AppError("A draw can be agreed once both players have moved", "DRAW_TOO_EARLY", 409);

/**
 * All live-game rules. The server owns the position, the clock and the
 * result; clients only send intents (a move, resign, offer draw...).
 *
 * Every action runs in a transaction that starts by locking the game row, so
 * actions on one game are serialized across all server instances. Messages
 * are published only after the transaction commits.
 *
 * Rematches (RematchService) run in the same transactions, through `run`;
 * the per-game deadline timers are a DeadlineTimers.
 */
export class LiveGameService {
  constructor(
    private fastify: FastifyInstance,
    private hub: RealtimeHub
  ) {
    this.rematches = new RematchService(hub, (gameId, fn) => this.run(gameId, fn), fastify.log);
    this.deadlines = new DeadlineTimers((gameId) => this.resolveDeadline(gameId), fastify.log);
  }

  /** Rematches of finished games, run in the finished game's transaction */
  private readonly rematches: RematchService;

  /** Parsed positions of live games, so a move doesn't replay the game */
  private positions = new PositionCache();
  /** One timer per live game this instance knows about, set for its deadline */
  private readonly deadlines: DeadlineTimers;
  /** Set while the startup read of live deadlines hasn't succeeded (see armLiveDeadlines) */
  private liveDeadlinesUnread = false;
  /** Until when the clock sweep runs regardless (see needsClockSweep) */
  private sweepUntil = 0;
  /** Players' sockets on this instance, by game: the games to pause on shutdown */
  private playerSockets = new Map<number, Set<PlayerSocketHandle>>();
  /** Set by pauseForShutdown: games stay paused, whatever happens until the process exits */
  private shuttingDown = false;
  /** Games paused before this moment were paused by a server that is gone (see resumePausedGames) */
  private readonly startedAt = Date.now();
  /** Per game and player, the ply of the last lag log line (see LAG_LOG_EXCESS_MS) */
  private lagLogged = new Map<string, number>();
  /** Per game, the spectator-count throttle (see SPECTATOR_COUNT_EVERY_MS) */
  private spectatorThrottle = new KeyedThrottle<number>(SPECTATOR_COUNT_EVERY_MS, (gameId) => {
    void this.sendSpectatorCount(gameId);
  });

  private async run(
    gameId: number,
    fn: (tx: TxClient, game: LiveGame, fx: TxEffects) => Promise<void>,
    /** `arrivingUserId`: the player whose (re)connect this is; they aren't marked away if it resumes the game */
    options: { arrivingUserId?: number } = {}
  ) {
    const fx: TxEffects = {
      out: [],
      staleStats: [],
      ended: [],
      deadlines: [],
      positions: [],
      tournaments: [],
      timedMatches: [],
      droppedChallenges: [],
      startedPlayers: [],
      resumed: [],
    };
    if (!Number.isSafeInteger(gameId) || gameId <= 0) throw notFound();
    const tx = await this.fastify.pg.connect();
    let broken = false;
    try {
      const locked = await gameRepository.beginAndLock(tx, gameId);
      if (!locked) throw notFound();
      if (!isLiveGame(locked)) throw botGame();
      // Safety net: whatever the action, a game paused for a shutdown is
      // resumed first, so nothing (a deadline timer, the sweep) can flag it
      // for time the server was down. Not while this server is the one
      // shutting down: its games must stay paused until it is gone.
      const game = locked.pausedAt && locked.status === "in_progress" && !this.shuttingDown
        ? await this.resumeLocked(tx, locked, fx)
        : locked;
      await fn(tx, game, fx);
      // One round trip for the last write and the commit. An error in the
      // statement skips the COMMIT and lands in the catch below.
      await tx.query(fx.finalStatement ? `${fx.finalStatement}; COMMIT` : "COMMIT");
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => {
        broken = true; // don't hand a connection in an unknown state back to the pool
      });
      throw error;
    } finally {
      tx.release(broken);
    }
    // The transaction has committed: from here on nothing may throw, or the
    // client gets an error for an action that actually happened.
    for (const id of fx.ended) this.forgetEnded(id);
    // A move that ends the game also set a new deadline: no timer for it
    for (const { gameId: id, at } of fx.deadlines) {
      if (!fx.ended.includes(id)) this.watchDeadline(id, at);
    }
    for (const { gameId: id, chess, pgn, ply } of fx.positions) {
      if (!fx.ended.includes(id)) this.positions.commit(id, chess, pgn, ply);
    }
    // Before publishing: players refetch their stats as soon as they hear
    // the game ended
    if (fx.staleStats.length > 0) {
      await invalidateStats(this.fastify.redis, fx.staleStats).catch((err) =>
        this.fastify.log.error({ err }, "Failed to clear stats cache")
      );
    }
    // Not one after another: publish() delivers to this instance's sockets
    // before it returns, in call order, and the Redis PUBLISHes all go out
    // on one connection in that same order, so every topic still gets its
    // messages in order while the round trips overlap.
    await Promise.all(
      fx.out.map(({ topic, message }) =>
        this.hub
          .publish(topic, message)
          .catch((err) => this.fastify.log.error({ err, topic }, "Failed to publish game update"))
      )
    );
    // The lobby gets the new standings (throttled; never throws)
    for (const { id, userIds } of fx.tournaments) this.fastify.tournaments.noteChanged(id, userIds);
    for (const { id, endsAt } of fx.timedMatches) this.fastify.series.scheduleNextGame(id, endsAt);
    // Before the caller goes on: a claim right after a resume must see the restarted waits
    for (const game of fx.resumed) {
      if (!fx.ended.includes(game.id)) await this.restartAbsences(game, options.arrivingUserId);
    }
    await Promise.all([
      this.fastify.challenges.notifyDropped(fx.droppedChallenges, fx.startedPlayers),
      ...fx.startedPlayers.map((playerId) => this.fastify.study?.closeUserStudySockets(playerId)),
    ]);
  }

  /**
   * Ends a game's pause (see pauseForShutdown) inside its locked transaction:
   * lastMoveAt and the deadline move forward by resumeShift, and the
   * deadline timer is re-armed once this commits.
   */
  private async resumeLocked(tx: TxClient, game: LiveGame, fx: TxEffects): Promise<LiveGame> {
    const lastMoveAt = clockOf(game).lastMoveAt;
    const shift = resumeShift(
      { pausedAt: game.pausedAt!.getTime(), lastMoveAt, deadlineAt: game.deadlineAt?.getTime() ?? null },
      Date.now()
    );
    const resumed = {
      lastMoveAt: new Date(lastMoveAt + shift),
      deadlineAt: game.deadlineAt && new Date(game.deadlineAt.getTime() + shift),
    };
    await gameRepository.resume(tx, game.id, resumed);
    fx.deadlines.push({ gameId: game.id, at: resumed.deadlineAt });
    fx.resumed.push(game);
    this.fastify.log.info({ gameId: game.id, shiftMs: shift }, "Resumed a paused game");
    return { ...game, ...resumed, pausedAt: null };
  }

  /**
   * Registers a player's socket for a game in progress on this instance (so
   * a shutdown pauses the game; see pauseForShutdown). `handle.stop()` is
   * called when the game ends here. Returns the function to call when the
   * socket closes.
   */
  attachPlayer(gameId: number, handle: PlayerSocketHandle): () => void {
    let set = this.playerSockets.get(gameId);
    if (!set) this.playerSockets.set(gameId, (set = new Set()));
    set.add(handle);
    return () => {
      const current = this.playerSockets.get(gameId);
      if (!current?.delete(handle)) return;
      if (current.size === 0) this.playerSockets.delete(gameId);
    };
  }

  /**
   * Marks a player as away from a game from now, with the change's number.
   * Unless `restart`, a mark already there stands (a second socket closing
   * later, or a second server noticing, doesn't restart the wait): `goneAt`
   * is then the earlier moment, and `marked` false.
   */
  private async markGone(
    gameId: number,
    userId: number,
    { restart = false } = {}
  ): Promise<{ marked: boolean; goneAt: number; seq: number }> {
    const now = Date.now();
    const key = goneKey(gameId, userId);
    const expiration = { type: "PX", value: GONE_TTL_MS } as const;
    const [set, stored, seq] = (await this.fastify.redis
      .multi()
      .set(key, String(now), restart ? { expiration } : { condition: "NX", expiration })
      .get(key)
      .incr(connectionSeqKey(gameId))
      .pExpire(connectionSeqKey(gameId), GONE_TTL_MS)
      .exec()) as unknown as [string | null, string | null, number, unknown];
    const goneAt = Number(stored);
    return { marked: set !== null, goneAt: Number.isFinite(goneAt) ? goneAt : now, seq };
  }

  /** Removes a player's gone mark, with the change's number. `wasGone`: there was one. */
  private async clearGone(gameId: number, userId: number): Promise<{ wasGone: boolean; seq: number }> {
    const [deleted, seq] = (await this.fastify.redis
      .multi()
      .del(goneKey(gameId, userId))
      .incr(connectionSeqKey(gameId))
      .pExpire(connectionSeqKey(gameId), GONE_TTL_MS)
      .exec()) as unknown as [number, number, unknown];
    return { wasGone: deleted > 0, seq };
  }

  /** Tells everyone on the game that a player is away, and since when. */
  private publishGone(gameId: number, userId: number, time: number, mark: { goneAt: number; seq: number }) {
    return this.hub.publish(
      topics.game(gameId),
      playerConnectionMessage({
        userId,
        connected: false,
        seq: mark.seq,
        goneForMs: Math.max(0, Date.now() - mark.goneAt),
        claimAfterMs: claimAfterMs(time),
      })
    );
  }

  /**
   * Whether the player has a socket on the game on this server. Known
   * without Redis, so it holds even when the socket couldn't be added to
   * the players set (Redis failing as they connected).
   */
  private hasSocketHere(gameId: number, userId: number): boolean {
    for (const handle of this.playerSockets.get(gameId) ?? []) {
      if (handle.userId === userId) return true;
    }
    return false;
  }

  private async isAtBoard(gameId: number, userId: number): Promise<boolean> {
    if (this.hasSocketHere(gameId, userId)) return true;
    return (await this.hub.memberUserIds(playersKey(gameId))).includes(userId);
  }

  /**
   * Marks a player as away and tells everyone, unless they turn out to be
   * at the board: one who connected while the mark was being written may
   * have found no mark to remove, so it is looked at again after the write
   * and taken back. (A return that slips in after that second look has a
   * higher number than the mark, so clients keep it whichever message
   * arrives last.) Without `restart` a mark already there stands and
   * nothing is said. True if the player is now newly marked.
   */
  private async noteGone(gameId: number, userId: number, time: number, { restart = false } = {}): Promise<boolean> {
    const mark = await this.markGone(gameId, userId, { restart });
    if (await this.isAtBoard(gameId, userId)) {
      const { wasGone, seq } = await this.clearGone(gameId, userId);
      // A mark from before this call, on a player who is here: the others
      // were told they left and never that they came back
      if (!mark.marked && wasGone) {
        await this.hub.publish(topics.game(gameId), playerConnectionMessage({ userId, connected: true, seq }));
      }
      return false;
    }
    if (mark.marked) await this.publishGone(gameId, userId, time, mark);
    return mark.marked;
  }

  /**
   * A player's socket on a game in progress has just been added to the
   * game's players set (playersKey): they are at the board. If the others
   * had been told they left, they hear that they are back. Throws if Redis
   * fails: the mark may still be there, and the caller tries again.
   */
  async playerCameBack(gameId: number, userId: number): Promise<void> {
    const { wasGone, seq } = await this.clearGone(gameId, userId);
    if (!wasGone) return;
    await this.hub
      .publish(topics.game(gameId), playerConnectionMessage({ userId, connected: true, seq }))
      .catch((err) => this.fastify.log.error({ err, gameId }, "Failed to publish a player's return"));
  }

  /**
   * A player's socket on a game in progress closed. If it was their last
   * one (another tab keeps them at the board), the moment is recorded and
   * everyone on the game hears it: from then the opponent may claim the win
   * once `claimAfterMs(time)` has passed (see claimWin). `time` is the
   * game's starting clock. Not called when this server shuts down (the hub
   * skips onDetach then): a restart isn't the player leaving; see
   * restartAbsences and noteAbsentPlayers for those. Never throws.
   */
  async playerLeft(gameId: number, userId: number, time: number): Promise<void> {
    try {
      if (await this.isAtBoard(gameId, userId)) return;
      // The game may have ended on another server, which this one hasn't
      // heard yet (forgetEndedGames): leaving a finished game is nothing
      const found = await gameRepository.findDeadline(this.fastify.pg, gameId);
      if (!found || found.status !== "in_progress") return;
      // From now, whatever mark was there: they had a socket until this
      // moment, so an older one was never true (a return that couldn't be
      // recorded)
      await this.noteGone(gameId, userId, time, { restart: true });
    } catch (err) {
      this.fastify.log.error({ err, gameId }, "Failed to note a player leaving");
    }
  }

  /**
   * After a game's pause for a shutdown ended: the wait before a claim
   * starts over, from now, for each player who isn't at the board. The time
   * the server was away must not count towards it, and a player whose
   * socket the old server closed was never marked (the hub skips onDetach
   * on shutdown), so without this one who never returns could not be
   * claimed against at all. `arrivingUserId` is connecting right now (their
   * connect is what resumed the game). Not before both sides have moved:
   * nothing can be claimed yet, and a player who hasn't opened the game
   * hasn't left it. Never throws.
   */
  private async restartAbsences(game: LiveGame, arrivingUserId?: number): Promise<void> {
    if (!bothPlayersMoved(game)) return;
    try {
      for (const userId of [game.whiteId, game.blackId]) {
        if (userId === arrivingUserId) continue;
        await this.noteGone(game.id, userId, game.time, { restart: true });
      }
    } catch (err) {
      this.fastify.log.error({ err, gameId: game.id }, "Failed to restart the players' absences");
    }
  }

  /**
   * Marks players who are gone without a server having seen them leave: a
   * server that crashed takes its sockets with it and runs no onDetach, and
   * its entries in the players set stop counting once its liveness key
   * expires. For each game with one player's socket here and not the
   * other's, the other is looked up; absent and unmarked, in a game where
   * both sides have moved, they are marked away from now and everyone is
   * told. Before that a missing opponent has usually just not opened the
   * game yet (and the first-move deadline deals with one who never does).
   * Games with both players here cost nothing, and the games are only
   * read from the database when one has a player missing. Run by the clock
   * sweep (src/jobs.ts). Never throws.
   */
  async noteAbsentPlayers(): Promise<void> {
    const notHere: { gameId: number; userId: number; time: number }[] = [];
    for (const [gameId, handles] of this.playerSockets) {
      // Every socket here names the game's other player: one check per player missing
      const others = new Map([...handles].map((handle) => [handle.opponentId, handle.time]));
      for (const [userId, time] of others) {
        if (!this.hasSocketHere(gameId, userId)) notHere.push({ gameId, userId, time });
      }
    }
    if (notHere.length === 0) return;
    // All at once: the reads go to Redis together, not one round trip each
    const atBoard = await Promise.all(
      notHere.map(({ gameId, userId }) =>
        this.isAtBoard(gameId, userId).catch((err) => {
          this.fastify.log.error({ err, gameId }, "Failed to check for an absent player");
          return true;
        })
      )
    );
    const missing = notHere.filter((_, i) => !atBoard[i]);
    if (missing.length === 0) return;
    try {
      const started = new Set(
        await gameRepository.findClockRunningIds(this.fastify.pg, [...new Set(missing.map((m) => m.gameId))])
      );
      // One player per game at most (the other's socket is here), so none of these touch the same keys
      await Promise.all(
        missing
          .filter(({ gameId }) => started.has(gameId))
          .map(({ gameId, userId, time }) =>
            this.noteGone(gameId, userId, time).catch((err) =>
              this.fastify.log.error({ err, gameId }, "Failed to note an absent player")
            )
          )
      );
    } catch (err) {
      this.fastify.log.error({ err }, "Failed to note absent players");
    }
  }

  /**
   * The players of a game in progress who are away from it right now, with
   * how long they have been gone, for a client (re)connecting, and the
   * number of the last change this reflects (read with the marks, in one
   * command). A player marked gone who has a socket on the game after all
   * isn't listed.
   */
  async awayPlayers(
    gameId: number,
    playerIds: readonly number[]
  ): Promise<{ away: { userId: number; goneForMs: number }[]; seq: number }> {
    const values = await this.fastify.redis.mGet([
      ...playerIds.map((id) => goneKey(gameId, id)),
      connectionSeqKey(gameId),
    ]);
    const marks = values.slice(0, playerIds.length);
    const seq = Number(values[playerIds.length] ?? 0) || 0;
    if (marks.every((mark) => mark === null)) return { away: [], seq };
    const here = new Set(await this.hub.memberUserIds(playersKey(gameId)));
    const now = Date.now();
    const away = playerIds.flatMap((userId, i) => {
      const goneAt = Number(marks[i]);
      return marks[i] !== null && Number.isFinite(goneAt) && !here.has(userId) && !this.hasSocketHere(gameId, userId)
        ? [{ userId, goneForMs: Math.max(0, now - goneAt) }]
        : [];
    });
    return { away, seq };
  }

  /**
   * Claims the win against an opponent who left the game: they have had no
   * socket on it for claimAfterMs. Only once both sides have moved (before
   * that the game can be aborted, and a player who never shows up loses it
   * to the first-move deadline). A flag that has already fallen decides the
   * game instead.
   *
   * Whether the opponent is away is read under the game's lock, so a move
   * of theirs can't land between that read and the result: they either
   * moved first (and are then seen to be back) or the game is already over
   * when their move arrives. Their being away is refused when:
   * - they have a socket on the game: on this server (known without Redis,
   *   so also when it couldn't be registered there), or on any server by
   *   the players set;
   * - they made the last move after they were marked (a return that was
   *   never recorded): the mark is dropped;
   * - the game is paused for a shutdown, or was until this claim: the wait
   *   starts over when it resumes (restartAbsences);
   * - nobody saw them leave (a crashed server): they are marked now, and
   *   the wait starts.
   */
  async claimWin(gameId: number, userId: number): Promise<void> {
    // A plain read first: nothing is locked for someone who isn't playing
    const found = await gameRepository.findDeadline(this.fastify.pg, gameId);
    if (!found) throw notFound();
    if (found.status !== "in_progress") throw gameOver();
    const opponentId =
      found.whiteId === userId ? found.blackId : found.blackId === userId ? found.whiteId : null;
    if (opponentId === null) throw notAPlayer();
    // Resumed in a transaction of its own, so the restarted waits are in
    // place (run awaits them) before the claim is looked at
    if (found.pausedAt && !this.shuttingDown) await this.run(gameId, async () => {});
    // What a refused claim found out about the opponent's mark. Written once
    // the game's lock is released: only the reads the decision needs wait
    // on Redis with the row locked
    const marks: (() => Promise<unknown>)[] = [];
    try {
      await this.run(gameId, async (tx, game, fx) => {
        if (game.status !== "in_progress") throw gameOver();
        const color = colorOf(game, userId);
        if (!color) throw notAPlayer();
        if (!bothPlayersMoved(game)) {
          throw new AppError("The win can't be claimed before both sides have moved", "CLAIM_NOT_ALLOWED", 409);
        }
        if (game.pausedAt || fx.resumed.length > 0) throw claimTooEarly();
        const now = Date.now();
        if (isPastDeadline(game, now)) {
          await this.endAtDeadline(tx, game, now, fx);
          return;
        }
        const [mark, here] = await Promise.all([
          this.fastify.redis.get(goneKey(gameId, opponentId)),
          this.hub.memberUserIds(playersKey(gameId)),
        ]);
        // A socket on this server counts whether or not Redis knows of it
        if (this.hasSocketHere(gameId, opponentId) || here.includes(opponentId)) {
          // A mark on a player who is here was never taken back: now it is, for everyone
          if (mark !== null) marks.push(() => this.playerCameBack(gameId, opponentId));
          throw opponentConnected();
        }
        if (mark === null) {
          marks.push(() => this.noteGone(gameId, opponentId, game.time));
          throw claimTooEarly();
        }
        const goneAt = Number(mark);
        // The claimer is to move, so the last move was the opponent's
        const opponentMovedSince =
          activeColor(game.numMoves) === color && clockOf(game).lastMoveAt > goneAt;
        if (opponentMovedSince) {
          marks.push(() => this.playerCameBack(gameId, opponentId));
          throw opponentConnected();
        }
        if (!(now - goneAt >= claimAfterMs(game.time))) throw claimTooEarly();
        const clock = remainingAt(clockOf(game), now);
        await this.end(tx, game, { result: winFor(color), reason: "abandonment" }, clock, fx);
      });
    } catch (error) {
      for (const write of marks) await write();
      if (error instanceof AppError && error.code === "OPPONENT_CONNECTED") {
        // The claimer's screen is behind (a message lost): correct it, with
        // the current number so it isn't taken for an old change
        const seq = Number(await this.fastify.redis.get(connectionSeqKey(gameId)).catch(() => null)) || 0;
        await this.hub
          .publish(
            topics.gameUser(gameId, userId),
            playerConnectionMessage({ userId: opponentId, connected: true, seq })
          )
          .catch(() => {});
      }
      throw error;
    }
  }

  /** Games with a player's socket on this instance (for tests and logs). */
  get playedGameIds(): number[] {
    return [...this.playerSockets.keys()];
  }

  /** Drops what this instance keeps for a game that has ended. */
  private forgetGame(gameId: number): void {
    const sockets = this.playerSockets.get(gameId);
    this.playerSockets.delete(gameId);
    for (const handle of sockets ?? []) handle.stop();
    this.lagLogged.delete(`${gameId}:white`);
    this.lagLogged.delete(`${gameId}:black`);
  }

  /** Drops all this instance holds for a game that ended (here or elsewhere). */
  private forgetEnded(gameId: number): void {
    this.positions.drop(gameId);
    this.deadlines.clear(gameId);
    this.forgetGame(gameId);
  }

  /**
   * Forgets the games this instance holds a player's socket or a deadline
   * timer for that have ended on another instance: only the instance whose
   * transaction ends a game forgets it in run, and these would otherwise
   * keep their RTT probes pinging and needsClockSweep true (the database
   * awake) until the sockets close or the timers fire. Run by the clock
   * sweep (src/jobs.ts).
   */
  async forgetEndedGames(): Promise<void> {
    const ids = [...new Set([...this.playerSockets.keys(), ...this.deadlines.gameIds()])];
    if (ids.length === 0) return;
    const { rows } = await this.fastify.pg.query<{ id: number }>(
      `SELECT t.id FROM unnest($1::int[]) AS t(id)
       WHERE NOT EXISTS (SELECT 1 FROM games g WHERE g.id = t.id AND g.status = 'in_progress')`,
      [ids]
    );
    for (const { id } of rows) this.forgetEnded(id);
  }

  /**
   * Pauses, for a shutdown (SIGTERM: a deploy or restart), every game in
   * progress with a player's socket on this instance, in one UPDATE, so the
   * side to move isn't charged the downtime. Must run before the sockets
   * close. From then on this instance never resumes a game.
   *
   * A game resumes (resumeShift: lastMoveAt and the deadline move forward
   * by the pause, at most MAX_PAUSE_MS):
   * - when one of its players connects again (getState), on whichever
   *   instance that is: the usual way, seconds later;
   * - at the next startup (resumePausedGames), for games paused before it;
   * - in any action's transaction (run), as a safety net.
   * Until then a deadline timer or the sweep only decides it once even the
   * longest resume would have passed (pausedDeadline).
   *
   * Overlapping servers: with BACKEND_GENERATION raised (worker/index.ts)
   * the new generation starts while the old one still runs, and the old one
   * pauses its games after the new one has started. Startup only resumes
   * games paused before it started, so those stay paused until their
   * players reconnect to the new servers. The same holds with several
   * instances (BACKEND_INSTANCES): a game's sockets are all on one, which
   * pauses only its own games, and the others leave them paused.
   *
   * A crash, or a kill without SIGTERM, pauses nothing: those games lose the
   * downtime from the clock of the side to move, as before.
   */
  async pauseForShutdown(): Promise<number> {
    this.shuttingDown = true;
    const ids = this.playedGameIds;
    if (ids.length === 0) return 0;
    const paused = await gameRepository.pause(this.fastify.pg, ids, new Date());
    this.fastify.log.info({ paused }, "Paused games for shutdown");
    return paused;
  }

  /**
   * Resumes the games a previous server paused when it shut down (games
   * paused after this one started belong to a server that is still running;
   * see pauseForShutdown). Runs at startup, before the live games' timers are
   * armed (armLiveDeadlines).
   */
  async resumePausedGames(): Promise<void> {
    for (const id of await gameRepository.findPausedIds(this.fastify.pg, new Date(this.startedAt))) {
      // The resume itself is run's safety net
      await this.run(id, async () => {}).catch((err) =>
        this.fastify.log.error({ err, gameId: id }, "Resuming a paused game failed")
      );
    }
  }

  /**
   * Turns on per-game deadline timers (off in tests, which drive the clock
   * by hand). Each live game gets a timer for the moment its clock runs out
   * or its first-move window closes, so the database isn't polled to find
   * them. Arms timers for the games already in progress.
   */
  async startDeadlineTimers(): Promise<void> {
    // On before anything can fail, so a failed startup read never leaves
    // every later watchDeadline a no-op. The resumes arm their own timers.
    this.deadlines.enable();
    // Before the read, so it sees the moved deadlines. A failed resume
    // leaves the game paused: its timer (resolveDeadline) or its players'
    // reconnect resumes it later.
    await this.resumePausedGames().catch((err) =>
      this.fastify.log.error({ err }, "Resuming paused games failed")
    );
    await this.armLiveDeadlines().catch((err) =>
      this.fastify.log.error({ err }, "Reading live game deadlines failed; the clock sweep covers them")
    );
  }

  /**
   * Arms a timer for every live game. If the read fails, the clock sweep
   * runs for a while (needsClockSweep) and retries it (src/jobs.ts), so
   * those games are still decided.
   */
  async armLiveDeadlines(): Promise<void> {
    try {
      const live = await gameRepository.findLiveDeadlines(this.fastify.pg);
      this.liveDeadlinesUnread = false;
      for (const { id, deadlineAt } of live) this.watchDeadline(id, deadlineAt);
    } catch (err) {
      this.liveDeadlinesUnread = true;
      this.sweepUntil = Date.now() + UNREAD_DEADLINES_SWEEP_MS;
      throw err;
    }
  }

  /** True until armLiveDeadlines has read the live games once (after a failed read). */
  get liveDeadlinesPending(): boolean {
    return this.liveDeadlinesUnread;
  }

  /**
   * Whether the clock sweep (src/jobs.ts) has anything to do for this
   * instance: games with a timer here, games with a player's socket here,
   * or a failed startup read of the live games. Nothing of that for an
   * idle tab, so it doesn't keep the database awake.
   */
  get needsClockSweep(): boolean {
    return this.deadlines.size > 0 || this.playerSockets.size > 0 || Date.now() < this.sweepUntil;
  }

  stopDeadlineTimers(): void {
    this.deadlines.stop();
  }

  /** Stops every timer this service holds (app shutdown). */
  stop(): void {
    this.stopDeadlineTimers();
    this.spectatorThrottle.stop();
    for (const id of this.playedGameIds) {
      for (const handle of this.playerSockets.get(id) ?? []) handle.stop();
    }
  }

  /** Live games with a deadline timer on this instance. */
  get watchedGameCount(): number {
    return this.deadlines.size;
  }

  /**
   * (Re)arms the game's deadline timer. Called after every committed change
   * to a deadline, including games created elsewhere (matchmaking,
   * challenges). A timer that fires for a deadline that has since moved
   * (a move made on another instance) finds that out and re-arms.
   */
  watchDeadline(gameId: number, at: Date | null): void {
    this.deadlines.watch(gameId, at);
  }

  /**
   * Full state for a (re)connecting client. A player coming back to a game
   * paused for a shutdown resumes it first (see pauseForShutdown), and an
   * expired clock is resolved. Pending draw offers, takeback requests and
   * rematch offers are between the players, so spectators don't see them.
   */
  async getState(gameId: number, viewerId: number) {
    let game = await gameRepository.findById(this.fastify.pg, gameId);
    if (!game) throw notFound();
    // Bot games aren't opened as live games
    if (!isLiveGame(game)) throw botGame();
    const resume = game.pausedAt !== null && colorOf(game, viewerId) !== null && !this.shuttingDown;
    // Only a game whose deadline has passed needs the locking transaction
    if (resume || isPastDeadline(game, Date.now())) {
      // The resume is run's safety net
      if (resume) await this.run(gameId, async () => {}, { arrivingUserId: viewerId });
      await this.resolveDeadline(gameId);
      game = await gameRepository.findById(this.fastify.pg, gameId);
      if (!game || !isLiveGame(game)) throw notFound();
    }
    const isPlayer = colorOf(game, viewerId) !== null;
    const series =
      game.seriesId !== null ? await seriesRepository.summary(this.fastify.pg, game.seriesId) : null;
    // A game still paused (a spectator's view) shows the clocks as they
    // stood when it was paused
    const now = Date.now();
    const clockAt = game.pausedAt ? Math.min(now, game.pausedAt.getTime()) : now;
    const clock = game.status === "in_progress" ? remainingAt(clockOf(game), clockAt) : null;
    return {
      type: "initial_game_state",
      data: {
        gameId: game.id,
        fen: game.fen ?? STARTING_FEN,
        pgn: game.pgn ?? "",
        whitePlayer: {
          id: game.whiteId,
          username: game.whiteUsername,
          rating: game.whiteRating,
          provisional: game.whiteProvisional,
          avatarUrl: game.whiteAvatarUrl,
        },
        blackPlayer: {
          id: game.blackId,
          username: game.blackUsername,
          rating: game.blackRating,
          provisional: game.blackProvisional,
          avatarUrl: game.blackAvatarUrl,
        },
        time: game.time,
        increment: game.increment,
        // Each side's starting clock when they differ (time odds); null otherwise
        whiteTime: game.whiteTime,
        blackTime: game.blackTime,
        rated: game.rated,
        status: game.status,
        numMoves: game.numMoves,
        isFinished: game.status === "finished",
        clockRunning: bothPlayersMoved(game),
        // A game from an opening: its first startPly moves were played for the players
        opening: openingSummary(game.openingId),
        startPly: game.startPly,
        whiteTimeLeft: clock?.whiteMs ?? game.whiteTimeLeftMs,
        blackTimeLeft: clock?.blackMs ?? game.blackTimeLeftMs,
        drawOfferedBy: isPlayer ? game.drawOfferedBy : null,
        takebackRequestedBy: isPlayer ? game.takebackRequestedBy : null,
        rematchRequestedBy: isPlayer ? game.rematchRequestedBy : null,
        rematchGameId: game.rematchGameId,
        series,
        seriesGame: game.seriesGame,
        // Set for a game an arena tournament paired
        tournamentId: game.tournamentId,
        ...(game.status === "finished" && {
          result: game.result,
          reason: game.endReason,
          winnerId: game.winnerId,
          // An unrated game (time odds) or an aborted one has none, as when it ended
          ...(game.rated && game.result !== "aborted" && {
            ratingChanges: {
              whiteRatingChange: game.whiteRatingChange ?? 0,
              blackRatingChange: game.blackRatingChange ?? 0,
              whiteNewRating: game.whiteRating + (game.whiteRatingChange ?? 0),
              blackNewRating: game.blackRating + (game.blackRatingChange ?? 0),
            },
          }),
        }),
      },
    };
  }

  /** Distinct users watching the game (players aren't counted). */
  async spectatorCount(gameId: number): Promise<number> {
    return this.hub.countMembers(spectatorsKey(gameId));
  }

  /**
   * Tells everyone on the game how many people are watching, at most once
   * per SPECTATOR_COUNT_EVERY_MS: a change within the window goes out at
   * its end, with the count as it is then, so the last change is always
   * sent. `count` is the current count if the caller just read it. Never
   * throws.
   */
  async publishSpectatorCount(gameId: number, count?: number): Promise<void> {
    if (this.spectatorThrottle.hit(gameId)) await this.sendSpectatorCount(gameId, count);
  }

  private async sendSpectatorCount(gameId: number, known?: number): Promise<void> {
    try {
      const count = known ?? (await this.spectatorCount(gameId));
      await this.hub.publish(topics.game(gameId), { type: "spectators", count });
    } catch (err) {
      this.fastify.log.error({ err, gameId }, "Failed to publish spectator count");
    }
  }

  private async end(
    tx: TxClient,
    game: LiveGame,
    outcome: Outcome,
    clock: { whiteMs: number; blackMs: number } | null,
    fx: TxEffects,
    /** The player who never made their first move, when that ended a tournament or timed match game */
    noShowUserId: number | null = null
  ) {
    // The series row is locked before the players' rows (finishGame), the
    // same order a rematch takes them in; recordSeriesResult reuses the row
    const lockedSeries =
      game.seriesId !== null && game.status === "in_progress"
        ? await seriesRepository.lockSummary(tx, game.seriesId)
        : null;
    // So are the players' tournament rows, the order the pairing pass takes
    // them in (TournamentService.pair)
    const tournamentRows = game.status === "in_progress" ? await lockTournamentPlayers(tx, game) : [];
    const timed = lockedSeries !== null && lockedSeries.status === "active" && isTimedMatch(lockedSeries);
    // A tournament or timed match game that ends before both sides have
    // moved (a no-show, or a resignation on move one) still counts there,
    // but it wasn't a game of chess: it changes no ratings
    const played =
      (game.tournamentId !== null || timed) && game.rated && !bothPlayersMoved(game) && game.status === "in_progress"
        ? await gameRepository.makeUnrated(tx, game)
        : game;
    const now = new Date();
    const finished = await finishGame(tx, played, outcome, clock);
    if (!finished) return;
    const series = await recordSeriesResult(tx, game, outcome.result, lockedSeries, { noShowUserId, now });
    if (series && series.matchMinutes !== null && series.status === "active") {
      fx.timedMatches.push({ id: series.id, endsAt: series.endsAt });
    }
    const tournament = await recordTournamentResult(tx, game, outcome.result, tournamentRows, {
      noShowUserId,
      now,
    });
    if (tournament) fx.tournaments.push({ id: tournament.tournamentId, userIds: [game.whiteId, game.blackId] });
    fx.staleStats.push(game.whiteId, game.blackId);
    fx.ended.push(game.id);
    fx.out.push({
      topic: topics.game(game.id),
      message: gameEndedMessage(outcome, finished, series, tournament),
    });
    for (const playerId of [game.whiteId, game.blackId]) {
      fx.out.push({ topic: topics.notifications(playerId), message: activeGameMessage(null) });
    }
  }

  /** The current position, from the cache when it matches the locked row. */
  private position(game: LiveGame) {
    return this.positions.checkout(game.id, game.pgn, game.numMoves);
  }

  /**
   * Plays a move. `receivedAt` is when the move reached this server (taken
   * before any database work, which shouldn't cost the player time),
   * `thinkMs` how long the player's own clock ran, if the client said, and
   * `measuredRttMs` the round trip the server measured to the player, if it
   * has one (see MAX_LAG_COMPENSATION_MS). `ply` is the position the client
   * made the move in, if it said: a move for another position (a takeback
   * accepted while the move was on its way) is rejected rather than played
   * where it lands.
   */
  async move(gameId: number, userId: number, input: MoveInput, timing: LiveMoveTiming = {}): Promise<void> {
    let rejected: { reason: string; fen: string; pgn: string } | null = null;

    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      const color = colorOf(game, userId);
      if (!color) throw notAPlayer();

      const state = clockOf(game);
      // Never before the previous move (whose time may have been taken later)
      const now = Math.max(timing.receivedAt ?? Date.now(), state.lastMoveAt);
      const moveTiming: MoveTiming = { thinkMs: timing.thinkMs, measuredRttMs: timing.measuredRttMs };
      if (activeColor(state.ply) !== color) {
        rejected = { reason: "Not your turn", fen: game.fen ?? "", pgn: game.pgn ?? "" };
        return;
      }
      if (timing.ply !== undefined && timing.ply !== game.numMoves) {
        rejected = { reason: "The position changed", fen: game.fen ?? "", pgn: game.pgn ?? "" };
        return;
      }
      // A first move that arrives after its deadline doesn't count: the game
      // ends as its timer would have ended it (aborted; in a tournament the
      // late player loses it and is paused, so a move sent in the moment
      // before the timer fires can't turn a no-show into a game that scores
      // nothing)
      if (!isClockRunning(state.ply, state.startPly) && game.deadlineAt && game.deadlineAt.getTime() <= now) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }
      const chess = this.position(game);
      this.noteLag(game, userId, state, now, timing);
      if (isFlagged(state, now, moveTiming)) {
        await this.end(tx, game, timeoutOutcome(chess, color), remainingAt(state, now), fx);
        return;
      }

      const result = applyMoveTo(chess, game.pgn ?? "", game.numMoves, input);
      if (!result.ok) {
        // An illegal move leaves the position as it was
        fx.positions.push({ gameId, chess, pgn: game.pgn ?? "", ply: game.numMoves });
        rejected = { reason: result.reason, fen: game.fen ?? "", pgn: game.pgn ?? "" };
        return;
      }

      // The opponent's clock starts now, as the move is stored, not when it
      // arrived: they can't answer a move before they have it (see afterMove)
      const clock = afterMove(state, now, game.increment * 1000, moveTiming, Date.now());
      // Moving declines the opponent's pending draw offer
      const drawOfferedBy = game.drawOfferedBy === userId ? userId : null;
      const deadlineAt = new Date(deadline(clock));
      const update: SavedMove = {
        fen: result.fen,
        pgn: result.pgn,
        numMoves: result.ply,
        whiteTimeLeftMs: clock.whiteMs,
        blackTimeLeftMs: clock.blackMs,
        lastMoveAt: new Date(clock.lastMoveAt),
        deadlineAt,
        drawOfferedBy,
        // A player whose offer was declined may offer again once they've moved
        drawDeclinedFor: game.drawDeclinedFor === userId ? null : game.drawDeclinedFor,
        whiteLagBudgetMs: clock.whiteLagBudgetMs ?? game.whiteLagBudgetMs,
        blackLagBudgetMs: clock.blackLagBudgetMs ?? game.blackLagBudgetMs,
        moverClockMs: color === "white" ? clock.whiteMs : clock.blackMs,
      };
      // A game-ending move has more to write; any other goes out with COMMIT
      if (result.outcome) await gameRepository.saveMove(tx, gameId, update);
      else fx.finalStatement = saveMoveStatement(tx, gameId, update);
      // Kept for the next move once this commits, before the move goes out
      // (a game that ended drops it: see run)
      fx.positions.push({ gameId, chess, pgn: result.pgn, ply: result.ply });
      fx.deadlines.push({ gameId, at: deadlineAt });

      fx.out.push({
        topic: topics.game(gameId),
        message: {
          type: "move",
          move: result.move,
          // No PGN: it grows with every move and the client already has the
          // moves. A client whose board doesn't end up at this FEN asks for
          // the full state ("sync").
          fen: result.fen,
          userId,
          moveNumber: result.ply,
          clockRunning: isClockRunning(clock.ply, clock.startPly),
          whiteTimeLeft: clock.whiteMs,
          blackTimeLeft: clock.blackMs,
        },
      });

      if (result.outcome) {
        const updated = { ...game, numMoves: result.ply, drawOfferedBy };
        await this.end(tx, updated, result.outcome, clock, fx);
      }
    });

    if (rejected) {
      const r = rejected as { reason: string; fen: string; pgn: string };
      await this.hub.publish(topics.gameUser(gameId, userId), {
        type: "move_rejected",
        message: r.reason,
        fen: r.fen,
        pgn: r.pgn,
      });
    }
  }

  /**
   * Logs a move that claims much more network delay than the server
   * measured, or is forgiven much more than the TCP round trip Cloudflare
   * measured backs (LAG_LOG_EXCESS_MS), at most once per LAG_LOG_EVERY_PLIES
   * for each player of a game.
   */
  private noteLag(game: LiveGame, userId: number, state: ClockState, now: number, timing: LiveMoveTiming): void {
    const charge = chargeMove(state, now, { thinkMs: timing.thinkMs, measuredRttMs: timing.measuredRttMs });
    const tcpMs = timing.rttSources?.tcpMs;
    const overTcp = tcpMs !== undefined && charge.forgivenMs - (tcpMs + LAG_SLACK_MS) > LAG_LOG_EXCESS_MS;
    if (charge.claimedLagMs - charge.freeMs <= LAG_LOG_EXCESS_MS && !overTcp) return;
    const key = `${game.id}:${activeColor(state.ply)}`;
    const last = this.lagLogged.get(key);
    if (last !== undefined && state.ply - last < LAG_LOG_EVERY_PLIES) return;
    // Entries are dropped when a game ends here; this bounds the ones for
    // games that ended elsewhere
    if (this.lagLogged.size >= 10_000) this.lagLogged.clear();
    this.lagLogged.set(key, state.ply);
    this.fastify.log.info(
      {
        gameId: game.id,
        userId,
        ply: state.ply,
        claimedMs: charge.claimedLagMs,
        measuredMs: timing.measuredRttMs ?? null,
        pingMs: timing.rttSources?.pingMs ?? null,
        tcpMs: tcpMs ?? null,
        forgivenMs: charge.forgivenMs,
        lagBudgetMs: charge.lagBudgetMs,
      },
      charge.claimedLagMs - charge.freeMs > LAG_LOG_EXCESS_MS
        ? "Move claims more network delay than measured"
        : "Move forgiven more network delay than the TCP round trip backs"
    );
  }

  async resign(gameId: number, userId: number): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      const color = colorOf(game, userId);
      if (!color) throw notAPlayer();
      const now = Date.now();
      // A flag that has already fallen decides the game, not a later resignation
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }
      // Before both players have moved there is no game to give up yet:
      // resigning one aborts it. Not a tournament or series game, which
      // counts there from the start (see end)
      if (!bothPlayersMoved(game) && game.tournamentId === null && game.seriesId === null) {
        await this.end(tx, game, { result: "aborted", reason: "aborted" }, null, fx);
        return;
      }
      const winner = color === "white" ? "black" : "white";
      const clock = remainingAt(clockOf(game), now);
      await this.end(tx, game, { result: winFor(winner), reason: "resignation" }, clock, fx);
    });
  }

  /** Allowed until both players have made their first move. */
  async abort(gameId: number, userId: number): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      if (!colorOf(game, userId)) throw notAPlayer();
      if (game.tournamentId !== null) throw tournamentGame("Aborting");
      if (bothPlayersMoved(game)) {
        throw new AppError("The game can no longer be aborted", "ABORT_NOT_ALLOWED", 409);
      }
      // Every game of a timed match counts: a player who can't play it resigns
      if (await this.inTimedMatch(tx, game)) {
        throw timedMatchError("Games of a timed match can't be aborted. Resign to give the game up.");
      }
      await this.end(tx, game, { result: "aborted", reason: "aborted" }, null, fx);
    });
  }

  async offerDraw(gameId: number, userId: number): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      if (!colorOf(game, userId)) throw notAPlayer();
      const opponentId = opponentOf(game, userId);
      const now = Date.now();
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }
      if (!bothPlayersMoved(game)) throw drawTooEarly();

      // Both players offering means both agree
      if (game.drawOfferedBy === opponentId) {
        const clock = remainingAt(clockOf(game), now);
        await this.end(tx, game, { result: "draw", reason: "draw_agreement" }, clock, fx);
        return;
      }
      if (game.drawOfferedBy === userId) return;
      if (game.drawDeclinedFor === userId) throw drawDeclined();

      await gameRepository.setDrawOffer(tx, gameId, userId);
      fx.out.push({ topic: topics.gameUser(gameId, opponentId), message: { type: "draw_offer" } });
    });
  }

  async respondToDraw(gameId: number, userId: number, accepted: boolean): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      if (!colorOf(game, userId)) throw notAPlayer();
      const now = Date.now();
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }
      const offererId = opponentOf(game, userId);
      // Only the opponent of whoever offered can answer
      if (game.drawOfferedBy !== offererId) {
        throw new AppError("There is no draw offer to answer", "NO_DRAW_OFFER", 409);
      }

      if (accepted) {
        if (!bothPlayersMoved(game)) throw drawTooEarly();
        const clock = remainingAt(clockOf(game), now);
        await this.end(tx, game, { result: "draw", reason: "draw_agreement" }, clock, fx);
      } else {
        // The offerer can't offer again until they have moved (DRAW_DECLINED)
        await gameRepository.declineDraw(tx, gameId, offererId);
        fx.out.push({
          topic: topics.gameUser(gameId, offererId),
          message: { type: "draw_response", accepted: false, userId },
        });
      }
    });
  }

  /**
   * Asks the opponent to take back the user's last move (see takebackPlies).
   * The opponent having asked too means both agree. After a decline the user
   * can't ask again until a move is made (TAKEBACK_DECLINED).
   */
  async requestTakeback(gameId: number, userId: number): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      const color = colorOf(game, userId);
      if (!color) throw notAPlayer();
      if (game.tournamentId !== null) throw tournamentGame("A takeback");
      const opponentId = opponentOf(game, userId);
      const now = Date.now();
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }

      if (game.takebackRequestedBy === opponentId) {
        await this.takeBack(tx, game, opponentId, now, fx);
        return;
      }
      if (game.takebackRequestedBy === userId) return;
      if (game.takebackDeclinedFor === userId) {
        throw new AppError(
          "Your takeback request was declined; you can ask again after the next move",
          "TAKEBACK_DECLINED",
          409
        );
      }
      if (takebackPlies(game.numMoves, color, game.startPly) === null) throw takebackNotAllowed();

      await gameRepository.setTakebackRequest(tx, gameId, userId);
      fx.out.push({ topic: topics.gameUser(gameId, opponentId), message: { type: "takeback_request" } });
    });
  }

  async respondToTakeback(gameId: number, userId: number, accepted: boolean): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      if (!colorOf(game, userId)) throw notAPlayer();
      const now = Date.now();
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }
      const requesterId = opponentOf(game, userId);
      // Only the opponent of whoever asked can answer
      if (game.takebackRequestedBy !== requesterId) {
        throw new AppError("There is no takeback request to answer", "NO_TAKEBACK_REQUEST", 409);
      }

      if (accepted) {
        await this.takeBack(tx, game, requesterId, now, fx);
      } else {
        await gameRepository.declineTakeback(tx, gameId, requesterId);
        fx.out.push({
          topic: topics.gameUser(gameId, requesterId),
          message: { type: "takeback_response", accepted: false },
        });
      }
    });
  }

  /**
   * Takes back `requesterId`'s last move, and the opponent's reply if there
   * is one, once both players agree. The side to move is charged their time
   * up to now and both clocks keep what they have left (time spent on the
   * undone moves isn't given back); the clock then runs for whoever is to
   * move in the restored position. Clears a pending draw offer.
   */
  private async takeBack(tx: TxClient, game: LiveGame, requesterId: number, now: number, fx: TxEffects) {
    const state = clockOf(game);
    // A flag that has fallen (but is still within the lag allowance) decides
    // the game, not a takeback
    if (isFlagged(state, now)) {
      await this.endAtDeadline(tx, game, now, fx);
      return;
    }
    // Checked again: the request was valid when made, but is now applied to
    // whatever position the game is in
    const plies = takebackPlies(game.numMoves, colorOf(game, requesterId)!, game.startPly);
    if (plies === null) throw takebackNotAllowed();

    const chess = this.position(game);
    const position = undoMoves(chess, game.numMoves, plies, game.pgn ?? "");
    const at = Math.max(now, state.lastMoveAt);
    const clock: ClockState = { ...remainingAt(state, at), lastMoveAt: at, ply: position.ply, startPly: game.startPly };
    const deadlineAt = new Date(deadline(clock));
    // Nothing follows: it goes out with COMMIT
    fx.finalStatement = saveMoveStatement(tx, game.id, {
      fen: position.fen,
      pgn: position.pgn,
      numMoves: position.ply,
      whiteTimeLeftMs: clock.whiteMs,
      blackTimeLeftMs: clock.blackMs,
      lastMoveAt: new Date(at),
      deadlineAt,
      drawOfferedBy: null,
      drawDeclinedFor: game.drawDeclinedFor,
      whiteLagBudgetMs: game.whiteLagBudgetMs,
      blackLagBudgetMs: game.blackLagBudgetMs,
      truncateClocksTo: position.ply,
    });
    fx.deadlines.push({ gameId: game.id, at: deadlineAt });
    fx.positions.push({ gameId: game.id, chess, pgn: position.pgn, ply: position.ply });
    fx.out.push({
      topic: topics.game(game.id),
      message: {
        type: "takeback",
        // The PGN too (unlike a move): the client drops moves it already has
        fen: position.fen,
        pgn: position.pgn,
        moveNumber: position.ply,
        clockRunning: isClockRunning(clock.ply, clock.startPly),
        whiteTimeLeft: clock.whiteMs,
        blackTimeLeft: clock.blackMs,
      },
    });
  }

  /**
   * Ends the game if its deadline has passed: a flag fall, or a first move
   * that never came (abort). Called by the sweeper, on (re)connect, and when a
   * client reports that a clock hit zero. Safe to call any time.
   */
  async resolveDeadline(gameId: number): Promise<void> {
    // A plain read first: the row lock is only taken for a game that is due,
    // so connects and clock hints don't queue up behind moves
    const due = await gameRepository.findDeadline(this.fastify.pg, gameId);
    // Ended, perhaps on another instance (whose transaction then forgot it
    // there, not here)
    if (!due || due.status !== "in_progress") return this.forgetEnded(gameId);
    if (!due.deadlineAt) return;
    // A paused game is decided only once even the longest resume would have
    // passed its deadline; run resumes it first
    const at = due.pausedAt
      ? new Date(pausedDeadline(due.deadlineAt.getTime(), due.pausedAt.getTime()))
      : due.deadlineAt;
    if (at.getTime() > Date.now()) {
      this.watchDeadline(gameId, at);
      return;
    }

    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress" || !game.deadlineAt) return;
      const now = Date.now();
      if (game.deadlineAt.getTime() > now) {
        fx.deadlines.push({ gameId, at: game.deadlineAt });
        return;
      }

      await this.endAtDeadline(tx, game, now, fx);
    });
  }

  /** Whether the game is part of a timed match that is still being played. */
  private inTimedMatch(tx: TxClient, game: LiveGame): Promise<boolean> {
    return inActiveTimedMatch(tx, game);
  }

  /** Ends a game whose deadline has passed: an abort, or a flag fall. */
  private async endAtDeadline(tx: TxClient, game: LiveGame, now: number, fx: TxEffects) {
    const state = clockOf(game);
    if (!isClockRunning(state.ply, state.startPly)) {
      // A tournament game isn't aborted: whoever didn't show up loses it
      // (unrated, see end) and is paused, so the opponent gets the points
      // and the absent player isn't paired again. Nor is a timed match game:
      // the match's clock doesn't stop for an absent player
      if (game.tournamentId !== null || (await this.inTimedMatch(tx, game))) {
        const absent = activeColor(state.ply);
        await this.end(
          tx,
          game,
          { result: winFor(absent === "white" ? "black" : "white"), reason: "timeout" },
          null,
          fx,
          absent === "white" ? game.whiteId : game.blackId
        );
        return;
      }
      await this.end(tx, game, { result: "aborted", reason: "aborted" }, null, fx);
      return;
    }
    const flagged = activeColor(state.ply);
    await this.end(tx, game, timeoutOutcome(this.position(game), flagged), remainingAt(state, now), fx);
  }

  /**
   * Adds GIVE_TIME_MS to the opponent's clock, moving their deadline if it's
   * their turn. Everyone on the game is told the new time left. A game whose
   * deadline has already passed ends instead: given time can't undo a flag
   * that has fallen.
   */
  async giveTime(gameId: number, userId: number): Promise<void> {
    await this.run(gameId, async (tx, game, fx) => {
      if (game.status !== "in_progress") throw gameOver();
      const color = colorOf(game, userId);
      if (!color) throw notAPlayer();
      if (game.tournamentId !== null) throw tournamentGame("Giving time");
      const now = Date.now();
      if (isPastDeadline(game, now)) {
        await this.endAtDeadline(tx, game, now, fx);
        return;
      }

      const receiver = color === "white" ? "black" : "white";
      const state = clockOf(game);
      const clock = addTime(state, receiver, GIVE_TIME_MS);
      const before = receiver === "white" ? state.whiteMs : state.blackMs;
      const after = receiver === "white" ? clock.whiteMs : clock.blackMs;
      if (after === before) return; // already at the most a clock can hold

      const deadlineAt = new Date(deadline(clock));
      await gameRepository.saveClock(tx, gameId, {
        whiteTimeLeftMs: clock.whiteMs,
        blackTimeLeftMs: clock.blackMs,
        deadlineAt,
      });
      fx.deadlines.push({ gameId, at: deadlineAt });

      const left = remainingAt(clock, now);
      fx.out.push({
        topic: topics.game(gameId),
        message: {
          type: "time_added",
          userId,
          color: receiver,
          addedMs: after - before,
          whiteTimeLeft: left.whiteMs,
          blackTimeLeft: left.blackMs,
        },
      });
    });
  }

  /**
   * A client's hint that a clock reached zero. Only the players' hints count;
   * anyone else watching is ignored, so spectators can't make the server do
   * work on the game.
   */
  async claimTimeout(gameId: number, userId: number): Promise<void> {
    const due = await gameRepository.findDeadline(this.fastify.pg, gameId);
    if (!due || (due.whiteId !== userId && due.blackId !== userId)) return;
    await this.resolveDeadline(gameId);
  }

  /** Asks for a rematch, or starts it if the opponent has asked too (RematchService). */
  requestRematch(gameId: number, userId: number): Promise<void> {
    return this.rematches.requestRematch(gameId, userId);
  }

  respondToRematch(gameId: number, userId: number, accepted: boolean): Promise<void> {
    return this.rematches.respondToRematch(gameId, userId, accepted);
  }

  cancelRematch(gameId: number, userId: number): Promise<void> {
    return this.rematches.cancelRematch(gameId, userId);
  }
}

function isPastDeadline(game: LiveGame, now: number): boolean {
  return game.status === "in_progress" && game.deadlineAt !== null && game.deadlineAt.getTime() <= now;
}

function gameEndedMessage(
  outcome: Outcome,
  finished: { winnerId: number | null; ratingChanges: RatingChanges | null },
  series: SeriesSummary | null,
  tournament: TournamentGameResult | null = null
) {
  return {
    type: "game_ended",
    winnerId: finished.winnerId,
    result: outcome.result,
    reason: outcome.reason,
    ...(finished.ratingChanges && { ratingChanges: finished.ratingChanges }),
    // The series score after this game
    ...(series && { series }),
    // What the game scored in its tournament
    ...(tournament && { tournament }),
  };
}
