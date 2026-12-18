import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findRunProcesses, killRunProcesses } from "../runs/processSweep.ts";
import { sandboxedCommand, signalSandboxAvailable, whyNotSandboxed } from "./signalSandbox.ts";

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

describe.runIf(signalSandboxAvailable())("a Run's runtime in a sandbox of its own (T-1138, macOS)", () => {
  it("runs as the runtime's own command, with its arguments, keeping its process id", async () => {
    const command = await sandboxedCommand(directory, "claude", process.execPath);
    const { child, output } = run(command, "process.stdout.write(JSON.stringify([process.pid, ...process.argv.slice(1)]))", ["one", "two words", "it's"]);
    expect(JSON.parse(await output)).toEqual([child.pid, "one", "two words", "it's"]);
  });

  it("ends only the Run's own processes on a pkill written too wide, not another Run's, the daemon's or pier bg's", async ({ skip }) => {
    // Inside another sandbox, as in a Run, sandboxes started here keep no signal in, whatever their profile.
    if (!(await sandboxesKeepSignalsIn())) skip("sandboxes started here keep no signal in: this test runs inside another sandbox");
    // As in #pier-dogfooding:562, but the pattern matches only what this test started.
    const marker = `pier-signal-sandbox-${randomUUID()}`;
    const otherRun = pidFrom(run(await sandboxedCommand(directory, "codex", process.execPath), WAITING, [`${marker}-other-run`]).child.pid);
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
    const result = JSON.parse(await run(await sandboxedCommand(join(directory, "run"), "claude", process.execPath), tool, [String(otherRun), String(outside)]).output) as {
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
    const left = pidFrom(await run(await sandboxedCommand(directory, "claude", process.execPath), escaping, [], { ...process.env, PIER_RUN_ID: runId }).output);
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
