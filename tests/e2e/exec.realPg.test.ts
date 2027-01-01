/**
 * An agent that calls models with `pier exec`, end to end: the command, the server that chooses what they are given, the
 * daemon that finds the commit and passes on what they wrote, the one card, and the turn it wakes (T-2544). Only the models
 * and their sandbox are not there: `answer` writes what one would have.
 */

import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { noSpending, writeHostFile, type ExecJob } from "../../packages/daemon/src/execs/execJob.ts";
import { execPlace } from "../../packages/daemon/src/execs/execPlace.ts";
import { repository } from "../../packages/daemon/src/execs/testing.ts";
import type { RuntimeKind } from "../../packages/daemon/src/runtime/runtimeSession.ts";
import { TASK_REPOS_FILE } from "../../packages/daemon/src/workspaces/taskRepos.ts";
import { type Turn, untilQuiet, untilTurns, wokenBy } from "./selfWakes.ts";
import { eventually, startStack, type AgentTurn, type Finished, type Stack } from "./stack.ts";

const [HIGH, MAX] = ["claude-opus-5.6-high", "claude-opus-5.6-max"] as const;

let stack: Stack;
afterEach(() => stack.close());

/** An agent in a thread that does `first` in its first turn and nothing in later ones, on a computer with a repository `webapp`. */
async function agentThat(first: (agent: AgentTurn) => Promise<Finished>) {
  const turns: Turn[] = [];
  const jobs: ExecJob[] = [];
  stack = await startStack({
    agent: async (agent) => {
      const wake = turns.length === 0 ? await first(agent) : undefined;
      turns.push({ input: agent.turn.input, ...(wake === undefined ? {} : { wake }) });
    },
    catalog: { status: "ok", models: [{ id: "opus", display_name: "Opus 5.6", default: true, effort_levels: ["high", "max"] }] },
    daemon: { execs: { runtimes: async () => new Set<RuntimeKind>(["claude"]), launch: (job) => void jobs.push(job), alive: async () => true, lookMs: 20 } },
  });
  const webapp = join(stack.pierHome, "webapp");
  const commit = await repository(webapp);
  await writeFile(join(stack.pierHome, TASK_REPOS_FILE), JSON.stringify({ webapp }));
  await stack.restartDaemon();
  await eventually(async () => ((await stack.asOwner("runners")).stdout.includes("webapp") ? true : undefined), "the computer to say what it has");
  await stack.asOwner("send", stack.channel, "The page has to reconnect by itself.");
  await stack.asOwner("send", `${stack.channel}:1`, `@${stack.workspace.agent.handle} is it right?`);
  await untilTurns(turns, 1);
  return { turns, jobs, commit };
}
const answer = (job: ExecJob | undefined, output: string) => {
  if (job === undefined) throw new Error("It was not called.");
  return writeHostFile(execPlace(job.pierHome, job.id), "answer", { outcome: "completed", output, ...noSpending() });
};

describe("an agent that calls models", () => {
  it("is woken once, by the reports of all of them, though its daemon was replaced meanwhile", async () => {
    let names = "";
    const { turns, jobs, commit } = await agentThat(async (agent) => {
      names = (await agent.pier("exec")).stdout;
      return agent.pier("exec", HIGH, MAX, "Does a reconnect lose drafts?", "--repo", "webapp");
    });
    expect(names).toContain(HIGH);
    expect(turns[0]?.wake?.stderr).toBe("");
    expect(turns[0]?.wake?.stdout).toContain(`Called ${HIGH} and ${MAX} on `);
    expect(turns[0]?.wake?.stdout).toContain(`acme/webapp at ${commit.slice(0, 12)}`);
    await eventually(async () => (jobs.length === 2 ? true : undefined), "both to be started");
    for (const job of jobs) {
      expect(job.prompt).toContain("Does a reconnect lose drafts?");
      expect(job.prompt).toContain("The page has to reconnect by itself.");
    }

    await answer(jobs.find((job) => job.effort === "high"), "Ready: nothing has to change.");
    await stack.restartDaemon();
    await untilQuiet(stack);
    expect(turns).toHaveLength(1);
    await answer(jobs.find((job) => job.effort === "max"), "Not ready: hub.ts:41 sends a draft twice.");
    await untilTurns(turns, 2);
    await untilQuiet(stack);
    expect(turns).toHaveLength(2);
    expect(wokenBy(turns[1])).toBe("Woken by: the reports of the executors you called. Hops since a person's message: 1 of 4.");
    const card = (turns[1]?.input ?? "").replaceAll(/^ {2}│ /gm, "");
    expect(card).toMatch(new RegExp(`^## ${HIGH}: reported, .+\\n\\nReady: nothing has to change\\.$`, "m"));
    expect(card).toMatch(new RegExp(`^## ${MAX}: reported, .+\\n\\nNot ready: hub\\.ts:41 sends a draft twice\\.$`, "m"));
    // The line of the call, and the one card.
    const thread = (await stack.asOwner("read", `${stack.channel}:1`)).stdout;
    expect(thread.match(/ \(event\) /g)).toHaveLength(2);
  }, 60_000);

  it("is woken by none it called off", async () => {
    let stopped: Finished | undefined;
    const { turns, jobs } = await agentThat(async (agent) => {
      const called = await agent.pier("exec", HIGH, "Is it right?", "--repo", "webapp");
      stopped = await agent.pier("exec", "--stop", /--stop (\S+) calls it off/.exec(called.stdout)?.[1] ?? "");
      return called;
    });
    expect(stopped?.stderr).toBe("");
    expect(stopped?.stdout).toMatch(/^Called off #\S+: 1 executor was still at work\. Nothing of it wakes you any more\.\n$/);
    for (const job of jobs) await answer(job, "Too late.");
    await untilQuiet(stack);
    expect(turns).toHaveLength(1);
  }, 60_000);
});
