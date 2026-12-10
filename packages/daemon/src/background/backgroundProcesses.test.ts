import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it } from "vitest";

import type { BackgroundProcessDto } from "@pier/shared/protocol";

import { BackgroundRefusal, startBackgroundProcesses, type BackgroundProcesses } from "./backgroundProcesses.ts";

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
      started = await processes.start({ name: "web", agentHandle: "keel", command: [process.execPath, "-e", SERVER], cwd: pierHome });
    } finally {
      delete process.env.PIER_RUN_ID;
      delete process.env.PIER_RUNNER_TOKEN;
    }

    await eventually(async () => (await readFile(started.log_path, "utf8").catch(() => "")).includes("pier vars:"));
    expect((await readFile(started.log_path, "utf8")).trim()).toBe("pier vars: PIER_BG_NAME");
    expect(started).toMatchObject({ name: "web", agent_handle: "keel", cwd: pierHome, log_path: join(pierHome, "bg", "keel", "web.log") });
    expect(changes.at(-1)?.map((entry) => entry.id)).toEqual([started.id]);
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["true"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "../x", agentHandle: "keel", command: ["true"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    // Another agent may use the same name.
    const other = await processes.start({ name: "web", agentHandle: "ash", command: ["sleep", "30"], cwd: pierHome });
    expect(processes.list().map((entry) => entry.agent_handle).toSorted()).toEqual(["ash", "keel"]);
    await processes.stop(other.id);
  });

  it("outlive the daemon, are known again to the next one, and stop with their whole process group", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const started = await first.start({ name: "web", agentHandle: "keel", command: [process.execPath, "-e", SERVER], cwd: pierHome });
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
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["no-such-program-pier"], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["sleep", "30"], cwd: join(pierHome, "missing") })).rejects.toThrow(
      BackgroundRefusal,
    );
    // Anything the server could not be told of is not started.
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["echo", ...Array.from({ length: 60 }, () => "x".repeat(10_000))], cwd: pierHome })).rejects.toThrow(
      BackgroundRefusal,
    );
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["echo", ...Array.from({ length: 200 }, () => "x")], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    await expect(processes.start({ name: "web", agentHandle: "keel", command: ["echo", "x".repeat(10_001)], cwd: pierHome })).rejects.toThrow(BackgroundRefusal);
    // A directory the server would refuse to hear of, or one relative to wherever the daemon runs.
    for (const cwd of ["", "."]) await expect(processes.start({ name: "web", agentHandle: "keel", command: ["sleep", "30"], cwd })).rejects.toThrow(BackgroundRefusal);
    expect(processes.list()).toEqual([]);

    // Started three times at once: one of them runs, and the name is still the agent's own.
    const together = await Promise.allSettled([1, 2, 3].map(() => processes.start({ name: "dup", agentHandle: "keel", command: ["sleep", "30"], cwd: pierHome })));
    expect(together.map((outcome) => outcome.status).toSorted()).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(together.filter((outcome) => outcome.status === "rejected").every((outcome) => outcome.reason instanceof BackgroundRefusal)).toBe(true);
    expect(processes.list().map((entry) => entry.name)).toEqual(["dup"]);
    await Promise.all(processes.list().map((entry) => processes.stop(entry.id)));

    // A command that starts a child and exits: the child is still the process, to list and to stop.
    const parent = await processes.start({ name: "left", agentHandle: "keel", command: ["sh", "-c", "sleep 60 & echo $! > left.pid; sleep 0.2"], cwd: pierHome });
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
    const started = await processes.start({ name: "web", agentHandle: "keel", command: [process.execPath, "-e", stubborn], cwd: pierHome });
    await eventually(async () => (await readFile(join(pierHome, "stubborn.pid"), "utf8").catch(() => "")) !== "");
    const child = Number(await readFile(join(pierHome, "stubborn.pid"), "utf8"));
    await sleep(200); // Until the child has set its handler.

    await processes.stop(started.id);

    await eventually(() => !alive(child));
  });

  it("are on disk once the daemon has closed, even one started just before", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const started = await first.start({ name: "web", agentHandle: "keel", command: ["sleep", "30"], cwd: pierHome });
    await first.close();

    // Read at once, as a daemon that exits right after closing would leave it.
    expect((JSON.parse(readFileSync(join(pierHome, "bg", "bg.json"), "utf8")) as { id: string }[]).map((entry) => entry.id)).toEqual([started.id]);
    expect((await registry(pierHome)).list()).toEqual([started]);
  });

  it("forget what exited, and what was recorded for a pid that is no longer the same process", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const brief = await processes.start({ name: "once", agentHandle: "keel", command: ["true"], cwd: pierHome });
    await eventually(() => processes.list().length === 0);
    expect(brief.name).toBe("once");

    // Our own pid, recorded as if a process had started at another time: not the process that was recorded.
    const impostor = { ...brief, id: "x", pid: process.pid, start_mark: "Thu Jan  1 00:00:00 1970" };
    await writeFile(join(pierHome, "bg", "bg.json"), JSON.stringify([impostor]));
    const next = await registry(pierHome);
    expect(next.list()).toEqual([]);
    await eventually(async () => (await readFile(join(pierHome, "bg", "bg.json"), "utf8")).trim() === "[]");
  });
});
