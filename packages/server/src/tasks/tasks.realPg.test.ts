import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";

import { and, eq, inArray } from "drizzle-orm";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACTIVE_RUN_STATUSES, type RunStatus } from "@pier/shared/protocol";

import { moveAgent, serverCommand } from "../admin.ts";
import type { Database } from "../db/client.ts";
import { actors, conversations, runners, runs, tasks } from "../db/schema.ts";
import {
  createActor,
  createRealPgDatabase,
  runsOf,
  seedWorkspace,
  startRun,
  type RealPgDatabase,
  type Workspace,
} from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator } from "../runs/orchestrator.ts";

let server: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 8 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
});
afterAll(async () => {
  await server.drop();
});

const make = async (title: string) => (await api.createTask(workspace.owner, { title })).body.task;
const ROUNDS = 15;

describe("two requests at the same moment", () => {
  it("replays a concurrent create by the same actor without a second workroom, brief or projection", async () => {
    const { owner, agent, channelName } = workspace;
    const channel = `#${channelName}`;
    const key = randomUUID();
    const root = (await api.send(owner, channel, { content: "Review this", idempotency_key: key })).body.message;
    const body = {
      title: "Check it", assignee: agent.handle, brief: "Check both builds.", idempotency_key: key,
      from_message: { target: channel, seq: root.conv_seq },
    };
    const changed: string[] = [];
    const said: string[] = [];
    const client = apiClient(createApp({
      db: database.db, isDraining: () => false,
      onTaskChanged: ({ task }) => void changed.push(task.ref),
      onMessageSent: (message) => void said.push(message.kind),
    }));
    const results = await Promise.all([client.createTask(owner, body), client.createTask(owner, body)]);
    const first = results.find(({ status }) => status === 201)?.body.task;
    if (!first) throw new Error("Neither attempt created the Task.");
    expect(results.find(({ status }) => status === 200)?.body).toMatchObject({ replayed: true, task: { ref: first.ref } });
    const edited = await client.createTask(owner, { ...body, title: "Changed on retry", assignee: "unknown" });
    expect(edited.body).toMatchObject({ replayed: true, task: { ref: first.ref, title: body.title } });
    expect(changed).toEqual([first.ref]);
    expect(said).toEqual(["chat", "projection"]);
    expect((await api.send(owner, first.ref, { content: "Another detail", idempotency_key: key })).status).toBe(201);
    expect((await api.createTask(agent, { title: "Different creator", idempotency_key: key })).status).toBe(201);
  });

  it("cannot make two Tasks wait for each other", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const [a, b] = [await make("a"), await make("b")];

      const answers = await Promise.all([
        api.updateTask(workspace.owner, a.ref, { add_dependencies: [b.ref] }),
        api.updateTask(workspace.owner, b.ref, { add_dependencies: [a.ref] }),
      ]);

      expect(answers.map((answer) => answer.error?.code ?? "ok").toSorted()).toEqual(["DEPENDENCY_CYCLE", "ok"]);
      const edges = await Promise.all([a, b].map(async (task) => (await api.task(workspace.owner, task.ref)).body.task.depends_on.length));
      expect(edges.toSorted()).toEqual([0, 1]);
    }
  });

  it("a Task taken from the Run at work on it, while that Run writes: neither waits for the other for good", async () => {
    const heir = await database.db.transaction((tx) => createActor(tx, "human"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const task = (await api.createTask(workspace.owner, { title: "in hand", assignee: workspace.agent.handle })).body.task;
      const [other, third] = [await make("another"), await make("a third")];
      const run = await database.db.transaction((tx) =>
        startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
      );

      // The Run locks itself and then Tasks and the dependency lock; the person locks the Task and then the Run.
      const answers = await Promise.all([
        api.updateTask(workspace.owner, task.ref, { assignee: heir.handle, add_dependencies: [third.ref] }),
        api.updateTask(run.asRun, task.ref, { status: "in_progress" }),
        api.updateTask(run.asRun, other.ref, { add_dependencies: [task.ref] }),
        api.createTask(run.asRun, { title: "a follow-up", depends_on: [task.ref] }),
        api.send(run.asRun, task.ref, { content: "working on it", force: true }),
      ]);

      // The person's change always lands. Each of the Run's requests either came first or was refused: never a 500.
      const outcomes = answers.map((answer) => answer.error?.code ?? "ok");
      expect(outcomes[0]).toBe("ok");
      for (const outcome of outcomes.slice(1)) expect(["ok", "LEASE_FENCED"]).toContain(outcome);
      expect((await runsOf(database.db)).find((candidate) => candidate.id === run.id)?.status).toBe("fenced");
      expect((await api.updateTask(run.asRun, task.ref, { title: "too late" })).error?.code).toBe("LEASE_FENCED");
    }
  });

  it("two Runs that each close the other's Task: one does, and the other hears that its Run ended", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const inHand = async (title: string) => {
        const task = (await api.createTask(workspace.owner, { title, assignee: workspace.agent.handle })).body.task;
        const run = await database.db.transaction((tx) =>
          startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }),
        );
        return { task, run };
      };
      const [one, other] = [await inHand("one"), await inHand("the other")];

      // Each holds its own Run live and ends the other's: taken in the order asked for, the two would wait for each other.
      const answers = await Promise.all([
        api.updateTask(one.run.asRun, other.task.ref, { status: "canceled" }),
        api.updateTask(other.run.asRun, one.task.ref, { status: "canceled" }),
      ]);

      expect(answers.map((answer) => answer.error?.code ?? "ok").toSorted()).toEqual(["LEASE_FENCED", "ok"]);
      const statuses = new Map((await runsOf(database.db)).map((run) => [run.id, run.status]));
      expect([statuses.get(one.run.id), statuses.get(other.run.id)].toSorted()).toEqual(["fenced", "running"]);
    }
  });

  it("a Task canceled while the server starts a Run for it: the Run is not started, or is ended with the cancel", async () => {
    const orchestrator = createOrchestrator({ db: database.db, send: () => true });
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
    try {
      for (let round = 0; round < 40; round += 1) {
        const task = (await api.createTask(workspace.owner, { title: "soon canceled", assignee: workspace.agent.handle })).body.task;

        // At a later moment in the server's pass each round, so that one of them falls between its reading and its writing.
        const cancel = async () => {
          await setTimeout(round * 0.5);
          return api.updateTask(workspace.owner, task.ref, { status: "canceled" });
        };
        await Promise.all([orchestrator.reconcile(), cancel()]);

        const live = (await runsOf(database.db)).filter(
          (run) => run.taskId === task.id && (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(run.status),
        );
        expect(live).toEqual([]);
      }
    } finally {
      await orchestrator.stop();
    }
  });

  it("cannot give one Task to two agents", async () => {
    const rival = await database.db.transaction((tx) => createActor(tx, "agent"));
    for (let round = 0; round < ROUNDS; round += 1) {
      const task = await make("up for grabs");

      const answers = await Promise.all(
        [workspace.agent, rival].map((agent) => api.updateTask(agent, task.ref, { status: "in_progress" })),
      );

      expect(answers.map((answer) => answer.error?.code ?? "ok").toSorted()).toEqual(["TASK_CONFLICT", "ok"]);
      const winner = answers.find((answer) => answer.error === undefined)?.body.task.assignee;
      expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "in_progress", assignee: winner });
    }
  });

  it("one approval tapped on two devices at once is decided once, and a card from before a handover decides nothing (T-1186)", async () => {
    const heir = await database.db.transaction((tx) => createActor(tx, "agent"));
    const waits = { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I merge PR #12?" };
    const asking = async (title: string) => {
      const task = (await api.createTask(workspace.owner, { title, assignee: workspace.agent.handle })).body.task;
      await api.updateTask(workspace.agent, task.ref, { status: "in_progress" });
      const asked = (await api.updateTask(workspace.agent, task.ref, waits)).body.task;
      return { task, eventId: asked.waiting_event_id };
    };
    for (let round = 0; round < ROUNDS; round += 1) {
      const { task, eventId } = await asking("tapped twice");

      const answers = await Promise.all(
        ["Merge now", "Merge now"].map((note) => api.decideTask(workspace.owner, task.ref, "approve", { note, waiting_event_id: eventId })),
      );

      expect(answers.map((answer) => answer.error?.code ?? "ok").toSorted()).toEqual(["TASK_CONFLICT", "ok"]);
      expect((await api.task(workspace.owner, task.ref)).body.task.decisions).toHaveLength(1);
    }

    const { task, eventId } = await asking("handed over");
    const handed = (await api.updateTask(workspace.owner, task.ref, { assignee: heir.handle })).body.task;
    expect([handed.status, handed.waiting_on]).toEqual(["in_progress", null]);
    const stale = async () => {
      const { status, error } = await api.decideTask(workspace.owner, task.ref, "approve", { waiting_event_id: eventId });
      return [status, error?.code];
    };
    expect(await stale()).toEqual([409, "TASK_CONFLICT"]);
    // Nor when the one who has it now asks in the same words.
    expect((await api.updateTask(heir, task.ref, waits)).body.task.waiting_event_id).not.toBe(eventId);
    expect(await stale()).toEqual([409, "TASK_CONFLICT"]);
    expect((await api.task(workspace.owner, task.ref)).body.task).toMatchObject({ status: "waiting", decisions: [] });
  });

  it("an agent moved while the server starts a Run for it: the Run starts on the new runner, or the move is refused", async () => {
    const [laptop] = await database.db.select({ name: runners.name }).from(runners).where(eq(runners.id, workspace.runnerId));
    const [desk] = await database.db
      .insert(runners)
      .values({ name: `desk-${randomUUID().slice(0, 8)}`, kind: "local_daemon", tokenHash: randomUUID(), ownerActorId: workspace.ownerId })
      .returning({ id: runners.id, name: runners.name });
    const names = new Map([
      [workspace.runnerId, laptop!.name],
      [desk!.id, desk!.name],
    ]);
    const orchestrator = createOrchestrator({ db: database.db, send: () => true });
    for (const runnerId of names.keys()) {
      await orchestrator.handleFrame(runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
    }
    const runnerOfAgent = async () =>
      (await database.db.select({ id: actors.defaultRunnerId }).from(actors).where(eq(actors.id, workspace.agentId)))[0]!.id!;
    let moved = 0;
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const from = await runnerOfAgent();
        const to = [...names.keys()].find((id) => id !== from)!;
        const task = (await api.createTask(workspace.owner, { title: "on the move", assignee: workspace.agent.handle })).body.task;

        const move = async () => {
          await setTimeout(round * 0.5);
          return database.db.transaction((tx) => moveAgent(tx, serverCommand, { handle: workspace.agent.handle, runner: names.get(to)! })).then(
            () => true,
            () => false,
          );
        };
        const [, didMove] = await Promise.all([orchestrator.reconcile(), move()]);

        const live = (await runsOf(database.db)).filter(
          (run) => run.agentId === workspace.agentId && (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(run.status),
        );
        if (didMove) {
          moved += 1;
          expect(live.filter((run) => run.runnerId === from)).toEqual([]);
        }
        await api.updateTask(workspace.owner, task.ref, { status: "canceled" });
        await database.db
          .update(runs)
          .set({ status: "stopped", endedAt: new Date() })
          .where(inArray(runs.id, live.map((run) => run.id).concat("00000000-0000-0000-0000-000000000000")));
      }
      expect(moved).toBeGreaterThan(0);
    } finally {
      await orchestrator.stop();
      await database.db.update(actors).set({ defaultRunnerId: workspace.runnerId }).where(eq(actors.id, workspace.agentId));
    }
  });

  it("an agent switched to another runtime while the server starts a Run for it: the Run starts on the new runtime, or the switch is refused (T-217)", async () => {
    const orchestrator = createOrchestrator({ db: database.db, send: () => true });
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
    const runtimeOfAgent = async () =>
      (await database.db.select({ runtime: actors.runtime }).from(actors).where(eq(actors.id, workspace.agentId)))[0]!.runtime!;
    let switched = 0;
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const from = await runtimeOfAgent();
        const to = from === "kimi" ? "claude" : "kimi";
        const task = (await api.createTask(workspace.owner, { title: "on another runtime", assignee: workspace.agent.handle })).body.task;

        const change = async () => {
          await setTimeout(round * 0.5);
          const answer = await api.call(workspace.owner.token, "PATCH", `/api/agents/${workspace.agent.handle}`, { body: { runtime: to } });
          return answer.error === undefined;
        };
        const [, didSwitch] = await Promise.all([orchestrator.reconcile(), change()]);

        const live = (await runsOf(database.db)).filter(
          (run) => run.agentId === workspace.agentId && (ACTIVE_RUN_STATUSES as readonly RunStatus[]).includes(run.status),
        );
        if (didSwitch) {
          switched += 1;
          expect(live.filter((run) => run.runtime === from)).toEqual([]);
        }
        await api.updateTask(workspace.owner, task.ref, { status: "canceled" });
        await database.db
          .update(runs)
          .set({ status: "stopped", endedAt: new Date() })
          .where(inArray(runs.id, live.map((run) => run.id).concat("00000000-0000-0000-0000-000000000000")));
      }
      expect(switched).toBeGreaterThan(0);
    } finally {
      await orchestrator.stop();
      await database.db.update(actors).set({ runtime: "claude", model: null, effort: null }).where(eq(actors.id, workspace.agentId));
    }
  });

  it("a person's first reply and a Task's first projection at the same moment make one thread, holding both", async () => {
    const channel = `#${workspace.channelName}`;
    for (let round = 0; round < ROUNDS; round += 1) {
      const root = (await api.send(workspace.owner, channel, `request ${round}`)).body.message;
      const threadTarget = `${channel}:${root.conv_seq}`;

      // A Task made from the message says so in its thread at once.
      const [replied, made] = await Promise.all([
        api.send(workspace.owner, threadTarget, `reply ${round}`),
        api.createTask(workspace.agent, {
          title: `work ${round}`,
          assignee: workspace.agent.handle,
          from_message: { target: channel, seq: root.conv_seq },
        }),
      ]);

      expect([replied.status, made.status]).toEqual([201, 201]);
      const threads = await database.db
        .select({ id: conversations.id })
        .from(conversations)
        .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, root.id)));
      expect(threads).toHaveLength(1);
      const read = (await api.read(workspace.owner, threadTarget)).body.messages;
      expect(read.map((message) => message.conv_seq)).toEqual([1, 2]);
      expect(read.map((message) => message.kind).toSorted()).toEqual(["chat", "projection"]);
    }
  });

  it("a Task made from a message, needing another, while a Task from the same message is closed: neither waits for good", async () => {
    const channel = `#${workspace.channelName}`;
    for (let round = 0; round < ROUNDS; round += 1) {
      const root = (await api.send(workspace.owner, channel, `request ${round}`)).body.message;
      const from = { target: channel, seq: root.conv_seq };
      const first = (await api.createTask(workspace.agent, { title: `first ${round}`, assignee: workspace.agent.handle, from_message: from })).body.task;
      const needed = await make(`needed ${round}`);
      await api.updateTask(workspace.agent, first.ref, { status: "in_progress" });

      // Closing takes the dependency lock (what it no longer holds up) and then the thread's and channel's locks;
      // making the second takes them in the same order.
      const [made, closed] = await Promise.all([
        api.createTask(workspace.agent, { title: `second ${round}`, depends_on: [first.ref, needed.ref], from_message: from }),
        api.updateTask(workspace.agent, first.ref, { status: "done", result: `done ${round}` }),
      ]);

      expect([made.status, closed.status], JSON.stringify([made.body, closed.body])).toEqual([201, 200]);
      const read = (await api.read(workspace.owner, `${channel}:${root.conv_seq}`)).body.messages;
      expect(read.map((message) => message.conv_seq)).toEqual([1, 2, 3]);
      expect(read[0]?.content).toBe(`${first.ref} was created for @${workspace.agent.handle}: first ${round}`);
      expect(read.slice(1).map((message) => message.content.split("\n")[0]).toSorted()).toEqual(
        [`${first.ref} is done: first ${round}`, `${made.body.task.ref} was created: second ${round}`].toSorted(),
      );
    }
  });

  it("the same, when the first Task was made before Tasks said so and its message has no thread yet: either may make it", async () => {
    const channel = `#${workspace.channelName}`;
    for (let round = 0; round < ROUNDS; round += 1) {
      const root = (await api.send(workspace.owner, channel, `older request ${round}`)).body.message;
      const from = { target: channel, seq: root.conv_seq };
      const first = (await api.createTask(workspace.agent, { title: `older ${round}`, assignee: workspace.agent.handle })).body.task;
      await database.db.update(tasks).set({ originMessageId: root.id }).where(eq(tasks.id, first.id));
      const needed = await make(`needed too ${round}`);
      await api.updateTask(workspace.agent, first.ref, { status: "in_progress" });

      const [made, closed] = await Promise.all([
        api.createTask(workspace.agent, { title: `newer ${round}`, depends_on: [first.ref, needed.ref], from_message: from }),
        api.updateTask(workspace.agent, first.ref, { status: "done", result: `done ${round}` }),
      ]);

      expect([made.status, closed.status], JSON.stringify([made.body, closed.body])).toEqual([201, 200]);
      const read = (await api.read(workspace.owner, `${channel}:${root.conv_seq}`)).body.messages;
      expect(read.map((message) => message.content.split("\n")[0]).toSorted()).toEqual(
        [`${first.ref} is done: older ${round}`, `${made.body.task.ref} was created: newer ${round}`].toSorted(),
      );
    }
  });
});
