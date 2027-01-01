/**
 * A Task named elsewhere, given at once to the turn its assignee is running on it (T-1462). What `namedElsewhere` lists
 * for the next delivery into the workroom (T-1456) goes, when a person names the Task while that turn runs, straight
 * into it as a steer: only to a daemon that says `steer`, which hands it to the runtime only while a turn runs and never
 * begins one. Nothing else is woken or begun.
 *
 * What a steer lists is recorded with the turn in flight (`PendingDelivery.named`, by its `steer_id`), so that no other
 * delivery of that turn lists it again. It counts as given only once the end of a turn that ended well names the steer
 * as settled (`splitPending`); refused, it is let go at once, and the next delivery lists it.
 */

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";

import { AT_WORK_RUN_STATUSES, OPEN_TASK_STATUSES, parseRef, type MessageDto, type RunDeliverFrame, type ServerFrame } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, messages, runs, tasks, type PendingDelivery } from "../db/schema.ts";
import { markdownRefs } from "../refs/markdownRefs.ts";
import type { ChoosingAgent } from "./accountChoice.ts";
import { namedElsewhere } from "./namedElsewhere.ts";
import type { AdmittedRun } from "./runLifecycle.ts";
import { modelOfRun } from "./liveRun.ts";
import { choiceIn, startedWithColumns } from "../tasks/taskModel.ts";
import { stillPicks, stillWrites } from "./stillStands.ts";

/** What tells whether a Run may be told more. */
export interface SteeredRun extends AdmittedRun, ChoosingAgent {
  readonly runnerId: string;
}

export interface SteerDeps {
  readonly db: DbPool;
  /**
   * Whether the runner takes work, its daemon says `steer` (`STEER_FEATURE`), the Run's runtime is not turned off there
   * (T-1455), and the Run is on the account its agent is to use now (claudeAccounts.ts).
   */
  readonly steers: (run: SteeredRun) => Promise<boolean>;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
}

const atWork = (status: string): boolean => (AT_WORK_RUN_STATUSES as readonly string[]).includes(status);

/**
 * Steers what a person just said naming Tasks into the turns their assignees are running on them: to each Run at work
 * on such a Task's workroom with a delivery of Pier's in flight there, when the message is among what would be listed.
 */
export async function steerNamed(deps: SteerDeps, sent: MessageDto): Promise<void> {
  // The notices that follow it go out whatever became of it.
  await steerInto(deps, sent).catch((error: unknown) => console.error(`Steering message ${sent.id} into the Tasks it names failed:`, error));
}

async function steerInto({ db, steers, send }: SteerDeps, sent: MessageDto): Promise<void> {
  if (sent.kind !== "chat") return;
  const numbers = [
    ...new Set(
      markdownRefs(sent.content).flatMap((found) => {
        const named = parseRef(found.text);
        return named?.kind === "task" ? [named.number] : [];
      }),
    ),
  ];
  if (numbers.length === 0) return;
  const running = await db
    .select({ runId: runs.id, runnerId: runs.runnerId, runtime: runs.runtime, credentialKey: runs.credentialKey, startedAt: runs.startedAt, claudeAccounts: actors.claudeAccounts, model: modelOfRun, startedWith: startedWithColumns, agentId: actors.id, handle: actors.handle, workroomId: tasks.workroomConversationId, pending: runs.pendingDeliveries })
    .from(tasks)
    .innerJoin(runs, and(eq(runs.taskId, tasks.id), eq(runs.agentId, tasks.assigneeId), eq(runs.targetConversationId, tasks.workroomConversationId)))
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(and(inArray(tasks.taskNumber, numbers), inArray(tasks.status, [...OPEN_TASK_STATUSES]), inArray(runs.status, [...AT_WORK_RUN_STATUSES])));

  for (const run of running) {
    // A turn the runtime began itself, with nothing of Pier's in flight, is left alone: the next delivery lists it.
    const inFlight = run.pending[run.workroomId];
    // oxlint-disable-next-line no-await-in-loop -- as below.
    if (inFlight === undefined || !(await steers({ ...run, needs: choiceIn(run.startedWith) }))) continue;
    // oxlint-disable-next-line no-await-in-loop -- one Run after the other, each with its own lock.
    const steered = await steerOne(db, run, sent.id, inFlight);
    if (steered === undefined) continue;
    const frame: RunDeliverFrame = { type: "run:deliver", run_id: run.runId, mode: "steer", steer_id: steered.steerId, urgent: true, text: steered.text, seen: [] };
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if (!send(run.runnerId, frame)) await letSteerGo(db, run.runnerId, run.runId, steered.steerId);
  }
}

/** How often a steer is put together again when a message it listed went with a deleted thread meanwhile. */
const STEER_ATTEMPTS = 3;

/**
 * Records the steer of message `sentId` into the turn of `run`, and answers what it says; undefined when it is not to
 * be steered. What it lists is held (KEY SHARE, in id order) from the Run's lock until the record is written: a thread
 * the owner deleted since it was put together (conversations/threadDelete.ts) took its messages away, and then it is
 * put together again from what is there, if the message is still among it, rather than say what was deleted.
 */
async function steerOne(
  db: DbPool,
  run: Pick<SteeredRun, "claudeAccounts"> & { readonly runId: string; readonly agentId: string; readonly handle: string; readonly workroomId: string },
  sentId: string,
  inFlight: PendingDelivery,
): Promise<{ readonly steerId: string; readonly text: string } | undefined> {
  for (let attempt = 0; attempt < STEER_ATTEMPTS; attempt += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each attempt reads what the last one found gone.
    const listed = await namedElsewhere(db, { id: run.agentId, handle: run.handle }, run.workroomId, (inFlight.named ?? []).map((listing) => listing.id));
    // Only for this message: what was listed before it waits for a delivery, as it did.
    if (!listed.ids.includes(sentId)) return undefined;
    const steerId = randomUUID();
    // oxlint-disable-next-line no-await-in-loop -- as above.
    const recorded = await db.transaction(async (tx) => {
      const [now] = await tx.select({ status: runs.status, pending: runs.pendingDeliveries }).from(runs).where(eq(runs.id, run.runId)).for("update");
      const there = now?.pending[run.workroomId];
      if (now === undefined || !atWork(now.status) || there === undefined || !(await stillPicks(tx, run.agentId, run.claudeAccounts))) return "no";
      // One that makes way for another model is told no more of what is said elsewhere (makeWay.ts): the next Run is.
      if (!(await stillWrites(tx, run.runId))) return "no";
      const ids = [...new Set(listed.ids)];
      const held = await tx.select({ id: messages.id }).from(messages).where(inArray(messages.id, ids)).orderBy(asc(messages.id)).for("key share");
      if (held.length !== ids.length) return "again";
      const named = [...(there.named ?? []), ...listed.ids.map((id) => ({ id, steer: steerId }))];
      await tx.update(runs).set({ pendingDeliveries: { ...now.pending, [run.workroomId]: { ...there, named } } }).where(eq(runs.id, run.runId));
      return "yes";
    });
    if (recorded === "no") return undefined;
    if (recorded === "yes") return { steerId, text: listed.text };
  }
  return undefined;
}

/** A steer that reached no turn: what it listed is let go of the turn in flight, for the next delivery to list. */
export async function letSteerGo(db: DbPool, runnerId: string, runId: string, steerId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .select({ pending: runs.pendingDeliveries })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.runnerId, runnerId)))
      .for("update");
    if (run === undefined) return;
    let changed = false;
    const pending: Record<string, PendingDelivery> = {};
    for (const [conversationId, delivery] of Object.entries(run.pending)) {
      const named = (delivery.named ?? []).filter((listing) => !("steer" in listing && listing.steer === steerId));
      changed ||= named.length !== (delivery.named ?? []).length;
      const { named: _named, ...rest } = delivery;
      pending[conversationId] = named.length === 0 ? rest : { ...rest, named };
    }
    if (changed) await tx.update(runs).set({ pendingDeliveries: pending }).where(eq(runs.id, runId));
  });
}
