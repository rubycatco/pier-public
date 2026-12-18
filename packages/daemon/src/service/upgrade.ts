/**
 * `pier daemon upgrade`: changes the version this machine's daemon runs without cutting a turn short.
 *
 *  1. Fetch the package the server offers (or take a local one), check its digest, install it into
 *     `runner/versions/<version>`, and ask the new version offline what it is. Nothing has changed yet.
 *  2. Pause the runner on the server under a name of this upgrade's own (runs/runnerPause.ts on the server). The
 *     server gives the runner no new work from then on, across reconnects, until this upgrade lifts its pause.
 *  3. Wait until the old daemon is quiet: from its `runner/drain.json` (service/drainStatus.ts), or, from a daemon
 *     too old to write one, from the server: none of its Runs left open (each closed on its own as it came to rest)
 *     and nothing in hand, for a while. At most `waitMs`; past that, say what is still open, lift the pause, and
 *     change nothing.
 *     A daemon whose Runs run in processes of their own (`keeps_runs`, T-1138) is quiet once it has handed on all it
 *     was given, whatever its Runs are doing: they go on, and the next daemon takes them over.
 *     At rest, an older daemon that drains stops its Runs while it is still connected, and the server ends them as
 *     stopped, which leaves their sessions to be resumed. At most `stopMs`; past that, say what the server holds
 *     open, lift the pause, and change nothing: the old daemon was never stopped.
 *  4. Stop the old daemon (launchd), or ask whoever started it to, and wait for the server to see it go. When it went
 *     with anything still open on the server (it was killed, or is too old to stop its Runs first and they did not
 *     end within `stopMs`), the new version is not started: the old one is, and the pause is lifted once the
 *     server has a `runner:ready` from it again. One that does not come back leaves the computer paused. The Runs
 *     of a daemon that keeps them stay open on the server: the new version reports them as its own.
 *  5. Point `current` at the new version and start the service. The pause holds meanwhile.
 *  6. Once the server has a `runner:ready` newer than the old daemon's last, from this version and commit, while
 *     this upgrade's pause still holds, lift the pause. When none comes in time, point `current` back, start the
 *     old version, and lift the pause once it is back (or leave it, as above).
 *
 * A request to the server that fails or times out while a step waits is no news: the wait goes on until its own
 * deadline, so one lost answer does not throw it away (T-211).
 *
 * Every step talks to the server and launchd through `UpgradePorts`, so that tests run it on a clock of their own.
 */

import { randomUUID } from "node:crypto";

import type { RunnerPackageMetadata, RunnerPauseDto, RunnerSelfResponse } from "@pier/shared/protocol";

import { DRAIN_STATUS_FRESH_MS, type DrainStatus } from "./drainStatus.ts";

/** What the server offers as the version to run (`GET /api/runner/package`). */
export type OfferedPackage = RunnerPackageMetadata;

/** What a version says of itself, asked offline (`pier daemon version --json`). */
export interface SelfReport {
  /** As it reports itself to the server: `0.2.0+c42b733017ab`. */
  readonly version: string;
  readonly sha: string | undefined;
  readonly protocols: readonly number[];
}

export type PauseAnswer =
  | { readonly kind: "paused"; readonly pause: RunnerPauseDto }
  | { readonly kind: "paused_by_another"; readonly pause: RunnerPauseDto }
  /** The server is older than pauses: it cannot hold the runner while it changes version. */
  | { readonly kind: "unsupported" };

/** The server's answer to announcing, under this upgrade's pause, that busy Task Runs are stopped after a while (T-737). */
export type AnnounceAnswer =
  | { readonly kind: "announced"; readonly interrupt_at: string; readonly announced: readonly string[]; readonly blocking: readonly string[] }
  | { readonly kind: "not_paused" | "no_report" | "unsupported" };

/** The server's answer to stopping what was announced and is due: all of it, or nothing and what blocks. */
export type InterruptAnswer =
  | { readonly kind: "interrupted"; readonly stopped: readonly string[] }
  | { readonly kind: "blocked"; readonly blocking: readonly string[] }
  | { readonly kind: "not_paused" | "no_report" | "unsupported" };

export interface UpgradePorts {
  /** What the server knows of this runner now. */
  describe(): Promise<RunnerSelfResponse>;
  pause(id: string, reason: string): Promise<PauseAnswer>;
  /** Asks the server to announce that what keeps the daemon busy is stopped after `minutes`. */
  announce(id: string, minutes: number): Promise<AnnounceAnswer>;
  /** Asks the server to stop what was announced and is due. */
  interrupt(id: string): Promise<InterruptAnswer>;
  /** Lifts this upgrade's pause; nothing when it is gone already. */
  resume(id: string): Promise<void>;
  /** Fetches the package to install, checks it, and installs it into a version directory; returns that directory. */
  prepare(): Promise<{ readonly versionDirectory: string; readonly report: SelfReport; readonly offered: OfferedPackage | undefined }>;
  readDrainStatus(): Promise<DrainStatus | undefined>;
  /** Whether the process that wrote a drain record still runs, as the same process. */
  isAlive(pid: number, startMark: string | null): Promise<boolean>;
  currentVersion(): Promise<string | undefined>;
  /** The directory of a kept version. */
  versionDirectory(version: string): string;
  pointCurrent(versionDirectory: string): Promise<void>;
  /** How the daemon runs now: a service of launchd's or systemd's (this command's, or the checkout script's), or otherwise. */
  service(): Promise<"ours" | "script" | "none">;
  /** Whether a daemon process runs on this home, connected or not, as its pid file says. */
  daemonRunning(): Promise<boolean>;
  /** Stops the service and leaves it unloaded; for the checkout script's, keeps its plist to go back to. */
  stopService(): Promise<void>;
  /** Writes this command's plist when it is not there yet, and starts the service from `current`. */
  startService(): Promise<void>;
  /** Puts the checkout script's plist back and starts it, after a first move from a checkout failed. */
  restoreScriptService(): Promise<void>;
  /** Removes this command's plist, after a first move from a daemon launchd did not run failed. */
  removeService(): Promise<void>;
  readonly clock: { now(): number; sleep(ms: number): Promise<void> };
  print(line: string): void;
  /**
   * From here on the old daemon is stopped: being called off (Ctrl-C) would leave none running, so it no longer can be.
   * False when it was called off already, before this: then nothing may be stopped, and the upgrade lifts its pause.
   */
  beyondCallingOff(): boolean;
}

export interface UpgradeLimits {
  /** How long the old daemon may take to come to rest. */
  readonly waitMs: number;
  /** How long a daemon not run by launchd may take to be stopped by whoever started it. */
  readonly stopByHandMs: number;
  /** How long launchd's daemon may take to go, and the server to end its Runs. */
  readonly stopMs: number;
  /** How long the new version may take to connect and say what it is. */
  readonly connectMs: number;
  /** How long a daemon that writes no drain record must look quiet from the server before it counts as quiet. */
  readonly quietFromServerMs: number;
  readonly pollMs: number;
  /**
   * `--interrupt-after`: how long busy Task Runs are given, once announced, before the server is asked to stop them
   * (T-737). Absent: nothing is stopped, and the upgrade waits as long as `waitMs`.
   */
  readonly interruptAfterMs?: number | undefined;
}

export const UPGRADE_LIMITS: UpgradeLimits = {
  waitMs: 15 * 60_000,
  stopByHandMs: 15 * 60_000,
  stopMs: 60_000,
  connectMs: 2 * 60_000,
  quietFromServerMs: 30_000,
  pollMs: 2_000,
};

export type UpgradeOutcome =
  /** `stillPaused`: the server could not be told to lift the pause; the new version runs, and the computer takes work once a person resumes it. */
  | { readonly kind: "upgraded"; readonly from: string | undefined; readonly to: string; readonly stillPaused?: string }
  | { readonly kind: "already"; readonly version: string }
  | { readonly kind: "refused"; readonly reason: string }
  /** The old version came to no rest in time and goes on taking work; nothing changed. */
  | { readonly kind: "timed_out"; readonly busy: readonly string[]; readonly stillPaused?: string }
  /**
   * The old daemon came to rest and stopped its Runs, still connected, but the server did not end them within
   * `stopMs`: the daemon was never stopped, and takes work again (its Runs' sessions are resumed on the next message).
   */
  | { readonly kind: "not_ended"; readonly open: readonly string[]; readonly stillPaused?: string }
  /** Someone lifted the pause while the old version came to rest; nothing changed. */
  | { readonly kind: "pause_lifted"; readonly by: string }
  /**
   * The new version did not connect in time: `current` points back at the old one, started again. `reconnected`:
   * the server has the old build again; `restored`: and the pause was lifted, so it takes work. Otherwise the
   * pause stays until a person resumes the computer.
   */
  | { readonly kind: "rolled_back"; readonly reason: string; readonly reconnected: boolean; readonly restored: boolean }
  /**
   * The old daemon went with Runs, side questions or resets still open on the server, which no new version can
   * finish for it: the new one was never started, and the old one is started again (`reconnected`, `restored` as above).
   */
  | { readonly kind: "held_back"; readonly open: readonly string[]; readonly reconnected: boolean; readonly restored: boolean };

/** The upgrade was called off (Ctrl-C) before it stopped anything: its pause is lifted, and nothing changed. */
class CalledOff extends Error {
  constructor() {
    super("Called off");
  }
}

class Stop extends Error {
  readonly outcome: UpgradeOutcome;
  constructor(outcome: UpgradeOutcome) {
    super(outcome.kind);
    this.outcome = outcome;
  }
}

const describeBusy = (status: DrainStatus): string[] => {
  const lines = status.busy.map((run) => `@${run.agent}${run.task === null ? "" : ` on ${run.task}`} (Run ${run.run_id}): ${run.why}`);
  const { frames, side_questions: asked, limit_resets: resets, settles, accounts = 0 } = status.in_flight;
  if (frames > 0) lines.push(`${frames} frame(s) from the server still being handled`);
  if (asked > 0) lines.push(`${asked} side question(s) being answered`);
  if (resets > 0) lines.push(`${resets} limit reset(s) being spent`);
  if (settles > 0) lines.push(`${settles} worktree(s) being settled`);
  if (accounts > 0) lines.push(`${accounts} account request(s) being answered`);
  return lines;
};

/**
 * What the server still holds open of the old daemon's: Runs not yet ended (unless the next daemon takes them over),
 * side questions and resets not yet answered.
 */
const leftOpen = (seen: RunnerSelfResponse, keepsRuns = false): string[] => [
  ...(keepsRuns ? [] : seen.runs).map((run) => `@${run.agent}${run.task === null ? "" : ` on ${run.task}`} (Run ${run.id}): ${run.at_work ? "in a turn" : "not ended"} on the server`),
  ...(seen.in_flight.side_questions > 0 ? [`${seen.in_flight.side_questions} side question(s) not yet answered`] : []),
  ...(seen.in_flight.limit_resets > 0 ? [`${seen.in_flight.limit_resets} limit reset(s) not yet answered`] : []),
];

export async function upgrade(ports: UpgradePorts, limits: UpgradeLimits = UPGRADE_LIMITS): Promise<UpgradeOutcome> {
  const { clock, print } = ports;
  const before = await ports.describe();

  const { versionDirectory, report, offered } = await ports.prepare();
  if (offered !== undefined) {
    if (report.sha !== offered.gitSha || !(report.version === offered.version || report.version.startsWith(`${offered.version}+`))) {
      return { kind: "refused", reason: `The package says it is ${report.version} of ${report.sha ?? "no commit"}, not ${offered.version} of ${offered.gitSha} as the server offers it.` };
    }
  }
  if (!report.protocols.some((version) => before.server_protocols.includes(version))) {
    return {
      kind: "refused",
      reason: `${report.version} speaks protocol ${report.protocols.join(", ")}, and the server ${before.server_protocols.join(", ")}: it would be given no work.`,
    };
  }
  // Asked before the pause, which nothing then lies between and the cleanup below.
  const service = await ports.service();
  // Only this command's service counts as done: the same build run by hand, or by the checkout's script, still moves
  // to the service, or closing its terminal would take the computer offline.
  if (service === "ours" && before.runner.online && before.runner.version === report.version && before.runner.build_sha === (report.sha ?? null)) {
    return { kind: "already", version: report.version };
  }
  // The version `current` points at, which going back points it at again; none for a daemon run from a checkout.
  const previous = await ports.currentVersion();
  const from = previous ?? before.runner.version ?? undefined;

  // No daemon at all, as the server and this home see it: nothing to wait for, and no Run to cut short.
  if (service === "none" && !before.runner.online && !(await ports.daemonRunning())) {
    return startWhereNothingRuns(ports, { versionDirectory, report, previous, from, baseline: before.runner.connected_at, limits });
  }

  const pauseId = `upgrade-${randomUUID()}`;
  let paused: PauseAnswer;
  const pausedAt = clock.now();
  try {
    paused = await ports.pause(pauseId, `Changing to ${report.version}`);
  } catch (error) {
    // The server may have paused the computer and the answer been lost: lift the pause it would be under.
    await liftPause(ports, pauseId, limits);
    throw error;
  }
  if (paused.kind === "unsupported") {
    return { kind: "refused", reason: "The server cannot pause this computer while its daemon changes version: upgrade the server first." };
  }
  if (paused.kind === "paused_by_another") {
    return {
      kind: "refused",
      reason: `The computer is paused by ${paused.pause.by === "owner" ? "an owner" : "another upgrade"} since ${paused.pause.since}. Resume it on the Computers page first.`,
    };
  }

  /**
   * Reads the server, and stops the upgrade when its pause is no longer there: someone lifted it. A request that fails
   * or times out is no news (undefined): the waits below go on until their own deadline, so that one lost answer does
   * not throw a whole wait away.
   */
  const look = async (): Promise<RunnerSelfResponse | undefined> => {
    const seen = await ports.describe().catch(() => undefined);
    if (seen === undefined) return undefined;
    if (seen.runner.pause?.id !== pauseId) throw new Stop({ kind: "pause_lifted", by: seen.runner.pause === null ? "someone" : `pause ${seen.runner.pause.id}` });
    return seen;
  };
  const stillPaused = `The computer stays paused (${pauseId}) until the old daemon runs again and it is resumed on the Computers page.`;

  /**
   * Whether the old daemon went, offline as the server sees it, and its process is gone as its drain record says.
   * Without that evidence (a daemon too old to write one) it is not taken for gone, however long it is away: its
   * connection may have dropped in a turn, and it is waited for until it comes back or the wait runs out.
   */
  let offlineSince: number | undefined;
  /** The process the old daemon's drain record named, once one was seen: what tells it gone from away. */
  let recordedProcess: { readonly pid: number; readonly startMark: string | null } | undefined;
  /** Whether that process has ended; undefined for a daemon that wrote no record. */
  const processEnded = async (): Promise<boolean | undefined> => {
    const status = await ports.readDrainStatus();
    if (status !== undefined && status.pause_id === pauseId) recordedProcess = { pid: status.pid, startMark: status.start_mark };
    return recordedProcess === undefined ? undefined : !(await ports.isAlive(recordedProcess.pid, recordedProcess.startMark));
  };
  const wentAway = async (seen: RunnerSelfResponse): Promise<boolean> => {
    if (seen.runner.online) {
      offlineSince = undefined;
      return false;
    }
    offlineSince ??= clock.now();
    return (await processEnded()) === true;
  };

  // The server's last `runner:ready` from the old daemon: the new version, or the old one brought back, must be newer.
  let baseline = before.runner.connected_at;
  // What the old daemon said it is: only that build, connected again, counts as the old one back.
  const old = { version: before.runner.version, sha: before.runner.build_sha };
  // Once the old daemon was stopped, every way out starts a daemon again before the pause is lifted.
  let stopped = false;
  let switched = false;
  try {
    // --- 3. The old version comes to rest and, when it can, stops its Runs while it is still connected. ---
    print(`Paused this computer on the server; waiting for its daemon to finish what it is doing (at most ${Math.round(limits.waitMs / 60_000)} minutes).`);
    const interruption = limits.interruptAfterMs === undefined ? undefined : interruptAfter(ports, pauseId, limits.interruptAfterMs);
    const waitUntil = clock.now() + limits.waitMs;
    let quietFromServerSince: number | undefined;
    let lastBusy: string[] = [];
    let released = false;
    let keepsRuns = false;
    /** The server's last answer: what step 4 starts from. */
    let gone: RunnerSelfResponse | undefined;
    for (;;) {
      const seen = await look();
      if (seen !== undefined) {
        gone = seen;
        // It went on its own: what it left open is looked at below, before anything changes.
        if (await wentAway(seen)) break;
        const status = await ports.readDrainStatus();
        const ours =
          status !== undefined &&
          status.pause_id === pauseId &&
          clock.now() - status.written_at < DRAIN_STATUS_FRESH_MS &&
          (await ports.isAlive(status.pid, status.start_mark));
        if (ours) {
          recordedProcess = { pid: status.pid, startMark: status.start_mark };
          lastBusy = describeBusy(status);
          // A daemon that writes no `released` stops no Runs before it goes: the server is asked after it went.
          if (seen.runner.online && status.quiet && status.released !== false) {
            released = status.released === true;
            keepsRuns = status.keeps_runs === true;
            break;
          }
        } else if (seen.runner.online) {
          // A daemon from before drains writes nothing, and stops no Runs before it goes: it is quiet once the server
          // holds nothing of it open, every session closed as it came to rest on its own, held for a while.
          lastBusy = leftOpen(seen);
          if (lastBusy.length > 0) quietFromServerSince = undefined;
          else quietFromServerSince ??= clock.now();
          if (quietFromServerSince !== undefined && clock.now() - quietFromServerSince >= limits.quietFromServerMs) break;
        } else {
          quietFromServerSince = undefined;
        }
      }
      if (interruption !== undefined && seen !== undefined && seen.runner.online) await interruption.step();
      if (clock.now() >= waitUntil) {
        const away = gone === undefined || gone.runner.online ? [] : [`the daemon has not been connected since ${new Date(offlineSince ?? clock.now()).toISOString()}`];
        const unanswered = gone === undefined ? ["the server did not answer"] : ["the daemon said nothing of how it stands"];
        throw new Stop({ kind: "timed_out", busy: [...away, ...(lastBusy.length > 0 ? lastBusy : away.length > 0 ? [] : unanswered)] });
      }
      await clock.sleep(limits.pollMs);
    }

    // --- 3b. Released, the old daemon is still connected: the server ends its Runs before it is stopped. ---
    if (released) {
      const endedBy = clock.now() + limits.stopMs;
      for (;;) {
        const seen = await look();
        if (seen !== undefined) {
          gone = seen;
          if (await wentAway(seen)) break;
          if (seen.runner.online && leftOpen(seen).length === 0) break;
        }
        // The old daemon runs on, never stopped: lifting the pause gives it work again.
        if (clock.now() >= endedBy) throw new Stop({ kind: "not_ended", open: leftOpen(gone) });
        await clock.sleep(limits.pollMs);
      }
    }

    // --- 4. The old version goes; nothing it began may be left open on the server. ---
    // Each wait above ends on an answer from the server, which this starts from.
    baseline = gone.runner.connected_at;
    // Called off in the last poll of a wait, whose answers came all the same (T-419): nothing is stopped.
    if (!ports.beyondCallingOff()) throw new CalledOff();
    if (service !== "none") {
      // Also when it went on its own: launchd would start it again.
      if (gone.runner.online) print("The daemon is at rest: stopping it.");
      stopped = true;
      await ports.stopService();
    } else if (gone.runner.online) {
      print("The daemon that runs now was not started by the service. Stop it where it runs (Ctrl-C in its terminal); waiting for it to go.");
    }
    const goneBy = clock.now() + (service === "none" ? limits.stopByHandMs : limits.stopMs);
    // Gone from the server and, when its drain record named its process, ended: a connection lost meanwhile is
    // not the daemon stopped, and its replacement would find the home still held.
    // Whether the server answered the last time it was asked since the service was stopped: an answer from before
    // the stop, or one followed by requests that failed, is no evidence that the old daemon is still there.
    let answered = service === "none";
    while (gone.runner.online || (await processEnded()) === false) {
      if (clock.now() >= goneBy) {
        // Nobody stopped it by hand: nothing changed. Launchd's that would not go: a person looks at it, paused.
        if (service === "none") throw new Stop({ kind: "timed_out", busy: ["the old daemon was not stopped"] });
        // Nothing now says it is still there: it was stopped, so it is started again before the pause is lifted.
        if (!answered) throw new Error("The server did not answer after the old daemon's service was stopped");
        print(`The old daemon is still connected after launchd stopped its service. ${stillPaused}`);
        return { kind: "held_back", open: ["the old daemon did not stop"], reconnected: false, restored: false };
      }
      await clock.sleep(limits.pollMs);
      const seen = await look();
      answered = seen !== undefined;
      if (seen !== undefined) gone = seen;
    }
    stopped = true;
    // A daemon that closes says its Runs stopped as it goes; one that was killed says nothing, and what it left
    // the server cannot be told by a new version: the old one comes back instead.
    const endedBy = clock.now() + limits.stopMs;
    while (leftOpen(gone, keepsRuns).length > 0 && clock.now() < endedBy) {
      await clock.sleep(limits.pollMs);
      gone = (await look()) ?? gone;
    }
    baseline = gone.runner.connected_at;
    const open = leftOpen(gone, keepsRuns);
    if (open.length > 0) {
      print(`The old daemon went with these still open on the server, so ${report.version} is not started:\n  ${open.join("\n  ")}`);
      const reconnected = await bringBack(ports, { from, previous, service, old, baseline, limits, pointBack: false });
      const restored = reconnected && (await liftPause(ports, pauseId, limits));
      if (!restored) print(stillPaused);
      return { kind: "held_back", open, reconnected, restored };
    }

    // --- 5. The new version starts. ---
    switched = true;
    await ports.pointCurrent(versionDirectory);
    await ports.startService();
    print(`Started ${report.version}; waiting for it to connect.`);

    // --- 6. It is the one the server sees; or the old one comes back. ---
    // A pause lifted meanwhile (an owner resumed the computer) does not stop the wait: once the new version is
    // connected it may already be in a turn the server gave it, which going back would cut short.
    const isNew = (seen: RunnerSelfResponse): boolean =>
      seen.runner.online && isNewer(seen.runner.connected_at, baseline) && seen.runner.version === report.version && seen.runner.build_sha === (report.sha ?? null);
    const connectBy = clock.now() + limits.connectMs;
    // A request that fails is asked again until the time is up: one lost answer must not stop a version that runs.
    const ask = (): Promise<RunnerSelfResponse | undefined> => ports.describe().catch(() => undefined);
    let seen = await ask();
    while (seen === undefined || !isNew(seen)) {
      if (clock.now() >= connectBy) throw new Error(`${report.version} did not connect within ${Math.round(limits.connectMs / 1_000)} seconds`);
      await clock.sleep(limits.pollMs);
      seen = await ask();
    }
    // The new version runs and the server has it: from here on it stays, whatever the lifting of the pause meets.
    if (seen.runner.pause?.id !== pauseId) {
      print(`The pause was lifted by ${seen.runner.pause === null ? "someone" : `pause ${seen.runner.pause.id}`} meanwhile; ${report.version} runs.`);
      return { kind: "upgraded", from, to: report.version };
    }
    if (await liftPause(ports, pauseId, limits)) {
      print(`The computer took no work for ${lasted(clock.now() - pausedAt)}.`);
      return { kind: "upgraded", from, to: report.version };
    }
    print(stillPaused.replace("the old daemon runs again and it", "it"));
    return { kind: "upgraded", from, to: report.version, stillPaused: pauseId };
  } catch (error) {
    if (!stopped) {
      if (error instanceof Stop) {
        // Lifted by someone else: there is nothing of ours to lift.
        if (error.outcome.kind === "pause_lifted" || (await liftPause(ports, pauseId, limits))) {
          if (error.outcome.kind !== "pause_lifted") print(`The computer took no work for ${lasted(clock.now() - pausedAt)}.`);
          return error.outcome;
        }
        print(stillPaused.replace("the old daemon runs again and it", "it"));
        return { ...error.outcome, stillPaused: pauseId } as UpgradeOutcome;
      }
      // The old version was never stopped: it takes work again.
      await liftPause(ports, pauseId, limits);
      throw error;
    }
    // The old daemon was stopped: whatever went wrong, it runs again before the pause is lifted.
    const reason =
      error instanceof Stop ? (error.outcome.kind === "pause_lifted" ? `The pause was lifted by ${error.outcome.by} meanwhile` : error.outcome.kind) : error instanceof Error ? error.message : String(error);
    print(`${reason}: going back to ${from ?? "the daemon that ran before"}.`);
    const reconnected = await bringBack(ports, { from, previous, service, old, baseline, limits, pointBack: switched }).catch((failed: unknown) => {
      print(`Going back failed: ${failed instanceof Error ? failed.message : String(failed)}`);
      return false;
    });
    const restored = reconnected && (await liftPause(ports, pauseId, limits));
    if (!restored) print(stillPaused);
    return { kind: "rolled_back", reason, reconnected, restored };
  }
}

/**
 * Starts the new version as the service on a computer where no daemon runs: there is nothing to wait for, but the
 * computer is paused all the same until the server is seen to have the new version, so that one which connected
 * unseen holds no turn when it is stopped again. When it does not connect, it is stopped, `current` points back where
 * it was, which leaves nothing running, as before, and the pause is lifted. An owner's pause is left as it is.
 */
async function startWhereNothingRuns(
  ports: UpgradePorts,
  {
    versionDirectory,
    report,
    previous,
    from,
    baseline,
    limits,
  }: {
    versionDirectory: string;
    report: SelfReport;
    previous: string | undefined;
    from: string | undefined;
    baseline: string | null;
    limits: UpgradeLimits;
  },
): Promise<UpgradeOutcome> {
  const { clock, print } = ports;
  const pauseId = `upgrade-${randomUUID()}`;
  let paused: PauseAnswer;
  try {
    paused = await ports.pause(pauseId, `Starting ${report.version}`);
  } catch (error) {
    await liftPause(ports, pauseId, limits);
    throw error;
  }
  if (paused.kind === "unsupported") {
    return { kind: "refused", reason: "The server cannot pause this computer while its daemon starts: upgrade the server first." };
  }
  // Paused by an owner or another upgrade: it takes no work either way, and that pause is not this one's to lift.
  const ours = paused.kind === "paused";
  /** Back to nothing running, as before: stopped while the pause holds, `current` where it was, then the pause lifted. */
  const undo = async (): Promise<void> => {
    await ports.stopService().catch(() => {});
    if (previous !== undefined) await ports.pointCurrent(ports.versionDirectory(previous)).catch(() => {});
    if (ours) await liftPause(ports, pauseId, limits);
  };
  if (!ports.beyondCallingOff()) {
    if (ours) await liftPause(ports, pauseId, limits);
    throw new CalledOff();
  }
  try {
    await ports.pointCurrent(versionDirectory);
    await ports.startService();
  } catch (error) {
    await undo();
    throw error;
  }
  print(`No daemon ran here: started ${report.version} as the service; waiting for it to connect.`);
  const connectBy = clock.now() + limits.connectMs;
  for (;;) {
    const seen = await ports.describe().catch(() => undefined);
    if (seen !== undefined && seen.runner.online && isNewer(seen.runner.connected_at, baseline) && seen.runner.version === report.version && seen.runner.build_sha === (report.sha ?? null)) {
      if (!ours || seen.runner.pause?.id !== pauseId || (await liftPause(ports, pauseId, limits))) return { kind: "upgraded", from, to: report.version };
      return { kind: "upgraded", from, to: report.version, stillPaused: pauseId };
    }
    if (clock.now() >= connectBy) break;
    await clock.sleep(limits.pollMs).catch(() => {});
  }
  await undo();
  return { kind: "refused", reason: `${report.version} did not connect within ${Math.round(limits.connectMs / 1_000)} seconds, so it was stopped again; look at pier daemon logs` };
}

/** `4 min 05 s`. */
const lasted = (ms: number): string => {
  const seconds = Math.max(0, Math.round(ms / 1_000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, "0")} s`;
};

/**
 * `--interrupt-after`, one step per poll of the wait (T-737): each poll has the server announce, in each busy Task's
 * workroom, that its Run is stopped after `afterMs`. It says so once per Run and keeps the first time, so a Run that
 * becomes busy in a Task later (one answering a side question at first, say) is announced then, with a time of its own.
 * Once the first of those times has come, it also asks the server to stop them, each poll while something it cannot
 * stop, or a Run not yet due, still blocks. Once the server answered that it stopped them, nothing more is asked. An
 * answer that is lost may have stopped them all the same: the server ends each Run once, and says so in its Task,
 * whether or not this command heard it.
 */
function interruptAfter(ports: UpgradePorts, pauseId: string, afterMs: number): { step(): Promise<void> } {
  const { clock, print } = ports;
  const minutes = afterMs / 60_000;
  let dueAt: number | undefined;
  let done = false;
  let lastAnnounced = "";
  let lastBlocking = "";
  return {
    async step() {
      if (done) return;
      const told = await ports.announce(pauseId, minutes).catch(() => undefined);
      if (told?.kind === "unsupported") {
        print("The server cannot stop busy Runs for an upgrade: waiting for them as without --interrupt-after.");
        done = true;
        return;
      }
      if (told?.kind === "announced") {
        dueAt ??= clock.now() + afterMs;
        const text = told.announced.toSorted().join(" ");
        if (text !== lastAnnounced) {
          print(`Announced in ${told.announced.length} Task(s): what is still busy when its time comes, from ${told.interrupt_at.slice(11, 16)} UTC, is stopped then.`);
          if (told.blocking.length > 0) print(`Not to be stopped, and waited for:\n  ${told.blocking.join("\n  ")}`);
        }
        lastAnnounced = text;
      }
      if (dueAt === undefined || clock.now() < dueAt) return;
      const answer = await ports.interrupt(pauseId).catch((error: unknown) => {
        print(`Asking the server to stop what is due failed (${error instanceof Error ? error.message : String(error)}); it may have stopped them all the same, and is asked again.`);
        return undefined;
      });
      if (answer?.kind === "interrupted") {
        print(answer.stopped.length === 0 ? "Nothing was left to stop." : `Stopped ${answer.stopped.length} Run(s); each is told in its Task, and taken up again once the computer takes work.`);
        done = true;
      } else if (answer?.kind === "blocked") {
        const text = answer.blocking.join("\n  ");
        if (text !== lastBlocking) print(`Nothing stopped yet, while these keep the computer busy:\n  ${text}`);
        lastBlocking = text;
      } else if (answer?.kind === "unsupported") {
        done = true;
      }
    },
  };
}

/** Whether the server's last `runner:ready` came after `baseline`. */
const isNewer = (connectedAt: string | null, baseline: string | null): boolean =>
  connectedAt !== null && (baseline === null || Date.parse(connectedAt) > Date.parse(baseline));

/**
 * Starts the old version again, with `current` pointed back at it when it was moved (`pointBack`); true once the
 * server has a `runner:ready` newer than any before, from the build the old daemon said it was (`old`).
 */
async function bringBack(
  ports: UpgradePorts,
  {
    from,
    previous,
    service,
    old,
    baseline,
    limits,
    pointBack,
  }: {
    from: string | undefined;
    previous: string | undefined;
    service: "ours" | "script" | "none";
    old: { readonly version: string | null; readonly sha: string | null };
    baseline: string | null;
    limits: UpgradeLimits;
    pointBack: boolean;
  },
): Promise<boolean> {
  const { clock, print } = ports;
  // The last `runner:ready` before going back, which may be the new version's: the old one's must come after it.
  const since = (await ports.describe().catch(() => undefined))?.runner.connected_at ?? baseline;
  if (pointBack) await ports.stopService();
  // Also for a daemon started by hand from `current` (install --no-service): what it runs again is the old version.
  if (pointBack && previous !== undefined) await ports.pointCurrent(ports.versionDirectory(previous));
  if (service === "ours") {
    if (previous === undefined) {
      print("There is no version to go back to.");
      return false;
    }
    await ports.startService();
  } else if (service === "script") {
    await ports.restoreScriptService();
  } else {
    if (pointBack) await ports.removeService();
    print("Start the daemon you stopped again, where it ran before.");
  }
  print(`Going back to ${from ?? "the daemon that ran before"}; waiting for it to connect.`);
  const backBy = clock.now() + (service === "none" ? limits.stopByHandMs : limits.connectMs);
  for (;;) {
    // Whoever holds the pause now, the old version is back once the server has a newer `runner:ready` from it.
    // A request that fails is no news: the old version is waited for until the time is up.
    const seen = await ports.describe().catch(() => undefined);
    if (seen === undefined) {
      if (clock.now() >= backBy) return false;
      await clock.sleep(limits.pollMs);
      continue;
    }
    const isOld = seen.runner.version === (old.version ?? seen.runner.version) && (old.sha === null || seen.runner.build_sha === old.sha);
    if (seen.runner.online && isNewer(seen.runner.connected_at, since) && isOld) return true;
    if (clock.now() >= backBy) return false;
    await clock.sleep(limits.pollMs);
  }
}

/**
 * Lifts this upgrade's pause, and makes sure it is lifted: an answer lost after the server lifted it is not a
 * failure, so the server is asked again how it stands, and the lifting tried again, for `connectMs`. Never throws.
 */
async function liftPause(ports: UpgradePorts, pauseId: string, limits: UpgradeLimits): Promise<boolean> {
  const { clock } = ports;
  const by = clock.now() + limits.connectMs;
  for (;;) {
    try {
      await ports.resume(pauseId);
      return true;
    } catch (error) {
      const seen = await ports.describe().catch(() => undefined);
      if (seen !== undefined && seen.runner.pause?.id !== pauseId) return true;
      if (clock.now() >= by) {
        ports.print(`Lifting the pause failed: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
      await clock.sleep(limits.pollMs).catch(() => {});
    }
  }
}
