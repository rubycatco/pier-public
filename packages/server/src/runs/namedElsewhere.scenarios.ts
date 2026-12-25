import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { conversations, readStates } from "../db/schema.ts";
import { createActor, createConversation, joinConversation, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { composeDelivery, type Delivery } from "./composeDelivery.ts";
import { NAMED_ADDRESSED, NAMED_QUOTED, namedElsewhere } from "./namedElsewhere.ts";
import { acknowledgeDeliveries, pendingOf, splitPending } from "./runLifecycle.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, findNeeds, WAKES_ASSIGNEE } from "./wake.ts";

/** The messages elsewhere naming the Task that a delivery listed. */
const namedIds = (delivery: Delivery | undefined): string[] => (delivery?.pending.named ?? []).map((named) => named.id);

/**
 * A person naming a Task outside its workroom, as the Task's own session hears of it (T-1456, namedElsewhere.ts): on
 * PGlite with the other unit tests, and on a real Postgres server with `pnpm test:pg`.
 */
export function describeNamedElsewhere(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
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

  const say = async (who: TestActor, target: string, content: string) => {
    const sent = await api.send(who, target, { content, force: true });
    expect(sent.status).toBe(201);
    return sent.body.message;
  };

  describe(`a person naming a Task elsewhere, ${where}`, () => {
    let world: Workspace;
    let channel: string;
    let task: TaskDto;
    let agent: { readonly id: string; readonly handle: string };

    beforeEach(async () => {
      world = await inTx(seedWorkspace);
      channel = `#${world.channelName}`;
      agent = { id: world.agentId, handle: world.agent.handle };
      task = (await api.createTask(world.owner, { title: "Deploy the fix", assignee: world.agent.handle, brief: "Merge once CI is green." })).body.task;
      // The brief and the Task's creation are given to a turn that ended well, as the Task's first Run would.
      await give(await deliver({ firstOfRun: true }), true);
    });

    /** What came of the Task's pull request, which wakes the agent in its workroom, as tasks/prWatch.ts writes it. */
    const prResult = (content = "check: passed") =>
      inTx((tx) =>
        appendMessage(tx, {
          conversationId: task.workroom_conversation_id,
          senderId: world.agentId,
          kind: "event",
          content,
          metadata: { ...BY_SERVER, ...WAKES_ASSIGNEE, [PR_RESULT_KEY]: {} },
          countsUnread: false,
          breaksFreshness: false,
        }),
      );

    const deliver = (options: { readonly firstOfRun?: boolean; readonly namedPending?: readonly string[] } = {}) =>
      composeDelivery(database.db, agent, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: options.firstOfRun ?? false, namedPending: options.namedPending });

    /** Ends the turn given `delivery`: well (what it was given counts), or not (nothing does). */
    async function give(delivery: Delivery | undefined, endedWell: boolean, through?: number): Promise<void> {
      expect(delivery).toBeDefined();
      if (delivery === undefined) return;
      const pending = { [task.workroom_conversation_id]: pendingOf(delivery) };
      const given = through === undefined ? pending : splitPending(pending, through).given;
      await inTx((tx) => acknowledgeDeliveries(tx, world.agentId, given, { markRead: endedWell }));
    }

    const needsInWorkroom = async (): Promise<number[]> =>
      (await findNeeds(database.db, DEFAULT_WAKE_DEPTH_LIMIT))
        .filter((need) => need.agentId === world.agentId && need.conversationId === task.workroom_conversation_id)
        .flatMap((need) => need.causes.map((cause) => cause.convSeq));

    it("wakes nothing, and comes with the next delivery the Task has for another reason: once, after a turn that ended well", async () => {
      const topic = await say(world.owner, channel, "Release plan for this week");
      const holdOn = await say(world.owner, `${channel}:${topic.conv_seq}`, `${task.ref} 先别合，等我看完 CI 再说`);
      expect(await needsInWorkroom()).toEqual([]);
      expect(await deliver()).toBeUndefined();

      await prResult();
      const woken = await deliver({ firstOfRun: true });
      const line = `- @${world.owner.handle} in ${channel}:${topic.conv_seq}:${holdOn.conv_seq}, ${holdOn.created_at.slice(0, 10)} ${holdOn.created_at.slice(11, 16)} UTC: "${task.ref} 先别合，等我看完 CI 再说" pier read '${channel}:${topic.conv_seq}' --after ${holdOn.conv_seq - 1} --limit 1`;
      expect(woken?.text).toContain(`Woken by: your Task's pull request.`);
      expect(woken?.text).toContain(`A person named ${task.ref} elsewhere (new to your turns here; it woke nothing):\n${line}`);
      // Right under what woke it, before the messages.
      expect(woken?.text.indexOf("A person named")).toBeLessThan(woken?.text.indexOf("<pier-messages") ?? -1);
      expect(namedIds(woken)).toEqual([holdOn.id]);

      await give(woken, true);
      await prResult("check: passed again");
      const next = await deliver();
      expect(next?.text).not.toContain("A person named");
      expect(namedIds(next)).toEqual([]);

      // Where it was said, nothing moved: the agent has not read the thread.
      const [state] = await database.db
        .select({ read: readStates.lastReadSeq })
        .from(readStates)
        .innerJoin(conversations, eq(conversations.id, readStates.targetId))
        .where(and(eq(readStates.actorId, world.agentId), eq(conversations.parentMessageId, topic.id)));
      expect(state?.read ?? 0).toBe(0);
    });

    it("is listed again after a turn that failed, was stopped, or never ran the delivery that listed it", async () => {
      const holdOn = await say(world.owner, channel, `${task.ref} 先别合`);
      await prResult();

      // The first delivery fails before the model gets it: nothing it was given counts, and the turn done again lists it.
      const failed = await deliver({ firstOfRun: true });
      expect(namedIds(failed)).toEqual([holdOn.id]);
      const retry = { from: failed?.from ?? 0, through: failed?.pending.delivered ?? 0, reason: "the runtime exited", wakeDepth: failed?.wakeDepth ?? 0 };
      const retried = await composeDelivery(database.db, agent, task.workroom_conversation_id, { wakeDepthLimit: DEFAULT_WAKE_DEPTH_LIMIT, firstOfRun: true, retry });
      expect(namedIds(retried)).toEqual([holdOn.id]);
      expect(retried?.text).toContain(`"${task.ref} 先别合"`);

      // Sent, but the daemon ran the turn only up to an earlier delivery (`delivered_through`): not given either.
      const earlier = retried === undefined ? 0 : retried.pending.delivered - 1;
      await give(retried, true, earlier);
      const resent = await deliver();
      expect(namedIds(resent)).toEqual([holdOn.id]);

      // Stopped or given up on (failures.ts, stopRun.ts): what it was handed counts as given, but not what it was listed.
      await give(resent, false);
      await prResult("check: failed");
      const afterStop = await deliver();
      expect(namedIds(afterStop)).toEqual([holdOn.id]);

      await give(afterStop, true);
      await prResult("check: passed again");
      expect(namedIds(await deliver())).toEqual([]);
    });

    it("is not listed again to the turn in flight that was listed it, and comes with a person's word into that turn when new", async () => {
      const first = await say(world.owner, channel, `${task.ref} 先别合`);
      await prResult();
      const turn = await deliver({ firstOfRun: true });
      expect(namedIds(turn)).toEqual([first.id]);

      // While the turn runs, the owner names the Task again elsewhere, then speaks in its workroom.
      const second = await say(world.owner, channel, `关于 ${task.ref}：改成周五合`);
      await say(world.owner, task.ref, "Status?");
      const steer = await deliver({ namedPending: [first.id] });
      expect(namedIds(steer)).toEqual([second.id]);
      expect(steer?.text).toContain(`"关于 ${task.ref}：改成周五合"`);
      expect(steer?.text).not.toContain(`"${task.ref} 先别合"`);
    });

    it("leaves out agents, the Task's own workroom, code, other Tasks, closed Tasks, what the agent cannot see, and replies passed to the Task", async () => {
      const other = await inTx(async (tx) => {
        const made = await createActor(tx, "agent", { runtime: "claude" });
        await joinConversation(tx, world.channelId, made.id);
        return made;
      });
      await say(other, channel, `Morning report: ${task.ref} is in review`);
      await say(world.owner, task.ref, `${task.ref} 先别合 (in its own workroom)`);
      await say(world.owner, channel, `\`${task.ref}\` in code, and [a link](https://example.com/${task.ref})`);
      await say(world.owner, channel, `${task.ref}0 and ${task.ref.replace("T-", "T-1")} are other Tasks`);
      // A direct conversation between the owner and another agent, and a private channel without the agent.
      await say(world.owner, `@${other.handle}`, `${task.ref} 先别合 (to another agent)`);
      const closed = await inTx((tx) => createConversation(tx, { kind: "private" }, [world.ownerId]));
      await inTx((tx) =>
        appendMessage(tx, { conversationId: closed.id, senderId: world.ownerId, kind: "chat", content: `${task.ref} 先别合 (private)`, countsUnread: true, breaksFreshness: true }),
      );
      // A reply passed to this Task reaches its workroom itself.
      await inTx((tx) =>
        appendMessage(tx, { conversationId: world.channelId, senderId: world.ownerId, kind: "chat", content: `${task.ref} passed`, metadata: { passed_to_task: task.id }, countsUnread: true, breaksFreshness: true }),
      );
      const named = await say(world.owner, channel, `A reply quoting ${task.ref}:2 counts`);

      await prResult();
      const delivery = await deliver({ firstOfRun: true });
      expect(namedIds(delivery)).toEqual([named.id]);
      expect(delivery?.text).toContain(`"A reply quoting ${task.ref}:2 counts"`);

      // Closed, the Task hears nothing more.
      expect((await api.updateTask(world.owner, task.ref, { status: "canceled", result: "Not needed." })).status).toBe(200);
      await say(world.owner, channel, `${task.ref} reopen?`);
      expect(await namedElsewhere(database.db, agent, task.workroom_conversation_id)).toEqual({ text: "", ids: [] });
    });

    it("quotes the newest, names the ones before by where they were said, and leaves the rest, unacknowledged, for later", async () => {
      const total = NAMED_QUOTED + NAMED_ADDRESSED + 2;
      const sent = [];
      for (let index = 1; index <= total; index += 1) sent.push(await say(world.owner, channel, `${task.ref} note ${index}\nsecond line`));
      await prResult();
      const delivery = await deliver({ firstOfRun: true });
      const text = delivery?.text ?? "";
      const listed = sent.slice(-(NAMED_QUOTED + NAMED_ADDRESSED));
      expect(namedIds(delivery).toSorted()).toEqual(listed.map((message) => message.id).toSorted());
      for (const message of sent.slice(-NAMED_QUOTED)) expect(text).toContain(`"${message.content.split("\n")[0]}"`);
      expect(text).not.toContain(`note ${total - NAMED_QUOTED}"`);
      expect(text).toContain(`- Before those: ${listed.slice(0, NAMED_ADDRESSED).map((message) => `${channel}:${message.conv_seq}`).join(", ")}`);
      expect(text).toContain("Earlier ones not listed here come with a later delivery.");

      await give(delivery, true);
      await prResult("check: passed again");
      const later = await deliver();
      expect(namedIds(later)).toEqual(sent.slice(0, 2).map((message) => message.id));
      expect(later?.text).not.toContain("Earlier ones");
    });

    it("finds the Task among newer messages naming longer numbers, which do not fill the scan", async () => {
      const old = await say(world.owner, channel, `${task.ref} 先别合`);
      const number = Number(task.ref.slice(2));
      await database.db.execute(sql`INSERT INTO messages (conversation_id, sender_id, conv_seq, kind, content)
        SELECT ${world.channelId}::uuid, ${world.ownerId}::uuid, n + 100000, 'chat', 'T-' || ${number}::text || '0 and T-' || ${number}::text || '1:' || n
        FROM generate_series(1, 250) AS n`);
      await prResult();
      expect(namedIds(await deliver({ firstOfRun: true }))).toEqual([old.id]);
    });
  });
}
