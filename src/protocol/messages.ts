/**
 * Room message names (M2-A §8.4 client → server, §8.5 server → client).
 *
 * Messages that exist only if an unresolved decision is approved (`ready_timeout` D11,
 * `turn_deadline` D3) are deliberately absent.
 */

/** Client → server room messages (§8.4). */
export const CLIENT_MESSAGE = Object.freeze({
  SET_READY: "set_ready",
  PLAY_CARD: "play_card",
  ANNOUNCE: "announce",
  RESYNC: "resync",
} as const);

/** Server → client room messages (§8.5). */
export const SERVER_MESSAGE = Object.freeze({
  WELCOME: "welcome",
  MATCH_SNAPSHOT: "match_snapshot",
  MATCH_EVENTS: "match_events",
  TURN_OPTIONS: "turn_options",
  COMMAND_RESULT: "command_result",
  PRESENCE: "presence",
  MATCH_FINISHED: "match_finished",
  MATCHMAKING_TIMEOUT: "matchmaking_timeout",
  SERVER_NOTICE: "server_notice",
} as const);

export type ClientMessageType = (typeof CLIENT_MESSAGE)[keyof typeof CLIENT_MESSAGE];
export type ServerMessageType = (typeof SERVER_MESSAGE)[keyof typeof SERVER_MESSAGE];

/** The sequenced client commands (§8.1). `resync` is a read and is not sequenced. */
export type CommandMessageType =
  | typeof CLIENT_MESSAGE.SET_READY
  | typeof CLIENT_MESSAGE.PLAY_CARD
  | typeof CLIENT_MESSAGE.ANNOUNCE;
