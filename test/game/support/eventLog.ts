/**
 * Port of the Unity test helper EventLog (GoldenMasterTests.cs): a stable text form of the
 * engine's events and a 64-bit FNV-1a fingerprint over it. The canonical strings are
 * character-for-character the C# ones, so the fingerprints recorded in Unity apply here.
 */
import { type Card, type GameEvent, cardId } from "../../../src/game/index.js";

function cards(list: readonly Card[]): string {
  return list.map((c) => String(cardId(c))).join(".");
}

export function canonical(e: GameEvent): string {
  switch (e.type) {
    case "deckStarted":
      return `DS${e.deckRound},${e.dealer}`;
    case "dealStarted":
      return `DL${e.dealNumber},${cards(e.hands[0])}|${cards(e.hands[1])},${e.stockRemaining}`;
    case "turnStarted":
      return `T${e.seat}`;
    case "cardPlayed":
      return `P${e.seat},${cardId(e.card)}>${cards(e.captured)}`;
    case "announcementsResolved":
      return "A" + e.announcements.map((x) => `${x.seat}:${x.rank}:${x.isTringla ? "True" : "False"}:${x.value}`).join(";")
        + `w${e.winner}`;
    case "scoreAwarded":
      return `S${e.seat},${e.reason},${e.points}/${e.requested}=${e.newScore}`;
    case "deckTallied":
      return `TL${cards(e.leftover)}>${e.leftoverTo},lc${e.lastCapturer},p${e.pileCounts[0]}/${e.pileCounts[1]},d${e.dealer}`;
    case "matchEnded":
      return `M${e.winner},${e.scores[0]}/${e.scores[1]}`;
  }
}

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK64 = (1n << 64n) - 1n;

/** 64-bit FNV-1a over the UTF-8 bytes of each line followed by "\n", as lowercase 16-digit hex. */
export function fingerprint(lines: readonly string[]): string {
  let hash = FNV_OFFSET;
  const encoder = new TextEncoder();
  for (const line of lines) {
    for (const b of encoder.encode(line + "\n")) {
      hash ^= BigInt(b);
      hash = (hash * FNV_PRIME) & MASK64;
    }
  }
  return hash.toString(16).padStart(16, "0");
}
