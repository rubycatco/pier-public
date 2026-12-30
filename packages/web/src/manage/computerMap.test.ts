import { describe, expect, it } from "vitest";
import type { CredentialLimitDto, RunnerDto } from "@pier/shared/protocol";
import { buildComputerMap, cardMarks, cardRuntimes, placeAttention, runtimeLabel, runtimeRows } from "./computerMap.ts";

const ready = { status: "ok" as const, models: [] };
const computer = (id: string, name = id): RunnerDto => ({
  id, name, online: true, created_at: "", connected_at: "", agents: [],
  version: null, build_sha: null, speaks: true, pause: null, accepts_work: true, task_slots: 4,
  runtimes: { claude: ready, codex: ready }, machine: { memory: null, disk: null },
});
const agent = (handle: string, runtime: string | null, runner_id: string | null, more: { runner_name?: string; archived_at?: string } = {}) => ({
  handle, runtime, runner_id, runner_name: more.runner_name ?? runner_id, archived_at: more.archived_at ?? null,
});
const run = (agent_handle: string, runner_id: string, runtime: string, status: "running" | "starting" | "idle" = "running") =>
  ({ agent_handle, runner_id, runtime, status });

describe("the computer map", () => {
  it("puts each agent under its computer and runtime, Claude and Codex first, agents by name", () => {
    const map = buildComputerMap({
      runners: [computer("mini"), computer("pro")],
      agents: [
        agent("nell", "codex", "mini"), agent("ada", "pi", "mini"), agent("keel", "claude", "mini"),
        agent("bob", "codex", "mini"), agent("old", "claude", "mini", { archived_at: "2026-12-01T00:00:00Z" }),
        agent("alice", "claude", "pro"),
      ],
      runs: [run("bob", "mini", "codex"), run("bob", "mini", "codex", "starting"), run("nell", "mini", "codex", "idle")],
      queued: [{ agent_handle: "ada", runner_id: "mini", reason: "runner_offline" }],
    });
    const [mini, pro] = map.computers;
    expect(mini?.runtimes.map((group) => [group.label, group.agents.map((one) => one.handle)])).toEqual([
      ["Claude", ["keel"]], ["Codex", ["bob", "nell"]], ["Pi", ["ada"]],
    ]);
    expect(mini?.runtimes[1]?.agents).toEqual([{ handle: "bob", atWork: 2, waiting: null }, { handle: "nell", atWork: 0, waiting: null }]);
    expect(mini?.runtimes[2]?.agents[0]?.waiting).toBe("Computer offline");
    expect([mini?.assignedCount, mini?.atWork, pro?.assignedCount, pro?.atWork]).toEqual([4, 2, 1, 0]);
    expect(map.unplaced).toEqual([]);
  });

  it("draws work still going on a computer its agent has left, and keeps agents of no known computer", () => {
    const map = buildComputerMap({
      runners: [computer("id-mini", "mini"), computer("pro")],
      agents: [agent("ada", "claude", "pro"), agent("keel", "codex", null, { runner_name: "mini" }), agent("bob", null, null, { runner_name: "gone" })],
      runs: [run("ada", "id-mini", "claude")],
      queued: [],
    });
    expect(map.computers.map((item) => item.assignedCount)).toEqual([1, 1]);
    expect(map.computers[0]?.runtimes.map((group) => [group.runtime, group.agents.map((one) => [one.handle, one.atWork])])).toEqual([
      ["claude", [["ada", 1]]], ["codex", [["keel", 0]]],
    ]);
    expect(map.computers[1]?.runtimes[0]?.agents).toEqual([{ handle: "ada", atWork: 0, waiting: null }]);
    expect(map.unplaced).toEqual([{ runtime: null, label: "No runtime", agents: [{ handle: "bob", atWork: 0, waiting: null }], atWork: 0 }]);
  });

  it("puts computers that cannot take new work first without changing the order of choices in forms", () => {
    const runners = [
      computer("studio"),
      { ...computer("travel"), accepts_work: false, online: false },
      computer("mini"),
      { ...computer("old"), accepts_work: false, speaks: false },
    ];
    const map = buildComputerMap({ runners, agents: [], runs: [run("keel", "mini", "claude")], queued: [] });
    expect(map.computers.map(({ runner }) => runner.name)).toEqual(["travel", "old", "studio", "mini"]);
    expect(runners[0]?.name).toBe("studio");
  });

  it("shows nobody at work while the Runs are still loading", () => {
    const map = buildComputerMap({ runners: [computer("mini")], agents: [agent("ada", "claude", "mini")], runs: undefined, queued: [] });
    expect(map.computers[0]?.atWork).toBe(0);
  });
});

describe("the map's marks", () => {
  const limit = { runtime: "codex", failure: "rate_limited", until: "2026-12-14T15:00:00Z" } as CredentialLimitDto;
  const items = [
    { key: "quota-claude", runtime: "claude", text: "Claude weekly quota used up", tone: "amber" as const },
    { key: "quota-pi", runtime: "pi", text: "Pi 12% left this week", tone: "amber" as const },
    { key: "disk", text: "Disk 93% full", tone: "amber" as const },
    { key: "daemon", text: "Daemon out of date", tone: "neutral" as const },
  ];
  const rows = [
    { runtime: "claude", readings: [{ quota: { remaining: "0%", level: "full" as const, reset: "2h", resetAt: undefined } }] },
    { runtime: "pi", readings: [{ quota: { remaining: "12%", level: "high" as const, reset: "—", resetAt: undefined } }] },
  ];
  const place = (online: boolean, drawn: (string | null)[]) => placeAttention({
    online, items, rows, drawn, formatWhen: () => "15:00",
    slots: { overCap: true, limits: [{ runtime: "codex", runtimeLabel: "Codex", limit }] },
  });

  it("puts quota and limits on their runtime, the rest on the computer", () => {
    const { computer: own, runtimes } = place(true, ["claude", "codex", "pi"]);
    expect(own.map((item) => item.text)).toEqual(["Disk 93% full", "Daemon out of date", "Over lowered cap"]);
    expect([...runtimes].map(([runtime, marks]) => [runtime, marks.map((mark) => [mark.text, mark.tone, mark.title])])).toEqual([
      ["claude", [["Weekly quota used up", "amber", "Resets in 2h"]]],
      ["pi", [["12% left this week", "amber", undefined]]],
      ["codex", [["Rate limited until 15:00", "amber", undefined]]],
    ]);
  });

  it("keeps the marks of a runtime with no agents on the computer, named", () => {
    const { computer: own, runtimes } = place(true, ["pi"]);
    expect(own.map((item) => item.text)).toEqual([
      "Claude weekly quota used up", "Disk 93% full", "Daemon out of date", "Over lowered cap", "Codex rate limited until 15:00",
    ]);
    expect([...runtimes.keys()]).toEqual(["pi"]);
  });

  it("says which account a quota or a limit is of, where a runtime has several (T-2323)", () => {
    const high = { remaining: "8%", level: "high" as const, reset: "2h", resetAt: undefined };
    const several = (drawn: (string | null)[]) => placeAttention({
      online: true, drawn, formatWhen: () => "15:00",
      items: [{ key: "quota-claude/team", runtime: "claude", text: "Claude (team) 8% left this week", tone: "amber" }],
      rows: [{ runtime: "claude", readings: [{ account: "Own sign-in", quota: undefined }, { account: "team", quota: high }] }],
      slots: { overCap: false, limits: [{ runtime: "claude", runtimeLabel: "Claude Code", limit: { ...limit, runtime: "claude", failure: "quota" }, account: "team" }] },
    });
    expect(several(["claude"]).runtimes.get("claude")?.map((mark) => mark.text)).toEqual(["team: 8% left this week", "team: usage limit until 15:00"]);
    expect(several([]).computer.map((mark) => mark.text)).toEqual(["Claude (team) 8% left this week", "Claude Code (team) usage limit until 15:00"]);
  });

  it("leaves out an offline computer's quota readings, as the list does", () => {
    expect([...place(false, ["claude", "codex", "pi"]).runtimes.keys()]).toEqual(["codex"]);
  });
});

const group = (runtime: string | null, ...handles: string[]) => ({
  runtime, label: runtimeLabel(runtime), atWork: 0, agents: handles.map((handle) => ({ handle, atWork: 0, waiting: null })),
});

describe("a computer's card", () => {
  it("lists each runtime once: those with agents with their reading, then those with only a reading", () => {
    const rows = [{ runtime: "claude", left: "88%" }, { runtime: "codex", left: "12%" }];
    const cards = cardRuntimes([group("codex", "ada"), group("antigravity", "keel"), group(null, "bob")], rows);
    expect(cards.map((card) => [card.label, card.agents.map((one) => one.handle), card.reading?.left])).toEqual([
      ["Codex", ["ada"], "12%"], ["Antigravity", ["keel"], undefined], ["No runtime", ["bob"], undefined], ["Claude", [], "88%"],
    ]);
    expect(cardRuntimes([], [])).toEqual([]);
  });

  it("keeps installed and disabled runtimes visible after a report disappears and expands the rest once", () => {
    const runner = { ...computer("mini"), disabled_runtimes: ["antigravity", "claude"] };
    const collapsed = runtimeRows(runner, [], [{ runtime: "claude" }], false);
    expect(collapsed.runtimes.map((item) => item.runtime)).toEqual(["claude", "codex", "antigravity"]);
    expect(collapsed.hiddenCount).toBeGreaterThan(0);
    const all = runtimeRows(runner, [], [{ runtime: "claude" }], true);
    expect(new Set(all.runtimes.map((item) => item.runtime)).size).toBe(3 + collapsed.hiddenCount);
    const offline = runtimeRows({ ...runner, runtimes: null }, [], [], false);
    expect(offline.runtimes.map((item) => item.runtime)).toEqual(["claude", "antigravity"]);
  });

  it("drops memory, disk and quota marks, which the readings beside them say", () => {
    const marks = cardMarks({
      computer: [
        { key: "memory", text: "Memory 95% used", tone: "amber" }, { key: "disk", text: "Disk 93% full", tone: "amber" },
        { key: "daemon", text: "Daemon out of date", tone: "neutral" }, { key: "quota-pi", text: "Pi weekly quota used up", tone: "amber" },
      ],
      runtimes: new Map([["codex", [
        { key: "quota-codex", text: "Weekly quota used up", tone: "amber" as const },
        { key: "limit-codex", text: "Rate limited until 15:00", tone: "amber" as const },
      ]]]),
    });
    expect(marks.computer.map((item) => item.key)).toEqual(["daemon", "quota-pi"]);
    expect(marks.runtimes.get("codex")?.map((item) => item.key)).toEqual(["limit-codex"]);
  });
});
