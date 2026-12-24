/**
 * How one Task's day counts (T-422), read from its workroom's events: done, canceled, still moving, or not at all.
 * The Board's seven days of trends (`tasks/taskTrends.ts`, T-1192) count each day's done Tasks and their merged pull
 * requests this way. Nothing is stored for it.
 *
 * Where a Task stood at the day's end decides how it counts, once: closed by the last change of status in the day →
 * `done` or `canceled`; in progress or waiting → `moving`; anything else (to do, the backlog, or closed before the day
 * and only talked about in it) → left out. Where it stood at the end is what its first change of status after the end
 * changed it from, or what it is now when none came since. Changes are read with T-250's `readEvent`, so only what the
 * server's writers put there for sure counts.
 *
 * The same events say who was asked what (`asksOf`), for the trends' requests made of the owner.
 */

import type { TaskStatus } from "@pier/shared/protocol";

import { readEvent, stillAskedAfter } from "./taskFlow.ts";

/** A workroom event, as the day reads it. */
export interface DayEvent {
  readonly at: Date;
  readonly content: string;
  readonly metadata: Record<string, unknown>;
}

/** How a Task's day counts, and what its events in the day said about it. */
export interface DayReading {
  /** Null when the day leaves it out. */
  readonly kind: "done" | "canceled" | "moving" | null;
  /** When the event that closed it in the day was said; null unless `kind` is `done` or `canceled`. */
  readonly closedAt: Date | null;
  /** The pull requests events in the day recorded as merged, as `owner/name#n` in lower case. */
  readonly merged: ReadonlySet<string>;
}

const isClosed = (status: TaskStatus): boolean => status === "done" || status === "canceled";

/**
 * Reads a Task's day from its workroom's events said from `since` on, oldest first: those before `until` are the
 * span's, the first change of status after it says where the span left the Task. `status` is the Task's now.
 */
export function readDay(events: readonly DayEvent[], status: TaskStatus | undefined, until: Date): DayReading {
  let lastChange: { readonly to: TaskStatus | undefined; readonly at: Date } | undefined;
  // What the first change after the span changed the Task from; undefined while none is read, null when unreadable.
  let leftAs: TaskStatus | null | undefined;
  const merged = new Set<string>();
  for (const event of events) {
    const inSpan = event.at.getTime() < until.getTime();
    if (!inSpan && leftAs !== undefined) break;
    const read = readEvent(event.content, event.metadata);
    if (!read.about) continue;
    for (const effect of read.effects) {
      if (inSpan) {
        if (effect.kind === "status") lastChange = { to: effect.to, at: event.at };
        else if (effect.kind === "unknown") lastChange = { to: undefined, at: event.at };
        else if (effect.kind === "merged") for (const pr of effect.prs) merged.add(pr.toLowerCase());
      } else if (leftAs === undefined && (effect.kind === "status" || effect.kind === "unknown")) {
        leftAs = effect.kind === "status" ? effect.from : null;
      }
    }
  }
  // An unreadable change after the span says nothing for sure: what the Task is now is the best word left.
  // Weekly counts read only events within each day. Only the last closing transition matters for those counts.
  const atEnd = leftAs ?? status ?? lastChange?.to;
  if (atEnd === undefined) return { kind: null, closedAt: null, merged };
  if (isClosed(atEnd)) {
    // Closed in the span only if the span's last change closed it; else it was closed before and only talked about.
    if (lastChange?.to !== atEnd) return { kind: null, closedAt: null, merged };
    return { kind: atEnd === "done" ? "done" : "canceled", closedAt: lastChange.at, merged };
  }
  return { kind: atEnd === "in_progress" || atEnd === "waiting" ? "moving" : null, closedAt: null, merged };
}

/** A workroom event with its `conv_seq` and who wrote it, null for what the server said. */
export interface AskEvent extends DayEvent {
  readonly seq: number;
  readonly by: string | null;
}

/** One ask: of whom, and how long it waited, up to `until` while it still waits. */
export interface Ask {
  readonly to: string;
  readonly waitedMs: number;
}

/**
 * The asks in one workroom's events, oldest first: making the Task wait for someone's answer or approval asks them,
 * reviews included, until the next event that changes what the Task waits for (a change of status, a new wait, or one
 * that cannot be read) or that ends this one of several asked at once (asks.ts), whoever wrote it; giving the Task to
 * someone else does not. Asking oneself, and what the server said, ask nobody. Read so for the collaboration map (T-251)
 * too, until it was retired (T-1274).
 */
export function asksOf(events: readonly AskEvent[], until: Date): Ask[] {
  const asks: { readonly seq: number; readonly to: string; readonly at: Date; end: Date }[] = [];
  let open: typeof asks = [];
  for (const event of events) {
    const read = readEvent(event.content, event.metadata);
    const still = stillAskedAfter(open, read);
    for (const ask of open) if (!still.includes(ask)) ask.end = event.at;
    open = still;
    if (event.by === null) continue;
    for (const change of read.changes) {
      if (change.kind !== "asked" || change.whom === null || change.whom === event.by) continue;
      const ask = { seq: event.seq, to: change.whom, at: event.at, end: until };
      asks.push(ask);
      open.push(ask);
    }
  }
  return asks.map(({ to, at, end }) => ({ to, waitedMs: Math.max(0, end.getTime() - at.getTime()) }));
}
