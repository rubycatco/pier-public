// Agents on several Claude accounts of one computer (T-2321): which account a Run uses, what waits when it cannot be
// used, and what becomes of Runs, sessions and limits when an agent or a sign-in changes. See orchestrator.test.ts.

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  formatWakeWait,
  OWN_CLAUDE_ACCOUNT,
  RUN_ID_HEADER,
  type AgentDetailsResponse,
  type ChannelMembersResponse,
  type ClaudeAccountReport,
  type ManagedAgentsResponse,
  type RunnerResponse,
  type RunnersResponse,
} from "@pier/shared/protocol";

import { actors, runners, runs, wakeTraces } from "../db/schema.ts";
import { messagesOf, seedWorkspace, setAgentRuntime } from "../db/testing.ts";
import {
  advance,
  agentHandle,
  ago,
  allRuns,
  anotherAgent,
  api,
  asRunOf,
  channel,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  limitReached,
  mention,
  MINUTE,
  notices,
  orchestrator,
  queued,
  ready,
  runFor,
  say,
  starts,
  stops,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";
import { connect, DIRECTORY, key, lastRun, limits, OWN, pick, ref, report, setDefault, signedIn, SPARE, stoppedAtRest, TEAM, waits } from "./claudeAccountsTesting.ts";

useOrchestrator();

/** Has the owner choose `account` once what is under way has read the agent, before it commits anything. Says whether it did. */
function pickedMidway(account: ClaudeAccountReport): () => boolean {
  const { db } = database;
  const [select, transaction] = [db.select.bind(db), db.transaction.bind(db)] as [(...args: unknown[]) => never, typeof db.transaction];
  let read = false;
  let saved = false;
  vi.spyOn(db, "select").mockImplementation((...args: unknown[]) => {
    read ||= Object.keys(args[0] ?? {}).includes("claudeAccounts");
    return select(...args);
  });
  vi.spyOn(db, "transaction").mockImplementation(async (...args) => {
    if (read && !saved) {
      saved = true;
      vi.restoreAllMocks();
      await db.update(actors).set({ claudeAccounts: [ref(account)] }).where(eq(actors.id, workspace.agentId));
    }
    return transaction(...args);
  });
  return () => saved;
}

const said = (runId: string) => deliveries().filter((frame) => frame.run_id === runId).map((frame) => frame.text).join("\n");
const events = async () => (await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event").map((message) => message.content);

beforeEach(async () => {
  await connect();
  await report(OWN, TEAM, SPARE);
});

describe("which account a Run uses", () => {
  it("is the computer's own sign-in with nothing chosen, and then the daemon is told nothing of accounts", async () => {
    await say(channel, `${mention} hello`);

    expect(starts()).toEqual([{ type: "run:start", run_id: expect.any(String), agent_handle: agentHandle(), runtime: "claude" }]);
    expect((await lastRun()).credentialKey).toBe(key());
  });

  it("is the agent's own choice, else the computer's default, each named to the daemon with whose it is", async () => {
    const other = await anotherAgent();
    await setDefault(TEAM);
    await pick(SPARE, other.handle);
    await say(channel, `${mention} @${other.handle} hello`);

    const told = Object.fromEntries(starts().map((frame) => [frame.agent_handle, frame.claude_account]));
    expect(told).toEqual({ [agentHandle()]: ref(TEAM), [other.handle]: ref(SPARE) });
    expect([(await lastRun()).credentialKey, (await lastRun(other.id)).credentialKey]).toEqual([key("team"), key("spare")]);
  });

  it("does not matter to an agent of another runtime", async () => {
    await setAgentRuntime(database.db, workspace.agentId, "codex");
    await pick(TEAM);
    await report(OWN);
    await say(channel, `${mention} hello`);
    expect(starts()).toMatchObject([{ runtime: "codex" }]);
    expect(starts()[0]?.claude_account).toBeUndefined();
  });

  it("is waited for while it cannot be used, and no other is used instead", async () => {
    await pick(TEAM);
    const cases: readonly (readonly [ClaudeAccountReport[], string])[] = [
      [[OWN, { name: "team", problem: "signed_out" }], "signed_out"],
      [[OWN, { name: "team", problem: "overridden" }], "overridden"],
      [[OWN, signedIn("team", "eve")], "someone_else"],
      [[OWN, SPARE], "missing"],
    ];
    await report(...cases[0]![0]);
    await say(channel, `${mention} hello`);
    for (const [accounts, obstacle] of cases) {
      await report(...accounts);
      await orchestrator.reconcile();
      expect(await waits()).toEqual([["account_unavailable", "team", obstacle]]);
    }
    const [wake] = await queued();
    expect(formatWakeWait(wake!, [], String)).toBe('The Claude account "team" is not on this computer; only accounts chosen for the agent are used');
    expect(await allRuns()).toEqual([]);

    await report(OWN, TEAM);
    await orchestrator.reconcile();
    expect(starts()).toMatchObject([{ claude_account: ref(TEAM) }]);
  });

  it("is waited for on a daemon too old to be told of it, while agents with none chosen go on there as before", async () => {
    const other = await anotherAgent();
    await pick(TEAM);
    await ready();
    await say(channel, `${mention} @${other.handle} hello`);
    expect(starts()).toMatchObject([{ agent_handle: other.handle }]);
    expect(await waits()).toEqual([["account_unavailable", "team", "old_daemon"]]);

    // So too with a default: no agent there is quietly put on the computer's own sign-in.
    await setDefault(SPARE);
    await turnEnds((await lastRun(other.id)).id);
    await say(channel, `@${other.handle} again`);
    expect(starts()).toHaveLength(1);
    expect(await waits()).toContainEqual(["account_unavailable", "spare", "old_daemon"]);
  });
});

describe("a limit of one account", () => {
  it("holds up the agents on that account alone, wherever it is shown, and is told by the account's name", async () => {
    const [onSpare, onOwn] = [await anotherAgent(), await anotherAgent()];
    await pick(TEAM);
    await pick(SPARE, onSpare.handle);
    await say(channel, `${mention} hello`);
    // The API reads the clock itself: a reset still to come by it.
    await limitReached((await lastRun()).id, { resetsAt: new Date(Date.now() + 2 * HOUR), reason: `keel@example.com hit its limit (${DIRECTORY}/team)` });
    expect(await limits()).toEqual([key("team")]);

    forgetSent();
    await say(channel, `${mention} @${onSpare.handle} @${onOwn.handle} and now?`);
    expect(starts().map((frame) => frame.agent_handle).toSorted()).toEqual([onSpare.handle, onOwn.handle].toSorted());
    expect(await waits()).toEqual([["usage_limit", "team", undefined]]);

    const members = (await api.call<ChannelMembersResponse>(workspace.owner.token, "GET", `/api/channels/${workspace.channelName}/members`)).body.members;
    const limited = members.filter((member) => member.usage_limit != null).map((member) => [member.handle, member.usage_limit?.account]);
    expect(limited).toEqual([[agentHandle(), "team"]]);
    for (const [handle, account] of [[agentHandle(), "team"], [onSpare.handle, undefined], [onOwn.handle, undefined]] as const) {
      const { agent } = (await api.call<AgentDetailsResponse>(workspace.owner.token, "GET", `/api/agents/${handle}`)).body;
      expect(agent.usage_limit?.account, handle).toBe(account);
    }

    // Everyone in the channel reads it: the account's name there, never whose it is or where.
    expect((await events()).join("\n")).toContain('Reached the usage limit of the claude account "team"');
    expect((await events()).join("\n")).toContain("Until then no turn begins on this account, and this turn is done again as soon as one of the agent's accounts can be used.");
    expect(JSON.stringify([await events(), await allRuns(), (await api.runs(workspace.owner)).body])).not.toMatch(/keel@example\.com|\.pier\/runtimes/u);
  });
});

/** The agent at work on `team` for the owner, and then given `spare`. */
async function switchedAtWork(): Promise<string> {
  // Later than any Run before, so that it is the last one.
  advance(1_000);
  await pick(TEAM);
  await say(channel, `${mention} a long job`);
  const { id } = await lastRun();
  advance(1_000);
  forgetSent();
  await pick(SPARE);
  return id;
}

const turn = async (session: string) => {
  advance(1_000);
  await say(channel, `${mention} go on`);
  const { id } = await lastRun();
  await turnEnds(id, "ok", { session });
  await stoppedAtRest(id);
  const resumed = starts().at(-1)?.resume;
  forgetSent();
  return resumed;
};

describe("an agent given another account", () => {
  it("finishes the turn at work on the one it began with, which is told nothing more; the next is in a new session on the other", async () => {
    const task = await give();
    await turnEnds((await runFor(task))!.id);
    const first = await switchedAtWork();

    await say(channel, `${mention} one more thing`);
    await say(channel, `${mention} see ${task.ref}`);
    const direct = `@${agentHandle()}`;
    await say(direct, "and this");
    expect([deliveries(), notices(), starts()]).toEqual([[], [], []]);
    // Asked once, not with every pass, and never to stop at once: only when it has nothing left to do.
    expect(stops()).toEqual([{ type: "run:stop", run_id: first, reason: "requested", when_quiet: true }]);
    expect((await queued()).filter((wake) => !wake.for_task).every((wake) => wake.reason === "busy")).toBe(true);

    await turnEnds(first, "ok", { session: "session-of-team" });
    expect([deliveries(), starts()]).toEqual([[], []]);
    await stoppedAtRest(first);
    await orchestrator.reconcile();

    expect(starts()).toMatchObject([{ claude_account: ref(SPARE) }]);
    expect(starts()[0]?.resume).toBeUndefined();
    const second = await lastRun();
    expect([second.credentialKey, second.sessionStart]).toEqual([key("spare"), "fresh"]);
    expect(said(second.id)).toContain("one more thing");

    // What the one before says late, again and again, says nothing of the account there is now.
    await limitReached(first);
    await turnEnds(first);
    expect(await limits()).toEqual([]);
    expect((await lastRun()).status).toBe("starting");
  });

  it("asks again of a daemon that connects anew", async () => {
    const first = await switchedAtWork();
    await say(channel, `${mention} one more thing`);
    expect(stops()).toHaveLength(1);
    await connect([first]);
    await orchestrator.reconcile();
    expect(stops()).toHaveLength(2);
    expect(deliveries()).toEqual([]);
  });

  it("hands the waiting Run of the one before no further turn when the choice is made in the middle of a pass", async () => {
    await pick(TEAM);
    await say(channel, `${mention} one`);
    const first = (await lastRun()).id;
    await turnEnds(first);
    advance(1_000);
    forgetSent();
    const saved = pickedMidway(SPARE);
    await say(channel, `${mention} two`);
    expect([saved(), deliveries()]).toEqual([true, []]);

    await orchestrator.reconcile();
    expect([deliveries(), stops()]).toEqual([[], [{ type: "run:stop", run_id: first, reason: "requested", when_quiet: true }]]);
    await stoppedAtRest(first);
    await orchestrator.reconcile();
    expect(starts()).toMatchObject([{ claude_account: ref(SPARE) }]);
    expect(said((await lastRun()).id)).toContain("two");
  });

  it("tells the turn at work on the one before of nothing new when the choice is made in the middle of a notice", async () => {
    await pick(TEAM);
    await say(channel, `${mention} one`);
    const direct = `@${agentHandle()}`;
    await say(direct, "and this");
    expect(notices()).toHaveLength(1);
    const saved = pickedMidway(SPARE);
    await say(direct, "and that");
    expect([saved(), notices().length]).toEqual([true, 1]);
  });

  it("does what the one before had been handed already only once: when that turn ends well it is done with", async () => {
    await pick(TEAM);
    await say(channel, `${mention} the tenth`);
    const first = (await lastRun()).id;
    await say(channel, `${mention} the eleventh`);
    const [tenth] = deliveries().filter((frame) => frame.run_id === first);
    await pick(SPARE);
    forgetSent();

    await turnEnds(first, "ok", { deliveredThrough: tenth?.delivery_seq ?? 0 });
    await orchestrator.reconcile();
    expect((await lastRun()).status).toBe("running");
    expect([starts(), stops()]).toEqual([[], []]);
    await turnEnds(first);
    await orchestrator.reconcile();
    expect(starts()).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  it("does it again on the other account when that turn fails", async () => {
    await pick(TEAM);
    await say(channel, `${mention} the tenth`);
    const first = (await lastRun()).id;
    await say(channel, `${mention} the eleventh`);
    const [tenth] = deliveries().filter((frame) => frame.run_id === first);
    await pick(SPARE);
    await turnEnds(first, "ok", { deliveredThrough: tenth?.delivery_seq ?? 0 });
    forgetSent();

    advance(1_000);
    await limitReached(first);
    await orchestrator.reconcile();
    // The limit is the first account's, and the other is not made to wait for it.
    expect(await limits()).toEqual([key("team")]);
    expect(starts()).toMatchObject([{ claude_account: ref(SPARE) }]);
    expect(said((await lastRun()).id)).toContain("the eleventh");
  });

  it("goes on with a session only when the last Run there was on the same account", async () => {
    await pick(TEAM);
    expect(await turn("team-1")).toBeUndefined();
    expect(await turn("team-1")).toBe("team-1");
    await pick(SPARE);
    expect(await turn("spare-1")).toBeUndefined();
    // Back again: its older session there missed what the other account's handled.
    await pick(TEAM);
    expect(await turn("team-2")).toBeUndefined();
    expect(await turn("team-2")).toBe("team-2");
    // The computer's own is one more account.
    await pick(undefined);
    expect(await turn("own-1")).toBeUndefined();
    expect(await turn("own-1")).toBe("own-1");
  });
});

describe("an agent back on a computer it had left for another", () => {
  // The last, of an agent with no account chosen anywhere, is as it was before there were accounts.
  it.each([
    ["one it was on by name, after a Run by name", TEAM, "claude/team", "claude/team", undefined],
    ["one it was on by name, after a Run on the other's own", TEAM, "claude/team", "claude", undefined],
    ["the computer's own, after a Run by name", undefined, "claude", "claude/team", undefined],
    ["the computer's own, after a Run on the other's own", undefined, "claude", "claude", "before-the-move"],
  ] as const)("goes on with its session only where neither account has a name: %s", async (_which, account, here, there, resume) => {
    await pick(account);
    const elsewhere = await database.db.transaction((tx) => seedWorkspace(tx));
    advance(HOUR);
    const ended = { agentId: workspace.agentId, targetConversationId: workspace.channelId, runtime: "claude", status: "stopped" as const };
    await database.db.insert(runs).values([
      { ...ended, runnerId: workspace.runnerId, credentialKey: `${workspace.runnerId}/${here}`, runtimeSessionId: "before-the-move", startedAt: ago(9), endedAt: ago(8) },
      { ...ended, runnerId: elsewhere.runnerId, credentialKey: `${elsewhere.runnerId}/${there}`, runtimeSessionId: "elsewhere", startedAt: ago(4), endedAt: ago(2) },
    ]);

    await say(channel, `${mention} back here`);
    expect(starts()).toHaveLength(1);
    expect(starts()[0]?.resume).toBe(resume);
  });
});

describe("somebody else signed in under the same name", () => {
  it("leaves nothing of the one before: no session, no wait, and no word of a limit however late", async () => {
    const other = await anotherAgent();
    await pick(TEAM);
    await pick(TEAM, other.handle);
    await say(channel, `${mention} @${other.handle} hello`);
    const [limited, atWork] = [(await lastRun()).id, (await lastRun(other.id)).id];
    await limitReached(limited);
    expect(await limits()).toEqual([key("team")]);

    advance(1_000);
    const eve = signedIn("team", "eve");
    expect(await report(OWN, eve, SPARE)).toEqual(["team"]);
    expect(await limits()).toEqual([]);
    await pick(eve, other.handle);
    await limitReached(atWork);
    expect(await limits()).toEqual([]);

    // And back to the first: what ran before is still not on the sign-in there now.
    advance(1_000);
    await report(OWN, TEAM, SPARE);
    await pick(undefined);
    await say(channel, `@${other.handle} again`);
    const [again] = (await allRuns()).filter((run) => run.agentId === other.id && run.status === "starting");
    if (again !== undefined) await limitReached(again.id);
    advance(1_000);
    await report(OWN, eve, SPARE);
    await report(OWN, TEAM, SPARE);
    await limitReached(atWork);
    expect(await limits()).toEqual([]);
  });

  it("counts for the computer's own sign-in too, from the first change on: what ran there before there were others still counts", async () => {
    await report();
    await say(channel, `${mention} hello`);
    const first = (await lastRun()).id;
    await turnEnds(first, "ok", { session: "own-1" });
    await stoppedAtRest(first);
    advance(1_000);
    await report(OWN, TEAM);
    await say(channel, `${mention} go on`);
    expect(starts().at(-1)?.resume).toBe("own-1");

    // At work when someone else signs in: it finishes, is given nothing more, and its session is left with it.
    const second = (await lastRun()).id;
    advance(1_000);
    expect(await report(signedIn(OWN_CLAUDE_ACCOUNT, "bob"), TEAM)).toEqual([OWN_CLAUDE_ACCOUNT]);
    forgetSent();
    await say(channel, `${mention} and now?`);
    expect(deliveries()).toEqual([]);
    expect(stops()).toMatchObject([{ run_id: second, when_quiet: true }]);
    await turnEnds(second, "ok", { session: "own-1" });
    await stoppedAtRest(second);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    expect(starts()[0]?.resume).toBeUndefined();
  });

  it("keeps an account's wait and sessions while it is only signed out for a while", async () => {
    await pick(TEAM);
    await say(channel, `${mention} hello`);
    await turnEnds((await lastRun()).id, "ok", { session: "team-1" });
    await stoppedAtRest((await lastRun()).id);
    advance(1_000);
    expect(await report(OWN, { name: "team", problem: "signed_out" }, SPARE)).toEqual([]);
    expect(await report(OWN, TEAM, SPARE)).toEqual([]);
    await say(channel, `${mention} go on`);
    expect(starts().at(-1)?.resume).toBe("team-1");
  });
});

describe("side questions", () => {
  it("are answered on the Run's account, whatever the computer's own sign-in is", async () => {
    await database.db.update(runners).set({ runtimeModels: { claude: { status: "unavailable", reason: "Signed out.", signed_out: true } } }).where(eq(runners.id, workspace.runnerId));
    const other = await anotherAgent();
    await pick(TEAM);
    await say(channel, `${mention} @${other.handle} hello`);
    const live = (await api.runs(workspace.owner)).body.runs;
    // The app under test connects no daemon of its own to the question's path: only the reason tells them apart.
    const asked = Object.fromEntries(live.map((run) => [run.agent_handle, run.side_question]));
    expect(asked[agentHandle()]).toEqual({ available: true });
    expect(asked[other.handle]).toMatchObject({ available: false, reason: expect.stringContaining("has not said it can answer") });
  });
});

const runnerSeenBy = async ({ token, runId }: { token: string; runId?: string }) =>
  (await api.call<RunnersResponse>(token, "GET", "/api/runners", runId === undefined ? {} : { headers: { [RUN_ID_HEADER]: runId } })).body.runners[0]!;

const changeAgent = (body: Record<string, unknown>, token = workspace.owner.token) => api.call(token, "PATCH", `/api/agents/${agentHandle()}`, { body });

const changeRunner = (body: Record<string, unknown>) => api.call<RunnerResponse>(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body });

describe("choosing an account", () => {
  it("takes only one that is signed in there now, by the name and by whose it is, and only from the owner", async () => {
    for (const claude_accounts of [[{ name: "team", who: "eve" }], [{ name: "gone", who: "keel" }], [ref(TEAM), { name: "gone", who: "alice" }], [ref(TEAM), ref(TEAM)], [{ name: "../team", who: "keel" }]]) {
      expect((await changeAgent({ claude_accounts })).status, JSON.stringify(claude_accounts)).toBe(400);
    }
    expect((await changeAgent({ claude_accounts: [ref(TEAM)] }, workspace.agent.token)).status).toBe(403);
    await report(OWN, { name: "team", problem: "signed_out" });
    expect((await changeAgent({ claude_accounts: [ref(TEAM)] })).error?.message).toContain('The Claude account "team" is signed out');
    expect(await database.db.select({ chosen: actors.claudeAccounts }).from(actors).where(eq(actors.id, workspace.agentId))).toEqual([{ chosen: null }]);

    await report(OWN, TEAM);
    const saved = await api.call<ManagedAgentsResponse>(workspace.owner.token, "PATCH", `/api/agents/${agentHandle()}`, { body: { claude_accounts: [ref(TEAM)] } });
    expect(saved.body.agents.find((agent) => agent.handle === agentHandle())?.claude_accounts).toEqual([{ ...ref(TEAM), standing: "usable" }]);

    expect((await changeRunner({ claude_default_account: { name: "team", who: "eve" } })).status).toBe(400);
    expect((await changeRunner({ claude_default_account: ref(TEAM) })).body.runner.claude_accounts?.default_account).toEqual(ref(TEAM));
    // Another setting leaves it, and what the daemon reported, as they are.
    expect((await changeRunner({ task_slots: 3 })).body.runner.claude_accounts?.accounts.map(({ name }) => name).toSorted()).toEqual([OWN_CLAUDE_ACCOUNT, "team"]);
    expect((await changeRunner({ claude_default_account: null })).body.runner).toMatchObject({ task_slots: 3, claude_accounts: { default_account: null } });
  });

  it("shows whose the accounts are, and where, to the owner alone", async () => {
    await setDefault(TEAM);
    await database.db.update(actors).set({ role: "admin" }).where(eq(actors.id, workspace.agentId));
    await say(channel, `${mention} hello`);

    const byOwner = (await runnerSeenBy(workspace.owner)).claude_accounts;
    expect(byOwner).toMatchObject({ supported: true, directory: DIRECTORY, default_account: ref(TEAM) });
    expect(byOwner?.accounts.find(({ name }) => name === "team")).toEqual(TEAM);

    const byAgent = await runnerSeenBy(asRunOf((await lastRun()).id));
    expect(byAgent.claude_accounts).toEqual({ supported: true, default_account: { name: "team" }, accounts: expect.arrayContaining([{ name: OWN_CLAUDE_ACCOUNT }, { name: "team" }, { name: "spare" }]) });
    const ofItself = (await api.call(workspace.runnerToken, "GET", "/api/runner")).body;
    expect(JSON.stringify([byAgent, ofItself])).not.toMatch(/example\.com| Inc|\.pier\/runtimes/u);
    // Nor in what a server from before accounts shows of a computer's runtimes as it is.
    const [stored] = await database.db.select({ models: runners.runtimeModels }).from(runners).where(eq(runners.id, workspace.runnerId));
    expect(JSON.stringify(stored)).not.toContain("example.com");
  });

  it("says nothing of whose account it was when a turn fails after another took its place", async () => {
    await pick(TEAM);
    for (const reports of [[OWN, signedIn("team", "eve"), SPARE], [OWN, SPARE]]) {
      await report(OWN, TEAM, SPARE);
      await orchestrator.reconcile();
      await say(channel, `${mention} hello`);
      const { id } = await lastRun();
      await report(...reports);
      await turnEnds(id, "error", { errorClass: "quota", reason: "'Keel@mail.example.com' is over its limit (claude-code@2.1.330, @keel)" });
      expect((await events()).at(-1)).toContain("'…' is over its limit (claude-code@2.1.330, @keel)");
      advance(HOUR);
    }
    expect(JSON.stringify(await database.db.select().from(wakeTraces))).not.toContain("example.com");
  });

  it("says nothing of whose account it is when a turn fails", async () => {
    await pick(TEAM);
    await say(channel, `${mention} hello`);
    await turnEnds((await lastRun()).id, "error", { errorClass: "account_changed", reason: `Keel@example.com left ${DIRECTORY}/team.` });
    expect((await events()).at(-1)).toContain("Run failed (account_changed: … left …/team.)");
    advance(MINUTE);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(2);
  });
});
