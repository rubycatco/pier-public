import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { STEER_FEATURE, type MessageDto, type RunDeliverFrame, type ServerFrame, type TaskDto, type TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, readStates } from "../db/schema.ts";
import { emptyDatabase, runsOf, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { PR_RESULT_KEY } from "../tasks/prWatch.ts";
import { steerNamed } from "./namedSteer.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";
import { createWaitingWakesRegistry } from "./waitingWakes.ts";
import { WAKES_ASSIGNEE } from "./wake.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };
const LISTED = "A person named";

/**
 * A person naming a Task while its Run is in a turn (T-1462, namedSteer.ts), as the server and a daemon that steers
 * play it: on PGlite with the other unit tests, and on a real Postgres server with `pnpm test:pg`.
 */
export function describeNamedSteer(where: string, open: () => Promise<{ readonly database: Database; readonly close: () => Promise<void> }>): void {
  let database: Database;
  let close: () => Promise<void>;
  let world: Workspace;
  let api: ApiClient;
  let orchestrator: Orchestrator;
  let sent: ServerFrame[];
  let connected: boolean;
  let now: Date;
  let task: TaskDto;
  let runId: string;
  /** The number of the delivery that began the Run's first turn. */
  let first: number;

  beforeAll(async () => {
    ({ database, close } = await open());
  });
  afterAll(async () => {
    await close();
  });

  const deliveries = () => sent.filter((frame): frame is RunDeliverFrame => frame.type === "run:deliver");
  const steers = () => deliveries().filter((frame) => frame.mode === "steer");
  const inline = () => deliveries().filter((frame) => frame.mode === "inline");
  const frame = (each: Parameters<Orchestrator["handleFrame"]>[1]) => orchestrator.handleFrame(world.runnerId, each);
  const ready = (features: string[] = [STEER_FEATURE], extra: { active?: string[]; receivedThrough?: Record<string, number> } = {}) =>
    frame({
      type: "runner:ready",
      runner_version: "test",
      active_run_ids: extra.active ?? [],
      features,
      ...(extra.receivedThrough === undefined ? {} : { received_through: extra.receivedThrough }),
    });
  const turnBegins = (turnSeq: number) => frame({ type: "run:turn_start", run_id: runId, turn_seq: turnSeq });
  const turnEnds = (
    through: number,
    { outcome = "ok", turnSeq, steered, steering }: { outcome?: "ok" | "error"; turnSeq?: number; steered?: string[]; steering?: string[] } = {},
  ) =>
    frame({
      type: "run:turn_end",
      run_id: runId,
      outcome,
      usage: NO_USAGE,
      delivered_through: through,
      ...(outcome === "error" ? { error_class: "unknown", reason: "it went wrong" } : {}),
      ...(turnSeq === undefined ? {} : { turn_seq: turnSeq }),
      ...(steered === undefined ? {} : { steered }),
      ...(steering === undefined ? {} : { steering }),
    });

  /** Said by a person (the owner unless said otherwise), and the pass it asked for done. */
  async function say(target: string, content: string, who: TestActor | { token: string; runId: string } = world.owner): Promise<MessageDto> {
    const result = await api.send(who, target, { content, force: true });
    expect(result.status).toBe(201);
    await orchestrator.reconcile();
    return result.body.message;
  }

  /** What came of the Task's pull request, which wakes the agent in its workroom, as tasks/prWatch.ts writes it. */
  async function prResult(): Promise<void> {
    await database.db.transaction((tx) =>
      appendMessage(tx, {
        conversationId: task.workroom_conversation_id,
        senderId: world.agentId,
        kind: "event",
        content: "check: passed",
        metadata: { ...BY_SERVER, ...WAKES_ASSIGNEE, [PR_RESULT_KEY]: {} },
        countsUnread: false,
        breaksFreshness: false,
      }),
    );
    await orchestrator.reconcile();
  }

  const namedGiven = async (): Promise<string[]> => {
    const [state] = await database.db
      .select({ given: readStates.namedGiven })
      .from(readStates)
      .where(and(eq(readStates.actorId, world.agentId), eq(readStates.targetId, task.workroom_conversation_id)));
    return [...(state?.given ?? [])];
  };
  const theRun = async () => (await runsOf(database.db)).find((run) => run.id === runId);
  const listedInFlight = async () => (await theRun())?.pendingDeliveries[task.workroom_conversation_id]?.named ?? [];

  beforeEach(async () => {
    await emptyDatabase(database.db);
    world = await database.db.transaction((tx) => seedWorkspace(tx));
    sent = [];
    connected = true;
    now = new Date();
    const waitingWakes = createWaitingWakesRegistry();
    orchestrator = createOrchestrator({
      db: database.db,
      send: (_runnerId, each) => {
        if (connected) sent.push(each);
        return connected;
      },
      config: { now: () => now, backoffBaseMs: 15_000, backoffMaxMs: 600_000, giveUpAfterFailures: 3 },
      waitingWakes,
    });
    api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        onMessageSent: (message) => orchestrator.messageSent(message),
        onTaskChanged: (change) => {
          if (change.endedRun !== undefined) orchestrator.runEnded(change.endedRun);
          orchestrator.taskChanged();
        },
        onRunEnded: (run) => orchestrator.runEnded(run),
        waitingWakes,
        isRunnerOnline: () => connected,
        runnerPauses: orchestrator,
      }),
    );
    await ready();
    const created = await api.createTask(world.owner, { title: "Deploy the fix", assignee: world.agent.handle, brief: "Merge once CI is green." });
    expect(created.status).toBe(201);
    task = created.body.task;
    await orchestrator.reconcile();
    runId = (await runsOf(database.db))[0]?.id ?? "";
    expect(inline().map((each) => each.run_id)).toEqual([runId]);
    first = inline()[0]?.delivery_seq ?? 0;
    await turnBegins(1);
  });
  afterEach(async () => {
    await orchestrator.stop();
  });

  const channel = () => `#${world.channelName}`;

  describe(`a person naming a Task while its Run is in a turn, ${where}`, () => {
    it("goes at once into that turn, begins nothing, and counts as given once the end of a turn that ran it says so", async () => {
      const topic = await say(channel(), "Release plan for this week");
      const holdOn = await say(`${channel()}:${topic.conv_seq}`, `${task.ref} 先别合，等我看完 CI 再说`);

      const [steer, ...more] = steers();
      expect(more).toEqual([]);
      expect(steer).toMatchObject({ run_id: runId, mode: "steer", urgent: true, seen: [] });
      expect(steer?.text).toContain(`${LISTED} ${task.ref} elsewhere (new to your turns here; it woke nothing):\n- @${world.owner.handle} in ${channel()}:${topic.conv_seq}:${holdOn.conv_seq}`);
      expect(steer?.text).toContain(`"${task.ref} 先别合，等我看完 CI 再说"`);
      expect(steer).not.toHaveProperty("delivery_seq");
      expect(sent.filter((each) => each.type === "run:start")).toHaveLength(1);
      expect(await listedInFlight()).toEqual([{ id: holdOn.id, steer: steer?.steer_id }]);

      await turnEnds(first, { turnSeq: 1, steered: [steer?.steer_id ?? ""] });
      expect(await namedGiven()).toEqual([holdOn.id]);
      expect(await theRun()).toMatchObject({ status: "idle", pendingDeliveries: {} });

      await prResult();
      expect(inline().at(-1)?.text).not.toContain(LISTED);
    });

    it("reaches no Run at rest: nothing is sent and nothing begins, and the next delivery lists it", async () => {
      await turnEnds(first, { turnSeq: 1 });
      sent = [];
      const holdOn = await say(channel(), `${task.ref} 先别合`);
      expect(sent).toEqual([]);
      expect(await runsOf(database.db)).toHaveLength(1);

      await prResult();
      expect(inline()).toHaveLength(1);
      expect(inline()[0]?.text).toContain(`"${task.ref} 先别合"`);
      expect((await listedInFlight()).map((listing) => listing.id)).toEqual([holdOn.id]);
    });

    it("let go by an end that does not name it, as when the daemon had just come to rest, is listed by the next delivery", async () => {
      await say(channel(), `${task.ref} 先别合`);
      const steerId = steers()[0]?.steer_id ?? "";
      await turnEnds(first, { turnSeq: 1 });
      expect(await theRun()).toMatchObject({ status: "idle", pendingDeliveries: {} });
      sent = [];
      await frame({ type: "run:steer_refused", run_id: runId, steer_id: steerId });
      expect(sent).toEqual([]);
      expect(await namedGiven()).toEqual([]);

      await prResult();
      expect(inline()[0]?.text).toContain(`"${task.ref} 先别合"`);
    });

    it("taken by a turn that failed, is listed by the turn done again", async () => {
      await say(channel(), `${task.ref} 先别合`);
      await turnEnds(first, { outcome: "error", turnSeq: 1, steered: [steers()[0]?.steer_id ?? ""] });
      expect(await namedGiven()).toEqual([]);
      sent = [];
      now = new Date(now.getTime() + 60_000);
      await orchestrator.reconcile();

      expect((await runsOf(database.db)).map((run) => run.status)).toEqual(["failed", "starting"]);
      expect(inline()[0]?.text).toContain(`"${task.ref} 先别合"`);
    });

    it("not sent, is let go at once", async () => {
      connected = false;
      await say(channel(), `${task.ref} 先别合`);
      expect(await listedInFlight()).toEqual([]);
    });

    it("lost on its way with the connection fails nothing of the Run, and the next delivery lists it", async () => {
      await say(channel(), `${task.ref} 先别合`);
      expect(steers()).toHaveLength(1);
      // The daemon comes back without it: a steer has no number, so what it says it received is whole.
      await ready([STEER_FEATURE], { active: [runId], receivedThrough: { [runId]: first } });
      expect((await theRun())?.status).toBe("running");

      await turnEnds(first, { turnSeq: 1 });
      await prResult();
      expect(inline().at(-1)?.text).toContain(`"${task.ref} 先别合"`);
    });

    it("refused while the turn runs, is carried by what a person then says in the workroom in that same turn", async () => {
      await say(channel(), `${task.ref} 先别合`);
      await frame({ type: "run:steer_refused", run_id: runId, steer_id: steers()[0]?.steer_id ?? "" });
      expect(await listedInFlight()).toEqual([]);

      await say(task.ref, "how is it going?");
      expect(inline()).toHaveLength(2);
      expect(inline()[1]?.text).toContain("how is it going?");
      expect(inline()[1]?.text).toContain(`"${task.ref} 先别合"`);

      // Nothing waits on the steer refused: the turn's end settles the Run.
      await turnEnds(inline()[1]?.delivery_seq ?? 0, { turnSeq: 1 });
      expect(await theRun()).toMatchObject({ status: "idle", pendingDeliveries: {} });
      expect(await namedGiven()).toHaveLength(1);
    });

    it("is listed once in a turn that also gets what a person says in the workroom, each counted by its own end", async () => {
      const holdOn = await say(channel(), `${task.ref} 先别合`);
      await say(task.ref, "how is it going?");
      expect(inline()[1]?.text).not.toContain(LISTED);
      await say(channel(), `${task.ref} 合吧`);
      expect(steers()[1]?.text).toContain(`"${task.ref} 合吧"`);
      expect(steers()[1]?.text).not.toContain("先别合");

      const through = inline()[1]?.delivery_seq ?? 0;
      await turnEnds(through, { turnSeq: 1, steered: [steers()[0]?.steer_id ?? ""] });
      expect(await namedGiven()).toEqual([holdOn.id]);
      await prResult();
      expect(inline().at(-1)?.text).toContain(`"${task.ref} 合吧"`);
      expect(inline().at(-1)?.text).not.toContain("先别合");
    });

    it("left for a turn the runtime began itself, keeps the Run at work, and counts once that turn's end names it", async () => {
      const holdOn = await say(channel(), `${task.ref} 先别合`);
      const steerId = steers()[0]?.steer_id ?? "";
      await turnEnds(first, { turnSeq: 1, steering: [steerId] });
      expect(await namedGiven()).toEqual([]);
      expect(await theRun()).toMatchObject({ status: "running" });
      expect(await listedInFlight()).toEqual([{ id: holdOn.id, steer: steerId }]);

      await turnBegins(2);
      await turnEnds(first, { turnSeq: 2, steered: [steerId] });
      expect(await namedGiven()).toEqual([holdOn.id]);
      expect(await theRun()).toMatchObject({ status: "idle", pendingDeliveries: {} });
      await prResult();
      expect(inline().at(-1)?.text).not.toContain(LISTED);
    });

    it("left for a turn the runtime began itself that fails, is listed by the turn done again", async () => {
      await say(channel(), `${task.ref} 先别合`);
      await turnEnds(first, { turnSeq: 1, steering: [steers()[0]?.steer_id ?? ""] });
      await turnBegins(2);
      await turnEnds(first, { outcome: "error", turnSeq: 2 });
      expect(await namedGiven()).toEqual([]);
      // It woke nothing, so a failed Run is not begun again for it: whatever comes next for the Task lists it.
      now = new Date(now.getTime() + 60_000);
      await prResult();

      expect(inline().at(-1)?.text).toContain(`"${task.ref} 先别合"`);
      expect(inline().at(-1)?.text).not.toContain("Pier stopped trying it");
    });

    it("counts once however often its end is reported, and a repeated end lets go of no steer sent after it", async () => {
      const holdOn = await say(channel(), `${task.ref} 先别合`);
      const ended = { turnSeq: 1, steered: [steers()[0]?.steer_id ?? ""] };
      await turnEnds(first, ended);
      await prResult();
      const through = inline().at(-1)?.delivery_seq ?? 0;
      await turnBegins(2);
      const merge = await say(channel(), `${task.ref} 合吧`);
      const later = steers()[1]?.steer_id ?? "";

      await turnEnds(first, ended);
      expect(await namedGiven()).toEqual([holdOn.id]);
      expect(await listedInFlight()).toContainEqual({ id: merge.id, steer: later });

      await turnEnds(through, { turnSeq: 2, steered: [later] });
      expect((await namedGiven()).toSorted()).toEqual([holdOn.id, merge.id].toSorted());
    });

    it("is not sent to a daemon that does not steer, for what an agent says, nor into a turn the runtime began with nothing of Pier's", async () => {
      await ready([], { active: [runId], receivedThrough: { [runId]: first } });
      await say(channel(), `${task.ref} 先别合`);
      await ready([STEER_FEATURE], { active: [runId], receivedThrough: { [runId]: first } });
      await say(channel(), `${task.ref} done?`, { token: world.runnerToken, runId });
      expect(steers()).toEqual([]);

      await turnEnds(first, { turnSeq: 1 });
      await turnBegins(2);
      expect((await theRun())?.status).toBe("running");
      await say(channel(), `${task.ref} 合吧`);
      expect(steers()).toEqual([]);
    });

    it("is not sent into a turn on a runtime the owner turned off on that computer, which finishes what it was sent", async () => {
      const turnedOff = await api.call(world.owner.token, "PATCH", `/api/runners/${world.runnerId}`, {
        body: { runtime_change: { runtime: "claude", enabled: false, agents: [world.agent.handle] } },
      });
      expect(turnedOff.status).toBe(200);
      await say(channel(), `${task.ref} 先别合`);
      expect(steers()).toEqual([]);
      expect(await listedInFlight()).toEqual([]);
    });

    it("is not sent when the owner gives the agent another Claude account just after the turn was found to be on its own", async () => {
      await ready([], { active: [runId], receivedThrough: { [runId]: first } });
      const holdOn = await say(channel(), `${task.ref} 先别合`);
      const steered = async (meanwhile: () => Promise<unknown>) => {
        await steerNamed({ db: database.db, send: (_runnerId, each) => sent.push(each) > 0, steers: async () => (await meanwhile(), true) }, holdOn);
        return [steers().length, (await listedInFlight()).length];
      };
      expect(await steered(() => database.db.update(actors).set({ claudeAccounts: [{ name: "team", who: "keel" }] }).where(eq(actors.id, world.agentId)))).toEqual([0, 0]);
      expect(await steered(async () => {})).toEqual([1, 1]);
    });
  });
}
