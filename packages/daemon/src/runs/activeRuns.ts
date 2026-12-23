/**
 * `active-runs.json`: the ids of the Runs whose processes this daemon started
 * and has not yet cleaned up. Nothing else is stored; what a Run is and whether
 * it is live is the server's to say.
 *
 * The file exists for the next daemon: Runs go on in processes of their own when
 * one stops or dies. The next reads the ids left behind, and takes each Run over or
 * kills what remains of it (host/runProcesses.ts). A Run is written here before any
 * of its processes starts, and removed after they are gone and its reports are kept.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { UUID_PATTERN } from "@pier/shared/protocol";

export interface ActiveRuns {
  /** Runs an earlier daemon left behind. They stay in the file until `remove` is called for them. */
  readonly leftBehind: readonly string[];
  add(runId: string): Promise<void>;
  remove(runId: string): Promise<void>;
}

interface ActiveRunsFile {
  readonly run_ids: readonly string[];
}

async function readRunIds(file: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  try {
    const ids = (JSON.parse(text) as Partial<ActiveRunsFile>).run_ids;
    if (Array.isArray(ids)) return ids.filter((id) => typeof id === "string" && UUID_PATTERN.test(id));
  } catch {
    // Falls through to the warning.
  }
  // Writes are atomic, so this means someone edited the file. Starting without the list beats not starting.
  console.warn(`${file} is not readable as a list of Runs; processes of earlier Runs may still be running.`);
  return [];
}

/** The Runs the file lists now, read and nothing more: for `pier daemon upgrade`, which runs beside the daemon. */
export const readActiveRunIds = (pierHome: string): Promise<string[]> => readRunIds(join(pierHome, "active-runs.json"));

export async function loadActiveRuns(pierHome: string): Promise<ActiveRuns> {
  const file = join(pierHome, "active-runs.json");
  const leftBehind = await readRunIds(file);
  const runIds = new Set(leftBehind);

  // Writes run one after another, each with the set as it is when its turn comes.
  let lastWrite: Promise<void> = Promise.resolve();
  const save = (): Promise<void> => {
    lastWrite = lastWrite
      .catch(() => {})
      .then(async () => {
        await mkdir(pierHome, { recursive: true, mode: 0o700 });
        const content: ActiveRunsFile = { run_ids: [...runIds] };
        await writeFile(`${file}.tmp`, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
        await rename(`${file}.tmp`, file);
      });
    return lastWrite;
  };

  return {
    leftBehind,
    add(runId) {
      if (!UUID_PATTERN.test(runId)) throw new Error(`"${runId}" is not a Run id`);
      runIds.add(runId);
      return save();
    },
    remove(runId) {
      runIds.delete(runId);
      return save();
    },
  };
}
