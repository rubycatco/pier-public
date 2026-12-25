/** What the tests of a Task that asks several things (T-1155) start from: a workspace, two agents, and Tasks that ask. */

import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";

import type { TaskAskDto, TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { messages, obligations, pushDeliveries, pushSubscriptions, webSessions } from "../db/schema.ts";
import { createActor, joinConversation, messagesOf, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds } from "../runs/wake.ts";

export type OpenDatabase = () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>;

/** What each test has anew, less the database and its API. */
interface Bench {
  readonly database: Database;
  readonly api: ApiClient;
  readonly ws: Workspace;
  readonly owner: TestActor;
  /** Has the Task. */
  readonly ada: TestActor;
  /** Is asked by it. */
  readonly bob: TestActor;
  readonly web: WebSessionCaller;
  /** The owner's phone. */
  readonly phone: string;
}

/** Sets up each test of the `describe` it is called in. `now()` is read in a `beforeEach` after it. */
export function askingTasks(open: OpenDatabase) {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;
  let ws: Workspace;
  let owner: TestActor;
  let ada: TestActor;
  let bob: TestActor;
  let web: WebSessionCaller;
  let phone: string;

  beforeAll(async () => {
    ({ database, close } = await open());
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  });
  afterAll(async () => {
    await close();
  });
  const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
  const anAgent = (role: "member" | "admin" = "member") =>
    inTx(async (tx) => {
      const agent = await createActor(tx, "agent", { role, runtime: "claude", defaultRunnerId: ws.runnerId });
      await joinConversation(tx, ws.channelId, agent.id);
      return agent;
    });
  beforeEach(async () => {
    ws = await inTx(seedWorkspace);
    ({ owner } = ws);
    ada = await anAgent("admin");
    bob = await anAgent();
    web = await api.webLogin(owner);
    const [session] = await database.db.select({ id: webSessions.id }).from(webSessions).where(eq(webSessions.actorId, owner.id));
    const [device] = await database.db
      .insert(pushSubscriptions)
      .values({ sessionId: session!.id, installation: crypto.randomUUID(), endpoint: `https://web.push.apple.com/${crypto.randomUUID()}`, p256dh: "p", auth: "a", subject: "https://pier.example", preview: false })
      .returning({ id: pushSubscriptions.id });
    phone = device!.id;
  });

  const taskOf = async (ref: string): Promise<TaskDto> => (await api.task(owner, ref)).body.task;
  const change = async (caller: TestActor, ref: string, body: Record<string, unknown>): Promise<TaskDto> => {
    const changed = await api.updateTask(caller, ref, body);
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    return changed.body.task;
  };
  const said = async (task: TaskDto): Promise<string | undefined> => (await messagesOf(database.db, task.workroom_conversation_id)).at(-1)?.content;
  const briefly = (task: TaskDto) => (task.asks ?? []).map((ask) => `${ask.waiting_for === owner.handle ? "owner" : ask.waiting_for === bob.handle ? "bob" : ask.waiting_for} ${ask.waiting_on}: ${ask.waiting_note}`);
  /** The messages in the Task's workroom the agent is woken by now, by their number there. */
  const wokenBy = async (agent: TestActor, task: TaskDto): Promise<number[]> =>
    (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT))
      .filter((need) => need.agentId === agent.id && need.conversationId === task.workroom_conversation_id)
      .flatMap((need) => need.causes.map((cause) => cause.convSeq));
  const needs = async (agent: TestActor, task: TaskDto): Promise<boolean> => (await wokenBy(agent, task)).length > 0;
  /** A turn of the agent's there, shown everything so far, ended well: nothing said until now wakes it any more. */
  const isUpToDate = async (agent: TestActor, task: TaskDto, taskId?: string): Promise<void> => {
    const workroom = task.workroom_conversation_id;
    const run = await inTx((tx) => startRun(tx, ws, { agentId: agent.id, ...(taskId === undefined ? {} : { taskId }), targetConversationId: workroom, status: "stopped", endedAt: new Date() }));
    const rows = await database.db.select({ id: messages.id, delivery: messages.convSeq }).from(messages).where(eq(messages.conversationId, workroom));
    const given = { shown: rows, delivered: Math.max(...rows.map((row) => row.delivery)) };
    await inTx((tx) => acknowledgeDeliveries(tx, agent.id, { [workroom]: given }, { markRead: true, runId: run.id }));
    expect(await wokenBy(agent, task)).toEqual([]);
  };
  const pushes = async (): Promise<string[]> => (await database.db.select({ id: pushDeliveries.eventId }).from(pushDeliveries).where(eq(pushDeliveries.subscriptionId, phone))).map((row) => row.id);
  const openRows = async (task: TaskDto): Promise<string[]> =>
    (await database.db.select({ id: obligations.causeId }).from(obligations).where(and(eq(obligations.taskId, task.id), eq(obligations.kind, "answer"), isNull(obligations.settledAt)))).map((row) => row.id);

  /** A Task of ada's that asks one thing. */
  const asking = async (first: Record<string, unknown>): Promise<TaskDto> => {
    const created = (await api.createTask(owner, { title: "Ship the importer", home: `#${ws.channelName}`, assignee: ada.handle })).body.task;
    await change(ada, created.ref, { status: "in_progress" });
    return change(ada, created.ref, { status: "waiting", ...first });
  };
  /** One more, beside what it asks already. */
  const askBeside = (task: TaskDto, { of, on, note }: { readonly of: TestActor; readonly on: "answer" | "approval"; readonly note: string }): Promise<TaskDto> =>
    change(ada, task.ref, { waiting_on: on, waiting_for: of.handle, waiting_note: note, waiting_also: true });
  /** The owner is asked to approve a merge, and bob which schema it should use. */
  const both = async (): Promise<{ readonly task: TaskDto; readonly approval: TaskAskDto; readonly question: TaskAskDto }> => {
    const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?", waiting_options: [{ text: "Merge now", decision: "approved" }] });
    const task = await askBeside(first, { of: bob, on: "answer", note: "Which schema?" });
    const [approval, question] = task.asks ?? [];
    return { task, approval: approval!, question: question! };
  };

  const now = (): Bench => ({ database, api, ws, owner, ada, bob, web, phone });
  return { now, inTx, anAgent, taskOf, change, said, briefly, wokenBy, needs, isUpToDate, pushes, openRows, asking, askBeside, both };
}
