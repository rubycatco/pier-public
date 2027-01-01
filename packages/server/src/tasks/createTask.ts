/**
 * Making a Task, often from a message (`--from-msg`, which sets `origin_message_id`; docs/DESIGN.md §4.2 item 1), or
 * from a Doc (`--from-doc`, fromDoc.ts), which may get its number appended to the line it came from.
 *
 * A Task made from a message has that message's conversation as its Home, with one exception: a message in a
 * direct conversation may give its Task a Home everyone sees (a public channel, or none), so that someone who is not
 * one of the two can take it. What the Task projects back there (projection.ts) is then nothing the two could not
 * read, and to whoever cannot see the message the Task's `origin_message_id` is null (taskView.ts),
 * `?origin_message_id=` finds nothing (listTasks.ts), and its session's `<pier-task>` block leaves the message out.
 * Any other Home is refused, since what the Task projects into a private conversation would reach whoever joins it.
 */
import { and, eq, sql } from "drizzle-orm";

import { OUTCOME_LABEL, TASK_REVIEW_LABEL, taskRef, type CreateTaskBody } from "@pier/shared/protocol";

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
import { checkReviewLabelPermission } from "../panels/panelView.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { WAKES_ASSIGNEE } from "../runs/wake.ts";
import { addDependencies, lockDependencyGraph } from "./dependencies.ts";
import { findOrigin, postProjection } from "./projection.ts";
import { sayInWorkroom } from "./sayInWorkroom.ts";
import { actorByHandle, tasksNamed } from "./taskActors.ts";
import { appendTaskLink, docLinkFor, docSourceOf, homeFromDoc, labelsFromDoc } from "./fromDoc.ts";
import { outcomeToInherit } from "./inheritOutcome.ts";
import { ASSIGNEES_MODEL, chooseModel } from "./chooseModel.ts";
import { fullNamesOf } from "./taskModel.ts";
import { getTask } from "./taskView.ts";
import type { TaskChange } from "./updateTask.ts";
import { isThreadDeletedMark } from "../conversations/threadDeletedMark.ts";

/**
 * Creates a Task and its workroom.
 *
 * The Task's audience is its Home's: the conversation named by `home` (with an
 * origin message, only where that message is, or, for a message in a direct
 * conversation, a public channel or everyone), or else the one the origin message is in, or else, when a Run makes the Task, the one
 * that decides who sees the conversation the Run is in. With none of them, or
 * with `home: null`, every actor sees the Task.
 *
 * Lock order: the caller's Run, then the creation key (if given), before any Doc, dependency or conversation
 * locks. The message key index is unique only within a conversation. Two creates would make separate workrooms,
 * so they must agree on the first event for this creator and key before either starts making a workroom.
 *
 * A Task made from a message says so where that message is, with its number
 * (projection.ts): whoever made it need not announce it there.
 */
export async function createTask(tx: DbTx, creator: Actor, body: CreateTaskBody): Promise<TaskChange & { readonly replayed?: true }> {
  const run = creator.run === undefined ? undefined : await holdRunLive(tx, creator.run.id);

  const key = body.idempotency_key;
  if (key !== undefined) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`task-key:${creator.id}:${key}`}, 0))`);
    const [earlier] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(messages, and(eq(messages.conversationId, tasks.workroomConversationId), eq(messages.convSeq, 1)))
      .where(and(
        eq(tasks.createdBy, creator.id),
        eq(messages.senderId, creator.id),
        eq(messages.kind, "event"),
        sql`${messages.metadata} ->> 'task_creation_key' = ${key}`,
      ));
    if (earlier !== undefined) {
      return { task: await getTask(tx, creator.id, earlier.id), replayed: true, unblockedWorkroomIds: [] };
    }
  }

  const origin = body.from_message === undefined ? undefined : await originOf(tx, creator.id, body.from_message);
  const source = body.from_doc === undefined ? undefined : await docSourceOf(tx, creator.id, body.from_doc.doc);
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
  const sessions =
    origin === undefined && source === undefined && body.home === undefined && creator.run !== undefined
      ? await homeOfRun(tx, creator.id, creator.run.id, "Task")
      : undefined;
  const homeId =
    source !== undefined ? homeFromDoc(source, body.home, named?.id) : origin === undefined || elsewhere ? (named?.id ?? sessions?.id ?? null) : origin.homeId;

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
  // From a Doc: under its work. Else, made in a Task's session: under the same work, as far as that tells nobody what
  // they could not see (inheritOutcome.ts).
  const asked = source === undefined ? body.labels : labelsFromDoc(source, body.labels);
  const inherited = await outcomeToInherit(tx, creator.id, run?.taskId, homeId, asked);
  const labels = Object.fromEntries(Object.entries(asked ?? {}).filter((entry): entry is [string, string] => entry[1] !== null));
  checkReviewLabelPermission({
    actor: creator,
    nextReviewLabel: labels[TASK_REVIEW_LABEL],
    previousReviewLabel: undefined,
    allowedForAgent: false,
    taskDisplay: "a new Task",
  });
  const allLabels = inherited === undefined ? labels : { ...labels, [OUTCOME_LABEL]: inherited.value };
  const model =
    body.model === undefined || body.model.trim().toLowerCase() === ASSIGNEES_MODEL
      ? null
      : await chooseModel(tx, "The Task", body.model, { id: undefined, labels: allLabels }, assignee?.id ?? null);
  // The Doc's row after the Run's, as any change to a Doc takes it, and before anything else this locks.
  const link = source === undefined || body.from_doc?.quote === undefined ? undefined : await docLinkFor(tx, creator, source, body.from_doc.quote);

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
  await lockConversationsInOrder(tx, [
    workroom.id,
    ...(origin?.lockIds ?? []),
    ...(reportTo?.lockIds ?? []),
    ...(link === undefined ? [] : [link.doc.conversationId]),
  ]);
  if (origin !== undefined && body.from_message !== undefined) await refuseDeletedOrigin(tx, origin.messageId, body.from_message);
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
      ...model,
      labels: allLabels,
      createdBy: creator.id,
    })
    .returning({ id: tasks.id, number: tasks.taskNumber });
  if (task === undefined) throw new Error("INSERT ... RETURNING produced no row");

  await addDependencies(tx, task, dependsOn);
  const appended = link === undefined ? undefined : await appendTaskLink(tx, creator, link, taskRef(task.number));
  const wakeDepth = wakeDepthOf(creator, run);
  const mentioned = body.brief === undefined ? [] : await mentionedActorIds(tx, homeId ?? workroom.id, body.brief);
  // News from the workroom reaches whoever made the Task, whoever has it, whoever asked for it, and whom its brief names.
  const interested = [creator.id, ...(assignee === undefined ? [] : [assignee.id]), ...(origin === undefined ? [] : [origin.senderId]), ...mentioned];
  await follow(tx, [...new Set(interested)], workroom.id);
  const created = await appendMessage(tx, {
    conversationId: workroom.id,
    senderId: creator.id,
    kind: "event",
    content: `Created this Task${assignee === undefined ? "" : ` for @${assignee.handle}`}: ${body.title}${
      model === null ? "" : `\nIt is written by ${(await fullNamesOf(tx, [model])).shown(model)?.name ?? model.model}.`
    }${
      inherited === undefined ? "" : `\n${OUTCOME_LABEL}=${inherited.value} comes from ${inherited.from}, the Task of the session that made it.`
    }${source === undefined ? "" : `\n${fromDocLine(source.ref, labels[OUTCOME_LABEL] === source.ref, appended?.doc.version)}`}`,
    // Being given a Task is what its assignee has to hear of first.
    // Keep create keys out of the workroom's send keys. A later chat message may use the same key there.
    metadata: key === undefined ? WAKES_ASSIGNEE : { ...WAKES_ASSIGNEE, task_creation_key: key },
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
    ...(appended === undefined ? {} : { docChange: appended }),
  };
}

/** What the creation event says of the Doc a Task comes from. */
const fromDocLine = (ref: string, labelled: boolean, version: number | undefined): string =>
  `Made from ${ref}${labelled ? `, so ${OUTCOME_LABEL}=${ref}` : ""}${version === undefined ? "" : `; its number was appended to the quoted line in version ${version}`}.`;

/** The message a Task comes from, and the conversation that becomes the Task's Home with it. */
async function originOf(
  tx: DbTx,
  actorId: string,
  from: { readonly target: string; readonly seq: number },
): Promise<{
  readonly messageId: string;
  readonly senderId: string;
  readonly homeId: string | null;
  readonly direct: boolean;
  /** The message's conversation, and the one it is under when it is a thread: locked before the Task is made. */
  readonly lockIds: readonly string[];
}> {
  const conversation = await findConversation(tx, actorId, parseTarget(from.target));
  if (conversation === undefined) throw new ConversationNotFoundError(from.target);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(from.target);
  const [origin] = await tx
    .select({ id: messages.id, senderId: messages.senderId, metadata: messages.metadata })
    .from(messages)
    .where(and(eq(messages.conversationId, conversation.id), eq(messages.convSeq, from.seq)));
  if (origin === undefined) throw new InvalidRequestError(`${from.target} has no message ${from.seq}.`);
  if (isThreadDeletedMark(origin.metadata)) throw new ConversationNotFoundError(`${from.target}:${from.seq}`, originDeletedText(from));
  // A message in the workroom of a Task, or the conversation of a Doc, without a Home: the new Task has none either.
  const homeless = (conversation.kind === "task" || conversation.kind === "doc") && conversation.rootId === conversation.id;
  const [rootRow] = await tx.select({ kind: conversations.kind }).from(conversations).where(eq(conversations.id, conversation.rootId));
  return {
    messageId: origin.id,
    senderId: origin.senderId,
    homeId: homeless ? null : conversation.rootId,
    direct: rootRow?.kind === "dm",
    lockIds: [conversation.id, conversation.rootId],
  };
}

const originDeletedText = (from: { readonly target: string; readonly seq: number }): string =>
  `Message ${from.seq} of ${from.target} was deleted with its thread, so no Task can come from it. Make the Task without --from-msg, or from another message.`;

/**
 * Refuses to make a Task from a message the owner deleted, with its thread, after it was read (conversations/
 * threadDelete.ts): read again under the lock of its conversation, which the deletion holds until it commits. Without
 * this, a message gone meanwhile would fail the Task's foreign key, and the mark left in its place would be missed.
 */
async function refuseDeletedOrigin(tx: DbTx, messageId: string, from: { readonly target: string; readonly seq: number }): Promise<void> {
  const [still] = await tx.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, messageId));
  if (still === undefined || isThreadDeletedMark(still.metadata)) throw new ConversationNotFoundError(`${from.target}:${from.seq}`, originDeletedText(from));
}
