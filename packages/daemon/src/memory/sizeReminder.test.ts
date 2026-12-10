import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { estimateTokens } from "@pier/shared/protocol";
import { createSizeReminder, type SizeReminder } from "./sizeReminder.ts";

const LIMIT = 100;
/** A MEMORY.md of this many estimated tokens. */
const memoryOf = (tokens: number): string => "abcd".repeat(tokens);

let root: string;
let memoryFile: string;
let stateFile: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pier-size-reminder-"));
  memoryFile = join(root, "agent", "MEMORY.md");
  stateFile = join(root, "state", "deep", "pier-size-reminder");
  await mkdir(join(root, "agent"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const reminder = (): SizeReminder => createSizeReminder({ memoryFile, stateFile, tokenLimit: LIMIT });
/** Whether a note is due now that the file has this many tokens, asked the way a session at rest asks. */
async function dueAt(tokens: number, asked: SizeReminder = reminder()): Promise<boolean> {
  await writeFile(memoryFile, memoryOf(tokens));
  return (await asked.take()) !== "";
}

describe("the note about the size of MEMORY.md", () => {
  it("is not due while a new session is shown all of the file, nor when there is no file", async () => {
    expect(estimateTokens(memoryOf(LIMIT))).toBe(LIMIT);

    expect(await reminder().take()).toBe("");
    expect(await dueAt(1)).toBe(false);
    expect(await dueAt(LIMIT)).toBe(false);
    // And nothing was counted as said: the first token over the limit is the first time.
    expect(await dueAt(LIMIT + 1)).toBe(true);
  });

  it("is due once when the file passes the limit, and names the file's size", async () => {
    const asked = reminder();
    await dueAt(LIMIT + 1, asked);
    await writeFile(memoryFile, memoryOf(LIMIT + 1));

    expect(await asked.take()).toBe("");
    await rm(stateFile);
    expect(await asked.take()).toMatch(new RegExp(`^<memory-reminder file="MEMORY\\.md" bytes="${4 * (LIMIT + 1)}" shown_bytes="\\d+">\\n`));
  });

  it("is due again only when the file has doubled since", async () => {
    expect(await dueAt(150)).toBe(true);
    expect(await dueAt(160)).toBe(false);
    expect(await dueAt(299)).toBe(false);
    expect(await dueAt(300)).toBe(true);
    // Doubled from 300 now, not from 150.
    expect(await dueAt(599)).toBe(false);
    expect(await dueAt(600)).toBe(true);
  });

  it("doubles from the smallest the file has been since the agent was told", async () => {
    expect(await dueAt(400)).toBe(true);
    // The agent cut it down, though not under the limit, and it grew back.
    expect(await dueAt(150)).toBe(false);
    expect(await dueAt(299)).toBe(false);
    expect(await dueAt(300)).toBe(true);
  });

  it("starts over once the file is back under the limit", async () => {
    expect(await dueAt(400)).toBe(true);
    expect(await dueAt(50)).toBe(false);

    expect(await dueAt(101)).toBe(true);
  });

  it("is remembered by a daemon that starts again, in a file outside the agent's directory", async () => {
    expect(await dueAt(150, reminder())).toBe(true);

    expect(await dueAt(200, reminder())).toBe(false);
    expect(await readFile(stateFile, "utf8")).toBe("150\n");
  });
});
