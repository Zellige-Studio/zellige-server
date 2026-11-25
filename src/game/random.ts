/**
 * Random number sources for the rules engine.
 *
 * The engine never touches Math.random or any global state: every random decision
 * (first dealer, deck shuffles) goes through an injected {@link RandomSource}.
 */

/** Minimal random source the engine needs. */
export interface RandomSource {
  /** A uniformly distributed integer in [0, maxExclusive). Must be deterministic for a given source state. */
  next(maxExclusive: number): number;
}

const MBIG = 2147483647; // int.MaxValue
const MSEED = 161803398;
const INT_MIN = -2147483648;
const INV_MBIG = 1.0 / MBIG;

/**
 * Exact port of .NET's seeded `System.Random(int seed)` (Knuth's subtractive generator,
 * as in the .NET Framework reference source, Mono, and .NET Core's seeded "Net5Compat"
 * implementation). The Unity engine creates `new Random(seed)` for the first dealer and
 * every shuffle, so using this source with the same seed reproduces Unity's matches
 * card for card (verified by the golden-master tests).
 *
 * All integer arithmetic is wrapped to 32 bits (`| 0`) to match C#'s unchecked `int`.
 */
export class DotNetRandom implements RandomSource {
  private readonly seedArray: number[] = new Array<number>(56).fill(0);
  private inext = 0;
  private inextp = 21;

  constructor(seed: number) {
    if (!Number.isInteger(seed) || seed < INT_MIN || seed > MBIG) {
      throw new RangeError(`Seed must be a 32-bit integer, got ${seed}.`);
    }
    const seedArray = this.seedArray;
    const subtraction = seed === INT_MIN ? MBIG : Math.abs(seed);
    let mj = (MSEED - subtraction) | 0;
    seedArray[55] = mj;
    let mk = 1;
    for (let i = 1; i < 55; i++) {
      const ii = (21 * i) % 55;
      seedArray[ii] = mk;
      mk = (mj - mk) | 0;
      if (mk < 0) mk += MBIG;
      mj = seedArray[ii];
    }
    for (let k = 1; k < 5; k++) {
      for (let i = 1; i < 56; i++) {
        seedArray[i] = (seedArray[i] - seedArray[1 + ((i + 30) % 55)]) | 0;
        if (seedArray[i] < 0) seedArray[i] += MBIG;
      }
    }
    this.inext = 0;
    this.inextp = 21;
  }

  private internalSample(): number {
    let locINext = this.inext;
    let locINextp = this.inextp;
    if (++locINext >= 56) locINext = 1;
    if (++locINextp >= 56) locINextp = 1;
    let retVal = (this.seedArray[locINext] - this.seedArray[locINextp]) | 0;
    if (retVal === MBIG) retVal--;
    if (retVal < 0) retVal += MBIG;
    this.seedArray[locINext] = retVal;
    this.inext = locINext;
    this.inextp = locINextp;
    return retVal;
  }

  /** `Random.NextDouble()`: a double in [0, 1). */
  nextDouble(): number {
    return this.internalSample() * INV_MBIG;
  }

  /** `Random.Next()` (no argument): an integer in [0, int.MaxValue). */
  nextInt32(): number {
    return this.internalSample();
  }

  /** `Random.Next(maxValue)`: an integer in [0, maxValue). */
  next(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive < 0 || maxExclusive > MBIG) {
      throw new RangeError(`maxExclusive must be a non-negative 32-bit integer, got ${maxExclusive}.`);
    }
    return Math.trunc(this.nextDouble() * maxExclusive);
  }
}
