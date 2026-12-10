/**
 * When an agent is given a turn to tidy its memory: MEMORY.md, `notes/` and
 * `skills/` (docs/SESSION_MEMORY_CACHE.md §4).
 *
 * At most once in each interval, and only when the memory has changed since
 * the last tidy ended well. "Changed" compares git trees, not commits: a merge
 * that brought nothing new is no change. A tidy counts as given once it is
 * claimed, which is written down before the agent is handed the note, so that a
 * daemon that restarts meanwhile does not give it twice. Only a note the runtime
 * plainly refused is taken back. The tree to compare with is the one the tidy
 * turn itself left, so that what others changed after it counts next time.
 *
 * Kept in a file next to git's own, outside the agent's directory, and replaced
 * whole each time so that it is never half written.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** One week. */
export const MEMORY_TIDY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

export interface PeriodicTidyOptions {
  readonly stateFile: string;
  /** How long after a tidy was claimed the next may be. 0: never. */
  readonly intervalMs: number;
  readonly now?: () => number;
}

export interface PeriodicTidy {
  /**
   * Whether a tidy is due while what is recorded of the memory is `tree`: undefined when nothing is.
   * `first` when no tidy was ever claimed.
   */
  due(tree: string | undefined): Promise<{ readonly first: boolean } | undefined>;
  /** Records a tidy as claimed now. What it returns takes the claim back, as if it had never been made. */
  claim(): Promise<() => Promise<void>>;
  /** The tidy's turn ended well, and what it left is recorded as `tree`: changes are counted from there. */
  settle(tree: string): Promise<void>;
}

interface TidyState {
  /** When the latest tidy was claimed, in epoch milliseconds. */
  readonly claimedAt?: number;
  /** The tree that the latest tidy that ended well left. */
  readonly baseline?: string;
}

const readIfThere = (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

function parse(text: string): TidyState {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return {};
    const { claimedAt, baseline } = value as Record<string, unknown>;
    return {
      ...(typeof claimedAt === "number" && Number.isFinite(claimedAt) ? { claimedAt } : {}),
      ...(typeof baseline === "string" ? { baseline } : {}),
    };
  } catch {
    // Not what this file writes: as if no tidy had ended well, though one was claimed at some time.
    return {};
  }
}

export function createPeriodicTidy({ stateFile, intervalMs, now = Date.now }: PeriodicTidyOptions): PeriodicTidy {
  const load = async (): Promise<TidyState | undefined> => {
    const text = await readIfThere(stateFile);
    return text === undefined ? undefined : parse(text);
  };
  const save = async (state: TidyState | undefined): Promise<void> => {
    if (state === undefined) {
      await rm(stateFile, { force: true });
      return;
    }
    await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
    const next = `${stateFile}.next`;
    await writeFile(next, `${JSON.stringify(state)}\n`);
    await rename(next, stateFile);
  };

  return {
    async due(tree) {
      if (intervalMs <= 0 || tree === undefined) return undefined;
      const state = await load();
      if (state === undefined) return { first: true };
      if (state.claimedAt !== undefined && now() - state.claimedAt < intervalMs) return undefined;
      return tree === state.baseline ? undefined : { first: false };
    },

    async claim() {
      const before = await load();
      await save({ ...before, claimedAt: now() });
      return () => save(before);
    },

    async settle(tree) {
      await save({ ...(await load()), baseline: tree });
    },
  };
}
