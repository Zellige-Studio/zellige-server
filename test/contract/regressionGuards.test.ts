/**
 * Security and architecture regression guards (M2.3 Implementation Plan rev 4, §2.5, §5.2
 * "Security regressions"; M2-A §14). Added after the independent review (finding M-1).
 *
 * - No `broadcast` of game data and no `allowReconnection` anywhere in the M2.3 server code
 *   (M2.3 has no reconnection holds: decisions 2 and 6).
 * - The production composition uses the CSPRNG `CryptoRandomSource`; a seeded RNG is test-only.
 */
import assert from "assert";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DotNetRandom } from "../../src/game/index.js";
import { systemClock } from "../../src/identity/types.js";
import { CryptoRandomSource } from "../../src/rng/cryptoRandomSource.js";
import { createServerServices } from "../../src/server/composition.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** The M2.3 server code: rooms, server services, wiring and the entry point. */
function serverSources(): { path: string; code: string }[] {
  const files: string[] = [join(ROOT, "src", "app.config.ts"), join(ROOT, "src", "index.ts")];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".ts")) files.push(p);
    }
  };
  walk(join(ROOT, "src", "rooms"));
  walk(join(ROOT, "src", "server"));
  // Strip block and line comments so documentation that names a forbidden call does not count.
  return files.map((path) => ({
    path: path.slice(ROOT.length).replace(/\\/g, "/"),
    code: readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1"),
  }));
}

function services(rngFactory?: () => DotNetRandom) {
  const secret = new TextEncoder().encode(randomBytes(32).toString("base64") + "\n");
  return createServerServices({
    env: { GUEST_TOKEN_KID: "g-guard", GUEST_TOKEN_SECRET_FILE: "/guard/secret" },
    readFile: () => secret,
    clock: systemClock,
    ...(rngFactory ? { rngFactory } : {}),
  });
}

describe("regression guards: M2.3 server code", () => {
  it("covers the expected source set (sanity)", () => {
    const paths = serverSources().map((s) => s.path);
    for (const expected of ["src/app.config.ts", "src/index.ts", "src/rooms/RondaRoom.ts", "src/rooms/lobby.ts", "src/server/composition.ts", "src/server/publicErrors.ts"]) {
      assert.ok(paths.includes(expected), expected);
    }
  });

  it("never broadcasts (game data goes per seat through client.send)", () => {
    for (const { path, code } of serverSources()) {
      assert.ok(!/\bbroadcast\s*\(/.test(code), `${path} calls broadcast(`);
    }
  });

  it("never calls allowReconnection (no reconnection holds in M2.3)", () => {
    for (const { path, code } of serverSources()) {
      assert.ok(!/\ballowReconnection\s*\(/.test(code), `${path} calls allowReconnection(`);
    }
  });

  it("the guards detect a forbidden call (self-check on a synthetic source)", () => {
    assert.ok(/\bbroadcast\s*\(/.test("this.broadcast(\"match_events\", e);"));
    assert.ok(/\ballowReconnection\s*\(/.test("this.allowReconnection(client, 60);"));
  });

  it("the production composition uses CryptoRandomSource; a seeded RNG only by explicit injection", () => {
    const production = services();
    assert.ok(production.roomDeps.rngFactory() instanceof CryptoRandomSource, "default rngFactory must create a CryptoRandomSource");
    assert.notStrictEqual(production.roomDeps.rngFactory(), production.roomDeps.rngFactory(), "a fresh RNG per match");
    const injected = services(() => new DotNetRandom(7));
    assert.ok(injected.roomDeps.rngFactory() instanceof DotNetRandom, "test injection is honoured");
  });
});

/**
 * M2.4 additions (Implementation Plan rev 1, §5.1: AM-8 `matchStart` guard, G-5 limiter source
 * search, I-4 guard coverage of the new files, "no await" in the gameplay core).
 */
describe("regression guards: M2.4 additions", () => {
  const strip = (code: string): string => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const read = (path: string): string => strip(readFileSync(join(ROOT, path), "utf8"));

  it("I-4: the scan covers the new M2.4 modules", () => {
    const paths = serverSources().map((s) => s.path);
    for (const expected of ["src/rooms/gameplay.ts", "src/rooms/commandRateLimiter.ts", "src/rooms/sealedAnnouncements.ts", "src/rooms/gameplayPorts.ts"]) {
      assert.ok(paths.includes(expected), expected);
    }
  });

  it("AM-8: the production composition has no matchStart seam; only an explicit test input creates it", () => {
    const production = services();
    assert.ok(!("matchStart" in production.roomDeps), "no matchStart key in the production roomDeps");
    assert.strictEqual(production.roomDeps.matchStart, undefined);
    assert.ok(Object.isFrozen(production.roomDeps), "roomDeps is frozen");
    const secret = new TextEncoder().encode(randomBytes(32).toString("base64") + "\n");
    const scripted = createServerServices({
      env: { GUEST_TOKEN_KID: "g-guard", GUEST_TOKEN_SECRET_FILE: "/guard/secret" },
      readFile: () => secret,
      clock: systemClock,
      matchStart: () => ({ firstDealer: 1 }),
    });
    assert.ok("matchStart" in scripted.roomDeps, "a test input does create it");
  });

  it("AM-8: neither the entry point nor the app wiring mentions matchStart or a test clock", () => {
    for (const file of ["src/index.ts", "src/app.config.ts"]) {
      const code = read(file);
      assert.ok(!/matchStart/.test(code), `${file} must not mention matchStart`);
      assert.ok(!/\bnow\s*:/.test(code), `${file} must not inject a time source`);
    }
  });

  it("AM-8: matchStart is read in exactly one place of the room (the match start) and never from client data", () => {
    const room = read("src/rooms/RondaRoom.ts");
    assert.strictEqual((room.match(/matchStart/g) ?? []).length, 1);
    assert.match(room, /deps\.matchStart\?\.\(\)/);
  });

  it("G-5: the limiter has no randomness, clock, timer, await or logging", () => {
    const code = read("src/rooms/commandRateLimiter.ts");
    for (const forbidden of [/Math\.random/, /\bDate\b/, /\bperformance\b/, /setTimeout|setInterval/, /\bawait\b|\basync\b/, /\bconsole\b/]) {
      assert.ok(!forbidden.test(code), `commandRateLimiter.ts contains ${forbidden}`);
    }
  });

  it("the gameplay core and the sealed-announcement module are synchronous and clock-free", () => {
    for (const file of ["src/rooms/gameplay.ts", "src/rooms/sealedAnnouncements.ts", "src/rooms/lobby.ts"]) {
      const code = read(file);
      for (const forbidden of [/Math\.random/, /\bDate\b/, /\bperformance\b/, /\bawait\b|\basync\b/, /\bconsole\b/, /\bbroadcast\s*\(/, /\ballowReconnection\s*\(/]) {
        assert.ok(!forbidden.test(code), `${file} contains ${forbidden}`);
      }
    }
  });

  it("no command path of the room awaits between the gate and the sends (R13)", () => {
    const room = read("src/rooms/RondaRoom.ts");
    for (const handler of ["onSetReady", "onPlayCard", "onAnnounce", "onResync", "enterFinished", "onInactivityExpired", "onLingerExpired"]) {
      const start = room.indexOf(`private ${handler}(`);
      assert.ok(start >= 0, `${handler} exists`);
      const next = room.indexOf("\n    private ", start + 10);
      const body = room.slice(start, next < 0 ? undefined : next);
      assert.ok(!/\bawait\b/.test(body), `${handler} must not await`);
    }
  });
});
