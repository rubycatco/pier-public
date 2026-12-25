/**
 * Finds and kills the processes of a Run by the `PIER_RUN_ID` in their environment.
 *
 * Ending a runtime session kills the runtime's process group. A process that
 * left the group, such as a server an agent started with `setsid` or `nohup`,
 * survives that, but it still carries the environment it was started with. This
 * sweep is the second line: it does not depend on process groups or parentage.
 *
 * It cannot find a process that was started with a cleared environment
 * (`env -i`), or one owned by another user.
 */

import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { UUID_PATTERN } from "@pier/shared/protocol";

const RUN_ID_VARIABLE = "PIER_RUN_ID";

async function linuxRunProcesses(runId: string): Promise<number[]> {
  const marker = `${RUN_ID_VARIABLE}=${runId}`;
  const pids: number[] = [];
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    // A process that has exited, or belongs to someone else, cannot be read: it is not ours to kill.
    const environment = await readFile(`/proc/${entry}/environ`, "utf8").catch(() => "");
    if (environment.split("\0").includes(marker)) pids.push(Number(entry));
  }
  return pids;
}

/**
 * Reads `ps eww -ax -o pid=,command=`: each line is a pid, the command line,
 * then the environment as space-separated `NAME=value` words.
 */
export function pidsInPsOutput(output: string, runId: string): number[] {
  const marker = ` ${RUN_ID_VARIABLE}=${runId}`;
  const pids: number[] = [];
  for (const line of output.split("\n")) {
    const pid = /^\s*(\d+)\s/.exec(line)?.[1];
    if (pid !== undefined && `${line} `.includes(`${marker} `)) pids.push(Number(pid));
  }
  return pids;
}

async function macRunProcesses(runId: string): Promise<number[]> {
  const { stdout } = await promisify(execFile)("ps", ["eww", "-ax", "-o", "pid=,command="], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return pidsInPsOutput(stdout, runId);
}

/** Process ids whose environment names this Run, never including the daemon itself. */
export async function findRunProcesses(runId: string): Promise<number[]> {
  if (!UUID_PATTERN.test(runId)) throw new Error(`"${runId}" is not a Run id`);
  let pids: number[];
  switch (process.platform) {
    case "linux":
      pids = await linuxRunProcesses(runId);
      break;
    case "darwin":
      pids = await macRunProcesses(runId);
      break;
    default:
      throw new Error(`Pier cannot list a Run's processes on ${process.platform}.`);
  }
  return pids.filter((pid) => pid !== process.pid);
}

export interface SweepOptions {
  /** How long processes get to exit after SIGTERM before they are sent SIGKILL. Default 2 seconds. */
  readonly graceMs?: number;
}

export interface SweepResult {
  /** Processes that were signalled and are gone. */
  readonly killed: readonly number[];
  /** Processes still alive after SIGKILL. An empty list is the normal case. */
  readonly survivors: readonly number[];
}

/** Each look lists every process on the machine, so looks grow apart, from the first pause to the longest. */
const PAUSE_MS = { first: 50, longest: 200 } as const;
const WAIT_AFTER_SIGKILL_MS = 1_000;

/** The pause before the next look: twice the last one, the first when there was none; it never runs past the time SIGKILL is due. */
export function nextPause(last: number | undefined, untilSigkillMs: number): number {
  const pause = last === undefined ? PAUSE_MS.first : Math.min(last * 2, PAUSE_MS.longest);
  return untilSigkillMs > 0 ? Math.min(pause, untilSigkillMs) : pause;
}

function signal(pid: number, name: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, name);
  } catch {
    // It exited between the scan and the signal.
  }
}

/**
 * Kills every process of the Run: SIGTERM, then SIGKILL for those that outlive
 * the grace period. Each pass scans again, so a process forked during the sweep
 * is caught by the next pass.
 */
export async function killRunProcesses(runId: string, { graceMs = 2_000 }: SweepOptions = {}): Promise<SweepResult> {
  const sentTerm = new Set<number>();
  const sentKill = new Set<number>();
  const started = Date.now();
  let pause: number | undefined;

  for (;;) {
    const alive = await findRunProcesses(runId);
    const elapsed = Date.now() - started;
    if (alive.length === 0 || elapsed >= graceMs + WAIT_AFTER_SIGKILL_MS) {
      return { killed: [...sentTerm].filter((pid) => !alive.includes(pid)), survivors: alive };
    }
    for (const pid of alive) {
      if (!sentTerm.has(pid)) {
        sentTerm.add(pid);
        signal(pid, "SIGTERM");
      } else if (elapsed >= graceMs && !sentKill.has(pid)) {
        sentKill.add(pid);
        signal(pid, "SIGKILL");
        // What is killed is gone in a moment: short pauses again.
        pause = undefined;
      }
    }
    pause = nextPause(pause, started + graceMs - Date.now());
    await sleep(pause);
  }
}
