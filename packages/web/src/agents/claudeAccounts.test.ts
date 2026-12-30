import { describe, expect, it } from "vitest";

import type { AgentClaudeAccountDto, ClaudeAccountReport, CredentialLimitDto, ManagedAgentDto, RunnerClaudeAccountsDto, RunnerDto } from "@pier/shared/protocol";

import {
  accountObstacle,
  accountOptions,
  accountProblem,
  accountUse,
  agentAccounts,
  claudeCards,
  heldLabel,
  heldWithoutLimit,
  followers,
  hasOtherAccounts,
  isDefault,
  limitHolding,
  movedBy,
  nextName,
  optionsAt,
  readableAccounts,
  sameOrder,
  signInCommand,
  standingNote,
  userNote,
  waitsForUsage,
  type AgentAccounts,
} from "./claudeAccounts.ts";

const NOW = Date.parse("2026-12-28T12:00:00Z");
const own: ClaudeAccountReport = { name: "computer", who: "c1", email: "ada@example.com" };
const one: ClaudeAccountReport = { name: "team-1", who: "t1", email: "ada@keel.example" };
const two: ClaudeAccountReport = { name: "team-2", who: "t2" };
const made: ClaudeAccountReport = { name: "made", problem: "signed_out" };
const ref = ({ name, who }: ClaudeAccountReport) => ({ name, who: who! });

const on = (accounts: readonly ClaudeAccountReport[], more: Partial<RunnerClaudeAccountsDto> = {}, online = true): Pick<RunnerDto, "id" | "online" | "claude_accounts"> => ({
  id: "mini",
  online,
  claude_accounts: { supported: true, directory: "/home/ada/.pier/runtimes/claude", default_account: null, accounts, ...more },
});
const limit = (until: string, account?: string, more: Partial<CredentialLimitDto> = {}): CredentialLimitDto => ({
  runner_id: "mini", runner_name: "mini", runtime: "claude", failure: "quota", limit_type: null, reason: null, reset_reported: true,
  since: "2026-12-28T11:00:00Z", until: `2026-12-28T${until}:00Z`, ...(account === undefined ? {} : { account }), ...more,
} as CredentialLimitDto);
const at = (iso: string): string => iso.slice(11, 16);
const heldUntil = ({ held }: AgentAccounts) => (held?.limit === undefined ? held : at(held.limit.until));
/** What is told of an agent whose next turn cannot begin, where no reported limit says why. */
const problem = (set: AgentAccounts): string | undefined => {
  const held = heldWithoutLimit(set);
  return held && accountProblem(held, at);
};

describe("the accounts of a computer", () => {
  it("counts an account from when somebody signed in to its folder", () => {
    expect(hasOtherAccounts(undefined)).toBe(false);
    expect(hasOtherAccounts(on([]))).toBe(false);
    expect(hasOtherAccounts(on([own, made]))).toBe(false);
    expect(hasOtherAccounts(on([own, { ...one, problem: "signed_out" }]))).toBe(true);
    expect(readableAccounts(on([own, made]))).toEqual([]);
    expect(readableAccounts(on([own, one, made])).map(({ name }) => name)).toEqual(["computer", "team-1"]);
  });

  it("offers only those that can be chosen now", () => {
    expect(accountOptions(on([own, one, two, made, { name: "out", who: "o1", problem: "signed_out" }]))).toEqual([
      { ref: ref(own), label: "Own sign-in · ada@example.com" }, { ref: ref(one), label: "team-1 · ada@keel.example" }, { ref: ref(two), label: "team-2" },
    ]);
  });

  it("has a card for each, and still one to go back to once the default's folder is gone", () => {
    expect(claudeCards(on([]))).toEqual([]);
    expect(claudeCards(on([own, made]))).toHaveLength(2);
    expect(claudeCards({ ...on([own, one]), disabled_runtimes: ["claude"] })).toEqual([]);
    expect(claudeCards(on([], { default_account: ref(one) }))).toEqual([{ name: "computer" }]);
  });

  it("puts the computer's own sign-in first everywhere, wherever the daemon has it", () => {
    const runner = on([one, two, own]);
    const names = ["computer", "team-1", "team-2"];
    expect(claudeCards(runner).map(({ name }) => name)).toEqual(names);
    expect(readableAccounts(runner).map(({ name }) => name)).toEqual(names);
    expect(accountOptions(runner).map((option) => option.ref.name)).toEqual(names);
  });

  it("tells the default by its name and whose it is", () => {
    expect(isDefault(own, on([own, one]))).toBe(true);
    const chosen = on([own, one], { default_account: ref(one) });
    expect([own, one, { ...one, who: "x9" }].map((account) => isDefault(account, chosen))).toEqual([false, true, false]);
    expect(isDefault({ name: "computer" }, on([], { default_account: ref(own) }))).toBe(true);
  });
});

describe("why an account cannot be used", () => {
  it("is what the server would say", () => {
    const runner = on([own, one, { name: "team-3", who: "t3", problem: "overridden" }]);
    expect(accountObstacle(ref(one), runner)).toBeUndefined();
    expect(accountObstacle({ name: "gone", who: "g1" }, runner)).toBe("missing");
    expect(accountObstacle({ name: "team-3", who: "t3" }, runner)).toBe("overridden");
    expect(accountObstacle({ name: "team-1", who: "before" }, runner)).toBe("someone_else");
    expect(accountObstacle(ref(one), on([own, one], { supported: false }))).toBe("old_daemon");
    expect(accountObstacle(ref(one), { online: true, claude_accounts: undefined })).toBe("old_daemon");
    // The computer's own is looked at only as a session begins while there is no other.
    expect(accountObstacle(ref(own), on([]))).toBeUndefined();
  });

  it("is not the daemon's age while the computer is away", () => {
    expect(accountObstacle(ref(one), on([own, one], { supported: false }, false))).toBeUndefined();
    expect(accountObstacle(ref(one), on([own], { supported: false }, false))).toBe("missing");
    expect(accountObstacle(ref(one), { online: false, claude_accounts: undefined })).toBeUndefined();
  });
});

describe("the accounts an agent may use", () => {
  const runner = on([own, one, two]);

  it("are the computer's default when none is set, and its own sign-in when that has none either", () => {
    const none = agentAccounts(undefined, runner, [limit("15:00", "team-1")], NOW);
    expect(none).toMatchObject({ from: "computer", accounts: [{ name: "computer" }], held: undefined });
    expect(heldUntil(agentAccounts([], runner, [limit("15:00")], NOW))).toBe("15:00");
    const byDefault = agentAccounts([], on([own, one], { default_account: ref(one) }), [limit("15:00", "team-1")], NOW);
    expect(byDefault.accounts[0]?.name).toBe("team-1");
    expect(heldUntil(byDefault)).toBe("15:00");
  });

  it("hold it up only when none can be used, until the first is free again", () => {
    const order = [ref(one), ref(two)];
    const waitsForOne = agentAccounts(order, runner, [limit("15:00", "team-1")], NOW);
    expect(waitsForOne.held).toBeUndefined();
    expect(waitsForOne.accounts.map((account) => standingNote(account, at))).toEqual(["Usage limit until 15:00", undefined]);
    expect(heldUntil(agentAccounts(order, runner, [limit("15:00", "team-1"), limit("13:00", "team-2")], NOW))).toBe("13:00");
    // Several limits of one account: free once the last has ended. One that has ended is none.
    expect(heldUntil(agentAccounts([ref(one)], runner, [limit("13:00", "team-1"), limit("15:00", "team-1"), limit("11:30", "team-1")], NOW))).toBe("15:00");
    expect(agentAccounts([ref(one)], runner, [limit("11:30", "team-1")], NOW).held).toBeUndefined();
    // Of another account, runtime or computer.
    expect(agentAccounts([ref(one)], runner, [limit("15:00"), limit("15:00", "team-1", { runtime: "codex" }), limit("15:00", "team-1", { runner_id: "pro" })], NOW).held).toBeUndefined();
  });

  it("wait for the one with a time, when the other is not there", () => {
    const mixed = agentAccounts([{ name: "gone", who: "g1" }, ref(two)], runner, [limit("15:00", "team-2")], NOW);
    expect(heldUntil(mixed)).toBe("15:00");
    expect(problem(mixed)).toBeUndefined();
    expect(standingNote(mixed.accounts[0]!, String)).toBe('The Claude account "gone" is not on this computer.');
  });

  it("do not wait for the limit of somebody else signed in under the name", () => {
    const before = { name: "team-1", who: "before" };
    const replaced = agentAccounts([before], runner, [limit("15:00", "team-1")], NOW);
    expect(limitHolding(replaced)).toBeNull();
    expect(problem(replaced)).toMatch(/is signed in to another account now/);
    expect(standingNote(replaced.accounts[0]!, String)).not.toContain("15:00");
    // The other account of its order is waited for all the same.
    expect(limitHolding(agentAccounts([before, ref(two)], runner, [limit("14:00", "team-1"), limit("15:00", "team-2")], NOW))?.account).toBe("team-2");
  });

  it("say why, and give no time, when none can come back by itself", () => {
    const gone = { name: "gone", who: "g1" };
    const alone = agentAccounts([gone], runner, [], NOW);
    expect(alone.held).toMatchObject({ name: "gone", obstacle: "missing" });
    expect(problem(alone)).toBe(`The Claude account "gone" is not on this computer. The agent's work waits, and no other account is used instead.`);
    expect(problem(agentAccounts([gone, { ...ref(one), who: "before" }], runner, [], NOW))).toMatch(/^None of its Claude accounts can be used now\./);
  });
});

const until = (time: string) => `2026-12-28T${time}:00.000Z`;
const says = (account: ClaudeAccountReport, standing: AgentClaudeAccountDto["standing"], more: Partial<AgentClaudeAccountDto> = {}): AgentClaudeAccountDto => ({ ...ref(account), standing, ...more });
const label = (accounts: AgentAccounts) => {
  const held = heldWithoutLimit(accounts);
  return held && heldLabel(held);
};

describe("the accounts of an agent, as the server says they stand", () => {
  const runner = on([own, one, two]);
  const set = (order: readonly AgentClaudeAccountDto[], limits: readonly CredentialLimitDto[] = []) => agentAccounts(order, runner, limits, NOW);

  it("hold it up at the share the server stops at, before Claude Code reports a limit", () => {
    const near = set([says(one, "used_up", { until: until("15:00") })]);
    expect(limitHolding(near)).toBeNull();
    expect([label(near), waitsForUsage(heldWithoutLimit(near)!)]).toEqual(["Usage limit", true]);
    expect(problem(near)).toBe(`The Claude account "team-1" has almost none of its included usage left, which resets at 15:00. The agent's work waits until then, and no other account is used instead.`);
    expect(standingNote(near.accounts[0]!, at)).toBe("Usage limit until 15:00");
    expect(problem(set([says(own, "used_up")]))).toBe(`This computer's own Claude sign-in has almost none of its included usage left, and it is not known when that resets. The agent's work waits, and no other account is used instead.`);
  });

  it("are told with the reported limit only while that is what is waited for", () => {
    expect(limitHolding(set([says(one, "used_up", { until: until("15:00") })], [limit("15:00", "team-1")]))?.account).toBe("team-1");
    // Its week is used up as well, and resets later.
    const longer = set([says(one, "used_up", { until: until("20:00") })], [limit("15:00", "team-1")]);
    expect(limitHolding(longer)).toBeNull();
    expect(problem(longer)).toContain("resets at 20:00");
    // The server's word counts, whatever the page would make of the limits.
    expect(set([says(one, "usable")], [limit("15:00", "team-1")]).held).toBeUndefined();
  });

  it("are told as used up where one is also rate limited until then: that is why the next is used", () => {
    const [rate, quota] = [limit("15:00", "team-1", { failure: "rate_limited" }), limit("15:00", "team-1")];
    const usedUp = says(one, "used_up", { until: until("15:00") });
    const goesOn = set([usedUp, says(two, "usable")], [rate]);
    expect([goesOn.held, standingNote(goesOn.accounts[0]!, at)]).toEqual([undefined, "Usage limit until 15:00"]);
    const alone = set([usedUp], [rate]);
    expect([limitHolding(alone), label(alone)]).toEqual([null, "Usage limit"]);
    // Both were reported: the one that says so is told.
    expect(limitHolding(set([usedUp], [rate, quota]))).toBe(quota);
    expect(limitHolding(set([says(one, "rate_limited", { until: until("15:00") })], [quota, rate]))).toBe(rate);
  });

  it("say nothing of one that can be used, or is read before the next turn", () => {
    const ready = set([says(one, "used_up", { until: until("15:00") }), says(two, "to_read")]);
    expect(ready.held).toBeUndefined();
    expect(ready.accounts.map((account) => standingNote(account, at))).toEqual(["Usage limit until 15:00", undefined]);
    // Its time has passed: how it stands is asked again.
    const passed = set([says(one, "used_up", { until: until("11:00") })]);
    expect([passed.held, standingNote(passed.accounts[0]!, at)]).toEqual([undefined, undefined]);
  });

  it("wait for one that is rate limited, though the next could be used, but not for one after a usable one", () => {
    const limited = says(one, "rate_limited", { until: until("12:05") });
    const waits = set([limited, says(two, "usable")]);
    expect([label(waits), waits.held?.name]).toEqual(["Rate limited", "team-1"]);
    expect(problem(waits)).toBe(`The Claude account "team-1" is rate limited until 12:05. The agent's work waits until then.`);
    expect(set([says(two, "usable"), limited]).held).toBeUndefined();
    // The same where the page works it out itself.
    expect(limitHolding(agentAccounts([ref(one), ref(two)], runner, [limit("12:05", "team-1", { failure: "rate_limited" })], NOW))?.account).toBe("team-1");
  });

  it("wait for the first that comes back, and for one that may never last", () => {
    const missing = says({ name: "gone", who: "g1" }, "unavailable", { obstacle: "missing" });
    const none = set([missing, says(one, "used_up"), says(two, "unread", { until: until("12:10") })]);
    expect([label(none), none.held?.name]).toEqual(["Account unavailable", "team-2"]);
    expect(problem(none)).toBe("None of its Claude accounts can be used now. The first that may be used again is team-2, at 12:10. The agent's work waits, and no account outside its order is used instead.");
    expect(none.accounts.map((account) => standingNote(account, at))).toEqual(['The Claude account "gone" is not on this computer.', "Usage limit; when it resets is not known", "Its usage could not be read; Pier tries again after 12:10"]);
    expect(set([missing, says(one, "used_up")]).held?.name).toBe("team-1");
    expect(problem(set([says(two, "unread", { until: until("12:10") })]))).toBe(`The Claude account "team-2" did not say how much of its usage is left, and is asked again after 12:10. The agent's work waits, and no other account is used instead.`);
  });
});

const names = (options: readonly { readonly ref: { readonly name: string } }[]) => options.map((option) => option.ref.name);

describe("choosing an order", () => {
  const runner = on([own, one, two]);

  it("offers each account once, and keeps one that can no longer be chosen", () => {
    expect(names(optionsAt([], 0, runner))).toEqual(["computer", "team-1", "team-2"]);
    expect(names(optionsAt([ref(one), ref(two)], 0, runner))).toEqual(["computer", "team-1"]);
    expect(names(optionsAt([ref(one)], 1, runner))).toEqual(["computer", "team-2"]);
    // Another person is signed in there now: the choice stays as it was, and the account there now can be chosen instead.
    const before = { name: "team-1", who: "before" };
    expect(optionsAt([before], 0, runner).slice(0, 1)).toEqual([{ ref: before, label: "team-1 (cannot be used now)" }]);
    expect(optionsAt([before], 0, runner)).toContainEqual({ ref: ref(one), label: "team-1 · ada@keel.example" });
  });

  it("moves one by one place, and tells orders apart by whose accounts they are", () => {
    const order = [ref(one), ref(two), ref(own)];
    expect(movedBy(order, 2, -1).map(({ name }) => name)).toEqual(["team-1", "computer", "team-2"]);
    expect(movedBy(order, 0, 1).map(({ name }) => name)).toEqual(["team-2", "team-1", "computer"]);
    expect(sameOrder(order, [...order])).toBe(true);
    expect(sameOrder(order, movedBy(order, 0, 1))).toBe(false);
    expect(sameOrder([ref(one)], [{ name: "team-1", who: "x9" }])).toBe(false);
  });
});

const agent = (handle: string, runtime: string | null, more: Partial<ManagedAgentDto> = {}): ManagedAgentDto =>
  ({ handle, runtime, model: null, effort: null, runner_name: "mini", runner_id: "mini", channels: [], ...more }) as ManagedAgentDto;

it("names the agents a computer's default is for, and those only whose reviews it is for", () => {
  expect(
    followers(
      [agent("ada", "claude"), agent("bob", "codex"), agent("muse", "claude", { claude_accounts: [ref(one)] }), agent("far", "claude", { runner_id: "pro" }), agent("old", "claude", { archived_at: "2026-12-01T00:00:00Z" })],
      "mini",
    ),
  ).toEqual({ runs: ["ada"], reviews: ["bob"] });
});

describe("who uses which account", () => {
  const agents = [
    agent("scout", "claude"),
    agent("bob", "codex"),
    agent("tibo", "codex", { claude_accounts: [ref(two)] }),
    agent("tug", "claude", { claude_accounts: [ref(two)] }),
    agent("muse", "claude", { claude_accounts: [ref(one)] }),
    agent("ada", "claude"),
    agent("far", "claude", { runner_id: "pro", claude_accounts: [ref(one)] }),
    agent("old", "claude", { archived_at: "2026-12-01T00:00:00Z" }),
  ];
  /** `name: set | by default | reviews by default`, with what stands beside each name. */
  const told = (runner: ReturnType<typeof on>, of = agents) =>
    accountUse(of, runner).map(({ name, account, set, byDefault, reviews }) => {
      const listOf = (users: typeof set) => users.map((user) => `${user.handle} ${userNote(user)}`.trim()).join(", ");
      return `${name}${account === undefined ? " (gone)" : ""}: ${listOf(set)} | ${listOf(byDefault)} | ${reviews.join(", ")}`;
    });

  it("tells those it is set for from those that go by the default, and an agent from the reviews of one", () => {
    expect(told(on([one, two, own]))).toEqual(["computer:  | ada, scout | bob", "team-1: muse |  | ", "team-2: tug, tibo reviews |  | "]);
    expect(told(on([one, two, own], { default_account: ref(one) }))).toEqual(["computer:  |  | ", "team-1: muse | ada, scout | bob", "team-2: tug, tibo reviews |  | "]);
  });

  it("names an agent under each of its accounts, with its place", () => {
    const several = [agent("dhh", "claude", { claude_accounts: [ref(two), ref(one), ref(own)] }), agent("muse", "claude", { claude_accounts: [ref(one), ref(two)] })];
    expect(told(on([own, one, two]), several)).toEqual(["computer: dhh 3rd |  | ", "team-1: muse 1st, dhh 2nd |  | ", "team-2: dhh 1st, muse 2nd |  | "]);
  });

  it("keeps the agents of an account that is gone, and says who is set for a sign-in before the one there now", () => {
    expect(told(on([own, one]))).toEqual(["computer:  | ada, scout | bob", "team-1: muse |  | ", "team-2 (gone): tug, tibo reviews |  | "]);
    expect(told(on([own], { default_account: ref(one) }), [agent("ada", "claude")])).toEqual(["computer:  |  | ", "team-1 (gone):  | ada | "]);
    // The last folder went: the server names no account then, not even the computer's own.
    expect(told(on([]), [agent("ada", "claude"), agents[4]!])).toEqual(["computer:  | ada | ", "team-1 (gone): muse |  | "]);
    expect(told(on([own, { ...one, who: "x9" }]), [agents[4]!])).toEqual(["computer:  |  | ", "team-1: muse other sign-in |  | "]);
  });

  it("is nothing for a computer with one account, or with Claude turned off", () => {
    expect(told(on([]), [agent("ada", "claude"), agent("bob", "codex")])).toEqual([]);
    expect(told(on([]), [agent("ada", "claude", { claude_accounts: [ref(own)] })])).toEqual([]);
    expect(accountUse(agents, { ...on([own, one]), disabled_runtimes: ["claude"] })).toEqual([]);
  });
});

it("gives a command that works as it stands, with the folder exactly as the daemon has it", () => {
  expect(nextName([])).toBe("work");
  expect(nextName(["computer", "work", "work-2"])).toBe("work-3");
  expect(signInCommand("/home/ada/.pier/runtimes/claude", "work")).toBe(
    "mkdir -p /home/ada/.pier/runtimes/claude/work && CLAUDE_CONFIG_DIR=/home/ada/.pier/runtimes/claude/work claude auth login",
  );
  expect(signInCommand("/Users/ada l'o/claude", "work")).toContain(String.raw`CLAUDE_CONFIG_DIR='/Users/ada l'\''o/claude/work' claude`);
  expect(signInCommand("/a", "computer")).toBe("claude auth login");
});
