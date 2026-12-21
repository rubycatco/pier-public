/**
 * A Task's request (`pier task block`) and its reply (`pier task answer`, approve, decline) are separate events, often
 * with other messages between them. Pairing them lets the request show the whole exchange where it was asked, with
 * both times (T-914): what was answered, by whom, when and how long after, or that it still waits, or what replaced
 * it. The reply keeps a one-line row at its own time pointing back up, or none when it directly follows. Only what is
 * loaded is paired; a reply whose request is outside the page shows alone, in full.
 */
import { parseTaskWait, type TaskWait } from "./taskWait.ts";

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
  /** On the latest request, when nothing loaded after it answered or ended it: the Task still waits on it. */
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
 * with "; "), such as "gave it to @marlow; waits for a person's approval from @ada: …". Rows show only some of these
 * as requests, but each one replaces the request before it.
 */
const SETS_WAIT = /(?:^|; )waits for (?:something outside Pier|an answer|a person's (?:answer|approval))(?=$|: | from @|\n|;)/;
/** A change of status out of waiting (`waiting → done`, `waiting → in progress`) that is not an answer or decision. */
const LEAVES_WAIT = /(?:^|; )waiting → (?:to do|backlog|in progress|done|canceled)(?=$|;)/;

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
 * again, or of someone else) stays unpaired, as the server answers only the live one, and says what replaced it.
 */
export function pairHandoffs(rows: readonly Row[]): Map<number, Handoff> {
  const pairs = new Map<number, Handoff>();
  let open: Row | undefined;
  const end = (row: Row, why: HandoffEnding["why"]): void => {
    if (open !== undefined) pairs.set(open.seq, { ended: { seq: row.seq, at: row.at, why } });
    open = undefined;
  };
  for (const row of rows) {
    const kind = row.wait?.kind;
    if (kind === undefined) {
      // A request this page cannot show still replaces the one before it: a reply after it is not to that one.
      if (row.content !== undefined && SETS_WAIT.test(row.content)) end(row, "replaced");
      else if (row.content !== undefined && LEAVES_WAIT.test(row.content)) end(row, "moved_on");
      continue;
    }
    if (REQUESTS.has(kind)) {
      end(row, "replaced");
      open = row;
    } else if (REPLIES.has(kind)) {
      if (open !== undefined) {
        const asked = open.wait!;
        const request = { seq: open.seq, handle: open.handle, at: open.at, kind: asked.kind, excerpt: handoffExcerpt(asked.text) };
        // Read again knowing the request, so an approval that repeats it shows only what it adds.
        const said = (row.content === undefined ? undefined : parseTaskWait(row.content, asked)) ?? row.wait;
        const reply = { seq: row.seq, handle: row.handle, at: row.at, kind, excerpt: "", wait: said };
        const adjacent = row.seq === open.seq + 1 ? { adjacent: true as const } : {};
        pairs.set(open.seq, { reply, ...adjacent });
        pairs.set(row.seq, { request, ...adjacent });
      }
      open = undefined;
    } else {
      // Waiting on something outside Pier replaces the request too.
      end(row, "replaced");
    }
  }
  if (open !== undefined) pairs.set(open.seq, { open: true });
  return pairs;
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
