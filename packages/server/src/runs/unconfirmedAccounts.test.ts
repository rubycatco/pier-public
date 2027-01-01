// Claude Code did not say who is signed in as a session was to open (T-2713): only that conversation waits, for a minute, and
// goes on in the session it had. On top of orchestratorTesting.ts; what the daemon says and when is in its claudeAccounts.test.ts.

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { CLAUDE_ACCOUNT_CHANGED, CLAUDE_ACCOUNT_UNCONFIRMED, CLAUDE_HANDOVER_FEATURE, formatWakeWait } from "@pier/shared/protocol";

import { runners } from "../db/schema.ts";
import { messagesOf } from "../db/testing.ts";
import { choose, connect, lastRun, OWN, pick, ref, report, SPARE, stoppedAtRest, TEAM, waits } from "./claudeAccountsTesting.ts";
import { accountHas, advance, anotherAgent, api, channel, database, deliveries, give, HOUR, mention, MINUTE, now, orchestrator, queued, runFor, say, starts, turnEnds, used, useOrchestrator, workspace } from "./orchestratorTesting.ts";

useOrchestrator();

const failures = async () => (await messagesOf(database.db, workspace.channelId)).filter(({ content }) => content.startsWith("Run failed")).map(({ content }) => content);
/** What each session was begun with: its account, the session it goes on with, and whose that was. */
const begun = () => starts().map((frame) => [frame.claude_account?.name, frame.resume, frame.resume_account?.name]);
const shown = async () => (await queued()).map((wake) => formatWakeWait(wake, [], (iso) => iso));

/** The Run's session was not opened, by this code; the pass after it is over. */
async function refused(runId: string, errorClass: string = CLAUDE_ACCOUNT_UNCONFIRMED): Promise<void> {
  await turnEnds(runId, "error", { errorClass, reason: "Pier could not confirm the Claude account team: keel@example.com did not answer." });
  await orchestrator.reconcile();
}
async function after(ms: number): Promise<void> {
  advance(ms);
  await orchestrator.reconcile();
}
/** A first turn that ends well, in a session of this name, and its Run is ended at rest. */
async function talked(session: string): Promise<void> {
  await say(channel, `${mention} one`);
  const { id } = await lastRun();
  advance(1_000);
  await turnEnds(id, "ok", { session });
  await stoppedAtRest(id);
  advance(1_000);
}

beforeEach(async () => {
  await connect([], undefined, [CLAUDE_HANDOVER_FEATURE]);
  await report(OWN, TEAM, SPARE);
});

describe("a turn whose account Claude Code does not confirm", () => {
  it("waits a minute each time, however often, and goes on in its session without a failure", async () => {
    await pick(TEAM);
    await talked("of-team");
    await say(channel, `${mention} two`);
    // More often than what gives up a turn (3 here) or its session (2).
    for (let time = 1; time <= 5; time += 1) {
      const { id } = await lastRun();
      await refused(id);
      const until = new Date(now.getTime() + MINUTE).toISOString();
      expect(await waits()).toEqual([["account_unavailable", "team", "unknown"]]);
      expect(await shown()).toEqual([`The Claude account "team" could not be confirmed, and is asked again at ${until}; only accounts chosen for the agent are used`]);
      expect((await lastRun()).retryAt).toBeNull();
      await after(MINUTE - 1_000);
      // Said once more by a daemon that did not hear it was taken: the minute is not begun anew.
      await refused(id);
      expect(starts()).toHaveLength(time + 1);
      await after(1_000);
      expect(starts()).toHaveLength(time + 2);
    }
    expect(begun()).toEqual([["team", undefined, undefined], ...Array.from({ length: 6 }, () => ["team", "of-team", undefined])]);
    expect(deliveries().at(-1)?.text).toContain("two");
    await turnEnds((await lastRun()).id, "ok", { session: "of-team" });
    await orchestrator.reconcile();
    expect([await waits(), await failures()]).toEqual([[], []]);
  });

  it("holds up nothing else: neither its agent elsewhere nor another agent, and it takes no slot", async () => {
    const other = await anotherAgent();
    await pick(TEAM);
    await choose([SPARE], other.handle);
    // One Run of Claude at a time on this computer.
    await database.db.update(runners).set({ config: { ...(await runnerConfig()), task_slots: 0 } }).where(eq(runners.id, workspace.runnerId));
    await say(channel, `${mention} hello`);
    await refused((await lastRun()).id);
    await say(channel, `@${other.handle} hello`);
    expect(starts().at(-1)).toMatchObject({ agent_handle: other.handle, claude_account: ref(SPARE) });
    await turnEnds((await lastRun(other.id)).id);

    // The conversation that waits is the one the agent has been wanted in for longest.
    const thread = `${channel}:${(await api.send(workspace.owner, channel, { content: "a topic", force: true })).body.message.conv_seq}`;
    await say(thread, `${mention} and here`);
    expect(starts().at(-1)).toMatchObject({ claude_account: ref(TEAM) });
    expect(deliveries().at(-1)?.text).toContain("and here");
    expect(await waits()).toEqual([["account_unavailable", "team", "unknown"]]);
  });

  it("is the same on a Task, and forgotten once the minute is over", async () => {
    await pick(TEAM);
    const task = await give();
    await orchestrator.reconcile();
    await refused((await runFor(task))!.id);
    expect(await waits()).toEqual([["account_unavailable", "team", "unknown"]]);
    await after(MINUTE);
    expect(await waits()).toEqual([]);
    expect((await runFor(task))!.status).toBe("starting");
  });

  it.each([
    // Also what a daemon from before `account_unconfirmed` says when it got no answer: with it, all is as it was.
    ["the account is known to be another's, signed out or overridden", CLAUDE_ACCOUNT_CHANGED],
    // How a server from before `account_unconfirmed`, as after a rollback, takes that code from a newer daemon.
    ["this server does not know the code", "a_code_of_a_newer_daemon"],
  ])("is a failure, as before, and tried again, when %s", async (_when, code) => {
    await pick(TEAM);
    await talked("of-team");
    await say(channel, `${mention} two`);
    await refused((await lastRun()).id, code);
    expect((await lastRun()).retryAt).toEqual(new Date(now.getTime() + 15_000));
    expect((await queued()).map(({ reason }) => reason)).toEqual(["backoff"]);
    expect(await failures()).toHaveLength(1);
    await after(15_000);
    expect(begun().slice(1)).toEqual([["team", "of-team", undefined], ["team", "of-team", undefined]]);
  });

  it("waits as before once the daemon reports that it cannot tell whose the account is", async () => {
    await pick(TEAM);
    await say(channel, `${mention} hello`);
    await refused((await lastRun()).id);
    await report(OWN, { name: "team", problem: "unknown" }, SPARE);
    await after(HOUR);
    expect(starts()).toHaveLength(1);
    expect(await waits()).toEqual([["account_unavailable", "team", "unknown"]]);
    await report(OWN, TEAM, SPARE);
    await orchestrator.reconcile();
    expect(starts()).toHaveLength(2);
  });
});

describe("going on on the next account when one of the two is not confirmed", () => {
  beforeEach(async () => {
    await choose([TEAM, SPARE]);
    await talked("of-team");
    accountHas("team", used(1, new Date(now.getTime() + 2 * HOUR)));
    await say(channel, `${mention} two`);
  });

  it("tries again with the same session, however often, and names neither account", async () => {
    for (let time = 1; time <= 5; time += 1) {
      await refused((await lastRun()).id);
      expect(await waits()).toEqual([["account_unavailable", undefined, "unknown"]]);
      const until = new Date(now.getTime() + MINUTE).toISOString();
      expect(await shown()).toEqual([`its Claude account could not be confirmed, and it is tried again at ${until}`]);
      await after(MINUTE);
    }
    expect(begun()).toEqual([["team", undefined, undefined], ...Array.from({ length: 6 }, () => ["spare", "of-team", "team"])]);
    expect(starts().at(-1)?.resume_account).toEqual(ref(TEAM));
    expect(await failures()).toEqual([]);
  });

  it("begins a new session, and copies none, once the daemon reports that it cannot tell whose the first account is", async () => {
    await refused((await lastRun()).id);
    await report(OWN, { name: "team", problem: "unknown" }, SPARE);
    await after(MINUTE);
    expect(begun().slice(1)).toEqual([["spare", "of-team", "team"], ["spare", undefined, undefined]]);
    expect(deliveries().at(-1)?.text).toContain("two");
    expect(await failures()).toEqual([]);
  });
});

async function runnerConfig(): Promise<Record<string, unknown>> {
  const [row] = await database.db.select({ config: runners.config }).from(runners).where(eq(runners.id, workspace.runnerId));
  return { ...row?.config };
}
