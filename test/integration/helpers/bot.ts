/**
 * A tiny client-side bot for the M2.4 integration suites (Integration-test agent).
 *
 * Driven only by what the server sends to its own seat: the start `match_snapshot` and every
 * `turn_options` carry `legalCardIds` / `announceableRanks`. On each such message, when nothing is
 * in flight, the bot either announces the first announceable rank (option `announce`) or plays the
 * first legal card, with the seat's own seq counter. Exactly one command is in flight at a time:
 * the next one waits for the `command_result` and the following options.
 *
 * A shared {@link PlayBudget} lets a test stop both bots after a number of plays (the bots then idle
 * until the budget is raised and `act()` is called).
 */
import { matchMaker } from "colyseus";
import { onAny, type Player } from "./harness.js";

export interface PlayBudget {
  remaining: number;
}

export interface BotOptions {
  /** Announce every announceable rank before playing (default false). */
  readonly announce?: boolean;
  /** Shared play budget (default: unlimited). */
  readonly budget?: PlayBudget;
}

export interface SentCommand {
  readonly type: "play_card" | "announce";
  readonly seq: number;
  readonly payload: Record<string, number>;
}

export class Bot {
  /** The next seq this seat will use. */
  nextSeq: number;
  readonly sent: SentCommand[] = [];
  readonly results: any[] = [];
  readonly rejections: any[] = [];
  finished: any = null;
  plays = 0;
  private inFlight: SentCommand | null = null;
  private latest: { legal: number[]; ranks: number[] } | null = null;
  private stop: (() => void) | null = null;
  private readonly announce: boolean;
  private readonly budget: PlayBudget;
  private finishedResolve!: (m: any) => void;
  /** Resolves with the `match_finished` payload. */
  readonly done: Promise<any>;

  constructor(readonly player: Player, options: BotOptions = {}, firstSeq?: number) {
    this.announce = options.announce ?? false;
    this.budget = options.budget ?? { remaining: Number.POSITIVE_INFINITY };
    this.nextSeq = firstSeq ?? 2; // seq 1 was the player's set_ready
    this.done = new Promise((resolve) => { this.finishedResolve = resolve; });
  }

  /** Starts listening; picks up options already received (the start snapshot). */
  start(): this {
    for (const m of this.player.inbox) this.observe(m.type, m.message, false);
    this.stop = onAny(this.player.room, (type, message) => this.observe(type, message, true));
    this.act();
    return this;
  }

  /** Stops listening and acting. */
  detach(): void {
    this.stop?.();
    this.stop = null;
  }

  get idle(): boolean {
    return this.inFlight === null;
  }

  /** Acts on the latest options if nothing is in flight. */
  act(): void {
    if (this.stop === null || this.finished !== null || this.inFlight !== null || this.latest === null) return;
    if (this.announce && this.latest.ranks.length > 0) {
      this.send({ type: "announce", seq: this.nextSeq, payload: { seq: this.nextSeq, rank: this.latest.ranks[0] } });
      return;
    }
    if (this.latest.legal.length > 0 && this.budget.remaining > 0) {
      this.budget.remaining--;
      this.plays++;
      this.send({ type: "play_card", seq: this.nextSeq, payload: { seq: this.nextSeq, cardId: this.latest.legal[0] } });
    }
  }

  private send(cmd: SentCommand): void {
    this.inFlight = cmd;
    this.nextSeq++;
    this.sent.push(cmd);
    this.player.room.send(cmd.type, cmd.payload);
  }

  private observe(type: string | number, message: any, live: boolean): void {
    if (type === "match_snapshot" || type === "turn_options") {
      this.latest = { legal: [...message.legalCardIds], ranks: [...message.announceableRanks] };
      if (live) this.act();
    } else if (type === "command_result" && live && this.inFlight !== null && message.seq === this.inFlight.seq) {
      const cmd = this.inFlight;
      this.inFlight = null;
      this.results.push(message);
      if (!message.ok && message.code === "RATE_LIMITED") {
        // Not consumed (decision G): retry the same command shortly.
        this.inFlight = cmd;
        setTimeout(() => { if (this.stop !== null && this.inFlight === cmd) this.player.room.send(cmd.type, cmd.payload); }, 5);
        return;
      }
      if (!message.ok) {
        this.rejections.push({ cmd, result: message });
        if (cmd.type === "announce" && this.latest !== null) {
          this.latest = { ...this.latest, ranks: this.latest.ranks.filter((r) => r !== cmd.payload.rank) };
        }
        this.act();
      }
      // ok: the following turn_options (or match_finished) drives the next action.
    } else if (type === "match_finished") {
      if (this.finished === null) {
        this.finished = message;
        this.finishedResolve(message);
      }
    }
  }
}

/** Starts a bot for each player (both seats) and returns them. */
export function startBots(players: readonly Player[], options: BotOptions = {}): Bot[] {
  return players.map((p) => new Bot(p, options).start());
}

export interface AppliedAction {
  readonly seat: number;
  readonly kind: "play" | "announce";
  readonly value: number;
}

/**
 * Test-only spy on the server room's gameplay pipeline: records every command the engine applied
 * (`played` / `announced` outcomes), in the server's own order.
 */
export function recordApplied(roomId: string): AppliedAction[] {
  const room = matchMaker.getLocalRoomById(roomId) as any;
  const gameplay = room.gameplay;
  const applied: AppliedAction[] = [];
  const play = gameplay.play.bind(gameplay);
  const announce = gameplay.announce.bind(gameplay);
  gameplay.play = (sessionId: string, message: any, nowMs: number) => {
    const seat = room.lobby.seatOf(sessionId)?.seat;
    const out = play(sessionId, message, nowMs);
    if (out.kind === "played") applied.push({ seat, kind: "play", value: message.cardId });
    return out;
  };
  gameplay.announce = (sessionId: string, message: any, nowMs: number) => {
    const seat = room.lobby.seatOf(sessionId)?.seat;
    const out = announce(sessionId, message, nowMs);
    if (out.kind === "announced") applied.push({ seat, kind: "announce", value: message.rank });
    return out;
  };
  return applied;
}
