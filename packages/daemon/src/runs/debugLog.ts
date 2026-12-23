/**
 * What `pier debug report` takes from this daemon's memory (T-62): which agent and runtime each Run here is
 * for, and what went wrong in the agents' Runs, as codes.
 *
 * A code is written where the trouble arises, as a literal or from a closed list; never from an error's words,
 * which may quote a message the agent read in a direct conversation. Kept in memory: a daemon that restarts
 * starts with none.
 */

import { API_ERROR_CODES, debugReportCode, type ApiErrorCode, type DebugReportCode } from "@pier/shared/protocol";

const API_CODES: ReadonlySet<string> = new Set(API_ERROR_CODES);

/** How many codes are kept for each agent, and how many Runs are remembered at most. */
export const DEBUG_LOG_LIMITS = { errorsPerAgent: 30, runs: 500 } as const;

export interface DebugRunNote {
  readonly handle: string;
  readonly runtime: string;
}

export interface DebugLogEntry {
  readonly code: DebugReportCode | ApiErrorCode;
  /** The last time; a code that came again right after itself is counted rather than kept twice. */
  at: string;
  count: number;
}

/** What a debug report reads of the log: this daemon's own, or the daemon's as a Run's process asks it (T-1138). */
export interface DebugLogView {
  run(runId: string): DebugRunNote | undefined | Promise<DebugRunNote | undefined>;
  errorsOf(handle: string): readonly Readonly<DebugLogEntry>[] | Promise<readonly Readonly<DebugLogEntry>[]>;
}

/** What a Run's supervisor does with the log: records codes, and reads them for a report. */
export interface DebugLogUse extends DebugLogView {
  record(runId: string, code: string): void;
}

export class DebugLog {
  readonly #runs = new Map<string, DebugRunNote>();
  readonly #errors = new Map<string, DebugLogEntry[]>();
  #sandboxOpen: DebugLogEntry | undefined;
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  /** A Run of the agent's starts here. */
  noteRun(runId: string, run: { readonly handle: string; readonly runtime: string }): void {
    this.#runs.delete(runId);
    this.#runs.set(runId, { handle: run.handle, runtime: run.runtime });
    // The oldest go first; a Run of theirs that goes wrong later is then no longer told of.
    for (const oldest of this.#runs.keys()) {
      if (this.#runs.size <= DEBUG_LOG_LIMITS.runs) break;
      this.#runs.delete(oldest);
    }
  }

  run(runId: string): DebugRunNote | undefined {
    return this.#runs.get(runId);
  }

  /** Something went wrong in the Run. A code outside `DEBUG_REPORT_CODES` and `API_ERROR_CODES` is kept as `other`. */
  record(runId: string, code: string): void {
    const handle = this.#runs.get(runId)?.handle;
    if (handle === undefined) return;
    const entries = this.#errors.get(handle) ?? [];
    const kept = API_CODES.has(code) ? (code as ApiErrorCode) : (debugReportCode(code) ?? "other");
    const at = this.#now().toISOString();
    const [latest] = entries;
    if (latest?.code === kept) {
      latest.at = at;
      latest.count += 1;
      return;
    }
    entries.unshift({ code: kept, at, count: 1 });
    entries.length = Math.min(entries.length, DEBUG_LOG_LIMITS.errorsPerAgent);
    this.#errors.set(handle, entries);
  }

  /** The sandbox of the Runs here lets something through (runtime/sandboxCheck.ts): told to every agent with a Run here. */
  recordSandboxOpen(): void {
    this.#sandboxOpen = { code: "sandbox_open", at: this.#now().toISOString(), count: 1 };
  }

  /** What went wrong in the agent's Runs here, newest first, then what holds for all of them. */
  errorsOf(handle: string): readonly Readonly<DebugLogEntry>[] {
    return [...(this.#errors.get(handle) ?? []), ...(this.#sandboxOpen === undefined ? [] : [this.#sandboxOpen])].map((entry) => ({ ...entry }));
  }
}
