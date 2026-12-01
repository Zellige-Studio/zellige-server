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
