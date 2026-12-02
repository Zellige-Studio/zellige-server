/**
 * Exact pins for the direct Colyseus dependencies (M2.4 Decision Record rev 2, decision J and AM-7;
 * Implementation Plan rev 1, §2.11, test J-1).
 *
 * Every direct `colyseus` / `@colyseus/*` entry of `package.json` must be an exact version that equals
 * the version recorded in the lockfile root, the version the lockfile resolves, and the version
 * installed in `node_modules`. Transitive packages and non-Colyseus dependencies are out of scope
 * (AM-7).
 */
import assert from "assert";
import { readFileSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url);
const readJson = (path: string): any => JSON.parse(readFileSync(new URL(path, ROOT), "utf8"));

const pkg = readJson("package.json");
const lock = readJson("package-lock.json");

const EXACT = /^\d+\.\d+\.\d+$/;
const isColyseus = (name: string): boolean => name === "colyseus" || name.startsWith("@colyseus/");

/** Every direct dependency of the repository whose name is `colyseus` or `@colyseus/*`. */
const direct: Record<string, string> = {};
for (const group of [pkg.dependencies ?? {}, pkg.devDependencies ?? {}]) {
  for (const [name, range] of Object.entries<string>(group)) if (isColyseus(name)) direct[name] = range;
}

describe("dependency pins: direct Colyseus packages (decision J)", () => {
  it("the six expected direct Colyseus packages are present (AM-7)", () => {
    assert.deepStrictEqual(
      Object.keys(direct).sort(),
      ["@colyseus/loadtest", "@colyseus/schema", "@colyseus/sdk", "@colyseus/testing", "@colyseus/tools", "colyseus"],
    );
  });

  it("J-1: every direct Colyseus dependency is an exact version (no ^, ~, range, tag or url)", () => {
    for (const [name, range] of Object.entries(direct)) {
      assert.match(range, EXACT, `${name}: "${range}" must be an exact x.y.z version`);
    }
  });

  it("J-1: package.json, the lockfile root, the lockfile resolution and node_modules all agree", () => {
    const root = lock.packages[""];
    for (const [name, version] of Object.entries(direct)) {
      const lockRoot = root.dependencies?.[name] ?? root.devDependencies?.[name];
      assert.strictEqual(lockRoot, version, `${name}: lockfile root specifier`);
      assert.strictEqual(lock.packages[`node_modules/${name}`]?.version, version, `${name}: lockfile resolved version`);
      const installed = readJson(`node_modules/${name}/package.json`);
      assert.strictEqual(installed.version, version, `${name}: installed version`);
    }
  });

  it("the pins are the versions M2.3 shipped with (no upgrade or downgrade by decision J)", () => {
    assert.deepStrictEqual(direct, {
      "@colyseus/loadtest": "0.18.4",
      "@colyseus/schema": "5.0.51",
      "@colyseus/sdk": "0.18.10",
      "@colyseus/testing": "0.18.6",
      "@colyseus/tools": "0.18.12",
      colyseus: "0.18.12",
    });
  });
});
