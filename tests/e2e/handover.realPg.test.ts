/**
 * A daemon killed outright, as a crash or `kill -9` does, while its agent is at work (T-1138): each Run runs in a
 * process of its own, which the next daemon takes over. Nothing faked but the model, which is `heldRuntime.ts`,
 * steered through files; the daemon and each Run are processes of their own.
 */

import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { messagesOf, runsOf } from "../../packages/server/src/db/testing.ts";
import { runTurnUsage } from "../../packages/server/src/db/schema.ts";
import { findRunProcesses } from "../../packages/daemon/src/runs/processSweep.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

const HELD = fileURLToPath(new URL("./heldRuntime.ts", import.meta.url));

let stack: Stack;
let signals: string;
beforeEach(async () => {
  signals = await mkdtemp(join(tmpdir(), "pier-held-"));
  stack = await startStack({ agent: { module: HELD, env: { HELD_RUNTIME_DIR: signals } } });
});
afterEach(async () => {
  await stack.close();
  await rm(signals, { recursive: true, force: true });
});

const allRuns = () => runsOf(stack.database.db);
const turnsBegun = async (): Promise<string[]> => (await readdir(signals)).filter((name) => name.startsWith("turn-")).toSorted();
const untilTurns = (count: number) => eventually(async () => ((await turnsBegun()).length >= count ? turnsBegun() : undefined), `${count} turn(s) to begin`, 20_000);
const finish = (n: number) => writeFile(join(signals, `finish-${n}`), "");
const untilAnswer = (n: number) =>
  eventually(async () => {
    const found = await messagesOf(stack.database.db, stack.workspace.channelId);
    return found.some((message) => message.content === `done ${n}`) ? found : undefined;
  }, `the answer to turn ${n}`, 20_000);
const untilAtRest = () =>
  eventually(async () => {
    const runs = await allRuns();
    return runs.length > 0 && runs.every((run) => run.status === "idle") ? runs : undefined;
  }, "the Run to be at rest", 20_000);

/** What the turns of each Run spent, as the server recorded each once. */
const turnUsage = () => stack.database.db.select().from(runTurnUsage);

describe("a daemon killed while its agent is in a turn (T-1138)", () => {
  it.each([
    ["the next daemon has taken the Run over", "after"],
    ["no daemon runs, so that the next one sends what the Run reported", "before"],
  ] as const)("leaves the turn running, and ends it once when it ends after %s", async (_when, finishes) => {
    const { workspace, channel } = stack;
    await stack.asOwner("send", channel, `@${workspace.agent.handle} a long job`);
    const [first] = await untilTurns(1);
    const [run] = await allRuns();
    const runId = run?.id ?? "";
    const [runProcess] = await findRunProcesses(runId);
    expect(runProcess).toBeDefined();

    await stack.killDaemon();
    if (finishes === "before") await finish(1);
    await stack.startDaemon();
    expect(stack.daemon.recoveredRunIds).toEqual([]);
    if (finishes === "after") await finish(1);
    const found = await untilAnswer(1);
    const [rested] = await untilAtRest();

    // One Run, whose turn was never begun again, in the same process all along.
    expect(await turnsBegun()).toEqual([first]);
    expect(first).toBe(`turn-1-${runProcess}.txt`);
    expect(await findRunProcesses(runId)).toEqual([runProcess]);
    expect((await allRuns()).map((each) => each.id)).toEqual([runId]);
    // The message was handed over once and answered once; what the turn spent was counted once.
    expect(found.filter((message) => message.sender === workspace.agent.handle).map((message) => message.content)).toEqual(["done 1"]);
    expect(rested?.pendingDeliveries).toEqual({});
    const usage = await turnUsage();
    expect(usage.map((each) => each.turnSeq)).toEqual([1]);
    expect(rested?.inputNewTokens).toBe(usage[0]?.inputTokens);
    expect(rested?.outputTokens).toBe(usage[0]?.outputTokens);
  });

  it("is taken over again when the next daemon is killed right after it took the Run over", async () => {
    const { workspace, channel } = stack;
    await stack.asOwner("send", channel, `@${workspace.agent.handle} a long job`);
    await untilTurns(1);
    const [run] = await allRuns();

    await stack.killDaemon();
    await stack.startDaemon();
    await stack.killDaemon();
    await stack.startDaemon();
    await finish(1);
    await untilAnswer(1);
    await untilAtRest();

    expect(await turnsBegun()).toHaveLength(1);
    expect((await allRuns()).map((each) => each.id)).toEqual([run?.id]);
    expect((await turnUsage()).map((each) => each.turnSeq)).toEqual([1]);

    // The Run goes on as any: the next message is its next turn.
    await stack.asOwner("send", channel, `@${workspace.agent.handle} and another`);
    await untilTurns(2);
    await finish(2);
    await untilAnswer(2);
    expect((await allRuns()).map((each) => each.id)).toEqual([run?.id]);
  });

  it("ends a Run whose process went while no daemon ran, and leaves nothing of it running", async () => {
    const { workspace, channel } = stack;
    await stack.asOwner("send", channel, `@${workspace.agent.handle} a long job`);
    await untilTurns(1);
    const [run] = await allRuns();
    const runId = run?.id ?? "";
    const [runProcess] = await findRunProcesses(runId);

    await stack.killDaemon();
    process.kill(runProcess ?? 0, "SIGKILL");
    await stack.startDaemon();
    expect(stack.daemon.recoveredRunIds).toEqual([runId]);
    expect(await findRunProcesses(runId)).toEqual([]);
    await eventually(async () => ((await allRuns()).find((each) => each.id === runId)?.status === "failed" ? true : undefined), "the Run to be ended");
  });
});
