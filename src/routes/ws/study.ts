import type { FastifyInstance } from "fastify";
import { wsAuthHook } from "../../middleware/wsAuth.js";
import { topics } from "../../realtime/hub.js";
import { keepAuthenticated, limitedSync, onValidatedMessage, sendError, sendJson } from "../../realtime/socket.js";
import { studyClientMessageSchema } from "../../schemas/wsSchemas.js";
import { AppError } from "../../errors/AppError.js";
import {
  STUDY_FAIR_PLAY_CLOSE_CODE,
  STUDY_FAIR_PLAY_REASON,
  studyPresenceKey,
} from "../../services/studyService.js";

/**
 * A study room's live channel. On connect the member gets the whole room
 * ("study_state"); after that, changes arrive as small messages that each
 * carry the room's new version. A client whose version doesn't follow on
 * from the last one it saw asks for the whole room again ("sync").
 */
export async function studyWebSocketRoute(fastify: FastifyInstance) {
  const { hub, study } = fastify;

  fastify.get<{ Params: { id: string } }>(
    "/study/:id",
    { websocket: true, preValidation: wsAuthHook },
    async (socket, request) => {
      const user = request.wsUser!;
      keepAuthenticated(socket, {
        clerkId: user.clerkId,
        verifyToken: (token) => fastify.authProvider.verifyToken(token),
        log: request.log,
      });

      const roomId = Number(request.params.id);
      if (!Number.isInteger(roomId) || roomId <= 0 || roomId > 2_147_483_647) {
        sendError(socket, "Study room not found", "STUDY_NOT_FOUND");
        socket.close();
        return;
      }

      const sendState = async () => {
        const room = await study.get(roomId, user.id);
        sendJson(socket, {
          type: "study_state",
          ...room,
          present: await study.present(roomId).catch(() => [user.id]),
        });
      };

      // A room can be 400 kB: a client asking for it in a loop gets it at a
      // trickle (see limitedSync)
      const syncState = limitedSync(socket, request.log, sendState);

      // Also keeps out the players of a linked game while it is being played
      // (404 STUDY_NOT_FOUND) and any member currently playing a live game
      // (403 IN_GAME)
      try {
        await study.assertCanAccessRoom(roomId, user.id);
      } catch (error) {
        const code = error instanceof AppError ? error.code : "STUDY_NOT_FOUND";
        sendError(socket, error instanceof AppError ? error.message : "Couldn't open the room", code);
        if (code === "IN_GAME") {
          socket.close(STUDY_FAIR_PLAY_CLOSE_CODE, STUDY_FAIR_PLAY_REASON);
        } else {
          socket.close();
        }
        return;
      }

      // Only a member's messages are read. Anything sent before this point
      // is dropped: the whole room is sent next, and the client goes by that
      onValidatedMessage(socket, studyClientMessageSchema, request.log, async (message) => {
        if (message.type === "sync") return syncState();
        if (message.type === "chat") return study.sendChat(roomId, user.id, message.text);
        await study.apply(roomId, user.id, message);
      });

      await hub.attach(socket, {
        userId: user.id,
        topics: [topics.study(roomId), topics.studyUser(roomId, user.id), topics.studyAllForUser(user.id)],
        onDetach: () => study.publishPresence(roomId),
      });
      await hub.addMembership(socket, studyPresenceKey(roomId)).catch((err) => {
        request.log.error({ err }, "Failed to register study presence");
      });

      try {
        await sendState();
        await study.publishPresence(roomId);
      } catch (error) {
        const code = error instanceof AppError ? error.code : undefined;
        sendError(socket, error instanceof AppError ? error.message : "Couldn't open the room", code);
        if (code === "IN_GAME") {
          socket.close(STUDY_FAIR_PLAY_CLOSE_CODE, STUDY_FAIR_PLAY_REASON);
        } else {
          socket.close();
        }
      }
    }
  );
}
