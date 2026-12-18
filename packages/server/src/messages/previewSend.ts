/**
 * Whom a person's message would be for, before it is sent (T-1137): the box to write in says it as the person types,
 * and says so when nobody would get it.
 *
 * The preview is the send itself, rolled back. It runs `sendMessage` in a transaction of its own (and again from the
 * start when a Task reports in the thread meanwhile, as a send does), reads the receipts the send recorded and the
 * Task a reply was passed to, and then throws, which undoes everything the send wrote: the message, the conversation's
 * `last_seq`, receipts, the record of who owes a response, follows, a mention putting someone in the channel, the
 * event carried into a workroom and the queued pushes. What a send does only once it has committed (telling the
 * pages, waking agents) is the route's, and a preview never reaches it. So the preview cannot disagree with the
 * receipt of the same message sent at the same moment, whichever rules the send follows.
 *
 * It takes the conversation's lock for as long as a send does. Only people ask, and the page asks only when the
 * people a draft names change, or something changes where it goes, so that is a few short transactions for each
 * message a person writes.
 *
 * A receipt may name an archived agent, which nothing wakes: the preview leaves those out, and the box's own notice
 * says they will not be woken (T-239).
 */

import { and, eq, inArray, isNull } from "drizzle-orm";

import { taskRef, type SendPreviewResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { findConversation, parseTarget } from "../conversations/access.ts";
import { actors, tasks } from "../db/schema.ts";
import { ForbiddenError } from "../errors.ts";
import { retryWhenReportMoves } from "./passToTask.ts";
import { sendMessage } from "./sendMessage.ts";

/** Carries the preview out of the transaction it rolls back. */
class Previewed extends Error {
  override readonly name = "Previewed";
  readonly preview: SendPreviewResponse;
  constructor(preview: SendPreviewResponse) {
    super("A preview rolls back the message it sent.");
    this.preview = preview;
  }
}

/** Whom `content` sent to `target` by `sender` now would be for. Stores nothing. */
export async function previewSend(db: DbPool, sender: Actor, target: string, content: string): Promise<SendPreviewResponse> {
  if (sender.kind !== "human") {
    throw new ForbiddenError("Only people can preview whom a message is for: an agent's send says whom it did not wake.");
  }
  try {
    await retryWhenReportMoves(() =>
      db.transaction(async (tx) => {
        const existing = await existingConversation(tx, sender, target);
        const sent = await sendMessage(tx, sender, target, { content }, undefined);
        const passedTo = sent.passedEvent === undefined ? undefined : await taskOfWorkroom(tx, sent.passedEvent.conversation_id);
        const receipts = sent.message.receipts ?? [];
        const awake = await notArchived(tx, receipts.map((receipt) => receipt.actor_id));
        throw new Previewed({
          recipients: receipts.filter((receipt) => awake.has(receipt.actor_id)).map(({ actor_id, handle, kind }) => ({ actor_id, handle, kind })),
          ...(passedTo === undefined ? {} : { task_ref: passedTo }),
          ...(existing === undefined ? {} : { conversation_id: existing.id }),
          ...(existing === undefined || existing.rootId === existing.id ? {} : { parent_conversation_id: existing.rootId }),
        });
      }),
    );
  } catch (error) {
    if (error instanceof Previewed) return error.preview;
    throw error;
  }
  throw new Error("A preview's transaction committed");
}

/** The id of the conversation `target` names, when it exists before the send: a send makes a thread or a direct one. */
async function existingConversation(tx: DbTx, sender: Actor, target: string): Promise<{ readonly id: string; readonly rootId: string } | undefined> {
  try {
    const found = await findConversation(tx, sender.id, parseTarget(target));
    return found === undefined ? undefined : { id: found.id, rootId: found.rootId };
  } catch {
    // The send says what is wrong with the target.
    return undefined;
  }
}

async function notArchived(tx: DbTx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.select({ id: actors.id }).from(actors).where(and(inArray(actors.id, [...ids]), isNull(actors.archivedAt)));
  return new Set(rows.map((row) => row.id));
}

async function taskOfWorkroom(tx: DbTx, conversationId: string): Promise<string | undefined> {
  const [task] = await tx.select({ number: tasks.taskNumber }).from(tasks).where(eq(tasks.workroomConversationId, conversationId));
  return task === undefined ? undefined : taskRef(task.number);
}
