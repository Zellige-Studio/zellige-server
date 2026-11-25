import assert from "assert";
import {
  AnnounceSchema,
  CLIENT_MESSAGE_SCHEMAS,
  PlayCardSchema,
  ResyncSchema,
  SetReadySchema,
  STANDARD_SCHEMA_VENDOR,
  VALIDATION_MESSAGE,
  toStandardSchema,
  validateAnnounce,
  validatePlayCard,
  validateResync,
  validateSetReady,
  type ValidationResult,
  type Validator,
} from "../../src/protocol/validation.js";
import { CLIENT_MESSAGE } from "../../src/protocol/messages.js";

const SECRET = "SECRET-tok_9f8e7d6c5b4a-DO-NOT-LOG";

function ok<T>(result: ValidationResult<T>): T {
  assert.ok(!result.issues, "expected success, got issues: " + JSON.stringify(result.issues));
  return (result as { value: T }).value;
}

function issuesOf(result: ValidationResult<unknown>): readonly { message: string; path?: readonly (string | number)[] }[] {
  assert.ok(result.issues && result.issues.length > 0, "expected issues");
  assert.ok(!("value" in result), "a failure must not carry a value");
  return result.issues;
}

function rejects(validator: Validator<unknown>, input: unknown, label: string): void {
  let result: ValidationResult<unknown>;
  assert.doesNotThrow(() => { result = validator(input); }, label);
  assert.ok(result!.issues && result!.issues.length > 0, `expected rejection: ${label}`);
}

class Klass {
  seq = 1;
  cardId = 3;
}

/** Inputs that are not plain objects, for every validator. */
const NON_OBJECTS: readonly [string, unknown][] = [
  ["undefined", undefined],
  ["null", null],
  ["number", 1],
  ["string", "{}"],
  ["boolean", true],
  ["bigint", 1n],
  ["symbol", Symbol("x")],
  ["function", () => ({})],
  ["array", []],
  ["array of values", [1, true, 1]],
  ["Date", new Date(0)],
  ["Map", new Map([["seq", 1]])],
  ["class instance", new Klass()],
  ["object with custom prototype", Object.create({ seq: 1 })],
];

interface Case {
  readonly name: string;
  readonly validator: Validator<unknown>;
  readonly valid: Record<string, unknown>;
}

const CASES: readonly Case[] = [
  { name: "set_ready", validator: validateSetReady, valid: { seq: 1, ready: true, rosterVersion: 1 } },
  { name: "play_card", validator: validatePlayCard, valid: { seq: 1, cardId: 0 } },
  { name: "announce", validator: validateAnnounce, valid: { seq: 1, rank: 1 } },
  { name: "resync", validator: validateResync, valid: { lastEventSeq: 0 } },
];

describe("protocol/validation", () => {
  describe("valid boundary values", () => {
    it("set_ready", () => {
      for (const seq of [1, 2, Number.MAX_SAFE_INTEGER]) {
        for (const ready of [true, false]) {
          for (const rosterVersion of [1, 2, Number.MAX_SAFE_INTEGER]) {
            assert.deepStrictEqual(ok(validateSetReady({ seq, ready, rosterVersion })), { seq, ready, rosterVersion });
          }
        }
      }
    });

    it("play_card: every card id 0..39", () => {
      for (let cardId = 0; cardId <= 39; cardId++) {
        assert.deepStrictEqual(ok(validatePlayCard({ seq: 1, cardId })), { seq: 1, cardId });
      }
      assert.deepStrictEqual(ok(validatePlayCard({ seq: Number.MAX_SAFE_INTEGER, cardId: 39 })), {
        seq: Number.MAX_SAFE_INTEGER,
        cardId: 39,
      });
    });

    it("announce: ranks 1..7 and 10..12", () => {
      for (const rank of [1, 2, 3, 4, 5, 6, 7, 10, 11, 12]) {
        assert.deepStrictEqual(ok(validateAnnounce({ seq: 1, rank })), { seq: 1, rank });
      }
    });

    it("resync: 0, 1 and MAX_SAFE_INTEGER", () => {
      for (const lastEventSeq of [0, 1, Number.MAX_SAFE_INTEGER]) {
        assert.deepStrictEqual(ok(validateResync({ lastEventSeq })), { lastEventSeq });
      }
    });

    it("accepts null-prototype objects", () => {
      const input = Object.assign(Object.create(null) as object, { seq: 5, cardId: 7 });
      assert.deepStrictEqual(ok(validatePlayCard(input)), { seq: 5, cardId: 7 });
    });

    it("accepts the input regardless of key order", () => {
      assert.deepStrictEqual(ok(validateSetReady({ rosterVersion: 3, ready: false, seq: 2 })), {
        seq: 2,
        ready: false,
        rosterVersion: 3,
      });
    });

    it("normalises -0 to 0", () => {
      const out = ok(validateResync({ lastEventSeq: -0 }));
      assert.ok(Object.is(out.lastEventSeq, 0));
      const card = ok(validatePlayCard({ seq: 1, cardId: -0 }));
      assert.ok(Object.is(card.cardId, 0));
    });
  });

  for (const c of CASES) {
    describe(`${c.name}: structural rejections`, () => {
      it("rejects non-objects, null, arrays and class instances", () => {
        for (const [label, input] of NON_OBJECTS) rejects(c.validator, input, label);
        const issues = issuesOf(c.validator(null));
        assert.deepStrictEqual(issues, [{ message: VALIDATION_MESSAGE.NOT_PLAIN_OBJECT }]);
      });

      it("rejects an array carrying the valid keys", () => {
        rejects(c.validator, Object.assign([], c.valid), "array with keys");
      });

      it("rejects each missing key", () => {
        for (const key of Object.keys(c.valid)) {
          const input: Record<string, unknown> = { ...c.valid };
          delete input[key];
          const issues = issuesOf(c.validator(input));
          assert.ok(
            issues.some((i) => i.message === VALIDATION_MESSAGE.MISSING_FIELD && i.path?.[0] === key),
            `missing ${key}`,
          );
        }
        rejects(c.validator, {}, "empty object");
      });

      it("rejects a key whose value is explicitly undefined", () => {
        for (const key of Object.keys(c.valid)) rejects(c.validator, { ...c.valid, [key]: undefined }, `undefined ${key}`);
      });

      it("rejects a key inherited from the prototype instead of own", () => {
        const [first] = Object.keys(c.valid);
        const own: Record<string, unknown> = { ...c.valid };
        delete own[first];
        // Simulated Object.prototype pollution: an inherited key is not an own key.
        const polluted = Object.prototype as Record<string, unknown>;
        polluted[first] = c.valid[first];
        try {
          const issues = issuesOf(c.validator(own));
          assert.ok(issues.some((i) => i.message === VALIDATION_MESSAGE.MISSING_FIELD));
        } finally {
          delete polluted[first];
        }
      });

      it("rejects any extra own key (string, symbol, non-enumerable)", () => {
        rejects(c.validator, { ...c.valid, extra: 1 }, "extra string key");
        // JSON.parse (like a decoder) creates an OWN "__proto__" property.
        const protoKey = JSON.parse(JSON.stringify(c.valid).replace("{", '{"__proto__":{"x":1},')) as unknown;
        assert.ok(Object.prototype.hasOwnProperty.call(protoKey, "__proto__"));
        rejects(c.validator, protoKey, "own __proto__ key");
        rejects(c.validator, { ...c.valid, constructor: Object }, "own constructor key");
        rejects(c.validator, { ...c.valid, [Symbol("s")]: 1 }, "symbol key");
        const hidden = { ...c.valid };
        Object.defineProperty(hidden, "hidden", { value: 1, enumerable: false });
        rejects(c.validator, hidden, "non-enumerable key");
        const issues = issuesOf(c.validator({ ...c.valid, extra: 1, other: 2 }));
        assert.deepStrictEqual(issues, [{ message: VALIDATION_MESSAGE.UNEXPECTED_FIELD }]);
      });

      it("rejects accessor properties without invoking the getter", () => {
        const [first] = Object.keys(c.valid);
        let called = 0;
        const input: Record<string, unknown> = { ...c.valid };
        delete input[first];
        Object.defineProperty(input, first, { enumerable: true, get: () => { called++; return c.valid[first]; } });
        const issues = issuesOf(c.validator(input));
        assert.ok(issues.some((i) => i.message === VALIDATION_MESSAGE.NOT_DATA_PROPERTY && i.path?.[0] === first));
        assert.strictEqual(called, 0);
      });

      it("returns a fresh frozen object with exactly the allowed keys", () => {
        const input = { ...c.valid };
        const result = c.validator(input);
        assert.ok(Object.isFrozen(result));
        const out = ok(result) as Record<string, unknown>;
        assert.notStrictEqual(out, input);
        assert.ok(Object.isFrozen(out));
        assert.strictEqual(Object.getPrototypeOf(out), Object.prototype);
        assert.deepStrictEqual(Reflect.ownKeys(out).sort(), Object.keys(c.valid).sort());
        input[Object.keys(input)[0]] = 999;
        assert.deepStrictEqual(out, c.valid, "mutating the input does not affect the output");
        assert.notStrictEqual(ok(c.validator(c.valid)), out, "each call returns a new object");
      });

      it("returns frozen issues", () => {
        const result = c.validator({});
        assert.ok(Object.isFrozen(result));
        assert.ok(Object.isFrozen(result.issues));
        for (const i of result.issues!) assert.ok(Object.isFrozen(i));
      });
    });
  }

  describe("field rejections", () => {
    const BAD_SEQS: readonly [string, unknown][] = [
      ["0", 0],
      ["-1", -1],
      ["1.5", 1.5],
      ["NaN", NaN],
      ["Infinity", Infinity],
      ["-Infinity", -Infinity],
      ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
      ["string '1'", "1"],
      ["boolean", true],
      ["null", null],
      ["bigint", 1n],
      ["Number object", new Number(1)],
      ["array", [1]],
      ["object", {}],
    ];

    it("seq (all three commands)", () => {
      for (const [label, seq] of BAD_SEQS) {
        rejects(validateSetReady, { seq, ready: true, rosterVersion: 1 }, `set_ready seq ${label}`);
        rejects(validatePlayCard, { seq, cardId: 1 }, `play_card seq ${label}`);
        rejects(validateAnnounce, { seq, rank: 1 }, `announce seq ${label}`);
      }
      const issues = issuesOf(validatePlayCard({ seq: 0, cardId: 1 }));
      assert.deepStrictEqual(issues, [{ message: VALIDATION_MESSAGE.SEQ, path: ["seq"] }]);
    });

    it("set_ready: rosterVersion", () => {
      for (const [label, rosterVersion] of BAD_SEQS) {
        rejects(validateSetReady, { seq: 1, ready: true, rosterVersion }, `rosterVersion ${label}`);
      }
      assert.deepStrictEqual(issuesOf(validateSetReady({ seq: 1, ready: true, rosterVersion: 0 })), [
        { message: VALIDATION_MESSAGE.ROSTER_VERSION, path: ["rosterVersion"] },
      ]);
    });

    it("set_ready: ready must be a boolean", () => {
      for (const ready of [0, 1, "true", "false", null, new Boolean(true), [], {}]) {
        rejects(validateSetReady, { seq: 1, ready, rosterVersion: 1 }, `ready ${String(ready)}`);
      }
    });

    it("play_card: cardId", () => {
      for (const cardId of [-1, 40, 41, 0.5, 39.0001, NaN, Infinity, -Infinity, "17", true, null, [17], 17n]) {
        rejects(validatePlayCard, { seq: 1, cardId }, `cardId ${String(cardId)}`);
      }
      assert.deepStrictEqual(issuesOf(validatePlayCard({ seq: 1, cardId: 40 })), [
        { message: VALIDATION_MESSAGE.CARD_ID, path: ["cardId"] },
      ]);
    });

    it("announce: rank", () => {
      for (const rank of [0, 8, 9, 13, -1, 1.5, NaN, Infinity, "3", true, null]) {
        rejects(validateAnnounce, { seq: 1, rank }, `rank ${String(rank)}`);
      }
      assert.deepStrictEqual(issuesOf(validateAnnounce({ seq: 1, rank: 8 })), [
        { message: VALIDATION_MESSAGE.RANK, path: ["rank"] },
      ]);
    });

    it("resync: lastEventSeq", () => {
      for (const lastEventSeq of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, "0", false, null]) {
        rejects(validateResync, { lastEventSeq }, `lastEventSeq ${String(lastEventSeq)}`);
      }
    });

    it("reports every bad field, each with its field path", () => {
      const issues = issuesOf(validateSetReady({ seq: 0, ready: "x", rosterVersion: -1, extra: 1 }));
      assert.deepStrictEqual(issues, [
        { message: VALIDATION_MESSAGE.SEQ, path: ["seq"] },
        { message: VALIDATION_MESSAGE.READY, path: ["ready"] },
        { message: VALIDATION_MESSAGE.ROSTER_VERSION, path: ["rosterVersion"] },
        { message: VALIDATION_MESSAGE.UNEXPECTED_FIELD },
      ]);
    });
  });

  describe("issues never contain input values", () => {
    const validators: readonly [string, Validator<unknown>][] = [
      ["set_ready", validateSetReady],
      ["play_card", validatePlayCard],
      ["announce", validateAnnounce],
      ["resync", validateResync],
    ];
    const inputs = (secret: string): unknown[] => [
      secret,
      [secret],
      { seq: secret, ready: secret, rosterVersion: secret, cardId: secret, rank: secret, lastEventSeq: secret },
      { seq: 1, ready: true, rosterVersion: 1, cardId: 1, rank: 1, lastEventSeq: 1, [secret]: secret },
      { [secret]: 1 },
      { seq: { nested: secret }, cardId: [secret] },
      new Map([[secret, secret]]),
    ];

    for (const [name, validator] of validators) {
      it(name, () => {
        for (const input of inputs(SECRET)) {
          const result = validator(input);
          const logged = JSON.stringify(result.issues, null, 2);
          assert.ok(result.issues, "rejected");
          assert.ok(!logged.includes(SECRET), `secret leaked: ${logged}`);
          assert.ok(!logged.includes("SECRET"), "no fragment of the secret");
        }
      });
    }

    it("every issue message is one of the fixed strings", () => {
      const fixed = new Set<string>(Object.values(VALIDATION_MESSAGE));
      for (const [, validator] of validators) {
        for (const input of [...inputs(SECRET), ...NON_OBJECTS.map(([, v]) => v)]) {
          for (const i of validator(input).issues ?? []) {
            assert.ok(fixed.has(i.message), i.message);
            for (const segment of i.path ?? []) {
              assert.ok(["seq", "ready", "rosterVersion", "cardId", "rank", "lastEventSeq"].includes(String(segment)));
            }
          }
        }
      }
    });
  });

  describe("never throws", () => {
    const hostile: [string, unknown][] = [
      ["throwing ownKeys proxy", new Proxy({}, { ownKeys() { throw new Error(SECRET); } })],
      ["throwing descriptor proxy", new Proxy({ seq: 1, cardId: 1 }, { getOwnPropertyDescriptor() { throw new Error(SECRET); } })],
      ["throwing getPrototypeOf proxy", new Proxy({}, { getPrototypeOf() { throw new Error(SECRET); } })],
      ["throwing get proxy", new Proxy({ seq: 1, cardId: 1, ready: true, rosterVersion: 1, rank: 1, lastEventSeq: 1 }, { get() { throw new Error(SECRET); } })],
      ["throwing getter", Object.defineProperty({}, "seq", { enumerable: true, get() { throw new Error(SECRET); } })],
      ["revoked proxy", (() => { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; })()],
    ];

    for (const [name, validator] of [
      ["set_ready", validateSetReady],
      ["play_card", validatePlayCard],
      ["announce", validateAnnounce],
      ["resync", validateResync],
    ] as const) {
      it(name, () => {
        for (const [label, input] of [...hostile, ...NON_OBJECTS]) {
          let result: ValidationResult<unknown>;
          assert.doesNotThrow(() => { result = validator(input); }, label);
          assert.ok(!(result! instanceof Promise), "synchronous");
          if (result!.issues) assert.ok(!JSON.stringify(result!.issues).includes(SECRET), label);
        }
      });
    }

    it("a throwing descriptor yields the fixed VALIDATION_FAILED issue", () => {
      const input = new Proxy({ seq: 1, cardId: 1 }, { getOwnPropertyDescriptor() { throw new Error(SECRET); } });
      assert.deepStrictEqual(issuesOf(validatePlayCard(input)), [{ message: VALIDATION_MESSAGE.VALIDATION_FAILED }]);
    });
  });

  describe("Standard Schema adapter", () => {
    const schemas = [
      ["set_ready", SetReadySchema, validateSetReady, { seq: 1, ready: true, rosterVersion: 1 }],
      ["play_card", PlayCardSchema, validatePlayCard, { seq: 1, cardId: 17 }],
      ["announce", AnnounceSchema, validateAnnounce, { seq: 1, rank: 3 }],
      ["resync", ResyncSchema, validateResync, { lastEventSeq: 0 }],
    ] as const;

    for (const [name, schema, validator, valid] of schemas) {
      it(`${name}: version 1, a vendor, frozen, synchronous`, () => {
        const props = schema["~standard"];
        assert.strictEqual(props.version, 1);
        assert.strictEqual(props.vendor, STANDARD_SCHEMA_VENDOR);
        assert.ok(typeof props.vendor === "string" && props.vendor.length > 0);
        assert.ok(Object.isFrozen(schema));
        assert.ok(Object.isFrozen(props));
        assert.strictEqual(typeof props.validate, "function");

        const good = props.validate(valid);
        assert.ok(!(good instanceof Promise));
        assert.deepStrictEqual(good, validator(valid));
        assert.deepStrictEqual(good, { value: valid });

        const bad = props.validate({ ...valid, extra: SECRET });
        assert.ok(!(bad instanceof Promise));
        assert.deepStrictEqual(bad, validator({ ...valid, extra: SECRET }));
        assert.ok(bad.issues && bad.issues.length > 0);
      });
    }

    it("toStandardSchema returns exactly the validator's result object", () => {
      const sentinel: ValidationResult<number> = Object.freeze({ value: 42 });
      const schema = toStandardSchema<number>(() => sentinel, "custom-vendor");
      assert.strictEqual(schema["~standard"].vendor, "custom-vendor");
      assert.strictEqual(schema["~standard"].validate("anything"), sentinel);
    });

    it("toStandardSchema never throws even if the validator does", () => {
      const schema = toStandardSchema<number>(() => { throw new Error(SECRET); });
      const result = schema["~standard"].validate(1);
      assert.deepStrictEqual(result, { issues: [{ message: VALIDATION_MESSAGE.VALIDATION_FAILED }] });
    });

    it("can be called detached from its holder (Colyseus calls it as a method)", () => {
      const { validate } = PlayCardSchema["~standard"];
      assert.deepStrictEqual(validate({ seq: 2, cardId: 5 }), { value: { seq: 2, cardId: 5 } });
    });

    it("CLIENT_MESSAGE_SCHEMAS maps every client message to its schema and is frozen", () => {
      assert.ok(Object.isFrozen(CLIENT_MESSAGE_SCHEMAS));
      assert.deepStrictEqual(Object.keys(CLIENT_MESSAGE_SCHEMAS).sort(), Object.values(CLIENT_MESSAGE).sort());
      assert.strictEqual(CLIENT_MESSAGE_SCHEMAS[CLIENT_MESSAGE.SET_READY], SetReadySchema);
      assert.strictEqual(CLIENT_MESSAGE_SCHEMAS[CLIENT_MESSAGE.PLAY_CARD], PlayCardSchema);
      assert.strictEqual(CLIENT_MESSAGE_SCHEMAS[CLIENT_MESSAGE.ANNOUNCE], AnnounceSchema);
      assert.strictEqual(CLIENT_MESSAGE_SCHEMAS[CLIENT_MESSAGE.RESYNC], ResyncSchema);
    });
  });
});
