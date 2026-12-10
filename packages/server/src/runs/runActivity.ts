/**
 * What each Run at work is doing right now, and when its runtime last reported
 * anything in the open turn.
 *
 * Kept in memory only, never in the message stream or the database. A daemon
 * sends updates on `run:event` and its current snapshot on `runner:ready`;
 * older timestamps and frames arriving after a turn ended are ignored so
 * activity never moves backwards or comes back on an idle Run.
 */

import type { RunActivityReport } from "@pier/shared/protocol";

export interface RunActivityEntry {
  readonly summary: string | null;
  readonly lastActivityAt: string | null;
}

export interface RunActivityReader {
  get(runId: string): RunActivityEntry | undefined;
}

export interface RunActivityRegistry extends RunActivityReader {
  /**
   * Records a `run:event` report for a Run that is currently `running`.
   * Bare frames from older daemons or idle heartbeats leave the entry as it is.
   * Returns true when what callers see changed.
   */
  recordEvent(
    runnerId: string,
    runId: string,
    report: { readonly summary?: string | null | undefined; readonly lastActivityAt?: string | null | undefined },
  ): boolean;
  /**
   * Restores a reconnected daemon's snapshot after `runner:ready` has reconciled
   * which Runs still live on `runnerId` and are at work (`starting` or `running`).
   * Entries of Runs no longer at work on `runnerId` are removed, and Runs not in
   * `liveAtWorkRunIds` are ignored even if the snapshot names them.
   */
  reconcileRunner(
    runnerId: string,
    liveAtWorkRunIds: ReadonlySet<string>,
    snapshots: Readonly<Record<string, RunActivityReport>> | undefined,
  ): boolean;
  /**
   * Clears a Run's entry when its turn ends or the Run stops. When `runnerId` is
   * given, clears only an entry recorded by that runner so another runner cannot
   * wipe a live Run's activity. Returns true when an entry was removed.
   */
  clear(runId: string, runnerId?: string): boolean;
}

interface StoredEntry extends RunActivityEntry {
  readonly runnerId: string;
}

const isOlderTimestamp = (candidate: string | null, existing: string | null): boolean => {
  if (existing === null) return false;
  if (candidate === null) return true;
  return Date.parse(candidate) < Date.parse(existing);
};

export function createRunActivityRegistry(): RunActivityRegistry {
  const byRun = new Map<string, StoredEntry>();

  return {
    get(runId) {
      const found = byRun.get(runId);
      return found === undefined ? undefined : { summary: found.summary, lastActivityAt: found.lastActivityAt };
    },

    recordEvent(runnerId, runId, report) {
      if (report.summary === undefined && report.lastActivityAt === undefined) return false;
      const existing = byRun.get(runId);
      const nextAt = report.lastActivityAt !== undefined ? report.lastActivityAt : (existing?.lastActivityAt ?? null);
      if (existing !== undefined && report.lastActivityAt !== undefined && isOlderTimestamp(report.lastActivityAt, existing.lastActivityAt)) {
        return false;
      }
      const nextSummary = report.summary !== undefined ? report.summary : (existing?.summary ?? null);
      if (nextSummary === null && nextAt === null) return byRun.delete(runId);
      if (existing !== undefined && existing.runnerId === runnerId && existing.summary === nextSummary && existing.lastActivityAt === nextAt) {
        return false;
      }
      byRun.set(runId, { runnerId, summary: nextSummary, lastActivityAt: nextAt });
      return true;
    },

    reconcileRunner(runnerId, liveAtWorkRunIds, snapshots) {
      let changed = false;
      for (const [runId, entry] of byRun) {
        if (entry.runnerId === runnerId && !liveAtWorkRunIds.has(runId)) {
          byRun.delete(runId);
          changed = true;
        }
      }
      if (snapshots === undefined) return changed;

      for (const runId of liveAtWorkRunIds) {
        const snapshot = Object.hasOwn(snapshots, runId) ? snapshots[runId] : undefined;
        if (snapshot === undefined) {
          if (byRun.delete(runId)) changed = true;
          continue;
        }
        const existing = byRun.get(runId);
        if (existing !== undefined && isOlderTimestamp(snapshot.last_activity_at, existing.lastActivityAt)) continue;
        if (snapshot.summary === null && snapshot.last_activity_at === null) {
          if (byRun.delete(runId)) changed = true;
          continue;
        }
        if (
          existing === undefined ||
          existing.runnerId !== runnerId ||
          existing.summary !== snapshot.summary ||
          existing.lastActivityAt !== snapshot.last_activity_at
        ) {
          byRun.set(runId, { runnerId, summary: snapshot.summary, lastActivityAt: snapshot.last_activity_at });
          changed = true;
        }
      }
      return changed;
    },

    clear(runId, runnerId) {
      if (runnerId !== undefined && byRun.get(runId)?.runnerId !== runnerId) return false;
      return byRun.delete(runId);
    },
  };
}
