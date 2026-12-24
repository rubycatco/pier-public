/**
 * Turns that fail, counted where they happen (docs/DESIGN.md §4.5, T-1076).
 *
 * An agent has many Runs at once, so a count for the agent says little: one accident that ends ten of them looks like
 * ten failures in a row, and a turn that ends well elsewhere hides one that always fails. The place is the agent and
 * the conversation. There a turn that failed is done again (`runs.retry_through`) after a wait that doubles with
 * each failure in a row, and after `giveUpAfterFailures` of them Pier stops and tells the owner.
 *
 * No count is stored. A failure that counts leaves on its Run when the turn may be done again (`runs.retry_at`), and
 * the failures in a row are the Runs there with one that nothing has settled: what the turn was given reaches past
 * what the agent counts as given (`read_states.last_delivered_seq`), and the turn began no earlier than that. A turn
 * that ends well moves that position, as does giving up; a Task that changes hands, or that starts or stops being
 * worked on, clears `retry_through` (`dropRetriesOfTask`), as does a question settled that alone the turn was asked
 * again (`dropSpentRetries`). Each of them starts the count over.
 *
 * Only a failure of the turn's own counts. A limit of the account's, a Run its daemon lost and one stopped for an
 * upgrade leave `retry_at` empty: they are done again as soon as a Run may start, and never given up on.
 */

import { and, count, eq, gt, isNotNull, max, ne, sql } from "drizzle-orm";

import { isFollowedByChoice, follow } from "../conversations/readState.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, readStates, runs } from "../db/schema.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { enqueueMessagePush } from "../push/queue.ts";
import { handleOf, ownerWhoSees } from "../tasks/taskActors.ts";
import { acknowledgeDeliveries, shortReason, type EndedRun } from "./runLifecycle.ts";
import { onlyRecallsSettled } from "./wake.ts";

export interface FailurePolicy {
  /** Wait after the first failure; doubled for each one after it. */
  readonly backoffBaseMs: number;
  readonly backoffMaxMs: number;
  /** After this many failures in a row in one conversation, what keeps failing there is given up on. */
  readonly giveUpAfterFailures: number;
  /** How many hops from a person's message still call on an agent (owedBy.ts `withinHops`). */
  readonly wakeDepthLimit: number;
}

const given = sql`coalesce(${readStates.lastDeliveredSeq}, 0)`;
/** The agent's `read_states` row of the conversation the Run in scope as `runs` was for. */
const readStateOfRun = and(
  eq(readStates.actorId, runs.agentId),
  eq(readStates.targetKind, "conv"),
  eq(readStates.targetId, runs.targetConversationId),
);
/** True for a Run whose turn failed, counts, and is not settled. With `readStateOfRun` left-joined. */
const isUnsettledFailure = and(isNotNull(runs.retryAt), gt(runs.retryThrough, given), sql`coalesce(${runs.turnFrom}, 0) >= ${given}`);

const placeOf = (agentId: string, conversationId: string): string => `${agentId} ${conversationId}`;

/**
 * The failed turns there (`place`), or anywhere, that would be done again only for what asked again a question since
 * settled, or told of it (wake.ts `onlyRecallsSettled`): from now on neither done again nor counted, also once the rows
 * that tell so are forgotten (T-1136:71). Returns the Runs.
 */
export async function dropSpentRetries(
  executor: DbPool | DbTx,
  wakeDepthLimit: number,
  place?: { readonly agentId: string; readonly conversationId: string },
): Promise<string[]> {
  const dropped = await executor
    .update(runs)
    .set({ retryThrough: null })
    .where(
      and(
        isNotNull(runs.retryThrough),
        place === undefined ? undefined : and(eq(runs.agentId, place.agentId), eq(runs.targetConversationId, place.conversationId)),
        sql`${runs.retryThrough} > coalesce((SELECT ${readStates.lastDeliveredSeq} FROM ${readStates} WHERE ${readStateOfRun}), 0)`,
        onlyRecallsSettled(wakeDepthLimit),
      ),
    )
    .returning({ id: runs.id });
  return dropped.map(({ id }) => id);
}

/**
 * Where an agent waits after a failure, and until when: the latest wait of those there, since the last failure's is the
 * longest. Not for one that is only still to be dropped (`dropSpentRetries`): it is done with, and new messages do not wait.
 */
export async function waitsAfterFailures(
  db: DbPool,
  now: Date,
  wakeDepthLimit: number,
): Promise<(place: { readonly agentId: string; readonly conversationId: string }) => Date | undefined> {
  const until = max(runs.retryAt);
  const rows = await db
    .select({ agentId: runs.agentId, conversationId: runs.targetConversationId, until })
    .from(runs)
    .leftJoin(readStates, readStateOfRun)
    .where(and(isUnsettledFailure, sql`NOT ${onlyRecallsSettled(wakeDepthLimit)}`))
    .groupBy(runs.agentId, runs.targetConversationId)
    .having(gt(until, now));
  // A Run of a deleted thread has no place (T-1493); deleting it dropped its retries.
  const waits = new Map(rows.flatMap((row) => (row.conversationId === null ? [] : [[placeOf(row.agentId, row.conversationId), row.until] as const])));
  return ({ agentId, conversationId }) => waits.get(placeOf(agentId, conversationId)) ?? undefined;
}

/**
 * A Run failed with a turn in flight, kept to be done again (`keepForRetry`), and it counts. Says when that may be,
 * or at the limit gives up: what the turn was given counts as given, so one message that always fails cannot wake the
 * agent forever. The conversation is told at the first failure in a row and when Pier gives up, which also tells the
 * owner who sees it, by a mention. Resolves to whether the conversation was told this time.
 */
export async function recordFailure(tx: DbTx, run: EndedRun, reason: string, policy: FailurePolicy, now: Date): Promise<boolean> {
  const here = run.pending[run.targetConversationId];
  if (here === undefined) return false;
  // Asked again, by this turn or one before it, only what is settled since, it is done with: also when settled first.
  const spent = await dropSpentRetries(tx, policy.wakeDepthLimit, { agentId: run.agentId, conversationId: run.targetConversationId });
  if (spent.includes(run.id)) return false;
  const [earlier] = await tx
    .select({ failures: count() })
    .from(runs)
    .leftJoin(readStates, readStateOfRun)
    .where(
      and(eq(runs.agentId, run.agentId), eq(runs.targetConversationId, run.targetConversationId), ne(runs.id, run.id), isUnsettledFailure),
    );
  const failures = (earlier?.failures ?? 0) + 1;
  const why = shortReason(reason);
  if (failures >= policy.giveUpAfterFailures) {
    await giveUp(tx, run, { failures, why, through: here.delivered });
    return true;
  }

  const waitMs = Math.min(policy.backoffBaseMs * 2 ** Math.min(failures - 1, 30), policy.backoffMaxMs);
  await tx.update(runs).set({ retryAt: new Date(now.getTime() + waitMs) }).where(eq(runs.id, run.id));
  if (failures > 1) return false;
  await appendMessage(tx, {
    conversationId: run.targetConversationId,
    senderId: run.agentId,
    kind: "event",
    content: `Run failed (${why}). Pier will try again in ${Math.ceil(waitMs / 1_000)} s.`,
    // The owner should see it; it is not something another agent must have read before posting.
    countsUnread: true,
    breaksFreshness: false,
  });
  return true;
}

/**
 * Stops retrying in the conversation and says so. What to do about it comes first: a push and the inbox show only how
 * the notice begins. Like the notice that ends Pier's
 * check-ins (tasks/checkIn.ts), it mentions the owner who sees the conversation, so it needs them in their inbox;
 * with none, it is only there.
 */
async function giveUp(
  tx: DbTx,
  run: EndedRun,
  { failures, why, through }: { readonly failures: number; readonly why: string; readonly through: number },
): Promise<void> {
  const conversationId = run.targetConversationId;
  // Before any `read_states` row, as whoever posts there takes them.
  await lockConversationsInOrder(tx, [conversationId]);
  await acknowledgeDeliveries(tx, run.agentId, run.pending, { markRead: false, runId: run.id });

  const [conversation] = await tx.select({ kind: conversations.kind }).from(conversations).where(eq(conversations.id, conversationId));
  const owner = await ownerWhoSees(tx, { createdBy: run.agentId, workroomConversationId: conversationId });
  const ownerHandle = owner === undefined ? undefined : await handleOf(tx, owner);
  const agentHandle = (await handleOf(tx, run.agentId)) ?? "the agent";
  if (owner !== undefined && conversation !== undefined && isFollowedByChoice(conversation.kind)) await follow(tx, [owner], conversationId);
  const told = ownerHandle === undefined ? "Fix" : `@${ownerHandle}: fix`;
  const stored = await appendMessage(tx, {
    conversationId,
    senderId: run.agentId,
    kind: "event",
    content: `Run failed ${failures} times in a row, so Pier stopped. Mention @${agentHandle} here to try again. ${told} the cause first, if it still stands (${why}). The messages up to [${through}] here are not retried.`,
    mentions: owner === undefined ? [] : [owner],
    countsUnread: true,
    breaksFreshness: false,
  });
  if (owner !== undefined) await enqueueMessagePush(tx, stored);
}
