/** `pier bg --wake`: a process whose end is to wake the agent that started it (T-1712). */

import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { BACKGROUND_WAKES_LIMITS, type BackgroundWakeDto, type BackgroundWakeGrant, type DaemonFrame } from "@pier/shared/protocol";

import { BackgroundRefusal, startBackgroundProcesses, type BackgroundOptions, type BackgroundProcesses } from "./backgroundProcesses.ts";
import { createWakeReports, firstBatch } from "./wakeReports.ts";

/** What the daemon writes of its state, in order; `hold` keeps the writes from ending, so that more of them queue. */
const disk = vi.hoisted(() => ({ states: [] as string[], hold: undefined as Promise<void> | undefined }));
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const write: typeof actual.writeFile = async (file, data, options) => {
    if (typeof file === "string" && typeof data === "string" && file.includes("bg.json.")) {
      disk.states.push(data);
      await disk.hold;
    }
    return actual.writeFile(file, data, options);
  };
  return { ...actual, writeFile: write };
});

const RUN = "5e000000-0000-4000-8000-00000000000a";
const GRANT: BackgroundWakeGrant = { wake_depth: 3, set_seq: 17 };

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function eventually(holds: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200 && !(await holds()); attempt += 1) await sleep(50);
  expect(await holds()).toBe(true);
}

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pier-bg-wake-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function registry(pierHome: string, options: Partial<BackgroundOptions> = {}): Promise<BackgroundProcesses> {
  const processes = await startBackgroundProcesses({ pierHome, onChange: () => {}, graceMs: 500, pollMs: 50, grantWake: () => Promise.resolve(GRANT), ...options });
  cleanups.push(async () => {
    for (const entry of processes.list()) await processes.stop(entry.id);
    await processes.close();
  });
  return processes;
}

const startIn = (processes: BackgroundProcesses, cwd: string, script: string, wake: string | null = "look at the log", name = "check") =>
  processes.start({ name, agentHandle: "keel", runId: RUN, command: ["sh", "-c", script], cwd, ...(wake === null ? {} : { wake }) });
const onDisk = async (pierHome: string) => JSON.parse(await readFile(join(pierHome, "bg", "bg.json"), "utf8")) as Record<string, unknown>[];

describe("a process started with a wake", () => {
  it("owes it once its command ended by itself, with its code or signal, what it was for and where its log is", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    for (const [name, script, end] of [
      ["good", "echo fine", { outcome: "exited", exit_code: 0, signal: null }],
      ["bad", "exit 7", { outcome: "exited", exit_code: 7, signal: null }],
      ["killed", "kill -9 $$", { outcome: "exited", exit_code: null, signal: "SIGKILL" }],
    ] as const) {
      const started = await startIn(processes, pierHome, script, `see how ${name} went`, name);
      // Also when it is over by the time it is answered: that it will wake is what the answer says.
      expect(started.wake).toEqual(GRANT);
      await eventually(() => processes.owed().some(({ id }) => id === started.id));
      expect(processes.owed().find(({ id }) => id === started.id)).toEqual({
        id: started.id, name, agent_handle: "keel", run_id: RUN, started_at: started.started_at, ended_at: expect.any(String) as string,
        ...end, ...GRANT, reason: `see how ${name} went`, log_path: started.log_path,
      });
    }
    // One started without is as before: nothing is owed, and nothing asked of the server.
    const plain = await startIn(await registry(await home(), { grantWake: () => Promise.reject(new Error("not to be asked")) }), pierHome, "true", null, "plain");
    expect(plain.wake).toBeUndefined();
    expect(processes.owed()).toHaveLength(3);
  });

  it("owes none when it is stopped, also when the daemon goes right after the signal", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const stopped = await startIn(processes, pierHome, "sleep 30");
    expect(processes.list()[0]?.wake).toEqual(GRANT);
    await processes.stop(stopped.id);
    expect(processes.owed()).toEqual([]);

    // Takes the signal badly, so that what is on disk while it is being stopped can be read: the wake is off it already.
    const stubborn = await startIn(processes, pierHome, "trap 'echo asked' TERM; echo up; while :; do sleep 0.05; done", "x", "stubborn");
    await eventually(async () => (await readFile(stubborn.log_path, "utf8")).includes("up"));
    const stopping = processes.stop(stubborn.id);
    await eventually(async () => (await readFile(stubborn.log_path, "utf8")).includes("asked"));
    const left = (await onDisk(pierHome)).find((entry) => entry.id === stubborn.id);
    expect(left).toMatchObject({ name: "stubborn" });
    expect(left).not.toHaveProperty("wake");
    await stopping;
    expect(processes.owed()).toEqual([]);
    // Killed at its deadline, it is not waited for, and once its exit is heard the list is written again: `close` waits
    // for that write only when it has begun, and the folder is deleted after it.
    await eventually(() => !alive(stubborn.pid));
  });

  it.each([
    { until: "it is tried again", pollMs: 50 },
    { until: "the daemon closes", pollMs: 60_000 },
  ])("is stopped also when that cannot be written down, which is said, and written once it can: $until", async ({ pollMs }) => {
    const pierHome = await home();
    const processes = await registry(pierHome, { pollMs });
    const started = await startIn(processes, pierHome, "sleep 30");
    // What a daemon that went now would leave: the wake is still on it.
    const state = join(pierHome, "bg", "bg.json");
    const left = await readFile(state, "utf8");
    // A directory where the list is written: every write fails.
    await rm(state);
    await mkdir(join(state, "x"), { recursive: true });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(processes.stop(started.id)).rejects.toThrow("Stopped check, but");
      expect(alive(started.pid)).toBe(false);
      expect([processes.list(), processes.owed()]).toEqual([[], []]);
      // Said once, however often it is tried.
      expect(said).toHaveBeenCalledTimes(1);
    } finally {
      said.mockRestore();
    }
    await rm(state, { recursive: true });
    await writeFile(state, left);
    if (pollMs === 50) await eventually(async () => (await readFile(state, "utf8")) !== left);
    await processes.close();
    const next = await registry(pierHome);
    expect(next.owed()).toEqual([]);
    expect(next.ended()).toMatchObject([{ id: started.id, outcome: "stopped" }]);
  });

  it("goes by its command, not by what the command left running", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const started = await startIn(processes, pierHome, "sleep 30 & exit 3");
    await eventually(() => processes.owed().length === 1);
    expect(processes.owed()[0]).toMatchObject({ id: started.id, exit_code: 3 });
    // What it left behind stays listed, to be stopped, and nobody waits for it.
    expect(processes.list().map(({ id }) => id)).toEqual([started.id]);
    expect(processes.list()[0]).not.toHaveProperty("wake");
    await processes.stop(started.id);
    expect(processes.owed()).toHaveLength(1);
  });

  it("keeps its wake across daemons: ended before, while none ran, and under one that did not start it", async () => {
    const pierHome = await home();
    const first = await registry(pierHome);
    const before = await startIn(first, pierHome, "exit 1", "a", "before");
    await eventually(() => first.owed().length === 1);
    const between = await startIn(first, pierHome, "while [ ! -e go-between ]; do sleep 0.02; done", "b", "between");
    const leaves = await startIn(first, pierHome, "sleep 30 & while [ ! -e go-between ]; do sleep 0.02; done", "c", "leaves");
    const after = await startIn(first, pierHome, "sleep 30 & while [ ! -e go-after ]; do sleep 0.02; done", "d", "after");
    await first.close();
    // The first daemon is of this process, and hears of its children as long as this runs: what it wrote before they
    // ended is what a daemon that was gone by then leaves.
    const left = await readFile(join(pierHome, "bg", "bg.json"), "utf8");
    await writeFile(join(pierHome, "go-between"), "");
    await eventually(async () => [between.pid, leaves.pid].every((pid) => !alive(pid)) && (await onDisk(pierHome)).filter((entry) => "owed" in entry).length === 3);
    await writeFile(join(pierHome, "bg", "bg.json"), left);

    const second = await registry(pierHome);
    const owed = () => Object.fromEntries(second.owed().map(({ id, outcome, exit_code, ended_at }) => [id, [outcome, exit_code, ended_at === null]]));
    // Nobody saw when those two ended: that is not made up. What one left behind does not keep its agent waiting.
    expect(owed()).toEqual({ [before.id]: ["exited", 1, false], [between.id]: ["unknown", null, true], [leaves.id]: ["unknown", null, true] });
    expect(second.list().map(({ name, wake }) => [name, wake !== undefined]).toSorted()).toEqual([["after", true], ["leaves", false]]);

    second.taken([before.id, between.id, leaves.id]);
    expect(second.owed()).toEqual([]);
    await eventually(async () => (await onDisk(pierHome)).every((entry) => !("owed" in entry)));

    await writeFile(join(pierHome, "go-after"), "");
    await eventually(() => second.owed().length === 1);
    expect(owed()).toEqual({ [after.id]: ["unknown", null, false] });
  });

  it("has its wake or its owed end in every state written, also in those queued when it ended", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const started = await startIn(processes, pierHome, "while [ ! -e go ]; do sleep 0.02; done");
    const from = disk.states.length;
    const held = Promise.withResolvers<void>();
    disk.hold = held.promise;
    try {
      // The first is being written, and the others wait for it, when the command ends.
      for (const name of ["one", "two"]) await startIn(processes, pierHome, "sleep 30", null, name);
      await writeFile(join(pierHome, "go"), "");
      await eventually(() => processes.owed().length === 1);
    } finally {
      disk.hold = undefined;
      held.resolve();
    }
    await eventually(async () => (await onDisk(pierHome)).some((entry) => "owed" in entry));
    const states = disk.states.slice(from).map((state) => JSON.parse(state) as { id?: string; wake?: object; owed?: { id: string } }[]);
    expect(states.length).toBeGreaterThanOrEqual(3);
    for (const state of states) expect(state.filter(({ id, wake, owed }) => (id === started.id && wake !== undefined) || owed?.id === started.id)).toHaveLength(1);
  });

  it("keeps its own log and its own wake when another of its name is started before the first was told", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const first = await startIn(processes, pierHome, "echo first run; exit 1");
    await eventually(() => processes.owed().length === 1);
    const second = await startIn(processes, pierHome, "echo second run; exit 0");
    await eventually(() => processes.owed().length === 2);

    expect(processes.owed().map(({ id, exit_code }) => [id, exit_code])).toEqual([[first.id, 1], [second.id, 0]]);
    const [one, two] = processes.owed();
    expect(await readFile(one?.log_path ?? "", "utf8")).toBe("first run\n");
    expect(await readFile(two?.log_path ?? "", "utf8")).toBe("second run\n");
    // The name leads to the latest, and a process may be called what a log of another is.
    expect(await readFile(join(pierHome, "bg", "keel", "check.log"), "utf8")).toBe("second run\n");
    await startIn(processes, pierHome, "echo third", null, `check.${first.id.slice(0, 8)}`);
    expect(await readFile(one?.log_path ?? "", "utf8")).toBe("first run\n");
    expect((await processes.output(second.id, 5))?.lines).toEqual(["second run"]);
  });

  it("is not started when the server grants none, nor kept when its wake cannot be written down", async () => {
    const pierHome = await home();
    const refused = await registry(pierHome, { grantWake: () => Promise.reject(new BackgroundRefusal("No wake was set. T-9 is done.")) });
    await expect(startIn(refused, pierHome, "touch started")).rejects.toThrow("T-9 is done");
    expect(refused.list()).toEqual([]);
    expect(await readdir(pierHome)).not.toContain("started");
    // The name is free again.
    await startIn(refused, pierHome, "true", null);

    const elsewhere = await home();
    const failing = await registry(elsewhere);
    // A directory where the list is written: every write fails.
    await rm(join(elsewhere, "bg", "bg.json"), { force: true });
    await mkdir(join(elsewhere, "bg", "bg.json", "x"), { recursive: true });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(startIn(failing, elsewhere, "sleep 30")).rejects.toThrow("could not be written");
    } finally {
      said.mockRestore();
    }
    expect(failing.list()).toEqual([]);
    expect(failing.owed()).toEqual([]);
  });

  it("keeps a log until a day after it was told, and then deletes it", async () => {
    const pierHome = await home();
    const processes = await registry(pierHome);
    const started = await startIn(processes, pierHome, "echo done");
    await eventually(() => processes.owed().length === 1);
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    await utimes(started.log_path, old, old);
    await processes.close();

    // Written three days ago and not told yet: its agent is still to read it.
    const second = await registry(pierHome);
    await sleep(100);
    expect(await readFile(started.log_path, "utf8")).toBe("done\n");
    second.taken([started.id]);
    await eventually(async () => (await stat(started.log_path)).mtimeMs > old.getTime());
    await second.close();

    // Nothing lists it any more, and its day is over.
    await writeFile(join(pierHome, "bg", "bg.json"), "[]");
    await utimes(started.log_path, old, old);
    await registry(pierHome);
    await eventually(async () => (await readdir(join(pierHome, "bg", "keel", "runs"))).length === 0);
  });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const endOf = (id: string, reason = "look"): BackgroundWakeDto => ({
  id, name: "check", agent_handle: "keel", run_id: RUN, started_at: "2026-12-05T12:00:00.000Z", ended_at: null,
  outcome: "unknown", exit_code: null, signal: null, ...GRANT, reason, log_path: `/x/${id}.log`,
});

function reports(owed: BackgroundWakeDto[], options: { readonly retryMs?: number; readonly answerMs?: number } = {}) {
  const state = { connected: true };
  const sent: DaemonFrame[] = [];
  const made = createWakeReports({
    connected: () => state.connected,
    send: (frame) => sent.push(frame),
    owed: () => owed,
    taken: (ids) => owed.splice(0, owed.length, ...owed.filter(({ id }) => !ids.includes(id))),
    retryMs: 60_000,
    ...options,
  });
  cleanups.push(() => Promise.resolve(made.close()));
  const batches = () => sent.flatMap((frame) => (frame.type === "bg:wakes" ? [frame.wakes.map(({ id }) => id)] : []));
  return { ...made, state, sent, batches };
}

describe("what the daemon tells the server of them", () => {
  it("is sent once while the answer is on its way, on each new connection, and again when none comes though nothing else happens", async () => {
    const { send, state, batches, answered } = reports([endOf("a")], { retryMs: 40 });
    state.connected = false;
    send();
    expect(batches()).toEqual([]);
    state.connected = true;
    send();
    send();
    expect(batches()).toEqual([["a"]]);
    send({ again: true });
    expect(batches()).toEqual([["a"], ["a"]]);
    await eventually(() => batches().length >= 4);
    answered({ type: "bg:wakes_taken", ids: ["a"] });
    const until = batches().length;
    await sleep(120);
    expect(batches()).toHaveLength(until);
  });

  it("goes in frames that stay small, the next as soon as one was taken", () => {
    const many = Array.from({ length: 300 }, (_, index) => endOf(`p${index}`, "长".repeat(500)));
    const { send, sent, batches, answered } = reports([...many]);
    send();
    for (let guard = 0; guard < 50 && batches().flat().length < many.length; guard += 1) answered({ type: "bg:wakes_taken", ids: batches().at(-1) ?? [] });
    expect(batches().flat()).toEqual(many.map(({ id }) => id));
    for (const frame of sent) expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThan(BACKGROUND_WAKES_LIMITS.bytes + 5_000);
    expect(firstBatch(Array.from({ length: 300 }, (_, index) => endOf(`s${index}`)))).toHaveLength(BACKGROUND_WAKES_LIMITS.wakes);
  });

  it("asks for a grant, and says why there is none: refused, no answer from an older server, no connection", async () => {
    const { grant, state, sent, answered } = reports([], { answerMs: 60 });
    const asked = grant(RUN);
    const request = sent.at(-1);
    if (request?.type !== "bg:wake_request") throw new Error("Nothing was asked");
    expect(request.run_id).toBe(RUN);
    answered({ type: "bg:wake_answer", request_id: request.request_id, grant: GRANT, refused: null });
    expect(await asked).toEqual(GRANT);

    const refused = grant(RUN);
    const again = sent.at(-1);
    if (again?.type === "bg:wake_request") answered({ type: "bg:wake_answer", request_id: again.request_id, grant: null, refused: "No wake was set. T-9 is done." });
    await expect(refused).rejects.toThrow("No wake was set. T-9 is done. Nothing was started; leave out --wake");

    await expect(grant(RUN)).rejects.toThrow("may be older than --wake");
    state.connected = false;
    await expect(grant(RUN)).rejects.toThrow("not connected to the server");
  });
});
