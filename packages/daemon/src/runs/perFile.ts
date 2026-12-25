/**
 * What was made of a file, kept for as long as the file keeps its size and time, so that asking again about a Run
 * does not read its transcript again.
 */

import { stat } from "node:fs/promises";

/** How many files' results are remembered. */
const REMEMBERED = 5_000;

export interface PerFile<T> {
  /** What `make` made of the file as it is now, given its size; undefined when there is no such file. */
  of(file: string, make: (size: number) => Promise<T>): Promise<T | undefined>;
}

export function rememberPerFile<T>(limit: number = REMEMBERED): PerFile<T> {
  const remembered = new Map<string, { readonly size: number; readonly mtimeMs: number; readonly made: T }>();
  return {
    async of(file, make) {
      const now = await stat(file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      });
      if (now === undefined) return undefined;
      const kept = remembered.get(file);
      if (kept !== undefined && kept.size === now.size && kept.mtimeMs === now.mtimeMs) return kept.made;
      const made = await make(now.size);
      remembered.delete(file);
      remembered.set(file, { size: now.size, mtimeMs: now.mtimeMs, made });
      if (remembered.size > limit) remembered.delete(remembered.keys().next().value ?? "");
      return made;
    },
  };
}
