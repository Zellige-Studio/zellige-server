/**
 * PM2 single-process configuration regression (M2.3 Decision Record rev 7, decisions 12-a, 12-b).
 * Reads `ecosystem.config.cjs`; never writes it.
 */
import assert from "assert";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { installConsoleGuard } from "../identity/support/fixtures.js";

const require = createRequire(import.meta.url);
const ECOSYSTEM_PATH = fileURLToPath(new URL("../../ecosystem.config.cjs", import.meta.url));

describe("server/ecosystem.config.cjs (decision 12)", () => {
  installConsoleGuard();

  it("declares exactly one application with instances === 1 and exec_mode === \"fork\"", () => {
    const config = require(ECOSYSTEM_PATH) as { apps?: Array<Record<string, unknown>> };
    assert.ok(Array.isArray(config.apps), "apps must be an array");
    assert.strictEqual(config.apps.length, 1);
    const [app] = config.apps;
    assert.strictEqual(app.instances, 1);
    assert.strictEqual(app.exec_mode, "fork");
  });

  it("no longer derives the instance count from os.cpus", () => {
    const text = readFileSync(ECOSYSTEM_PATH, "utf8");
    assert.ok(!text.includes("os.cpus"), "ecosystem.config.cjs must not reference os.cpus");
  });
});
