import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversationMembers, obligations, readStates } from "../db/schema.ts";
import { createActor, joinConversation, seedWorkspace, startRun, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { finishSwitch, switchFinisher } from "./switch.ts";

/**
 * The switch to the record of who owes a response (T-1136), made by the first server of the release once it takes
 * over from the one before. Each case replays one tibo set (T-1136:46): a read by the server before after the release
 * began, a reply passed to a Task, a question no longer asked, a switch that fails once.
 */
export function describeSwitch(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let close: () => Promise<void>;
  let api: ApiClient;

  beforeAll(async () => {
    ({ database, close } = await open());
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  });
  afterAll(async () => {
    await close();
  });

  const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);

  /** Marks the table as migration 0058 does, the release having begun a minute ago. */
  const markForSwitch = (began = new Date(Date.now() - 60_000)) =>
    database.db.execute(sql.raw(`COMMENT ON TABLE "obligations" IS 'T-1136 switch ${began.toISOString()}'`));
  const marked = async (): Promise<boolean> => {
    const result = (await database.db.execute(sql`SELECT obj_description('"obligations"'::regclass, 'pg_class') AS "mark"`)) as {
      readonly rows: readonly { readonly mark: string | null }[];
    };
    return (result.rows[0]?.mark ?? null) !== null;
  };

  /** How the row of the actor for the message stands: its settlement, null while open, undefined when there is none. */
  const settlementOf = async (actorId: string, causeId: string) => {
    const [row] = await database.db
      .select({ how: obligations.settledHow })
      .from(obligations)
      .where(and(eq(obligations.debtorId, actorId), eq(obligations.causeId, causeId)));
    return row?.how;
  };

  /** The read position the server before kept, moved as it moved it. */
  const readThrough = (actorId: string, conversationId: string, seq: number) =>
    database.db.execute(sql`INSERT INTO "read_states" ("actor_id", "target_kind", "target_id", "last_read_seq")
      VALUES (${actorId}, 'conv', ${conversationId}, ${seq})
      ON CONFLICT ("actor_id", "target_kind", "target_id") DO UPDATE SET "last_read_seq" = EXCLUDED."last_read_seq"`);

  /** The server before failed to record whom the message calls on. */
  const unrecorded = (causeId: string) => database.db.delete(obligations).where(eq(obligations.causeId, causeId));

  describe(`the switch to who owes a response, ${where}`, () => {
    let world: Workspace;
    let channel: string;
    let second: TestActor;

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
      second = await inTx(async (tx) => {
        const agent = await createActor(tx, "agent", { runtime: "claude", defaultRunnerId: world.runnerId });
        await joinConversation(tx, world.channelId, agent.id);
        return agent;
      });
    });

    /** A Task for `assignee`, with a Run of its own at work on it, waiting on `asked` for an answer. */
    async function questionFor(assignee: TestActor, asked: TestActor, title: string) {
      const task: TaskDto = (await api.createTask(world.owner, { title, assignee: assignee.handle, brief: "Ship it." })).body.task;
      const run = await inTx((tx) => startRun(tx, world, { agentId: assignee.id, taskId: task.id, targetConversationId: task.workroom_conversation_id }));
      expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
      expect((await api.updateTask(run.asRun, task.ref, { status: "waiting", waiting_on: "answer", waiting_for: asked.handle, waiting_note: "Which schema?" })).status).toBe(200);
      const [row] = await database.db
        .select({ causeId: obligations.causeId })
        .from(obligations)
        .where(and(eq(obligations.debtorId, asked.id), eq(obligations.conversationId, task.workroom_conversation_id), eq(obligations.kind, "answer")));
      if (row === undefined) throw new Error("the question was recorded");
      return { task, run, questionId: row.causeId };
    }

    it("passes what the rules before had done with by the time this server took over, whenever they did it (T-1136:46, 7)", async () => {
      await markForSwitch();
      // Named before the release, read by the server before once it had begun: done with.
      const early = (await api.send(second, channel, { content: `@${world.agent.handle} the importer is yours`, force: true })).body.message;
      await readThrough(world.agentId, world.channelId, early.conv_seq);
      // Handed to a turn still in flight: that turn settles it.
      const inFlight = (await api.send(world.owner, `@${world.agent.handle}`, "hi")).body.message;
      const busy = await inTx((tx) =>
        startRun(tx, world, { targetConversationId: inFlight.conversation_id, pendingDeliveries: { [inFlight.conversation_id]: { delivered: inFlight.conv_seq } } }),
      );
      await readThrough(world.agentId, inFlight.conversation_id, inFlight.conv_seq);
      // Read by a turn that failed and is to be done again, settled so by the server before: owed again, and what else
      // that turn is to do again stays owed.
      const readInFailed = (await api.send(world.owner, `@${second.handle}`, "first")).body.message;
      const toRedo = (await api.send(world.owner, `@${second.handle}`, "second")).body.message;
      const failed = await inTx((tx) =>
        startRun(tx, world, { agentId: second.id, targetConversationId: toRedo.conversation_id, status: "failed", endedAt: new Date(), retryThrough: toRedo.conv_seq }),
      );
      await database.db
        .update(obligations)
        .set({ settledAt: sql`now()`, settledHow: "read", settledRunId: failed.id })
        .where(and(eq(obligations.debtorId, second.id), eq(obligations.causeId, readInFailed.id)));
      await readThrough(second.id, toRedo.conversation_id, toRedo.conv_seq);
      // Read by a Run of this server's where it serves: that turn settles it as it ends.
      const servedRead = (await api.send(world.owner, channel, `@${world.agent.handle} and the exporter?`)).body.message;
      await database.db.update(obligations).set({ givenRunId: busy.id }).where(and(eq(obligations.debtorId, world.agentId), eq(obligations.causeId, servedRead.id)));
      // A question stays until it is answered.
      const { task, questionId } = await questionFor(second, world.agent, "Ship the importer");
      await readThrough(world.agentId, task.workroom_conversation_id, 1_000);

      const takeover = new Date();
      // Said once this server took over: the rows alone decide, whatever was read.
      const after = (await api.send(world.owner, channel, `@${world.agent.handle} any news?`)).body.message;
      await readThrough(world.agentId, world.channelId, after.conv_seq);

      expect(await finishSwitch(database.db, takeover)).toBe(true);
      expect(await settlementOf(world.agentId, early.id)).toBe("passed");
      expect(await settlementOf(world.agentId, inFlight.id)).toBeNull();
      expect(await settlementOf(second.id, readInFailed.id)).toBeNull();
      expect(await settlementOf(second.id, toRedo.id)).toBeNull();
      expect(await settlementOf(world.agentId, servedRead.id)).toBeNull();
      expect(await settlementOf(world.agentId, questionId)).toBeNull();
      expect(await settlementOf(world.agentId, after.id)).toBeNull();
      expect(await marked()).toBe(false);
      expect(await finishSwitch(database.db, new Date())).toBe(false);
    });

    it("records at the switch only what a message without rows is verified still to call for (T-1136:46, 3 and 4)", async () => {
      await markForSwitch();
      // Not recorded by the server before, and not read: owed.
      const lost = (await api.send(world.owner, `@${world.agent.handle}`, "are you there?")).body.message;
      await unrecorded(lost.id);
      // Not recorded, but read: done with by the rules before.
      const lostAndRead = (await api.send(world.owner, `@${second.handle}`, "and you?")).body.message;
      await unrecorded(lostAndRead.id);
      await readThrough(second.id, lostAndRead.conversation_id, lostAndRead.conv_seq);
      // A reply passed to the Task reporting in its thread, which the agent follows only after it (3).
      const topic = (await api.send(world.owner, channel, "Deploy it")).body.message;
      const target = `${channel}:${topic.conv_seq}`;
      expect((await api.createTask(world.owner, { title: "Deploy it", assignee: second.handle, from_message: { target: channel, seq: topic.conv_seq } })).status).toBe(201);
      const passed = (await api.send(world.owner, target, "LGTM, deploy")).body.message;
      expect((await api.send(world.agent, target, { content: "I am joining later.", force: true })).status).toBe(201);
      await unrecorded(passed.id);
      // A question its Task no longer waits on (4), and one it still does.
      const withdrawn = await questionFor(second, world.agent, "Ship the importer");
      await unrecorded(withdrawn.questionId);
      expect((await api.updateTask(withdrawn.run.asRun, withdrawn.task.ref, { status: "in_progress" })).status).toBe(200);
      const asked = await questionFor(second, world.agent, "Ship the exporter");
      await unrecorded(asked.questionId);

      expect(await finishSwitch(database.db, new Date())).toBe(true);
      expect(await settlementOf(world.agentId, lost.id)).toBeNull();
      expect(await settlementOf(second.id, lostAndRead.id)).toBeUndefined();
      expect(await settlementOf(world.agentId, passed.id)).toBeUndefined();
      expect(await settlementOf(world.agentId, withdrawn.questionId)).toBeUndefined();
      expect(await settlementOf(world.agentId, asked.questionId)).toBeNull();
    });

    it("withdraws what watching or following alone brought where the server before stopped it, and keeps what names the agent (T-1136:55, 5b)", async () => {
      await markForSwitch();
      // Watching the channel, then not, as the server before switched it off: that only clears where watching starts.
      expect((await api.watch(world.agent, channel, true)).status).toBe(200);
      const watched = (await api.send(world.owner, channel, "A new topic.")).body.message;
      const named = (await api.send(world.owner, channel, `@${world.agent.handle} and you?`)).body.message;
      await database.db
        .update(conversationMembers)
        .set({ watchFromSeq: null })
        .where(and(eq(conversationMembers.conversationId, world.channelId), eq(conversationMembers.actorId, world.agentId)));
      // Watching again from later on brings nothing said before.
      expect((await api.watch(second, channel, true)).status).toBe(200);
      const watchedBySecond = (await api.send(world.owner, channel, "Another topic.")).body.message;
      await database.db
        .update(conversationMembers)
        .set({ watchFromSeq: watchedBySecond.conv_seq })
        .where(and(eq(conversationMembers.conversationId, world.channelId), eq(conversationMembers.actorId, second.id)));
      // Following a thread, then not, as the server before did it.
      const followedReply = (await api.send(world.owner, `${channel}:${named.conv_seq}`, "More on this.")).body.message;
      await database.db
        .update(readStates)
        .set({ following: false })
        .where(and(eq(readStates.actorId, world.agentId), eq(readStates.targetId, followedReply.conversation_id)));
      expect(await settlementOf(world.agentId, watched.id)).toBeNull();
      expect(await settlementOf(second.id, watchedBySecond.id)).toBeNull();
      expect(await settlementOf(world.agentId, followedReply.id)).toBeNull();

      expect(await finishSwitch(database.db, new Date(Date.now() + 1_000))).toBe(true);
      expect(await settlementOf(world.agentId, watched.id)).toBe("withdrawn");
      expect(await settlementOf(second.id, watchedBySecond.id)).toBe("withdrawn");
      expect(await settlementOf(world.agentId, followedReply.id)).toBe("withdrawn");
      expect(await settlementOf(world.agentId, named.id)).toBeNull();
    });

    it("is tried again, with the same takeover, until it is made, and says nobody may be handed anything until then (T-1136:46, 6)", async () => {
      await markForSwitch();
      const lost = (await api.send(world.owner, `@${world.agent.handle}`, "before")).body.message;
      await unrecorded(lost.id);
      const takeover = new Date();
      const switchMade = switchFinisher(database.db, takeover);

      await database.db.execute(sql.raw(`ALTER TABLE "obligations" ADD CONSTRAINT "switch_fails" CHECK (FALSE) NOT VALID`));
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(await switchMade()).toBe(false);
        expect(logged).toHaveBeenCalledTimes(1);
      } finally {
        await database.db.execute(sql.raw(`ALTER TABLE "obligations" DROP CONSTRAINT "switch_fails"`));
        logged.mockRestore();
      }
      expect(await marked()).toBe(true);
      expect(await settlementOf(world.agentId, lost.id)).toBeUndefined();

      // Said after this server took over and recorded as it was stored: not the switch's to record.
      const later = (await api.send(world.owner, `@${world.agent.handle}`, "after")).body.message;
      expect(await switchMade()).toBe(true);
      expect(await settlementOf(world.agentId, lost.id)).toBeNull();
      expect(await settlementOf(world.agentId, later.id)).toBeNull();
      expect(await marked()).toBe(false);
      expect(await switchMade()).toBe(true);
    });
  });
}
