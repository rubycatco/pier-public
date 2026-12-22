/**
 * The writes that move a Run through its life, and what each one means for the
 * agent's wake state: what counts as given to it, and when it may be woken again.
 *
 * Every function takes a transaction. Deciding when to call them is
 * `orchestrator.ts`'s job.
 */

import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql, type AnyColumn } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  type ChannelGuideSnapshot,
  type DeliveredMessages,
  type ModelUsageDto,
  type RunStatus,
  type TokenUsage,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { heldConversations } from "../conversations/readState.ts";
import { readStates, runs, runTurnUsage, type NamedListing, type PendingDelivery, type SessionStart } from "../db/schema.ts";
import { markVersionsShown } from "../docs/versionsShown.ts";
import { markReadThrough, type ReceiptChanges } from "../messages/receipts.ts";
import { settleGiven } from "../obligations/settle.ts";
import { countsOfReport, modelTokensOfReport } from "../usage/wire.ts";
import { withActiveTarget } from "./activeTarget.ts";

export type PendingDeliveries = Readonly<Record<string, PendingDelivery>>;

/** What one more delivery adds to what the turn in flight was already given of the conversation. */
export function addPending(earlier: PendingDelivery | undefined, next: PendingDelivery): PendingDelivery {
  if (earlier === undefined) return next;
  // Two stretches read in full join into one only when the second starts where the first ended.
  const read =
    earlier.read !== undefined && next.read !== undefined && next.read.from <= earlier.read.to
      ? { from: earlier.read.from, to: Math.max(earlier.read.to, next.read.to) }
      : (earlier.read ?? next.read);
  const shown = [...(earlier.shown ?? []), ...(next.shown ?? [])];
  const announced = [...(earlier.announced ?? []), ...(next.announced ?? [])];
  const guides = [...(earlier.guides ?? []), ...(next.guides ?? [])];
  const named = [...(earlier.named ?? []), ...(next.named ?? [])];
  return {
    delivered: Math.max(earlier.delivered, next.delivered),
    ...(read === undefined ? {} : { read }),
    ...(shown.length === 0 ? {} : { shown }),
    ...(announced.length === 0 ? {} : { announced }),
    ...(guides.length === 0 ? {} : { guides }),
    ...(named.length === 0 ? {} : { named }),
  };
}

/**
 * What a delivery gives a turn, with the messages it shows in full under its `delivery_seq`. A message left out
 * for its length, or only counted, is not among them: whoever it was meant for has not got it. With the guide it
 * came with, up to its version's event (`guideThrough`), or none (null), which the daemon shows a turn too.
 */
export function pendingOf(delivery: {
  readonly pending: PendingDelivery;
  readonly seen: readonly DeliveredMessages[];
  readonly guide?: ChannelGuideSnapshot | null;
  readonly guideThrough?: number | null;
}): PendingDelivery {
  const at = deliverySeqOf(delivery.pending);
  const shown = delivery.seen.flatMap((place) => place.messages.map((message) => ({ id: message.id, delivery: at })));
  const { guide, guideThrough } = delivery;
  const doc = guide === undefined || guide === null || guideThrough === undefined || guideThrough === null ? null : { id: guide.doc_id, through: guideThrough };
  return {
    ...delivery.pending,
    ...(shown.length === 0 ? {} : { shown }),
    ...(guide === undefined ? {} : { guides: [{ delivery: at, doc }] }),
  };
}

/** The ids of the messages the deliveries showed in full. */
export const shownIn = (pending: PendingDeliveries): string[] => [
  ...new Set(Object.values(pending).flatMap((delivery) => (delivery.shown ?? []).map((message) => message.id))),
];

/**
 * A delivery's number among its Run's (`delivery_seq`): how far into the Run's conversation it reaches.
 * A Run is given one conversation and each delivery starts where the one before ended, so later ones reach further.
 */
export const deliverySeqOf = (delivery: PendingDelivery): number => delivery.delivered;

/** The number of the last delivery recorded as given to the Run's turn in flight; 0 when there is none. */
export const lastDeliverySeq = (pending: PendingDeliveries): number =>
  Math.max(0, ...Object.values(pending).map(deliverySeqOf));

/** What a turn's end says of the steers (T-1462): settled, left for a turn begun after it, and whether it is a report repeated. */
export interface SteersEnded {
  readonly steered?: readonly string[] | undefined;
  readonly steering?: readonly string[] | undefined;
  readonly repeated?: boolean;
}

const steerOf = (listing: NamedListing): string | undefined => ("steer" in listing ? listing.steer : undefined);
const withNamed = (named: readonly NamedListing[]) => (named.length === 0 ? {} : { named });

/**
 * Divides what was recorded as given to a turn at the delivery numbered `through`: `given` is what the
 * deliveries up to that one handed over, and `toCome` is the record as it stands when a later one is in it.
 * `toCome` still covers what `given` does. That is harmless: acknowledging the same messages twice changes nothing.
 * What a steer listed is given only once its end names it settled, and comes on while a later turn is to run it; a
 * steer the end does not name reached no turn that ended well, and is let go to be listed again, unless the report is repeated.
 * `later` is the part of `toCome` that a later delivery began a turn for, without what only steers left.
 */
export function splitPending(
  pending: PendingDeliveries,
  through: number,
  { steered = [], steering = [], repeated = false }: SteersEnded = {},
): { readonly given: PendingDeliveries; readonly toCome: PendingDeliveries; readonly later: PendingDeliveries } {
  const given: Record<string, PendingDelivery> = {};
  const toCome: Record<string, PendingDelivery> = {};
  const later: Record<string, PendingDelivery> = {};
  for (const [conversationId, delivery] of Object.entries(pending)) {
    const listed = delivery.named ?? [];
    const steerLeft = (steer: string): boolean => steering.includes(steer) || (repeated && !steered.includes(steer));
    const goesOn = listed.filter((listing) => {
      const steer = steerOf(listing);
      return steer === undefined || steerLeft(steer);
    });
    const { named: _named, ...rest } = delivery;
    if (deliverySeqOf(delivery) > through) toCome[conversationId] = later[conversationId] = { ...rest, ...withNamed(goesOn) };
    else if (goesOn.some((listing) => steerOf(listing) !== undefined)) toCome[conversationId] = { delivered: delivery.delivered, named: goesOn.filter((listing) => steerOf(listing) !== undefined) };
    const steeredHere = listed.filter((listing) => steered.includes(steerOf(listing) ?? ""));
    const delivered = Math.min(delivery.delivered, through);
    if (delivered <= 0 && steeredHere.length === 0) continue;
    // A stretch read in full ends where its delivery did, so cutting it at a delivery's number cuts between deliveries.
    const { read } = delivery;
    const shown = (delivery.shown ?? []).filter((message) => message.delivery <= through);
    const announced = (delivery.announced ?? []).filter((message) => message.delivery <= through);
    const guides = (delivery.guides ?? []).filter((guide) => guide.delivery <= through);
    const named = [...listed.filter((listing) => "delivery" in listing && listing.delivery <= through), ...steeredHere];
    given[conversationId] = {
      delivered: Math.max(delivered, 0),
      ...(read === undefined || read.from >= through ? {} : { read: { from: read.from, to: Math.min(read.to, through) } }),
      ...(shown.length === 0 ? {} : { shown }),
      ...(announced.length === 0 ? {} : { announced }),
      ...(guides.length === 0 ? {} : { guides }),
      ...(named.length === 0 ? {} : { named }),
    };
  }
  return { given, toCome, later };
}

/**
 * What the Run read counts for the turn that ended well (settle.ts `settleGiven`): only when no later delivery is
 * `toCome`, which began another turn, as when the report of an earlier turn's end is repeated (T-1136:55); and only
 * up to when the turn ended, by the daemon's word. What a later turn read, that turn settles.
 */
function readInTurn(ending: TurnEnding | undefined): { readonly before: Date | undefined } | undefined {
  if (ending === undefined) return { before: undefined };
  if (Object.keys(ending.toCome).length > 0) return undefined;
  const at = ending.endedAt === undefined ? undefined : new Date(ending.endedAt);
  return { before: at === undefined || Number.isNaN(at.getTime()) ? undefined : at };
}

/** How the daemon reported the end of the turn acknowledged: what was sent after what it was given, and when it ended. */
interface TurnEnding {
  readonly toCome: PendingDeliveries;
  readonly endedAt: string | undefined;
}

/**
 * The guide a turn was shown with what it was given: the daemon puts the last delivery's above the input, its
 * unbinding (null) too (guide/sessionGuides.ts), and the session has seen it once the turn has it. Undefined for none.
 */
export function guideShown(given: PendingDelivery): { readonly id: string; readonly through: number } | undefined {
  const last = (given.guides ?? []).reduce<NonNullable<PendingDelivery["guides"]>[number] | undefined>(
    (latest, guide) => (latest === undefined || guide.delivery >= latest.delivery ? guide : latest),
    undefined,
  );
  return last?.doc ?? undefined;
}

/**
 * Moves the agent's position in each conversation over what a turn was given.
 * With `markRead`, for a turn that ended well, messages the turn was shown in full also count as read, as
 * long as they continue from the agent's read cursor, and the guide it was shown counts as seen up to its version.
 */
export async function acknowledgeDeliveries(
  tx: DbTx,
  agentId: string,
  pending: PendingDeliveries,
  options: {
    readonly markRead: boolean;
    readonly receipts?: ReceiptChanges;
    readonly runId?: string;
    /** As the daemon reported the turn's end; left out, what the Run read all counts for the turn. */
    readonly ending?: TurnEnding;
  },
): Promise<void> {
  // What the turn was given it is done with, as the record of who owes a response says too (obligations/settle.ts):
  // ended well, what it was shown and what its Run read in it; stopped or given up on, all it was handed.
  await settleGiven(tx, agentId, pending, options.runId, options.markRead, readInTurn(options.ending));
  // A thread the owner deleted since it was given keeps no read state (conversations/readState.ts, `heldConversations`).
  const there = await heldConversations(tx, Object.keys(pending));
  for (const [conversationId, given] of Object.entries(pending)) {
    if (!there.has(conversationId)) continue;
    const { delivered, read } = given;
    const readStretch = options.markRead ? read : undefined;
    const guide = options.markRead ? guideShown(given) : undefined;
    if (guide !== undefined) await markVersionsShown(tx, agentId, guide.id, guide.through);
    // The messages elsewhere naming the Task count as given only to a turn that ended well; else they are listed again.
    const named = options.markRead ? [...new Set((given.named ?? []).map((message) => message.id))] : [];
    const [state] = await tx
      .insert(readStates)
      .values({
        actorId: agentId,
        targetKind: "conv",
        targetId: conversationId,
        lastDeliveredSeq: delivered,
        lastReadSeq: readStretch !== undefined && readStretch.from === 0 ? readStretch.to : 0,
        namedGiven: named,
      })
      .onConflictDoUpdate({
        target: [readStates.actorId, readStates.targetKind, readStates.targetId],
        set: {
          lastDeliveredSeq: sql`GREATEST(${readStates.lastDeliveredSeq}, excluded.last_delivered_seq)`,
          ...(named.length === 0
            ? {}
            : { namedGiven: sql`ARRAY(SELECT DISTINCT unnest(${readStates.namedGiven} || excluded.named_given))` }),
          ...(readStretch === undefined
            ? {}
            : {
                lastReadSeq: sql`CASE WHEN ${readStates.lastReadSeq} >= ${readStretch.from}
                  THEN GREATEST(${readStates.lastReadSeq}, ${readStretch.to}) ELSE ${readStates.lastReadSeq} END`,
              }),
        },
      })
      .returning({ lastReadSeq: readStates.lastReadSeq });
    if (readStretch !== undefined && options.receipts !== undefined && state !== undefined) {
      await markReadThrough(tx, agentId, conversationId, state.lastReadSeq, options.receipts);
    }
  }
}

/**
 * Whether counting `pending` as given to the agent moves its position in some conversation: false when all of it
 * counts as given already, as when a daemon repeats its report of a turn's end. Ask before acknowledging it.
 */
export async function advancesDeliveries(tx: DbTx, agentId: string, pending: PendingDeliveries): Promise<boolean> {
  const conversationIds = Object.keys(pending);
  if (conversationIds.length === 0) return false;
  const positions = await tx
    .select({ conversationId: readStates.targetId, delivered: readStates.lastDeliveredSeq })
    .from(readStates)
    .where(
      and(eq(readStates.actorId, agentId), eq(readStates.targetKind, "conv"), inArray(readStates.targetId, conversationIds)),
    );
  const at = new Map(positions.map((row) => [row.conversationId, row.delivered]));
  return Object.entries(pending).some(([conversationId, { delivered }]) => delivered > (at.get(conversationId) ?? 0));
}

export interface EndedRun {
  readonly id: string;
  readonly agentId: string;
  readonly runnerId: string;
  readonly targetConversationId: string;
  /** What its turn in flight had been given, and now has not. */
  readonly pending: PendingDeliveries;
}

/**
 * Ends a live Run. Returns undefined when the Run was not live, so whatever
 * follows from its end happens once. Waits for writes the Run has in flight
 * (`holdRunLive`); afterwards none is accepted.
 */
export async function endRun(
  tx: DbTx,
  runId: string,
  status: Exclude<RunStatus, (typeof ACTIVE_RUN_STATUSES)[number]>,
  now: Date,
): Promise<EndedRun | undefined> {
  const [row] = await tx
    .select({
      id: runs.id,
      agentId: runs.agentId,
      runnerId: runs.runnerId,
      targetConversationId: runs.targetConversationId,
      pending: runs.pendingDeliveries,
      status: runs.status,
    })
    .from(runs)
    .where(and(eq(runs.id, runId), inArray(runs.status, ACTIVE_RUN_STATUSES)))
    .for("update");
  if (row === undefined) return undefined;
  const { status: was, ...selected } = row;
  const run = withActiveTarget(selected);

  await tx
    .update(runs)
    .set({
      status,
      endedAt: now,
      pendingDeliveries: {},
      // Ended in the middle of a turn: its session was in use until now, whatever the last turn's end says. Its
      // size is unknown, so it is resumed (`resumeDecision`); dated now, a report of an earlier turn's end that the
      // daemon repeats on reconnecting is older and changes nothing, while that turn's own end still records it.
      ...(was === "idle" ? {} : { lastContextTokens: null, lastTurnEndedAt: now }),
    })
    .where(eq(runs.id, runId));
  return run;
}

/**
 * How large the context of the Run's session was when a root turn ended, and when that was by the daemon's clock.
 * Recorded with the session the same report names, and only by a report that dates itself: one the daemon repeats
 * after a reconnection keeps its turn's real end, and an older one never replaces a newer.
 */
export async function recordContext(
  tx: DbTx,
  runId: string,
  report: { readonly runtimeSessionId?: string | undefined; readonly contextTokens?: number | null | undefined; readonly endedAt?: string | undefined },
): Promise<void> {
  if (report.runtimeSessionId === undefined || report.endedAt === undefined) return;
  const endedAt = new Date(report.endedAt);
  await tx
    .update(runs)
    .set({ lastContextTokens: report.contextTokens ?? null, lastTurnEndedAt: endedAt })
    .where(and(eq(runs.id, runId), or(isNull(runs.lastTurnEndedAt), lte(runs.lastTurnEndedAt, endedAt))));
}

/** What a daemon reports of a Run's usage with the end of a turn, or of the Run. */
export interface UsageReport {
  /** The Run's running total. */
  readonly usage?: TokenUsage | undefined;
  readonly byModel?: readonly ModelUsageDto[] | undefined;
  /** The model the runtime last named. */
  readonly model?: string | undefined;
  /** The number of the turn that ended; its running total is then kept as the turn's (`run_turn_usage`). */
  readonly turnSeq?: number | undefined;
  /** By the daemon's clock, as an ISO instant; unread when it cannot be parsed. */
  readonly endedAt?: string | undefined;
}

/**
 * The most turns of a Run kept one by one: those numbered within this many of its highest. Each turn kept holds at most
 * `MODEL_USAGE_LIMIT` model names, so this bounds what a runner can make the server keep for a Run however it
 * numbers its turns (about 4 MB at most). The usage of turns no longer kept still counts in the Run's total, and
 * shows as a gap before the earliest turn kept.
 */
export const RUN_TURNS_KEPT = 1_000;

const greater = (column: AnyColumn, value: number) => sql`GREATEST(coalesce(${column}, 0), ${value})`;

/**
 * The Run's usage so far and the runtime session it has open. Totals only grow. A cache count a newer daemon says
 * was not reported is kept unknown (null); an older daemon's are kept as it sent them. A turn's running total is kept
 * once, however often its report is repeated.
 */
export async function recordUsage(tx: DbTx, runId: string, report: UsageReport, runtimeSessionId?: string, now = new Date()): Promise<{ readonly repeated: boolean }> {
  const { usage, byModel, model, turnSeq } = report;
  if (usage === undefined && runtimeSessionId === undefined && model === undefined) return { repeated: false };
  const counts = usage === undefined ? undefined : countsOfReport(usage);
  const parts = byModel === undefined ? undefined : modelTokensOfReport(byModel);
  await tx
    .update(runs)
    .set({
      ...(usage === undefined || counts === undefined
        ? {}
        : {
            inputNewTokens: greater(runs.inputNewTokens, usage.input_new),
            outputTokens: greater(runs.outputTokens, usage.output),
            ...(usage.input === undefined
              ? { cacheReadTokens: greater(runs.cacheReadTokens, usage.cache_read), cacheWriteTokens: greater(runs.cacheWriteTokens, usage.cache_write) }
              : {
                  inputTokens: greater(runs.inputTokens, usage.input),
                  cacheReadTokens: counts.cacheRead === null ? null : greater(runs.cacheReadTokens, counts.cacheRead),
                  cacheWriteTokens: counts.cacheWrite === null ? null : greater(runs.cacheWriteTokens, counts.cacheWrite),
                  // A report older than what is kept leaves the parts as they are.
                  ...(parts === undefined
                    ? {}
                    : {
                        usageByModel: sql`CASE WHEN coalesce(${runs.inputTokens}, 0) <= ${usage.input} THEN ${JSON.stringify(parts)}::jsonb ELSE ${runs.usageByModel} END`,
                      }),
                }),
          }),
      ...(model === undefined ? {} : { model }),
      ...(runtimeSessionId === undefined ? {} : { runtimeSessionId }),
    })
    .where(eq(runs.id, runId));
  if (counts !== undefined && turnSeq !== undefined) {
    const endedAt = report.endedAt === undefined ? now : new Date(report.endedAt);
    const kept = await tx
      .insert(runTurnUsage)
      .values({
        runId,
        turnSeq,
        endedAt: Number.isNaN(endedAt.getTime()) ? now : endedAt,
        inputTokens: counts.input,
        cacheReadTokens: counts.cacheRead,
        cacheWriteTokens: counts.cacheWrite,
        outputTokens: counts.output,
        usageByModel: parts ?? [],
      })
      .onConflictDoNothing()
      .returning({ turnSeq: runTurnUsage.turnSeq });
    if (kept.length > 0) {
      // Only the last RUN_TURNS_KEPT numbers up to the highest stay, this turn too when it is older.
      const latest = tx
        .select({ turnSeq: sql`max(${runTurnUsage.turnSeq})` })
        .from(runTurnUsage)
        .where(eq(runTurnUsage.runId, runId));
      await tx
        .delete(runTurnUsage)
        .where(and(eq(runTurnUsage.runId, runId), sql`${runTurnUsage.turnSeq} <= (${latest}) - ${RUN_TURNS_KEPT}`));
    }
    // That turn's end was recorded before: this report of it is repeated, as after a reconnection.
    return { repeated: kept.length === 0 };
  }
  return { repeated: false };
}

/**
 * The context, as its last root turn left it, of a session that has gone unused this long and holds at least this
 * many tokens is not resumed: its prompt cache has expired, and the runtime would write all of it to the cache again
 * at the cache-write price. A new session starts instead (docs/DESIGN.md §4.2, item 4).
 */
export interface FreshSessionPolicy {
  readonly afterMs: number;
  readonly minContextTokens: number;
}

/** The prompt cache lives for an hour at most; 128k tokens, since the measured cost barely moves within 48k–256k. */
export const DEFAULT_FRESH_SESSION_POLICY: FreshSessionPolicy = { afterMs: 60 * 60_000, minContextTokens: 128_000 };

export interface ResumeDecision {
  /** The runtime session to continue; absent for a new one. */
  readonly resume?: string;
  readonly sessionStart: SessionStart;
  /** For `fresh_cold`: which session was not resumed and why, in a line for the log. */
  readonly why?: string;
}

/** What is known of a session when its last Run's last root turn ended. */
export interface SessionFacts {
  readonly runtimeSessionId: string;
  readonly lastContextTokens: number | null;
  readonly lastTurnEndedAt: Date | null;
}

/**
 * Whether to continue a session or start anew. Only when both facts are known, the session is past the gap and
 * holds at least the floor: a runtime that cannot say how large its context is, a daemon too old to say, or a
 * compaction that left it unknown all keep the session.
 *
 * `onlyEveryWakes`: what the session would be given is only the agent's own wakes with a rule coming back
 * (`Delivery.onlyEveryWakes`). Then the gap does not matter. Such a wake comes back every half hour or hour, often
 * enough to keep a session warm for days, and each return would read all the session has piled up since; what to do
 * is in the wake's reason and the workroom, as the cold-start contract has it (docs/DESIGN.md §4.2, item 4).
 */
export function resumeDecision(
  last: SessionFacts | undefined,
  now: Date,
  policy: FreshSessionPolicy,
  { onlyEveryWakes = false }: { readonly onlyEveryWakes?: boolean } = {},
): ResumeDecision {
  if (last === undefined) return { sessionStart: "fresh" };
  const { runtimeSessionId, lastContextTokens: tokens, lastTurnEndedAt: endedAt } = last;
  if (tokens === null || endedAt === null) return { resume: runtimeSessionId, sessionStart: "resumed" };
  const gapMs = now.getTime() - endedAt.getTime();
  if ((gapMs < policy.afterMs && !onlyEveryWakes) || tokens < policy.minContextTokens) {
    return { resume: runtimeSessionId, sessionStart: "resumed" };
  }
  return {
    sessionStart: "fresh_cold",
    why:
      `fresh session instead of resuming ${runtimeSessionId}: ${onlyEveryWakes ? "woken only by its own --every wake" : `last turn ${formatGap(gapMs)} ago`}, ` +
      `context ${tokens} tokens >= ${policy.minContextTokens}`,
  };
}

/** True when a session of this size is not to be given only the agent's own wakes with a rule (`resumeDecision`). */
export const tooLargeForEveryWakes = (contextTokens: number | null, policy: FreshSessionPolicy): boolean =>
  contextTokens !== null && contextTokens >= policy.minContextTokens;

const formatGap = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
};

/**
 * The runtime session that may be continued when the agent is woken in this conversation, as its last Run left it, for
 * `resumeDecision` to weigh: the one its last Run there had, on the same machine and runtime. Sessions are kept per
 * agent and conversation, and per Task, so what was said in one never leaks
 * into another: the session of a Task continues only for that Task, and never
 * for someone merely spoken to in its workroom. Only that one session is
 * weighed: one judged cold is not replaced by an older one. A session of another runtime, from before the agent
 * was switched, means nothing to this one; nor does one of a Run from before Runs kept their runtime. Nor is one
 * resumed that a Run of another runtime followed there, on any machine: switched away and back, the agent would miss
 * what that runtime handled, for only a new session is given the thread so far.
 */
export async function lastSessionOf(
  db: DbPool,
  agentId: string,
  where: { readonly conversationId: string; readonly taskId: string | null },
  runnerId: string,
  runtime: string,
): Promise<SessionFacts | undefined> {
  const here = and(
    eq(runs.agentId, agentId),
    eq(runs.targetConversationId, where.conversationId),
    where.taskId === null ? isNull(runs.taskId) : eq(runs.taskId, where.taskId),
  );
  const [last] = await db
    .select({
      runtimeSessionId: runs.runtimeSessionId,
      lastContextTokens: runs.lastContextTokens,
      lastTurnEndedAt: runs.lastTurnEndedAt,
      endedAt: runs.endedAt,
    })
    .from(runs)
    .where(
      and(
        here,
        eq(runs.runnerId, runnerId),
        eq(runs.runtime, runtime),
        isNotNull(runs.runtimeSessionId),
        isNotNull(runs.endedAt),
      ),
    )
    .orderBy(desc(runs.endedAt))
    .limit(1);
  if (last?.runtimeSessionId == null || last.endedAt === null) return undefined;
  const [followed] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(here, ne(runs.runtime, runtime), gt(runs.endedAt, last.endedAt)))
    .limit(1);
  if (followed !== undefined) return undefined;
  const { runtimeSessionId, lastContextTokens, lastTurnEndedAt } = last;
  return { runtimeSessionId, lastContextTokens, lastTurnEndedAt };
}

const MAX_REASON_LENGTH = 200;

/** Runtimes explain themselves at length; the conversation gets the first line. */
export const shortReason = (reason: string): string =>
  (reason.split("\n", 1)[0] ?? "").slice(0, MAX_REASON_LENGTH).trim() || "no reason given";

/**
 * A Run failed with a turn in flight: the turn is to be done again (`runs.retry_through`), even when the agent
 * read everything it was given during it. A turn that ends well there, or Pier giving up, settles it.
 */
export async function keepForRetry(tx: DbTx, run: EndedRun, reason: string): Promise<void> {
  const here = run.pending[run.targetConversationId];
  await tx
    .update(runs)
    .set({ failureReason: shortReason(reason), ...(here === undefined ? {} : { retryThrough: here.delivered }) })
    .where(eq(runs.id, run.id));
}

/**
 * The Task went to someone else, or stopped or started being worked on: closed, put away or set waiting, or back
 * from that. The turns of its Runs that failed before are not done again, nor do their failures count (failures.ts);
 * what happened meanwhile wakes its assignee anew. In the transaction that changes the Task.
 */
export async function dropRetriesOfTask(tx: DbTx, taskId: string): Promise<void> {
  await tx
    .update(runs)
    .set({ retryThrough: null })
    .where(and(eq(runs.taskId, taskId), isNotNull(runs.retryThrough)));
}
