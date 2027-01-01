/**
 * A Run that is not what its agent, or its Task, is to use now makes way for one that is: it is on another Claude account
 * (orchestrator.ts `heldByAccount`), or not on the model its Task is written with any more (T-2545, tasks/taskModel.ts). It
 * is given nothing more, not even what waits for its turn to end. Its daemon ends it once it has nothing left to do, and only
 * then the next one starts, so two never work on one Task at once. What it changed in the Task's worktree stays there.
 *
 * Into the last turn on a Task go, of what is said there meanwhile, only a person's words and what the assignee passes on from
 * another session (`isPassedOn`, wake.ts): "do not merge yet" is of no use to the next Run alone. They go as a steer, which a
 * daemon hands to the runtime only while a turn runs and which begins none; one that comes too late is dropped. Nothing is
 * done with by that, so the next Run is given the same words in full. What went in is remembered for as long as its daemon is
 * connected: after that the same words may go in once more.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { randomUUID } from "node:crypto";

import { escapePierTags, estimateTokens, formatMessage, isRunAtWork, taskRef, type ActiveRunStatus, type ClaudeAccountRef, type ServerFrame } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, messages, runs, tasks } from "../db/schema.ts";
import { choiceIn, type StartedWith } from "../tasks/taskModel.ts";
import { MAX_INLINE_DELIVERY_TOKENS } from "./composeDelivery.ts";
import type { SteeredRun } from "./namedSteer.ts";
import type { AdmittedRun, PendingDeliveries } from "./runLifecycle.ts";
import type { WaitCause } from "./waitingWakes.ts";
import type { Need } from "./wake.ts";

export interface LeavingRun extends AdmittedRun {
  readonly id: string;
  readonly taskId: string | null;
  readonly runnerId: string;
  readonly targetConversationId: string;
  readonly status: ActiveRunStatus;
  readonly pending: PendingDeliveries;
  readonly startedWith: StartedWith;
}

/** What a connected daemon was told of Runs that make way, on this connection. */
export interface LeavingRuns {
  /** Runs it was told to end once at rest. */
  readonly leaving: Set<string>;
  /** What went into the last turn of one, by Run and message: not again, whatever became of it. */
  readonly lastWords: Set<string>;
}

export interface MakeWayDeps {
  readonly db: DbPool;
  /** On the connection the daemon is ready on. */
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  /** `knowsAccounts`: it heeds `when_quiet`; an older one would stop the Run at once. */
  readonly daemon: (runnerId: string) => (LeavingRuns & { readonly knowsAccounts: boolean }) | undefined;
  readonly notTaking: (runnerId: string) => WaitCause | undefined;
  readonly steersInto: (run: SteeredRun) => Promise<boolean>;
}

export function createMakeWay({ db, send, daemon, notTaking, steersInto }: MakeWayDeps) {
  /** Has the daemon end the Run once it is at rest: said once on each connection. */
  function leave(run: Pick<LeavingRun, "id" | "runnerId">): void {
    const there = daemon(run.runnerId);
    if (there?.knowsAccounts !== true || there.leaving.has(run.id)) return;
    there.leaving.add(run.id);
    send(run.runnerId, { type: "run:stop", run_id: run.id, reason: "requested", when_quiet: true });
  }

  /**
   * What the Task's needs wait for while its Run makes way for one on the model chosen now. Undefined when nothing keeps the
   * caller from ending the Run itself: it is at rest, and its daemon is too old to be asked to.
   */
  async function makeWay(run: LeavingRun, claudeAccounts: readonly ClaudeAccountRef[] | null, wanted: readonly Need[]): Promise<WaitCause | undefined> {
    const away = notTaking(run.runnerId);
    if (away !== undefined) return away;
    const there = daemon(run.runnerId);
    const atWork = isRunAtWork(run.status);
    if (there?.knowsAccounts !== true && !atWork) return undefined;
    leave(run);
    const { runtime, model } = run.startedWith;
    if (there !== undefined && atWork && (await steersInto({ ...run, runtime, model, claudeAccounts, needs: choiceIn(run.startedWith) }))) {
      const given = run.pending[run.targetConversationId]?.delivered ?? 0;
      const said = wanted
        .filter((need) => need.conversationId === run.targetConversationId)
        .flatMap((need) => need.causes.filter((cause) => cause.said === true && cause.convSeq > given && !there.lastWords.has(`${run.id} ${cause.id}`)));
      const words = run.taskId === null || said.length === 0 ? undefined : await lastWords(db, run.taskId, said.map(({ id }) => id));
      if (words !== undefined) {
        // What it says from now on is a hop further than what it was told: two sessions of one agent could else go on at each other.
        await db.update(runs).set({ wakeDepth: sql`greatest(${runs.wakeDepth}, ${words.hop}::integer)` }).where(eq(runs.id, run.id));
        for (const { id } of said) there.lastWords.add(`${run.id} ${id}`);
        send(run.runnerId, { type: "run:deliver", run_id: run.id, mode: "steer", steer_id: randomUUID(), urgent: true, text: words.text, seen: [] });
      }
    }
    return { reason: "busy", runId: run.id };
  }

  return { leave, makeWay };
}

/** These messages of the Task's workroom, as its Run is told them in the last turn it has, and the lowest hop among them. */
async function lastWords(db: DbPool, taskId: string, ids: readonly string[]): Promise<{ readonly text: string; readonly hop: number } | undefined> {
  const rows = await db
    .select({ number: tasks.taskNumber, convSeq: messages.convSeq, handle: actors.handle, kind: messages.kind, content: messages.content, createdAt: messages.createdAt, hop: messages.wakeDepth })
    .from(messages)
    .innerJoin(tasks, and(eq(tasks.workroomConversationId, messages.conversationId), eq(tasks.id, taskId)))
    .innerJoin(actors, eq(actors.id, messages.senderId))
    .where(inArray(messages.id, [...ids]))
    .orderBy(asc(messages.convSeq));
  const [first] = rows;
  if (first === undefined) return undefined;
  const ref = taskRef(first.number);
  let left = MAX_INLINE_DELIVERY_TOKENS;
  const shown = rows.map(({ convSeq, handle, kind, content, createdAt }) => {
    left -= estimateTokens(content);
    return left < 0
      ? `[${convSeq}] by @${handle} is too long to show here: pier read '${ref}' --after ${convSeq - 1} --limit 1`
      : escapePierTags(formatMessage({ conv_seq: convSeq, sender_handle: handle, kind, content, created_at: createdAt.toISOString() }, undefined));
  });
  const text = `Said in ${ref} while you finish this turn, the last of this session there: after it ${ref} goes on with another model, which is given this too.\n\n<pier-messages conversation="${ref}">\n${shown.join("\n\n")}\n</pier-messages>`;
  return { text, hop: Math.min(...rows.map((row) => row.hop)) };
}
