/**
 * DotNetRandom against real System.Random runtime outputs (Unity 2022.3.62f3 Mono 6.13.0 and
 * .NET Framework 4.x). Provenance of every expected value: test/game/support/dotnetReference.ts.
 */
import assert from "assert";
import { DotNetRandom, cardId, createStandardDeck, shuffleDeck } from "../../src/game/index.js";
import { NEXT_40, NEXT_DOUBLE_BITS, NEXT_INT32, SEEDS, SHUFFLE_TRACES } from "./support/dotnetReference.js";

function doubleBits(x: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, x);
  return view.getBigUint64(0).toString(16).padStart(16, "0");
}

function shuffledIds(rng: DotNetRandom): number[] {
  const deck = createStandardDeck();
  shuffleDeck(deck, rng);
  return deck.map(cardId);
}

describe("game/DotNetRandom vs System.Random runtime reference values", () => {
  for (const seed of SEEDS) {
    it(`seed ${seed}: Next() matches Unity Mono and .NET Framework`, () => {
      const rng = new DotNetRandom(seed);
      assert.deepStrictEqual([rng.nextInt32(), rng.nextInt32(), rng.nextInt32()], NEXT_INT32[seed]);
    });

    it(`seed ${seed}: Next(40) matches Unity Mono and .NET Framework`, () => {
      const rng = new DotNetRandom(seed);
      assert.deepStrictEqual([rng.next(40), rng.next(40), rng.next(40)], NEXT_40[seed]);
    });

    it(`seed ${seed}: NextDouble() matches bit for bit`, () => {
      const rng = new DotNetRandom(seed);
      assert.deepStrictEqual([rng.nextDouble(), rng.nextDouble(), rng.nextDouble()].map(doubleBits), NEXT_DOUBLE_BITS[seed]);
    });
  }

  for (const seed of [7, 123] as const) {
    it(`seed ${seed}: two consecutive Deck.Shuffle runs match the runtime trace`, () => {
      const rng = new DotNetRandom(seed);
      assert.deepStrictEqual(shuffledIds(rng), SHUFFLE_TRACES[seed].noPriorDraw.first);
      assert.deepStrictEqual(shuffledIds(rng), SHUFFLE_TRACES[seed].noPriorDraw.second);
    });

    it(`seed ${seed}: Next(2) then two shuffles match the runtime trace`, () => {
      const rng = new DotNetRandom(seed);
      assert.strictEqual(rng.next(2), SHUFFLE_TRACES[seed].afterNext2.next2);
      assert.deepStrictEqual(shuffledIds(rng), SHUFFLE_TRACES[seed].afterNext2.first);
      assert.deepStrictEqual(shuffledIds(rng), SHUFFLE_TRACES[seed].afterNext2.second);
    });
  }
});
