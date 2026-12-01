/**
 * Identity flow through the real composed server (M2.3 plan §1.3, §5.1 rows N-1, 13 and
 * "M2.2 contract §2.3"; M2.2 contract §2, §4, §5; decision 13).
 *
 * guest → session → joinOrCreate; `client.auth` shape; `welcome`; the `/api/v1` terminal 404;
 * identity routes and Colyseus routes unaffected; `X-Forwarded-For` ignored; `TOKENS_NOT_BEFORE`
 * applied to join tokens.
 */
import assert from "assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join as joinPath } from "node:path";
import { matchMaker } from "colyseus";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  installConsoleGuard,
  installSuiteHooks,
  join,
  joinError,
  joinToken,
  leave,
  messagesOf,
  newGuest,
  rawMatchmake,
  serverRoom,
  waitFor,
} from "./helpers/harness.js";

const PORT = 2631;
const NOT_FOUND_TEXT = JSON.stringify({ error: "INVALID_REQUEST" });

/** A controllable clock: the system time plus an adjustable offset (ms). */
const clock = { offsetMs: 0, now: (): number => Date.now() + clock.offsetMs };
/** `TOKENS_NOT_BEFORE` for this suite: the boot second (must be ≤ now, AMB-13). */
const NOT_BEFORE = Math.floor(Date.now() / 1000);

async function http(t: TestServer, method: string, path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  const r = await fetch(`${t.baseUrl}${path}`, { method, headers: init.headers, body: init.body });
  const text = await r.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: r.status, text, json, headers: r.headers };
}

/** Source text with `//` and block comments removed (rough, sufficient for these searches). */
function codeOnly(path: string): string {
  return readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = joinPath(dir, name);
    if (statSync(p).isDirectory()) out.push(...tsFiles(p));
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

describe("integration/identityFlow: identity → matchmaking through the composed server", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => {
    t = await bootTestServer({ port: PORT, clock, env: { TOKENS_NOT_BEFORE: String(NOT_BEFORE) } });
  });
  after(async () => { await t?.close(); });
  afterEach(() => { clock.offsetMs = 0; });

  it("guest → session → joinOrCreate: client.auth is exactly {guestId, displayName}; welcome is the M2.1 WelcomeMessage", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    await waitFor("welcome", () => messagesOf(a, "welcome").length === 1);
    assert.deepStrictEqual(messagesOf(a, "welcome")[0], {
      protocolVersion: 1,
      rulesetVersion: 1,
      roomId: a.room.roomId,
      yourSeat: 0,
      seatCount: 2,
      visibility: "public",
      phase: "Waiting",
      yourLastSeq: 0,
    });
    const server = serverRoom(a.room.roomId);
    const client = [...server.clients].find((c: any) => c.sessionId === a.room.sessionId);
    assert.ok(client, "the server sees the client");
    assert.deepStrictEqual(Object.keys(client.auth).sort(), ["displayName", "guestId"], "no jti, no sessionId (DC-AUTHSHAPE)");
    assert.deepStrictEqual({ ...client.auth }, { guestId: a.guest.guestId, displayName: "Ana" });
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => [e.guestId, e.roomId, e.sessionId, e.state]),
      [[a.guest.guestId, a.room.roomId, a.room.sessionId, "seated"]]);

    const b = await join(t, secrets, { name: "Bob" });
    assert.strictEqual(b.room.roomId, a.room.roomId);
    await waitFor("welcome B", () => messagesOf(b, "welcome").length === 1);
    assert.strictEqual(messagesOf(b, "welcome")[0].yourSeat, 1);
    await waitFor("presence to A", () => messagesOf(a, "presence").length === 1);
    assert.deepStrictEqual(messagesOf(a, "presence"), [{ seat: 1, status: "connected" }]);
    await leave(t, a);
    await leave(t, b);
  });

  it("N-1: an unknown /api/v1/* path or an unsupported method on a known path → 404 with body exactly {\"error\":\"INVALID_REQUEST\"}", async () => {
    const cases: [string, string][] = [
      ["GET", "/api/v1/guest"],
      ["GET", "/api/v1/session"],
      ["GET", "/api/v1/guest/refresh"],
      ["PUT", "/api/v1/session"],
      ["DELETE", "/api/v1/guest"],
      ["PATCH", "/api/v1/guest/refresh"],
      ["GET", "/api/v1"],
      ["GET", "/api/v1/"],
      ["POST", "/api/v1"],
      ["GET", "/api/v1/unknown"],
      ["POST", "/api/v1/unknown"],
      ["POST", "/api/v1/guest/unknown"],
      ["POST", "/api/v1/sessions"],
      ["GET", "/api/v1/hello?x=1"],
    ];
    for (const [method, path] of cases) {
      const hasBody = method !== "GET" && method !== "DELETE";
      const r = await http(t, method, path, hasBody ? { body: "{}", headers: { "content-type": "application/json" } } : {});
      assert.strictEqual(r.status, 404, `${method} ${path}`);
      assert.strictEqual(r.text, NOT_FOUND_TEXT, `${method} ${path}`);
      assert.match(r.headers.get("content-type") ?? "", /^application\/json/, `${method} ${path}`);
    }
  });

  it("N-1: valid POST /guest, /guest/refresh and /session succeed through the mounted router (not intercepted by the 404)", async () => {
    const g = await t.post("/api/v1/guest", { clientVersion: "0.3.0", platform: "android" });
    assert.strictEqual(g.status, 200);
    assert.deepStrictEqual(Object.keys(g.json).sort(), ["expiresAt", "guestId", "token"]);
    secrets.add(g.json.guestId, g.json.token);

    const r = await t.post("/api/v1/guest/refresh", {}, g.json.token);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(r.json).sort(), ["expiresAt", "guestId", "token"]);
    assert.strictEqual(r.json.guestId, g.json.guestId, "refresh keeps the guestId");
    secrets.add(r.json.token);

    const s = await t.post("/api/v1/session", {}, r.json.token);
    assert.strictEqual(s.status, 200);
    assert.deepStrictEqual(Object.keys(s.json).sort(), ["expiresInSeconds", "joinToken"]);
    assert.strictEqual(s.json.expiresInSeconds, 600);
    secrets.add(s.json.joinToken);
  });

  it("N-1: the identity routes' own errors are unaffected (their status and {error} body, Cache-Control no-store)", async () => {
    const cases: { path: string; body: string; bearer?: string; status: number; error: string }[] = [
      { path: "/api/v1/session", body: "{}", status: 401, error: "AUTH_REQUIRED" },
      { path: "/api/v1/session", body: "{}", bearer: "not-a-token", status: 401, error: "AUTH_INVALID" },
      { path: "/api/v1/session", body: "{\"x\":1}", bearer: "x", status: 400, error: "INVALID_REQUEST" },
      { path: "/api/v1/session", body: "{", bearer: "x", status: 400, error: "INVALID_REQUEST" },
      { path: "/api/v1/guest/refresh", body: "{}", status: 401, error: "AUTH_REQUIRED" },
      { path: "/api/v1/guest/refresh", body: "{}", bearer: "garbage", status: 401, error: "AUTH_INVALID" },
      { path: "/api/v1/guest", body: "{}", status: 400, error: "INVALID_REQUEST" },
      { path: "/api/v1/guest", body: JSON.stringify({ clientVersion: "0.3.0", platform: "ios" }), status: 400, error: "INVALID_REQUEST" },
    ];
    for (const c of cases) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (c.bearer !== undefined) headers.authorization = `Bearer ${c.bearer}`;
      const r = await http(t, "POST", c.path, { body: c.body, headers });
      assert.strictEqual(r.status, c.status, `${c.path} ${c.body}`);
      assert.strictEqual(r.text, JSON.stringify({ error: c.error }), `${c.path} ${c.body}`);
      assert.strictEqual(r.headers.get("cache-control"), "no-store", `${c.path}`);
    }
  });

  it("N-1: /matchmake/*, GET /__healthcheck and GET / are served by Colyseus, unaffected by the /api/v1 404", async () => {
    const mm = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS);
    assert.strictEqual(mm.status, 401);
    assert.deepStrictEqual(mm.json, { code: 7101, error: "AUTH_REQUIRED" });

    const health = await http(t, "GET", "/__healthcheck");
    assert.strictEqual(health.status, 200);
    const root = await http(t, "GET", "/");
    assert.strictEqual(root.status, 200, "Colyseus default GET / remains (11-d)");
    assert.notStrictEqual(root.text, NOT_FOUND_TEXT);
  });

  it("decision 13: a spoofed X-Forwarded-For / X-Real-IP never changes the per-IP limiter key (trustProxy false)", async () => {
    await newGuest(t, secrets); // at least one key exists: the socket peer
    const limiter = t.services.identityLimits.guestPerIp;
    assert.strictEqual(limiter.size, 1, "one per-IP key: the loopback peer");
    for (const spoof of ["203.0.113.7", "198.51.100.1, 10.0.0.1", "2001:db8::1", "unknown"]) {
      const r = await http(t, "POST", "/api/v1/guest", {
        body: JSON.stringify({ clientVersion: "0.3.0", platform: "editor" }),
        headers: { "content-type": "application/json", "x-forwarded-for": spoof, "x-real-ip": spoof, "x-client-ip": spoof },
      });
      assert.strictEqual(r.status, 200);
      secrets.add(r.json.guestId, r.json.token);
    }
    assert.strictEqual(limiter.size, 1, "every spoofed request was keyed on the socket peer");
  });

  it("decision 13: code search — the identity router is mounted without trustProxy; no ctx.ip / .ip use in src/rooms, src/server, src/app.config.ts", () => {
    const appConfig = codeOnly("src/app.config.ts");
    assert.ok(/createIdentityRouter\(/.test(appConfig), "createIdentityRouter is called in app.config.ts");
    assert.ok(!/trustProxy/.test(appConfig), "no trustProxy option is passed (router default: false)");
    assert.ok(!/trust proxy/i.test(appConfig), "no Express trust proxy setting in app.config.ts");
    const files = ["src/app.config.ts", "src/index.ts", ...tsFiles("src/rooms"), ...tsFiles("src/server")];
    for (const f of files) {
      const code = codeOnly(f);
      assert.ok(!/\.ip\b/.test(code), `${f} reads an .ip property`);
      assert.ok(!/x-forwarded-for|x-real-ip/i.test(code), `${f} reads a proxy header`);
      assert.ok(!/trustProxy|trust proxy/.test(code), `${f} configures proxy trust`);
    }
  });

  it("M2.2 contract §2.3: a join token with iat below TOKENS_NOT_BEFORE is rejected (7102) by the composed server; a fresh one succeeds", async () => {
    const guest = await newGuest(t, secrets); // issued now: iat ≥ NOT_BEFORE
    clock.offsetMs = -120_000; // the server clock reads 2 min before TOKENS_NOT_BEFORE
    const early = await joinToken(t, secrets, guest); // iat = NOT_BEFORE - 120 (approx.)

    // A guest token issued below the cut-off is revoked the same way.
    const g2 = await t.post("/api/v1/guest", { clientVersion: "0.3.0", platform: "editor" });
    assert.strictEqual(g2.status, 200);
    secrets.add(g2.json.guestId, g2.json.token);
    const s2 = await t.post("/api/v1/session", {}, g2.json.token);
    assert.deepStrictEqual([s2.status, s2.json], [401, { error: "AUTH_INVALID" }]);

    clock.offsetMs = 0;
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, early);
    assert.deepStrictEqual([raw.status, raw.json], [401, { code: 7102, error: "AUTH_INVALID" }]);

    clock.offsetMs = -120_000;
    const early2 = await joinToken(t, secrets, guest);
    clock.offsetMs = 0;
    const viaSdk = await joinError(t, secrets, { guest, token: early2 });
    assert.deepStrictEqual(viaSdk, { code: 7102, message: "AUTH_INVALID" });
    assert.strictEqual(t.services.registry.size, 0);
    assert.deepStrictEqual(await matchMaker.query({ name: ROOM }), [], "no room created");

    const ok = await join(t, secrets, { guest });
    assert.strictEqual(typeof ok.room.roomId, "string");
    await leave(t, ok);
  });
});
