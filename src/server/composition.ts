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
import type { RandomSource } from "../game/index.js";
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

/** Room timers (decisions 3a, 4). Production values come from `src/rooms/roomConfig.ts`. */
export interface RoomTimings {
  readonly waitingTtlMs: number;
  readonly readyTimeoutMs: number;
}

/** Room limits (Q-6). Production value: `MAX_COMMANDS_PER_SEAT = 2000`. */
export interface RoomLimits {
  readonly maxCommandsPerSeat: number;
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
}

export interface ServerServicesInput {
  readonly env: IdentityEnv;
  readonly readFile: ReadSecretFile;
  readonly clock: Clock;
  /** Test-only overrides. Production passes none of these. */
  readonly diagnosticSink?: DiagnosticSink;
  readonly timings?: RoomTimings;
  readonly limits?: RoomLimits;
  readonly rngFactory?: () => RandomSource;
  readonly identityRateRules?: typeof RATE_LIMITS;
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
    timings: input.timings ?? DEFAULT_ROOM_TIMINGS,
    limits: input.limits ?? DEFAULT_ROOM_LIMITS,
    rngFactory: input.rngFactory ?? (() => new CryptoRandomSource()),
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
