/**
 * How a Run's process is started: on its own, in a process group that outlives the daemon, or, for tests, in the
 * process that asks (T-1138).
 */

import { spawn } from "node:child_process";
import { open } from "node:fs/promises";

import type { ExecJob } from "../../execs/execJob.ts";
import type { RuntimeDriver, RuntimeKind } from "../../runtime/runtimeSession.ts";
import type { RunProcessConfig } from "./hostProtocol.ts";
import { startRunProcess, type RunProcess } from "./runProcess.ts";

/** Starts a Run's process for `config`; tests start one in this process instead. */
export type LaunchRunProcess = (config: RunProcessConfig) => void;

/** The daemon's environment for a Run's process: without its own `PIER_*`, with the Run's id so that a sweep finds it. */
function processEnvironment(runId: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PIER_"))), PIER_RUN_ID: runId };
}

/** Starts `node <entry>` for the Run, in a process group of its own, writing to the daemon's log. */
export const spawnRunProcess =
  (entry: string, logPath: string): LaunchRunProcess =>
  (config) =>
    spawnDetached(entry, logPath, { what: `Run ${config.spec.runId}`, input: config, env: processEnvironment(config.spec.runId) });

/** Starts the process of a model called with `pier exec` the same way, with only what `env` says of the daemon's environment. */
export const spawnExecProcess =
  (entry: string, logPath: string, env: (job: ExecJob) => NodeJS.ProcessEnv): ((job: ExecJob) => void) =>
  (job) =>
    spawnDetached(entry, logPath, { what: `Called model ${job.id}`, input: { exec: job }, env: env(job) });

function spawnDetached(entry: string, logPath: string, { what, input, env }: { readonly what: string; readonly input: unknown; readonly env: NodeJS.ProcessEnv }): void {
  void (async () => {
    const log = await open(logPath, "a", 0o600);
    try {
      // The daemon's own flags, such as its memory limit, but not a debugger's port.
      const flags = process.execArgv.filter((flag) => !flag.startsWith("--inspect"));
      const child = spawn(process.execPath, [...flags, entry], { detached: true, stdio: ["pipe", log.fd, log.fd], env });
      child.stdin?.end(JSON.stringify(input));
      child.on("error", (error) => console.error(`${what}: its process could not start.`, error));
      child.unref();
    } finally {
      await log.close();
    }
  })().catch((error: unknown) => console.error(`${what}: its process could not start.`, error));
}

/** The Run processes `runInThisProcess` started that have not ended. */
const inThisProcess = new Set<Promise<RunProcess | undefined>>();

/** Runs each Run's process in this one, the same in every other way: for tests, with their scripted runtimes. */
export function runInThisProcess(loadDriver?: (kind: RuntimeKind) => Promise<RuntimeDriver>): LaunchRunProcess {
  return (config) => {
    const started: Promise<RunProcess | undefined> = startRunProcess({
      config,
      ...(loadDriver === undefined ? {} : { loadDriver }),
      onExit: () => void inThisProcess.delete(started),
    }).catch((error: unknown) => {
      console.error(`Run ${config.spec.runId}: its process could not start.`, error);
      inThisProcess.delete(started);
      return undefined;
    });
    inThisProcess.add(started);
  };
}

/** Tests: ends the Runs `runInThisProcess` left running, as SIGTERM to their processes would. */
export async function endRunsInThisProcess(): Promise<void> {
  await Promise.all([...inThisProcess].map(async (started) => (await started)?.terminate()));
  inThisProcess.clear();
}
