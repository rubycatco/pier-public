/**
 * What the web page relies on, through a whole Pier: the server serves the
 * page, tells a signed-in browser that something changed, and answers what the
 * page then asks. The browser here is a WebSocket and `fetch`; the page's own
 * logic has unit tests in `packages/web`.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type {
  AgentDetailsResponse,
  InboxResponse,
  MarkReadResponse,
  ReadMessagesResponse,
  RunLogsResponse,
  SendMessageResponse,
  TaskResponse,
  TasksResponse,
  WebServerFrame,
} from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type AgentScript, type Stack } from "./stack.ts";

let stack: Stack;
let webRoot: string | undefined;
afterEach(async () => {
  await stack.close();
  if (webRoot !== undefined) await rm(webRoot, { recursive: true, force: true });
  webRoot = undefined;
});

const answering: AgentScript = async (agent) => {
  if (agent.conversation !== undefined) await agent.say(agent.conversation, "here I am");
};

const listenAs = (token: string): Promise<WebServerFrame[]> => stack.listen(token);

async function asOwner<T>(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<T> {
  const response = await fetch(stack.server.url + path, {
    method,
    headers: { authorization: `Bearer ${stack.workspace.owner.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${method} ${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

describe("a page open on a channel", () => {
  it("hears that an agent replied, fetches the reply without reading it, and then says it was read", async () => {
    stack = await startStack({ agent: answering });
    const { workspace } = stack;
    const messages = `/api/conversations/${encodeURIComponent(stack.channel)}/messages`;
    const unread = async () =>
      (await asOwner<InboxResponse>("GET", "/api/inbox")).entries.find((entry) => entry.conversation.id === workspace.channelId)
        ?.unread ?? 0;
    const heard = await listenAs(workspace.owner.token);

    const sent = await asOwner<SendMessageResponse>("POST", messages, { content: `@${workspace.agent.handle} are you there?` });
    await eventually(
      async () =>
        heard.filter((frame) => frame.type === "conv:updated" && frame.conversation_id === workspace.channelId).length >= 2
          ? true
          : undefined,
      "the page to hear of its own message and of the reply",
    );
    // The agent's Run started, which the page shows as "working".
    expect(heard).toContainEqual({ type: "run:status" });

    // What the page does on the event: fetch what came after the last message it holds.
    const page = await asOwner<ReadMessagesResponse>("GET", `${messages}?after=${sent.message.conv_seq}&peek=true&limit=50`);
    expect(page.messages.map((message) => [message.sender_handle, message.content])).toEqual([
      [workspace.agent.handle, "here I am"],
    ]);
    // Fetching is not reading: the cursor has not moved, and a page in a background tab leaves the reply unread.
    expect([page.last_read_seq, await unread()]).toEqual([0, 1]);

    const marked = await asOwner<MarkReadResponse>("POST", `/api/conversations/${encodeURIComponent(stack.channel)}/read`, {
      up_to_seq: page.last_seq,
    });
    expect([marked.last_read_seq, await unread()]).toEqual([page.last_seq, 0]);
  });
});

describe("a page showing an agent's details", () => {
  it("hears of the agent's Run, lists it with where it worked, and reads its transcript when it is alive and when it has ended", async () => {
    stack = await startStack({ agent: answering });
    const { workspace } = stack;
    const direct = `@${workspace.agent.handle}`;
    const details = () => asOwner<AgentDetailsResponse>("GET", `/api/agents/${workspace.agent.handle}`);
    const heard = await listenAs(workspace.owner.token);

    const before = await details();
    expect(before.agent).toMatchObject({ handle: workspace.agent.handle, runtime: "claude", model: null, runner_name: expect.any(String) });
    expect([before.runs, before.usage.all_time.runs]).toEqual([[], 0]);

    await asOwner<SendMessageResponse>("POST", `/api/conversations/${encodeURIComponent(direct)}/messages`, { content: "are you there?" });
    // The page asks again whenever a Run changes; the turn's end is such a change.
    const waiting = await eventually(async () => {
      const now = await details();
      return heard.some((frame) => frame.type === "run:status") && now.runs[0]?.status === "idle" ? now : undefined;
    }, "the agent's Run to be at rest after its turn");
    const [run] = waiting.runs;
    expect(waiting.runs).toHaveLength(1);
    expect(run).toMatchObject({ status: "idle", ended_at: null, conversation: { kind: "dm", target: direct } });
    expect([waiting.usage.last_24_hours.runs, waiting.usage.all_time.runs]).toEqual([1, 1]);

    const logs = () => asOwner<RunLogsResponse>("GET", `/api/runs/${run?.id}/logs`);
    expect((await logs()).entries.map((entry) => entry.kind)).toEqual(["input", "turn_ended"]);

    // Stopped by its owner, it stays in the list as ended, and its machine still has its transcript.
    await asOwner("POST", `/api/runs/${run?.id}/stop`, {});
    const after = await details();
    expect(after.runs.map((each) => [each.id, each.status, each.ended_at === null])).toEqual([[run?.id, "stopped", false]]);
    expect((await logs()).entries.map((entry) => entry.kind)).toEqual(expect.arrayContaining(["input", "turn_ended"]));
  });
});

describe("a page open on the board", () => {
  it("hears of every change to a Task, whoever made it, and finds the Task where the change put it", async () => {
    stack = await startStack({
      // The agent takes the Task it is given and asks its owner something.
      agent: async (agent) => {
        if (agent.conversation === undefined || !agent.turn.input.includes("<pier-task")) return;
        await agent.pier("task", "claim", agent.conversation);
        await agent.pier("task", "block", agent.conversation, "--reason", "May I delete the old logs?", "--on", "approval");
      },
    });
    const { workspace } = stack;
    const heard = await listenAs(workspace.owner.token);
    const taskEvents = () => heard.filter((frame) => frame.type === "task:updated").length;
    const board = async () => {
      const { tasks } = await asOwner<TasksResponse>("GET", "/api/tasks?status=backlog,todo,in_progress,waiting&limit=200");
      return tasks.map((task) => [task.ref, task.status, task.waiting_on, task.assignee]);
    };

    // The owner's own change, from this page or another: one event, and the Task is on the board.
    const { task } = await asOwner<TaskResponse>("POST", "/api/tasks", { title: "Clean up the log directory", backlog: true });
    await eventually(async () => (taskEvents() >= 1 ? true : undefined), "the page to hear that a Task was made");
    expect(await board()).toEqual([[task.ref, "backlog", null, null]]);

    // Given to the agent, which claims it and asks: the page hears of each step and ends with the Task waiting.
    await asOwner<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, { status: "todo", assignee: workspace.agent.handle });
    await eventually(
      async () => ((await board())[0]?.[1] === "waiting" && taskEvents() >= 4 ? true : undefined),
      "the page to hear of the hand-over, the claim and the question",
    );
    expect(await board()).toEqual([[task.ref, "waiting", "approval", workspace.agent.handle]]);
    // The question is news in the Task's conversation, which the board's card counts.
    const inbox = await asOwner<InboxResponse>("GET", "/api/inbox");
    expect(inbox.entries.find((entry) => entry.conversation.target === task.ref)?.unread).toBeGreaterThan(0);

    // Closed from the page: it leaves the open Tasks and is among the closed ones.
    await asOwner<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, { status: "done", result: "Not needed after all." });
    await eventually(async () => (taskEvents() >= 5 ? true : undefined), "the page to hear that the Task was closed");
    expect(await board()).toEqual([]);
    const closed = await asOwner<TasksResponse>("GET", "/api/tasks?status=done,canceled&limit=30");
    expect(closed.tasks.map((each) => [each.ref, each.status, each.result?.summary])).toEqual([[task.ref, "done", "Not needed after all."]]);
  });
});

describe("a server given the built page", () => {
  it("serves it from the API's own origin, next to the API and the event socket", async () => {
    webRoot = await mkdtemp(join(tmpdir(), "pier-web-"));
    await mkdir(join(webRoot, "assets"));
    await writeFile(join(webRoot, "index.html"), "<!doctype html><title>Pier</title>");
    await writeFile(join(webRoot, "assets", "index-abc123.js"), "console.log('pier')");
    stack = await startStack({ agent: answering, webRoot });

    const page = await fetch(`${stack.server.url}/`);
    const script = await fetch(`${stack.server.url}/assets/index-abc123.js`);
    const api = await fetch(`${stack.server.url}/api/me`);

    expect([page.status, page.headers.get("content-type"), await page.text()]).toEqual([
      200,
      "text/html; charset=utf-8",
      "<!doctype html><title>Pier</title>",
    ]);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect([script.status, script.headers.get("cache-control")]).toEqual([200, "public, max-age=31536000, immutable"]);
    expect([api.status, api.headers.get("content-security-policy")]).toEqual([401, null]);
    // The event socket still answers on the same port: this waits for its `ready`. What else it says by then is not
    // asked, since the daemon may be connecting just then, which every page hears of as `run:status` (T-1073).
    await listenAs(stack.workspace.owner.token);
  });
});
