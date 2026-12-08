import { z } from "zod";
import { TIME_LIMITS } from "../models/common.js";
import { OPENING_IDS } from "../game/openings.js";
import { gameFitsMatch, MATCH_MINUTES } from "../game/timedMatch.js";

const timeSeconds = z.number().int().min(TIME_LIMITS.minTime).max(TIME_LIMITS.maxTime);

export const createOpenChallengeSchema = z
  .object({
    time: timeSeconds,
    increment: z.number().int().min(0).max(TIME_LIMITS.maxIncrement).default(0),
    ownTime: timeSeconds.optional(),
    opponentTime: timeSeconds.optional(),
    color: z.enum(["white", "black", "random"]).default("random"),
    bestOf: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(5)]).default(1),
    rated: z.boolean().default(true),
    openingId: z
      .enum(OPENING_IDS as [string, ...string[]])
      .nullable()
      .optional(),
    matchMinutes: z
      .number()
      .int()
      .refine((n) => (MATCH_MINUTES as readonly number[]).includes(n), {
        message: "Invalid match length",
      })
      .nullable()
      .optional(),
  })
  .strict()
  .refine(
    (v) => (v.ownTime === undefined) === (v.opponentTime === undefined),
    { message: "Set both starting clocks for time odds" }
  )
  .refine(
    (v) => v.ownTime === undefined || v.ownTime !== v.opponentTime,
    { message: "Time odds clocks must differ" }
  )
  .refine(
    (v) => !v.matchMinutes || v.bestOf === 1,
    { message: "Timed matches can't be combined with a best-of series" }
  )
  .refine(
    (v) => {
      if (!v.matchMinutes) return true;
      const longer = v.ownTime !== undefined && v.opponentTime !== undefined ? Math.max(v.ownTime, v.opponentTime) : v.time;
      return gameFitsMatch(longer, v.increment, v.matchMinutes);
    },
    { message: "That time control doesn't fit inside the match length" }
  );

export type CreateOpenChallengeBody = z.infer<typeof createOpenChallengeSchema>;
