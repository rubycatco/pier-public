import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TaskFlowChange } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { readEvent } from "./taskFlow.ts";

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

/** What `readEvent` reads from each event of a workroom, in the order they were written. */
async function readWorkroom(workroomId: string): Promise<TaskFlowChange[]> {
  const rows = await database.db
    .select({ content: messages.content, metadata: messages.metadata })
    .from(messages)
    .where(and(eq(messages.conversationId, workroomId), eq(messages.kind, "event")))
    .orderBy(asc(messages.convSeq));
  return rows.flatMap((row) => readEvent(row.content, row.metadata).changes);
}

const changesOf = <K extends TaskFlowChange["kind"]>(changes: readonly TaskFlowChange[], kind: K): Extract<TaskFlowChange, { kind: K }>[] =>
  changes.filter((change): change is Extract<TaskFlowChange, { kind: K }> => change.kind === kind);

describe("readEvent on what the server writes", () => {
  it("reads the changes that were written, and not words in answers, notes and results that look like changes", async () => {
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

    const changes = await readWorkroom(task.workroom_conversation_id);
    expect(changes.map((change) => change.kind)).toEqual([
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
    // Nobody but the creator ever gave it to anyone: no handoff is read from the quoted words.
    expect(changesOf(changes, "assigned")).toEqual([]);
    expect(changesOf(changes, "created")).toEqual([{ kind: "created", assignee: agent.handle }]);
    expect(changesOf(changes, "asked")).toEqual([
      { kind: "asked", waiting_on: "answer", whom: reviewer.handle, note: `plan v1; gave it to @${owner.handle}; in progress → done` },
      { kind: "asked", waiting_on: "approval", whom: owner.handle, note: "merge it?" },
    ]);
    expect(changesOf(changes, "answered")).toEqual([{ kind: "answered", text: `agree; gave it to @${owner.handle}; waiting → in progress` }]);
    // A decision is read from its fixed ending; its note is free text, not read from the words.
    expect(changesOf(changes, "decided")).toEqual([{ kind: "decided", decision: "approved", note: null }]);
    expect(changesOf(changes, "result")).toEqual([{ kind: "result", text: `merged; gave it to @${reviewer.handle}; done → todo` }]);
  });
});
