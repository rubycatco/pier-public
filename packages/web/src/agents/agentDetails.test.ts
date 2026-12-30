import { describe, expect, it } from "vitest";

import type { CredentialLimitDto } from "@pier/shared/protocol";

import {
  AGENT_DETAIL_TABS,
  compactCount,
  describeAgentHealth,
  exactCount,
  inputTokens,
  lasted,
  limitNote,
  runtimeName,
  stepAgentDetailTab,
  usageInFull,
} from "./agentDetails.ts";

describe("a runtime's name", () => {
  it("is the one people know the harness by, or else the one it was given", () => {
    expect(runtimeName("claude")).toBe("Claude Code");
    expect(runtimeName("codex")).toBe("Codex");
    expect(runtimeName("grok")).toBe("Grok Build");
    expect(runtimeName("scripted")).toBe("scripted");
  });
});

describe("a count of tokens", () => {
  it("is short in a table and whole on request", () => {
    expect([0, 999, 1_234, 12_345, 4_560_000].map(compactCount)).toEqual(["0", "999", "1.23K", "12.3K", "4.56M"]);
    expect(exactCount(4_560_000)).toBe("4,560,000");
  });

  it("counts as input what was new and what went through the prompt cache", () => {
    const usage = { input_new: 10, cache_read: 2_000, cache_write: 300, output: 45 };

    expect(inputTokens(usage)).toBe(2_310);
    expect(usageInFull(usage)).toBe("10 new input, 2,000 read from the cache, 300 written to it, 45 output");
  });
});

describe("how long a Run lasted", () => {
  const from = "2026-12-06T08:00:00.000Z";
  const after = (seconds: number): string => new Date(Date.parse(from) + seconds * 1_000).toISOString();

  it("is said in its two largest units", () => {
    expect(lasted(from, after(45))).toBe("45 s");
    expect(lasted(from, after(12 * 60 + 30))).toBe("12 min");
    expect(lasted(from, after(3 * 3_600))).toBe("3 h");
    expect(lasted(from, after(3 * 3_600 + 5 * 60))).toBe("3 h 5 min");
    expect(lasted(from, after(2 * 86_400 + 4 * 3_600 + 59 * 60))).toBe("2 d 4 h");
  });

  it("is counted up to now for a Run that is alive, and never below nothing", () => {
    expect(lasted(from, null, new Date(after(90)))).toBe("1 min");
    expect(lasted(from, null, new Date(after(-5)))).toBe("0 s");
  });
});

/** A time as the page would write it, kept recognizable. */
const at = (iso: string): string => `<${iso.slice(11, 16)}>`;

describe("an account waiting for a limit", () => {
  const limit: CredentialLimitDto = {
    runner_id: "5e000000-0000-4000-8000-000000000001",
    runner_name: "mini",
    runtime: "claude",
    failure: "quota",
    limit_type: "five_hour",
    reason: "You've hit your limit",
    reset_reported: true,
    until: "2026-12-06T14:00:00.000Z",
    since: "2026-12-06T11:00:00.000Z",
  };
  const LATER = "Its agents there may start turns again from then on; what they have to do waits, and nothing is lost.";

  it("names the reset the runtime reported", () => {
    expect(limitNote(limit, at)).toBe(`Claude Code on mini reached a usage limit (five_hour); Claude Code reports that it resets at <14:00>. ${LATER}`);
  });

  it("says when Pier tries again when the runtime did not say when it resets", () => {
    expect(limitNote({ ...limit, limit_type: null, reset_reported: false }, at)).toBe(
      `Claude Code on mini reached a usage limit; Claude Code did not say when it resets, and Pier tries again after <14:00>. ${LATER}`,
    );
  });

  it("names the Claude account that waits, whose agents alone wait with it (T-2323)", () => {
    expect(limitNote({ ...limit, account: "team" }, at)).toBe(
      "Claude Code on mini, account team, reached a usage limit (five_hour); Claude Code reports that it resets at <14:00>. The agents on this account may start turns again from then on; what they have to do waits, and nothing is lost.",
    );
  });

  it("calls a rate limit one for now", () => {
    expect(limitNote({ ...limit, runtime: "codex", failure: "rate_limited", limit_type: null, reset_reported: false }, at)).toBe(
      `Codex on mini is rate limited for now. Pier tries again after <14:00>. ${LATER}`,
    );
  });
});

describe("Agent Details section tabs and roving keyboard navigation", () => {
  it("wraps around on ArrowRight and ArrowLeft and jumps on Home and End", () => {
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "overview", "ArrowRight")).toBe("runs");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "usage", "ArrowRight")).toBe("memory");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "memory", "ArrowRight")).toBe("overview");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "overview", "ArrowLeft")).toBe("memory");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "usage", "Home")).toBe("overview");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "overview", "End")).toBe("memory");
    expect(stepAgentDetailTab(AGENT_DETAIL_TABS, "overview", "Enter")).toBeUndefined();
  });
});

describe("describeAgentHealth", () => {
  const nowMs = Date.parse("2026-12-08T12:00:00.000Z");
  const baseAgent = {
    runtime: "claude",
    runner_name: "mini",
    usage_limit: null,
  };
  const onlineRunner = {
    name: "mini",
    online: true,
    connected_at: "2026-12-08T10:00:00.000Z",
    speaks: true,
    pause: null,
    accepts_work: true,
  };

  it("prioritizes live Runs at work even while limits or computer pauses exist", () => {
    const health = describeAgentHealth({
      agent: baseAgent,
      atWorkCount: 2,
      runner: { ...onlineRunner, pause: { id: "p1", reason: "maintenance", by: "owner", since: "2026-12-08T11:00:00.000Z" }, accepts_work: false },
      nowMs,
    });
    expect(health).toMatchObject({
      label: "2 working",
      tone: "active",
      working: true,
      runnerState: "paused",
      runnerNotice: "Its computer (mini) is paused: maintenance",
    });
  });

  it("identifies missing runtime or computer configuration", () => {
    expect(describeAgentHealth({ agent: { ...baseAgent, runtime: null, runner_name: null }, nowMs })).toMatchObject({
      label: "Setup needed",
      tone: "amber",
      setupNotice: "No runtime or computer is set, so this agent cannot be woken yet.",
    });
    expect(describeAgentHealth({ agent: { ...baseAgent, runtime: null }, nowMs }).setupNotice).toContain("No runtime is set");
    expect(describeAgentHealth({ agent: { ...baseAgent, runner_name: null }, nowMs }).setupNotice).toContain("No computer is set");
  });

  it("clears expired wake backoff and credential limit timestamps once nowMs passes them", () => {
    const futureLimit: CredentialLimitDto = {
      runner_id: "5e000000-0000-4000-8000-000000000001",
      runner_name: "mini",
      runtime: "claude",
      failure: "quota",
      limit_type: "five_hour",
      reason: "Limit reached",
      reset_reported: true,
      until: "2026-12-08T13:00:00.000Z",
      since: "2026-12-08T11:30:00.000Z",
    };
    // An expired limit clears to Ready.
    expect(
      describeAgentHealth({
        agent: {
          ...baseAgent,
          usage_limit: { ...futureLimit, until: "2026-12-08T11:59:59.000Z" },
        },
        runner: onlineRunner,
        nowMs,
      }),
    ).toMatchObject({
      label: "Ready",
      tone: "emerald",
      activeUsageLimit: null,
      runnerState: "online",
    });

    expect(
      describeAgentHealth({
        agent: { ...baseAgent, usage_limit: { ...futureLimit, failure: "rate_limited" } },
        nowMs,
      }),
    ).toMatchObject({ label: "Rate limited", tone: "amber" });
  });

  it("says that no account can be used after what is wrong with the computer, and before what waits for it (T-2323)", () => {
    const accountsHeld = "Account unavailable";
    expect(describeAgentHealth({ agent: baseAgent, queuedCount: 2, runner: onlineRunner, accountsHeld, nowMs })).toMatchObject({ label: "Account unavailable", tone: "amber" });
    expect(describeAgentHealth({ agent: baseAgent, runner: { ...onlineRunner, online: false }, accountsHeld, nowMs }).label).toBe("Computer offline");
    expect(describeAgentHealth({ agent: baseAgent, atWorkCount: 1, runner: onlineRunner, accountsHeld, nowMs }).label).toBe("Working");
  });

  it("reports offline computers and queued wakes when idle", () => {
    expect(
      describeAgentHealth({
        agent: baseAgent,
        runner: { ...onlineRunner, online: false, accepts_work: false },
        nowMs,
      }),
    ).toMatchObject({
      label: "Computer offline",
      tone: "neutral",
      runnerState: "offline",
    });

    expect(
      describeAgentHealth({
        agent: baseAgent,
        queuedCount: 1,
        runner: onlineRunner,
        nowMs,
      }),
    ).toMatchObject({
      label: "1 waiting",
      tone: "amber",
    });
  });
});
