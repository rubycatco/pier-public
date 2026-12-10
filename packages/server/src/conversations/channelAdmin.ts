/**
 * Who manages channels (docs/DESIGN.md §4.5, item 6): a person who is an owner, everywhere; and an agent an owner
 * made an admin, in the channels it can see. A private channel such an agent is not in is, to it, one that does not
 * exist. This is no boundary between Runs on one machine: it keeps agents that are not admins from managing channels
 * by mistake, and every change it makes is recorded in the channel.
 */

import { eq } from "drizzle-orm";

import type { MessageDto } from "@pier/shared/protocol";

import { isOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { actors } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { visibleTo } from "./access.ts";

type Caller = Pick<Actor, "id" | "kind" | "role" | "run">;

/** Owners can manage memberships and guides across channels. Other managers see only their usual scope. */
export const managedVisibility = (caller: Caller) => isOwner(caller) ? undefined : visibleTo(caller.id);

/**
 * Keeps the caller's Run live until the transaction ends, when a Run makes the change (docs/DESIGN.md §6, red line 4),
 * and gives the hop the record is at.
 */
export async function holdCaller(tx: DbTx, caller: Caller): Promise<number> {
  const run = caller.run === undefined ? undefined : await holdRunLive(tx, caller.run.id);
  return wakeDepthOf(caller, run);
}

/**
 * Records a change to a channel in it: an event from whoever made it. It counts as no unread, never asks anyone to
 * read on before speaking, and wakes nobody (an event in a channel never does). Write it in the same transaction as
 * the change, after taking the channel's conversation lock and before locking its row, as renaming does.
 */
export async function recordChannelChange(
  tx: DbTx,
  caller: Pick<Actor, "id">,
  conversationId: string,
  content: string,
  wakeDepth: number,
): Promise<MessageDto> {
  const stored = await appendMessage(tx, {
    conversationId,
    senderId: caller.id,
    kind: "event",
    content,
    wakeDepth,
    countsUnread: false,
    breaksFreshness: false,
  });
  const [sender] = await tx.select({ handle: actors.handle }).from(actors).where(eq(actors.id, caller.id));
  return toMessageDto({ ...stored, senderHandle: sender?.handle ?? "" });
}
