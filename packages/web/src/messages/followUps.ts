/**
 * Two more requests in a conversation get their outcome later, as an event of its own, often with other messages
 * between (T-920, after T-914's asks and answers in `handoff.ts`): a return an agent set (`pier wake`) that came, was
 * called off or ended with the Task; and a Task it needs done first (`--needs`) that got done or stopped being needed.
 * Pairing them lets the request's row say how it ended, when, and how long after; the outcome keeps a one-line row at
 * its own time pointing back up, or none when it directly follows. Read from the events' text, as the server writes it
 * (`wakes/wakes.ts`, `tasks/updateTask.ts`); only what is loaded is paired.
 */
import { sameCalendarDay } from "../time.ts";

/** One end of a pair: the event, who it is from and when. */
export interface FollowEnd {
  readonly seq: number;
  readonly handle: string;
  readonly at: string;
}

/** What a request asked for, as its row shows it. */
export type FollowStart =
  | {
      readonly kind: "wake";
      readonly wake: number;
      /** When it is (first) due, as an ISO time. */
      readonly due: string;
      /** A return that repeats: its rule as the server says it (`every day at 00:20 UTC`). */
      readonly every?: string | undefined;
      readonly reason: string;
    }
  | { readonly kind: "needs"; readonly tasks: readonly string[] };

/**
 * How a request ended. `back`: the agent came back. `called_off`: someone called the return off. `closed`: the Task
 * closed first, which calls off its returns. `done`: the Task it needed is done. `cleared`: done by then, as a later
 * one that was needed too ended the wait. `dropped`: no longer needed.
 */
export interface FollowOutcome extends FollowEnd {
  readonly kind: "back" | "called_off" | "closed" | "done" | "cleared" | "dropped";
}

export interface FollowUp {
  /** On a request: what it asked for. */
  readonly start?: FollowStart | undefined;
  /** On a request: how each part ended, in order (one for a return; one per Task needed), or undefined while open. */
  readonly ends?: readonly { readonly task?: string | undefined; readonly outcome?: FollowOutcome | undefined }[] | undefined;
  /** On a return that repeats: how many times it came back, and the latest. */
  readonly backs?: { readonly count: number; readonly last: FollowEnd } | undefined;
  /** On an outcome: the request it ends. */
  readonly request?: (FollowEnd & { readonly kind: FollowStart["kind"] }) | undefined;
  /** On an outcome: the event says nothing but the outcome, so its row can be a one-line pointer back up. */
  readonly marker?: true | undefined;
  /** The outcome directly follows its request and has no row of its own: the request shows it. */
  readonly absorbed?: true | undefined;
  /** On a request that shows its outcome in place of that outcome's row: the outcome's number, for links to it. */
  readonly absorbedSeq?: number | undefined;
}

/** Only an explicit cancellation supplies both the canceling actor and the time shown on a reminder. */
export function canceledReminder(follow: FollowUp | undefined) {
  if (!follow) return undefined;
  const start = follow.start;
  const outcome = follow.ends?.[0]?.outcome;
  if (start?.kind !== "wake" || outcome?.kind !== "called_off") return undefined;
  return { start, outcome, absorbed: outcome.seq === follow.absorbedSeq, backs: follow.backs };
}

/**
 * What an outcome's own row says. A return's reason, and when it was due or set, are on its request's row: this row
 * has its own time. That a Task is still in the backlog stays, as no other row says it.
 */
export function outcomeRowText(said: string): string {
  return said
    .replace(/(\(wake \d+\)):[\s\S]*$/, "$1")
    .replace(/^is back, as it said at [^()]+ \(/, "is back (")
    .replace(/^(called off (?:its|@\S+'s) return) at [^()]+ \(/, "$1 (")
    .replace(/ Nothing holds this up now\.$/, "");
}

interface Row {
  readonly seq: number;
  readonly handle: string;
  readonly at: string;
  readonly content: string;
}

const MINUTE = "(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d) UTC";
const HANDLE = "[a-z0-9][a-z0-9_-]{0,31}";
const REFS = "T-\\d+(?:, T-\\d+)*";
const SET_ONCE = new RegExp(`^will come back here at ${MINUTE}, in [^()\\n]+ \\(wake (\\d+)\\): ([\\s\\S]*)$`);
const SET_EVERY = new RegExp(`^will come back here (every [^\\n]+?), first at ${MINUTE} \\(wake (\\d+)\\): ([\\s\\S]*)$`);
const BACK_ONCE = /^is back, as it said at [^()\n]+ \(wake (\d+)\)(?::|$)/;
const BACK_EVERY = /^is back, as it comes every [^\n]+? \(wake (\d+)\)(?::|$)/;
const CALLED_OFF = new RegExp(`^called off (?:its|@${HANDLE}'s) return [^\\n]+ \\(wake (\\d+)\\)$`);
const NOT_BACK = /^does not come back as it said \(wake (\d+)\): the Task is closed$/;
/*
 * An update event lists its changes in the order `updateTask` writes them, joined by "; ", and some carry free text
 * (a result, a new title, a waiting note) that may hold the same words. So each is read only where it can be: what a
 * Task needs first are the first changes; the returns that closing it called off are the last, after a status
 * change to done or canceled, which comes before any free text.
 */
const DEPENDENCIES = new RegExp(`^(?:now needs (${REFS}) first)?(?:(?:^|; )no longer needs (${REFS}))?(?=$|; )`);
const STATUS = "(?:todo|backlog|in progress|waiting|done|canceled)";
const CLOSES = new RegExp(`^(?:(?:now needs|no longer needs|left it to nobody|gave it to @)[^;]*; )*${STATUS} → (?:done|canceled)(?=$|; )`);
const CLOSED_CALLED_OFF = new RegExp(`; called off (@${HANDLE}'s wake \\d+(?:, @${HANDLE}'s wake \\d+)*)$`);
const UNBLOCKED = /^(T-\d+), which this needed first, is done\. (?:Nothing holds this up now|(This is still in the backlog: it is not picked up until it is moved to todo))\.$/;
/** Events whose free text could hold the words of a change: only their own pattern is read in them. */
const FREE_TEXT = /^(?:will come back here |is back, |Created this Task)/;

const refsOf = (list: string): string[] => list.split(", ");
const isoOf = (minute: string): string => `${minute.replace(" ", "T")}:00.000Z`;

/** What one event starts or ends, read from its text. */
type Read =
  | { readonly kind: "set"; readonly start: FollowStart }
  | { readonly kind: "wake_end"; readonly wake: number; readonly outcome: FollowOutcome["kind"]; readonly repeats?: true; readonly marker: boolean }
  | { readonly kind: "wakes_closed"; readonly wakes: readonly number[] }
  | { readonly kind: "needs"; readonly needs?: readonly string[]; readonly dropped?: readonly string[]; readonly marker: boolean }
  | { readonly kind: "unblocked"; readonly task: string; readonly inBacklog: boolean };

function read(content: string): Read | undefined {
  let match: RegExpExecArray | null;
  if ((match = SET_ONCE.exec(content))) {
    return { kind: "set", start: { kind: "wake", wake: Number(match[2]), due: isoOf(match[1]!), reason: match[3]!.trim() } };
  }
  if ((match = SET_EVERY.exec(content))) {
    return { kind: "set", start: { kind: "wake", wake: Number(match[3]), due: isoOf(match[2]!), every: match[1]!, reason: match[4]!.trim() } };
  }
  if ((match = BACK_ONCE.exec(content))) return { kind: "wake_end", wake: Number(match[1]), outcome: "back", marker: true };
  if ((match = BACK_EVERY.exec(content))) return { kind: "wake_end", wake: Number(match[1]), outcome: "back", repeats: true, marker: true };
  if ((match = CALLED_OFF.exec(content))) return { kind: "wake_end", wake: Number(match[1]), outcome: "called_off", marker: true };
  if ((match = NOT_BACK.exec(content))) return { kind: "wake_end", wake: Number(match[1]), outcome: "closed", marker: true };
  if ((match = UNBLOCKED.exec(content))) return { kind: "unblocked", task: match[1]!, inBacklog: match[2] !== undefined };
  if (FREE_TEXT.test(content)) return undefined;
  const closed = CLOSES.test(content) ? CLOSED_CALLED_OFF.exec(content) : null;
  if (closed) return { kind: "wakes_closed", wakes: [...closed[1]!.matchAll(/wake (\d+)/g)].map((each) => Number(each[1])) };
  const changes = DEPENDENCIES.exec(content);
  const [, needs, dropped] = changes ?? [];
  if (needs === undefined && dropped === undefined) return undefined;
  return {
    kind: "needs",
    ...(needs === undefined ? {} : { needs: refsOf(needs) }),
    ...(dropped === undefined ? {} : { dropped: refsOf(dropped) }),
    marker: needs === undefined && changes![0] === content,
  };
}

interface Open {
  readonly row: Row;
  readonly start: FollowStart;
  /** Per part (a return; each Task needed): how it ended, once it has. */
  readonly ends: { task?: string; outcome?: FollowOutcome }[];
  backs?: { count: number; last: FollowEnd };
}

/**
 * Pairs each request with what ended it: a return with its wake's number, a Task needed with the event that says it
 * is done or no longer needed. One Task done "which this needed first" means no other Task holds this one up any
 * more: the others it still needed were done by then. When that finds the Task in the backlog, the row of the outcome
 * stays, as it says so. A request whose outcome is outside the page stays open.
 */
export function pairFollowUps(
  rows: readonly Row[],
  options: { readonly newFrom?: number | undefined; readonly timeZone?: string | undefined } = {},
): Map<number, FollowUp> {
  const pairs = new Map<number, FollowUp>();
  const wakes = new Map<number, Open>();
  const needed = new Map<string, Open>();
  const starts: Open[] = [];
  /** Outcomes that say more than the request's row does: they keep their own. */
  const keptRows = new Set<number>();
  const set = (seq: number, value: FollowUp): void => {
    pairs.set(seq, { ...pairs.get(seq), ...value });
  };
  const end = (open: Open, index: number, row: Row, kind: FollowOutcome["kind"], marker: boolean): void => {
    open.ends[index]!.outcome = { seq: row.seq, handle: row.handle, at: row.at, kind };
    set(row.seq, { request: { seq: open.row.seq, handle: open.row.handle, at: open.row.at, kind: open.start.kind }, ...(marker ? { marker: true } : {}) });
  };
  const endTask = (task: string, row: Row, kind: FollowOutcome["kind"], marker: boolean): void => {
    const open = needed.get(task);
    if (open === undefined) return;
    needed.delete(task);
    end(open, open.ends.findIndex((each) => each.task === task), row, kind, marker);
  };

  for (const row of rows) {
    const said = read(row.content);
    if (said === undefined) continue;
    switch (said.kind) {
      case "set": {
        const open: Open = { row, start: said.start, ends: [{}] };
        if (said.start.kind === "wake") wakes.set(said.start.wake, open);
        starts.push(open);
        break;
      }
      case "wake_end": {
        const open = wakes.get(said.wake);
        if (open === undefined) break;
        if (said.repeats === true) {
          const count = (open.backs?.count ?? 0) + 1;
          open.backs = { count, last: { seq: row.seq, handle: row.handle, at: row.at } };
          set(row.seq, { request: { seq: open.row.seq, handle: open.row.handle, at: open.row.at, kind: "wake" }, marker: true });
          break;
        }
        wakes.delete(said.wake);
        end(open, 0, row, said.outcome, said.marker);
        break;
      }
      case "wakes_closed":
        for (const wake of said.wakes) {
          const open = wakes.get(wake);
          if (open === undefined) continue;
          wakes.delete(wake);
          end(open, 0, row, "closed", false);
        }
        break;
      case "needs":
        for (const task of said.dropped ?? []) endTask(task, row, "dropped", said.marker);
        if (said.needs !== undefined) {
          const open: Open = { row, start: { kind: "needs", tasks: said.needs }, ends: said.needs.map((task) => ({ task })) };
          for (const task of said.needs) needed.set(task, open);
          starts.push(open);
        }
        break;
      case "unblocked":
        // No other Task holds this one up now: whatever else it needed was done by then. The row points to the request of
        // the Task it names, so that one is ended last.
        for (const task of needed.keys()) if (task !== said.task) endTask(task, row, "cleared", true);
        endTask(said.task, row, "done", true);
        if (said.inBacklog) keptRows.add(row.seq);
        break;
    }
  }

  for (const open of starts) {
    const ends = open.ends.map((each) => ({ ...each }));
    const outcomes = ends.map((each) => each.outcome);
    const seqs = new Set(outcomes.map((outcome) => outcome?.seq));
    const only = seqs.size === 1 ? outcomes[0] : undefined;
    // An outcome that directly follows ends the whole request: it needs no row of its own, unless it starts what
    // is new or a new day, whose divider needs its row.
    const absorbed =
      only !== undefined &&
      open.backs === undefined &&
      only.seq === open.row.seq + 1 &&
      only.seq !== options.newFrom &&
      !keptRows.has(only.seq) &&
      pairs.get(only.seq)?.marker === true &&
      pairs.get(only.seq)?.start === undefined &&
      sameCalendarDay(new Date(open.row.at), new Date(only.at), options.timeZone);
    set(open.row.seq, {
      start: open.start,
      ends,
      ...(open.backs === undefined ? {} : { backs: { ...open.backs } }),
      ...(absorbed ? { absorbed: true, absorbedSeq: only.seq } : {}),
    });
    if (absorbed) set(only.seq, { absorbed: true });
  }
  return pairs;
}
