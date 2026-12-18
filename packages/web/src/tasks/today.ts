/**
 * How the Today page (T-422) arranges a day: what it closed and what it left moving, by project (a Task's Home),
 * the merged pull requests its closings recorded, and, for today only, what waits on the person and what is stuck.
 * Nothing here touches the page.
 */

import type { TaskDayEntryDto, TaskDto, TaskMergedPrDto } from "@pier/shared/protocol";

import { matchesBoardFilters, type BoardColumn, type HomeFilterValue, type TaskCard } from "./board.ts";

/** How many rows of a project a section shows before "Show more". */
export const ROWS_PER_PROJECT = 5;
/** A Task waiting on someone else, or outside Pier, this long is stuck. */
export const STUCK_WAIT_MS = 24 * 60 * 60 * 1000;

/** The Tasks of one project, the latest first. `key` is the Home's target, or `none`. */
export interface DayGroup {
  readonly key: string;
  readonly name: string;
  readonly entries: readonly TaskDayEntryDto[];
}

export interface DayView {
  readonly done: readonly DayGroup[];
  readonly doneCount: number;
  readonly canceled: readonly TaskDayEntryDto[];
  readonly moving: readonly DayGroup[];
  readonly movingCount: number;
  /** Each pull request the day's closings recorded as merged, once. */
  readonly mergedPrs: readonly TaskMergedPrDto[];
  /** Of `mergedPrs`, those this server's build does not list. */
  readonly notInBuild: number;
}

const homeKey = (task: Pick<TaskDto, "home">): string => task.home?.target ?? "none";
const homeName = (task: Pick<TaskDto, "home">): string => task.home?.target ?? "No Home";
const latestFirst = (one: TaskDayEntryDto, other: TaskDayEntryDto): number => Date.parse(other.at) - Date.parse(one.at);

/** Groups by Home, the biggest group first (by name among equals), each group the latest first. */
export function groupByProject(entries: readonly TaskDayEntryDto[]): DayGroup[] {
  const groups = new Map<string, { name: string; entries: TaskDayEntryDto[] }>();
  for (const entry of entries) {
    const key = homeKey(entry.task);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { name: homeName(entry.task), entries: [entry] });
    else group.entries.push(entry);
  }
  return [...groups]
    .map(([key, group]) => ({ key, name: group.name, entries: group.entries.toSorted(latestFirst) }))
    .toSorted((one, other) => other.entries.length - one.entries.length || one.name.localeCompare(other.name));
}

/** Each pull request once, by repository (in any case) and number. */
export function uniquePrs(entries: readonly TaskDayEntryDto[]): TaskMergedPrDto[] {
  const seen = new Map<string, TaskMergedPrDto>();
  for (const entry of entries) {
    for (const pr of entry.merged_prs) {
      const key = `${pr.repo.toLowerCase()}#${pr.number}`;
      if (!seen.has(key)) seen.set(key, pr);
    }
  }
  return [...seen.values()];
}

const inHome = (task: Pick<TaskDto, "assignee" | "home">, home: HomeFilterValue): boolean =>
  matchesBoardFilters(task, { assignee: "all", home });

/** The day as the page shows it, for the projects `home` keeps. */
export function arrangeDay(entries: readonly TaskDayEntryDto[], home: HomeFilterValue): DayView {
  const kept = entries.filter((entry) => inHome(entry.task, home));
  const done = kept.filter((entry) => entry.kind === "done");
  const moving = kept.filter((entry) => entry.kind === "moving");
  const mergedPrs = uniquePrs(done);
  return {
    done: groupByProject(done),
    doneCount: done.length,
    canceled: kept.filter((entry) => entry.kind === "canceled").toSorted(latestFirst),
    moving: groupByProject(moving),
    movingCount: moving.length,
    mergedPrs,
    notInBuild: mergedPrs.filter((pr) => pr.deployed === false).length,
  };
}

/** The projects a day names, for the filter: by Home target, `none` for Tasks without one. */
export function dayProjects(entries: readonly TaskDayEntryDto[]): { readonly value: HomeFilterValue; readonly label: string }[] {
  const seen = new Map<HomeFilterValue, string>();
  for (const { task } of entries) {
    const target = task.home?.target;
    seen.set(target === undefined ? "none" : (target as `#${string}`), homeName(task));
  }
  return [...seen].map(([value, label]) => ({ value, label })).toSorted((one, other) => one.label.localeCompare(other.label));
}

/** Why a Task is stuck. */
export type StuckReason =
  | { readonly kind: "nobody" }
  | { readonly kind: "waiting"; readonly on: string | null; readonly since: string };

export interface StuckCard {
  readonly card: TaskCard;
  readonly reason: StuckReason;
}

/**
 * What waits on the person now (the Board's Waiting on you), what they put off (Later, T-687: never stuck), and what is
 * stuck: the Tasks nobody is on (`ball`), and Tasks waiting on someone else's answer or outside Pier for `STUCK_WAIT_MS` or
 * longer (what was said meanwhile aside).
 */
export function needsAttention(
  columns: readonly BoardColumn[] | undefined,
  now: number,
  home: HomeFilterValue,
): { readonly waitingOnYou: readonly TaskCard[]; readonly later: readonly TaskCard[]; readonly stuck: readonly StuckCard[] } | undefined {
  if (columns === undefined) return undefined;
  const cards = (id: BoardColumn["id"]): TaskCard[] =>
    (columns.find((column) => column.id === id)?.cards ?? []).filter((card) => inHome(card.task, home));
  const stuck: StuckCard[] = columns
    .flatMap((column) => column.cards)
    .filter((card) => card.ball.state === "nobody" && inHome(card.task, home))
    .map((card) => ({ card, reason: { kind: "nobody" } }));
  for (const card of cards("waiting")) {
    const { task } = card;
    const since = task.waiting_since;
    if (task.status !== "waiting" || card.waitsOnMe || since === null) continue;
    if (task.waiting_on !== "answer" && task.waiting_on !== "external") continue;
    if (now - Date.parse(since) < STUCK_WAIT_MS) continue;
    stuck.push({ card, reason: { kind: "waiting", on: task.waiting_on === "external" ? null : task.waiting_for, since } });
  }
  const later = (columns.find((column) => column.id === "requests")?.later ?? []).filter((card) => inHome(card.task, home));
  return { waitingOnYou: cards("requests"), later, stuck };
}

/** How a stuck Task's reason reads on its row. */
export function stuckLabel(reason: StuckReason): string {
  if (reason.kind === "nobody") return "Nobody on it";
  return reason.on === null ? "Waiting outside Pier" : `Waiting on @${reason.on}`;
}
