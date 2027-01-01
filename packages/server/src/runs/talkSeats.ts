/**
 * Which Run serves what an agent is needed for outside its Tasks (T-2661, docs/DESIGN.md §4.2).
 *
 * Every conversation has a session of its own there, and `talksPerAgent` of them may be at work side by side. What needs
 * the agent in a conversation goes to the Run that is there. A Run at rest somewhere else makes way before one more is
 * started, so only what is at work adds to what an agent keeps alive. `uq_active_conversation_run` holds a conversation to
 * one Run; the number is held here, by the one pass that starts Runs.
 *
 * The sessions do not hear each other, and two must not answer one thing. So what is said in a thread belongs to the Run
 * whose turn in flight was handed the message the thread hangs from, or is to be; and that message, when its turn failed and
 * the thread got one meanwhile, waits for the end of that. And where several may be at work, an agent
 * is not asked to answer in passing what waits elsewhere: the session that is to be given it may start at any moment.
 */

import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";

import { AT_WORK_RUN_STATUSES, isRunAtWork, type RunStatus } from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { conversations, obligations, runs } from "../db/schema.ts";
import type { PendingDeliveries } from "./runLifecycle.ts";
import type { Need } from "./wake.ts";

/** How many conversations outside its Tasks an agent may be at work in at once. */
export const DEFAULT_TALKS_PER_AGENT = 1;

interface Talk {
  readonly id: string;
  readonly agentId: string;
  readonly targetConversationId: string;
  readonly pending: PendingDeliveries;
  readonly startedAt: Date;
}
interface LiveTalk extends Talk {
  readonly taskId: string | null;
  readonly status: RunStatus;
}

/** What one Run is to serve in this pass: the live one, if there is one, or a new one for the first of `wanted`. */
export interface Seat<R> {
  /** What waits for this Run, longest first: for its conversation, or for its turn to end. */
  readonly wanted: Need[];
  /** At rest in a conversation none of `wanted` is in, it makes way for the first of them. */
  readonly run: R | undefined;
  /** Where else outside its Tasks the agent is at work, or about to be, by conversation; undefined where one Run serves them all. */
  readonly beside: readonly string[] | undefined;
}

/** By thread, the message it hangs from. */
export type RootOfThread = ReadonlyMap<string, string>;

const wasHanded = (run: Pick<Talk, "pending">, messageId: string | undefined): boolean =>
  messageId !== undefined &&
  Object.values(run.pending).some(({ shown = [], announced = [] }) => [...shown, ...announced].some(({ id }) => id === messageId));

/** Reads what hangs a thread from its channel, for these conversations; nothing for one that is no thread. */
export async function rootsOfThreads(db: DbPool | DbTx, conversationIds: readonly string[]): Promise<RootOfThread> {
  if (conversationIds.length === 0) return new Map();
  const rows = await db
    .select({ id: conversations.id, rootId: conversations.parentMessageId })
    .from(conversations)
    .where(and(inArray(conversations.id, [...conversationIds]), isNotNull(conversations.parentMessageId)));
  return new Map(rows.flatMap(({ id, rootId }) => (rootId === null ? [] : [[id, rootId] as const])));
}

/** The conversations, waiting or at work, that may be threads of one another: none while an agent has one Run for all of them. */
export const threadsToPlace = (needs: readonly Need[], live: readonly Pick<LiveTalk, "taskId" | "targetConversationId">[], talksPerAgent: number): string[] => {
  if (talksPerAgent === 1) return [];
  const waiting = needs.flatMap((need) => (need.taskId === null ? [need.conversationId] : []));
  return waiting.length === 0 ? [] : [...waiting, ...live.flatMap((run) => (run.taskId === null ? [run.targetConversationId] : []))];
};

/** A person said some of it: before what agents said, it gets the next place that comes free (WAKING 7). */
const fromPerson = (need: Need): boolean => need.causes.some((cause) => cause.said === true);

/**
 * The Runs that serve `needs`, which come longest waiting first. The seats come in that order too: a full machine serves the
 * longest wait first, whoever's it is. Which of an agent's own is served at its turn is for `talksOf` to say.
 */
export function seatsOf<R extends LiveTalk>(needs: readonly Need[], live: readonly R[], talksPerAgent: number, rootOf: RootOfThread): Seat<R>[] {
  const place = new Map(needs.map((need, index) => [need, index]));
  const seats: { readonly seat: Seat<R>; readonly turn: number }[] = [];
  for (const [, wanted] of Map.groupBy(needs, (need) => need.taskId ?? need.agentId)) {
    const [{ agentId, taskId }] = wanted as [Need];
    const theirs = live.filter((run) => run.agentId === agentId && run.taskId === taskId);
    const own: Seat<R>[] = taskId !== null || talksPerAgent === 1 ? [{ wanted, run: theirs[0], beside: undefined }] : talksOf(wanted, theirs, talksPerAgent, rootOf);
    own.forEach((seat, index) => seats.push({ seat, turn: place.get(wanted[index] as Need) ?? 0 }));
  }
  return seats.toSorted((a, b) => a.turn - b.turn).map(({ seat }) => seat);
}

/** One agent's seats outside its Tasks: no more than it has needs, in the order they are to be served. */
function talksOf<R extends LiveTalk>(needs: readonly Need[], live: readonly R[], talksPerAgent: number, rootOf: RootOfThread): Seat<R>[] {
  const wanted = [...needs.filter(fromPerson), ...needs.filter((need) => !fromPerson(need))];
  const longestFirst = live.toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  const atWork = longestFirst.filter((run) => isRunAtWork(run.status));
  const atRest = longestFirst.filter((run) => !isRunAtWork(run.status));

  // The message a thread hangs from waits too: the thread goes where that goes, once that has its place.
  const above = (need: Need): Need | undefined => {
    const rootId = rootOf.get(need.conversationId);
    return rootId === undefined ? undefined : wanted.find((other) => other !== need && other.causes.some((cause) => cause.id === rootId));
  };
  /** The Run whose this is: at work there, on the message its thread hangs from, or in the thread under what waits. */
  const whose = (need: Need): R | undefined =>
    atWork.find((run) => run.targetConversationId === need.conversationId) ??
    atWork.find((run) => wasHanded(run, rootOf.get(need.conversationId))) ??
    atWork.find((run) => need.causes.some((cause) => cause.id === rootOf.get(run.targetConversationId)));
  const withRun = new Map<R, Need[]>();
  const begun: Need[] = [];
  const following: Need[] = [];
  const left: Need[] = [];
  for (const need of wanted) {
    const theirs = whose(need);
    if (theirs !== undefined) withRun.set(theirs, [...(withRun.get(theirs) ?? []), need]);
    else if (above(need) !== undefined) following.push(need);
    else if (atWork.length + begun.length < talksPerAgent) begun.push(need);
    else left.push(need);
  }

  // A turn begins in the Run at rest in that conversation, or in a new one, for which one at rest that begins none makes way.
  const inPlace = (need: Need): R | undefined => atRest.find((run) => run.targetConversationId === need.conversationId);
  const spare = atRest.filter((run) => !begun.some((need) => need.conversationId === run.targetConversationId));
  const seats: { readonly wanted: Need[]; readonly run: R | undefined; readonly at: string }[] = [
    ...begun.map((need) => ({ wanted: [need], run: inPlace(need) ?? spare.shift(), at: need.conversationId })),
    ...[...withRun].map(([run, waiting]) => ({ wanted: waiting, run, at: run.targetConversationId })),
  ];
  // As many as may be are at work, or will be after this pass: the rest wait for one of them. Not for the Run at rest in their
  // own conversation that makes way: it would be given them after all.
  const waitFor = (need: Need): void => {
    const [busy] = atWork;
    let seat = busy === undefined ? seats.find((one) => one.run?.targetConversationId !== need.conversationId) : seats.find((one) => one.run === busy);
    if (seat === undefined && busy !== undefined) seats.push((seat = { wanted: [], run: busy, at: busy.targetConversationId }));
    seat?.wanted.push(need);
  };
  left.forEach(waitFor);
  for (const need of following) {
    const seat = seats.find((one) => one.wanted.includes(above(need) as Need));
    if (seat === undefined || seat.run?.targetConversationId === need.conversationId) waitFor(need);
    else seat.wanted.push(need);
  }
  const places = [...atWork.map((run) => run.targetConversationId), ...begun.map((need) => need.conversationId)];
  return seats.map(({ wanted: waiting, run, at }) => ({ wanted: waiting, run, beside: places.filter((place) => place !== at) }));
}

/**
 * Of an agent's Runs at work outside its Tasks, the one that is told in passing of something new in a conversation: the
 * one at work there, or on what its thread hangs from. Of anything else one of them is told, unless it `wakes` the agent:
 * then a session of its own is to answer it.
 */
export async function toldInPassing<R extends Talk>(
  db: DbPool,
  atWork: readonly R[],
  conversationId: string,
  talksPerAgent: number,
  wakes: (agentId: string) => boolean,
): Promise<R[]> {
  if (talksPerAgent === 1) return [...atWork];
  const rootId = (await rootsOfThreads(db, [conversationId])).get(conversationId);
  const told: R[] = [];
  for (const [agentId, theirs] of Map.groupBy(atWork, (run) => run.agentId)) {
    const [longest] = theirs.toSorted((a, b) => a.startedAt.getTime() - b.startedAt.getTime()) as [R];
    const there = theirs.find((run) => run.targetConversationId === conversationId) ?? theirs.find((run) => wasHanded(run, rootId));
    if (there !== undefined || !wakes(agentId)) told.push(there ?? longest);
  }
  return told;
}

/**
 * Whether another Run of the agent's outside its Tasks is at work in the conversation, or on what its thread hangs from, or is
 * to be given that once its turn ends: what is said there is that one's to read and answer.
 */
export async function isAnothersTalk(tx: DbTx, agentId: string, conversationId: string, ownTarget: string): Promise<boolean> {
  if (conversationId === ownTarget) return false;
  const others = await tx
    .select({ targetConversationId: runs.targetConversationId, pending: runs.pendingDeliveries })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), isNull(runs.taskId), ne(runs.targetConversationId, ownTarget), inArray(runs.status, AT_WORK_RUN_STATUSES)));
  if (others.length === 0) return false;
  if (others.some((run) => run.targetConversationId === conversationId)) return true;
  const rootId = (await rootsOfThreads(tx, [conversationId])).get(conversationId);
  if (rootId === undefined) return false;
  if (others.some((run) => wasHanded(run, rootId))) return true;
  const waits = and(eq(obligations.debtorId, agentId), eq(obligations.causeId, rootId), eq(obligations.kind, "turn"), isNull(obligations.settledAt));
  const [root] = await tx.select({ at: obligations.conversationId }).from(obligations).where(waits).limit(1);
  return root !== undefined && others.some((run) => run.targetConversationId === root.at);
}

/** The agent's other Runs at rest outside its Tasks, once the turn of `runId` has ended: one is kept at rest, the last. */
export async function othersAtRest(db: DbPool, runId: string, agentId: string): Promise<string[]> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.agentId, agentId), isNull(runs.taskId), eq(runs.status, "idle"), ne(runs.id, runId)));
  return rows.map((run) => run.id);
}
