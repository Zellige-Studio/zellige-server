/**
 * Error types thrown by the rules engine.
 *
 * They mirror the .NET exceptions thrown by the Unity engine (Zellige.Core):
 * - {@link IllegalActionError}   ↔ InvalidOperationException (an illegal command in the current state)
 * - {@link InvalidArgumentError} ↔ ArgumentException / ArgumentNullException (bad input or configuration)
 * Out-of-range ranks and seats use the built-in RangeError (↔ ArgumentOutOfRangeException).
 */

/** A command that is not allowed in the current game state (e.g. playing out of turn). */
export class IllegalActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IllegalActionError";
  }
}

/** An argument or configuration value the engine does not accept. */
export class InvalidArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidArgumentError";
  }
}
