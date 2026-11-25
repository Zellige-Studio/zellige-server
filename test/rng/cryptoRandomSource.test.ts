/**
 * CryptoRandomSource (M2-A §2, T2): range checks, injected-source validation, coverage, and a
 * structural full-match run with the real CSPRNG.
 */
import assert from "assert";
import { type GameEvent, DECK_SIZE, RondaGame } from "../../src/game/index.js";
import { CryptoRandomSource, MAX_CRYPTO_RANDOM_EXCLUSIVE } from "../../src/rng/cryptoRandomSource.js";
import { SimpleAi } from "../game/support/simpleAi.js";

describe("rng/CryptoRandomSource", () => {
  it("returns integers in [0, max) for several max values", () => {
    const rng = new CryptoRandomSource();
    for (const max of [1, 2, 3, 4, 10, 39, 40, 1000, 2 ** 31, 2 ** 32 + 7, MAX_CRYPTO_RANDOM_EXCLUSIVE]) {
      for (let i = 0; i < 200; i++) {
        const value = rng.next(max);
        assert.ok(Number.isSafeInteger(value), `integer for max ${max}`);
        assert.ok(value >= 0 && value < max, `${value} in [0, ${max})`);
      }
    }
  });

  it("next(1) is always 0", () => {
    const rng = new CryptoRandomSource();
    for (let i = 0; i < 100; i++) assert.strictEqual(rng.next(1), 0);
  });

  it("the upper bound is 2**48 - 1", () => {
    assert.strictEqual(MAX_CRYPTO_RANDOM_EXCLUSIVE, 2 ** 48 - 1);
  });

  it("rejects invalid maxExclusive", () => {
    const rng = new CryptoRandomSource();
    for (const bad of [0, -1, 1.5, NaN, Infinity, -Infinity, 2 ** 48, 2 ** 53, "4" as unknown as number,
      undefined as unknown as number]) {
      assert.throws(() => rng.next(bad), RangeError, `max=${String(bad)}`);
    }
  });

  it("never calls the injected source for an invalid maxExclusive", () => {
    let calls = 0;
    const rng = new CryptoRandomSource(() => { calls++; return 0; });
    assert.throws(() => rng.next(0), RangeError);
    assert.strictEqual(calls, 0);
  });

  it("passes maxExclusive through to the injected source and returns its value", () => {
    const seen: number[] = [];
    const rng = new CryptoRandomSource((max) => { seen.push(max); return max - 1; });
    assert.strictEqual(rng.next(7), 6);
    assert.strictEqual(rng.next(1), 0);
    assert.deepStrictEqual(seen, [7, 1]);
  });

  it("throws when the injected source returns an out-of-range or non-integer value", () => {
    for (const bad of [-1, 10, 11, 2.5, NaN, Infinity, "3" as unknown as number, undefined as unknown as number]) {
      const rng = new CryptoRandomSource(() => bad);
      assert.throws(() => rng.next(10), RangeError, `returned ${String(bad)}`);
    }
  });

  it("rejects a non-function injected source", () => {
    assert.throws(() => new CryptoRandomSource(5 as unknown as (max: number) => number), TypeError);
  });

  it("covers every value of next(2) and next(40)", () => {
    // Miss probabilities: next(2) over 400 draws <= 2 * 2^-400; next(40) over 8000 draws
    // <= 40 * (39/40)^8000 ~ 1e-86. Either is astronomically unlikely.
    const rng = new CryptoRandomSource();
    for (const [max, draws] of [[2, 400], [40, 8000]] as const) {
      const seen = new Set<number>();
      for (let i = 0; i < draws; i++) seen.add(rng.next(max));
      assert.strictEqual(seen.size, max, `all ${max} values seen`);
    }
  });

  it("drives a full RondaGame match (structural check)", () => {
    const game = new RondaGame({}, new CryptoRandomSource());
    const events: GameEvent[] = [...game.startMatch()];
    const ais = [new SimpleAi(1), new SimpleAi(2)];
    let plays = 0;
    while (!game.isMatchOver) {
      const seat = game.currentPlayer;
      for (const rank of ais[seat].chooseAnnouncements(game, seat)) assert.ok(game.announce(seat, rank));
      const card = ais[seat].chooseCard(game, seat);
      assert.ok(game.canPlay(seat, card));
      events.push(...game.playCard(seat, card));
      const cards = game.getHand(0).length + game.getHand(1).length + game.table.length + game.stockCount
        + game.getPileCount(0) + game.getPileCount(1);
      assert.strictEqual(cards, DECK_SIZE, "cards are conserved");
      assert.ok(++plays < 20000, "match must terminate");
    }
    const winner = game.winner;
    assert.ok(winner === 0 || winner === 1);
    assert.ok(game.getScore(winner) >= game.rules.targetScore);
    assert.strictEqual(events[events.length - 1].type, "matchEnded");
  });
});
