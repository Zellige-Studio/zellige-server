/**
 * Integration-test boot helper (M2.3 plan §4: owned by the orchestrator).
 *
 * Boots the **real** composition (`createServerServices` + `createAppConfig`) with injected test
 * secrets, installs the real public error sanitisation (decision 7) and exposes small helpers for
 * the identity HTTP flow. Each suite uses its own port. `close()` shuts the server down, removes
 * the error handling again and stops the maintenance timers.
 */
import assert from "assert";
import { randomBytes } from "node:crypto";
import { boot, type ColyseusTestServer } from "@colyseus/testing";
import { matchMaker } from "colyseus";
import { createAppConfig } from "../../../src/app.config.js";
import type { RandomSource, StartMatchOptions } from "../../../src/game/index.js";
import { RATE_LIMITS } from "../../../src/identity/rateLimiter.js";
import { systemClock, type Clock } from "../../../src/identity/types.js";
import { createServerServices, type RoomLimits, type RoomTimings, type ServerServices } from "../../../src/server/composition.js";
import { installMatchmakingErrorHandling, uninstallMatchmakingErrorHandling } from "../../../src/server/publicErrors.js";

export interface TestServerOptions {
  readonly port: number;
  /** Merged over the production defaults (M2.4: a suite may override a single field). */
  readonly timings?: Partial<RoomTimings>;
  readonly limits?: Partial<RoomLimits>;
  readonly rngFactory?: () => RandomSource;
  readonly clock?: Clock;
  /** Extra env entries (e.g. TOKENS_NOT_BEFORE). */
  readonly env?: Readonly<Record<string, string>>;
  /** Controllable monotonic time for the per-seat limiters (M2.4 decision G). Default `performance.now()`. */
  readonly now?: () => number;
  /** TEST-ONLY scripted-match seam (AM-8): fixed first dealer / first deck order. */
  readonly matchStart?: () => StartMatchOptions;
}

export interface TestServer {
  readonly colyseus: ColyseusTestServer;
  readonly services: ServerServices;
  /** e.g. `http://127.0.0.1:2631` */
  readonly baseUrl: string;
  /** Diagnostic lines captured from the 7e sink. */
  readonly diagnostics: string[];
  newGuest(platform?: "android" | "editor"): Promise<{ guestId: string; token: string; expiresAt: number }>;
  session(guestToken: string): Promise<string>;
  post(path: string, body: unknown, bearer?: string): Promise<{ status: number; text: string; json: any }>;
  /** Asserts the GuestRegistry invariant: every entry points at a live room seat and vice versa (M2-A §3.5). */
  assertRegistryInvariant(): Promise<void>;
  close(): Promise<void>;
}

/** Generous identity limits so suites can create many guests from one IP (approved values are tested in M2.2). */
const TEST_RATE_RULES = Object.freeze({
  ...RATE_LIMITS,
  guestPerIp: Object.freeze({ capacity: 10_000, windowMs: 3_600_000 }),
  guestGlobal: Object.freeze({ capacity: 10_000, windowMs: 1_000 }),
  sessionPerGuest: Object.freeze({ capacity: 10_000, windowMs: 600_000 }),
  sessionGlobal: Object.freeze({ capacity: 10_000, windowMs: 1_000 }),
}) as unknown as typeof RATE_LIMITS;

export async function bootTestServer(options: TestServerOptions): Promise<TestServer> {
  const secretFile = new TextEncoder().encode(randomBytes(32).toString("base64") + "\n");
  const diagnostics: string[] = [];
  const services = createServerServices({
    env: { GUEST_TOKEN_KID: "g-test", GUEST_TOKEN_SECRET_FILE: "/test/guest-secret", ...(options.env ?? {}) },
    readFile: (path) => {
      if (path !== "/test/guest-secret") throw new Error("ENOENT");
      return secretFile;
    },
    clock: options.clock ?? systemClock,
    diagnosticSink: (line) => { diagnostics.push(line); },
    timings: options.timings,
    // M2.4 decision G: the production limiter is 5 commands/s. Suites that are not about the limiter
    // get a generous bucket by default so bursts of test traffic never meet RATE_LIMITED; a limiter
    // suite passes its own `commandBurst` / `commandsPerSecond` (and a controllable `now`).
    limits: { commandBurst: 1_000, commandsPerSecond: 1_000, ...options.limits },
    rngFactory: options.rngFactory,
    now: options.now,
    matchStart: options.matchStart,
    identityRateRules: TEST_RATE_RULES,
  });
  installMatchmakingErrorHandling(matchMaker.controller, services.diagnostics);
  // `createAppConfig` registers `ronda_1v1` on the process-global matchmaker; other test files
  // register their own handlers at module load. Save them now and restore them on close().
  const savedHandlers = { ...matchMaker.getAllHandlers() };
  const colyseus = await boot(createAppConfig(services), options.port);
  const baseUrl = `http://127.0.0.1:${(colyseus.server as unknown as { port: number }).port}`;

  async function post(path: string, body: unknown, bearer?: string) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    const r = await fetch(`${baseUrl}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await r.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, text, json };
  }

  return {
    colyseus,
    services,
    baseUrl,
    diagnostics,
    post,
    async newGuest(platform = "editor") {
      const r = await post("/api/v1/guest", { clientVersion: "0.3.0", platform });
      assert.strictEqual(r.status, 200, r.text);
      return r.json;
    },
    async session(guestToken: string) {
      const r = await post("/api/v1/session", {}, guestToken);
      assert.strictEqual(r.status, 200, r.text);
      return r.json.joinToken as string;
    },
    async assertRegistryInvariant() {
      const entries = services.registry.snapshot();
      const keys = new Set(entries.map((e) => `${e.roomId}/${e.sessionId}`));
      // Every registry entry points at a live room seat held by the same guest and reservation.
      for (const e of entries) {
        const room = matchMaker.getLocalRoomById(e.roomId);
        assert.ok(room, "registry entry points at a live room");
        // M2.4 decision E: a `Finished` room has released every reservation (its seats linger only
        // for `resync`), so no registry entry may point at it.
        assert.notStrictEqual(lobbyOf(room).phase, "Finished", "a Finished room holds no registry entry");
        const seat = lobbyOf(room).seatOf(e.sessionId);
        assert.ok(seat, "registry entry points at a seated session");
        assert.strictEqual(seat.guestId, e.guestId, "registry entry and seat agree on the guest");
        assert.strictEqual(seat.reservationId, e.reservationId, "registry entry and seat agree on the reservation");
      }
      // Every seat of every live room has its registry entry.
      for (const listing of await matchMaker.query({})) {
        const room = matchMaker.getLocalRoomById(listing.roomId);
        if (!room) continue;
        if (lobbyOf(room).phase === "Finished") continue; // reservations released at `Finished` (decision E)
        for (const seat of lobbyOf(room).seats) {
          assert.ok(keys.has(`${listing.roomId}/${seat.sessionId}`), "every seat has a registry entry");
        }
      }
    },
    async close() {
      await colyseus.shutdown();
      uninstallMatchmakingErrorHandling(matchMaker.controller);
      services.stopMaintenance();
      for (const name of Object.keys(matchMaker.getAllHandlers())) {
        if (!(name in savedHandlers)) matchMaker.removeRoomType(name);
      }
      for (const handler of Object.values(savedHandlers)) matchMaker.addRoomType(handler);
    },
  };
}

/** Test-only access to the room lobby, which the room keeps private. */
interface LobbyView {
  readonly phase: string;
  seatOf(sessionId: string): { guestId: string; reservationId: string } | undefined;
  readonly seats: readonly { sessionId: string }[];
}
function lobbyOf(room: unknown): LobbyView {
  return (room as { lobby: LobbyView }).lobby;
}
