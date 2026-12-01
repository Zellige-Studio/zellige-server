/**
 * Room messages added by M2.3 (Q-2). The M2.1 protocol files (`src/protocol/messages.ts`,
 * `src/protocol/dto.ts`) are frozen and stay unchanged; the decision-4 message is defined here.
 */

/** Server → client: sent to each player removed by the Ready timeout, before the close (decision 4). */
export const READY_TIMEOUT = "ready_timeout" as const;

/** `ready_timeout` payload: an empty object (Q-2). */
export type ReadyTimeoutMessage = Readonly<Record<string, never>>;
