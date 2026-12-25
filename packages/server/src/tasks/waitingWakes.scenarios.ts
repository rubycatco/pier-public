import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { runs } from "../db/schema.ts";
import { messagesOf, startRun } from "../db/testing.ts";
import type { ApiClient } from "../http/testing.ts";
import { composeDelivery } from "../runs/composeDelivery.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, taskWakeDepthLimit } from "../runs/wake.ts";
import { askingTasks, type OpenDatabase } from "./severalAsksTesting.ts";

type Caller = Parameters<ApiClient["updateTask"]>[0];

/** What of a Task's own changes is handed to whoever has it while it waits, and what is kept until it goes on (T-1155, obligations/owed.ts `changeStands`). */
export function describeWaitingWakes(where: string, open: OpenDatabase): void {
  describe(`a Task that waits, and whoever has it, ${where}`, () => {
    const bench = askingTasks(open);
    const { inTx, anAgent, taskOf, change, said, wokenBy, needs, isUpToDate, pushes, openRows, asking, both } = bench;
    let { database, api, ws, owner, ada, bob } = {} as ReturnType<typeof bench.now>;
    beforeEach(() => {
      ({ database, api, ws, owner, ada, bob } = bench.now());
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

    it("does not wake whoever asks by asking, from its Task's session or another, nor again when the turn that asked failed", async () => {
      const { task } = (await api.createTask(owner, { title: "Exporter", home: `#${ws.channelName}`, assignee: ada.handle })).body;
      await change(ada, task.ref, { status: "in_progress" });
      const run = await inTx((tx) => startRun(tx, ws, { agentId: ada.id, taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      expect(await needs(ada, task)).toBe(true);
      const block = async (caller: Caller, body: Record<string, unknown>) => expect((await api.updateTask(caller, task.ref, { status: "waiting", ...body })).status).toBe(200);
      // What it was given is owed until the turn ends well, which this one does not: it asked, and is not to ask again.
      await block(run.asRun, { waiting_on: "answer", waiting_note: "Which port?" });
      await block(run.asRun, { waiting_on: "answer", waiting_for: bob.handle, waiting_note: "Which schema?" });
      await block(ada, { waiting_on: "approval", waiting_note: "Merge #81?", waiting_also: true });
      const upTo = (await messagesOf(database.db, task.workroom_conversation_id)).at(-1)!.seq;
      await database.db.update(runs).set({ status: "failed", endedAt: new Date(), turnFrom: 0, retryThrough: upTo }).where(eq(runs.id, run.id));
      expect((await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT)).filter((need) => need.agentId === ada.id)).toEqual([]);
      // The first answer does wake it, and is shown with what its other session asked.
      expect((await api.answerTask(bob, task.ref, { answer: "New." }, { upToSeq: upTo })).status).toBe(200);
      expect(await wokenBy(ada, task)).toEqual([upTo + 1]);
      const delivery = await composeDelivery(database.db, ada, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: false });
      expect(delivery?.text).toContain(`also waits for a person's approval from @${owner.handle}: Merge #81?`);
      // Someone else who changes what it asks is another matter: that is news to it.
      const upToDate = await wokenBy(ada, task);
      await change(owner, task.ref, { waiting_on: "approval", waiting_note: "Merge #81 and #82?", waiting_replaces: (await taskOf(task.ref)).asks!.at(-1)!.waiting_event_id });
      expect(await wokenBy(ada, task)).toEqual([...upToDate, upTo + 2]);
    });

    it("asked something anew, still hands over what came while it waits: an approval no turn was given yet, and what comes later", async () => {
      const editing = { waiting_on: "answer", waiting_note: "Which schema, old or new?" };
      for (const anew of [{ ...editing, waiting_for: bob.handle }, { ...editing, waiting_for: owner.handle }]) {
        const { task, approval } = await both();
        await isUpToDate(ada, task, task.id);
        expect((await api.decideTask(owner, task.ref, "approve", { waiting_event_id: approval.waiting_event_id })).status).toBe(200);
        const approved = await wokenBy(ada, task);
        expect(approved).toHaveLength(1);
        // Both the question open and the wait's own first request are gone by the second time.
        await change(ada, task.ref, { status: "waiting", ...anew });
        await change(ada, task.ref, { status: "waiting", ...anew, waiting_note: "Which schema?!" });
        expect([anew, await wokenBy(ada, task)]).toEqual([anew, approved]);
        await isUpToDate(ada, task, task.id);
        await change(owner, task.ref, { title: "Ship both" });
        expect(await needs(ada, task)).toBe(true);
      }
    });

    it("waiting for something outside Pier and then for someone, is still in the one wait, and what came before that is not handed over", async () => {
      const { task } = (await api.createTask(owner, { title: "Exporter", home: `#${ws.channelName}`, assignee: ada.handle })).body;
      await change(ada, task.ref, { status: "in_progress" });
      expect(await needs(ada, task)).toBe(true);
      await change(ada, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "The vendor" });
      expect(await wokenBy(ada, task)).toEqual([]);
      await change(owner, task.ref, { title: "Ship the exporter" });
      const renamed = await wokenBy(ada, task);
      expect(renamed).toHaveLength(1);
      await change(ada, task.ref, { waiting_on: "external", waiting_note: "The other vendor" });
      await change(ada, task.ref, { waiting_on: "answer", waiting_note: "Which vendor?" });
      expect(await wokenBy(ada, task)).toEqual(renamed);
      // Back in progress and waiting again, it is in another wait.
      await change(ada, task.ref, { status: "in_progress" });
      await change(ada, task.ref, { status: "waiting", waiting_on: "answer", waiting_note: "Which vendor?" });
      expect(await wokenBy(ada, task)).toEqual([]);
    });

    it("put on hold by a person, starts nothing by what came before", async () => {
      const { task } = (await api.createTask(owner, { title: "Exporter", home: `#${ws.channelName}`, assignee: ada.handle })).body;
      expect(await needs(ada, task)).toBe(true);
      await change(owner, task.ref, { status: "in_progress" });
      await change(owner, task.ref, { status: "waiting", waiting_on: "external", waiting_note: "Next week" });
      expect(await needs(ada, task)).toBe(false);
      await change(owner, task.ref, { status: "in_progress" });
      expect(await needs(ada, task)).toBe(true);
    });

    it("handed on while it waits, for someone or for something outside Pier, goes on waiting as it did and wakes its new assignee", async () => {
      for (const wait of [{ waiting_on: "external", waiting_note: "The vendor" }, { waiting_on: "answer", waiting_note: "Which port?" }]) {
        const task = await asking(wait);
        const handed = await change(owner, task.ref, { assignee: bob.handle });
        expect(handed).toMatchObject({ status: "waiting", ...wait, waiting_event_id: task.waiting_event_id });
        expect(await said(task)).toBe(`gave it to @${bob.handle}`);
        expect([wait.waiting_on, await needs(bob, task)]).toEqual([wait.waiting_on, true]);
      }
    });

    it("handed on and asked something in one request, wakes its new assignee and whom it asks, unless the wait begins with it", async () => {
      const cyd = await anAgent();
      const givesAndAsks = { assignee: bob.handle, waiting_on: "answer", waiting_for: cyd.handle, waiting_note: "Which index?" };
      const task = await asking({ waiting_on: "answer", waiting_note: "Which port?" });
      await isUpToDate(ada, task, task.id);
      const handed = await change(owner, task.ref, givesAndAsks);
      expect(handed.asks!.map((ask) => ask.waiting_note)).toEqual(["Which port?", "Which index?"]);
      expect([await needs(ada, task), await needs(bob, task), await needs(cyd, task)]).toEqual([false, true, true]);
      // Put on hold as it is given, it is not to be started yet.
      const { task: other } = (await api.createTask(owner, { title: "Exporter", home: `#${ws.channelName}`, assignee: ada.handle })).body;
      await change(ada, other.ref, { status: "in_progress" });
      await change(owner, other.ref, { status: "waiting", ...givesAndAsks });
      expect([await needs(ada, other), await needs(bob, other), await needs(cyd, other)]).toEqual([false, false, true]);
    });
  });
}
