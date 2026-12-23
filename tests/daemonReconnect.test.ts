/**
 * A daemon's link and the server it reports to, both as they are, while the server cannot store what the daemon reports
 * (T-1596). A `runner:welcome` has the daemon forget what it sent before, so it must come only once that is stored.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { connectToServer, type ServerLink } from "../packages/daemon/src/link/serverLink.ts";
import type { Database } from "../packages/server/src/db/client.ts";
import { createPgliteDatabase, emptyDatabase, messagesOf, refuseTurnEnds, runsOf, seedWorkspace, type Workspace } from "../packages/server/src/db/testing.ts";
import { startServer, type PierServer } from "../packages/server/src/server.ts";
import type { RunTurnEndFrame, ServerFrame } from "../packages/shared/src/protocol/index.ts";

let database: Database;
let server: PierServer;
let home: string;
const links: ServerLink[] = [];

beforeAll(async () => {
  database = await createPgliteDatabase();
});
afterAll(async () => {
  await database.close();
});
beforeEach(async () => {
  await emptyDatabase(database.db);
  home = await mkdtemp(join(tmpdir(), "pier-reconnect-"));
  server = await startServer({ db: database.db, port: 0, hostname: "127.0.0.1", daemonGiveUpWait: { baseMs: 5, maxMs: 20 } });
});
afterEach(async () => {
  for (const link of links.splice(0)) await link.close();
  await server.close();
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A workspace's machine: its daemon's link, and as much of a daemon as answers for the Runs it was given. */
function machineOf(workspace: Workspace) {
  const received: ServerFrame[] = [];
  const through: Record<string, number> = {};
  let announced = 0;
  const outbox = join(home, `${workspace.runnerId}.json`);
  const link = connectToServer({
    serverUrl: server.url,
    runnerToken: workspace.runnerToken,
    ready: () => {
      announced += 1;
      return { type: "runner:ready", runner_version: "test", active_run_ids: Object.keys(through), received_through: { ...through } };
    },
    onFrame: (frame) => {
      received.push(frame);
      if (frame.type === "run:deliver" && frame.delivery_seq !== undefined) through[frame.run_id] = frame.delivery_seq;
    },
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    outboxPath: outbox,
  });
  links.push(link);
  const inputs = () => received.flatMap((frame) => (frame.type === "run:deliver" && frame.mode === "inline" ? [frame.text] : []));
  return {
    inputs,
    announced: () => announced,
    welcomes: () => received.filter((frame) => frame.type === "runner:welcome").length,
    kept: async () => (JSON.parse(await readFile(outbox, "utf8")) as { frames: unknown[] }).frames,
    /** Has the owner ask the agent something, and answers with the Run it went to once the machine has it. */
    async asked(text: string): Promise<string> {
      const response = await fetch(`${server.url}/api/conversations/${encodeURIComponent(`#${workspace.channelName}`)}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "application/json" },
        body: JSON.stringify({ content: `@${workspace.agent.handle} ${text}`, force: true }),
      });
      expect(response.status).toBe(201);
      await vi.waitFor(() => expect(inputs().at(-1)).toContain(text), { timeout: 10_000 });
      return received.findLast((frame) => frame.type === "run:deliver")!.run_id;
    },
    /** As the daemon reports it: kept, and sent again until the server has it. */
    turnEnds(runId: string, end: Partial<RunTurnEndFrame> = {}): void {
      const usage = { input_new: 7, cache_read: 0, cache_write: 0, output: 3 };
      link.send(
        { type: "run:turn_end", run_id: runId, outcome: "ok", usage, turn_seq: 1, delivered_through: through[runId]!, ended_at: "2026-12-22T12:00:00.000Z", ...end },
        { keep: true, repeatAs: `turn_end ${runId}` },
      );
    },
  };
}

const seed = () => database.db.transaction((tx) => seedWorkspace(tx));
const runOf = async (id: string) => (await runsOf(database.db)).find((run) => run.id === id);

it("has a turn's end settled once, however often it could not be stored, and answers nothing before; other machines work on", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const [ours, theirs] = [await seed(), await seed()];
  const [machine, other] = [machineOf(ours), machineOf(theirs)];
  await vi.waitFor(() => expect([machine.welcomes(), other.welcomes()]).toEqual([1, 1]), { timeout: 10_000 });
  const run = await machine.asked("look at the build");

  const storeAgain = await refuseTurnEnds(database.db);
  onTestFinished(storeAgain);
  machine.turnEnds(run);
  const refused = () => error.mock.calls.filter(([said]) => String(said).startsWith(`Handling run:turn_end from runner ${ours.runnerId} failed`)).length;
  await vi.waitFor(() => expect(refused()).toBeGreaterThan(6), { timeout: 20_000 });
  expect(machine.welcomes()).toBe(1);
  expect(server.orchestrator.acceptsWork(ours.runnerId)).toBe(false);
  // On disk, too, once the write behind it is through.
  await vi.waitFor(async () => expect(await machine.kept()).toHaveLength(1), { timeout: 10_000 });
  // The other machine neither lost its connection nor waits.
  await other.asked("and you, look at the tests");
  expect(other.announced()).toBe(1);

  await storeAgain();
  await vi.waitFor(() => expect(machine.welcomes()).toBe(2), { timeout: 10_000 });
  expect(await runOf(run)).toMatchObject({ status: "idle", pendingDeliveries: {}, inputNewTokens: 7, outputTokens: 3 });
  await vi.waitFor(async () => expect(await machine.kept()).toEqual([]), { timeout: 10_000 });
  expect(await machine.asked("now the release")).toBe(run);
  expect(machine.inputs()).toHaveLength(2);
});

it("stores the end of a turn whose error quotes a NUL, which PostgreSQL does not take, without a reconnect", async () => {
  const workspace = await seed();
  const machine = machineOf(workspace);
  await vi.waitFor(() => expect(machine.welcomes()).toBe(1), { timeout: 10_000 });
  const run = await machine.asked("look at the build");

  machine.turnEnds(run, { outcome: "error", error_class: "other", reason: "exit \0 status" });
  await vi.waitFor(async () => expect(await runOf(run)).toMatchObject({ status: "failed" }), { timeout: 10_000 });
  const said = await messagesOf(database.db, workspace.channelId);
  expect(said.at(-1)?.content).toContain("exit \\u0000 status");
  expect(machine.announced()).toBe(1);
});
