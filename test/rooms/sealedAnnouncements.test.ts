import assert from "assert";
import {
  DEFAULT_RULES,
  RondaGame,
  Suit,
  createCard,
  type Announcement,
  type Card,
  type GameEvent,
  type Rank,
} from "../../src/game/index.js";
import { RULESET_V1 } from "../../src/protocol/version.js";
import { SealedBook, sealedKindFor } from "../../src/rooms/sealedAnnouncements.js";
import { SimpleAi } from "../game/support/simpleAi.js";

const SUITS_LIST = [Suit.Oros, Suit.Copas, Suit.Espadas, Suit.Bastos] as const;

function ofRank(rank: Rank, n: number, extra: Rank[] = []): Card[] {
  const hand: Card[] = [];
  for (let i = 0; i < n; i++) hand.push(createCard(SUITS_LIST[i], rank));
  extra.forEach((r) => hand.push(createCard(SUITS_LIST[0], r)));
  return hand;
}

describe("rooms/sealedKindFor", () => {
  const on = { quadCountsAsTringla: true };
  const off = { quadCountsAsTringla: false };
  it("classifies by count", () => {
    assert.strictEqual(sealedKindFor(ofRank(5 as Rank, 2, [1 as Rank]), 5 as Rank, on), "ronda");
    assert.strictEqual(sealedKindFor(ofRank(5 as Rank, 3), 5 as Rank, on), "tringla");
    assert.strictEqual(sealedKindFor(ofRank(5 as Rank, 3), 5 as Rank, off), "tringla");
    assert.strictEqual(sealedKindFor(ofRank(5 as Rank, 4), 5 as Rank, on), "tringla");
    assert.strictEqual(sealedKindFor(ofRank(5 as Rank, 4), 5 as Rank, off), "ronda");
  });
  it("RULESET_V1 flag matters: opposite flag changes a four-of-a-kind", () => {
    const quad = ofRank(7 as Rank, 4);
    const same = sealedKindFor(quad, 7 as Rank, RULESET_V1);
    const flipped = sealedKindFor(quad, 7 as Rank, { quadCountsAsTringla: !RULESET_V1.quadCountsAsTringla });
    assert.notStrictEqual(same, flipped);
  });
});

describe("rooms/SealedBook", () => {
  it("keeps seats private, returns copies, and clears", () => {
    const book = new SealedBook();
    const e = { rank: 3 as Rank, kind: "ronda" as const };
    book.record(0, e);
    book.record(0, { rank: 4 as Rank, kind: "tringla" });
    assert.deepStrictEqual(book.listFor(0), [e, { rank: 4, kind: "tringla" }]);
    assert.deepStrictEqual(book.listFor(1), []);
    const l = book.listFor(0);
    assert.notStrictEqual(l[0], e);
    (l[0] as { rank: number }).rank = 9;
    l.pop();
    assert.deepStrictEqual(book.listFor(0), [e, { rank: 4, kind: "tringla" }]);
    book.record(1, { rank: 6 as Rank, kind: "ronda" });
    assert.strictEqual(book.listFor(1).length, 1);
    assert.strictEqual(book.listFor(0).length, 2);
    book.clear();
    assert.deepStrictEqual([book.listFor(0), book.listFor(1)], [[], []]);
  });
  it("rejects invalid seats", () => {
    const book = new SealedBook();
    assert.throws(() => book.record(2 as 0, { rank: 1 as Rank, kind: "ronda" }), RangeError);
    assert.throws(() => book.listFor(-1 as 0), RangeError);
  });
});

describe("rooms/sealedKindFor property B-2 (engine agreement)", function () {
  this.timeout(120_000);

  it("matches the engine's isTringla for accepted announcements, seeds 1..300", () => {
    let tringlas = 0;
    let rondas = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const game = new RondaGame({}, seed);
      let pending: { seat: number; rank: number; kind: "ronda" | "tringla" }[] = [];
      const drain = (events: readonly GameEvent[]): void => {
        for (const ev of events) {
          if (ev.type === "dealStarted") pending = [];
          if (ev.type !== "announcementsResolved") continue;
          for (const p of pending) {
            const found: readonly Announcement[] = ev.announcements.filter(
              (a: Announcement) => a.seat === p.seat && a.rank === p.rank);
            assert.strictEqual(found.length, 1, `seed ${seed}: announcement present`);
            assert.strictEqual(found[0].isTringla, p.kind === "tringla", `seed ${seed}: kind agrees`);
            if (p.kind === "tringla") tringlas++; else rondas++;
          }
          pending = [];
        }
      };
      drain(game.startMatch());
      const ais = [new SimpleAi(seed), new SimpleAi(seed + 1000)];
      let plays = 0;
      while (!game.isMatchOver) {
        const seat = game.currentPlayer;
        for (const rank of ais[seat].chooseAnnouncements(game, seat)) {
          const hand = game.getHand(seat).slice();
          if (game.announce(seat, rank)) {
            pending.push({ seat, rank, kind: sealedKindFor(hand, rank, RULESET_V1) });
          }
        }
        drain(game.playCard(seat, ais[seat].chooseCard(game, seat)));
        assert.ok(++plays < 20000, "match must terminate");
      }
    }
    assert.ok(tringlas >= 1, `tringlas seen: ${tringlas}`);
    assert.ok(rondas >= 20, `rondas seen: ${rondas}`);
  });
});
