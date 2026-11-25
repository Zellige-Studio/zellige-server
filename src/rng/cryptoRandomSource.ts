/**
 * CSPRNG-backed {@link RandomSource} for production matches (M2-A §2, threat T2, TR5).
 *
 * Standalone module: it is not wired into any room yet. It is never seeded (not from time,
 * not from client input) and never uses Math.random.
 */
import { randomInt as cryptoRandomInt } from "node:crypto";
import type { RandomSource } from "../game/random.js";

/** Node's `crypto.randomInt` requires `max - min < 2**48`. */
export const MAX_CRYPTO_RANDOM_EXCLUSIVE = 2 ** 48 - 1;

export class CryptoRandomSource implements RandomSource {
  private readonly randomInt: (maxExclusive: number) => number;

  /**
   * @param randomInt Source of uniform integers in [0, maxExclusive); defaults to
   *   `node:crypto` `randomInt`. Injectable for tests only.
   */
  constructor(randomInt?: (maxExclusive: number) => number) {
    if (randomInt !== undefined && typeof randomInt !== "function") {
      throw new TypeError("randomInt must be a function when given.");
    }
    this.randomInt = randomInt ?? ((maxExclusive: number) => cryptoRandomInt(maxExclusive));
  }

  /** A uniformly distributed integer in [0, maxExclusive), 1 <= maxExclusive <= 2**48 - 1. */
  next(maxExclusive: number): number {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > MAX_CRYPTO_RANDOM_EXCLUSIVE) {
      throw new RangeError(
        `maxExclusive must be a safe integer in [1, ${MAX_CRYPTO_RANDOM_EXCLUSIVE}], got ${String(maxExclusive)}.`);
    }
    const value = this.randomInt(maxExclusive);
    if (!Number.isSafeInteger(value) || value < 0 || value >= maxExclusive) {
      throw new RangeError(`The random source returned ${String(value)}, outside [0, ${maxExclusive}).`);
    }
    return value;
  }
}
