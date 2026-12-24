/**
 * Whom a person's message would be for, before it is sent (T-1137): the box to write in says it as the person types,
 * and says so when nobody would get it.
 *
 * The preview reads, and does nothing else: one read-only transaction, which sees one moment and takes no lock, so it
 * neither waits for whoever writes in the conversation nor holds them up (T-1748; before, it was the send itself,
 * rolled back). The rules are the send's own, each in one place that both call: where it goes (`targetToSendTo`,
 * `threadRootMessage`, `otherInDirect`), whom it mentions (`mentionsIn`), whom it calls on (`owedRowsFor`), whether it
 * is passed to the Task reporting in its thread (`taskToPassTo`) and whom it is meant for (`recipientsOf`).
 *
 * What is written here alone is what a send makes before it stores the message, since a preview makes none of it: a
 * thread that has no reply yet, a direct conversation nobody wrote in yet, and those the owner's mention puts in the
 * channel. previewAgainstSend.test.ts holds all of it to what a send records, over many drafts.
 *
 * A receipt may name an archived agent, which nothing wakes: the preview leaves those out, and the box's own notice
 * says they will not be woken (T-239).
 */

import { and, asc, inArray, isNull } from "drizzle-orm";

import { taskRef, type SendPreviewResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import {
  findConversation,
  followersOfNewThread,
  otherInDirect,
  refuseDirectThread,
  threadRootMessage,
  type Target,
  type VisibleConversation,
} from "../conversations/access.ts";
import { actors } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, ForbiddenError } from "../errors.ts";
import { owedRowsFor } from "../obligations/record.ts";
import { namedHandles } from "./mentionAll.ts";
import { channelJoinedByMention, namedOutside } from "./mentionJoins.ts";
import { mentionedHandles } from "./mentions.ts";
import { reportAbove, taskToPassTo } from "./passToTask.ts";
import { recipientsOf } from "./receipts.ts";
import { mentionsIn, targetToSendTo } from "./sendMessage.ts";

/** Whom `content` sent to `target` by `sender` now would be for. Stores nothing, and waits for nobody. */
export async function previewSend(db: DbPool, sender: Actor, targetText: string, content: string): Promise<SendPreviewResponse> {
  if (sender.kind !== "human") {
    throw new ForbiddenError("Only people can preview whom a message is for: an agent's send says whom it did not wake.");
  }
  return db.transaction((tx) => preview(tx, sender, targetText, content), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function preview(tx: DbTx, sender: Actor, targetText: string, content: string): Promise<SendPreviewResponse> {
  const place = await placeOf(tx, sender, targetToSendTo(targetText, sender.handle), targetText);
  // Nobody wrote there yet: the first message is for the other one, whatever it says.
  if ("firstTo" in place) return { recipients: await notArchived(tx, [place.firstTo]) };
  const { conversation, newThreadFollowedBy } = place;

  const written = mentionedHandles(content);
  const handles = namedHandles(written);
  const joinsInto = handles.length === 0 ? undefined : await channelJoinedByMention(tx, sender, conversation);
  const joining = joinsInto === undefined ? [] : (await namedOutside(tx, sender, joinsInto, handles)).map((actor) => actor.id);
  const { mentions, metadata } = await mentionsIn(tx, sender, conversation, written, joining);

  const called = await owedRowsFor(
    tx,
    {
      id: NOT_STORED,
      conversationId: conversation.id,
      convSeq: conversation.lastSeq + 1,
      senderId: sender.id,
      kind: "chat",
      mentions,
      metadata,
      // A person's message is no hops from a person's.
      wakeDepth: 0,
    },
    { joining, newThreadFollowedBy },
  );
  const woken = await agentsAmong(tx, called.map((row) => row.debtorId));
  // Nothing was reported in a thread that is still to be made.
  const report = newThreadFollowedBy === undefined ? await reportAbove(tx, conversation) : undefined;
  const task = await taskToPassTo(tx, sender.id, conversation, { mentions, metadata }, report, async () => woken.length > 0);
  const recipients = task === undefined ? await recipientsOf(tx, { senderId: sender.id, mentions }, conversation, woken) : [task.assigneeId];
  return {
    recipients: await notArchived(tx, recipients),
    ...(task === undefined ? {} : { task_ref: taskRef(task.number) }),
    ...(newThreadFollowedBy === undefined ? { conversation_id: conversation.id } : {}),
    ...(newThreadFollowedBy !== undefined || conversation.rootId === conversation.id ? {} : { parent_conversation_id: conversation.rootId }),
  };
}

/** Stands for the id the message would get: nothing is stored under it. */
const NOT_STORED = "00000000-0000-0000-0000-000000000000";

/**
 * Where the draft would go, refused as the send refuses it.
 * - `newThreadFollowedBy`: the thread is made by its first reply, so `conversation` is the one it would be under, with
 *   what a thread there has; and these would follow it from its start.
 * - `firstTo`: the direct conversation is made by its first message, which is to this one.
 */
async function placeOf(
  tx: DbTx,
  sender: Actor,
  target: Target,
  targetText: string,
): Promise<{ readonly conversation: VisibleConversation; readonly newThreadFollowedBy?: readonly string[] | undefined } | { readonly firstTo: string }> {
  const other = target.type === "dm" ? await otherInDirect(tx, sender.id, target.handle) : undefined;
  const under = target.type === "thread" ? await threadRootMessage(tx, sender.id, target) : undefined;
  const conversation = await findConversation(tx, sender.id, target);
  if (conversation !== undefined) {
    if (conversation.archivedAt !== null) throw new ConversationArchivedError(targetText);
    refuseDirectThread(conversation, targetText);
    return { conversation };
  }
  if (other !== undefined) return { firstTo: other };
  if (under === undefined) throw new ConversationNotFoundError(targetText);
  return {
    conversation: { ...under.parent, kind: "thread", lastSeq: 0, rootId: under.parent.id, rootKind: under.parent.kind },
    newThreadFollowedBy: await followersOfNewThread(tx, under.message),
  };
}

/** Of these actors, the agents a message wakes: not one that is archived (runs/notWoken.ts `agentsWokenBy`). */
async function agentsAmong(tx: DbTx, ids: readonly string[]): Promise<string[]> {
  return (await notArchived(tx, ids)).filter((actor) => actor.kind === "agent").map((actor) => actor.actor_id);
}

/** These actors, less the archived ones, in the order a message's receipts come in. */
async function notArchived(tx: DbTx, ids: readonly string[]): Promise<SendPreviewResponse["recipients"]> {
  if (ids.length === 0) return [];
  return tx
    .select({ actor_id: actors.id, handle: actors.handle, kind: actors.kind })
    .from(actors)
    .where(and(inArray(actors.id, [...ids]), isNull(actors.archivedAt)))
    .orderBy(asc(actors.handle));
}
