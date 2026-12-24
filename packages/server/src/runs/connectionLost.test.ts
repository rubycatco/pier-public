/** What a daemon's connection takes with it when it goes: its `runner:ready` still waiting its turn, and the work about to be sent on it (T-1596). */

import { randomUUID } from "node:crypto";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerFrame, TokenUsage } from "@pier/shared/protocol";

import type { DaemonConnection } from "../daemon/daemonHub.ts";
import type { Database } from "../db/client.ts";
import { createPgliteDatabase, emptyDatabase, messagesOf, runsOf, seedWorkspace, type Workspace } from "../db/testing.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";

const NO_USAGE: TokenUsage = { input_new: 0, cache_read: 0, cache_write: 0, output: 0 };

/** A connection as the hub gives it: `sent` on it, and gone once `lose` says so or it is given up. */
interface Line extends DaemonConnection {
  readonly sent: ServerFrame[];
  /** Frame types it no longer takes, as a socket that is closing; the server has yet to hear that it is gone. */
  readonly refuses: Set<ServerFrame["type"]>;
  lose(): void;
  gaveUp: number;
}

let database: Database;
let workspace: Workspace;
let orchestrator: Orchestrator;
let current: Line | undefined;
/** Runs once a Run was created and before anything of it is sent. */
let replaceOnceStarted: (() => void) | undefined;
/** Runs the next time the orchestrator reads the clock, as it does while it handles a `runner:ready`. */
let atNextLook: (() => void) | undefined;

function connect(): Line {
  current?.lose();
  const line: Line = {
    sent: [],
    refuses: new Set(),
    gaveUp: 0,
    isCurrent: () => current === line,
    lose() {
      if (current !== line) return;
      current = undefined;
      orchestrator.runnerDisconnected(workspace.runnerId);
    },
    giveUp() {
      if (current !== line) return;
      line.gaveUp += 1;
      line.lose();
    },
  };
  current = line;
  return line;
}

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  workspace = await database.db.transaction((tx) => seedWorkspace(tx));
  current = undefined;
  atNextLook = undefined;
  replaceOnceStarted = undefined;
  orchestrator = createOrchestrator({
    db: database.db,
    // Announced between the commit that creates a Run and its `run:start`.
    onRunsChanged: () => {
      const replace = replaceOnceStarted;
      replaceOnceStarted = undefined;
      replace?.();
    },
    send: (_runnerId, frame) => {
      if (current === undefined || current.refuses.has(frame.type)) return false;
      current.sent.push(frame);
      return true;
    },
    config: {
      now: () => {
        const look = atNextLook;
        atNextLook = undefined;
        look?.();
        return new Date("2026-12-22T12:00:00Z");
      },
    },
  });
});
afterEach(async () => {
  await orchestrator.stop();
  vi.restoreAllMocks();
});

const ready = (line: Line, receivedThrough: Record<string, number> = {}) =>
  orchestrator.handleFrame(
    workspace.runnerId,
    { type: "runner:ready", runner_version: "test", active_run_ids: Object.keys(receivedThrough), received_through: receivedThrough },
    line,
  );
const turnEnds = (line: Line, runId: string, turnSeq: number, deliveredThrough: number) =>
  orchestrator.handleFrame(
    workspace.runnerId,
    { type: "run:turn_end", run_id: runId, outcome: "ok", usage: NO_USAGE, turn_seq: turnSeq, delivered_through: deliveredThrough },
    line,
  );
const say = (text: string) =>
  database.db.transaction((tx) =>
    sendMessage(tx, { ...workspace.owner, kind: "human", role: "owner" }, `#${workspace.channelName}`, { content: `@${workspace.agent.handle} ${text}` }, undefined),
  );
const types = (line: Line) => line.sent.map((frame) => frame.type);
const texts = (line: Line) => line.sent.flatMap((frame) => (frame.type === "run:deliver" ? [frame.text] : []));
const runList = async () => (await runsOf(database.db)).map((run) => ({ id: run.id, status: run.status, counted: run.retryAt !== null }));

/** The next frame that is handled finds the database away. */
const refuseNextUpdate = () =>
  vi.spyOn(database.db, "update").mockImplementationOnce(() => {
    throw new Error("the database is away");
  });

describe("a runner:ready", () => {
  it("whose connection goes while it waits its turn makes no runner ready", async () => {
    await say("one");
    const line = connect();
    const handled = ready(line);
    line.lose();
    await handled;
    await orchestrator.reconcile();

    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
    expect(await runList()).toEqual([]);
  });

  it.each(["while it waits its turn", "while it is handled"])("whose connection is replaced %s does not answer for the next one", async (when) => {
    const first = connect();
    let second: Line | undefined;
    if (when === "while it is handled") atNextLook = () => (second = connect());
    const handled = ready(first);
    if (when === "while it waits its turn") second = connect();
    await handled;
    expect(second?.sent).toEqual([]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);

    await ready(second!);
    expect(types(second!)).toEqual(["runner:welcome"]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
  });

  it("whose welcome cannot be sent makes no runner ready", async () => {
    const line = connect();
    line.refuses.add("runner:welcome");
    await ready(line);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
  });
});

describe("a frame that cannot be recorded", () => {
  it("gives its connection up when the daemon would say it again, before the next frame is handled", async () => {
    const line = connect();
    refuseNextUpdate();
    await expect(ready(line)).rejects.toThrow("the database is away");
    expect([line.gaveUp, line.sent]).toEqual([1, []]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);

    const next = connect();
    refuseNextUpdate();
    const handled = Promise.allSettled([
      orchestrator.handleFrame(workspace.runnerId, { type: "run:turn_start", run_id: randomUUID(), turn_seq: 1 }, next),
      ready(next),
    ]);
    expect((await handled).map((one) => one.status)).toEqual(["rejected", "fulfilled"]);
    expect([next.gaveUp, next.sent]).toEqual([1, []]);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(false);
  });

  it("costs the runner nothing more when the daemon would not say it again", async () => {
    const line = connect();
    await ready(line);
    await say("one");
    // The passes that follow are over: they write too.
    await orchestrator.reconcile();
    const [run] = await runList();
    refuseNextUpdate();
    await expect(orchestrator.handleFrame(workspace.runnerId, { type: "run:event", run_id: run?.id ?? "" }, line)).rejects.toThrow("the database is away");
    expect(line.gaveUp).toBe(0);
    expect(orchestrator.acceptsWork(workspace.runnerId)).toBe(true);
  });
});

describe("work that cannot be sent", () => {
  it.each(["run:start", "run:deliver"] as const)("ends the Run it was for when %s is refused, counts no failure, and goes to a new one once the daemon is back", async (refused) => {
    const line = connect();
    await ready(line);
    line.refuses.add(refused);
    await say("one");
    await orchestrator.reconcile();
    await orchestrator.reconcile();
    // Once, not again with each pass until the server hears that the connection is gone.
    expect(await runList()).toEqual([{ id: expect.any(String), status: "failed", counted: false }]);
    expect(await messagesOf(database.db, workspace.channelId)).toHaveLength(1);

    const next = connect();
    await ready(next);
    await orchestrator.reconcile();
    expect((await runList()).map((run) => run.status).toSorted()).toEqual(["failed", "starting"]);
    expect(texts(next)).toEqual([expect.stringContaining("one")]);
  });

  it("is not sent on a connection that took the place of the one it was weighed for", async () => {
    const line = connect();
    await ready(line);
    await say("one");
    let next: Line | undefined;
    replaceOnceStarted = () => (next = connect());
    await orchestrator.reconcile();
    expect(types(next!)).not.toContain("run:start");
    expect(types(next!)).not.toContain("run:deliver");
  });

  it("to a Run between turns ends that Run, and counts no failure", async () => {
    const line = connect();
    await ready(line);
    await say("one");
    await orchestrator.reconcile();
    const [first] = await runList();
    await turnEnds(line, first!.id, 1, 1);
    line.refuses.add("run:deliver");
    await say("two");
    await orchestrator.reconcile();
    expect(await runList()).toEqual([{ id: first!.id, status: "failed", counted: false }]);

    const next = connect();
    await ready(next, { [first!.id]: 1 });
    expect(next.sent[0]).toMatchObject({ type: "runner:welcome", live_run_ids: [] });
    await orchestrator.reconcile();
    expect(texts(next)).toEqual([expect.stringContaining("two")]);
  });

  it("to a Run in a turn leaves it until that turn is settled, so that the turn is not done again", async () => {
    const line = connect();
    await ready(line);
    await say("one");
    await orchestrator.reconcile();
    const [first] = await runList();
    line.refuses.add("run:deliver");
    await say("two");
    await orchestrator.reconcile();
    expect(await runList()).toMatchObject([{ id: first!.id, status: "starting" }]);

    // The turn ended while the daemon was away: it says so first, then what it has.
    const next = connect();
    await turnEnds(next, first!.id, 1, 1);
    await ready(next, { [first!.id]: 1 });
    expect(await runList()).toEqual([{ id: first!.id, status: "failed", counted: false }]);
    await orchestrator.reconcile();
    expect(texts(next)).toHaveLength(1);
    expect(texts(next)[0]).toContain("two");
    expect(texts(next)[0]).not.toContain(`@${workspace.agent.handle} one`);
  });
});
