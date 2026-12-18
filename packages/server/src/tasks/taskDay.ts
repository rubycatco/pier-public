/**
 * What a day did (T-422): `GET /api/tasks/day?since=&until=`, read when asked from the Tasks' workrooms. Nothing is
 * stored for it.
 *
 * A Task is in the answer when something was said in its workroom in the span and the reader sees the Task. Where it
 * stood at `until` decides how it counts, once: closed by the last change of status in the span → `done` or
 * `canceled`; in progress or waiting → `moving`; anything else (to do, the backlog, or closed before the span and only
 * talked about in it) → left out. Where it stood at `until` is what its first change of status after `until` changed
 * it from, or what it is now when none came since. Changes are read with T-250's `readEvent`, so only what the
 * server's writers put there for sure counts.
 *
 * The span is at most 25 hours (one calendar day, which the web page counts in its display time zone). The answer
 * lists the latest active first, at most 500; a `done` or `canceled` entry is `at` its closing event, a `moving` one
 * `at` its last message. A `done` entry names the pull requests the `merged:` part of its closing events in the span
 * recorded, as `task.merged_prs` holds them (with `deployed`); when GitHub merged them is not kept.
 *
 * The web page `#/today` (`?day=YYYY-MM-DD` for an earlier day; the Board's title is a `Board | Today` switch) groups
 * Done and Moving by Home, and for today also shows what waits on the viewer and what is stuck (the Board's
 * Tasks nobody is on, and Tasks waiting on someone else or outside Pier for 24 hours), both from the Board's own data.
 */

import { and, asc, desc, eq, gte, inArray, lt, max, sql } from "drizzle-orm";

import {
  TASK_DAY_LIMIT,
  TASK_DAY_MAX_HOURS,
  type TaskDayEntryDto,
  type TaskDayKind,
  type TaskDayResponse,
  type TaskStatus,
} from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool } from "../db/client.ts";
import { conversations, messages, tasks } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { releasePrLookupOf } from "../release.ts";
import { readEvent } from "./taskFlow.ts";
import { findTasks, type TaskLiveState } from "./taskView.ts";

const HOUR_MS = 60 * 60 * 1000;

/** `GET /api/tasks/day`: the span asked for, as ISO 8601 times. */
export interface TaskDayQuery {
  readonly since: string;
  readonly until: string;
}

/** A workroom event, as the day reads it. */
export interface DayEvent {
  readonly at: Date;
  readonly content: string;
  readonly metadata: Record<string, unknown>;
}

/** How a Task's day counts, and what its events in the span said about it. */
export interface DayReading {
  /** Null when the day leaves it out. */
  readonly kind: TaskDayKind | null;
  /** When the event that closed it in the span was said; null unless `kind` is `done` or `canceled`. */
  readonly closedAt: Date | null;
  /** The pull requests events in the span recorded as merged, as `owner/name#n` in lower case. */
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

/** The span a request covers, refused when it runs backwards or is longer than a day can be. */
export function spanOf(query: TaskDayQuery): { since: Date; until: Date } {
  const since = new Date(query.since);
  const until = new Date(query.until);
  if (since.getTime() >= until.getTime()) throw new InvalidRequestError("?since= must come before ?until=.");
  if (until.getTime() - since.getTime() > TASK_DAY_MAX_HOURS * HOUR_MS) {
    throw new InvalidRequestError(`Ask for one day at a time: at most ${TASK_DAY_MAX_HOURS} hours from ?since= to ?until=.`);
  }
  return { since, until };
}

/** `GET /api/tasks/day`: the Tasks the reader sees that the span closed or left moving, the latest active first. */
export async function getTaskDay(db: DbPool, actor: Actor, query: TaskDayQuery, live: TaskLiveState = {}): Promise<TaskDayResponse> {
  const { since, until } = spanOf(query);
  const lastSaid = max(messages.createdAt);
  // The workrooms the reader sees that something was said in during the span: first which, then their Tasks, so
  // that an old Task active in the span is found however many newer ones there are.
  const active = await db
    .select({
      taskId: tasks.id,
      chats: sql<number>`count(*) FILTER (WHERE ${messages.kind} = 'chat')`.mapWith(Number),
      last: lastSaid,
    })
    .from(messages)
    .innerJoin(tasks, eq(tasks.workroomConversationId, messages.conversationId))
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(gte(messages.createdAt, since), lt(messages.createdAt, until), visibleTo(actor.id)))
    .groupBy(tasks.id)
    .orderBy(desc(lastSaid), desc(tasks.taskNumber))
    .limit(TASK_DAY_LIMIT + 1);
  const truncated = active.length > TASK_DAY_LIMIT;
  const shown = active.slice(0, TASK_DAY_LIMIT);
  const releaseTracked = releasePrLookupOf(live.release) !== undefined;
  if (shown.length === 0) return { since: since.toISOString(), until: until.toISOString(), entries: [], truncated, release_tracked: releaseTracked };

  const found = await findTasks(db, actor.id, inArray(tasks.id, shown.map((each) => each.taskId)), shown.length, live);
  const byId = new Map(found.map((task) => [task.id, task]));
  const rooms = found.map((task) => task.workroom_conversation_id);
  const events = await db
    .select({ room: messages.conversationId, at: messages.createdAt, content: messages.content, metadata: messages.metadata })
    .from(messages)
    .where(and(inArray(messages.conversationId, rooms), eq(messages.kind, "event"), gte(messages.createdAt, since)))
    .orderBy(asc(messages.createdAt), asc(messages.convSeq));
  const eventsByRoom = new Map<string, DayEvent[]>();
  for (const event of events) {
    const list = eventsByRoom.get(event.room);
    if (list === undefined) eventsByRoom.set(event.room, [event]);
    else list.push(event);
  }

  const entries: TaskDayEntryDto[] = [];
  for (const each of shown) {
    const task = byId.get(each.taskId);
    if (task === undefined || each.last === null) continue;
    const day = readDay(eventsByRoom.get(task.workroom_conversation_id) ?? [], task.status, until);
    if (day.kind === null) continue;
    entries.push({
      task,
      kind: day.kind,
      at: (day.closedAt ?? each.last).toISOString(),
      messages: each.chats,
      merged_prs:
        day.kind === "done" ? (task.merged_prs ?? []).filter((pr) => day.merged.has(`${pr.repo}#${pr.number}`.toLowerCase())) : [],
    });
  }
  return { since: since.toISOString(), until: until.toISOString(), entries, truncated, release_tracked: releaseTracked };
}
