/**
 * A Run's transcript, read from the machine it ran on (`pier runs logs`; docs/DESIGN.md §8, item 11).
 * The daemon keeps it; the server only passes the question on and the answer back, so a machine whose
 * daemon is not connected has nothing to show.
 */

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import type { RunLogsFrame, RunLogsResponse, ServerFrame } from "@pier/shared/protocol";

import { canManageRunner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners, runs } from "../db/schema.ts";
import { ForbiddenError, RunNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";

export interface RunLogs {
  /** The entries from number `after` on, or the newest ones. For the machine's owner, or an owner or admin. */
  read(actor: Actor, runId: string, after: number | undefined): Promise<RunLogsResponse>;
  /** A daemon's `run:logs`. */
  answered(runnerId: string, frame: RunLogsFrame): void;
  disconnected(runnerId: string): void;
}

interface Waiting {
  readonly runnerId: string;
  readonly resolve: (frame: RunLogsFrame) => void;
  readonly reject: (error: Error) => void;
}

export function createRunLogs({
  db,
  send,
  timeoutMs = 10_000,
}: {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly timeoutMs?: number;
}): RunLogs {
  const waiting = new Map<string, Waiting>();

  return {
    async read(actor, runId, after) {
      if (actor.kind !== "human") throw new ForbiddenError("Only a person can read a Run's transcript.");
      const noSuchRun = new RunNotFoundError(runId, `No Run ${runId}.`);
      if (!isUuid(runId)) throw noSuchRun;
      const [run] = await db
        .select({ runnerId: runs.runnerId, runnerName: runners.name, ownerId: runners.ownerActorId })
        .from(runs)
        .innerJoin(runners, eq(runners.id, runs.runnerId))
        .where(eq(runs.id, runId.toLowerCase()));
      if (run === undefined) throw noSuchRun;
      // As for stopping it: what an agent did on a machine is its owner's to see, and whoever runs the workspace.
      if (!canManageRunner(actor, run.ownerId)) {
        throw new ForbiddenError("Only the owner of the machine it ran on, or an admin, can read this Run's transcript.");
      }

      const requestId = randomUUID();
      const answer = new Promise<RunLogsFrame>((resolve, reject) => {
        waiting.set(requestId, { runnerId: run.runnerId, resolve, reject });
      });
      const timer = setTimeout(() => {
        waiting.get(requestId)?.reject(new RunnerUnavailableError(`The daemon on ${run.runnerName} did not answer in time.`));
      }, timeoutMs);
      try {
        if (!send(run.runnerId, { type: "run:logs_request", request_id: requestId, run_id: runId.toLowerCase(), ...(after === undefined ? {} : { after }) })) {
          throw new RunnerUnavailableError(`The daemon on ${run.runnerName}, which keeps this Run's transcript, is not connected.`);
        }
        const { first, entries, total } = await answer;
        return { run_id: runId.toLowerCase(), first, entries, total };
      } finally {
        clearTimeout(timer);
        waiting.delete(requestId);
      }
    },
    answered(runnerId, frame) {
      const asked = waiting.get(frame.request_id);
      // Only the machine that was asked answers for it.
      if (asked?.runnerId === runnerId) asked.resolve(frame);
    },
    disconnected(runnerId) {
      for (const asked of waiting.values()) {
        if (asked.runnerId === runnerId) asked.reject(new RunnerUnavailableError("The daemon disconnected before it answered."));
      }
    },
  };
}
