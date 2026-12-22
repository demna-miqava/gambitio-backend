/** Same values as the CHECK in migrations/026_more_color_palettes.sql */
export const COLOR_PALETTES = [
  "emerald",
  "club",
  "midnight",
  "walnut",
  "ink",
  "fjord",
  "plum",
  "tide",
  "olive",
] as const;
export type ColorPalette = (typeof COLOR_PALETTES)[number];

/** Same values as the CHECK in migrations/054_board_ux_settings.sql and 055_more_board_themes.sql */
export const PIECE_SETS = ["merida", "cburnett", "alpha", "neo"] as const;
export type PieceSet = (typeof PIECE_SETS)[number];

export const BOARD_THEMES = [
  "wood",
  "slate",
  "forest",
  "ocean",
  "sand",
  "moss",
  "clay",
  "obsidian",
  "cobalt",
  "espresso",
] as const;
export type BoardTheme = (typeof BOARD_THEMES)[number];

/** Same values as the messages_allowed_from enum (migration 001) */
export const ALLOWED_FROM = ["everyone", "only_friends", "nobody"] as const;
export type AllowedFrom = (typeof ALLOWED_FROM)[number];

export interface Settings {
  userId: number;
  boardCoordinatesEnabled: boolean;
  moveHighlightEnabled: boolean;
  soundsEnabled: boolean;
  premovesEnabled: boolean;
  autoPromoteToQueenEnabled: boolean;
  confirmDrawResignationEnabled: boolean;
  showLegalMovesEnabled: boolean;
  engineEvaluationEnabled: boolean;
  showTimestampsEnabled: boolean;
  showRatingsDuringGameEnabled: boolean;
  pieceIconNotationEnabled: boolean;
  emailNotificationsEnabled: boolean;
  messagesAllowedFrom: AllowedFrom;
  /** Who the user chats with during games; both players must allow the other */
  gameChatAllowedFrom: AllowedFrom;
  /** Who may challenge the user to a game */
  challengesAllowedFrom: AllowedFrom;
  /** During a live game, show only the board, the clocks and the game actions */
  focusModeEnabled: boolean;
  colorPalette: ColorPalette;
  pieceSet: PieceSet;
  boardTheme: BoardTheme;
  blindfoldModeEnabled: boolean;
  keyboardMoveInputEnabled: boolean;
  bestMoveArrowEnabled: boolean;
}

export type UpdateSettingsRequest = {
  [K in keyof Omit<Settings, "userId">]?: Settings[K] | undefined;
};
