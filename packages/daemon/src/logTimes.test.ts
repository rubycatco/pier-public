import { spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { timed } from "./logTimes.ts";
import type { RunProcessConfig } from "./runs/host/hostProtocol.ts";
import { spawnRunProcess } from "./runs/host/launchRunProcess.ts";

const at = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const TIMED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-log-times-"));
});
afterEach(() => rm(home, { recursive: true, force: true }));

const logLines = async (): Promise<string[]> => (await readFile(join(home, "daemon.log"), "utf8")).split("\n").slice(0, -1);

/** Runs `node <args>` with its output added to the log, as launchd, systemd and the daemon do, or to a pipe. */
async function node(args: readonly string[], to: "log" | "pipe" = "log"): Promise<{ code: number | null; piped: string }> {
  const log = await open(join(home, "daemon.log"), "a", 0o600);
  const out = to === "log" ? log.fd : "pipe";
  const env = { PATH: process.env.PATH, HOME: home, PIER_HOME: home };
  const child = spawn(process.execPath, args, { stdio: ["ignore", out, out], env });
  let piped = "";
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => (piped += chunk.toString()));
  const code = await new Promise<number | null>((done) => child.on("close", done));
  await log.close();
  return { code, piped };
}

/** A script that logs as the daemon does. */
async function script(body: string): Promise<string> {
  const path = join(home, "script.ts");
  await writeFile(path, `import { timeLogLines } from ${JSON.stringify(at("./logTimes.ts"))};\ntimeLogLines(process.env.PIER_HOME);\n${body}`);
  return path;
}

describe("the times in the daemon's log", () => {
  it("puts the time before every line of what is written at once", () => {
    const time = new Date(Date.UTC(2026, 11, 25, 9, 5, 7, 40));
    expect(timed("one\n", time)).toBe("2026-12-25T09:05:07.040Z one\n");
    expect(timed("Error: no\n    at a\n\n    at b\n", time)).toBe(
      "2026-12-25T09:05:07.040Z Error: no\n2026-12-25T09:05:07.040Z     at a\n2026-12-25T09:05:07.040Z \n2026-12-25T09:05:07.040Z     at b\n",
    );
    expect(timed("", time)).toBe("");
  });

  it("gives an error's stack one time, and keeps the lines of processes that write at once whole", async () => {
    const path = await script(`for (let n = 0; n < 200; n += 1) console.error(\`\${process.argv[2]} \${n} failed.\`, "\\n  first\\n  second");`);
    await Promise.all(["a", "b", "c"].map((name) => node([path, name])));
    const lines = await logLines();
    expect(lines).toHaveLength(3 * 200 * 3);
    for (let n = 0; n < lines.length; n += 3) {
      const time = TIMED.exec(lines[n]!)?.[0] ?? "no time";
      expect(lines[n]!.slice(time.length)).toMatch(/^[abc] \d+ failed\. $/);
      expect(lines.slice(n + 1, n + 3)).toEqual([`${time}  first`, `${time}  second`]);
    }
  });

  it("says when a process ended on an error nothing caught, and leaves it to end as it would", async () => {
    const { code } = await node([await script(`setTimeout(() => { throw new Error("lost"); }, 1);`)]);
    expect(code).toBe(1);
    const lines = await logLines();
    expect(lines[0]).toMatch(/^\S+Z Process \d+ ends on an error nothing caught \(uncaughtException\):$/);
    expect(lines.join("\n")).toContain("Error: lost");
  });

  it("is in what the daemon writes as a service, from its first line, and not in what it prints elsewhere", async () => {
    // No runner token: the daemon refuses to start, before it has done anything.
    expect((await node([at("./main.ts"), "run"])).code).toBe(1);
    const lines = await logLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(TIMED);
    expect(lines.join("\n")).toContain("no runner token");

    const { piped } = await node([at("./main.ts"), "run"], "pipe");
    expect(piped).toMatch(/^pier daemon: This computer has no runner token/);
    expect(await logLines()).toEqual(lines);
  });

  it("is in what a Run's own process writes", async () => {
    const runId = "5e000000-0000-4000-8000-0000000000c1";
    await mkdir(join(home, "runs", runId), { recursive: true });
    const config: RunProcessConfig = {
      serverUrl: "http://127.0.0.1:1",
      runnerToken: "pier_rnr_example",
      pierHome: home,
      cliEntry: join(home, "pier.js"),
      version: "test",
      server: null,
      spec: { runId, runtime: "claude", handle: "ada", agentDir: join(home, "agents", "ada") },
      orphanLimitMs: 1,
    };
    spawnRunProcess(at("./runs/host/main.ts"), join(home, "daemon.log"))(config);
    // No daemon connects to it, so it says so and stops.
    await vi.waitFor(async () => expect((await logLines()).join("\n")).toContain(`Run ${runId}: no daemon for`), { timeout: 15_000, interval: 50 });
    for (const line of await logLines()) expect(line).toMatch(TIMED);
  });
});
