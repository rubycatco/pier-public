/** The daemon with models called on it: what the server sends reaches them, and they outlive it. */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DaemonFrame, ExecStartFrame } from "@pier/shared/protocol";

import { startDaemon, type Daemon } from "../daemon.ts";
import { runnerDigest } from "../link/runnerDigest.ts";
import { fakeServer, type FakeServer } from "../link/testing.ts";
import { fileMemory } from "../memory/agentMemory.ts";
import { scriptedDriver } from "../runtime/testing.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { TASK_REPOS_FILE } from "../workspaces/taskRepos.ts";
import type { ExecStandIns } from "./daemonExecs.ts";
import { noSpending, readHostFile, writeHostFile } from "./execJob.ts";
import { execPlace } from "./execPlace.ts";
import { CALL_ID, OTHER_CALL_ID, repository, unreadable, WEBAPP } from "./testing.ts";

const onThisPlatform = describe.runIf(process.platform === "linux" || process.platform === "darwin");

let home: string;
let server: FakeServer;
let running: Daemon[] = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-execs-of-daemon-"));
  server = await fakeServer();
});
afterEach(async () => {
  await Promise.all(running.map((each) => each.close()));
  running = [];
  await server.close();
  await rm(home, { recursive: true, force: true });
});

async function daemon(standIns: Partial<ExecStandIns> = {}, tokenFromEnvironment = false): Promise<Daemon> {
  const connections = server.connections.length;
  const started = await startDaemon({
    serverUrl: server.url,
    runnerToken: "pier_rnr_example",
    tokenFromEnvironment,
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "1.2.3",
    loadDriver: async () => ({ ...scriptedDriver(() => {}), listModels: async () => ({ status: "ok", models: [{ id: "one" }] }) }),
    openMemory: ({ directory }) => fileMemory(directory),
    killGraceMs: 200,
    link: { reconnectBaseMs: 20, reconnectMaxMs: 80 },
    execs: { runtimes: async () => new Set<RuntimeKind>(["claude"]), launch: () => {}, alive: async () => true, lookMs: 10, ...standIns },
  });
  running.push(started);
  await server.until(() => server.connections.length > connections && sentOf("runner:ready").length > connections);
  server.send({ type: "runner:welcome", live_run_ids: [], live_panel_run_ids: [CALL_ID] });
  return started;
}
const sentOf = <T extends DaemonFrame["type"]>(type: T) => server.frames().filter((frame): frame is Extract<DaemonFrame, { type: T }> => frame.type === type);
const START: ExecStartFrame = { type: "exec:start", panel_run_id: CALL_ID, panel_id: OTHER_CALL_ID, runtime: "claude", prompt: "Is it right?", files: [], pictures: [], timeout_ms: 60_000 };
const place = () => execPlace(home, CALL_ID);

// The earlier daemon kept its answer but could not remove the directory.
async function restart(frame: Extract<DaemonFrame, { type: "panel:answer" }>, answer?: string) {
  const runner = runnerDigest("pier_rnr_example");
  const frames = [{ frame, repeatAs: `panel_answer ${CALL_ID}`, keepUntil: Date.now() + 60_000 }];
  await writeFile(join(home, "outbox.json"), JSON.stringify({ runner, frames }));
  await mkdir(place().host, { recursive: true });
  await writeHostFile(place(), "job", { id: CALL_ID, runner, pierHome: home, runtime: "claude", prompt: START.prompt, deadlineAt: Date.now() - 60_000 });
  if (answer !== undefined) await writeHostFile(place(), "answer", { outcome: "completed", output: answer, ...noSpending() });
  await daemon({ goneLookMs: 20, alive: async () => false });
  await vi.waitFor(() => expect(existsSync(place().root)).toBe(false), { timeout: 10_000, interval: 10 });
  if (answer !== undefined) await vi.waitFor(() => expect(sentOf("panel:answer").some(({ output }) => output === answer)).toBe(true));
  return sentOf("panel:answer");
}

onThisPlatform("a daemon with a called model", { timeout: 15_000 }, () => {
  it("names the commit, starts the model, and leaves it to the next daemon, which passes on its answer", async () => {
    const webapp = join(home, "webapp");
    const commit = await repository(webapp);
    await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify({ webapp }));
    const first = await daemon();
    expect(sentOf("runner:ready").at(-1)).toMatchObject({ active_panel_run_ids: [], features: expect.arrayContaining(["exec"]) });
    await server.until(() => sentOf("runner:models").length > 0);
    expect(sentOf("runner:models")[0]?.runtimes.claude).toMatchObject({ status: "ok", exec: {} });
    server.send({ type: "exec:code_request", request_id: "r1", runtimes: ["claude"], repo: { name: "webapp" }, commit });
    await server.until(() => sentOf("exec:code").length > 0);
    expect(sentOf("exec:code")).toMatchObject([{ request_id: "r1", outcome: "ok", repo_key: WEBAPP, commit }]);

    server.send(START);
    await vi.waitFor(async () => expect(await readHostFile(place(), "job")).toMatchObject({ id: CALL_ID }), { interval: 10 });
    // It is not waited for, by an upgrade least of all.
    await vi.waitFor(() => expect(first.quiet()).toBe(true), { interval: 10 });
    await first.close();
    await daemon();
    expect(sentOf("runner:ready").at(-1)).toMatchObject({ active_panel_run_ids: [CALL_ID] });
    await writeHostFile(place(), "answer", { outcome: "completed", output: "It is right.", ...noSpending() });
    await server.until(() => sentOf("panel:answer").length > 0);
    expect(sentOf("panel:answer")).toMatchObject([{ panel_run_id: CALL_ID, outcome: "completed", output: "It is right." }]);
  });

  it("sends the answer an earlier daemon kept, also when that one stopped while it took the directory away", async () => {
    const first = await daemon();
    server.send(START);
    const job = await vi.waitFor(async () => {
      const found = await readHostFile(place(), "job");
      expect(found).toBeDefined();
      return found!;
    }, { interval: 10 });
    await writeHostFile(place(), "answer", { outcome: "completed", output: "It is right.", ...noSpending() });
    await vi.waitFor(() => expect(existsSync(place().root)).toBe(false), { timeout: 10_000, interval: 10 });
    await first.close();
    await mkdir(place().host, { recursive: true });
    await writeHostFile(place(), "job", job);
    // Nor does it matter that what was kept cannot be read at once.
    const readable = await unreadable(join(home, "outbox.json"));
    const starting = daemon({ goneLookMs: 20, alive: async () => false });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await readable();
    await starting;
    expect(sentOf("runner:ready").at(-1)).toMatchObject({ active_panel_run_ids: [] });
    expect(existsSync(place().root)).toBe(false);
    // Once by each daemon.
    expect(sentOf("panel:answer")).toMatchObject([{ output: "It is right." }, { output: "It is right." }]);
  });

  const failure = { type: "panel:answer", panel_run_id: CALL_ID, outcome: "failed", reason: "Its answer is there, but could not be read.", ended_at: "2026-12-31T09:00:00.000Z" } as const;

  it("sends a report that can be read again once, even when a failure was kept", async () => {
    const answers = await restart(failure, "It is right.");
    expect(answers.filter(({ output }) => output !== undefined)).toMatchObject([{ panel_run_id: CALL_ID, outcome: "completed", output: "It is right." }]);
  });

  it("keeps even a partial report when only the job is left", async () => {
    const part = { ...failure, outcome: "aborted", reason: "It was stopped.", output: "So far" } as const;
    expect(await restart(part)).toEqual([part]);
  });

  it("sends the original failure alone when the job has no report", async () => {
    expect(await restart(failure)).toEqual([failure]);
  });

  it("offers none and starts none when it was given its token by its environment", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await daemon({}, true);
    await server.until(() => sentOf("runner:models").length > 0);
    expect(sentOf("runner:models")[0]?.runtimes.claude).toEqual({ status: "ok", models: [{ id: "one" }] });
    server.send(START);
    await server.until(() => sentOf("panel:answer").length > 0);
    expect(sentOf("panel:answer")).toMatchObject([{ panel_run_id: CALL_ID, outcome: "unsupported" }]);
  });

  it("stops the model, and is not quiet while it makes one ready", async () => {
    const callable = Promise.withResolvers<ReadonlySet<RuntimeKind>>();
    const one = await daemon({ runtimes: () => callable.promise });
    server.send(START);
    await vi.waitFor(() => expect(one.quiet()).toBe(false), { interval: 10 });
    callable.resolve(new Set<RuntimeKind>(["claude"]));
    await vi.waitFor(() => expect(one.quiet()).toBe(true), { interval: 10 });
    server.send({ type: "panel:stop", panel_run_id: CALL_ID, reason: "requested" });
    await vi.waitFor(async () => expect(await readHostFile(place(), "stop")).toEqual({}), { interval: 10 });
  });
});
