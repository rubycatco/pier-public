/**
 * Memory that was recorded here and never reached the server, given to it with no turn to wait for.
 *
 * A turn gives what it changed as it ends. When the server cannot be reached then, the next turn of the agent here
 * tries again; but the agent's next work may be on another computer, and what it learned here would stay here for good.
 * So every agent's memory is looked at whenever the server welcomes the daemon, and now and then in between. It goes
 * through the same `AgentMemory` its Runs use, one thing at a time, and says once what is in the way.
 */

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import type { AgentMemory } from "./agentMemory.ts";

/** How often it is looked for between two welcomes. */
export const GIVE_LEFT_BEHIND_MS = 10 * 60_000;

const GIT_SUFFIX = ".git";

export interface LeftBehindOptions {
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** The memory every Run of the agent uses, of its own directory. */
  readonly memoryOf: (handle: string, directory: string) => AgentMemory;
  readonly everyMs?: number | undefined;
}

export interface LeftBehind {
  /** Looks now; while a look is under way, that one is it. */
  look(): Promise<void>;
  /** No look begins any more. One under way is not waited for: a push cut short is given again by the next daemon. */
  close(): void;
}

export function giveLeftBehind({ pierHome, memoryOf, everyMs = GIVE_LEFT_BEHIND_MS }: LeftBehindOptions): LeftBehind {
  let closed = false;
  let looking: Promise<void> | undefined;

  const lookAtAll = async (): Promise<void> => {
    const kept = (await readdir(join(pierHome, "memory")).catch(() => [])).filter((name) => name.endsWith(GIT_SUFFIX));
    for (const name of kept) {
      if (closed) return;
      const handle = name.slice(0, -GIT_SUFFIX.length);
      const directory = join(pierHome, "agents", handle);
      // One after the other: many may wait for a server that was away, and it has just come back.
      // oxlint-disable-next-line no-await-in-loop
      const there = await stat(directory).then((found) => found.isDirectory(), () => false);
      // An agent's directory that someone removed is not made again for this.
      // oxlint-disable-next-line no-await-in-loop
      if (there) await memoryOf(handle, directory).giveRecorded();
    }
  };
  const look = (): Promise<void> => {
    if (closed) return Promise.resolve();
    looking ??= lookAtAll()
      .catch((error: unknown) => console.error("Giving the server what agents' memories hold failed:", error))
      .finally(() => {
        looking = undefined;
      });
    return looking;
  };

  const timer = setInterval(() => void look(), everyMs);
  timer.unref();
  return {
    look,
    close: () => {
      closed = true;
      clearInterval(timer);
    },
  };
}
