import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { daemonFrameSchema, panelAnswerFrameSchema } from "@pier/shared/core";
import type { DaemonFrame, ExecStartFrame, PanelAnswerFrame } from "@pier/shared/protocol";

import { LoginGate } from "../runtime/loginGate.ts";
import { scriptedDriver } from "../runtime/testing.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { TASK_REPOS_FILE } from "../workspaces/taskRepos.ts";
import { pidsWorkingIn } from "./endExec.ts";
import { endExecs } from "./endExecs.ts";
import { noSpending, readHostFile, writeHostFile, type ExecJob } from "./execJob.ts";
import { execPlace, execsDirectory } from "./execPlace.ts";
import { runExecProcess } from "./execProcess.ts";
import { createExecRunner, execProcessEnv, type ExecRunner, type ExecRunnerOptions } from "./execRunner.ts";
import { EXEC_REPOS_FILE } from "./execSources.ts";
import { CALL_ID, OTHER_CALL_ID, repository, unreadable, unsandboxed, WEBAPP } from "./testing.ts";

// Ending a call sweeps its processes, which Pier does on these platforms only.
const onThisPlatform = describe.runIf(process.platform === "linux" || process.platform === "darwin");

let home: string;
let sent: DaemonFrame[];
let kept: string[];
let launched: ExecJob[];
const runners: ExecRunner[] = [];
const children: ChildProcess[] = [];
let pictures: Server | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-exec-runner-"));
  sent = [];
  kept = [];
  launched = [];
});
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
  for (const child of children.splice(0)) child.kill("SIGKILL");
  pictures?.close();
  pictures = undefined;
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ALL: ReadonlySet<RuntimeKind> = new Set(["claude", "codex", "grok"]);
async function runnerWith(options: Partial<ExecRunnerOptions> = {}): Promise<ExecRunner> {
  const runner = await createExecRunner({
    pierHome: home,
    serverUrl: "http://127.0.0.1:1",
    runnerToken: "pier_rnr_example",
    runner: "this-pairing",
    loadDriver: async () => scriptedDriver(() => {}),
    runtimes: async () => ALL,
    launch: (job) => void launched.push(job),
    send: (frame, sendOptions) => {
      sent.push(frame);
      if (sendOptions?.repeatAs !== undefined) kept.push(sendOptions.repeatAs);
    },
    persisted: async () => {},
    answered: new Map(),
    connected: () => true,
    wireUsage: ({ input, output }) => ({ input_new: input, cache_read: 0, cache_write: 0, output }),
    wireUsageByModel: () => ({}),
    lookMs: 10,
    goneLookMs: 60_000,
    activityThrottleMs: 0,
    killGraceMs: 200,
    ...options,
  });
  runners.push(runner);
  return runner;
}
const frame = (extra: Partial<ExecStartFrame> = {}): ExecStartFrame => ({
  type: "exec:start",
  panel_run_id: CALL_ID,
  panel_id: OTHER_CALL_ID,
  runtime: "claude",
  prompt: "Is it right?",
  files: [{ name: "01-D-12.md", text: "# Plan" }],
  pictures: [],
  timeout_ms: 60_000,
  ...extra,
});
const picture = (id: string, name = "01-login.png") => ({ id: `5e000000-0000-4000-8000-0000000000${id}`, name, mime: "image/png" });
const place = (id = CALL_ID) => execPlace(home, id);
const answers = (): PanelAnswerFrame[] => sent.filter((each) => each.type === "panel:answer");
const told = (): DaemonFrame[] => sent.filter((each) => each.type === "panel:event");
const untilAnswered = (): Promise<unknown> => vi.waitFor(() => expect(answers()).toHaveLength(1), { timeout: 10_000, interval: 10 });
const untilLaunched = (): Promise<unknown> => vi.waitFor(() => expect(launched).toHaveLength(1), { timeout: 10_000, interval: 10 });
const untilGone = (id = CALL_ID): Promise<unknown> => vi.waitFor(() => expect(existsSync(place(id).root)).toBe(false), { timeout: 10_000, interval: 10 });
/** One is of the runner's until a moment after its directory has gone. */
const untilActive = (runner: ExecRunner, ids: readonly string[]): Promise<unknown> => vi.waitFor(() => expect(runner.activeIds()).toEqual(ids), { timeout: 10_000, interval: 10 });
/** A server that takes pictures as `take` says: the answers sent by then, and what it was asked. */
async function taking(take: () => number | Promise<number>) {
  const asked: { readonly url: string | undefined; readonly answers: number }[] = [];
  pictures = createServer((request, response) => {
    asked.push({ url: request.url, answers: answers().length });
    request.resume();
    void Promise.resolve(take()).then((status) => (response.writeHead(status), response.end()));
  });
  await new Promise<void>((resolve) => pictures!.listen(0, "127.0.0.1", resolve));
  return { asked, serverUrl: `http://127.0.0.1:${String((pictures.address() as AddressInfo).port)}` };
}

/** The process of a call, as it is from outside: it carries the call's id. */
function processOf(id: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, PIER_RUN_ID: id }, stdio: "ignore" });
  children.push(child);
  return child;
}

onThisPlatform("a model called on this computer", { timeout: 30_000 }, () => {
  it("runs in a directory of its own with what it was given, and answers once, after which nothing is left of it", async () => {
    const { driver } = unsandboxed(scriptedDriver(async (turn) => turn.say(`read: ${await readFile(join(turn.options.cwd!, "materials", "01-D-12.md"), "utf8")}`)));
    const runner = await runnerWith({ launch: (job) => void (launched.push(job), runExecProcess(job, { loadDriver: async () => driver, reader: process.execPath })) });
    runner.start(frame({ model: "opus", effort: "high" }));
    // Sent twice by a server that did not hear of the first: one call.
    runner.start(frame());
    expect(runner.activeIds()).toEqual([CALL_ID]);
    expect(runner.preparing()).toBe(true);
    await untilAnswered();
    await untilGone();
    await untilActive(runner, []);
    expect(launched).toMatchObject([{ id: CALL_ID, runner: "this-pairing", runtime: "claude", model: "opus", effort: "high", prompt: "Is it right?" }]);
    expect(answers()).toMatchObject([{ panel_run_id: CALL_ID, outcome: "completed", output: "read: # Plan" }]);
    expect(panelAnswerFrameSchema.safeParse(answers()[0]).success).toBe(true);
    expect(kept).toEqual([`panel_answer ${CALL_ID}`]);
  });

  it("is told of while it works, and not once more while nothing is new", async () => {
    const runner = await runnerWith();
    runner.start(frame());
    await untilLaunched();
    expect(runner.preparing()).toBe(false);
    await writeHostFile(place(), "activity", { summary: "Reads app.ts", at: 1_000 });
    await vi.waitFor(() => expect(told()).toHaveLength(1), { interval: 10 });
    await writeHostFile(place(), "activity", { summary: null, at: 2_000 });
    await vi.waitFor(() => expect(told()).toHaveLength(2), { interval: 10 });
    expect(told()).toEqual([
      { type: "panel:event", panel_run_id: CALL_ID, summary: "Reads app.ts", last_activity_at: "1970-01-01T00:00:01.000Z" },
      { type: "panel:event", panel_run_id: CALL_ID, summary: null, last_activity_at: "1970-01-01T00:00:02.000Z" },
    ]);
  });

  it("does not start where the runtime cannot be held in the sandbox, or may not see the repository", async () => {
    await writeFile(join(home, EXEC_REPOS_FILE), JSON.stringify({ grok: [{ repo: "webapp", key: WEBAPP, channels: [] }] }));
    const code = { repo_path: "/repos/webapp", repo_key: "acme/payroll", commit: "a".repeat(40) };
    const runner = await runnerWith({ runtimes: async () => new Set<RuntimeKind>(["grok"]) });
    runner.start(frame());
    await untilAnswered();
    runner.start(frame({ panel_run_id: OTHER_CALL_ID, runtime: "grok", code }));
    await vi.waitFor(() => expect(answers()).toHaveLength(2), { interval: 10 });
    expect(answers()).toMatchObject([
      { outcome: "unsupported", reason: "This computer cannot run claude in the sandbox an executor needs." },
      { outcome: "unsupported", reason: "It was not started: the owner of this computer does not let grok see acme/payroll." },
    ]);
    expect(launched).toEqual([]);
    await vi.waitFor(async () => expect(await readdir(execsDirectory(home)).catch(() => [])).toEqual([]), { interval: 10 });
  });

  it("gets its pictures by the computer's key, which its process is not given, and does not start without them", async () => {
    const asked: string[] = [];
    pictures = createServer((request, response) => {
      asked.push(`${String(request.url)} ${String(request.headers.authorization)}`);
      response.statusCode = request.url?.endsWith("a1") === true ? 200 : 404;
      response.end("a picture");
    });
    await new Promise<void>((resolve) => pictures!.listen(0, "127.0.0.1", resolve));
    const runner = await runnerWith({ serverUrl: `http://127.0.0.1:${String((pictures.address() as AddressInfo).port)}` });
    runner.start(frame({ pictures: [picture("a1")] }));
    await untilLaunched();
    expect(asked).toEqual([`/api/runner/execs/${CALL_ID}/pictures/${picture("a1").id} Bearer pier_rnr_example`]);
    expect(await readFile(join(place().materials, "01-login.png"), "utf8")).toBe("a picture");
    expect(await readFile(join(place().host, "job.json"), "utf8")).not.toContain("pier_rnr_example");

    runner.start(frame({ panel_run_id: OTHER_CALL_ID, pictures: [picture("a2")] }));
    await untilAnswered();
    expect(answers()).toMatchObject([{ panel_run_id: OTHER_CALL_ID, outcome: "failed", reason: "The picture 01-login.png could not be fetched: the server answered 404." }]);
    runner.start(frame({ panel_run_id: randomUUID(), pictures: [picture("a1", "../job.json")] }));
    await vi.waitFor(() => expect(answers()).toHaveLength(2), { interval: 10 });
    expect(answers()[1]).toMatchObject({ outcome: "failed", reason: '"../job.json" is no name for a file.' });
    expect(launched).toHaveLength(1);
  });

  describe("that made pictures", () => {
    /** Its process has taken them, and says that it is done. */
    const done = async (id = CALL_ID): Promise<void> => {
      await writeFile(join(place(id).host, "made-1"), "a fox");
      await writeHostFile(place(id), "answer", { outcome: "completed", output: "A fox.", ...noSpending(), made: [{ name: "fox.png", mime: "image/png" }], left: [notes] });
    };
    const notes = { name: "notes.txt", why: "its name does not end in .png, .jpg or .webp" };
    const unknown = { name: "fox.png", why: "there was no time left", place: 1 };
    const url = `/api/runner/execs/${CALL_ID}/made/1?name=fox.png`;

    it("sends them before its report, which says what is missing", async () => {
      const { asked, serverUrl } = await taking(() => 204);
      const runner = await runnerWith({ serverUrl });
      runner.start(frame());
      await untilLaunched();
      await done();
      await untilAnswered();
      expect(asked).toEqual([{ url, answers: 0 }]);
      expect(answers()).toMatchObject([{ outcome: "completed", output: "A fox.", missing_pictures: [notes] }]);
      await untilGone();
    });

    it("hands over its report at once when it is stopped meanwhile, and another's does not wait for them", async () => {
      const { asked, serverUrl } = await taking(() => new Promise(() => {}));
      const runner = await runnerWith({ serverUrl });
      runner.start(frame());
      await untilLaunched();
      await done();
      await vi.waitFor(() => expect(asked).toHaveLength(1), { timeout: 10_000, interval: 10 });

      runner.start(frame({ panel_run_id: OTHER_CALL_ID }));
      await vi.waitFor(() => expect(launched).toHaveLength(2), { timeout: 10_000, interval: 10 });
      // Stopped before it is seen to be done: the server waits seconds, so only its words go.
      runner.stop(OTHER_CALL_ID);
      await done(OTHER_CALL_ID);
      await untilAnswered();
      expect(answers()[0]).toMatchObject({ panel_run_id: OTHER_CALL_ID, output: "A fox.", missing_pictures: [unknown, notes] });

      runner.stop(CALL_ID);
      await vi.waitFor(() => expect(answers()).toHaveLength(2), { timeout: 10_000, interval: 10 });
      expect(answers()[1]).toMatchObject({ panel_run_id: CALL_ID, output: "A fox.", missing_pictures: [unknown, notes] });
      expect(asked).toHaveLength(1);
    });

    it("leaves them to the next daemon when this one closes while the server is away", async () => {
      let status = 503;
      const { asked, serverUrl } = await taking(() => status);
      const first = await runnerWith({ serverUrl, pictureRetryMs: 5 });
      first.start(frame());
      await untilLaunched();
      await done();
      await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1), { timeout: 10_000, interval: 10 });
      await first.close();
      status = 204;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(answers()).toEqual([]);
      await runnerWith({ serverUrl });
      await untilAnswered();
      expect(answers()).toMatchObject([{ outcome: "completed", output: "A fox.", missing_pictures: [notes] }]);
      expect(new Set(asked.map((each) => each.url))).toEqual(new Set([url]));
    });
  });

  it("is asked to hand over what it has when it is stopped, and ended when it does not", async () => {
    const runner = await runnerWith();
    const child = processOf(CALL_ID);
    runner.start(frame());
    await untilLaunched();
    expect(runner.stop(OTHER_CALL_ID)).toBe(false);
    expect(runner.stop(CALL_ID)).toBe(true);
    await vi.waitFor(async () => expect(await readHostFile(place(), "stop")).toEqual({}), { interval: 10 });
    expect(answers()).toEqual([]);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "aborted", reason: "It was stopped, and did not hand over what it had." }]);
    await untilGone();
    await vi.waitFor(() => expect(child.signalCode).not.toBeNull());
  });

  it("does not begin when it is stopped while it is made ready", async () => {
    const ready = Promise.withResolvers<void>();
    const runner = await runnerWith({ loadDriver: async () => scriptedDriver(() => {}), loginOf: () => ({ generation: () => 0, open: async (work) => (await ready.promise, { value: await work(), generation: 0 }) }) });
    runner.start(frame());
    await vi.waitFor(() => expect(existsSync(place().host)).toBe(true), { interval: 10 });
    runner.stop(CALL_ID);
    ready.resolve();
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "aborted", reason: "It was stopped before it began." }]);
    expect(launched).toEqual([]);
  });

  it("answers as the first of a stop and an answer has it: one written before the stop is seen counts", async () => {
    const runner = await runnerWith({ lookMs: 60_000, goneLookMs: 60_000 });
    runner.start(frame());
    await untilLaunched();
    await writeHostFile(place(), "answer", { outcome: "completed", output: "done", ...noSpending() });
    runner.stop(CALL_ID);
    await runner.close();
    // The next daemon's first look finds both.
    await runnerWith();
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "completed", output: "done" }]);
  });

  it("is answered for when its process went without a word", async () => {
    const there = vi.fn(async () => true);
    const runner = await runnerWith({ goneLookMs: 20, alive: there });
    runner.start(frame());
    await vi.waitFor(() => expect(there.mock.calls.length).toBeGreaterThan(1), { interval: 10 });
    expect(answers()).toEqual([]);
    there.mockResolvedValue(false);
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "failed", reason: "Its process ended without an answer." }]);
  });

  it("goes on when its daemon stops: the next one names it, and passes on its answer", async () => {
    const first = await runnerWith();
    const child = processOf(CALL_ID);
    first.start(frame());
    await untilLaunched();
    await first.close();
    expect(child.signalCode).toBeNull();
    const next = await runnerWith();
    expect(next.activeIds()).toEqual([CALL_ID]);
    expect(next.preparing()).toBe(false);
    await writeHostFile(place(), "answer", { outcome: "completed", output: "after the restart", ...noSpending() });
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "completed", output: "after the restart" }]);
    await untilGone();
  });

  it("leaves its answer where it is while the daemon cannot keep it, for the next daemon too", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    let full = true;
    const persisted = vi.fn(async () => {
      if (full) throw new Error("no space left on device");
    });
    const first = await runnerWith({ persisted, keepAgainMs: 10 });
    first.start(frame());
    await untilLaunched();
    await writeHostFile(place(), "answer", { outcome: "completed", output: "It is right.", ...noSpending() });
    await vi.waitFor(() => expect(persisted.mock.calls.length).toBeGreaterThan(2), { timeout: 10_000, interval: 10 });
    await first.close();
    expect(await readHostFile(place(), "answer")).toMatchObject({ output: "It is right." });
    expect(answers()).toHaveLength(1);
    expect(said).toHaveBeenCalledWith(expect.stringContaining("its directory stays until that works"), expect.any(Error));

    await runnerWith({ persisted, keepAgainMs: 10 });
    await vi.waitFor(() => expect(answers()).toHaveLength(2), { timeout: 10_000, interval: 10 });
    expect(answers()[1]).toMatchObject({ panel_run_id: CALL_ID, outcome: "completed", output: "It is right." });
    expect(existsSync(place().root)).toBe(true);
    full = false;
    await untilGone();
    expect(answers()).toHaveLength(2);
  });

  it("is kept while what it is cannot be read, and its answer passed on once it can", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await runnerWith();
    first.start(frame());
    await untilLaunched();
    await first.close();
    await writeHostFile(place(), "answer", { outcome: "completed", output: "It is right.", ...noSpending() });
    const readable = await unreadable(join(place().host, "job.json"));
    const next = await runnerWith({ goneLookMs: 20, alive: async () => false });
    // Named to the server, which would else take it for lost.
    expect(next.activeIds()).toEqual([CALL_ID]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toEqual([]);
    expect(said).toHaveBeenCalledOnce();
    await readable();
    await untilAnswered();
    expect(answers()).toMatchObject([{ panel_run_id: CALL_ID, outcome: "completed", output: "It is right." }]);
    await untilGone();
  });

  it("is not answered for while its answer is there and cannot be read, though its process has gone", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const there = vi.fn(async () => true);
    const runner = await runnerWith({ lookMs: 60_000, goneLookMs: 20, alive: there });
    runner.start(frame());
    await untilLaunched();
    await writeHostFile(place(), "answer", { outcome: "completed", output: "It is right.", ...noSpending() });
    const readable = await unreadable(join(place().host, "answer.json"));
    there.mockClear();
    there.mockResolvedValue(false);
    await vi.waitFor(() => expect(there.mock.calls.length).toBeGreaterThan(2), { timeout: 10_000, interval: 10 });
    expect(answers()).toEqual([]);
    await readable();
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "completed", output: "It is right." }]);
  });

  const done = { outcome: "completed", output: "It is right.", ...noSpending() };
  it.each([
    ["empty", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["an empty object", "{}"],
    ["a word", '"later"'],
    ["a time the server does not take", JSON.stringify({ ...done, endedAt: "2026-12-31 09:00:00Z" })],
    ["a count the server does not take", JSON.stringify({ ...done, usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: -1 } })],
  ])("is given up when its files can never be read (%s): not at the first failure after its time, and not much later", async (_what, content) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await runnerWith();
    first.start(frame({ timeout_ms: 1 }));
    await untilLaunched();
    await first.close();
    await writeFile(join(place().host, "answer.json"), content);
    await mkdir(place(OTHER_CALL_ID).host, { recursive: true });
    await writeFile(join(place(OTHER_CALL_ID).host, "job.json"), content);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 60_000);
    const next = await runnerWith();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(answers()).toEqual([]);
    expect(next.activeIds()).toHaveLength(2);
    clock.mockReturnValue(now + 71_000);
    await untilAnswered();
    expect(answers()).toMatchObject([{ panel_run_id: CALL_ID, outcome: "failed", reason: "Its answer is there, but could not be read." }]);
    expect(panelAnswerFrameSchema.safeParse(answers()[0]).success).toBe(true);
    await untilGone();
    // Nobody knows how long that one had, nor whose it was: it goes once none could be at work any more, and nothing is said of it.
    await untilActive(next, [OTHER_CALL_ID]);
    clock.mockReturnValue(now + 60_000 + 31 * 60_000);
    await untilGone(OTHER_CALL_ID);
    await untilActive(next, []);
    expect(answers()).toHaveLength(1);
  });

  it("is not answered for again when its answer is kept to be sent and only its directory was left", async () => {
    const first = await runnerWith();
    first.start(frame());
    await untilLaunched();
    await first.close();
    // As a daemon leaves it that stops while it takes the directory away: `answer.json` went first.
    const next = await runnerWith({ answered: new Map([[CALL_ID, "report"]]), goneLookMs: 20, alive: async () => false });
    expect(next.activeIds()).toEqual([]);
    expect(existsSync(place().root)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("keeps its deadline over a restart", async () => {
    const first = await runnerWith();
    first.start(frame({ timeout_ms: 1 }));
    await untilLaunched();
    await first.close();
    // Nor does what cannot be told of its work hold it up.
    await writeFile(join(place().host, "activity.json"), "null");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11_000);
    await runnerWith();
    await untilAnswered();
    expect(answers()).toMatchObject([{ outcome: "timed_out" }]);
  });

  it("is ended, and nothing said of it, when the computer was paired anew; what never started is taken away", async () => {
    const first = await runnerWith();
    const child = processOf(CALL_ID);
    first.start(frame());
    await untilLaunched();
    await first.close();
    await mkdir(place(OTHER_CALL_ID).work, { recursive: true });
    const next = await runnerWith({ runner: "another-pairing" });
    expect(next.activeIds()).toEqual([]);
    expect(await readdir(execsDirectory(home))).toEqual([]);
    await vi.waitFor(() => expect(child.signalCode).not.toBeNull());
    expect(sent).toEqual([]);
  });

  it("is stopped when the server does not know of it any more, and left alone by one that says nothing of it", async () => {
    const runner = await runnerWith();
    runner.start(frame());
    await untilLaunched();
    runner.reconcileWelcome(undefined);
    runner.reconcileWelcome([CALL_ID]);
    expect(await readHostFile(place(), "stop")).toBeUndefined();
    runner.reconcileWelcome([]);
    await vi.waitFor(async () => expect(await readHostFile(place(), "stop")).toEqual({}), { interval: 10 });
  });

  it("says when its runtime was signed in to another account since", async () => {
    const gate = new LoginGate();
    const runner = await runnerWith({ loginOf: () => gate });
    runner.start(frame());
    await untilLaunched();
    await gate.switch(async (moved) => moved());
    await writeHostFile(place(), "answer", { outcome: "failed", failure: "usage_limit", ...noSpending() });
    await untilAnswered();
    expect(answers()).toMatchObject([{ error_class: "usage_limit", account_switched: true }]);
  });

  it("starts with Grok whenever Grok is signed in, also when that sign-in ends before the call may", async () => {
    const file = join(home, "grok.json");
    vi.stubEnv("GROK_AUTH_PATH", file);
    const signIn = (what: string, leftMs: number) => writeFile(file, JSON.stringify({ ada: { key: ["made", "up", what].join("-"), expires_at: new Date(Date.now() + leftMs).toISOString() } }));
    await signIn("old", 20 * 60_000);
    // As Grok does: it renews one that has less left than it is told, and else leaves it.
    const listModels = vi.fn(async (_cwd: string, env?: Readonly<Record<string, string | null>>) => {
      if (20 * 60 < Number(env?.GROK_AUTH_EARLY_INVALIDATION_SECS ?? 300)) await signIn("new", 6 * 60 * 60_000);
      return { status: "ok" as const, models: [] };
    });
    const runner = await runnerWith({ loadDriver: async () => ({ ...scriptedDriver(() => {}), listModels }) });
    runner.start(frame({ runtime: "grok", timeout_ms: 30 * 60_000 }));
    await untilLaunched();
    expect(listModels).toHaveBeenCalledOnce();
    expect(await readFile(join(place().home, "grok-auth.json"), "utf8")).toContain("made-up-new");
  });

  it("leaves no shell loop running, whose environment macOS does not show", async () => {
    const runner = await runnerWith();
    runner.start(frame());
    await untilLaunched();
    // As a shell command of the model's leaves it: a group of its own, in the call's directory, and no parent that is left.
    const loop = spawn("/bin/sh", ["-c", "while :; do /bin/sleep 1; done"], { cwd: place().work, env: { ...process.env, PIER_RUN_ID: CALL_ID }, detached: true, stdio: "ignore" });
    children.push(loop);
    const bystander = spawn("/bin/sleep", ["60"], { cwd: home, detached: true, stdio: "ignore" });
    children.push(bystander);
    await writeHostFile(place(), "answer", { outcome: "completed", output: "done", ...noSpending() });
    await untilGone();
    await vi.waitFor(() => expect(loop.signalCode).not.toBeNull());
    expect(bystander.signalCode).toBeNull();
  });

  it("is ended with the daemon's service, and nothing is left of it", async () => {
    const child = processOf(CALL_ID);
    await mkdir(place().host, { recursive: true });
    await mkdir(place(OTHER_CALL_ID).host, { recursive: true });
    expect(await endExecs(home)).toBe(1);
    await vi.waitFor(() => expect(child.signalCode).not.toBeNull());
    expect(await readdir(execsDirectory(home))).toEqual([]);
    expect(await endExecs(join(home, "none"))).toBe(0);
  });
});

describe("the processes that work in a call's directory", () => {
  it("are those in it and below, and none beside it", () => {
    const said = ["p10", "fcwd", "n/pier/execs/a/work/code", "p11", "fcwd", "n/pier/execs/a", "p12", "fcwd", "n/pier/execs/ab/work", "p13", "fcwd", "n/", ""].join("\n");
    expect(pidsWorkingIn(said, "/pier/execs/a")).toEqual([10, 11]);
  });
});

describe("which commit a call looks at", () => {
  it("is told to the server, or why there is none", async () => {
    const webapp = join(home, "webapp");
    const commit = await repository(webapp);
    await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify({ webapp }));
    const runner = await runnerWith();
    await runner.findCode({ type: "exec:code_request", request_id: "r1", runtimes: ["claude"], repo: { name: "webapp" }, commit });
    await runner.findCode({ type: "exec:code_request", request_id: "r2", runtimes: ["grok"], repo: { name: "webapp" }, commit });
    expect(sent).toMatchObject([
      { type: "exec:code", request_id: "r1", outcome: "ok", repo_key: WEBAPP, commit },
      { type: "exec:code", request_id: "r2", outcome: "refused" },
    ]);
    for (const each of sent) expect(daemonFrameSchema.safeParse(each).success).toBe(true);
  });
});

describe("the environment of a called model's process", () => {
  it("has what finds programs and sign-ins, and no key of the owner's or of Pier's", () => {
    const base = { PATH: "/bin", HOME: "/home/ada", HTTPS_PROXY: "http://proxy", PIER_RUNNER_TOKEN: "x", ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GH_TOKEN: "x", SSH_AUTH_SOCK: "/s", NODE_OPTIONS: "--require x" };
    const job = { id: CALL_ID, pierHome: "/pier" };
    const all = { PATH: "/bin", HOME: "/home/ada", HTTPS_PROXY: "http://proxy", TMPDIR: `/pier/execs/${CALL_ID}/tmp`, PIER_RUN_ID: CALL_ID };
    expect(execProcessEnv({ ...job, runtime: "claude" }, base)).toEqual(all);
    // Grok's own process is told of its copy by the environment alone.
    expect(execProcessEnv({ ...job, runtime: "grok" }, base)).toEqual({ ...all, GROK_AUTH_PATH: `/pier/execs/${CALL_ID}/home/grok-auth.json` });
  });
});
