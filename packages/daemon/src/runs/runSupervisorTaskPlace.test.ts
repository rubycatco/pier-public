/**
 * Where a Task's session starts (T-583): in the worktree of the repository its `repo` label names, with the
 * agent's own directory beside it and its memory kept there, and where it began for as long as it goes on.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SESSION_NOT_CARRIED } from "@pier/shared/protocol";

import { heldTurns } from "../runtime/testing.ts";
import { fileMemory } from "../memory/agentMemory.ts";
import { pierVersions } from "../release/pierVersions.ts";
import { changes } from "../testing.ts";
import { TASK_REPOS_FILE } from "../workspaces/taskRepos.ts";
import { git, makeRepository } from "../workspaces/testing.ts";
import { endRunsInThisProcess, runInThisProcess } from "./host/launchRunProcess.ts";
import { startRunProcesses } from "./host/runProcesses.ts";
import type { RunEvent, RunSpec, RunSupervisorOptions } from "./runSupervisor.ts";

const RUN_ID = "5e000000-0000-4000-8000-0000000000c1";
const NEXT_RUN_ID = "5e000000-0000-4000-8000-0000000000c2";
const THIRD_RUN_ID = "5e000000-0000-4000-8000-0000000000c3";
const FENCED = { status: 409, body: { error: { code: "LEASE_FENCED", message: "This Run is no longer live." } } };

const onThisPlatform = describe.runIf(process.platform === "linux" || process.platform === "darwin");

let home: string;
let agentDir: string;
let repo: string;
const cleanups: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  // As git prints paths: with symbolic links resolved.
  home = await realpath(await mkdtemp(join(tmpdir(), "pier-place-home-")));
  agentDir = join(home, "agents", "scout");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "MEMORY.md"), "- The owner prefers short answers.\n");
  repo = await makeRepository(join(home, "space", "app"));
  await writeFile(join(home, TASK_REPOS_FILE), JSON.stringify({ app: repo }));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  // A daemon that closes leaves its Runs running for the next one (T-1138).
  await endRunsInThisProcess();
  await rm(home, { recursive: true, force: true });
});

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

/** A stand-in for the Pier server that answers every request the same way, and notes each. */
async function recordingServer(answer: { status: number; body: unknown } = { status: 200, body: { task: {} } }) {
  const asked: { method: string; path: string; runId: string | undefined; body: unknown }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      asked.push({
        method: request.method ?? "",
        path: request.url ?? "",
        runId: request.headers["x-pier-run-id"] as string | undefined,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"),
      });
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

const RUNNER_TOKEN = "pier_rnr_the-daemons-own";

/** The daemon's side of its Runs and their processes, which run in this one, for the scripted runtime. */
async function supervisor({ answer, openMemory = ({ directory }) => fileMemory(directory) }: { answer?: { status: number; body: unknown }; openMemory?: RunSupervisorOptions["openMemory"] } = {}) {
  const runtime = heldTurns();
  const { url, asked } = await recordingServer(answer);
  const events: { runId: string; event: RunEvent }[] = [];
  const reported = changes();
  const supervising = await startRunProcesses({
    serverUrl: url,
    runnerToken: RUNNER_TOKEN,
    pierHome: home,
    cliEntry: join(home, "pier.js"),
    version: "test",
    versions: pierVersions({ serverUrl: url, runnerToken: RUNNER_TOKEN, daemon: { version: "test", sha: undefined }, server: null }),
    launch: runInThisProcess(async () => runtime.driver),
    openMemory,
    killGraceMs: 500,
    onEvent: (runId, event) => {
      if (event.kind !== "turn_began") events.push({ runId, event });
      reported.notify();
    },
  });
  cleanups.push(() => supervising.close());
  const until = (kind: RunEvent["kind"], count = 1) => reported.until(() => events.filter(({ event }) => event.kind === kind).length >= count);
  return { supervising, runtime, asked, events, until };
}

const spec = (overrides: Partial<RunSpec> = {}): RunSpec => ({
  runId: RUN_ID,
  runtime: "claude",
  handle: "scout",
  agentDir,
  taskRef: "T-42",
  repo: "app",
  ...overrides,
});

/** Where the agent does not live. */
const away = (overrides: Partial<RunSpec> = {}): RunSpec => spec({ away: true, ...overrides });

const worktree = (): string => join(home, "worktrees", "T-42", "app");

/** A conversation's or a Task's spec without the label, made in the test: the agent's directory is made for each. */
const withoutLabel = (of: "conversation" | "task"): RunSpec => {
  const { taskRef, repo: _label, ...rest } = spec();
  return of === "task" && taskRef !== undefined ? { ...rest, taskRef } : rest;
};

onThisPlatform("a Task's session with a repo label", () => {
  it("starts in the Task's worktree of the listed repository, made and recorded before the session opens", async () => {
    const { supervising, runtime, asked } = await supervisor();

    await supervising.start(spec());
    // Made and recorded before any input: the session's first turn already loads the repository's instructions.
    expect(await exists(worktree())).toBe(true);
    expect(asked).toEqual([
      { method: "PUT", path: "/api/tasks/T-42/workspaces", runId: RUN_ID, body: { repo_path: repo, path: worktree(), branch: "pier/T-42" } },
    ]);

    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(worktree());
    expect(turn.options.additionalDirectories).toEqual([agentDir]);
    expect(turn.options.env?.PIER_AGENT_DIR).toBe(agentDir);
    // The memory is the agent's: read from its own directory, named by its full path.
    expect(turn.input).toContain(`<memory-index file="${join(agentDir, "MEMORY.md")}"`);
    expect(turn.input).toMatch(/<pier-workspace>\nThe Task's label repo=app names [^\n]+: this session works in its worktree [^\n]+, on branch pier\/T-42/);
    expect(turn.input).toContain("The branch starts at the main checkout's HEAD");
    expect(turn.input).toContain(`Your own directory, with MEMORY.md, notes/ and skills/, is ${agentDir}`);
    expect(turn.input.endsWith("</pier-workspace>\n\nfix the clock")).toBe(true);
  });

  it("keeps the agent's memory and the repository's files of the same names apart", async () => {
    await mkdir(join(repo, "notes"));
    await writeFile(join(repo, "notes", "x.md"), "the project's note\n");
    await writeFile(join(repo, "MEMORY.md"), "- The project's own MEMORY.md.\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "--quiet", "-m", "project files");
    const { supervising, runtime } = await supervisor();
    await supervising.start(spec());
    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });

    const turn = await runtime.untilTurn(1);

    expect(turn.input).toContain("- The owner prefers short answers.");
    expect(turn.input).not.toContain("The project's own MEMORY.md");
    expect(await git(worktree(), "status", "--porcelain")).toBe("");
  });

  it("goes on where it began after the worktree was removed, made again at the same path and recorded, whatever the label says now", async () => {
    const first = await supervisor();
    await first.supervising.start(spec());
    await first.supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    await first.runtime.untilTurn(1);
    first.runtime.finishTurn();
    await first.until("turn_ended");
    const { event } = first.events.find((each) => each.event.kind === "turn_ended") as { event: Extract<RunEvent, { kind: "turn_ended" }> };
    await first.supervising.stop(RUN_ID, "requested");
    // The Task was closed and its clean worktree removed; then it was taken up again, with its label changed.
    expect(await first.supervising.settleWorkspace({ taskRef: "T-42", repoPath: repo, path: worktree() })).toEqual({ outcome: "removed" });
    await first.supervising.close();

    const again = await supervisor();
    await again.supervising.start(spec({ runId: NEXT_RUN_ID, resume: event.sessionId, repo: "something-else" }));
    await again.supervising.deliver(NEXT_RUN_ID, { text: "go on", urgent: true });
    const turn = await again.runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(worktree());
    expect(turn.options.resume).toBe(event.sessionId);
    expect(again.asked).toEqual([expect.objectContaining({ method: "PUT", runId: NEXT_RUN_ID, body: expect.objectContaining({ path: worktree() }) })]);
    expect(turn.input).toContain(`This session goes on in ${worktree()}. The worktree had been removed since; it was made again.`);
  });

  it("starts a new session when the one before cannot go on where it began", async () => {
    const first = await supervisor();
    await first.supervising.start(spec());
    await first.supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    await first.runtime.untilTurn(1);
    first.runtime.finishTurn();
    await first.until("turn_ended");
    const { event } = first.events.find((each) => each.event.kind === "turn_ended") as { event: Extract<RunEvent, { kind: "turn_ended" }> };
    await first.supervising.stop(RUN_ID, "requested");
    await first.supervising.settleWorkspace({ taskRef: "T-42", repoPath: repo, path: worktree() });
    await rm(repo, { recursive: true, force: true });
    await first.supervising.close();

    const again = await supervisor();
    await again.supervising.start(spec({ runId: NEXT_RUN_ID, resume: event.sessionId }));
    await again.supervising.deliver(NEXT_RUN_ID, { text: "go on", urgent: true });
    const turn = await again.runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(agentDir);
    expect(turn.options.resume).toBeUndefined();
    expect(turn.input).toContain(`This is a new session of T-42: the one before worked in ${worktree()}, and cannot go on elsewhere`);

    // Not so when it is another account's: what a new one is told is the server's to put together (T-2322).
    again.runtime.finishTurn();
    await again.until("turn_ended");
    await again.supervising.start(spec({ runId: THIRD_RUN_ID, resume: event.sessionId, resumeAccount: { name: "team-1", who: "bob" }, account: { name: "team-2", who: "alice" } }));
    expect(await again.supervising.deliver(THIRD_RUN_ID, { text: "go on", urgent: true })).toBe("refused");
    expect(again.events.filter(({ runId }) => runId === THIRD_RUN_ID)[0]?.event).toMatchObject({ kind: "start_failed", code: SESSION_NOT_CARRIED });
    expect(again.runtime.turns).toHaveLength(1);
  });

  it("is stopped, with nothing left behind, when the server ends the Run while its worktree is recorded", async () => {
    await mkdir(join(repo, ".pier"));
    await writeFile(join(repo, ".pier", "worktree-setup"), "#!/bin/sh\necho made > made-by-setup.txt\n", { mode: 0o755 });
    await git(repo, "add", ".pier");
    await git(repo, "commit", "--quiet", "-m", "setup");
    const { supervising, runtime } = await supervisor({ answer: FENCED });

    await expect(supervising.start(spec())).rejects.toThrow("The server ended the Run");

    // Never in the agent's own directory instead: the Run is over.
    expect(runtime.turns).toHaveLength(0);
    expect(await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true })).toBe("closed");
    expect(await exists(worktree())).toBe(false);
    // Once the Run's process has gone.
    await vi.waitFor(async () => expect(JSON.parse(await readFile(join(home, "active-runs.json"), "utf8"))).toEqual({ run_ids: [] }), { timeout: 10_000 });
    expect(await exists(join(home, "runs", RUN_ID))).toBe(false);
  });

  it("works in the agent's own directory, and says why, when the label names no listed repository", async () => {
    const { supervising, runtime, asked } = await supervisor();

    await supervising.start(spec({ repo: "webapp" }));
    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(agentDir);
    expect(turn.options.additionalDirectories).toBeUndefined();
    expect(turn.input).toContain(`The Task's label repo=webapp was not used, because this computer lists no repository named "webapp"`);
    expect(asked).toEqual([]);
    expect(await exists(join(home, "worktrees"))).toBe(false);
  });

  it("is left in the agent's own directory for a runtime that cannot also be given it", async () => {
    const { supervising, runtime } = await supervisor();

    await supervising.start(spec({ runtime: "antigravity" }));
    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(agentDir);
    expect(turn.input).toContain("The Task's label repo=app is not used for antigravity sessions yet");
    expect(await exists(join(home, "worktrees"))).toBe(false);
  });
});

onThisPlatform("a Task's session away from its agent's own computer", () => {
  it("starts in the Task's worktree, once the agent's memory was read from the server", async () => {
    const took: boolean[] = [];
    const { supervising, runtime } = await supervisor({
      openMemory: ({ directory }) => ({ ...fileMemory(directory), takeIn: async () => void took.push(await exists(worktree())) }),
    });

    await supervising.start(away());
    await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });

    expect((await runtime.untilTurn(1)).options.cwd).toBe(worktree());
    // Before anything was made here.
    expect(took).toEqual([false]);
  });

  it.each<[string, Partial<RunSpec>, () => Promise<unknown>, string]>([
    ["the repository was taken off the list", {}, () => writeFile(join(home, TASK_REPOS_FILE), "{}"), 'this computer lists no repository named "app"'],
    ["no worktree can be made", {}, () => rm(join(repo, ".git"), { recursive: true }), "no worktree could be made of"],
    ["the runtime starts in no worktree", { runtime: "antigravity" }, async () => undefined, "antigravity sessions do not start in a worktree"],
  ])("starts nothing, and says why, when %s", async (_name, overrides, spoil, why) => {
    await spoil();
    const { supervising, runtime } = await supervisor();

    await expect(supervising.start(away(overrides))).rejects.toThrow(`T-42 was not started here: this is not its agent's own computer, and ${why}`);

    expect(await supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true })).toBe("closed");
    expect(runtime.turns).toHaveLength(0);
    expect(await exists(worktree())).toBe(false);
  });

  it("starts nothing when the agent's memory cannot be read, and does once it can", async () => {
    let answers = false;
    const { supervising, runtime } = await supervisor({
      openMemory: ({ directory }) => ({
        ...fileMemory(directory),
        takeIn: async () => {
          if (!answers) throw new Error("git fetch: no answer");
        },
      }),
    });

    await expect(supervising.start(away())).rejects.toThrow("the agent's memory could not be read from the server (git fetch: no answer)");
    expect(await exists(worktree())).toBe(false);

    answers = true;
    await supervising.start(away({ runId: NEXT_RUN_ID }));
    await supervising.deliver(NEXT_RUN_ID, { text: "fix the clock", urgent: true });
    expect((await runtime.untilTurn(1)).options.cwd).toBe(worktree());
  });

  it("goes on as on its own computer where the Task was worked on before, though the repository is listed no more", async () => {
    await git(repo, "worktree", "add", "--quiet", "-b", "pier/T-42", worktree());
    await writeFile(join(home, TASK_REPOS_FILE), "{}");
    const { supervising, runtime } = await supervisor();

    await supervising.start(away());
    await supervising.deliver(RUN_ID, { text: "go on", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(agentDir);
    expect(turn.input).toContain("The Task's label repo=app was not used");
  });

  it("does not begin anew in the agent's directory when the worktree it worked in cannot be made again", async () => {
    const first = await supervisor();
    await first.supervising.start(away());
    await first.supervising.deliver(RUN_ID, { text: "fix the clock", urgent: true });
    await first.runtime.untilTurn(1);
    first.runtime.finishTurn();
    await first.until("turn_ended");
    const { event } = first.events.find((each) => each.event.kind === "turn_ended") as { event: Extract<RunEvent, { kind: "turn_ended" }> };
    await first.supervising.stop(RUN_ID, "requested");
    await rm(repo, { recursive: true, force: true });

    await expect(first.supervising.start(away({ runId: NEXT_RUN_ID, resume: event.sessionId }))).rejects.toThrow("could not be made again");
    expect(first.runtime.turns).toHaveLength(1);
  });
});

describe("a Run with no repo label", () => {
  it.each([
    ["a conversation's", "conversation" as const],
    ["a Task's", "task" as const],
  ])("of %s starts in the agent's own directory, as before", async (_name, of) => {
    const { supervising, runtime, asked } = await supervisor();

    await supervising.start(withoutLabel(of));
    await supervising.deliver(RUN_ID, { text: "hello", urgent: true });
    const turn = await runtime.untilTurn(1);

    expect(turn.options.cwd).toBe(agentDir);
    expect(turn.options.additionalDirectories).toBeUndefined();
    expect(turn.options.env?.PIER_AGENT_DIR).toBe(agentDir);
    expect(turn.input).not.toContain("<pier-workspace>");
    expect(asked).toEqual([]);
  });
});
