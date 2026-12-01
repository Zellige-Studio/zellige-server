/**
 * Process-wide drain flag (M2.3 Decision Record rev 7, decision 9).
 */
import assert from "assert";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { DrainState } from "../../src/server/drainState.js";
import type { DrainStateLike } from "../../src/server/composition.js";

describe("server/drainState (decision 9)", () => {
  installConsoleGuard();

  it("starts not draining", () => {
    const drain: DrainStateLike = new DrainState();
    assert.strictEqual(drain.isDraining(), false);
  });

  it("beginDrain sets draining", () => {
    const drain = new DrainState();
    drain.beginDrain();
    assert.strictEqual(drain.isDraining(), true);
  });

  it("beginDrain is idempotent and one-way", () => {
    const drain = new DrainState();
    drain.beginDrain();
    drain.beginDrain();
    assert.strictEqual(drain.isDraining(), true);
    assert.strictEqual(drain.isDraining(), true);
  });

  it("instances are independent", () => {
    const a = new DrainState();
    const b = new DrainState();
    a.beginDrain();
    assert.strictEqual(b.isDraining(), false);
  });
});
