import type { TimeControl } from "./common.js";
export type { TimeControl };
export { getTimeControl } from "./common.js";

export interface MatchmakingRequest {
  id: number;
  createdAt: Date;
  rating: number;
  time: number;
  increment: number;
  /** False for a casual search: its game changes no ratings (migration 047) */
  rated: boolean;
  userId: number;
}
