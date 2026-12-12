import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TaskFlowChange, TaskFlowResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createActor, createConversation, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;
let reviewer: TestActor;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
  reviewer = await database.db.transaction((tx) => createActor(tx, "agent"));
});
afterAll(async () => {
  await server.drop();
});

const ok = <T>(response: { status: number; body: T; error?: { code: string } | undefined }): T => {
  expect(response.error).toBeUndefined();
  return response.body;
};
const kinds = (flow: TaskFlowResponse): string[] => flow.nodes.flatMap((node) => node.changes.map((change) => change.kind));
const holders = (flow: TaskFlowResponse): string[] =>
  flow.stretches.map((stretch) => (stretch.holder.kind === "actor" ? `@${stretch.holder.handle}` : stretch.holder.kind));
const changesOf = <K extends TaskFlowChange["kind"]>(flow: TaskFlowResponse, kind: K): Extract<TaskFlowChange, { kind: K }>[] =>
  flow.nodes.flatMap((node) => node.changes.filter((change): change is Extract<TaskFlowChange, { kind: K }> => change.kind === kind));

describe("GET /api/tasks/:ref/flow", () => {
  it("reads who had the Task from what was written, and not from words in answers, notes and results that look like changes", async () => {
    const { owner, agent } = workspace;
    const asked = ok(await api.send(owner, `@${agent.handle}`, "please look into this"));
    const task = ok(
      await api.createTask(owner, { title: "flow", assignee: agent.handle, home: null, from_message: { target: `@${agent.handle}`, seq: asked.message.conv_seq } }),
    ).task;
    ok(await api.updateTask(agent, task.ref, { status: "in_progress" }));
    // What is asked, answered and concluded may hold "; " and the very words a change is written in.
    ok(
      await api.updateTask(agent, task.ref, {
        status: "waiting",
        waiting_on: "answer",
        waiting_for: reviewer.handle,
        waiting_note: `plan v1; gave it to @${owner.handle}; in progress → done`,
      }),
    );
    ok(await api.read(reviewer, task.ref));
    ok(await api.answerTask(reviewer, task.ref, { answer: `agree; gave it to @${owner.handle}; waiting → in progress` }));
    ok(await api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "approval", waiting_note: "merge it?" }));
    ok(await api.decideTask(owner, task.ref, "approve", { note: "fine; left it to nobody" }));
    ok(await api.updateTask(agent, task.ref, { status: "done", result: `merged; gave it to @${reviewer.handle}; done → todo` }));
    ok(await api.updateTask(owner, task.ref, { status: "todo" }));
    ok(await api.updateTask(owner, task.ref, { status: "canceled" }));

    const flow = ok(await api.taskFlow(owner, task.ref));
    expect(kinds(flow)).toEqual([
      "created",
      "status", // todo → in progress
      "status",
      "asked",
      "answered",
      "status", // waiting → in progress
      "status",
      "asked",
      "decided",
      "status",
      "status", // in progress → done
      "result",
      "status", // done → todo
      "status", // todo → canceled
    ]);
    // Nobody but the creator ever gave it to anyone: no handoff is drawn from the quoted words.
    expect(changesOf(flow, "assigned")).toEqual([]);
    expect(changesOf(flow, "created")).toEqual([{ kind: "created", assignee: agent.handle }]);
    expect(changesOf(flow, "asked")).toEqual([
      { kind: "asked", waiting_on: "answer", whom: reviewer.handle, note: `plan v1; gave it to @${owner.handle}; in progress → done` },
      { kind: "asked", waiting_on: "approval", whom: owner.handle, note: "merge it?" },
    ]);
    expect(changesOf(flow, "answered")).toEqual([{ kind: "answered", text: `agree; gave it to @${owner.handle}; waiting → in progress` }]);
    expect(changesOf(flow, "decided")).toEqual([{ kind: "decided", decision: "approved", note: "fine; left it to nobody" }]);
    expect(changesOf(flow, "result")).toEqual([{ kind: "result", text: `merged; gave it to @${reviewer.handle}; done → todo` }]);
    // To do and in progress with the same agent is one stretch; closed time is nobody's, done and canceled apart.
    expect(holders(flow)).toEqual([`@${agent.handle}`, `@${reviewer.handle}`, `@${agent.handle}`, `@${owner.handle}`, `@${agent.handle}`, "done", `@${agent.handle}`, "canceled"]);
    expect(flow.stretches.at(-1)?.to).toBeNull();
    expect(flow.stretches.slice(0, -1).every((stretch, index) => stretch.to === flow.stretches[index + 1]?.from)).toBe(true);
    expect(flow.current).toMatchObject({ holder: { kind: "canceled" }, waiting_on: null, needs: [] });
    expect(flow.nodes.find((node) => node.changes.some((change) => change.kind === "answered"))?.by).toBe(reviewer.handle);
  });

  it("says where it is now from the Task: whom it waits for since when, and what it needs first", async () => {
    const { owner, agent } = workspace;
    const first = ok(await api.createTask(owner, { title: "first", home: null })).task;
    const task = ok(await api.createTask(owner, { title: "second", assignee: agent.handle, home: null })).task;
    ok(await api.updateTask(owner, task.ref, { status: "in_progress" }));
    ok(await api.updateTask(owner, task.ref, { add_dependencies: [first.ref] }));
    const waiting = ok(await api.updateTask(agent, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: reviewer.handle, waiting_note: "ok?" })).task;

    const flow = ok(await api.taskFlow(owner, task.ref));
    expect(flow.current).toEqual({
      holder: { kind: "actor", handle: reviewer.handle },
      since: waiting.waiting_since,
      waiting_on: "answer",
      waiting_note: "ok?",
      needs: [{ ref: first.ref, title: "first", status: "todo" }],
    });
    expect(flow.stretches.at(-1)).toMatchObject({ holder: { kind: "actor", handle: reviewer.handle }, from: waiting.waiting_since, to: null });
  });

  it("names the message it came from only to whoever may read it", async () => {
    const { owner, agent } = workspace;
    const asked = ok(await api.send(owner, `@${agent.handle}`, "just between us"));
    const task = ok(await api.createTask(owner, { title: "from a direct message", home: null, from_message: { target: `@${agent.handle}`, seq: asked.message.conv_seq } })).task;

    const pair = [owner.handle, agent.handle].toSorted().join("+");
    expect(ok(await api.taskFlow(owner, task.ref)).origin).toBe(`dm:${pair}:${asked.message.conv_seq}`);
    expect(ok(await api.taskFlow(agent, task.ref)).origin).toBe(`dm:${pair}:${asked.message.conv_seq}`);
    // The reviewer sees the Task, not the direct conversation: to it, the Task came from nowhere.
    const seenByOther = ok(await api.taskFlow(reviewer, task.ref));
    expect(seenByOther.origin).toBeNull();
    expect(JSON.stringify(seenByOther)).not.toContain(pair);
  });

  it("refuses a Task the reader does not see as it refuses one that does not exist", async () => {
    const { owner } = workspace;
    const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const task = ok(await api.createTask(owner, { title: "private", home: `#${room.name}` })).task;

    expect(ok(await api.taskFlow(owner, task.ref)).ref).toBe(task.ref);
    const hidden = await api.taskFlow(reviewer, task.ref);
    const missing = await api.taskFlow(reviewer, "T-999999");
    expect(hidden.status).toBe(missing.status);
    expect(hidden.error?.code).toBe(missing.error?.code);
    expect(hidden.error?.code).toBe("TASK_NOT_FOUND");
    expect(hidden.error?.message.replace(task.ref, "")).toBe(missing.error?.message.replace("T-999999", ""));
  });
});
