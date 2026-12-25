/**
 * When an agent is told that its MEMORY.md has outgrown what a new session is
 * shown (docs/SESSION_MEMORY_CACHE.md §4).
 *
 * Once at each size worth saying: when the file first passes the limit, and
 * again only when it has doubled. Doubled from the size the agent was told at,
 * or from the smallest the file has been since: an agent that cut the file in
 * half and let it grow back is told again. A file brought back under the limit
 * starts over. The size to double from is kept in a file, so that a daemon that
 * restarts does not say it all again.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { estimateTokens } from "@pier/shared/protocol";

import { MEMORY_TOKEN_LIMIT, memoryReminderBlock } from "./memoryBlocks.ts";

export interface SizeReminderOptions {
  /** The agent's MEMORY.md. */
  readonly memoryFile: string;
  /** Where the size to double from is kept, in estimated tokens. Not in the agent's own directory. */
  readonly stateFile: string;
  readonly tokenLimit?: number;
}

export interface SizeReminder {
  /** Whether `take` would give a note now. Nothing counts as given. */
  due(): Promise<boolean>;
  /**
   * The note for the agent when one is due, which then counts as given; otherwise an empty string.
   * Call it only when the note will be handed over at once.
   */
  take(): Promise<string>;
}

const readIfThere = (path: string): Promise<string> =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });

export function createSizeReminder({ memoryFile, stateFile, tokenLimit = MEMORY_TOKEN_LIMIT }: SizeReminderOptions): SizeReminder {
  const look = async () => {
    const memory = await readIfThere(memoryFile);
    const tokens = estimateTokens(memory);
    const doublesFrom = Number.parseInt(await readIfThere(stateFile), 10);
    return { memory, tokens, doublesFrom, due: tokens > tokenLimit && (!Number.isFinite(doublesFrom) || tokens >= 2 * doublesFrom) };
  };
  return {
    due: async () => (await look()).due,

    async take() {
      const { memory, tokens, doublesFrom, due } = await look();
      if (tokens <= tokenLimit) {
        await rm(stateFile, { force: true });
        return "";
      }
      if (due || tokens < doublesFrom) {
        await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
        await writeFile(stateFile, `${tokens}\n`);
      }
      return due ? memoryReminderBlock(memory, memoryFile, tokenLimit) : "";
    },
  };
}
