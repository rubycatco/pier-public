/** Test support shared by the daemon's tests. Not for production code. */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The `Authorization` that a command of the Run with this environment signs in to the proxy with, as `pier` reads it. */
export const authorizationOf = (env: Readonly<Record<string, string | null | undefined>> | undefined): string =>
  readFileSync(join(env?.PIER_STATE_DIR ?? "", "authorization"), "utf8").trim().replace(/^Authorization: /, "");

export interface Changes {
  /** Call after anything a waiting test may be looking for has changed. */
  notify(): void;
  /** Resolves once `holds()` is true, checking again after each `notify`. */
  until(holds: () => boolean): Promise<void>;
}

export function changes(): Changes {
  const waiting = new Set<() => void>();
  return {
    notify() {
      for (const wake of waiting) wake();
    },
    async until(holds) {
      while (!holds()) {
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            waiting.delete(wake);
            resolve();
          };
          waiting.add(wake);
        });
      }
    },
  };
}
