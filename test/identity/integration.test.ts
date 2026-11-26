/**
 * Stage 3 integration (M2.2 Decision Contract rev. 5, §3, §4, §5, §11).
 *
 * The identity router and the matchmaking authenticator run together on a **test-only** Colyseus
 * server. The path is:
 *   `POST /api/v1/guest` → `POST /api/v1/session` → SDK `joinOrCreate` with the join token.
 *
 * Production wiring (`app.config.ts`, a real room's `onAuth`) is M2.3 (DC-WIRE) and isn't touched.
 */
import assert from "assert";
import { randomBytes } from "node:crypto";
import { boot, type ColyseusTestServer } from "@colyseus/testing";
import { MatchMakeError } from "@colyseus/sdk";
import { Room, defineRoom, defineServer, type AuthContext, type Client } from "colyseus";
import { loadIdentityConfig } from "../../src/identity/config.js";
import { GuestTokenService } from "../../src/identity/guestTokens.js";
import { createIdentityRouter } from "../../src/identity/http.js";
import { JoinTokenService } from "../../src/identity/joinTokens.js";
import { createJoinSigningKey } from "../../src/identity/keys.js";
import { createMatchmakingAuth } from "../../src/identity/matchmakingAuth.js";
import { RATE_LIMITS, createIdentityLimits } from "../../src/identity/rateLimiter.js";
import { systemClock } from "../../src/identity/types.js";
import { installConsoleGuard } from "./support/fixtures.js";

// Configuration through the real loader, from an injected env and file reader.
const secretFile = new TextEncoder().encode(randomBytes(32).toString("base64") + "\n");
const cfg = loadIdentityConfig({
  env: { GUEST_TOKEN_KID: "g-int", GUEST_TOKEN_SECRET_FILE: "/run/secrets/guest" },
  readFile: (p) => { if (p !== "/run/secrets/guest") throw new Error("ENOENT"); return secretFile; },
  clock: systemClock,
});
const guestTokens = new GuestTokenService({ keys: cfg.guestKeys, clock: systemClock, tokensNotBefore: cfg.tokensNotBefore ?? undefined });
const joinTokens = new JoinTokenService({ key: createJoinSigningKey(), clock: systemClock });
const activeGuests = new Set<string>();
const authenticate = createMatchmakingAuth({ joinTokens, isDraining: () => false, isGuestActive: (g) => activeGuests.has(g) });

const joined: unknown[] = [];
class IntegrationRoom extends Room {
  maxClients = 2;
  static async onAuth(token: string, options: unknown, ctx: AuthContext) {
    return authenticate(token, options, ctx);
  }
  onJoin(client: Client): void {
    joined.push(client.auth);
  }
}

const config = defineServer({
  rooms: { int_room: defineRoom(IntegrationRoom) },
  express: (app) => {
    // This file creates more than 5 guests from one IP, so the per-IP rule is relaxed here only.
    // The approved thresholds are asserted in rateLimiter.test.ts and http.test.ts.
    const rules = { ...RATE_LIMITS, guestPerIp: { capacity: 100, windowMs: 3_600_000 } } as unknown as typeof RATE_LIMITS;
    app.use("/api/v1", createIdentityRouter({ guestTokens, joinTokens, limits: createIdentityLimits(systemClock, rules) }));
  },
});

const OPTS = { protocolVersion: 1, displayName: "  Ana   Maria " };

describe("identity integration: HTTP router + matchmaking authenticator (test-only server)", function () {
  installConsoleGuard();
  this.timeout(20_000);
  let colyseus: ColyseusTestServer;
  let base: string;

  before(async () => {
    colyseus = await boot(config, 2612);
    base = `http://127.0.0.1:${(colyseus.server as unknown as { port: number }).port}/api/v1`;
  });
  after(async () => { await colyseus?.shutdown(); });
  beforeEach(async () => {
    await colyseus.cleanup();
    joined.length = 0;
    activeGuests.clear();
  });

  async function post(path: string, body: unknown, token?: string): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token !== undefined) headers.authorization = `Bearer ${token}`;
    const r = await fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  }
  async function newGuest() {
    const r = await post("/guest", { clientVersion: "0.1.0", platform: "editor" });
    assert.strictEqual(r.status, 200);
    return r.body as { guestId: string; token: string; expiresAt: number };
  }
  async function session(guestToken: string): Promise<string> {
    const r = await post("/session", {}, guestToken);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body.joinToken;
  }
  async function rejectsWith(p: Promise<unknown>, code: number, name: string): Promise<void> {
    await assert.rejects(p, (e: unknown) => {
      assert.ok(e instanceof MatchMakeError, String(e));
      assert.strictEqual(e.code, code);
      assert.strictEqual(e.message, name);
      return true;
    });
  }

  it("guest → session → joinOrCreate: client.auth is exactly {guestId, sanitised displayName}", async () => {
    const g = await newGuest();
    colyseus.sdk.auth.token = await session(g.token);
    const room = await colyseus.sdk.joinOrCreate("int_room", OPTS);
    try {
      for (let i = 0; i < 50 && joined.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepStrictEqual(joined, [{ guestId: g.guestId, displayName: "Ana Maria" }]);
    } finally {
      await room.leave();
    }
  });

  it("a join token is single use: the replay is JOIN_TOKEN_CONSUMED; a fresh one from /session works", async () => {
    const g = await newGuest();
    const jt = await session(g.token);
    colyseus.sdk.auth.token = jt;
    await (await colyseus.sdk.joinOrCreate("int_room", OPTS)).leave();
    await rejectsWith(colyseus.sdk.joinOrCreate("int_room", OPTS), 7104, "JOIN_TOKEN_CONSUMED");
    colyseus.sdk.auth.token = await session(g.token);
    await (await colyseus.sdk.joinOrCreate("int_room", OPTS)).leave();
  });

  it("a guest token is never accepted as a matchmaking token (AUTH_INVALID)", async () => {
    const g = await newGuest();
    colyseus.sdk.auth.token = g.token;
    await rejectsWith(colyseus.sdk.joinOrCreate("int_room", OPTS), 7102, "AUTH_INVALID");
  });

  it("a join token from an earlier process key is AUTH_INVALID (restart safety)", async () => {
    const g = await newGuest();
    const oldProcess = new JoinTokenService({ key: createJoinSigningKey(), clock: systemClock });
    colyseus.sdk.auth.token = oldProcess.issue(g.guestId).joinToken;
    await rejectsWith(colyseus.sdk.joinOrCreate("int_room", OPTS), 7102, "AUTH_INVALID");
  });

  it("refresh keeps the identity: a session from the refreshed token joins as the same guest", async () => {
    const g = await newGuest();
    const r = await post("/guest/refresh", {}, g.token);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.guestId, g.guestId);
    colyseus.sdk.auth.token = await session(r.body.token);
    const room = await colyseus.sdk.joinOrCreate("int_room", OPTS);
    try {
      for (let i = 0; i < 50 && joined.length === 0; i++) await new Promise((res) => setTimeout(res, 20));
      assert.strictEqual((joined[0] as { guestId: string }).guestId, g.guestId);
    } finally {
      await room.leave();
    }
  });

  it("the isGuestActive port is consulted (ALREADY_IN_MATCH) and the rejected token stays unconsumed", async () => {
    const g = await newGuest();
    const jt = await session(g.token);
    activeGuests.add(g.guestId);
    colyseus.sdk.auth.token = jt;
    await rejectsWith(colyseus.sdk.joinOrCreate("int_room", OPTS), 7106, "ALREADY_IN_MATCH");
    activeGuests.clear();
    await (await colyseus.sdk.joinOrCreate("int_room", OPTS)).leave(); // JT-7: not consumed by the rejection
  });

  it("UPDATE_REQUIRED for a stale protocol version reaches the SDK with its option-B code", async () => {
    const g = await newGuest();
    colyseus.sdk.auth.token = await session(g.token);
    await rejectsWith(colyseus.sdk.joinOrCreate("int_room", { protocolVersion: 0 }), 7105, "UPDATE_REQUIRED");
  });
});
