/**
 * `$PIER_HOME/runner/drain.json`: how a daemon whose runner is paused stands, for `pier daemon upgrade`, which
 * runs in another process and waits for the daemon to be quiet before it stops it.
 *
 * The daemon writes it while its runner is paused (`runner:paused`, or `runner:welcome` with a pause), again
 * every second and whenever something changes, and removes it once the pause is lifted or it closes. A record
 * counts only for the pause it names, from the process it names (id and start time), while it is fresh: one
 * left by a daemon that died says nothing of the next.
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { DRAIN_REPORT_EVERY_MS, type DrainBusyKind, type RunnerDrainFrame } from "@pier/shared/protocol";

import type { RunBusy } from "../runs/runSupervisor.ts";
import { runnerDirectory } from "./versions.ts";

export const drainStatusPath = (pierHome: string): string => join(runnerDirectory(pierHome), "drain.json");

/** How often a draining daemon writes its record, and how old one may be and still count. */
export const DRAIN_STATUS_EVERY_MS = 1_000;
export const DRAIN_STATUS_FRESH_MS = 10_000;

/** One Run that is not quiet, and why. */
export interface BusyRun {
  readonly run_id: string;
  readonly agent: string;
  /** `T-42` for a Run of a Task. */
  readonly task: string | null;
  readonly why: string;
}

export interface DrainStatus {
  /** The pause it drains for. */
  readonly pause_id: string;
  readonly pid: number;
  /** `ps -o lstart=` of the daemon's process, which tells it from a later process with the same id. */
  readonly start_mark: string | null;
  /** When it was written, in milliseconds since the epoch. */
  readonly written_at: number;
  /** Nothing is running and nothing is on its way: the daemon may be stopped without cutting anything short. */
  readonly quiet: boolean;
  /**
   * Under an upgrade's pause: quiet, it has stopped its Runs while still connected, and their `run:stopped` are on
   * their way to the server. Absent from a daemon that does not release (`pier daemon upgrade` then waits for the
   * server to end its Runs after the daemon went).
   */
  readonly released?: boolean;
  /**
   * Its Runs run in processes of their own, which the next daemon takes over (T-1138): `quiet` says only that it has
   * handed on all it was given, and stopping it cuts nothing short. Absent from an older daemon.
   */
  readonly keeps_runs?: boolean;
  readonly busy: readonly BusyRun[];
  /**
   * What the daemon still has in hand outside any Run's session: frames being handled, side questions, limit resets,
   * worktrees being settled, account requests (absent from a daemon older than T-649).
   */
  readonly in_flight: { readonly frames: number; readonly side_questions: number; readonly limit_resets: number; readonly settles: number; readonly accounts?: number };
}

let written = 0;

/** Writes the record in one step: a reader never sees half of one. */
export async function writeDrainStatus(pierHome: string, status: DrainStatus): Promise<void> {
  const path = drainStatusPath(pierHome);
  await mkdir(runnerDirectory(pierHome), { recursive: true, mode: 0o700 });
  written += 1;
  const staged = `${path}.${process.pid}.${written}.tmp`;
  await writeFile(staged, `${JSON.stringify(status)}\n`, { mode: 0o600 });
  await rename(staged, path);
}

export async function removeDrainStatus(pierHome: string): Promise<void> {
  await rm(drainStatusPath(pierHome), { force: true });
}

export async function readDrainStatus(pierHome: string): Promise<DrainStatus | undefined> {
  try {
    const status = JSON.parse(await readFile(drainStatusPath(pierHome), "utf8")) as DrainStatus;
    return typeof status.pause_id === "string" && typeof status.pid === "number" && typeof status.written_at === "number" ? status : undefined;
  } catch {
    return undefined;
  }
}

/** The last `runner:drain` a daemon sent on its connection, and when. */
export interface DrainReported {
  readonly text: string;
  readonly at: number;
}

/**
 * The `runner:drain` to send now for the pause `held` drains for, when what keeps the daemon busy changed since the
 * last one or `DRAIN_REPORT_EVERY_MS` passed; undefined otherwise. Records it in `held` as sent.
 */
export function drainReport(held: { readonly pause: { readonly id: string }; reported?: DrainReported | undefined }, busy: readonly RunBusy[], quiet: boolean, now: number): RunnerDrainFrame | undefined {
  const report: RunnerDrainFrame = { type: "runner:drain", pause_id: held.pause.id, busy: busy.map((run) => ({ run_id: run.runId, why: drainBusyKind(run.why) })), quiet };
  const text = JSON.stringify(report);
  if (held.reported !== undefined && held.reported.text === text && now - held.reported.at < DRAIN_REPORT_EVERY_MS) return undefined;
  held.reported = { text, at: now };
  return report;
}

/** Why a session is not quiet (`busyWith`), in words a person reads in `pier daemon upgrade`. */
export const BUSY = {
  turn: "a turn is running",
  inputOnItsWay: "input is on its way to the runtime",
  inputWaits: "input waits for its next turn",
  background: "the runtime still runs tasks of its own",
} as const;

/** What kind of business a Run's `why` is, as `runner:drain` reports it. */
export function drainBusyKind(why: string): DrainBusyKind {
  if (why === BUSY.turn) return "turn";
  if (why === BUSY.inputOnItsWay || why === BUSY.inputWaits) return "input";
  return why === BUSY.background ? "background" : "other";
}
