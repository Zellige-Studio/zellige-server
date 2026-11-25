/**
 * Reference outputs of the real System.Random, recorded from actual runtimes.
 *
 * Every expected value below was printed by an actual runtime on 2026-11-25, not derived from
 * the TypeScript port and not recalled from memory:
 *
 *   1. Unity's own Mono, the runtime the Unity project (ProjectVersion 2022.3.62f3) runs on:
 *      "C:\Program Files\Unity\Hub\Editor\2022.3.62f3\Editor\Data\MonoBleedingEdge\bin\mono.exe"
 *      running lib\mono\4.5\csharp.exe -e "<expression>", Mono 6.13.0, with both the
 *      net_4_x-win32 and the unityjit-win32 (Editor scripting) mscorlib.dll.
 *   2. Microsoft .NET Framework 4.x (CLR v4.0.30319, Framework64\v4.0.30319\mscorlib.dll),
 *      through Windows PowerShell 5.1: (New-Object System.Random $seed).Next() etc.
 *
 * Both runtimes printed identical values for every number below.
 * NextDouble() values are compared as exact IEEE-754 bit patterns, printed by the runtimes with
 * BitConverter.DoubleToInt64Bits(x).ToString("x16"), so no decimal formatting is involved.
 *
 * The shuffle traces run the Fisher–Yates loop of Unity Deck.Shuffle (Scripts/Core/Card.cs)
 * verbatim on card ids 0..39 (Deck.CreateStandard() order is id order: suit * 10 + rank index):
 *   for (int i = cards.Count - 1; i > 0; i--) { int j = rng.Next(i + 1); swap(cards[i], cards[j]); }
 */
export const SEEDS = [0, 1, 42] as const;

/** new Random(seed).Next() three times. */
export const NEXT_INT32: Record<number, readonly number[]> = {
  0: [1559595546, 1755192844, 1649316166],
  1: [534011718, 237820880, 1002897798],
  42: [1434747710, 302596119, 269548474],
};

/** new Random(seed).Next(40) three times (the engine's own call shape: Next(i + 1) in a shuffle). */
export const NEXT_40: Record<number, readonly number[]> = {
  0: [29, 32, 30],
  1: [9, 4, 18],
  42: [26, 5, 5],
};

/** new Random(seed).NextDouble() three times, as BitConverter.DoubleToInt64Bits hex. */
export const NEXT_DOUBLE_BITS: Record<number, readonly string[]> = {
  0: ["3fe73d6286ae7ac5", "3fea278783344f0f", "3fe893a451b12749"],
  1: ["3fcfd45f463fa8bf", "3fbc59b7a038b36f", "3fdde380c33bc702"],
  42: ["3fe56120cfaac242", "3fc2094017241280", "3fc010fbba2021f7"],
};

/** Deck.Shuffle traces: two consecutive shuffles from one Random(seed), with and without a prior Next(2). */
export const SHUFFLE_TRACES = {
  7: {
    noPriorDraw: {
      first: [16, 39, 4, 17, 11, 9, 38, 28, 2, 18, 37, 5, 21, 29, 20, 6, 8, 30, 24, 14, 0, 34, 7, 19, 10, 22, 3, 12, 27, 35, 32, 26, 31, 36, 23, 13, 1, 25, 33, 15],
      second: [31, 11, 27, 21, 12, 30, 7, 9, 5, 22, 17, 3, 10, 35, 15, 1, 8, 0, 38, 28, 13, 29, 16, 26, 14, 33, 19, 24, 6, 36, 39, 18, 23, 32, 20, 2, 4, 25, 34, 37],
    },
    afterNext2: {
      next2: 0,
      first: [18, 9, 7, 5, 4, 28, 30, 38, 39, 2, 22, 17, 16, 35, 14, 21, 6, 26, 29, 11, 15, 0, 19, 8, 20, 10, 23, 3, 12, 31, 36, 33, 27, 32, 37, 24, 13, 1, 25, 34],
      second: [27, 12, 22, 28, 10, 13, 31, 29, 9, 5, 17, 32, 3, 11, 23, 1, 36, 8, 0, 39, 7, 14, 30, 16, 20, 15, 34, 19, 38, 6, 37, 26, 18, 24, 33, 21, 2, 4, 25, 35],
    },
  },
  123: {
    noPriorDraw: {
      first: [10, 25, 32, 23, 8, 20, 16, 15, 7, 22, 34, 31, 11, 17, 9, 38, 18, 37, 24, 3, 36, 33, 29, 13, 21, 2, 12, 5, 14, 27, 19, 6, 4, 0, 1, 26, 30, 28, 35, 39],
      second: [27, 7, 37, 38, 13, 11, 30, 17, 8, 21, 39, 24, 9, 25, 15, 34, 10, 19, 32, 22, 1, 16, 2, 23, 28, 29, 0, 4, 20, 14, 5, 12, 35, 3, 26, 6, 18, 33, 36, 31],
    },
    afterNext2: {
      next2: 1,
      first: [21, 26, 11, 37, 9, 7, 4, 17, 18, 8, 13, 35, 23, 16, 15, 10, 39, 19, 24, 25, 3, 31, 34, 32, 29, 22, 2, 12, 33, 14, 38, 20, 6, 5, 0, 1, 27, 30, 28, 36],
      second: [8, 31, 28, 39, 19, 26, 32, 33, 23, 9, 22, 13, 25, 10, 15, 16, 35, 11, 20, 36, 2, 1, 17, 38, 24, 29, 30, 0, 4, 21, 14, 5, 12, 6, 3, 27, 7, 18, 34, 37],
    },
  },
} as const;
