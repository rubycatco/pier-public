/** Ends whatever a called model left running (T-2544). */

import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { killRunProcesses, type SweepOptions } from "../runs/processSweep.ts";
import type { ExecPlace } from "./execPlace.ts";

const PASSES = 10;

/** The pids `lsof -d cwd -Fpn` names with a working directory in `root`: a line `p<pid>`, then `n<path>` of each. */
export function pidsWorkingIn(output: string, root: string): number[] {
  let pid = 0;
  return output.split("\n").flatMap((line) => {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    return line.startsWith("n") && `${line.slice(1)}/`.startsWith(`${root}/`) ? [pid] : [];
  });
}

/** macOS alone: it shows no environment of the system's own programs, so the sweep misses a shell and its `sleep`. Nobody but the call works in its directory. */
async function workingIn(root: string): Promise<number[]> {
  // It exits with 1 when one of the processes it lists went meanwhile.
  const said = await promisify(execFile)("/usr/sbin/lsof", ["-a", "-u", String(process.getuid?.()), "-d", "cwd", "-Fpn"], { maxBuffer: 16 * 1024 * 1024, timeout: 20_000 }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }));
  return pidsWorkingIn(said.stdout, root).filter((pid) => pid > 1 && pid !== process.pid);
}

/** Ends every process that carries the call's id or works in its directory, which has to be there still. Says whether there was any. */
export async function endExecProcesses(id: string, place: ExecPlace, options: SweepOptions = {}): Promise<boolean> {
  let any = (await killRunProcesses(id, options)).killed.length > 0;
  const root = await realpath(place.root).catch(() => undefined);
  if (process.platform !== "darwin" || root === undefined) return any;
  for (let pass = 0; pass < PASSES; pass += 1) {
    // Again until none is left: a loop starts its next while the last is ended.
    // oxlint-disable-next-line no-await-in-loop
    const left = await workingIn(root);
    if (left.length === 0) break;
    any = true;
    for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone meanwhile.
      }
    }
    // oxlint-disable-next-line no-await-in-loop
    await sleep(50);
  }
  return any;
}
