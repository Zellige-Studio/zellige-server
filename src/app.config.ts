/**
 * Server configuration (M2.3 Implementation Plan rev 4, §1.3; decisions 10, 11, 13; N-1).
 *
 * No work happens at import time: `createAppConfig(services)` builds the Colyseus server
 * definition from services created by the composition root (`src/server/composition.ts`).
 *
 * - One room: `ronda_1v1`, public only, oldest waiting room first (D15, D15-a).
 * - HTTP: the M2.2 identity API under `/api/v1` (default `trustProxy: false`), then a terminal
 *   JSON 404 for anything the identity router did not handle.
 * - The Colyseus starter template room, its demo routes and the development tools are removed
 *   (decision 11).
 */
import { defineRoom, defineServer } from "colyseus";
import type { Request, Response } from "express";
import { createIdentityRouter } from "./identity/http.js";
import { createRondaRoom } from "./rooms/RondaRoom.js";
import { ROOM_NAME } from "./rooms/roomConfig.js";
import type { ServerServices } from "./server/composition.js";

/** Mount path of the identity API. */
export const API_V1_PATH = "/api/v1";

/** Body of the terminal 404 for unknown `/api/v1/*` requests (N-1). */
export const API_V1_NOT_FOUND_BODY = Object.freeze({ error: "INVALID_REQUEST" as const });

export function createAppConfig(services: ServerServices) {
  const RondaRoom = createRondaRoom(services.roomDeps);
  return defineServer({
    rooms: {
      [ROOM_NAME]: defineRoom(RondaRoom).filterBy(["visibility"]).sortBy({ creationSeq: 1 }),
    },
    express: (app) => {
      app.use(
        API_V1_PATH,
        createIdentityRouter({
          guestTokens: services.guestTokens,
          joinTokens: services.joinTokens,
          limits: services.identityLimits,
        }),
      );
      app.use(API_V1_PATH, (_req: Request, res: Response) => {
        res.status(404).json(API_V1_NOT_FOUND_BODY);
      });
    },
  });
}
