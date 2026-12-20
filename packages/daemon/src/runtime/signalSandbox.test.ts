import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findRunProcesses, killRunProcesses } from "../runs/processSweep.ts";
import { keptRepositories, keptRepositoryAt, sandboxedCommand, signalSandboxAvailable, whyNotSandboxed } from "./signalSandbox.ts";

/**
 * A process id the test may signal: a whole number above 1. Anything else fails the test, which never signals 0, -1
 * or 1 (its own process group, every process it may signal, launchd).
 */
function pidFrom(value: unknown): number {
  const pid = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`${JSON.stringify(value)} is not a process id`);
  return pid;
}

let directory: string;
/** Every process a test started, ended after it by its id whatever happened. */
const started: ChildProcess[] = [];
/** The ids of processes started by the ones above, reported back to the test. */
const reported: number[] = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "pier-signal-sandbox-"));
});
afterEach(async () => {
  for (const child of started.splice(0)) child.kill("SIGKILL");
  for (const pid of reported.splice(0)) {
    try {
      process.kill(pidFrom(pid), "SIGKILL");
    } catch {
      // Gone already.
    }
  }
  await rm(directory, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pidFrom(pid), 0);
    return true;
  } catch {
    return false;
  }
};

/** Starts `command ...before -e script ...args`, and returns all it printed once its output has closed. */
function run(
  command: string,
  script: string,
  args: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env,
  before: readonly string[] = [],
): { child: ChildProcess; output: Promise<string> } {
  const child = spawn(command, [...before, "-e", script, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
  started.push(child);
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()));
  return { child, output: new Promise((resolve) => child.on("close", () => resolve(output))) };
}

/** A process that waits, and ends itself after a minute should nothing end it before. */
const WAITING = "setTimeout(() => {}, 60_000)";

/** A profile of the test's own, which keeps signals in where sandboxes started here can: not inside another sandbox. */
const PROBE_PROFILE = "(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))";

/** Whether sandboxes started here keep signals in, judged with `PROBE_PROFILE` and not the one under test. */
async function sandboxesKeepSignalsIn(): Promise<boolean> {
  const target = pidFrom(run(process.execPath, WAITING).child.pid);
  const tried = `try { process.kill(${String(target)}, "SIGCONT"); process.stdout.write("sent"); } catch (error) { process.stdout.write(error.code); }`;
  return (await run("/usr/bin/sandbox-exec", tried, [], process.env, ["-p", PROBE_PROFILE, process.execPath]).output) === "EPERM";
}

/**
 * Whether a sandbox can be started here at all, judged with a fixed profile and not the one under test. Inside another
 * sandbox, as in a Run, macOS starts none whose rules differ from that one's: `sandbox_apply: Operation not permitted`.
 */
async function sandboxesStartHere(): Promise<boolean> {
  return (await run("/usr/bin/sandbox-exec", "process.stdout.write('started')", [], process.env, ["-p", "(version 1)(allow default)", process.execPath]).output) === "started";
}

describe.runIf(signalSandboxAvailable())("a Run's runtime in a sandbox of its own (T-1138, macOS)", () => {
  beforeEach(async ({ skip }) => {
    if (!(await sandboxesStartHere())) skip("no sandbox starts here: these tests run inside another sandbox, as in a Run");
  });

  it("runs as the runtime's own command, with its arguments, keeping its process id", async () => {
    const command = await sandboxedCommand({ directory, pierHome: directory }, "claude", process.execPath);
    const { child, output } = run(command, "process.stdout.write(JSON.stringify([process.pid, ...process.argv.slice(1)]))", ["one", "two words", "it's"]);
    expect(JSON.parse(await output)).toEqual([child.pid, "one", "two words", "it's"]);
  });

  it("ends only the Run's own processes on a pkill written too wide, not another Run's, the daemon's or pier bg's", async ({ skip }) => {
    // Inside another sandbox, as in a Run, sandboxes started here keep no signal in, whatever their profile.
    if (!(await sandboxesKeepSignalsIn())) skip("sandboxes started here keep no signal in: this test runs inside another sandbox");
    // As in #pier-dogfooding:562, but the pattern matches only what this test started.
    const marker = `pier-signal-sandbox-${randomUUID()}`;
    const otherRun = pidFrom(run(await sandboxedCommand({ directory, pierHome: directory }, "codex", process.execPath), WAITING, [`${marker}-other-run`]).child.pid);
    // Outside every sandbox, as the daemon and what `pier bg` starts are.
    const outside = pidFrom(run(process.execPath, WAITING, [`${marker}-bg`]).child.pid);
    await vi.waitFor(async () => expect(await pgrep(marker)).toHaveLength(2));

    await mkdir(join(directory, "run"));
    const tool = `
      const { spawn, spawnSync } = require("node:child_process");
      const own = spawn(process.execPath, ["-e", ${JSON.stringify(WAITING)}, "${marker}-own"], { stdio: "ignore" });
      const refused = (pid) => { try { process.kill(Number(pid), "SIGTERM"); return "sent"; } catch (error) { return error.code; } };
      const ps = spawnSync("/bin/ps", ["-o", "pid=", "-p", String(process.argv[1])], { encoding: "utf8" });
      setTimeout(() => {
        const pkill = spawnSync("pkill", ["-f", "${marker}"], { encoding: "utf8" });
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ own: own.pid, ownEnded: own.signalCode !== null, pkill: pkill.stderr, kill: process.argv.slice(1).map(refused), ps: ps.stdout.trim() }));
          process.exit(0);
        }, 300);
      }, 300);`;
    const result = JSON.parse(await run(await sandboxedCommand({ directory: join(directory, "run"), pierHome: directory }, "claude", process.execPath), tool, [String(otherRun), String(outside)]).output) as {
      own: number;
      ownEnded: boolean;
      pkill: string;
      kill: string[];
      ps: string;
    };
    reported.push(pidFrom(result.own));

    expect(result.ownEnded).toBe(true);
    expect(result.pkill).toContain("Operation not permitted");
    expect(result.kill).toEqual(["EPERM", "EPERM"]);
    // `ps` still sees them: it runs outside the sandbox, and signals nothing.
    expect(result.ps).toBe(String(otherRun));
    expect(alive(otherRun)).toBe(true);
    expect(alive(outside)).toBe(true);
  });

  it("leaves what a Run left behind to the daemon's sweep, which still finds and ends it from outside", async () => {
    const runId = randomUUID();
    // The runtime starts a process that leaves its group, and goes.
    const escaping = `
      const { spawn } = require("node:child_process");
      const left = spawn(process.execPath, ["-e", ${JSON.stringify(WAITING)}], { detached: true, stdio: "ignore" });
      left.unref();
      process.stdout.write(String(left.pid));
      process.exit(1);`;
    const left = pidFrom(await run(await sandboxedCommand({ directory, pierHome: directory }, "claude", process.execPath), escaping, [], { ...process.env, PIER_RUN_ID: runId }).output);
    reported.push(left);
    expect(alive(left)).toBe(true);

    await vi.waitFor(async () => expect(await findRunProcesses(runId)).toEqual([left]));
    await killRunProcesses(runId, { graceMs: 500 });
    await vi.waitFor(() => expect(alive(left)).toBe(false));
  });
});

/** The ids of processes whose command line has `pattern`: only the test's own, with a pattern of its own. */
async function pgrep(pattern: string): Promise<number[]> {
  const child = spawn("/usr/bin/pgrep", ["-f", pattern], { stdio: ["ignore", "pipe", "ignore"] });
  let text = "";
  child.stdout.on("data", (chunk: Buffer) => (text += chunk.toString()));
  await new Promise((resolve) => child.on("close", resolve));
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map(Number);
}

/** The machine owner's settings, as Claude Code finds them: in a home of the test's own. */
const env = (): Record<string, string | null> => ({ HOME: directory, CLAUDE_CONFIG_DIR: null, OAR_CODEX_SANDBOX: null });
/** A Claude Code settings file that turns its own sandbox on. */
async function turnOn(path: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ sandbox: { enabled: true } }));
}

describe("whether a Run's runtime is put in a sandbox of Pier's (T-1138)", () => {

  it("puts Claude Code in one, unless its owner turned its own sandbox on, for the user or the project", async () => {
    const project = join(directory, "project");
    await mkdir(join(project, ".claude"), { recursive: true });
    expect(await whyNotSandboxed("claude", project, env())).toBeUndefined();
    // A file Claude Code could not read either.
    await writeFile(join(project, ".claude", "settings.json"), "{");
    expect(await whyNotSandboxed("claude", project, env())).toBeUndefined();

    await turnOn(join(project, ".claude", "settings.local.json"));
    expect(await whyNotSandboxed("claude", project, env())).toBe(`${join(project, ".claude", "settings.local.json")} turns Claude Code's own sandbox on`);
    await turnOn(join(directory, ".claude", "settings.json"));
    expect(await whyNotSandboxed("claude", project, env())).toBe(`${join(directory, ".claude", "settings.json")} turns Claude Code's own sandbox on`);
  });

  it("puts Codex in one, unless OAR_CODEX_SANDBOX sets its own sandbox", async () => {
    expect(await whyNotSandboxed("codex", directory, env())).toBeUndefined();
    expect(await whyNotSandboxed("codex", directory, { ...env(), OAR_CODEX_SANDBOX: "danger-full-access" })).toBeUndefined();
    expect(await whyNotSandboxed("codex", directory, { ...env(), OAR_CODEX_SANDBOX: "workspace-write" })).toBe(
      "OAR_CODEX_SANDBOX sets Codex's own sandbox (workspace-write)",
    );
  });

  it("puts no other runtime in one: none has been run in it", async () => {
    expect(await whyNotSandboxed("pi", directory, env())).toBe("Pier puts only claude and codex in a sandbox");
  });
});

/** git as the tests run it: none of the machine's settings, and a name to commit as. */
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "ada",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "ada",
  GIT_COMMITTER_EMAIL: "ada@example.com",
};

/** Runs `script` with `sh` in `cwd`, through `wrapper` when given, and says how it ended with all it printed. */
function shell(script: string, cwd: string, wrapper?: string): Promise<{ code: number | null; output: string }> {
  const child = spawn(wrapper ?? "/bin/sh", ["-c", script], { cwd, env: GIT_ENV, stdio: ["ignore", "pipe", "pipe"] });
  started.push(child);
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, output })));
}

/** `script` outside every sandbox, which must succeed: what the test sets up and looks at. */
async function unsandboxed(script: string, cwd: string): Promise<string> {
  const { code, output } = await shell(script, cwd);
  if (code !== 0) throw new Error(`${script} failed: ${output}`);
  return output;
}

/**
 * A repository with two commits on `main`, pushed to a remote, and a Task's worktree of it where `pier task workspace`
 * makes one, under a pierHome of the test's own. In a directory whose name has a space and a quote.
 */
async function repositoryWithTask(): Promise<{ checkout: string; worktree: string; pierHome: string }> {
  // Not a real path, as macOS's temporary directory is not: the sandbox goes by real ones.
  const root = await mkdtemp(join(directory, "it's a repo "));
  const checkout = join(root, "main checkout");
  const pierHome = join(root, "pier home");
  const worktree = join(pierHome, "worktrees", "T-1", "main checkout");
  await unsandboxed(`git init -q --bare -b main remote.git && git init -q -b main "main checkout"`, root);
  await unsandboxed(
    `echo one > tracked.txt && git add . && git commit -qm one && echo two > second.txt && git add . && git commit -qm two && ` +
      `git remote add origin "${join(root, "remote.git")}" && git push -q -u origin main && git worktree add -q -b pier/T-1 "${worktree}" origin/main`,
    checkout,
  );
  return { checkout, worktree, pierHome };
}

/** A shell in the sandbox a Run with `pierHome` starts its runtime in. */
const sandboxedShell = (pierHome: string): Promise<string> => sandboxedCommand({ directory, pierHome }, "claude", "/bin/sh");

describe.runIf(signalSandboxAvailable())("a main checkout kept as it is from a Run's runtime (T-1183, macOS)", () => {
  beforeEach(async ({ skip }) => {
    if (!(await sandboxesStartHere())) skip("no sandbox starts here: these tests run inside another sandbox, as in a Run");
  });

  it("refuses to change the main checkout's files, HEAD, index or branch, and still reads and fetches it", async () => {
    const { checkout, pierHome } = await repositoryWithTask();
    const sh = await sandboxedShell(pierHome);
    const tip = await unsandboxed("git rev-parse main", checkout);

    for (const script of ["echo changed > tracked.txt", "touch new.txt", "rm second.txt", "mkdir new", "git checkout -q -b other", "git switch -q --detach HEAD~1", "git commit -q --allow-empty -m empty"]) {
      const { code, output } = await shell(script, checkout, sh);
      expect(code, script).not.toBe(0);
      expect(output, script).toContain("Operation not permitted");
    }
    // Moves a branch HEAD is on but no file: refused where HEAD's log is appended to, before the branch moves.
    const reset = await shell("git reset -q --soft HEAD~1", checkout, sh);
    expect(reset.code).not.toBe(0);
    expect(reset.output).toContain("logs/HEAD");

    expect(await unsandboxed("git rev-parse main && git status --porcelain && git diff --cached --name-only && cat tracked.txt && ls", checkout)).toBe(`${tip}one\nsecond.txt\ntracked.txt\n`);
    expect(await shell("git status --short && git log -1 --format=%s && git fetch -q origin", checkout, sh)).toEqual({ code: 0, output: "two\n" });
  });

  it("keeps the HEAD and index of a checkout whose git directory is elsewhere, and its files where core.worktree says", async () => {
    const root = await mkdtemp(join(directory, "apart "));
    const pierHome = join(root, "pier home");
    await unsandboxed(
      `git init -q -b main --separate-git-dir meta work && echo one > work/tracked.txt && git -C work add . && git -C work commit -qm one && ` +
        `git -C work worktree add -q "${join(pierHome, "worktrees", "T-1", "work")}" -b pier/T-1`,
      root,
    );
    const refused = await shell("git checkout -q -b other", join(root, "work"), await sandboxedShell(pierHome));
    expect(refused.code).not.toBe(0);
    expect(refused.output).toContain("Operation not permitted");

    await unsandboxed("git --git-dir meta config core.worktree ../work", root);
    const written = await shell("echo changed > tracked.txt", join(root, "work"), await sandboxedShell(pierHome));
    expect(written.output).toContain("Operation not permitted");
    expect(await unsandboxed("git -C work branch --list other && cat work/tracked.txt", root)).toBe("one\n");
  });

  it("refuses git stash in a Task's worktree and leaves its changes where they were, a stash there before included", async () => {
    const { worktree, pierHome } = await repositoryWithTask();
    const sh = await sandboxedShell(pierHome);
    // One made before, outside the sandbox: another session's.
    await unsandboxed("echo theirs > theirs.txt && git add theirs.txt && git stash -q", worktree);
    await unsandboxed("echo mine > tracked.txt && echo new > untracked.txt && echo staged > staged.txt && git add staged.txt", worktree);

    for (const script of ["git stash", "git stash -u", "git stash push tracked.txt", "git stash drop", "git stash clear"]) {
      expect((await shell(script, worktree, sh)).code, script).not.toBe(0);
    }
    expect(await unsandboxed("git stash list | wc -l | tr -d ' ' && cat tracked.txt untracked.txt staged.txt && git diff --cached --name-only", worktree)).toBe(
      "1\nmine\nnew\nstaged\nstaged.txt\n",
    );

    // `git stash pop` puts the stash in the files, then fails to drop it: run again, it would put it there twice.
    expect((await shell("git stash pop", worktree, sh)).code).not.toBe(0);
    expect(await unsandboxed("git stash list | wc -l | tr -d ' ' && cat tracked.txt theirs.txt", worktree)).toBe("1\nmine\ntheirs\n");
  });

  it("lets a Task's worktree commit, fetch, rebase, push, collect garbage and make worktrees as before", async () => {
    const { checkout, worktree, pierHome } = await repositoryWithTask();
    const sh = await sandboxedShell(pierHome);
    await unsandboxed("echo upstream > upstream.txt && git add . && git commit -qm upstream && git push -q origin main", checkout);

    const work = await shell(
      "echo mine > mine.txt && git add . && git commit -qm mine && git fetch -q origin && git rebase -q origin/main && " +
        "git push -q -u origin pier/T-1 && git gc -q && git worktree add -q ../T-2 -b pier/T-2 origin/main && git worktree remove ../T-2",
      worktree,
      sh,
    );
    expect(work).toEqual({ code: 0, output: "" });
    expect(await unsandboxed("git log --format=%s -3 && git config branch.pier/T-1.remote", worktree)).toBe("mine\nupstream\ntwo\norigin\n");
  });
});

describe("the repositories whose main checkout a Run's runtime may not change (T-1183)", () => {
  it("are those with a Task worktree under pierHome, each once, by real paths, without what is not one or is gone", async () => {
    const { checkout, pierHome } = await repositoryWithTask();
    await unsandboxed(`git worktree add -q -b pier/T-2 "${join(pierHome, "worktrees", "T-2", "main checkout")}" origin/main`, checkout);
    // Bare repositories, as some keep with all their checkouts as worktrees: one named `.git`, with a worktree beside it.
    const bare = join(pierHome, "..", "bare.git");
    await unsandboxed(`git clone -q --bare "${checkout}" "${bare}" && git -C "${bare}" worktree add -q "${join(pierHome, "worktrees", "T-3", "bare")}" main`, checkout);
    const bareInDotGit = join(pierHome, "..", "kept bare", ".git");
    await unsandboxed(
      `git clone -q --bare "${checkout}" "${bareInDotGit}" && git -C "${bareInDotGit}" worktree add -q ../main main && ` +
        `git -C "${bareInDotGit}" worktree add -q "${join(pierHome, "worktrees", "T-7", "kept bare")}" -b pier/T-7 main`,
      checkout,
    );
    // Checkouts whose git directory is elsewhere: one found by `core.worktree`, one git records nowhere.
    for (const [name, task] of [["apart", "T-8"], ["pointed", "T-9"]] as const) {
      const at = join(pierHome, "..", name);
      await unsandboxed(
        `git init -q -b main --separate-git-dir "${at}/meta" "${at}/work" && git -C "${at}/work" commit -q --allow-empty -m one && ` +
          `git -C "${at}/work" worktree add -q "${join(pierHome, "worktrees", task, name)}" -b pier/${task}`,
        checkout,
      );
    }
    await unsandboxed(`git --git-dir "${join(pierHome, "..", "pointed", "meta")}" config core.worktree ../work`, checkout);
    // A clone that is no worktree; a worktree whose repository went; a Task's directory being removed; a stray file.
    await unsandboxed(`git clone -q "${checkout}" "${join(pierHome, "worktrees", "T-4", "clone")}"`, checkout);
    await mkdir(join(pierHome, "worktrees", "T-5", "gone"), { recursive: true });
    await writeFile(join(pierHome, "worktrees", "T-5", "gone", ".git"), `gitdir: ${join(pierHome, "nowhere", ".git", "worktrees", "gone")}\n`);
    await mkdir(join(pierHome, "worktrees", "T-6"));
    await writeFile(join(pierHome, "worktrees", "notes.txt"), "");

    // Through a symbolic link, as /tmp is one on macOS: the paths found are the real ones, which the sandbox goes by.
    const linked = join(directory, "linked home");
    await unsandboxed(`ln -s "${pierHome}" "${linked}"`, directory);
    const real = await realpath(checkout);
    const root = await realpath(join(pierHome, ".."));
    expect(await keptRepositories(linked)).toEqual([
      { gitDir: join(root, "apart", "meta"), bare: false },
      { gitDir: await realpath(bare), bare: true },
      { gitDir: await realpath(bareInDotGit), bare: true },
      { gitDir: join(real, ".git"), bare: false, checkout: real },
      { gitDir: join(root, "pointed", "meta"), bare: false, checkout: join(root, "pointed", "work") },
    ]);
  });

  it("are none where there is no Task worktree", async () => {
    expect(await keptRepositories(join(directory, "no such home"))).toEqual([]);
  });

  it("include one read from a single Task worktree, as found among all, and none from a path elsewhere (T-1258)", async () => {
    const { checkout, worktree, pierHome } = await repositoryWithTask();
    const [found] = await keptRepositories(pierHome);
    expect(found).toBeDefined();

    expect(await keptRepositoryAt(pierHome, worktree)).toEqual(found);
    // The main checkout itself, a Task's directory, a clone in a Task's place, a path that is not there.
    await unsandboxed(`git clone -q "${checkout}" "${join(pierHome, "worktrees", "T-4", "clone")}"`, checkout);
    for (const path of [checkout, join(pierHome, "worktrees", "T-1"), join(pierHome, "worktrees", "T-4", "clone"), join(pierHome, "worktrees", "T-9", "gone")]) {
      expect(await keptRepositoryAt(pierHome, path)).toBeUndefined();
    }
  });
});
