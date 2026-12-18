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

  it("passes on how full the Run's context is, when its machine says (T-1174)", async () => {
    const { logs, asked } = logsWith([workspace.runnerId]);
    const reading = logs.read(person(workspace.ownerId, "owner"), runId, undefined);
    const { frame } = await asked();
    const context = { tokens: 84_846, window: 1_048_576, at: "2026-12-18T15:42:00.000Z", this_turn: true };
    logs.answered(workspace.runnerId, { type: "run:logs", request_id: frame.request_id, first: 0, entries: [ENTRY], total: 1, context });

    expect(await reading).toEqual({ run_id: runId, first: 0, entries: [ENTRY], total: 1, context });
  });

  it("is for the owner, whoever the machine's row names, and an admin agent; no other agent, not even of its own Run", async () => {
    const { logs, asked, sent } = logsWith([workspace.runnerId]);
    const agent: Actor = { id: workspace.agentId, kind: "agent", handle: workspace.agent.handle, role: "member" };

    await expect(logs.read(agent, runId, undefined)).rejects.toThrow(
      "Only the owner, or an agent the owner made an admin, can read a Run's transcript. Ask an admin agent or the owner to read it.",
    );
    await expect(logs.read(person(workspace.ownerId, "member"), runId, undefined)).rejects.toBeInstanceOf(ForbiddenError);
    expect(sent).toHaveLength(0);

    // An admin agent reads another agent's Run (T-408).
    const byAdmin = logs.read({ ...agent, id: "5e000000-0000-4000-8000-000000000001", handle: "keeper", role: "admin" }, runId, undefined);
    const first = await asked();
    logs.answered(workspace.runnerId, { type: "run:logs", request_id: first.frame.request_id, first: 0, entries: [ENTRY], total: 1 });
    expect((await byAdmin).entries).toEqual([ENTRY]);
    sent.length = 0;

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

/** Run logs whose one machine is `connected` or not, and the `run:mcp_request`s sent to it. */
function mcpLogs(connected: boolean, timeoutMs = 10_000) {
  const sent: Extract<ServerFrame, { type: "run:mcp_request" }>[] = [];
  const logs = createRunLogs({
    db: database.db,
    timeoutMs,
    send: (_runnerId, frame) => {
      if (!connected || frame.type !== "run:mcp_request") return false;
      sent.push(frame);
      return true;
    },
  });
  const asked = async () => {
    while (sent.length === 0) await new Promise((wake) => setTimeout(wake, 1));
    return sent[0] as (typeof sent)[number];
  };
  return { logs, asked };
}

describe("asking which MCP tools Runs called (T-603)", () => {
  const OTHER_RUN = "00000000-0000-4000-8000-0000000000ff";

  it("asks only a daemon that said it can, and keeps only the Runs it asked about", async () => {
    const { logs, asked } = mcpLogs(true);
    expect(await logs.mcp(workspace.runnerId, [runId])).toEqual({ missing: "not_supported" });

    logs.ready(workspace.runnerId, ["run_mcp"]);
    const reading = logs.mcp(workspace.runnerId, [runId]);
    const frame = await asked();
    expect(frame.run_ids).toEqual([runId]);
    const mine = { run_id: runId, calls: [{ server: "github", tool: "create_issue", calls: 1, last_at: "2026-12-13T10:00:00.000Z" }], unmarked: 0, partial: false };
    logs.answered(workspace.runnerId, { type: "run:mcp", request_id: frame.request_id, runs: [mine, { ...mine, run_id: OTHER_RUN }] });
    expect(await reading).toEqual({ runs: new Map([[runId, mine]]) });

    logs.ready(workspace.runnerId, ["run_context"]);
    expect(await logs.mcp(workspace.runnerId, [runId])).toEqual({ missing: "not_supported" });
  });

  it("says the daemon is offline, or did not answer in time", async () => {
    const offline = mcpLogs(false);
    offline.logs.ready(workspace.runnerId, ["run_mcp"]);
    expect(await offline.logs.mcp(workspace.runnerId, [runId])).toEqual({ missing: "runner_offline" });

    const slow = mcpLogs(true, 50);
    slow.logs.ready(workspace.runnerId, ["run_mcp"]);
    expect(await slow.logs.mcp(workspace.runnerId, [runId])).toEqual({ missing: "timeout" });
  });
});
