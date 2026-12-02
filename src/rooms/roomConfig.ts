/**
 * Room constants for `ronda_1v1` (M2.3 Implementation Plan rev 4, §2.1; Decision Record rev 7).
 *
 * Production values only. Tests override the timings and limits through `RoomDeps`
 * (`src/server/composition.ts`); nothing here reads the environment.
 */
import type { RoomLimits, RoomTimings } from "../server/composition.js";

/** The only room name in M2.3 (M2-A §3.2). */
export const ROOM_NAME = "ronda_1v1" as const;

/** Seats in a 1v1 room; also the room's `maxClients` (M2-A §3.2). */
export const SEAT_COUNT = 2;

/** Public waiting-room TTL: 120 s (decision 3a, D4-3a). */
export const PUBLIC_WAITING_TTL_MS = 120_000;

/** Ready timeout for a full room: 60 s (decision 4, D11). Used from Work Stage 2. */
export const READY_TIMEOUT_MS = 60_000;

/** Hard cap on accepted command seqs per seat (Q-6; `CommandLog` `maxCommands`). */
export const MAX_COMMANDS_PER_SEAT = 2000;

/** Inactivity abort of an `InProgress` match: 600 s (decision A). TEMPORARY, pending M2.7. */
export const INACTIVITY_ABORT_MS = 600_000;

/** `Finished` room linger before the room closes: 30 s (decision E). */
export const FINISHED_LINGER_MS = 30_000;

/** Per-seat command bucket capacity (decision G, AM-5). */
export const COMMAND_BURST = 5;

/** Per-seat command bucket refill, tokens per second (decision G, AM-5). */
export const COMMANDS_PER_SECOND = 5;

/** Minimum interval between two answered `resync` messages of one seat (AM-6). */
export const RESYNC_MIN_INTERVAL_MS = 2_000;

/** WebSocket close code for every server-initiated removal (Q-5; Colyseus `CloseCode.CONSENTED`). */
export const SERVER_REMOVAL_CLOSE_CODE = 4000;

/** Production room timers (decisions 3a, 4). */
export const DEFAULT_ROOM_TIMINGS: RoomTimings = Object.freeze({
  waitingTtlMs: PUBLIC_WAITING_TTL_MS,
  readyTimeoutMs: READY_TIMEOUT_MS,
  inactivityAbortMs: INACTIVITY_ABORT_MS,
  finishedLingerMs: FINISHED_LINGER_MS,
});

/** Production room limits (Q-6). */
export const DEFAULT_ROOM_LIMITS: RoomLimits = Object.freeze({
  maxCommandsPerSeat: MAX_COMMANDS_PER_SEAT,
  commandBurst: COMMAND_BURST,
  commandsPerSecond: COMMANDS_PER_SECOND,
  resyncIntervalMs: RESYNC_MIN_INTERVAL_MS,
});
