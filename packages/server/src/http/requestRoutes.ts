/**
 * Requests to the owner in messages (messages/ownerRequests.ts, T-1027): an admin agent asks in a thread of a channel or
 * in its direct conversation with the owner, and the owner approves or declines on the message.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor. Both commit durably, as a Task's decision does.
 */

import type { Hono } from "hono";

import { askOwnerBodySchema, parseWith, requestDecisionBodySchema } from "@pier/shared/core";
import { SEEN_MESSAGE_IDS_HEADER, SEEN_UP_TO_SEQ_HEADER, type AskOwnerResponse, type RequestDecisionResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { askOwner, decideRequest } from "../messages/ownerRequests.ts";
import { WAKES_UNCHANGED } from "../wakes/wakes.ts";
import type { AppDependencies } from "./app.ts";
import { jsonBody, parseSeenCursor, valid, type Env } from "./requestHelpers.ts";

export function serveRequests(
  app: Hono<Env>,
  { db, now, onMessageSent, onActorsChanged, onRunEnded, onRunsChanged }: {
    readonly db: DbPool;
    readonly now: () => Date;
    readonly onMessageSent: AppDependencies["onMessageSent"];
    readonly onActorsChanged: AppDependencies["onActorsChanged"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
    readonly onRunsChanged: AppDependencies["onRunsChanged"];
  },
): void {
  app.post("/api/conversations/:target/requests", async (c) => {
    const body = valid(parseWith(askOwnerBodySchema, await jsonBody(c.req)));
    const seen = parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER));
    const { editingChanged, ...asked } = await db.transaction((tx) => askOwner(tx, c.var.actor, c.req.param("target"), body, seen));
    if (!asked.replayed) onMessageSent?.(asked.message, WAKES_UNCHANGED);
    if (editingChanged === true) onRunsChanged?.();
    return c.json(asked satisfies AskOwnerResponse, asked.replayed ? 200 : 201);
  });

  for (const [path, decision] of [["approve", "approved"], ["decline", "declined"]] as const) {
    app.post(`/api/messages/:id/${path}`, async (c) => {
      const body = valid(parseWith(requestDecisionBodySchema, await jsonBody(c.req)));
      const decided = await db.transaction((tx) => decideRequest(tx, c.var.actor, c.req.param("id"), decision, body, { now: now() }));
      const done = decided.carriedOut?.done === true ? decided.carriedOut : undefined;
      for (const run of done?.endedRuns ?? []) onRunEnded?.(run);
      if (done?.actorsChanged === true) onActorsChanged?.();
      onMessageSent?.(decided.decision);
      const response: RequestDecisionResponse = { request: decided.request, decision: decided.decision };
      return c.json(response);
    });
  }
}
