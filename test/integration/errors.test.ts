/**
 * Public error sanitisation through the real server (Decision Record rev 7, decisions 7a–7e and
 * 8; 10-ii; plan §2.6, §5.1 rows 7a–7e, 7b, 8).
 *
 * Raw HTTP `POST /matchmake/<method>/<target>` (with a Bearer join token where relevant) and real
 * SDK WebSocket joins. Errors that `ronda_1v1` never produces (plain errors, a 71xx code with a
 * foreign message, `AUTH_FAILED`, other codes) are provoked with **test-only room types**
 * registered on the running matchmaker for this suite and removed afterwards; the installed
 * sanitisation and the 7e diagnostics sink are the real ones from the boot helper.
 */
import assert from "assert";
import { Room, ServerError, matchMaker } from "colyseus";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  consume,
  expectRejection,
  installConsoleGuard,
  installSuiteHooks,
  join,
  joinError,
  joinToken,
  leave,
  listings,
  newGuest,
  newSdk,
  rawMatchmake,
  reserveSeat,
  serverRoom,
  type RawResponse,
} from "./helpers/harness.js";

const PORT = 2636;
const SECRET = "secret detail 0xDEADBEEF";

// ---------------------------------------------------------------------------
// Test-only room types (never registered by the product)
// ---------------------------------------------------------------------------

class PlainAuthErrorRoom extends Room {
  static async onAuth(): Promise<unknown> { throw new Error(SECRET); }
}
class TypeAuthErrorRoom extends Room {
  static async onAuth(): Promise<unknown> { throw new TypeError(SECRET); }
}
class ForeignMessageRoom extends Room {
  static async onAuth(): Promise<unknown> { throw new ServerError(7106, `custom text ${SECRET}`); }
}
class FixedErrorRoom extends Room {
  static async onAuth(): Promise<unknown> { throw new ServerError(7109, "INVALID_OPTIONS"); }
}
class AuthFalseRoom extends Room {
  static async onAuth(): Promise<unknown> { return false; }
}
class PlainCreateErrorRoom extends Room {
  onCreate(): void { throw new Error(SECRET); }
}
class ApplicationCreateErrorRoom extends Room {
  onCreate(): void { throw new ServerError(526, SECRET); }
}
class OtherCodeCreateErrorRoom extends Room {
  onCreate(): void { throw new ServerError(4217, SECRET); }
}

const TEST_ROOMS: Record<string, any> = {
  t_plain_auth: PlainAuthErrorRoom,
  t_type_auth: TypeAuthErrorRoom,
  t_foreign_message: ForeignMessageRoom,
  t_fixed_error: FixedErrorRoom,
  t_auth_false: AuthFalseRoom,
  t_plain_create: PlainCreateErrorRoom,
  t_application_create: ApplicationCreateErrorRoom,
  t_other_code_create: OtherCodeCreateErrorRoom,
};

function parseDiagnostics(lines: readonly string[]): any[] {
  return lines.map((l) => JSON.parse(l));
}

function assertPublicBody(r: RawResponse, status: number, code: number, error: string, label: string): void {
  assert.strictEqual(r.status, status, `${label}: status`);
  assert.strictEqual(r.text, JSON.stringify({ code, error }), `${label}: exact body`);
  assert.ok(!r.text.includes("secret") && !r.text.includes("custom"), `${label}: no raw message`);
}

describe("integration/errors: decisions 7a–7e and 8 through the real server", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT });
    for (const [name, klass] of Object.entries(TEST_ROOMS)) matchMaker.defineRoomType(name, klass);
  });
  after(async () => {
    for (const name of Object.keys(TEST_ROOMS)) matchMaker.removeRoomType(name);
    await t?.close();
  });
  beforeEach(() => { t.diagnostics.length = 0; });

  it("decision 8 / 10-ii: standardHttpStatus is false; exposedMethods is exactly [joinOrCreate, reconnect]", () => {
    assert.strictEqual(matchMaker.controller.standardHttpStatus, false);
    assert.deepStrictEqual(matchMaker.controller.exposedMethods, ["joinOrCreate", "reconnect"]);
  });

  it("7a: an unknown room name → 520 MATCHMAKE_NO_HANDLER (status 520), with or without a token", async () => {
    const g = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, g);
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "no_such_room", PUBLIC_OPTS, jt), 520, 520, "MATCHMAKE_NO_HANDLER", "with token");
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "other_room", PUBLIC_OPTS), 520, 520, "MATCHMAKE_NO_HANDLER", "without token");
    assert.deepStrictEqual(t.diagnostics, []);
  });

  it("10-ii: join, create and joinById → 520 MATCHMAKE_NO_HANDLER before any token check (the token stays usable)", async () => {
    const a = await join(t, secrets);
    const g = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, g);
    for (const [method, target] of [["join", ROOM], ["create", ROOM], ["joinById", a.room.roomId], ["joinOrCreatee", ROOM], ["query", ROOM]]) {
      assertPublicBody(await rawMatchmake(t, method, target, PUBLIC_OPTS, jt), 520, 520, "MATCHMAKE_NO_HANDLER", method);
    }
    for (const method of ["create", "join", "joinById"] as const) {
      const sdk = newSdk(t);
      sdk.auth.token = jt;
      const err = await expectRejection((sdk as any)[method](method === "joinById" ? a.room.roomId : ROOM, PUBLIC_OPTS));
      assert.deepStrictEqual(err, { code: 520, message: "MATCHMAKE_NO_HANDLER" }, `SDK ${method}`);
    }
    assert.strictEqual((await listings()).length, 1, "nothing created");
    const ok = await join(t, secrets, { guest: g, token: jt });
    assert.strictEqual(ok.room.roomId, a.room.roomId, "the unconsumed token still works through joinOrCreate");
    assert.deepStrictEqual(t.diagnostics, []);
    await leave(t, a);
    await leave(t, ok);
  });

  it("7a: reconnect with an unknown room id → 522 MATCHMAKE_INVALID_ROOM_ID; a bad reconnection token on a live room → 524 MATCHMAKE_EXPIRED", async () => {
    const a = await join(t, secrets);
    assertPublicBody(await rawMatchmake(t, "reconnect", "nOsUcHrOoM", { reconnectionToken: "abc" }), 522, 522, "MATCHMAKE_INVALID_ROOM_ID", "unknown room");
    assertPublicBody(await rawMatchmake(t, "reconnect", a.room.roomId, { reconnectionToken: "not-a-real-token" }), 524, 524, "MATCHMAKE_EXPIRED", "bad token");
    const viaSdk = await newSdk(t).reconnect(`${a.room.roomId}:not-a-real-token`).then(() => "joined", (e) => ({ code: e.code, message: e.message }));
    assert.deepStrictEqual(viaSdk, { code: 524, message: "MATCHMAKE_EXPIRED" });
    assert.deepStrictEqual(t.diagnostics, []);
    await leave(t, a);
  });

  it("7a + 7e: reconnect without a reconnection token (Colyseus 523) → 7112 INTERNAL_ERROR, status 500, exactly one allow-listed diagnostic", async () => {
    const a = await join(t, secrets);
    assertPublicBody(await rawMatchmake(t, "reconnect", a.room.roomId, {}), 500, 7112, "INTERNAL_ERROR", "523");
    assert.deepStrictEqual(parseDiagnostics(t.diagnostics), [
      { event: "matchmaking_error_sanitised", method: "reconnect", originalCode: 523, errorClass: "ServerError" },
    ]);
    for (const line of t.diagnostics) assert.ok(!line.includes(a.room.roomId) && !line.includes("reconnectionToken"));
    await leave(t, a);
  });

  it("7a + 7c: application codes 7101–7113 pass through with their exact name; HTTP status per 7c", async () => {
    const seated = await join(t, secrets);
    const g = await newGuest(t, secrets);
    const consumedPlayer = await join(t, secrets);
    await leave(t, consumedPlayer);
    const cases: { label: string; bearer?: string; options?: unknown; status: number; code: number; error: string }[] = [
      { label: "no token", status: 401, code: 7101, error: "AUTH_REQUIRED" },
      { label: "garbage token", bearer: "x.y.z", status: 401, code: 7102, error: "AUTH_INVALID" },
      { label: "consumed token", bearer: consumedPlayer.joinToken, status: 401, code: 7104, error: "JOIN_TOKEN_CONSUMED" },
      { label: "protocolVersion 2", bearer: await joinToken(t, secrets, g), options: { ...PUBLIC_OPTS, protocolVersion: 2 }, status: 426, code: 7105, error: "UPDATE_REQUIRED" },
      { label: "seated guest", bearer: await joinToken(t, secrets, seated.guest), status: 409, code: 7106, error: "ALREADY_IN_MATCH" },
      { label: "options not an object", bearer: await joinToken(t, secrets, g), options: [], status: 400, code: 7109, error: "INVALID_OPTIONS" },
      { label: "visibility private", bearer: await joinToken(t, secrets, g), options: { ...PUBLIC_OPTS, visibility: "private" }, status: 400, code: 7109, error: "INVALID_OPTIONS" },
    ];
    for (const c of cases) {
      const r = await rawMatchmake(t, "joinOrCreate", ROOM, c.options ?? PUBLIC_OPTS, c.bearer);
      assertPublicBody(r, c.status, c.code, c.error, c.label);
    }
    // The same mapping for a fixed error thrown by another room type: pass-through by code + name.
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "t_fixed_error", {}, "any"), 400, 7109, "INVALID_OPTIONS", "fixed error");
    assert.deepStrictEqual(t.diagnostics, [], "no pass-through emits a diagnostic");
    await leave(t, seated);
  });

  it("7a + 7e: a plain error (onAuth throws Error/TypeError with a secret message) → {code: 7112, error: INTERNAL_ERROR}, status 500; one diagnostic each, allow-listed fields only", async () => {
    for (const [room, n] of [["t_plain_auth", 1], ["t_type_auth", 2]] as const) {
      const r = await rawMatchmake(t, "joinOrCreate", room, {}, "tok");
      assertPublicBody(r, 500, 7112, "INTERNAL_ERROR", room);
      assert.strictEqual(t.diagnostics.length, n, "exactly one record per mapping");
    }
    for (const rec of parseDiagnostics(t.diagnostics)) {
      assert.deepStrictEqual(Object.keys(rec), ["event", "method", "originalCode", "errorClass"]);
      assert.deepStrictEqual(rec, { event: "matchmaking_error_sanitised", method: "joinOrCreate", originalCode: 523, errorClass: "ServerError" });
    }
    for (const line of t.diagnostics) assert.ok(!/secret|stack|at |t_plain|t_type|tok/.test(line), line);
    assert.ok(!guard.lines().some((l) => l.includes(SECRET)), "the raw message is never printed");
  });

  it("7a: a 71xx code with a foreign message → 7112 INTERNAL_ERROR (never the message); the diagnostic keeps only the numeric code", async () => {
    const r = await rawMatchmake(t, "joinOrCreate", "t_foreign_message", {}, "tok");
    assertPublicBody(r, 500, 7112, "INTERNAL_ERROR", "foreign message");
    assert.deepStrictEqual(parseDiagnostics(t.diagnostics), [
      { event: "matchmaking_error_sanitised", method: "joinOrCreate", originalCode: 7106, errorClass: "ServerError" },
    ]);
  });

  it("7a: onAuth returning false → 525 AUTH_FAILED (status 525)", async () => {
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "t_auth_false", {}, "tok"), 525, 525, "AUTH_FAILED", "auth false");
    assert.deepStrictEqual(t.diagnostics, []);
  });

  it("7a: onCreate failures — plain Error → 7112 (500) + one diagnostic; ServerError 526 → 526 APPLICATION_ERROR with its fixed name; another code → 7112", async () => {
    // Colyseus itself prints a plain onCreate error's stack (`debugAndPrintError`); that framework
    // line comes from the test-only room and is exempt here. RondaRoom never throws plain errors.
    guard.allowForThisTest(/^Error: secret detail/);
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "t_plain_create", {}), 500, 7112, "INTERNAL_ERROR", "plain onCreate");
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "t_application_create", {}), 526, 526, "APPLICATION_ERROR", "526 onCreate");
    assertPublicBody(await rawMatchmake(t, "joinOrCreate", "t_other_code_create", {}), 500, 7112, "INTERNAL_ERROR", "4217 onCreate");
    assert.deepStrictEqual(parseDiagnostics(t.diagnostics), [
      { event: "matchmaking_error_sanitised", method: "joinOrCreate", originalCode: 523, errorClass: "ServerError" },
      { event: "matchmaking_error_sanitised", method: "joinOrCreate", originalCode: 4217, errorClass: "ServerError" },
    ]);
  });

  it("decision 8: the body carries the correct numeric code for every Colyseus error, independently of the HTTP status", async () => {
    const a = await join(t, secrets);
    const cases: [string, string, unknown, number, string][] = [
      ["create", ROOM, PUBLIC_OPTS, 520, "MATCHMAKE_NO_HANDLER"],
      ["joinOrCreate", "nope", PUBLIC_OPTS, 520, "MATCHMAKE_NO_HANDLER"],
      ["reconnect", "nOsUcHrOoM", { reconnectionToken: "x" }, 522, "MATCHMAKE_INVALID_ROOM_ID"],
      ["reconnect", a.room.roomId, { reconnectionToken: "x" }, 524, "MATCHMAKE_EXPIRED"],
      ["joinOrCreate", "t_auth_false", {}, 525, "AUTH_FAILED"],
    ];
    for (const [method, target, body, code, error] of cases) {
      const r = await rawMatchmake(t, method, target, body, "tok");
      assert.strictEqual(r.json.code, code, `${method} ${code}: body code`);
      assert.strictEqual(r.json.error, error);
      assert.strictEqual(typeof r.json.code, "number");
      // With standardHttpStatus false, Colyseus codes keep their own value as status (7c fallback).
      assert.strictEqual(r.status, code);
    }
    await leave(t, a);
  });

  it("7b: WebSocket onJoin failures reach the SDK with the fixed code and name only (7106, 7109, 7111); 7107 is in drain.test.ts", async () => {
    // 7109: a missing visibility bypasses the filter and is refused by onJoin.
    const a = await join(t, secrets);
    const { visibility: _omit, ...noVisibility } = PUBLIC_OPTS;
    assert.deepStrictEqual(await joinError(t, secrets, { options: noVisibility }), { code: 7109, message: "INVALID_OPTIONS" });

    // 7106: two reservations for one guest; the second WebSocket join is refused by onJoin.
    const g = await newGuest(t, secrets);
    const jt1 = await joinToken(t, secrets, g);
    const jt2 = await joinToken(t, secrets, g);
    const r1 = await reserveSeat(t, secrets, jt1);
    const r2 = await reserveSeat(t, secrets, jt2);
    const p1 = await consume(secrets, g, newSdk(t), jt1, r1);
    assert.deepStrictEqual(await expectRejection(newSdk(t).consumeSeatReservation(r2)), { code: 7106, message: "ALREADY_IN_MATCH" });

    // 7111: test-only, Colyseus allows a third reservation; the room's own onJoin refuses it.
    const room = serverRoom(a.room.roomId);
    assert.strictEqual(p1.room.roomId, a.room.roomId);
    room.maxClients = 3;
    assert.deepStrictEqual(await joinError(t, secrets), { code: 7111, message: "ROOM_NOT_JOINABLE" });
    room.maxClients = 2;
    await room.lock();

    for (const l of guard.lines()) assert.ok(/^ServerError 71(06|09|11): [A-Z_]+$/.test(l) || l.startsWith("Room connection was closed unexpectedly (4002)"), `unexpected output: ${l.slice(0, 80)}`);
    await leave(t, a);
    await leave(t, p1);
  });
});
