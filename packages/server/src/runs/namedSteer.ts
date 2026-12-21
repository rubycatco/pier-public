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

import { and, eq, inArray } from "drizzle-orm";

import { AT_WORK_RUN_STATUSES, OPEN_TASK_STATUSES, parseRef, type MessageDto, type RunDeliverFrame, type ServerFrame } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, runs, tasks, type PendingDelivery } from "../db/schema.ts";
import { markdownRefs } from "../refs/markdownRefs.ts";
import { namedElsewhere } from "./namedElsewhere.ts";

export interface SteerDeps {
  readonly db: DbPool;
  /** Whether the runner takes work, its daemon says `steer` (`STEER_FEATURE`), and the Run's runtime is not turned off there (T-1455). */
  readonly steers: (runnerId: string, runtime: string | null) => boolean;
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
    .select({ runId: runs.id, runnerId: runs.runnerId, runtime: runs.runtime, agentId: actors.id, handle: actors.handle, workroomId: tasks.workroomConversationId, pending: runs.pendingDeliveries })
    .from(tasks)
    .innerJoin(runs, and(eq(runs.taskId, tasks.id), eq(runs.agentId, tasks.assigneeId), eq(runs.targetConversationId, tasks.workroomConversationId)))
    .innerJoin(actors, eq(actors.id, runs.agentId))
    .where(and(inArray(tasks.taskNumber, numbers), inArray(tasks.status, [...OPEN_TASK_STATUSES]), inArray(runs.status, [...AT_WORK_RUN_STATUSES])));

  for (const run of running) {
    // A turn the runtime began itself, with nothing of Pier's in flight, is left alone: the next delivery lists it.
    const inFlight = run.pending[run.workroomId];
    if (inFlight === undefined || !steers(run.runnerId, run.runtime)) continue;
    const listed = await namedElsewhere(db, { id: run.agentId, handle: run.handle }, run.workroomId, (inFlight.named ?? []).map((listing) => listing.id));
    // Only for this message: what was listed before it waits for a delivery, as it did.
    if (!listed.ids.includes(sent.id)) continue;
    const steerId = randomUUID();
    const recorded = await db.transaction(async (tx) => {
      const [now] = await tx.select({ status: runs.status, pending: runs.pendingDeliveries }).from(runs).where(eq(runs.id, run.runId)).for("update");
      const there = now?.pending[run.workroomId];
      if (now === undefined || !atWork(now.status) || there === undefined) return false;
      const named = [...(there.named ?? []), ...listed.ids.map((id) => ({ id, steer: steerId }))];
      await tx.update(runs).set({ pendingDeliveries: { ...now.pending, [run.workroomId]: { ...there, named } } }).where(eq(runs.id, run.runId));
      return true;
    });
    if (!recorded) continue;
    const frame: RunDeliverFrame = { type: "run:deliver", run_id: run.runId, mode: "steer", steer_id: steerId, urgent: true, text: listed.text, seen: [] };
    if (!send(run.runnerId, frame)) await letSteerGo(db, run.runnerId, run.runId, steerId);
  }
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
