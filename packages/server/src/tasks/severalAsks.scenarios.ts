import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { SESSION_KEY_HEADER, SOMEDAY, type TaskAskDto, type TaskDto } from "@pier/shared/protocol";

import { archiveAgent } from "../actors/agentArchive.ts";
import { actorNamed } from "../actors/handles.ts";
import type { Database, DbTx } from "../db/client.ts";
import { actors, messages, obligations, pushDeliveries, pushSubscriptions, readStates, taskDecisions, tasks, webSessions } from "../db/schema.ts";
import { createActor, joinConversation, messagesOf, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient, type WebSessionCaller } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { ASKS_KEY } from "../obligations/owedBy.ts";
import { correctPeopleRows } from "../obligations/peopleAtStart.ts";
import { RECALL_AFTER_MS, recallUnanswered } from "../obligations/recall.ts";
import { loadTaskContext } from "../panels/taskContext.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, taskWakeDepthLimit } from "../runs/wake.ts";
import { foremostAsk, openAsksOf, WAITING_NOTE_KEY, WAITING_ON_KEY } from "./asks.ts";
import { keepWhatWasAsked } from "./severalAsks.ts";

/** What the Task's own fields say it asks, and what the foremost of its asks says. */
const own = (task: TaskDto) => [task.waiting_event_id, task.waiting_on, task.waiting_note, task.waiting_for];
const foremost = (task: TaskDto) => {
  const ask = foremostAsk((task.asks ?? []).map((each) => ({ ...each, askedKind: each.waiting_for_kind })));
  return ask === undefined ? [null, null, null, null] : [ask.waiting_event_id, ask.waiting_on, ask.waiting_note, ask.waiting_for];
};

interface Queries {
  query: (...args: unknown[]) => Promise<unknown>;
}

/** What `read` gives with `write` committed after its `nth` query through the pool; undefined when it makes fewer. */
async function readWithWrite<T>(pool: Queries, nth: number, read: () => Promise<T>, write: () => Promise<unknown>): Promise<T | undefined> {
  const query = pool.query;
  let made = 0;
  let wrote = false;
  pool.query = async function counted(this: unknown, ...args) {
    const result = await query.apply(this, args);
    made += 1;
    if (made === nth && !wrote) {
      wrote = true;
      await write();
    }
    return result;
  };
  try {
    const seen = await read();
    return wrote ? seen : undefined;
  } finally {
    pool.query = query;
  }
}

/** A question asked with no words of its own before its choices, as the API lets an agent do. */
const cardFor = (whom: TestActor, text: string) => ({
  waiting_on: "answer", waiting_for: whom.handle, waiting_questions: [{ text, options: [{ text: "Yes" }, { text: "No" }] }],
});

/**
 * A Task that asks several things at once (T-1155). No command asks a second one yet, so the first two are stored as the
 * release that will leaves them (`askBeside`): this one has to serve what it finds, also once that one is rolled back.
 */
export function describeSeveralAsks(
  where: string,
  open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>,
  { concurrent }: { readonly concurrent: boolean },
): void {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;
  let ws: Workspace;
  let owner: TestActor;
  /** Has the Task. */
  let ada: TestActor;
  /** Is asked by it. */
  let bob: TestActor;
  let web: WebSessionCaller;
  /** The owner's phone. */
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

  const headers = () => ({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", cookie: web.cookie, [SESSION_KEY_HEADER]: web.sessionKey });
  const taskOf = async (ref: string): Promise<TaskDto> => (await api.task(owner, ref)).body.task;
  const listed = async (ref: string): Promise<TaskDto> => (await api.tasks(owner)).body.tasks.find((each) => each.ref === ref)!;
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
  const askBeside = async (task: TaskDto, { of, on, note, metadata = {} }: { readonly of: TestActor; readonly on: "answer" | "approval"; readonly note: string; readonly metadata?: Record<string, unknown> }): Promise<TaskDto> => {
    await inTx(async (tx) => {
      await tx.select().from(tasks).where(eq(tasks.id, task.id)).for("no key update");
      const before = (await openAsksOf(tx, [task.id])).get(task.id) ?? [];
      const event = await appendMessage(tx, {
        conversationId: task.workroom_conversation_id, senderId: ada.id, kind: "event", wakeDepth: 0, countsUnread: true, breaksFreshness: false,
        content: `also waits for ${of.id === owner.id ? `a person's ${on}` : `an ${on}`} from @${of.handle}: ${note}`,
        metadata: { ...metadata, [ASKS_KEY]: of.id, [WAITING_ON_KEY]: on, [WAITING_NOTE_KEY]: note },
      });
      await keepWhatWasAsked(tx, before);
      const names = foremostAsk((await openAsksOf(tx, [task.id])).get(task.id) ?? []);
      await tx.update(tasks).set({ waitingOn: names!.on, waitingNote: names!.note, waitingForId: names!.askedId, waitingEventId: names!.eventId }).where(eq(tasks.id, task.id));
      if (of.id === owner.id) await tx.insert(pushDeliveries).values({ eventId: event.id, subscriptionId: phone, dueAt: new Date() });
    });
    return taskOf(task.ref);
  };
  /** The owner is asked to approve a merge, and bob which schema it should use. */
  const both = async (): Promise<{ readonly task: TaskDto; readonly approval: TaskAskDto; readonly question: TaskAskDto }> => {
    const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?", waiting_options: [{ text: "Merge now", decision: "approved" }] });
    const task = await askBeside(first, { of: bob, on: "answer", note: "Which schema?" });
    const [approval, question] = task.asks ?? [];
    return { task, approval: approval!, question: question! };
  };

  const readAround = (nth: number, read: () => Promise<TaskDto>, write: () => Promise<unknown>) =>
    readWithWrite((database.db as unknown as { readonly $client: Queries }).$client, nth, read, write);

  describe(`a Task that asks several things at once, ${where}`, () => {
    // What one connection cannot show. The rest says the same on either, and is run where it is quicker.
    if (concurrent) {
      describe("read while what it asks changes", () => {
        it.each([["alone", () => taskOf], ["in a list", () => listed]] as const)("%s, shows every one still open, and in its own fields one of those", async (_how, reader) => {
          const read = reader();
          const { task } = await both();
          // The person's request is decided, and leaves bob's question, which is the foremost from then on.
          let request = task.asks![0]!;
          let nth = 1;
          for (; ; nth += 1) {
            const seen = await readAround(nth, () => read(task.ref), () => api.decideTask(owner, task.ref, "approve", { waiting_event_id: request.waiting_event_id }));
            if (seen === undefined) break;
            expect(briefly(seen), `after query ${nth}`).toContain("bob answer: Which schema?");
            expect(own(seen), `after query ${nth}`).toEqual(foremost(seen));
            request = (await askBeside(task, { of: owner, on: "approval", note: `Merge #${nth}?` })).asks!.at(-1)!;
          }
          expect(nth).toBeGreaterThan(2);
        });

        it("asking one thing only, which another takes the place of, names the same in both", async () => {
          const single = await asking({ waiting_on: "answer", waiting_note: "How many ports?" });
          let nth = 1;
          for (; ; nth += 1) {
            const next = nth % 2 === 0 ? { waiting_on: "answer", waiting_note: `Which port, ${nth}?` } : { waiting_on: "approval", waiting_note: `Merge #${nth}?` };
            const seen = await readAround(nth, () => taskOf(single.ref), () => change(ada, single.ref, next));
            if (seen === undefined) break;
            expect(own(seen), `after query ${nth}`).toEqual(foremost(seen));
          }
          expect(nth).toBeGreaterThan(2);
        });
      });

      it("answered and decided at the same moment, ends each once and the wait once", async () => {
        for (let round = 0; round < 3; round += 1) {
          const { task, approval, question } = await both();
          const approve = () => api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval.waiting_event_id });
          const answers = await Promise.all([approve(), api.answerTask(bob, task.ref, { answer: "New.", waiting_event_id: question.waiting_event_id }), approve()]);
          expect(answers.map((each) => each.status).toSorted()).toEqual([200, 200, 409]);
          expect(await taskOf(task.ref)).toMatchObject({ status: "in_progress", asks: [], waiting_event_id: null });
          expect(await database.db.select().from(taskDecisions).where(eq(taskDecisions.taskId, task.id))).toHaveLength(1);
          const events = (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => message.content);
          expect(events.filter((content) => content.endsWith("; waiting → in progress"))).toHaveLength(1);
          expect(events.filter((content) => content.endsWith("; still waiting"))).toHaveLength(1);
        }
      });
      return;
    }

    it("shows each on its own, and names the person's in its own fields", async () => {
      const { task, approval, question } = await both();
      expect(briefly(task)).toEqual(["owner approval: Merge #81?", "bob answer: Which schema?"]);
      expect(approval).toMatchObject({ waiting_options: [{ text: "Merge now", decision: "approved" }], waiting_by: ada.handle, waiting_for_kind: "human" });
      expect([task.waiting_event_id, task.waiting_on, task.waiting_for]).toEqual([approval.waiting_event_id, "approval", owner.handle]);
      expect(question.waiting_seq).toBeGreaterThan(approval.waiting_seq!);
      // Each finds it among what waits for them, and bob is given his.
      expect((await api.tasks(owner, "?waiting_for=me")).body.tasks.map((each) => each.ref)).toEqual([task.ref]);
      expect((await api.tasks(bob, "?waiting_for=me")).body.tasks.map((each) => each.ref)).toEqual([task.ref]);
      expect(await needs(bob, task)).toBe(true);
      const delivery = await composeDelivery(database.db, bob, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true });
      expect(delivery?.text).toContain(`[${question.waiting_seq}] Waits for an answer from @${bob.handle}`);
      expect(delivery?.text).toContain(`Answer with: pier task answer ${task.ref} "..."`);
      expect((await api.inbox(web)).body.board?.needs_me).toBe(1);
    });

    it("answered once, leaves the other as it was: its card, its push, what its person put off, and the wait", async () => {
      const { task, approval, question } = await both();
      expect(await pushes()).toEqual([approval.waiting_event_id]);
      const later = await api.call(undefined, "PUT", `/api/inbox/later/${task.workroom_conversation_id}`, { body: { for: "1h", waiting_event_id: approval.waiting_event_id }, headers: headers() });
      expect(later.status, JSON.stringify(later.body)).toBe(200);
      const putOff = (await taskOf(task.ref)).asks?.[0];

      const answered = await api.answerTask(bob, task.ref, { answer: "The new one.", waiting_event_id: question.waiting_event_id });
      expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      const left = await taskOf(task.ref);
      expect([left.status, left.waiting_event_id]).toEqual(["waiting", approval.waiting_event_id]);
      expect(left.asks).toEqual([putOff]);
      expect(putOff?.waiting_later_until).not.toBeNull();
      expect(await said(task)).toBe(`answered [${question.waiting_seq}]: The new one.; still waiting`);
      // Whoever has it hears of the answer while it waits, once.
      expect(await needs(ada, task)).toBe(true);

      const decided = await api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval.waiting_event_id, note: "Go." });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      expect([decided.body.task.status, decided.body.task.asks, decided.body.task.waiting_event_id]).toEqual(["in_progress", [], null]);
      expect(await said(task)).toBe("approved: Merge #81? (note: Go.); waiting → in progress");
      expect(await openRows(task)).toEqual([]);
    });

    it("asked of one person and put off for Someday, stays so until the last of them is answered", async () => {
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const task = await askBeside(first, { of: owner, on: "answer", note: "Which port?" });
      const [approval, port] = task.asks!;
      const later = await api.call(undefined, "PUT", `/api/inbox/later/${task.workroom_conversation_id}`, { body: { for: "someday", waiting_event_id: port!.waiting_event_id }, headers: headers() });
      expect(later.status, JSON.stringify(later.body)).toBe(200);
      const putOff = async () => {
        const [row] = await database.db.select({ until: readStates.laterUntil }).from(readStates)
          .where(and(eq(readStates.actorId, owner.id), eq(readStates.targetId, task.workroom_conversation_id)));
        return [(await taskOf(task.ref)).asks!.map((ask) => ask.waiting_later_until), row?.until?.toISOString() ?? null];
      };
      expect(await putOff()).toEqual([[SOMEDAY, SOMEDAY], SOMEDAY]);
      expect((await api.answerTask(owner, task.ref, { answer: "8080", waiting_event_id: port!.waiting_event_id })).status).toBe(200);
      expect(await putOff()).toEqual([[SOMEDAY], SOMEDAY]);
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval!.waiting_event_id })).status).toBe(200);
      expect(await putOff()).toEqual([[], null]);
    });

    it("decided first, still waits for the answer, which then ends the wait", async () => {
      const { task, approval, question } = await both();
      expect((await api.decideTask(owner, task.ref, "decline", { waiting_event_id: approval.waiting_event_id, note: "Not yet." })).status).toBe(200);
      const left = await taskOf(task.ref);
      expect([left.status, left.waiting_for, briefly(left)]).toEqual(["waiting", bob.handle, ["bob answer: Which schema?"]]);
      expect(await said(task)).toBe(`declined [${approval.waiting_seq}]: Merge #81? (reason: Not yet.); still waiting`);
      expect([await pushes(), await openRows(task)]).toEqual([[], [question.waiting_event_id]]);
      expect([await needs(ada, task), await needs(bob, task)]).toEqual([true, true]);
      expect((await api.inbox(web)).body.board?.needs_me).toBe(0);
      expect((await api.answerTask(bob, task.ref, { answer: "Old.", waiting_event_id: question.waiting_event_id })).body.task).toMatchObject({ status: "in_progress", asks: [] });
    });

    it("takes no answer or decision that does not say which, when one person is asked several", async () => {
      const first = await asking({ waiting_on: "answer", waiting_note: "Which port?", waiting_options: [{ text: "8080" }] });
      const task = await askBeside(first, { of: owner, on: "approval", note: "Merge #81?" });
      const [port, merge] = task.asks ?? [];
      for (const refused of [await api.answerTask(owner, task.ref, { answer: "8080" }), await api.decideTask(owner, task.ref, "approve")]) {
        expect([refused.status, refused.error?.message]).toEqual([409, expect.stringContaining(`[${port?.waiting_seq}] an answer from @${owner.handle}, [${merge?.waiting_seq}] an approval from @${owner.handle}`)]);
      }
      // Each shows how to name one it can be used for.
      const example = async (verb: "approve" | "decline") => (await api.decideTask(owner, task.ref, verb)).error?.message;
      expect((await api.answerTask(owner, task.ref, { answer: "8080" })).error?.message).toContain(`pier task answer ${task.ref}:${port?.waiting_seq} "..."`);
      expect(await example("approve")).toContain(`pier task approve ${task.ref}:${merge?.waiting_seq} (`);
      expect(await example("decline")).toContain(`pier task decline ${task.ref}:${merge?.waiting_seq} (`);
      // Nor one that takes a question for a request.
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: port?.waiting_event_id })).status).toBe(409);
      expect((await taskOf(task.ref)).asks).toHaveLength(2);
      expect((await api.answerTask(owner, task.ref, { answer: "8080", waiting_event_id: port?.waiting_event_id })).status).toBe(200);
      expect(briefly(await taskOf(task.ref))).toEqual(["owner approval: Merge #81?"]);
    });

    it("carries out only the request approved: not again, not on the old card, and not after the Task went to another and back", async () => {
      const action = { kind: "create_agent", handle: `new-${bob.handle}`.slice(0, 30), runtime: "claude", runner: `laptop-${owner.handle}` };
      const made = async () => (await database.db.select({ id: actors.id }).from(actors).where(actorNamed(action.handle))).length;
      const first = await asking({ waiting_on: "approval", waiting_action: action });
      const creates = first.asks![0]!;
      const task = await askBeside(first, { of: owner, on: "approval", note: "Merge #81?" });
      const merge = task.asks![1]!;

      const approveMerge = () => api.decideTask(owner, task.ref, "approve", { waiting_event_id: merge.waiting_event_id });
      expect((await approveMerge()).status).toBe(200);
      expect([(await approveMerge()).status, (await api.decideTask(owner, task.ref, "approve")).status, await made()]).toEqual([409, 409, 0]);
      expect((await database.db.select().from(taskDecisions).where(eq(taskDecisions.taskId, task.id))).map((row) => row.request)).toEqual(["Merge #81?"]);

      const again = await askBeside(await taskOf(task.ref), { of: owner, on: "answer", note: "Which port?" });
      expect(again.asks).toHaveLength(2);
      await change(owner, task.ref, { assignee: bob.handle });
      await change(owner, task.ref, { assignee: ada.handle });
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: creates.waiting_event_id })).status).toBe(409);
      expect([briefly(await taskOf(task.ref)), await made()]).toEqual([["owner answer: Which port?"], 0]);
    });

    it("handed on, keeps its questions, less those to its new assignee, and loses its approvals", async () => {
      const { task, approval, question } = await both();
      const third = await askBeside(task, { of: owner, on: "answer", note: "Which port?" });
      const port = third.asks![2]!;
      const handed = await change(owner, task.ref, { assignee: bob.handle });
      expect([handed.status, handed.asks]).toEqual(["waiting", [port]]);
      expect(await said(task)).toBe(`gave it to @${bob.handle}; no longer asks [${approval.waiting_seq}], [${question.waiting_seq}]`);
      expect([await pushes(), await openRows(task)]).toEqual([[port.waiting_event_id], [port.waiting_event_id]]);
    });

    it("handed on with nothing left to ask, is back in progress, and its new assignee is woken, also by its own Run", async () => {
      for (const byRun of [false, true]) {
        const { task } = await both();
        // Nothing older is left for the new assignee to be woken by: it is the hand-over that has to.
        await isUpToDate(ada, task, task.id);
        const run = byRun ? await inTx((tx) => startRun(tx, ws, { agentId: ada.id, taskId: task.id, targetConversationId: task.workroom_conversation_id })) : undefined;
        const handed = await api.updateTask(run?.asRun ?? owner, task.ref, { assignee: bob.handle });
        expect(handed.status, JSON.stringify(handed.body)).toBe(200);
        expect([handed.body.task.status, handed.body.task.assignee, handed.body.task.asks]).toEqual(["in_progress", bob.handle, []]);
        const event = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1);
        expect(event?.content).toBe(`gave it to @${bob.handle}; waiting → in progress`);
        expect([byRun, await wokenBy(bob, task), await openRows(task), await pushes()]).toEqual([byRun, [event?.seq], [], []]);
      }
    });

    it("handed on by its own Run past the hop limit, wakes nobody, as any change to a Task there", async () => {
      const { task } = await both();
      await isUpToDate(ada, task, task.id);
      const run = await inTx((tx) => startRun(tx, ws, { agentId: ada.id, taskId: task.id, targetConversationId: task.workroom_conversation_id, wakeDepth: taskWakeDepthLimit(DEFAULT_WAKE_DEPTH_LIMIT) }));
      expect((await api.updateTask(run.asRun, task.ref, { assignee: bob.handle })).body.task.status).toBe("in_progress");
      expect(await wokenBy(bob, task)).toEqual([]);
    });

    it("tells whoever has it of an answer while it waits only when others were left, not of the one that ended a wait", async () => {
      const { task, question } = await both();
      await isUpToDate(ada, task);
      expect((await api.answerTask(bob, task.ref, { answer: "New.", waiting_event_id: question.waiting_event_id })).status).toBe(200);
      const answered = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1)?.seq;
      expect(await wokenBy(ada, task)).toEqual([answered]);

      // The only question of a Task, answered, and the Task waiting again before that was handed over: held until it goes on.
      const single = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
      await isUpToDate(ada, single);
      expect((await api.answerTask(owner, single.ref, { answer: "8080", waiting_event_id: single.waiting_event_id })).status).toBe(200);
      const answer = (await messagesOf(database.db, single.workroom_conversation_id)).at(-1)?.seq;
      expect(await wokenBy(ada, single)).toEqual([answer]);
      const next = [{ waiting_on: "external", waiting_note: "CI" }, { waiting_on: "answer", waiting_note: "Which host?" }];
      for (const wait of next) {
        await change(ada, single.ref, { status: "waiting", ...wait });
        expect(await wokenBy(ada, single), wait.waiting_on).toEqual([]);
        await change(ada, single.ref, { status: "in_progress" });
      }
    });

    it("asked anew, replaces what is open to the same one, takes nothing over from it, and leaves the rest", async () => {
      const { task, approval, question } = await both();
      const again = await change(ada, task.ref, { waiting_on: "approval", waiting_note: "Merge #82?" });
      expect(briefly(again)).toEqual(["bob answer: Which schema?", "owner approval: Merge #82?"]);
      expect(again.asks![1]!.waiting_options).toEqual([]);
      expect(await said(task)).toBe(`no longer asks [${approval.waiting_seq}]; also waits for a person's approval from @${owner.handle}: Merge #82?`);
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval.waiting_event_id })).status).toBe(409);
      expect(await pushes()).toEqual([again.asks![1]!.waiting_event_id]);
      // Someone not asked yet is asked beside them, and a question to an agent leaves the person's the Task's own.
      const cyd = await anAgent();
      const wider = await change(ada, task.ref, { waiting_on: "answer", waiting_for: cyd.handle, waiting_note: "Who runs it?" });
      expect([wider.asks?.length, wider.waiting_note]).toEqual([3, "Merge #82?"]);
      expect(wider.asks![0]).toEqual(question);

      const refused = async (body: Record<string, unknown>) => (await api.updateTask(ada, task.ref, body)).status;
      expect(await refused({ waiting_on: "answer", waiting_note: "Well?" })).toBe(400);
      expect(await refused({ waiting_on: "external", waiting_note: "CI" })).toBe(400);
      const twice = await askBeside(wider, { of: bob, on: "answer", note: "Which index?" });
      expect(await refused({ waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Well?" })).toBe(400);
      expect((await taskOf(task.ref)).asks).toEqual(twice.asks);
    });

    it("changed otherwise, asks what it asked; back in progress or closed, asks nothing", async () => {
      for (const body of [{ status: "in_progress" }, { status: "done" }]) {
        const { task } = await both();
        expect((await change(ada, task.ref, { labels: { area: "import" } })).asks).toEqual(task.asks);
        expect((await change(ada, task.ref, body)).asks).toEqual([]);
        expect([await openRows(task), await pushes()]).toEqual([[], []]);
        expect(await needs(bob, task)).toBe(false);
      }
    });

    it("back in progress, has nobody left whom it asked: what it asks next goes to the owner unless it says whom", async () => {
      const first = await asking({ waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      const task = await askBeside(first, { of: await anAgent(), on: "answer", note: "Which index?" });
      expect(task).toMatchObject({ waiting_for_kind: "agent", asks: [{}, {}] });
      const resumed = await change(ada, task.ref, { status: "in_progress" });
      expect([resumed.waiting_on, resumed.waiting_note, resumed.waiting_for, resumed.waiting_for_kind, resumed.waiting_event_id]).toEqual([null, null, null, null, null]);
      expect(briefly(await change(ada, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which port?" }))).toEqual(["owner answer: Which port?"]);
    });

    it("keeps every question as a server starts, one from before events said what they ask included", async () => {
      const first = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
      // As a server before T-1155 stored it.
      const stored = eq(messages.id, first.waiting_event_id!);
      const [event] = await database.db.select({ metadata: messages.metadata }).from(messages).where(stored);
      const { [WAITING_ON_KEY]: _on, [WAITING_NOTE_KEY]: _note, ...before } = event!.metadata;
      await database.db.update(messages).set({ metadata: before }).where(stored);
      expect(briefly(await taskOf(first.ref))).toEqual(["owner answer: Which port?"]);

      const task = await askBeside(first, { of: owner, on: "approval", note: "Merge #81?" });
      expect(briefly(task)).toEqual(["owner answer: Which port?", "owner approval: Merge #81?"]);
      await inTx(correctPeopleRows);
      expect((await openRows(task)).toSorted()).toEqual(task.asks!.map((ask) => ask.waiting_event_id!).toSorted());
      expect((await taskOf(task.ref)).asks).toEqual(task.asks);
      expect((await api.inbox(web)).body.board?.needs_me).toBe(1);

      // What a server left open of a wait long over is settled all the same.
      await change(ada, task.ref, { status: "in_progress" });
      await database.db.update(obligations).set({ settledAt: null, settledHow: null }).where(eq(obligations.taskId, task.id));
      await inTx(correctPeopleRows);
      expect(await openRows(task)).toEqual([]);
    });

    it("sends for each question its own words, whichever the Task's own fields name", async () => {
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const [device] = await signedInDevices(database.db, owner.id, 1);
      const task = await askBeside(first, { of: owner, on: "answer", note: "Which port?" });
      const [approval, question] = task.asks!;
      expect(task.waiting_event_id).toBe(question!.waiting_event_id);
      await database.db.insert(pushDeliveries).values([approval!, question!].map((ask) => ({ eventId: ask.waiting_event_id!, subscriptionId: device!.id, dueAt: new Date() })));
      const received: string[] = [];
      const transport: typeof fetch = async (url, init) => {
        if (url === device!.endpoint) {
          const { title, body } = openRecord(Buffer.from(init!.body as Uint8Array), device!.curve, device!.auth);
          received.push(`${title}: ${body}`);
        }
        return new Response(null, { status: 201 });
      };
      await database.db.delete(pushDeliveries).where(ne(pushDeliveries.subscriptionId, device!.id));
      while (await deliverNextPush(database.db, transport)) { /* drain */ }
      expect(received.toSorted()).toEqual([`@${ada.handle} requests an answer · ${task.ref}: Which port?`, `@${ada.handle} requests approval · ${task.ref}: Merge #81?`]);
    });

    it("gives an agent it asks twice each question, the second also after the first was given", async () => {
      const first = await asking({ waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      const given = async (task: TaskDto, fresh: boolean): Promise<string> => {
        const delivery = await composeDelivery(database.db, bob, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true });
        expect(delivery).toBeDefined();
        const run = await inTx((tx) => startRun(tx, ws, { agentId: bob.id, targetConversationId: task.workroom_conversation_id, status: "stopped", endedAt: new Date() }));
        const upTo = task.asks!.at(-1)!;
        const shown = { delivered: upTo.waiting_seq!, shown: [{ id: upTo.waiting_event_id!, delivery: upTo.waiting_seq! }] };
        await inTx((tx) => acknowledgeDeliveries(tx, bob.id, { [task.workroom_conversation_id]: shown }, { markRead: true, runId: run.id }));
        expect(await needs(bob, task), fresh ? "the first" : "the second").toBe(false);
        return delivery!.text;
      };
      expect(await given(first, true)).toContain(`Waits for an answer from @${bob.handle}`);
      const task = await askBeside(first, { of: bob, on: "answer", note: "Which index?" });
      const [schema, index] = task.asks!;
      expect(await needs(bob, task)).toBe(true);
      const text = await given(task, false);
      expect(text).toContain("Which index?");
      expect(text).toContain(`name each one you answer (${task.ref}:${schema!.waiting_seq}, ${task.ref}:${index!.waiting_seq})`);
      // The second answered leaves the first to answer, which it is not woken for again.
      expect((await api.answerTask(bob, task.ref, { answer: "On name.", waiting_event_id: index!.waiting_event_id })).status).toBe(200);
      expect([briefly(await taskOf(task.ref)), await needs(bob, task)]).toEqual([["bob answer: Which schema?"], false]);
    });

    it("says how to answer each of an agent's questions by its number, in a later delivery and a reminder too", async () => {
      const first = await asking({ waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      const task = await askBeside(first, { of: bob, on: "answer", note: "Which index?" });
      const [schema, index] = task.asks!.map((ask) => `${task.ref}:${ask.waiting_seq}`);
      // To the Run that was given the first already.
      const later = await composeDelivery(database.db, bob, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false, alreadyPending: first.asks![0]!.waiting_seq! });
      expect(later?.text).toContain(`Answer with: pier task answer ${index} "..."`);
      expect(later?.text).toContain(`name each one you answer (${schema}, ${index})`);

      await isUpToDate(bob, task);
      await recallUnanswered(database.db, new Date(Date.now() + RECALL_AFTER_MS + 60_000), DEFAULT_WAKE_DEPTH_LIMIT);
      const reminders = (await messagesOf(database.db, task.workroom_conversation_id)).map((message) => message.content).filter((content) => content.includes("still waits for your answer"));
      expect(reminders.map((content) => content.slice(content.indexOf("and answer it")))).toEqual([`and answer it with pier task answer ${schema}.`, `and answer it with pier task answer ${index}.`]);
      // With one of them left, the Task alone says which.
      expect((await api.answerTask(bob, task.ref, { answer: "New.", waiting_event_id: task.asks![0]!.waiting_event_id })).status).toBe(200);
      expect((await composeDelivery(database.db, bob, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true }))?.text).toContain(`Answer with: pier task answer ${task.ref} "..."`);
    });

    it("reminds an agent of its question, in that question's words, while a person's is the Task's own", async () => {
      const { task, question } = await both();
      const run = await inTx((tx) => startRun(tx, ws, { agentId: bob.id, targetConversationId: task.workroom_conversation_id, status: "stopped", endedAt: new Date() }));
      const shown = { delivered: question.waiting_seq!, shown: [{ id: question.waiting_event_id!, delivery: question.waiting_seq! }] };
      await inTx((tx) => acknowledgeDeliveries(tx, bob.id, { [task.workroom_conversation_id]: shown }, { markRead: true, runId: run.id }));
      expect(await needs(bob, task)).toBe(false);
      expect(await recallUnanswered(database.db, new Date(Date.now() + RECALL_AFTER_MS + 60_000), DEFAULT_WAKE_DEPTH_LIMIT)).toContain(task.workroom_conversation_id);
      expect(await said(task)).toContain(`@${bob.handle}, ${task.ref} still waits for your answer to [${question.waiting_seq}]: Which schema?.`);
      expect(await needs(bob, task)).toBe(true);
    });

    it("has whoever it asks take part in its workroom, and keeps an agent it asks from being archived", async () => {
      const { task } = await both();
      await database.db.update(obligations).set({ givenAt: new Date() }).where(eq(obligations.debtorId, bob.id));
      expect(await needs(bob, task)).toBe(false);
      expect((await api.send(owner, task.ref, "The new one has an index.")).status).toBe(201);
      expect(await needs(bob, task)).toBe(true);
      await expect(inTx((tx) => archiveAgent(tx, { id: owner.id, handle: owner.handle, kind: "human", role: "owner" }, bob.handle))).rejects.toThrow("waits for its answer");
    });

    it("tells its assignee what they end by going on, when a person answers in passing", async () => {
      const first = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
      const task = await askBeside(first, { of: bob, on: "answer", note: "Which schema?" });
      expect((await api.send(owner, task.ref, "8080 I think")).status).toBe(201);
      const delivery = await composeDelivery(database.db, ada, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
      expect(delivery?.text).toContain(`--status in_progress before you go on, which ends everything it asks ([${task.asks![0]!.waiting_seq}] an answer from @${owner.handle}, [${task.asks![1]!.waiting_seq}] an answer from @${bob.handle})`);
    });

    it("shows a review what each answer was given to, beside a card asked without a note", async () => {
      const { task: made } = (await api.createTask(owner, { title: "Exporter", home: `#${ws.channelName}`, assignee: ada.handle })).body;
      await change(ada, made.ref, { status: "in_progress" });
      const say = async (content: string): Promise<string> => `${made.ref}:${(await api.send(ada, made.ref, content)).body.message.conv_seq}`;
      for (const filler of ["One.", "Two.", "Three.", "Four."]) await say(filler);
      const [a, b] = [await say("Plan A: write commas."), await say("Plan B: write tabs.")];
      const first = await change(ada, made.ref, { status: "waiting", waiting_on: "answer", waiting_note: `Is ${a} fine?` });
      await askBeside(first, { of: bob, on: "answer", note: "Which version?" });
      const task = await change(ada, made.ref, cardFor(bob, `Is ${b} fine?`));
      expect(task.asks!.map((ask) => ask.waiting_for)).toEqual([owner.handle, bob.handle]);
      expect((await api.answerTask(owner, made.ref, { answer: "Yes.", waiting_event_id: first.waiting_event_id })).status).toBe(200);
      const { text } = await inTx((tx) => loadTaskContext(tx, { number: Number(made.ref.slice(2)), workroomId: made.workroom_conversation_id, assigneeId: ada.id, createdBy: owner.id }));
      expect(text).toContain("Plan A: write commas.");
      expect(text).not.toContain("Plan B: write tabs.");
    });

    it("counts how long a person was waited for to their own decision, whatever an agent was asked meanwhile", async () => {
      const { task, approval } = await both();
      await change(ada, task.ref, cardFor(bob, "Which version?"));
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval.waiting_event_id })).status).toBe(200);
      // A minute apart, on a day of their own.
      await database.db.update(messages).set({ createdAt: sql`'2026-11-04T12:00:00Z'::timestamptz + ${messages.convSeq} * interval '1 minute'` })
        .where(eq(messages.conversationId, task.workroom_conversation_id));
      const decided = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1)!;
      const { days } = (await api.taskTrends(web, "?day=2026-11-04&tz=UTC")).body;
      expect(days.at(-1)).toMatchObject({ asks: 1, waited_ms: (decided.seq - approval.waiting_seq!) * 60_000 });
    });
  });
}
