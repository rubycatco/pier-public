/**
 * What a change to a Task was, for the server to read (T-2604). `updateTask` records each change in the workroom as an
 * event: its sentence is for people, and this key of its metadata says the same in fields. Whether a person's answer is
 * taken up as a Task is closed (answerTakenUp.ts), what a review is given of the Task (panels/taskContext.ts) and the
 * Board's trends (taskDay.ts) go by the fields, so that a sentence can be reworded without changing any of them.
 *
 * Whom the change asks, for what and in which words is said by the keys of asks.ts, and which question an answer is for by
 * its `answers`. A change none of the fields is for, such as a new title, still has the key, empty.
 *
 * An event from before this key was written is read from its sentence instead, in one place (taskFlow.ts).
 */

import type { TaskDecision, TaskStatus } from "@pier/shared/protocol";

import { readSentence, type InWords } from "./taskFlow.ts";

export const TASK_CHANGE_KEY = "task_change";

/** How whoever was asked settled a question or a request, and their own words: an answer's always, a decision's when it had a note. */
export interface Settled {
  readonly as: "answered" | TaskDecision;
  readonly words?: string | undefined;
}

/** What is kept under `TASK_CHANGE_KEY`: only what the change did. */
export interface EventChange {
  readonly status?: { readonly from: TaskStatus; readonly to: TaskStatus };
  readonly settled?: Settled;
  /** What the Task asked until this change and asks no more, by `conv_seq`: answered, decided, replaced or withdrawn. */
  readonly asks_ended?: readonly number[];
  /**
   * In place of `asks_ended` when something that ended has no number to go by, as for a Task that waits since before its
   * question was kept with it (asks.ts): what the Task goes on asking, by `conv_seq`. All else it asked has ended. An answer
   * or a decision that has this names no event (`answers`), and was for that question, not for one asked beside it.
   */
  readonly still_asks?: readonly number[];
  /** The pull requests this change recorded as merged, as `owner/name#number`; not those the Task had already. */
  readonly merged?: readonly string[];
}

/** What an event of a workroom did to its Task: nothing, for one that is no change to it. */
export function readChange(event: { readonly content: string; readonly metadata: Readonly<Record<string, unknown>> }): EventChange & InWords {
  const change = event.metadata[TASK_CHANGE_KEY] as EventChange | undefined;
  return change ?? readSentence(event.content);
}

/** What a change that leaves only `others` of the `open` asks is kept as having ended. */
export function asksEnded<T extends { readonly seq: number | null }>(open: readonly T[], others: readonly T[]): Pick<EventChange, "asks_ended" | "still_asks"> {
  const ended = open.filter((ask) => !others.includes(ask));
  if (ended.length === 0) return {};
  // Only the one the Task's own fields name can lack a number, so none that stays does when it is that one that ended.
  if (ended.some((ask) => ask.seq === null)) return { still_asks: others.flatMap((ask) => ask.seq ?? []) };
  return { asks_ended: ended.flatMap((ask) => ask.seq ?? []) };
}

/** Of what a Task asked, oldest first, what it still asks after the change. What the change asks itself is not among it. */
export function stillAskedAfter<T extends { readonly seq: number }>(asks: readonly T[], change: EventChange & InWords): T[] {
  if (change.status !== undefined || change.endsAll === true) return [];
  if (change.still_asks !== undefined) return asks.filter((ask) => change.still_asks?.includes(ask.seq));
  return asks.filter((ask) => change.asks_ended?.includes(ask.seq) !== true);
}
