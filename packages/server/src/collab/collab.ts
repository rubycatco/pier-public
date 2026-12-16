/**
 * Who reached whom (T-251): `GET /api/collab` and `GET /api/collab/items`, read when asked from what is already
 * there, the reader's own view of it. Nothing is stored for it.
 *
 * - A chat message reaches each one it @-mentions (`mention`), and in a direct conversation, or a thread under
 *   one, the other of the two when it does not mention them (`dm`). Each one is reached once per message.
 * - A Task workroom's events, read as `tasks/taskFlow.ts` reads them: making a Task for someone or giving it to
 *   them reaches them (`task`); making it wait for their answer or approval reaches them (`ask`, reviews included),
 *   and the wait lasts until the next event that changes what the Task waits for, or until `until`.
 *
 * Only what the reader may read counts (`visibleTo`), and for the owner in the web page also the direct
 * conversations of two others, which the page lets them read (`observable`, T-235). What one sees of a Task follows
 * its workroom, as everywhere. One reaching oneself, and what the server said on someone's behalf, count for nobody.
 *
 * A span (`?since=&until=`) is at most 31 days. The summary counts each direction between two, and for each gives the
 * oldest ask still open and the count and median time of explicit replies (answers or decisions by the one asked);
 * both cover the asks made in the span, even when the line has more than 200 items. Changing or clearing a wait
 * without replying ends its elapsed time but adds no reply sample. `GET /api/collab/items?since=&until=&from=&to=`
 * lists each time, newest first (at most 200 of `total`), with the message's target as the reader opens it, over the
 * `since` and `until` the summary returned, so the list matches the line it was opened from.
 *
 * The web page `#/collab` (reached from the Board's header; `?period=today|30d`, 7 days by default, today from
 * midnight in the page's display time zone) puts the busiest pair in the center, puts outstanding asks and strong
 * connections first on the map, and lists all directions. No table, column or index is added for it.
 */

import { and, asc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";

import type { CollabItemsQuery, CollabQuery } from "@pier/shared/core";
import {
  COLLAB_ITEMS_LIMIT,
  COLLAB_MAX_SPAN_DAYS,
  TASK_REF_PATTERN,
  type CollabActorDto,
  type CollabEdgeDto,
  type CollabItemDto,
  type CollabItemsResponse,
  type CollabKind,
  type CollabResponse,
  type TaskFlowChange,
  type TaskWaitingOn,
} from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import { isRootOfConversation, observable, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversationMembers, conversations, messages, tasks } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { BY_SERVER, isByServer } from "../messages/byServer.ts";
import { messageRef } from "../refs/refs.ts";
import { readEvent } from "../tasks/taskFlow.ts";
import { isNameOf } from "../actors/handles.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
/** An item's text is cut to this many characters. */
export const EXCERPT_LIMIT = 160;

/** One time `from` reached `to`, and where: `where` is what the caller needs to name the message. */
export interface Reach<Where> {
  readonly from: string;
  readonly to: string;
  readonly kind: CollabKind;
  readonly at: Date;
  /** For an ask: how long it waited, up to `until` while it still waits. */
  readonly waitedMs: number | null;
  readonly open: boolean;
  readonly task?: string | undefined;
  readonly replied?: boolean;
  /** For an ask: what it waited for, and how the wait ended (undefined while it waits). */
  readonly waitingOn?: TaskWaitingOn;
  readonly ended?: AskEnd;
  readonly where: Where;
}

/**
 * How an ask stopped waiting: by an answer or a decision, whoever gave it, or by any other change of what the Task
 * waits for (`moved_on`: a change of status, a new wait, an event that could not be read).
 */
export type AskEnd =
  | { readonly kind: "answered" | "approved" | "declined"; readonly by: string | null }
  | { readonly kind: "moved_on"; readonly by: string | null };

/** A chat message, its sender and those it mentions as handles. `dmWith`: the two of the direct conversation it is in. */
export interface ChatMessage<Where> {
  readonly from: string;
  readonly mentioned: readonly string[];
  readonly dmWith: readonly string[] | null;
  readonly at: Date;
  readonly where: Where;
}

/** The ones a chat message reaches, each once: those it mentions, then the other of a direct conversation. */
export function chatReaches<Where>(chat: ChatMessage<Where>): Reach<Where>[] {
  const reached = new Set([chat.from]);
  const out: Reach<Where>[] = [];
  const add = (to: string, kind: CollabKind): void => {
    if (reached.has(to)) return;
    reached.add(to);
    out.push({ from: chat.from, to, kind, at: chat.at, waitedMs: null, open: false, where: chat.where });
  };
  for (const to of chat.mentioned) add(to, "mention");
  for (const to of chat.dmWith ?? []) add(to, "dm");
  return out;
}

/** A Task workroom's event. `by` is null for what the server said. */
export interface WorkroomEvent<Where> {
  readonly by: string | null;
  readonly task?: string;
  readonly at: Date;
  readonly content: string;
  readonly metadata: Record<string, unknown>;
  readonly where: Where;
}

/**
 * The ones a workroom's events reach, `events` in the order they were written. An ask waits until the next event
 * that changes what the Task waits for (a change of status, a new wait, or one that cannot be read), whoever wrote it.
 * `selfAsks`: an ask of oneself counts too, as when the owner makes a Task wait for their own approval; counts of who
 * reached whom leave it out. `nameOf`: the handle someone named in an event has now, when it was renamed since.
 */
export function eventReaches<Where>(
  events: readonly WorkroomEvent<Where>[],
  until: Date,
  options: { readonly selfAsks?: boolean; readonly nameOf?: (handle: string) => string } = {},
): Reach<Where>[] {
  const nameOf = options.nameOf ?? ((handle: string) => handle);
  const read = events.map((event) => readEvent(event.content, event.metadata));
  const endsWait = read.map((each) => each.effects.some((effect) => effect.kind !== "assignee" && effect.kind !== "merged"));
  const out: Reach<Where>[] = [];
  let next = 0;
  for (const [index, event] of events.entries()) {
    const by = event.by;
    if (by === null) continue;
    // One event reaches each one once: giving a Task and asking its new holder in one update is an ask.
    const reachedNow = new Map<string, Reach<Where>>();
    for (const change of read[index]?.changes ?? []) {
      const reached =
        change.kind === "created"
          ? { to: change.assignee, kind: "task" as const }
          : change.kind === "assigned"
            ? { to: change.to, kind: "task" as const }
            : change.kind === "asked"
              ? { to: change.whom, kind: "ask" as const }
              : undefined;
      if (reached === undefined || reached.to === null) continue;
      const to = nameOf(reached.to);
      if (to === by && !(reached.kind === "ask" && options.selfAsks === true)) continue;
      let waitedMs: number | null = null;
      let open = false;
      let replied = false;
      let ended: AskEnd | undefined;
      if (reached.kind === "ask") {
        // Both cursors move forward, even in a Task with many rounds of questions.
        next = Math.max(index + 1, next);
        while (next < events.length && !endsWait[next]) next++;
        const end = events[next];
        replied = end?.by === to &&
          read[next]?.changes.some(({ kind }) => kind === "answered" || kind === "decided") === true;
        open = end === undefined;
        if (end !== undefined) ended = endOf(read[next]?.changes ?? [], end.by);
        waitedMs = Math.max(0, (end?.at ?? until).getTime() - event.at.getTime());
      }
      if (reachedNow.get(to)?.kind === "ask") continue;
      const asked = change.kind === "asked" ? { waitingOn: change.waiting_on, ...(ended === undefined ? {} : { ended }) } : {};
      reachedNow.set(to, { from: by, to, kind: reached.kind, at: event.at, waitedMs, open, replied, task: event.task, ...asked, where: event.where });
    }
    out.push(...reachedNow.values());
  }
  return out;
}

function endOf(changes: readonly TaskFlowChange[], by: string | null): AskEnd {
  for (const change of changes) {
    if (change.kind === "answered") return { kind: "answered", by };
    if (change.kind === "decided") return { kind: change.decision, by };
  }
  return { kind: "moved_on", by };
}

const totalOf = (edge: CollabEdgeDto): number => edge.mention + edge.dm + edge.task + edge.ask;

/** The edges the reaches make, the busiest first. */
export function edgesOf(reaches: readonly Reach<unknown>[]): CollabEdgeDto[] {
  const replies = new Map<string, number[]>();
  const edges = new Map<string, { -readonly [K in keyof CollabEdgeDto]: CollabEdgeDto[K] }>();
  for (const reach of reaches) {
    const key = `${reach.from} ${reach.to}`;
    let edge = edges.get(key);
    if (edge === undefined) {
      edge = { from: reach.from, to: reach.to, mention: 0, dm: 0, task: 0, ask: 0, ask_waited_ms: 0, ask_open: 0 };
      edges.set(key, edge);
    }
    edge[reach.kind] += 1;
    if (reach.kind === "ask") {
      edge.ask_waited_ms += reach.waitedMs ?? 0;
      if (reach.open) {
        edge.ask_open += 1;
        const at = reach.at.toISOString();
        if (reach.task && (!edge.oldest_open_ask || at < edge.oldest_open_ask.at)) {
          edge.oldest_open_ask = { task: reach.task, at };
        }
      } else if (reach.replied && reach.waitedMs !== null) {
        const times = replies.get(key) ?? [];
        times.push(reach.waitedMs);
        replies.set(key, times);
      }
    }
  }
  for (const [key, times] of replies) {
    times.sort((a, b) => a - b);
    const count = times.length;
    const middle = (times[Math.floor((count - 1) / 2)]! + times[Math.floor(count / 2)]!) / 2;
    edges.get(key)!.replies = { count, median_ms: middle };
  }
  return [...edges.values()].toSorted(
    (a, b) => totalOf(b) - totalOf(a) || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );
}

/** The span a request covers, refused when it runs backwards or longer than `COLLAB_MAX_SPAN_DAYS`. */
export function spanOf(sinceText: string, untilText: string | undefined, now: Date): { since: Date; until: Date } {
  const since = new Date(sinceText);
  const until = untilText === undefined ? now : new Date(untilText);
  if (since.getTime() >= until.getTime()) throw new InvalidRequestError("?since= must come before ?until= (or now).");
  if (until.getTime() - since.getTime() > COLLAB_MAX_SPAN_DAYS * DAY_MS) {
    throw new InvalidRequestError(`Ask for at most ${COLLAB_MAX_SPAN_DAYS} days at a time.`);
  }
  return { since, until };
}

/** Where a message is: enough to count it; how the reader names it is read only for the items shown. */
export interface Place {
  readonly room: string;
  readonly messageId: string;
  readonly conversationKind: string;
  readonly seq: number;
  /** For a direct conversation, or a thread under one, the reader is not one of the two of: its id and the two. */
  readonly observed: { readonly rootId: string; readonly pair: readonly string[] } | null;
}

interface CollabRead {
  readonly workrooms: Map<string, WorkroomEvent<Place>[]>;
  readonly reaches: Reach<Place>[];
  readonly actors: Map<string, CollabActorDto>;
}

/**
 * Every reach from `since` up to `until` the reader may see, read in one snapshot. `from`: only chat messages
 * that actor sent (a workroom's events are all read, for when each ask stopped waiting).
 */
async function readReaches(tx: DbTx, reader: Actor, since: Date, until: Date, options: { from?: string; observe?: boolean } = {}): Promise<CollabRead> {
  const { from } = options;
  const everyone = await tx
    .select({ id: actors.id, handle: actors.handle, formerHandles: actors.formerHandles, kind: actors.kind, displayName: actors.displayName })
    .from(actors);
  const byId = new Map(everyone.map((actor) => [actor.id, actor.handle]));
  const byHandle = new Map<string, CollabActorDto>(
    everyone.map((actor) => [actor.handle, { handle: actor.handle, kind: actor.kind, display_name: actor.displayName }]),
  );
  // Events keep the handles they were written with: a renamed agent's old ones name it as it is called now.
  const renamed = new Map(everyone.flatMap((actor) => actor.formerHandles.filter((old) => old !== actor.handle).map((old) => [old, actor.handle] as const)));
  const nameOf = (handle: string): string => (byHandle.has(handle) ? handle : (renamed.get(handle) ?? handle));
  const handlesOf = (ids: readonly string[]): string[] =>
    ids.flatMap((id) => {
      const handle = byId.get(id);
      return handle === undefined ? [] : [handle];
    });
  const inSpan = and(gte(messages.createdAt, since), lt(messages.createdAt, until));
  const observe = options.observe === true && isOwnerWebSession(reader);
  const fromId = from === undefined ? undefined : everyone.find((actor) => isNameOf(actor, from))?.id;
  if (from !== undefined && fromId === undefined) return { reaches: [], actors: byHandle, workrooms: new Map() };

  const chats = await tx
    .select({
      messageId: messages.id,
      room: messages.conversationId,
      conversationKind: conversations.kind,
      seq: messages.convSeq,
      at: messages.createdAt,
      senderId: messages.senderId,
      mentions: messages.mentions,
      rootId: root.id,
      rootKind: root.kind,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(
      and(
        eq(messages.kind, "chat"),
        inSpan,
        fromId === undefined ? undefined : eq(messages.senderId, fromId),
        sql`NOT (${messages.metadata} @> ${JSON.stringify(BY_SERVER)}::jsonb)`,
        or(sql`cardinality(${messages.mentions}) > 0`, eq(root.kind, "dm")),
        observe ? or(visibleTo(reader.id), observable) : visibleTo(reader.id),
      ),
    );

  // The two of each direct conversation, read once for all its messages.
  const dmIds = [...new Set(chats.filter((chat) => chat.rootKind === "dm").map((chat) => chat.rootId))];
  const members = new Map<string, string[]>();
  if (dmIds.length > 0) {
    const rows = await tx
      .select({ conversationId: conversationMembers.conversationId, actorId: conversationMembers.actorId })
      .from(conversationMembers)
      .where(inArray(conversationMembers.conversationId, dmIds));
    for (const row of rows) members.set(row.conversationId, [...(members.get(row.conversationId) ?? []), row.actorId]);
  }

  const reaches: Reach<Place>[] = [];
  for (const chat of chats) {
    const sender = byId.get(chat.senderId);
    if (sender === undefined) continue;
    // A Task's or a Doc's conversation whose Home is a direct conversation is no direct conversation itself.
    const inDm = chat.rootKind === "dm" && (chat.conversationKind === "dm" || chat.conversationKind === "thread");
    const two = inDm ? (members.get(chat.rootId) ?? []) : [];
    const where: Place = {
      room: chat.room,
      messageId: chat.messageId,
      conversationKind: chat.conversationKind,
      seq: chat.seq,
      observed: inDm && !two.includes(reader.id) ? { rootId: chat.rootId, pair: handlesOf(two).toSorted() } : null,
    };
    reaches.push(...chatReaches({ from: sender, mentioned: handlesOf(chat.mentions), dmWith: inDm ? handlesOf(two) : null, at: chat.at, where }));
  }

  const events = await tx
    .select({
      messageId: messages.id,
      conversationId: conversations.id,
      taskNumber: tasks.taskNumber,
      seq: messages.convSeq,
      at: messages.createdAt,
      senderId: messages.senderId,
      content: messages.content,
      metadata: messages.metadata,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .innerJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .where(and(eq(messages.kind, "event"), eq(conversations.kind, "task"), inSpan, visibleTo(reader.id)))
    .orderBy(asc(conversations.id), asc(messages.convSeq));
  const workrooms = new Map<string, WorkroomEvent<Place>[]>();
  for (const event of events) {
    const list = workrooms.get(event.conversationId) ?? [];
    list.push({
      by: isByServer(event.metadata) ? null : (byId.get(event.senderId) ?? null),
      at: event.at,
      task: `T-${event.taskNumber}`,
      content: event.content,
      metadata: event.metadata,
      where: { room: event.conversationId, messageId: event.messageId, conversationKind: "task", seq: event.seq, observed: null },
    });
    workrooms.set(event.conversationId, list);
  }
  for (const list of workrooms.values()) reaches.push(...eventReaches(list, until, { nameOf }));

  // An event may name a handle no actor has (any more): it reaches nobody to draw.
  return { workrooms, reaches: reaches.filter((reach) => byHandle.has(reach.from) && byHandle.has(reach.to)), actors: byHandle };
}

async function snapshot<T>(db: DbPool, read: (tx: DbTx) => Promise<T>): Promise<T> {
  return await db.transaction(read, { isolationLevel: "repeatable read", accessMode: "read only" });
}

/** `GET /api/collab`: who reached whom how many times, from `since` up to `until` or now. */
export async function getCollab(db: DbPool, reader: Actor, query: CollabQuery, now = new Date()): Promise<CollabResponse> {
  const { since, until } = spanOf(query.since, query.until, now);
  const { reaches, actors: known } = await snapshot(db, (tx) => readReaches(tx, reader, since, until, { observe: true }));
  const edges = edgesOf(reaches);
  const handles = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  return {
    since: since.toISOString(),
    until: until.toISOString(),
    actors: [...handles].toSorted().flatMap((handle) => {
      const actor = known.get(handle);
      return actor === undefined ? [] : [actor];
    }),
    edges,
  };
}

/** `GET /api/collab/items`: each time `from` reached `to` in the span, the newest first, at most `COLLAB_ITEMS_LIMIT`. */
export async function getCollabItems(db: DbPool, reader: Actor, query: CollabItemsQuery, now = new Date()): Promise<CollabItemsResponse> {
  const { since, until } = spanOf(query.since, query.until, now);
  return await snapshot(db, async (tx) => {
    const { reaches } = await readReaches(tx, reader, since, until, { from: query.from, observe: true });
    const mine = reaches
      .filter((reach) => reach.from === query.from && reach.to === query.to)
      .toSorted((a, b) => b.at.getTime() - a.at.getTime() || b.where.seq - a.where.seq);
    const shown = mine.slice(0, COLLAB_ITEMS_LIMIT);
    // How the reader names each message shown, and what it says: read for these only.
    const named = new Map<string, { target: string; content: string; threadSeq: number | null }>();
    const ids = [...new Set(shown.map((reach) => reach.where.messageId))];
    if (ids.length > 0) {
      const rows = await tx
        .select({
          id: messages.id,
          target: targetFor(reader.id),
          content: sql<string>`left(${messages.content}, 1000)`,
          // Literal SQL in the select list, where Drizzle drops table qualifiers from interpolated columns.
          threadSeq: sql<number | null>`(SELECT "thread_root"."conv_seq" FROM "messages" "thread_root"
            WHERE "thread_root"."id" = "conversations"."parent_message_id")`.mapWith(Number),
        })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(inArray(messages.id, ids));
      for (const row of rows) named.set(row.id, row);
    }
    return {
      since: since.toISOString(),
      until: until.toISOString(),
      from: query.from,
      to: query.to,
      total: mine.length,
      items: shown.flatMap((reach) => {
        const name = named.get(reach.where.messageId);
        return name === undefined ? [] : [itemOf(reach, name, reader.handle.toLowerCase())];
      }),
    };
  });
}

export function excerptOf(content: string): string {
  const line = content.replace(/\s+/g, " ").trim();
  return line.length <= EXCERPT_LIMIT ? line : `${line.slice(0, EXCERPT_LIMIT - 1)}…`;
}

function itemOf(reach: Reach<Place>, name: { target: string; content: string; threadSeq: number | null }, me: string): CollabItemDto {
  const { where } = reach;
  let target = name.target;
  let ref = messageRef(name.target, where.seq, me);
  if (where.observed !== null) {
    // The owner looking on: `targetFor` names the direct conversation by either of the two, so name it by its id,
    // as `findConversation` with `observe` does, and the reference by the pair.
    const { rootId, pair } = where.observed;
    const threadSeq = where.conversationKind === "thread" ? name.threadSeq : null;
    target = threadSeq === null ? rootId : `${rootId}:${threadSeq}`;
    ref = `dm:${pair.join("+")}${threadSeq === null ? "" : `:${threadSeq}`}:${where.seq}`;
  }
  return {
    kind: reach.kind,
    at: reach.at.toISOString(),
    target,
    seq: where.seq,
    ref,
    task: where.conversationKind === "task" && TASK_REF_PATTERN.test(name.target) ? name.target : null,
    excerpt: excerptOf(name.content),
    waited_ms: reach.waitedMs,
    open: reach.open,
  };
}
