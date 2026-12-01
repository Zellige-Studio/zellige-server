/**
 * Process-wide drain flag (M2.3 Decision Record rev 7, decision 9).
 *
 * Starts not draining. `beginDrain()` is one-way and idempotent. Nothing in M2.3 production
 * code calls it; it exists for the authenticator (`isDraining`) and room start checks.
 */
import type { DrainStateLike } from "./composition.js";

export class DrainState implements DrainStateLike {
  private draining = false;

  isDraining(): boolean {
    return this.draining;
  }

  beginDrain(): void {
    this.draining = true;
  }
}
