/**
 * A Task that changes hands at the moment someone speaks in its workroom: who owes the response afterwards, and that
 * neither waits for the other for good. `updateTask` moves what the former assignee owed and makes the new one follow
 * once it holds the workroom's lock, as `sendMessage` writes both.
 */
import { and, asc, eq, isNull } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { Database, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { obligations } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, untilABackendWaitsForLock, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";
import { updateTask } from "./updateTask.ts";

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let api: ApiClient;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});

let world: Workspace;
let next: TestActor;
let task: TaskDto;
beforeEach(async () => {
  world = await database.db.transaction(seedWorkspace);
  next = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: world.runnerId, runtime: "claude" }));
  task = (await api.createTask(world.owner, { title: "Move the importer", assignee: world.agent.handle })).body.task;
  expect((await api.updateTask(world.agent, task.ref, { status: "in_progress" })).status).toBe(200);
});

const owner = (): Actor => ({ id: world.owner.id, handle: world.owner.handle, kind: "human", role: "owner" });
const ownerSays = (tx: DbTx, content: string) => sendMessage(tx, owner(), task.ref, { content }, undefined);

/** What the actor still owes in the workroom: why, and to which message. */
const owing = (actorId: string) =>
  database.db
    .select({ reason: obligations.reason, causeSeq: obligations.causeSeq })
    .from(obligations)
    .where(and(eq(obligations.debtorId, actorId), eq(obligations.conversationId, task.workroom_conversation_id), isNull(obligations.settledAt)))
    .orderBy(asc(obligations.causeSeq));

const woken = async () => {
  const ours = new Set([world.agentId, next.id]);
  return (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => ours.has(need.agentId)).map((need) => need.agentId);
};

/** Does `first` in a transaction, starts `second` and waits until it is held up by the workroom's lock, then goes on. */
async function whileHeldUp<T>(first: (tx: DbTx) => Promise<unknown>, second: () => Promise<T>, then?: (tx: DbTx) => Promise<unknown>): Promise<T> {
  let answer: Promise<T> | undefined;
  const holding = database.db.transaction(async (tx) => {
    await first(tx);
    answer = second();
    // Its failure is for whoever awaits the answer below, once this transaction has ended.
    answer.catch(() => undefined);
    await untilABackendWaitsForLock(observer, "advisory");
    await then?.(tx);
  });
  await holding;
  if (answer === undefined) throw new Error("The second change was never made");
  return answer;
}

describe("a Task handed on while someone speaks in its workroom", () => {
  it("leaves what was being said to its new assignee, and wakes only that one", async () => {
    const handed = await whileHeldUp(
      (tx) => ownerSays(tx, "Use the staging bucket."),
      () => api.updateTask(world.owner, task.ref, { assignee: next.handle }),
    );
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);

    expect(await owing(world.agentId)).toEqual([]);
    expect((await owing(next.id)).filter((row) => row.reason === "workroom")).toHaveLength(1);
    expect(await woken()).toEqual([next.id]);
  });

  it("is its new assignee's too when the words come right after", async () => {
    const said = await whileHeldUp(
      (tx) => updateTask(tx, owner(), task.ref, { assignee: next.handle }),
      () => api.send(world.owner, task.ref, "Use the staging bucket."),
    );
    expect(said.status, JSON.stringify(said.body)).toBe(201);

    expect(await owing(world.agentId)).toEqual([]);
    expect(await owing(next.id)).toContainEqual({ reason: "workroom", causeSeq: said.body.message.conv_seq });
    expect(await woken()).toEqual([next.id]);
  });

  it.each([
    ["handed to", () => ({ assignee: next.handle })],
    ["made to wait for", () => ({ status: "waiting", waiting_on: "answer", waiting_note: "Which bucket?", waiting_for: next.handle })],
  ])("does not wait for good for a message that names whom it is %s", async (_what, change) => {
    // As `sendMessage` does: the workroom's lock first, then the row by which whoever it names follows the workroom.
    let named: number | undefined;
    const changed = await whileHeldUp(
      (tx) => lockConversationsInOrder(tx, [task.workroom_conversation_id]),
      () => api.updateTask(world.owner, task.ref, change()),
      async (tx) => {
        named = (await ownerSays(tx, `@${next.handle} the staging bucket is yours to pick.`)).message.conv_seq;
      },
    );
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    // Named there, it owes the message one response, whatever else it is to the Task by then.
    expect((await owing(next.id)).filter((row) => row.causeSeq === named)).toEqual([{ reason: "mention", causeSeq: named }]);
  });
});
