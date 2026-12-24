// How many hops from a person's message a Task is that agents give each other (T-1779). See orchestrator.test.ts.

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import type { TaskDto } from "@pier/shared/protocol";

import { runs } from "../db/schema.ts";
import type { TestActor } from "../db/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import {
  advance,
  allRuns,
  anotherAgent,
  api,
  asRunOf,
  changeTask,
  channel,
  database,
  deliveries,
  give,
  mention,
  orchestrator,
  ready,
  runFor,
  runsFor,
  say,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";
import { DEFAULT_WAKE_DEPTH_LIMIT, taskWakeDepthLimit } from "./wake.ts";

useOrchestrator();

/** Whoever has the Task gives it to `to` in its turn there, which then ends well. What the change was answered. */
async function passOn(task: TaskDto, to: { readonly handle: string }) {
  const run = await runFor(task);
  advance(1_000);
  const given = await api.updateTask(asRunOf(run?.id ?? ""), task.ref, { assignee: to.handle });
  expect(given.status, JSON.stringify(given.body)).toBe(200);
  await turnEnds(run?.id ?? "", "ok");
  await orchestrator.reconcile();
  return given.body;
}

/** Said in the workroom by the owner, and given to no turn yet: stored as the server stores it, with no pass after it. */
const saidMeanwhile = (task: TaskDto, content: string) =>
  database.db.transaction((tx) =>
    appendMessage(tx, {
      conversationId: task.workroom_conversation_id, senderId: workspace.ownerId, kind: "chat", content,
      mentions: [], wakeDepth: 0, countsUnread: true, breaksFreshness: true,
    }),
  );

describe("a Task that agents give each other", () => {
  let other: TestActor;

  beforeEach(async () => {
    await ready();
    other = await anotherAgent();
  });

  it("is one hop further each time, until it wakes nobody and whoever gave it is told", async () => {
    const limit = taskWakeDepthLimit(DEFAULT_WAKE_DEPTH_LIMIT);
    const task = await give();
    const hops = [(await runFor(task))?.wakeDepth];
    const passedOn = async (to: TestActor) => {
      expect(await passOn(task, to)).not.toHaveProperty("not_woken");
      const run = await runFor(task);
      expect(run).toMatchObject({ agentId: to.id, status: "starting" });
      hops.push(run?.wakeDepth);
    };
    for (const to of [other, workspace.agent, other]) await passedOn(to);
    // As they are ten turns on.
    await database.db.update(runs).set({ wakeDepth: limit - 3 }).where(eq(runs.id, (await runFor(task))?.id ?? ""));
    for (const to of [workspace.agent, other]) await passedOn(to);
    expect(hops).toEqual([0, 1, 2, 3, limit - 2, limit - 1]);

    const before = (await runsFor(task)).length;
    const last = await passOn(task, workspace.agent);
    expect(last).toMatchObject({ not_woken: { handles: [workspace.agent.handle], hop: limit, limit } });
    expect(await runsFor(task)).toHaveLength(before);
    // A person's word starts it over.
    await say(task.ref, "Go on, then.");
    expect(await runFor(task)).toMatchObject({ agentId: workspace.agentId, wakeDepth: 0 });
  });

  it("starts over for what a person said that no turn was given yet, once, and when a person gives it", async () => {
    const task = await give();
    await passOn(task, other);
    await passOn(task, workspace.agent);
    expect(await runFor(task)).toMatchObject({ wakeDepth: 2 });

    await saidMeanwhile(task, "Use the staging bucket.");
    await passOn(task, other);
    expect(await runFor(task)).toMatchObject({ agentId: other.id, wakeDepth: 0 });
    expect(deliveries().at(-1)?.text).toContain("Use the staging bucket.");
    // Given to that turn, it is what the turn went by: the next is one further.
    await passOn(task, workspace.agent);
    expect(await runFor(task)).toMatchObject({ agentId: workspace.agentId, wakeDepth: 1 });

    advance(1_000);
    await changeTask(workspace.owner, task, { assignee: other.handle });
    expect(await runFor(task)).toMatchObject({ agentId: other.id, wakeDepth: 0 });
  });

  it.each(["is under way", "failed and is still to be done again"])("is as far as another session of whoever had it that gives it away, while its turn there %s", async (how) => {
    await say(channel, `${mention} look after the build`);
    const elsewhere = (await allRuns()).at(-1)?.id ?? "";
    const task = await give();
    const own = await runFor(task);
    expect(own).toMatchObject({ wakeDepth: 0 });
    if (how !== "is under way") {
      await turnEnds(own?.id ?? "", "error");
      expect((await runFor(task))?.retryThrough).not.toBeNull();
    }
    await database.db.update(runs).set({ wakeDepth: 6 }).where(eq(runs.id, elsewhere));

    advance(1_000);
    await changeTask(asRunOf(elsewhere), task, { assignee: other.handle });
    expect(await runFor(task)).toMatchObject({ agentId: other.id, wakeDepth: 7 });
  });
});
