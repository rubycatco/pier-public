import { describe, expect, it } from "vitest";

import {
  MAX_TASK_SLOTS,
  type CredentialLimitDto,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
} from "@pier/shared/protocol";

import {
  buildAgentWorkSnapshot,
  buildComputerRuntimeSlots,
  describeTaskSlotsCap,
  parseTaskSlotsDraft,
} from "./slots.ts";

const NOW = Date.parse("2026-12-07T16:10:00.000Z");

const makeRunner = (overrides: Partial<RunnerDto> = {}): RunnerDto => ({
  id: "runner-local",
  name: "local",
  online: true,
  connected_at: "2026-12-07T12:00:00.000Z",
  created_at: "2026-12-06T00:00:00.000Z",
  agents: ["max", "pick", "tibo"],
  runtimes: null,
  version: "0.1.0",
  build_sha: null,
  speaks: true,
  pause: null,
  accepts_work: true,
  task_slots: 4,
  machine: { memory: null, disk: null },
  ...overrides,
});

const makeRun = (overrides: Partial<RunDto> & Pick<RunDto, "id" | "agent_handle">): RunDto => ({
  runner_id: "runner-local",
  runner_name: "local",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: { id: `conv-${overrides.id}`, kind: "task", name: null, target: "T-76" },
  started_at: "2026-12-07T16:00:00.000Z",
  side_question: { available: true },
  activity: "Running pnpm test",
  last_activity_at: "2026-12-07T16:09:45.000Z",
  ...overrides,
});

const makeWake = (overrides: Partial<QueuedWakeDto> & Pick<QueuedWakeDto, "agent_handle" | "reason">): QueuedWakeDto => ({
  runner_id: "runner-local",
  runner_name: "local",
  runtime: "claude",
  for_task: true,
  conversation: { id: "conv-t80", kind: "task", name: null, target: "T-80" },
  since: "2026-12-07T16:08:00.000Z",
  until: null,
  held_by: [],
  ...overrides,
});

describe("parseTaskSlotsDraft and describeTaskSlotsCap", () => {
  it("accepts whole numbers from 0 up to MAX_TASK_SLOTS and rejects empty, negative, fractional or oversized inputs", () => {
    expect(parseTaskSlotsDraft("0")).toEqual({ ok: true, value: 0 });
    expect(parseTaskSlotsDraft(" 4 ")).toEqual({ ok: true, value: 4 });
    expect(parseTaskSlotsDraft(String(MAX_TASK_SLOTS))).toEqual({ ok: true, value: MAX_TASK_SLOTS });

    expect(parseTaskSlotsDraft("").ok).toBe(false);
    expect(parseTaskSlotsDraft("-1").ok).toBe(false);
    expect(parseTaskSlotsDraft("2.5").ok).toBe(false);
    expect(parseTaskSlotsDraft("1e2").ok).toBe(false);
    expect(parseTaskSlotsDraft(String(MAX_TASK_SLOTS + 1)).ok).toBe(false);
  });

  it("explains 0, 1, and multiple Task slots in terms of per-runtime total and reserved non-Task turns", () => {
    expect(describeTaskSlotsCap(0)).toContain("Up to 1 turn at once per runtime");
    expect(describeTaskSlotsCap(0)).toContain("0 for Tasks");
    expect(describeTaskSlotsCap(1)).toContain("Up to 2 turns at once per runtime: 1 for Tasks");
    expect(describeTaskSlotsCap(4)).toContain("Up to 5 turns at once per runtime: 4 for Tasks");
  });
});

describe("buildComputerRuntimeSlots", () => {
  const agents: readonly ManagedAgentDto[] = [
    { handle: "max", runtime: "claude", model: null, effort: null, runner_name: "local", runner_id: "runner-local", channels: ["dev"] },
    { handle: "tibo", runtime: "codex", model: null, effort: null, runner_name: "local", runner_id: "runner-local", channels: ["dev"] },
  ];

  it("groups strictly by runner.id and runtime, counts starting and running but never idle, and shows real occupancy above a lowered cap", () => {
    // Cap was lowered to 2 while 4 Claude Task Runs are still finishing, plus 1 idle Run and 1 Codex Run.
    const runner = makeRunner({ id: "runner-local", name: "local", task_slots: 2 });
    const otherRunnerRun = makeRun({
      id: "r-other",
      agent_handle: "scout",
      runner_id: "runner-other",
      runner_name: "local", // same display name if ever duplicated, different stable id
      runtime: "claude",
    });
    const runs: readonly RunDto[] = [
      makeRun({ id: "r2", agent_handle: "pick", started_at: "2026-12-07T16:04:00.000Z", status: "starting" }),
      makeRun({ id: "r1", agent_handle: "max", started_at: "2026-12-07T16:01:00.000Z", status: "running" }),
      makeRun({ id: "r3", agent_handle: "max", started_at: "2026-12-07T16:05:00.000Z", conversation: null, activity: null }),
      makeRun({ id: "r4", agent_handle: "pick", started_at: "2026-12-07T16:06:00.000Z" }),
      makeRun({ id: "r-idle", agent_handle: "max", status: "idle", for_task: false, started_at: "2026-12-07T15:50:00.000Z" }),
      makeRun({ id: "r-codex", agent_handle: "tibo", runtime: "codex", for_task: false, conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" } }),
      otherRunnerRun,
    ];
    const queued: readonly QueuedWakeDto[] = [
      makeWake({
        agent_handle: "max",
        reason: "no_slot",
        held_by: ["r1", "r3"],
        conversation: null,
      }),
    ];
    const limits: readonly CredentialLimitDto[] = [
      {
        runner_id: "runner-local",
        runner_name: "local",
        runtime: "codex",
        failure: "rate_limited",
        limit_type: null,
        reason: "429 Too Many Requests",
        reset_reported: false,
        until: "2026-12-07T16:15:00.000Z",
        since: "2026-12-07T16:09:00.000Z",
      },
    ];

    const groups = buildComputerRuntimeSlots({ runner, agents, runs, queued, limits, nowMs: NOW });
    expect(groups.map((g) => g.runtime)).toEqual(["claude", "codex"]);

    const claude = groups[0]!;
    expect(claude.counts).toEqual({
      atWorkTotal: 4,
      totalLimit: 3,
      atWorkTasks: 4,
      taskLimit: 2,
      overTotalLimit: true,
      overTaskLimit: true,
      totalFull: true,
      taskFull: true,
      summary: "Tasks 4 / 2 · 4 / 3 in all",
    });
    expect(claude.atWork.map((entry) => entry.run.id)).toEqual(["r1", "r2", "r3", "r4"]);
    expect(claude.idle.map((entry) => entry.run.id)).toEqual(["r-idle"]);
    expect(claude.queued).toHaveLength(1);
    expect(claude.queued[0]).toMatchObject({
      label: "Waiting for a slot",
      waitingFor: "2 min",
      heldBy: [
        { agent_handle: "max", target: "T-76" },
        { agent_handle: "max", target: null },
      ],
    });
    expect(claude.queued[0]!.wake.conversation).toBeNull();

    const codex = groups[1]!;
    expect(codex.counts).toMatchObject({
      atWorkTotal: 1,
      totalLimit: 3,
      atWorkTasks: 0,
      taskLimit: 2,
      overTotalLimit: false,
      overTaskLimit: false,
      summary: "Tasks 0 / 2 · 1 conversation",
    });
    expect(codex.limits.map(({ limit, account }) => [limit.failure, account])).toEqual([["rate_limited", undefined]]);
  });

  it("shows each Claude account's own wait, over the slots they share (T-2323)", () => {
    const runner = makeRunner({ claude_accounts: { supported: true, directory: "/a", default_account: null, accounts: [{ name: "computer", who: "c1" }, { name: "team", who: "t1" }] } });
    const limit = (account?: string): CredentialLimitDto => ({
      runner_id: runner.id, runner_name: runner.name, runtime: "claude", failure: "quota", limit_type: null, reason: "", reset_reported: true,
      since: new Date(NOW - 60_000).toISOString(), until: new Date(NOW + 60_000).toISOString(), ...(account === undefined ? {} : { account }),
    });
    const of = (on: RunnerDto) => buildComputerRuntimeSlots({ runner: on, agents, runs: [], limits: [limit(), limit("team")], nowMs: NOW }).filter((group) => group.runtime === "claude");
    expect(of(runner)).toHaveLength(1);
    expect(of(runner)[0]?.limits.map(({ account }) => account)).toEqual(["Own sign-in", "team"]);
  });

  it("handles task_slots = 0 by showing 0 Task capacity and 1 reserved non-Task slot per runtime", () => {
    const runner = makeRunner({ task_slots: 0 });
    const groups = buildComputerRuntimeSlots({ runner, agents, runs: [], nowMs: NOW });
    expect(groups.map((g) => g.counts?.summary)).toEqual([
      "Tasks 0 / 0",
      "Tasks 0 / 0",
    ]);
    const busy = buildComputerRuntimeSlots({
      runner,
      agents,
      runs: [makeRun({ id: "r-one", agent_handle: "max", for_task: false })],
      nowMs: NOW,
    });
    expect(busy[0]?.counts?.summary).toBe("Tasks 0 / 0 · 1 conversation · full");
  });
});

describe("buildAgentWorkSnapshot", () => {
  const agent = { handle: "max", runtime: "claude", runner_name: "local" };

  it("separates slot-holding Runs, queued conversations (including busy non-Task waits), and zero-slot idle Runs", () => {
    const runs: readonly RunDto[] = [
      makeRun({
        id: "r-dev",
        agent_handle: "max",
        for_task: false,
        conversation: { id: "c-dev", kind: "channel", name: "dev", target: "#dev" },
        started_at: "2026-12-07T16:07:00.000Z",
        activity: "Reading packages/web/src/ui/Manage.tsx",
      }),
      makeRun({
        id: "r-task",
        agent_handle: "max",
        for_task: true,
        status: "starting",
        conversation: { id: "c-t76", kind: "task", name: null, target: "T-76" },
        started_at: "2026-12-07T16:09:30.000Z",
        activity: null,
        last_activity_at: null,
      }),
      makeRun({
        id: "r-idle-task",
        agent_handle: "max",
        for_task: true,
        status: "idle",
        conversation: null,
        started_at: "2026-12-07T15:40:00.000Z",
      }),
      makeRun({
        id: "r-peer",
        agent_handle: "pick",
        for_task: true,
        status: "running",
        started_at: "2026-12-07T16:05:00.000Z",
      }),
    ];
    const queued: readonly QueuedWakeDto[] = [
      makeWake({
        agent_handle: "max",
        for_task: false,
        reason: "busy",
        conversation: { id: "c-gen", kind: "channel", name: "general", target: "#general" },
        since: "2026-12-07T16:09:15.000Z",
        held_by: ["r-dev"],
      }),
    ];

    // Owner view: runners loaded, so shared pool limits are known.
    const forOwner = buildAgentWorkSnapshot({
      agent,
      runs,
      queued,
      runners: [makeRunner({ task_slots: 4 })],
      nowMs: NOW,
    });
    expect(forOwner.headline).toBe("2 at work · 1 waiting · 1 idle");
    expect(forOwner.pool).toEqual({
      runnerName: "local",
      runtime: "claude",
      runtimeLabel: "Claude Code",
      atWorkTotal: 3,
      atWorkTasks: 2,
      totalLimit: 5,
      taskLimit: 4,
      overLimit: false,
      summary: "3 / 5 at work (2 / 4 Task)",
    });
    expect(forOwner.atWork.map((entry) => [entry.run.id, entry.elapsed, entry.forTask])).toEqual([
      ["r-dev", "3 min", false],
      ["r-task", "30 s", true],
    ]);
    expect(forOwner.queued).toHaveLength(1);
    expect(forOwner.queued[0]).toMatchObject({
      label: "Busy",
      waitingFor: "45 s",
      heldBy: [{ agent_handle: "max", target: "#dev" }],
      busyTarget: "#dev",
    });
    expect(forOwner.idle).toHaveLength(1);
    expect(forOwner.idle[0]!.run.conversation).toBeNull();

    // Non-owner view: runners not loaded, still reports shared occupancy without limits or 403 calls.
    const forMember = buildAgentWorkSnapshot({ agent, runs, queued, nowMs: NOW });
    expect(forMember.pool?.summary).toBe("3 at work (2 Task)");
    expect(forMember.pool?.totalLimit).toBeNull();
  });

  it("makes clear that an agent with only idle Runs holds 0 slots", () => {
    const idleOnly = buildAgentWorkSnapshot({
      agent,
      runs: [makeRun({ id: "r-idle", agent_handle: "max", status: "idle" })],
      nowMs: NOW,
    });
    expect(idleOnly.headline).toBe("1 idle · 0 slots used");

    const completelyQuiet = buildAgentWorkSnapshot({ agent, runs: [], nowMs: NOW });
    expect(completelyQuiet.headline).toBe("Idle");
  });
});
