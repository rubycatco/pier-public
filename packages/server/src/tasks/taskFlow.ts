/**
 * What the sentences of older workroom events say happened to a Task (T-250). Since T-2604 `updateTask` says it in fields
 * beside the sentence (taskChange.ts); only an event without them is read here, and nothing else in the server decides by an
 * event's words. So these patterns are of sentences already written: one worded anew, or a new one, does not belong here.
 *
 * This goes in T-2604 too, eight days after the release that writes the fields is live, and in this order: the older events
 * are given the fields once, from what is read here; that is checked; then this file is deleted. Time alone is not enough.
 * The seven days the Board shows hold no older event by then, but Tasks still do, and theirs keep whom they asked (`asks`):
 * with their sentences unread, a review would take a question withdrawn or declined long ago for one still open, and the
 * next word of whoever was asked for a yes; and closing a Task would not see that a person had answered its card.
 *
 * `updateTask` wrote the parts of a change in a fixed order (`changes.join("; ")`), and an answer or a decision with a
 * fixed ending. The free text in them (an answer, what is waited for, a result, a title) may hold "; " and words that look
 * like a change, so reading stops where free text starts.
 */

import { sql } from "drizzle-orm";

import { STILL_WAITING, TASK_STATUSES, type TaskStatus } from "@pier/shared/protocol";

import { messages } from "../db/schema.ts";
import type { EventChange } from "./taskChange.ts";

/** What only a sentence is read for: newer events say it in fields of their own, or not at all. */
export interface InWords {
  /** Whom it asks, by the handle it names: null for something outside Pier, or for a person it does not name. */
  readonly asked?: { readonly whom: string | null; readonly external: boolean };
  /** Nothing the Task asked before is asked any more: something else is asked in its place, or the sentence cannot be read. */
  readonly endsAll?: true;
  /** It is a change to the Task that cannot be read to its end. */
  readonly unreadable?: true;
}

type Read = EventChange & InWords;

const HANDLE = "[a-z0-9][a-z0-9_-]{0,31}";
const TASK_REFS = "T-\\d+(?:, T-\\d+)*";
const CALLED_OFF_WAKE = `@${HANDLE}'s wake \\d+`;
const SPOKEN_STATUS = new Map<string, TaskStatus>(TASK_STATUSES.map((status) => [status.replace("_", " "), status]));
const STATUS = [...SPOKEN_STATUS.keys()].join("|");
/** What an answer or a decision ended with: it put a waiting Task back in progress, or left it waiting for the rest it asked. */
const BACK_IN_PROGRESS = "; waiting → in progress";
const GOES_ON_WAITING = `; ${STILL_WAITING}`;

/** The parts of a change, each tried only after those written before it. */
interface Part {
  readonly pattern: RegExp;
  read?(match: RegExpExecArray): Read;
  /** Free text follows, and nothing after the match is read. */
  stops?(match: RegExpExecArray): boolean;
}

const always = (): boolean => true;
const PARTS: readonly Part[] = [
  { pattern: new RegExp(`^now needs ${TASK_REFS} first`) },
  { pattern: new RegExp(`^no longer needs ${TASK_REFS}`) },
  { pattern: new RegExp(`^(?:left it to nobody|gave it to @${HANDLE})`) },
  {
    pattern: new RegExp(`^(${STATUS}) → (${STATUS})`),
    read: (m) => ({ status: { from: SPOKEN_STATUS.get(m[1] ?? "")!, to: SPOKEN_STATUS.get(m[2] ?? "")! } }),
  },
  { pattern: new RegExp(`^@${HANDLE} took it`) },
  {
    pattern: /^no longer asks (\[\d+\](?:, \[\d+\])*)/,
    read: (m) => ({ asks_ended: Array.from((m[1] ?? "").matchAll(/\d+/g), (each) => Number(each[0])) }),
  },
  { pattern: /^its pull requests were not checked: /, stops: always },
  {
    // `owner/name#12 (abc1234)`, each.
    pattern: /^merged: ([^;]*)/,
    read: (m) => ({ merged: Array.from((m[1] ?? "").matchAll(/([\w.-]+\/[\w.-]+#\d+) \(/g), (each) => each[1] ?? "") }),
  },
  { pattern: /^its merged pull requests were not all recorded: /, stops: always },
  {
    pattern: new RegExp(`^(also )?waits for (?:(something outside Pier)|an answer from @(${HANDLE})|a person's (?:answer|approval)(?: from @(${HANDLE}))?)(: |\\n\\nQuestions:\\n)?`),
    read: (m) => ({ asked: { whom: m[3] ?? m[4] ?? null, external: m[2] !== undefined }, ...(m[1] === undefined ? { endsAll: true } : {}) }),
    stops: (m) => m[5] !== undefined,
  },
  { pattern: /^(?:result|renamed to): /, stops: always },
  { pattern: /^changed its labels/ },
  // The wakes that closing the Task called off (`callOffWakesOfClosedTask`), last of all.
  { pattern: new RegExp(`^called off ${CALLED_OFF_WAKE}(?:, ${CALLED_OFF_WAKE})*`) },
];

/** An answer or a decision, with the number of what it is for when the Task asked several things. */
const SETTLED = /^(?:(answered)(?: \[(\d+)\])?: |(approved|declined)(?: \[(\d+)\])?(?=$|[:\s(;]))/;

const UNREADABLE: Read = { endsAll: true, unreadable: true };

/** Reads the sentence of an event that has no fields. Nothing, for one of another kind: none starts as a change does. */
export function readSentence(content: string): Read {
  const settled = SETTLED.exec(content);
  if (settled !== null) {
    const as = (settled[1] ?? settled[3]) as "answered" | "approved" | "declined";
    const number = settled[2] ?? settled[4];
    // A decision repeats what was asked before the note it was given: the words are both.
    const words = (ending: string): string => content.slice(settled[0].length, -ending.length);
    if (number !== undefined && content.endsWith(GOES_ON_WAITING)) return { settled: { as, words: words(GOES_ON_WAITING) }, asks_ended: [Number(number)] };
    if (content.endsWith(BACK_IN_PROGRESS)) return { settled: { as, words: words(BACK_IN_PROGRESS) }, status: { from: "waiting", to: "in_progress" } };
    return UNREADABLE;
  }

  if (!PARTS.some((part) => part.pattern.test(content))) return {};
  let read: Read = {};
  let rest = content;
  let next = 0;
  while (rest.length > 0) {
    let matched = false;
    for (const [index, part] of PARTS.entries()) {
      const match = index < next ? null : part.pattern.exec(rest);
      if (match === null) continue;
      const after = rest.slice(match[0].length);
      const stops = part.stops?.(match) === true;
      if (!stops && after !== "" && !after.startsWith("; ")) continue;
      read = { ...read, ...part.read?.(match) };
      if (stops) return read;
      rest = after.slice(2);
      next = index + 1;
      matched = true;
      break;
    }
    if (!matched) return { ...read, ...UNREADABLE };
  }
  return read;
}

/** Leaves out most events whose sentence says nothing of what a Task asked, or of an answer; `readSentence` has the last word. */
export const MAY_SAY_WHAT_IS_ASKED = sql`${messages.content} ~ ${String.raw`^(answered(: | \[)|approved|declined)|waits for (an answer from @|a person's )|(^|; )(waiting → |no longer asks \[)`}`;
