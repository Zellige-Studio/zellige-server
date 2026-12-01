/**
 * Shared helpers for the M2.3 integration suites (Integration-test agent; not the orchestrator's
 * `support/` boot helper).
 *
 * - **Players** are real `@colyseus/sdk` clients, one SDK instance per player, so concurrent
 *   requests never share an auth token. Every SDK room gets a catch-all inbox attached at
 *   creation (before the WebSocket connects), so messages sent during the join (`welcome`) are
 *   never missed. Pattern copied from `test/rooms/rondaRoom.test.ts`.
 * - **Console guard**: every console line printed inside a test is captured and must contain no
 *   token (`eyJ`), guest id, room id, session id or URL query. Colyseus framework lines that
 *   contain none of those are allowed.
 * - **Registry invariant** after every test (`afterEach`), and a fresh matchmaker before every
 *   test (`beforeEach` → `colyseus.cleanup()`).
 */
import assert from "assert";
import { ColyseusSDK } from "@colyseus/sdk";
import { matchMaker } from "colyseus";
import type { TestServer } from "../support/server.js";

export const ROOM = "ronda_1v1";
export const PUBLIC_OPTS = Object.freeze({ protocolVersion: 1, displayName: "Ana", visibility: "public" });

export interface Received {
  readonly type: string | number;
  readonly message: any;
}

/** Every message a client room receives, captured from creation. */
const inboxes = new WeakMap<object, Received[]>();

export const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitFor(what: string, predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) assert.fail(`timed out waiting for: ${what}`);
    await delay(5);
  }
}

// ---------------------------------------------------------------------------
// Secrets registry (for the console guard)
// ---------------------------------------------------------------------------

/** Every identifier a suite has seen: guest ids, tokens, room ids, session ids. */
export class Secrets {
  private readonly values = new Set<string>();
  add(...values: unknown[]): void {
    for (const v of values) if (typeof v === "string" && v.length >= 6) this.values.add(v);
  }
  list(): string[] {
    return [...this.values];
  }
}

// ---------------------------------------------------------------------------
// Console guard
// ---------------------------------------------------------------------------

export interface ConsoleGuard {
  /** Lines captured during the current test. */
  lines(): readonly string[];
  /** Lines matching `pattern` are exempt from the forbidden-content check for the current test only. */
  allowForThisTest(pattern: RegExp): void;
}

const URL_QUERY = /[?&][A-Za-z_][A-Za-z0-9_]*=/;

/** Registers beforeEach/afterEach hooks in the calling `describe`. */
export function installConsoleGuard(secrets: Secrets): ConsoleGuard {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  let saved: Partial<Record<(typeof methods)[number], (...a: unknown[]) => void>> = {};
  let captured: string[] = [];
  let allowed: RegExp[] = [];
  beforeEach(() => {
    captured = [];
    allowed = [];
    saved = {};
    for (const m of methods) {
      saved[m] = console[m];
      console[m] = (...args: unknown[]) => {
        captured.push(args.map((a) => (a instanceof Error ? `${a.stack ?? a.message}` : String(a))).join(" "));
      };
    }
  });
  afterEach(() => {
    for (const m of methods) console[m] = saved[m] as never;
    const all = secrets.list();
    for (const line of captured) {
      if (allowed.some((p) => p.test(line))) continue;
      const shown = line.slice(0, 120).replace(/eyJ[\w.-]*/g, "<jwt>");
      assert.ok(!line.includes("eyJ"), `console output contains a token: ${shown}`);
      assert.ok(!URL_QUERY.test(line), `console output contains a URL query: ${shown}`);
      for (const s of all) assert.ok(!line.includes(s), `console output leaked an identifier: ${shown.split(s).join("<id>")}`);
    }
  });
  return {
    lines: () => captured,
    allowForThisTest: (p) => { allowed.push(p); },
  };
}

// ---------------------------------------------------------------------------
// Suite lifecycle
// ---------------------------------------------------------------------------

/**
 * - `before` / `after`: the process-global matchmaker room handlers are restored as found.
 *   `createAppConfig()` (through `bootTestServer`) re-registers `ronda_1v1`; other test files
 *   (e.g. `test/rooms/rondaRoom.test.ts`) register their own `ronda_1v1` at module load and
 *   expect it to still be in place when they boot later.
 * - `beforeEach`: fresh matchmaker. `afterEach`: the registry invariant (after every test).
 *
 * Call it before the suite's own `before(boot)` / `after(close)`.
 */
export function installSuiteHooks(server: () => TestServer): void {
  let saved: Record<string, unknown> = {};
  before(() => { saved = { ...matchMaker.getAllHandlers() }; });
  after(() => {
    for (const name of Object.keys(matchMaker.getAllHandlers())) {
      if (!(name in saved)) matchMaker.removeRoomType(name);
    }
    for (const handler of Object.values(saved)) matchMaker.addRoomType(handler as any);
  });
  beforeEach(async () => {
    await server().colyseus.cleanup();
    await waitFor("registry empty after cleanup", () => server().services.registry.size === 0);
  });
  afterEach(async () => {
    const t = server();
    if (t === undefined) return;
    await delay(20); // let in-flight server-side leave/dispose handlers finish
    await t.assertRegistryInvariant();
  });
}

// ---------------------------------------------------------------------------
// SDK clients and players
// ---------------------------------------------------------------------------

export function wsEndpoint(t: TestServer): string {
  return t.baseUrl.replace(/^http/, "ws");
}

/** A fresh SDK whose rooms get a catch-all inbox before connecting. */
export function newSdk(t: TestServer): ColyseusSDK {
  const sdk = new ColyseusSDK(wsEndpoint(t));
  const anySdk = sdk as any;
  const createRoom = anySdk.createRoom.bind(sdk);
  anySdk.createRoom = (...args: unknown[]) => {
    const room = createRoom(...args);
    const inbox: Received[] = [];
    room.onMessage("*", (type: string | number, message: unknown) => { inbox.push({ type, message }); });
    inboxes.set(room, inbox);
    return room;
  };
  return sdk;
}

export interface Guest {
  readonly guestId: string;
  readonly token: string;
}

export interface Player {
  readonly guest: Guest;
  readonly sdk: ColyseusSDK;
  readonly joinToken: string;
  readonly room: any;
  readonly inbox: Received[];
  readonly leaveCodes: number[];
  readonly dropCodes: number[];
  readonly reconnects: number[];
}

export async function newGuest(t: TestServer, secrets: Secrets): Promise<Guest> {
  const g = await t.newGuest();
  secrets.add(g.guestId, g.token);
  return { guestId: g.guestId, token: g.token };
}

export async function joinToken(t: TestServer, secrets: Secrets, guest: Guest): Promise<string> {
  const jt = await t.session(guest.token);
  secrets.add(jt);
  return jt;
}

/** Wraps a connected SDK room into a {@link Player}. */
export function track(secrets: Secrets, guest: Guest, sdk: ColyseusSDK, jt: string, room: any): Player {
  secrets.add(room.roomId, room.sessionId, room.reconnectionToken);
  const inbox = inboxes.get(room) ?? [];
  const leaveCodes: number[] = [];
  const dropCodes: number[] = [];
  const reconnects: number[] = [];
  room.onLeave((code: number) => { leaveCodes.push(code); inbox.push({ type: "(leave)", message: code }); });
  room.onDrop((code: number) => { dropCodes.push(code); });
  room.onReconnect(() => { reconnects.push(Date.now()); });
  return { guest, sdk, joinToken: jt, room, inbox, leaveCodes, dropCodes, reconnects };
}

export interface JoinInput {
  readonly name?: string;
  readonly options?: Record<string, unknown>;
  readonly guest?: Guest;
  readonly token?: string;
}

/** guest → session → joinOrCreate (one fresh join token per matchmaking call). */
export async function join(t: TestServer, secrets: Secrets, input: JoinInput = {}): Promise<Player> {
  const guest = input.guest ?? await newGuest(t, secrets);
  const jt = input.token ?? await joinToken(t, secrets, guest);
  const sdk = newSdk(t);
  sdk.auth.token = jt;
  const options = { ...(input.options ?? PUBLIC_OPTS), ...(input.name !== undefined ? { displayName: input.name } : {}) };
  const room: any = await sdk.joinOrCreate(ROOM, options);
  return track(secrets, guest, sdk, jt, room);
}

export interface Rejection {
  readonly code: unknown;
  readonly message: unknown;
}

/** A matchmaking call that must fail. Returns the SDK error's numeric code and message. */
export async function joinError(t: TestServer, secrets: Secrets, input: JoinInput = {}): Promise<Rejection> {
  const guest = input.guest ?? await newGuest(t, secrets);
  const jt = input.token ?? await joinToken(t, secrets, guest);
  const sdk = newSdk(t);
  sdk.auth.token = jt;
  const options = { ...(input.options ?? PUBLIC_OPTS), ...(input.name !== undefined ? { displayName: input.name } : {}) };
  return expectRejection(sdk.joinOrCreate(ROOM, options));
}

export async function expectRejection(p: Promise<any>): Promise<Rejection> {
  let room: any;
  try {
    room = await p;
  } catch (e) {
    return { code: (e as { code?: unknown }).code, message: (e as Error).message };
  }
  await room?.leave?.();
  return assert.fail("the matchmaking call was expected to fail");
}

export function messagesOf(p: Player, type: string): any[] {
  return p.inbox.filter((m) => m.type === type).map((m) => m.message);
}

export function inboxOf(room: object): Received[] {
  return inboxes.get(room) ?? [];
}

// ---------------------------------------------------------------------------
// Server-side views (test-only reads)
// ---------------------------------------------------------------------------

export function serverRoom(roomId: string): any {
  return matchMaker.getLocalRoomById(roomId);
}

export interface SeatView {
  readonly seat: number;
  readonly guestId: string;
  readonly sessionId: string;
  readonly reservationId: string;
  readonly displayName: string;
  readonly connected: boolean;
  readonly ready: boolean;
}

export function lobbyOf(roomId: string): { seats: readonly SeatView[]; rosterVersion: number; lastEventSeq: number; phase: string; seatOf(s: string): SeatView | undefined } {
  return serverRoom(roomId).lobby;
}

/** The public Schema as the client decoded it. */
export function stateSeats(p: Player): { seat: number; displayName: string; connected: boolean; ready: boolean }[] {
  const seats = p.room.state?.seats;
  return seats ? [...seats].map((s: any) => ({ seat: s.seat, displayName: s.displayName, connected: s.connected, ready: s.ready })) : [];
}

export async function listings(): Promise<any[]> {
  return matchMaker.query({ name: ROOM });
}

// ---------------------------------------------------------------------------
// Raw HTTP matchmaking
// ---------------------------------------------------------------------------

export interface RawResponse {
  readonly status: number;
  readonly text: string;
  readonly json: any;
}

/** `POST /matchmake/<method>/<roomNameOrId>` with an optional Bearer token. */
export async function rawMatchmake(t: TestServer, method: string, target: string, body: unknown, bearer?: string): Promise<RawResponse> {
  return t.post(`/matchmake/${method}/${target}`, body, bearer);
}

/** Raw HTTP `joinOrCreate` that only reserves a seat (no WebSocket). Returns the seat reservation. */
export async function reserveSeat(t: TestServer, secrets: Secrets, jt: string, options: Record<string, unknown> = PUBLIC_OPTS): Promise<any> {
  const r = await rawMatchmake(t, "joinOrCreate", ROOM, options, jt);
  assert.strictEqual(r.status, 200, `seat reservation failed: ${r.status} ${r.text.replace(/eyJ[\w.-]*/g, "<jwt>")}`);
  secrets.add(r.json.roomId, r.json.sessionId);
  return r.json;
}

/** Opens the WebSocket for a seat reservation obtained over raw HTTP. */
export async function consume(secrets: Secrets, guest: Guest, sdk: ColyseusSDK, jt: string, reservation: any): Promise<Player> {
  const room: any = await sdk.consumeSeatReservation(reservation);
  return track(secrets, guest, sdk, jt, room);
}

/** Leaves (consented) and waits until the server released the seat. */
export async function leave(t: TestServer, p: Player): Promise<void> {
  const sessionId = p.room.sessionId;
  await p.room.leave();
  await waitFor("server released the seat", () => !t.services.registry.snapshot().some((e) => e.sessionId === sessionId));
}

// ---------------------------------------------------------------------------
// Work Stage 2: set_ready, results, start
// ---------------------------------------------------------------------------

/** Sends `set_ready {seq, ready, rosterVersion}` (M2.1 `SetReadyMessage`). */
export function sendReady(p: Player, seq: number, ready: boolean, rosterVersion: number): void {
  p.room.send("set_ready", { seq, ready, rosterVersion });
}

/** Every `command_result` the player received, in order. */
export function results(p: Player): any[] {
  return messagesOf(p, "command_result");
}

/** Waits for the `n`-th `command_result` carrying `seq` (1-based) and returns it. */
export async function resultFor(p: Player, seq: number, n = 1, timeoutMs = 4000): Promise<any> {
  await waitFor(`command_result #${n} for seq ${seq}`, () => results(p).filter((r) => r.seq === seq).length >= n, timeoutMs);
  return results(p).filter((r) => r.seq === seq)[n - 1];
}

/** Message types in arrival order (including the synthetic "(leave)"). */
export function typesOf(p: Player): (string | number)[] {
  return p.inbox.map((m) => m.type);
}

/** The server room's current `rosterVersion` (lobby). */
export function rosterVersionOf(p: Player): number {
  return lobbyOf(p.room.roomId).rosterVersion;
}

/**
 * Two players join one room and both send Ready with the current `rosterVersion`; resolves once
 * both received `match_snapshot` and `match_events`.
 */
export async function startedMatch(t: TestServer, secrets: Secrets, names: [string, string] = ["Ana", "Bob"]): Promise<[Player, Player]> {
  const a = await join(t, secrets, { name: names[0] });
  const b = await join(t, secrets, { name: names[1] });
  assert.strictEqual(b.room.roomId, a.room.roomId);
  const rv = rosterVersionOf(a);
  sendReady(a, 1, true, rv);
  await resultFor(a, 1);
  sendReady(b, 1, true, rv);
  for (const p of [a, b]) await waitFor("start messages", () => messagesOf(p, "match_events").length === 1);
  return [a, b];
}

/** Waits until the player's connection was closed and returns the close code. */
export async function closedWith(p: Player, timeoutMs = 4000): Promise<number> {
  await waitFor("closed", () => p.leaveCodes.length >= 1, timeoutMs);
  return p.leaveCodes[0];
}
