import { describe, expect, it } from "vitest";

import type {
  ActorDto,
  CredentialLimitDto,
  ManagedAgentDto,
  QueuedWakeDto,
  RunDto,
  RunnerDto,
  UsageValue,
  WorkspaceUsageResponse,
} from "@pier/shared/protocol";

import type { ChannelWithAttention } from "../channels/channelDetails.ts";
import { buildComputerRuntimeSlots } from "../runs/slots.ts";
import {
  buildAgentsSectionSummary,
  buildChannelsSectionSummary,
  buildComputersSectionSummary,
  buildManagedAgentViews,
  computerFilterValue,
  DEFAULT_AGENT_LIST_FILTER,
  DEFAULT_CHANNEL_LIST_FILTER,
  describeComputerStatus,
  drainWaitingFor,
  filterManagedAgents,
  filterManagedChannels,
  formatManageUsageSummary,
  NO_COMPUTER_FILTER,
  NO_RUNTIME_FILTER,
  normalizePairCode,
  runtimeFilterValue,
  shortBuildSha,
  suggestedName,
  summarizeComputerSlotGroups,
} from "./manageView.ts";

const NOW_ISO = "2026-12-08T18:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

const completeVal = (value: number): UsageValue => ({ value, status: "complete" });
const fmtHhMm = (iso: string): string => iso.slice(11, 16);

function makeRunner(overrides: Partial<RunnerDto> & { id: string; name: string }): RunnerDto {
  return {
    online: true,
    connected_at: "2026-12-08T12:00:00.000Z",
    created_at: "2026-12-01T00:00:00.000Z",
    agents: [],
    runtimes: null,
    version: "0.2.0",
    build_sha: "ec4c050b581234567890",
    speaks: true,
    pause: null,
    accepts_work: true,
    task_slots: 4,
    machine: { memory: null, disk: null },
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunDto> & { id: string; agent_handle: string }): RunDto {
  return {
    runner_id: "runner-mini",
    runner_name: "mini",
    runtime: "claude",
    for_task: true,
    status: "running",
    conversation: { id: "conv-t136", kind: "task", name: null, target: "T-136" },
    started_at: "2026-12-08T17:50:00.000Z",
    side_question: { available: false, allowed: true, reason: "Not idle" },
    ...overrides,
  };
}

describe("manageView helpers", () => {
  it("normalizes pairing codes, suggests clean runner names, and truncates build SHAs", () => {
    expect(normalizePairCode(" abcd-ef12 ")).toBe("ABCDEF12");
    expect(suggestedName("Marlows-MacBook-Air.local")).toBe("marlows-macbook-air");
    expect(suggestedName("__My Machine (2026)__")).toBe("my-machine-2026");
    expect(shortBuildSha("ec4c050b58abcdef")).toBe("ec4c050");
    expect(shortBuildSha("   ")).toBeNull();
    expect(shortBuildSha(null)).toBeNull();
  });

  it("describes computer connectivity, protocol mismatch, pause, draining, and offline states", () => {
    expect(describeComputerStatus(makeRunner({ id: "r1", name: "mini" }), fmtHhMm)).toEqual({
      label: "Online",
      tone: "emerald",
      dotTone: "emerald",
      detail: "Connected and accepting work",
      shortSha: "ec4c050",
    });

    expect(
      describeComputerStatus(
        makeRunner({
          id: "r2",
          name: "old",
          speaks: false,
          accepts_work: false,
        }),
        fmtHhMm,
      ),
    ).toMatchObject({
      label: "Needs upgrade",
      tone: "amber",
      dotTone: "amber",
    });

    expect(
      describeComputerStatus(
        makeRunner({
          id: "r3",
          name: "paused",
          accepts_work: false,
          pause: { id: "owner-1", by: "owner", reason: "Maintenance", since: "2026-12-08T17:30:00.000Z" },
        }),
        fmtHhMm,
      ),
    ).toMatchObject({
      label: "Paused",
      tone: "amber",
      detail: "Paused since 17:30",
    });

    expect(
      describeComputerStatus(
        makeRunner({
          id: "r4",
          name: "draining",
          accepts_work: false,
        }),
        fmtHhMm,
      ),
    ).toMatchObject({
      label: "Draining",
      tone: "amber",
    });

    expect(
      describeComputerStatus(
        makeRunner({
          id: "r5",
          name: "offline",
          online: false,
          accepts_work: false,
          connected_at: "2026-12-08T09:15:00.000Z",
        }),
        fmtHhMm,
      ),
    ).toMatchObject({
      label: "Offline",
      tone: "neutral",
      dotTone: "muted",
      detail: "Last connected 09:15",
    });

    expect(
      describeComputerStatus(
        makeRunner({
          id: "r6",
          name: "fresh",
          online: false,
          accepts_work: false,
          connected_at: null,
        }),
        fmtHhMm,
      ),
    ).toMatchObject({
      label: "Never connected",
      tone: "neutral",
      detail: "Waiting for its daemon to connect",
    });
  });

  it("formats the compact 14-day Token usage link summary across complete, partial, unknown, and empty states", () => {
    const baseUsage: WorkspaceUsageResponse = {
      period: "14d",
      time_zone: "UTC",
      since: "2026-11-25T00:00:00.000Z",
      until: "2026-12-09T00:00:00.000Z",
      estimate: { basis: "api_list_price", current_price_version: "2026-12", cache_write_rate: "shortest" },
      total: {
        runs: 42,
        tokens: {
          input: completeVal(1_200_000),
          input_new: completeVal(200_000),
          cache_read: completeVal(900_000),
          cache_write: completeVal(100_000),
          output: completeVal(300_000),
        },
        cost: { usd: 14.5, status: "complete" },
      },
      days: [],
      by_model: [],
      by_agent: [],
      by_runtime: [],
      by_computer: [],
    };

    expect(formatManageUsageSummary(undefined)).toBe("Last 14 days");
    expect(formatManageUsageSummary(baseUsage)).toBe("1.5M in 14 days");
    expect(
      formatManageUsageSummary({
        ...baseUsage,
        total: {
          ...baseUsage.total,
          tokens: {
            ...baseUsage.total.tokens,
            input: { value: 1_200_000, status: "partial" },
          },
        },
      }),
    ).toBe("1.5M in 14 days (partial)");
    expect(
      formatManageUsageSummary({
        ...baseUsage,
        total: {
          runs: 3,
          tokens: {
            input: { value: null, status: "unknown" },
            input_new: { value: null, status: "unknown" },
            cache_read: { value: null, status: "unknown" },
            cache_write: { value: null, status: "unknown" },
            output: { value: null, status: "unknown" },
          },
          cost: { usd: null, status: "unknown" },
        },
      }),
    ).toBe("— in 14 days");
    expect(
      formatManageUsageSummary({
        ...baseUsage,
        total: {
          runs: 0,
          tokens: {
            input: completeVal(0),
            input_new: completeVal(0),
            cache_read: completeVal(0),
            cache_write: completeVal(0),
            output: completeVal(0),
          },
          cost: { usd: 0, status: "complete" },
        },
      }),
    ).toBe("No Runs in 14 days");
  });

  it("summarizes computers header pulse, bubbled computer slot alerts, and agent/channel section headers", () => {
    const runners: readonly RunnerDto[] = [
      makeRunner({ id: "runner-mini", name: "mini", task_slots: 1, agents: ["max", "pick"] }),
      makeRunner({
        id: "runner-local",
        name: "local",
        agents: ["v50"],
        accepts_work: false,
        pause: { id: "upgrade-1", by: "upgrade", reason: "", since: "2026-12-08T17:40:00.000Z" },
      }),
      makeRunner({ id: "runner-off", name: "off", online: false, accepts_work: false }),
    ];
    const agents: readonly ManagedAgentDto[] = [
      { handle: "max", runtime: "antigravity", model: "gemini-4-carbon", effort: "high", runner_name: "mini", runner_id: "runner-mini", channels: ["general"], role: "member" },
      { handle: "pick", runtime: "claude", model: "claude-opus-4-6", effort: null, runner_name: "mini", runner_id: "runner-mini", channels: ["general"], role: "admin" },
      { handle: "v50", runtime: "codex", model: null, effort: null, runner_name: "local", runner_id: "runner-local", channels: ["dev"], role: "member" },
    ];
    const runs: readonly RunDto[] = [
      makeRun({ id: "run-1", agent_handle: "max", runtime: "antigravity", for_task: true }),
      makeRun({ id: "run-2", agent_handle: "max", runtime: "antigravity", for_task: true }),
    ];
    const queued: readonly QueuedWakeDto[] = [
      {
        agent_handle: "v50",
        runner_id: "runner-local",
        runner_name: "local",
        runtime: "codex",
        for_task: false,
        conversation: { id: "c2", kind: "channel", name: "dev", target: "#dev" },
        reason: "no_slot",
        since: "2026-12-08T17:58:00.000Z",
        until: null,
        held_by: [],
      },
    ];
    const limits: readonly CredentialLimitDto[] = [
      {
        runner_id: "runner-mini",
        runner_name: "mini",
        runtime: "claude",
        failure: "rate_limited",
        limit_type: null,
        reason: "429",
        reset_reported: false,
        until: "2026-12-08T18:10:00.000Z",
        since: "2026-12-08T17:59:00.000Z",
      },
    ];

    expect(buildComputersSectionSummary({ runners, runs, queued })).toEqual({
      alertNotes: ["1 paused", "1 offline"],
      activityNotes: ["2 at work", "1 waiting"],
      waitingNote: "1 waiting",
    });
    expect(
      buildComputersSectionSummary({
        runners: [makeRunner({ id: "runner-drain", name: "drain", accepts_work: false })],
        runs: [],
        queued: [],
      }),
    ).toEqual({
      alertNotes: ["1 draining"],
      activityNotes: [],
      waitingNote: null,
    });
    expect(buildComputersSectionSummary({ runners: [], runs: [], queued: [] })).toEqual({
      alertNotes: [],
      activityNotes: [],
      waitingNote: null,
    });

    const miniGroups = buildComputerRuntimeSlots({
      runner: runners[0]!,
      agents,
      runs,
      queued,
      limits,
      nowMs: NOW_MS,
    });
    const miniSummary = summarizeComputerSlotGroups(miniGroups);
    expect(miniSummary.atWorkCount).toBe(2);
    expect(miniSummary.queuedCount).toBe(0);
    expect(miniSummary.overCap).toBe(true);
    expect(miniSummary.limits.map((item) => item.runtimeLabel)).toEqual(["Claude Code"]);

    const localGroups = buildComputerRuntimeSlots({
      runner: runners[1]!,
      agents,
      runs,
      queued,
      limits,
      nowMs: NOW_MS,
    });
    expect(summarizeComputerSlotGroups(localGroups)).toEqual({
      atWorkCount: 0,
      queuedCount: 1,
      overCap: false,
      limits: [],
    });

    // When all attention agents are limited, the clickable Agents header badge says "1 limited".
    const limitedOnlyViews = buildManagedAgentViews({
      agents: [agents[0]!, agents[1]!],
      runners: [runners[0]!],
      runs: [runs[0]!],
      limits,
      nowMs: NOW_MS,
    });
    expect(buildAgentsSectionSummary(limitedOnlyViews)).toEqual({
      activeCount: 1,
      workingCount: 1,
      waitingCount: 0,
      attentionCount: 1,
      limitedCount: 1,
      activeLabel: "1 working",
      attentionLabel: "1 limited",
    });

    // Mixed attention reasons (limited + paused computer) switch to "N need attention".
    const mixedViews = buildManagedAgentViews({
      agents,
      runners,
      runs: [runs[0]!],
      queued,
      limits,
      nowMs: NOW_MS,
    });
    expect(buildAgentsSectionSummary(mixedViews)).toEqual({
      activeCount: 2,
      workingCount: 1,
      waitingCount: 1,
      attentionCount: 2,
      limitedCount: 1,
      activeLabel: "2 active",
      attentionLabel: "2 need attention",
    });
  });

  it("enriches managed agents with profile details, live Runs, limits, and multi-facet filtering", () => {
    const runners: readonly RunnerDto[] = [
      makeRunner({ id: "runner-mini", name: "mini" }),
      makeRunner({ id: "runner-local", name: "local", online: false, accepts_work: false }),
    ];
    const actors: readonly ActorDto[] = [
      {
        id: "a-max",
        handle: "max",
        kind: "agent",
        display_name: "Max UI",
        description: "Web UI & design polish specialist",
        runtime: "antigravity",
        avatar_seed: "harbour-max",
        role: "member",
      },
      {
        id: "a-pick",
        handle: "pick",
        kind: "agent",
        display_name: "Pick",
        description: "Channel coordinator and daily digest",
        runtime: "claude",
        role: "admin",
      },
      {
        id: "a-orphan",
        handle: "orphan",
        kind: "agent",
        display_name: "orphan",
        description: null,
        runtime: null,
        role: "member",
      },
    ];
    const managed: readonly ManagedAgentDto[] = [
      {
        handle: "max",
        runtime: "antigravity",
        model: "gemini-4-carbon",
        effort: "high",
        runner_name: "mini",
        runner_id: "runner-mini",
        channels: ["general", "pier-dogfooding"],
        role: "member",
      },
      {
        handle: "pick",
        runtime: "claude",
        model: "claude-opus-4-6",
        effort: null,
        runner_name: "local",
        runner_id: "runner-local",
        channels: ["general", "dev"],
        role: "admin",
      },
      {
        handle: "orphan",
        runtime: null,
        model: null,
        effort: null,
        runner_name: null,
        runner_id: null,
        channels: [],
        role: "member",
      },
    ];
    const runs: readonly RunDto[] = [
      makeRun({ id: "run-max", agent_handle: "max", runtime: "antigravity" }),
      makeRun({
        id: "run-pick-idle",
        agent_handle: "pick",
        runner_id: "runner-local",
        runner_name: "local",
        runtime: "claude",
        status: "idle",
      }),
    ];
    const limits: readonly CredentialLimitDto[] = [
      {
        runner_id: "runner-local",
        runner_name: "local",
        runtime: "claude",
        failure: "quota",
        limit_type: "five_hour",
        reason: "Quota reached",
        reset_reported: true,
        until: "2026-12-08T19:00:00.000Z",
        since: "2026-12-08T17:00:00.000Z",
      },
      // Expired limit should be ignored
      {
        runner_id: "runner-mini",
        runner_name: "mini",
        runtime: "antigravity",
        failure: "rate_limited",
        limit_type: null,
        reason: "Old",
        reset_reported: false,
        until: "2026-12-08T17:00:00.000Z",
        since: "2026-12-08T16:50:00.000Z",
      },
    ];

    const views = buildManagedAgentViews({
      agents: managed,
      actors,
      runners,
      runs,
      queued: [],
      limits,
      nowMs: NOW_MS,
    });

    expect(views[0]).toMatchObject({
      displayName: "Max UI",
      hasDistinctDisplayName: true,
      description: "Web UI & design polish specialist",
      avatarSeed: "harbour-max",
      runner: { online: true, accepts_work: true },
      working: { count: 1, label: "Working on T-136" },
      usageLimit: null,
      isActive: true,
      needsAttention: false,
    });
    expect(views[1]).toMatchObject({
      hasDistinctDisplayName: false,
      role: "admin",
      runner: { online: false },
      idleCount: 1,
      configIssue: "local offline",
      needsAttention: true,
    });
    expect(views[1]?.usageLimit?.failure).toBe("quota");
    expect(views[2]).toMatchObject({
      runner: undefined,
      configIssue: "No runtime set",
      needsAttention: true,
    });

    // Multi-word search across description + channel
    const byQuery = filterManagedAgents(
      views,
      { ...DEFAULT_AGENT_LIST_FILTER, query: "polish #pier-dogfooding" },
      runners,
    );
    expect(byQuery.items.map((v) => v.agent.handle)).toEqual(["max"]);
    expect(byQuery.hasActiveFilter).toBe(true);
    // Runtime filter options tag concrete runtimes while leaving "All runtimes" and "No runtime" un-tagged.
    expect(byQuery.runtimeOptions).toEqual([
      { value: "all", label: "All runtimes" },
      { value: "runtime:claude", label: "Claude Code (1)", runtime: "claude" },
      { value: "runtime:antigravity", label: "Antigravity (1)", runtime: "antigravity" },
      { value: "none", label: "No runtime (1)" },
    ]);

    // Filter by unassigned computer / runtime
    expect(
      filterManagedAgents(views, { ...DEFAULT_AGENT_LIST_FILTER, computer: NO_COMPUTER_FILTER }, runners).items.map(
        (v) => v.agent.handle,
      ),
    ).toEqual(["orphan"]);
    expect(
      filterManagedAgents(views, { ...DEFAULT_AGENT_LIST_FILTER, runtime: NO_RUNTIME_FILTER }, runners).items.map(
        (v) => v.agent.handle,
      ),
    ).toEqual(["orphan"]);
    expect(
      filterManagedAgents(
        views,
        { ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue("runner-mini"), runtime: runtimeFilterValue("antigravity") },
        runners,
      ).items.map((v) => v.agent.handle),
    ).toEqual(["max"]);

    // Regression: a computer literally named "all" or "none" never collides with sentinel option values.
    const edgeRunners = [makeRunner({ id: "r-all", name: "all" }), makeRunner({ id: "r-none", name: "none" })];
    const edgeViews = buildManagedAgentViews({
      agents: [
        { handle: "a1", runtime: "claude", model: null, effort: null, runner_name: "all", runner_id: "r-all", channels: [] },
        { handle: "a2", runtime: "claude", model: null, effort: null, runner_name: "none", runner_id: "r-none", channels: [] },
        { handle: "a3", runtime: "claude", model: null, effort: null, runner_name: null, runner_id: null, channels: [] },
      ],
      runners: edgeRunners,
      nowMs: NOW_MS,
    });
    const onlyAllRunner = filterManagedAgents(
      edgeViews,
      { ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue("r-all") },
      edgeRunners,
    );
    expect(onlyAllRunner.items.map((v) => v.agent.handle)).toEqual(["a1"]);
    expect(onlyAllRunner.hasActiveFilter).toBe(true);
    expect(
      filterManagedAgents(
        edgeViews,
        { ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue("r-none") },
        edgeRunners,
      ).items.map((v) => v.agent.handle),
    ).toEqual(["a2"]);
    expect(
      filterManagedAgents(edgeViews, { ...DEFAULT_AGENT_LIST_FILTER, computer: NO_COMPUTER_FILTER }, edgeRunners).items.map(
        (v) => v.agent.handle,
      ),
    ).toEqual(["a3"]);

    // Filter by activity tabs
    const attentionOnly = filterManagedAgents(
      views,
      { ...DEFAULT_AGENT_LIST_FILTER, activity: "attention" },
      runners,
    );
    expect(attentionOnly.items.map((v) => v.agent.handle)).toEqual(["pick", "orphan"]);
    expect(attentionOnly.counts).toEqual({
      all: 3,
      active: 1,
      attention: 2,
      admin: 1,
      totalActive: 1,
      totalAttention: 2,
      totalAdmin: 1,
    });
  });

  it("filters channels by name, former_names, guide Doc, and visibility tabs", () => {
    const channels: readonly ChannelWithAttention[] = [
      {
        id: "c-general",
        kind: "channel",
        name: "general",
        target: "#general",
        member: true,
        watching_count: 1,
        standby_count: 4,
      },
      {
        id: "c-dogfood",
        kind: "channel",
        name: "pier-dogfooding",
        target: "#pier-dogfooding",
        member: true,
        former_names: ["dogfood"],
        guide: { doc: "D-2", title: "Self-modification safety", version: 27 },
      },
      {
        id: "c-secret",
        kind: "private",
        name: "owners",
        target: "#owners",
        member: true,
      },
    ];

    const all = filterManagedChannels(channels, DEFAULT_CHANNEL_LIST_FILTER);
    expect(all.items.map((row) => row.name)).toEqual(["general", "pier-dogfooding", "owners"]);
    expect(all.counts).toEqual({
      all: 3,
      public: 2,
      private: 1,
      guided: 1,
      archived: 0,
      totalOpen: 3,
      totalPrivate: 1,
      totalGuided: 1,
      totalArchived: 0,
    });
    expect(all.hasActiveFilter).toBe(false);

    // Match by former name
    expect(
      filterManagedChannels(channels, { query: "#dogfood", visibility: "all" }).items.map((row) => row.name),
    ).toEqual(["pier-dogfooding"]);

    // Match by guide Doc ref
    expect(
      filterManagedChannels(channels, { query: "d-2 safety", visibility: "guided" }).items.map((row) => row.name),
    ).toEqual(["pier-dogfooding"]);

    // Private filter
    expect(
      filterManagedChannels(channels, { query: "", visibility: "private" }).items.map((row) => row.name),
    ).toEqual(["owners"]);

    // Archived channels stay separated into the Archived tab and out of All/Public/Private/Guided and overview open counts.
    const withArchived: readonly ChannelWithAttention[] = [
      ...channels,
      {
        id: "c-ops-old",
        kind: "private",
        name: "ops",
        target: "c-ops-old",
        member: true,
        archived_at: "2026-12-08T18:00:00.000Z",
        former_names: ["legacy-ops"],
      },
      {
        id: "c-ops-new",
        kind: "channel",
        name: "ops",
        target: "#ops",
        member: true,
      },
    ];
    const openAll = filterManagedChannels(withArchived, DEFAULT_CHANNEL_LIST_FILTER);
    expect(openAll.items.map((row) => row.channel.id)).toEqual(["c-general", "c-dogfood", "c-secret", "c-ops-new"]);
    expect(openAll.counts).toEqual({
      all: 4,
      public: 3,
      private: 1,
      guided: 1,
      archived: 1,
      totalOpen: 4,
      totalPrivate: 1,
      totalGuided: 1,
      totalArchived: 1,
    });
    const archivedOnly = filterManagedChannels(withArchived, { query: "", visibility: "archived" });
    expect(archivedOnly.items.map((row) => [row.channel.id, row.name, row.archivedAt, row.attention])).toEqual([
      ["c-ops-old", "ops", "2026-12-08T18:00:00.000Z", null],
    ]);
    expect(archivedOnly.hasActiveFilter).toBe(true);
    expect(
      filterManagedChannels(withArchived, { query: "#legacy-ops", visibility: "archived" }).items.map((r) => r.channel.id),
    ).toEqual(["c-ops-old"]);
    expect(buildChannelsSectionSummary(openAll.counts)).toEqual({
      openCount: 4,
      archivedCount: 1,
      detailNotes: ["1 private", "1 with guide"],
    });
  });
});

const viewsOf = (...agents: readonly [handle: string, runnerId: string, runnerName: string][]) =>
  buildManagedAgentViews({
    agents: agents.map(([handle, runnerId, runnerName]) => ({ handle, runtime: "claude", model: null, effort: null, runner_name: runnerName, runner_id: runnerId, channels: [] })),
    nowMs: NOW_MS,
  });
const handlesOf = (result: ReturnType<typeof filterManagedAgents>) => result.items.map((item) => item.agent.handle);

describe("a filter on one computer across its rename (T-162)", () => {
  const on = { ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue("a") };

  it("shows and searches the same computer as the details link after another takes its old name", () => {
    const views = buildManagedAgentViews({
      agents: [{ handle: "scout", runtime: "claude", model: null, effort: null, runner_name: "studio", runner_id: "a", channels: [] }],
      runners: [
        makeRunner({ id: "a", name: "mini", accepts_work: false }),
        makeRunner({ id: "b", name: "studio", online: false, accepts_work: false }),
      ],
    });
    expect(views[0]).toMatchObject({ runner: { id: "a", name: "mini" }, runnerStateNote: "draining", needsAttention: true });
    expect(handlesOf(filterManagedAgents(views, { ...on, query: "mini" }))).toEqual(["scout"]);
    expect(handlesOf(filterManagedAgents(views, { ...on, query: "studio" }))).toEqual([]);
  });

  it("holds whichever of the computers and agents lists the page fetched again first", () => {
    const before = viewsOf(["scout", "a", "studio-mini"], ["keel", "b", "studio"]);
    const after = viewsOf(["scout", "a", "mini"], ["keel", "b", "studio"]);
    const oldRunners = [
      { id: "a", name: "studio-mini" },
      { id: "b", name: "studio" },
    ];
    const newRunners = [
      { id: "a", name: "mini" },
      { id: "b", name: "studio-mini" },
    ];
    for (const [shown, runners] of [
      [before, oldRunners],
      [before, newRunners],
      [after, oldRunners],
      [after, newRunners],
    ] as const) {
      expect(handlesOf(filterManagedAgents(shown, on, runners))).toEqual(["scout"]);
    }
    const options = filterManagedAgents(before, on, newRunners).computerOptions;
    expect(options.find((option) => option.value === computerFilterValue("a"))?.label).toBe("mini (1)");
  });
});

describe("what a paused computer waits for (T-737)", () => {
  const runs = [
    makeRun({ id: "run-726", agent_handle: "ada", status: "idle", conversation: { id: "c-726", kind: "task", name: null, target: "T-726" } }),
    makeRun({ id: "run-730", agent_handle: "keel" }),
    makeRun({ id: "run-dm", agent_handle: "keel", conversation: null }),
  ];

  it("names each Run its daemon says keeps it busy, idle ones with tasks of their own too, and what kind of business", () => {
    const runner = {
      drain: {
        busy: [
          { run_id: "run-726", why: "background" as const },
          { run_id: "run-730", why: "turn" as const },
          { run_id: "run-dm", why: "input" as const },
          { run_id: "run-gone-1234567", why: "other" as const },
        ],
        quiet: false,
        reported_at: "2026-12-14T16:00:00.000Z",
      },
    };
    expect(drainWaitingFor(runner, runs)).toBe(
      "Waiting for @ada in T-726 (tasks of its own), @keel in T-136 (a turn), @keel in a conversation you cannot see (input on its way), Run run-gone (finishing up).",
    );
  });

  it("says nothing when its daemon has not said, and that it is at rest only when it is", () => {
    expect(drainWaitingFor({}, runs)).toBeNull();
    expect(drainWaitingFor({ drain: { busy: [], quiet: true, reported_at: "2026-12-14T16:00:00.000Z" } }, undefined)).toBe("Waiting for nothing: its daemon is at rest.");
    // A request to its runtime, say, keeps it from rest with no Run busy.
    expect(drainWaitingFor({ drain: { busy: [], quiet: false, reported_at: "2026-12-14T16:00:00.000Z" } }, undefined)).toBe(
      "Waiting for its daemon to finish what it has in hand outside any Run.",
    );
  });
});
