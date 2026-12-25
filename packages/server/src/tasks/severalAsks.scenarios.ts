import { randomUUID } from "node:crypto";

import { and, eq, ne, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { inboxAttentionCount, SESSION_KEY_HEADER, SOMEDAY, type TaskDto } from "@pier/shared/protocol";

import { archiveAgent } from "../actors/agentArchive.ts";
import { actorNamed } from "../actors/handles.ts";
import { actors, messages, obligations, pushDeliveries, readStates, taskDecisions, tasks } from "../db/schema.ts";
import { messagesOf, startRun, type TestActor } from "../db/testing.ts";
import { correctPeopleRows } from "../obligations/peopleAtStart.ts";
import { RECALL_AFTER_MS, recallUnanswered } from "../obligations/recall.ts";
import { loadTaskContext } from "../panels/taskContext.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT } from "../runs/wake.ts";
import { foremostAsk, WAITING_NOTE_KEY, WAITING_ON_KEY } from "./asks.ts";
import { askingTasks, type OpenDatabase } from "./severalAsksTesting.ts";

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

/** A Task that asks several things at once (T-1155). */
export function describeSeveralAsks(
  where: string,
  open: OpenDatabase,
  { concurrent }: { readonly concurrent: boolean },
): void {
  describe(`a Task that asks several things at once, ${where}`, () => {
    const bench = askingTasks(open);
    const { inTx, anAgent, taskOf, change, said, briefly, needs, isUpToDate, pushes, openRows, asking, askBeside, both } = bench;
    let { database, api, ws, owner, ada, bob, web } = {} as ReturnType<typeof bench.now>;
    beforeEach(() => {
      ({ database, api, ws, owner, ada, bob, web } = bench.now());
    });

    const headers = () => ({ host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", cookie: web.cookie, [SESSION_KEY_HEADER]: web.sessionKey });
    const listed = async (ref: string): Promise<TaskDto> => (await api.tasks(owner)).body.tasks.find((each) => each.ref === ref)!;

    const readAround = (nth: number, read: () => Promise<TaskDto>, write: () => Promise<unknown>) =>
      readWithWrite((database.db as unknown as { readonly $client: Queries }).$client, nth, read, write);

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

    it("asks another beside what it asks, which stays as it was: its event, its buttons, its push and what its person put off", async () => {
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?", waiting_options: [{ text: "Merge now", decision: "approved" }] });
      const task = await change(ada, first.ref, { waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      expect([briefly(task), task.waiting_event_id]).toEqual([["owner approval: Merge #81?", "bob answer: Which schema?"], first.waiting_event_id]);
      expect(task.asks![0]).toEqual(first.asks![0]);
      expect(await said(task)).toBe(`also waits for an answer from @${bob.handle}: Which schema?`);
      expect(await pushes()).toEqual([first.waiting_event_id]);

      const later = await api.call(undefined, "PUT", `/api/inbox/later/${first.workroom_conversation_id}`, { body: { for: "1h", waiting_event_id: first.waiting_event_id }, headers: headers() });
      expect(later.status, JSON.stringify(later.body)).toBe(200);
      const [approval] = (await taskOf(first.ref)).asks!;
      expect(approval!.waiting_later_until).not.toBeNull();
      const wider = await change(ada, first.ref, { waiting_on: "answer", waiting_for: (await anAgent()).handle, waiting_note: "Which index?" });
      expect([wider.asks!.length, wider.asks![0]]).toEqual([3, approval]);
      // Something new for the person themself brings back what they put off, as ever.
      const more = await askBeside(task, { of: owner, on: "approval", note: "Merge #82?" });
      expect(more.asks!.map((ask) => ask.waiting_later_until)).toEqual([null, null, null, null]);
    });

    it("counts for its person once for each thing asked of them, however many questions a card has, and nothing else beside", async () => {
      const count = async () => inboxAttentionCount((await api.inbox(web)).body);
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const task = await askBeside(first, { of: owner, on: "approval", note: "Merge #82?" });
      expect(await count()).toBe(2);
      const later = `/api/inbox/later/${task.workroom_conversation_id}`;
      expect((await api.call(undefined, "PUT", later, { body: { for: "1h", waiting_event_id: task.waiting_event_id }, headers: headers() })).status).toBe(200);
      expect(await count()).toBe(0);
      expect((await api.call(undefined, "DELETE", later, { headers: headers() })).status).toBe(200);
      // Not what an agent is asked, nor a mention in the same workroom.
      await askBeside(task, { of: bob, on: "answer", note: "Which schema?" });
      expect((await api.send(ada, task.ref, { content: `@${owner.handle} both are green.`, force: true })).status).toBe(201);
      expect(await count()).toBe(2);

      const decide = (nth: number) => api.decideTask(owner, task.ref, "approve", { waiting_event_id: task.asks![nth]!.waiting_event_id });
      expect((await decide(0)).status).toBe(200);
      expect(await count()).toBe(1);
      expect((await decide(1)).status).toBe(200);
      // The mention is still unread, and is what needs them now.
      expect(await count()).toBe(1);
      expect((await api.markAllRead(owner, { kind: "task" })).status).toBe(200);
      expect(await count()).toBe(0);

      const options = [{ text: "One" }, { text: "Two" }];
      const card = await asking({ waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Two things.", waiting_questions: [{ text: "Which port?", options }, { text: "Which host?", options }] });
      expect(await count()).toBe(1);
      // As one that has waited since before its event was kept: nothing is on record of it.
      await inTx(async (tx) => {
        await tx.delete(obligations).where(eq(obligations.causeId, card.waiting_event_id!));
        await tx.update(tasks).set({ waitingEventId: null }).where(eq(tasks.id, card.id));
      });
      expect(await count()).toBe(1);
    });

    it("counts up to 99 of what one Task asks its person, and says when there are more", async () => {
      const { waiting_event_id: event } = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const more = (from: number, to: number) =>
        inTx(async (tx) => {
          const [asked] = await tx.select().from(messages).where(eq(messages.id, event!));
          const [owed] = await tx.select().from(obligations).where(eq(obligations.causeId, event!));
          const copies = Array.from({ length: to - from }, (_, nth) => ({ ...asked!, id: randomUUID(), convSeq: asked!.convSeq + from + nth + 1 }));
          await tx.insert(messages).values(copies);
          await tx.insert(obligations).values(copies.map(({ id, convSeq }) => ({ ...owed!, id: undefined, causeId: id, causeSeq: convSeq })));
        });
      await more(0, 98);
      expect((await api.inbox(web)).body.board).toMatchObject({ needs_me: 99, needs_me_capped: false });
      await more(98, 99);
      expect((await api.inbox(web)).body.board).toMatchObject({ needs_me: 99, needs_me_capped: true });
    });

    it("asks the same one again in place of what is open to them, or beside it when told to, and says which it replaced", async () => {
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?", waiting_options: [{ text: "Merge now", decision: "approved" }] });
      const ask = (body: Record<string, unknown>) => api.updateTask(ada, first.ref, { waiting_on: "approval", ...body });
      const reworded = (await ask({ waiting_note: "Merge #81 at 1a2b3c4?" })).body;
      expect([briefly(reworded.task), reworded.replaced_seq]).toEqual([["owner approval: Merge #81 at 1a2b3c4?"], first.asks![0]!.waiting_seq]);
      const second = (await ask({ waiting_note: "Merge #82?", waiting_also: true })).body;
      expect([briefly(second.task), second.replaced_seq]).toEqual([["owner approval: Merge #81 at 1a2b3c4?", "owner approval: Merge #82?"], undefined]);
      expect(second.task.asks!.map((each) => each.waiting_options)).toEqual([[], []]);
      // Sent twice, it is one question.
      const again = (await ask({ waiting_note: "Merge #82?", waiting_also: true })).body;
      expect([again.task.asks, again.replaced_seq]).toEqual([second.task.asks, undefined]);

      // Two are open to the owner: one more has to say which it replaces, and replaces that alone.
      const [one, two] = second.task.asks!;
      const untold = await ask({ waiting_note: "Merge #82 at 5d6e7f8?" });
      expect([untold.status, untold.error?.message]).toEqual([400, expect.stringContaining(`[${one!.waiting_seq}] an approval from @${owner.handle}, [${two!.waiting_seq}] an approval from @${owner.handle}`)]);
      expect(untold.error?.message).toContain(`pier task block ${first.ref}:${one!.waiting_seq} --reason "..."`);
      const named = (await ask({ waiting_note: "Merge #82 at 5d6e7f8?", waiting_replaces: two!.waiting_event_id })).body;
      expect([briefly(named.task), named.replaced_seq, named.task.asks![0]]).toEqual([["owner approval: Merge #81 at 1a2b3c4?", "owner approval: Merge #82 at 5d6e7f8?"], two!.waiting_seq, one]);
      expect((await pushes()).toSorted()).toEqual(named.task.asks!.map((each) => each.waiting_event_id).toSorted());
      // Not one it asks no more, and not both ways at once.
      expect((await ask({ waiting_note: "Merge?", waiting_replaces: two!.waiting_event_id })).status).toBe(409);
      expect((await ask({ waiting_note: "Merge?", waiting_replaces: one!.waiting_event_id, waiting_also: true })).status).toBe(400);
      expect((await taskOf(first.ref)).asks).toEqual(named.task.asks);
    });

    it("takes two requests for one only when all that is shown with them is the same", async () => {
      const card = (text: string) => ({ waiting_on: "answer", waiting_for: owner.handle, waiting_questions: [{ text, options: [{ text: "Yes" }, { text: "No" }] }] });
      const first = await asking(card("Keep the old flag?"));
      const ask = async (body: Record<string, unknown>) => (await api.updateTask(ada, first.ref, body)).body;
      const beside = { ...card("Change the docs too?"), waiting_also: true };
      const two = await ask(beside);
      expect([two.task.asks!.map((each) => each.waiting_questions[0]?.text), two.replaced_seq]).toEqual([["Keep the old flag?", "Change the docs too?"], undefined]);
      expect(two.task.asks![0]).toEqual(first.asks![0]);
      expect((await ask(beside)).task.asks).toEqual(two.task.asks);
      // In the same words with other buttons, or with none.
      const words = { waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which port?", waiting_also: true };
      const offered = { ...words, waiting_options: [{ text: "80" }, { text: "8080" }] };
      expect((await ask(offered)).task.asks).toHaveLength(3);
      expect((await ask({ ...words, waiting_options: [{ text: "80" }, { text: "443" }] })).task.asks).toHaveLength(4);
      expect((await ask(words)).task.asks).toHaveLength(5);
      expect((await ask(offered)).task.asks).toHaveLength(5);
      // Without being told to stand beside them, one that is none of these has to say which it replaces.
      expect((await api.updateTask(ada, first.ref, card("Drop the old flag?"))).status).toBe(400);

      // One the server would carry out: the same when it would do the same, said to be for the same reason.
      const held = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
      const creates = (handle: string, why?: string) => ({
        waiting_on: "approval", waiting_also: true, waiting_action: { kind: "create_agent", handle: `${handle}-${bob.handle}`.slice(0, 30), runtime: "claude", runner: `laptop-${owner.handle}` },
        ...(why === undefined ? {} : { waiting_note: why }),
      });
      const once = await change(ada, held.ref, creates("other"));
      expect(once.asks).toHaveLength(2);
      expect((await change(ada, held.ref, creates("other"))).asks).toEqual(once.asks);
      expect((await change(ada, held.ref, creates("other", "For the docs"))).asks).toHaveLength(3);
      const three = await change(ada, held.ref, creates("another"));
      expect(three.asks).toHaveLength(4);
      // Sent once more without "beside", it is found among them all the same.
      const { waiting_also: _also, ...alone } = creates("other");
      expect((await change(ada, held.ref, alone)).asks).toEqual(three.asks);
      // Looking like it, but asking for no such thing.
      const plain = once.asks![1]!;
      const alike = await change(ada, held.ref, { waiting_on: "approval", waiting_note: plain.waiting_note, waiting_options: plain.waiting_options, waiting_also: true });
      expect(alike.asks!.map((each) => each.waiting_action === null)).toEqual([true, false, false, false, true]);
    });

    it("takes over none of the held action or the options of the request it replaces or stands beside", async () => {
      const action = { kind: "create_agent", handle: `new-${bob.handle}`.slice(0, 30), runtime: "claude", runner: `laptop-${owner.handle}` };
      const first = await asking({ waiting_on: "approval", waiting_action: action });
      const beside = await askBeside(first, { of: owner, on: "approval", note: "Merge #81?" });
      expect(beside.asks!.map((ask) => [ask.waiting_action === null, ask.waiting_options.length])).toEqual([[false, 2], [true, 0]]);
      const replaced = await change(ada, first.ref, { waiting_on: "approval", waiting_note: "Merge #82?", waiting_replaces: first.waiting_event_id });
      expect(replaced.asks!.map((ask) => [ask.waiting_note, ask.waiting_action, ask.waiting_options])).toEqual([["Merge #81?", null, []], ["Merge #82?", null, []]]);
      for (const ask of replaced.asks!) expect((await api.decideTask(owner, first.ref, "approve", { waiting_event_id: ask.waiting_event_id })).status).toBe(200);
      expect(await database.db.select({ id: actors.id }).from(actors).where(actorNamed(action.handle))).toEqual([]);
    });

    it("asked again in the same words without its held action, is another request, and the card that held it does nothing", async () => {
      const action = { kind: "create_agent", handle: `new-${bob.handle}`.slice(0, 30), runtime: "claude", runner: `laptop-${owner.handle}` };
      for (const replaces of [true, false]) {
        const first = await asking({ waiting_on: "approval", waiting_action: action });
        // What does not touch the request leaves it as it is.
        const renamed = await change(ada, first.ref, { title: "Ship the exporter", status: "waiting" });
        expect(renamed.asks).toEqual(first.asks);
        const plain = await change(ada, first.ref, {
          status: "waiting", waiting_on: "approval", waiting_note: first.waiting_note, waiting_options: first.waiting_options,
          ...(replaces ? { waiting_replaces: first.waiting_event_id } : {}),
        });
        expect([plain.asks?.length, plain.waiting_action, plain.waiting_note]).toEqual([1, null, first.waiting_note]);
        expect((await api.decideTask(owner, first.ref, "approve", { waiting_event_id: first.waiting_event_id })).status).toBe(409);
        expect((await api.decideTask(owner, first.ref, "approve", { waiting_event_id: plain.waiting_event_id })).status).toBe(200);
      }
      expect(await database.db.select({ id: actors.id }).from(actors).where(actorNamed(action.handle))).toEqual([]);
    });

    it("asks whom it asks already when not told whom, also beside that, and has to be told when it asks several", async () => {
      const first = await asking({ waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      const beside = await change(ada, first.ref, { waiting_on: "answer", waiting_note: "Which index?", waiting_also: true });
      expect(briefly(beside)).toEqual(["bob answer: Which schema?", "bob answer: Which index?"]);
      const task = await askBeside(beside, { of: owner, on: "approval", note: "Merge #81?" });
      const untold = await api.updateTask(ada, task.ref, { waiting_on: "answer", waiting_note: "Which port?", waiting_also: true });
      expect([untold.status, untold.error?.message]).toEqual([400, expect.stringContaining("say whom you ask now (waiting_for, or --for @handle)")]);
      // An approval is the owner's, whoever else is asked.
      expect(briefly(await change(ada, task.ref, { waiting_on: "approval", waiting_note: "Merge #82?" }))).toEqual(["bob answer: Which schema?", "bob answer: Which index?", "owner approval: Merge #82?"]);
    });

    it("waits for something outside Pier only with nothing asked, and asking someone ends that", async () => {
      const task = await asking({ waiting_on: "external", waiting_note: "The vendor" });
      const asked = await api.updateTask(ada, task.ref, { waiting_on: "answer", waiting_note: "Which port?" });
      expect([briefly(asked.body.task), asked.body.replaced_seq]).toEqual([["owner answer: Which port?"], undefined]);
      const refused = await api.updateTask(ada, task.ref, { waiting_on: "external", waiting_note: "The vendor" });
      expect([refused.status, refused.error?.message]).toEqual([400, expect.stringContaining(`still asks [${asked.body.task.asks![0]!.waiting_seq}] an answer from @${owner.handle}`)]);
      expect(await taskOf(task.ref)).toMatchObject({ waiting_on: "answer", waiting_event_id: asked.body.task.waiting_event_id });
    });

    it("handed on with its one request for approval open, asks no more: the old card does nothing, also once it is back", async () => {
      const task = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const handed = await change(owner, task.ref, { assignee: bob.handle });
      expect([handed.status, handed.asks]).toEqual(["in_progress", []]);
      expect(await needs(bob, task)).toBe(true);
      await change(owner, task.ref, { assignee: ada.handle });
      expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: task.waiting_event_id })).status).toBe(409);
      expect([await pushes(), await database.db.select().from(taskDecisions).where(eq(taskDecisions.taskId, task.id))]).toEqual([[], []]);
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
      expect((await api.inbox(web)).body.board?.needs_me).toBe(2);

      // What a server left open of a wait long over is settled all the same.
      await change(ada, task.ref, { status: "in_progress" });
      await database.db.update(obligations).set({ settledAt: null, settledHow: null }).where(eq(obligations.taskId, task.id));
      await inTx(correctPeopleRows);
      expect(await openRows(task)).toEqual([]);
    });

    it("refuses to ask what would drop a question from before those were kept, and leaves that as it was", async () => {
      for (const kept of ["nothing", "its event"]) {
        const first = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
        await database.db.delete(obligations).where(eq(obligations.causeId, first.waiting_event_id!));
        if (kept === "nothing") await database.db.update(tasks).set({ waitingEventId: null }).where(eq(tasks.id, first.id));
        const before = await taskOf(first.ref);
        expect(briefly(before)).toEqual(["owner answer: Which port?"]);
        const count = (await messagesOf(database.db, first.workroom_conversation_id)).length;
        const refused = await api.updateTask(ada, first.ref, { waiting_on: "approval", waiting_note: "Merge #81?", waiting_also: true });
        expect([kept, refused.status, refused.error?.message]).toEqual([kept, 409, expect.stringContaining(`pier task update ${first.ref} --status in_progress`)]);
        expect([await taskOf(first.ref), (await messagesOf(database.db, first.workroom_conversation_id)).length]).toEqual([before, count]);
        // An agent asked beside it leaves it the Task's own, and it can be asked anew.
        const beside = await askBeside(first, { of: bob, on: "answer", note: "Which schema?" });
        expect(briefly(beside)).toEqual(["owner answer: Which port?", "bob answer: Which schema?"]);
        const anew = await change(ada, first.ref, { waiting_on: "answer", waiting_for: owner.handle, waiting_note: "Which port, 80 or 8080?" });
        expect(briefly(anew)).toEqual(["bob answer: Which schema?", "owner answer: Which port, 80 or 8080?"]);
      }
    });

    it("sends for each question its own words, whichever the Task's own fields name", async () => {
      const first = await asking({ waiting_on: "approval", waiting_note: "Merge #81?" });
      const [device] = await signedInDevices(database.db, owner.id, 1);
      const task = await askBeside(first, { of: owner, on: "answer", note: "Which port?" });
      const [approval, question] = task.asks!;
      expect(task.waiting_event_id).toBe(question!.waiting_event_id);
      await database.db.insert(pushDeliveries).values([approval!, question!].map((ask) => ({ eventId: ask.waiting_event_id!, subscriptionId: device!.id, dueAt: new Date() }))).onConflictDoNothing();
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
