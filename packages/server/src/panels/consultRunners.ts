/**
 * Which machine answers for an advisor (`pier consult`, T-1386), and which earlier answer its session may continue.
 *
 * A machine can answer for an advisor when its daemon is connected, unpaused and runs consults (`CONSULT_RUN_FEATURE`),
 * its latest report says the advisor's runtime runs isolated sessions, it is not waiting on a usage limit of that
 * runtime, and, where machines list them, it offers the advisor's model and that model takes its effort. A model no
 * machine lists is left to the runtime to accept or refuse, as an agent's model is.
 *
 * An advisor's session lives on the machine that opened it, for `PANEL_LIMITS.consultWarmMs` after its last answer.
 * The server reads the advisor's last answer to the same asker in the same conversation (`panel_runs`, nothing stored
 * besides). When it completed in that time, with the advisor's settings unchanged, and its machine can still answer,
 * the question goes there, naming that answer as the one to continue from; the daemon decides whether it can
 * (`consultSessions.ts`). Otherwise the frame says why a new session opens, and the answer's note repeats it.
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import {
  ACTIVE_RUN_STATUSES,
  PANEL_LIMITS,
  type ChannelAdvisorDto,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { credentialLimits, panelRuns, panels, runners, runs } from "../db/schema.ts";
import { disabledRuntimesOf } from "../runs/runnerConfig.ts";
import { credentialKeyOf } from "../runs/credentialLimits.ts";
import type { RunnerEnvironment } from "./runnerSelection.ts";

export interface ConsultRunnerEnvironment extends RunnerEnvironment {
  readonly supportsConsult: (runnerId: string) => boolean;
}

export type ConsultSlot =
  | {
      readonly available: true;
      readonly runnerId: string;
      readonly runnerName: string;
      readonly continueFrom: string | null;
      /** With no `continueFrom`: why, for the answer's session note. */
      readonly newReason?: string | undefined;
    }
  | { readonly available: false; readonly reason: string };

type OkCatalog = Extract<RuntimeCatalogDto, { readonly status: "ok" }>;

/** Why `catalog` cannot run `advisor`'s model and effort, or undefined when it can (or does not say). */
export function catalogRefuses(catalog: OkCatalog, advisor: Pick<ChannelAdvisorDto, "model" | "effort">, listedAnywhere: boolean): string | undefined {
  const model =
    advisor.model === null
      ? (catalog.models.find((each) => each.default === true) ?? catalog.models[0])
      : catalog.models.find((each) => each.id === advisor.model);
  if (advisor.model !== null && model === undefined && listedAnywhere) return `does not offer ${advisor.model}`;
  if (advisor.effort !== null && model?.effort_levels !== undefined && !model.effort_levels.includes(advisor.effort)) {
    return `${model.id} does not take effort ${advisor.effort} (${model.effort_levels.join(", ")})`;
  }
  return undefined;
}

const ENDED: Record<string, string> = { failed: "failed", timed_out: "ran out of time", aborted: "was stopped" };

/**
 * Why the advisor's last answer here cannot be continued, or undefined when it can: a new session was asked for, its
 * settings changed, the answer is too old, or it did not complete.
 */
function whyNew(
  input: { readonly fresh: boolean; readonly advisor: ChannelAdvisorDto; readonly now: Date },
  last: { readonly status: string; readonly endedAt: Date | null; readonly asked: ChannelAdvisorDto } | undefined,
): string | undefined {
  if (input.fresh) return "a new session was asked for";
  if (last === undefined) return undefined;
  const { advisor } = input;
  if (last.asked.runtime !== advisor.runtime || last.asked.model !== advisor.model || last.asked.effort !== advisor.effort) {
    return "its settings changed since its last answer here";
  }
  const ago = input.now.getTime() - (last.endedAt?.getTime() ?? 0);
  if (ago > PANEL_LIMITS.consultWarmMs) return `its last answer here was ${Math.round(ago / 60_000)} minutes ago`;
  if (last.status !== "completed") return `its last answer here ${ENDED[last.status] ?? last.status}`;
  return undefined;
}

/**
 * The machine to ask `advisor` on, for `askerId` in `conversationId`, and the answer to continue from (null for a new
 * session, always with `fresh`), or why no machine can answer.
 */
export async function selectConsultSlot(
  tx: DbTx,
  env: ConsultRunnerEnvironment,
  input: {
    readonly askerId: string;
    readonly conversationId: string;
    readonly advisor: ChannelAdvisorDto;
    readonly fresh: boolean;
    readonly now: Date;
  },
): Promise<ConsultSlot> {
  const { advisor } = input;
  const allRunners = await tx.select({ id: runners.id, name: runners.name, config: runners.config, runtimeModels: runners.runtimeModels }).from(runners);
  const load = new Map<string, number>();
  for (const row of await tx
    .select({ runnerId: runs.runnerId, count: sql<number>`count(*)::int` })
    .from(runs)
    .where(inArray(runs.status, ACTIVE_RUN_STATUSES))
    .groupBy(runs.runnerId)) {
    load.set(row.runnerId, row.count);
  }
  const limited = new Set(
    (
      await tx
        .select({ key: credentialLimits.credentialKey })
        .from(credentialLimits)
        .where(sql`${credentialLimits.limitedUntil} > ${input.now.toISOString()}::timestamptz`)
    ).map((row) => row.key),
  );
  const listedAnywhere =
    advisor.model !== null &&
    allRunners.some((runner) => {
      if (disabledRuntimesOf(runner.config).includes(advisor.runtime)) return false;
      const catalog = runner.runtimeModels?.[advisor.runtime];
      return catalog?.status === "ok" && catalog.models.some((each) => each.id === advisor.model);
    });

  const reasons: string[] = [];
  const able: { readonly id: string; readonly name: string }[] = [];
  for (const runner of allRunners.toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (!env.isRunnerOnline(runner.id)) {
      reasons.push(`${runner.name} is offline`);
      continue;
    }
    if (!env.acceptsWork(runner.id)) {
      reasons.push(`${runner.name} is paused`);
      continue;
    }
    if (disabledRuntimesOf(runner.config).includes(advisor.runtime)) {
      reasons.push(`${advisor.runtime} is turned off on ${runner.name}`);
      continue;
    }
    if (!env.supportsConsult(runner.id)) {
      reasons.push(`${runner.name} runs an older daemon without consult`);
      continue;
    }
    const catalog = runner.runtimeModels?.[advisor.runtime];
    if (catalog === undefined) {
      reasons.push(`${runner.name} has not reported its ${advisor.runtime} models yet`);
      continue;
    }
    if (catalog.status === "unavailable") {
      reasons.push(`${advisor.runtime} on ${runner.name}: ${catalog.reason}`);
      continue;
    }
    if (catalog.isolated_panel !== true) {
      reasons.push(`${advisor.runtime} on ${runner.name}: ${catalog.isolated_panel_reason ?? "isolated zero-tool sessions are not supported"}`);
      continue;
    }
    const refused = catalogRefuses(catalog, advisor, listedAnywhere);
    if (refused !== undefined) {
      reasons.push(`${advisor.runtime} on ${runner.name} ${refused}`);
      continue;
    }
    if (limited.has(credentialKeyOf(runner.id, advisor.runtime))) {
      reasons.push(`${advisor.runtime} on ${runner.name} is waiting on a usage limit`);
      continue;
    }
    able.push({ id: runner.id, name: runner.name });
  }
  if (able.length === 0) return { available: false, reason: reasons.join("; ") || `No machine runs ${advisor.runtime}.` };

  // The advisor's last question here that reached a machine (`subject.advisors[ordinal]` is the advisor as asked then).
  const [last] = input.fresh
    ? []
    : await tx
        .select({
          id: panelRuns.id,
          runnerId: panelRuns.runnerId,
          status: panelRuns.status,
          endedAt: panelRuns.endedAt,
          asked: sql<ChannelAdvisorDto>`${panels.subject} -> 'advisors' -> ${panelRuns.ordinal}`,
        })
        .from(panelRuns)
        .innerJoin(panels, eq(panels.id, panelRuns.panelId))
        .where(
          and(
            eq(panels.kind, "consult"),
            eq(panels.requestedBy, input.askerId),
            eq(panels.conversationId, input.conversationId),
            inArray(panelRuns.status, ["completed", "failed", "timed_out", "aborted"]),
            sql`${panels.subject} -> 'advisors' -> ${panelRuns.ordinal} @> ${JSON.stringify({ id: advisor.id })}::jsonb`,
          ),
        )
        .orderBy(desc(panelRuns.endedAt))
        .limit(1);
  const newReason = whyNew(input, last);
  const warm = newReason === undefined && last !== undefined ? able.find((runner) => runner.id === last.runnerId) : undefined;
  if (warm !== undefined) return { available: true, runnerId: warm.id, runnerName: warm.name, continueFrom: last!.id };
  const chosen = able.toSorted((a, b) => (load.get(a.id) ?? 0) - (load.get(b.id) ?? 0) || a.name.localeCompare(b.name))[0]!;
  return {
    available: true,
    runnerId: chosen.id,
    runnerName: chosen.name,
    continueFrom: null,
    // The first session here needs no reason.
    ...(input.fresh || last !== undefined ? { newReason: newReason ?? "the machine that holds its session cannot answer now" } : {}),
  };
}
