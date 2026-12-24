/**
 * A Task's request (`pier task block`) and its reply (`pier task answer`, approve, decline) are separate events, often
 * with other messages between them. Pairing them lets the request show the whole exchange where it was asked, with
 * both times (T-914): what was answered, by whom, when and how long after, or that it still waits, or what replaced
 * it. The reply keeps a one-line row at its own time pointing back up, or none when it directly follows. Only what is
 * loaded is paired; a reply whose request is outside the page shows alone, in full.
 */
import type { MessageDto } from "@pier/shared/protocol";

import { numbersIn, parseTaskWait, type TaskWait } from "./taskWait.ts";

/** The other end of a request or reply, as the row shows it. */
export interface HandoffEnd {
  readonly seq: number;
  readonly handle: string;
  readonly at: string;
  /** What that end did: asked, answered, discussed, approved or declined. */
  readonly kind: TaskWait["kind"];
  /** The request's first line as plain text, for a reply to quote. */
  readonly excerpt: string;
  /** On a request's reply: what the reply said, read knowing the request (an approval need not repeat it). */
  readonly wait?: TaskWait | undefined;
}

/** What ended a request nothing answered: a later request or wait replaced it, or the Task stopped waiting. */
export interface HandoffEnding {
  readonly seq: number;
  readonly at: string;
  readonly why: "replaced" | "moved_on";
}

export interface Handoff {
  /** On a reply: what it answers. */
  readonly request?: HandoffEnd | undefined;
  /** On a request: who answered, approved or declined it. */
  readonly reply?: HandoffEnd | undefined;
  /** The reply is the very next message after the request: nothing else happened in between. */
  readonly adjacent?: true | undefined;
  /** On a request nothing answered: what ended it. */
  readonly ended?: HandoffEnding | undefined;
  /** On a request nothing loaded after it answered or ended: the Task still waits on it, maybe among others (T-1155). */
  readonly open?: true | undefined;
  /**
   * The reply directly follows its request and has no row of its own: the request shows it. Not when the reply
   * starts what is new or a new day, whose divider needs its row.
   */
  readonly absorbed?: true | undefined;
}

interface Row {
  readonly seq: number;
  readonly handle: string;
  readonly at: string;
  readonly wait: TaskWait | undefined;
  /** The event's text, to notice a request the display parser does not read. */
  readonly content?: string | undefined;
}

/**
 * Any change that sets what a Task waits for, wherever it falls among the event's changes (`updateTask` joins them
 * with "; "), such as "now needs T-5 first; waits for a person's approval from @ada: …". Rows show only some of these
 * as requests, but each one replaces the request before it.
 */
const SETS_WAIT = /(?:^|; )waits for (?:something outside Pier|an answer|a person's (?:answer|approval))(?=$|: | from @|\n|;)/;
/** Of several things asked, those the Task asks no more, wherever that falls among the event's changes. */
const NO_LONGER_ASKS = /(?:^|; )no longer asks (\[\d+\](?:, \[\d+\])*)/;
/** A change of status out of waiting (`waiting → done`, `waiting → in progress`) that is not an answer or decision. */
const LEAVES_WAIT = /(?:^|; )waiting → (?:todo|backlog|in progress|done|canceled)(?=$|;)/;

const REQUESTS: ReadonlySet<TaskWait["kind"]> = new Set(["answer", "approval"]);
const REPLIES: ReadonlySet<TaskWait["kind"]> = new Set(["answered", "discussed", "approved", "declined"]);
const EXCERPT_LENGTH = 160;

/** The first line that says something, without Markdown's block marks, emphasis or a TL;DR label. */
export function handoffExcerpt(text: string): string {
  const line = text.split("\n").map((each) => each.trim()).find((each) => each !== "" && !/^(?:```|---|\*\*\*)/.test(each)) ?? "";
  const plain = line
    .replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^TL;DR[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > EXCERPT_LENGTH ? `${plain.slice(0, EXCERPT_LENGTH - 1).trimEnd()}…` : plain;
}

/**
 * A reply names the request it answers when the Task asked several things (`answered [12]: …`), and otherwise answers
 * the one that was open. A request a later one replaced (asked again, or of someone else) stays unpaired, as the server
 * answers only what is still asked, and says what replaced it. One asked beside others replaces only those it names.
 */
export function pairHandoffs(rows: readonly Row[]): Map<number, Handoff> {
  const pairs = new Map<number, Handoff>();
  const open = new Map<number, Row>();
  const end = (asked: Row, row: Row, why: HandoffEnding["why"]): void => {
    pairs.set(asked.seq, { ended: { seq: row.seq, at: row.at, why } });
    open.delete(asked.seq);
  };
  const endAll = (row: Row, why: HandoffEnding["why"]): void => {
    for (const asked of open.values()) end(asked, row, why);
  };
  /** Asked anew of the same one, a request takes the place of theirs. Any other the Task gives up has nothing in its place. */
  const endNamed = (seqs: readonly number[], row: Row): void => {
    for (const asked of seqs.flatMap((seq) => open.get(seq) ?? [])) {
      end(asked, row, row.wait !== undefined && asked.wait?.whom === row.wait.whom ? "replaced" : "moved_on");
    }
  };
  for (const row of rows) {
    const { wait } = row;
    if (wait === undefined) {
      if (row.content === undefined) continue;
      // A request this page cannot show still replaces the one before it: a reply after it is not to that one.
      if (SETS_WAIT.test(row.content)) endAll(row, "replaced");
      else if (LEAVES_WAIT.test(row.content)) endAll(row, "moved_on");
      else endNamed(numbersIn(NO_LONGER_ASKS.exec(row.content)?.[1] ?? ""), row);
      continue;
    }
    const { kind } = wait;
    if (REQUESTS.has(kind)) {
      if (wait.also) endNamed(wait.ends ?? [], row);
      else endAll(row, "replaced");
      open.set(row.seq, row);
    } else if (REPLIES.has(kind)) {
      const answered = wait.replyTo === undefined ? (open.size === 1 ? [...open.values()][0] : undefined) : open.get(wait.replyTo);
      if (answered !== undefined) {
        const asked = answered.wait!;
        const request = { seq: answered.seq, handle: answered.handle, at: answered.at, kind: asked.kind, excerpt: handoffExcerpt(asked.text) };
        // Read again knowing the request, so an approval that repeats it shows only what it adds.
        const said = (row.content === undefined ? undefined : parseTaskWait(row.content, asked)) ?? wait;
        const reply = { seq: row.seq, handle: row.handle, at: row.at, kind, excerpt: "", wait: said };
        const adjacent = row.seq === answered.seq + 1 ? { adjacent: true as const } : {};
        pairs.set(answered.seq, { reply, ...adjacent });
        pairs.set(row.seq, { request, ...adjacent });
        open.delete(answered.seq);
      }
      // The Task goes on, so whatever else is loaded of what it asked had ended before.
      if (!wait.stillWaiting) open.clear();
    } else {
      // Waiting on something outside Pier replaces the request too.
      endAll(row, "replaced");
    }
  }
  for (const seq of open.keys()) pairs.set(seq, { open: true });
  return pairs;
}

/** The workroom's events as `pairHandoffs` reads them: what a person or an agent did, not what the server reports. */
export const handoffRows = (messages: readonly MessageDto[]): Row[] =>
  messages
    .filter((message) => message.kind === "event" && message.by_server !== true)
    .map((message) => ({ seq: message.conv_seq, handle: message.sender_handle, at: message.created_at, wait: parseTaskWait(message.content), content: message.content }));

/**
 * The requests that `eventId` took the place of, the latest first, by the ids of their events: the same thing put anew
 * before anyone answered. One that was answered or given up is not among them, nor any before it; nor is one put to
 * someone else or for something else, nor any before that. Nothing is when the messages loaded do not reach back to it.
 */
export function replacedRequests(messages: readonly MessageDto[], eventId: string | null): string[] {
  const rows = handoffRows(messages);
  const pairs = pairHandoffs(rows);
  const waits = new Map(rows.map(({ seq: of, wait }) => [of, wait]));
  const replaced: string[] = [];
  let seq = messages.find((message) => message.id === eventId)?.conv_seq;
  while (seq !== undefined) {
    const by = seq;
    const before = messages.findLast((message) => {
      const ended = message.conv_seq < by ? pairs.get(message.conv_seq)?.ended : undefined;
      return ended?.why === "replaced" && ended.seq === by;
    });
    const [was, now] = [before && waits.get(before.conv_seq), waits.get(by)];
    if (before === undefined || was?.whom === undefined || was.whom !== now?.whom || was.kind !== now.kind) break;
    replaced.push(before.id);
    seq = before.conv_seq;
  }
  return replaced;
}

/**
 * A request something answered, approved, declined or replaced: the Task no longer waits on it, so its row must not
 * show the `→ waiting` it once caused (on a phone that reads as the Task's state now, T-936). Its outcome says what
 * happened instead. Unpaired requests (the answer may be off the page) and the open one still show it.
 */
export function requestSettled(handoff: Handoff | undefined): boolean {
  return handoff?.reply !== undefined || handoff?.ended !== undefined;
}

/** How long from one time to another, roughly: `under a minute`, `12 min`, `3 h`, `2 d`. */
export function roughSpan(from: string, to: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

/** Only fold text the open request above this workroom is actually showing. An event may add an urgency
 * reason or another change after the note, and older requests can have exactly the same words. */
export function repeatsPinnedRequest(
  pinned: { id: string; text: string } | undefined,
  eventId: string,
  wait: TaskWait,
  handoff: Handoff | undefined,
): boolean {
  return pinned?.id === eventId && handoff?.open === true && (wait.kind === "answer" || wait.kind === "approval") &&
    wait.text.trim() !== "" && wait.text.trim() === pinned.text;
}
