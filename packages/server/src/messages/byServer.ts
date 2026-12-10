/**
 * Messages the server writes on its own, with no one's action behind them: a new build saying which Tasks' pull
 * requests went live with it (T-110). A message needs a sender, and Pier has no actor for itself, so such a message is
 * stored under the first owner and marked in its metadata. It is shown as Pier server's (`MessageDto.by_server`), and
 * is news for that owner as for everyone else: what the owner did not write is not "their own".
 */

import { sql, type SQL } from "drizzle-orm";

import { messages } from "../db/schema.ts";

export const BY_SERVER = { by_server: true } as const;

export const isByServer = (metadata: Record<string, unknown>): boolean => metadata.by_server === true;

/** True for a message in scope as `messages` that the actor did not write: someone else's, or the server's. */
export const notWrittenBy = (actorId: string): SQL =>
  sql`(${messages.senderId} <> ${actorId} OR ${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb)`;
