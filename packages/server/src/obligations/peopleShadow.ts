/**
 * Compares, on the primary, what needs a person by the record of who owes a response (T-1254, ②b of T-1136) with what
 * needs them by the inbox's rules (inbox/needsMe.ts, requests.ts and a Task waiting on them), one by one: by person,
 * conversation and the message that calls on them. Both are read in one read-only snapshot every 30 seconds at most.
 * Nothing here sends, pushes, shows or decides anything: it writes its own log lines, and once a day settles as read
 * the rows of messages a person has read (`settleReadByPeople`), so that the record does not grow with what they read.
 *
 * Each side keeps what the person put off ("Later"): whether it is counted is the same reading on both, and is logged.
 *
 * - A message that needs them (`turn`): old, `needsMeMessageSql` in a conversation the inbox lists for them
 *   (`inboxConversationSql`); new, their open row for it, unread (`isInboxMessageUnreadSql`) where the inbox lists it,
 *   and `needsMeWhereSql`.
 * - A question (`answer`): old, a Task waiting on their answer or approval for its `waiting_event_id`, or a request in a
 *   message for them that still waits (`stillWaits`); new, their open row for it. Read or not, followed or not.
 *
 * Every Task's question is compared, on record since T-1136; any other message since the comparison began: since this
 * process began comparing, or since the first row on record of what needs a person beyond a Task's question, whichever
 * is earlier, so that a restart keeps the window (T-1254:16). Each thing is matched by person and message, and then by
 * where it is, its kind and whether it is put off. Every difference is written as one JSON line when it appears
 * (`person_needs_diff`) and one when it is gone (`person_needs_diff_gone`), with ids and codes only, never words.
 */

import { and, eq, gt, gte, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";

import type { ObligationKind, ObligationSettlement } from "@pier/shared/protocol";

import { isNotArchived, isRootOfConversation, root, visibleTo } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, conversations, docs, messages, obligations, readStates, tasks } from "../db/schema.ts";
import {
  convLastReadSql,
  docRead,
  inboxConversationSql,
  isInboxMessageUnreadSql,
  laterInEffectSql,
  needsMeMessageSql,
  needsMeWhereSql,
  pastCursorSql,
} from "../inbox/needsMe.ts";
import { isRequest, REQUEST_FOR_KEY, stillWaits } from "../messages/requestStanding.ts";
import { deployedCommitShort } from "../slowOperations.ts";

/** At most one comparison this often: a push about a message waits 60 seconds (push/queue.ts). */
export const COMPARE_PEOPLE_EVERY_MS = 30_000;
/** How often what people read is settled on record. */
export const SETTLE_READ_EVERY_MS = 24 * 60 * 60_000;

/** One thing that needs a person, by one side. */
export interface Need {
  readonly personId: string;
  readonly conversationId: string;
  readonly causeId: string;
  readonly kind: ObligationKind;
  /** They put it off ("Later", inbox/later.ts): listed, not counted. */
  readonly later: boolean;
}

export type DiffSide = "old_only" | "new_only" | "both";

export interface PersonDiff extends Need {
  readonly side: DiffSide;
  /**
   * Why. For `old_only`: `no_row` (nothing on record), `settled:<how>`, `kind:<kind>` (on record as the other kind),
   * `conversation` (on record elsewhere), `filter` (open, as the inbox has it, and still not read as needing them). For
   * `new_only`: `rule` (a message the inbox's rules do not count for them), `stale` (a question no longer asked of
   * them). For `both`: what differs, of `conversation`, `kind` and `later`, joined by `+`; the fields are the old side's.
   */
  readonly cls: string;
  /** For `both`: the new side's. */
  readonly other?: Pick<Need, "conversationId" | "kind" | "later">;
}

const keyOf = (need: Pick<Need, "personId" | "causeId">): string => `${need.personId} ${need.causeId}`;
const differences = (old: Need, now: Need): string[] =>
  (["conversationId", "kind", "later"] as const).filter((field) => old[field] !== now[field]).map((field) => (field === "conversationId" ? "conversation" : field));

/** The conversation cursor row of the person, and the Doc's, for `needsMe.ts`'s fragments. */
const ownReadState = (personId: string): SQL =>
  and(eq(readStates.actorId, personId), eq(readStates.targetKind, "conv"), eq(readStates.targetId, conversations.id))!;
const docOf: SQL = and(eq(conversations.kind, "doc"), eq(docs.conversationId, conversations.id))!;
const ownDocRead = (personId: string): SQL =>
  and(eq(conversations.kind, "doc"), eq(docRead.actorId, personId), eq(docRead.targetKind, "doc"), eq(docRead.targetId, docs.id))!;

/** When the record of what needs people beyond a Task's question began: its first row, or undefined while none. */
export async function recordOfPeopleBegan(executor: DbPool | DbTx): Promise<Date | undefined> {
  const [row] = await executor
    .select({ at: sql<string | null>`min(${obligations.createdAt})` })
    .from(obligations)
    .innerJoin(actors, and(eq(actors.id, obligations.debtorId), eq(actors.kind, "human")))
    .where(or(inArray(obligations.reason, ["dm", "mention"]), and(eq(obligations.reason, "question"), isNull(obligations.taskId))));
  return row?.at == null ? undefined : new Date(row.at);
}

/** What needs the person by the inbox's rules, since `since`, and every Task's question to them. */
async function oldNeeds(tx: DbTx, person: { readonly id: string; readonly kind: "human" }, since: Date): Promise<Need[]> {
  const messagesNeeding = await tx
    .select({ conversationId: conversations.id, causeId: messages.id, later: laterInEffectSql })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, ownReadState(person.id))
    .leftJoin(docs, docOf)
    .leftJoin(docRead, ownDocRead(person.id))
    .innerJoin(messages, and(eq(messages.conversationId, conversations.id), gt(messages.convSeq, convLastReadSql), gte(messages.createdAt, since)))
    .where(and(inboxConversationSql(person.id), needsMeMessageSql(person)));
  const questions = await tx
    .select({ conversationId: conversations.id, causeId: sql<string>`${tasks.waitingEventId}`, later: laterInEffectSql })
    .from(tasks)
    .innerJoin(conversations, eq(conversations.id, tasks.workroomConversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, ownReadState(person.id))
    .where(
      and(
        eq(tasks.status, "waiting"),
        inArray(tasks.waitingOn, ["answer", "approval"]),
        eq(tasks.waitingForId, person.id),
        isNotNull(tasks.waitingEventId),
        isNull(conversations.archivedAt),
        visibleTo(person.id),
      ),
    );
  const requests = await tx
    .select({ conversationId: conversations.id, causeId: messages.id, later: laterInEffectSql })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, ownReadState(person.id))
    .where(
      and(
        isRequest,
        sql`${messages.metadata} ->> ${REQUEST_FOR_KEY} = ${person.id}`,
        stillWaits(),
        isNotArchived,
        visibleTo(person.id),
        gte(messages.createdAt, since),
      ),
    );
  return [
    ...messagesNeeding.map((row) => ({ personId: person.id, ...row, kind: "turn" as const })),
    ...[...questions, ...requests].map((row) => ({ personId: person.id, ...row, kind: "answer" as const })),
  ];
}

/** What needs the person by their open rows, read as the inbox will read them. */
async function newNeeds(tx: DbTx, person: { readonly id: string; readonly kind: "human" }, since: Date): Promise<Need[]> {
  const asTurn = and(
    eq(obligations.kind, "turn"),
    gte(messages.createdAt, since),
    inboxConversationSql(person.id),
    isInboxMessageUnreadSql(person),
    needsMeWhereSql,
  );
  // A Task's question as the inbox reads a Task waiting on them; a request in a message as requests.ts reads it.
  const asQuestion = and(
    eq(obligations.kind, "answer"),
    visibleTo(person.id),
    or(
      and(isNotNull(obligations.taskId), isNull(conversations.archivedAt)),
      and(isNull(obligations.taskId), isNotArchived, gte(messages.createdAt, since)),
    ),
  );
  const rows = await tx
    .select({ conversationId: conversations.id, causeId: obligations.causeId, kind: obligations.kind, later: laterInEffectSql })
    .from(obligations)
    .innerJoin(messages, eq(messages.id, obligations.causeId))
    .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
    .innerJoin(root, isRootOfConversation)
    .leftJoin(readStates, ownReadState(person.id))
    .leftJoin(docs, docOf)
    .leftJoin(docRead, ownDocRead(person.id))
    .where(and(eq(obligations.debtorId, person.id), isNull(obligations.settledAt), or(asTurn, asQuestion)));
  return rows.map((row) => ({ personId: person.id, ...row }));
}

/** What one comparison finds, in one snapshot, for every person. Exported for tests. */
export async function comparePeopleInSnapshot(tx: DbTx, since: Date, only?: ReadonlySet<string>): Promise<PersonDiff[]> {
  const people = (await tx.select({ id: actors.id }).from(actors).where(and(eq(actors.kind, "human"), isNull(actors.archivedAt)))).filter(
    (person) => only === undefined || only.has(person.id),
  );
  const diffs: PersonDiff[] = [];
  for (const { id } of people) {
    const person = { id, kind: "human" as const };
    const old = new Map((await oldNeeds(tx, person, since)).map((need) => [keyOf(need), need]));
    const now = new Map((await newNeeds(tx, person, since)).map((need) => [keyOf(need), need]));
    const oldOnly = [...old.values()].filter((need) => !now.has(keyOf(need)));
    const newOnly = [...now.values()].filter((need) => !old.has(keyOf(need)));
    for (const need of old.values()) {
      const other = now.get(keyOf(need));
      const differ = other === undefined ? [] : differences(need, other);
      if (other !== undefined && differ.length > 0) {
        diffs.push({ ...need, side: "both", cls: differ.join("+"), other: { conversationId: other.conversationId, kind: other.kind, later: other.later } });
      }
    }
    if (oldOnly.length > 0) {
      const recorded = await tx
        .select({ causeId: obligations.causeId, conversationId: obligations.conversationId, kind: obligations.kind, settledHow: obligations.settledHow })
        .from(obligations)
        .where(and(eq(obligations.debtorId, id), inArray(obligations.causeId, oldOnly.map((need) => need.causeId))));
      for (const need of oldOnly) {
        const row = recorded.find((each) => each.causeId === need.causeId);
        const cls =
          row === undefined
            ? "no_row"
            : row.settledHow !== null
              ? `settled:${row.settledHow as ObligationSettlement}`
              : row.kind !== need.kind
                ? `kind:${row.kind}`
                : row.conversationId !== need.conversationId
                  ? "conversation"
                  : "filter";
        diffs.push({ ...need, side: "old_only", cls });
      }
    }
    for (const need of newOnly) diffs.push({ ...need, side: "new_only", cls: need.kind === "answer" ? "stale" : "rule" });
  }
  return diffs;
}

/**
 * Settles as read each person's open `turn` row of a message they have read, by the cursor that message is read by
 * (`pastCursorSql`): what needs them is what they have not read yet, so these are done with. Their questions stay.
 */
export async function settleReadByPeople(db: DbPool): Promise<number> {
  const people = await db.select({ id: actors.id }).from(actors).where(eq(actors.kind, "human"));
  let settled = 0;
  for (const { id } of people) {
    const read = db
      .select({ id: obligations.id })
      .from(obligations)
      .innerJoin(messages, eq(messages.id, obligations.causeId))
      .innerJoin(conversations, eq(conversations.id, obligations.conversationId))
      .leftJoin(readStates, ownReadState(id))
      .leftJoin(docs, docOf)
      .leftJoin(docRead, ownDocRead(id))
      .where(and(eq(obligations.debtorId, id), eq(obligations.kind, "turn"), isNull(obligations.settledAt), sql`NOT ${pastCursorSql({ kind: "human" })}`));
    const done = await db
      .update(obligations)
      .set({ settledAt: sql`now()`, settledHow: "read" })
      .where(and(inArray(obligations.id, read), isNull(obligations.settledAt)))
      .returning({ id: obligations.id });
    settled += done.length;
  }
  return settled;
}

interface Seen {
  readonly diff: PersonDiff;
  readonly firstAt: Date;
  comparisons: number;
}

/** Compares every 30 seconds until stopped, as the server's background work (server.ts `start`). */
export function startPeopleShadow(db: DbPool): () => Promise<void> {
  const shadow = createPeopleShadow({ db });
  const timer = setInterval(() => shadow.compareInBackground(), COMPARE_PEOPLE_EVERY_MS);
  timer.unref();
  shadow.compareInBackground();
  return async () => {
    clearInterval(timer);
    await shadow.whenIdle();
  };
}

export interface PeopleShadow {
  /** Compares now, unless one is under way or the last began less than 30 seconds ago. Never throws. */
  compareInBackground(): void;
  /** For tests: one comparison, awaited (and the settling of what was read, when due). */
  compareNow(): Promise<readonly PersonDiff[]>;
  /** Once the comparison under way, if any, is over. */
  whenIdle(): Promise<void>;
}

export function createPeopleShadow({
  db,
  now = () => new Date(),
  write = (line: Record<string, unknown>) => console.log(JSON.stringify(line)),
  only,
}: {
  readonly db: DbPool;
  readonly now?: () => Date;
  readonly write?: (line: Record<string, unknown>) => void;
  /** For tests: these people only, as the database holds every test's worlds. */
  readonly only?: ReadonlySet<string>;
}): PeopleShadow {
  const current = new Map<string, Seen>();
  /** When this process began comparing: what was said since is compared, whatever is on record. */
  const startedAt = now();
  let running: Promise<void> | undefined;
  let lastAt = Number.NEGATIVE_INFINITY;
  let settledAt = Number.NEGATIVE_INFINITY;
  let began: Date | undefined;

  const line = (event: string, diff: PersonDiff, extra: Record<string, unknown>): void =>
    write({
      event,
      commit: deployedCommitShort(),
      side: diff.side,
      class: diff.cls,
      kind: diff.kind,
      actor_id: diff.personId,
      conversation_id: diff.conversationId,
      cause_id: diff.causeId,
      later: diff.later,
      ...(diff.other === undefined
        ? {}
        : { new_conversation_id: diff.other.conversationId, new_kind: diff.other.kind, new_later: diff.other.later }),
      ...extra,
    });

  async function compareNow(): Promise<readonly PersonDiff[]> {
    const at = now();
    if (at.getTime() - settledAt >= SETTLE_READ_EVERY_MS) {
      settledAt = at.getTime();
      try {
        await settleReadByPeople(db);
      } catch (error) {
        console.error("Settling what people read on the record of who owes a response failed:", error);
      }
    }
    began ??= await recordOfPeopleBegan(db);
    const since = began !== undefined && began < startedAt ? began : startedAt;
    const diffs = await db.transaction((tx) => comparePeopleInSnapshot(tx, since, only), { isolationLevel: "repeatable read", accessMode: "read only" });
    const found = new Map(diffs.map((diff) => [`${diff.side} ${diff.cls} ${keyOf(diff)}`, diff]));
    for (const [key, diff] of found) {
      const seen = current.get(key);
      if (seen !== undefined) {
        seen.comparisons += 1;
        continue;
      }
      current.set(key, { diff, firstAt: at, comparisons: 1 });
      line("person_needs_diff", diff, { at: at.toISOString() });
    }
    for (const [key, seen] of current) {
      if (found.has(key)) continue;
      current.delete(key);
      line("person_needs_diff_gone", seen.diff, {
        first_at: seen.firstAt.toISOString(),
        at: at.toISOString(),
        comparisons: seen.comparisons,
        duration_ms: at.getTime() - seen.firstAt.getTime(),
      });
    }
    return diffs;
  }

  return {
    compareInBackground(): void {
      const at = now().getTime();
      if (running !== undefined || at - lastAt < COMPARE_PEOPLE_EVERY_MS) return;
      lastAt = at;
      running = compareNow()
        .then(() => undefined)
        .catch((error: unknown) => console.error("Comparing what needs people with the record of who owes a response failed:", error))
        .finally(() => {
          running = undefined;
        });
    },
    compareNow,
    whenIdle: async () => {
      await running;
    },
  };
}
