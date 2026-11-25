/**
 * Test-only helpers for the projection tests: SimpleAi matches observed command by command,
 * a plausible room context, an engine-truth reveal tracker and card-field extraction.
 */
import {
  type Card,
  type GameEvent,
  type Seat,
  DECK_SIZE,
  RondaGame,
  cardId,
} from "../../../src/game/index.js";
import type {
  MatchSnapshot,
  ProjectedEvent,
  SealedAnnouncement,
  SnapshotContext,
  TurnOptions,
} from "../../../src/protocol/dto.js";
import { SimpleAi } from "../../game/support/simpleAi.js";

export const SEATS: readonly Seat[] = [0, 1];

export function ids(cards: readonly Card[]): number[] {
  return cards.map((c) => cardId(c));
}

/** One accepted command (or the match start) and the engine events it produced. */
export interface MatchStep {
  readonly kind: "start" | "announce" | "play";
  /** The seat that sent the command (-1 for the start). */
  readonly actor: Seat | -1;
  readonly events: readonly GameEvent[];
  readonly game: RondaGame;
  /** Total engine events so far (the room's eventSeq after this step). */
  readonly eventSeq: number;
  /** Commands accepted so far, per seat (the room's lastSeq per seat). */
  readonly lastSeq: readonly [number, number];
  /** Each seat's sealed (not yet resolved) announcements after this step, as the room would record them. */
  readonly sealed: readonly [readonly SealedAnnouncement[], readonly SealedAnnouncement[]];
}

/**
 * Plays one SimpleAi-vs-SimpleAi match (the fullMatch/goldenMaster pattern: seeds `seed` and
 * `seed + 1000`, every allowed announcement made) and calls `onStep` after the start and after
 * every command.
 */
export function playObservedMatch(seed: number, onStep: (step: MatchStep) => void): RondaGame {
  const game = new RondaGame({}, seed);
  const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
  const lastSeq: [number, number] = [0, 0];
  const sealed: [SealedAnnouncement[], SealedAnnouncement[]] = [[], []];
  let eventSeq = 0;

  const record = (kind: MatchStep["kind"], actor: Seat | -1, events: readonly GameEvent[]): void => {
    for (const e of events) {
      if (e.type === "announcementsResolved" || e.type === "dealStarted" || e.type === "matchEnded") {
        sealed[0] = [];
        sealed[1] = [];
      }
    }
    eventSeq += events.length;
    onStep({
      kind,
      actor,
      events,
      game,
      eventSeq,
      lastSeq: [lastSeq[0], lastSeq[1]],
      sealed: [sealed[0].slice(), sealed[1].slice()],
    });
  };

  record("start", -1, game.startMatch());
  let plays = 0;
  while (!game.isMatchOver) {
    if (++plays > 20000) throw new Error(`match ${seed} did not terminate`);
    const seat = game.currentPlayer;
    for (const rank of ais[seat].chooseAnnouncements(game, seat)) {
      const count = game.getHand(seat).filter((c) => c.rank === rank).length;
      const kind = count === 3 || (count === 4 && game.rules.quadCountsAsTringla) ? "tringla" : "ronda";
      if (!game.announce(seat, rank)) throw new Error("SimpleAi announcement refused");
      lastSeq[seat]++;
      sealed[seat].push({ rank, kind });
      record("announce", seat, []);
    }
    const card = ais[seat].chooseCard(game, seat);
    const events = game.playCard(seat, card);
    lastSeq[seat]++;
    record("play", seat, events);
  }
  return game;
}

/** A plausible room context for `seat` at this step. `result` is present only once the match is over. */
export function makeContext(seat: Seat, step: MatchStep): SnapshotContext {
  const game = step.game;
  const base = {
    eventSeq: step.eventSeq,
    yourLastSeq: step.lastSeq[seat],
    phase: game.isMatchOver ? ("Finished" as const) : ("InProgress" as const),
    seats: [
      { displayName: "Guest-A", connected: true },
      { displayName: "Guest-B", connected: step.eventSeq % 3 !== 0, graceRemainingMs: 45000 },
    ],
    yourSealedAnnouncements: step.sealed[seat].map((a) => ({ rank: a.rank, kind: a.kind })),
  };
  if (!game.isMatchOver) return base;
  return {
    ...base,
    result: {
      reason: "normal",
      winnerSeat: game.winner,
      scores: [game.getScore(0), game.getScore(1)],
      finalEventSeq: step.eventSeq,
    },
  };
}

/** Card ids in the card-bearing fields of a projected event. */
export function eventCardIds(e: ProjectedEvent): number[] {
  switch (e.type) {
    case "dealStarted":
      return [...e.yourHand];
    case "cardPlayed":
      return [e.card, ...e.captured];
    case "deckTallied":
      return [...e.leftover];
    case "deckStarted":
    case "turnStarted":
    case "announcementsResolved":
    case "scoreAwarded":
    case "matchEnded":
      return [];
    default: {
      const n: never = e;
      throw new Error(`unknown projected event ${JSON.stringify(n)}`);
    }
  }
}

/** Card ids in `legalCardIds` and the `capturePreviews` keys and values. */
export function choiceCardIds(x: Pick<TurnOptions, "legalCardIds" | "capturePreviews">): number[] {
  const out = [...x.legalCardIds];
  for (const [key, value] of Object.entries(x.capturePreviews)) {
    out.push(Number(key), ...value);
  }
  return out;
}

/** Card ids in every card-bearing field of a snapshot. */
export function snapshotCardIds(s: MatchSnapshot): number[] {
  return [...s.yourHand, ...s.table, ...choiceCardIds(s)];
}

/**
 * Engine truth, from the raw events: each seat's unplayed hand and the cards revealed publicly in
 * the current deck round (played, therefore on the table or captured, and tally leftovers).
 * A new deck round reshuffles everything, so the revealed set restarts at `deckStarted`.
 */
export class RevealTracker {
  readonly hands: [Set<number>, Set<number>] = [new Set(), new Set()];
  readonly revealed = new Set<number>();

  apply(e: GameEvent): void {
    switch (e.type) {
      case "deckStarted":
        this.revealed.clear();
        break;
      case "dealStarted":
        for (const s of SEATS) {
          for (const id of ids(e.hands[s])) this.hands[s].add(id);
        }
        break;
      case "cardPlayed":
        this.hands[e.seat].delete(cardId(e.card));
        this.revealed.add(cardId(e.card));
        for (const id of ids(e.captured)) this.revealed.add(id);
        break;
      case "deckTallied":
        for (const id of ids(e.leftover)) this.revealed.add(id);
        break;
      default:
        break;
    }
  }

  /** Ids `seat` may legitimately see: its own current hand plus the publicly revealed cards. */
  allowedFor(seat: Seat): Set<number> {
    return new Set([...this.hands[seat], ...this.revealed]);
  }

  /** Ids never seen by anyone: the undealt stock. */
  stock(): Set<number> {
    const out = new Set<number>();
    for (let id = 0; id < DECK_SIZE; id++) {
      if (!this.hands[0].has(id) && !this.hands[1].has(id) && !this.revealed.has(id)) out.add(id);
    }
    return out;
  }
}
