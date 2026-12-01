/**
 * Starter-template cleanup and Colyseus runtime assumptions (Decision Record rev 7, decision 11;
 * plan §2.8, §5.1 row 11, §5.2 "Colyseus assumptions / runtime compatibility").
 */
import assert from "assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join as joinPath, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  leave,
  lobbyOf,
  messagesOf,
  newGuest,
  rawMatchmake,
  serverRoom,
  waitFor,
} from "./helpers/harness.js";

const PORT = 2638;
const THIS_FILE = resolve(fileURLToPath(import.meta.url));

/** Template references that must be gone (decision 11). Built from parts so this file does not match itself. */
const FORBIDDEN: readonly [string, RegExp][] = [
  ["MyRoom", new RegExp(["My", "Room"].join(""))],
  ["my_room", new RegExp(["my", "_room"].join(""), "i")],
  ["/hi route", new RegExp(`["'\`]/${"hi"}["'\`]`)],
  ["/api/hello", new RegExp(["/api", "/hello"].join(""))],
  ["monitor", new RegExp(["moni", "tor"].join(""), "i")],
  ["playground", new RegExp(["play", "ground"].join(""), "i")],
];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = joinPath(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else out.push(p);
  }
  return out;
}

describe("integration/cleanup: decision 11 and Colyseus runtime checks", function () {
  this.timeout(20_000);
  let t: TestServer;
  const secrets = new Secrets();
  installConsoleGuard(secrets);
  installSuiteHooks(() => t);

  before(async () => { t = await bootTestServer({ port: PORT }); });
  after(async () => { await t?.close(); });

  it("decision 11: no MyRoom / my_room / /hi / /api/hello / monitor / playground reference anywhere in src/ or test/", () => {
    const all = [...files("src"), ...files("test")].filter((f) => resolve(f) !== THIS_FILE);
    assert.ok(all.length > 20, "the search covers the trees");
    const hits: string[] = [];
    for (const f of all) {
      const text = readFileSync(f, "utf8");
      for (const [label, re] of FORBIDDEN) if (re.test(text)) hits.push(`${f}: ${label}`);
    }
    assert.deepStrictEqual(hits, []);
  });

  it("decision 11: GET /hi, /api/hello, /monitor and /playground are not served (404)", async () => {
    for (const path of ["/hi", "/api/hello", "/monitor", "/monitor/", "/playground", "/playground/"]) {
      const r = await fetch(`${t.baseUrl}${path}`);
      await r.text();
      assert.strictEqual(r.status, 404, path);
    }
    const names = Object.keys(matchMaker.getAllHandlers());
    assert.ok(names.includes(ROOM), "ronda_1v1 is registered");
    for (const [label, re] of FORBIDDEN) assert.ok(!names.some((n) => re.test(n)), `no template room registered (${label})`);
  });

  it("runtime: the invokeMethod override is read at call time, and exposedMethods is enforced through it", async () => {
    const controller = matchMaker.controller;
    const installed = controller.invokeMethod;
    const seen: string[] = [];
    controller.invokeMethod = async function (this: unknown, method: string, ...rest: unknown[]) {
      seen.push(method);
      return (installed as any).call(this, method, ...rest);
    };
    try {
      for (const method of ["create", "join", "joinById"]) {
        const r = await rawMatchmake(t, method, ROOM, PUBLIC_OPTS, "tok");
        // The unwrapped Colyseus controller would answer `invalid method "<name>"`; the installed
        // wrapper answers the fixed name.
        assert.deepStrictEqual([r.status, r.json], [520, { code: 520, error: "MATCHMAKE_NO_HANDLER" }], method);
      }
      assert.deepStrictEqual(seen, ["create", "join", "joinById"], "the route calls the current controller.invokeMethod per request");
    } finally {
      controller.invokeMethod = installed;
    }
  });

  it("runtime: an onJoin throw → the seatless client gets no seat; Colyseus calls onDrop then onLeave (both no-ops); registry and roster unchanged", async () => {
    const a = await join(t, secrets);
    const room = serverRoom(a.room.roomId);
    const calls: string[] = [];
    for (const m of ["onDrop", "onLeave"]) {
      const original = room[m];
      room[m] = function (client: any, ...args: unknown[]) {
        calls.push(`${m}:${client.sessionId === a.room.sessionId ? "seated" : "seatless"}`);
        return original.call(this, client, ...args);
      };
    }
    const before = t.services.registry.snapshot();
    const version = lobbyOf(a.room.roomId).rosterVersion;
    const g = await newGuest(t, secrets);
    // A missing visibility bypasses the filter and makes onJoin throw (decision 10).
    const { visibility: _omit, ...noVisibility } = PUBLIC_OPTS;
    const err = await joinError(t, secrets, { guest: g, options: noVisibility });
    assert.deepStrictEqual(err, { code: 7109, message: "INVALID_OPTIONS" });
    await waitFor("both hooks ran", () => calls.length >= 2);
    assert.deepStrictEqual(calls, ["onDrop:seatless", "onLeave:seatless"]);
    assert.deepStrictEqual(t.services.registry.snapshot(), before);
    assert.ok(!t.services.registry.has(g.guestId));
    assert.deepStrictEqual(lobbyOf(a.room.roomId).seats.map((s) => s.sessionId), [a.room.sessionId]);
    assert.strictEqual(lobbyOf(a.room.roomId).rosterVersion, version);
    assert.deepStrictEqual(messagesOf(a, "presence"), [], "the seated player saw nothing");
    assert.strictEqual(room.clients.length, 1);
    await leave(t, a);
  });
});
