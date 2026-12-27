/**
 * An agent's own wakes at a later time: listing, setting and cancelling them (wakes/wakes.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { listWakesQuerySchema, parseWith, setWakeBodySchema } from "@pier/shared/core";
import type { WakeResponse, WakesResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { cancelWake, listWakes, setWake, type WakeLimits } from "../wakes/wakes.ts";
import type { AppDependencies } from "./app.ts";
import { jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveWakes(
  app: Hono<Env>,
  { db, wakeLimits, now, onMessageSent, onWakeCalledOff }: {
    readonly db: DbPool;
    readonly wakeLimits: WakeLimits;
    readonly now: () => Date;
    readonly onMessageSent: AppDependencies["onMessageSent"];
    readonly onWakeCalledOff: AppDependencies["onWakeCalledOff"];
  },
): void {
  // An agent's own wake at a later time (wakes/wakes.ts).
  app.get("/api/wakes", async (c) => {
    const { conversation } = valid(parseWith(listWakesQuerySchema, c.req.query()));
    const response: WakesResponse = { wakes: await listWakes(db, c.var.actor, { conversation }) };
    return c.json(response);
  });

  app.post("/api/wakes", async (c) => {
    const body = valid(parseWith(setWakeBodySchema, await jsonBody(c.req)));
    const set = await db.transaction((tx) => setWake(tx, c.var.actor, body, wakeLimits, now()));
    if (set.event !== undefined) onMessageSent?.(set.event);
    const response: WakeResponse = { wake: set.wake, others: set.others };
    return c.json(response, 201);
  });

  app.post("/api/wakes/:number/cancel", async (c) => {
    const number = /^\d{1,15}$/.test(c.req.param("number")) ? Number(c.req.param("number")) : 0;
    const canceled = await db.transaction((tx) => cancelWake(tx, c.var.actor, number, now()));
    if (canceled.event === undefined) onWakeCalledOff?.(canceled.wake.conversation.id);
    else onMessageSent?.(canceled.event);
    const response: WakeResponse = { wake: canceled.wake };
    return c.json(response);
  });
}
