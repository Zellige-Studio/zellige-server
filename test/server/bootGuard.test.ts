/**
 * Single-process boot guard (M2.3 Decision Record rev 7, decision 12-c).
 */
import assert from "assert";
import { installConsoleGuard } from "../identity/support/fixtures.js";
import { SINGLE_PROCESS_ERROR, assertSingleProcess } from "../../src/server/bootGuard.js";

function thrown(fn: () => void): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  assert.fail("expected assertSingleProcess to throw");
}

describe("server/bootGuard (decision 12-c)", () => {
  installConsoleGuard();

  it("allows NODE_APP_INSTANCE unset (local / non-PM2)", () => {
    assert.doesNotThrow(() => assertSingleProcess({}));
    assert.doesNotThrow(() => assertSingleProcess({ NODE_APP_INSTANCE: undefined, OTHER: "x" }));
  });

  it('allows NODE_APP_INSTANCE === "0"', () => {
    assert.doesNotThrow(() => assertSingleProcess({ NODE_APP_INSTANCE: "0" }));
  });

  for (const value of ["1", "2", "", "abc", " 0", "00"]) {
    it(`refuses NODE_APP_INSTANCE === ${JSON.stringify(value)} with the fixed message`, () => {
      const err = thrown(() => assertSingleProcess({ NODE_APP_INSTANCE: value }));
      assert.ok(err instanceof Error);
      assert.strictEqual(err.message, SINGLE_PROCESS_ERROR);
    });
  }

  it("never includes the environment value or other environment content in the message", () => {
    const err = thrown(() =>
      assertSingleProcess({ NODE_APP_INSTANCE: "9137", SECRET_SENTINEL: "s3cr3t-4521", PATH: "/sentinel/path" }),
    );
    assert.strictEqual(err.message, SINGLE_PROCESS_ERROR);
    for (const sentinel of ["9137", "s3cr3t-4521", "/sentinel/path", "SECRET_SENTINEL"]) {
      assert.ok(!err.message.includes(sentinel), `message must not contain ${sentinel}`);
      assert.ok(!String(err.stack).includes(sentinel), `stack must not contain ${sentinel}`);
    }
  });

  it("the fixed message is a constant string that names the requirement", () => {
    assert.strictEqual(typeof SINGLE_PROCESS_ERROR, "string");
    assert.ok(SINGLE_PROCESS_ERROR.includes("NODE_APP_INSTANCE"));
    assert.ok(SINGLE_PROCESS_ERROR.includes("single process"));
  });
});
