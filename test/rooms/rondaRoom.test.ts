/**
 * `RondaRoom` smoke test through real Colyseus (M2.3 Implementation Plan rev 4, §2.3–§2.5,
 * §3.1–§3.6; decisions 1, 2, 3a, 4, 6, 7b, 9, 10; Q-3, Q-4, Q-5, Q-6a).
 *
 * - A **test-only** server: `createRondaRoom(fakeDeps)` registered exactly like production
 *   (`filterBy(["visibility"]).sortBy({ creationSeq: 1 })`), on its own port. Not `app.config.ts`.
 * - `fakeDeps.authenticate` is a stub: token `g:<uuid>:<name>` → `{guestId, displayName}`.
 * - The full integration suites belong to the Integration-test agent; this file stays a smoke test.
 */
import assert from "assert";
import { randomUUID } from "node:crypto";
import { boot, type ColyseusTestServer } from "@colyseus/testing";
import { defineRoom, defineServer, matchMaker } from "colyseus";
import { DotNetRandom, RondaGame } from "../../src/game/index.js";
import { matchmakingError } from "../../src/identity/matchmakingAuth.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import { RULESET_V1 } from "../../src/protocol/version.js";
import { createRondaRoom } from "../../src/rooms/RondaRoom.js";
import { ROOM_NAME, SEAT_COUNT, SERVER_REMOVAL_CLOSE_CODE } from "../../src/rooms/roomConfig.js";
import type { RoomDeps } from "../../src/server/composition.js";
import { FakeDrainState, FakeGuestRegistry } from "./support/fakes.js";

const PORT = 2621;
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_READY_MS = 30_000;
const SEED = 4242;

const registry = new FakeGuestRegistry();
const drain = new FakeDrainState();
const timings = { waitingTtlMs: DEFAULT_TTL_MS, readyTimeoutMs: DEFAULT_READY_MS };
const limits = { maxCommandsPerSeat: 2000 };

const TOKEN = /^g:([0-9a-f-]{36}):(.{1,20})$/;
const fakeDeps: RoomDeps = {
  authenticate: (token) => {
    const m = typeof token === "string" ? TOKEN.exec(token) : null;
    if (m === null) throw matchmakingError("AUTH_INVALID");
    return { guestId: m[1], displayName: m[2] };
  },
  registry,
  drain,
  timings,
  limits,
  rngFactory: () => new DotNetRandom(SEED),
};

const config = defineServer({
  rooms: {
    [ROOM_NAME]: defineRoom(createRondaRoom(fakeDeps)).filterBy(["visibility"]).sortBy({ creationSeq: 1 }),
  },
});

const OPTS = { protocolVersion: 1, displayName: "A", visibility: "public" };

interface Received { readonly type: string | number; readonly message: any }
interface Player {
  readonly guestId: string;
  readonly token: string;
  readonly room: any;
  readonly inbox: Received[];
  readonly leaveCodes: number[];
}

/** Every message a client room receives, captured from creation (before `joinOrCreate` resolves). */
const inboxes = new WeakMap<object, Received[]>();

async function waitFor(what: string, predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * Console capture for room tests. Our room code never prints. Two fixed framework lines are
 * allowed, nothing else: the server's `ServerError <code>: <NAME>` for a rejected create/join in
 * non-production mode (`@colyseus/core` `Debug.mjs` `debugAndPrintError`), and the client SDK's
 * `Room connection was closed unexpectedly (4002): <fixed reason>` after a 4002 close. No output
 * may contain a token, guest id, or (where a test registers them) a room or session id.
 */
function installRoomConsoleGuard(secrets: () => string[]): void {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  let saved: Partial<Record<(typeof methods)[number], (...a: unknown[]) => void>> = {};
  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
    saved = {};
    for (const m of methods) {
      saved[m] = console[m];
      console[m] = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    }
  });
  afterEach(() => {
    for (const m of methods) console[m] = saved[m] as never;
    const unexpected = lines.filter((l) =>
      !/^ServerError 71(0[1-9]|1[0-3]): [A-Z_]+$/.test(l) && !l.startsWith("Room connection was closed unexpectedly (4002): "));
    assert.deepStrictEqual(unexpected.map((l) => l.slice(0, 160)), [], "unexpected console output");
    for (const s of secrets()) for (const l of lines) assert.ok(!l.includes(s), "console output leaked an identifier");
  });
}

describe("rooms/RondaRoom: Colyseus smoke test (Work Stage 1)", function () {
  this.timeout(20_000);
  let colyseus: ColyseusTestServer;
  const issued: string[] = [];
  installRoomConsoleGuard(() => issued);

  before(async () => {
    colyseus = await boot(config, PORT);
    // Attach a catch-all inbox to every SDK room at creation, so no message is missed (and the SDK
    // never warns about an unregistered type).
    const sdk = colyseus.sdk as any;
    const createRoom = sdk.createRoom.bind(sdk);
    sdk.createRoom = (...args: unknown[]) => {
      const room = createRoom(...args);
      const inbox: Received[] = [];
      room.onMessage("*", (type: string | number, message: unknown) => { inbox.push({ type, message }); });
      inboxes.set(room, inbox);
      return room;
    };
  });
  after(async () => { await colyseus?.shutdown(); });
  beforeEach(async () => {
    await colyseus.cleanup();
    registry.reset();
    drain.draining = false;
    timings.waitingTtlMs = DEFAULT_TTL_MS;
    timings.readyTimeoutMs = DEFAULT_READY_MS;
    limits.maxCommandsPerSeat = 2000;
    colyseus.sdk.auth.token = undefined as unknown as string;
  });

  function token(guestId: string, name: string): string {
    issued.push(guestId);
    return `g:${guestId}:${name}`;
  }

  async function join(name: string, options: Record<string, unknown> = OPTS, guestId = randomUUID()): Promise<Player> {
    const t = token(guestId, name);
    colyseus.sdk.auth.token = t;
    const room: any = await colyseus.sdk.joinOrCreate(ROOM_NAME, { ...options, displayName: name });
    const inbox = inboxes.get(room);
    const leaveCodes: number[] = [];
    room.onLeave((code: number) => { leaveCodes.push(code); inbox.push({ type: "(leave)", message: code }); });
    return { guestId, token: t, room, inbox, leaveCodes };
  }

  async function joinError(name: string, options: Record<string, unknown>, guestId = randomUUID()): Promise<{ code: unknown; message: unknown }> {
    colyseus.sdk.auth.token = token(guestId, name);
    try {
      const room: any = await colyseus.sdk.joinOrCreate(ROOM_NAME, { ...options, displayName: name });
      await room.leave();
    } catch (e) {
      return { code: (e as { code?: unknown }).code, message: (e as Error).message };
    }
    return assert.fail("the join was expected to fail");
  }

  const messagesOf = (p: Player, type: string) => p.inbox.filter((m) => m.type === type).map((m) => m.message);
  const serverRoom = (p: Player): any => colyseus.getRoomById(p.room.roomId);
  const stateSeats = (p: Player) => (p.room.state?.seats ? [...p.room.state.seats].map((s: any) => ({ seat: s.seat, displayName: s.displayName, connected: s.connected, ready: s.ready })) : []);

  it("welcome: the joiner receives the exact M2.1 WelcomeMessage (seat 0, Waiting, yourLastSeq 0, no inviteCode)", async () => {
    const a = await join("Alice");
    await waitFor("welcome", () => messagesOf(a, "welcome").length === 1);
    assert.deepStrictEqual(messagesOf(a, "welcome")[0], {
      protocolVersion: 1,
      rulesetVersion: 1,
      roomId: a.room.roomId,
      yourSeat: 0,
      seatCount: SEAT_COUNT,
      visibility: "public",
      phase: "Waiting",
      yourLastSeq: 0,
    });
    assert.deepStrictEqual(registry.snapshot().map((e) => [e.guestId, e.roomId, e.sessionId, e.state]), [[a.guestId, a.room.roomId, a.room.sessionId, "seated"]]);
    await a.room.leave();
  });

  it("two clients → seats 0 and 1 in one room; presence{connected} to the other; Schema seats carry their seat index", async () => {
    const a = await join("Alice");
    const b = await join("Bob");
    assert.strictEqual(b.room.roomId, a.room.roomId);
    await waitFor("b welcome", () => messagesOf(b, "welcome").length === 1);
    assert.strictEqual(messagesOf(b, "welcome")[0].yourSeat, 1);
    await waitFor("presence to A", () => messagesOf(a, "presence").length === 1);
    assert.deepStrictEqual(messagesOf(a, "presence"), [{ seat: 1, status: "connected" }]);
    assert.deepStrictEqual(messagesOf(b, "presence"), [], "the joiner gets welcome, not presence");

    await waitFor("schema with two seats", () => stateSeats(a).length === 2 && stateSeats(b).length === 2);
    for (const p of [a, b]) {
      assert.deepStrictEqual(stateSeats(p), [
        { seat: 0, displayName: "Alice", connected: true, ready: false },
        { seat: 1, displayName: "Bob", connected: true, ready: false },
      ]);
      const st = p.room.state;
      assert.deepStrictEqual(
        { phase: st.phase, visibility: st.visibility, seatCount: st.seatCount, rosterVersion: st.rosterVersion, rulesetVersion: st.rulesetVersion },
        { phase: "Waiting", visibility: "public", seatCount: 2, rosterVersion: 2, rulesetVersion: 1 },
      );
    }
    assert.strictEqual(registry.size, 2);
    await a.room.leave();
    await b.room.leave();
  });

  it("visibility missing or \"private\" with no room → onCreate rejects 7109 INVALID_OPTIONS; nothing reserved", async () => {
    const { visibility: _omit, ...noVisibility } = OPTS;
    for (const options of [noVisibility, { ...OPTS, visibility: "private" }, { ...OPTS, visibility: "PUBLIC" }]) {
      const err = await joinError("Carol", options);
      assert.deepStrictEqual(err, { code: 7109, message: "INVALID_OPTIONS" });
    }
    assert.strictEqual(registry.size, 0);
    assert.deepStrictEqual(await matchMaker.query({ name: ROOM_NAME }), []);
  });

  it("visibility missing while a public room waits → the filter is bypassed, onJoin re-check rejects 7109 (decision 10)", async () => {
    const a = await join("Alice");
    const { visibility: _omit, ...noVisibility } = OPTS;
    const before = registry.snapshot();
    const room = serverRoom(a);
    const onJoin = room.onJoin;
    let onJoinCalls = 0;
    room.onJoin = function (...args: unknown[]) { onJoinCalls++; return onJoin.apply(this, args); };
    const err = await joinError("Mallory", noVisibility);
    assert.deepStrictEqual(err, { code: 7109, message: "INVALID_OPTIONS" });
    assert.strictEqual(onJoinCalls, 1, "matched into the existing public room; rejected by its onJoin");
    assert.strictEqual((await matchMaker.query({ name: ROOM_NAME })).length, 1, "no second room created");
    assert.deepStrictEqual(registry.snapshot(), before);
    assert.strictEqual(room.lobby.size, 1);
    await a.room.leave();
  });

  it("the same guest twice → 7106 ALREADY_IN_MATCH; registry, seats and rosterVersion unchanged", async () => {
    const guestId = randomUUID();
    const a = await join("Alice", OPTS, guestId);
    const before = registry.snapshot();
    const err = await joinError("Alice", OPTS, guestId);
    assert.deepStrictEqual(err, { code: 7106, message: "ALREADY_IN_MATCH" });
    assert.deepStrictEqual(registry.snapshot(), before);
    const lobby = serverRoom(a).lobby;
    assert.strictEqual(lobby.size, 1);
    assert.strictEqual(lobby.rosterVersion, 1);
    assert.deepStrictEqual(messagesOf(a, "presence"), [], "no presence for a rejected join");
    await a.room.leave();
  });

  it("draining → onJoin rejects 7107 SERVER_DRAINING before any reservation (decision 9)", async () => {
    const a = await join("Alice");
    drain.draining = true;
    const calls = registry.calls.length;
    const err = await joinError("Bob", OPTS);
    assert.deepStrictEqual(err, { code: 7107, message: "SERVER_DRAINING" });
    assert.strictEqual(registry.calls.slice(calls).includes("tryReserve"), false);
    assert.strictEqual(registry.size, 1);
    await a.room.leave();
  });

  it("pre-start leave → presence{left}, the other reset to Not Ready, rosterVersion +1, registry released; the vacant seat 0 is refilled", async () => {
    const a = await join("Alice");
    const b = await join("Bob");
    await waitFor("schema with two seats", () => stateSeats(b).length === 2);
    const room = serverRoom(b);
    room.lobby.seatOf(b.room.sessionId).ready = true; // Stage 1 has no set_ready: simulate B Ready

    await a.room.leave();
    await waitFor("presence left to B", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(b, "presence"), [{ seat: 0, status: "left" }]);
    assert.strictEqual(room.lobby.seatOf(b.room.sessionId).ready, false, "D1-a reset");
    assert.strictEqual(room.lobby.rosterVersion, 3);
    await waitFor("schema after leave", () => b.room.state.rosterVersion === 3);
    assert.deepStrictEqual(stateSeats(b), [{ seat: 1, displayName: "Bob", connected: true, ready: false }], "Q-4: the remaining entry keeps seat 1");
    assert.deepStrictEqual(registry.snapshot().map((e) => e.guestId), [b.guestId]);

    const c = await join("Carol");
    assert.strictEqual(c.room.roomId, b.room.roomId, "the vacated seat is matchable again");
    await waitFor("C welcome", () => messagesOf(c, "welcome").length === 1);
    assert.strictEqual(messagesOf(c, "welcome")[0].yourSeat, 0, "lowest free seat");
    await waitFor("schema refilled", () => b.room.state.rosterVersion === 4 && stateSeats(b).length === 2);
    assert.deepStrictEqual(stateSeats(b).map((s) => [s.seat, s.displayName]), [[0, "Carol"], [1, "Bob"]]);
    await b.room.leave();
    await c.room.leave();
  });

  it("waiting TTL expiry → matchmaking_timeout {} then close code 4000; registry released; room disposed (releaseRoom)", async () => {
    timings.waitingTtlMs = 300;
    const a = await join("Alice");
    const roomId = a.room.roomId;
    await waitFor("close", () => a.leaveCodes.length === 1, 4000);
    assert.deepStrictEqual(messagesOf(a, "matchmaking_timeout"), [{}]);
    assert.deepStrictEqual(a.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE], "Q-5: close code 4000");
    const order = a.inbox.map((m) => m.type).filter((t) => t === "matchmaking_timeout" || t === "(leave)");
    assert.deepStrictEqual(order, ["matchmaking_timeout", "(leave)"], "matchmaking_timeout arrives before the close");
    await waitFor("dispose sweep", () => registry.calls.includes(`releaseRoom:${roomId}`));
    assert.strictEqual(registry.size, 0);
    assert.strictEqual(matchMaker.getLocalRoomById(roomId), undefined);
  });

  it("creationSeq is server-assigned: a client value is overwritten, and the older room is chosen first", async () => {
    const a = await join("Alice", { ...OPTS, creationSeq: 999_999 });
    const b = await join("Bob", { ...OPTS, creationSeq: 999_999 });
    const c = await join("Carol", { ...OPTS, creationSeq: -1 }); // room 1 full → creates room 2
    assert.notStrictEqual(c.room.roomId, a.room.roomId);
    const seq1 = serverRoom(a).metadata.creationSeq;
    const seq2 = serverRoom(c).metadata.creationSeq;
    assert.ok(Number.isSafeInteger(seq1) && seq1 >= 1, String(seq1));
    assert.strictEqual(seq2, seq1 + 1, "process-wide counter, one per room");
    assert.deepStrictEqual(serverRoom(c).metadata, { visibility: "public", creationSeq: seq2 });

    await b.room.leave(); // room 1 (older) has a vacancy again; room 2 also waits
    await waitFor("room 1 vacancy", () => serverRoom(a).lobby.size === 1);
    const d = await join("Dave", { ...OPTS, creationSeq: -5 });
    assert.strictEqual(d.room.roomId, a.room.roomId, "oldest waiting room first, whatever the client sends");
    for (const p of [a, c, d]) await p.room.leave();
  });
  // -------------------------------------------------------------------------
  // Work Stage 2 (light; the full suites are the Integration-test agent's)
  // -------------------------------------------------------------------------

  async function fullRoom(): Promise<[Player, Player]> {
    const a = await join("Alice");
    const b = await join("Bob");
    assert.strictEqual(b.room.roomId, a.room.roomId);
    await waitFor("welcomes", () => messagesOf(a, "welcome").length === 1 && messagesOf(b, "welcome").length === 1);
    return [a, b];
  }

  it("set_ready + synchronous start: command_result ok, then match_snapshot → match_events{1..N} per seat; snapshot eventSeq N; no turn_options; locked; inMatch", async () => {
    const [a, b] = await fullRoom();
    a.room.send("set_ready", { seq: 1, ready: true, rosterVersion: 1 }); // stale (before B joined)
    await waitFor("ROSTER_CHANGED", () => messagesOf(a, "command_result").length === 1);
    assert.strictEqual(messagesOf(a, "command_result")[0].code, "ROSTER_CHANGED");
    assert.strictEqual(messagesOf(a, "command_result")[0].roster.rosterVersion, 2);

    a.room.send("set_ready", { seq: 2, ready: true, rosterVersion: 2 });
    await waitFor("A ok", () => messagesOf(a, "command_result").length === 2);
    assert.deepStrictEqual(messagesOf(a, "command_result")[1], { seq: 2, ok: true });
    b.room.send("set_ready", { seq: 1, ready: true, rosterVersion: 2 });
    await waitFor("events to both", () => messagesOf(a, "match_events").length === 1 && messagesOf(b, "match_events").length === 1);

    const engine = new RondaGame(RULESET_V1, new DotNetRandom(SEED));
    const expected = engine.startMatch();
    const scores = [engine.getScore(0), engine.getScore(1)];
    const n = expected.length;
    for (const [seat, p] of [[0, a], [1, b]] as const) {
      const order = p.inbox.map((m) => m.type).filter((t) => ["command_result", "match_snapshot", "match_events", "turn_options"].includes(t as string));
      assert.deepStrictEqual(order.slice(-2), ["match_snapshot", "match_events"], "snapshot first, then events");
      assert.deepStrictEqual(messagesOf(p, "turn_options"), [], "no turn_options (Q-3)");
      const snap = messagesOf(p, "match_snapshot")[0];
      assert.strictEqual(snap.eventSeq, n);
      assert.strictEqual(snap.yourSeat, seat);
      assert.strictEqual(snap.phase, "InProgress");
      assert.strictEqual(snap.yourLastSeq, seat === 0 ? 2 : 1);
      assert.deepStrictEqual(snap.seats, [{ displayName: "Alice", connected: true }, { displayName: "Bob", connected: true }]);
      assert.deepStrictEqual(messagesOf(p, "match_events")[0], { fromSeq: 1, toSeq: n, events: JSON.parse(JSON.stringify(projectEvents(seat, expected))) });
    }
    assert.deepStrictEqual(messagesOf(b, "command_result"), [{ seq: 1, ok: true }]);
    const room = serverRoom(a);
    assert.strictEqual(room.lobby.phase, "InProgress");
    assert.strictEqual(room.lobby.lastEventSeq, n);
    assert.ok(room.game?.isStarted);
    assert.strictEqual(room.locked, true);
    assert.deepStrictEqual(registry.snapshot().map((e) => e.state), ["inMatch", "inMatch"]);
    await waitFor("schema InProgress", () => a.room.state.phase === "InProgress");

    // Decision 6 (stopgap): a departure after the start aborts for the other seat.
    await b.room.leave();
    await waitFor("A closed", () => a.leaveCodes.length === 1);
    assert.deepStrictEqual(messagesOf(a, "match_finished"), [{ reason: "abandoned", winnerSeat: -1, scores, finalEventSeq: n }]);
    assert.deepStrictEqual(a.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE]);
    await waitFor("registry empty", () => registry.size === 0);
  });

  it("Ready timeout: the Not Ready seat gets ready_timeout {} then close 4000; the Ready seat stays, reset, sees presence{left}", async () => {
    timings.readyTimeoutMs = 300;
    const [a, b] = await fullRoom();
    a.room.send("set_ready", { seq: 1, ready: true, rosterVersion: 2 });
    await waitFor("B closed", () => b.leaveCodes.length === 1, 3000);
    const order = b.inbox.map((m) => m.type).filter((t) => t === "ready_timeout" || t === "(leave)");
    assert.deepStrictEqual(order, ["ready_timeout", "(leave)"]);
    assert.deepStrictEqual(messagesOf(b, "ready_timeout"), [{}]);
    assert.deepStrictEqual(b.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE]);
    await waitFor("presence left", () => messagesOf(a, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(a, "presence").at(-1), { seat: 1, status: "left" });
    const lobby = serverRoom(a).lobby;
    assert.deepStrictEqual(lobby.seats.map((s: any) => [s.seat, s.ready]), [[0, false]]);
    assert.strictEqual(lobby.rosterVersion, 3);
    assert.deepStrictEqual(registry.snapshot().map((e) => e.guestId), [a.guestId]);
    await a.room.leave();
  });

  it("Ready timeout, one seat Ready: only the Not Ready seat gets ready_timeout and 4000; the Ready seat stays, presence{left}, rosterVersion +1 once, Ready reset, waiting TTL restarted, room open and listed", async () => {
    timings.readyTimeoutMs = 300;
    const [a, b] = await fullRoom();
    const roomId = a.room.roomId;
    a.room.send("set_ready", { seq: 1, ready: true, rosterVersion: 2 });
    await waitFor("B closed", () => b.leaveCodes.length === 1, 3000);
    assert.deepStrictEqual(messagesOf(b, "ready_timeout"), [{}]);
    assert.deepStrictEqual(b.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE]);
    await waitFor("presence left", () => messagesOf(a, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(a, "presence").filter((m) => m.status === "left"), [{ seat: 1, status: "left" }]);
    assert.deepStrictEqual(messagesOf(a, "ready_timeout"), []);
    assert.deepStrictEqual(a.leaveCodes, []);
    const room = serverRoom(a);
    assert.strictEqual(room.lobby.rosterVersion, 3, "one roster change");
    assert.deepStrictEqual(room.lobby.seats.map((s: any) => [s.seat, s.ready]), [[0, false]]);
    assert.deepStrictEqual(room.lobby.timerState(), { waitingTtl: true, readyTimeout: false });
    assert.strictEqual(room.timers.isScheduled("waitingTtl"), true);
    assert.strictEqual(room.timers.isScheduled("readyTimeout"), false);
    assert.strictEqual((await matchMaker.query({})).filter((r) => r.roomId === roomId).length, 1, "still listed");
    assert.strictEqual(registry.size, 1);
    await a.room.leave();
  });

  it("Ready timeout, nobody Ready: both seats get ready_timeout then close 4000; registry released for both; the room is disconnected and unlisted (decision 4)", async () => {
    timings.readyTimeoutMs = 300;
    const [a, b] = await fullRoom();
    const roomId = a.room.roomId;
    const room = serverRoom(a);
    const disconnectCodes: unknown[] = [];
    const disconnect = room.disconnect.bind(room);
    room.disconnect = (code?: unknown) => { disconnectCodes.push(code); return disconnect(code); };
    await waitFor("both closed", () => a.leaveCodes.length === 1 && b.leaveCodes.length === 1, 4000);
    for (const p of [a, b]) {
      assert.deepStrictEqual(messagesOf(p, "ready_timeout"), [{}]);
      const order = p.inbox.map((m) => m.type).filter((t) => t === "ready_timeout" || t === "(leave)");
      assert.deepStrictEqual(order, ["ready_timeout", "(leave)"], "ready_timeout arrives before the close");
      assert.deepStrictEqual(p.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE]);
    }
    assert.deepStrictEqual(disconnectCodes, [SERVER_REMOVAL_CLOSE_CODE], "closed through disconnect(4000)");
    assert.strictEqual(registry.calls.filter((c) => c === "release").length, 2);
    await waitFor("dispose sweep", () => registry.calls.includes(`releaseRoom:${roomId}`));
    assert.strictEqual(registry.size, 0);
    assert.strictEqual((await matchMaker.query({})).filter((r) => r.roomId === roomId).length, 0, "unlisted");
    assert.strictEqual(matchMaker.getLocalRoomById(roomId), undefined);
  });

  it("Ready timeout, nobody Ready: the emptied room is never refilled; a later joinOrCreate lands in a fresh room", async () => {
    timings.readyTimeoutMs = 300;
    const [a, b] = await fullRoom();
    const oldId = a.room.roomId;
    const oldRoom = serverRoom(a);
    await waitFor("both closed", () => a.leaveCodes.length === 1 && b.leaveCodes.length === 1, 4000);
    await waitFor("old room gone", () => matchMaker.getLocalRoomById(oldId) === undefined);
    const c = await join("Carol");
    assert.notStrictEqual(c.room.roomId, oldId, "not the old room");
    assert.strictEqual(oldRoom.lobby.seats.length, 0, "the old room's seat count stays 0");
    assert.deepStrictEqual(registry.snapshot().map((e) => e.guestId), [c.guestId]);
    await c.room.leave();
  });

  it("Q-6a: at the command limit before the start, the offender gets COMMAND_LIMIT then close 4000; the other stays, sees presence{left}", async () => {
    limits.maxCommandsPerSeat = 2;
    const [a, b] = await fullRoom();
    a.room.send("set_ready", { seq: 1, ready: true, rosterVersion: 2 });
    a.room.send("set_ready", { seq: 2, ready: false, rosterVersion: 2 });
    a.room.send("set_ready", { seq: 3, ready: true, rosterVersion: 2 });
    await waitFor("A closed", () => a.leaveCodes.length === 1);
    assert.deepStrictEqual(messagesOf(a, "command_result"), [{ seq: 1, ok: true }, { seq: 2, ok: true }, { seq: 3, ok: false, code: "COMMAND_LIMIT" }]);
    assert.deepStrictEqual(a.leaveCodes, [SERVER_REMOVAL_CLOSE_CODE]);
    await waitFor("presence left", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    const lobby = serverRoom(b).lobby;
    assert.deepStrictEqual(lobby.seats.map((s: any) => s.sessionId), [b.room.sessionId]);
    assert.strictEqual(lobby.rosterVersion, 3);
    assert.deepStrictEqual(registry.snapshot().map((e) => e.guestId), [b.guestId]);
    await b.room.leave();
  });
  it("Q-1: an unregistered message type (resync) before the start → sender closed with 4002 (a leave), no log line names the room or a session", async () => {
    const [a, b] = await fullRoom();
    issued.push(a.room.roomId, a.room.sessionId, b.room.sessionId);
    a.room.reconnection.enabled = false; // the client side's reconnect attempts are not under test
    a.room.send("resync", { fromEventSeq: 0 });
    await waitFor("A closed", () => a.leaveCodes.length === 1);
    assert.deepStrictEqual(a.leaveCodes, [4002]);
    await waitFor("presence left to B", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(messagesOf(b, "presence").at(-1), { seat: 0, status: "left" });
    assert.strictEqual(serverRoom(b).lobby.rosterVersion, 3);
    assert.deepStrictEqual(registry.snapshot().map((e) => e.guestId), [b.guestId]);
    await b.room.leave();
  });
});
