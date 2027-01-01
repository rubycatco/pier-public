/**
 * What a Run or a delivery was put together from, looked at again as it is committed: the channel it is in, the words it
 * carries, the Task it is for, the Claude account chosen for its agent. Each may have changed since; then nothing is handed over, and the next pass begins anew.
 */

import { isDeepStrictEqual } from "node:util";

import { asc, eq, inArray } from "drizzle-orm";

import type { ClaudeAccountRef, RunDeliverFrame } from "@pier/shared/protocol";

import { isRootOfConversation, root } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockChannelArchiveShared } from "../db/locks.ts";
import { actors, conversations, messages, tasks } from "../db/schema.ts";
import { choiceIn, sameModel, taskModelColumns, workroomLeftBy, type TaskModel } from "../tasks/taskModel.ts";
import { carriedBy, type Delivery } from "./composeDelivery.ts";
import { deliverySeqOf } from "./runLifecycle.ts";

/**
 * Returns the governing channel id when `conversationId` is a channel, private channel, or thread under one.
 * Docs and Task workrooms stay operational when their Home channel is archived, so they are intentionally excluded.
 * Also undefined for a thread deleted since it was weighed: `stillCarried` then finds it gone.
 */
export async function channelRootOf(executor: DbPool | DbTx, conversationId: string): Promise<string | undefined> {
  const [row] = await executor
    .select({ id: root.id, kind: conversations.kind, rootKind: root.kind })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(eq(conversations.id, conversationId));
  return row !== undefined &&
    (row.kind === "channel" || row.kind === "private" || row.kind === "thread") &&
    (row.rootKind === "channel" || row.rootKind === "private")
    ? row.id
    : undefined;
}

/**
 * Whether the channel of `channelRootOf` is still open, held so until the transaction ends. First of its locks (L0),
 * shared, against the exclusive one of `archiveChannel`: an archiving under way is waited for; a later one waits, and
 * fences the Run.
 */
export async function stillOpen(tx: DbTx, channelRootId: string | undefined): Promise<boolean> {
  if (channelRootId === undefined) return true;
  await lockChannelArchiveShared(tx, channelRootId);
  const [channel] = await tx.select({ archivedAt: conversations.archivedAt }).from(conversations).where(eq(conversations.id, channelRootId));
  return channel !== undefined && channel.archivedAt === null;
}

/**
 * Whether the conversation, and every message whose words `delivery` carries or that caused it, are still there, held
 * so until the transaction ends. The owner may have deleted a thread since the delivery was put together
 * (conversations/threadDelete.ts), taking its messages and the words of the one it was under: then this pass hands
 * nothing over, and the next one puts together what is there. Taken last, after every other lock, as the deletion
 * takes these rows last (its L6), and compared by id, not number: the message a thread was under keeps its number.
 */
export async function stillCarried(tx: DbTx, conversationId: string, delivery: Delivery): Promise<boolean> {
  const [conversation] = await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for("key share");
  if (conversation === undefined) return false;
  const ids = carriedBy(delivery);
  if (ids.length === 0) return true;
  const held = await tx.select({ id: messages.id }).from(messages).where(inArray(messages.id, ids)).orderBy(asc(messages.id)).for("key share");
  return held.length === ids.length;
}

/**
 * Whether the agent still has the Claude account chosen for it, or none, that it was read with; held so until the
 * transaction ends. A Run on the one before is told nothing more. Taken after the Run's row, as `agent move` takes them
 * (admin.ts), and before what the delivery carries.
 */
export async function stillPicks(tx: DbTx, agentId: string, picked: readonly ClaudeAccountRef[] | null): Promise<boolean> {
  const [agent] = await tx.select({ picked: actors.claudeAccounts }).from(actors).where(eq(actors.id, agentId)).for("share");
  return agent !== undefined && isDeepStrictEqual(agent.picked, picked);
}

/** Whether a Run may still be given more: one for a Task has to be on the model chosen for it now. With its row locked, as a change of that locks it. */
export const stillWrites = async (tx: DbTx, runId: string): Promise<boolean> => (await workroomLeftBy(tx, runId)) === undefined;

/**
 * Whether the Task still stands as it was read, with the choice of model a Run for it was put together with. The choice is
 * compared on its own: it may have changed between the start of the pass and that first look at the Task.
 */
export function standsAs(current: TaskAsItStands | undefined, read: TaskAsItStands, chosen: TaskModel | null): current is TaskAsItStands {
  if (current === undefined || current.status !== read.status || current.assigneeId !== read.assigneeId || current.updatedAt.getTime() !== read.updatedAt.getTime()) return false;
  const choice = choiceIn(current.model);
  return choice === null || chosen === null ? choice === chosen : sameModel(choice, chosen);
}
export type TaskAsItStands = NonNullable<Awaited<ReturnType<typeof taskAsItStands>>>;

/** What a Run for the Task depends on: whose it is, how far it is and what it is written with. Locked as `updateTask` locks it, when asked to. */
export async function taskAsItStands(executor: DbPool | DbTx, taskId: string, { lock = false } = {}) {
  const query = executor
    .select({
      id: tasks.id,
      taskNumber: tasks.taskNumber,
      status: tasks.status,
      assigneeId: tasks.assigneeId,
      updatedAt: tasks.updatedAt,
      labels: tasks.labels,
      model: taskModelColumns,
    })
    .from(tasks)
    .where(eq(tasks.id, taskId));
  const [task] = await (lock ? query.for("no key update") : query);
  return task;
}

/** The delivery as its daemon is sent it. */
export function deliveryFrame(runId: string, delivery: Delivery, { freshSession = false } = {}): RunDeliverFrame {
  return {
    type: "run:deliver",
    run_id: runId,
    mode: "inline",
    // The messages themselves: never to be dropped in favour of an earlier notice.
    urgent: true,
    text: delivery.text,
    seen: delivery.seen,
    delivery_seq: deliverySeqOf(delivery.pending),
    guide: delivery.guide,
    ...(freshSession ? { fresh_session: true as const } : {}),
  };
}
