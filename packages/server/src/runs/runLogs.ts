/**
 * A Run's transcript, read from the machine it ran on (`pier runs logs`; docs/DESIGN.md §8, item 11).
 * The daemon keeps it; the server only passes the question on and the answer back, so a machine whose
 * daemon is not connected has nothing to show.
 *
 * `pier runs logs <run id> [--after n] [-f]` goes through `GET /api/runs/:id/logs?after=`; the server asks the
 * daemon on the Run's machine (`run:logs_request` / `run:logs`) and answers `503` if it is offline or does not answer
 * within 10 seconds. One answer is at most about 400 KB; without `after` it holds the newest entries, and `-f` polls
 * every 2 seconds. The owner and admin agents may read a transcript (T-408); other agents may not, their own Runs
 * included, since a transcript may hold another conversation's words or a secret a tool printed. Stopping a Run and
 * side questions (sideQuestions.ts) stay the person's. The Web Runs page can expand each Run's transcript. What the
 * daemon keeps, and for how long, is in packages/daemon/src/runs/transcripts.ts.
 */

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import {
  RUN_CONTEXT_FEATURE,
  RUN_MCP_FEATURE,
  type RunContextFrame,
  type RunContextMissing,
  type RunContextPartsDto,
  type RunLogsFrame,
  type RunLogsResponse,
  type RunMcpFrame,
  type RunMcpReading,
  type ServerFrame,
} from "@pier/shared/protocol";

import { isOwnerOrAdminAgent } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners, runs } from "../db/schema.ts";
import { ForbiddenError, RunNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { lookupPanelRunForLogs } from "../panels/panelView.ts";

export interface RunLogs {
  /** The entries from number `after` on, or the newest ones. For the person Pier serves and admin agents. */
  read(actor: Actor, runId: string, after: number | undefined): Promise<RunLogsResponse>;
  /**
   * What the Runs' transcripts on one machine record, by part (T-586): only numbers come back. The caller checks who
   * may ask. A Run left out of `runs` has no transcript there.
   */
  context(runnerId: string, runIds: readonly string[]): Promise<{ readonly runs: ReadonlyMap<string, RunContextPartsDto> } | { readonly missing: RunContextMissing }>;
  /**
   * Which MCP tools the Runs' transcripts on one machine record calls of (T-603): only names, counts and times come
   * back. The caller checks who may ask. A Run left out of `runs` has no transcript there; one the daemon added
   * unasked is dropped.
   */
  mcp(runnerId: string, runIds: readonly string[]): Promise<{ readonly runs: ReadonlyMap<string, RunMcpReading> } | { readonly missing: RunContextMissing }>;
  /** A daemon's `run:logs`, `run:context` or `run:mcp`. */
  answered(runnerId: string, frame: Answer): void;
  /** What a daemon said it can be asked, on `runner:ready`. */
  ready(runnerId: string, features: readonly string[] | undefined): void;
  disconnected(runnerId: string): void;
}

type Answer = RunLogsFrame | RunContextFrame | RunMcpFrame;

interface Waiting {
  readonly runnerId: string;
  readonly type: Answer["type"];
  readonly resolve: (frame: Answer) => void;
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
  const counting = new Set<string>();
  const readingMcp = new Set<string>();

  /** Asks one machine and waits for its answer, or says why there is none. */
  async function ask<T extends RunContextFrame | RunMcpFrame>(runnerId: string, frame: ServerFrame & { readonly request_id: string }, type: T["type"]): Promise<T | RunContextMissing> {
    const answer = new Promise<T>((resolve, reject) => {
      waiting.set(frame.request_id, { runnerId, type, resolve: (got) => resolve(got as T), reject });
    });
    const timer = setTimeout(() => waiting.get(frame.request_id)?.reject(new RunnerUnavailableError("timeout")), timeoutMs);
    try {
      if (!send(runnerId, frame)) return "runner_offline";
      return await answer;
    } catch {
      // Timed out, or the daemon went away before it answered.
      return "timeout";
    } finally {
      clearTimeout(timer);
      waiting.delete(frame.request_id);
    }
  }

  return {
    async read(actor, runId, after) {
      // The person Pier serves, or an agent the owner made an admin (T-408), whichever machine it ran on. A
      // transcript may hold another conversation's words or a secret a tool printed, so no other agent, its own
      // Runs included. Stopping a Run stays the person's.
      if (!isOwnerOrAdminAgent(actor)) {
        throw new ForbiddenError("Only the owner, or an agent the owner made an admin, can read a Run's transcript. Ask an admin agent or the owner to read it.");
      }
      const noSuchRun = new RunNotFoundError(runId, `No Run ${runId}.`);
      if (!isUuid(runId)) throw noSuchRun;
      const [directRun] = await db
        .select({ runnerId: runs.runnerId, runnerName: runners.name })
        .from(runs)
        .innerJoin(runners, eq(runners.id, runs.runnerId))
        .where(eq(runs.id, runId.toLowerCase()));
      const run = directRun ?? (await lookupPanelRunForLogs(db, actor, runId));
      if (run === undefined) throw noSuchRun;

      const requestId = randomUUID();
      const answer = new Promise<RunLogsFrame>((resolve, reject) => {
        waiting.set(requestId, { runnerId: run.runnerId, type: "run:logs", resolve: (frame) => resolve(frame as RunLogsFrame), reject });
      });
      const timer = setTimeout(() => {
        waiting.get(requestId)?.reject(new RunnerUnavailableError(`The daemon on ${run.runnerName} did not answer in time.`));
      }, timeoutMs);
      try {
        if (!send(run.runnerId, { type: "run:logs_request", request_id: requestId, run_id: runId.toLowerCase(), ...(after === undefined ? {} : { after }) })) {
          throw new RunnerUnavailableError(`The daemon on ${run.runnerName}, which keeps this Run's transcript, is not connected.`);
        }
        const { first, entries, total, context } = await answer;
        return { run_id: runId.toLowerCase(), first, entries, total, ...(context === undefined ? {} : { context }) };
      } finally {
        clearTimeout(timer);
        waiting.delete(requestId);
      }
    },
    async context(runnerId, runIds) {
      if (!counting.has(runnerId)) return { missing: "not_supported" };
      const answer = await ask<RunContextFrame>(runnerId, { type: "run:context_request", request_id: randomUUID(), run_ids: runIds }, "run:context");
      if (typeof answer === "string") return { missing: answer };
      return { runs: new Map(answer.runs.map((run) => [run.run_id, run.parts])) };
    },
    async mcp(runnerId, runIds) {
      if (!readingMcp.has(runnerId)) return { missing: "not_supported" };
      const answer = await ask<RunMcpFrame>(runnerId, { type: "run:mcp_request", request_id: randomUUID(), run_ids: runIds }, "run:mcp");
      if (typeof answer === "string") return { missing: answer };
      const asked = new Set(runIds);
      return { runs: new Map(answer.runs.filter((run) => asked.has(run.run_id)).map((run) => [run.run_id, run])) };
    },
    answered(runnerId, frame) {
      const asked = waiting.get(frame.request_id);
      // Only the machine that was asked answers for it, and only with what it was asked.
      if (asked?.runnerId === runnerId && asked.type === frame.type) asked.resolve(frame);
    },
    ready(runnerId, features) {
      if (features?.includes(RUN_CONTEXT_FEATURE) === true) counting.add(runnerId);
      else counting.delete(runnerId);
      if (features?.includes(RUN_MCP_FEATURE) === true) readingMcp.add(runnerId);
      else readingMcp.delete(runnerId);
    },
    disconnected(runnerId) {
      counting.delete(runnerId);
      readingMcp.delete(runnerId);
      for (const asked of waiting.values()) {
        if (asked.runnerId === runnerId) asked.reject(new RunnerUnavailableError("The daemon disconnected before it answered."));
      }
    },
  };
}
