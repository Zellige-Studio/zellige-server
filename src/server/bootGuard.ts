/**
 * Single-process boot guard (M2.3 Decision Record rev 7, decision 12-c; plan §1.1, §2.7).
 *
 * The server keeps all matchmaking state (guest registry, drain flag, rooms) in one process.
 * Under PM2 every worker gets `NODE_APP_INSTANCE`; anything other than `"0"` means a second
 * worker, which this server refuses to be. Unset means local / non-PM2 execution: allowed.
 *
 * The error message is fixed: it never contains the environment value or any other
 * environment content. This module does not exit the process; `src/index.ts` does.
 */

export const SINGLE_PROCESS_ERROR =
  'Zellige server must run as a single process: NODE_APP_INSTANCE must be unset or "0".';

export function assertSingleProcess(env: Readonly<Record<string, string | undefined>>): void {
  const instance = env.NODE_APP_INSTANCE;
  if (instance === undefined || instance === "0") return;
  throw new Error(SINGLE_PROCESS_ERROR);
}
