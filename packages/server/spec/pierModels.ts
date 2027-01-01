/**
 * The models an agent can call in the scenarios that have some (WAKING 5.4), for pierDriver.ts. Pier's own code records the
 * call, gathers what they report and wakes the agent; what a model says, and whether it says anything, is the scenario's.
 */

import { and, eq } from "drizzle-orm";

import { EXEC_FEATURE, type RuntimeCatalogDto } from "@pier/shared/protocol";

import type { DbPool } from "../src/db/client.ts";
import { panelRuns, runners } from "../src/db/schema.ts";
import { firstRow } from "../src/db/testing.ts";
import { createExecs, type Execs } from "../src/execs/service.ts";
import { createPanels } from "../src/panels/service.ts";
import { DEFAULT_ORCHESTRATOR_CONFIG } from "../src/runs/orchestrator.ts";

/** The full name Pier has for what a scenario calls `north`. */
export const fullName = (model: string): string => `claude-${model}`;

const offered = (models: readonly string[]): Record<string, RuntimeCatalogDto> => ({
  claude: { status: "ok", models: models.map((id) => ({ id, display_name: id })), exec: {} },
});

export interface CalledModels {
  readonly execs: Execs;
  /** The machine has them, as its runner reports it. */
  install(runnerId: string, models: readonly string[]): Promise<void>;
  /** The runner is connected and says what it offers, which the server does not keep when it is killed. */
  connect(runnerId: string, models: readonly string[]): Promise<void>;
  /** What the model said, or that it failed. */
  report(runnerId: string, callId: string, model: string, text: string | undefined): Promise<void>;
  /** Ends the calls whose time is over, as the server does every few seconds. */
  sweep(): Promise<void>;
}

export function calledModels(db: DbPool, now: () => Date): CalledModels {
  const { wakeDepthLimit } = DEFAULT_ORCHESTRATOR_CONFIG;
  // Nothing has to reach a daemon: there is none, and no model is asked anything.
  const runner = { send: () => true, isRunnerOnline: () => true, acceptsWork: () => true };
  const panels = createPanels({ db, ...runner, wakeDepthLimit, now, sweepEveryMs: 0 });
  const execs = createExecs({ db, ...runner, runtimeEnabled: () => true, accountOn: async () => ({ key: "claude:of-the-checks", since: null }), answered: panels.answered, wakeDepthLimit, now });
  return {
    execs,
    async install(runnerId, models) {
      await db.update(runners).set({ runtimeModels: offered(models) }).where(eq(runners.id, runnerId));
    },
    async connect(runnerId, models) {
      await execs.ready(runnerId, [EXEC_FEATURE]);
      execs.offered(runnerId, { type: "runner:models", runtimes: offered(models) });
    },
    async report(runnerId, callId, model, text) {
      const { id } = firstRow(await db.select({ id: panelRuns.id }).from(panelRuns).where(and(eq(panelRuns.panelId, callId), eq(panelRuns.name, fullName(model)))));
      const said = text === undefined ? ({ outcome: "failed", reason: "it failed" } as const) : ({ outcome: "completed", output: text } as const);
      await panels.answered(runnerId, { type: "panel:answer", panel_run_id: id, ended_at: now().toISOString(), ...said });
    },
    sweep: () => panels.sweep(),
  };
}
