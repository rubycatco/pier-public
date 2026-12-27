import { sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import { TASK_STATUSES } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { conversationMembers, conversations, docComments, docs, docVersions, messages, obligations, readStates, tasks } from "../db/schema.ts";
import { createActor } from "../db/testing.ts";

type Rows<T extends PgTable> = T["$inferInsert"][];
type Conversation = typeof conversations.$inferInsert & { id: string; kind: string; lastSeq: number; lastChatSeq: number };

/** Numbers from 0 to 1 that are the same for the same seed (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Fills an empty database with a workspace made up from `seed`, for tests of what the inbox lists (T-2119): two people and
 * three agents with some 700 conversations of every kind, more of them unread to the first person than the inbox lists.
 * What decides what is unread, or needs someone, is there in every combination, also ones Pier would not make: cursors
 * anywhere, threads not followed, pins, things put off, Doc versions seen on the Doc's page only, Tasks that ask several
 * things or wait since before their event was kept, open and settled rows, reports of Tasks, archived conversations.
 */
export async function seedInboxWorld(db: DbPool, seed: number): Promise<readonly Actor[]> {
  const random = randomFrom(seed);
  const chance = (p: number): boolean => random() < p;
  const upTo = (n: number): number => Math.floor(random() * (n + 1));
  const oneOf = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const uuid = (): string => {
    const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
  };
  const start = Date.parse("2026-12-01T00:00:00Z");
  let ticks = 0;
  /** A moment in the month, never the same twice: which of two of the same moment comes first is a test of its own. */
  const moment = (days = 25): Date => new Date(start + Math.floor(random() * days * 86_400) * 1000 + (ticks++ % 1000));

  const people = await db.transaction(async (tx) => {
    const made: Actor[] = [];
    for (const [kind, role] of [["human", "owner"], ["human", "member"], ["agent", "member"], ["agent", "member"], ["agent", "admin"]] as const) {
      const { id, handle } = await createActor(tx, kind, { role, handle: `${kind}-${made.length}-${seed}` });
      made.push({ id, handle, kind, role, ...(kind === "human" ? { webSession: true } : {}) });
    }
    return made;
  });
  const ids = people.map((person) => person.id);

  const all: Conversation[] = [];
  const members: Rows<typeof conversationMembers> = [];
  const said: (Rows<typeof messages>[number] & { id: string })[] = [];
  const conversation = (values: Pick<typeof conversations.$inferInsert, "kind" | "name" | "dmKey" | "parentConversationId" | "parentMessageId">): Conversation => {
    const made = { id: uuid(), lastSeq: 0, lastChatSeq: 0, archivedAt: chance(0.04) ? moment() : null, createdAt: new Date(start), ...values };
    all.push(made);
    return made;
  };
  const say = (where: Conversation, count: number, metadata: (seq: number, kind: string) => Record<string, unknown>): void => {
    // The newest unread ones are then Tasks for the most part, and some of every other kind come after the first 200.
    const days = where.kind === "task" || chance(0.4) ? 25 : 6;
    for (let seq = 1; seq <= count; seq++) {
      const kind = chance(where.kind === "thread" ? 0.4 : 0.03) ? "projection" : chance(0.35) ? "event" : "chat";
      const content = where.kind === "doc" && kind === "event" && chance(0.3) ? oneOf(["Settled D-1 at version 2", "D-1 is working again"]) : `${kind} ${seq} here`;
      const message = {
        id: uuid(), conversationId: where.id, convSeq: seq, senderId: oneOf(ids), kind, content, createdAt: moment(days),
        countsUnread: chance(kind === "chat" ? 0.95 : 0.6),
        mentions: chance(0.12) ? [oneOf(ids)] : [],
        metadata: { ...(chance(0.08) ? { by_server: true } : {}), ...metadata(seq, kind) },
      } as const;
      said.push(message);
      where.lastSeq = seq;
      if (message.countsUnread) Object.assign(where, { lastChatSeq: seq, lastChatAt: message.createdAt });
    }
  };
  const roots = [
    ...Array.from({ length: 10 }, (_, n) => conversation({ kind: n < 7 ? "channel" : "private", name: `place-${n}` })),
    ...ids.flatMap((one, n) => ids.slice(n + 1).map((other) => conversation({ kind: "dm", dmKey: [one, other].toSorted().join(":") }))),
  ];
  for (const place of roots) {
    const inIt = place.kind === "dm" ? place.dmKey!.split(":") : ids.filter(() => chance(0.6));
    members.push(...inIt.map((actorId) => ({ conversationId: place.id, actorId })));
    say(place, chance(0.2) ? 240 : upTo(30), () => ({}));
  }
  const home = (): string | null => (chance(0.15) ? null : oneOf(chance(0.8) ? roots.slice(0, 7) : roots).id);

  const taskRows: Rows<typeof tasks> = [];
  for (let number = 1; number <= 430; number++) {
    const room = conversation({ kind: "task", parentConversationId: home() });
    say(room, upTo(12), () => ({}));
    const status = chance(0.25) ? "waiting" : oneOf(TASK_STATUSES.filter((one) => one !== "waiting"));
    const waitingOn = status === "waiting" ? oneOf(["answer", "approval", "external"] as const) : null;
    taskRows.push({
      id: uuid(), taskNumber: number, workroomConversationId: room.id, title: `Task ${number}`, createdBy: ids[0]!, assigneeId: oneOf(ids), status, waitingOn,
      waitingForId: waitingOn === null || waitingOn === "external" ? null : oneOf(ids),
      waitingEventId: status === "waiting" && chance(0.6) ? (said.findLast((message) => message.conversationId === room.id)?.id ?? null) : null,
    });
  }
  const docRows: Rows<typeof docs> = [];
  const versions: Rows<typeof docVersions> = [];
  const comments: Rows<typeof docComments> = [];
  for (let number = 1; number <= 60; number++) {
    const room = conversation({ kind: "doc", parentConversationId: home() });
    say(room, 1 + upTo(20), (_, kind) =>
      kind === "event" ? (chance(0.2) ? { doc_status: "settled" } : {}) : chance(0.4) ? { doc_review: `D-${number}`, direct_for: chance(0.5) ? [oneOf(ids)] : [] } : {});
    const id = uuid();
    const events = said.filter((message) => message.conversationId === room.id && message.kind === "event" && chance(0.6));
    docRows.push({ id, docNumber: number, conversationId: room.id, title: `Doc ${number}`, createdBy: ids[0]!, status: oneOf(["working", "settled", "archived"]), currentVersion: Math.max(1, events.length) });
    versions.push(...events.map((event, n) => ({ docId: id, version: n + 1, authorId: event.senderId, content: "Text", blockBlame: [], eventSeq: event.convSeq })));
    for (let n = upTo(3); n > 0; n--) comments.push({ docId: id, version: 1, authorId: oneOf(ids), body: "Why?", eventSeq: 1, resolvedAt: chance(0.3) ? moment() : null });
  }
  const topics = said.filter((message) => roots.some((place) => place.id === message.conversationId) && chance(0.2)).slice(0, 170);
  for (const topic of topics) {
    say(conversation({ kind: "thread", parentConversationId: topic.conversationId, parentMessageId: topic.id }), upTo(7), (_, kind) => {
      if (kind !== "projection") return {};
      const task = oneOf(taskRows);
      const event = chance(0.7) ? task.waitingEventId : oneOf(said).id;
      return { task_ref: `T-${task.taskNumber}`, task_status: oneOf(["todo", "backlog", "done", "canceled", "waiting", "waiting"]), ...(event == null ? {} : { waiting_event_id: event }) };
    });
  }

  const owed: Rows<typeof obligations> = [];
  const taskOf = new Map(taskRows.map((task) => [task.workroomConversationId, task.id!]));
  const isThread = new Set(all.filter((place) => place.kind === "thread").map((place) => place.id));
  for (const message of said) {
    for (const debtorId of ids) {
      const taskId = taskOf.get(message.conversationId);
      if (!chance(message.mentions?.includes(debtorId) === true ? 0.5 : taskId !== undefined ? 0.004 : isThread.has(message.conversationId) ? 0.15 : 0.03)) continue;
      const kind = chance(taskId === undefined ? 0.1 : 0.4) ? "answer" : "turn";
      if (kind === "answer" && chance(0.7)) Object.assign(message.metadata!, { waiting_on: "answer" });
      owed.push({
        debtorId, conversationId: message.conversationId, taskId: kind === "answer" ? (taskId ?? null) : null, causeId: message.id, causeSeq: message.convSeq, kind,
        reason: kind === "answer" ? "question" : "mention", depth: 0, ...(chance(0.4) ? { settledAt: moment(), settledHow: "read" as const } : {}),
      });
    }
  }
  const read: Rows<typeof readStates> = [];
  for (const [n, actorId] of ids.entries()) {
    for (const place of all) {
      if (!chance(n === 0 ? 0.9 : 0.5)) continue;
      const later = chance(place.kind === "task" ? 0.08 : 0.3) && place.lastSeq > 0;
      read.push({
        actorId, targetKind: "conv", targetId: place.id, lastReadSeq: chance(0.1) ? place.lastSeq : upTo(Math.floor(place.lastSeq * 0.8)), following: chance(0.9),
        pinnedAt: chance(place.kind === "task" ? 0.02 : 0.3) ? moment() : null,
        ...(later ? { laterUntil: new Date(chance(0.6) ? "2099-01-01T00:00:00Z" : "2026-01-01T00:00:00Z"), laterSeq: place.lastSeq } : {}),
      });
    }
    for (const doc of docRows) {
      const last = all.find((place) => place.id === doc.conversationId)!.lastSeq;
      if (chance(0.6)) read.push({ actorId, targetKind: "doc", targetId: doc.id!, lastReadSeq: upTo(last), lastDeliveredSeq: upTo(last) });
    }
  }

  await db.transaction(async (tx) => {
    // A thread names a message, and a message its conversation: the threads come after what they are under.
    const threads = all.filter((place) => place.kind === "thread");
    const under = new Set(threads.map((place) => place.id));
    await insert(tx, conversations, all.filter((place) => !under.has(place.id)));
    await insert(tx, messages, said.filter((message) => !under.has(message.conversationId)));
    await insert(tx, conversations, threads);
    await insert(tx, messages, said.filter((message) => under.has(message.conversationId)));
    await insert(tx, conversationMembers, members);
    await insert(tx, tasks, taskRows);
    await insert(tx, docs, docRows);
    await insert(tx, docVersions, versions);
    await insert(tx, docComments, comments);
    await insert(tx, obligations, owed);
    await insert(tx, readStates, read);
  });
  await db.execute(sql`ANALYZE`);
  return people;
}

async function insert<T extends PgTable>(tx: DbTx, table: T, rows: Rows<T>): Promise<void> {
  for (let from = 0; from < rows.length; from += 500) await tx.insert(table).values(rows.slice(from, from + 500) as never);
}
