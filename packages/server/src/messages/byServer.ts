/**
 * Messages the server writes on its own, with no one's action behind them: a new build saying which Tasks' pull
 * requests went live with it (T-110), or what became of a Task's pull request (T-209). A message needs a sender, and
 * Pier has no actor for itself, so such a message is stored under the owner, or, for a Task's pull request, under the
 * agent who has the Task (it may wake it as its own wake does), and marked in its metadata. It is shown as Pier server's (`MessageDto.by_server`), and
 * is news for that owner as for everyone else: what the owner did not write is not "their own".
 */

import { sql, type SQL } from "drizzle-orm";

import { messages } from "../db/schema.ts";

export const BY_SERVER = { by_server: true } as const;

export const isByServer = (metadata: Record<string, unknown>): boolean => metadata.by_server === true;

/** True for a message in scope as `messages` that the actor did not write: someone else's, or the server's. */
export const notWrittenBy = (actorId: string): SQL =>
  sql`(${messages.senderId} <> ${actorId} OR ${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb)`;
