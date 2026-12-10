import { describe, expect, it } from "vitest";

import type { ActorDto, AgentDetailsResponse, QueuedWakeDto, RunDto } from "@pier/shared/protocol";

import {
  buildFingerCardViewModel,
  describeFingerDuty,
  fingerTriggerTitle,
  formatCompactElapsed,
  formatFingerRole,
  formatFingerRuntime,
  hasTimedFingerState,
} from "./fingerCard.ts";

const ME = {
  id: "human-1",
  handle: "marlow",
  kind: "human" as const,
  role: "owner" as const,
  avatar_seed: null,
};

function makeRun(overrides: Partial<RunDto> = {}): RunDto {
  return {
    id: "run-1",
    agent_handle: "qi",
    runner_id: "runner-1",
    runner_name: "mini",
    runtime: "claude",
    for_task: true,
    status: "running",
    conversation: { id: "conv-1", kind: "task", name: null, target: "T-174" },
    started_at: "2026-12-09T16:56:00.000Z",
    side_question: { available: false, allowed: false, reason: "n/a" },
    ...overrides,
  };
}

function makeQueued(overrides: Partial<QueuedWakeDto> = {}): QueuedWakeDto {
  return {
    agent_handle: "qi",
    runner_id: "runner-1",
    runner_name: "mini",
    runtime: "claude",
    for_task: true,
    conversation: { id: "conv-1", kind: "task", name: null, target: "T-174" },
    reason: "no_task_slot",
    since: "2026-12-09T16:57:00.000Z",
    until: null,
    held_by: ["run-other"],
    ...overrides,
  };
}

describe("fingerCard formatting helpers", () => {
  it("formats compact elapsed durations across seconds, minutes, hours, and days", () => {
    const base = Date.parse("2026-12-09T17:00:00.000Z");
    expect(formatCompactElapsed("2026-12-09T16:59:48.000Z", base)).toBe("12s");
    expect(formatCompactElapsed("2026-12-09T16:56:00.000Z", base)).toBe("4m");
    expect(formatCompactElapsed("2026-12-09T15:00:00.000Z", base)).toBe("2h");
    expect(formatCompactElapsed("2026-12-09T14:45:00.000Z", base)).toBe("2h 15m");
    expect(formatCompactElapsed("2026-12-08T17:00:00.000Z", base)).toBe("1d");
    expect(formatCompactElapsed("2026-12-07T13:00:00.000Z", base)).toBe("2d 4h");
    expect(formatCompactElapsed("2026-12-09T17:05:00.000Z", base)).toBe("0s");
    expect(formatCompactElapsed("not-a-date", base)).toBe("");
  });

  it("formats actor roles for humans and agents", () => {
    expect(formatFingerRole("human", "owner")).toBe("owner");
    expect(formatFingerRole("human", "admin")).toBe("admin");
    expect(formatFingerRole("human", "member")).toBe("member");
    expect(formatFingerRole("human", undefined)).toBe("member");
    expect(formatFingerRole("agent", "admin")).toBe("admin agent");
    expect(formatFingerRole("agent", "member")).toBe("agent");
    expect(formatFingerRole("agent", undefined)).toBe("agent");
  });

  it("formats runtime, model, and effort concisely", () => {
    expect(formatFingerRuntime(null, null, null)).toBeNull();
    expect(formatFingerRuntime("claude", null, null)).toBe("Claude Code");
    expect(formatFingerRuntime("codex", "gpt-5.4", null)).toBe("Codex · gpt-5.4");
    expect(formatFingerRuntime("antigravity", "gemini-3-pro", "high")).toBe("Antigravity · gemini-3-pro (high)");
    expect(formatFingerRuntime("claude", null, "medium")).toBe("Claude Code · default (medium)");
    expect(formatFingerRuntime("custom-harness", "model-x", null)).toBe("custom-harness · model-x");
  });

  it("formats trigger tooltip titles without repeating matching handles", () => {
    expect(fingerTriggerTitle({ handle: "tibo", display_name: "Tibo Reviewer" })).toBe("Inspect Tibo Reviewer (@tibo)");
    expect(fingerTriggerTitle({ handle: "qi", display_name: "qi" })).toBe("Inspect @qi");
    expect(fingerTriggerTitle({ handle: "qi", display_name: "QI" })).toBe("Inspect @qi");
    expect(fingerTriggerTitle({ handle: "qi" })).toBe("Inspect @qi");
  });
});

describe("describeFingerDuty", () => {
  const nowMs = Date.parse("2026-12-09T17:00:00.000Z");

  it("reports active Task, channel, thread, DM, and private Runs with elapsed time and overflow count", () => {
    expect(describeFingerDuty({ handle: "qi", runs: [makeRun()], nowMs })).toEqual({
      tone: "working",
      label: "Working on T-174 · 4m",
      prefix: "Working on ",
      target: "T-174",
      targetHref: "#/t/T-174",
      suffix: " · 4m",
    });

    expect(
      describeFingerDuty({
        handle: "qi",
        runs: [
          makeRun({
            id: "run-2",
            status: "starting",
            started_at: "2026-12-09T16:59:50.000Z",
            conversation: { id: "conv-2", kind: "channel", name: "dev", target: "#dev" },
          }),
          makeRun({
            id: "run-3",
            status: "running",
            started_at: "2026-12-09T16:56:00.000Z",
            conversation: { id: "conv-3", kind: "doc", name: null, target: "D-9" },
          }),
        ],
        nowMs,
      }),
    ).toEqual({
      tone: "working",
      label: "Working on D-9 · 4m (+1 more)",
      prefix: "Working on ",
      target: "D-9",
      targetHref: "#/d/D-9",
      suffix: " · 4m (+1 more)",
    });

    expect(
      describeFingerDuty({
        handle: "qi",
        runs: [
          makeRun({
            for_task: false,
            conversation: { id: "conv-dm", kind: "dm", name: null, target: "@marlow" },
          }),
        ],
        nowMs,
      }),
    ).toMatchObject({
      tone: "working",
      label: "Working with @marlow · 4m",
      targetHref: "#/dm/marlow",
    });

    expect(
      describeFingerDuty({
        handle: "qi",
        runs: [makeRun({ for_task: true, conversation: null })],
        nowMs,
      }),
    ).toEqual({
      tone: "working",
      label: "Working on a private task · 4m",
    });
  });

  it("falls back to paused, usage limit, queued wait, and idle when no Run is actively working", () => {
    expect(
      describeFingerDuty({
        handle: "qi",
        runs: [makeRun({ status: "idle" })],
        nowMs,
      }),
    ).toEqual({ tone: "idle", label: "Idle" });

    expect(
      describeFingerDuty({
        handle: "qi",
        wakePausedUntil: "2026-12-09T17:10:00.000Z",
        nowMs,
      }),
    ).toEqual({ tone: "waiting", label: "Paused" });

    expect(
      describeFingerDuty({
        handle: "qi",
        usageLimit: {
          runner_id: "runner-1",
          runner_name: "mini",
          runtime: "claude",
          failure: "rate_limited",
          limit_type: null,
          reason: "Too many requests",
          reset_reported: true,
          until: "2026-12-09T17:05:00.000Z",
          since: "2026-12-09T16:59:00.000Z",
        },
        nowMs,
      }),
    ).toEqual({ tone: "waiting", label: "Rate limited" });

    expect(
      describeFingerDuty({
        handle: "qi",
        queued: [makeQueued()],
        nowMs,
      }),
    ).toEqual({ tone: "waiting", label: "Waiting · 3m" });
  });
});

describe("buildFingerCardViewModel", () => {
  const nowMs = Date.parse("2026-12-09T17:00:00.000Z");

  it("builds an agent view-model with host, runtime/model, live duty, .plan, and quick links", () => {
    const actor: ActorDto = {
      id: "agent-1",
      handle: "qi",
      kind: "agent",
      display_name: "Qi",
      description: "Frontend craft and design systems.",
      runtime: "antigravity",
      role: "admin",
      avatar_seed: "harbour-cat",
    };
    const agentDetails: AgentDetailsResponse["agent"] = {
      ...actor,
      model: "gemini-3-pro",
      effort: "high",
      runner_name: "mini",
      created_at: "2026-12-06T00:00:00.000Z",
      wake_paused_until: null,
      usage_limit: null,
    };

    const vm = buildFingerCardViewModel({
      handle: "QI",
      actor,
      me: ME,
      runs: [makeRun({ agent_handle: "qi", runtime: "antigravity" })],
      agentDetails,
      nowMs,
    });

    expect(vm).toEqual({
      handle: "qi",
      displayName: "Qi",
      hasDistinctDisplayName: false,
      kind: "agent",
      isAgent: true,
      isSelf: false,
      avatarSeed: "harbour-cat",
      roleLabel: "admin agent",
      host: "mini",
      hostPending: false,
      hostUnavailable: false,
      runtimeId: "antigravity",
      runtimeLabel: "Antigravity · gemini-3-pro (high)",
      runtimePending: false,
      runtimeUnavailable: false,
      duty: {
        tone: "working",
        label: "Working on T-174 · 4m",
        prefix: "Working on ",
        target: "T-174",
        targetHref: "#/t/T-174",
        suffix: " · 4m",
      },
      plan: "Frontend craft and design systems.",
      dmHref: "#/dm/qi",
      dmTitle: "Direct message @qi",
      agentDetailsHref: "#/dm/qi?details=1",
      hasLiveElapsed: true,
    });
  });

  it("handles loading and error fallbacks gracefully while agent details fetch", () => {
    const actor: ActorDto = {
      id: "agent-2",
      handle: "sam",
      kind: "agent",
      display_name: "Sam Builder",
      description: null,
      runtime: "codex",
      role: "member",
    };

    const loadingVm = buildFingerCardViewModel({
      handle: "sam",
      actor,
      me: ME,
      loadingAgentDetails: true,
      nowMs,
    });
    expect(loadingVm.host).toBeNull();
    expect(loadingVm.hostPending).toBe(true);
    expect(loadingVm.hostUnavailable).toBe(false);
    expect(loadingVm.runtimeLabel).toBe("Codex");
    expect(loadingVm.runtimePending).toBe(false);
    expect(loadingVm.duty).toEqual({ tone: "idle", label: "Idle" });
    expect(loadingVm.plan).toBeNull();

    const failedVm = buildFingerCardViewModel({
      handle: "sam",
      actor,
      me: ME,
      agentDetailsFailed: true,
      nowMs,
    });
    expect(failedVm.hostPending).toBe(false);
    expect(failedVm.hostUnavailable).toBe(true);
  });

  it("marks agents with wake pauses or usage limits as timed state so duty refreshes on expiry", () => {
    expect(hasTimedFingerState({ isAgent: false, handle: "alice", wakePausedUntil: "2026-12-09T17:10:00.000Z" })).toBe(
      false,
    );
    expect(hasTimedFingerState({ isAgent: true, handle: "qi" })).toBe(false);
    expect(
      hasTimedFingerState({
        isAgent: true,
        handle: "qi",
        wakePausedUntil: "2026-12-09T17:10:00.000Z",
      }),
    ).toBe(true);
    expect(
      hasTimedFingerState({
        isAgent: true,
        handle: "qi",
        usageLimit: {
          runner_id: "runner-1",
          runner_name: "mini",
          runtime: "claude",
          failure: "rate_limited",
          limit_type: null,
          reason: "Too many requests",
          reset_reported: true,
          until: "2026-12-09T17:05:00.000Z",
          since: "2026-12-09T16:59:00.000Z",
        },
      }),
    ).toBe(true);

    const pausedActor: ActorDto = {
      id: "agent-3",
      handle: "qi",
      kind: "agent",
      display_name: "Qi",
      description: null,
      runtime: "claude",
      role: "member",
    };
    const pausedDetails: AgentDetailsResponse["agent"] = {
      ...pausedActor,
      model: null,
      effort: null,
      runner_name: "mini",
      created_at: "2026-12-06T00:00:00.000Z",
      wake_paused_until: "2026-12-09T17:10:00.000Z",
      usage_limit: null,
    };
    const pausedVm = buildFingerCardViewModel({
      handle: "qi",
      actor: pausedActor,
      me: ME,
      agentDetails: pausedDetails,
      nowMs,
    });
    expect(pausedVm.duty).toEqual({ tone: "waiting", label: "Paused" });
    expect(pausedVm.hasLiveElapsed).toBe(true);
  });

  it("builds compact human and self cards without agent-only fields", () => {
    const colleague: ActorDto = {
      id: "human-2",
      handle: "alice",
      kind: "human",
      display_name: "Alice Chen",
      description: null,
      runtime: null,
      role: "member",
    };

    const colleagueVm = buildFingerCardViewModel({
      handle: "alice",
      actor: colleague,
      me: ME,
      nowMs,
    });
    expect(colleagueVm.isAgent).toBe(false);
    expect(colleagueVm.isSelf).toBe(false);
    expect(colleagueVm.hasDistinctDisplayName).toBe(true);
    expect(colleagueVm.roleLabel).toBe("member");
    expect(colleagueVm.host).toBeNull();
    expect(colleagueVm.duty).toBeNull();
    expect(colleagueVm.plan).toBeUndefined();
    expect(colleagueVm.dmHref).toBe("#/dm/alice");
    expect(colleagueVm.dmTitle).toBe("Direct message Alice Chen (@alice)");
    expect(colleagueVm.agentDetailsHref).toBeNull();

    const selfVm = buildFingerCardViewModel({
      handle: "MARLOW",
      me: ME,
      fallbackDisplayName: "Ann Tam",
      nowMs,
    });
    expect(selfVm.isSelf).toBe(true);
    expect(selfVm.roleLabel).toBe("owner");
    expect(selfVm.dmHref).toBeNull();
    expect(selfVm.agentDetailsHref).toBeNull();
  });
});
