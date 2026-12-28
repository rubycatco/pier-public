/**
 * What a Run's process leaves for the next daemon when it ends with none there to hear it (runProcess.ts): the reports
 * nobody acknowledged, in the Run's directory.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { RuntimeKind } from "../../runtime/runtimeSession.ts";
import type { RunEvent } from "../runSupervisor.ts";

export const unsentPath = (pierHome: string, runId: string): string => join(pierHome, "runs", runId, "unsent.json");

export interface Unsent {
  /** Which daemon's pairing the Run worked for (`runnerDigest`): a daemon paired anew sends none of it. */
  readonly runner: string;
  /** Absent when an older process left them. */
  readonly runtime?: RuntimeKind | undefined;
  readonly events: readonly RunEvent[];
}

/** What a Run's process left unsent, nothing where it left no file: undefined when it worked for another runner. */
export async function readUnsent(pierHome: string, runId: string, runner: string): Promise<Unsent | undefined> {
  let left: Partial<Unsent>;
  try {
    left = JSON.parse(await readFile(unsentPath(pierHome, runId), "utf8")) as typeof left;
  } catch {
    return { runner, events: [] };
  }
  return left.runner === runner && Array.isArray(left.events) ? { runner, runtime: left.runtime, events: left.events } : undefined;
}
