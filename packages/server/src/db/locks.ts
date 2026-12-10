import { sql } from "drizzle-orm";

import type { DbTx } from "./client.ts";

/**
 * Takes the transaction-scoped lock of each conversation, always in ascending id
 * order. Whoever holds a conversation's lock is the only writer allocating its
 * `conv_seq`, and holds it until commit, so sequence order is commit order.
 *
 * A transaction that touches several conversations (a Task projecting into its
 * source thread, for example) must pass all of them in one call: taking them one
 * call at a time reintroduces the AB-BA deadlock the ordering prevents.
 */
export async function lockConversationsInOrder(tx: DbTx, conversationIds: readonly string[]): Promise<void> {
  const ordered = [...new Set(conversationIds.map((id) => id.toLowerCase()))].toSorted();
  for (const id of ordered) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`conv:${id}`}, 0))`);
  }
}

/**
 * Serializes archiving a channel against starting or delivering a Run in that channel or any of its threads.
 * Held exclusively by `archiveChannel` (before locking Runs, wakes, and the conversation) and shared by
 * `startRun` / `deliverInto`, so no Run can be inserted after `archiveChannel` enumerates active Runs,
 * and Run-authenticated HTTP writes (which never take this lock) can never deadlock with archiving.
 */
export async function lockChannelArchive(tx: DbTx, channelId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`channel-archive:${channelId.toLowerCase()}`}, 0))`);
}

/** Shared counterpart to `lockChannelArchive`, taken by `startRun` and `deliverInto` before touching `runs`. */
export async function lockChannelArchiveShared(tx: DbTx, channelId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`channel-archive:${channelId.toLowerCase()}`}, 0))`);
}
