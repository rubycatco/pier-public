/**
 * A daemon's link and the server it reports to, both as they are, while the server cannot store what the daemon reports
 * (T-1596). A `runner:welcome` has the daemon forget what it sent before, so it must come only once that is stored.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { connectToServer, openOutbox, type ServerLink } from "../packages/daemon/src/link/serverLink.ts";
import type { Database } from "../packages/server/src/db/client.ts";
import { createPgliteDatabase, emptyDatabase, messagesOf, refuseTurnEnds, refuseUsageDrops, runsOf, seedWorkspace, type Workspace } from "../packages/server/src/db/testing.ts";
import { startServer, type PierServer } from "../packages/server/src/server.ts";
import { EXEC_FEATURE, LIMIT_RESET_FEATURE, type ExecNamesResponse, type RuntimeUsageResponse, type RunTurnEndFrame, type ServerFrame } from "../packages/shared/src/protocol/index.ts";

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
  server = await serve();
});
afterEach(async () => {
  for (const link of links.splice(0)) await link.close();
  await server.close();
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const serve = (port = 0) => startServer({ db: database.db, port, hostname: "127.0.0.1", daemonGiveUpWait: { baseMs: 5, maxMs: 20 } });

/** A workspace's machine: its daemon's link, and as much of a daemon as answers for the Runs it was given. `features`: none on one from before T-2300. */
async function machineOf(workspace: Workspace, features: readonly string[] = [LIMIT_RESET_FEATURE]) {
  const received: ServerFrame[] = [];
  const through: Record<string, number> = {};
  let announced = 0;
  const outbox = join(home, `${workspace.runnerId}.json`);
  /** The account its Codex is on, and whether it says how spending a limit reset went. */
  const codex = { account: "ada@example.com", answers: true };
  const link = connectToServer({
    serverUrl: server.url,
    runnerToken: workspace.runnerToken,
    ready: () => {
      announced += 1;
      return { type: "runner:ready", runner_version: "test", active_run_ids: Object.keys(through), received_through: { ...through }, features };
    },
    onFrame: (frame) => {
      received.push(frame);
      if (frame.type === "run:deliver" && frame.delivery_seq !== undefined) through[frame.run_id] = frame.delivery_seq;
      if (frame.type === "runtime:usage_request") {
        const usage = { status: "available", account: codex.account, rate_limited: false, windows: [], limit_resets: { available: 1 } } as const;
        link.send({ type: "runtime:usage", request_id: frame.request_id, runtime: frame.runtime, usage });
      }
      if (frame.type === "runtime:limit_reset" && codex.answers) {
        link.send({ type: "runtime:limit_reset_result", request_id: frame.request_id, runtime: frame.runtime, outcome: "reset" });
      }
    },
    reconnectBaseMs: 5,
    reconnectMaxMs: 20,
    outbox: await openOutbox(outbox, workspace.runnerToken),
  });
  links.push(link);
  const inputs = () => received.flatMap((frame) => (frame.type === "run:deliver" && frame.mode === "inline" ? [frame.text] : []));
  return {
    link,
    codex,
    received,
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
/** Asks the server as the owner, of the workspace's machine. */
const askOf = (workspace: Workspace) => (path: string, body?: unknown) =>
  fetch(`${server.url}/api/runners/${workspace.runnerId}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${workspace.owner.token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
/** What a daemon says that switched Codex to another account itself, as a server from before T-2300 asked it to. */
const switchedCodex = () => {
  const frame = { type: "runtime:account_result", request_id: randomUUID(), runtime: "codex", outcome: "switched", from: "ada@example.com", accounts: [{ id: "bob@example.com", email: "bob@example.com", active: true }] } as const;
  return [frame, { keep: true, repeatAs: "switched" }] as const;
};
const runOf = async (id: string) => (await runsOf(database.db)).find((run) => run.id === id);

it("has a turn's end settled once, however often it could not be stored, and answers nothing before; other machines work on", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const [ours, theirs] = [await seed(), await seed()];
  const [machine, other] = [await machineOf(ours), await machineOf(theirs)];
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
  const machine = await machineOf(workspace);
  await vi.waitFor(() => expect(machine.welcomes()).toBe(1), { timeout: 10_000 });
  const run = await machine.asked("look at the build");

  machine.turnEnds(run, { outcome: "error", error_class: "other", reason: "exit \0 status" });
  await vi.waitFor(async () => expect(await runOf(run)).toMatchObject({ status: "failed" }), { timeout: 10_000 });
  const said = await messagesOf(database.db, workspace.channelId);
  expect(said.at(-1)?.content).toContain("exit \\u0000 status");
  expect(machine.announced()).toBe(1);
});

it("is told again that a computer's account changed until the usage of the one before is gone, so that no reset is spent on it after a restart (T-2284)", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const workspace = await seed();
  const { url } = server;
  const ask = askOf(workspace);
  const before = await machineOf(workspace);
  await vi.waitFor(() => expect(before.welcomes()).toBe(1), { timeout: 10_000 });
  const { account_ref } = (await (await ask("runtime-usage/codex")).json()) as RuntimeUsageResponse;
  expect(account_ref).toEqual(expect.any(String));

  const dropAgain = await refuseUsageDrops(database.db);
  onTestFinished(dropAgain);
  before.link.send(...switchedCodex());
  const refused = () => error.mock.calls.filter(([said]) => String(said).startsWith("Dropping the codex usage")).length;
  await vi.waitFor(() => expect(refused()).toBe(1), { timeout: 10_000 });
  // The same server hears it again from the daemon's next connection, and could not drop the read before.
  await before.link.close();
  const after = await machineOf(workspace);
  await vi.waitFor(() => expect(refused()).toBeGreaterThan(4), { timeout: 20_000 });
  expect(after.welcomes()).toBe(0);
  await dropAgain();
  await vi.waitFor(() => expect(after.welcomes()).toBe(1), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await after.kept()).toEqual([]), { timeout: 10_000 });

  await server.close();
  server = await serve(Number(new URL(url).port));
  await vi.waitFor(() => expect(after.welcomes()).toBe(2), { timeout: 10_000 });
  expect((await ask("runtime-usage/codex/limit-reset", { idempotency_key: randomUUID(), account_ref })).status).toBe(409);
  expect(after.received.filter(({ type }) => type === "runtime:limit_reset")).toEqual([]);
});

it("takes the word of a switch that comes again for old, so that a reset confirmed on the new account is still spent (T-2300)", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  const workspace = await seed();
  const ask = askOf(workspace);
  const codex = async () => (await (await ask("runtime-usage/codex")).json()) as RuntimeUsageResponse;
  const spend = (idempotency_key: string, account_ref: string | undefined) => ask("runtime-usage/codex/limit-reset", { idempotency_key, account_ref });
  const before = await machineOf(workspace);
  await vi.waitFor(() => expect(before.welcomes()).toBe(1), { timeout: 10_000 });
  const { account_ref: ada } = await codex();
  expect(ada).toEqual(expect.any(String));

  // The switch ends only after this server welcomed the daemon, which therefore says so again on its next connection.
  Object.assign(before.codex, { account: "bob@example.com", answers: false });
  before.link.send(...switchedCodex());
  await vi.waitFor(async () => expect((await codex()).usage).toMatchObject({ account: "bob@example.com" }), { timeout: 10_000 });
  const { account_ref: bob } = await codex();
  const key = randomUUID();
  const cutOff = spend(key, bob);
  await vi.waitFor(() => expect(before.received.at(-1)).toMatchObject({ type: "runtime:limit_reset", idempotency_key: key }), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await before.kept()).toHaveLength(1), { timeout: 10_000 });
  await before.link.close();
  expect(await (await cutOff).json()).toMatchObject({ outcome: "unknown", settled: false });

  const after = await machineOf(workspace);
  after.codex.account = "bob@example.com";
  await vi.waitFor(() => expect(after.welcomes()).toBe(1), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await after.kept()).toEqual([]), { timeout: 10_000 });
  expect(await codex()).toMatchObject({ account_ref: bob, usage: { account: "bob@example.com" } });
  expect((await spend(randomUUID(), ada)).status).toBe(409);
  expect(after.received.filter(({ type }) => type === "runtime:limit_reset")).toEqual([]);
  expect(await (await spend(key, bob)).json()).toMatchObject({ outcome: "reset", settled: true });
  expect(after.received.filter(({ type }) => type === "runtime:limit_reset")).toMatchObject([{ idempotency_key: key }]);
});

it("spends no reset confirmed on the account before once a daemon brings the word of a switch that the one before it left (T-2390)", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const workspace = await seed();
  const { url } = server;
  const ask = askOf(workspace);
  const codex = async () => (await (await ask("runtime-usage/codex")).json()) as RuntimeUsageResponse;
  const spend = (idempotency_key: string, account_ref: string | undefined) => ask("runtime-usage/codex/limit-reset", { idempotency_key, account_ref });
  const resets = ({ received }: Awaited<ReturnType<typeof machineOf>>) => received.filter(({ type }) => type === "runtime:limit_reset").length;
  const before = await machineOf(workspace);
  before.codex.answers = false;
  await vi.waitFor(() => expect(before.welcomes()).toBe(1), { timeout: 10_000 });
  const { account_ref: ada } = await codex();
  expect(ada).toEqual(expect.any(String));
  const tried = randomUUID();
  const cutOff = spend(tried, ada);
  await vi.waitFor(() => expect(resets(before)).toBe(1), { timeout: 10_000 });
  await before.link.close();
  expect(await (await cutOff).json()).toMatchObject({ outcome: "unknown", settled: false });

  // The server is gone as the switch ends: the word of it stays on disk, for as long as both are down.
  await server.close();
  const older = await machineOf(workspace, []);
  older.link.send(...switchedCodex());
  await vi.waitFor(async () => expect(await older.kept()).toHaveLength(1), { timeout: 10_000 });
  await older.link.close();
  server = await serve(Number(new URL(url).port));

  const updated = await machineOf(workspace);
  updated.codex.account = "bob@example.com";
  await vi.waitFor(() => expect(updated.welcomes()).toBe(1), { timeout: 10_000 });
  for (const key of [tried, randomUUID(), tried]) expect((await spend(key, ada)).status).toBe(409);
  expect(resets(updated)).toBe(0);
  const { account_ref: bob } = await codex();
  expect(bob).not.toBe(ada);
  expect(await (await spend(randomUUID(), bob)).json()).toMatchObject({ outcome: "reset", settled: true });
  expect(resets(updated)).toBe(1);
});

it("spends no reset through a daemon that may have switched Codex and not said so yet, nor on that confirmation once it is updated (T-2300)", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  const workspace = await seed();
  const { url } = server;
  const ask = askOf(workspace);
  const codex = async (refresh = "") => (await (await ask(`runtime-usage/codex${refresh}`)).json()) as RuntimeUsageResponse;
  const spend = (idempotency_key: string, account_ref: string | undefined) => ask("runtime-usage/codex/limit-reset", { idempotency_key, account_ref });
  const resets = ({ received }: Awaited<ReturnType<typeof machineOf>>) => received.filter(({ type }) => type === "runtime:limit_reset").length;
  const named = await machineOf(workspace);
  named.codex.answers = false;
  await vi.waitFor(() => expect(named.welcomes()).toBe(1), { timeout: 10_000 });
  const { account_ref: ada } = await codex();
  expect(ada).toEqual(expect.any(String));
  const tried = randomUUID();
  const cutOff = spend(tried, ada);
  await vi.waitFor(() => expect(resets(named)).toBe(1), { timeout: 10_000 });
  await named.link.close();
  expect(await (await cutOff).json()).toMatchObject({ outcome: "unknown", settled: false });

  // Codex is on the other account there, and the daemon's word of that has not left yet: it spends whatever it is asked to.
  const older = await machineOf(workspace, []);
  older.codex.account = "bob@example.com";
  await vi.waitFor(() => expect(older.welcomes()).toBe(1), { timeout: 10_000 });
  for (const key of [tried, randomUUID()]) {
    const refused = await spend(key, ada);
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining("older than this server")]);
  }
  expect(await codex()).toMatchObject({ usage: { account: "bob@example.com" }, can_redeem: false, redeem_note: expect.stringContaining("update it") });
  // It is updated before that word is out, and the server is started again.
  await older.link.close();
  expect(resets(older)).toBe(0);
  await server.close();
  server = await serve(Number(new URL(url).port));

  const updated = await machineOf(workspace);
  updated.codex.account = "bob@example.com";
  await vi.waitFor(() => expect(updated.welcomes()).toBe(1), { timeout: 10_000 });
  expect((await spend(tried, ada)).status).toBe(409);
  expect(await codex()).toMatchObject({ can_redeem: false, redeem_note: expect.stringContaining("Refresh before") });
  expect(resets(updated)).toBe(0);
});

it("calls models on a computer only once its daemon said on this connection what may run there, whatever it said before", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const workspace = await seed();
  const callable = async () => {
    const response = await fetch(`${server.url}/api/execs`, { headers: { authorization: `Bearer ${workspace.owner.token}` } });
    return ((await response.json()) as ExecNamesResponse).names.map(({ name }) => name);
  };
  const runtimes = { grok: { status: "ok", models: [{ id: "grok-4.7", display_name: "Grok 4.7", default: true }], exec: { sources: [] } } } as const;
  for (const connection of [1, 2]) {
    const machine = await machineOf(workspace, [EXEC_FEATURE]);
    // oxlint-disable-next-line no-await-in-loop -- one connection after the other: the second finds stored what the first said.
    await vi.waitFor(() => expect(machine.welcomes()).toBe(1), { timeout: 10_000 });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    expect([connection, await callable()]).toEqual([connection, []]);
    machine.link.send({ type: "runner:models", runtimes });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await vi.waitFor(async () => expect(await callable()).toEqual(["grok-4.7"]), { timeout: 10_000 });
    // oxlint-disable-next-line no-await-in-loop -- as above.
    await machine.link.close();
  }
});
