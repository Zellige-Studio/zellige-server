/**
 * Colyseus assumption tests C3, C5, C6, C8 (M2.2 Decision Contract rev. 5, §11, §12; DC-COLYTEST,
 * R5-7) against the **installed** colyseus 0.18.12 / @colyseus/core 0.18.30 / @colyseus/sdk 0.18.10.
 *
 * - Test-only rooms, booted with `@colyseus/testing` on their own port.
 * - **Not** `src/app.config.ts`, and no production room (DC-WIRE).
 *
 * | Test | Assumption |
 * |---|---|
 * | C3 | `joinOrCreate` re-calls static `onAuth` inside its `SeatReservationError` retry with the **same** auth context; `create` calls it once |
 * | C5 | Static `onAuth` skips the instance `onAuth`, and its result becomes `client.auth` |
 * | C6 | A `ServerError` code survives to the body `{code, error}`; a non-numeric code becomes 523; `e.message` passes through; the status comes from `getHttpStatus` (`standardHttpStatus` false) |
 * | C8 | `@colyseus/sdk` takes the code from the body |
 */
import assert from "assert";
import { randomUUID } from "node:crypto";
import { boot, type ColyseusTestServer } from "@colyseus/testing";
import { MatchMakeError } from "@colyseus/sdk";
import { Room, ServerError, defineRoom, defineServer, matchMaker, type AuthContext, type Client } from "colyseus";
import { AUTH_COLYSEUS_CODE, matchmakingHttpStatus } from "../../src/protocol/authErrors.js";
import { createMatchmakingAuth } from "../../src/identity/matchmakingAuth.js";
import { JoinTokenService } from "../../src/identity/joinTokens.js";
import { createJoinSigningKey } from "../../src/identity/keys.js";
import { systemClock } from "../../src/identity/types.js";
import { installConsoleGuard } from "./support/fixtures.js";

const PORT = 2611;
const OPTS = { protocolVersion: 1, displayName: "Yassine" };

const join = new JoinTokenService({ key: createJoinSigningKey(), clock: systemClock });
const authenticate = createMatchmakingAuth({ joinTokens: join, isDraining: () => false, isGuestActive: () => false });

/** What the test rooms observed. Reset before each test. */
const seen = {
  contexts: [] as AuthContext[],
  outcomes: [] as string[],
  instanceAuthCalls: 0,
  clientAuth: [] as unknown[],
  failNextReservations: 0,
};

function recordAuth(token: string, options: unknown, ctx: AuthContext) {
  seen.contexts.push(ctx);
  try {
    const out = authenticate(token, options, ctx);
    seen.outcomes.push("OK");
    return out;
  } catch (e) {
    seen.outcomes.push((e as Error).message);
    throw e;
  }
}

/** C3: static onAuth plus a seat reservation that fails on demand (forcing SeatReservationError). */
class C3RetryRoom extends Room {
  maxClients = 4;
  static async onAuth(token: string, options: unknown, ctx: AuthContext) {
    return recordAuth(token, options, ctx);
  }
}
const originalReserve = (Room.prototype as unknown as Record<string, (...a: unknown[]) => Promise<boolean>>)._reserveSeat;
(C3RetryRoom.prototype as unknown as Record<string, unknown>)._reserveSeat = async function (this: Room, ...args: unknown[]) {
  if (seen.failNextReservations > 0) {
    seen.failNextReservations--;
    return false; // → SeatReservationError("… is already full.") → retry
  }
  return originalReserve.apply(this, args);
};

/** C5: both static and instance onAuth; the instance one must never run. */
class C5StaticRoom extends Room {
  static async onAuth(token: string, options: unknown, ctx: AuthContext) {
    return recordAuth(token, options, ctx);
  }
  onAuth(): boolean {
    seen.instanceAuthCalls++;
    return false;
  }
  onJoin(client: Client): void {
    seen.clientAuth.push(client.auth);
  }
}

/** C6 / C8: static onAuth throws what the test asks for. */
let c6Throw: () => never = () => { throw new ServerError(AUTH_COLYSEUS_CODE.AUTH_INVALID, "AUTH_INVALID"); };
class C6ErrorRoom extends Room {
  static async onAuth(): Promise<unknown> {
    return c6Throw();
  }
}

const config = defineServer({
  rooms: {
    c3_retry: defineRoom(C3RetryRoom),
    c5_static: defineRoom(C5StaticRoom),
    c6_error: defineRoom(C6ErrorRoom),
  },
});

describe("Colyseus assumptions C3, C5, C6, C8 (installed 0.18.x, DC-COLYTEST)", function () {
  installConsoleGuard();
  this.timeout(20_000);
  let colyseus: ColyseusTestServer;

  before(async () => { colyseus = await boot(config, PORT); });
  after(async () => { await colyseus?.shutdown(); });
  beforeEach(async () => {
    await colyseus.cleanup();
    seen.contexts = [];
    seen.outcomes = [];
    seen.instanceAuthCalls = 0;
    seen.clientAuth = [];
    seen.failNextReservations = 0;
    colyseus.sdk.auth.token = undefined as unknown as string;
  });

  const freshJoinToken = (guestId = randomUUID()): string => join.issue(guestId).joinToken;

  async function rawMatchmake(method: string, room: string, token: string | null, body: unknown = OPTS) {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    const r = await fetch(`http://127.0.0.1:${(colyseus.server as unknown as { port: number }).port}/matchmake/${method}/${room}`, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await r.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, json, text };
  }

  describe("C3: joinOrCreate retry re-enters static onAuth with the same context", () => {
    it("a forced SeatReservationError → onAuth twice, same ctx object, one consumption, seat granted", async () => {
      const before = join.size;
      seen.failNextReservations = 1;
      colyseus.sdk.auth.token = freshJoinToken();
      const room = await colyseus.sdk.joinOrCreate("c3_retry", OPTS);
      try {
        assert.strictEqual(seen.contexts.length, 2, "onAuth ran once per retry attempt");
        assert.strictEqual(seen.contexts[0], seen.contexts[1], "the same auth context object (C2/C3)");
        assert.deepStrictEqual(seen.outcomes, ["OK", "OK"], "the same-context re-entry is accepted (JT-3)");
        assert.strictEqual(join.size - before, 1, "exactly one consumption entry");
      } finally {
        await room.leave();
      }
    });

    it("the same token on a new request (new context) is refused with JOIN_TOKEN_CONSUMED (7104)", async () => {
      const token = freshJoinToken();
      colyseus.sdk.auth.token = token;
      const room = await colyseus.sdk.joinOrCreate("c3_retry", OPTS);
      await room.leave();
      await assert.rejects(colyseus.sdk.joinOrCreate("c3_retry", OPTS), (e: unknown) => {
        assert.ok(e instanceof MatchMakeError);
        assert.strictEqual(e.code, 7104);
        assert.strictEqual(e.message, "JOIN_TOKEN_CONSUMED");
        return true;
      });
      assert.notStrictEqual(seen.contexts[0], seen.contexts[1]);
    });

    it("create calls static onAuth exactly once (no internal retry)", async () => {
      colyseus.sdk.auth.token = freshJoinToken();
      const room = await colyseus.sdk.create("c3_retry", OPTS);
      await room.leave();
      assert.strictEqual(seen.contexts.length, 1);
    });
  });

  describe("C5: static onAuth skips instance onAuth", () => {
    it("the instance onAuth never runs; client.auth is exactly the static result", async () => {
      const guestId = randomUUID();
      colyseus.sdk.auth.token = freshJoinToken(guestId);
      const room = await colyseus.sdk.joinOrCreate("c5_static", OPTS);
      try {
        // onJoin may land just after the seat is consumed; wait for it.
        for (let i = 0; i < 50 && seen.clientAuth.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
        assert.strictEqual(seen.instanceAuthCalls, 0);
        assert.deepStrictEqual(seen.clientAuth, [{ guestId, displayName: "Yassine" }]);
      } finally {
        await room.leave();
      }
    });
  });

  describe("C6: error code and status on the HTTP matchmaking route", () => {
    it("a numeric ServerError code reaches the body {code, error}; status 500 (7102 is outside 400–599)", async () => {
      c6Throw = () => { throw new ServerError(7102, "AUTH_INVALID"); };
      const r = await rawMatchmake("joinOrCreate", "c6_error", "a.b.c");
      assert.strictEqual(r.status, 500, r.text);
      assert.strictEqual(r.json.code, 7102);
      assert.strictEqual(r.json.error, "AUTH_INVALID");
      assert.strictEqual(matchMaker.controller.standardHttpStatus, false, "R5-4: left at the Colyseus default");
    });

    it("a plain Error (no numeric code) becomes 523 MATCHMAKE_UNHANDLED and its message passes through", async () => {
      c6Throw = () => { throw new Error("raw detail"); };
      const r = await rawMatchmake("joinOrCreate", "c6_error", "x");
      assert.strictEqual(r.status, 523, r.text);
      assert.strictEqual(r.json.code, 523);
      assert.strictEqual(r.json.error, "raw detail", "why the authenticator maps every unexpected error to INTERNAL_ERROR");
    });

    it("our real authenticator's failures, end to end: fixed codes and names, no token echo", async () => {
      const cases: Array<[string | null, unknown, number, string]> = [
        [null, OPTS, 7101, "AUTH_REQUIRED"],
        ["a.b.c", OPTS, 7102, "AUTH_INVALID"],
        [freshJoinToken(), { protocolVersion: 99 }, 7105, "UPDATE_REQUIRED"],
        [freshJoinToken(), { protocolVersion: 1, displayName: 5 }, 7109, "INVALID_OPTIONS"],
      ];
      for (const [token, body, code, name] of cases) {
        const r = await rawMatchmake("joinOrCreate", "c5_static", token, body);
        assert.strictEqual(r.json?.code, code, r.text);
        assert.strictEqual(r.json.error, name);
        assert.ok(!r.text.includes("eyJ"), "no token material in the body");
      }
    });

    it("M2.3 preview (test-only, restored): a getHttpStatus override yields option-B statuses with the code kept in the body", async () => {
      const original = matchMaker.controller.getHttpStatus;
      matchMaker.controller.getHttpStatus = function (this: typeof matchMaker.controller, code: number) {
        return matchmakingHttpStatus(code) ?? original.call(this, code);
      } as typeof original;
      try {
        c6Throw = () => { throw new ServerError(7102, "AUTH_INVALID"); };
        const r = await rawMatchmake("joinOrCreate", "c6_error", "a.b.c");
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual({ code: r.json.code, error: r.json.error }, { code: 7102, error: "AUTH_INVALID" });
      } finally {
        matchMaker.controller.getHttpStatus = original;
      }
      assert.strictEqual(matchMaker.controller.getHttpStatus(7102), 500, "restored");
    });
  });

  describe("C8: the SDK reads the code from the body", () => {
    it("MatchMakeError.code equals the body code (7102), not the HTTP status (500)", async () => {
      c6Throw = () => { throw new ServerError(7102, "AUTH_INVALID"); };
      colyseus.sdk.auth.token = "a.b.c";
      await assert.rejects(colyseus.sdk.joinOrCreate("c6_error", OPTS), (e: unknown) => {
        assert.ok(e instanceof MatchMakeError, String(e));
        assert.strictEqual(e.code, 7102);
        assert.strictEqual(e.message, "AUTH_INVALID");
        return true;
      });
    });

    it("the SDK sends client.auth.token as the Bearer value that static onAuth receives", async () => {
      const token = freshJoinToken();
      colyseus.sdk.auth.token = token;
      const room = await colyseus.sdk.joinOrCreate("c3_retry", OPTS);
      await room.leave();
      assert.strictEqual(seen.contexts[0].token, token);
    });
  });
});
