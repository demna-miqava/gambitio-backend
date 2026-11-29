import { z } from "zod";
import { paginationSchema } from "./pagination.js";

/** Postgres text can't hold a NUL: refused here, or the query fails */
const NO_NUL = /^[^\u0000]*$/;

/**
 * Search query schema with pagination and search term validation
 */
export const suggestionsQuerySchema = z.object({
  q: z
    .string()
    .min(2, "Search query must be at least 2 characters")
    .max(100, "Search query cannot exceed 100 characters")
    .regex(NO_NUL, "Search query has a character that can't be used")
    .optional(),
});

/**
 * Friends as opponents: a page, optionally filtered by username. An empty
 * `q` is no filter.
 */
export const opponentsQuerySchema = paginationSchema.extend({
  q: z
    .string()
    .trim()
    .max(100, "Search query cannot exceed 100 characters")
    .regex(NO_NUL, "Search query has a character that can't be used")
    .optional()
    .transform((q) => q || undefined),
});

/**
 * Send friend request body schema
 */
export const sendFriendRequestSchema = z.object({
  receiverId: z
    .number({ error: "Receiver ID must be a number" })
    .int("Receiver ID must be an integer")
    .positive("Receiver ID must be a positive number")
    .max(2_147_483_647, "Receiver ID is out of range"),
});

/**
 * Friend ID parameter schema with transformation
 */
export const friendIdParamSchema = z.object({
  friendId: z
    .string({ error: "Friend ID must be a string number" })
    .regex(/^\d+$/, "Friend ID must be a valid number")
    .transform((val) => parseInt(val, 10))
    .pipe(
      z
        .number()
        .int("Friend ID must be an integer")
        .positive("Friend ID must be a positive number")
        .max(2_147_483_647, "Friend ID is out of range")
    ),
});

/**
 * Request ID parameter schema with transformation
 */
export const requestIdParamSchema = z.object({
  requestId: z
    .string({ error: "Request ID must be a string number" })
    .regex(/^\d+$/, "Request ID must be a valid number")
    .transform((val) => parseInt(val, 10))
    .pipe(
      z
        .number()
        .int("Request ID must be an integer")
        .positive("Request ID must be a positive number")
        .max(2_147_483_647, "Request ID is out of range")
    ),
});

// Type exports
export type SuggestionsQuery = z.infer<typeof suggestionsQuerySchema>;
export type SendFriendRequest = z.infer<typeof sendFriendRequestSchema>;
export type FriendIdParam = z.infer<typeof friendIdParamSchema>;
export type RequestIdParam = z.infer<typeof requestIdParamSchema>;
