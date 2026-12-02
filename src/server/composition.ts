/**
 * Composition root (M2.3 Implementation Plan rev 4, §1.1, §1.2, §4). Owned by the orchestrator.
 *
 * - **Port interfaces** (`DrainStateLike`, `GuestRegistryLike`, `RoomDeps`, …): written first, in Work
 *   Stage 1 step 1, so the Room agent could compile against them while the Platform agent
 *   implemented the real modules. They are kept as the permanent port contracts: the real classes
 *   (`DrainState`, `GuestRegistry`) declare `implements` against them, so replacing them with
 *   aliases of those classes would make the types circular. (Recorded as a deviation from the
 *   plan wording "removes the temporary declarations".)
 * - **`createServerServices`**: builds every process-wide service exactly once (plan §1.2).
 *
 * No logging and no environment access of its own: the environment and secret-file reader are
 * injected, so tests never touch the real environment or disk.
 */
import type { RandomSource, StartMatchOptions } from "../game/index.js";
import type { MatchmakingAuthenticator } from "../identity/matchmakingAuth.js";
import { CryptoRandomSource } from "../rng/cryptoRandomSource.js";
import { loadIdentityConfig, type IdentityEnv, type ReadSecretFile } from "../identity/config.js";
import { GuestTokenService } from "../identity/guestTokens.js";
import { JoinTokenService } from "../identity/joinTokens.js";
import { createJoinSigningKey } from "../identity/keys.js";
import { createMatchmakingAuth } from "../identity/matchmakingAuth.js";
import { RATE_LIMITS, createIdentityLimits, startLimitPruning, stopLimitPruning, type IdentityLimits } from "../identity/rateLimiter.js";
import type { Clock } from "../identity/types.js";
import { DEFAULT_ROOM_LIMITS, DEFAULT_ROOM_TIMINGS } from "../rooms/roomConfig.js";
import { DrainState } from "./drainState.js";
import { GuestRegistry } from "./guestRegistry.js";
import { createDiagnostics, type Diagnostics, type DiagnosticSink } from "./diagnostics.js";


/** Process-wide drain flag (decision 9). Nothing in M2.3 production code calls `beginDrain()`. */
export interface DrainStateLike {
  isDraining(): boolean;
  beginDrain(): void;
}

/** A registry entry (M2-A §3.5). Holds no token and no display name. */
export interface GuestReservation {
  readonly guestId: string;
  readonly reservationId: string;
  readonly roomId: string;
  readonly sessionId: string;
  readonly state: "seated" | "inMatch";
}

/** Process-wide guest registry (M2-A §3.5; IR2). All methods are synchronous. */
export interface GuestRegistryLike {
  /** True while the guest holds any reservation (the `isGuestActive` port of M2.2). */
  has(guestId: string): boolean;
  /** Synchronous check-and-set. `null` when the guest already holds a reservation. */
  tryReserve(guestId: string, roomId: string, sessionId: string): { readonly reservationId: string } | null;
  /** Marks the entry `inMatch` only if it is still this reservation. Returns whether it changed. */
  markInMatch(guestId: string, reservationId: string): boolean;
  /** Compare-and-delete: removes the entry only if it is still this reservation. Idempotent. */
  release(guestId: string, reservationId: string): boolean;
  /** Removes every entry whose `roomId` matches. Returns the number removed. */
  releaseRoom(roomId: string): number;
  readonly size: number;
  /** Test-only invariant support: a copy of every entry. */
  snapshot(): readonly GuestReservation[];
}

/**
 * Room timers (M2.3 decisions 3a, 4; M2.4 decisions A, E). Production values come from
 * `src/rooms/roomConfig.ts`. The M2.4 fields are optional in the type so that M2.3 callers stay
 * valid; `createServerServices` always fills them and the room falls back to `roomConfig`.
 */
export interface RoomTimings {
  readonly waitingTtlMs: number;
  readonly readyTimeoutMs: number;
  /** Decision A (TEMPORARY, pending M2.7): inactivity abort. Production 600 000 ms. */
  readonly inactivityAbortMs?: number;
  /** Decision E: `Finished` room linger. Production 30 000 ms. */
  readonly finishedLingerMs?: number;
}

/**
 * Room limits (Q-6; M2.4 decision G, AM-5, AM-6). Production: `MAX_COMMANDS_PER_SEAT = 2000`,
 * 5 commands per second with a burst of 5, one answered `resync` per 2 s. M2.4 fields are optional
 * for the same reason as in {@link RoomTimings}.
 */
export interface RoomLimits {
  readonly maxCommandsPerSeat: number;
  /** Per-seat command bucket capacity (tokens). */
  readonly commandBurst?: number;
  /** Per-seat command bucket refill (tokens per second). */
  readonly commandsPerSecond?: number;
  /** Minimum interval between two answered `resync` messages of one seat. */
  readonly resyncIntervalMs?: number;
}

/** Everything `createRondaRoom(deps)` needs (plan §1.2, §1.3). Overrides are for tests only. */
export interface RoomDeps {
  /** The M2.2 matchmaking authenticator (static `onAuth` body; contract §5). */
  readonly authenticate: MatchmakingAuthenticator;
  readonly registry: GuestRegistryLike;
  readonly drain: DrainStateLike;
  readonly timings: RoomTimings;
  readonly limits: RoomLimits;
  /** `() => new CryptoRandomSource()` in production; tests may inject `DotNetRandom(seed)`. */
  readonly rngFactory: () => RandomSource;
  /**
   * Monotonic milliseconds for the per-seat limiters (M2.4 decision G): `performance.now()` in
   * production, a controllable function in tests. Optional in the type; the room falls back to
   * `performance.now()`. (Colyseus's `clock.currentTime` only advances on a tick and `clock.now`
   * is `Date.now` in Node, so neither is used.)
   */
  readonly now?: () => number;
  /**
   * TEST-ONLY seam (AM-8): fixed first dealer / first deck order for scripted matches. **Absent in
   * the production composition** (the key is not even present); only `ServerServicesInput.matchStart`
   * can set it, and `src/index.ts` never passes it.
   */
  readonly matchStart?: () => StartMatchOptions;
}

export interface ServerServicesInput {
  readonly env: IdentityEnv;
  readonly readFile: ReadSecretFile;
  readonly clock: Clock;
  /** Test-only overrides. Production passes none of these. */
  readonly diagnosticSink?: DiagnosticSink;
  /** Overrides are merged over the production defaults; an `undefined` entry keeps the default. */
  readonly timings?: Partial<RoomTimings>;
  readonly limits?: Partial<RoomLimits>;
  readonly rngFactory?: () => RandomSource;
  readonly identityRateRules?: typeof RATE_LIMITS;
  /** Test-only monotonic time source for the limiters (default `performance.now()`). */
  readonly now?: () => number;
  /** Test-only scripted-match seam (AM-8). Never passed by `src/index.ts`. */
  readonly matchStart?: () => StartMatchOptions;
}

/** `defaults` overridden by every entry of `overrides` that is not `undefined`; the result is frozen. */
function mergeDefined<T extends object>(defaults: T, overrides: Partial<T> | undefined): Readonly<T> {
  const merged: Record<string, unknown> = { ...(defaults as Record<string, unknown>) };
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return Object.freeze(merged) as Readonly<T>;
}

export interface ServerServices {
  readonly guestTokens: GuestTokenService;
  readonly joinTokens: JoinTokenService;
  readonly identityLimits: IdentityLimits;
  readonly drain: DrainState;
  readonly registry: GuestRegistry;
  readonly diagnostics: Diagnostics;
  readonly roomDeps: RoomDeps;
  startMaintenance(): void;
  stopMaintenance(): void;
}

export function createServerServices(input: ServerServicesInput): ServerServices {
  const { env, readFile, clock } = input;
  const config = loadIdentityConfig({ env, readFile, clock });
  const guestTokens = new GuestTokenService({ keys: config.guestKeys, clock, tokensNotBefore: config.tokensNotBefore });
  const joinTokens = new JoinTokenService({ key: createJoinSigningKey(), clock, tokensNotBefore: config.tokensNotBefore });
  const identityLimits = createIdentityLimits(clock, input.identityRateRules ?? RATE_LIMITS);
  const drain = new DrainState();
  const registry = new GuestRegistry();
  const diagnostics = createDiagnostics(input.diagnosticSink);
  const authenticate = createMatchmakingAuth({
    joinTokens,
    isDraining: () => drain.isDraining(),
    isGuestActive: (guestId: string) => registry.has(guestId),
  });
  const roomDeps: RoomDeps = Object.freeze({
    authenticate,
    registry,
    drain,
    timings: mergeDefined(DEFAULT_ROOM_TIMINGS, input.timings),
    limits: mergeDefined(DEFAULT_ROOM_LIMITS, input.limits),
    rngFactory: input.rngFactory ?? (() => new CryptoRandomSource()),
    now: input.now ?? (() => performance.now()),
    // AM-8: the key exists only when a test supplies it, never in the production composition.
    ...(input.matchStart === undefined ? {} : { matchStart: input.matchStart }),
  });
  return Object.freeze({
    guestTokens,
    joinTokens,
    identityLimits,
    drain,
    registry,
    diagnostics,
    roomDeps,
    startMaintenance(): void {
      joinTokens.startPruning();
      startLimitPruning(identityLimits);
    },
    stopMaintenance(): void {
      joinTokens.stopPruning();
      stopLimitPruning(identityLimits);
    },
  });
}
