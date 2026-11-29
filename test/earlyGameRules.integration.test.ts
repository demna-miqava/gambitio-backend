import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { FastifyInstance } from "fastify";
import { connect, createUser, integrationEnabled, move, resetDb, startTestApp, type TestSocket } from "./helpers.js";
import { createGame } from "../src/services/gameService.js";

type User = { id: number; clerkId: string };

describe(
  "before both players have moved",
  { skip: !integrationEnabled && "TEST_POSTGRES_URL / TEST_REDIS_URL not set" },
  () => {
    let app: FastifyInstance;
    let baseUrl: string;
    let white: User;
    let black: User;
    const sockets: TestSocket[] = [];

    const open = async (path: string, clerkId: string) => {
      const socket = await connect(baseUrl, path, clerkId);
      sockets.push(socket);
      return socket;
    };
    const newGame = () =>
      app.pg.transact((tx) => createGame(tx, { whiteId: white.id, blackId: black.id, time: 180, increment: 0 }));
    const joinGame = async (gameId: number) => {
      const w = await open(`/game/${gameId}`, white.clerkId);
      const b = await open(`/game/${gameId}`, black.clerkId);
      await w.next("initial_game_state");
      await b.next("initial_game_state");
      return { w, b };
    };
    const gameRow = async (gameId: number) =>
      (
        await app.pg.query(
          `SELECT status, result, "endReason", "winnerId", "drawOfferedBy", "numMoves", rated,
                  "whiteRatingChange", "blackRatingChange"
           FROM games WHERE id = $1`,
          [gameId]
        )
      ).rows[0];
    const players = async () =>
      (await app.pg.query(`SELECT "blitzRating", "blitzRd", "blitzGames", "listedGames" FROM users ORDER BY id`)).rows;
    const codeOf = (action: Promise<unknown>) =>
      action.then(
        () => "allowed",
        (error) => error.code
      );
    /** A game of a series (best of three, or a timed match) between the two, from a challenge */
    const seriesGame = async (terms: object) => {
      const nw = await open("/notifications", white.clerkId);
      const nb = await open("/notifications", black.clerkId);
      nw.send({
        type: "challenge_sent",
        data: { challengedId: black.id, color: "white", time: 180, increment: 0, ...terms },
      });
      const received = await nb.next("challenge_received");
      nb.send({ type: "challenge_accepted", data: { challengerId: white.id, version: received.data.version } });
      return (await nw.next("match_created")).data.gameId as number;
    };

    before(async () => {
      ({ app, baseUrl } = await startTestApp());
    });
    after(async () => {
      await app.close();
    });
    beforeEach(async () => {
      app.series.stop();
      await Promise.all(sockets.splice(0).map((s) => s.close()));
      await resetDb(app);
      white = await createUser(app, "whitey");
      black = await createUser(app, "blacky");
    });

    test("a draw can't be offered, by either side, until each has made a move", async () => {
      const game = await newGame();
      const { w, b } = await joinGame(game.id);

      w.send({ type: "draw_offer" });
      const refused = await w.next("error");
      assert.equal(refused.data.code, "DRAW_TOO_EARLY");
      // The client clears its "Draw offered" by the request the error names
      assert.equal(refused.data.request.type, "draw_offer");
      await b.none("draw_offer", 150);

      w.send(move("e2e4"));
      await b.next("move", (m) => m.move.lan === "e2e4");
      w.send({ type: "draw_offer" });
      assert.equal((await w.next("error")).data.code, "DRAW_TOO_EARLY");
      b.send({ type: "draw_offer" });
      assert.equal((await b.next("error")).data.code, "DRAW_TOO_EARLY");
      assert.deepEqual(
        [(await gameRow(game.id)).status, (await gameRow(game.id)).drawOfferedBy],
        ["in_progress", null]
      );

      // From the second move on it is offered and agreed as ever
      b.send(move("e7e5"));
      await w.next("move", (m) => m.move.lan === "e7e5");
      w.send({ type: "draw_offer" });
      await b.next("draw_offer");
      b.send({ type: "draw_response", accepted: true });
      assert.equal((await w.next("game_ended")).reason, "draw_agreement");
    });

    test("an offer that is already there can't be accepted that early, only declined", async () => {
      const game = await newGame();
      await app.liveGames.move(game.id, white.id, { from: "e2", to: "e4" });
      // Made before offers this early were refused
      await app.pg.query(`UPDATE games SET "drawOfferedBy" = $2 WHERE id = $1`, [game.id, white.id]);

      assert.equal(await codeOf(app.liveGames.respondToDraw(game.id, black.id, true)), "DRAW_TOO_EARLY");
      // Nor by offering back
      assert.equal(await codeOf(app.liveGames.offerDraw(game.id, black.id)), "DRAW_TOO_EARLY");
      assert.equal((await gameRow(game.id)).status, "in_progress");

      await app.liveGames.respondToDraw(game.id, black.id, false);
      assert.deepEqual(
        [(await gameRow(game.id)).status, (await gameRow(game.id)).drawOfferedBy],
        ["in_progress", null]
      );
    });

    test("resigning aborts the game: no result, no rating change, nothing in the history", async () => {
      for (const [plies, resigner] of [
        [0, "white"],
        [0, "black"],
        [1, "white"],
        [1, "black"],
      ] as const) {
        const game = await newGame();
        const { w, b } = await joinGame(game.id);
        if (plies === 1) {
          w.send(move("e2e4"));
          await b.next("move", (m) => m.move.lan === "e2e4");
        }
        const before = await players();

        (resigner === "white" ? w : b).send({ type: "resign" });
        // What an abort sends
        for (const socket of [w, b]) {
          const ended = await socket.next("game_ended");
          assert.deepEqual(
            [ended.result, ended.reason, ended.winnerId, ended.ratingChanges],
            ["aborted", "aborted", null, undefined],
            `${resigner} after ${plies}`
          );
        }
        const row = await gameRow(game.id);
        assert.deepEqual(
          [row.status, row.result, row.endReason, row.winnerId, row.whiteRatingChange, row.blackRatingChange],
          ["finished", "aborted", "aborted", null, 0, 0]
        );
        assert.deepEqual(await players(), before);
        await Promise.all(sockets.splice(0).map((s) => s.close()));
      }
    });

    test("once both have moved a resignation loses the game, rated", async () => {
      const game = await newGame();
      await app.liveGames.move(game.id, white.id, { from: "e2", to: "e4" });
      await app.liveGames.move(game.id, black.id, { from: "e7", to: "e5" });
      await app.liveGames.resign(game.id, white.id);
      const row = await gameRow(game.id);
      assert.deepEqual([row.result, row.endReason, row.winnerId], ["black_win", "resignation", black.id]);
      assert.ok(row.blackRatingChange > 0 && row.whiteRatingChange < 0);
    });

    test("a series game still counts when it is resigned on move one, and has no draw that early either", async () => {
      for (const terms of [{ bestOf: 3 }, { matchMinutes: 15 }]) {
        await resetDb(app);
        white = await createUser(app, "whitey");
        black = await createUser(app, "blacky");
        const gameId = await seriesGame(terms);
        assert.equal(await codeOf(app.liveGames.offerDraw(gameId, white.id)), "DRAW_TOO_EARLY");

        await app.liveGames.resign(gameId, white.id);
        const row = await gameRow(gameId);
        assert.deepEqual(
          [row.result, row.endReason, row.winnerId],
          ["black_win", "resignation", black.id],
          JSON.stringify(terms)
        );
        // A best of three counts half points, a timed match arena points
        const { rows } = await app.pg.query(
          `SELECT "playerOneHalfPoints" + "playerOnePoints" AS one, "playerTwoHalfPoints" + "playerTwoPoints" AS two,
                  "gamesPlayed"
           FROM series`
        );
        assert.deepEqual([rows[0].one, rows[0].two > 0, rows[0].gamesPlayed], [0, true, 1], JSON.stringify(terms));
        app.series.stop();
        await Promise.all(sockets.splice(0).map((s) => s.close()));
      }
    });

    test("a tournament game has no draw that early, and a move-one resignation still scores in it", async () => {
      const { tournament } = await app.tournaments.create(white.id, {
        name: "Friday Blitz",
        time: 180,
        increment: 0,
        minutes: 30,
        startsAt: new Date(),
        rated: true,
        maxPlayers: 100,
      });
      await app.tournaments.join(tournament.id, black.id);
      for (const user of [white, black]) {
        await (await open(`/tournament/${tournament.id}`, user.clerkId)).next("state");
      }
      assert.equal(await app.tournaments.start(tournament.id), "running");
      const [gameId] = await app.tournaments.pair(tournament.id);
      const { rows } = await app.pg.query(`SELECT "whiteId", "blackId" FROM games WHERE id = $1`, [gameId]);
      const { whiteId, blackId } = rows[0];

      assert.equal(await codeOf(app.liveGames.offerDraw(gameId!, whiteId)), "DRAW_TOO_EARLY");
      await app.liveGames.move(gameId!, whiteId, { from: "e2", to: "e4" });
      assert.equal(await codeOf(app.liveGames.offerDraw(gameId!, blackId)), "DRAW_TOO_EARLY");

      await app.liveGames.resign(gameId!, blackId);
      const row = await gameRow(gameId!);
      assert.deepEqual(
        [row.result, row.endReason, row.winnerId, row.rated],
        ["white_win", "resignation", whiteId, false]
      );
      const scores = await app.pg.query(
        `SELECT "userId", score FROM tournament_players WHERE "tournamentId" = $1 ORDER BY score DESC`,
        [tournament.id]
      );
      assert.deepEqual(scores.rows, [
        { userId: whiteId, score: 2 },
        { userId: blackId, score: 0 },
      ]);
    });
  }
);
