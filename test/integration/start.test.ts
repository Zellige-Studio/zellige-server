/**
 * Synchronous match start (decision 1, C-1; Q-3; Q-1; plan §3.2, §5.1 rows 1, Q-1, Q-3, §5.2
 * "start/lock/leak", "Determinism through the room").
 *
 * The suite injects `rngFactory: () => new DotNetRandom(SEED)`, so every room deals the same
 * match and the events can be compared with the engine's own `startMatch()` for that seed.
 */
import assert from "assert";
import { DotNetRandom, RondaGame } from "../../src/game/index.js";
import { projectEvents } from "../../src/projection/projectEvent.js";
import { RULESET_V1 } from "../../src/protocol/version.js";
import { bootTestServer, type TestServer } from "./support/server.js";
import {
  PUBLIC_OPTS,
  Secrets,
  closedWith,
  delay,
  installConsoleGuard,
  installSuiteHooks,
  join,
  joinError,
  joinToken,
  leave,
  listings,
  lobbyOf,
  messagesOf,
  newGuest,
  newSdk,
  reserveSeat,
  resultFor,
  rosterVersionOf,
  sendReady,
  serverRoom,
  startedMatch,
  typesOf,
  waitFor,
  type Player,
} from "./helpers/harness.js";

const PORT = 2640;
const SEED = 4242;

/** Snapshot fields that belong to the receiving seat only. */
const PRIVATE_SNAPSHOT_FIELDS = ["yourSeat", "yourLastSeq", "yourHand", "yourSealedAnnouncements", "legalCardIds", "announceableRanks", "capturePreviews"];

function withoutPrivate(snapshot: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...snapshot };
  for (const k of PRIVATE_SNAPSHOT_FIELDS) delete copy[k];
  return copy;
}

describe("integration/start: synchronous start, snapshot + events, lock, leak, determinism (Work Stage 2)", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  const guard = installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT, rngFactory: () => new DotNetRandom(SEED) }); });
  after(async () => { await t?.close(); });

  /** Ends a started match (abort) and waits for both closes. */
  async function finish(a: Player, b: Player): Promise<void> {
    await a.room.leave();
    await closedWith(b);
    await waitFor("registry empty", () => t.services.registry.size === 0);
  }

  it("no start until both are Ready; the final Ready starts synchronously in its handler (no await; Starting never observable; Schema Waiting → InProgress)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    const room = serverRoom(a.room.roomId);
    const rv = rosterVersionOf(a);

    // Phases the clients observe through the Schema, and the phase right after each handler call.
    const observed: string[][] = [[], []];
    [a, b].forEach((p, i) => p.room.onStateChange((s: any) => { if (observed[i].at(-1) !== s.phase) observed[i].push(s.phase); }));
    const schemaPhases: string[] = [];
    const sync = room.syncState;
    room.syncState = function (...args: unknown[]) { const r = sync.apply(this, args); schemaPhases.push(this.state.phase); return r; };
    const handler = room.onSetReady;
    const afterHandler: { returned: unknown; phase: string }[] = [];
    room.onSetReady = function (...args: unknown[]) {
      const returned = handler.apply(this, args);
      afterHandler.push({ returned, phase: this.lobby.phase });
      return returned;
    };

    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    await delay(100);
    assert.strictEqual(room.lobby.phase, "Waiting", "one Ready is not enough");
    assert.deepStrictEqual(messagesOf(a, "match_snapshot"), []);
    sendReady(b, 1, true, rv);
    for (const p of [a, b]) await waitFor("events", () => messagesOf(p, "match_events").length === 1);

    assert.deepStrictEqual(afterHandler.map((h) => h.phase), ["Waiting", "InProgress"], "the final Ready's handler returns in InProgress");
    for (const h of afterHandler) assert.ok(!(h.returned instanceof Promise), "the handler is synchronous");
    assert.ok(!schemaPhases.includes("Starting"), `Schema phases: ${schemaPhases}`);
    assert.strictEqual(schemaPhases.at(-1), "InProgress");
    await waitFor("clients see InProgress", () => observed.every((o) => o.at(-1) === "InProgress"));
    for (const o of observed) assert.deepStrictEqual(o, ["Waiting", "InProgress"], "no observable Starting");
    assert.strictEqual(room.state.phase, "InProgress");
    room.syncState = sync;
    room.onSetReady = handler;
    await finish(a, b);
  });

  it("Q-3: each seat receives match_snapshot THEN match_events {fromSeq: 1, toSeq: N} with snapshot.eventSeq === N; no turn_options", async () => {
    const [a, b] = await startedMatch(t, secrets);
    await delay(150);
    for (const [i, p] of [a, b].entries()) {
      const start = typesOf(p).filter((x) => x === "match_snapshot" || x === "match_events" || x === "turn_options");
      assert.deepStrictEqual(start, ["match_snapshot", "match_events"], "snapshot first, then events; no turn_options");
      const snap = messagesOf(p, "match_snapshot")[0];
      const ev = messagesOf(p, "match_events")[0];
      assert.ok(ev.events.length > 0);
      assert.strictEqual(ev.fromSeq, 1);
      assert.strictEqual(ev.toSeq, ev.events.length);
      assert.strictEqual(snap.eventSeq, ev.toSeq, "snapshot eventSeq === N");
      assert.strictEqual(snap.phase, "InProgress");
      assert.strictEqual(snap.yourSeat, i);
      assert.strictEqual(snap.yourLastSeq, 1, "the seat's own Ready was seq 1");
      assert.deepStrictEqual(snap.seats, [{ displayName: "Ana", connected: true }, { displayName: "Bob", connected: true }]);
    }
    assert.strictEqual(lobbyOf(a.room.roomId).lastEventSeq, messagesOf(a, "match_events")[0].toSeq);
    assert.deepStrictEqual(t.services.registry.snapshot().map((e) => e.state), ["inMatch", "inMatch"], "markInMatch at the start");
    await finish(a, b);
  });

  it("leak test: the two snapshots differ only in private fields; neither carries the other's hand (counts only)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const sa = messagesOf(a, "match_snapshot")[0];
    const sb = messagesOf(b, "match_snapshot")[0];
    assert.deepStrictEqual(withoutPrivate(sa), withoutPrivate(sb), "public parts identical");
    assert.ok(sa.yourHand.length > 0 && sb.yourHand.length > 0);
    assert.deepStrictEqual(sa.handCounts, [sa.yourHand.length, sb.yourHand.length]);
    const cardsIn = (s: any): number[] => [
      ...s.table, ...s.yourHand, ...s.legalCardIds,
      ...Object.keys(s.capturePreviews).map(Number), ...Object.values(s.capturePreviews as Record<string, number[]>).flat(),
    ];
    for (const id of sb.yourHand) assert.ok(!cardsIn(sa).includes(id), "A's snapshot never contains B's cards");
    for (const id of sa.yourHand) assert.ok(!cardsIn(sb).includes(id), "B's snapshot never contains A's cards");
    // Events: each seat sees only its own hand in dealStarted.
    const dealA = messagesOf(a, "match_events")[0].events.filter((e: any) => e.type === "dealStarted");
    const dealB = messagesOf(b, "match_events")[0].events.filter((e: any) => e.type === "dealStarted");
    assert.ok(dealA.length > 0);
    for (const [i, e] of dealA.entries()) {
      assert.deepStrictEqual(e.handCounts, dealB[i].handCounts);
      assert.ok(e.yourHand.every((id: number) => !dealB[i].yourHand.includes(id)));
    }
    // The public Schema carries no card, hand, score, guest id or token.
    const schemaText = JSON.stringify(a.room.state.toJSON());
    assert.ok(!schemaText.includes(a.guest.guestId) && !/hand|score|card|token/i.test(schemaText), schemaText);
    await finish(a, b);
  });

  it("determinism: with DotNetRandom(seed) the events sent by the room equal the engine's startMatch() events for that seed (per seat)", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const expected = new RondaGame(RULESET_V1, new DotNetRandom(SEED)).startMatch();
    for (const [seat, p] of [a, b].entries()) {
      assert.deepStrictEqual(messagesOf(p, "match_events")[0].events, JSON.parse(JSON.stringify(projectEvents(seat as 0 | 1, expected))));
    }
    await finish(a, b);
  });

  it("lock: the started room is locked and never matched; a stranger's joinOrCreate creates a new room", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const room = serverRoom(a.room.roomId);
    assert.strictEqual(room.locked, true);
    const listed = (await listings()).find((l) => l.roomId === a.room.roomId);
    assert.strictEqual(listed.locked, true);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.notStrictEqual(c.room.roomId, a.room.roomId);
    await leave(t, c);
    await finish(a, b);
  });

  it("lock across a drop: after a departure the started room is aborted and disposed, never re-listed; a stranger never enters it", async () => {
    const [a, b] = await startedMatch(t, secrets);
    const roomId = a.room.roomId;
    a.room.reconnection.enabled = false;
    await a.room.leave(false); // drop
    await closedWith(b);
    const c = await join(t, secrets, { name: "Cleo" });
    assert.notStrictEqual(c.room.roomId, roomId);
    await waitFor("disposed", () => serverRoom(roomId) === undefined);
    assert.ok(!(await listings()).some((l) => l.roomId === roomId), "never re-listed");
    await leave(t, c);
  });

  it("a seat reserved before the start and joined after it → 7111 ROOM_NOT_JOINABLE (test-only: a third reservation is allowed)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    const room = serverRoom(a.room.roomId);
    room.maxClients = 3; // test-only, so that a reservation can exist while the match starts
    const b = await join(t, secrets, { name: "Bob" });
    const x = await newGuest(t, secrets);
    const jt = await joinToken(t, secrets, x);
    const reservation = await reserveSeat(t, secrets, jt, PUBLIC_OPTS);
    assert.strictEqual(reservation.roomId, a.room.roomId);
    const rv = rosterVersionOf(a);
    sendReady(a, 1, true, rv);
    await resultFor(a, 1);
    sendReady(b, 1, true, rv);
    await waitFor("started", () => messagesOf(b, "match_events").length === 1);
    const err = await newSdk(t).consumeSeatReservation(reservation).then(() => "joined", (e) => ({ code: e.code, message: e.message }));
    assert.deepStrictEqual(err, { code: 7111, message: "ROOM_NOT_JOINABLE" });
    assert.ok(!t.services.registry.has(x.guestId));
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "InProgress", "the match is unaffected");
    await finish(a, b);
  });

  it("Q-1 before the start: sending resync (no handler) disconnects the sender with 4002 → the other gets presence{left}; Colyseus's log line names no room or session id", async () => {
    guard.allowForThisTest(/has no onMessage\(\) handler/); // checked explicitly below
    const a = await join(t, secrets, { name: "Ana" });
    const b = await join(t, secrets, { name: "Bob" });
    a.room.send("resync", { lastEventSeq: 0 });
    assert.strictEqual(await closedWith(a), 4002);
    await waitFor("presence left", () => messagesOf(b, "presence").some((m) => m.status === "left"));
    assert.deepStrictEqual(lobbyOf(b.room.roomId).seats.map((s) => s.seat), [1]);
    const line = guard.lines().find((l) => l.includes("has no onMessage() handler")) ?? "";
    await leave(t, b);
    assert.ok(!line.includes(a.room.roomId), "redaction (plan §5.2): the framework warning contains the room id");
    assert.ok(!line.includes(a.room.sessionId), "redaction (plan §5.2): the framework warning contains the session id");
  });

  it("Q-1 after the start: sending resync disconnects with 4002, which aborts the match (match_finished to the other, close 4000)", async () => {
    guard.allowForThisTest(/has no onMessage\(\) handler/); // redaction of that line is asserted in the previous test
    const [a, b] = await startedMatch(t, secrets);
    a.room.send("resync", { lastEventSeq: 0 });
    assert.strictEqual(await closedWith(a), 4002);
    assert.strictEqual(await closedWith(b), 4000);
    const finished = messagesOf(b, "match_finished");
    assert.strictEqual(finished.length, 1);
    assert.deepStrictEqual([finished[0].reason, finished[0].winnerSeat], ["abandoned", -1]);
    await waitFor("registry empty", () => t.services.registry.size === 0);
  });

  it("a Ready player alone never starts the match (both seats required)", async () => {
    const a = await join(t, secrets, { name: "Ana" });
    sendReady(a, 1, true, rosterVersionOf(a));
    assert.deepStrictEqual(await resultFor(a, 1), { seq: 1, ok: true });
    await delay(100);
    assert.strictEqual(lobbyOf(a.room.roomId).phase, "Waiting");
    assert.deepStrictEqual(messagesOf(a, "match_snapshot"), []);
    const err = await joinError(t, secrets, { guest: a.guest });
    assert.strictEqual(err.code, 7106);
    await leave(t, a);
  });
});
