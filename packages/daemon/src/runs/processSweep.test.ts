import { execFile, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { findRunProcesses, killRunProcesses, nextPause, pidsInPsOutput } from "./processSweep.ts";

const RUN_ID = "5e000000-0000-4000-8000-0000000000a1";
const OTHER_RUN_ID = "5e000000-0000-4000-8000-0000000000a2";

const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone, as it should be.
    }
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs a shell script in its own session, outside the test's process group, the
 * way `setsid` or `nohup` take a process out of its runtime's group. Resolves
 * with the pids the script prints, one per line, once `count` have arrived.
 */
function startDetached(script: string, runId: string, count = 1, extra: NodeJS.ProcessEnv = {}): Promise<number[]> {
  const child = spawn("sh", ["-c", script], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...extra, PIER_RUN_ID: runId },
  });
  child.unref();
  return new Promise((resolve, reject) => {
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const pids = output.trim().split("\n").filter(Boolean).map(Number);
      if (pids.length >= count) {
        started.push(...pids);
        child.stdout.destroy();
        resolve(pids);
      }
    });
    child.once("error", reject);
  });
}

async function untilGone(pid: number): Promise<void> {
  // A killed child of this test stays a zombie until Node reaps it, and a zombie still answers signal 0.
  for (let waited = 0; waited < 2_000 && isAlive(pid) && (await findRunProcesses(RUN_ID)).includes(pid); waited += 20) {
    await sleep(20);
  }
}

describe("the pauses between looks at a Run's processes", () => {
  it("grow to a limit, and end when SIGKILL is due", () => {
    const looks: number[] = [];
    let pause: number | undefined;
    for (let at = 0; at < 2_000; at += pause) {
      looks.push(at);
      pause = nextPause(pause, 2_000 - at);
    }
    expect(looks).toEqual([0, 50, 150, 350, 550, 750, 950, 1_150, 1_350, 1_550, 1_750, 1_950]);
    expect(nextPause(200, 50)).toBe(50);
    // After SIGKILL they start over, with nothing left to be in time for.
    expect(nextPause(undefined, -10)).toBe(50);
  });
});

describe.runIf(process.platform === "linux" || process.platform === "darwin")("sweeping a Run's processes", () => {
  it("finds and kills a process that left its group and was orphaned, and leaves another Run's alone", async () => {
    // The shell starts a background job and exits: the job is reparented and belongs to no one the daemon knows.
    const [orphan] = await startDetached("sleep 300 >/dev/null 2>&1 & echo $!", RUN_ID);
    // Another Run's process, which mentions this Run's id only inside another variable.
    const [bystander] = await startDetached("echo $$; exec sleep 300", OTHER_RUN_ID, 1, { PARENT_PIER_RUN_ID: RUN_ID });
    expect(await findRunProcesses(RUN_ID)).toEqual([orphan]);

    const result = await killRunProcesses(RUN_ID, { graceMs: 1_000 });

    expect(result.survivors).toEqual([]);
    expect(result.killed).toContain(orphan);
    expect(await findRunProcesses(RUN_ID)).toEqual([]);
    expect(isAlive(bystander as number)).toBe(true);
    expect(await findRunProcesses(OTHER_RUN_ID)).toContain(bystander);
  });

  it("kills a process that ignores SIGTERM once the grace period is over", async () => {
    const [stubborn] = await startDetached("trap '' TERM; echo $$; while :; do sleep 1; done", RUN_ID);

    const startedAt = Date.now();
    const result = await killRunProcesses(RUN_ID, { graceMs: 300 });

    expect(result.survivors).toEqual([]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
    await untilGone(stubborn as number);
    expect(await findRunProcesses(RUN_ID)).toEqual([]);
  });

  it("kills every process of the Run, parents and children alike", async () => {
    const pids = await startDetached("sleep 300 & sleep 300 & echo $$; echo $!; wait", RUN_ID, 2);

    const result = await killRunProcesses(RUN_ID, { graceMs: 1_000 });

    expect(result.survivors).toEqual([]);
    expect(result.killed.length).toBeGreaterThanOrEqual(3);
    for (const pid of pids) expect(result.killed).toContain(pid);
  });

  it("finds nothing, and kills nothing, for a Run with no processes", async () => {
    expect(await killRunProcesses(RUN_ID)).toEqual({ killed: [], survivors: [] });
  });

  it("never counts the daemon itself, even when it was started inside a Run", async () => {
    const [sibling] = await startDetached("echo $$; exec sleep 300", RUN_ID);
    // A process sees the environment it was started with, so the daemon here is a child started inside the Run.
    const script = `import { findRunProcesses } from ${JSON.stringify(new URL("./processSweep.ts", import.meta.url).href)};
      console.log(JSON.stringify({ pid: process.pid, found: await findRunProcesses(process.env.PIER_RUN_ID) }));`;

    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, PIER_RUN_ID: RUN_ID },
    });
    const daemon = JSON.parse(stdout) as { pid: number; found: number[] };

    expect(daemon.found).toContain(sibling);
    expect(daemon.found).not.toContain(daemon.pid);
  });
});

describe("a Run id", () => {
  it("must be one before anything is scanned", async () => {
    await expect(findRunProcesses(".*")).rejects.toThrow(/not a Run id/);
    await expect(killRunProcesses("1")).rejects.toThrow(/not a Run id/);
  });
});

describe("reading ps output on macOS", () => {
  const output = [
    `  501 /usr/bin/sleep 300 TERM=xterm PIER_RUN_ID=${RUN_ID} HOME=/Users/a`,
    `  502 /bin/zsh -l HOME=/Users/a PIER_RUN_ID=${RUN_ID}`,
    `  503 node server.js PIER_RUN_ID=${OTHER_RUN_ID} HOME=/Users/a`,
    `  504 /usr/bin/true XPIER_RUN_ID=${RUN_ID}`,
    `  505 /usr/bin/true PIER_RUN_ID=${RUN_ID}-and-more`,
    `66000 /usr/bin/tail -f log PIER_RUN_ID=${RUN_ID} A=1`,
    "",
  ].join("\n");

  it("picks the processes whose environment names the Run exactly", () => {
    expect(pidsInPsOutput(output, RUN_ID)).toEqual([501, 502, 66000]);
    expect(pidsInPsOutput(output, OTHER_RUN_ID)).toEqual([503]);
  });
});
