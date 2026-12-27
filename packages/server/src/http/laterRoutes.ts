/**
 * Later's routes (T-687): `PUT` and `DELETE /api/inbox/later/:conversationId` put off what waits on the caller in a
 * conversation, or bring it back. What each does lives in `inbox/later.ts`.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import type { DbPool } from "../db/client.ts";
import { bringBack, setLater } from "../inbox/later.ts";
import { jsonBody, type Env } from "./requestHelpers.ts";

export function serveLater(
  app: Hono<Env>,
  { db, onLaterChanged }: {
    readonly db: DbPool;
    readonly onLaterChanged?: ((actorId: string, conversationId: string) => void) | undefined;
  },
): void {
  app.put("/api/inbox/later/:conversation", async (c) => {
    const body = await jsonBody(c.req);
    const later = await db.transaction((tx) => setLater(tx, c.var.actor, c.req.param("conversation"), body));
    onLaterChanged?.(c.var.actor.id, later.conversation_id);
    return c.json(later);
  });
  app.delete("/api/inbox/later/:conversation", async (c) => {
    const later = await db.transaction((tx) => bringBack(tx, c.var.actor, c.req.param("conversation")));
    onLaterChanged?.(c.var.actor.id, later.conversation_id);
    return c.json(later);
  });
}
