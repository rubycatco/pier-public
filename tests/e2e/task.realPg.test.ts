/**
 * A Task from the message that asked for it to its conclusion back in that
 * conversation, with nothing faked but the model: the agent is given the Task
 * in a Run of its own, asks a person, is answered, and closes it, all through
 * the built `pier` command.
 */

import { existsSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import type { MessageDto, ReadMessagesResponse, TaskDto } from "../../packages/shared/src/protocol/index.ts";
import { messagesOf, runsOf } from "../../packages/server/src/db/testing.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

const allRuns = () => runsOf(stack.database.db);
const shown = async (ref: string) =>
  (JSON.parse((await stack.asOwner("task", "show", ref, "--json")).stdout) as { task: Pick<TaskDto, "status" | "assignee" | "result"> }).task;
const untilStatus = (ref: string, status: string) =>
  eventually(async () => ((await shown(ref)).status === status ? true : undefined), `${ref} to be ${status}`);

describe("a Task given to an agent", () => {
  it("is worked on in a Run of its own: claimed, asked about, answered, closed, and reported where it came from", async () => {
    const inputs: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        const { input } = agent.turn;
        inputs.push(input);
        const ref = /<pier-(?:task ref|messages conversation)="(T-\d+)"/.exec(input)?.[1];
        if (ref === undefined) return;
        if (input.includes("<pier-task")) {
          await agent.pier("task", "claim", ref);
          await agent.pier("task", "block", ref, "--reason", "Which branch should it go to?");
        } else if (input.includes("main it is")) {
          await agent.pier("task", "claim", ref);
          await agent.pier("task", "done", ref, "Fixed", "on", "main.");
          await agent.say(ref, "Closed. The fix is on main.");
        }
      },
    });
    const { workspace, channel } = stack;
    const agentHandle = workspace.agent.handle;

    await stack.asOwner("send", channel, "the build is red again");
    const created = await stack.asOwner("task", "create", "Fix the build", "--from-msg", `${channel}:1`, "--assign", `@${agentHandle}`);
    const ref = /^Created (T-\d+)/m.exec(created.stdout)?.[1] ?? "";
    expect([created.code, created.stderr]).toEqual([0, ""]);

    // Given the Task, the agent starts it and asks. The question is put where the Task was asked for.
    await untilStatus(ref, "waiting");
    const [run] = await allRuns();
    expect(await allRuns()).toHaveLength(1);
    expect(run?.taskId).toMatch(/\S/);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain(`<pier-task ref="${ref}" status="todo" assignee="@${agentHandle}" home="${channel}">`);
    expect(inputs[0]).toContain(`From message [1] in ${channel} by @${workspace.owner.handle}:\n  │ the build is red again`);
    expect(inputs[0]).not.toContain("Waiting on you elsewhere");
    const channelProjections = async () =>
      (await messagesOf(stack.database.db, workspace.channelId)).filter((message) => message.kind === "projection");
    const reports = async () => {
      const read = await stack.asOwner("read", `${channel}:1`, "--json");
      if (read.code !== 0) return [];
      const parsed = JSON.parse(read.stdout) as ReadMessagesResponse;
      return parsed.messages
        .filter((message: MessageDto) => message.kind === "projection")
        .map((message: MessageDto) => [message.sender_handle, message.content]);
    };
    expect(await channelProjections()).toEqual([]);
    // Its number was in the thread from the moment it was made, written there by whoever made it.
    const made = [workspace.owner.handle, `${ref} was created for @${agentHandle}: Fix the build`];
    expect(await reports()).toEqual([
      made,
      [agentHandle, `${ref} waits for a person's answer: Fix the build\nWhich branch should it go to?\nIts conversation is ${ref}.`],
    ]);
    // The owner asked for it, so the question is in their inbox, under the Task's name.
    await eventually(async () => ((await allRuns())[0]?.status === "idle" ? true : undefined), "the Run to rest");
    expect((await stack.asOwner("inbox")).stdout).toContain(ref);

    // The answer, said in the Task's conversation, is the same Run's next turn.
    await stack.asOwner("send", ref, "main it is");
    await untilStatus(ref, "done");
    await eventually(async () => ((await allRuns())[0]?.status === "stopped" ? true : undefined), "the Task's Run to end");

    expect(await allRuns()).toHaveLength(1);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain("  │ main it is");
    expect(inputs[1]).not.toContain("<pier-task");
    expect(await reports()).toEqual([
      made,
      [agentHandle, `${ref} waits for a person's answer: Fix the build\nWhich branch should it go to?\nIts conversation is ${ref}.`],
      [agentHandle, `${ref} is done: Fix the build\nFixed on main.`],
    ]);
    const workroom = (await messagesOf(stack.database.db, run?.targetConversationId ?? "")).map((message) => [message.kind, message.content]);
    expect(workroom).toEqual([
      ["event", `Created this Task for @${agentHandle}: Fix the build`],
      ["event", "todo → in progress"],
      ["event", `in progress → waiting; waits for a person's answer from @${stack.workspace.owner.handle}: Which branch should it go to?`],
      ["chat", "main it is"],
      ["event", "waiting → in progress"],
      ["event", "in progress → done; result: Fixed on main."],
      ["chat", "Closed. The fix is on main."],
    ]);
    // Nothing is left to wake anyone for.
    for (let pass = 0; pass < 3; pass += 1) await stack.server.orchestrator.reconcile();
    expect(inputs).toHaveLength(2);
  });

  it("is taken out of the agent's hands by a person: its Run is stopped on the agent's machine, and nothing it tries then counts", async () => {
    let stateDirectory: string | undefined;
    let late: "accepted" | "refused" | undefined;
    const { promise: taken, resolve: release } = Promise.withResolvers<void>();
    stack = await startStack({
      agent: async (agent) => {
        const ref = /<pier-task ref="(T-\d+)"/.exec(agent.turn.input)?.[1];
        if (ref === undefined) return;
        stateDirectory = agent.turn.options.env?.PIER_STATE_DIR ?? undefined;
        await agent.pier("task", "claim", ref);
        await taken;
        // Its `pier` is gone with the Run, or answers that the Run is over.
        late = await agent.pier("task", "done", ref, "too late").then(
          (finished) => (finished.code === 0 ? "accepted" : "refused"),
          () => "refused",
        );
      },
    });
    const { workspace } = stack;

    const created = await stack.asOwner("task", "create", "Fix the build", "--assign", `@${workspace.agent.handle}`);
    const ref = /^Created (T-\d+)/m.exec(created.stdout)?.[1] ?? "";
    await untilStatus(ref, "in_progress");

    expect((await stack.asOwner("task", "update", ref, "--status", "canceled", "--result", "Not needed after all.")).code).toBe(0);
    expect((await allRuns())[0]?.status).toBe("fenced");
    // The agent is doing nothing that would bring the news to its machine: the server sends it.
    await eventually(async () => (stateDirectory !== undefined && !existsSync(stateDirectory) ? true : undefined), "the daemon to clear the Run away");
    release();

    await eventually(async () => late, "the agent's late request to be answered");
    expect(late).toBe("refused");
    expect(await shown(ref)).toMatchObject({ status: "canceled", assignee: workspace.agent.handle, result: { summary: "Not needed after all." } });
  });
});
