/**
 * A Task's request (`pier task block`) and its reply (`pier task answer`, approve, decline) are separate events, often
 * with other messages between them. Pairing them lets each show the other: the reply quotes what it answers, and the
 * request says who answered and jumps there. Only what is loaded is paired; an end outside the page shows alone.
 */
import type { TaskWait } from "./taskWait.ts";

/** The other end of a request or reply, as the row shows it. */
export interface HandoffEnd {
  readonly seq: number;
  readonly handle: string;
  readonly at: string;
  /** What that end did: asked, answered, discussed, approved or declined. */
  readonly kind: TaskWait["kind"];
  /** The request's first line as plain text, for a reply to quote. */
  readonly excerpt: string;
}

export interface Handoff {
  /** On a reply: what it answers. */
  readonly request?: HandoffEnd | undefined;
  /** On a request: who answered, approved or declined it. */
  readonly reply?: HandoffEnd | undefined;
  /**
   * The reply is the very next message after the request, so the two read as one exchange: neither row needs to
   * quote or point to the other.
   */
  readonly adjacent?: true | undefined;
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
 * with "; "), such as "gave it to @marlow; waits for a person's approval from @ada: …". Rows show only some of these
 * as requests, but each one replaces the request before it.
 */
const SETS_WAIT = /(?:^|; )waits for (?:something outside Pier|an answer|a person's (?:answer|approval))(?=$|: | from @|\n|;)/;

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
 * A reply answers the latest request before it that nothing has answered yet. A request a later one replaced (asked
 * again, or of someone else) stays unpaired, as the server answers only the live one.
 */
export function pairHandoffs(rows: readonly Row[]): Map<number, Handoff> {
  const pairs = new Map<number, Handoff>();
  let open: Row | undefined;
  for (const row of rows) {
    const kind = row.wait?.kind;
    if (kind === undefined) {
      // A request this page cannot show still replaces the one before it: a reply after it is not to that one.
      if (row.content !== undefined && SETS_WAIT.test(row.content)) open = undefined;
      continue;
    }
    if (REQUESTS.has(kind)) {
      open = row;
    } else if (REPLIES.has(kind)) {
      if (open !== undefined) {
        const request = { seq: open.seq, handle: open.handle, at: open.at, kind: open.wait!.kind, excerpt: handoffExcerpt(open.wait?.text ?? "") };
        const reply = { seq: row.seq, handle: row.handle, at: row.at, kind, excerpt: "" };
        const adjacent = row.seq === open.seq + 1 ? { adjacent: true as const } : {};
        pairs.set(open.seq, { reply, ...adjacent });
        pairs.set(row.seq, { request, ...adjacent });
      }
      open = undefined;
    } else {
      // Waiting on something outside Pier replaces the request too.
      open = undefined;
    }
  }
  return pairs;
}
