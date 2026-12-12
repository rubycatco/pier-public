import { and, eq } from "drizzle-orm";

import { taskRef, type CreateTaskBody } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { actorsWhoSee, findConversation, findHome, homeOfRun, parseTarget } from "../conversations/access.ts";
import { follow } from "../conversations/readState.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages, tasks } from "../db/schema.ts";
import { ConversationArchivedError, ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { mentionedActorIds } from "../messages/sendMessage.ts";
import { refuseArchivedAgents } from "../actors/agentArchive.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { WAKES_ASSIGNEE } from "../runs/wake.ts";
import { addDependencies, lockDependencyGraph } from "./dependencies.ts";
import { findOrigin, postProjection } from "./projection.ts";
import { sayInWorkroom } from "./sayInWorkroom.ts";
import { actorByHandle, tasksNamed } from "./taskActors.ts";
import { getTask } from "./taskView.ts";
import type { TaskChange } from "./updateTask.ts";

/**
 * Creates a Task and its workroom.
 *
 * The Task's audience is its Home's: the conversation named by `home` (with an
 * origin message, only where that message is, or, for a message in a direct
 * conversation, a public channel or everyone), or else the one the origin message is in, or else, when a Run makes the Task, the one
 * that decides who sees the conversation the Run is in. With none of them, or
 * with `home: null`, every actor sees the Task.
 *
 * A Task made from a message says so where that message is, with its number
 * (projection.ts): whoever made it need not announce it there.
 */
export async function createTask(tx: DbTx, creator: Actor, body: CreateTaskBody): Promise<TaskChange> {
  const run = creator.run === undefined ? undefined : await holdRunLive(tx, creator.run.id);

  const origin = body.from_message === undefined ? undefined : await originOf(tx, creator.id, body.from_message);
  const named = typeof body.home === "string" ? await findHome(tx, creator.id, body.home, "Task") : undefined;
  // A Task made from a message in a direct conversation may have a Home everyone sees, a public channel or none, so that
  // it can be given to whoever is not one of the two. What it reports back there (projection.ts) is then nothing the
  // two could not read anyway; who sees only the Task is not shown the message (`messageVisibleTo` in taskView.ts).
  // Any other Home than where the message is could later show what the Task reports to whoever joins the message's
  // conversation, so is refused.
  const elsewhere = origin !== undefined && body.home !== undefined && origin.homeId !== (named?.id ?? null);
  if (elsewhere && !(origin.direct && (body.home === null || named?.kind === "channel"))) {
    throw new InvalidRequestError(
      `Message ${body.from_message?.seq} of ${body.from_message?.target} is not ${body.home === null ? "seen by everyone" : `in ${body.home}`}. Leave the Home out: a Task's Home is where it came from. Only a Task made from a direct conversation may have a public channel or everyone as its Home.`,
    );
  }
  // Where the session that makes it is, when nothing else says: its Home is then not one anybody named.
  const sessions = origin === undefined && body.home === undefined && creator.run !== undefined ? await homeOfRun(tx, creator.id, creator.run.id, "Task") : undefined;
  const homeId = origin === undefined || elsewhere ? (named?.id ?? sessions?.id ?? null) : origin.homeId;

  const assignee = body.assignee === undefined ? undefined : await actorByHandle(tx, body.assignee);
  if (assignee !== undefined && homeId !== null && !(await actorsWhoSee(tx, homeId, [assignee.id])).has(assignee.id)) {
    throw new InvalidRequestError(
      sessions?.id === homeId
        ? `@${assignee.handle} cannot see ${sessions.target}, where this session is and which a Task made in it has as its Home, so cannot be given the Task. Name a Home they see (--home <target>), or make the Task for everyone (--everyone).`
        : `@${assignee.handle} cannot see the Task's Home, so cannot be given the Task.`,
    );
  }
  // After the caller's Run, as everywhere: an archived agent is given no Task (actors/agentArchive.ts).
  await refuseArchivedAgents(tx, [assignee?.id], () => "nobody can give it a Task");
  const dependsOn = await tasksNamed(tx, creator.id, body.depends_on ?? []);

  const [workroom] = await tx
    .insert(conversations)
    .values({ kind: "task", parentConversationId: homeId })
    .returning({ id: conversations.id });
  if (workroom === undefined) throw new Error("INSERT ... RETURNING produced no row");
  // Where the message the Task comes from is: its number is reported there. Locks come in the order updateTask.ts
  // takes them: Runs' rows, the dependency lock, then the origin's thread (made here if it has none, which holds
  // whoever makes it too until commit), then conversations, all of them in one call.
  if (dependsOn.length > 0) await lockDependencyGraph(tx);
  const reportTo = origin === undefined ? undefined : await findOrigin(tx, origin.messageId);
  await lockConversationsInOrder(tx, [workroom.id, ...(reportTo?.lockIds ?? [])]);
  if (homeId !== null) {
    // Share-lock the Home row so archiving it concurrently serializes with creating a Task there: archiving that
    // came first is seen here and undoes the whole creation.
    const [homeRow] = await tx
      .select({ archivedAt: conversations.archivedAt })
      .from(conversations)
      .where(eq(conversations.id, homeId))
      .for("share");
    if (homeRow === undefined || homeRow.archivedAt !== null) {
      throw new ConversationArchivedError(
        typeof body.home === "string" ? body.home : (body.from_message?.target ?? sessions?.target ?? homeId),
      );
    }
  }
  const [task] = await tx
    .insert(tasks)
    .values({
      workroomConversationId: workroom.id,
      originMessageId: origin?.messageId ?? null,
      title: body.title,
      status: body.backlog === true ? "backlog" : "todo",
      assigneeId: assignee?.id ?? null,
      labels: { ...body.labels },
      createdBy: creator.id,
    })
    .returning({ id: tasks.id, number: tasks.taskNumber });
  if (task === undefined) throw new Error("INSERT ... RETURNING produced no row");

  await addDependencies(tx, task, dependsOn);
  const wakeDepth = wakeDepthOf(creator, run);
  const mentioned = body.brief === undefined ? [] : await mentionedActorIds(tx, homeId ?? workroom.id, body.brief);
  // News from the workroom reaches whoever made the Task, whoever has it, whoever asked for it, and whom its brief names.
  const interested = [creator.id, ...(assignee === undefined ? [] : [assignee.id]), ...(origin === undefined ? [] : [origin.senderId]), ...mentioned];
  await follow(tx, [...new Set(interested)], workroom.id);
  const created = await appendMessage(tx, {
    conversationId: workroom.id,
    senderId: creator.id,
    kind: "event",
    content: `Created this Task${assignee === undefined ? "" : ` for @${assignee.handle}`}: ${body.title}`,
    // Being given a Task is what its assignee has to hear of first.
    metadata: WAKES_ASSIGNEE,
    wakeDepth,
    // The workroom's record of what happened to the Task. Nobody has to have read it.
    countsUnread: false,
    breaksFreshness: false,
  });
  // The brief is in the workroom from the moment the Task is: no session of whoever has it starts without it.
  const brief =
    body.brief === undefined ? undefined : await sayInWorkroom(tx, creator, workroom.id, body.brief, { mentions: mentioned, wakesAssignee: true, wakeDepth });
  const projection =
    reportTo === undefined
      ? undefined
      : await postProjection(tx, reportTo, creator, wakeDepth, {
          ref: taskRef(task.number),
          title: body.title,
          status: body.backlog === true ? "backlog" : "todo",
          waitingOn: null,
          waitingNote: null,
          result: null,
          created: { assignee: assignee?.handle },
        });

  return {
    task: await getTask(tx, creator.id, task.id),
    projection,
    said: brief,
    unblockedWorkroomIds: [],
    wakingEventIds: [created.id, ...(brief === undefined ? [] : [brief.id])],
  };
}

/** The message a Task comes from, and the conversation that becomes the Task's Home with it. */
async function originOf(
  tx: DbTx,
  actorId: string,
  from: { readonly target: string; readonly seq: number },
): Promise<{ readonly messageId: string; readonly senderId: string; readonly homeId: string | null; readonly direct: boolean }> {
  const conversation = await findConversation(tx, actorId, parseTarget(from.target));
  if (conversation === undefined) throw new ConversationNotFoundError(from.target);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(from.target);
  const [origin] = await tx
    .select({ id: messages.id, senderId: messages.senderId })
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), eq(messages.convSeq, from.seq)));
  if (origin === undefined) throw new InvalidRequestError(`${from.target} has no message ${from.seq}.`);
  // A message in the workroom of a Task, or the conversation of a Doc, without a Home: the new Task has none either.
  const homeless = (conversation.kind === "task" || conversation.kind === "doc") && conversation.rootId === conversation.id;
  const [rootRow] = await tx.select({ kind: conversations.kind }).from(conversations).where(eq(conversations.id, conversation.rootId));
  return { messageId: origin.id, senderId: origin.senderId, homeId: homeless ? null : conversation.rootId, direct: rootRow?.kind === "dm" };
}
