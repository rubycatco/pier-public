/**
 * What the daemon has of `pier exec` (T-2544): the called models at work here (execRunner.ts), and what its lists of models
 * say of who can be called: a runtime whose sandbox holds on this computer, and for one other than Claude and Codex, what the
 * owner lets it see.
 */

import { join } from "node:path";

import { EXEC_TRUSTED_RUNTIMES, type ExecCodeRequestFrame, type ExecStartFrame, type RunnerModelsFrame, type RuntimeCatalogDto } from "@pier/shared/protocol";

import { runnerDigest } from "../link/runnerDigest.ts";
import { spawnExecProcess } from "../runs/host/launchRunProcess.ts";
import { execSandboxAvailable } from "../runtime/execSandbox.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { createExecRunner, execProcessEnv, type ExecRunner, type ExecRunnerOptions } from "./execRunner.ts";
import { execRuntimesHere } from "./execSandboxCheck.ts";
import { execSources } from "./execSources.ts";

/** How soon what the owner changes in `exec-repos.json` is told. */
const SOURCES_LOOK_MS = 60_000;

/** What tests put in the place of a sandbox and of processes. */
export type ExecStandIns = Pick<ExecRunnerOptions, "runtimes" | "launch"> & Partial<Pick<ExecRunnerOptions, "alive" | "lookMs" | "goneLookMs">> & { readonly sourcesLookMs?: number };

export interface DaemonExecsOptions extends Omit<ExecRunnerOptions, "runner" | "runtimes" | "launch"> {
  /** What a called model's process is started from, as a Run's is; without it, as in tests, none can be called but by `standIns`. */
  readonly processEntry?: string | undefined;
  readonly standIns?: ExecStandIns | undefined;
  /** `DaemonOptions.tokenFromEnvironment`. */
  readonly tokenFromEnvironment?: boolean | undefined;
  /** What this computer offers is to be told again. */
  readonly changed: () => void;
}

export interface DaemonExecs extends Omit<ExecRunner, "findCode" | "start"> {
  handle(frame: ExecCodeRequestFrame | ExecStartFrame): void;
  /** The lists of models with who of them can be called. */
  offered(frame: RunnerModelsFrame): Promise<RunnerModelsFrame>;
}

export async function startDaemonExecs({ processEntry, standIns, changed, tokenFromEnvironment = false, ...options }: DaemonExecsOptions): Promise<DaemonExecs> {
  const { pierHome } = options;
  if (tokenFromEnvironment && execSandboxAvailable()) {
    console.error("No model is called on this computer with pier exec: this daemon was started with PIER_RUNNER_TOKEN in its environment, which a called model could read. Start it with the token that pier daemon login keeps instead.");
  }
  const runtimes = tokenFromEnvironment
    ? () => Promise.resolve(new Set<RuntimeKind>())
    : (standIns?.runtimes ?? execRuntimesHere(pierHome, () => processEntry !== undefined && execSandboxAvailable()));
  const runner = await createExecRunner({
    ...options,
    runner: runnerDigest(options.runnerToken),
    launch: spawnExecProcess(processEntry ?? "", join(pierHome, "daemon.log"), execProcessEnv),
    ...standIns,
    runtimes,
  });
  // Tried now, so that the first lists need not wait for it, and not before: what is taken over is told from what is left lying there.
  void runtimes();

  let told: string | undefined;
  const looking = setInterval(() => {
    execSources(pierHome)
      .then((sources) => told !== undefined && JSON.stringify(sources) !== told && changed())
      .catch((error: unknown) => console.error("Reading what other runtimes may see failed:", error));
  }, standIns?.sourcesLookMs ?? SOURCES_LOOK_MS);
  looking.unref();

  return {
    activeIds: runner.activeIds,
    preparing: runner.preparing,
    stop: runner.stop,
    reconcileWelcome: runner.reconcileWelcome,
    handle(frame) {
      if (frame.type === "exec:start") runner.start(frame);
      else void runner.findCode(frame);
    },
    async offered(frame) {
      const [callable, sources] = await Promise.all([runtimes(), execSources(pierHome).catch(() => ({}) as Awaited<ReturnType<typeof execSources>>)]);
      told = JSON.stringify(sources);
      const withExec = (runtime: string, catalog: RuntimeCatalogDto): RuntimeCatalogDto => {
        if (catalog.status !== "ok" || !(callable as ReadonlySet<string>).has(runtime)) return catalog;
        return { ...catalog, exec: EXEC_TRUSTED_RUNTIMES.includes(runtime) ? {} : { sources: sources[runtime] ?? [] } };
      };
      const accounts = frame.claude_accounts;
      return {
        ...frame,
        runtimes: Object.fromEntries(Object.entries(frame.runtimes).map(([runtime, catalog]) => [runtime, withExec(runtime, catalog)])),
        ...(accounts === undefined
          ? {}
          : { claude_accounts: { ...accounts, accounts: accounts.accounts.map((account) => ("catalog" in account && account.catalog !== undefined ? { ...account, catalog: withExec("claude", account.catalog) } : account)) } }),
      };
    },
    async close() {
      clearInterval(looking);
      await runner.close();
    },
  };
}
