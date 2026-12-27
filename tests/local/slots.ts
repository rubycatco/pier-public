// One lock per local suite, shared by every worktree and agent of the same OS user.
// Only the Vitest coordinator opens it. SQLite releases it even on SIGKILL. PID
// files are just labels, so stale or reused PIDs can never hold up the queue.
import { appendFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";

export function localDirectory(): string {
  // TMPDIR differs between agents and commands launched by the daemon on macOS.
  const uid = process.getuid?.();
  const path = uid === undefined ? join(tmpdir(), "pier-tests") : join("/var/tmp", `pier-tests-${uid}`);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))) {
    throw new Error(`Expected a private directory owned by this user at ${path}`);
  }
  return path;
}

export function record(directory: string, event: object): void {
  appendFileSync(join(directory, "runs.jsonl"), JSON.stringify({ at: new Date(), ...event }) + "\n");
}

const slots = [1, 2];

function tryLock(path: string, probe: boolean): DatabaseSync | undefined {
  // Reserve the single writer. Let a concurrent probe finish before announcing
  // a wait. A probe only checks occupancy and never waits for a busy slot.
  const db = new DatabaseSync(path, { timeout: probe ? 0 : 40 });
  try {
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) return undefined; // SQLITE_BUSY
    throw error;
  }
}

function holder(path: string): string {
  try {
    return readFileSync(path + ".owner", "utf8") || "starting";
  } catch {
    return "starting";
  }
}

/** Take a slot, or just note the other runs for a single-worker rerun. */
export async function enter(directory: string, label: string, rerun: boolean, id?: string) {
  const start = Date.now();
  let nextNotice = start;
  for (;;) {
    const occupied: string[] = [];
    let lock: DatabaseSync | undefined;
    for (const slot of slots) {
      const path = join(directory, `slot-${slot}`);
      const db = tryLock(path, rerun || !!lock);
      if (!db) occupied.push(holder(path));
      else if (rerun || lock) db.close();
      else {
        lock = db;
        const owner = `${label} (PID ${process.pid})`;
        writeFileSync(path + ".owner", owner);
        occupied.push(owner);
      }
    }
    const now = Date.now();
    if (rerun || lock) {
      const waitMs = nextNotice === start ? 0 : now - start;
      const load = loadavg();
      if (!rerun) record(directory, { event: "start", id, label, pid: process.pid, waitMs, load, occupied });
      return { waitMs, load, occupied, leave: () => lock?.close() };
    }
    if (now >= nextNotice) {
      console.error(`Waiting ${Math.floor((now - start) / 1000)}s for a Pier test slot. Running: ${occupied.join(", ")}.`);
      nextNotice = now + 30_000;
    }
    // Wake at slightly different times when several runs are waiting.
    // oxlint-disable-next-line no-await-in-loop
    await delay(900 + Math.random() * 200);
  }
}
