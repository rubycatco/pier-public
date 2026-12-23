import { describe, expect, it } from "vitest";
import type { CachedRuntimeUsageDto, RunnerDto, RunDto, RuntimeUsageWindowDto } from "@pier/shared/protocol";
import { buildComputerRuntimeSlots } from "../runs/slots.ts";
import { agentChanges, comparisonRows, computerAttention, quotaGap, weeklyQuota } from "./computerSummary.ts";

const now = Date.parse("2026-12-12T18:00:00Z");
const weekly = { label: "Weekly", used_ratio: 0.96, resets_at: "2026-12-12T20:00:00Z" };
const snapshot = (...windows: RuntimeUsageWindowDto[]): CachedRuntimeUsageDto => ({
  runner_id: "mini", runtime: "claude", read_at: "2026-12-12T17:56:00Z", windows,
});
const ready = { status: "ok" as const, models: [] };
const runner: RunnerDto = {
  id: "mini", name: "mini", online: true, created_at: "", connected_at: "", agents: ["ada"],
  version: null, build_sha: null, speaks: true, pause: null, accepts_work: true, task_slots: 2,
  runtimes: { codex: ready, claude: ready, pi: ready }, machine: { memory: null, disk: null },
};
const run = (runtime: string, forTask: boolean, status: RunDto["status"] = "running"): RunDto => ({
  id: runtime, runner_id: runner.id, runner_name: runner.name, runtime, for_task: forTask, status,
  agent_handle: "ada", conversation: null, started_at: new Date(now).toISOString(),
  side_question: { available: false, allowed: false, reason: "Unavailable" },
});

describe("the computer comparison", () => {
  it("distinguishes missing readings, weekly windows, model limits and passed resets", () => {
    const opus = { ...weekly, scope: { kind: "model" as const, name: "opus" }, used_ratio: 1, duration_ms: 604800000 };
    expect(weeklyQuota(snapshot(opus, weekly), now)).toMatchObject({ remaining: "4%", level: "high", reset: "2h" });
    expect(weeklyQuota(snapshot(opus, { ...weekly, label: "Current week (Opus)" }), now)).toBeUndefined();
    expect(weeklyQuota(snapshot({ ...weekly, duration_ms: 18_000_000 }), now)).toBeUndefined();
    expect(weeklyQuota(snapshot(weekly), Date.parse(weekly.resets_at))).toBeUndefined();
    expect(weeklyQuota(snapshot({ label: "Codex · 1 week", used_ratio: 0 }), now)).toMatchObject({ remaining: "100%", reset: "—" });
    expect(weeklyQuota(snapshot({ label: "Weekly", used_ratio: 1 }), now + 604800000)).toBeUndefined();
    expect(weeklyQuota(snapshot({ ...opus, scope: { kind: "account" } }), now)).toMatchObject({ remaining: "0%", level: "full" });
    expect(weeklyQuota(snapshot({ ...weekly, used_ratio: 0.999 }), now)?.remaining).toBe("<1%");
    expect(weeklyQuota(snapshot({ ...weekly, used_ratio: 0.99 }), now)?.remaining).toBe("1%");
    expect(weeklyQuota(snapshot({ ...weekly, used_ratio: 0.001 }), now)?.remaining).toBe(">99%");
    expect(weeklyQuota(undefined, now)).toBeUndefined();
  });

  it("counts only Task turns in the Task slots and never treats an unloaded list as idle", () => {
    const groups = buildComputerRuntimeSlots({
      runner, runs: [run("claude", true), run("claude", true, "starting"), run("claude", false), run("codex", true, "idle")],
    });
    const rows = comparisonRows(runner, groups, [snapshot(weekly)], now);
    expect(rows.map((row) => row.runtime)).toEqual(["claude", "codex"]);
    expect(rows[0]).toMatchObject({ slots: { used: 2, cap: 2, full: true }, quota: { remaining: "4%" }, age: "4m ago" });
    expect(rows[1]?.slots).toMatchObject({ used: 0, full: false });
    expect(comparisonRows(runner, undefined, [], now)[0]?.slots).toBeUndefined();
    expect(comparisonRows({ ...runner, accepts_work: false }, [], [], now)[0]?.slots).toBeUndefined();
    expect(comparisonRows({ ...runner, task_slots: 0 }, [], [], now)[0]?.slots).toMatchObject({ cap: 0, ratio: 0, full: false });
    const missing = { ...runner, runtimes: null };
    expect(comparisonRows(missing, groups, [], now)[1]?.slots).toBeUndefined();
    const pi = buildComputerRuntimeSlots({ runner, runs: [run("pi", true)] });
    expect(comparisonRows(runner, pi, [], now).map((row) => row.runtime)).toContain("pi");
  });

  it("says why a runtime shows no weekly quota and marks old readings", () => {
    expect(quotaGap(undefined, now)).toBe("Not read yet");
    expect(quotaGap(snapshot(weekly), now)).toBeUndefined();
    expect(quotaGap(snapshot({ ...weekly, duration_ms: 18_000_000 }), now)).toBe("No weekly limit");
    expect(quotaGap(snapshot(weekly), Date.parse(weekly.resets_at))).toBe("Reset since read");
    const rows = comparisonRows(runner, [], [snapshot(weekly)], now);
    expect(rows.find((row) => row.runtime === "claude")).toMatchObject({ gap: undefined, stale: false });
    expect(rows.find((row) => row.runtime === "codex")).toMatchObject({ gap: "Not read yet", stale: false, age: undefined });
    const old = comparisonRows(runner, [], [{ ...snapshot(weekly), read_at: "2026-12-11T05:00:00Z" }], now);
    expect(old.find((row) => row.runtime === "claude")).toMatchObject({ stale: true, age: "1d 13h ago" });
  });

  it("puts what needs a hand first: quota used up, then running low, then the daemon", () => {
    const full = { remaining: "0%", level: "full" as const, reset: "4d 16h", resetAt: undefined };
    const high = { remaining: "8%", level: "high" as const, reset: "2h", resetAt: undefined };
    const normal = { remaining: "83%", level: "normal" as const, reset: "14h", resetAt: undefined };
    const rows = [
      { runtime: "claude", label: "Claude", quota: high },
      { runtime: "codex", label: "Codex", quota: full },
      { runtime: "pi", label: "Pi", quota: normal },
      { runtime: "kimi", label: "Kimi", quota: undefined },
    ];
    const disk = { kind: "disk" as const, low: true, usedRatio: 0.934, title: "The disk" };
    const memory = { kind: "memory" as const, low: false, usedRatio: 0.5, title: "Memory" };
    const items = computerAttention({ online: true, rows, machine: [memory, disk], daemonChanges: 12 });
    expect(items.map((item) => [item.text, item.tone])).toEqual([
      ["Codex weekly quota used up", "amber"],
      ["Claude 8% left this week", "amber"],
      ["Disk 93% full", "amber"],
      ["Daemon out of date", "neutral"],
    ]);
    expect(items[0]?.title).toBe("Resets in 4d 16h");
    expect(computerAttention({ online: true, rows: [{ ...rows[0]!, quota: { ...high, reset: "—" } }], machine: [], daemonChanges: 0 })[0]?.title).toBeUndefined();
    expect(items.at(-1)?.title).toBe("12 agent changes since it was built: run pier daemon upgrade on it.");
    expect(computerAttention({ online: false, rows, machine: [disk], daemonChanges: 1 })).toEqual([]);
    expect(computerAttention({ online: true, rows: [], machine: [memory], daemonChanges: 0 })).toEqual([]);
  });

  it("needs a continuous changelog from this deployment to call the daemon older", () => {
    const log = { commit: "new", continuous: true, entries: [{ pr: 1, text: "Agents can ask questions." }] };
    expect(agentChanges("old", "new", log)).toEqual(log.entries);
    expect(agentChanges("new", "new", log)).toEqual([]);
    expect(agentChanges("old", "other", log)).toEqual([]);
    expect(agentChanges(null, "new", log)).toEqual([]);
    expect(agentChanges("old", "new", { ...log, continuous: false })).toEqual([]);
  });
});
