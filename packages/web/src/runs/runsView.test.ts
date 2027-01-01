import { describe, expect, it } from "vitest";

import {
  formatWakeWait,
  type BackgroundProcessesResponse,
  type CredentialLimitDto,
  type QueuedWakeDto,
  type RunDto,
  type TaskDto,
  type TaskModelDto,
} from "@pier/shared/protocol";

import {
  buildRunsPageModel,
  CLOSED_RUN_PANELS,
  describeAtWorkRunActivity,
  hasOpenRunPanel,
  isHardBlockedWakeReason,
  resolveWakeHolders,
  runStepForKey,
  slotWaitLead,
  stepRunRowId,
  summarizeLimitHeadline,
  updateRunPanelState,
  visibleNavigableRunIds,
} from "./runsView.ts";

const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");
const isoAgo = (minutes: number): string => new Date(NOW_MS - minutes * 60_000).toISOString();
const isoAhead = (minutes: number): string => new Date(NOW_MS + minutes * 60_000).toISOString();
const formatIso = (iso: string): string => iso.slice(11, 16) + " UTC";

function makeRun(overrides: Partial<RunDto> & Pick<RunDto, "id" | "agent_handle" | "status">): RunDto {
  return {
    runner_id: "runner-mini",
    runner_name: "studio-mini",
    runtime: "claude",
    for_task: false,
    conversation: { id: `conv-${overrides.id}`, kind: "channel", name: "dev", target: "#dev" },
    started_at: isoAgo(10),
    side_question: { available: true },
    activity: null,
    last_activity_at: null,
    ...overrides,
  };
}

function makeWake(
  overrides: Partial<QueuedWakeDto> & Pick<QueuedWakeDto, "agent_handle" | "reason">,
): QueuedWakeDto {
  return {
    runner_id: "runner-mini",
    runner_name: "studio-mini",
    runtime: "claude",
    for_task: true,
    conversation: { id: `conv-${overrides.agent_handle}`, kind: "task", name: null, target: "T-100" },
    since: isoAgo(5),
    until: null,
    held_by: [],
    ...overrides,
  };
}

function offline(handle: string, minutes: number, fields: Partial<QueuedWakeDto> = {}): QueuedWakeDto {
  return makeWake({ agent_handle: handle, reason: "runner_offline", since: isoAgo(minutes), ...fields });
}

function makeLimit(overrides: Partial<CredentialLimitDto> = {}): CredentialLimitDto {
  return {
    runner_id: "runner-local",
    runner_name: "local",
    runtime: "codex",
    failure: "quota",
    limit_type: "five_hour",
    reason: "Quota reached for five_hour window.",
    reset_reported: true,
    until: isoAhead(30),
    since: isoAgo(15),
    ...overrides,
  };
}

function makeTask(ref: string, title: string, conversationId = `conv-${ref}`): Pick<TaskDto, "ref" | "title" | "workroom_conversation_id"> {
  return { ref, title, workroom_conversation_id: conversationId };
}

function taskRun(ref: string, model: TaskModelDto): RunDto {
  return makeRun({
    id: ref, agent_handle: "sam", status: "running", for_task: true, runtime: model.runtime, model,
    conversation: { id: `conv-${ref}`, kind: "task", name: null, target: ref },
  });
}

describe("runsView priority and partitioning (T-167)", () => {
  it("omits headerAtWorkLabel and empty state while /api/runs is loading or failed", () => {
    const model = buildRunsPageModel({
      runsResponse: undefined,
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(model.headerAtWorkLabel).toBeNull();
    expect(model.showEmptyState).toBe(false);
  });

  it("keeps each Run's model beside its own Task when one agent works on two Tasks", () => {
    const codex = { runtime: "codex", name: "codex-gpt-6.3-astra-xhigh", effort: "xhigh" };
    const opus = { runtime: "claude", name: "claude-opus-5.6-high", effort: "high" };
    const openTasks = [{ ...makeTask("T-1", "First"), model: opus }, makeTask("T-2", "Second")];
    const { atWork } = buildRunsPageModel({
      runsResponse: { runs: [taskRun("T-2", opus), taskRun("T-1", codex)] }, openTasks, nowMs: NOW_MS, formatAt: formatIso,
    });
    expect(Object.fromEntries(atWork.map(({ run, taskTitle }) => [taskTitle, run.model]))).toEqual({ First: codex, Second: opus });
  });

  it("distinguishes runtime-reported reset times from Pier retry estimates in limit headlines", () => {
    const reportedQuota = makeLimit({ reset_reported: true, until: "2026-12-09T12:45:00.000Z" });
    expect(summarizeLimitHeadline(reportedQuota, formatIso)).toBe(
      "Codex on local · Usage limit (five_hour) · resets at 12:45 UTC",
    );

    const estimatedQuota = makeLimit({
      runtime: "claude",
      runner_name: "mini",
      limit_type: null,
      reset_reported: false,
      until: "2026-12-09T12:15:00.000Z",
    });
    expect(summarizeLimitHeadline(estimatedQuota, formatIso)).toBe(
      "Claude Code on mini · Usage limit · Pier tries again after 12:15 UTC",
    );

    const rateLimited = makeLimit({
      failure: "rate_limited",
      reset_reported: false,
      until: "2026-12-09T12:02:00.000Z",
    });
    expect(summarizeLimitHeadline(rateLimited, formatIso)).toBe(
      "Codex on local · Rate limited · Pier tries again after 12:02 UTC",
    );
  });

  it("partitions hard-blocked wakes ahead of active Runs and normal slot/busy wakes after, with each wake appearing once", () => {
    const holderA = makeRun({
      id: "11111111-0000-4000-8000-000000000001",
      agent_handle: "sam",
      status: "running",
      for_task: true,
      conversation: { id: "conv-T-165", kind: "task", name: null, target: "T-165" },
    });
    const holderB = makeRun({
      id: "22222222-0000-4000-8000-000000000002",
      agent_handle: "max",
      status: "running",
      conversation: null,
    });

    const limit = makeLimit({
      runner_id: "runner-local",
      runner_name: "local",
      runtime: "codex",
      reset_reported: false,
      until: "2026-12-09T12:40:00.000Z",
    });

    const wakes: QueuedWakeDto[] = [
      makeWake({
        agent_handle: "linus",
        reason: "no_task_slot",
        since: isoAgo(6),
        held_by: [holderA.id, holderB.id],
        conversation: { id: "conv-T-169", kind: "task", name: null, target: "T-169" },
      }),
      makeWake({
        agent_handle: "v50",
        runner_id: "runner-local",
        runner_name: "local",
        runtime: "codex",
        reason: "usage_limit",
        since: isoAgo(18),
        conversation: { id: "conv-T-166", kind: "task", name: null, target: "T-166" },
      }),
      makeWake({
        agent_handle: "bighead",
        reason: "busy",
        for_task: false,
        since: isoAgo(2),
        held_by: [holderA.id],
        conversation: { id: "conv-dev-192", kind: "thread", name: null, target: "#dev:192" },
      }),
      makeWake({
        agent_handle: "newbot",
        runner_id: null,
        runner_name: null,
        runtime: null,
        reason: "no_runner",
        since: isoAgo(25),
        conversation: { id: "conv-T-170", kind: "task", name: null, target: "T-170" },
      }),
      makeWake({
        agent_handle: "flame",
        reason: "backoff",
        since: isoAgo(11),
        until: "2026-12-09T12:12:00.000Z",
        conversation: { id: "conv-T-168", kind: "task", name: null, target: "T-168" },
      }),
    ];

    const model = buildRunsPageModel({
      runsResponse: { runs: [holderA, holderB], limits: [limit], queued: wakes },
      openTasks: [
        makeTask("T-166", "Verify local daemon launchd plist"),
        makeTask("T-168", "Fix flaky processSweep timeout"),
        makeTask("T-169", "Backfill billing view currency tags"),
        makeTask("T-170", "Configure staging webhook"),
      ],
      nowMs: NOW_MS,
      formatAt: formatIso,
    });

    expect(isHardBlockedWakeReason("no_runner")).toBe(true);
    expect(isHardBlockedWakeReason("runner_offline")).toBe(true);
    expect(isHardBlockedWakeReason("runner_paused")).toBe(true);
    expect(isHardBlockedWakeReason("backoff")).toBe(true);
    expect(isHardBlockedWakeReason("usage_limit")).toBe(true);
    expect(isHardBlockedWakeReason("no_slot")).toBe(false);
    expect(isHardBlockedWakeReason("no_task_slot")).toBe(false);
    expect(isHardBlockedWakeReason("busy")).toBe(false);

    // Hard-blocked items ordered oldest-waiting first, each with exact retry/reason and Task title.
    expect(model.blockedWakes.map((item) => [item.wake.agent_handle, item.chipTone, item.taskTitle])).toEqual([
      ["newbot", "amber", "Configure staging webhook"],
      ["v50", "amber", "Verify local daemon launchd plist"],
      ["flame", "amber", "Fix flaky processSweep timeout"],
    ]);
    expect(model.blockedWakes[1]?.reasonText).toBe(
      "its account waits for a usage limit (five_hour); Pier tries again after 12:40 UTC",
    );
    expect(model.blockedWakes[2]?.reasonText).toBe("its last Run here failed; it is tried again at 12:12 UTC");

    // Normal concurrency waits ordered oldest-waiting first, preserving slot holders and busy target.
    expect(model.slotWakes.map((item) => [item.wake.agent_handle, item.chipTone])).toEqual([
      ["linus", "neutral"],
      ["bighead", "neutral"],
    ]);
    const slotItem = model.slotWakes[0]!;
    const reconstructedSlotText = `${slotWaitLead(slotItem.wake)} (at work: ${slotItem.holders
      .map((h) => `@${h.agentHandle} in ${h.target ?? "a conversation you cannot see"}`)
      .join(", ")})`;
    expect(reconstructedSlotText).toBe(
      formatWakeWait(
        slotItem.wake,
        resolveWakeHolders(slotItem.wake, [holderA, holderB]).map((h) => ({
          agent_handle: h.agentHandle,
          target: h.target,
        })),
        formatIso,
      ),
    );
    expect(model.slotWakes[1]?.busyTarget).toBe("T-165");

    // Every input wake appears in exactly one bucket.
    const allHandles = [...model.blockedWakes, ...model.slotWakes].map((item) => item.wake.agent_handle);
    expect(allHandles).toHaveLength(wakes.length);
  });

  it("names the Claude account a wake waits for (T-2323)", () => {
    const limits = [makeLimit({ runtime: "claude" }), makeLimit({ runtime: "claude", account: "team", limit_type: null, until: isoAhead(60) })];
    const queued = [
      makeWake({ agent_handle: "wren", runner_id: "runner-local", runner_name: "local", runtime: "claude", reason: "usage_limit", since: isoAgo(3), account: "team" }),
      makeWake({ agent_handle: "ada", runner_id: "runner-local", runner_name: "local", runtime: "claude", reason: "usage_limit", since: isoAgo(2) }),
    ];
    const model = buildRunsPageModel({ runsResponse: { runs: [], limits, queued }, nowMs: NOW_MS, formatAt: formatIso });
    expect(model.blockedWakes.map((item) => item.reasonText)).toEqual([
      'its Claude account "team" waits for a usage limit; resets at 13:00 UTC',
      "its account waits for a usage limit (five_hour); resets at 12:30 UTC",
    ]);
    // Each is a row of its own: what is open of one stays with it when the other ends.
    expect(new Set(model.limits.map((item) => item.key)).size).toBe(2);
    expect(model.limits.map((item) => item.name)).toEqual(["Claude Code (Own sign-in)", "Claude Code (team)"]);
    expect(model.limits.map((item) => item.headline)).toEqual([
      "Claude Code on local (Own sign-in) · Usage limit (five_hour) · resets at 12:30 UTC",
      "Claude Code on local (team) · Usage limit · resets at 13:00 UTC",
    ]);
    const alone = buildRunsPageModel({ runsResponse: { runs: [], limits: limits.slice(0, 1) }, nowMs: NOW_MS, formatAt: formatIso });
    expect(alone.limits.map((item) => [item.key, item.name])).toEqual([[model.limits[0]!.key, "Claude Code"]]);
  });

  it("keeps an account whose usage is still to be read out of Blocked, and tells the account a Run is on (T-2377)", () => {
    const at = { runner_id: "runner-local", runner_name: "local", runtime: "claude", account: "team" } as const;
    const queued = [
      makeWake({ ...at, agent_handle: "wren", reason: "account_unavailable", account_obstacle: "usage_unread", since: isoAgo(3) }),
      makeWake({ ...at, agent_handle: "ada", reason: "account_unavailable", account_obstacle: "usage_unread", until: isoAhead(15), since: isoAgo(2) }),
      makeWake({ ...at, agent_handle: "max", reason: "usage_limit", until: isoAhead(90), since: isoAgo(1) }),
    ];
    const runs = [makeRun({ id: "run-1", agent_handle: "keel", status: "running", account: "team" }), makeRun({ id: "run-2", agent_handle: "sam", status: "running" })];
    const model = buildRunsPageModel({ runsResponse: { runs, limits: [makeLimit({ runtime: "claude", account: "team", until: isoAhead(60) })], queued }, nowMs: NOW_MS, formatAt: formatIso });
    expect(model.slotWakes.map((item) => [item.wake.agent_handle, item.chipLabel, item.chipTone])).toEqual([["wren", "Usage check pending", "neutral"]]);
    expect(model.slotWakes[0]?.reasonText).toBe('Pier needs to check how much usage the Claude account "team" has left');
    expect(model.blockedWakes.map((item) => item.wake.agent_handle)).toEqual(["ada", "max"]);
    // Of two times the later counts: its week is used up as well as the five hours Claude Code reported.
    expect(model.blockedWakes[1]?.reasonText).toBe('its Claude account "team" waits for a usage limit until 13:30 UTC');
    expect(model.atWork.map((item) => item.runtimeLabel)).toEqual(["Claude Code (team)", "Claude Code"]);
  });

  it("groups only offline waits on an identified machine, oldest first, even across runtimes (T-1382)", () => {
    const queued = [
      offline("second", 2, { runtime: "codex", conversation: null }),
      offline("other", 8, { runner_id: "other-mini" }),
      offline("first", 12),
      offline("paused", 7, { reason: "runner_paused", paused_by: "owner" }),
      offline("unnamed", 6, { runner_name: null }),
      offline("missing", 5, { runner_name: null }),
      offline("unknown", 4, { runner_id: null }),
      offline("another", 3, { runner_id: null }),
      offline("newer", 1, { reason: "future_reason" as QueuedWakeDto["reason"] }),
      offline("retry", 9, { reason: "backoff", until: isoAhead(2) }),
      offline("last", 0, { runner_id: "other-mini" }),
    ];
    const model = buildRunsPageModel({ runsResponse: { runs: [], queued }, nowMs: NOW_MS, formatAt: formatIso });

    expect(model.offlineCount).toBe(8);
    expect(model.offlineMachines.map(({ items }) => items.map(({ wake }) => wake.agent_handle))).toEqual([
      ["first", "second"], ["other", "last"], ["unnamed"], ["missing"], ["unknown"], ["another"],
    ]);
    expect(model.offlineMachines[0]?.items[1]?.wake.conversation).toBeNull();
    expect(model.blockedWakes.map(({ chipLabel }) => chipLabel)).toEqual([
      "Retrying after a failure", "Computer paused", "Unknown reason",
    ]);
    expect(model.blockedWakes[1]?.reasonText).toContain("paused by an owner");
    expect(model.slotWakes).toHaveLength(0);
  });

  it("floats quiet and slow-starting Runs above healthy working Runs and folds idle Runs under 'idle'", () => {
    const earlyHealthy = makeRun({
      id: "aaaa0001-0000-4000-8000-000000000001",
      agent_handle: "early",
      status: "running",
      started_at: isoAgo(40),
      activity: "Editing packages/web/src/ui/Runs.tsx",
      last_activity_at: isoAgo(0.3),
    });
    const quietFourMin = makeRun({
      id: "aaaa0002-0000-4000-8000-000000000002",
      agent_handle: "quiet4",
      status: "running",
      started_at: isoAgo(15),
      activity: "Running pnpm test",
      last_activity_at: isoAgo(4),
    });
    const slowStartingSixMin = makeRun({
      id: "aaaa0003-0000-4000-8000-000000000003",
      agent_handle: "slowstart",
      status: "starting",
      started_at: isoAgo(6),
      activity: null,
      last_activity_at: null,
    });
    const freshStarting = makeRun({
      id: "aaaa0004-0000-4000-8000-000000000004",
      agent_handle: "freshstart",
      status: "starting",
      started_at: isoAgo(0.4),
    });
    const oldIdle = makeRun({
      id: "aaaa0005-0000-4000-8000-000000000005",
      agent_handle: "pick",
      status: "idle",
      started_at: isoAgo(180),
    });

    expect(describeAtWorkRunActivity(slowStartingSixMin, NOW_MS)).toMatchObject({
      summary: null,
      age: "starting for 6 min",
      stale: true,
    });
    expect(describeAtWorkRunActivity(freshStarting, NOW_MS)).toBeNull();

    const model = buildRunsPageModel({
      runsResponse: {
        runs: [oldIdle, earlyHealthy, quietFourMin, slowStartingSixMin, freshStarting],
      },
      nowMs: NOW_MS,
      formatAt: formatIso,
    });

    expect(model.headerAtWorkLabel).toBe("4 at work");
    expect(model.atWork.map((item) => item.run.agent_handle)).toEqual([
      "slowstart",
      "quiet4",
      "early",
      "freshstart",
    ]);
    expect(model.idle.map((item) => [item.run.agent_handle, item.statusLabel])).toEqual([["pick", "idle"]]);
  });

  it("handles empty, queue-only, idle-only, background-only, and hidden-conversation states cleanly", () => {
    const empty = buildRunsPageModel({
      runsResponse: { runs: [], limits: [], queued: [] },
      processes: [],
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(empty.headerAtWorkLabel).toBe("0 at work");
    expect(empty.showEmptyState).toBe(true);

    // Models of a discussion or review are no agents: counted apart, and the page is not empty.
    const reviewOnly = buildRunsPageModel({
      runsResponse: {
        runs: [],
        queued: [],
        panels: [
          {
            id: "panel-run-1",
            panel_id: "panel-1",
            kind: "review",
            trigger: "manual",
            runtime: "codex",
            model: null,
            runner_id: "runner-1",
            runner_name: "laptop",
            conversation: null,
            task_ref: "T-4",
            started_at: "2026-12-19T10:00:00.000Z",
          },
        ],
      },
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(reviewOnly.headerAtWorkLabel).toBe("0 at work · 1 in reviews");
    expect(reviewOnly.showEmptyState).toBe(false);

    const queueOnly = buildRunsPageModel({
      runsResponse: {
        runs: [],
        queued: [makeWake({ agent_handle: "scout", reason: "runner_offline", conversation: null })],
      },
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(queueOnly.headerAtWorkLabel).toBe("0 at work");
    expect(queueOnly.showEmptyState).toBe(false);
    expect(queueOnly.offlineMachines[0]?.items[0]?.wake.conversation).toBeNull();

    const idleOnly = buildRunsPageModel({
      runsResponse: {
        runs: [
          makeRun({
            id: "bbbb0001-0000-4000-8000-000000000001",
            agent_handle: "pick",
            status: "idle",
            side_question: { available: false, allowed: false, reason: "Not your computer." },
          }),
        ],
      },
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(idleOnly.headerAtWorkLabel).toBe("0 at work");
    expect(idleOnly.showEmptyState).toBe(false);
    expect(idleOnly.idle[0]?.canManage).toBe(false);

    const bgProcess: BackgroundProcessesResponse["processes"][number] = {
      id: "bg-1",
      name: "dev-server",
      agent_handle: "max",
      command: ["pnpm", "dev"],
      cwd: "/tmp/worktree",
      pid: 9999,
      started_at: isoAgo(10),
      log_path: "/tmp/bg.log",
      runner_id: "runner-mini",
      runner_name: "studio-mini",
    };
    const bgOnly = buildRunsPageModel({
      runsResponse: { runs: [] },
      processes: [bgProcess],
      nowMs: NOW_MS,
      formatAt: formatIso,
    });
    expect(bgOnly.showEmptyState).toBe(false);
  });

  it("tracks per-Run open panel state across At work <-> Idle transitions and prunes ended Runs", () => {
    expect(hasOpenRunPanel(undefined)).toBe(false);
    expect(hasOpenRunPanel(CLOSED_RUN_PANELS)).toBe(false);

    const liveIds = new Set(["run-a", "run-b"]);
    let state = updateRunPanelState({}, "run-a", "ask", true, liveIds);
    state = updateRunPanelState(state, "run-b", "details", true, liveIds);
    expect(hasOpenRunPanel(state["run-a"])).toBe(true);
    expect(state["run-a"]).toEqual({ transcript: false, ask: true, details: false });
    expect(state["run-b"]).toEqual({ transcript: false, ask: false, details: true });

    // Closing the last open panel on `run-a` removes its entry; pruning drops `run-b` once it ends.
    state = updateRunPanelState(state, "run-a", "ask", false, new Set(["run-a"]));
    expect(state).toEqual({});
  });

  it("steps across visible Run rows with j/k and ArrowDown/ArrowUp, including expanded Idle rows (T-176)", () => {
    expect(runStepForKey("j")).toBe(1);
    expect(runStepForKey("J")).toBe(1);
    expect(runStepForKey("ArrowDown")).toBe(1);
    expect(runStepForKey("k")).toBe(-1);
    expect(runStepForKey("K")).toBe(-1);
    expect(runStepForKey("ArrowUp")).toBe(-1);
    expect(runStepForKey("Enter")).toBeUndefined();

    const model = buildRunsPageModel({
      runsResponse: {
        runs: [
          makeRun({ id: "run-1", agent_handle: "max", status: "running", started_at: isoAgo(10) }),
          makeRun({ id: "run-2", agent_handle: "qi", status: "running", started_at: isoAgo(5) }),
          makeRun({ id: "run-idle", agent_handle: "pick", status: "idle", started_at: isoAgo(30) }),
        ],
      },
      nowMs: NOW_MS,
      formatAt: formatIso,
    });

    const collapsedIds = visibleNavigableRunIds(model, false);
    expect(collapsedIds).toEqual(["run-1", "run-2"]);
    const expandedIds = visibleNavigableRunIds(model, true);
    expect(expandedIds).toEqual(["run-1", "run-2", "run-idle"]);

    expect(stepRunRowId([], undefined, 1)).toBeUndefined();
    expect(stepRunRowId(collapsedIds, undefined, 1)).toBe("run-1");
    expect(stepRunRowId(collapsedIds, undefined, -1)).toBe("run-2");
    expect(stepRunRowId(collapsedIds, "run-1", -1)).toBe("run-1");
    expect(stepRunRowId(collapsedIds, "run-1", 1)).toBe("run-2");
    expect(stepRunRowId(collapsedIds, "run-2", 1)).toBe("run-2");
    expect(stepRunRowId(expandedIds, "run-2", 1)).toBe("run-idle");
    expect(stepRunRowId(expandedIds, "run-gone", 1)).toBe("run-1");
  });
});
