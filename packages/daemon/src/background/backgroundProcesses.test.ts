import { readFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import { BACKGROUND_ENDED_KEPT_MS, type BackgroundEndedDto, type BackgroundProcessDto } from "@pier/shared/protocol";

import { BackgroundRefusal, startBackgroundProcesses, type BackgroundProcesses } from "./backgroundProcesses.ts";

/** The Runs that start the processes, in two conversations. */
const RUN = "5e000000-0000-4000-8000-00000000000a";
const OTHER_RUN = "5e000000-0000-4000-8000-00000000000b";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function eventually(holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100 && !(await holds()); attempt += 1) await sleep(50);
  expect(await holds()).toBe(true);
}

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pier-bg-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function registry(pierHome: string, changes: BackgroundProcessDto[][] = []): Promise<BackgroundProcesses> {
  const processes = await startBackgroundProcesses({ pierHome, onChange: (list) => changes.push(list), graceMs: 500, pollMs: 50 });
  cleanups.push(async () => {
    for (const entry of processes.list()) await processes.stop(entry.id);
    await processes.close();
  });
  return processes;
}

/** Prints its environment's PIER_ names, starts a grandchild that writes its pid, and stays up. */
const SERVER = `
const { spawn } = require("node:child_process");
console.log("pier vars:", Object.keys(process.env).filter((name) => name.startsWith("PIER_")).join(","));
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync("grandchild.pid", String(child.pid));
setInterval(() => {}, 1000);
`;

describe("background processes", () => {
  it("run without Pier's variables, log to a file, and are refused a name the agent already uses", async () => {
    const pierHome = await home();
    const changes: BackgroundProcessDto[][] = [];
    const processes = await registry(pierHome, changes);
    process.env.PIER_RUN_ID = "5e000000-0000-4000-8000-000000000001";
    process.env.PIER_RUNNER_TOKEN = "pier_rnr_secret";
    let started: BackgroundProcessDto;
    try {
      started = await processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: [process.execPath, "-e", SERVER], cwd: pierHome });
    } finally {
      delete process.env.PIER_RUN_ID;
      delete process.env.PIER_RUNNER_TOKEN;
    }

    await eventually(async () => (await readFile(started.log_path, "utf8").catch(() => "")).includes("pier vars:"));
    expect((await readFile(started.log_path, "utf8")).trim()).toBe("pier vars: PIER_BG_NAME");
    expect(started).toMatchObject({ name: "web", agent_handle: "keel", cwd: pierHome, log_path: join(pierHome, "bg", "keel", "web.log") });
    expect(changes.at(-1)?.map((entry) => entry.id)).toEqual([started.id]);
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["true"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "../x", agentHandle: "keel", runId: RUN, command: ["true"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    // Another agent may use the same name.
    const other = await processes.start({ name: "web", agentHandle: "ash", runId: RUN, command: ["sleep", "30"], cwd: pierHome });
    expect(processes.list().map((entry) => entry.agent_handle).toSorted()).toEqual(["ash", "keel"]);
    await processes.stop(other.id);
  });

  it("outlive the daemon, are known again to the next one, and stop with their whole process group", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const started = await first.start({ name: "web", agentHandle: "keel", runId: RUN, command: [process.execPath, "-e", SERVER], cwd: pierHome });
    await eventually(async () => (await readFile(join(pierHome, "grandchild.pid"), "utf8").catch(() => "")) !== "");
    const grandchild = Number(await readFile(join(pierHome, "grandchild.pid"), "utf8"));
    await first.close();

    const changes: BackgroundProcessDto[][] = [];
    const second = await registry(pierHome, changes);
    expect(second.list()).toEqual([started]);
    expect(await second.stop(started.id)).toBe(true);

    await eventually(() => !alive(started.pid) && !alive(grandchild));
    expect(second.list()).toEqual([]);
    expect(changes.at(-1)).toEqual([]);
    expect(await second.stop(started.id)).toBe(false);
  });

  it("refuse a command that cannot start, and kill a group whose leader leaves a stubborn child behind", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["no-such-program-pier"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["sleep", "30"], cwd: join(pierHome, "missing") })).rejects.toThrow(
      BackgroundRefusal,
    );
    // Anything the server could not be told of is not started.
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["echo", ...Array.from({ length: 60 }, () => "x".repeat(10_000))], cwd: pierHome })).rejects.toThrow(
      BackgroundRefusal,
    );
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["echo", ...Array.from({ length: 200 }, () => "x")], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["echo", "x".repeat(10_001)], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    // A directory the server would refuse to hear of, or one relative to wherever the daemon runs.
    for (const cwd of ["", "."]) await expect(processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["sleep", "30"], cwd })).rejects.toThrow(BackgroundRefusal);
    expect(processes.list()).toEqual([]);

    // Started three times at once: one of them runs, and the name is still the agent's own.
    const together = await Promise.allSettled([1, 2, 3].map(() => processes.start({ name: "dup", agentHandle: "keel", runId: RUN, command: ["sleep", "30"], cwd: pierHome })));
    expect(together.map((outcome) => outcome.status).toSorted()).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(together.filter((outcome) => outcome.status === "rejected").every((outcome) => outcome.reason instanceof BackgroundRefusal)).toBe(true);
    expect(processes.list().map((entry) => entry.name)).toEqual(["dup"]);
    await Promise.all(processes.list().map((entry) => processes.stop(entry.id)));

    // A command that starts a child and exits: the child is still the process, to list and to stop.
    const parent = await processes.start({ name: "left", agentHandle: "keel", runId: RUN, command: ["sh", "-c", "sleep 60 & echo $! > left.pid; sleep 0.2"], cwd: pierHome });
    await eventually(async () => (await readFile(join(pierHome, "left.pid"), "utf8").catch(() => "")) !== "");
    const leftChild = Number(await readFile(join(pierHome, "left.pid"), "utf8"));
    await eventually(() => !alive(parent.pid));
    await sleep(200); // Several polls.
    expect(processes.list().map((entry) => entry.id)).toEqual([parent.id]);
    expect(await processes.stop(parent.id)).toBe(true);
    await eventually(() => !alive(leftChild));

    // The leader ends on SIGTERM; its child ignores SIGTERM.
    const stubborn = `
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
require("node:fs").writeFileSync("stubborn.pid", String(child.pid));
setInterval(() => {}, 1000);
`;
    const started = await processes.start({ name: "web", agentHandle: "keel", runId: RUN, command: [process.execPath, "-e", stubborn], cwd: pierHome });
    await eventually(async () => (await readFile(join(pierHome, "stubborn.pid"), "utf8").catch(() => "")) !== "");
    const child = Number(await readFile(join(pierHome, "stubborn.pid"), "utf8"));
    await sleep(200); // Until the child has set its handler.

    await processes.stop(started.id);

    await eventually(() => !alive(child));
  });

  it("are on disk once the daemon has closed, even one started just before", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const started = await first.start({ name: "web", agentHandle: "keel", runId: RUN, command: ["sleep", "30"], cwd: pierHome });
    await first.close();

    // Read at once, as a daemon that exits right after closing would leave it.
    expect((JSON.parse(readFileSync(join(pierHome, "bg", "bg.json"), "utf8")) as { id: string }[]).map((entry) => entry.id)).toEqual([started.id]);
    expect((await registry(pierHome)).list()).toEqual([started]);
  });

  it("no longer list what exited, or what was recorded for a pid that is no longer the same process", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const brief = await processes.start({ name: "once", agentHandle: "keel", runId: RUN, command: ["true"], cwd: pierHome });
    await eventually(() => processes.list().length === 0);
    await processes.close();
    expect(brief.name).toBe("once");

    // Our own pid, recorded as if a process had started at another time: not the process that was recorded.
    const impostor = { ...brief, id: "x", pid: process.pid, start_mark: "Thu Jan  1 00:00:00 1970" };
    await writeFile(join(pierHome, "bg", "bg.json"), JSON.stringify([impostor]));
    const next = await registry(pierHome);
    expect(next.list()).toEqual([]);
    // It ended while no daemon looked: neither when nor how is known, and neither is made up.
    expect(next.ended()).toEqual([
      { id: "x", name: "once", agent_handle: "keel", run_id: RUN, started_at: brief.started_at, outcome: "unknown", exit_code: null, signal: null, ended_at: null },
    ]);
  });
});

const endOf = ({ name, outcome, exit_code, signal }: BackgroundEndedDto) => ({ name, outcome, exit_code, signal });
const keel = (name: string, command: readonly string[], cwd: string, runId = RUN) => ({ name, agentHandle: "keel", runId, command, cwd });
const say = (text: string) => ["sh", "-c", `echo ${text}`];

describe("background processes that ended", () => {
  it("keep the exit code of a command that is over before its start is recorded", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    for (let round = 0; round < 10; round += 1) {
      await processes.start(keel(`good-${round}`, ["true"], pierHome));
      await processes.start(keel(`bad-${round}`, ["false"], pierHome));
    }
    await eventually(() => processes.ended().length === 20);
    expect(processes.ended().map(endOf).toSorted((a, b) => a.name.localeCompare(b.name))).toEqual(
      ["bad", "good"].flatMap((name) =>
        Array.from({ length: 10 }, (_, round) => ({ name: `${name}-${round}`, outcome: "exited", exit_code: name === "good" ? 0 : 1, signal: null })),
      ),
    );
  });

  it("say how each ended: by itself, by a signal, or stopped, however its command takes being stopped", async () => {
    const pierHome = await home();
    const snapshots: BackgroundEndedDto[][] = [];
    const processes = await startBackgroundProcesses({ pierHome, onChange: (_running, ended) => snapshots.push(ended), graceMs: 500, pollMs: 50 });
    cleanups.push(() => processes.close());
    await processes.start(keel("fails", ["sh", "-c", "sleep 0.1; exit 7"], pierHome));
    await processes.start(keel("killed", ["sh", "-c", "kill -9 $$"], pierHome));
    const stopped = await processes.start(keel("stopped", ["sleep", "30"], pierHome));
    // Takes SIGTERM as a request to end well: it was still stopped, and did not finish.
    const polite = await processes.start(keel("polite", ["sh", "-c", "trap 'exit 0' TERM; echo up; while :; do sleep 0.05; done"], pierHome));
    await eventually(async () => (await readFile(polite.log_path, "utf8")).includes("up"));
    await Promise.all([processes.stop(stopped.id), processes.stop(polite.id)]);
    await eventually(() => processes.ended().length === 4);

    expect(processes.ended().map(endOf).toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "fails", outcome: "exited", exit_code: 7, signal: null },
      { name: "killed", outcome: "exited", exit_code: null, signal: "SIGKILL" },
      { name: "polite", outcome: "stopped", exit_code: null, signal: null },
      { name: "stopped", outcome: "stopped", exit_code: null, signal: null },
    ]);
    expect(snapshots.at(-1)).toEqual(processes.ended());
    for (const { started_at, ended_at } of processes.ended()) expect(Date.parse(ended_at ?? "")).toBeGreaterThanOrEqual(Date.parse(started_at));
  });

  it("keep their exit code when a busy daemon looks for them before it hears of their exit", async () => {
    const pierHome = await home();
    const processes = await startBackgroundProcesses({ pierHome, onChange: () => undefined, pollMs: 10 });
    cleanups.push(() => processes.close());
    await processes.start(keel("fails", ["sh", "-c", "sleep 0.2; exit 7"], pierHome));
    // Nothing else runs meanwhile; then timers, such as the one that looks, come before news of children.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600);
    await eventually(() => processes.ended().length === 1);
    expect(processes.ended().map(endOf)).toEqual([{ name: "fails", outcome: "exited", exit_code: 7, signal: null }]);
  });

  it("take the command's exit code, once what it left running is gone too", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    await processes.start(keel("parent", ["sh", "-c", "sleep 0.6 & exit 3"], pierHome));
    await sleep(200);
    expect(processes.list()).toHaveLength(1);
    expect(processes.ended()).toEqual([]);
    await eventually(() => processes.list().length === 0);
    expect(processes.ended().map(endOf)).toEqual([{ name: "parent", outcome: "exited", exit_code: 3, signal: null }]);
  });

  it("are known to the next daemon, which does not make up the exit code of one it did not start", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    await first.start(keel("done", ["true"], pierHome));
    await eventually(() => first.ended().length === 1);
    await first.start(keel("long", ["sleep", "0.8"], pierHome));
    await first.close();

    const second = await registry(pierHome);
    expect(second.ended()).toEqual(first.ended());
    expect(second.list().map((entry) => entry.name)).toEqual(["long"]);
    await eventually(() => second.list().length === 0);
    const long = second.ended().find((entry) => entry.name === "long");
    expect(long).toMatchObject({ outcome: "unknown", exit_code: null, signal: null });
    // When it ended was seen, so how long it took is known.
    expect(long?.ended_at).not.toBeNull();
  });

  it("are dropped after a day, and are nobody's when a daemon that named no Run started them", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    await first.start(keel("old", ["true"], pierHome));
    await first.start(keel("new", ["true"], pierHome));
    await eventually(() => first.ended().length === 2);
    await first.close();
    const file = join(pierHome, "bg", "bg.json");
    const [old, fresh] = JSON.parse(await readFile(file, "utf8")) as [{ end: object }, { end: object }];
    const dayAgo = new Date(Date.now() - BACKGROUND_ENDED_KEPT_MS - 1_000).toISOString();
    const { run_id: _run, end: _end, ...older } = fresh as unknown as Record<string, unknown>;
    await writeFile(file, JSON.stringify([{ ...old, end: { ...old.end, ended_at: dayAgo } }, fresh, { ...older, id: "older", name: "older", start_mark: "never" }]));

    const second = await registry(pierHome);
    expect(second.list()).toEqual([]);
    expect(second.ended().map((entry) => entry.name)).toEqual(["new"]);
  });
});

describe("a background process's output", () => {
  it("is the end of its log, while it runs and after", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const { id, log_path } = await processes.start(keel("build", ["sh", "-c", "echo one; echo two; sleep 0.5; echo three"], pierHome));
    await eventually(async () => (await readFile(log_path, "utf8")).includes("two"));
    expect(await processes.output(id, 1)).toEqual({ lines: ["two"], truncated: true });
    await eventually(() => processes.list().length === 0);
    expect(await processes.output(id, 200)).toEqual({ lines: ["one", "two", "three"], truncated: false });
    expect(await processes.output("no-such-process", 200)).toBeNull();
  });

  it("is never that of a later process of the same name, started in another conversation", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const first = await processes.start(keel("deploy", say("first"), pierHome));
    await eventually(() => processes.ended().length === 1);

    // Asked again and again while the second starts: each answer is the first's own output, or none.
    const answers = new Set<string>();
    const asking = new AbortController();
    const asks = (async () => {
      while (!asking.signal.aborted) {
        answers.add(JSON.stringify(await processes.output(first.id, 200)));
        await sleep(1); // An answer of null takes no I/O: without this nothing else would get a turn.
      }
    })();
    const second = await processes.start(keel("deploy", ["sh", "-c", "echo second; sleep 30"], pierHome, OTHER_RUN));
    await eventually(async () => (await processes.output(second.id, 200))?.lines[0] === "second");
    asking.abort();
    await asks;
    expect([...answers].filter((answer) => answer !== "null" && answer !== JSON.stringify({ lines: ["first"], truncated: false }))).toEqual([]);

    expect(second.log_path).toBe(first.log_path);
    expect(await processes.output(first.id, 200)).toBeNull();
    expect(processes.ended()).toEqual([]);
    expect(processes.list().map((entry) => entry.run_id)).toEqual([OTHER_RUN]);
  });

  it("stays that of the last process when the next of its name cannot start", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const first = await processes.start(keel("deploy", say("first"), pierHome));
    await eventually(() => processes.ended().length === 1);
    const before = processes.ended();

    await expect(processes.start(keel("deploy", ["no-such-program-pier"], pierHome, OTHER_RUN))).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start(keel("deploy", say("second"), join(pierHome, "missing"), OTHER_RUN))).rejects.toThrow(BackgroundRefusal);

    expect(processes.ended()).toEqual(before);
    expect(await processes.output(first.id, 200)).toEqual({ lines: ["first"], truncated: false });
    expect(await readdir(join(pierHome, "bg", "keel"))).toEqual(["deploy.log"]);
  });

  it("is not read from a log another process took before the daemon could record it", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const started = await first.start(keel("deploy", say("first"), pierHome));
    await eventually(() => first.ended().length === 1);
    await first.close();
    const stale = await readFile(join(pierHome, "bg", "bg.json"), "utf8");
    const second = await registry(pierHome);
    await second.start(keel("deploy", say("second"), pierHome, OTHER_RUN));
    await eventually(() => second.ended().length === 1);
    await second.close();
    // As a daemon that died right after the new log took the old one's place leaves it.
    await writeFile(join(pierHome, "bg", "bg.json"), stale);

    const third = await registry(pierHome);
    expect(third.ended().map((entry) => entry.id)).toEqual([started.id]);
    expect(await third.output(started.id, 200)).toBeNull();
  });
});
