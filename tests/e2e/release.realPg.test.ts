/**
 * What an agent's session is told of Pier's versions, from the server's `/api/version` and `/api/changelog` to the
 * input its runtime is given, across a deployment: nothing faked but the model.
 */

import { afterEach, describe, expect, it } from "vitest";

import { closeWithMergedPrs, messagesOf, runsOf, sayPrResult, watchFromStart } from "../../packages/server/src/db/testing.ts";
import type { RuntimeRelease } from "../../packages/server/src/release.ts";
import type { InboxResponse, TaskDto, VersionReport } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const PR1 = "1".repeat(40);
const PR2 = "2".repeat(40);
const PR3 = "3".repeat(40);

const atA: RuntimeRelease = {
  build: { version: "v1.0.0", commit: A, built_at: "2026-12-07T08:00:00.000Z" },
  previous_commit: null,
  added_pr_count: 1,
  pull_requests: [{ number: 1, commit: PR1, notes: [{ text: "Tasks.", audience: "agent" }] }],
  checkpoints: {},
};
/** Deployed after A: two more pull requests, one with a change for agents. */
const atB: RuntimeRelease = {
  build: { version: "v1.1.0", commit: B, built_at: "2026-12-07T09:00:00.000Z" },
  previous_commit: A,
  added_pr_count: 2,
  pull_requests: [
    ...atA.pull_requests,
    { number: 2, commit: PR2, notes: [{ text: "`pier wake --in` sets a wake.", audience: "agent" }] },
    { number: 3, commit: PR3, notes: [{ text: "A sidebar shows the version." }] },
  ],
  checkpoints: { [A]: 1 },
};

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

/** The inputs that open with one of Pier's version blocks. Nothing waits for the server, so which input it is varies. */
const told = (inputs: readonly string[]): string[] => inputs.filter((input) => input.startsWith("<pier-version"));

const untilGiven = (inputs: readonly string[], count: number) =>
  eventually(async () => {
    const atWork = (await runsOf(stack.database.db)).filter((run) => run.status === "starting" || run.status === "running");
    return inputs.length >= count && atWork.length === 0 ? true : undefined;
  }, `${count} inputs, and every Run at rest`);

describe("the versions of Pier an agent's session is told", () => {
  it("are told once, and after a deployment what changed for agents, asked of the server as the Run", async () => {
    const inputs: string[] = [];
    // The daemon was built from the deployment before: the server's later changes may not work with its CLI.
    stack = await startStack({ agent: (agent) => void inputs.push(agent.turn.input), release: atA, daemon: { buildSha: A } });
    const { channel, workspace } = stack;
    await eventually(async () => (stack.daemon.connected ? true : undefined), "the daemon to connect");

    const send = async (count: number): Promise<void> => {
      for (let sent = 0; sent < count; sent += 1) {
        await stack.asOwner("send", channel, `@${workspace.agent.handle} message ${inputs.length + 1}`);
        await untilGiven(inputs, inputs.length + 1);
      }
    };
    await send(3);
    const beforeDeployment = inputs.length;
    await stack.restartServer(async () => {}, atB);
    await eventually(async () => (stack.daemon.connected ? true : undefined), "the daemon to connect again");
    await send(3);

    expect(told(inputs.slice(0, beforeDeployment))).toHaveLength(1);
    expect(told(inputs.slice(0, beforeDeployment))[0]).toMatch(
      /^<pier-version>\nPier server v1\.0\.0 \(aaaaaaa\) · daemon and CLI test \(aaaaaaa\)\n<\/pier-version>\n\nWoken by: a mention\./,
    );
    expect(told(inputs.slice(beforeDeployment))).toHaveLength(1);
    expect(told(inputs.slice(beforeDeployment))[0]).toMatch(
      new RegExp(
        [
          '^<pier-version-update continuous="true" complete="true">',
          "Pier server v1\\.1\\.0 \\(bbbbbbb\\) · daemon and CLI test \\(aaaaaaa\\)",
          "Before: Pier server v1\\.0\\.0 \\(aaaaaaa\\) · daemon and CLI test \\(aaaaaaa\\)",
          "Changes for agents since then, newest first, as their pull requests describe them:",
          "\\[#2\\]",
          "  │ `pier wake --in` sets a wake\\.",
          "This daemon and its CLI were built from an earlier deployment of the server: [^\\n]*",
          "</pier-version-update>",
          "",
          "Woken by: a mention\\.",
        ].join("\\n"),
      ),
    );
    // One session all along.
    expect(new Set((await runsOf(stack.database.db)).map((run) => run.runtimeSessionId)).size).toBe(1);
  }, 30_000);

  it("say once that a Run's daemon is from an earlier deployment, and pier --version there says the same", async () => {
    const inputs: string[] = [];
    let report: VersionReport | undefined;
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const asked = await agent.pier("--version", "--json");
        report = JSON.parse(asked.stdout) as VersionReport;
      },
      release: atB,
      daemon: { buildSha: A },
    });
    await eventually(async () => (stack.daemon.connected ? true : undefined), "the daemon to connect");

    for (let sent = 1; sent <= 3; sent += 1) {
      await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} message ${sent}`);
      await untilGiven(inputs, sent);
    }

    expect(told(inputs)).toHaveLength(1);
    expect(told(inputs)[0]).toMatch(
      /^<pier-version>\nPier server v1\.1\.0 \(bbbbbbb\) · daemon and CLI test \(aaaaaaa\)\nThis daemon and its CLI were built from an earlier deployment of the server: [^\n]*\n<\/pier-version>\n\n/,
    );
    expect(report?.daemon).toEqual({ version: "test", sha: A, source: "run" });
    expect(report?.server).toMatchObject({ version: "v1.1.0", commit: B });
    expect(report?.notes).toEqual([
      "The daemon was built from an earlier deployment of the server: commands among the server's changes since then may not work here yet.",
    ]);
  }, 30_000);
});

const unreadIn = (entries: InboxResponse["entries"], id: string): number => entries.find((entry) => entry.conversation.id === id)?.unread ?? 0;

describe("a deployment", () => {
  it("says in each Task and Home what went live, as Pier server, news for the owner, waking no agent", async () => {
    const inputs: string[] = [];
    stack = await startStack({ agent: (agent) => void inputs.push(agent.turn.input), release: atA });
    const { workspace, database } = stack;
    const db = database.db;
    // The agent watches the channel, where a person's new topic would wake it.
    await watchFromStart(db, workspace.channelId, workspace.agentId);
    const make = async (home: string, number: number) => {
      const made = await stack.asOwner("task", "create", `Work for #${number}`, "--home", home, "--json");
      const task = (JSON.parse(made.stdout) as { task: TaskDto }).task;
      await closeWithMergedPrs(db, Number(task.ref.slice(2)), [
        { repo: "rubycatco/pier", number, url: `https://github.com/rubycatco/pier/pull/${number}`, merge_commit: String(number).repeat(40) },
      ]);
      return task;
    };
    const inChannel = await make(stack.channel, 2);
    const inDm = await make(`@${workspace.agent.handle}`, 3);
    const inbox = async () =>
      (await (await fetch(`${stack.server.url}/api/inbox`, { headers: { authorization: `Bearer ${workspace.owner.token}` } })).json()) as InboxResponse;
    const before = await inbox();

    await stack.restartServer(async () => {}, { ...atB, repo: "rubycatco/pier" });
    await eventually(async () => ((await messagesOf(db, workspace.channelId)).length > 0 ? true : undefined), "the summary in the channel");

    // Before reading anything: reading moves the read cursor.
    const after = await inbox();
    expect(unreadIn(after.entries, workspace.channelId)).toBe(unreadIn(before.entries, workspace.channelId) + 1);
    for (const task of [inChannel, inDm]) {
      expect(unreadIn(after.entries, task.workroom_conversation_id)).toBe(unreadIn(before.entries, task.workroom_conversation_id));
    }
    const read = await stack.asOwner("read", stack.channel);
    expect(read.stdout).toMatch(new RegExp(`\\[1\\] Pier server \\(event\\)[^\\n]*\\n  │ is live at v1\\.1\\.0 \\(bbbbbbb\\), with 2 new pull requests\\. From Tasks here: ${inChannel.ref} \\(PR #2\\)\\.`));
    const dm = await stack.asOwner("read", `@${workspace.agent.handle}`);
    expect(dm.stdout).toContain(`Pier server (event)`);
    expect(dm.stdout).toContain(`From Tasks here: ${inDm.ref} (PR #3).`);
    const workroom = await stack.asOwner("read", inChannel.ref);
    expect(workroom.stdout).toContain("Pier server (event)");
    expect(workroom.stdout).toContain("is live at v1.1.0 (bbbbbbb), with PR #2 of this Task.");

    // A moment for a wake to have shown, had there been one.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(inputs).toEqual([]);
    expect(await runsOf(db)).toEqual([]);
  }, 30_000);

  it("wakes the agent of a Task still open whose pull request went live with it", async () => {
    const inputs: string[] = [];
    stack = await startStack({ agent: (agent) => void inputs.push(agent.turn.input), release: atA });
    const { workspace, database } = stack;
    const made = await stack.asOwner("task", "create", "Work for #2", "--home", stack.channel, "--assign", `@${workspace.agent.handle}`, "--json");
    const { task } = JSON.parse(made.stdout) as { task: TaskDto };
    await untilGiven(inputs, 1);
    await sayPrResult(database.db, Number(task.ref.slice(2)), "rubycatco/pier#2", `merged:${PR2}`, "f".repeat(40), "rubycatco/pier#2 merged as 2222222.");

    await stack.restartServer(async () => {}, { ...atB, repo: "rubycatco/pier" });
    await untilGiven(inputs, 2);
    expect(inputs[1]).toContain("Woken by: your Task.");
    expect(inputs[1]).toContain("is live at v1.1.0 (bbbbbbb), with PR #2 of this Task.");
  }, 30_000);
});
