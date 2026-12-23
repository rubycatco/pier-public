import { describe, expect, it } from "vitest";

import type { RunnerPauseDto, RunnerSelfResponse } from "@pier/shared/protocol";

import type { DrainStatus } from "./drainStatus.ts";
import { upgrade, UPGRADE_LIMITS, type OfferedPackage, type PauseAnswer, type SelfReport, type UpgradePorts } from "./upgrade.ts";

const OLD = "0.1.0+aaaaaaaaaaaa";
const NEW = "0.2.0+bbbbbbbbbbbb";
const OLD_SHA = "a".repeat(40);
const NEW_SHA = "b".repeat(40);
const MINUTE = 60_000;
const T0 = Date.parse("2026-12-07T12:00:00.000Z");

interface LiveRun {
  readonly id: string;
  readonly agent: string;
  atWork: boolean;
}

/**
 * A machine and its server, on a clock the upgrade moves: the old daemon, launchd, and what the server sees.
 * What the daemon does is scripted by time: `busyUntil` (its turn ends then), how long it takes to go, and
 * whether the new version ever connects.
 */
function world(
  script: {
    /** The old daemon's turn runs until this time. */
    busyUntil?: number;
    /** The old daemon writes a drain record (a daemon from before drains does not). */
    drains?: boolean;
    service?: "ours" | "script" | "none";
    /** After it went, when the server has ended its Runs (a daemon that was killed: never). */
    runsEndAfterMs?: number;
    /** After a daemon that drains came to rest and stopped its Runs, when the server has their `run:stopped`. */
    stopsReachServerAfterMs?: number;
    /** When the old daemon dies, killed, saying nothing. */
    diesAt?: number;
    /** Whether the old version, started again, connects. */
    oldComesBack?: boolean;
    /** The old daemon's connection drops at `from`, and it connects again at `to`, its process there all along. */
    drop?: { from: number; to: number };
    /** The server cannot be reached once, right after the service is stopped. */
    failsOnceAfterStop?: boolean;
    /** A daemon not run by launchd runs from `current` all the same (install --no-service). */
    handFromCurrent?: boolean;
    /** A daemon from before drains stops a Run that has sat quiet this long, as its idle timer does. */
    idleStopsAfterMs?: number;
    /** A daemon not run by launchd is stopped by hand this long after it was asked to be. */
    stoppedByHandAfterMs?: number;
    /** The new version connects this long after it was started; never when undefined. */
    newConnectsAfterMs?: number | undefined;
    /** What the server says to a pause. */
    pauseAnswer?: "ok" | "unsupported" | RunnerPauseDto;
    /** When an owner lifts the pause; never when undefined. */
    ownerResumesAt?: number;
    report?: Partial<SelfReport>;
    offered?: OfferedPackage;
    serverProtocols?: number[];
    /** The runner already runs the new version. */
    alreadyNew?: boolean;
    /** No daemon runs: none is connected, and no process holds the home. */
    nothingRuns?: boolean;
    /** The old daemon's Runs run in processes of their own, which the next daemon takes over (T-1138). */
    keepsRuns?: boolean;
    /** Whether the new version takes over Runs in processes of their own (its package has `dist/run.js`); default yes. */
    takesOver?: boolean;
    /** The Runs the server holds open at first, instead of one in a turn. */
    runs?: readonly LiveRun[];
    /** A Run the server starts while the package is being installed, before the pause. */
    startsDuringPrepare?: LiveRun;
    /** What `active-runs.json` lists each time it is read, the last answer from then on. */
    activeHere?: readonly (readonly string[])[];
  } = {},
) {
  let now = T0;
  const events: string[] = [];
  const runs: LiveRun[] = script.runs !== undefined ? script.runs.map((run) => ({ ...run })) : script.nothingRuns === true ? [] : [{ id: "run-1", agent: "scout", atWork: true }];
  const activeReads = [...(script.activeHere ?? [])];
  let current: string | undefined = (script.service === "none" && script.handFromCurrent !== true) || script.service === "script" ? undefined : OLD;
  let pause: RunnerPauseDto | null = null;
  let connection: { version: string; sha: string; at: number } | null = script.nothingRuns === true ? null : script.alreadyNew === true ? { version: NEW, sha: NEW_SHA, at: T0 - MINUTE } : { version: OLD, sha: OLD_SHA, at: T0 - MINUTE };
  let goesAt: number | undefined;
  let wentAt: number | undefined;
  let startedAt: number | undefined;
  let startedVersion: string | undefined;
  let askedToStopByHand = false;
  let releasedAt: number | undefined;
  /** Whether the daemon's process runs, connected or not. */
  let alive = script.nothingRuns !== true;
  let failedAfterStop = false;
  let stoppedAt: number | undefined;
  let firmAt: number | undefined;
  const runsAtSwitch: number[] = [];
  const aliveAtSwitch: boolean[] = [];
  const printed: string[] = [];

  /** What happens by the time the clock reaches `now`. */
  const advance = (): void => {
    const busyUntil = script.busyUntil ?? T0;
    if (now >= busyUntil) for (const run of runs) run.atWork = false;
    if (askedToStopByHand && goesAt === undefined) goesAt = now + (script.stoppedByHandAfterMs ?? MINUTE);
    if (script.diesAt !== undefined && now >= script.diesAt && wentAt === undefined) {
      connection = null;
      alive = false;
      wentAt = now;
    }
    if (script.drop !== undefined && wentAt === undefined && startedAt === undefined) {
      const dropped = now >= script.drop.from && now < script.drop.to;
      if (dropped && connection !== null) connection = null;
      else if (!dropped && connection === null && now >= script.drop.to) connection = { version: OLD, sha: OLD_SHA, at: script.drop.to };
    }
    if (releasedAt !== undefined && now >= releasedAt + (script.stopsReachServerAfterMs ?? 2_000)) runs.length = 0;
    if (script.idleStopsAfterMs !== undefined && connection !== null && now >= (script.busyUntil ?? T0) + script.idleStopsAfterMs) runs.length = 0;
    if (goesAt !== undefined && now >= goesAt && alive && startedAt === undefined) {
      connection = null;
      alive = false;
      wentAt = now;
    }
    if (wentAt !== undefined && script.keepsRuns !== true && now >= wentAt + (script.runsEndAfterMs ?? 0)) runs.length = 0;
    if (startedAt !== undefined && startedVersion !== undefined && connection === null) {
      const after = startedVersion === NEW ? script.newConnectsAfterMs : script.oldComesBack === false ? undefined : 5_000;
      if (after !== undefined && now >= startedAt + after) {
        connection = { version: startedVersion, sha: startedVersion === NEW ? NEW_SHA : OLD_SHA, at: now };
        // Its `runner:ready` ends what the server still held of the daemon before it, unless it took the Runs over.
        if (script.keepsRuns !== true) runs.length = 0;
      }
    }
    if (script.ownerResumesAt !== undefined && now >= script.ownerResumesAt && pause?.by === "upgrade") {
      pause = null;
      events.push("owner resumed");
    }
  };

  const self = (): RunnerSelfResponse => {
    advance();
    return {
      runner: {
        id: "runner-1",
        name: "air",
        online: connection !== null,
        connected_at: connection === null ? new Date(T0 - MINUTE).toISOString() : new Date(connection.at).toISOString(),
        created_at: new Date(T0 - 60 * MINUTE).toISOString(),
        agents: ["scout"],
        runtimes: null,
        version: connection?.version ?? OLD,
        build_sha: connection?.sha ?? OLD_SHA,
        speaks: true,
        pause,
        accepts_work: connection !== null && pause === null,
        task_slots: 4,
        machine: { memory: null, disk: null },
      },
      server_protocols: script.serverProtocols ?? [1],
      runs: runs.map((run) => ({ id: run.id, agent: run.agent, at_work: run.atWork, task: null, conversation_id: "c-1" })),
      in_flight: { side_questions: 0, limit_resets: 0 },
    };
  };

  const ports: UpgradePorts = {
    async describe() {
      if (script.failsOnceAfterStop === true && stoppedAt !== undefined && !failedAfterStop) {
        failedAfterStop = true;
        throw new Error("fetch failed");
      }
      return self();
    },
    async pause(id, reason): Promise<PauseAnswer> {
      events.push("pause");
      if (script.pauseAnswer === "unsupported") return { kind: "unsupported" };
      if (script.pauseAnswer !== undefined && script.pauseAnswer !== "ok") return { kind: "paused_by_another", pause: script.pauseAnswer };
      pause = { id, by: "upgrade", reason, since: new Date(now).toISOString() };
      return { kind: "paused", pause };
    },
    async resume(id) {
      events.push("resume");
      if (pause?.id === id) pause = null;
    },
    async prepare() {
      if (script.startsDuringPrepare !== undefined) runs.push({ ...script.startsDuringPrepare });
      return {
        versionDirectory: `/home/runner/versions/${script.report?.version ?? NEW}`,
        report: { version: NEW, sha: NEW_SHA, protocols: [1], ...script.report },
        offered: script.offered,
        takesOver: script.takesOver ?? true,
      };
    },
    activeRunIds: async () => (activeReads.length > 1 ? activeReads.shift() : activeReads[0]) ?? [],
    async readDrainStatus(): Promise<DrainStatus | undefined> {
      advance();
      if (script.drains === false || pause === null || !alive) return undefined;
      const busy = runs.filter((run) => run.atWork).map((run) => ({ run_id: run.id, agent: run.agent, task: null, why: "a turn is running" }));
      if (script.keepsRuns === true) {
        // Its Runs go on whatever they do: under an upgrade's pause it is quiet with nothing in hand.
        const quiet = pause.by === "upgrade" || busy.length === 0;
        return { pause_id: pause.id, pid: 42, start_mark: "Mon Dec  7 12:00:00 2026", written_at: now, quiet, keeps_runs: true, busy, in_flight: { frames: 0, side_questions: 0, limit_resets: 0, settles: 0 } };
      }
      // At rest under an upgrade's pause, it stops its Runs while still connected.
      if (busy.length === 0 && pause.by === "upgrade") releasedAt ??= now;
      return {
        pause_id: pause.id,
        pid: 42,
        start_mark: "Mon Dec  7 12:00:00 2026",
        written_at: now,
        quiet: busy.length === 0,
        released: releasedAt !== undefined,
        busy,
        in_flight: { frames: 0, side_questions: 0, limit_resets: 0, settles: 0 },
      };
    },
    isAlive: async () => alive,
    daemonRunning: async () => alive,
    currentVersion: async () => current,
    versionDirectory: (version) => `/home/runner/versions/${version}`,
    async pointCurrent(directory) {
      advance();
      current = directory.split("/").at(-1);
      runsAtSwitch.push(runs.length);
      aliveAtSwitch.push(alive);
      events.push(`current ${current}`);
    },
    service: async () => script.service ?? "ours",
    // As `launchctl bootout`, which returns once the process has gone.
    async stopService() {
      advance();
      events.push("stop service");
      stoppedAt ??= now;
      if (alive && startedAt === undefined) wentAt ??= now;
      startedAt = undefined;
      alive = false;
      connection = null;
    },
    async startService() {
      events.push(`start ${current}`);
      alive = true;
      startedAt = now;
      startedVersion = current;
    },
    async restoreScriptService() {
      events.push("restore script");
      alive = true;
      startedAt = now;
      startedVersion = OLD;
    },
    async removeService() {
      events.push("remove service");
    },
    beyondCallingOff() {
      firmAt ??= now;
      return true;
    },
    clock: {
      now: () => now,
      async sleep(ms) {
        now += ms;
      },
    },
    print(line) {
      printed.push(line);
      if (line.includes("Stop it where it runs")) askedToStopByHand = true;
      if (line.includes("Start the daemon you stopped again")) {
        events.push("asked to start it again");
        alive = true;
        startedAt = now;
        startedVersion = OLD;
      }
    },
  };
  return {
    ports,
    events,
    printed,
    runsAtSwitch,
    aliveAtSwitch,
    get current() {
      return current;
    },
    get pause() {
      return pause;
    },
    get now() {
      return now;
    },
    get stoppedAt() {
      return stoppedAt;
    },
    /** When the upgrade could no longer be called off. */
    get firmAt() {
      return firmAt;
    },
    /** A new message for this computer: the version that takes it, or undefined while none does. */
    message(): string | undefined {
      advance();
      return connection !== null && pause === null ? connection.version : undefined;
    },
  };
}

/** `text` matched as it is in a regular expression. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A refusal to change to a version that cannot take Runs over, naming these Runs in this order (T-1319). */
const refusedFor = (...runIds: string[]) => ({
  kind: "refused",
  reason: expect.stringMatching(new RegExp(`^${escaped(NEW)} cannot take over Runs[^]*${runIds.map(escaped).join("[^]*")}[^]*Wait until every Run`)),
});

const aborted = (): Error => new DOMException("This operation was aborted", "AbortError");

/**
 * The machine's ports as realPorts behaves once Ctrl-C aborted its signal: every request to the server but `resume`
 * fails from then on, and so does the clock's sleep. Ctrl-C lands as the server answers the pause (`pause`), or as
 * the drain record is read at that time or later.
 */
function callingOff(machine: ReturnType<typeof world>, at: "pause" | number): UpgradePorts {
  const { describe: asked, pause, readDrainStatus: read, beyondCallingOff: firm, clock } = machine.ports;
  let calledOff = false;
  return {
    ...machine.ports,
    describe: async () => {
      if (calledOff) throw aborted();
      return asked();
    },
    pause: async (id, reason) => {
      if (at === "pause") calledOff = true;
      return pause(id, reason);
    },
    readDrainStatus: async () => {
      if (at !== "pause" && machine.now >= at) calledOff = true;
      return read();
    },
    clock: {
      now: clock.now,
      sleep: async (ms) => {
        if (calledOff) throw aborted();
        await clock.sleep(ms);
      },
    },
    beyondCallingOff: () => !calledOff && firm(),
  };
}

describe("pier daemon upgrade", () => {
  it("waits for the turn to end, stops the old version, and lifts its pause once the new one has said what it is", async () => {
    const machine = world({ busyUntil: T0 + 5 * MINUTE, runsEndAfterMs: 4_000, newConnectsAfterMs: 10_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.now).toBeGreaterThan(T0 + 5 * MINUTE);
    // `current` moved only once the server had ended the old daemon's Runs.
    expect(machine.runsAtSwitch).toEqual([0]);
    expect(machine.pause).toBeNull();
  });

  it("stops a daemon that keeps its Runs while a turn runs, and lifts its pause once the new version, which takes them over, connected (T-1138)", async () => {
    const machine = world({ keepsRuns: true, busyUntil: T0 + 60 * MINUTE, newConnectsAfterMs: 10_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    // Neither the turn waited for, nor the Run ended: the computer took no work for seconds.
    expect(machine.now).toBeLessThan(T0 + MINUTE);
    expect(machine.runsAtSwitch).toEqual([1]);
    expect(machine.pause).toBeNull();
  });

  it("goes back to the old version when the new one does not connect, which takes the Runs back, and lifts the pause once it has (T-1138)", async () => {
    const machine = world({ keepsRuns: true, busyUntil: T0 + 60 * MINUTE, newConnectsAfterMs: undefined });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", reconnected: true, restored: true });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "stop service", `current ${OLD}`, `start ${OLD}`, "resume"]);
    expect(machine.message()).toBe(OLD);
  });

  it("changes nothing when the old version is still at work after the time it is given, and says what keeps it", async () => {
    const machine = world({ busyUntil: T0 + 60 * MINUTE });

    expect(await upgrade(machine.ports)).toEqual({ kind: "timed_out", busy: ["@scout (Run run-1): a turn is running"] });

    expect(machine.events).toEqual(["pause", "resume"]);
    expect(machine.now - T0).toBeGreaterThanOrEqual(UPGRADE_LIMITS.waitMs);
    expect(machine.now - T0).toBeLessThan(UPGRADE_LIMITS.waitMs + 10_000);
    expect(machine.current).toBe(OLD);
    expect(machine.pause).toBeNull();
  });

  it("changes nothing when the server has not ended the old daemon's Runs a minute after it stopped them, and the old version takes the next message", async () => {
    const machine = world({ busyUntil: T0 + 2 * MINUTE, stopsReachServerAfterMs: 90_000, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "not_ended", open: ["@scout (Run run-1): not ended on the server"] });

    // The candidate never started, and the old daemon was never stopped.
    expect(machine.events).toEqual(["pause", "resume"]);
    expect(machine.firmAt).toBeUndefined();
    expect(machine.current).toBe(OLD);
    expect(machine.now - T0).toBeLessThan(2 * MINUTE + UPGRADE_LIMITS.stopMs + 10_000);
    expect(machine.message()).toBe(OLD);
  });

  it("does not take a connection that drops in a turn for the daemon going, and stops it only once the turn has ended", async () => {
    const turnEnds = T0 + 5 * MINUTE;
    const machine = world({ busyUntil: turnEnds, drop: { from: T0 + MINUTE, to: T0 + MINUTE + 20_000 }, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.stoppedAt).toBeGreaterThan(turnEnds);
  });

  it("waits through a connection outage of a daemon from before drains, which says nothing of its process, and stops nothing in its turn", async () => {
    const turnEnds = T0 + 3 * MINUTE;
    const machine = world({ drains: false, busyUntil: turnEnds, drop: { from: T0 + 2_000, to: T0 + MINUTE }, idleStopsAfterMs: 10 * MINUTE, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.stoppedAt).toBeGreaterThan(turnEnds + 10 * MINUTE);
  });

  it("gives up waiting for a daemon from before drains that stays away, and changes nothing", async () => {
    const machine = world({ drains: false, diesAt: T0 + MINUTE, runsEndAfterMs: Number.POSITIVE_INFINITY });

    const outcome = await upgrade(machine.ports);

    expect(outcome).toMatchObject({ kind: "timed_out", busy: [expect.stringContaining("has not been connected since"), "@scout (Run run-1): not ended on the server"] });
    expect(machine.stoppedAt).toBeUndefined();
    expect(machine.current).toBe(OLD);
  });

  it("does not say the old version takes work when its pause could not be lifted after going back", async () => {
    const machine = world({ newConnectsAfterMs: undefined });
    machine.ports.resume = async () => {
      throw new Error("server unavailable");
    };

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", reconnected: true, restored: false });

    expect(machine.current).toBe(OLD);
    expect(machine.message()).toBeUndefined();
  });

  it("lifts its pause when the server paused the computer but the answer was lost, and changes nothing", async () => {
    const machine = world();
    const pause = machine.ports.pause;
    machine.ports.pause = async (id, reason) => {
      await pause(id, reason);
      throw new Error("response lost");
    };

    await expect(upgrade(machine.ports)).rejects.toThrow("response lost");

    expect(machine.pause).toBeNull();
    expect(machine.current).toBe(OLD);
    expect(machine.message()).toBe(OLD);
  });

  it("asks how the daemon runs before it pauses the computer", async () => {
    const machine = world();
    machine.ports.service = async () => {
      throw new Error("launchctl failed");
    };

    await expect(upgrade(machine.ports)).rejects.toThrow("launchctl failed");

    expect(machine.events).toEqual([]);
    expect(machine.pause).toBeNull();
  });

  it("waits for a daemon started by hand to end, not only to drop its connection, before starting the new one", async () => {
    const machine = world({ service: "none", drop: { from: T0 + 10_000, to: T0 + 10 * MINUTE }, stoppedByHandAfterMs: 3 * MINUTE, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.aliveAtSwitch).toEqual([false]);
    expect(machine.now).toBeGreaterThan(T0 + 3 * MINUTE);
  });

  it("asks again when a request fails after the new version connected, and keeps it", async () => {
    const machine = world({ newConnectsAfterMs: 1_000 });
    const asked = machine.ports.describe;
    let failed = false;
    machine.ports.describe = async () => {
      const seen = await asked();
      if (!failed && seen.runner.version === NEW) {
        failed = true;
        throw new Error("response lost");
      }
      return seen;
    };

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(failed).toBe(true);
    expect(machine.current).toBe(NEW);
  });

  it("keeps the new version when the server lifted the pause but its answer was lost", async () => {
    const machine = world({ newConnectsAfterMs: 1_000 });
    const resume = machine.ports.resume;
    let first = true;
    machine.ports.resume = async (id) => {
      await resume(id);
      if (first) {
        first = false;
        throw new Error("response lost");
      }
    };

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.current).toBe(NEW);
    expect(machine.message()).toBe(NEW);
  });

  it("leaves the computer paused when what connects after going back is not the old build", async () => {
    const machine = world();
    const asked = machine.ports.describe;
    machine.ports.describe = async () => {
      const seen = await asked();
      return machine.events.includes(`start ${OLD}`) && seen.runner.online ? { ...seen, runner: { ...seen.runner, build_sha: NEW_SHA } } : seen;
    };

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", restored: false });

    expect(machine.pause).toMatchObject({ by: "upgrade" });
  });

  it("keeps the new version when an owner resumes the computer after the switch, as it connects", async () => {
    const machine = world({ newConnectsAfterMs: MINUTE, ownerResumesAt: T0 + 30_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "owner resumed"]);
    expect(machine.message()).toBe(NEW);
  });

  it("goes back when the pause was lifted after the switch and the new version never connects", async () => {
    const machine = world({ newConnectsAfterMs: undefined, ownerResumesAt: T0 + 30_000 });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", reconnected: true, restored: true });

    expect(machine.current).toBe(OLD);
    expect(machine.message()).toBe(OLD);
  });

  it("waits on when the server cannot be reached once the old version was stopped, and cannot be called off from then on", async () => {
    const machine = world({ failsOnceAfterStop: true, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.firmAt).toBeLessThanOrEqual(machine.stoppedAt ?? Number.NaN);
    expect(machine.message()).toBe(NEW);
  });

  it("stops nothing and lifts its pause when called off in the last poll of the wait, after the server answered", async () => {
    // T-419: Ctrl-C lands while the last poll reads the drain record of a daemon from before drains, which the server
    // shows quiet. From then on, as with realPorts' aborted signal, every request but `resume` fails, and so does sleep.
    const machine = world({ drains: false, idleStopsAfterMs: MINUTE, newConnectsAfterMs: 5_000 });
    await expect(upgrade(callingOff(machine, T0 + MINUTE + UPGRADE_LIMITS.quietFromServerMs))).rejects.toThrow("Called off");

    expect(machine.events).toEqual(["pause", "resume"]);
    expect(machine.stoppedAt).toBeUndefined();
    expect(machine.firmAt).toBeUndefined();
    expect(machine.pause).toBeNull();
    expect(machine.message()).toBe(OLD);
  });

  it("starts nothing and lifts its pause when called off as it pauses a computer where no daemon runs", async () => {
    const machine = world({ nothingRuns: true, service: "none", newConnectsAfterMs: 5_000 });

    await expect(upgrade(callingOff(machine, "pause"))).rejects.toThrow("Called off");

    expect(machine.events).toEqual(["pause", "resume"]);
    expect(machine.current).toBeUndefined();
    expect(machine.pause).toBeNull();
  });

  it("keeps waiting when one request times out in each wait before the switch", async () => {
    // T-211: one request to the server times out, mid-wait: in the turn (3), while the server ends the Runs the old
    // daemon stopped (3b), once its service was stopped (4), and while the server ends what it left open (4).
    const turnEnds = T0 + 5 * MINUTE;
    const steps = {
      turn: (machine: ReturnType<typeof world>, afterTurn: number) => machine.now >= T0 + 3 * MINUTE && afterTurn === 0,
      ending: (machine: ReturnType<typeof world>, afterTurn: number) => afterTurn === 2 && !machine.events.includes("stop service"),
      gone: (_machine: ReturnType<typeof world>, _afterTurn: number, afterStop: number) => afterStop === 1,
      endingAfterItWent: (_machine: ReturnType<typeof world>, _afterTurn: number, afterStop: number) => afterStop === 2,
    };
    for (const [step, failsNow] of Object.entries(steps)) {
      // One killed in its turn leaves its Run for the server to end after it went.
      const machine =
        step === "endingAfterItWent"
          ? world({ busyUntil: T0 + 10 * MINUTE, diesAt: T0 + 2 * MINUTE, runsEndAfterMs: 10_000, newConnectsAfterMs: 10_000 })
          : world({ busyUntil: turnEnds, stopsReachServerAfterMs: 5_000, newConnectsAfterMs: 10_000 });
      const asked = machine.ports.describe;
      let afterTurn = 0;
      let afterStop = 0;
      let failed = false;
      machine.ports.describe = async () => {
        if (machine.now >= turnEnds) afterTurn += 1;
        if (machine.events.includes("stop service")) afterStop += 1;
        if (!failed && failsNow(machine, afterTurn, afterStop)) {
          failed = true;
          throw new Error("The operation was aborted due to timeout");
        }
        return asked();
      };

      expect(await upgrade(machine.ports), step).toEqual({ kind: "upgraded", from: OLD, to: NEW });

      expect(failed, step).toBe(true);
      expect(machine.events, step).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
      expect(machine.runsAtSwitch, step).toEqual([0]);
    }
  });

  it("leaves the computer paused for a person when the server still sees the old daemon after launchd stopped it", async () => {
    const machine = world();
    const asked = machine.ports.describe;
    machine.ports.describe = async () => {
      const seen = await asked();
      return machine.stoppedAt === undefined ? seen : { ...seen, runner: { ...seen.runner, online: true } };
    };

    expect(await upgrade(machine.ports)).toEqual({ kind: "held_back", open: ["the old daemon did not stop"], reconnected: false, restored: false });

    expect(machine.events).toEqual(["pause", "stop service"]);
    expect(machine.pause).toMatchObject({ by: "upgrade" });
  });

  it("starts the old version again when the server stops answering while its service is stopped", async () => {
    // Not at all after the stop; or once, still seeing the old daemon connected as the server may for a while, then not.
    for (const answersFirst of [false, true]) {
      const machine = world();
      const asked = machine.ports.describe;
      let afterStop = 0;
      machine.ports.describe = async () => {
        const stoppedAt = machine.stoppedAt;
        if (stoppedAt === undefined || machine.now >= stoppedAt + UPGRADE_LIMITS.stopMs + 10_000) return asked();
        afterStop += 1;
        if (answersFirst && afterStop === 1) {
          const seen = await asked();
          return { ...seen, runner: { ...seen.runner, online: true } };
        }
        throw new Error("fetch failed");
      };

      expect(await upgrade(machine.ports), `answers first: ${answersFirst}`).toMatchObject({ kind: "rolled_back", reconnected: true, restored: true });

      expect(machine.events).toEqual(["pause", "stop service", `start ${OLD}`, "resume"]);
      expect(machine.current).toBe(OLD);
      expect(machine.message()).toBe(OLD);
    }
  });

  it("keeps waiting for the old version to come back when one request fails meanwhile, and lifts the pause", async () => {
    const machine = world({ newConnectsAfterMs: undefined });
    const asked = machine.ports.describe;
    let failed = false;
    machine.ports.describe = async () => {
      if (!failed && machine.events.includes(`start ${OLD}`)) {
        failed = true;
        throw new Error("The operation was aborted due to timeout");
      }
      return asked();
    };

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", reconnected: true, restored: true });

    expect(failed).toBe(true);
    expect(machine.current).toBe(OLD);
    expect(machine.message()).toBe(OLD);
  });

  it("still stops when a request fails and the next answer says someone lifted its pause", async () => {
    const machine = world({ busyUntil: T0 + 10 * MINUTE, ownerResumesAt: T0 + 2 * MINUTE });
    const asked = machine.ports.describe;
    let failed = false;
    machine.ports.describe = async () => {
      if (!failed && machine.now >= T0 + MINUTE) {
        failed = true;
        throw new Error("fetch failed");
      }
      return asked();
    };

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "pause_lifted" });

    expect(failed).toBe(true);
    expect(machine.events).toEqual(["pause", "owner resumed"]);
    expect(machine.current).toBe(OLD);
  });

  it("gives up at its own deadline when the server stops answering in the wait, and changes nothing", async () => {
    const machine = world({ busyUntil: T0 + 60 * MINUTE });
    const asked = machine.ports.describe;
    machine.ports.describe = async () => {
      if (machine.now >= T0 + MINUTE && machine.now < T0 + UPGRADE_LIMITS.waitMs + MINUTE) throw new Error("fetch failed");
      return asked();
    };

    expect(await upgrade(machine.ports)).toEqual({ kind: "timed_out", busy: ["@scout (Run run-1): a turn is running"] });

    expect(machine.now - T0).toBeGreaterThanOrEqual(UPGRADE_LIMITS.waitMs);
    expect(machine.now - T0).toBeLessThan(UPGRADE_LIMITS.waitMs + 10_000);
    expect(machine.current).toBe(OLD);
    expect(machine.firmAt).toBeUndefined();
  });

  it("switches when the server ends the old daemon's Runs within the minute", async () => {
    const machine = world({ busyUntil: T0 + 2 * MINUTE, stopsReachServerAfterMs: 50_000, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.runsAtSwitch).toEqual([0]);
    expect(machine.message()).toBe(NEW);
  });

  it("does not start the new version when the old daemon was killed with a Run open, and starts the old one again", async () => {
    const machine = world({ busyUntil: T0 + 10 * MINUTE, diesAt: T0 + 2 * MINUTE, runsEndAfterMs: Number.POSITIVE_INFINITY });

    expect(await upgrade(machine.ports)).toEqual({ kind: "held_back", open: ["@scout (Run run-1): in a turn on the server"], reconnected: true, restored: true });

    expect(machine.events).toEqual(["pause", "stop service", `start ${OLD}`, "resume"]);
    expect(machine.current).toBe(OLD);
    expect(machine.message()).toBe(OLD);
  });

  it("leaves the computer paused when the old version, started again, does not connect either", async () => {
    const machine = world({ busyUntil: T0 + 10 * MINUTE, diesAt: T0 + 2 * MINUTE, runsEndAfterMs: Number.POSITIVE_INFINITY, oldComesBack: false });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "held_back", restored: false });

    expect(machine.events).toEqual(["pause", "stop service", `start ${OLD}`]);
    expect(machine.pause).toMatchObject({ by: "upgrade" });
  });

  it("goes back to the old version when the new one does not connect, and lifts the pause once the old one has", async () => {
    const machine = world({ newConnectsAfterMs: undefined });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", restored: true });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "stop service", `current ${OLD}`, `start ${OLD}`, "resume"]);
    expect(machine.current).toBe(OLD);
    expect(machine.pause).toBeNull();
    expect(machine.message()).toBe(OLD);

    // When the old one does not connect again either, the computer stays paused for a person to look at.
    const neither = world({ newConnectsAfterMs: undefined, oldComesBack: false });
    expect(await upgrade(neither.ports)).toMatchObject({ kind: "rolled_back", restored: false });
    expect(neither.events.at(-1)).toBe(`start ${OLD}`);
    expect(neither.pause).toMatchObject({ by: "upgrade" });
  });

  it("stops when someone else lifts its pause meanwhile, and changes nothing", async () => {
    const machine = world({ busyUntil: T0 + 10 * MINUTE, ownerResumesAt: T0 + 2 * MINUTE });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "pause_lifted" });

    expect(machine.events).toEqual(["pause", "owner resumed"]);
    expect(machine.current).toBe(OLD);
  });

  it("refuses on a server that cannot pause the computer, or while another pause holds it, and changes nothing", async () => {
    const older = world({ pauseAnswer: "unsupported" });
    expect(await upgrade(older.ports)).toMatchObject({ kind: "refused", reason: expect.stringContaining("upgrade the server first") });
    expect(older.events).toEqual(["pause"]);

    const held = world({ pauseAnswer: { id: "owner-1", by: "owner", reason: "", since: new Date(T0).toISOString() } });
    expect(await upgrade(held.ports)).toMatchObject({ kind: "refused", reason: expect.stringContaining("paused by an owner") });
    expect(held.events).toEqual(["pause"]);
    expect(held.current).toBe(OLD);
  });

  it("does nothing when the version is the one that runs, and refuses one the server would give no work", async () => {
    const same = world({ alreadyNew: true });
    expect(await upgrade(same.ports)).toEqual({ kind: "already", version: NEW });
    expect(same.events).toEqual([]);

    const foreign = world({ report: { protocols: [2] } });
    expect(await upgrade(foreign.ports)).toMatchObject({ kind: "refused", reason: expect.stringContaining("given no work") });
    expect(foreign.events).toEqual([]);
  });

  it("moves the same build to the service when it runs by hand, rather than leave it to a terminal", async () => {
    const machine = world({ alreadyNew: true, service: "none", busyUntil: T0 + MINUTE, stoppedByHandAfterMs: 2 * MINUTE, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: NEW, to: NEW });

    // Its turn ended before it was asked to stop, and the service started only once it had gone.
    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.aliveAtSwitch).toEqual([false]);
    expect(machine.now).toBeGreaterThan(T0 + MINUTE + 2 * MINUTE);
  });

  it("moves the same build from the checkout's service to its own", async () => {
    const machine = world({ alreadyNew: true, service: "script", newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "upgraded", to: NEW });
    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
  });

  it("starts the service at once where no daemon runs, paused until the server has it", async () => {
    const machine = world({ nothingRuns: true, service: "none", newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.pause).toBeNull();
    expect(machine.now - T0).toBeLessThan(MINUTE);
  });

  it("lifts its pause and points current back when the service cannot be started where no daemon ran", async () => {
    const machine = world({ nothingRuns: true, service: "none", handFromCurrent: true });
    machine.ports.startService = async () => {
      machine.events.push("start failed");
      throw new Error("launchctl bootstrap failed");
    };

    await expect(upgrade(machine.ports)).rejects.toThrow("launchctl bootstrap failed");
    expect(machine.events).toEqual(["pause", `current ${NEW}`, "start failed", "stop service", `current ${OLD}`, "resume"]);
    expect(machine.pause).toBeNull();
    expect(machine.current).toBe(OLD);
  });

  it("leaves an owner's pause as it is where no daemon runs", async () => {
    const owners: RunnerPauseDto = { id: "owner-1", by: "owner", reason: "maintenance", since: new Date(T0).toISOString() };
    const machine = world({ nothingRuns: true, service: "none", newConnectsAfterMs: 5_000, pauseAnswer: owners });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`]);
  });

  it("stops the service again where no daemon ran when the new version does not connect, and points current back", async () => {
    const machine = world({ nothingRuns: true, service: "none", handFromCurrent: true });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "refused", reason: expect.stringContaining("did not connect") });
    // Stopped while still paused, so the version that may have connected unseen held no turn; then the pause is lifted.
    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "stop service", `current ${OLD}`, "resume"]);
    expect(machine.current).toBe(OLD);
    expect(machine.pause).toBeNull();
  });

  it("waits for a daemon whose process runs though the server does not see it, rather than start another beside it", async () => {
    const machine = world({ service: "none", drop: { from: T0 - MINUTE, to: T0 + 2 * MINUTE }, busyUntil: T0 + 3 * MINUTE, stoppedByHandAfterMs: MINUTE, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
    expect(machine.events[0]).toBe("pause");
    expect(machine.aliveAtSwitch).toEqual([false]);
  });

  it("refuses a package that is not what the server offers", async () => {
    const machine = world({ offered: { version: "0.2.0", gitSha: "c".repeat(40), sha256: "d".repeat(64), url: "/api/runner/package/x.tgz", protocols: [1], installScript: true } });
    expect(await upgrade(machine.ports)).toMatchObject({ kind: "refused", reason: expect.stringContaining("as the server offers it") });
    expect(machine.events).toEqual([]);
  });

  it("moves a daemon started by hand from a checkout once its sessions closed on their own, stopped by whoever started it", async () => {
    const machine = world({ drains: false, service: "none", busyUntil: T0 + MINUTE, idleStopsAfterMs: 10 * MINUTE, stoppedByHandAfterMs: 3 * MINUTE, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });

    // Nothing open on the server for half a minute after its idle timer stopped the Run, then a person stopped it.
    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "resume"]);
    expect(machine.now).toBeGreaterThan(T0 + 10 * MINUTE + UPGRADE_LIMITS.quietFromServerMs + 3 * MINUTE);
  });

  it("keeps a daemon from before drains running while a session of it is open, though quiet, and says which", async () => {
    const machine = world({ drains: false, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toEqual({ kind: "timed_out", busy: ["@scout (Run run-1): not ended on the server"] });

    expect(machine.stoppedAt).toBeUndefined();
    expect(machine.events).toEqual(["pause", "resume"]);
    expect(machine.message()).toBe(OLD);
  });

  it("asks for a daemon started by hand to be started again when it went with a Run still open", async () => {
    const machine = world({ service: "none", busyUntil: T0 + 10 * MINUTE, diesAt: T0 + 2 * MINUTE, runsEndAfterMs: Number.POSITIVE_INFINITY, newConnectsAfterMs: 5_000 });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "held_back", restored: true });

    expect(machine.events).toEqual(["pause", "asked to start it again", "resume"]);
    expect(machine.message()).toBe(OLD);
  });

  it("points current back for a daemon started by hand from it, before asking for it to be started again", async () => {
    const machine = world({ service: "none", handFromCurrent: true, newConnectsAfterMs: undefined });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", reconnected: true, restored: true });

    expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "stop service", `current ${OLD}`, "remove service", "asked to start it again", "resume"]);
    expect(machine.current).toBe(OLD);
  });

  it("puts the checkout's service back when the first packaged version does not connect", async () => {
    const machine = world({ service: "script", newConnectsAfterMs: undefined });

    expect(await upgrade(machine.ports)).toMatchObject({ kind: "rolled_back", restored: true });

    expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "stop service", "restore script", "resume"]);
  });

  describe("to a version that cannot take Runs over (T-1319)", () => {

    it("refuses while a Run is in a turn, before it stops anything, and lifts only its own pause", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, busyUntil: T0 + 60 * MINUTE, newConnectsAfterMs: 10_000 });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("run-1"));
      expect(machine.events).toEqual(["pause", "resume"]);
      expect(machine.current).toBe(OLD);
      expect(machine.stoppedAt).toBeUndefined();
      expect(machine.message()).toBe(OLD);
    });

    it("refuses while the only Runs are idle, which a version from before would end as it starts", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, runs: [{ id: "run-1", agent: "scout", atWork: false }, { id: "run-2", agent: "ada", atWork: false }] });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("run-1", "run-2"));
      expect(machine.events).toEqual(["pause", "resume"]);
    });

    it("refuses for a Run the server started while the package was being installed", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, runs: [], startsDuringPrepare: { id: "run-late", agent: "ada", atWork: true } });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("run-late"));
      expect(machine.events).toEqual(["pause", "resume"]);
    });

    it("refuses for a Run whose processes active-runs.json says may still run, though the server no longer holds it", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, runs: [], activeHere: [["11111111-1111-4111-8111-111111111111"]] });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("11111111-1111-4111-8111-111111111111: its processes may still run here"));
      expect(machine.events).toEqual(["pause", "resume"]);
    });

    it("looks again last, before it stops the daemon, and refuses for what it finds then", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, runs: [], activeHere: [[], ["22222222-2222-4222-8222-222222222222"]] });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("22222222-2222-4222-8222-222222222222"));
      expect(machine.events).toEqual(["pause", "resume"]);
    });

    it("changes to it once no Run is open, here or on the server", async () => {
      const machine = world({ keepsRuns: true, takesOver: false, runs: [], newConnectsAfterMs: 10_000 });

      expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
      expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
    });

    it("drains a daemon that does not keep its Runs as before, whatever the new version can take over", async () => {
      const machine = world({ takesOver: false, busyUntil: T0 + 5 * MINUTE, runsEndAfterMs: 4_000, newConnectsAfterMs: 10_000 });

      expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
      expect(machine.events).toEqual(["pause", "stop service", `current ${NEW}`, `start ${NEW}`, "resume"]);
      expect(machine.runsAtSwitch).toEqual([0]);
    });

    it("starts nothing where no daemon runs while a Run it left is still open, and lifts only its own pause", async () => {
      const machine = world({ nothingRuns: true, service: "none", takesOver: false, runs: [{ id: "run-1", agent: "scout", atWork: true }], newConnectsAfterMs: 5_000 });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("run-1"));
      expect(machine.events).toEqual(["pause", "resume"]);
      expect(machine.current).toBeUndefined();
    });

    it("leaves an owner's pause as it is when it refuses where no daemon runs", async () => {
      const owners: RunnerPauseDto = { id: "owner-1", by: "owner", reason: "maintenance", since: new Date(T0).toISOString() };
      const machine = world({ nothingRuns: true, service: "none", takesOver: false, pauseAnswer: owners, activeHere: [["33333333-3333-4333-8333-333333333333"]] });

      expect(await upgrade(machine.ports)).toEqual(refusedFor("33333333-3333-4333-8333-333333333333"));
      expect(machine.events).toEqual(["pause"]);
    });

    it("starts it where no daemon runs and nothing is open", async () => {
      const machine = world({ nothingRuns: true, service: "none", takesOver: false, newConnectsAfterMs: 5_000 });

      expect(await upgrade(machine.ports)).toEqual({ kind: "upgraded", from: OLD, to: NEW });
      expect(machine.events).toEqual(["pause", `current ${NEW}`, `start ${NEW}`, "resume"]);
    });
  });
});
