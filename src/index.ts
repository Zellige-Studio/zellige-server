/**
 * Zellige server entry point (M2.3 Implementation Plan rev 4, §1.1).
 *
 * 1. Refuse to start unless this is the single server process (decision 12-c).
 * 2. Build every service once from the real environment and secret files (composition root).
 * 3. Install public error sanitisation for HTTP matchmaking (decision 7).
 * 4. Listen.
 * 5. Start the M2.2 maintenance timers (join-token store and rate-limiter pruning).
 *
 * Colyseus Cloud is not the deployment target; this file may be edited freely.
 */
import { readFileSync } from "node:fs";
import { listen } from "@colyseus/tools";
import { matchMaker } from "colyseus";
import { createAppConfig } from "./app.config.js";
import { IdentityConfigError } from "./identity/config.js";
import { systemClock } from "./identity/types.js";
import { SINGLE_PROCESS_ERROR, assertSingleProcess } from "./server/bootGuard.js";
import { createServerServices } from "./server/composition.js";
import { installMatchmakingErrorHandling } from "./server/publicErrors.js";

const BOOT_FAILED = "Zellige server failed to start.";

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

try {
  assertSingleProcess(process.env);
} catch {
  fail(SINGLE_PROCESS_ERROR);
}

let services: ReturnType<typeof createServerServices>;
try {
  services = createServerServices({ env: process.env, readFile: (path) => readFileSync(path), clock: systemClock });
} catch (e) {
  // IdentityConfigError messages name only the setting and a fixed reason (M2.2 contract §9).
  fail(e instanceof IdentityConfigError ? `${BOOT_FAILED} ${e.message}` : BOOT_FAILED);
}

installMatchmakingErrorHandling(matchMaker.controller, services.diagnostics);
await listen(createAppConfig(services));
services.startMaintenance();
