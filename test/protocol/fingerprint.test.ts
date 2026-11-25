import assert from "assert";
import { canonicalJson, commandFingerprint } from "../../src/protocol/fingerprint.js";
import { CLIENT_MESSAGE } from "../../src/protocol/messages.js";
import { validateAnnounce, validatePlayCard, validateSetReady } from "../../src/protocol/validation.js";
import type { AnnounceMessage, PlayCardMessage, SetReadyMessage } from "../../src/protocol/dto.js";

function value<T>(result: { readonly value?: T; readonly issues?: unknown }): T {
  assert.ok(!result.issues);
  return result.value as T;
}

describe("protocol/fingerprint", () => {
  it("matches the §8.1 examples exactly", () => {
    assert.strictEqual(commandFingerprint("play_card", { seq: 4, cardId: 17 }), 'play_card|{"cardId":17}');
    assert.strictEqual(commandFingerprint("announce", { seq: 9, rank: 3 }), 'announce|{"rank":3}');
    assert.strictEqual(
      commandFingerprint("set_ready", { seq: 1, ready: true, rosterVersion: 2 }),
      'set_ready|{"ready":true,"rosterVersion":2}',
    );
  });

  it("works on validator output", () => {
    const m = value<PlayCardMessage>(validatePlayCard({ seq: 3, cardId: 17 }));
    assert.strictEqual(commandFingerprint(CLIENT_MESSAGE.PLAY_CARD, m), 'play_card|{"cardId":17}');
    const a = value<AnnounceMessage>(validateAnnounce({ rank: 12, seq: 2 }));
    assert.strictEqual(commandFingerprint(CLIENT_MESSAGE.ANNOUNCE, a), 'announce|{"rank":12}');
    const r = value<SetReadyMessage>(validateSetReady({ rosterVersion: 7, seq: 5, ready: false }));
    assert.strictEqual(commandFingerprint(CLIENT_MESSAGE.SET_READY, r), 'set_ready|{"ready":false,"rosterVersion":7}');
  });

  it("is independent of key order", () => {
    const a: SetReadyMessage = { seq: 1, ready: true, rosterVersion: 2 };
    const b: SetReadyMessage = { rosterVersion: 2, ready: true, seq: 1 };
    const c: SetReadyMessage = { ready: true, seq: 1, rosterVersion: 2 };
    const fa = commandFingerprint("set_ready", a);
    assert.strictEqual(commandFingerprint("set_ready", b), fa);
    assert.strictEqual(commandFingerprint("set_ready", c), fa);
  });

  it("excludes seq", () => {
    assert.strictEqual(
      commandFingerprint("play_card", { seq: 1, cardId: 5 }),
      commandFingerprint("play_card", { seq: 999, cardId: 5 }),
    );
    assert.ok(!commandFingerprint("announce", { seq: 77, rank: 4 }).includes("seq"));
  });

  it("differs for different payloads and for different types", () => {
    const fingerprints = new Set<string>();
    for (let cardId = 0; cardId <= 39; cardId++) fingerprints.add(commandFingerprint("play_card", { seq: 1, cardId }));
    for (const rank of [1, 2, 3, 4, 5, 6, 7, 10, 11, 12] as const) fingerprints.add(commandFingerprint("announce", { seq: 1, rank }));
    for (const ready of [true, false]) {
      for (const rosterVersion of [1, 2, 3]) fingerprints.add(commandFingerprint("set_ready", { seq: 1, ready, rosterVersion }));
    }
    assert.strictEqual(fingerprints.size, 40 + 10 + 6);
    // Same payload value under different commands is still distinct.
    assert.notStrictEqual(commandFingerprint("play_card", { seq: 1, cardId: 3 }), commandFingerprint("announce", { seq: 1, rank: 3 }));
  });

  it("does not mutate its input", () => {
    const m = Object.freeze({ seq: 1, cardId: 2 });
    commandFingerprint("play_card", m);
    assert.deepStrictEqual(m, { seq: 1, cardId: 2 });
  });

  describe("canonicalJson", () => {
    it("sorts keys recursively by code unit, keeps array order, no whitespace", () => {
      assert.strictEqual(canonicalJson({ b: 1, a: [3, { d: 1, c: 2 }, 1], A: "x" }), '{"A":"x","a":[3,{"c":2,"d":1},1],"b":1}');
      assert.strictEqual(canonicalJson({ "é": 1, z: 2, "😀": 3 }), '{"z":2,"é":1,"😀":3}');
      assert.strictEqual(canonicalJson([]), "[]");
      assert.strictEqual(canonicalJson({}), "{}");
    });

    it("encodes primitives with JSON.stringify", () => {
      assert.strictEqual(canonicalJson(null), "null");
      assert.strictEqual(canonicalJson(true), "true");
      assert.strictEqual(canonicalJson(-0), "0");
      assert.strictEqual(canonicalJson(1.5), "1.5");
      assert.strictEqual(canonicalJson('a"b\n'), JSON.stringify('a"b\n'));
    });

    it("omits undefined object values and rejects unrepresentable values", () => {
      assert.strictEqual(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
      assert.throws(() => canonicalJson(undefined), TypeError);
      assert.throws(() => canonicalJson(NaN), TypeError);
      assert.throws(() => canonicalJson(1n), TypeError);
      assert.throws(() => canonicalJson([() => 1]), TypeError);
    });
  });
});
