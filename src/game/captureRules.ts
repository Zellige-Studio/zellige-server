/**
 * The capture rule as a pure function (port of Zellige.Core CaptureRules.cs), so the engine,
 * an AI and a UI preview all use the same code.
 */
import { type Card, type Rank, RANKS, nextRank } from "./card.js";

/**
 * Table cards taken by playing `played`: the card of the same rank, then each next rank up
 * that is on the table (7 is followed by 10), stopping at the first missing rank.
 * Empty array = the card is dropped.
 * With `wrapAfterTwelve` (RulesConfig.chainWrapsAfterTwelve, H-4) the chain continues from
 * 12 to 1; it never takes more than one card per rank.
 */
export function findCaptures(table: readonly Card[], played: Card, wrapAfterTwelve = false): Card[] {
  const captured: Card[] = [];
  let rank: Rank = played.rank;
  while (captured.length < RANKS.length) {
    const match = findRank(table, rank);
    if (match === undefined) break;
    captured.push(match);
    const next = nextRank(rank);
    if (next === null) {
      if (!wrapAfterTwelve) break;
      rank = RANKS[0];
    } else {
      rank = next;
    }
  }
  return captured;
}

/** First table card of the given rank, in table order. */
function findRank(table: readonly Card[], rank: Rank): Card | undefined {
  for (let i = 0; i < table.length; i++) {
    if (table[i].rank === rank) return table[i];
  }
  return undefined;
}
