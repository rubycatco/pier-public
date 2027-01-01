/**
 * What settles a row of who owes whom a response (T-1136). Each is called in the transaction of what settles it, and
 * fails with it: a message, an answer or a change to a Task is never stored without what it settles, nor the reverse.
 *
 * - A turn given the message ends well (`settleGiven`): a `turn` row is settled when the turn was shown its message,
 *   in full or as one too long to show that it was told to read (`PendingDelivery.announced`), or read it where its
 *   Run serves the conversation (`markRead`). A question is only marked given, since only an answer settles it. A Run
 *   given up on counts as given all it was handed, and one stopped what its runtime had taken of that (T-1799).
 * - The agent answers there, having seen it (`settleByReply`), by a message or by comments on the Doc whose conversation it
 *   is; a reply in a thread answers the message it hangs from.
 * - A question is answered, decided, asked anew or withdrawn, or its Task is closed (`settleQuestion`).
 * - A Task changes hands (`handOn`) or is closed (`closeTask`).
 * - A person's reply is passed to the Task reporting in its thread (`settlePassed`).
 *
 * A Task's Run that is not on the model chosen for the Task any more settles nothing in its workroom by any of these
 * (tasks/taskModel.ts `workroomLeftBy`): what it was given, read or answered there is for the Run that goes on.
 *
 * Reading settles nothing by itself, wherever the agent reads: a turn that reads what woke it and then fails has it
 * to do again (T-1136:38).
 *
 * A turn's end and a read by its Run hold no conversation lock, so what takes both an agent's read state in a
 * conversation and its rows there takes the read state first; the other way round, two of them wait for each other
 * (T-1792).
 */

import { and, eq, gt, gte, inArray, isNotNull, isNull, lte, lt, ne, or, sql, type SQL } from "drizzle-orm";

import { AT_WORK_RUN_STATUSES, type ObligationSettlement } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { actors, conversations, messages, obligations, runs, type PendingDelivery } from "../db/schema.ts";
import { workroomLeftBy } from "../tasks/taskModel.ts";
import { REMINDS_KEY, UNANSWERED_KEY } from "./owedBy.ts";

const open = isNull(obligations.settledAt);

const settled = (how: ObligationSettlement, runId: string | null | undefined) => ({
  settledAt: sql`now()`,
  settledHow: how,
  settledRunId: runId ?? null,
});

/** What a Run of the agent's read in the turn that ended: up to when it ended, where that is known. */
const readByTurn = (agentId: string, runId: string, read: { readonly before: Date | undefined }): SQL | undefined =>
  and(
    eq(obligations.debtorId, agentId),
    eq(obligations.givenRunId, runId),
    eq(obligations.kind, "turn"),
    read.before === undefined ? undefined : lte(obligations.givenAt, read.before),
  );

/** What the Run read where it serves the conversation (`markRead`), which says when; not what `handOn` holds for it. */
const readByRun = (runId: string | undefined): SQL | undefined =>
  runId === undefined ? undefined : and(eq(obligations.givenRunId, runId), eq(obligations.kind, "turn"), isNotNull(obligations.givenAt));

/**
 * A turn of the agent's, or the Run it was in, is done with what it was handed in each conversation. `ended`: the turn
 * ended well, and is done with the messages it was shown (`shown`, `announced`). Otherwise the Run was stopped or
 * given up on, and counts as given everything up to `delivered`, so that one message that always fails cannot wake
 * the agent forever; but not the deliveries it leaves `untaken`, other than what its Run read there itself. `read`, for
 * a turn that ended well: it is done with what its Run read (`markRead`), up to when it ended where that is known, by
 * the daemon's clock (a read the daemon dated is compared by that clock too). Left out when the turn that ended may not
 * be the one that read it (T-1136:55). `makesWayIn`: the workroom of the Task the Run makes way in, where it is done with nothing.
 */
export async function settleGiven(
  tx: DbTx,
  agentId: string,
  pending: Readonly<Record<string, PendingDelivery>>,
  runId: string | undefined,
  ended: boolean,
  read?: { readonly before: Date | undefined },
  makesWayIn?: string,
): Promise<void> {
  if (ended && runId !== undefined && read !== undefined) {
    const elsewhere = makesWayIn === undefined ? undefined : ne(obligations.conversationId, makesWayIn);
    await tx.update(obligations).set(settled("read", runId)).where(and(readByTurn(agentId, runId, read), elsewhere, open));
  }
  for (const [conversationId, delivery] of Object.entries(pending)) {
    if (delivery.delivered <= 0 || conversationId === makesWayIn) continue;
    const left = ended ? [] : (delivery.untaken ?? []);
    const handed = ended ? [...(delivery.shown ?? []), ...(delivery.announced ?? [])].map(({ id }) => id) : undefined;
    if (handed?.length === 0) continue;
    const here = and(
      eq(obligations.debtorId, agentId),
      eq(obligations.conversationId, conversationId),
      handed === undefined ? lte(obligations.causeSeq, delivery.delivered) : inArray(obligations.causeId, handed),
      ...left.map((each) => or(lte(obligations.causeSeq, each.after), gt(obligations.causeSeq, each.delivery), readByRun(runId))),
      open,
    );
    await tx.update(obligations).set(settled("given", runId)).where(and(here, eq(obligations.kind, "turn")));
    // A question is given once; with the Run only by a turn that ended well, which alone may call it again (recall.ts).
    await tx
      .update(obligations)
      .set({ givenAt: sql`now()`, givenRunId: ended ? (runId ?? null) : null })
      .where(and(here, eq(obligations.kind, "answer"), isNull(obligations.givenAt)));
  }
}

/**
 * What was said while a Task asked the agent, and was settled with the question while a turn had it (`settleQuestion`):
 * once that turn is done with it, the row stays settled as it is and names the Run, by the messages the turn was shown
 * or read. By that `handOn` tells it from what no turn of the agent's was done with; how far the agent was given the
 * conversation does not, as what was withdrawn before a turn began is passed over there. Apart from `settleGiven`, since
 * whoever gives the agent the Task takes its `read_states` row before these rows.
 */
export async function markDoneWith(
  tx: DbTx,
  agentId: string,
  pending: Readonly<Record<string, PendingDelivery>>,
  runId: string,
  read?: { readonly before: Date | undefined },
): Promise<void> {
  const had = Object.values(pending).flatMap(({ shown, announced }) => [...(shown ?? []), ...(announced ?? [])].map(({ id }) => id));
  const hadIt = or(
    had.length === 0 ? undefined : inArray(obligations.causeId, had),
    read === undefined ? undefined : readByTurn(agentId, runId, read),
  );
  if (hadIt === undefined) return;
  await tx
    .update(obligations)
    .set({ settledRunId: runId })
    .where(and(eq(obligations.debtorId, agentId), eq(obligations.reason, "asked_chat"), isNotNull(obligations.settledAt), isNull(obligations.settledRunId), hadIt));
}

/**
 * The Run serving the conversation read a page of it there, from `from` up to `through`: its turn is done with what
 * the page called on it for once it ends well (`settleGiven`). Until then the row stays open, marked with the Run and
 * when it read it: by the daemon's clock where the daemon dated the read (`readAt`), the clock it dates the turn's end
 * by, so the two are never compared across machines; else by the database's (T-1136, Codex on PR #600).
 */
export async function markRead(
  tx: DbTx,
  agentId: string,
  runId: string,
  conversationId: string,
  { from, through }: { readonly from: number; readonly through: number },
  readAt?: Date,
): Promise<void> {
  if (through < from) return;
  await tx
    .update(obligations)
    .set({ givenRunId: runId, givenAt: readAt ?? sql`now()` })
    .where(
      and(
        eq(obligations.debtorId, agentId),
        eq(obligations.conversationId, conversationId),
        eq(obligations.kind, "turn"),
        gte(obligations.causeSeq, from),
        lte(obligations.causeSeq, through),
        open,
      ),
    );
}

/**
 * The agent said something in the conversation, as `sentSeq`, having seen it up to `seen` (the Freshness Gate's
 * cursor): what it saw there is answered, though not a `pier wake` of its own. In a thread, so is the message the
 * thread hangs from when the Run is shown to have seen it (`sawTopic`), and nothing else of the channel. A new topic
 * in a channel answers nothing it saw there (T-1136:39): a mention is answered in its thread.
 */
export async function settleByReply(
  tx: DbTx,
  agentId: string,
  runId: string | undefined,
  conversation: { readonly id: string; readonly kind: string },
  sentSeq: number,
  seen: { readonly upToSeq: number; readonly messageIds: readonly string[] },
  sawTopic: boolean,
): Promise<void> {
  if (conversation.kind === "channel" || conversation.kind === "private") return;
  if (conversation.kind === "task" && runId !== undefined && (await workroomLeftBy(tx, runId)) === conversation.id) return;
  const sawIt: SQL | undefined =
    seen.messageIds.length === 0
      ? lte(obligations.causeSeq, seen.upToSeq)
      : or(lte(obligations.causeSeq, seen.upToSeq), inArray(obligations.causeId, [...seen.messageIds]));
  await tx
    .update(obligations)
    .set(settled("answered", runId))
    .where(
      and(
        eq(obligations.debtorId, agentId),
        eq(obligations.conversationId, conversation.id),
        eq(obligations.kind, "turn"),
        ne(obligations.reason, "own_wake"),
        lt(obligations.causeSeq, sentSeq),
        sawIt,
        open,
      ),
    );
  if (conversation.kind !== "thread" || !sawTopic) return;
  await tx
    .update(obligations)
    .set(settled("answered", runId))
    .where(
      and(
        eq(obligations.debtorId, agentId),
        eq(obligations.kind, "turn"),
        sql`${obligations.causeId} = (SELECT ${conversations.parentMessageId} FROM ${conversations} WHERE ${conversations.id} = ${conversation.id})`,
        open,
      ),
    );
}

/**
 * The question asked with `eventId` is answered, asked anew, no longer waited for, or ends with its Task. When the
 * Task no longer asks `askedId` anything, what was said in its workroom is no longer theirs to hear either, but for what
 * names them (`mention`, owedBy.ts `PRECEDENCE`).
 */
export async function settleQuestion(
  tx: DbTx,
  eventId: string,
  how: ObligationSettlement,
  stillAsks: { readonly askedId: string | null; readonly workroomId: string; readonly stillAsked: boolean },
): Promise<void> {
  // And what asked it again, or told whoever has the Task it went unanswered (recall.ts): done with as it is.
  const calledAgain = sql`${obligations.causeId} IN (SELECT ${messages.id} FROM ${messages} WHERE ${messages.conversationId} = ${stillAsks.workroomId}
    AND (${messages.metadata} ->> ${REMINDS_KEY} = ${eventId} OR ${messages.metadata} ->> ${UNANSWERED_KEY} = ${eventId}))`;
  const asked = and(eq(obligations.causeId, eventId), eq(obligations.kind, "answer"));
  await tx.update(obligations).set(settled(how, null)).where(and(or(asked, calledAgain), open));
  if (stillAsks.askedId === null || stillAsks.stillAsked) return;
  await tx
    .update(obligations)
    .set(settled(how, null))
    .where(
      and(
        eq(obligations.debtorId, stillAsks.askedId),
        eq(obligations.conversationId, stillAsks.workroomId),
        eq(obligations.reason, "asked_chat"),
        open,
      ),
    );
}

/** The reasons owed by whoever has a Task, which go with it when it changes hands. */
const OWED_AS_ASSIGNEE = ["task_change", "report_reply", "workroom"] as const;

/**
 * The Task changed hands: what its former assignee owed as such, its new one owes now, if an agent. Back with one that
 * had it before, what that one passed on is owed again; what it settled otherwise stays settled.
 *
 * What a turn of the former assignee's was given (`through`: up to there, `givenOnTask` in runs/runLifecycle.ts) comes
 * to the new one by the handover, and lies at least as many hops from a person's message as that does (`depth`). At the
 * hop it came at, two agents could give each other a Task forever (T-1779). What no turn was given keeps its own: a
 * person's word starts the count over, whoever has the Task by the time it is heard.
 *
 * One that the Task asked was called on by what was said there as well (`asked_chat`), and that ends with the question. What
 * no turn of its own was done with by then it owes as whoever has the Task (T-1786); what a turn of its own in flight
 * was given waits for that turn to end (`readInFlight`, owed.ts), and is owed only if it fails. Its own words are not for
 * it to hear, now or once it hands the Task on; what it did to the Task is (owedBy.ts `reasonsFor`).
 */
export async function handOn(
  tx: DbTx,
  task: { readonly id: string; readonly workroomId: string },
  fromId: string | null,
  toId: string | null,
  handover: { readonly through: number; readonly depth: number },
): Promise<void> {
  if (fromId === null || fromId === toId) return;
  const moved = await tx
    .update(obligations)
    .set(settled("handed_on", null))
    .where(
      and(
        eq(obligations.debtorId, fromId),
        eq(obligations.conversationId, task.workroomId),
        inArray(obligations.reason, [...OWED_AS_ASSIGNEE]),
        open,
      ),
    )
    .returning();
  if (toId === null || moved.length === 0) return;
  const [to] = await tx.select({ kind: actors.kind }).from(actors).where(eq(actors.id, toId));
  if (to?.kind !== "agent") return;
  const itsOwn = and(inArray(messages.id, moved.map((row) => row.causeId)), eq(messages.senderId, toId));
  const written = new Set((await tx.select({ id: messages.id }).from(messages).where(itsOwn)).map(({ id }) => id));
  const passedOn = moved.filter((row) => row.reason === "task_change" || !written.has(row.causeId));
  if (passedOn.length === 0) return;
  await tx
    .insert(obligations)
    .values(
      passedOn.map((row) => ({
        debtorId: toId,
        conversationId: row.conversationId,
        taskId: task.id,
        causeId: row.causeId,
        causeSeq: row.causeSeq,
        kind: row.kind,
        reason: row.reason,
        depth: row.causeSeq <= handover.through ? Math.max(row.depth, handover.depth) : row.depth,
      })),
    )
    .onConflictDoUpdate({
      target: [obligations.debtorId, obligations.causeId],
      set: {
        taskId: task.id,
        reason: sql`excluded.reason`,
        depth: sql`excluded.depth`,
        givenRunId: sql`coalesce(${turnThatHasIt}, ${obligations.givenRunId})`,
        settledAt: null,
        settledHow: null,
        settledRunId: null,
      },
      setWhere: sql`(${obligations.settledHow} = 'handed_on' OR ${askedAndNotDoneWith})`,
    });
}

/**
 * Of a row `handOn` finds there: owed for what was said while a Task asked its debtor, open or settled with the question,
 * and no turn or answer of the debtor's was done with it (`markDoneWith`).
 */
const askedAndNotDoneWith = sql`(${obligations.reason} = 'asked_chat' AND ${obligations.settledRunId} IS NULL)`;

const theMessage = sql`jsonb_build_array(jsonb_build_object('id', ${obligations.causeId}::text))`;
const shownThere = sql`${runs.pendingDeliveries} -> ${obligations.conversationId}::text`;
/** For such a row: the debtor's Run whose turn in flight was given the message, if one was. Held for that turn (`readInFlight`, owed.ts). */
const turnThatHasIt = sql`(SELECT ${runs.id} FROM ${runs} WHERE ${obligations.reason} = 'asked_chat'
  AND ${runs.agentId} = ${obligations.debtorId} AND ${inArray(runs.status, [...AT_WORK_RUN_STATUSES])}
  AND (${shownThere} -> 'shown' @> ${theMessage} OR ${shownThere} -> 'announced' @> ${theMessage}) LIMIT 1)`;

/** The Task was done or canceled: what happened to it is no longer for its assignee to hear of. */
export async function closeTask(tx: DbTx, taskId: string): Promise<void> {
  await tx
    .update(obligations)
    .set(settled("closed", null))
    .where(and(eq(obligations.taskId, taskId), eq(obligations.reason, "task_change"), open));
}

/** A person's reply was passed to the Task reporting in its thread: its followers owe it nothing. */
export async function settlePassed(tx: DbTx, replyId: string): Promise<void> {
  await tx.update(obligations).set(settled("passed", null)).where(and(eq(obligations.causeId, replyId), eq(obligations.kind, "turn"), open));
}

/**
 * The actor stopped watching the channel, or following the thread (conversations/attention.ts), or was taken out of
 * the channel (admin.ts `removeFromChannel`): what it owed there for that alone is withdrawn, still waiting or not
 * (T-1136:44). What names it, or asks it, stays. Watching or following again brings what is said from then on, not this.
 */
export async function withdrawAttention(tx: DbTx, actorId: string, conversationId: string, reason: "watched" | "follower"): Promise<void> {
  await tx
    .update(obligations)
    .set(settled("withdrawn", null))
    .where(and(eq(obligations.debtorId, actorId), eq(obligations.conversationId, conversationId), eq(obligations.reason, reason), open));
}
