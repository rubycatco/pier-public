// An agent with several Claude accounts in an order (T-2322): which one each turn begins on, how a session goes on on the
// next, and what comes late from the one before. The choice alone is in accountOrder.test.ts, one account in claudeAccounts.test.ts.

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import {
  CLAUDE_HANDOVER_FEATURE,
  OWN_CLAUDE_ACCOUNT,
  type AgentDetailsResponse,
  type ClaudeAccountReport,
  type ManagedAgentsResponse,
  type RunTurnEndFrame,
} from "@pier/shared/protocol";

import { actors, credentialLimits, runners } from "../db/schema.ts";
import { messagesOf } from "../db/testing.ts";
import { choose, connect, key, lastRun, limits, OFFERS, OWN, ref, report, setDefault, signedIn, SPARE, stoppedAtRest, TEAM, waits } from "./claudeAccountsTesting.ts";
import {
  accountAnswersWith,
  accountHas,
  accountReads,
  advance,
  agentHandle,
  allRuns,
  anotherAgent,
  api,
  channel,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  limitReached,
  mention,
  MINUTE,
  NO_USAGE,
  now,
  orchestrator,
  queued,
  runFor,
  say,
  starts,
  stops,
  turnEnds,
  used,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";

useOrchestrator();

const connectNew = (active: string[] = []) => connect(active, undefined, [CLAUDE_HANDOVER_FEATURE]);
const inHours = (hours: number): Date => new Date(now.getTime() + hours * HOUR);
const said = (runId: string) => deliveries().filter((frame) => frame.run_id === runId).map((frame) => frame.text).join("\n");
const events = async () => (await messagesOf(database.db, workspace.channelId)).filter((message) => message.kind === "event").map((message) => message.content);
/** The passes that a read asks for run after it; so does another, which finds nothing more to do. */
const settled = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await orchestrator.reconcile();
};
/** A thread, whose earlier messages a new session there is shown again. */
const aThread = async (): Promise<string> => `${channel}:${(await api.send(workspace.owner, channel, { content: "a topic", force: true })).body.message.conv_seq}`;
/** What each session was begun with: its account, the one it goes on with, and whose that was. */
const begun = () => starts().map((frame) => [frame.claude_account?.name, frame.resume, frame.resume_account?.name]);

/** All that a late report could change. That a Run which has ended names its session late is taken down, as of any. */
const everything = async () => [(await allRuns()).map(({ runtimeSessionId: _named, ...run }) => run), begun(), deliveries(), await events(), await limits()];

/** Some time after the Run began: the one after it is then the last. */
const limitHit: typeof limitReached = (...reached) => {
  advance(1_000);
  return limitReached(...reached);
};

/** The Run ends its turn well, and is ended at rest, as one whose agent goes on elsewhere is. */
async function turnAndRest(session: string): Promise<void> {
  const { id } = await lastRun();
  advance(1_000);
  await turnEnds(id, "ok", { session });
  await stoppedAtRest(id);
  advance(1_000);
}

beforeEach(async () => {
  await connectNew();
  await report(OWN, TEAM, SPARE);
});

describe("the account each turn begins on", () => {
  it("is the first with usage left, gone back to once it has some again, and the session goes on on each", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} one`);
    const first = (await lastRun()).id;
    await turnEnds(first, "ok", { session: "of-team" });

    // As good as used up, without any limit reached: the Run at rest is ended, and nothing is written of a limit.
    accountHas("team", used(0.95, inHours(2)));
    advance(1_000);
    await say(channel, `${mention} two`);
    expect(stops()).toEqual([{ type: "run:stop", run_id: first, reason: "requested", when_quiet: true }]);
    await stoppedAtRest(first);
    await settled();
    expect(await limits()).toEqual([]);
    const second = await lastRun();
    expect(second.credentialKey).toBe(key("spare"));
    // Not written down as this Run's: it has an id of its own as soon as it says so.
    expect(second.runtimeSessionId).toBeNull();
    expect(said(second.id)).toContain("two");
    await turnAndRest("of-spare");
    await say(channel, `${mention} three`);
    await turnAndRest("of-spare");

    advance(2 * HOUR);
    accountHas("team", used(0));
    await say(channel, `${mention} four`);
    expect(begun()).toEqual([
      ["team", undefined, undefined],
      ["spare", "of-team", "team"],
      ["spare", "of-spare", undefined],
      ["team", "of-spare", "spare"],
    ]);
    expect(starts().at(-1)?.resume_account).toEqual(ref(SPARE));
  });

  it("can be the computer's own sign-in, in any place", async () => {
    await choose([TEAM, OWN]);
    accountHas("team", used(1, inHours(2)));
    await say(channel, `${mention} hello`);
    expect(starts()).toMatchObject([{ claude_account: ref(OWN) }]);
    expect((await lastRun()).credentialKey).toBe(key());
  });

  it("begins a new session, told of what was said, on a daemon that carries none over", async () => {
    await connect();
    await choose([TEAM, SPARE]);
    const thread = await aThread();
    await say(thread, `${mention} remember the number 7311`);
    await turnAndRest("of-team");
    accountHas("team", used(1, inHours(2)));
    await say(thread, `${mention} which number?`);
    expect(begun()).toEqual([["team", undefined, undefined], ["spare", undefined, undefined]]);
    expect(said((await lastRun()).id)).toContain("7311");
  });

  it("goes on with no session of an account taken out of the order, or signed in to by somebody else", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} one`);
    await turnAndRest("of-team");
    await choose([SPARE]);
    await say(channel, `${mention} two`);
    await turnAndRest("of-spare");
    await choose([SPARE, TEAM]);
    await report(OWN, TEAM, signedIn("spare", "eve"));
    advance(1_000);
    await say(channel, `${mention} three`);
    expect(begun()).toEqual([["team", undefined, undefined], ["spare", undefined, undefined], ["team", undefined, undefined]]);
  });

  it("is none of this for an agent without an order, whatever its account has used", async () => {
    await say(channel, `${mention} one`);
    await turnAndRest("own-1");
    for (const name of [OWN_CLAUDE_ACCOUNT, "team", "spare"]) accountHas(name, used(1, inHours(2)));
    await say(channel, `${mention} two`);
    await turnAndRest("own-1");
    await setDefault(TEAM);
    await say(channel, `${mention} three`);
    expect(accountReads).toEqual([]);
    const start = { type: "run:start", run_id: expect.any(String), agent_handle: agentHandle(), runtime: "claude" };
    expect(starts()).toEqual([start, { ...start, resume: "own-1" }, { ...start, claude_account: ref(TEAM) }]);
  });
});

describe("the usage of an account", () => {
  it("is read before a turn begins when nothing recent is known, of that account alone, and the turn waits for it", async () => {
    await choose([TEAM, SPARE]);
    const answer = Promise.withResolvers<ReturnType<typeof used>>();
    for (const name of ["team", "spare"]) accountHas(name, used(0.2));
    advance(6 * MINUTE);
    accountAnswersWith("team", () => answer.promise);
    await say(channel, `${mention} hello`);
    await say(channel, `${mention} anyone?`);
    expect([starts(), await waits()]).toEqual([[], [["account_unavailable", "team", "usage_unread"]]]);
    answer.resolve(used(0.3));
    await settled();
    expect(accountReads).toEqual(["team"]);
    expect(begun()).toEqual([["team", undefined, undefined]]);
  });

  it("passes an account over that cannot be read, and never counts what was read before", async () => {
    await choose([TEAM, SPARE]);
    accountHas("team", used(0.2));
    advance(6 * MINUTE);
    await say(channel, `${mention} hello`);
    await settled();
    expect(accountReads).toEqual(["team", "team"]);
    expect(begun()).toEqual([["spare", undefined, undefined]]);
  });

  it("is not read for a turn at work, which goes on taking input while nothing speaks against its account", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} the tenth`);
    accountHas("team", used(0.2));
    advance(6 * MINUTE);
    forgetSent();
    await say(channel, `${mention} the eleventh`);
    expect(said((await lastRun()).id)).toContain("the eleventh");
    expect([accountReads, starts(), stops()]).toEqual([[], [], []]);
  });

  it("is not read before the Run on the account before it ends, though what comes meanwhile waits as if it were", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} one`);
    accountHas("team", used(0.96, inHours(2)));
    accountHas("spare", undefined);
    accountAnswersWith("spare", () => new Promise(() => {}));
    await say(channel, `${mention} two`);
    const waiting = [["account_unavailable", "spare", "usage_unread"]];
    expect([accountReads, await waits(), (await queued())[0]?.until]).toEqual([[], waiting, null]);
    await turnAndRest("of-team");
    expect([accountReads, await waits(), (await queued())[0]?.until]).toEqual([["spare"], waiting, null]);
  });

  it("is waited for when no account has any left: until the first of them has again", async () => {
    await choose([TEAM, SPARE]);
    accountHas("team", used(1, inHours(5)));
    accountHas("spare", used(0.97, inHours(2)));
    await say(channel, `${mention} hello`);
    expect(await waits()).toEqual([["usage_limit", "spare", undefined]]);
    expect((await queued())[0]?.until).toBe(inHours(2).toISOString());
    expect([accountReads, starts()]).toEqual([[], []]);

    advance(2 * HOUR);
    accountAnswersWith("spare", async () => used(0));
    await orchestrator.reconcile();
    await settled();
    expect(accountReads).toEqual(["spare"]);
    expect(begun()).toEqual([["spare", undefined, undefined]]);
  });
});

const week = (ratio: number) => [{ id: "seven_day", label: "Week", used_ratio: ratio, resets_at: inHours(90).toISOString() }];
/** As on the busy computer that held up twelve conversations (T-2589). */
const far = () => used(0.18, inHours(4), week(0.36));
/** Claude Code on such a computer. */
const noAnswer = async () => undefined;

describe("an account far from used up by a reading that is not recent", () => {
  it("begins the turn at once and is read meanwhile, and when that finds it used up the next turn goes on elsewhere", async () => {
    await choose([TEAM, SPARE]);
    accountHas("team", far());
    advance(20 * MINUTE);
    const answer = Promise.withResolvers<ReturnType<typeof used>>();
    accountAnswersWith("team", () => answer.promise);
    await say(channel, `${mention} one`);
    expect([begun(), accountReads, await waits()]).toEqual([[["team", undefined, undefined]], ["team"], []]);
    answer.resolve(used(0.97, inHours(4), week(0.4)));
    await settled();
    // The turn at work is not moved.
    expect(begun()).toHaveLength(1);
    await turnAndRest("of-team");
    await say(channel, `${mention} two`);
    expect(begun().slice(1)).toEqual([["spare", "of-team", "team"]]);
  });

  it.each([["the only one", [TEAM]], ["the first of two", [TEAM, SPARE]]])("goes on being used while no read of it ever answers, as %s", async (_what, order) => {
    await choose(order);
    accountHas("team", far());
    accountAnswersWith("team", noAnswer);
    advance(20 * MINUTE);
    for (const words of ["one", "two", "three"]) {
      // oxlint-disable-next-line no-await-in-loop -- one turn after the other.
      await say(channel, `${mention} ${words}`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await waits()).toEqual([]);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await turnAndRest("of-team");
      advance(3 * MINUTE);
    }
    expect(begun().map(([account]) => account)).toEqual(["team", "team", "team"]);
    // Twice at first, then once for each turn: never in between.
    expect(accountReads).toEqual(["team", "team", "team", "team"]);
  });

  it("is waited for once that no longer tells, and asked again every two minutes when there is no other", async () => {
    await choose([TEAM]);
    accountHas("team", far());
    accountAnswersWith("team", noAnswer);
    advance(63 * MINUTE);
    await say(channel, `${mention} hello`);
    await settled();
    for (const reads of [2, 3, 4, 5]) {
      expect([starts(), accountReads.length]).toEqual([[], reads]);
      // oxlint-disable-next-line no-await-in-loop -- one after the other.
      expect((await queued())[0]?.until).toBe(new Date(now.getTime() + 2 * MINUTE).toISOString());
      advance(2 * MINUTE);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await orchestrator.reconcile();
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await settled();
    }
    accountAnswersWith("team", async () => far());
    advance(2 * MINUTE);
    await orchestrator.reconcile();
    await settled();
    expect(begun()).toEqual([["team", undefined, undefined]]);
  });

  it("begins the turn once its five hours have reset, without waiting for a read", async () => {
    await choose([TEAM]);
    accountHas("team", used(1, inHours(2), week(0.3)));
    accountAnswersWith("team", noAnswer);
    await say(channel, `${mention} hello`);
    expect([starts(), await waits()]).toEqual([[], [["usage_limit", "team", undefined]]]);
    advance(2 * HOUR);
    await orchestrator.reconcile();
    expect(begun()).toEqual([["team", undefined, undefined]]);
  });

  it("does not take a Run at work off the account it is on, before or after a read of it failed", async () => {
    await choose([TEAM, SPARE]);
    accountHas("team", used(1, new Date(now.getTime() + 5 * MINUTE), week(0.3)));
    accountHas("spare", used(0.2, inHours(4), week(0.3)));
    await say(channel, `${mention} one`);
    expect(begun()).toEqual([["spare", undefined, undefined]]);
    // The five hours of the first are over: a turn would begin there, by what was read before they were.
    advance(6 * MINUTE);
    forgetSent();
    await say(channel, `${mention} two`);
    expect(said((await lastRun()).id)).toContain("two");
    accountAnswersWith("team", noAnswer);
    const other = await anotherAgent();
    await choose([TEAM], other.handle);
    await say(channel, `@${other.handle} hello`);
    await settled();
    expect(accountReads).toEqual(["team", "team"]);
    await say(channel, `${mention} three`);
    expect(stops()).toEqual([]);
  });

  it("is given up at once when a read says that it is signed out or somebody else's", async () => {
    await choose([TEAM, SPARE]);
    accountHas("team", far());
    advance(20 * MINUTE);
    accountAnswersWith("team", async () => ({ readAt: now.getTime(), usage: { status: "reauth_required", reason: "Nobody is signed in to it." } }));
    await say(channel, `${mention} one`);
    await settled();
    await turnAndRest("of-team");
    await say(channel, `${mention} two`);
    expect(begun().map(([account]) => account)).toEqual(["team", "spare"]);
  });
});

describe("the account of a model that is called once", () => {
  const agent = { runtime: "claude", model: null, claudeAccounts: [ref(TEAM), ref(SPARE)] };
  const on = () => orchestrator.accountOn(workspace.runnerId, agent);

  it("is one that is far from used up by an old reading, without waiting for the next", async () => {
    accountHas("team", far());
    advance(20 * MINUTE);
    accountAnswersWith("team", () => new Promise(() => {}));
    expect(await on()).toMatchObject({ key: key("team") });
    expect(accountReads).toEqual(["team"]);
  });

  it("is the first with usage left, read first where nothing recent is known, since no later pass waits for it", async () => {
    accountHas("team", undefined);
    accountHas("spare", undefined);
    accountAnswersWith("team", async () => used(1, inHours(5)));
    accountAnswersWith("spare", async () => used(0.2));
    expect(await on()).toMatchObject({ key: key("spare"), account: "spare", ref: ref(SPARE) });
    expect(accountReads).toEqual(["team", "spare"]);
    expect((await on())?.limited).toBeUndefined();
    expect(accountReads).toEqual(["team", "spare"]);
  });

  it("is the one to wait for when none has any left, and says until when", async () => {
    accountHas("team", used(1, inHours(5)));
    accountHas("spare", used(0.97, inHours(2)));
    expect(await on()).toMatchObject({ account: "spare", limited: { until: inHours(2) } });
    await database.db.insert(credentialLimits).values({ credentialKey: `${workspace.runnerId}/codex`, runnerId: workspace.runnerId, runtime: "codex", failure: "quota", reason: "Used up.", resetReported: true, limitedUntil: inHours(1), strikes: 1, since: now });
    expect(await orchestrator.accountOn(workspace.runnerId, { runtime: "codex", model: null, claudeAccounts: null })).toMatchObject({ limited: { until: inHours(1) } });
  });

  it("is not read for ever when it cannot be", async () => {
    accountHas("team", undefined);
    accountHas("spare", undefined);
    expect(await on()).toMatchObject({ unavailable: "usage_unread" });
    expect(accountReads.length).toBeLessThanOrEqual(4);
  });
});

describe("a limit reached in the middle of a turn", () => {
  it("has the turn done again on the next account, in the same session, and says only why this one waits", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} one`);
    await turnEnds((await lastRun()).id, "ok", { session: "of-team" });
    advance(1_000);
    await say(channel, `${mention} two`);
    const { id } = await lastRun();
    await limitHit(id, { resetsAt: inHours(3) });
    await settled();

    expect(await limits()).toEqual([key("team")]);
    expect(begun()).toEqual([["team", undefined, undefined], ["spare", "of-team", "team"]]);
    expect(said((await lastRun()).id)).toContain("two");
    const [told] = (await events()).filter((text) => text.includes("Reached the usage limit"));
    expect(told).toContain('the claude account "team"');
    expect(told).toContain("Until then no turn begins on this account, and this turn is done again as soon as one of the agent's accounts can be used. Nothing is lost.");
    expect(told).not.toContain("spare");
  });

  it("is waited out on the same account when it is only held back for a moment", async () => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} hello`);
    await limitHit((await lastRun()).id, { errorClass: "rate_limited" });
    await settled();
    expect(starts()).toHaveLength(1);
    expect(await waits()).toEqual([["usage_limit", "team", undefined]]);
    advance(2 * MINUTE);
    accountHas("team", used(0.1));
    await settled();
    expect(begun().map(([account]) => account)).toEqual(["team", "team"]);
  });

  it("ends a session that could not be carried over without counting a failure: a new one is told all of it", async () => {
    await choose([TEAM, SPARE]);
    const thread = await aThread();
    await say(thread, `${mention} remember the number 7311`);
    await turnAndRest("of-team");
    accountHas("team", used(1, inHours(2)));
    forgetSent();
    await say(thread, `${mention} which number?`);
    const { id } = await lastRun();
    expect(begun()).toEqual([["spare", "of-team", "team"]]);
    advance(1_000);
    await turnEnds(id, "error", { errorClass: "session_not_carried", reason: "/Users/ada/.pier/runtimes/claude/team is gone." });
    await settled();

    expect(begun()).toEqual([["spare", "of-team", "team"], ["spare", undefined, undefined]]);
    const again = await lastRun();
    expect(again.id).not.toBe(id);
    expect(said(again.id)).toContain("7311");
    expect(said(again.id)).toContain("which number?");
    expect(JSON.stringify([await events(), await allRuns()])).not.toContain("/Users/ada");
    // And the one that began nothing is no session to go on with: the next goes on with the new one.
    await turnAndRest("of-spare");
    await say(thread, `${mention} thanks`);
    expect(begun().at(-1)).toEqual(["spare", "of-spare", undefined]);
  });
});

/** The tenth at work on the first account and the eleventh handed to it too, when the account is found to be as good as used up. */
async function eleventhHandedIn(): Promise<{ readonly first: string; readonly tenth: number }> {
  await choose([TEAM, SPARE]);
  await say(channel, `${mention} the tenth`);
  const first = (await lastRun()).id;
  await say(channel, `${mention} the eleventh`);
  const [tenth] = deliveries().filter((frame) => frame.run_id === first);
  accountHas("team", used(0.96, inHours(2)));
  advance(1_000);
  await say(channel, `${mention} the twelfth`);
  // It is given nothing more, and is not stopped in the middle.
  expect(said(first)).not.toContain("the twelfth");
  expect(starts()).toHaveLength(1);
  forgetSent();
  return { first, tenth: tenth?.delivery_seq ?? 0 };
}

describe("a second try, when the account it went on on fails before its session has a name", () => {
  it("goes on with the first account's session again, on the same account or the next", async () => {
    await choose([TEAM, SPARE, OWN]);
    await say(channel, `${mention} one`);
    await turnAndRest("of-team");
    accountHas("team", used(1, inHours(2)));
    await say(channel, `${mention} two`);
    advance(1_000);
    await turnEnds((await lastRun()).id, "error", { errorClass: "open_failed", reason: "No answer" });
    advance(MINUTE);
    await settled();
    await limitHit((await lastRun()).id, { resetsAt: inHours(1) });
    await settled();
    expect(begun()).toEqual([
      ["team", undefined, undefined],
      ["spare", "of-team", "team"],
      ["spare", "of-team", "team"],
      [OWN_CLAUDE_ACCOUNT, "of-team", "team"],
    ]);
  });
});

// What A still says once B has begun, or A's own later turns (T-2311:14).
describe("what comes from the account before, late or again", () => {
  const LATE: Record<string, (runId: string) => Omit<RunTurnEndFrame, "type" | "run_id" | "usage">> = {
    "the limit, once more": () => ({ outcome: "error", error_class: "quota", reason: "You've hit your limit" }),
    "a limit with another reset": () => ({ outcome: "error", error_class: "quota", reason: "You've hit your limit", resets_at: inHours(9).toISOString() }),
    success: () => ({ outcome: "ok", runtime_session_id: "of-team" }),
  };
  it.each(Object.keys(LATE))("changes nothing, however often, and after a new connection too: %s", async (which) => {
    await choose([TEAM, SPARE]);
    await say(channel, `${mention} hello`);
    const first = (await lastRun()).id;
    await limitHit(first, { resetsAt: inHours(3) });
    await settled();
    const second = (await lastRun()).id;
    const before = await everything();

    const late = { type: "run:turn_end", run_id: first, usage: NO_USAGE, ...LATE[which]!(first) } as const;
    await orchestrator.handleFrame(workspace.runnerId, late);
    await orchestrator.handleFrame(workspace.runnerId, late);
    await settled();
    expect(await everything()).toEqual(before);

    await connectNew([second]);
    await orchestrator.handleFrame(workspace.runnerId, late);
    await settled();
    expect(starts()).toHaveLength(2);
    expect((await lastRun()).id).toBe(second);
    expect(await limits()).toEqual([key("team")]);

    // What the other did is done, once.
    await turnEnds(second, "ok", { session: "of-spare" });
    await settled();
    expect(await queued()).toEqual([]);
    expect(starts()).toHaveLength(2);
  });

  it("lets the first account finish the eleventh when the tenth ends well, and gives the next only the twelfth", async () => {
    const { first, tenth } = await eleventhHandedIn();
    await turnEnds(first, "ok", { deliveredThrough: tenth, session: "of-team" });
    await settled();
    expect([(await lastRun()).status, starts()]).toEqual(["running", []]);
    await turnEnds(first, "ok", { session: "of-team" });
    await settled();
    expect(starts()).toEqual([]);
    await stoppedAtRest(first);
    await settled();

    expect(begun()).toEqual([["spare", "of-team", "team"]]);
    const text = said((await lastRun()).id);
    expect(text).toContain("the twelfth");
    expect(text.split("the eleventh")).toHaveLength(1);
  });

  it("gives the next account the tenth, eleventh and twelfth, once each, when the tenth fails", async () => {
    const { first } = await eleventhHandedIn();
    await limitHit(first, { resetsAt: inHours(3) });
    await settled();
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(1);
    const { id } = await lastRun();
    expect((await lastRun()).credentialKey).toBe(key("spare"));
    for (const each of ["the tenth", "the eleventh", "the twelfth"]) expect(said(id).split(each), each).toHaveLength(2);
    await turnEnds(id);
    await settled();
    expect([starts().length, await queued()]).toEqual([1, []]);
  });

  it("tells turns at work of nothing new once their account is as good as used up, neither by a notice nor by a steer", async () => {
    await choose([TEAM, SPARE]);
    const task = await give();
    await say(channel, `${mention} the tenth`);
    // Said elsewhere to the one, and naming the Task of the other.
    const told = async () => {
      forgetSent();
      await say(`@${agentHandle()}`, "and this");
      await say(channel, `see ${task.ref}`);
      return deliveries().map((frame) => frame.mode).toSorted();
    };
    expect(await told()).toEqual(["notice", "steer"]);
    accountHas("team", used(0.96, inHours(2)));
    expect(await told()).toEqual([]);
  });

  it("does not take a limit back when a turn begun before it ends well", async () => {
    const other = await anotherAgent();
    await choose([TEAM, SPARE]);
    await choose([TEAM, SPARE], other.handle);
    await say(channel, `${mention} @${other.handle} hello`);
    const [limited, atWork] = [(await lastRun()).id, (await lastRun(other.id)).id];
    advance(MINUTE);
    await limitHit(limited, { resetsAt: inHours(3) });
    await settled();
    await turnEnds(atWork, "ok", { session: "of-other" });
    expect(await limits()).toEqual([key("team")]);
    forgetSent();
    await say(channel, `@${other.handle} and now?`);
    await stoppedAtRest(atWork);
    await settled();
    expect(begun()).toEqual([["spare", "of-other", "team"]]);
  });

  it("does the same in a Task's session", async () => {
    await choose([TEAM, SPARE]);
    const task = await give({ title: "Count the boats" });
    const first = (await runFor(task))!.id;
    await turnEnds(first, "ok", { session: "of-the-task" });
    advance(1_000);
    await say(task.ref, `${mention} and the oars`);
    await limitHit(first, { resetsAt: inHours(3) });
    await settled();
    expect(begun()).toEqual([["team", undefined, undefined], ["spare", "of-the-task", "team"]]);
    expect(said((await runFor(task))!.id)).toContain("and the oars");
  });
});

const listed = async (of = agentHandle()) => (await api.call<ManagedAgentsResponse>(workspace.owner.token, "GET", "/api/agents")).body.agents.find(({ handle }) => handle === of)?.claude_accounts;
const usageLimit = async () => (await api.call<AgentDetailsResponse>(workspace.owner.token, "GET", `/api/agents/${agentHandle()}`)).body.agent.usage_limit;
/** Why the one agent that waits does, as its Task has it, which has to be what the list of Runs says. */
const waitsOnTask = async (task: string) => {
  const { reason, account, account_obstacle, until } = (await queued())[0]!;
  const onTask = (await api.task(workspace.owner, task)).body.task.queued_wake;
  expect(onTask).toMatchObject({ reason, until, ...(account === undefined ? {} : { account }), ...(account_obstacle === undefined ? {} : { account_obstacle }) });
  return onTask;
};
/** The API reads the clock itself: a reset still to come by it. */
const stillToCome = (hours: number): Date => new Date(Date.now() + hours * HOUR);

describe("what is shown of an order", () => {
  it("is how each account stands, as the next turn would find it, without reading any", async () => {
    const gone: ClaudeAccountReport = signedIn("old", "bob");
    await report(OWN, TEAM, SPARE, gone);
    await choose([gone, TEAM, SPARE, OWN]);
    await report(OWN, TEAM, SPARE);
    accountHas("team", used(0.95, inHours(2)));
    accountHas("spare", undefined);
    expect(await listed()).toEqual([
      { ...ref(gone), standing: "unavailable", obstacle: "missing" },
      { ...ref(TEAM), standing: "used_up", until: inHours(2).toISOString() },
      { ...ref(SPARE), standing: "to_read" },
      { ...ref(OWN), standing: "usable" },
    ]);
    expect(accountReads).toEqual([]);
  });

  it("counts the week of the model that would be used: the agent's own, or in a review of its Tasks the account's default", async () => {
    const reviewed = await anotherAgent("codex");
    await database.db.update(actors).set({ model: "gpt-5.5" }).where(eq(actors.id, reviewed.id));
    await database.db.update(actors).set({ model: "claude-fable-5-2" }).where(eq(actors.id, workspace.agentId));
    await database.db.update(runners).set({ runtimeModels: { claude: OFFERS } }).where(eq(runners.id, workspace.runnerId));
    const fable = { id: "model_scoped:7", label: "Fable", used_ratio: 1, resets_at: inHours(5).toISOString(), scope: { kind: "model", name: "Fable" } } as const;
    for (const account of [OWN_CLAUDE_ACCOUNT, "team"]) accountHas(account, used(0.1, inHours(2), [fable]));
    await choose([TEAM, OWN]);
    await choose([TEAM, OWN], reviewed.handle);
    expect((await listed())?.map(({ standing }) => standing)).toEqual(["used_up", "used_up"]);
    expect((await listed(reviewed.handle))?.map(({ standing }) => standing)).toEqual(["usable", "usable"]);
  });

  it("is on a Task whose agent waits for an account what the list of Runs says", async () => {
    await choose([TEAM]);
    accountHas("team", undefined);
    accountAnswersWith("team", () => new Promise(() => {}));
    const task = await give({ title: "Count the boats" });
    expect(await waitsOnTask(task.ref)).toMatchObject({ reason: "account_unavailable", account: "team", account_obstacle: "usage_unread", until: null });
    accountHas("team", used(1, inHours(2)));
    await orchestrator.reconcile();
    const full = await waitsOnTask(task.ref);
    expect(full).toMatchObject({ reason: "usage_limit", account: "team", until: inHours(2).toISOString() });
    expect(full).not.toHaveProperty("account_obstacle");
  });

  it("is only what was chosen while the computer is not connected", async () => {
    await choose([TEAM, SPARE]);
    await orchestrator.runnerDisconnected(workspace.runnerId);
    expect(await listed()).toEqual([ref(TEAM), ref(SPARE)]);
  });

  it("names the account of a live Run, and none for the computer's own sign-in", async () => {
    const other = await anotherAgent();
    await choose([TEAM]);
    await say(channel, `${mention} @${other.handle} hello`);
    const { runs } = (await api.runs(workspace.owner)).body;
    expect(Object.fromEntries(runs.map((run) => [run.agent_handle, run.account]))).toEqual({ [agentHandle()]: "team", [other.handle]: undefined });
  });

  it("is a limit only while it holds the agent up: none with another account to use, or of somebody else", async () => {
    const [onTeam, onSpare] = [await anotherAgent(), await anotherAgent()];
    await choose([TEAM], onTeam.handle);
    await choose([SPARE], onSpare.handle);
    await choose([TEAM, SPARE]);
    await say(channel, `@${onTeam.handle} @${onSpare.handle} hello`);
    await limitHit((await lastRun(onTeam.id)).id, { resetsAt: stillToCome(5) });
    expect(await usageLimit()).toBeNull();
    await limitHit((await lastRun(onSpare.id)).id, { resetsAt: stillToCome(2) });
    expect(await usageLimit()).toMatchObject({ account: "spare" });

    // Signed out: the other one's limit is what holds it up. Somebody else there: that one's limit is not the agent's.
    await report(OWN, TEAM, { name: "spare", problem: "signed_out" });
    expect(await usageLimit()).toMatchObject({ account: "team" });
    await choose([TEAM]);
    const eve = signedIn("team", "eve");
    await report(OWN, eve, SPARE);
    await choose([eve], onTeam.handle);
    await say(channel, `@${onTeam.handle} again`);
    await limitHit((await lastRun(onTeam.id)).id, { resetsAt: stillToCome(5) });
    expect(await limits()).toContain(key("team"));
    expect(await usageLimit()).toBeNull();
  });
});
