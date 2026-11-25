/** Checks the lead's src/protocol/codes.ts against the M2-A §8.4 "command_result codes" table. */
import assert from "assert";
import {
  CACHED_COMMAND_CODES,
  UNCACHED_COMMAND_CODES,
  isCachedCommandCode,
  isUncachedCommandCode,
} from "../../src/protocol/codes.js";

/** §8.4 table, row "Rule or state rejection of an accepted seq" (cached: Yes). */
const REPORT_CACHED = [
  "NOT_YOUR_TURN",
  "CARD_NOT_IN_HAND",
  "ILLEGAL_CARD",
  "ANNOUNCE_NOT_ALLOWED",
  "MATCH_NOT_ACTIVE",
  "MATCH_ALREADY_STARTED",
  "NOT_WAITING",
  "ROSTER_CHANGED",
  "INTERNAL_ERROR",
];

/** §8.4 table, row "The sequence gate or a limiter; the seq is not accepted" (cached: No). */
const REPORT_UNCACHED = ["SEQ_GAP", "SEQ_CONFLICT", "RATE_LIMITED", "COMMAND_LIMIT"];

describe("protocol/codes", () => {
  it("CACHED_COMMAND_CODES exactly matches the report", () => {
    assert.deepStrictEqual([...CACHED_COMMAND_CODES].sort(), [...REPORT_CACHED].sort());
    assert.strictEqual(new Set(CACHED_COMMAND_CODES).size, CACHED_COMMAND_CODES.length, "no duplicates");
  });

  it("UNCACHED_COMMAND_CODES exactly matches the report", () => {
    assert.deepStrictEqual([...UNCACHED_COMMAND_CODES].sort(), [...REPORT_UNCACHED].sort());
    assert.strictEqual(new Set(UNCACHED_COMMAND_CODES).size, UNCACHED_COMMAND_CODES.length, "no duplicates");
  });

  it("the two lists are disjoint", () => {
    const cached = new Set<string>(CACHED_COMMAND_CODES);
    for (const code of UNCACHED_COMMAND_CODES) assert.ok(!cached.has(code), code);
  });

  it("removed or conditional codes are absent", () => {
    const all = new Set<string>([...CACHED_COMMAND_CODES, ...UNCACHED_COMMAND_CODES]);
    assert.ok(!all.has("STALE_SEQ"), "STALE_SEQ was removed (§8.4)");
  });

  it("both lists are frozen", () => {
    assert.ok(Object.isFrozen(CACHED_COMMAND_CODES));
    assert.ok(Object.isFrozen(UNCACHED_COMMAND_CODES));
  });

  it("the type guards agree with the lists", () => {
    for (const code of REPORT_CACHED) {
      assert.ok(isCachedCommandCode(code));
      assert.ok(!isUncachedCommandCode(code));
    }
    for (const code of REPORT_UNCACHED) {
      assert.ok(isUncachedCommandCode(code));
      assert.ok(!isCachedCommandCode(code));
    }
    for (const junk of ["STALE_SEQ", "", "not_your_turn", 1, null, undefined, {}]) {
      assert.ok(!isCachedCommandCode(junk));
      assert.ok(!isUncachedCommandCode(junk));
    }
  });
});
