import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { MessageDto, RunDeliverFrame, ServerFrame, TokenUsage } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { actors, obligations, runs } from "../db/schema.ts";
import { createRealPgDatabase, emptyDatabase, runsOf, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";
import { createWaitingWakesRegistry } from "./waitingWakes.ts";

const ids = (delivery: RunDeliverFrame) => delivery.seen.flatMap((place) => place.messages.map((message) => message.id));
/** Statements that wait for a lock in this test's database. */
const WAITERS = sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };

/**
 * A person stops a turn (stopRun.ts, T-1799) that was handed more than it began with: what its runtime took is done
 * with, and what it did not take begins one turn more. The server for real; the daemon's side is played.
 */
describe("a turn stopped by a person", () => {
  let server: RealPgDatabase;
  let database: Database;
  let world: Workspace;
  let api: ApiClient;
  let orchestrator: Orchestrator;
  let sent: ServerFrame[];
  let now: Date;
  /** The direct conversation with the agent, as the owner writes to it. */
  let dm: string;
  let runId: string;

  beforeAll(async () => {
    server = await createRealPgDatabase();
    database = server.connect({ maxConnections: 8 });
  });
  afterAll(() => server.drop());

  beforeEach(async () => {
    await emptyDatabase(database.db);
    world = await database.db.transaction((tx) => seedWorkspace(tx));
    dm = `@${world.agent.handle}`;
    sent = [];
    now = new Date();
    const waitingWakes = createWaitingWakesRegistry();
    orchestrator = createOrchestrator({
      db: database.db,
      send: (_runnerId, each) => sent.push(each) > 0,
      config: { now: () => now, backoffBaseMs: 15_000, backoffMaxMs: 600_000, giveUpAfterFailures: 1 },
      waitingWakes,
    });
    api = apiClient(
      createApp({
        db: database.db,
        isDraining: () => false,
        onMessageSent: (message) => orchestrator.messageSent(message),
        onTaskChanged: () => orchestrator.taskChanged(),
        onRunEnded: (run) => orchestrator.runEnded(run),
        waitingWakes,
        isRunnerOnline: () => true,
        runnerPauses: orchestrator,
      }),
    );
    await frame({ type: "runner:ready", runner_version: "test", active_run_ids: [] });
  });
  afterEach(() => orchestrator.stop());

  const frame = (each: Parameters<Orchestrator["handleFrame"]>[1]) => orchestrator.handleFrame(world.runnerId, each);
  const deliveries = () => sent.filter((each): each is RunDeliverFrame => each.type === "run:deliver" && each.mode === "inline");
  const last = () => deliveries().at(-1) as RunDeliverFrame;
  const turnBegins = (turnSeq = 1) => frame({ type: "run:turn_start", run_id: runId, turn_seq: turnSeq });
  const turnEnds = (through: RunDeliverFrame, turnSeq = 1) =>
    frame({ type: "run:turn_end", run_id: runId, outcome: "ok", usage: NO_USAGE, turn_seq: turnSeq, delivered_through: through.delivery_seq });
  const taken = (delivery: RunDeliverFrame) =>
    frame({ type: "run:received", run_id: runId, message_ids: ids(delivery), delivery_seq: delivery.delivery_seq });

  async function say(target: string, content: string): Promise<{ readonly message: MessageDto; readonly delivery: RunDeliverFrame }> {
    const before = deliveries().length;
    const result = await api.send(world.owner, target, { content, force: true });
    expect(result.status).toBe(201);
    await orchestrator.reconcile();
    expect(deliveries()).toHaveLength(before + 1);
    return { message: result.body.message, delivery: last() };
  }
  /** A turn begun by "Fix the importer", which its runtime took unless told otherwise. */
  async function atWork({ took = true } = {}) {
    const first = await say(dm, "Fix the importer");
    runId = first.delivery.run_id;
    if (took) {
      await taken(first.delivery);
      await turnBegins();
    }
    return first;
  }
  /** Stops the Run and says what the next passes hand over: nothing, or the one delivery that begins another Run. */
  async function stopped(): Promise<RunDeliverFrame | undefined> {
    const before = deliveries().length;
    expect((await api.stopRun(world.owner, runId)).status).toBe(200);
    return handedSince(before);
  }
  async function handedSince(before: number): Promise<RunDeliverFrame | undefined> {
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const more = deliveries().slice(before);
    expect(more.length).toBeLessThanOrEqual(1);
    if (more[0] !== undefined) {
      expect(more[0].run_id).not.toBe(runId);
      runId = more[0].run_id;
    }
    return more[0];
  }
  const owed = async () =>
    (
      await database.db
        .select({ id: obligations.causeId })
        .from(obligations)
        .where(and(eq(obligations.debtorId, world.agentId), isNull(obligations.settledAt)))
        .orderBy(obligations.causeSeq)
    ).map((row) => row.id);

  const waiting = async (): Promise<number> => ((await database.db.execute(WAITERS)) as { readonly rows: readonly unknown[] }).rows.length;
  /** Does both while the Run's row is held, so that they take it in this order. */
  async function inThisOrder(one: () => Promise<unknown>, other: () => Promise<unknown>): Promise<void> {
    let both: Promise<unknown>[] = [];
    await database.db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for("update");
      both = [one()];
      await expect.poll(waiting).toBe(1);
      both.push(other());
      await expect.poll(waiting).toBe(2);
    });
    await Promise.all(both);
  }

  it("is done with what it began with, even when its runtime had not taken that yet", async () => {
    await atWork({ took: false });
    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("is done with what was handed into it since and its runtime took", async () => {
    await atWork();
    await taken((await say(dm, "Leave that, look at the backups")).delivery);
    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it.each([true, false])("leaves what its runtime had not taken, which begins one turn that a stop then ends for good (began: %s)", async (took) => {
    await atWork({ took });
    const { message } = await say(dm, "Leave that, look at the backups");
    const next = await stopped();
    expect(next?.text).toContain("Leave that, look at the backups");
    expect(next?.text).not.toContain("Fix the importer");
    expect(await owed()).toEqual([message.id]);

    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("tells each delivery apart when the runtime takes a later one first", async () => {
    await atWork();
    const second = await say(dm, "Look at the backups");
    const third = await say(dm, "And at the logs");
    await taken(third.delivery);
    const next = await stopped();
    expect(next?.text).toContain("Look at the backups");
    expect(await owed()).toEqual([second.message.id]);
  });

  it("owes nothing once the runtime took both, in whatever order", async () => {
    await atWork();
    const second = await say(dm, "Look at the backups");
    const third = await say(dm, "And at the logs");
    await taken(third.delivery);
    await taken(second.delivery);
    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("leaves a message too long to show that it was only told of, though a later one was taken", async () => {
    await atWork();
    const long = await say(dm, "backup ".repeat(6_000));
    expect(ids(long.delivery)).not.toContain(long.message.id);
    await taken((await say(dm, "And look at the logs")).delivery);
    expect((await stopped())?.text).toContain("did not fit here");
    expect(await owed()).toEqual([long.message.id]);
  });

  it("is done with a message too long to show, once the runtime took the delivery that told of it", async () => {
    await atWork();
    const long = await say(dm, "backup ".repeat(6_000));
    expect(ids(long.delivery)).toEqual([]);
    await taken(long.delivery);
    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("goes by the messages when the daemon does not number what was taken, if they are all that one delivery showed", async () => {
    await atWork();
    const second = await say(dm, "Look at the backups");
    const third = await say(dm, "And at the logs");
    await frame({ type: "run:received", run_id: runId, message_ids: [...ids(second.delivery), ...ids(third.delivery)] });
    await frame({ type: "run:received", run_id: runId, message_ids: ids(third.delivery) });
    expect(await stopped()).toBeDefined();
    expect(await owed()).toEqual([second.message.id]);
  });

  it.each([true, false])("goes by the delivery for what a person did to its Task, which has no receipt (taken: %s)", async (took) => {
    const created = await api.createTask(world.owner, { title: "Fix the importer", assignee: world.agent.handle, brief: "It loses rows." });
    await orchestrator.reconcile();
    runId = last().run_id;
    await taken(last());
    await turnBegins();
    const before = deliveries().length;
    expect((await api.updateTask(world.owner, created.body.task.ref, { title: "Check the backups" })).status).toBe(200);
    await orchestrator.reconcile();
    expect(deliveries()).toHaveLength(before + 1);
    if (took) await taken(last());
    expect((await stopped()) === undefined).toBe(took);
    expect(await owed()).toHaveLength(took ? 0 : 1);
  });

  it("leaves what the agent read elsewhere meanwhile, though its receipt says read", async () => {
    await atWork();
    const { message } = await say(dm, "Look at the backups");
    const theirs = `@${world.owner.handle}`;
    expect((await api.read(world.agent, theirs)).status).toBe(200);
    const { body } = await api.read(world.owner, dm, `?peek=true&after=${message.conv_seq - 1}`);
    expect(body.messages[0]?.receipts?.map((receipt) => receipt.state)).toEqual(["read"]);
    expect((await stopped())?.text).toContain("Look at the backups");
    expect(await owed()).toEqual([message.id]);
  });

  it("is done with what its own Run read, taken by its runtime or not", async () => {
    await atWork();
    await say(dm, "Look at the backups");
    expect((await api.read({ token: world.runnerToken, runId }, `@${world.owner.handle}`)).status).toBe(200);
    expect(await stopped()).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("leaves what the turn before it ended without, and nothing that one ended with", async () => {
    await atWork();
    const second = await say(dm, "Look at the backups");
    const third = await say(dm, "And at the logs");
    await turnEnds(second.delivery);
    const next = await stopped();
    expect(next?.text).toContain("And at the logs");
    expect(next?.text).not.toContain("Look at the backups");
    expect(await owed()).toEqual([third.message.id]);
  });

  it("leaves what was handed into a turn the runtime began itself", async () => {
    const first = await atWork();
    await turnEnds(first.delivery);
    await turnBegins(2);
    const { message } = await say(dm, "Look at the backups");
    expect((await stopped())?.text).toContain("Look at the backups");
    expect(await owed()).toEqual([message.id]);
  });

  it("given up on after it failed, is done with all it was handed, as the conversation is told", async () => {
    await atWork();
    await say(dm, "Look at the backups");
    const before = deliveries().length;
    await frame({ type: "run:turn_end", run_id: runId, outcome: "error", usage: NO_USAGE, turn_seq: 1, delivered_through: 0, error_class: "unknown", reason: "it broke" });
    now = new Date(now.getTime() + 3_600_000);
    expect(await handedSince(before)).toBeUndefined();
    expect(await owed()).toEqual([]);
  });

  it("is handed more only once a change that ends it and then changes its agent is through: neither waits for the other", async () => {
    await atWork();
    const before = deliveries().length;
    let sending: Promise<unknown> | undefined;
    // As archiving the agent, moving it and changing its runtime lock (agentArchive.ts): the Run, then the agent.
    await database.db.transaction(async (tx) => {
      await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for("update");
      sending = api.send(world.owner, dm, { content: "Look at the backups", force: true }).then(() => orchestrator.reconcile());
      await expect.poll(waiting).toBe(1);
      await tx.update(actors).set({ model: "claude-sonnet-5-6" }).where(eq(actors.id, world.agentId));
    });
    await sending;
    expect(deliveries().slice(before).map((each) => each.run_id)).toEqual([runId]);
  });

  describe("as its runtime takes what was handed into it", () => {
    it("leaves it when the stop comes first", async () => {
      await atWork();
      const { message, delivery } = await say(dm, "Look at the backups");
      const before = deliveries().length;
      await inThisOrder(() => api.stopRun(world.owner, runId), () => taken(delivery));
      expect((await handedSince(before))?.text).toContain("Look at the backups");
      expect(await owed()).toEqual([message.id]);
    });

    it("is done with it when the runtime comes first", async () => {
      await atWork();
      const { delivery } = await say(dm, "Look at the backups");
      const before = deliveries().length;
      await inThisOrder(() => taken(delivery), () => api.stopRun(world.owner, runId));
      expect(await handedSince(before)).toBeUndefined();
      expect(await owed()).toEqual([]);
      expect((await runsOf(database.db)).map((run) => run.status)).toEqual(["stopped"]);
    });
  });
});
