/**
 * `GET /api/inbox`: what waits on the caller (inbox/getInbox.ts). Marking it read is with the messages' routes
 * (messageRoutes.ts), and putting it off with Later's (laterRoutes.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { parseWith } from "@pier/shared/core";

import type { DbPool } from "../db/client.ts";
import { InvalidRequestError } from "../errors.ts";
import { getInbox, parseActivityCursor } from "../inbox/getInbox.ts";
import { getNeedsOnly } from "../inbox/needsOnly.ts";
import { owesInSql } from "../obligations/owed.ts";
import { apiV1 } from "./apiV1.ts";
import { valid, type Env } from "./requestHelpers.ts";

export function serveInbox(app: Hono<Env>, { db, wakeDepthLimit }: { readonly db: DbPool; readonly wakeDepthLimit: number }): void {
  app.on(...apiV1.getInbox.route, async (c) => {
    const query = valid(parseWith(apiV1.getInbox.query, c.req.query()));
    const { actor } = c.var;
    if (query.needs_me === "true") {
      if (Object.keys(query).length > 1) throw new InvalidRequestError("Use `needs_me=true` without other parameters.");
      if (actor.kind !== "human") throw new InvalidRequestError("`needs_me=true` is for a person: an agent's inbox lists where it owes a response.");
      return c.json(await getNeedsOnly(db, actor));
    }
    const includeRead = query.include_read === "true";
    // Only the Threads page's All asks for one kind of what was read (T-1241).
    if (includeRead && query.kind !== undefined && query.kind !== "thread") {
      throw new InvalidRequestError("With `include_read=true`, `kind` can only be `thread`.");
    }
    if (!includeRead && (query.before !== undefined || query.limit !== undefined)) {
      throw new InvalidRequestError("Use `before` and `limit` with `include_read=true`.");
    }
    const before = query.before === undefined ? undefined : parseActivityCursor(query.before);
    if (query.before !== undefined && before === undefined) {
      throw new InvalidRequestError("`before` is not a cursor this server gave.");
    }
    // An agent is listed what is unread where it owes a response, as Pier wakes it (T-1262); `all=true`, all of it.
    const only = actor.kind === "agent" && query.all !== "true" ? owesInSql(actor.id, wakeDepthLimit) : undefined;
    return c.json(await getInbox(db, actor, { kind: query.kind, includeRead, before, limit: query.limit, only }));
  });
}
