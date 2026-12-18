/** A read-only view of pier bg. Nothing here participates in deciding whose turn a Task is. */
import type { BackgroundOrigin, ConversationBackgroundDto } from "@pier/shared/protocol";

import { foldBackground, standingOf, type BackgroundStanding } from "../runs/backgroundStrip.ts";

export interface BoardProcess extends ConversationBackgroundDto {
  readonly origin: BackgroundOrigin;
  readonly standing: BackgroundStanding;
}

export interface RowBackground {
  readonly shown: readonly BoardProcess[];
  readonly more: number;
}

export interface BoardBackground {
  readonly processes: readonly BoardProcess[];
  readonly running: number;
  /**
   * Every process that failed, as it ended (T-1069:11 A2): a later process under another name proves no retry, so
   * only a Task's row picks by the strip's rule.
   */
  readonly failed: number;
  /** All the others that ended: finished, stopped, or with an exit code nobody saw. */
  readonly ended: number;
  /** Running when their machine was last heard from. */
  readonly offline: number;
  readonly byTask: ReadonlyMap<string, RowBackground>;
}

interface Scope {
  /** A channel's Board or a selected Home. A DM has an id too. Only work visible to everyone has no Home. */
  readonly homeId?: string | null | undefined;
  /** Only a filter on assignee or one Doc restricts the list to Tasks in the Board's pages. */
  readonly taskRefs?: ReadonlySet<string> | undefined;
}

const failed = ({ standing }: BoardProcess) => standing.tone === "failed";

/** Keep the same latest result as at the origin. A successful retry retires the failure even under a new name. */
function rowBackground(processes: readonly BoardProcess[]): RowBackground | undefined {
  const strip = foldBackground(processes);
  if (strip === undefined) return undefined;
  const shown = strip.folded.filter((entry) => entry.end === null || failed(entry)).toReversed();
  if (shown.length === 0) return undefined;
  return { shown, more: strip.ordered.filter((entry) => entry.end === null && !shown.includes(entry)).length };
}

export function boardBackground(
  entries: readonly ConversationBackgroundDto[] | undefined,
  now: number,
  { homeId, taskRefs }: Scope,
): BoardBackground | undefined {
  if (!entries?.length) return undefined;
  const matching: BoardProcess[] = [];
  const groups = new Map<string, BoardProcess[]>();
  for (const entry of entries) {
    const { origin } = entry;
    if (!origin || (homeId !== undefined && origin.home_id !== homeId)) continue;
    if (taskRefs !== undefined && !origin.tasks.some(({ ref }) => taskRefs.has(ref))) continue;
    const process = { ...entry, origin, standing: standingOf(entry, now) };
    matching.push(process);
    // A thread with multiple Tasks belongs in the list only, even if a filter left just one Task in view.
    if (origin.tasks.length !== 1) continue;
    const ref = origin.tasks[0]!.ref;
    groups.set(ref, [...(groups.get(ref) ?? []), process]);
  }
  const strip = foldBackground(matching);
  if (strip === undefined) return undefined;
  const byTask = new Map<string, RowBackground>();
  for (const [ref, group] of groups) {
    const row = rowBackground(group);
    if (row !== undefined) byTask.set(ref, row);
  }
  const running = matching.filter(({ standing }) => standing.tone === "running").length;
  const failures = matching.filter(failed).length;
  const ended = matching.filter(({ end }) => end !== null).length - failures;
  return { processes: strip.ordered, running, failed: failures, ended, offline: matching.length - running - failures - ended, byTask };
}
