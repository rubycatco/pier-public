/**
 * Before a server reads what needs a person from the rows of who owes a response (T-1254, inbox/needsMe.ts), it makes
 * those rows agree with the messages and Tasks they are owed for. The server before it may have left them apart: one
 * that did not read them yet stored a message, a decision or a request asked again also when it could not record what
 * that does to them, and one older still recorded nothing for people.
 *
 * Every start does it, so it does not matter which release ran before, a rollback included; where nothing is apart, it
 * changes nothing. It holds back whoever stores a message meanwhile, and waits for those under way: a request decided
 * or asked again, or a Task's answer, is stored with a message, so it is either seen here, or finds the rows made here
 * and settles them itself. Until it is done the inbox is not read and no push is sent (http/app.ts, push/delivery.ts);
 * what a message stored meanwhile does to them is worked out without these rows (push/queue.ts).
 */

import { sql } from "drizzle-orm";

import type { DbPool, DbTx } from "../db/client.ts";
import { WAITING_ON_KEY } from "../tasks/asks.ts";

/**
 * `correctPeopleRows` for this server, once: true when it is done. Asked while it is under way, it is the same one; it
 * says false when it failed, and is tried again the next time.
 */
export function peopleRowsReady(db: DbPool): () => Promise<boolean> {
  let done: Promise<boolean> | undefined;
  return () =>
    (done ??= db.transaction(correctPeopleRows).then(
      () => true,
      (error: unknown) => {
        done = undefined;
        console.error("Checking the record of what needs people failed; no inbox is read and no push sent until it is done:", error);
        return false;
      },
    ));
}

/** Makes people's rows agree with what is stored. Exported for its tests: a server calls `peopleRowsReady`. */
export async function correctPeopleRows(tx: DbTx): Promise<void> {
  await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
  await tx.execute(sql`LOCK TABLE "messages" IN SHARE MODE`);

  // A request in a message (messages/ownerRequests.ts) waits until it is decided, or its asker asks again there.
  await tx.execute(sql`UPDATE "obligations" AS "o"
    SET "settled_at" = now(), "settled_how" = CASE WHEN ${decided} THEN 'answered' ELSE 'replaced' END
    FROM "messages" AS "m", "actors" AS "p"
    WHERE "m"."id" = "o"."cause_id" AND "p"."id" = "o"."debtor_id" AND "p"."kind" = 'human'
      AND "o"."kind" = 'answer' AND "o"."task_id" IS NULL AND "o"."settled_at" IS NULL AND (${decided} OR ${askedAgain})`);
  await tx.execute(sql`INSERT INTO "obligations" ("debtor_id", "conversation_id", "cause_id", "cause_seq", "kind", "reason", "depth")
    SELECT "p"."id", "m"."conversation_id", "m"."id", "m"."conv_seq", 'answer', 'question', "m"."wake_depth"
    FROM "messages" AS "m"
    JOIN "actors" AS "p" ON "p"."kind" = 'human' AND "p"."id"::text = "m"."metadata" ->> 'request_for'
    WHERE "m"."kind" = 'chat' AND "m"."metadata" ? 'waiting_action' AND NOT ${decided} AND NOT ${askedAgain}
    ${owedAgain}`);

  // A Task's question waits for as long as the Task waits on it. Besides the one the Task itself names, it may ask others
  // (tasks/asks.ts): each says for itself what it asks for, was settled in the transaction that ended it, and is never
  // settled here while the Task still waits on someone, so that no start drops a question. A Task that names no event
  // that asked gets no row: it is asked itself (inbox/needsMe.ts `taskAsksSql`).
  await tx.execute(sql`UPDATE "obligations" AS "o" SET "settled_at" = now(), "settled_how" = 'withdrawn'
    FROM "actors" AS "p"
    WHERE "p"."id" = "o"."debtor_id" AND "p"."kind" = 'human' AND "o"."kind" = 'answer' AND "o"."task_id" IS NOT NULL AND "o"."settled_at" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "tasks" AS "t" WHERE "t"."id" = "o"."task_id" AND "t"."status" = 'waiting'
        AND (("t"."waiting_event_id" = "o"."cause_id" AND "t"."waiting_for_id" = "o"."debtor_id")
          OR ("t"."waiting_on" IN ('answer', 'approval') AND EXISTS (SELECT 1 FROM "messages" AS "asked"
            WHERE "asked"."id" = "o"."cause_id" AND "asked"."metadata" ? ${sql.raw(`'${WAITING_ON_KEY}'`)}))))`);
  await tx.execute(sql`INSERT INTO "obligations" ("debtor_id", "conversation_id", "task_id", "cause_id", "cause_seq", "kind", "reason", "depth")
    SELECT "p"."id", "m"."conversation_id", "t"."id", "m"."id", "m"."conv_seq", 'answer', 'question', "m"."wake_depth"
    FROM "tasks" AS "t"
    JOIN "actors" AS "p" ON "p"."id" = "t"."waiting_for_id" AND "p"."kind" = 'human'
    JOIN "messages" AS "m" ON "m"."id" = "t"."waiting_event_id"
    WHERE "t"."status" = 'waiting' AND "t"."waiting_on" IN ('answer', 'approval')
    ${owedAgain}`);

  // A message for them that they have not read, by the rules of owedBy.ts, however long ago it was said: in a direct
  // conversation, a chat message or an event naming them; a Doc review for them, unseen on the Doc's page too; anywhere
  // else, a message naming them; and in a thread under a direct conversation, which takes no new messages since T-669,
  // a chat message where they follow. What is looked at as the inbox is read plays no part: whether they follow the
  // Doc or the Task, put it off, or the Task is open. One on record already is left as it is.
  await tx.execute(sql`INSERT INTO "obligations" ("debtor_id", "conversation_id", "cause_id", "cause_seq", "kind", "reason", "depth")
    SELECT "p"."id", "m"."conversation_id", "m"."id", "m"."conv_seq", 'turn',
      CASE
        WHEN "c"."kind" = 'dm' AND "m"."kind" = 'chat' THEN 'dm'
        WHEN "p"."id" = ANY("m"."mentions") OR "m"."metadata" ? 'doc_review' THEN 'mention'
        ELSE 'follower'
      END,
      "m"."wake_depth"
    FROM "actors" AS "p"
    CROSS JOIN "conversations" AS "c"
    LEFT JOIN "conversations" AS "parent" ON "parent"."id" = "c"."parent_conversation_id"
    LEFT JOIN "docs" AS "d" ON "c"."kind" = 'doc' AND "d"."conversation_id" = "c"."id"
    LEFT JOIN "read_states" AS "rs" ON "rs"."actor_id" = "p"."id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "c"."id"
    LEFT JOIN "read_states" AS "dr" ON "dr"."actor_id" = "p"."id" AND "dr"."target_kind" = 'doc' AND "dr"."target_id" = "d"."id"
    JOIN "messages" AS "m" ON "m"."conversation_id" = "c"."id" AND "m"."conv_seq" > coalesce("rs"."last_read_seq", 0)
    WHERE "p"."kind" = 'human'
      AND "m"."counts_unread"
      AND ("m"."sender_id" <> "p"."id" OR "m"."metadata" @> '{"by_server": true}'::jsonb)
      AND NOT coalesce("m"."kind" = 'chat' AND "m"."metadata" ? 'waiting_action' AND "m"."metadata" ->> 'request_for' = "p"."id"::text, false)
      AND CASE
        WHEN "c"."kind" = 'doc' AND "m"."metadata" ? 'doc_review'
          THEN "m"."metadata" @> jsonb_build_object('direct_for', jsonb_build_array("p"."id"::text)) AND "m"."conv_seq" > coalesce("dr"."last_read_seq", 0)
        WHEN "c"."kind" = 'dm'
          THEN ("m"."kind" = 'chat' AND EXISTS (SELECT 1 FROM "conversation_members" AS "cm" WHERE "cm"."conversation_id" = "c"."id" AND "cm"."actor_id" = "p"."id"))
            OR ("m"."kind" = 'event' AND "p"."id" = ANY("m"."mentions"))
        WHEN "c"."kind" = 'thread' AND "parent"."kind" = 'dm' AND "m"."kind" = 'chat' AND coalesce("rs"."following", false) THEN true
        ELSE "p"."id" = ANY("m"."mentions")
      END
    ON CONFLICT DO NOTHING`);
}

/** Someone decided the request in scope as `m`. */
const decided = sql`EXISTS (SELECT 1 FROM "messages" AS "answer"
  WHERE "answer"."conversation_id" = "m"."conversation_id" AND "answer"."conv_seq" > "m"."conv_seq" AND "answer"."kind" = 'event'
    AND "answer"."metadata" -> 'request_decision' ->> 'request_id' = "m"."id"::text)`;

/** Whoever asked the request in scope as `m` asked another there since, which takes its place. */
const askedAgain = sql`EXISTS (SELECT 1 FROM "messages" AS "again"
  WHERE "again"."conversation_id" = "m"."conversation_id" AND "again"."conv_seq" > "m"."conv_seq" AND "again"."kind" = 'chat'
    AND "again"."sender_id" = "m"."sender_id" AND "again"."metadata" ? 'waiting_action')`;

/** What is still asked is owed, whatever its row says. */
const owedAgain = sql`ON CONFLICT ("debtor_id", "cause_id") DO UPDATE
  SET "settled_at" = NULL, "settled_how" = NULL, "settled_run_id" = NULL WHERE "obligations"."settled_at" IS NOT NULL`;
