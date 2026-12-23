import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, asc, eq, sql } from "drizzle-orm";

import type { PrStatusDto, TaskDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations, messages, pushDeliveries, readStates, runs, tasks, wakes } from "../db/schema.ts";
import { createActor, createRealPgDatabase, seedWorkspace, startRun, untilABackendWaitsForLock, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { BY_SERVER } from "../messages/byServer.ts";
import { acknowledgeDeliveries } from "../runs/runLifecycle.ts";
import { findNeeds } from "../runs/wake.ts";
import { deliverNextPush } from "../push/delivery.ts";
import { openRecord, signedInDevices } from "../push/testing.ts";
import { CHECK_IN_AFTER_MS, CHECK_IN_KEY, checkInOnQuietTasks, quietTaskCheck, type CheckInMark } from "./checkIn.ts";
import { PR_RESULT_KEY, recordPrResults } from "./prWatch.ts";
// For tests only, so not through the protocol's entry: what every page says of the same cases is in web's ballCases.test.ts.
import { BALL_CASES } from "../../../shared/src/protocol/ballCases.ts";

const LIMIT = 4;
const MINUTE = 60_000;

let server: RealPgDatabase;
let database: Database;
let observer: pg.Client;
let api: ApiClient;
let workspace: Workspace;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect();
  observer = new pg.Client({ connectionString: server.url });
  await observer.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await observer.end();
  await server.drop();
});
// Each case looks at every Task there is: one of its own, from a clock that starts where the last one's ended.
let clock = Date.parse("2026-12-16T20:00:00.000Z");
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  clock += 24 * 60 * MINUTE;
});
const at = (minutes: number) => new Date(clock + minutes * MINUTE);

interface Started {
  readonly task: TaskDto;
  readonly runId: string;
  readonly asRun: { readonly token: string; readonly runId: string };
}

/** A Task in progress whose agent's Run is at work on it. */
async function taskInProgress(depends_on?: readonly string[]): Promise<Started> {
  const body = { title: "Ship the loader", assignee: workspace.agent.handle, ...(depends_on === undefined ? {} : { depends_on }) };
  const task = (await api.createTask(workspace.owner, body)).body.task;
  const run = await database.db.transaction((tx) => startRun(tx, workspace, { taskId: task.id, targetConversationId: task.workroom_conversation_id }));
  if (depends_on === undefined) expect((await api.updateTask(run.asRun, task.ref, { status: "in_progress" })).status).toBe(200);
  return { task, runId: run.id, asRun: run.asRun };
}

/** A turn of the agent's that ended well was shown everything in the workroom so far. */
async function givenAll(task: TaskDto, agentId = workspace.agentId): Promise<void> {
  const shown = await database.db.select({ id: messages.id, delivery: messages.convSeq }).from(messages).where(eq(messages.conversationId, task.workroom_conversation_id));
  const seq = Math.max(0, ...shown.map((message) => message.delivery));
  await database.db.transaction((tx) => acknowledgeDeliveries(tx, agentId, { [task.workroom_conversation_id]: { delivered: seq, shown } }, { markRead: true }));
}

/** The Run's turn ended at `when`, having been given everything there; the Run waits between turns. */
async function turnEnded(started: Started, when: Date, agentId = workspace.agentId): Promise<void> {
  await database.db.update(runs).set({ status: "idle", lastTurnEndedAt: when }).where(eq(runs.id, started.runId));
  await givenAll(started.task, agentId);
}

/** A new Run of the agent on the Task, at work, as a wake starts one. */
async function nextRun(started: Started, agentId = workspace.agentId): Promise<Started> {
  await database.db.update(runs).set({ status: "stopped", endedAt: new Date() }).where(eq(runs.id, started.runId));
  const run = await database.db.transaction((tx) =>
    startRun(tx, workspace, { agentId, taskId: started.task.id, targetConversationId: started.task.workroom_conversation_id }),
  );
  return { ...started, runId: run.id, asRun: run.asRun };
}

const check = (when: Date) => checkInOnQuietTasks(database.db, when, LIMIT);

/** The check-ins and notices in the workroom, oldest first. */
async function marks(task: TaskDto): Promise<(CheckInMark & { readonly seq: number; readonly content: string; readonly mentions: readonly string[]; readonly countsUnread: boolean; readonly wakes: boolean })[]> {
  const rows = await database.db
    .select({ seq: messages.convSeq, content: messages.content, metadata: messages.metadata, mentions: messages.mentions, countsUnread: messages.countsUnread })
    .from(messages)
    .where(and(eq(messages.conversationId, task.workroom_conversation_id), sql`${messages.metadata} ? ${CHECK_IN_KEY}`))
    .orderBy(asc(messages.convSeq));
  return rows.map((row) => ({
    ...(row.metadata[CHECK_IN_KEY] as CheckInMark),
    seq: row.seq,
    content: row.content,
    mentions: row.mentions,
    countsUnread: row.countsUnread,
    wakes: row.metadata.wakes_assignee === true,
  }));
}

const needed = async (task: TaskDto, agentId = workspace.agentId) =>
  (await findNeeds(database.db, LIMIT)).some((need) => need.agentId === agentId && need.conversationId === task.workroom_conversation_id);

/** Nothing is written for the Task, now or a day later. */
async function rests(started: Started): Promise<void> {
  expect(await check(at(31))).toEqual([]);
  expect(await check(at(24 * 60))).toEqual([]);
  expect(await marks(started.task)).toEqual([]);
}

/** A check-in woke the agent; its new Run's turn ended at `when`, with nothing set to bring it back again. */
async function wokeAndRested(started: Started, when: Date, agentId = workspace.agentId): Promise<Started> {
  const next = await nextRun(started, agentId);
  await turnEnded(next, when, agentId);
  return next;
}

const HEAD = "f57a88f0d1e2c3b4a5968778695a4b3c2d1e0f9a";
const reading = (checks: PrStatusDto["checks"]): PrStatusDto => ({
  repo: "example/app",
  number: 48,
  url: "https://github.com/example/app/pull/48",
  state: "open",
  head: HEAD,
  checks,
});

describe("a Task nothing would bring its agent back to", () => {
  it("is checked in on once its agent's last turn has been quiet for 30 minutes, as T-960 should have been", async () => {
    const started = await taskInProgress();
    // The pull request is watched, its checks pass as GitHub lists them then (one of nine), and each result wakes the agent.
    await recordPrResults(database.db, { taskId: started.task.id, prs: [reading({ signature: "pass", total: 1, failed: [] })], askedAt: at(-5), wakeDepthLimit: LIMIT });
    expect(await needed(started.task)).toBe(true);
    // Its turn ends with no wake set and nothing asked; the other eight checks pass later, and nobody says so.
    await turnEnded(started, at(0));
    expect(await needed(started.task)).toBe(false);

    expect(await check(at(29))).toEqual([]);
    expect(await check(at(31))).toEqual([started.task.workroom_conversation_id]);
    const [checkIn] = await marks(started.task);
    expect(checkIn).toMatchObject({ n: 1, agent: workspace.agentId, run: started.runId, quiet_since: at(0).toISOString(), wakes: true, countsUnread: false });
    expect(checkIn!.content).toContain("check-in 1 of 2");
    expect(await needed(started.task)).toBe(true);

    // One check-in for one quiet spell, however many passes come.
    expect(await check(at(45))).toEqual([]);
    expect(await marks(started.task)).toHaveLength(1);
  });

  it("starts the quiet at the turn's end, not when its idle Run was ended later", async () => {
    const started = await taskInProgress();
    await turnEnded(started, at(0));
    await database.db.update(runs).set({ status: "stopped", endedAt: at(20) }).where(eq(runs.id, started.runId));
    expect(await check(at(31))).toEqual([started.task.workroom_conversation_id]);
  });
});

/** What the owner's Board is told of when the Task's agent went quiet. */
const quietSince = async (started: Started) => (await api.task(workspace.owner, started.task.ref)).body.task.quiet_since;

describe("what the Board is told (T-1021)", () => {
  it("is when the quiet began, as the check-in reads it, and nothing while no quiet began", async () => {
    const started = await taskInProgress();
    expect(await quietSince(started)).toBeNull();
    await turnEnded(started, at(0));
    expect(await quietSince(started)).toBe(at(0).toISOString());
    // An idle Run ended later keeps its turn's end.
    await database.db.update(runs).set({ status: "stopped", endedAt: at(20) }).where(eq(runs.id, started.runId));
    expect(await quietSince(started)).toBe(at(0).toISOString());
    // A next Run at work: no quiet.
    const next = await nextRun(started);
    expect(await quietSince(next)).toBeNull();
    // Stopped by the owner in a turn, or given up on after a failure: no check-in comes, and the Board is told none.
    await database.db.update(runs).set({ status: "stopped", endedAt: at(40), lastTurnEndedAt: at(40) }).where(eq(runs.id, next.runId));
    expect(await quietSince(next)).toBeNull();
    await database.db.update(runs).set({ status: "failed", failureReason: "the runtime would not go on" }).where(eq(runs.id, next.runId));
    expect(await quietSince(next)).toBeNull();
  });

  it("is about the agent that has the Task now", async () => {
    const started = await taskInProgress();
    await turnEnded(started, at(0));
    const other = await database.db.transaction((tx) => createActor(tx, "agent"));
    await database.db.update(tasks).set({ assigneeId: other.id }).where(eq(tasks.id, started.task.id));
    expect(await quietSince(started)).toBeNull();
  });
});

describe("a Task that is meant to rest", () => {
  it("is left alone while it waits for a person's answer", async () => {
    const started = await taskInProgress();
    expect((await api.updateTask(started.asRun, started.task.ref, { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Proceed?" })).status).toBe(200);
    await turnEnded(started, at(0));
    await rests(started);
  });

  it("is left alone while its merge waits for the owner's approval", async () => {
    const started = await taskInProgress();
    const asked = { status: "waiting", waiting_on: "approval", waiting_for: workspace.owner.handle, waiting_note: "May I merge PR #48?" };
    expect((await api.updateTask(started.asRun, started.task.ref, asked)).status).toBe(200);
    await turnEnded(started, at(0));
    await rests(started);
  });

  it("is left alone while its agent has a wake still to come there, however far ahead", async () => {
    const started = await taskInProgress();
    expect((await api.setWake(started.asRun, { in_seconds: 20 * 3600, reason: "look at the release" })).status).toBe(201);
    await turnEnded(started, at(0));
    expect(await check(at(31))).toEqual([]);
    expect(await marks(started.task)).toEqual([]);
  });

  it("is left alone while a command its agent started there brings it back, and looked at again once none does", async () => {
    const started = await taskInProgress();
    await turnEnded(started, at(0));
    const awaits = new Set([`${workspace.agentId} ${started.task.workroom_conversation_id}`]);
    const bringsBack = () => Promise.resolve((agentId: string, roomId: string) => awaits.has(`${agentId} ${roomId}`));
    const look = (when: Date) => checkInOnQuietTasks(database.db, when, LIMIT, bringsBack);
    expect(await look(at(31))).toEqual([]);
    expect(await look(at(120))).toEqual([]);
    awaits.clear();
    expect(await look(at(121))).toEqual([started.task.workroom_conversation_id]);
  });

  it("is not looked at in the first minute of a server, which no daemon may have told yet what runs", async () => {
    const started = await taskInProgress();
    await turnEnded(started, at(0));
    const look = quietTaskCheck(database.db, LIMIT);
    expect(await look(at(31))).toEqual([]);
    expect(await look(at(31.5))).toEqual([]);
    expect(await look(at(32))).toEqual([started.task.workroom_conversation_id]);
  });

  it("is left alone while another Task holds it up", async () => {
    const first = (await api.createTask(workspace.owner, { title: "Write the spec", assignee: workspace.owner.handle })).body.task;
    const started = await taskInProgress([first.ref]);
    await turnEnded(started, at(0));
    await rests(started);
  });

  it("is left alone while its Run is at work, or something there still needs the agent", async () => {
    const started = await taskInProgress();
    await givenAll(started.task);
    await database.db.update(runs).set({ lastTurnEndedAt: at(0) }).where(eq(runs.id, started.runId));
    expect(await check(at(31))).toEqual([]);

    await turnEnded(started, at(0));
    // The owner said something the agent was not given yet: its machine is away, say.
    expect((await api.send(workspace.owner, started.task.ref, "Any news?")).status).toBe(201);
    expect(await check(at(31))).toEqual([]);
    expect(await marks(started.task)).toEqual([]);
  });

  it("is not woken again after the owner stopped its Run in the middle of a turn", async () => {
    const started = await taskInProgress();
    await givenAll(started.task);
    // As endRun ends a Run that was at work: the turn's end is when it was stopped.
    await database.db.update(runs).set({ status: "stopped", endedAt: at(0), lastTurnEndedAt: at(0) }).where(eq(runs.id, started.runId));
    await rests(started);
  });

  it("is not woken again after Pier gave up on a failed turn, nor while a failed turn waits to be done again", async () => {
    const started = await taskInProgress();
    await givenAll(started.task);
    await database.db.update(runs).set({ status: "failed", endedAt: at(0), lastTurnEndedAt: at(0), failureReason: "the runtime would not go on" }).where(eq(runs.id, started.runId));
    await rests(started);

    const other = await taskInProgress();
    await turnEnded(other, at(-10));
    const [workroom] = await database.db.select({ lastSeq: conversations.lastSeq }).from(conversations).where(eq(conversations.id, other.task.workroom_conversation_id));
    await database.db.update(readStates).set({ lastDeliveredSeq: workroom!.lastSeq - 1 }).where(and(eq(readStates.actorId, workspace.agentId), eq(readStates.targetId, other.task.workroom_conversation_id)));
    await database.db.update(runs).set({ status: "idle", retryThrough: workroom!.lastSeq }).where(eq(runs.id, other.runId));
    expect(await check(at(31))).not.toContain(other.task.workroom_conversation_id);
  });
});

describe("check-ins in a row", () => {
  it("tell the owner once after two, and what happens next starts the count over", async () => {
    const [device] = await signedInDevices(database.db, workspace.ownerId, 1);
    let started = await taskInProgress();
    await turnEnded(started, at(0));
    await check(at(31));
    started = await wokeAndRested(started, at(35));
    // What wakes nobody does not count: a line that the pull request is watched, and what the agent says itself.
    await database.db.transaction(async (tx) => {
      const base = { conversationId: started.task.workroom_conversation_id, senderId: workspace.agentId, countsUnread: false, breaksFreshness: false } as const;
      await appendMessage(tx, { ...base, kind: "event", content: "watches example/app#48", metadata: { ...BY_SERVER, [PR_RESULT_KEY]: { pr: "example/app#48", key: "watching", head: HEAD, asked_at: at(34).toISOString() } } });
      await appendMessage(tx, { ...base, kind: "chat", content: "CI is still running." });
    });
    await givenAll(started.task);
    await check(at(66));
    started = await wokeAndRested(started, at(70));

    expect(await check(at(101))).toEqual([started.task.workroom_conversation_id]);
    const all = await marks(started.task);
    expect(all.map((mark) => [mark.n, mark.notice, mark.wakes])).toEqual([
      [1, undefined, true],
      [2, undefined, true],
      [3, "check_ins", false],
    ]);
    const notice = all[2]!;
    expect(notice.mentions).toEqual([workspace.ownerId]);
    expect(notice.countsUnread).toBe(true);
    expect(notice.content).toContain(`after 2 check-ins (${started.task.ref}:${all[0]!.seq}, ${started.task.ref}:${all[1]!.seq})`);
    expect(await needed(started.task)).toBe(false);
    const [owner] = await database.db.select({ following: readStates.following }).from(readStates).where(and(eq(readStates.actorId, workspace.ownerId), eq(readStates.targetId, started.task.workroom_conversation_id)));
    expect(owner?.following).toBe(true);
    // It needs the owner in the inbox.
    const inbox = (await api.inbox(workspace.owner)).body;
    expect(JSON.stringify(inbox)).toContain(started.task.workroom_conversation_id);

    // And it reaches the owner's device.
    const pushed: unknown[] = [];
    const transport: typeof fetch = async (_url, init) => {
      pushed.push(openRecord(Buffer.from(init!.body as Uint8Array), device!.curve, device!.auth));
      return new Response(null, { status: 201 });
    };
    await database.db.update(pushDeliveries).set({ dueAt: sql`now()` });
    while (await deliverNextPush(database.db, transport)) { /* drain */ }
    expect(pushed).toEqual([expect.objectContaining({ title: `@${workspace.agent.handle} mentioned you · ${started.task.ref}`, open: expect.objectContaining({ seq: notice.seq }) })]);

    // Told once, however many passes and quiet turns follow.
    expect(await check(at(200))).toEqual([]);
    started = await wokeAndRested(started, at(210));
    expect(await check(at(300))).toEqual([]);
    expect(await marks(started.task)).toHaveLength(3);

    // The Task did not change: the rest of the checks passing still wakes the agent, and the count starts over.
    await recordPrResults(database.db, { taskId: started.task.id, prs: [reading({ signature: "fail-0123", total: 9, failed: ["system (failure)"] })], askedAt: at(301), wakeDepthLimit: LIMIT });
    expect(await needed(started.task)).toBe(true);
    started = await wokeAndRested(started, at(305));
    expect(await check(at(336))).toEqual([started.task.workroom_conversation_id]);
    const last = (await marks(started.task)).at(-1);
    expect([last?.n, last?.notice, last?.wakes]).toEqual([1, undefined, true]);
  });

  it("tell the owner at once when a check-in would wake nobody, its hop at the limit", async () => {
    const started = await taskInProgress();
    await database.db.update(runs).set({ wakeDepth: 15 }).where(eq(runs.id, started.runId));
    await turnEnded(started, at(0));
    expect(await check(at(31))).toEqual([started.task.workroom_conversation_id]);
    const [notice] = await marks(started.task);
    expect(notice).toMatchObject({ n: 1, notice: "hop_limit", wakes: false, mentions: [workspace.ownerId] });
    expect(notice!.content).toContain("15 hops");
  });

  it("are not carried over to whoever the Task is handed to", async () => {
    let started = await taskInProgress();
    await turnEnded(started, at(0));
    await check(at(31));
    started = await wokeAndRested(started, at(35));
    await check(at(66));
    expect(await marks(started.task)).toHaveLength(2);

    const other = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
    expect((await api.updateTask(workspace.owner, started.task.ref, { assignee: other.handle })).status).toBe(200);
    await database.db.update(runs).set({ status: "fenced", endedAt: at(67) }).where(eq(runs.id, started.runId));
    started = await wokeAndRested(started, at(70), other.id);
    expect(await check(at(101))).toEqual([started.task.workroom_conversation_id]);
    expect((await marks(started.task)).at(-1)).toMatchObject({ n: 1, agent: other.id, wakes: true });
  });
});

describe("a check-in at the same moment as", () => {
  it("another pass is written once", async () => {
    const started = await taskInProgress();
    await turnEnded(started, at(0));
    const holding = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = database.db.transaction(async (tx) => {
      await lockConversationsInOrder(tx, [started.task.workroom_conversation_id]);
      holding.resolve();
      await release.promise;
    });
    await holding.promise;
    const both = Promise.all([check(at(31)), check(at(31))]);
    try {
      await untilABackendWaitsForLock(observer, "advisory");
    } finally {
      release.resolve();
      await holder;
    }
    expect((await both).flat()).toEqual([started.task.workroom_conversation_id]);
    expect(await marks(started.task)).toHaveLength(1);
  });

  it("a wake being set, the Task starting to wait, or a message arriving, waits for it or sees it", async () => {
    const cases: readonly ((tx: Parameters<Parameters<typeof database.db.transaction>[0]>[0], started: Started) => Promise<void>)[] = [
      async (tx, started) => {
        await tx.insert(wakes).values({ agentId: workspace.agentId, conversationId: started.task.workroom_conversation_id, dueAt: at(600), reason: "later", wakeDepth: 1, setSeq: 0 });
      },
      async (tx, started) => {
        await tx.update(tasks).set({ status: "waiting", waitingOn: "external" }).where(eq(tasks.id, started.task.id));
      },
      async (tx, started) => {
        await appendMessage(tx, { conversationId: started.task.workroom_conversation_id, senderId: workspace.ownerId, kind: "chat", content: "Any news?", countsUnread: true, breaksFreshness: true });
      },
    ];
    for (const change of cases) {
      const started = await taskInProgress();
      await turnEnded(started, at(0));
      const holding = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      // As setting a wake and changing a Task do, the change holds the Task's row first.
      const changing = database.db.transaction(async (tx) => {
        await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, started.task.id)).for("no key update");
        holding.resolve();
        await release.promise;
        await change(tx, started);
      });
      await holding.promise;
      const checked = check(at(31));
      try {
        await untilABackendWaitsForLock(observer, "transactionid");
      } finally {
        release.resolve();
        await changing;
      }
      expect(await checked).not.toContain(started.task.workroom_conversation_id);
      expect(await marks(started.task)).toEqual([]);
    }
  });
});

describe("the cases every page reads too (T-1028)", () => {
  for (const one of BALL_CASES) {
    it(`${one.name}: ${one.server === "check_in" ? "checks in" : "writes nothing"}`, async () => {
      const first = one.heldUp ? (await api.createTask(workspace.owner, { title: "Write the spec", assignee: workspace.owner.handle })).body.task : undefined;
      const started = await taskInProgress(first === undefined ? undefined : [first.ref]);
      if (one.status === "todo") await database.db.update(tasks).set({ status: "todo" }).where(eq(tasks.id, started.task.id));
      if (one.openPr) {
        await recordPrResults(database.db, { taskId: started.task.id, prs: [reading({ signature: "pass", total: 1, failed: [] })], askedAt: at(-5), wakeDepthLimit: LIMIT });
      }
      if (one.ownWake) expect((await api.setWake(started.asRun, { in_seconds: 7 * 24 * 3600, reason: "look at the release" })).status).toBe(201);
      if (one.othersWake) {
        const other = await database.db.transaction((tx) => createActor(tx, "agent"));
        await database.db.insert(wakes).values({ agentId: other.id, conversationId: started.task.workroom_conversation_id, dueAt: at(60), reason: "look", wakeDepth: 1, setSeq: 0 });
      }
      if (one.waitsOnPerson) {
        const asked = { status: "waiting", waiting_on: "answer", waiting_for: workspace.owner.handle, waiting_note: "Proceed?" };
        expect((await api.updateTask(started.asRun, started.task.ref, asked)).status).toBe(200);
      }
      if (one.atWork) await givenAll(started.task);
      else if (one.quietFor === null) {
        // As endRun ends a Run that was at work: the turn's end is when it was stopped.
        await database.db.update(runs).set({ status: "stopped", endedAt: at(0), lastTurnEndedAt: at(0) }).where(eq(runs.id, started.runId));
        await givenAll(started.task);
      } else await turnEnded(started, at(0));

      // Which command brings whom back is the registry's to say (background/backgroundWakes.test.ts).
      const bringsBack = () => Promise.resolve((agentId: string, roomId: string) =>
        one.background === "wakes" && agentId === workspace.agentId && roomId === started.task.workroom_conversation_id);
      const written = await checkInOnQuietTasks(database.db, new Date(clock + (one.quietFor ?? 2 * 60 * MINUTE)), LIMIT, bringsBack);
      expect(written.includes(started.task.workroom_conversation_id)).toBe(one.server === "check_in");
      const all = await marks(started.task);
      expect(all.map((mark) => mark.wakes)).toEqual(one.server === "check_in" ? [true] : []);
    });
  }
});

it("waits CHECK_IN_AFTER_MS, half an hour", () => {
  expect(CHECK_IN_AFTER_MS).toBe(30 * MINUTE);
});
