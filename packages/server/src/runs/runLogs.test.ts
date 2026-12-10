import type { RunLogsRequestFrame, ServerFrame } from "@pier/shared/protocol";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Actor } from "../auth/tokens.ts";
import type { Database } from "../db/client.ts";
import { runners } from "../db/schema.ts";
import { createPgliteDatabase, seedWorkspace, startRun, type Workspace } from "../db/testing.ts";
import { ForbiddenError, RunNotFoundError, RunnerUnavailableError } from "../errors.ts";
import { createRunLogs } from "./runLogs.ts";

const ENTRY = { at: "2026-12-05T10:00:00.000Z", kind: "text", text: "hello" } as const;

let database: Database;
let workspace: Workspace;
let runId: string;
const person = (id: string, role: Actor["role"]): Actor => ({ id, kind: "human", handle: "someone", role });

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  workspace = await database.db.transaction(seedWorkspace);
  runId = (await database.db.transaction((tx) => startRun(tx, workspace))).id;
});

/** Run logs whose daemons are `connected`, and the requests sent to them. */
function logsWith(connected: readonly string[], timeoutMs = 10_000) {
  const sent: { runnerId: string; frame: RunLogsRequestFrame }[] = [];
  const logs = createRunLogs({
    db: database.db,
    timeoutMs,
    send: (runnerId: string, frame: ServerFrame) => {
      if (!connected.includes(runnerId) || frame.type !== "run:logs_request") return false;
      sent.push({ runnerId, frame });
      return true;
    },
  });
  /** Resolves once a request has gone out. */
  const asked = async () => {
    while (sent.length === 0) await new Promise((wake) => setTimeout(wake, 1));
    return sent[0] as (typeof sent)[number];
  };
  return { logs, sent, asked };
}

describe("reading a Run's transcript", () => {
  it("asks the daemon of the Run's machine for it, and passes its answer back", async () => {
    const { logs, asked } = logsWith([workspace.runnerId]);
    const reading = logs.read(person(workspace.ownerId, "owner"), runId.toUpperCase(), 3);

    const { runnerId, frame } = await asked();
    expect(runnerId).toBe(workspace.runnerId);
    expect(frame).toMatchObject({ type: "run:logs_request", run_id: runId, after: 3 });
    logs.answered(workspace.runnerId, { type: "run:logs", request_id: frame.request_id, first: 3, entries: [ENTRY], total: 4 });

    expect(await reading).toEqual({ run_id: runId, first: 3, entries: [ENTRY], total: 4 });
  });

  it("is for the owner, whoever the machine's row names, and never an agent", async () => {
    const { logs, asked, sent } = logsWith([workspace.runnerId]);
    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" };

    await expect(logs.read(agent, runId, undefined)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(logs.read({ ...agent, role: "admin" }, runId, undefined)).rejects.toBeInstanceOf(ForbiddenError);
    expect(sent).toHaveLength(0);

    // runners.owner_actor_id is still written, but no check reads it.
    await database.db.update(runners).set({ ownerActorId: workspace.agentId }).where(eq(runners.id, workspace.runnerId));
    const reading = logs.read(person(workspace.ownerId, "owner"), runId, undefined);
    const { frame } = await asked();
    logs.answered(workspace.runnerId, { type: "run:logs", request_id: frame.request_id, first: 0, entries: [], total: 0 });
    expect((await reading).total).toBe(0);
  });

  it("is no Run's for an id that names none", async () => {
    const { logs } = logsWith([workspace.runnerId]);
    await expect(logs.read(person(workspace.ownerId, "owner"), "5e000000-0000-4000-8000-0000000000ff", undefined)).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(logs.read(person(workspace.ownerId, "owner"), "not-an-id", undefined)).rejects.toBeInstanceOf(RunNotFoundError);
  });

  it("is unavailable while the machine's daemon is not connected", async () => {
    const { logs } = logsWith([]);
    await expect(logs.read(person(workspace.ownerId, "owner"), runId, undefined)).rejects.toThrow(/not connected/);
  });

  it("takes no answer from another machine's daemon, and gives up when the right one does not answer in time", async () => {
    const { logs, asked } = logsWith([workspace.runnerId], 100);
    const reading = logs.read(person(workspace.ownerId, "owner"), runId, undefined);
    const outcome = reading.then(
      () => "answered",
      (error: unknown) => error,
    );

    const { frame } = await asked();
    const other = await database.db.transaction(seedWorkspace);
    logs.answered(other.runnerId, { type: "run:logs", request_id: frame.request_id, first: 0, entries: [ENTRY], total: 1 });

    const error = await outcome;
    expect(error).toBeInstanceOf(RunnerUnavailableError);
    expect(String(error)).toMatch(/did not answer in time/);
  });

  it("is unavailable when the daemon disconnects before it answers", async () => {
    const { logs, asked } = logsWith([workspace.runnerId]);
    const reading = logs.read(person(workspace.ownerId, "owner"), runId, undefined);
    await asked();
    logs.disconnected(workspace.runnerId);
    await expect(reading).rejects.toThrow(/disconnected/);
  });
});
