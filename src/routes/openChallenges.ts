import type { FastifyInstance } from "fastify";
import { authMiddleware } from "../middleware/auth.js";
import { AppError } from "../errors/AppError.js";
import { createOpenChallengeSchema } from "../schemas/openChallengeSchemas.js";

export async function openChallengeRoutes(fastify: FastifyInstance) {
  /** POST /api/challenges/open — creates (or replaces) the user's shareable challenge link */
  fastify.post(
    "/challenges/open",
    { preHandler: authMiddleware, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const body = createOpenChallengeSchema.parse(request.body);
      const challenge = await fastify.openChallenges.create(request.user!.id, body);
      return reply.status(201).send({ challenge });
    }
  );

  /** GET /api/challenges/open/mine — returns the signed-in user's active open challenge, or null */
  fastify.get("/challenges/open/mine", { preHandler: authMiddleware }, async (request) => {
    const challenge = await fastify.openChallenges.getMine(request.user!.id);
    return { challenge };
  });

  /** DELETE /api/challenges/open/:token — cancels the user's open challenge link */
  fastify.delete<{ Params: { token: string } }>(
    "/challenges/open/:token",
    { preHandler: authMiddleware, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const removed = await fastify.openChallenges.cancel(request.user!.id, request.params.token);
      if (!removed) {
        throw new AppError("Challenge link not found", "OPEN_CHALLENGE_NOT_FOUND", 404);
      }
      return reply.status(204).send();
    }
  );

  /**
   * GET /api/challenges/open/:token — public lookup for the challenge link page
   * and Cloudflare Worker OG previews (no sign-in required).
   */
  fastify.get<{ Params: { token: string } }>(
    "/challenges/open/:token",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const challenge = await fastify.openChallenges.getByToken(request.params.token);
      if (!challenge) {
        throw new AppError(
          "This challenge link has expired, been cancelled, or already been accepted.",
          "OPEN_CHALLENGE_NOT_FOUND",
          404
        );
      }
      reply.header("cache-control", "private, no-store");
      return { challenge };
    }
  );

  /** POST /api/challenges/open/:token/accept — accepts an open challenge and starts the game */
  fastify.post<{ Params: { token: string } }>(
    "/challenges/open/:token/accept",
    { preHandler: authMiddleware, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request) => {
      return fastify.openChallenges.accept(request.user!.id, request.params.token);
    }
  );
}
