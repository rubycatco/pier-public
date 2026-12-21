/**
 * What a Run is given before it does anything, in four situations that start most Runs (T-1184): the system prompt
 * and the first input, as the runtime gets them. Text cut from the system prompt is not to come back where every Run
 * gets it anyway, in what the server or the daemon puts around a delivery, so each total is capped here at what it
 * is. Whatever makes one longer has to raise its number in this file, in the same diff.
 *
 * Only what Pier writes varies here: the messages, the brief, the memory and the guide are the same every time, and
 * the handles, the channel's name and the agent's directory, which the test harness makes at random, are written as
 * fixed names before anything is measured.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { PrStatusDto } from "../../packages/shared/src/protocol/index.ts";
import { createActor, runsOf, taskIdOf } from "../../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import { recordPrResults } from "../../packages/server/src/tasks/prWatch.ts";
import { cliEntry, eventually, runCommand, startStack, type Stack } from "./stack.ts";

/**
 * The system prompt and the first input of each, in bytes, as measured after T-1184's second step told only a Task's
 * session how to work on a Task: the system prompt is 5,072 bytes here, and 7,140 in a Task's session. Before the first
 * step, 8,763, 8,946, 9,337 and 8,433; after it, 7,964, 8,147, 8,538 and 7,634. T-1386 added 214 bytes to each for
 * `pier consult`, approved by the owner (T-1386:11). Lower a number when it shrinks; raise one only with a reason in the
 * pull request.
 */
const CAPS = {
  /** The owner names the agent in a channel. */
  mention: 5_949,
  /** The owner gives the agent a new Task. */
  newTask: 8_200,
  /** Another agent's Task asks it, with `--for`. */
  asked: 6_523,
  /** The checks on its Task's pull request pass. */
  prResult: 7_687,
} as const;
type Situation = keyof typeof CAPS;

const SHA = "a".repeat(40);
const RELEASE: RuntimeRelease = {
  build: { version: "v1.0.0", commit: SHA, built_at: "2026-12-07T08:00:00.000Z" },
  previous_commit: null,
  added_pr_count: 0,
  pull_requests: [],
  checkpoints: {},
};

interface Given {
  readonly system: string;
  readonly input: string;
  readonly cwd: string;
}

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

describe("what a Run is given first", () => {
  it("is no longer, system prompt and first input together, than it was when last measured, in four situations", async () => {
    const given: Given[] = [];
    stack = await startStack({
      agent: async (agent) => {
        const { turn } = agent;
        given.push({ system: turn.options.appendSystemPrompt ?? "", input: turn.input, cwd: turn.options.cwd ?? "" });
        if (turn.input.includes("remember this")) await writeFile(join(turn.options.cwd ?? "", "MEMORY.md"), "- Deploys go out on Tuesdays.\n");
        const task = /<pier-task ref="(T-\d+)" status="todo"/.exec(turn.input)?.[1];
        if (task !== undefined) await agent.pier("task", "claim", task);
      },
      release: RELEASE,
      // Each situation starts a Run of its own: one at rest ends soon.
      daemon: { buildSha: SHA, idleLimitMs: 300 },
    });
    const { channel, workspace } = stack;
    const agent = `@${workspace.agent.handle}`;
    /** The input the agent was given n-th, once its Run has ended. */
    const nth = async (n: number): Promise<Given> => {
      await eventually(
        async () => {
          const live = (await runsOf(stack.database.db)).filter((run) => run.status === "starting" || run.status === "running" || run.status === "idle");
          return given.length >= n && live.length === 0 ? true : undefined;
        },
        `input ${n}, and every Run ended`,
        20_000,
      );
      expect(given).toHaveLength(n);
      return given[n - 1]!;
    };
    const scratch = await mkdtemp(join(tmpdir(), "pier-first-input-"));

    // The channel has a guide, and the agent a memory, and its daemon knows which Pier it works with.
    await writeFile(join(scratch, "rules.md"), "# Rules\n\n- Reply in the thread.\n");
    const doc = /D-\d+/.exec((await stack.asOwner("doc", "create", "Rules", "--home", channel, "--file", join(scratch, "rules.md"))).stdout)?.[0] ?? "";
    expect((await stack.asOwner("guide", channel, doc)).code).toBe(0);
    await stack.asOwner("send", agent, "--force", "Please remember this: deploys go out on Tuesdays.");
    await nth(1);

    await stack.asOwner("send", channel, "--force", `${agent} where does the deploy stand?`);
    const mention = await nth(2);

    await writeFile(join(scratch, "brief.md"), "Add a retry to the importer. The importer is in src/import.ts.\n");
    const created = await stack.asOwner("task", "create", "Retry the importer", "--assign", agent, "--brief", join(scratch, "brief.md"), "--home", channel);
    expect(created.code, created.stderr).toBe(0);
    const ref = /^Created (T-\d+)/m.exec(created.stdout)?.[1] ?? "";
    const newTask = await nth(3);

    const planner = await stack.database.db.transaction((tx) => createActor(tx, "agent"));
    const asPlanner = (...args: string[]) =>
      runCommand(process.execPath, [cliEntry, ...args], { PATH: process.env.PATH, HOME: scratch, PIER_TOKEN: planner.token, PIER_URL: stack.server.url });
    const plan = /^Created (T-\d+)/m.exec((await stack.asOwner("task", "create", "Plan the queue", "--assign", `@${planner.handle}`, "--home", channel)).stdout)?.[1] ?? "";
    expect((await asPlanner("task", "claim", plan)).code).toBe(0);
    const asked = await asPlanner("task", "block", plan, "--for", agent, "--reason", "Count by runner or by model?");
    expect(asked.code, asked.stderr).toBe(0);
    const askedFirst = await nth(4);

    // The Task's Run has ended: what the checks came to starts the next one, which goes on with the Task's session.
    const pr: PrStatusDto = {
      repo: "example/app",
      number: 48,
      url: "https://github.com/example/app/pull/48",
      state: "open",
      head: "b".repeat(40),
      checks: { signature: "pass", total: 3, failed: [] },
    };
    await recordPrResults(stack.database.db, { taskId: await taskIdOf(stack.database.db, Number(ref.slice(2))), prs: [pr], askedAt: new Date(), wakeDepthLimit: 4 });
    const prResult = await nth(5);

    // What is measured is there: what the daemon puts above a new session's first input, and what the server says.
    for (const [situation, { input }] of Object.entries({ mention, newTask, asked: askedFirst })) {
      expect(input, situation).toMatch(/^<memory-index [^\n]*>\n- Deploys go out on Tuesdays\.\n<\/memory-index>\n\n<pier-version>\n/);
      expect(input, situation).toContain(`<channel-guide channel="${channel}" doc="${doc}"`);
    }
    expect(mention.input).toContain("Woken by: a mention.");
    expect(newTask.input).toContain(`<pier-task ref="${ref}" status="todo"`);
    expect(newTask.input).toContain("Add a retry to the importer.");
    expect(askedFirst.input).toContain(`<pier-task ref="${plan}" status="waiting"`);
    expect(askedFirst.input).toContain(`You are asked. Answer with: pier task answer ${plan} "..."`);
    expect(prResult.input).toMatch(new RegExp(`^<pier-task ref="${ref}" status="in_progress"`));
    expect(prResult.input).toContain("example/app#48: checks pass at bbbbbbb (3/3).");
    // Only the Runs for the agent's own Task are told how to work on one: a Run asked by another's Task is not.
    const taskPart = "This session works on one Task of yours";
    expect(newTask.system).toContain(taskPart);
    expect(prResult.system).toContain(taskPart);
    expect(mention.system).not.toContain(taskPart);
    expect(askedFirst.system).not.toContain(taskPart);

    const fixed = (text: string, cwd: string): string =>
      text
        .replaceAll(cwd, "/home/me/.pier/agents/agent")
        .replaceAll(workspace.agent.handle, "agent")
        .replaceAll(planner.handle, "planner")
        .replaceAll(workspace.owner.handle, "owner")
        .replaceAll(workspace.channelName, "general")
        .replaceAll(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "2026-12-18 12:00 UTC");
    const first: Record<Situation, Given> = { mention, newTask, asked: askedFirst, prResult };
    const size = ({ system, input, cwd }: Given): number => Buffer.byteLength(fixed(system, cwd)) + Buffer.byteLength(fixed(input, cwd));
    if (process.env.FIRST_INPUT_DUMP !== undefined) {
      const shown = Object.entries(first).map(([situation, one]) => `===== ${situation} ${size(one)} (system prompt ${Buffer.byteLength(fixed(one.system, one.cwd))})\n${fixed(one.input, one.cwd)}\n`);
      await writeFile(process.env.FIRST_INPUT_DUMP, shown.join(""));
    }
    for (const situation of Object.keys(CAPS) as Situation[]) {
      expect.soft(size(first[situation]), `${situation}: the system prompt and the first input, in bytes`).toBeLessThanOrEqual(CAPS[situation]);
    }
  }, 60_000);
});
