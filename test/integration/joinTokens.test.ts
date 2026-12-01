/**
 * Join tokens through the real composed server (M2-A §14 JI-1 … JI-8 as applicable in M2.3;
 * M2.2 contract §4, §5; plan §5.2 "Authentication and replay").
 *
 * - JI-1 replay; JI-2 concurrent consumption; JI-3 same-request retry (smoke); JI-4 expiry;
 *   JI-5 consumed-but-failed recovery; JI-6 restart key; JI-7 URL copy; JI-8 numeric codes.
 * - `create` / `joinById` / `join` are not exposed in M2.3 (decision 10-ii): a replay through
 *   them is answered 520 before any token check (covered in `errors.test.ts`).
 */
import assert from "assert";
import { matchMaker } from "colyseus";
import { JoinTokenService } from "../../src/identity/joinTokens.js";
import { createJoinSigningKey } from "../../src/identity/keys.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  ROOM,
  Secrets,
  consume,
  delay,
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
  waitFor,
} from "./helpers/harness.js";

const PORT = 2632;

/** A controllable clock: the system time plus an adjustable offset (ms). */
const clock = { offsetMs: 0, now: (): number => Date.now() + clock.offsetMs };

describe("integration/joinTokens: JI-1 … JI-8 through the composed server", function () {
  this.timeout(30_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT, clock }); });
  after(async () => { await t?.close(); });
  afterEach(() => { clock.offsetMs = 0; });

  it("JI-1 replay: a consumed token in a second joinOrCreate → 7104 JOIN_TOKEN_CONSUMED; no room created, no seat reserved", async () => {
    const a = await join(t, secrets);
    await leave(t, a); // the room disposes: nothing left to join
    await waitFor("room disposed", () => serverRoom(a.room.roomId) === undefined);

    const viaSdk = await joinError(t, secrets, { guest: a.guest, token: a.joinToken });
    assert.deepStrictEqual(viaSdk, { code: 7104, message: "JOIN_TOKEN_CONSUMED" });
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, a.joinToken);
    assert.deepStrictEqual([raw.status, raw.json], [401, { code: 7104, error: "JOIN_TOKEN_CONSUMED" }]);
    assert.deepStrictEqual(await listings(), [], "no room created");
    assert.strictEqual(t.services.registry.size, 0);
  });

  it("JI-1 replay by the same guest while it is seated → 7106 (the §5 step-5d pre-check precedes consumption); after its leave → 7104", async () => {
    const a = await join(t, secrets);
    // The guest is seated, so the pre-check (§5 step 5d) answers first: ALREADY_IN_MATCH for the same guest.
    const same = await joinError(t, secrets, { guest: a.guest, token: a.joinToken });
    assert.deepStrictEqual(same, { code: 7106, message: "ALREADY_IN_MATCH" });
    await leave(t, a);
    const after = await joinError(t, secrets, { guest: a.guest, token: a.joinToken });
    assert.deepStrictEqual(after, { code: 7104, message: "JOIN_TOKEN_CONSUMED" });
  });

  it("JI-2 concurrent consumption: three SDK clients race one token → exactly one seat; the others get 7104", async () => {
    const guest = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, guest);
    const sdks = [newSdk(t), newSdk(t), newSdk(t)];
    for (const s of sdks) s.auth.token = jt;
    const results = await Promise.allSettled(sdks.map((s) => s.joinOrCreate(ROOM, PUBLIC_OPTS)));
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
    const failed = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.strictEqual(ok.length, 1, "exactly one winner");
    for (const f of failed) {
      assert.deepStrictEqual({ code: f.reason.code, message: f.reason.message }, { code: 7104, message: "JOIN_TOKEN_CONSUMED" });
    }
    const room = ok[0].value;
    secrets.add(room.roomId, room.sessionId);
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.guestId), [guest.guestId]);
    const listed = await listings();
    assert.strictEqual(listed.length, 1);
    assert.strictEqual(listed[0].clients, 1, "one seat reserved/used in total");
    await room.leave();
    await waitFor("released", () => t.services.registry.size === 0);
  });

  it("JI-3 same-request retry (smoke): a SeatReservationError retry inside one joinOrCreate re-enters onAuth with the same context and succeeds", async () => {
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    const original = room._reserveSeat;
    let refusals = 0;
    room._reserveSeat = function (...args: unknown[]) {
      if (refusals === 0) { refusals++; return Promise.resolve(false); } // "already full" once → SeatReservationError → retry
      return original.apply(this, args);
    };
    let authCalls = 0;
    const consumeSpy = t.services.joinTokens.consume.bind(t.services.joinTokens);
    (t.services.joinTokens as any).consume = (...args: [string, number, object]) => { authCalls++; return consumeSpy(...args); };
    try {
      const b = await join(t, secrets);
      assert.strictEqual(refusals, 1, "the first seat reservation was refused");
      assert.strictEqual(authCalls, 2, "onAuth ran twice for one request (retry)");
      assert.strictEqual(b.room.roomId, a.room.roomId, "the retry joined the same room with the same single token");
      await leave(t, b);
    } finally {
      delete (t.services.joinTokens as any).consume;
      room._reserveSeat = original;
    }
    await leave(t, a);
  });

  it("JI-4 expiry: an expired token → 7103 AUTH_EXPIRED (HTTP 401); a fresh token succeeds", async () => {
    const guest = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, guest);
    clock.offsetMs = (600 + 30 + 1) * 1000; // lifetime 600 s + tolerance 30 s, then 1 s more
    const viaSdk = await joinError(t, secrets, { guest, token: jt });
    assert.deepStrictEqual(viaSdk, { code: 7103, message: "AUTH_EXPIRED" });
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, jt);
    assert.deepStrictEqual([raw.status, raw.json], [401, { code: 7103, error: "AUTH_EXPIRED" }]);
    assert.strictEqual(t.services.registry.size, 0);
    // Inside lifetime + tolerance it is still accepted (exact boundaries are unit-tested in M2.2).
    const jt2 = await joinToken(t, secrets, guest); // issued at the shifted time
    clock.offsetMs += (600 + 30 - 2) * 1000; // still inside lifetime + tolerance (2 s margin for flooring)
    const ok = await join(t, secrets, { guest, token: jt2 });
    await leave(t, ok);
  });

  it("JI-5 (a) consumed-but-failed: onJoin rejects (ROOM_NOT_JOINABLE) after the token was consumed → a fresh token succeeds; no ghost", async () => {
    // Test-only: allow Colyseus to reserve a third seat so that the room's own onJoin refuses it.
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    room.maxClients = 3;
    const b = await join(t, secrets);
    assert.strictEqual(b.room.roomId, a.room.roomId);
    const c = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, c);
    const err = await joinError(t, secrets, { guest: c, token: jt });
    assert.deepStrictEqual(err, { code: 7111, message: "ROOM_NOT_JOINABLE" });
    assert.ok(!t.services.registry.has(c.guestId), "no ALREADY_IN_MATCH ghost");
    room.maxClients = 2;
    await room.lock(); // test-only: keep the (now over-reserved) room out of matchmaking
    // The consumed token cannot be reused…
    const replay = await joinError(t, secrets, { guest: c, token: jt });
    assert.deepStrictEqual(replay, { code: 7104, message: "JOIN_TOKEN_CONSUMED" });
    // …but a fresh token from the guest credential succeeds.
    const c2 = await join(t, secrets, { guest: c });
    assert.notStrictEqual(c2.room.roomId, a.room.roomId, "the full room is skipped");
    for (const p of [a, b, c2]) await leave(t, p);
  });

  it("JI-5 (a') consumed-but-failed: onJoin rejects ALREADY_IN_MATCH (two reservations, one guest) → after the leave a fresh token succeeds", async () => {
    const g = await newGuest(t, secrets);
    const jt1 = await joinToken(t, secrets, g);
    const jt2 = await joinToken(t, secrets, g);
    const r1 = await reserveSeat(t, secrets, jt1); // both pass onAuth: the guest is not seated yet
    const r2 = await reserveSeat(t, secrets, jt2);
    assert.strictEqual(r1.roomId, r2.roomId);
    const p1 = await consume(secrets, g, newSdk(t), jt1, r1);
    const err = await expectRejection(newSdk(t).consumeSeatReservation(r2));
    assert.deepStrictEqual(err, { code: 7106, message: "ALREADY_IN_MATCH" });
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.sessionId), [p1.room.sessionId]);
    await leave(t, p1);
    const again = await join(t, secrets, { guest: g });
    await leave(t, again);
  });

  it("JI-5 (b) consumed, WebSocket never opened: the seat reservation expires → a fresh token succeeds; no ghost", async () => {
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    room.seatReservationTimeout = 1; // test-only: 1 s instead of 15 s
    const x = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, x);
    const reservation = await reserveSeat(t, secrets, jt);
    assert.strictEqual(reservation.roomId, a.room.roomId);
    assert.strictEqual((await listings())[0].clients, 2, "the reserved seat counts");
    await waitFor("reservation expired", () => room.clients.length === 1 && room._reservedSeats[reservation.sessionId] === undefined, 4000);
    assert.ok(!t.services.registry.has(x.guestId), "no ghost: onJoin never ran");
    const x2 = await join(t, secrets, { guest: x });
    assert.strictEqual(x2.room.roomId, a.room.roomId, "the expired seat is free again");
    await leave(t, x2);
    await leave(t, a);
  });

  it("JI-5 (c) consumed, HTTP response aborted by the client → a fresh token succeeds; no ghost", async () => {
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    room.seatReservationTimeout = 1;
    const x = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, x);
    const ac = new AbortController();
    const pending = fetch(`${t.baseUrl}/matchmake/joinOrCreate/${ROOM}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${jt}` },
      body: JSON.stringify(PUBLIC_OPTS),
      signal: ac.signal,
    }).then(() => "completed", () => "aborted");
    await delay(1);
    ac.abort();
    await pending;
    await delay(1300); // any reservation made for the aborted request has expired
    assert.ok(!t.services.registry.has(x.guestId), "no ghost");
    const x2 = await join(t, secrets, { guest: x });
    assert.strictEqual(x2.room.roomId, a.room.roomId);
    await leave(t, x2);
    await leave(t, a);
  });

  it("JI-6 restart: a token signed by another JoinTokenService key (a previous process) → 7102 AUTH_INVALID; a fresh token succeeds", async () => {
    const guest = await newGuest(t, secrets);
    const previous = new JoinTokenService({ key: createJoinSigningKey(), clock });
    const old = previous.issue(guest.guestId).joinToken;
    secrets.add(old);
    const err = await joinError(t, secrets, { guest, token: old });
    assert.deepStrictEqual(err, { code: 7102, message: "AUTH_INVALID" });
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, old);
    assert.deepStrictEqual([raw.status, raw.json], [401, { code: 7102, error: "AUTH_INVALID" }]);
    const ok = await join(t, secrets, { guest });
    await leave(t, ok);
  });

  it("JI-7 URL copy: the _authToken of a successful join's WebSocket URL is rejected for any later matchmaking call", async () => {
    const a = await join(t, secrets);
    const url = (a.sdk as any).buildEndpoint({ processId: "p", roomId: a.room.roomId }, { sessionId: a.room.sessionId });
    const copied = new URL(url).searchParams.get("_authToken");
    assert.strictEqual(copied, a.joinToken, "the SDK puts the join token in the WebSocket URL");
    await leave(t, a);
    const raw = await rawMatchmake(t, "joinOrCreate", ROOM, PUBLIC_OPTS, copied);
    assert.deepStrictEqual([raw.status, raw.json], [401, { code: 7104, error: "JOIN_TOKEN_CONSUMED" }]);
    const viaSdk = await joinError(t, secrets, { guest: a.guest, token: copied });
    assert.deepStrictEqual(viaSdk, { code: 7104, message: "JOIN_TOKEN_CONSUMED" });
  });

  it("JI-8: every matchmaking rejection reaches the SDK with its numeric code and symbolic name, never 523", async () => {
    const guest = await newGuest(t, secrets);
    const seated = await join(t, secrets);
    const cases: { label: string; token?: string | null; options?: Record<string, unknown>; guest?: typeof guest; expect: [number, string] }[] = [
      { label: "no token", token: null, expect: [7101, "AUTH_REQUIRED"] },
      { label: "garbage token", token: "not.a.jwt", expect: [7102, "AUTH_INVALID"] },
      { label: "protocolVersion 2", options: { ...PUBLIC_OPTS, protocolVersion: 2 }, expect: [7105, "UPDATE_REQUIRED"] },
      { label: "protocolVersion missing", options: { displayName: "Ana", visibility: "public" }, expect: [7105, "UPDATE_REQUIRED"] },
      { label: "displayName not a string", options: { ...PUBLIC_OPTS, displayName: 42 }, expect: [7109, "INVALID_OPTIONS"] },
      { label: "visibility private (onCreate)", options: { ...PUBLIC_OPTS, visibility: "private" }, expect: [7109, "INVALID_OPTIONS"] },
      { label: "guest already seated", guest: seated.guest, expect: [7106, "ALREADY_IN_MATCH"] },
    ];
    for (const c of cases) {
      const g = c.guest ?? guest;
      const sdk = newSdk(t);
      if (c.token !== null) sdk.auth.token = c.token ?? await joinToken(t, secrets, g);
      const err = await expectRejection(sdk.joinOrCreate(ROOM, c.options ?? PUBLIC_OPTS));
      assert.strictEqual(typeof err.code, "number", c.label);
      assert.notStrictEqual(err.code, 523, c.label);
      assert.deepStrictEqual([err.code, err.message], c.expect, c.label);
    }
    assert.deepStrictEqual(t.diagnostics, [], "no rejection was mapped to INTERNAL_ERROR");
    assert.strictEqual((await matchMaker.query({ name: ROOM })).length, 1, "only the seated player's room exists");
    await leave(t, seated);
  });
});
