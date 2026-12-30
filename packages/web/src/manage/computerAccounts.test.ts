import { describe, expect, it } from "vitest";
import type { CachedRuntimeUsageDto, ClaudeAccountReport, ManagedAgentDto, RunDto, RunnerDto } from "@pier/shared/protocol";

import { accountUse, userNote } from "../agents/claudeAccounts.ts";
import { accountRows } from "./computerAccounts.ts";
import { buildComputerMap, type MapAgent } from "./computerMap.ts";
import { comparisonRows } from "./computerSummary.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const own: ClaudeAccountReport = { name: "computer", who: "c1" };
const one: ClaudeAccountReport = { name: "team-1", who: "t1" };
const two: ClaudeAccountReport = { name: "team-2", who: "t2" };
const ref = ({ name, who }: ClaudeAccountReport) => ({ name, who: who! });
const ready = { status: "ok" as const, models: [] };

const mini = (accounts: readonly ClaudeAccountReport[], fallback?: ClaudeAccountReport): RunnerDto => ({
  id: "mini", name: "mini", online: true, created_at: "", connected_at: "", agents: [], version: null, build_sha: null, speaks: true, pause: null,
  accepts_work: true, task_slots: 4, runtimes: { claude: ready, codex: ready }, machine: { memory: null, disk: null },
  claude_accounts: { supported: true, directory: "/home/ada/.pier/runtimes/claude", default_account: fallback === undefined ? null : ref(fallback), accounts },
});
const agent = (handle: string, chosen: readonly ClaudeAccountReport[] = [], runtime = "claude") =>
  ({ handle, runtime, runner_id: "mini", runner_name: "mini", archived_at: null, claude_accounts: chosen.map(ref) }) as unknown as ManagedAgentDto;
const run = (agent_handle: string, account?: string, more: Partial<RunDto> = {}) =>
  ({ agent_handle, runner_id: "mini", runtime: "claude", status: "running", ...(account === undefined ? {} : { account }), ...more }) as RunDto;
const usage = (used_ratio: number, account?: string): CachedRuntimeUsageDto =>
  ({ runner_id: "mini", runtime: "claude", read_at: "2026-12-28T11:59:00Z", windows: [{ id: "seven_day", label: "Weekly", used_ratio }], ...(account === undefined ? {} : { account }) }) as CachedRuntimeUsageDto;

const chip = ({ handle, atWork, waiting }: MapAgent, note = "") => [handle, note, atWork > 0 && `×${atWork}`, waiting !== null && "waiting"].filter(Boolean).join(" ");

/** The card's Claude block in lines, as it is drawn: an account, what it has left or why it cannot be used, its agents. */
function card(runner: RunnerDto, agents: readonly ManagedAgentDto[] | undefined, { runs = [], waiting = [], read = [usage(0.39), usage(0.83, "team-1"), usage(0.15, "team-2")] }: {
  readonly runs?: readonly RunDto[]; readonly waiting?: readonly string[]; readonly read?: readonly CachedRuntimeUsageDto[];
} = {}) {
  const map = buildComputerMap({ runners: [runner], agents: agents ?? [], runs, queued: waiting.map((agent_handle) => ({ agent_handle, runner_id: "mini", reason: "no_slot" as const })) });
  const told = accountRows({
    runnerId: runner.id,
    readings: comparisonRows(runner, undefined, read, NOW).find(({ runtime }) => runtime === "claude")?.readings ?? [],
    uses: agents && accountUse(agents, runner),
    agents: map.computers[0]?.runtimes.find(({ runtime }) => runtime === "claude")?.agents ?? [],
    runs,
  });
  return told && [
    ...told.rows.map(({ name, reading, problem, users }) => {
      const list = (each: NonNullable<typeof users>["set"]) => each.map(({ user, agent: its }) => chip(its, userNote(user))).join(", ");
      const who = users && [list(users.set), users.byDefault.length > 0 && `by default ${list(users.byDefault)}`, users.reviews && "reviews"].filter(Boolean).join("; ");
      return `${name}: ${problem ?? reading?.quota?.remaining ?? reading?.gap}${who === undefined ? "" : ` | ${who}`}`;
    }),
    ...told.others.map((each) => `Claude: ${chip(each)}`),
  ];
}

describe("the work of an agent with several accounts", () => {
  const muse = agent("muse", [one, two]);

  it("is under the account its Run is on, not the first it is set for", () => {
    expect(card(mini([own, one, two]), [muse], { runs: [run("muse", "team-2")] })).toEqual(["Own sign-in: 61% | ", "team-1: 17% | muse 1st", "team-2: 85% | muse 2nd ×1"]);
    expect(card(mini([own, one, two]), [muse], { runs: [run("muse", "team-1"), run("muse", "team-2")] })).toEqual(["Own sign-in: 61% | ", "team-1: 17% | muse 1st ×1", "team-2: 85% | muse 2nd ×1"]);
    expect(card(mini([own, one]), [agent("dhh", [one, own])], { runs: [run("dhh"), run("dhh", "team-1", { status: "idle" })] })).toEqual(["Own sign-in: 61% | dhh 2nd ×1", "team-1: 17% | dhh 1st"]);
  });

  it("is told of no account where it is on none of those set, or no one can say which it waits for", () => {
    expect(card(mini([own, one, two]), [muse], { runs: [run("muse"), run("muse", "team-2")] })?.slice(1)).toEqual(["team-1: 17% | muse 1st", "team-2: 85% | muse 2nd ×1", "Claude: muse ×1"]);
    expect(card(mini([own, one, two]), [muse], { waiting: ["muse"] })?.slice(1)).toEqual(["team-1: 17% | muse 1st", "team-2: 85% | muse 2nd", "Claude: muse waiting"]);
    // It goes on in Codex, which it was set to before: that is not the computer's own Claude sign-in.
    expect(card(mini([own, one]), [agent("ada")], { runs: [run("ada", undefined, { runtime: "codex" })] })).toEqual(["Own sign-in: 61% | by default ada", "team-1: 17% | ", "Claude: ada ×1"]);
  });

  it("stands beside an agent with one account, and leaves one from elsewhere where it is", () => {
    expect(card(mini([own, one]), [agent("ada"), agent("bob", [one])], { waiting: ["ada", "bob"], runs: [run("bob", "team-1"), run("guest", "team-1")] })).toEqual([
      "Own sign-in: 61% | by default ada waiting", "team-1: 17% | bob ×1 waiting", "Claude: guest ×1",
    ]);
  });
});

describe("the accounts on a card", () => {
  it("are named also when only one can be read", () => {
    const out: ClaudeAccountReport = { name: "computer", problem: "signed_out" };
    const agents = [agent("ada"), agent("muse", [one]), agent("tug", [two])];
    expect(card(mini([out, two]), agents)).toEqual(["Own sign-in: Signed out | by default ada", "team-2: 85% | tug", "team-1: Not on this computer | muse"]);
    expect(card(mini([out, two]), [agent("tug", [two])])).toEqual(["team-2: 85% | tug"]);
  });

  it("keep one that is set and gone, also when the last folder went and the server names no account", () => {
    const [ada, muse] = [agent("ada"), agent("muse", [one])];
    expect(card(mini([]), [ada, muse], { waiting: ["muse"] })).toEqual(["Own sign-in: 61% | by default ada", "team-1: Not on this computer | muse waiting"]);
    expect(card(mini([]), [ada, agent("critic", [one], "codex")])).toEqual(["Own sign-in: 61% | by default ada", "team-1: Not on this computer | reviews"]);
    // Nobody here is set to use it: an agent archived since, one on another computer, or one set to the computer's own.
    const elsewhere = [{ ...muse, archived_at: "2026-12-28T11:00:00Z" }, { ...muse, handle: "tug", runner_id: "pro", runner_name: "pro" }, agent("dhh", [own])] as readonly ManagedAgentDto[];
    expect(card(mini([]), [ada, ...elsewhere])).toBeUndefined();
  });

  it("are not told apart while there is only the computer's own sign-in", () => {
    expect(card(mini([]), [agent("ada")])).toBeUndefined();
    expect(card(mini([]), [agent("ada")], { runs: [run("ada")] })).toBeUndefined();
    expect(card(mini([own, { name: "made", problem: "signed_out" }]), [agent("ada")])).toBeUndefined();
    expect(card({ ...mini([own, one]), disabled_runtimes: ["claude"] }, [agent("ada")])).toBeUndefined();
    expect(card({ ...mini([]), claude_accounts: undefined }, [agent("ada", [one])])).toBeUndefined();
  });

  it("say so when they are used for the reviews of others alone, by default too", () => {
    const agents = [agent("ada", [one]), agent("bob", [], "codex"), agent("critic", [two], "codex")];
    expect(card(mini([own, one, two]), agents)).toEqual(["Own sign-in: 61% | reviews", "team-1: 17% | ada", "team-2: 85% | reviews"]);
    expect(card(mini([own, one, two]), agents.slice(0, 1))).toEqual(["Own sign-in: 61% | ", "team-1: 17% | ada", "team-2: 85% | "]);
  });

  it("say nothing of who uses them until the agents are read", () => {
    expect(card(mini([own, one]), undefined, { runs: [run("ada")] })).toEqual(["Own sign-in: 61%", "team-1: 17%", "Claude: ada ×1"]);
  });
});
