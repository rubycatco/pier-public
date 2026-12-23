/**
 * An agent that waits for its own command with `pier bg --wake`, end to end: the command, the daemon that watches it,
 * the server that says how it ended, and the turn that wakes the agent (T-1712).
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { eventsOf, type Turn, untilQuiet, untilTurns, wokenBy } from "./selfWakes.ts";
import { startStack, type AgentTurn, type Stack } from "./stack.ts";

let stack: Stack;
/** Where the command runs, and waits to be let go. */
let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "pier-bg-wake-"));
});
afterEach(async () => {
  await stack.close();
  await rm(work, { recursive: true, force: true });
});

/** An agent that does `first` in its first turn and nothing in later ones. */
async function agentThat(first: (agent: AgentTurn) => Promise<Turn["wake"]>): Promise<Turn[]> {
  const turns: Turn[] = [];
  stack = await startStack({
    agent: async (agent) => {
      const wake = turns.length === 0 ? await first(agent) : undefined;
      turns.push({ input: agent.turn.input, ...(wake === undefined ? {} : { wake }) });
    },
  });
  await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} run the checks`);
  await untilTurns(turns, 1);
  return turns;
}
const checks = (script: string) => ["bg", "check", "--cwd", work, "--wake", "rerun what failed", "--", "sh", "-c", script] as const;

describe("an agent that waits for its own command", () => {
  it("is woken once when it ends, with how it ended and what it wanted to do, and its log can be read there", async () => {
    const turns = await agentThat((agent) => agent.pier(...checks("while [ ! -e go ]; do sleep 0.05; done; echo 2 failed; exit 1")));
    expect(turns[0]?.wake?.stderr).toBe("");
    expect(turns[0]?.wake?.stdout).toContain("Pier wakes you here when it ends, with how it ended");
    await untilQuiet(stack);
    expect(turns).toHaveLength(1);

    await writeFile(join(work, "go"), "");
    await untilTurns(turns, 2);
    await untilQuiet(stack);
    expect(turns).toHaveLength(2);
    expect(wokenBy(turns[1])).toBe("Woken by: the end of your background process. Hops since a person's message: 1 of 4.");
    const [said, ...more] = await eventsOf(stack);
    expect(more).toEqual([]);
    expect(said).toMatch(/^is back, as it said, now that its background process check exited with code 1 after \d.* \(log: .+\/runs\/check\.[0-9a-f-]{36}\.log\): rerun what failed$/);
    expect(turns[1]?.input).toContain(said);
    expect(await readFile(/\(log: ([^)]+)\)/.exec(said ?? "")?.[1] ?? "", "utf8")).toBe("2 failed\n");
  }, 60_000);

  it("is woken once when it ends while the server is away, and by none it stopped", async () => {
    const turns = await agentThat(async (agent) => {
      await agent.pier("bg", "stopped", "--wake", "never", "--", "sleep", "60");
      expect((await agent.pier("bg", "list")).stdout).toMatch(/^stopped {2}pid \d+ {2}since \S+ {2}wakes you when it ends\n/);
      await agent.pier("bg", "stop", "stopped");
      return agent.pier(...checks("while [ ! -e go ]; do sleep 0.05; done; touch gone; exit 0"));
    });
    await untilQuiet(stack);
    await stack.restartServer(async () => {
      await writeFile(join(work, "go"), "");
      while (!(await readFile(join(work, "gone")).then(() => true, () => false))) await sleep(20);
    });
    await untilTurns(turns, 2);
    // A daemon that starts anew has nothing left to tell.
    await stack.restartDaemon();
    await untilQuiet(stack);
    expect(turns).toHaveLength(2);
    expect(await eventsOf(stack)).toEqual([expect.stringMatching(/^is back, as it said, now that its background process check exited with code 0 /)]);
  }, 60_000);
});
