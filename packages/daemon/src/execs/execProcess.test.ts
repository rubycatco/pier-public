import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readTranscript } from "../runs/transcripts.ts";
import { scriptedDriver, type ScriptedTurn } from "../runtime/testing.ts";
import { RuntimeUnavailableError, type RuntimeDriver } from "../runtime/runtimeSession.ts";
import { readHostFile, writeHostFile, type ExecAnswer, type ExecJob } from "./execJob.ts";
import { execPlace, ownOf } from "./execPlace.ts";
import { aboutThePlace, lastWords, runExecProcess, type ExecProcessOptions } from "./execProcess.ts";
import { CALL_ID, repository, unsandboxed, WEBAPP } from "./testing.ts";

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "pier-exec-process-")));
  const { host, work } = execPlace(home, CALL_ID);
  await Promise.all([host, work].map((directory) => mkdir(directory, { recursive: true })));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

const place = () => execPlace(home, CALL_ID);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAR = 10 * 60_000;
async function answerOf(driver: RuntimeDriver, job: Partial<ExecJob> = {}, options: ExecProcessOptions = {}): Promise<ExecAnswer> {
  await runExecProcess({ id: CALL_ID, runner: "r", pierHome: home, runtime: "codex", prompt: "Is it right?", deadlineAt: Date.now() + FAR, ...job }, { loadDriver: async () => driver, stopPollMs: 10, reader: process.execPath, ...options });
  return (await readHostFile(place(), "answer"))!;
}
const untilAborted = (turn: ScriptedTurn): Promise<void> => new Promise((resolve) => turn.signal.addEventListener("abort", () => resolve(), { once: true }));

describe("the process of a called model", { timeout: 30_000 }, () => {
  it("answers with what the model wrote after it last used a tool, and with what that cost", async () => {
    const { driver, opened } = unsandboxed(
      scriptedDriver(async (turn) => {
        turn.say("I look at the code first.");
        await turn.tool("read", "app.ts", () => "1");
        turn.say("## Report\n\nIt is right.");
        turn.say("One thing is not checked.");
      }),
    );
    const answer = await answerOf(driver, { model: "gpt", effort: "high" });
    expect(answer).toMatchObject({ outcome: "completed" });
    expect(answer.output).toMatch(/^## Report\n\nIt is right\.\s*One thing is not checked\.$/);
    expect(Date.parse(answer.endedAt)).not.toBeNaN();
    expect(opened[0]).toMatchObject({ cwd: place().work, model: "gpt", effort: "high", execSandbox: { own: ownOf(place()), pierHome: home, host: place().host } });
    // What it did is kept as a Run's transcript is.
    const { entries } = await readTranscript(home, CALL_ID, undefined);
    expect(JSON.stringify(entries)).toContain("I look at the code first.");
  });

  it("takes the pictures the model made once it is done, and says of one cut short that they were left", async () => {
    await mkdir(place().pictures, { recursive: true });
    const drawing = (then: (turn: ScriptedTurn) => Promise<void> | void) =>
      unsandboxed(
        scriptedDriver(async (turn) => {
          await writeFile(join(place().pictures, "fox.png"), PNG);
          turn.say("A fox.");
          await then(turn);
        }),
      ).driver;
    expect(await answerOf(drawing(() => {}))).toMatchObject({ outcome: "completed", output: "A fox.", made: [{ name: "fox.png", mime: "image/png" }] });
    expect(await readFile(join(place().host, "made-1"))).toEqual(PNG);
    const cut = await answerOf(drawing(untilAborted), { deadlineAt: Date.now() + 1_000 });
    expect(cut).toMatchObject({ outcome: "timed_out", output: "A fox.", left: [{ why: "it was not done" }] });
    expect(cut.made).toBeUndefined();
  });

  it("gives the runtime a home of its own, and Claude Code the owner's, where its sign-in is found", async () => {
    vi.stubEnv("CLAUDE_CONFIG_DIR", "");
    const { driver, opened } = unsandboxed(scriptedDriver((turn) => turn.say("ok")));
    await answerOf(driver);
    await answerOf(driver, { runtime: "claude" });
    await answerOf(driver, { runtime: "grok" });
    const [codex, claude, grok] = opened;
    expect(codex?.env).toMatchObject({ HOME: place().home, CODEX_HOME: join(place().home, ".codex"), TMPDIR: place().tmp, GIT_CONFIG_GLOBAL: "/dev/null" });
    expect(codex?.execSandbox?.read).toEqual([]);
    expect(claude?.env).not.toHaveProperty("HOME");
    expect(claude?.execSandbox?.read).toEqual([join(homedir(), ".claude.json"), join(homedir(), "Library", "Keychains")]);
    // Else its copy, which cannot be renewed, would be no sign-in for the last 5 minutes.
    expect(grok?.env).toMatchObject({ HOME: place().home, GROK_AUTH_EARLY_INVALIDATION_SECS: "0" });
  });

  it("puts the code before the model, whose objects are all of the repository it can read", async () => {
    const webapp = join(home, "webapp");
    const commit = await repository(webapp);
    let seen = "";
    const { driver, opened } = unsandboxed(
      scriptedDriver(async (turn) => {
        seen = await readFile(join(turn.options.cwd!, "code", "app.ts"), "utf8");
        turn.say("read");
      }),
    );
    expect(await answerOf(driver, { code: { repo_path: webapp, repo_key: WEBAPP, commit } })).toMatchObject({ outcome: "completed", output: "read" });
    expect(seen).toBe("export const x = 1;\n");
    expect(opened[0]?.execSandbox?.read).toEqual([join(webapp, ".git", "objects")]);
    expect(opened[0]?.systemPrompt).toContain("Pier knows of no dependencies of this code");
  });

  it("does not open the runtime on a repository that is not the one it was called for", async () => {
    const webapp = join(home, "webapp");
    const commit = await repository(webapp, "acme/payroll");
    const { driver, opened } = unsandboxed(scriptedDriver((turn) => turn.say("read")));
    expect(await answerOf(driver, { code: { repo_path: webapp, repo_key: WEBAPP, commit } })).toMatchObject({ outcome: "failed", reason: `The repository at ${webapp} is acme/payroll, not ${WEBAPP}.` });
    expect(opened).toEqual([]);
  });

  it.each(["timed_out", "aborted"] as const)("hands over what the model wrote so far when it is cut off (%s)", async (outcome) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { driver } = unsandboxed(
      scriptedDriver(async (turn) => {
        const aborted = untilAborted(turn);
        turn.say("So far: it is right.");
        await (outcome === "aborted" ? writeHostFile(place(), "stop", {}) : vi.advanceTimersByTimeAsync(FAR));
        await aborted;
      }),
    );
    expect(await answerOf(driver)).toMatchObject({ outcome, output: "So far: it is right." });
  });

  it("hands over what the model wrote in time for the daemon when its runtime does not end", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { driver } = unsandboxed(
      scriptedDriver(async (turn) => {
        turn.say("So far: it is right.");
        await turn.tool("read", "app.ts", () => "1");
        await writeHostFile(place(), "stop", {});
        await untilAborted(turn);
      }),
    );
    const ending = Promise.withResolvers<void>();
    const ended: (() => Promise<void>)[] = [];
    const stuck: RuntimeDriver = {
      ...driver,
      async open(options, onEvent) {
        const session = await driver.open(options, onEvent);
        ended.push(() => session.dispose());
        return Object.assign(Object.create(session) as typeof session, { dispose: () => (ending.resolve(), new Promise<void>(() => {})) });
      },
    };
    const answering = answerOf(stuck);
    await ending.promise;
    // The daemon ends it 10 seconds after it asked.
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await Promise.race([answering, new Promise((resolve) => setInterval(resolve, 2_000, "nothing yet").unref())])).toMatchObject({ outcome: "aborted", output: "So far: it is right." });
    await Promise.all(ended.map((end) => end()));
  });

  it("is cut off while its runtime still opens, and ends what opens after that", async () => {
    const opening = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const real = scriptedDriver(() => {});
    const driver: RuntimeDriver = {
      ...real,
      async open({ execSandbox: _none, ...options }, onEvent) {
        await writeHostFile(place(), "stop", {});
        await opening.promise;
        const session = await real.open(options, onEvent);
        return { ...session, dispose: () => session.dispose().finally(() => disposed.resolve()) };
      },
    };
    const answer = await answerOf(driver);
    expect(answer).toMatchObject({ outcome: "aborted", usage: null });
    expect(answer).not.toHaveProperty("output");
    opening.resolve();
    await disposed.promise;
  });

  it("tells a runtime that cannot run here from one that failed, with what was written before", async () => {
    const missing: RuntimeDriver = { ...scriptedDriver(() => {}), open: () => Promise.reject(new RuntimeUnavailableError("no such program")) };
    expect(await answerOf(missing)).toMatchObject({ outcome: "unsupported", reason: "no such program" });
    const failing = unsandboxed(
      scriptedDriver((turn) => {
        turn.say("Half of it.");
        throw new Error("the model went away");
      }),
    );
    expect(await answerOf(failing.driver)).toMatchObject({ outcome: "failed", reason: expect.stringContaining("the model went away"), output: "Half of it." });
    const exiting = unsandboxed(scriptedDriver((turn) => turn.exit(3)));
    expect(await answerOf(exiting.driver)).toMatchObject({ outcome: "failed", failure: "runtime_exited" });
  });

  it("refuses to open a runtime that is no program, which no sandbox could hold", async () => {
    expect(await answerOf(scriptedDriver((turn) => turn.say("outside")))).toMatchObject({ outcome: "unsupported", reason: expect.stringContaining("no program here that Pier can put in a sandbox") });
  });

  it("waits a while for what the model left running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { driver } = unsandboxed(
      scriptedDriver((turn) => {
        turn.task({ taskType: "shell", description: "the tests", background: true });
        turn.say("The tests still run.");
      }),
    );
    const answering = answerOf(driver);
    await vi.waitFor(async () => expect(JSON.stringify((await readTranscript(home, CALL_ID, undefined).catch(() => ({ entries: [] }))).entries)).toContain("The tests still run."), { timeout: 10_000 });
    // One for its deadline, and one for what it left: both still run after two minutes.
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2), { timeout: 10_000 });
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(vi.getTimerCount()).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await answering).toMatchObject({ outcome: "completed", output: "The tests still run." });
  });

  it("writes the answer as its last file", async () => {
    const { driver } = unsandboxed(scriptedDriver((turn) => turn.say("ok")));
    await answerOf(driver);
    expect(existsSync(join(place().host, "answer.json"))).toBe(true);
    expect(existsSync(join(place().host, "job.json"))).toBe(false);
  });
});

describe("a called model's last words", () => {
  it("are those since its last tool, or the last before it when it wrote none since", () => {
    const words = lastWords();
    expect(words.said()).toBe("");
    words.heard("first");
    words.heard(null);
    expect(words.said()).toBe("first");
    words.heard("second");
    words.heard("third");
    expect(words.said()).toBe("second\n\nthird");
  });
});

describe("what a called model is told of where it works", () => {
  it("names what fails for the sandbox alone, so that it is not reported as wrong", () => {
    const grok = aboutThePlace("grok", place(), "copied");
    expect(grok).toContain("Nothing you run can connect to a port of this computer");
    expect(grok).toContain("five at most at a time");
    expect(grok).toContain("goes in `pictures/` in your directory: a .png, .jpg or .webp file, at most 4 of them, of 5 MB each.");
    expect(aboutThePlace("codex", place(), "copied")).not.toContain("connect to a port");
    expect(aboutThePlace("codex", place(), "not_here")).toContain("are not installed here");
    expect(aboutThePlace("codex", place(), undefined)).not.toContain("dependencies");
  });
});
