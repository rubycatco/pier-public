/**
 * From a person's message to an agent's reply and back to rest, with nothing
 * faked but the model: real Postgres, the server on a socket, the daemon over
 * a real WebSocket, its loopback proxy, and the built `pier` command run by
 * the agent as a child process.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  actorRow,
  createActor,
  joinConversation,
  messagesOf,
  readStatesOf,
  runsOf,
} from "../../packages/server/src/db/testing.ts";
import { sendMessage } from "../../packages/server/src/messages/sendMessage.ts";
import type { TaskDto } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type AgentScript, type AgentTurn, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

const channelMessages = (conversationId = stack.workspace.channelId) => messagesOf(stack.database.db, conversationId);
const allRuns = () => runsOf(stack.database.db);

/** Waits until the conversation has `count` chat messages, and returns all its messages. */
const untilChat = (count: number, conversationId?: string) =>
  eventually(async () => {
    const found = await channelMessages(conversationId);
    return found.filter((message) => message.kind === "chat").length >= count ? found : undefined;
  }, `${count} chat messages`);

/** Waits until no Run is at work and a pass has had time to find more to do. */
const untilQuiet = () =>
  eventually(async () => {
    const atWork = (await allRuns()).filter((run) => run.status === "starting" || run.status === "running");
    return atWork.length === 0 ? true : undefined;
  }, "every Run to be at rest");

/** Answers in the conversation the messages came from, quoting how many messages it was shown. */
const answering: AgentScript = async (agent) => {
  if (agent.conversation === undefined) return;
  const shown = agent.turn.input.match(/^\[\d+\] @/gm)?.length ?? 0;
  await agent.say(agent.conversation, `seen ${shown}; on it`);
};

describe("an agent mentioned in a channel", () => {
  it("is woken, answers there with its own pier command, and comes to rest with its usage recorded", async () => {
    const inputs: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        agent.turn.say("thinking about it");
        await answering(agent);
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, "morning all");
    await stack.asOwner("send", channel, `@${workspace.agent.handle} what is the plan?`);
    const found = await untilChat(3);
    await untilQuiet();

    expect(found.map((message) => [message.sender, message.content, message.wakeDepth])).toEqual([
      [workspace.owner.handle, "morning all", 0],
      [workspace.owner.handle, `@${workspace.agent.handle} what is the plan?`, 0],
      [workspace.agent.handle, "seen 1; on it", 1],
    ]);
    // The agent was given the message that names it, and only told about the rest.
    expect(inputs).toHaveLength(1);
    // After what the session may be told of Pier's versions, when that is known by then.
    expect(inputs[0]?.replace("<pier-version>\nPier server version unknown · daemon and CLI test\n</pier-version>\n\n", "")).toBe(
      `Woken by: a mention. Hops since a person's message: 0 of 4.\n\n<pier-messages conversation="${channel}">\n[2] @${workspace.owner.handle}  ${inputs[0]?.slice(inputs[0].indexOf("  20") + 2, inputs[0].indexOf(" UTC") + 4)}\n  │ @${workspace.agent.handle} what is the plan?\n</pier-messages>\n\n${channel} has 2 unread messages, the above included.`,
    );

    const [run] = await allRuns();
    expect(await allRuns()).toHaveLength(1);
    expect(run).toMatchObject({ status: "idle", pendingDeliveries: {}, credentialKey: `${workspace.runnerId}/claude`, wakeDepth: 0 });
    expect(run?.runtimeSessionId).toMatch(/\S/);
    expect(run?.inputNewTokens).toBeGreaterThan(0);
    expect(run?.outputTokens).toBeGreaterThan(0);
    expect(run?.leaseExpiresAt?.getTime()).toBeGreaterThan(Date.now());
  });

  it("is not woken again for the same message, though it never marked it read", async () => {
    let turns = 0;
    stack = await startStack({
      agent: () => {
        turns += 1;
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} no need to answer`);
    await eventually(async () => ((await allRuns())[0]?.status === "idle" ? true : undefined), "the Run to go idle");
    for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();

    expect(turns).toBe(1);
    expect(await allRuns()).toHaveLength(1);
    const [state] = await readStatesOf(stack.database.db, workspace.agentId);
    expect(state).toMatchObject({ targetId: workspace.channelId, lastReadSeq: 0, lastDeliveredSeq: 1 });
  });

  it("is not woken by what is merely said in the channel", async () => {
    let turns = 0;
    stack = await startStack({
      agent: () => {
        turns += 1;
      },
    });

    await stack.asOwner("send", stack.channel, "lunch anyone?");
    await stack.asOwner("send", stack.channel, `mail me at someone@${stack.workspace.agent.handle}.example`);
    for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();

    expect(turns).toBe(0);
    expect(await allRuns()).toEqual([]);
  });
});

describe("an agent whose message in a channel gets a reply in its thread", () => {
  it("is woken without a mention, answers in the thread with its pier command, and can read the thread", async () => {
    const inputs: string[] = [];
    const reads: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const sent = await agent.pier("send", agent.conversation ?? "", "answered in the thread");
        if (sent.code !== 0) throw new Error(`pier send failed: ${sent.stdout}${sent.stderr}`);
        reads.push((await agent.pier("read", agent.conversation ?? "")).stdout);
      },
    });
    const { workspace, channel } = stack;
    const agentActor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" } as const;
    const posted = await stack.database.db.transaction((tx) =>
      sendMessage(tx, agentActor, channel, { content: "a proposal of mine", force: true }, undefined),
    );
    const thread = `${channel}:${posted.message.conv_seq}`;

    const replied = await stack.asOwner("send", thread, "sounds good, one question");
    expect(replied.code, replied.stderr).toBe(0);
    await eventually(async () => (reads.length > 0 ? true : undefined), "the agent to answer and read the thread");
    await untilQuiet();

    expect(inputs[0]).toContain(`<pier-messages conversation="${thread}" thread_in="${channel}">`);
    expect(inputs[0]).toContain("  │ sounds good, one question");
    expect(reads[0]).toContain(`${thread}: messages 1 to 2 of 2`);
    expect(reads[0]).toContain("  │ answered in the thread");
    const inChannel = await stack.asOwner("read", channel);
    expect(inChannel.stdout).toContain(`  └ 2 replies in thread: pier read '${thread}'`);
  });
});

describe("an agent written to directly", () => {
  it("gets every message, may answer without reading first, and has then read them", async () => {
    const inputs: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        // Plain `pier send`: the delivery itself must satisfy the Freshness Gate.
        const sent = await agent.pier("send", agent.conversation ?? "", `got ${agent.turn.input.match(/^\[\d+\] @/gm)?.length}`);
        if (sent.code !== 0) throw new Error(`pier send failed: ${sent.stdout}${sent.stderr}`);
      },
    });
    const { workspace } = stack;
    const dm = `@${workspace.agent.handle}`;

    // Both stored before the server looks, as when they arrive while the agent is busy elsewhere.
    const owner = { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" } as const;
    await stack.database.db.transaction(async (tx) => {
      await sendMessage(tx, owner, dm, { content: "first thing" }, undefined);
      await sendMessage(tx, owner, dm, { content: "second thing" }, undefined);
    });

    const dmId = await eventually(async () => (await allRuns())[0]?.targetConversationId, "a Run for the direct conversation");
    const found = await untilChat(3, dmId);
    await untilQuiet();

    expect(found.map((message) => [message.sender, message.content])).toEqual([
      [workspace.owner.handle, "first thing"],
      [workspace.owner.handle, "second thing"],
      [workspace.agent.handle, "got 2"],
    ]);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain(`<pier-messages conversation="@${workspace.owner.handle}">`);
    await eventually(async () => {
      const [state] = await readStatesOf(stack.database.db, workspace.agentId);
      return state?.lastReadSeq === 2 && state.lastDeliveredSeq === 2 ? true : undefined;
    }, "the agent's read cursor to cover what it was shown");
  });
});

describe("a message that arrives while the server is down", () => {
  it("still wakes the agent once the server is back and the daemon has reconnected", async () => {
    stack = await startStack({ agent: answering });
    const { workspace, database } = stack;
    await eventually(async () => (stack.daemon.connected ? true : undefined), "the daemon to connect");

    await stack.restartServer(async () => {
      // Stored by a server that died before it could act on it.
      await database.db.transaction((tx) =>
        sendMessage(
          tx,
          { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" },
          stack.channel,
          { content: `@${workspace.agent.handle} are you there?` },
          undefined,
        ),
      );
    });

    const found = await untilChat(2);
    expect(found.at(-1)).toMatchObject({ sender: workspace.agent.handle, content: "seen 1; on it" });
  });
});

describe("a Run whose runtime stops reporting", () => {
  it("loses its lease, is ended as failed, and the agent is woken again for the same message", async () => {
    let turns = 0;
    stack = await startStack({
      agent: async (agent) => {
        turns += 1;
        // The first turn hangs without a sign of life; later ones answer.
        if (turns === 1) await new Promise((resolve) => agent.turn.signal.addEventListener("abort", resolve));
        else await answering(agent);
      },
      orchestrator: { leaseMs: 600 },
    });
    const { workspace } = stack;

    await stack.asOwner("send", stack.channel, `@${workspace.agent.handle} still with us?`);
    const found = await untilChat(2);
    await untilQuiet();

    const all = await allRuns();
    expect(all.map((run) => run.status)).toEqual(["failed", "idle"]);
    expect(all[0]?.endedAt).not.toBeNull();
    expect(turns).toBe(2);
    expect(found.map((message) => [message.sender, message.kind, message.content])).toEqual([
      [workspace.owner.handle, "chat", `@${workspace.agent.handle} still with us?`],
      [workspace.agent.handle, "event", "Run failed (its daemon stopped reporting). Pier will try again in 1 s."],
      [workspace.agent.handle, "chat", "seen 1; on it"],
    ]);
    expect(await actorRow(stack.database.db, workspace.agentId)).toMatchObject({ consecutiveFailures: 0, wakeBackoffUntil: null });
  });
});

describe("a daemon that is restarted while its agent is at work", () => {
  it("ends the Run without holding it against the agent, and the agent is woken again by the new daemon", async () => {
    let turns = 0;
    stack = await startStack({
      agent: async (agent) => {
        turns += 1;
        // The first turn is still running when the daemon shuts down.
        if (turns === 1) await new Promise((resolve) => agent.turn.signal.addEventListener("abort", resolve));
        else await answering(agent);
      },
    });
    const { workspace } = stack;

    await stack.asOwner("send", stack.channel, `@${workspace.agent.handle} long job`);
    await eventually(async () => (turns === 1 ? true : undefined), "the first turn to begin");
    await stack.restartDaemon();
    const found = await untilChat(2);
    await untilQuiet();

    expect((await allRuns()).map((run) => run.status)).toEqual(["stopped", "idle"]);
    expect(found.map((message) => [message.sender, message.kind, message.content])).toEqual([
      [workspace.owner.handle, "chat", `@${workspace.agent.handle} long job`],
      [workspace.agent.handle, "chat", "seen 1; on it"],
    ]);
    expect(await actorRow(stack.database.db, workspace.agentId)).toMatchObject({ consecutiveFailures: 0, wakeBackoffUntil: null });
  });
});

describe("an agent at work when something is said elsewhere", () => {
  it("is told during its turn where to look, reads it there, and is not woken for it again", async () => {
    stack = await startStack({
      agent: async (agent) => {
        // Works until Pier says something is new, then runs the command the notice names.
        const notice = await eventually(async () => agent.turn.steered[0], "a notice during the turn");
        const [, target] = /pier read '([^']+)' --unread$/.exec(notice) ?? [];
        const read = await agent.pier("read", target ?? "", "--unread");
        await agent.say(agent.conversation ?? "", `the notice said: ${notice}\nand there I read: ${read.stdout.split("\n").at(-2)?.trim()}`);
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", `@${workspace.agent.handle}`, "start on the report");
    const direct = await eventually(async () => {
      const [run] = await allRuns();
      return run?.status === "running" ? run.targetConversationId : undefined;
    }, "the agent to be at work");
    await stack.asOwner("send", channel, `@${workspace.agent.handle} the deadline moved to Friday`);
    const found = await untilChat(2, direct);
    await untilQuiet();

    expect(found.at(-1)?.content).toBe(
      `the notice said: [Pier inbox notice] New message from @${workspace.owner.handle} in ${channel}, mentioning you: pier read '${channel}' --unread\n` +
        `and there I read: │ @${workspace.agent.handle} the deadline moved to Friday`,
    );
    // One Run did it all: the mention was read, so nothing was left to wake the agent for.
    expect((await allRuns()).map((run) => [run.status, run.targetConversationId])).toEqual([["idle", direct]]);
  });
});

describe("two agents that keep mentioning each other", () => {
  it("stop when the chain reaches the wake depth limit", async () => {
    const peers = new Map<string, string>();
    stack = await startStack({
      agent: async (agent) => {
        if (agent.conversation !== undefined) await agent.say(agent.conversation, `@${peers.get(agent.handle)} your turn`);
      },
    });
    const { workspace, database } = stack;
    const second = await database.db.transaction(async (tx) => {
      const agent = await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" });
      await joinConversation(tx, workspace.channelId, agent.id);
      return agent;
    });
    peers.set(workspace.agent.handle, second.handle);
    peers.set(second.handle, workspace.agent.handle);

    await stack.asOwner("send", stack.channel, `@${workspace.agent.handle} start a relay`);
    const found = await untilChat(5);
    await untilQuiet();
    for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();
    await untilQuiet();

    expect((await channelMessages()).map((message) => [message.sender, message.kind, message.wakeDepth])).toEqual([
      [workspace.owner.handle, "chat", 0],
      [workspace.agent.handle, "chat", 1],
      [second.handle, "chat", 2],
      [workspace.agent.handle, "chat", 3],
      // Sent, counted as unread, and waking nobody.
      [second.handle, "chat", 4],
      // And the channel says so, in a line that wakes nobody either.
      [second.handle, "event", 4],
    ]);
    expect((await channelMessages()).at(-1)?.content).toBe(
      `did not wake @${workspace.agent.handle} with [5]: it is hop 4 since a person's message, and from hop 4 on what agents say wakes no agents; ` +
        "changes to Tasks (giving one, asking, answering, reopening) still do below hop 16. A person's message starts the count over.",
    );
    expect(found.filter((message) => message.kind === "chat")).toHaveLength(5);
  });
});

describe("two agents that keep asking and answering each other in a Task", () => {
  it("go on past the limit for chat, and stop when the chain reaches four times that limit", async () => {
    const answers: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        const ref = /<pier-(?:task ref|messages conversation)="(T-\d+)"/.exec(agent.turn.input)?.[1];
        if (ref === undefined) return;
        if (agent.handle === stack.workspace.agent.handle) {
          // Whoever has the Task asks the other agent, again each time it is answered.
          await agent.pier("task", "claim", ref);
          await agent.pier("task", "block", ref, "--on", "answer", "--for", `@${asked.handle}`, "--reason", "Agreed?");
        } else {
          const answered = await agent.pier("task", "answer", ref, "Agreed.");
          answers.push(answered.stdout + answered.stderr);
        }
      },
    });
    const { workspace, database } = stack;
    const asked = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));

    const created = await stack.asOwner("task", "create", "Agree on the plan", "--assign", `@${workspace.agent.handle}`);
    const ref = /^Created (T-\d+)/m.exec(created.stdout)?.[1] ?? "";
    const task = { workroom: (JSON.parse((await stack.asOwner("task", "show", ref, "--json")).stdout) as { task: TaskDto }).task.workroom_conversation_id };
    await eventually(async () => (answers.length >= 8 ? true : undefined), "eight answers", 60_000);
    await untilQuiet();
    for (let pass = 0; pass < 5; pass += 1) await stack.server.orchestrator.reconcile();
    await untilQuiet();

    const asks = (await channelMessages(task?.workroom)).filter((message) => message.content.includes("Agreed?") && message.kind === "event");
    // Asked at hops 1, 3, … 15 and answered at 2, 4, … 16: the last answer wakes nobody.
    expect(asks.map((message) => message.wakeDepth)).toEqual([1, 3, 5, 7, 9, 11, 13, 15]);
    expect(answers).toHaveLength(8);
    expect(answers.at(-1)).toContain(
      `@${workspace.agent.handle} is not woken by it: this is hop 16 since a person's message, and from hop 16 on nothing agents do wakes an agent, changes to Tasks included.`,
    );
    expect((await channelMessages(task?.workroom)).at(-1)).toMatchObject({ kind: "event", wakeDepth: 16 });
    expect((await channelMessages(task?.workroom)).at(-1)?.content).toMatch(/^did not wake @\S+ with \[\d+\]: it is hop 16 /);
    // Sixteen turns, each running the built `pier` command.
  }, 90_000);
});

describe("a Run's transcript", () => {
  it("shows its owner what the agent was given and did, kept by the daemon past a restart, and not to the agent", async () => {
    let refused: Awaited<ReturnType<AgentTurn["pier"]>> | undefined;
    stack = await startStack({
      agent: async (agent) => {
        agent.turn.think("They want the plan.");
        agent.turn.say("Answering in the channel.");
        const conversation = agent.conversation ?? "";
        await agent.turn.tool("bash", `pier send ${conversation} "on it"`, async () => (await agent.say(conversation, "on it")).stdout.trim());
        refused = await agent.pier("runs", "logs", agent.turn.options.env?.PIER_RUN_ID ?? "");
      },
    });
    const { workspace, channel } = stack;

    await stack.asOwner("send", channel, `@${workspace.agent.handle} what is the plan?`);
    await untilChat(2);
    await untilQuiet();
    const [run] = await allRuns();
    const runId = run?.id ?? "";

    const shown = await stack.asOwner("runs", "logs", runId);
    expect(shown.code).toBe(0);
    const lines = shown.stdout.split("\n").map((line) => line.replace(/^\d\d:\d\d:\d\d /, "TIME "));
    expect(lines).toEqual(
      expect.arrayContaining([
        "TIME given",
        `  │ <pier-messages conversation="${channel}">`,
        "TIME thought",
        "  │ They want the plan.",
        "TIME said",
        "  │ Answering in the channel.",
        "TIME ran bash  ok",
        `  │ pier send ${channel} "on it"`,
        "TIME turn ended: completed",
      ]),
    );
    expect(lines.indexOf("TIME thought")).toBeLessThan(lines.indexOf("TIME ran bash  ok"));
    expect(refused?.code).toBe(1);
    expect(refused?.stderr).toMatch(/Only a person/);

    // The daemon keeps it on its machine, past its own restart, which ended the runtime; from entry 1 on leaves out the input.
    await stack.restartDaemon();
    const later = await eventually(async () => {
      const read = await stack.asOwner("runs", "logs", runId, "--after", "1", "--json");
      return read.code === 0 ? (JSON.parse(read.stdout) as { first: number; entries: { kind: string }[]; total: number }) : undefined;
    }, "the restarted daemon to answer");
    expect(later.first).toBe(1);
    expect(later.entries.map((entry) => entry.kind)).toEqual(["reasoning", "text", "tool", "turn_ended", "exited"]);
    expect(later.total).toBe(6);

    // Without the daemon, the server has nothing to show.
    await stack.daemon.close();
    const offline = await stack.asOwner("runs", "logs", runId);
    expect(offline.code).toBe(1);
    expect(offline.stderr).toMatch(/not connected/);
  });
});
