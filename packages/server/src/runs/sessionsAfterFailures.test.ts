// Which session a turn goes on with after turns there failed, and what a new one is told (T-2240). See orchestratorFailures.test.ts.

import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { actors, runners } from "../db/schema.ts";
import {
  advance,
  allRuns,
  anotherAgent,
  build,
  changeTask,
  database,
  deliveries,
  forgetSent,
  give,
  HOUR,
  mention,
  MINUTE,
  NO_USAGE,
  orchestrator,
  ready,
  say,
  starts,
  stop,
  turnEnds,
  useOrchestrator,
  workspace,
} from "./orchestratorTesting.ts";

useOrchestrator();

const NEW_SESSION = "This session is new and knows nothing of what was done before it.";
const STOPPED_TRYING = "Pier stopped trying it";
const FLAGGED = "This content was flagged.";

const live = async () => {
  const run = (await allRuns()).find((each) => each.endedAt === null);
  expect(run, "a live Run").toBeDefined();
  return run!;
};

/** What the live Run, begun since the frames sent were forgotten last, was started with. */
async function started() {
  const run = await live();
  const frame = starts().find((start) => start.run_id === run.id);
  expect(frame, "a Run begun just now").toBeDefined();
  return { resume: frame?.resume, sessionStart: run.sessionStart, text: deliveries().find((each) => each.run_id === run.id)?.text ?? "" };
}

/** As the daemon of the machine the live Run is on reports the end of its turn. */
async function ends(outcome: "ok" | "error", session?: string, errorClass?: string): Promise<void> {
  const run = await live();
  await orchestrator.handleFrame(run.runnerId, {
    type: "run:turn_end",
    run_id: run.id,
    outcome,
    usage: NO_USAGE,
    ...(session === undefined ? {} : { runtime_session_id: session }),
    ...(outcome === "ok" ? {} : { error_class: errorClass ?? "unknown", reason: FLAGGED }),
  });
}

/** The live turn fails, in the session it names if any, and what comes after the wait is begun. */
async function failsIn(session?: string, errorClass?: string) {
  forgetSent();
  await ends("error", session, errorClass);
  advance(errorClass === undefined ? 10 * MINUTE : 5 * HOUR);
  await orchestrator.reconcile();
}

async function stopsIdle(): Promise<void> {
  const run = await live();
  await orchestrator.handleFrame(run.runnerId, { type: "run:stopped", run_id: run.id, reason: "idle", usage: NO_USAGE });
  advance(MINUTE);
}

/** The agent answered once in the direct conversation, in the session `s1`, and is asked something there again. */
async function askedAgain(): Promise<void> {
  await say(mention, "hello");
  await turnEnds((await live()).id, "ok", { session: "s1" });
  await stopsIdle();
  forgetSent();
  await say(mention, "review the change");
  expect(await started()).toMatchObject({ resume: "s1", sessionStart: "resumed" });
}

/** The turn is tried five times, each new session named by `named`, and given up on. */
async function givenUpOn(named: (attempt: number) => string | undefined): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt += 1) await failsIn(attempt <= 2 ? "s1" : named(attempt));
  expect((await allRuns()).filter((run) => run.endedAt === null)).toEqual([]);
}

/** Has the agent run on that machine from now on, as `pier agent move` leaves it, with its daemon connected. */
async function movedTo(runnerId: string): Promise<void> {
  await database.db.update(actors).set({ defaultRunnerId: runnerId }).where(eq(actors.id, workspace.agentId));
  await orchestrator.handleFrame(runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: [] });
}
async function anotherMachine(): Promise<string> {
  const [runner] = await database.db
    .insert(runners)
    .values({ name: "desktop", kind: "local_daemon", tokenHash: "hash-of-the-desktop", ownerActorId: workspace.ownerId })
    .returning({ id: runners.id });
  return runner!.id;
}

beforeEach(async () => {
  build({ giveUpAfterFailures: 5 });
  await ready();
});

describe("a turn that keeps failing", () => {
  it("goes on with its session once more, and from the third try on begins a new one each time", async () => {
    await askedAgain();
    await failsIn("s1");
    const second = await started();
    expect(second).toMatchObject({ resume: "s1", sessionStart: "resumed" });
    expect(second.text).not.toContain(NEW_SESSION);

    for (const session of ["s1", "s3", "s4"]) {
      await failsIn(session);
      const next = await started();
      expect(next, `after ${session}`).toMatchObject({ resume: undefined, sessionStart: "fresh" });
      expect(next.text).toContain(`ended before it finished (unknown: ${FLAGGED})`);
      expect(next.text).toContain(NEW_SESSION);
      expect(next.text).toContain("review the change");
      expect(next.text).not.toContain(STOPPED_TRYING);
    }
  });

  it("does so in a Task, whose brief the new session is shown again", async () => {
    const task = await give({ title: "Review the change", brief: "Look at the lock order." });
    await failsIn("s1");
    expect(await started()).toMatchObject({ resume: "s1" });
    await failsIn("s1");
    const third = await started();
    expect(third).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    expect(third.text).toContain(`<pier-task ref="${task.ref}"`);
    expect(third.text).toContain("Look at the lock order.");
    expect(third.text).toContain(NEW_SESSION);
  });

  it("counts anew once a turn there ended well", async () => {
    await askedAgain();
    await failsIn("s1");
    await ends("ok", "s1");
    await say(mention, "and one more thing");
    await failsIn("s1");
    expect(await started()).toMatchObject({ resume: "s1" });
    await failsIn("s1");
    expect(await started()).toMatchObject({ resume: undefined });
    await ends("ok", "s-new");
    await stopsIdle();
    forgetSent();
    await say(mention, "thanks");
    expect(await started()).toMatchObject({ resume: "s-new", sessionStart: "resumed" });
  });

  it("does not count a usage limit, and goes on with a new session that reached one", async () => {
    await askedAgain();
    await failsIn("s1");
    await failsIn("s1", "quota");
    expect(await started()).toMatchObject({ resume: "s1" });
    await failsIn("s1");
    expect(await started()).toMatchObject({ resume: undefined });
    await failsIn("s3", "quota");
    expect(await started()).toMatchObject({ resume: "s3" });
  });

  it("begins another new one when the daemon lost the new one before it was named", async () => {
    await askedAgain();
    await failsIn("s1");
    await failsIn("s1");
    forgetSent();
    await ready([]);
    await orchestrator.reconcile();
    expect(await started()).toMatchObject({ resume: undefined, sessionStart: "fresh" });
  });

  it("does not go back to the old one when a person stopped the new one before it was named", async () => {
    await askedAgain();
    await failsIn("s1");
    await failsIn("s1");
    expect((await stop(workspace.owner, (await live()).id)).status).toBe(200);
    forgetSent();
    await say(mention, "start from the tests instead");
    expect(await started()).toMatchObject({ resume: undefined, sessionStart: "fresh" });
  });

  it("begins a new one on another machine too, and does not go back to the old one on the first", async () => {
    const desktop = await anotherMachine();
    await askedAgain();
    await failsIn("s1");
    forgetSent();
    await ends("error", "s1");
    await movedTo(desktop);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    const third = await started();
    expect(third).toMatchObject({ resume: undefined });
    expect(third.text).toContain(NEW_SESSION);

    forgetSent();
    await ends("error", "s-desktop");
    await movedTo(workspace.runnerId);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(await started()).toMatchObject({ resume: undefined, sessionStart: "fresh" });
  });

  it.each([2, 3, 4])("begins a new one where the agent had a session that went well, moved back after %d failures on another machine", async (failures) => {
    const desktop = await anotherMachine();
    await say(mention, "hello");
    await ends("ok", "s-first-machine");
    await stopsIdle();
    await movedTo(desktop);
    await say(mention, "review the change");
    for (let attempt = 1; attempt < failures; attempt += 1) await failsIn(`s${attempt}`);
    forgetSent();
    await ends("error", `s${failures}`);
    await movedTo(workspace.runnerId);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    const next = await started();
    expect(next).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    expect(next.text).toContain(NEW_SESSION);
  });

  it("does not go back to the session that failed first and then reached a usage limit, after the second failure on another machine", async () => {
    const desktop = await anotherMachine();
    await askedAgain();
    await failsIn("s1");
    await ends("error", "s1", "quota");
    await movedTo(desktop);
    advance(5 * HOUR);
    await orchestrator.reconcile();
    forgetSent();
    await ends("error", "s-desktop");
    await movedTo(workspace.runnerId);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    expect(await started()).toMatchObject({ resume: undefined, sessionStart: "fresh" });
  });
});

describe("after Pier gave up on a turn", () => {
  it.each([
    ["each new session was named", (attempt: number) => `s${attempt}`],
    ["none of the new sessions opened", () => undefined],
  ] as const)("begins a new session that is told where to read what the turn was given, when %s", async (_when, named) => {
    await askedAgain();
    await givenUpOn(named);
    forgetSent();
    await say(mention, "ping");
    const first = await started();
    expect(first).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    const told = `A turn you were given @${workspace.owner.handle} in before failed (unknown: ${FLAGGED}), and Pier stopped trying it. To read what it was given, up to [2]: pier read '@${workspace.owner.handle}' --after 1`;
    expect(first.text).toContain(told);
    expect(first.text).toContain(NEW_SESSION);
    expect(first.text).not.toContain("ended before it finished");
    expect(first.text).not.toContain("review the change");

    // It counts from the start, and until a turn ends well every new session is told again.
    await failsIn("s6");
    const second = await started();
    expect(second).toMatchObject({ resume: "s6" });
    expect(second.text).not.toContain(STOPPED_TRYING);
    await failsIn("s6");
    const third = await started();
    expect(third).toMatchObject({ resume: undefined });
    expect(third.text).toContain(told);
    expect(third.text).toContain("ended before it finished");
    expect(third.text.split(NEW_SESSION)).toHaveLength(2);

    await ends("ok", "s8");
    await say(mention, "one more");
    await failsIn("s8");
    await failsIn("s8");
    const later = await started();
    expect(later).toMatchObject({ resume: undefined });
    expect(later.text).not.toContain(STOPPED_TRYING);
  });

  it("says no more of it once a person stopped a turn there, which counts as given", async () => {
    await askedAgain();
    await givenUpOn((attempt) => `s${attempt}`);
    await say(mention, "ping");
    expect((await stop(workspace.owner, (await live()).id)).status).toBe(200);
    forgetSent();
    await say(mention, "something else");
    const next = await started();
    expect(next).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    expect(next.text).not.toContain(STOPPED_TRYING);
  });

  it("does not go back to the old session on the machine the agent is moved back to", async () => {
    const desktop = await anotherMachine();
    await askedAgain();
    await failsIn("s1");
    forgetSent();
    await ends("error", "s1");
    await movedTo(desktop);
    advance(10 * MINUTE);
    await orchestrator.reconcile();
    for (const attempt of [3, 4, 5]) await failsIn(`desktop-${attempt}`);
    await movedTo(workspace.runnerId);
    forgetSent();
    await say(mention, "ping");
    const next = await started();
    expect(next).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    expect(next.text).toContain(STOPPED_TRYING);
  });

  it("nor when the Task was put on hold and taken up again meanwhile", async () => {
    const task = await give({ title: "Review the change" });
    await changeTask({ token: workspace.runnerToken, runId: (await live()).id }, task, { status: "in_progress" });
    await givenUpOn((attempt) => `s${attempt}`);
    await changeTask(workspace.owner, task, { status: "waiting", waiting_on: "external" });
    forgetSent();
    await changeTask(workspace.owner, task, { status: "in_progress" });
    const next = await started();
    expect(next).toMatchObject({ resume: undefined, sessionStart: "fresh" });
    expect(next.text).toContain(`Pier stopped trying it. To read what it was given`);
  });
});

describe("a turn that was done again well is not one Pier gave up on", () => {
  it("nor is one still told of once a turn ended well on what was said while it failed for the last time", async () => {
    const other = await anotherAgent();
    const task = await give({ title: "Review the change" });
    for (let attempt = 1; attempt <= 4; attempt += 1) await failsIn("s1");
    await say(task.ref, `${mention} the branch is pushed`, other);
    // Given up on, and what the other agent said meanwhile, before the notice of it, is a turn of its own.
    await failsIn("s5");
    const own = await started();
    expect(own).toMatchObject({ resume: undefined });
    expect(own.text).toContain("the branch is pushed");
    expect(own.text).toContain(STOPPED_TRYING);
    await ends("ok", "s6");
    await say(task.ref, "and one more thing");
    await failsIn("s6");
    await failsIn("s6");
    const later = await started();
    expect(later).toMatchObject({ resume: undefined });
    expect(later.text).not.toContain(STOPPED_TRYING);
  });

  it("after a usage limit, whatever fails later in the Run that did it again", async () => {
    await askedAgain();
    await failsIn("s1", "quota");
    await ends("ok", "s1");
    await say(mention, "and one more thing");
    await failsIn("s1");
    await failsIn("s1");
    const next = await started();
    expect(next).toMatchObject({ resume: undefined });
    expect(next.text).not.toContain(STOPPED_TRYING);
  });

  it("on another machine, after the first one's daemon lost it", async () => {
    const desktop = await anotherMachine();
    await askedAgain();
    await movedTo(desktop);
    await ready([]);
    await orchestrator.reconcile();
    await ends("ok", "s-desktop");
    await stopsIdle();
    await movedTo(workspace.runnerId);
    forgetSent();
    await say(mention, "thanks");
    const next = await started();
    expect(next).toMatchObject({ resume: "s1", sessionStart: "resumed" });
    expect(next.text).not.toContain(STOPPED_TRYING);
  });
});
