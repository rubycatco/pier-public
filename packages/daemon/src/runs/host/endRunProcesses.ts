/** Ends every Run's process on the machine, for when no daemon is to go on with them. */

import { setTimeout as sleep } from "node:timers/promises";

import { loadActiveRuns } from "../activeRuns.ts";
import { findRunProcesses, killRunProcesses } from "../processSweep.ts";
import { isRunId, readRecord } from "./reachRunProcess.ts";

/**
 * Ends the Runs left running in their processes when no daemon is to take them over, as `pier daemon uninstall`
 * does: each is asked to stop as SIGTERM asks, which stops its Run and leaves its reports for a later daemon. Only a
 * process that still carries the Run's id is signalled. Then what every Run recorded here left running is swept, also
 * of one whose process had gone: a Run's process leaves that to its daemon, and none comes. Says how many were asked.
 */
export async function endRunProcesses(pierHome: string, waitMs = 10_000): Promise<number> {
  const runIds = (await loadActiveRuns(pierHome)).leftBehind.filter(isRunId);
  const asked: number[] = [];
  for (const runId of runIds) {
    const record = await readRecord(pierHome, runId);
    if (record === undefined || !(await findRunProcesses(runId)).includes(record.pid)) continue;
    try {
      process.kill(record.pid, "SIGTERM");
      asked.push(record.pid);
    } catch {
      // Gone meanwhile.
    }
  }
  for (const until = Date.now() + waitMs; asked.some(isAlive) && Date.now() < until; ) await sleep(50);
  for (const runId of runIds) {
    const { survivors } = await killRunProcesses(runId);
    if (survivors.length > 0) console.error(`Run ${runId}: processes ${survivors.join(", ")} survived SIGKILL.`);
  }
  return asked.length;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
