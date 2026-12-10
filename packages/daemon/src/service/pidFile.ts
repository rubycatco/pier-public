/**
 * `$PIER_HOME/daemon.pid`: the daemon that runs on this home. Two daemons on one home would each
 * take the other's Runs for left behind and kill them, and close each other's server connection,
 * so a second one refuses to start, and install refuses to start one beside a daemon run otherwise.
 *
 * The record holds the process's start time beside its id, as `bg.json` does: a daemon that died
 * without removing it, such as at a power cut, must not lock the home once another process has
 * its id.
 */

import { readFileSync, unlinkSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

import { startMarkOf } from "../background/backgroundProcesses.ts";

export const pidPath = (pierHome: string): string => join(pierHome, "daemon.pid");

interface Recorded {
  readonly pid: number;
  /** `ps -o lstart=` of the process when it wrote the record. */
  readonly start_mark: string;
}

async function readRecord(pierHome: string): Promise<Recorded | undefined> {
  try {
    const { pid, start_mark: startMark } = JSON.parse(await readFile(pidPath(pierHome), "utf8")) as Partial<Recorded>;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || typeof startMark !== "string") return undefined;
    return { pid, start_mark: startMark };
  } catch {
    return undefined;
  }
}

/** The process id of a daemon running on this home other than this process, or undefined. */
export async function runningDaemon(pierHome: string): Promise<number | undefined> {
  const recorded = await readRecord(pierHome);
  if (recorded === undefined || recorded.pid === process.pid) return undefined;
  // A process with that id that started at another time took the id over.
  return (await startMarkOf(recorded.pid)) === recorded.start_mark ? recorded.pid : undefined;
}

/** A lock this old was left by a process that died between looking and writing, which takes milliseconds. */
const STALE_LOCK_MS = 10_000;

/**
 * Runs `work` while holding `daemon.pid.lock`, so that two daemons starting at the same moment do
 * not both see no daemon and both write their record. Creating a directory either succeeds or finds one.
 */
async function holdingLock<T>(pierHome: string, work: () => Promise<T>): Promise<T> {
  const lock = `${pidPath(pierHome)}.lock`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const since = await stat(lock).then(
        (found) => Date.now() - found.mtimeMs,
        () => 0,
      );
      if (since > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
      else if (attempt > STALE_LOCK_MS / 50) throw new Error(`${lock} has been held for too long. Remove it if no daemon is starting.`, { cause: error });
      else await sleep(50);
    }
  }
  try {
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

/**
 * Records this process as the home's daemon, and removes the record when it exits. Throws when
 * another daemon runs there. A record left by a daemon that died is taken over.
 */
export async function claimHome(pierHome: string): Promise<void> {
  await mkdir(pierHome, { recursive: true, mode: 0o700 });
  await holdingLock(pierHome, () => writeRecord(pierHome));
}

async function writeRecord(pierHome: string): Promise<void> {
  const other = await runningDaemon(pierHome);
  if (other !== undefined) {
    throw new Error(`Another daemon, process ${other}, runs on ${pierHome}. Stop it first; if none runs, remove ${pidPath(pierHome)}.`);
  }
  const startMark = await startMarkOf(process.pid);
  if (startMark === undefined) throw new Error("ps does not say when this process started.");
  const record: Recorded = { pid: process.pid, start_mark: startMark };
  const text = `${JSON.stringify(record)}\n`;
  await writeFile(pidPath(pierHome), text, { mode: 0o600 });
  process.on("exit", () => {
    try {
      if (readFileSync(pidPath(pierHome), "utf8") === text) unlinkSync(pidPath(pierHome));
    } catch {
      // Gone already.
    }
  });
}
