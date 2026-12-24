// How many statements one pass takes when it has nobody to wake: it runs every few seconds, busy or not, so each
// statement more is asked for around the clock (T-1748). None may be asked per Run, agent or machine.

import { eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { ServerFrame } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { runners, runs } from "../db/schema.ts";
import { createActor, createRealPgDatabase, firstRow, joinConversation, seedWorkspace, startRun, type RealPgDatabase, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { createOrchestrator, type Orchestrator } from "./orchestrator.ts";

let postgres: RealPgDatabase;
let database: Database;
let api: ApiClient;
let workspace: Workspace;
let machines: string[];
let sent: ServerFrame[];

/** Every statement sent; in place before the pool connects, since a client's `query` is wrapped as it does (db/timedPool.ts). */
const query = vi.spyOn(pg.Client.prototype, "query");

beforeAll(async () => {
  postgres = await createRealPgDatabase();
  database = postgres.connect();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
  workspace = await database.db.transaction(seedWorkspace);
  machines = [workspace.runnerId];
  for (const name of ["second", "third"]) {
    const values = { name, kind: "local_daemon", tokenHash: `hash-${name}`, ownerActorId: workspace.ownerId } as const;
    machines.push(firstRow(await database.db.insert(runners).values(values).returning({ id: runners.id })).id);
  }
  // Agents between turns, on every machine.
  for (let count = 0; count < 9; count += 1) await liveRun(await agentOn(machines[count % 3]), "idle");
});
afterAll(async () => {
  query.mockRestore();
  await postgres.drop();
});

const inAnHour = () => new Date(Date.now() + 60 * 60_000);
const agentOn = (runnerId: string | undefined) =>
  database.db.transaction(async (tx) => {
    const agent = await createActor(tx, "agent", { defaultRunnerId: runnerId ?? "", runtime: "claude" });
    await joinConversation(tx, workspace.channelId, agent.id);
    return { ...agent, runnerId: runnerId ?? "" };
  });
const liveRun = (agent: TestActor & { readonly runnerId: string }, status: "idle" | "running", values: Partial<typeof runs.$inferInsert> = {}) =>
  database.db.transaction((tx) => startRun(tx, workspace, { agentId: agent.id, runnerId: agent.runnerId, status, leaseExpiresAt: inAnHour(), ...values }));
async function say(as: TestActor, target: string, content: string) {
  const said = await api.send(as, target, { content, force: true });
  expect(said.status).toBe(201);
  return said.body.message;
}

/** A server's orchestrator, with every machine connected. */
async function connected(defaultTaskSlots: number): Promise<Orchestrator> {
  sent = [];
  const orchestrator = createOrchestrator({ db: database.db, send: (_runnerId, frame) => sent.push(frame) > 0, config: { defaultTaskSlots } });
  for (const runnerId of machines) {
    const live = (await database.db.select().from(runs).where(eq(runs.runnerId, runnerId))).filter((run) => run.endedAt === null);
    await orchestrator.handleFrame(runnerId, { type: "runner:ready", runner_version: "test", active_run_ids: live.map((run) => run.id) });
  }
  return orchestrator;
}

/** The statements of a pass like the one before it: that one does what is due once a while, and records new waits. */
async function statementsOfAPass(orchestrator: Orchestrator): Promise<number> {
  await orchestrator.reconcile();
  sent = [];
  query.mockClear();
  await orchestrator.reconcile();
  expect(sent).toEqual([]);
  return query.mock.calls.length;
}

it("takes a set number of statements, however many Runs, agents and machines there are", async () => {
  const roomy = await connected(20);
  expect(await statementsOfAPass(roomy)).toBe(5);

  // Agents in a turn, each with something another agent said where it works: that waits for the turn to end.
  const colleague = await agentOn(machines[0]);
  const channel = `#${workspace.channelName}`;
  const atWork = async () => {
    const agent = await agentOn(machines[1]);
    const topic = await say(workspace.owner, channel, "A topic");
    const asked = await say(workspace.owner, `${channel}:${topic.conv_seq}`, `@${agent.handle} look`);
    const thread = asked.conversation_id;
    await liveRun(agent, "running", { targetConversationId: thread, pendingDeliveries: { [thread]: { delivered: asked.conv_seq } } });
    await say(colleague, `${channel}:${topic.conv_seq}`, `@${agent.handle} and this`);
  };
  await atWork();
  expect(await statementsOfAPass(roomy)).toBe(9);
  for (let count = 0; count < 3; count += 1) await atWork();
  expect(await statementsOfAPass(roomy)).toBe(9);
  await roomy.stop();

  // Agents between turns on a machine with no slot left, and one without a Run there, each needed.
  const full = await connected(0);
  const waiting = async () => {
    const agent = await agentOn(machines[1]);
    await liveRun(agent, "idle");
    await say(workspace.owner, channel, `@${agent.handle} please`);
    await say(workspace.owner, channel, `@${(await agentOn(machines[1])).handle} please`);
  };
  await waiting();
  expect(await statementsOfAPass(full)).toBe(10);
  for (let count = 0; count < 3; count += 1) await waiting();
  expect(await statementsOfAPass(full)).toBe(10);
  await full.stop();
});
