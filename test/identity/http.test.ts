/**
 * The identity HTTP router (M2.2 Decision Contract rev. 5, §3, §4.1, §6, §8, §11).
 * Runs on an in-process `express()` app with `listen(0)` and Node's `fetch`: no new dependency.
 * The router is mounted only inside this test (DC-WIRE).
 */
import assert from "assert";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import { createIdentityRouter, type IdentityRouterOptions } from "../../src/identity/http.js";
import { createIdentityLimits, RATE_LIMITS } from "../../src/identity/rateLimiter.js";
import { UUID_V4 } from "../../src/identity/types.js";
import type { GuestTokenService } from "../../src/identity/guestTokens.js";
import type { JoinTokenService } from "../../src/identity/joinTokens.js";
import { FakeClock, guestService, installConsoleGuard, joinService, peek } from "./support/fixtures.js";

interface Harness {
  base: string;
  clock: FakeClock;
  guest: GuestTokenService;
  join: JoinTokenService;
  close(): Promise<void>;
}

async function start(opts: IdentityRouterOptions = {}, extra: { rules?: typeof RATE_LIMITS; maxConsumed?: number; parentTrust?: unknown } = {}): Promise<Harness> {
  const clock = new FakeClock();
  const guest = guestService(clock);
  const join = joinService(clock, extra.maxConsumed === undefined ? {} : { maxConsumed: extra.maxConsumed });
  const limits = createIdentityLimits(clock, extra.rules ?? RATE_LIMITS);
  const app = express();
  app.disable("x-powered-by"); // the parent's own header; the router must not add one
  if (extra.parentTrust !== undefined) app.set("trust proxy", extra.parentTrust);
  app.use("/api/v1", createIdentityRouter({ guestTokens: guest, joinTokens: join, limits }, opts));
  app.use((_req, res) => { res.status(404).json({ error: "NOT_FOUND_IN_PARENT" }); });
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/api/v1`,
    clock, guest, join,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

const JSON_HEADERS = { "content-type": "application/json" };
const GUEST_BODY = JSON.stringify({ clientVersion: "0.1.0", platform: "android" });

async function call(url: string, init: RequestInit = {}): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const r = await fetch(url, { method: "POST", ...init });
  const text = await r.text();
  let body: unknown = undefined;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, body, text, headers: r.headers };
}

function postGuest(h: Harness, headers: Record<string, string> = {}, body: string = GUEST_BODY) {
  return call(`${h.base}/guest`, { headers: { ...JSON_HEADERS, ...headers }, body });
}
function bearer(token: string): Record<string, string> {
  return { ...JSON_HEADERS, authorization: `Bearer ${token}` };
}

/** Every response body must be free of stack traces, jsonwebtoken text and token material in errors. */
function assertCleanError(r: { status: number; body: any; text: string }, status: number, code: string): void {
  assert.strictEqual(r.status, status, r.text);
  assert.deepStrictEqual(r.body, { error: code });
  for (const bad of ["at ", "Error", "stack", "eyJ", "jwt", "expected", "node_modules"]) assert.ok(!r.text.includes(bad), `leak "${bad}" in ${r.text}`);
}

describe("identity/http router (§3, §4.1, §6, §8)", () => {
  let h: Harness;
  const original = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
  let consoleCalls = 0;

  beforeEach(async () => {
    consoleCalls = 0;
    for (const k of Object.keys(original) as (keyof typeof original)[]) console[k] = () => { consoleCalls++; };
    h = await start();
  });
  afterEach(async () => {
    await h.close();
    Object.assign(console, original);
    assert.strictEqual(consoleCalls, 0, "the identity router must not log");
  });

  describe("POST /guest", () => {
    it("200 {guestId, token, expiresAt} with no-store and a verifiable token", async () => {
      const r = await postGuest(h);
      assert.strictEqual(r.status, 200);
      assert.deepStrictEqual(Object.keys(r.body).sort(), ["expiresAt", "guestId", "token"]);
      assert.match(r.body.guestId, UUID_V4);
      assert.strictEqual(r.body.expiresAt, peek(r.body.token).payload.exp);
      assert.strictEqual(h.guest.verify(r.body.token).guestId, r.body.guestId);
      assert.strictEqual(r.headers.get("cache-control"), "no-store");
      assert.strictEqual(r.headers.get("x-powered-by"), null);
    });

    it("accepts platform editor and every clientVersion character class", async () => {
      assert.strictEqual((await postGuest(h, {}, JSON.stringify({ clientVersion: "1.2.3-beta+build_7", platform: "editor" }))).status, 200);
    });

    it("400 INVALID_REQUEST for bad bodies, extra keys, wrong types and values", async () => {
      const bodies = [
        "{}", "[]", "null", "\"x\"", "{bad json", "",
        JSON.stringify({ clientVersion: "0.1.0" }),
        JSON.stringify({ clientVersion: "0.1.0", platform: "ios" }),
        JSON.stringify({ clientVersion: "0.1.0", platform: "android", extra: 1 }),
        JSON.stringify({ clientVersion: "", platform: "android" }),
        JSON.stringify({ clientVersion: "x".repeat(33), platform: "android" }),
        JSON.stringify({ clientVersion: "0.1 0", platform: "android" }),
        JSON.stringify({ clientVersion: 1, platform: "android" }),
        "{\"__proto__\": {\"polluted\": true}, \"clientVersion\": \"1\", \"platform\": \"android\"}",
      ];
      for (const b of bodies) assertCleanError(await postGuest(h, {}, b), 400, "INVALID_REQUEST");
      assert.strictEqual(({} as Record<string, unknown>).polluted, undefined);
    });

    it("400 for a non-JSON content type, a non-UTF-8 charset and a compressed body", async () => {
      assertCleanError(await postGuest(h, { "content-type": "text/plain" }), 400, "INVALID_REQUEST");
      assertCleanError(await call(`${h.base}/guest`, { body: GUEST_BODY }), 400, "INVALID_REQUEST"); // fetch default text/plain
      assertCleanError(await postGuest(h, { "content-type": "application/json; charset=latin1" }), 400, "INVALID_REQUEST");
      assertCleanError(await postGuest(h, { "content-encoding": "gzip" }), 400, "INVALID_REQUEST");
    });

    it("413 INVALID_REQUEST above 16 KB", async () => {
      const big = JSON.stringify({ clientVersion: "1", platform: "android", pad: "x".repeat(17 * 1024) });
      assertCleanError(await postGuest(h, {}, big), 413, "INVALID_REQUEST");
    });

    it("429 RATE_LIMITED after 5 per IP; a rejected request debits nothing", async () => {
      for (let i = 0; i < 5; i++) assert.strictEqual((await postGuest(h)).status, 200);
      for (let i = 0; i < 3; i++) assertCleanError(await postGuest(h), 429, "RATE_LIMITED");
      h.clock.ms += 720_000; // one token refills
      assert.strictEqual((await postGuest(h)).status, 200);
      assertCleanError(await postGuest(h), 429, "RATE_LIMITED");
    });

    it("does not route other methods or paths (falls through to the parent app)", async () => {
      const r = await fetch(`${h.base}/guest`);
      assert.strictEqual(r.status, 404);
      assert.deepStrictEqual(await r.json(), { error: "NOT_FOUND_IN_PARENT" });
    });
  });

  describe("POST /guest/refresh", () => {
    it("keeps the guestId, issues a fresh jti; accepted within the 7-day grace, AUTH_EXPIRED after", async () => {
      const g = (await postGuest(h)).body;
      h.clock.setSeconds(g.expiresAt + 3 * 86_400);
      const r = await call(`${h.base}/guest/refresh`, { headers: bearer(g.token), body: "{}" });
      assert.strictEqual(r.status, 200, r.text);
      assert.strictEqual(r.body.guestId, g.guestId);
      assert.notStrictEqual(peek(r.body.token).payload.jti, peek(g.token).payload.jti);
      h.clock.setSeconds(g.expiresAt + 7 * 86_400 + 30);
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: bearer(g.token), body: "{}" }), 401, "AUTH_EXPIRED");
    });

    it("401 AUTH_REQUIRED without a Bearer header; AUTH_INVALID for garbage or a join token", async () => {
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: JSON_HEADERS, body: "{}" }), 401, "AUTH_REQUIRED");
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: { ...JSON_HEADERS, authorization: "Basic abc" }, body: "{}" }), 401, "AUTH_REQUIRED");
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: bearer("a.b.c"), body: "{}" }), 401, "AUTH_INVALID");
      const g = (await postGuest(h)).body;
      const j = (await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" })).body.joinToken;
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: bearer(j), body: "{}" }), 401, "AUTH_INVALID");
    });

    it("requires the strict empty body", async () => {
      const g = (await postGuest(h)).body;
      for (const b of ["", "{\"a\":1}", "[]"]) assertCleanError(await call(`${h.base}/guest/refresh`, { headers: bearer(g.token), body: b }), 400, "INVALID_REQUEST");
    });

    it("429 after 10 refreshes per guest per hour", async () => {
      const g = (await postGuest(h)).body;
      for (let i = 0; i < 10; i++) assert.strictEqual((await call(`${h.base}/guest/refresh`, { headers: bearer(g.token), body: "{}" })).status, 200);
      assertCleanError(await call(`${h.base}/guest/refresh`, { headers: bearer(g.token), body: "{}" }), 429, "RATE_LIMITED");
    });
  });

  describe("POST /session", () => {
    it("200 {joinToken, expiresInSeconds: 600} for the guest; the store is untouched by issuance", async () => {
      const g = (await postGuest(h)).body;
      const r = await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" });
      assert.strictEqual(r.status, 200, r.text);
      assert.deepStrictEqual(Object.keys(r.body).sort(), ["expiresInSeconds", "joinToken"]);
      assert.strictEqual(r.body.expiresInSeconds, 600);
      assert.strictEqual(h.join.verify(r.body.joinToken).guestId, g.guestId);
      assert.strictEqual(h.join.size, 0);
      assert.strictEqual(r.headers.get("cache-control"), "no-store");
    });

    it("no refresh grace: an expired guest token → 401 AUTH_EXPIRED", async () => {
      const g = (await postGuest(h)).body;
      h.clock.setSeconds(g.expiresAt + 30);
      assertCleanError(await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" }), 401, "AUTH_EXPIRED");
    });

    it("a join token can't buy another join token (AUTH_INVALID)", async () => {
      const g = (await postGuest(h)).body;
      const j = (await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" })).body.joinToken;
      assertCleanError(await call(`${h.base}/session`, { headers: bearer(j), body: "{}" }), 401, "AUTH_INVALID");
    });

    it("429 after 20 per guest per 10 minutes", async () => {
      const g = (await postGuest(h)).body;
      for (let i = 0; i < 20; i++) assert.strictEqual((await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" })).status, 200);
      assertCleanError(await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" }), 429, "RATE_LIMITED");
    });

    it("JT-8e: 503 TEMPORARILY_UNAVAILABLE when the store is full (early check)", async () => {
      await h.close();
      h = await start({}, { maxConsumed: 1 });
      const g = (await postGuest(h)).body;
      const j = (await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" })).body.joinToken;
      const v = h.join.verify(j);
      assert.strictEqual(h.join.consume(v.jti, v.exp, {}), "OK");
      assertCleanError(await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" }), 503, "TEMPORARILY_UNAVAILABLE");
    });
  });

  describe("global buckets (AMB-8) and proxy trust (§8)", () => {
    it("a /guest flood exhausting its global bucket leaves /session and /guest/refresh working", async () => {
      await h.close();
      const rules = { ...RATE_LIMITS, guestPerIp: { capacity: 1000, windowMs: 3_600_000 }, guestGlobal: { capacity: 3, windowMs: 1_000 } } as unknown as typeof RATE_LIMITS;
      h = await start({}, { rules });
      const tokens: string[] = [];
      for (let i = 0; i < 3; i++) tokens.push((await postGuest(h)).body.token);
      assertCleanError(await postGuest(h), 429, "RATE_LIMITED");
      assert.strictEqual((await call(`${h.base}/session`, { headers: bearer(tokens[0]), body: "{}" })).status, 200);
      assert.strictEqual((await call(`${h.base}/guest/refresh`, { headers: bearer(tokens[1]), body: "{}" })).status, 200);
    });

    it("trustProxy off (default): a spoofed X-Forwarded-For doesn't create new per-IP buckets", async () => {
      for (let i = 0; i < 5; i++) assert.strictEqual((await postGuest(h, { "x-forwarded-for": `203.0.113.${i}` })).status, 200);
      assertCleanError(await postGuest(h, { "x-forwarded-for": "203.0.113.99" }), 429, "RATE_LIMITED");
    });

    it("trustProxy off overrides a parent app's trust proxy = true", async () => {
      await h.close();
      h = await start({}, { parentTrust: true });
      for (let i = 0; i < 5; i++) assert.strictEqual((await postGuest(h, { "x-forwarded-for": `203.0.113.${i}` })).status, 200);
      assertCleanError(await postGuest(h, { "x-forwarded-for": "203.0.113.99" }), 429, "RATE_LIMITED");
    });

    it("trustProxy with the configured proxy range: X-Forwarded-For from that proxy selects the client bucket", async () => {
      await h.close();
      h = await start({ trustProxy: ["127.0.0.1/32"] });
      for (let i = 0; i < 5; i++) assert.strictEqual((await postGuest(h, { "x-forwarded-for": "198.51.100.7" })).status, 200);
      assertCleanError(await postGuest(h, { "x-forwarded-for": "198.51.100.7" }), 429, "RATE_LIMITED");
      assert.strictEqual((await postGuest(h, { "x-forwarded-for": "198.51.100.8" })).status, 200, "a different client IP has its own bucket");
    });

    it("trustProxy with a range not containing the peer: X-Forwarded-For is ignored", async () => {
      await h.close();
      h = await start({ trustProxy: ["10.0.0.0/8"] });
      for (let i = 0; i < 5; i++) assert.strictEqual((await postGuest(h, { "x-forwarded-for": `198.51.100.${i}` })).status, 200);
      assertCleanError(await postGuest(h, { "x-forwarded-for": "198.51.100.200" }), 429, "RATE_LIMITED");
    });
  });

  describe("construction", () => {
    it("refuses trustProxy true, strings, empty lists and invalid addresses", () => {
      const clock = new FakeClock();
      const services = { guestTokens: guestService(clock), joinTokens: joinService(clock), limits: createIdentityLimits(clock) };
      for (const t of [true, "loopback", [], [""], [5], 1]) assert.throws(() => createIdentityRouter(services, { trustProxy: t as never }), TypeError, String(t));
      assert.throws(() => createIdentityRouter(services, { trustProxy: ["not-an-ip"] }), TypeError);
      assert.doesNotThrow(() => createIdentityRouter(services, { trustProxy: ["loopback", "10.0.0.0/8"] }));
    });

    it("refuses missing services", () => {
      const clock = new FakeClock();
      const limits = createIdentityLimits(clock);
      assert.throws(() => createIdentityRouter(null as never), TypeError);
      assert.throws(() => createIdentityRouter({ guestTokens: guestService(clock), joinTokens: joinService(clock) } as never), TypeError);
      assert.throws(() => createIdentityRouter({ guestTokens: guestService(clock), limits } as never), TypeError);
      assert.throws(() => createIdentityRouter({ joinTokens: joinService(clock), limits } as never), TypeError);
    });

    it("an unexpected service failure is 500 INTERNAL_ERROR with no detail", async () => {
      await h.close();
      const clock = new FakeClock();
      const guest = guestService(clock);
      const broken = { issue: () => { throw new Error("db password=hunter2 at /srv/x.js:1"); }, verify: guest.verify.bind(guest), checkRefreshable: guest.checkRefreshable.bind(guest), refresh: guest.refresh.bind(guest) };
      const app = express();
      app.use("/api/v1", createIdentityRouter({ guestTokens: broken, joinTokens: joinService(clock), limits: createIdentityLimits(clock) }));
      const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
      const { port } = server.address() as AddressInfo;
      const r = await call(`http://127.0.0.1:${port}/api/v1/guest`, { headers: JSON_HEADERS, body: GUEST_BODY });
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      h = await start();
      assertCleanError(r, 500, "INTERNAL_ERROR");
      assert.ok(!r.text.includes("hunter2"));
    });
  });
});

describe("identity/http router — /session request outcomes (§4.1)", () => {
  installConsoleGuard();
  let h: Harness;
  beforeEach(async () => { h = await start(); });
  afterEach(async () => { await h.close(); });

  it("401 AUTH_REQUIRED without a Bearer header, 401 AUTH_INVALID for garbage, 400 for a wrong or missing body", async () => {
    const g = (await postGuest(h)).body;
    assertCleanError(await call(`${h.base}/session`, { headers: JSON_HEADERS, body: "{}" }), 401, "AUTH_REQUIRED");
    assertCleanError(await call(`${h.base}/session`, { headers: bearer("x.y.z"), body: "{}" }), 401, "AUTH_INVALID");
    for (const b of ["", "{\"x\":1}", "[]", "null"]) assertCleanError(await call(`${h.base}/session`, { headers: bearer(g.token), body: b }), 400, "INVALID_REQUEST");
    assertCleanError(await call(`${h.base}/session`, { headers: { authorization: `Bearer ${g.token}` }, body: "{}" }), 400, "INVALID_REQUEST");
  });

  it("rejected /session requests (bad token) debit no session bucket", async () => {
    const g = (await postGuest(h)).body;
    for (let i = 0; i < 30; i++) await call(`${h.base}/session`, { headers: bearer("x.y.z"), body: "{}" });
    for (let i = 0; i < 20; i++) assert.strictEqual((await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" })).status, 200);
  });
});

describe("identity/http router — security review follow-ups", () => {
  installConsoleGuard();

  // N1: IPv4-mapped IPv6 ranges are recognised by address value, not spelling. Each of these
  // spells (part of) ::ffff:0:0/96, which proxy-addr treats as trusting all or half of IPv4.
  for (const entry of ["::ffff:0:0/96", "0:0:0:0:0:ffff:0:0/96", "::ffff:0:0/97"]) {
    it(`N1: refuses the hex-spelled IPv4-mapped range ${entry}`, () => {
      const clock = new FakeClock();
      const services = { guestTokens: guestService(clock), joinTokens: joinService(clock), limits: createIdentityLimits(clock) };
      assert.throws(() => createIdentityRouter(services, { trustProxy: [entry] }), TypeError);
    });
  }

  it("L2: refuses over-broad or netmask trustProxy ranges; accepts specific ones", () => {
    const clock = new FakeClock();
    const services = { guestTokens: guestService(clock), joinTokens: joinService(clock), limits: createIdentityLimits(clock) };
    const refused = [["::ffff:0.0.0.0/96"], ["0.0.0.0/1", "128.0.0.0/1"], ["10.0.0.0/7"], ["::/0"], ["2001:db8::/31"], ["10.0.0.0/255.0.0.0"], ["10.0.0.0/08"], ["::ffff:10.0.0.0/103"], ["10.0.0.0/33"]];
    for (const t of refused) assert.throws(() => createIdentityRouter(services, { trustProxy: t }), TypeError, t.join(","));
    for (const t of [["10.0.0.0/8"], ["127.0.0.1"], ["2001:db8::/32"], ["::ffff:10.0.0.0/104"], ["loopback", "192.168.1.0/24"]]) {
      assert.doesNotThrow(() => createIdentityRouter(services, { trustProxy: t }), t.join(","));
    }
  });

  it("L4: a rate-limited /guest/refresh signs nothing", async () => {
    const clock = new FakeClock();
    const guest = guestService(clock);
    let signed = 0;
    const counting = {
      issue: guest.issue.bind(guest),
      verify: guest.verify.bind(guest),
      checkRefreshable: guest.checkRefreshable.bind(guest),
      refresh: (t: string) => { signed++; return guest.refresh(t); },
    };
    const app = express();
    app.use("/api/v1", createIdentityRouter({ guestTokens: counting, joinTokens: joinService(clock), limits: createIdentityLimits(clock) }));
    const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
      const g = guest.issue();
      for (let i = 0; i < 10; i++) assert.strictEqual((await call(`${base}/guest/refresh`, { headers: bearer(g.token), body: "{}" })).status, 200);
      for (let i = 0; i < 5; i++) assertCleanError(await call(`${base}/guest/refresh`, { headers: bearer(g.token), body: "{}" }), 429, "RATE_LIMITED");
      assert.strictEqual(signed, 10, "only admitted requests reach refresh()");
    } finally {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    }
  });

  it("log guard: no error body carries the guest id", async () => {
    const h = await start();
    try {
      const g = (await postGuest(h)).body;
      h.clock.setSeconds(g.expiresAt + 30);
      const r = await call(`${h.base}/session`, { headers: bearer(g.token), body: "{}" });
      assertCleanError(r, 401, "AUTH_EXPIRED");
      assert.ok(!r.text.includes(g.guestId));
    } finally {
      await h.close();
    }
  });
});
