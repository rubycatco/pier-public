/**
 * The computers an owner sets up: approving a pairing (auth/runnerPairing.ts), listing and changing runners (admin.ts),
 * pausing one (runs/runnerPause.ts), and its runtimes' account usage (runs/runtimeUsage.ts).
 * The pairing's own unauthenticated routes stay in `createApp`, and a daemon's in runnerControl.ts.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import {
  approvePairingBodySchema,
  limitResetBodySchema,
  parseWith,
  runnerPauseBodySchema,
  runtimeUsageQuerySchema,
  updateRunnerBodySchema,
} from "@pier/shared/core";

import { listRunners, type RunnerLiveness, updateRunner } from "../admin.ts";
import { requireOwner } from "../auth/permissions.ts";
import { approvePairing, findPairing } from "../auth/runnerPairing.ts";
import type { DbPool } from "../db/client.ts";
import { RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { pauseAsOwner, resumeAsOwner } from "../runs/runnerPause.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, jsonBody, valid, type Env } from "./requestHelpers.ts";
import { pauseAnswer, resumeAnswer } from "./runnerControl.ts";

export function serveRunners(
  app: Hono<Env>,
  { db, liveness, runtimeUsage, runnerPauses, onRunnerChanged }: {
    readonly db: DbPool;
    /** The liveness `createApp` built: the same one the daemons' routes read. */
    readonly liveness: RunnerLiveness;
    readonly runtimeUsage: AppDependencies["runtimeUsage"];
    readonly runnerPauses: AppDependencies["runnerPauses"];
    readonly onRunnerChanged: AppDependencies["onRunnerChanged"];
  },
): void {
  // What an owner sets up: computers, agents, channels (admin.ts).
  app.get("/api/pairings/:code", async (c) => c.json(await findPairing(db, c.var.actor, c.req.param("code"))));
  app.post("/api/pairings/:code/approve", beforeParsing(requireOwner), async (c) => {
    const { name } = valid(parseWith(approvePairingBodySchema, await jsonBody(c.req)));
    return c.json(await db.transaction((tx) => approvePairing(tx, c.var.actor, { code: c.req.param("code"), name })));
  });
  // An admin agent reads them too, to name the runner in what it asks an owner to approve (tasks/waitingAction.ts).
  app.get("/api/runners", async (c) => c.json(await listRunners(db, c.var.actor, liveness, c.req.query("usage") === "cached" ? runtimeUsage : undefined)));
  app.patch("/api/runners/:id", beforeParsing(requireOwner), async (c) => {
    const changes = valid(parseWith(updateRunnerBodySchema, await jsonBody(c.req)));
    const runnerId = c.req.param("id").toLowerCase();
    if (!isUuid(runnerId)) throw new RunnerNotFoundError("No such computer.");
    const save = () => updateRunner(db, c.var.actor, runnerId, changes, liveness);
    // The dispatcher keeps to these, and learns of them in order with its passes.
    const updated = (changes.runtime_change || changes.claude_default_account !== undefined || changes.open !== undefined) && runnerPauses ? await runnerPauses.changeRuntimeInOrder(save) : await save();
    onRunnerChanged?.();
    return c.json(updated);
  });
  // An owner pauses a computer, or lifts any pause of it, such as one an upgrade that died left behind (runs/runnerPause.ts).
  app.post("/api/runners/:id/pause", beforeParsing(requireOwner), async (c) => {
    const { reason } = valid(parseWith(runnerPauseBodySchema, await jsonBody(c.req)));
    return pauseAnswer(c, await pauseAsOwner(runnerPauses, c.var.actor, c.req.param("id"), reason));
  });
  app.delete("/api/runners/:id/pause", async (c) => {
    return resumeAnswer(c, await resumeAsOwner(runnerPauses, c.var.actor, c.req.param("id")));
  });
  // How much of its account's limits each runtime on a computer has used, and spending a Codex limit reset (runs/runtimeUsage.ts).
  app.get("/api/runners/:id/runtime-usage/:runtime", async (c) => {
    const { refresh, account } = valid(parseWith(runtimeUsageQuerySchema, c.req.query()));
    if (runtimeUsage === undefined) throw new RunnerUnavailableError("This server reads no runtime usage.");
    return c.json(await runtimeUsage.read(c.var.actor, c.req.param("id"), c.req.param("runtime"), { refresh: refresh === "true", account }));
  });
  app.post("/api/runners/:id/runtime-usage/:runtime/limit-reset", async (c) => {
    const body = valid(parseWith(limitResetBodySchema, await jsonBody(c.req)));
    if (runtimeUsage === undefined) throw new RunnerUnavailableError("This server spends no limit resets.");
    return c.json(await runtimeUsage.redeem(c.var.actor, c.req.param("id"), c.req.param("runtime"), body));
  });
}
