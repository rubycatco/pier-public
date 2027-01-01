// What a runner's daemon reports, limits, pauses, and who is told of what. See orchestrator.test.ts.

import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import {
  RUN_ID_HEADER,
  RUN_LEASE_LONGEST_MS,
  SEEN_UP_TO_SEQ_HEADER,
  type ChannelMembersResponse,
  type RunnerPauseResponse,
  type RunnerResumeResponse,
  type RunnerSelfResponse,
  type RunnersResponse,
} from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { actors, conversationMembers, credentialLimits, runners, runs } from "../db/schema.ts";
import {
  createActor,
  createConversation,
  joinConversation,
  messagesOf,
  readStatesOf,
  seedWorkspace,
  setAgentRuntime,
  type TestActor,
} from "../db/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { createOrchestrator } from "./orchestrator.ts";
import { signOfLife } from "./runLease.ts";
import {
  advance,
  agentDeliveries,
  agentHandle,
  ago,
  allRuns,
  announced,
  anotherAgent,
  ANSWER_OR_LEAVE,
  api,
  asRunOf,
  build,
  changeTask,
  channel,
  database,
  delivered,
  deliveries,
  forgetAnnounced,
  forgetReceipts,
  forgetSent,
  give,
  HOUR,
  limitReached,
  mention,
  MINUTE,
  NO_USAGE,
  notices,
  now,
  orchestrator,
  pause,
  queued,
  ready,
  receiptsAnnounced,
  replaceOrchestrator,
  runFor,
  say,
  sent,
  setConnected,
  starts,
  stop,
  stops,
  threadTheAgentTakesPartIn,
  turnEnds,
  useOrchestrator,
  watch,
  workspace,
} from "./orchestratorTesting.ts";
import { pauseColumns } from "./runnerPause.ts";
import * as wake from "./wake.ts";

useOrchestrator();

const limits = () => database.db.select().from(credentialLimits);
const runOf = async (agentId: string) => (await allRuns()).filter((run) => run.agentId === agentId).at(-1);
/** How many Runs failed in a way that counts where they were: each says when its turn may be done again. */
const countedFailures = async () => (await allRuns()).filter((run) => run.retryAt !== null).length;
const runIdOf = async (agentId: string) => (await runOf(agentId))?.id ?? "";
const startedFor = () => starts().map((frame) => frame.agent_handle);
const deliveredTo = (runId: string) => deliveries().filter((frame) => frame.run_id === runId);
const events = async () => (await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event");

const machine = () => `laptop-${workspace.owner.handle}`;

/** An agent on a second machine of the owner's, whose daemon is connected; in the channel. */
async function agentOnAnotherMachine(runtime = "claude"): Promise<{ agent: TestActor; runnerId: string }> {
  const placed = await database.db.transaction(async (tx) => {
    const [runner] = await tx
      .insert(runners)
      .values({ name: "desktop", kind: "local_daemon", tokenHash: `hash-${Math.random()}`, ownerActorId: workspace.ownerId })
      .returning({ id: runners.id });
    if (runner === undefined) throw new Error("no runner");
    const agent = await createActor(tx, "agent", { defaultRunnerId: runner.id, runtime });
    await joinConversation(tx, workspace.channelId, agent.id);
    return { agent, runnerId: runner.id };
  });
  await orchestrator.handleFrame(placed.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
  return placed;
}

const oldTurnEnds = (runId: string, outcome: "ok" | "error", extra: { error_class?: string; resets_at?: string } = {}) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_end", run_id: runId, outcome, usage: NO_USAGE, account_switched: true, ...extra });

describe("a turn that reaches a limit of its account's (T-25)", () => {
  beforeEach(() => ready());

  it("is no failure: nothing counts against the agent or is given up, the conversation is told the reset, and the turn is done again then", async () => {
    await say(channel, `${mention} first`);
    const limited = await runIdOf(workspace.agentId);
    forgetSent();
    forgetAnnounced();

    await limitReached(limited, {
      resetsAt: new Date(now.getTime() + 2 * HOUR),
      limitType: "five_hour",
      reason: "You've hit your limit · resets 2pm\n(more)",
    });

    expect((await allRuns())[0]).toMatchObject({ status: "failed", retryThrough: 1, retryAt: null });
    expect(sent).toEqual([{ type: "run:stop", run_id: limited, reason: "ended" }]);
    expect(announced).toEqual(["runs", workspace.channelId]);
    expect(await delivered()).toBe(0);
    expect((await events()).map((message) => message.content)).toEqual([
      `Reached the usage limit of claude on ${machine()} (five_hour): You've hit your limit · resets 2pm. claude reports that it resets at 2026-12-05 14:00 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    ]);
    expect(await limits()).toMatchObject([
      {
        credentialKey: `${workspace.runnerId}/claude`,
        runnerId: workspace.runnerId,
        runtime: "claude",
        failure: "quota",
        limitType: "five_hour",
        resetReported: true,
        limitedUntil: new Date(now.getTime() + 2 * HOUR),
        strikes: 1,
        since: now,
      },
    ]);

    advance(2 * HOUR - 1);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);

    advance(1);
    await orchestrator.reconcile();
    expect(startedFor()).toEqual([workspace.agent.handle]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("is never given up on: without a reset the account waits 1, 2, 4 … minutes, an hour at most, and the conversation is told once", async () => {
    await say(channel, `${mention} first`);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await limitReached(await runIdOf(workspace.agentId));
      const [row] = await limits();
      const waitMs = (row?.limitedUntil.getTime() ?? 0) - now.getTime();
      waits.push(waitMs / MINUTE);
      advance(waitMs);
      await orchestrator.reconcile();
    }

    expect(waits).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect((await allRuns()).map((run) => run.status)).toEqual([...Array.from({ length: 8 }, () => "failed"), "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(await delivered()).toBe(0);
    expect((await events()).map((message) => message.content)).toEqual([
      `Reached the usage limit of claude on ${machine()}: You've hit your limit. claude did not say when it resets; Pier tries again after 2026-12-05 12:01 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    ]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("waits Pier's own time when the reset it is told has passed or cannot be read, and words a rate limit as one for now", async () => {
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass: "rate_limited", resetsAt: ago(5), reason: "Rate limited." });
    expect(await limits()).toMatchObject([{ failure: "rate_limited", resetReported: false, limitedUntil: new Date(now.getTime() + MINUTE) }]);
    expect((await events()).at(-1)?.content).toBe(
      `claude on ${machine()} is rate limited for now (Rate limited.). Pier tries again after 2026-12-05 12:01 UTC. Until then the claude agents on ${machine()} start no turn; after that this turn is done again once a slot is free. Nothing is lost.`,
    );

    advance(MINUTE);
    await orchestrator.reconcile();
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: "tomorrow at two" });
    expect(await limits()).toMatchObject([{ failure: "quota", resetReported: false, strikes: 2, limitedUntil: new Date(now.getTime() + 2 * MINUTE) }]);
    // Reached again as the turn was done again, and still no time to wait for: told once.
    expect(await events()).toHaveLength(1);

    // Reached again, and now the runtime says when it resets: that is worth saying.
    advance(2 * MINUTE);
    await orchestrator.reconcile();
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(now.getTime() + 3 * HOUR) });
    expect(await events()).toHaveLength(2);
    expect((await events()).at(-1)?.content).toContain("claude reports that it resets at 2026-12-05 15:03 UTC.");
  });

  it("holds every agent on the account: no Run starts, a waiting Run starts no turn, a Run at work gets neither messages nor notices; other runtimes and machines go on", async () => {
    build({ defaultTaskSlots: 5 });
    await ready();
    const waiting = await anotherAgent();
    const atWork = await anotherAgent();
    const codex = await anotherAgent("codex");
    const elsewhere = await agentOnAnotherMachine();
    const elsewhereRoom = await database.db.transaction((tx) =>
      createConversation(tx, { kind: "channel" }, [workspace.ownerId, atWork.id]),
    );

    await say(channel, `@${waiting.handle} hello`);
    const waitingRun = await runIdOf(waiting.id);
    await turnEnds(waitingRun, "ok");
    await say(channel, `@${atWork.handle} work on this`);
    const atWorkRun = await runIdOf(atWork.id);
    await say(channel, `${mention} first`);
    // Sooner than the leases of the Runs alive run out, as no daemon renews them here.
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(now.getTime() + 5 * MINUTE) });
    forgetSent();

    const fresh = await anotherAgent();
    await say(channel, `@${waiting.handle} @${atWork.handle} @${fresh.handle} @${codex.handle} @${elsewhere.agent.handle} anyone?`);
    await say(elsewhereRoom.id, `@${atWork.handle} and over here`);

    expect(startedFor().toSorted()).toEqual([codex.handle, elsewhere.agent.handle].toSorted());
    expect(deliveredTo(waitingRun)).toEqual([]);
    expect(deliveredTo(atWorkRun)).toEqual([]);
    expect((await runOf(fresh.id))?.id).toBeUndefined();

    // The Run at work ends its turn as it would; it begins no other.
    await turnEnds(atWorkRun, "ok");
    expect(deliveredTo(atWorkRun)).toEqual([]);

    advance(5 * MINUTE);
    forgetSent();
    await orchestrator.reconcile();
    expect(startedFor().toSorted()).toEqual([workspace.agent.handle, fresh.handle].toSorted());
    expect(deliveredTo(waitingRun).at(-1)?.text).toContain("anyone?");
    expect(deliveredTo(atWorkRun).at(-1)?.text).toContain("anyone?");
  });

  it("ends for every agent on the account when a turn let through once it had run out ends well: not one given its messages before, nor a repeated report", async () => {
    const working = await anotherAgent();
    const next = await anotherAgent();
    await say(channel, `@${working.handle} a long job`);
    const workingRun = await runIdOf(working.id);
    // A second delivery reaches it during the turn; the turn ends having been given only the first.
    await say(channel, `@${working.handle} and this too`);
    const [first] = deliveredTo(workingRun);
    expect(deliveredTo(workingRun)).toHaveLength(2);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId));
    await say(channel, `@${next.handle} you are next`);
    expect(await runOf(next.id)).toBeUndefined();

    // It read the channel during its turn, which moves what it has read and not what it was given.
    expect((await api.read(asRunOf(workingRun), channel)).status).toBe(200);
    await turnEnds(workingRun, "ok", { deliveredThrough: first?.delivery_seq ?? 0 });
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
    expect(await runOf(next.id)).toBeUndefined();

    // The wait runs out. The turn that the second delivery began was let through before it, and ends only now: were the
    // wait forgotten for it, the next one would begin at a minute again.
    advance(MINUTE);
    forgetSent();
    await turnEnds(workingRun, "ok");
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
    await orchestrator.reconcile();
    expect(startedFor().toSorted()).toEqual([workspace.agent.handle, next.handle].toSorted());
    await limitReached(await runIdOf(workspace.agentId));
    expect(await limits()).toMatchObject([{ strikes: 2, limitedUntil: new Date(now.getTime() + 2 * MINUTE) }]);

    // Let through a minute ago, when the first wait had run out: the second one, reached since, stands.
    await turnEnds(await runIdOf(next.id));
    expect(await limits()).toMatchObject([{ strikes: 2 }]);
    advance(2 * MINUTE);
    await orchestrator.reconcile();
    const last = await runIdOf(workspace.agentId);
    await turnEnds(last);
    expect(await limits()).toEqual([]);

    await say(channel, `@${next.handle} once more`);
    await limitReached(await runIdOf(next.id));
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
    // The daemon repeats its report of that turn's end, as it does when it cannot know that the first arrived.
    await turnEnds(last);
    expect(await limits()).toMatchObject([{ strikes: 1 }]);
  });

  it("is not made longer by other turns that reach it while the account waits, except by a reset the runtime reports", async () => {
    const second = await anotherAgent();
    const third = await anotherAgent();
    await say(channel, `${mention} @${second.handle} @${third.handle} all of you`);
    const since = now;

    await limitReached(await runIdOf(workspace.agentId));
    advance(30_000);
    await limitReached(await runIdOf(second.id));
    expect(await limits()).toMatchObject([{ strikes: 1, resetReported: false, limitedUntil: new Date(since.getTime() + MINUTE) }]);

    await limitReached(await runIdOf(third.id), { resetsAt: new Date(since.getTime() + 3 * HOUR), limitType: "seven_day" });
    expect(await limits()).toMatchObject([
      { strikes: 1, resetReported: true, limitType: "seven_day", limitedUntil: new Date(since.getTime() + 3 * HOUR) },
    ]);
    // The first Run's report again, now with an earlier reset: that Run has ended, and nothing changes.
    await limitReached(await runIdOf(workspace.agentId), { resetsAt: new Date(since.getTime() + HOUR) });
    expect(await limits()).toMatchObject([{ limitedUntil: new Date(since.getTime() + 3 * HOUR) }]);
    expect(await events()).toHaveLength(1);
  });

  it.each([["default", "claude"], [null, "claude"], [null, "codex"]])(
    "finds the account of a Run made before accounts were told apart (credential_key %s) by its machine and runtime, with its agent on %s now",
    async (stored, runtimeNow) => {
      const neighbour = await anotherAgent();
      const elsewhere = await agentOnAnotherMachine();
      await say(channel, `${mention} first`);
      const old = await runIdOf(workspace.agentId);
      expect((await runOf(workspace.agentId))?.credentialKey).toBe(`${workspace.runnerId}/claude`);
      await database.db.update(runs).set({ credentialKey: stored }).where(eq(runs.id, old));
      await setAgentRuntime(database.db, workspace.agentId, runtimeNow);

      await limitReached(old);
      forgetSent();
      await say(channel, `@${neighbour.handle} @${elsewhere.agent.handle} hello`);

      expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/claude` }]);
      // On another runtime by now, its agent does the turn again there, where no limit was reached.
      expect(startedFor()).toEqual([...(runtimeNow === "claude" ? [] : [workspace.agent.handle]), elsewhere.agent.handle]);
    },
  );

  it("is shown with the Runs, and with each agent on the account", async () => {
    // The API reads the clock itself: a reset still to come by it.
    const resetsAt = new Date(Date.now() + 2 * HOUR);
    const neighbour = await anotherAgent();
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { resetsAt, limitType: "five_hour", reason: "You've hit your limit" });

    const expected = {
      runner_id: workspace.runnerId,
      runner_name: machine(),
      runtime: "claude",
      failure: "quota",
      limit_type: "five_hour",
      reason: "You've hit your limit",
      reset_reported: true,
      until: resetsAt.toISOString(),
      since: now.toISOString(),
    };
    expect((await api.runs(workspace.owner)).body.limits).toEqual([expected]);
    expect((await api.runs(workspace.owner, "?local=true")).body.limits).toEqual([expected]);
    expect((await api.agent(workspace.owner, neighbour.handle)).body.agent.usage_limit).toEqual(expected);
    await setAgentRuntime(database.db, neighbour.id, "codex");
    expect((await api.agent(workspace.owner, neighbour.handle)).body.agent.usage_limit).toBeNull();
  });

  it("ends with a switch to another account (T-649), and a session still on the old one neither sets nor ends a wait after it", async () => {
    build({ defaultTaskSlots: 5 });
    await ready();
    const late = await anotherAgent();
    const finishing = await anotherAgent();
    await say(channel, `@${late.handle} @${finishing.handle} hello`);
    await say(channel, `${mention} first`);
    const [lateRun, finishingRun, onOld] = [await runIdOf(late.id), await runIdOf(finishing.id), await runIdOf(workspace.agentId)];

    // A, the account in use, reaches its limit; the owner switches the machine to B.
    await limitReached(onOld, { resetsAt: new Date(now.getTime() + 2 * HOUR) });
    expect(await limits()).toHaveLength(1);
    await orchestrator.accountSwitched(workspace.runnerId, "claude");
    expect(await limits()).toEqual([]);

    // A session opened on A reports A's limit after the switch: no wait, and nothing against its agent.
    await oldTurnEnds(lateRun, "error", { error_class: "quota", resets_at: new Date(now.getTime() + 5 * HOUR).toISOString() });
    expect(await limits()).toEqual([]);
    expect(await countedFailures()).toBe(0);

    // The turns are done again, on B, which reaches its own limit.
    forgetSent();
    await orchestrator.reconcile();
    const onNew = starts().at(-1)?.run_id;
    expect(onNew).toBeDefined();
    await limitReached(onNew ?? "", { resetsAt: new Date(now.getTime() + 3 * HOUR) });

    // A session still on A finishes a turn that settled its messages: B's wait stays.
    await oldTurnEnds(finishingRun, "ok");
    expect((await runOf(finishing.id))?.status).toBe("idle");
    expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/claude`, strikes: 1, limitedUntil: new Date(now.getTime() + 3 * HOUR) }]);
  });

  it("is not ended by a switch on another machine or of another runtime", async () => {
    const elsewhere = await agentOnAnotherMachine();
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId));

    await orchestrator.accountSwitched(elsewhere.runnerId, "claude");
    await orchestrator.accountSwitched(workspace.runnerId, "codex");
    expect(await limits()).toHaveLength(1);
  });
});

describe("a limit or a used-up balance on Kimi Code and DeepSeek Harness (T-217)", () => {
  beforeEach(() => ready());

  it.each([
    ["kimi", "rate_limited"],
    ["dsh", "quota"],
    ["dsh", "rate_limited"],
  ])("%s: a %s turn holds the account's agents back as a usage limit, not as the agent's failure", async (runtime, errorClass) => {
    await setAgentRuntime(database.db, workspace.agentId, runtime);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass, reason: "Limit reached." });
    await say(channel, `${mention} again`);

    expect(await limits()).toMatchObject([{ credentialKey: `${workspace.runnerId}/${runtime}`, runtime, failure: errorClass }]);
    expect(await queued()).toMatchObject([{ reason: "usage_limit", runtime }]);
    expect(await countedFailures()).toBe(0);
  });

  it.each(["kimi", "dsh"])("%s: a balance used up is a failure of the agent's, which backs off", async (runtime) => {
    await setAgentRuntime(database.db, workspace.agentId, runtime);
    await say(channel, `${mention} first`);
    await limitReached(await runIdOf(workspace.agentId), { errorClass: "billing", reason: "Insufficient Balance" });
    await say(channel, `${mention} again`);

    expect(await limits()).toEqual([]);
    expect(await countedFailures()).toBe(1);
    expect(await queued()).toMatchObject([{ reason: "backoff" }]);
  });
});

describe("a Run that its daemon reports on", () => {
  beforeEach(() => ready());

  it("has its lease renewed by a sign of life, and is at work from the first one", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    advance(3 * MINUTE);

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });

    expect((await allRuns())[0]).toMatchObject({
      status: "running",
      lastEventAt: now,
      leaseExpiresAt: new Date(now.getTime() + 36 * MINUTE),
    });
  });

  it("has its lease written only once it is shorter than thirty minutes, and between turns longer by the time to the next report", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    const alive = async () => {
      await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });
      const [row] = await allRuns();
      return { left: ((row?.leaseExpiresAt?.getTime() ?? 0) - now.getTime()) / MINUTE, written: row?.lastEventAt.getTime() === now.getTime() };
    };
    expect(await alive()).toEqual({ left: 36, written: true });
    advance(6 * MINUTE);
    expect(await alive()).toEqual({ left: 30, written: false });
    advance(1_000);
    expect(await alive()).toEqual({ left: 36, written: true });

    await turnEnds(run?.id ?? "");
    advance(20_000);
    expect(await alive()).toEqual({ left: 38, written: true });
    // No lease is longer than what a Run's process without a daemon waits for (runs/host/runProcess.ts in the daemon).
    expect(RUN_LEASE_LONGEST_MS).toBe(38 * MINUTE);
    // The daemon reports it every two minutes from here on: its lease is never shorter than thirty at the next report.
    advance(6 * MINUTE);
    expect(await alive()).toEqual({ left: 32, written: false });
    advance(2 * MINUTE);
    expect(await alive()).toEqual({ left: 38, written: true });
  });

  it("is not brought back by a sign of life that comes as it ends", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    const id = run?.id ?? "";
    await database.db.update(runs).set({ status: "stopped", endedAt: now }).where(eq(runs.id, id));
    // Read as it was just before it ended, with its lease due.
    const asItWas = [{ status: "running", leaseExpiresAt: now, conversationId: workspace.channelId }];
    const db = { select: () => ({ from: () => ({ where: async () => asItWas }) }), update: database.db.update.bind(database.db) } as unknown as DbPool;

    expect(await signOfLife(db, workspace.runnerId, id, now, 30 * MINUTE)).toBeUndefined();
    expect((await allRuns())[0]?.status).toBe("stopped");
  });

  it("is at work again when its daemon gives it a turn of its own, and rests when that turn ends", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "");
    expect((await allRuns())[0]?.status).toBe("idle");
    advance(3 * MINUTE);
    forgetAnnounced();
    forgetSent();

    // From another machine, it is nobody's turn.
    const stranger = await database.db.transaction(seedWorkspace);
    await orchestrator.handleFrame(stranger.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect((await allRuns())[0]?.status).toBe("idle");

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect((await allRuns())[0]).toMatchObject({ status: "running", lastEventAt: now, leaseExpiresAt: new Date(now.getTime() + 30 * MINUTE) });
    // Said twice, or of a Run already at work: nothing changes and nobody is told again.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });
    expect(announced).toEqual(["runs"]);

    // What an agent says in the Run's conversation meanwhile waits for the turn to end, as in any turn.
    await turnEnds(run?.id ?? "");
    expect((await allRuns())[0]).toMatchObject({ status: "idle", pendingDeliveries: {} });
    expect(announced).toEqual(["runs", "runs"]);
    expect(sent).toEqual([]);
  });

  it("is at work once its first turn begins, and pages are told", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    expect(run?.status).toBe("starting");
    forgetAnnounced();

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });

    expect((await allRuns())[0]?.status).toBe("running");
    expect(announced).toEqual(["runs"]);
  });

  it("is not brought back by a turn of its own once it has ended", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    // The pass that follows shows the message waiting out the agent's backoff (T-11).
    await orchestrator.reconcile();
    forgetAnnounced();

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: run?.id ?? "" });

    expect((await allRuns())[0]?.status).toBe("failed");
    expect(announced).toEqual([]);
  });

  it("is told to stop when it reports after it has ended", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    forgetSent();

    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" });

    expect(sent).toEqual([{ type: "run:stop", run_id: run?.id, reason: "ended" }]);
    expect((await allRuns())[0]?.status).toBe("failed");
  });

  it("is ended as failed once its lease runs out, and the agent is woken again after its wait", async () => {
    await say(channel, `${mention} first`);
    const [stuck] = await allRuns();
    forgetSent();

    advance(30 * MINUTE);
    await orchestrator.reconcile();
    expect((await allRuns())[0]?.status).toBe("starting");

    advance(1);
    await orchestrator.reconcile();
    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt: now });
    expect(sent).toEqual([{ type: "run:stop", run_id: stuck?.id, reason: "ended" }]);
    expect(await countedFailures()).toBe(1);

    advance(15_001);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
  });

  it("goes on through a long silence in its turn, as while a command runs, and is ended once its lease runs out", async () => {
    await say(channel, `${mention} first`);
    const id = (await allRuns())[0]?.id ?? "";
    const alive = () => orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: id });
    await alive();

    // Claude's longest command is 10 minutes, and says nothing meanwhile.
    advance(11 * MINUTE);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["running"]);

    await alive();
    advance(36 * MINUTE);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["running"]);
    advance(1);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["failed"]);
    // Whether its daemon is there, nobody knows: the notice does not say.
    expect((await messagesOf(database.db, workspace.channelId)).at(-1)).toMatchObject({
      kind: "event",
      content: "Run failed (no update arrived for this Run by its deadline, normally at least 30 min). Pier will try again in 15 s.",
    });
  });

  it("has a turn it had answered in done again, when its process stopped for want of a daemon and the next one says so", async () => {
    await say(channel, "a topic");
    const thread = `${channel}:1`;
    await say(thread, `${mention} fix this`);
    const id = (await allRuns())[0]?.id ?? "";
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: id });
    // It answers, and has more to do: nobody calls on it any longer, and only the failed turn brings it back.
    const answer = await api.send(asRunOf(id), thread, { content: "Looking now, more to come." }, { [SEEN_UP_TO_SEQ_HEADER]: "1" });
    expect(answer.status).toBe(201);

    orchestrator.runnerDisconnected(workspace.runnerId);
    setConnected(false);
    // The process stops itself after the longest lease there is: the server has ended the Run by then.
    advance(RUN_LEASE_LONGEST_MS);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["failed"]);

    setConnected(true);
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: id, reason: "requested", usage: NO_USAGE });
    await ready([]);
    advance(15_001);
    await orchestrator.reconcile();
    expect((await allRuns()).map((run) => run.status)).toEqual(["failed", "starting"]);
    expect(deliveries().at(-1)?.text).toContain("fix this");
  });

  it("is ended when its lease runs out between turns too, with nothing held against the agent", async () => {
    await say(channel, `${mention} first`);
    await turnEnds((await allRuns())[0]?.id ?? "");

    advance(30 * MINUTE + 1);
    await orchestrator.reconcile();

    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt: now });
    expect(await countedFailures()).toBe(0);
    expect((await messagesOf(database.db, workspace.channelId)).map((message) => message.kind)).toEqual(["chat"]);
  });

  it.each([
    ["requested", "stopped", 0],
    ["idle", "stopped", 0],
    ["fenced", "fenced", 0],
    ["failed", "failed", 1],
    ["unknown", "failed", 0],
  ] as const)("ends as the daemon says it stopped: %s", async (reason, status, failures) => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();

    await orchestrator.handleFrame(workspace.runnerId, {
      type: "run:stopped",
      run_id: run?.id ?? "",
      reason,
      usage: { input_new: 7, cache_read: 0, cache_write: 0, output: 3 },
    });

    expect((await allRuns())[0]).toMatchObject({ status, endedAt: now, inputNewTokens: 7, outputTokens: 3 });
    expect((await allRuns())[0]?.pendingDeliveries).toEqual({});
    expect(await countedFailures()).toBe(failures);
  });

  it("stays as it ended, whatever its daemon reports afterwards", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "error");
    const endedAt = now;
    advance(MINUTE);

    await turnEnds(run?.id ?? "", "ok", { usage: { input_new: 5, cache_read: 0, cache_write: 0, output: 0 } });
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "fenced" });

    // What it used is real and is kept; nothing else about it changes.
    expect((await allRuns())[0]).toMatchObject({ status: "failed", endedAt, inputNewTokens: 5 });
    expect(await countedFailures()).toBe(1);
    expect((await readStatesOf(database.db, workspace.agentId))[0]?.lastDeliveredSeq ?? 0).toBe(0);
  });

  it("is lost when its daemon comes back without it: ended, not held against the agent, and started again", async () => {
    await say(channel, `${mention} first`);
    await say(channel, "unrelated");
    const [lost] = await allRuns();
    forgetSent();
    advance(MINUTE);

    await ready([]);
    await orchestrator.reconcile();

    const all = await allRuns();
    expect(all.map((run) => run.status)).toEqual(["failed", "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(sent[0]).toEqual({ type: "run:stop", run_id: lost?.id, reason: "ended" });
    expect(sent[1]).toEqual({ type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000 });
    expect(deliveries().at(-1)?.text).toContain(`${mention} first`);
  });

  it("is kept when its daemon comes back with it, and is named in the welcome", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    forgetSent();

    await ready([run?.id ?? ""]);

    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [run?.id], idle_report_ms: 120_000 }]);
    expect((await allRuns())[0]?.status).toBe("starting");
  });

  it("is kept when its daemon comes back having received everything it was sent", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    const through = deliveries()[0]?.delivery_seq as number;
    forgetSent();

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });

    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [run?.id], idle_report_ms: 120_000 }]);
    expect((await allRuns())[0]).toMatchObject({ status: "starting", pendingDeliveries: { [workspace.channelId]: { delivered: 1 } } });
  });

  it("is ended when a delivery to it was lost with the connection, and a new Run is given the messages", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    const through = deliveries()[0]?.delivery_seq as number;
    // The connection goes just after the next delivery is written to it: recorded as given to a turn, and never received.
    // One that cannot even be written ends its Run at once (connectionLost.test.ts).
    await say(channel, `${mention} second`);
    expect(await allRuns()).toMatchObject([{ status: "running", pendingDeliveries: { [workspace.channelId]: { delivered: 2 } } }]);
    orchestrator.runnerDisconnected(workspace.runnerId);
    forgetSent();
    advance(MINUTE);

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });
    await orchestrator.reconcile();

    const all = await allRuns();
    expect(all.map((each) => each.status)).toEqual(["failed", "starting"]);
    expect(await countedFailures()).toBe(0);
    expect(sent.slice(0, 2)).toEqual([
      { type: "run:stop", run_id: run?.id, reason: "ended" },
      { type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000 },
    ]);
    expect(starts()).toMatchObject([{ run_id: all[1]?.id, resume: "session-1" }]);
    expect(deliveries().at(-1)?.text).toContain(`${mention} second`);
    expect(deliveries().at(-1)?.text).not.toContain(`${mention} first`);
  });

  it("is ended when its daemon has it and received nothing of what it was sent", async () => {
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    forgetSent();

    await ready([run?.id ?? ""], {});

    expect((await allRuns())[0]?.status).toBe("failed");
    expect(sent).toEqual([
      { type: "run:stop", run_id: run?.id, reason: "ended" },
      { type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000 },
    ]);
  });
});

describe("a person stopping a Run", () => {

  it("ends it at once, has its daemon clean up, and the next pass does not start it again for what it was given", async () => {
    await ready();
    await say(channel, `${mention} rewrite everything`);
    const [run] = await allRuns();
    if (run === undefined) throw new Error("no Run started");
    forgetSent();

    const stopped = await stop(workspace.owner, run.id);

    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect((await allRuns()).map((one) => one.status)).toEqual(["stopped"]);
    expect(stops()).toEqual([{ type: "run:stop", run_id: run.id, reason: "ended" }]);
    expect(announced).toContain("runs");
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    // What is said afterwards wakes the agent as usual.
    await say(channel, `${mention} only the README, please`);
    expect(starts()).toHaveLength(1);
  });

  it("is refused to an agent, to a person who neither owns the machine nor runs the workspace, and for a Run not running", async () => {
    await ready();
    await say(channel, `${mention} go`);
    const [run] = await allRuns();
    if (run === undefined) throw new Error("no Run started");
    const member = await database.db.transaction((tx) => createActor(tx, "human"));

    expect((await stop(workspace.agent, run.id)).error?.code).toBe("FORBIDDEN");
    expect((await stop(member, run.id)).error?.code).toBe("FORBIDDEN");
    expect((await stop(workspace.owner, "00000000-0000-4000-8000-000000000000")).error?.code).toBe("RUN_NOT_FOUND");
    expect((await allRuns()).map((one) => one.status)).not.toContain("stopped");
    expect((await stop(workspace.owner, run.id)).status).toBe(200);
    expect((await stop(workspace.owner, run.id)).error?.code).toBe("RUN_NOT_FOUND");
  });
});

const watchFromSeq = async (agentId: string) =>
  (
    await database.db
      .select({ from: conversationMembers.watchFromSeq })
      .from(conversationMembers)
      .where(and(eq(conversationMembers.conversationId, workspace.channelId), eq(conversationMembers.actorId, agentId)))
  )[0]?.from;
const members = async () =>
  (await api.call<ChannelMembersResponse>(workspace.owner.token, "GET", `/api/channels/${channel.slice(1)}/members`)).body.members;

describe("agents that watch a channel, and the others, on standby there (T-59)", () => {
  beforeEach(() => ready());

  describe("watching", () => {
    it("wakes exactly the agents that watch the channel for a person's new message: none, one or two", async () => {
      const other = await anotherAgent();
      await say(channel, "nobody watches yet");
      expect(await allRuns()).toEqual([]);

      expect((await watch(true)).body).toEqual({ target: channel, handle: workspace.agent.handle, watching: true });
      await say(channel, "the deploy is red, can someone look?");
      const [delivery, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(delivery?.text).toContain(`Woken by: a person's new message in ${channel}, which you watch. Hops since a person's message: 0 of 4.`);
      expect(delivery?.text).toContain(
        `You watch ${channel}: a person's new message here wakes you, whoever it names. On standby here: @${other.handle}; they wake here only for a mention, a Task, or a person's reply in a thread they follow.`,
      );
      expect(delivery?.text).toContain("  │ the deploy is red, can someone look?");
      expect(delivery?.text).not.toContain("nobody watches yet");
      for (const run of await allRuns()) await turnEnds(run.id);

      await watch(true, other);
      forgetSent();
      await say(channel, "both of you, please");
      expect((await allRuns()).filter((run) => run.status !== "stopped").map((run) => run.agentId).toSorted()).toEqual(
        [workspace.agentId, other.id].toSorted(),
      );
      expect(deliveries().map((frame) => frame.text).filter((text) => text.includes("  │ both of you, please"))).toHaveLength(2);
    });

    it("is not woken by what an agent says in the channel, nor by a reply in a thread it does not follow", async () => {
      const other = await anotherAgent();
      await watch(true);

      await say(channel, "a report from an agent", other);
      const rootMessage = await api.send(other, channel, { content: "a topic of an agent's", force: true });
      await say(`${channel}:${rootMessage.body.message.conv_seq}`, "a person replies in its thread");

      expect((await allRuns()).filter((run) => run.agentId === workspace.agentId)).toEqual([]);
    });

    it("is woken also by a person's message that names another agent, which wakes that agent too, and once by one that names it", async () => {
      const other = await anotherAgent();
      await watch(true);

      await say(channel, `@${other.handle} could you take this?`);
      expect((await allRuns()).map((run) => run.agentId).toSorted()).toEqual([workspace.agentId, other.id].toSorted());
      const run = (await allRuns()).find((each) => each.agentId === workspace.agentId);
      await turnEnds(run?.id ?? "");
      forgetSent();

      await say(channel, `${mention} and you, keep an eye on it`);
      const [delivery, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(delivery?.text).toContain("Woken by: a mention.");
      expect(delivery?.text).toContain(`You watch ${channel}:`);
    });

    it("starts with what people say after it begins, and keeps where it began when asked again", async () => {
      await say(channel, "said before it watched");
      await watch(true);
      expect(await allRuns()).toEqual([]);
      expect(await watchFromSeq(workspace.agentId)).toBe(1);

      // Stored without telling the orchestrator, so that no pass looks before it is asked to watch again.
      await database.db.transaction((tx) =>
        sendMessage(tx, { id: workspace.ownerId, kind: "human", handle: workspace.owner.handle, role: "owner" }, channel, { content: "a new topic" }, undefined),
      );
      expect((await watch(true)).status).toBe(200);
      expect(await watchFromSeq(workspace.agentId)).toBe(1);
      await orchestrator.reconcile();

      const [delivery] = await agentDeliveries();
      expect(delivery?.text).toContain("  │ a new topic");
      expect(delivery?.text).not.toContain("said before it watched");
    });

    it("stops: then a person's new message only adds to its unread", async () => {
      await watch(true);
      expect((await watch(false)).body.watching).toBe(false);
      expect((await watch(false)).status).toBe(200);

      await say(channel, "nobody watches now");

      expect(await allRuns()).toEqual([]);
    });

    it("at work elsewhere, gets an urgent notice for a person's new topic", async () => {
      await watch(true);
      await say(mention, "work on this meanwhile");
      forgetSent();

      await say(channel, "a new topic");

      expect(notices().map((frame) => [frame.urgent, frame.text])).toEqual([
        [true, `[Pier inbox notice] New message from @${workspace.owner.handle} in ${channel}: pier read '${channel}' --unread${ANSWER_OR_LEAVE}`],
      ]);
    });

    it("is changed by the agent itself or an owner, only for an agent in the channel; a person watches no channel", async () => {
      const other = await anotherAgent();
      const stranger = await database.db.transaction((tx) => createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }));
      const hidden = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.ownerId]));

      const byOwner = await watch(true, workspace.owner, channel, other.handle);
      const byAgent = await watch(false, workspace.agent, channel, other.handle);
      const person = await watch(true, workspace.owner);
      const notIn = await watch(true, stranger);
      const notInByOwner = await watch(true, workspace.owner, channel, stranger.handle);
      const unseen = await watch(true, workspace.agent, `#${hidden.name}`);

      expect([byOwner.status, byAgent.status, person.status, notIn.status, notInByOwner.status, unseen.status]).toEqual([200, 403, 400, 400, 400, 404]);
      expect(byOwner.body).toEqual({ target: channel, handle: other.handle, watching: true });
      expect(await watchFromSeq(stranger.id)).toBeUndefined();
    });

    it("is listed with the channel and among its members, and leaves with the agent", async () => {
      const other = await anotherAgent();
      await watch(true);
      await database.db.update(actors).set({ description: "Keeps the runtime in shape." }).where(eq(actors.id, workspace.agentId));

      const listed = (await api.channels(workspace.owner)).body.channels.find((each) => each.id === workspace.channelId);
      expect([listed?.watching_count, listed?.standby_count]).toEqual([1, 1]);
      const byHandle = new Map((await members()).map((member) => [member.handle, member]));
      expect(byHandle.get(workspace.agent.handle)).toMatchObject({
        watching: true,
        description: "Keeps the runtime in shape.",
        runtime: "claude",
        usage_limit: null,
      });
      expect(byHandle.get(other.handle)).toMatchObject({ watching: false });
      expect(byHandle.get(workspace.owner.handle)).not.toHaveProperty("watching");

      const path = `/api/channels/${channel.slice(1)}/members`;
      expect((await api.call(workspace.owner.token, "DELETE", `${path}/${workspace.agent.handle}`)).status).toBe(200);
      expect((await api.call(workspace.owner.token, "POST", path, { body: { handles: [workspace.agent.handle] } })).status).toBe(200);
      expect(new Map((await members()).map((member) => [member.handle, member.watching])).get(workspace.agent.handle)).toBe(false);
      await say(channel, "after it came back");
      expect(await allRuns()).toEqual([]);
    });

    it("says of an agent in the channel when its account waits for a limit", async () => {
      await database.db.insert(credentialLimits).values({
        credentialKey: `${workspace.runnerId}/claude`,
        runnerId: workspace.runnerId,
        runtime: "claude",
        failure: "quota",
        reason: "You've hit your limit",
        resetReported: false,
        limitedUntil: new Date(Date.now() + 60 * MINUTE),
        strikes: 1,
        since: new Date(),
      });

      const agent = (await members()).find((member) => member.handle === workspace.agent.handle);

      expect(agent?.usage_limit).toMatchObject({ runtime: "claude", failure: "quota" });
    });
  });

  describe("on standby: following a thread", () => {
    it("is woken by a plain reply in a thread it was named in and answered, until it stops following it; a mention still wakes it", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await say(thread, "a plain follow-up");
      const [followUp] = await agentDeliveries();
      expect(followUp?.text).toContain("Woken by: a reply in a thread you take part in.");
      expect(followUp?.text).not.toContain("You watch");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      forgetSent();

      expect((await watch(false, workspace.agent, thread)).body).toEqual({ target: thread, handle: workspace.agent.handle, watching: false });
      await say(thread, "said while it did not follow");
      expect(sent).toEqual([]);
      // Out of its inbox, not out of reach: reading the thread shows it.
      expect((await api.inbox(workspace.agent, "?all=true")).body.entries.find((entry) => entry.conversation.target === thread)).toBeUndefined();
      expect((await api.read(workspace.agent, thread, "?peek=true")).body.messages.map((message) => message.content)).toContain(
        "said while it did not follow",
      );

      await say(thread, `${mention} one for you`);
      const [named, ...more] = await agentDeliveries();
      expect(more).toEqual([]);
      expect(named?.text).toContain("Woken by: a mention.");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      forgetSent();

      // The mention made it follow again: the next plain reply wakes it.
      await say(thread, "and a plain one after");
      expect((await agentDeliveries()).map((frame) => frame.text).join("\n")).toContain("  │ and a plain one after");
    });

    it("following again, by the command or by writing there, is not woken for what was said meanwhile, only for what comes after", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await watch(false, workspace.agent, thread);
      await say(thread, "said while it did not follow");
      expect((await watch(true, workspace.agent, thread)).body.watching).toBe(true);
      expect(sent).toEqual([]);
      await say(thread, "said after it followed again");
      const text = (await agentDeliveries()).map((frame) => frame.text).join("\n");
      expect(text).toContain("Woken by: a reply in a thread you take part in.");
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      forgetSent();

      await watch(false, workspace.agent, thread);
      await say(thread, "said while it left again");
      const run = (await allRuns()).find((each) => each.agentId === workspace.agentId && each.status !== "stopped");
      await api.send(asRunOf(run?.id ?? ""), thread, { content: "I am back", force: true });
      await orchestrator.reconcile();
      expect(await agentDeliveries()).toEqual([]);
      await say(thread, "welcome back");
      expect((await agentDeliveries()).map((frame) => frame.text).join("\n")).toContain("  │ welcome back");
    });

    it("followed again by a mention, has the mention to wake it, not the replies said while it did not follow", async () => {
      const thread = await threadTheAgentTakesPartIn();
      await watch(false, workspace.agent, thread);
      // Stored without telling the orchestrator, so that what needs the agent can be looked at before a pass takes it.
      const owner = { id: workspace.ownerId, kind: "human" as const, handle: workspace.owner.handle, role: "owner" as const };
      await database.db.transaction((tx) => sendMessage(tx, owner, thread, { content: "said while it did not follow" }, undefined));
      const named = await database.db.transaction((tx) => sendMessage(tx, owner, thread, { content: `${mention} back here, please` }, undefined));

      const needs = (await wake.findNeeds(database.db, 4)).filter((need) => need.agentId === workspace.agentId);

      expect(needs.map((need) => need.causes.map((cause) => cause.convSeq))).toEqual([[named.message.conv_seq]]);
    });

    it("named in a channel's message, follows the thread made under it: the first reply wakes it before it answered", async () => {
      const rootMessage = await api.send(workspace.owner, channel, { content: `${mention} could you look at the build?`, force: true });
      await orchestrator.reconcile();
      for (const run of await allRuns()) await turnEnds(run.id);
      forgetSent();

      await say(`${channel}:${rootMessage.body.message.conv_seq}`, "any news?");

      const [delivery] = await agentDeliveries();
      expect(delivery?.text).toContain("Woken by: a reply in a thread you take part in.");
      expect(delivery?.text).toContain("  │ any news?");
    });

    it("is stopped following by an owner, not by another agent; a person stops for themselves; a direct conversation has no such switch", async () => {
      const other = await anotherAgent();
      const thread = await threadTheAgentTakesPartIn();

      const byAgent = await watch(false, other, thread, workspace.agent.handle);
      const byOwner = await watch(false, workspace.owner, thread, workspace.agent.handle);
      const person = await watch(false, workspace.owner, thread);
      expect((await api.send(workspace.owner, mention, { content: "a word", force: true })).status).toBe(201);
      const direct = await watch(false, workspace.owner, mention);
      await orchestrator.reconcile();
      for (const run of await allRuns()) if (run.status !== "stopped") await turnEnds(run.id);
      forgetSent();

      expect([byAgent.status, byOwner.status, person.status, direct.status]).toEqual([403, 200, 200, 400]);
      expect(byOwner.body).toEqual({ target: thread, handle: workspace.agent.handle, watching: false });
      await say(thread, "nobody follows this now");
      expect(sent).toEqual([]);
    });

    it("is changed by an owner for an agent in a private channel the owner is not in, there and in its threads", async () => {
      const room = await database.db.transaction((tx) => createConversation(tx, { kind: "private" }, [workspace.agentId]));
      const rootMessage = await api.send(workspace.agent, `#${room.name}`, { content: "a topic of its own", force: true });
      const thread = `#${room.name}:${rootMessage.body.message.conv_seq}`;

      const inChannel = await watch(true, workspace.owner, `#${room.name}`, workspace.agent.handle);
      const inThread = await watch(false, workspace.owner, thread, workspace.agent.handle);

      expect([inChannel.body, inThread.body]).toEqual([
        { target: `#${room.name}`, handle: workspace.agent.handle, watching: true },
        { target: thread, handle: workspace.agent.handle, watching: false },
      ]);
    });

    it("on standby, is still woken by a Task it is given, and by what is said in its workroom, also for a Task kept in the channel", async () => {
      const task = await give({ home: channel });
      const run = await runFor(task);
      expect(run).toBeDefined();
      await turnEnds(run?.id ?? "");
      forgetSent();

      await say(task.ref, "one more thing");

      expect(deliveries().map((frame) => frame.text).join("\n")).toContain("  │ one more thing");
    });
  });
});

const received = (runId: string, messageIds: string[]) =>
  orchestrator.handleFrame(workspace.runnerId, { type: "run:received", run_id: runId, message_ids: messageIds });
/** How each actor a message was meant for stands, as a page sees it: `handle:state`. */
async function receiptsOf(target: string, seq: number): Promise<string[]> {
  const page = await api.read(workspace.owner, target, `?peek=true&after=${seq - 1}&limit=1`);
  return (page.body.messages[0]?.receipts ?? []).map((receipt) => `${receipt.handle}:${receipt.state}`);
}
const lastSeqIn = async (conversationId: string) => (await messagesOf(database.db, conversationId)).at(-1)?.seq ?? 0;

const receiptHandles = (message: { receipts?: readonly { handle: string }[] | undefined }) => message.receipts?.map((receipt) => receipt.handle);
const agentIs = (state: string) => [`${agentHandle()}:${state}`];

describe("receipts on what people write", () => {
  beforeEach(() => ready());

  it("are for those mentioned, the other person in a direct conversation and whoever has the Task, never the sender", async () => {
    const other = await anotherAgent();
    const person = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human");
      await joinConversation(tx, workspace.channelId, actor.id);
      return actor;
    });
    const sentHere = (await api.send(workspace.owner, channel, `@${other.handle} @${person.handle} @${workspace.owner.handle} look`)).body.message;
    expect(sentHere.receipts?.map((receipt) => [receipt.handle, receipt.kind, receipt.state])).toEqual(
      [
        [other.handle, "agent", "pending"],
        [person.handle, "human", "pending"],
      ].toSorted(([a], [b]) => (a ?? "").localeCompare(b ?? "")),
    );
    expect((await api.send(workspace.owner, channel, "nobody in particular")).body.message.receipts).toBeUndefined();
    expect((await api.send(workspace.owner, mention, "hello")).body.message.receipts?.map((receipt) => receipt.handle)).toEqual([
      workspace.agent.handle,
    ]);

    const task = await give({ assignee: undefined });
    await changeTask(workspace.owner, task, { assignee: agentHandle() });
    expect((await api.send(workspace.owner, task.ref, "how is it going")).body.message.receipts?.map((receipt) => receipt.handle)).toEqual([
      workspace.agent.handle,
    ]);
    // An agent's own messages carry none.
    await orchestrator.reconcile();
    const [run] = await allRuns();
    expect((await api.send(asRunOf(run?.id ?? ""), channel, { content: `@${workspace.owner.handle} done`, force: true })).body.message.receipts).toBeUndefined();
  });

  it("are also for the agents the message wakes: one that watches the channel, one that follows the thread, once with a mention (T-929)", async () => {
    const other = await anotherAgent();
    await watch(true);

    // A new topic wakes the agent that watches the channel, not the one that is only in it.
    const topic = (await api.send(workspace.owner, channel, "a new topic")).body.message;
    expect(receiptHandles(topic)).toEqual([agentHandle()]);
    expect(receiptHandles((await api.send(workspace.owner, channel, `${mention} and you`)).body.message)).toEqual([agentHandle()]);

    await watch(false);
    const thread = `${channel}:${topic.conv_seq}`;
    expect((await watch(true, other, thread)).status).toBe(200);
    expect((await watch(false, workspace.agent, thread)).status).toBe(200);
    expect(receiptHandles((await api.send(workspace.owner, thread, "a reply")).body.message)).toEqual([other.handle]);
    expect((await api.send(workspace.owner, channel, "said to nobody")).body.message.receipts).toBeUndefined();
  });

  it("go from pending to received when the runtime takes the message, and to read when the turn ends well", async () => {
    await say(channel, `${mention} please look`);
    const seq = await lastSeqIn(workspace.channelId);
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:pending`]);

    const [run] = await allRuns();
    const [delivery] = deliveries();
    await received(run?.id ?? "", delivery?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:received`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId]);

    // A channel's messages are shown out of order, so the read cursor stays where it was; the receipt does not.
    await turnEnds(run?.id ?? "");
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:read`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId, workspace.channelId]);
  });

  it("are kept of comments on a Doc once published, and go from pending to received to read (T-2157)", async () => {
    const made = await api.createDoc(workspace.agent, { title: "Release plan", content: "one\n\ntwo", home: null });
    const { ref, conversation_id: conversationId } = made.body.doc;
    /** The receipts of every message in the Doc's conversation that has any, in order. */
    const kept = async () => (await api.read(workspace.owner, ref, "?peek=true")).body.messages.flatMap(({ receipts }) => (receipts === undefined ? [] : [receipts.map(({ handle, state }) => `${handle}:${state}`)]));
    const draft = async (body: string) => expect((await api.comment(workspace.owner, ref, { body, draft: true })).status).toBe(201);

    await draft("Shorter?");
    expect(await kept()).toEqual([]);
    expect((await api.publishReview(workspace.owner, ref)).status).toBe(200);
    await draft("And a date.");
    expect((await api.submitDoc(workspace.owner, ref, { base_version: 1, content: "one\n\ntwo\n\nthree", publish_drafts: true })).status).toBe(200);
    expect((await api.comment(workspace.owner, ref, { body: "Please rewrite this." })).status).toBe(201);
    expect(await kept()).toEqual([agentIs("pending"), agentIs("pending"), agentIs("pending")]);

    await orchestrator.reconcile();
    const run = (await allRuns()).find((each) => each.targetConversationId === conversationId);
    forgetReceipts();
    await received(run?.id ?? "", deliveries().flatMap((frame) => frame.seen.flatMap((place) => place.messages.map((message) => message.id))));
    expect(await kept()).toEqual([agentIs("received"), agentIs("received"), agentIs("received")]);
    expect(receiptsAnnounced).toEqual([conversationId]);

    // What the agent answers is for a person, and carries none.
    expect((await api.comment(asRunOf(run?.id ?? ""), ref, { body: "Rewritten." })).status).toBe(201);
    await turnEnds(run?.id ?? "");
    expect(await kept()).toEqual([agentIs("read"), agentIs("read"), agentIs("read")]);
    expect(receiptsAnnounced).toEqual([conversationId, conversationId]);
  });

  it("stay pending for a mention too long to show, until the agent reads it", async () => {
    await api.send(workspace.owner, channel, `${mention} first`);
    const firstSeq = await lastSeqIn(workspace.channelId);
    await say(channel, `${"a".repeat(4 * 4_001)} ${mention}`);
    const longSeq = await lastSeqIn(workspace.channelId);

    const [run] = await allRuns();
    const [delivery] = deliveries();
    expect(delivery?.text).toContain(`--after ${longSeq - 1}`);
    await received(run?.id ?? "", delivery?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    await turnEnds(run?.id ?? "");
    expect(await receiptsOf(channel, firstSeq)).toEqual([`${agentHandle()}:read`]);
    expect(await receiptsOf(channel, longSeq)).toEqual([`${agentHandle()}:pending`]);

    // As the delivery says: the page from there on, which cannot move the read cursor over the gap before it.
    const page = await api.read(asRunOf(run?.id ?? ""), channel, `?after=${longSeq - 1}`);
    expect(page.body.last_read_seq).toBe(0);
    expect(await receiptsOf(channel, longSeq)).toEqual([`${agentHandle()}:read`]);
  });

  it("count as read only what the turn that ended well was given, not a delivery that came after it", async () => {
    await say(mention, "one");
    const [run] = await allRuns();
    // A person speaks again while the turn is ending: the second delivery begins a turn of its own.
    await say(mention, "two");
    const ids = deliveries().map((frame) => frame.seen.flatMap((place) => place.messages.map((message) => message.id)));
    expect(ids).toHaveLength(2);
    await received(run?.id ?? "", ids[1] ?? []);

    await turnEnds(run?.id ?? "", "ok", { deliveredThrough: deliveries()[0]?.delivery_seq ?? 0 });
    expect(await receiptsOf(mention, 1)).toEqual([`${agentHandle()}:read`]);
    expect(await receiptsOf(mention, 2)).toEqual([`${agentHandle()}:received`]);
  });

  it("stay received when the turn fails", async () => {
    await say(channel, `${mention} one`);
    const seq = await lastSeqIn(workspace.channelId);
    const [first] = await allRuns();
    await received(first?.id ?? "", deliveries()[0]?.seen.flatMap((place) => place.messages.map((message) => message.id)) ?? []);
    await turnEnds(first?.id ?? "", "error", { errorClass: "runtime_exited" });
    expect(await receiptsOf(channel, seq)).toEqual([`${agentHandle()}:received`]);
  });

  it("stay read when a turn fails after the agent read the message", async () => {
    const task = await give();
    await say(task.ref, "please also check the docs");
    const taskSeq = await lastSeqIn(task.workroom_conversation_id);
    const run = await runFor(task);
    expect((await api.read(asRunOf(run?.id ?? ""), task.ref, "?unread=true")).status).toBe(200);
    expect(await receiptsOf(task.ref, taskSeq)).toEqual([`${agentHandle()}:read`]);
    await turnEnds(run?.id ?? "", "error", { errorClass: "runtime_exited" });
    expect(await receiptsOf(task.ref, taskSeq)).toEqual([`${agentHandle()}:read`]);
  });

  it("keep who a message was for when the Task goes to someone else", async () => {
    const other = await anotherAgent();
    const task = await give();
    await say(task.ref, "for whoever has it now");
    const seq = await lastSeqIn(task.workroom_conversation_id);
    await changeTask(workspace.owner, task, { assignee: other.handle });
    await say(task.ref, "and this one for the new owner");

    expect(await receiptsOf(task.ref, seq)).toEqual([`${agentHandle()}:pending`]);
    expect(await receiptsOf(task.ref, await lastSeqIn(task.workroom_conversation_id))).toEqual([`${other.handle}:pending`]);
  });

  it("show a person read a message once their read cursor passes it, and say so to the pages", async () => {
    const person = await database.db.transaction(async (tx) => {
      const actor = await createActor(tx, "human");
      await joinConversation(tx, workspace.channelId, actor.id);
      return actor;
    });
    await say(channel, `@${person.handle} have a look`);
    const seq = await lastSeqIn(workspace.channelId);
    expect(await receiptsOf(channel, seq)).toEqual([`${person.handle}:pending`]);

    expect((await api.markRead(person, channel, { up_to_seq: seq })).status).toBe(200);
    expect(await receiptsOf(channel, seq)).toEqual([`${person.handle}:read`]);
    expect(receiptsAnnounced).toEqual([workspace.channelId]);

    const stretch = await api.call<{ receipts: Record<string, { handle: string; state: string; at?: string }[]> }>(
      workspace.owner.token,
      "GET",
      `/api/conversations/${encodeURIComponent(channel)}/receipts?from_seq=1&to_seq=${seq}`,
    );
    expect(Object.values(stretch.body.receipts).flat()).toMatchObject([{ handle: person.handle, state: "read", at: expect.any(String) }]);
  });
});

describe("the routes of an upgrade (T-1319)", () => {
  it("has none left to announce or stop busy Runs: an older CLI that asks is refused as on any route not a runner's, and waits as without --interrupt-after", async () => {
    await ready();
    await pause();
    // Its runner token is no one's outside the runner's routes. That CLI takes a failed announcement for no news, so it
    // never asks to stop anything, and the pause holds as it was.
    for (const step of ["announce", "interrupt"]) {
      expect((await api.call(runnerToken(), "POST", `/api/runner/pause/upgrade-1/${step}`, { body: { minutes: 2 } })).status).toBe(401);
    }
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
  });

  it("serves none of a runner's routes to a Run's proxy, which sends the runner token too", async () => {
    await ready();
    const run = (await allRuns())[0]?.id ?? "any-run";
    const asRun = { headers: { [RUN_ID_HEADER]: run } };
    for (const [method, path] of [["GET", "/api/runner"], ["POST", "/api/runner/pause"], ["DELETE", "/api/runner/pause/upgrade-1"]] as const) {
      expect((await api.call(runnerToken(), method, path, method === "GET" ? asRun : { ...asRun, body: { id: "upgrade-2", minutes: 2 } })).status).toBe(401);
    }
    expect((await api.call(runnerToken(), "GET", "/api/runner")).status).toBe(200);
  });
});

const sentTypes = () => sent.map((frame) => frame.type);
const runnerToken = () => workspace.runnerToken;

const changeRuntime = (runtime: string, enabled: boolean, agents: string[] = [], token = workspace.owner.token) =>
  api.call(token, "PATCH", `/api/runners/${workspace.runnerId}`, {
    body: { runtime_change: { runtime, enabled, ...(enabled ? {} : { agents }) } },
  });

describe("turning off one runtime on one computer", () => {
  it("requires the owner and a current list, preserves concurrent settings, and leaves the computer available", async () => {
    await ready();
    const handles = [workspace.agent.handle];
    expect((await changeRuntime("claude", false, handles, workspace.agent.token)).status).toBe(403);
    expect((await changeRuntime("other", false)).status).toBe(400);
    expect((await changeRuntime("claude", false)).error?.message).toContain("agents on this runtime changed");
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "claude")).toBe(true);

    const results = await Promise.all([
      changeRuntime("claude", false, handles),
      changeRuntime("antigravity", false),
      api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { task_slots: 2, idle_stop_minutes: 15 } }),
    ]);
    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    const list = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(list.body.runners[0]).toMatchObject({ task_slots: 2, idle_stop_minutes: 15, accepts_work: true, pause: null });
    expect(list.body.runners[0]?.disabled_runtimes?.toSorted()).toEqual(["antigravity", "claude"]);
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "codex")).toBe(true);
    expect((await changeRuntime("claude", true)).status).toBe(200);
    expect(orchestrator.runtimeEnabled(workspace.runnerId, "antigravity")).toBe(false);
  });

  it("starts another runtime on the same machine while the disabled one waits", async () => {
    const other = await anotherAgent("codex");
    await ready();
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await say(channel, `${mention} and @${other.handle} please check`);
    expect(starts()).toMatchObject([{ runtime: "codex", agent_handle: other.handle }]);
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled", runtime: "claude" }]);
  });

  it("keeps an offline choice across catalog refreshes, reconnects, a new server, and a whole-machine pause", async () => {
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await ready();
    await say(channel, `${mention} wait until enabled`);
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled", runtime: "claude" }]);
    await database.db.update(runners).set({ runtimeModels: { claude: { status: "ok", models: [] } } }).where(eq(runners.id, workspace.runnerId));
    orchestrator.runnerDisconnected(workspace.runnerId);
    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(0);
    await orchestrator.stop();
    build();
    await ready();
    await pause();
    await orchestrator.resumeRunner(workspace.runnerId, "any");
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runtime_disabled" }]);
    expect(starts()).toHaveLength(0);
    await pause();
    expect((await changeRuntime("claude", true)).status).toBe(200);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused" }]);
    await orchestrator.resumeRunner(workspace.runnerId, "any");
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    expect(deliveries()[0]?.text).toContain("wait until enabled");
  });

  it("lets a turn finish without steering it or sending a notice, then holds idle deliveries and new Task Runs", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const id = starts()[0]!.run_id;
    expect((await changeRuntime("claude", false, [workspace.agent.handle])).status).toBe(200);
    await say(channel, `${mention} second`);
    await say(mention, "in private");
    expect(deliveries()).toHaveLength(1);
    await turnEnds(id, "ok", { session: "first" });
    await say(channel, `${mention} third`);
    await api.createTask(workspace.owner, { title: "Wait for Claude", assignee: workspace.agent.handle });
    await orchestrator.reconcile();
    expect(stops()).toHaveLength(0);
    expect(starts()).toHaveLength(1);
    expect(deliveries()).toHaveLength(1);
    expect(await queued()).toContainEqual(expect.objectContaining({ for_task: true, reason: "runtime_disabled" }));
    expect((await changeRuntime("claude", true)).status).toBe(200);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(2);
    const resumed = deliveries().filter((delivery) => delivery.run_id === id && delivery.text.includes("second"));
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.text).toContain("third");
  });
});

const lastSeen = async () =>
  (await database.db.select({ at: runners.lastSeenAt }).from(runners).where(eq(runners.id, workspace.runnerId)))[0]?.at?.getTime() ?? 0;

const drainShown = async () => (await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners")).body.runners[0]?.drain;

describe("a paused runner", () => {

  it("is sent no work after the pause, which comes after everything sent before it, and gets the held work once lifted", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    expect(sentTypes()).toEqual(["runner:welcome", "run:start", "run:deliver"]);

    expect(await pause()).toMatchObject({ kind: "paused", pause: { id: "upgrade-1", by: "upgrade", reason: "Changing to 0.2.0" } });
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused", pause: { id: "upgrade-1" } });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    const sentBefore = sent.length;

    // Neither to the Run between turns, nor a new Run for something else, nor a notice.
    await say(channel, `${mention} second`);
    await say(mention, "in private");
    await orchestrator.reconcile();
    expect(sent.length).toBe(sentBefore);
    expect(await allRuns()).toHaveLength(1);

    expect(await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" })).toEqual({ kind: "lifted" });
    await orchestrator.reconcile();
    expect(sent[sentBefore]).toEqual({ type: "runner:resumed" });
    const second = deliveries().filter((frame) => frame.text.includes(`${mention} second`));
    expect(second).toHaveLength(1);
    expect(second[0]?.run_id).toBe(run?.id);
  });

  it("stays paused across its daemon's reconnects and the server's restarts, and is told so on each", async () => {
    await ready();
    await pause();
    orchestrator.runnerDisconnected(workspace.runnerId);
    forgetSent();

    await ready();
    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000, pause: expect.objectContaining({ id: "upgrade-1" }) }]);
    await say(channel, `${mention} anyone?`);
    expect(await allRuns()).toEqual([]);

    // A new server process knows only what the database keeps.
    await orchestrator.stop();
    build();
    orchestrator.start();
    await ready();
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    expect(await allRuns()).toHaveLength(1);
  });

  it("can be paused while its daemon is away, which then learns of it when it connects", async () => {
    setConnected(false);
    expect(await pause()).toMatchObject({ kind: "paused" });
    setConnected(true);
    forgetSent();
    await ready();
    expect(sent).toEqual([{ type: "runner:welcome", live_run_ids: [], idle_report_ms: 120_000, pause: expect.objectContaining({ id: "upgrade-1" }) }]);
  });

  it("says what waits for it waits for a pause, and whose, not for a machine gone away; one gone away while paused is offline", async () => {
    await ready();
    await pause();
    await say(channel, `${mention} first`);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused", paused_by: "upgrade", conversation: { target: channel } }]);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" });
    await say(channel, `${mention} second`);
    await orchestrator.reconcile();
    expect(await queued()).toMatchObject([{ reason: "runner_paused", paused_by: "owner" }]);

    orchestrator.runnerDisconnected(workspace.runnerId);
    await say(channel, `${mention} third`);
    await orchestrator.reconcile();
    const [waiting] = await queued();
    expect(waiting).toMatchObject({ reason: "runner_offline" });
    expect(waiting).not.toHaveProperty("paused_by");
  });

  it("is seen again when its daemon connects while paused, as a deployment's check of reconnected runners reads it", async () => {
    await ready();
    await pause();
    const before = await lastSeen();
    orchestrator.runnerDisconnected(workspace.runnerId);
    advance(60_000);
    await ready();
    expect(await lastSeen()).toBeGreaterThan(before);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
  });

  it("keeps what its daemon says it drains for, for the pause it is under only, and forgets it once lifted", async () => {
    await ready();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [{ run_id: "r-1", why: "turn" }], quiet: false });
    expect(orchestrator.drainOf(workspace.runnerId)).toBeUndefined();

    await pause();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-0", busy: [{ run_id: "r-1", why: "turn" }], quiet: false });
    expect(await drainShown()).toBeUndefined();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [{ run_id: "r-2", why: "background" }], quiet: false });
    expect(await drainShown()).toEqual({ busy: [{ run_id: "r-2", why: "background" }], quiet: false, reported_at: now.toISOString() });

    // A new connection says it again; until then nothing is shown.
    orchestrator.runnerDisconnected(workspace.runnerId);
    await ready();
    expect(await drainShown()).toBeUndefined();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:drain", pause_id: "upgrade-1", busy: [], quiet: true });
    expect(await drainShown()).toMatchObject({ busy: [], quiet: true });

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    expect(await drainShown()).toBeUndefined();
  });

  it("is lifted only by naming its pause, and an owner lifts any", async () => {
    await ready();
    await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" });

    // Another pause does not take its place, and the same one asked again is the same.
    expect(await pause()).toMatchObject({ kind: "paused_by_another", pause: { id: "owner-1", by: "owner" } });
    expect(await orchestrator.pauseRunner(workspace.runnerId, { id: "owner-1", by: "owner", reason: "" })).toMatchObject({ kind: "paused" });
    // A daemon's upgrade cannot lift an owner's pause, even by its id.
    expect(await orchestrator.resumeRunner(workspace.runnerId, { id: "owner-1", by: "upgrade" })).toMatchObject({ kind: "paused_by_another" });
    expect(await orchestrator.resumeRunner(workspace.runnerId, "any")).toEqual({ kind: "lifted" });
    expect(await orchestrator.resumeRunner(workspace.runnerId, "any")).toEqual({ kind: "not_paused" });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
  });

  it("ends a Run its daemon stops at rest for an upgrade, and gives what came meanwhile to a new Run once lifted, which resumes the session", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    await pause();
    await say(channel, `${mention} second`);

    // `pier daemon upgrade` waits for the server to hold nothing of the daemon's open before it stops it.
    await orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: run?.id ?? "", reason: "requested" });
    expect((await allRuns()).map((each) => each.status)).toEqual(["stopped"]);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const fresh = (await allRuns()).filter((each) => each.id !== run?.id);
    expect(fresh.map((each) => each.status)).toEqual(["starting"]);
    expect(starts().at(-1)).toMatchObject({ run_id: fresh[0]?.id, resume: "session-1" });
    expect(deliveries().filter((frame) => frame.text.includes(`${mention} second`))).toHaveLength(1);
  });

  it("hands what a lost delivery carried to a new Run once lifted, and to it alone", async () => {
    await ready();
    await say(channel, `${mention} first`);
    const [run] = await allRuns();
    await turnEnds(run?.id ?? "", "ok", { session: "session-1" });
    const through = deliveries()[0]?.delivery_seq as number;
    // The delivery goes out as the connection is lost, and the upgrade pauses the runner meanwhile.
    setConnected(false);
    await say(channel, `${mention} second`);
    orchestrator.runnerDisconnected(workspace.runnerId);
    await pause();
    setConnected(true);
    forgetSent();
    advance(MINUTE);

    await ready([run?.id ?? ""], { [run?.id ?? ""]: through });
    await orchestrator.reconcile();
    expect((await allRuns()).map((each) => each.status)).toEqual(["failed"]);
    expect(starts()).toEqual([]);

    await orchestrator.resumeRunner(workspace.runnerId, { id: "upgrade-1", by: "upgrade" });
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    const all = await allRuns();
    expect(all.map((each) => each.status)).toEqual(["failed", "starting"]);
    expect(starts()).toMatchObject([{ run_id: all[1]?.id, resume: "session-1" }]);
    expect(deliveries().filter((frame) => frame.text.includes(`${mention} second`))).toHaveLength(1);
  });
});

describe("a runner's daemon as it says what it is", () => {
  it("is given work again after it reconnects from shutting down, as daemons from before pauses expect", async () => {
    await ready();
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:draining" });
    await say(channel, `${mention} one`);
    expect(await allRuns()).toEqual([]);
    orchestrator.runnerDisconnected(workspace.runnerId);

    await ready();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
  });

  it("stays gone when its daemon disconnects while the server records that it is ready", async () => {
    // The database answers the readiness update only once the daemon has gone.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { promise: updating, resolve: reached } = Promise.withResolvers<void>();
    const db = database.db;
    const slow = new Proxy(db, {
      get(target, key, receiver) {
        if (key !== "update") return Reflect.get(target, key, receiver) as unknown;
        return (table: typeof runners) => {
          if (table !== runners) return target.update(table);
          return {
            set: (values: Parameters<ReturnType<typeof db.update<typeof runners>>["set"]>[0]) => ({
              where: (where: Parameters<ReturnType<ReturnType<typeof db.update<typeof runners>>["set"]>["where"]>[0]) => ({
                returning: async (columns: typeof pauseColumns) => {
                  reached();
                  await held;
                  return target.update(table).set(values).where(where).returning(columns);
                },
              }),
            }),
          };
        };
      },
    });
    await orchestrator.stop();
    replaceOrchestrator(createOrchestrator({ db: slow, send: () => true, config: { now: () => now } }));

    const readying = orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
    await updating;
    orchestrator.runnerDisconnected(workspace.runnerId);
    release();
    await readying;

    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    await say(channel, `${mention} anyone?`);
    await orchestrator.reconcile();
    expect(await allRuns()).toEqual([]);
  });

  it("is given no work when it speaks no protocol version of the server's", async () => {
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "9.0.0", active_run_ids: [], protocols: [99] });
    await say(channel, `${mention} one`);
    expect(await allRuns()).toEqual([]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    const listed = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(listed.body.runners[0]).toMatchObject({ version: "9.0.0", speaks: false, accepts_work: false, pause: null });

    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "0.2.0", active_run_ids: [], protocols: [1, 99] });
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
  });

  it("is kept as it last said, version and commit", async () => {
    const sha = "a".repeat(40);
    await orchestrator.handleFrame(workspace.runnerId, { type: "runner:ready", runner_version: "0.2.0+aaaaaaaaaaaa", active_run_ids: [], build_sha: sha });
    const listed = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(listed.body.runners[0]).toMatchObject({ version: "0.2.0+aaaaaaaaaaaa", build_sha: sha, speaks: true, accepts_work: true });

    // A daemon from before this says neither commit nor protocols: it speaks the first.
    await ready();
    const again = await api.call<RunnersResponse>(workspace.owner.token, "GET", "/api/runners");
    expect(again.body.runners[0]).toMatchObject({ version: "test", build_sha: null, speaks: true });
  });
});

describe("pausing over HTTP", () => {

  it("lets a runner's daemon read what the server knows of it, by its runner token alone", async () => {
    await ready();
    await say(channel, `${mention} hello`);
    const read = await api.call<RunnerSelfResponse>(runnerToken(), "GET", "/api/runner");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      runner: { id: workspace.runnerId, online: true, accepts_work: true, pause: null },
      server_protocols: [1],
      in_flight: { side_questions: 0, limit_resets: 0 },
      runs: [{ agent: workspace.agent.handle, at_work: true, task: null, conversation_id: workspace.channelId }],
    });
    // An actor's token is not a runner's.
    expect((await api.call(workspace.owner.token, "GET", "/api/runner")).status).toBe(401);
    expect((await api.call(undefined, "GET", "/api/runner")).status).toBe(401);
  });

  it("lets the daemon pause its runner under a name of its own, and lift that pause alone", async () => {
    await ready();
    expect((await api.call(runnerToken(), "POST", "/api/runner/pause", { body: { reason: "no name" } })).status).toBe(400);
    const paused = await api.call<RunnerPauseResponse>(runnerToken(), "POST", "/api/runner/pause", { body: { id: "upgrade-7", reason: "to 0.2.0" } });
    expect(paused.status).toBe(200);
    expect(paused.body.pause).toMatchObject({ id: "upgrade-7", by: "upgrade", reason: "to 0.2.0" });
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused" });
    expect((await api.call<RunnerSelfResponse>(runnerToken(), "GET", "/api/runner")).body.runner).toMatchObject({ accepts_work: false, pause: { id: "upgrade-7" } });

    const other = await api.call(runnerToken(), "DELETE", "/api/runner/pause/upgrade-8");
    expect(other.status).toBe(409);
    expect(other.error?.code).toBe("RUNNER_PAUSED");
    const lifted = await api.call<RunnerResumeResponse>(runnerToken(), "DELETE", "/api/runner/pause/upgrade-7");
    expect(lifted.body).toEqual({ lifted: true });
    expect((await api.call<RunnerResumeResponse>(runnerToken(), "DELETE", "/api/runner/pause/upgrade-7")).body).toEqual({ lifted: false });
  });

  it("lets an owner pause a computer and lift any pause, and nobody else", async () => {
    await ready();
    const path = `/api/runners/${workspace.runnerId}/pause`;
    expect((await api.call(workspace.agent.token, "POST", path, { body: {} })).status).toBe(403);
    expect((await api.call(runnerToken(), "POST", "/api/runner/pause", { body: { id: "upgrade-1" } })).status).toBe(200);
    // Held by the upgrade: the owner's own pause is refused, and lifting takes the upgrade's away.
    expect((await api.call(workspace.owner.token, "POST", path, { body: {} })).status).toBe(409);
    expect((await api.call(workspace.agent.token, "DELETE", path)).status).toBe(403);
    expect((await api.call<RunnerResumeResponse>(workspace.owner.token, "DELETE", path)).body).toEqual({ lifted: true });

    const mine = await api.call<RunnerPauseResponse>(workspace.owner.token, "POST", path, { body: { reason: "keeping it quiet" } });
    expect(mine.body.pause).toMatchObject({ by: "owner", reason: "keeping it quiet" });
    expect((await api.call(runnerToken(), "DELETE", `/api/runner/pause/${mine.body.pause.id}`)).status).toBe(409);
    expect((await api.call(workspace.owner.token, "POST", "/api/runners/not-an-id/pause", { body: {} })).status).toBe(404);
  });

  it("pauses and resumes the connected runner when an owner writes its id in capitals", async () => {
    await ready();
    const path = `/api/runners/${workspace.runnerId.toUpperCase()}/pause`;
    expect((await api.call(workspace.owner.token, "POST", path, { body: {} })).status).toBe(200);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    expect(sent.at(-1)).toMatchObject({ type: "runner:paused" });
    expect((await api.call<RunnerResumeResponse>(workspace.owner.token, "DELETE", path)).body).toEqual({ lifted: true });
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "runner:resumed" });
  });
});
