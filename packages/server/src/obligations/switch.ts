/**
 * The switch to the record of who owes a response (T-1136), made once by the first server of the release that makes
 * it, before it hands anyone anything (runs/orchestrator.ts).
 *
 * Migration 0058 marks the table with when the release began. The server before serves by the rules before until this
 * one takes over (fly.toml `release_command`), so the switch goes by what it stored, read and settled up to then, in one
 * transaction (T-1136:36, T-1136:39, T-1136:46):
 * - A message stored without rows, as when the server before failed to record them, gets those it is verified still to
 *   call for: a turn the rules before still owed, a question its Task still waits on from that actor. Not a reply passed
 *   to a Task, which its thread's followers never owed.
 * - A turn the rules before counted as done with, read or given there, is passed, whenever that was. Not one a turn in
 *   flight was handed, one a failed turn is still to do again, or one a Run of this server's read.
 * - What reading settled for a turn that failed and is still to be done again is owed again.
 * - What watching a channel or following a thread alone brought is withdrawn where the debtor no longer does, or does
 *   only from after it (T-1136:55): the server before stopped it without a word to the rows.
 * Questions are left as they are. Made again, the switch changes nothing.
 */

import { and, asc, gte, lt, sql } from "drizzle-orm";

import type { DbPool, DbTx } from "../db/client.ts";
import { messages, obligations } from "../db/schema.ts";
import { PASSED_TO_TASK_KEY } from "../runs/wake.ts";
import { setRecallBaseline } from "./recall.ts";
import { owedRowsFor } from "./record.ts";

const MARK = /^T-1136 switch (\S+)$/;

/** How long before the release began a message without rows is looked at: the check by hand before it covers the rest. */
const UNRECORDED_LOOKBACK_MS = 60 * 60_000;

/**
 * `finishSwitch` for this server, which took over at `takeover`: true once the switch is made, or there is none to make.
 * Until then each call tries again with the same `takeover`, and says false when it failed: nobody is handed anything.
 */
export function switchFinisher(db: DbPool, takeover: Date): () => Promise<boolean> {
  let made = false;
  return async () => {
    if (made) return true;
    try {
      await finishSwitch(db, takeover);
      made = true;
    } catch (error) {
      console.error("Switching to who owes a response failed; nobody is handed anything until it is made:", error);
    }
    return made;
  };
}

/**
 * Makes the switch, if the table is marked for it, and takes the mark off; and where questions are called again from,
 * if a later release marked that (recall.ts `setRecallBaseline`). Returns whether there was either to make.
 */
export async function finishSwitch(db: DbPool, takeover: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('obligations-switch', 0))`);
    const switched = await switchOver(tx, takeover);
    return (await setRecallBaseline(tx)) || switched;
  });
}

/** The switch itself, made if the table is marked for it: whether it was. */
async function switchOver(tx: DbTx, takeover: Date): Promise<boolean> {
  const marked = (await tx.execute(sql`SELECT obj_description('"obligations"'::regclass, 'pg_class') AS "mark"`)) as {
    readonly rows: readonly { readonly mark: string | null }[];
  };
  const began = MARK.exec(marked.rows[0]?.mark ?? "")?.[1];
  if (began === undefined) return false;
  const until = sql`${takeover.toISOString()}::timestamptz`;
  await recordWhatWasMissed(tx, new Date(new Date(began).getTime() - UNRECORDED_LOOKBACK_MS), takeover);
  await tx.execute(sql`UPDATE "obligations" AS "o" SET "settled_at" = now(), "settled_how" = 'withdrawn'
    WHERE "o"."settled_at" IS NULL AND (("o"."reason" = 'watched' AND NOT ${stillWatched}) OR ("o"."reason" = 'follower' AND NOT ${stillFollowed}))`);
  await tx.execute(sql`UPDATE "obligations" AS "o" SET "settled_at" = now(), "settled_how" = 'passed'
    WHERE "o"."settled_at" IS NULL AND "o"."kind" = 'turn' AND "o"."created_at" < ${until} AND "o"."given_run_id" IS NULL
      AND "o"."cause_seq" <= (${doneBefore}) AND NOT ${inFlight} AND NOT ${toBeDoneAgain}`);
  await tx.execute(sql`UPDATE "obligations" AS "o" SET "settled_at" = NULL, "settled_how" = NULL, "settled_run_id" = NULL
    WHERE "o"."settled_how" = 'read' AND "o"."given_run_id" IS NULL AND "o"."settled_at" < ${until}
      AND EXISTS (SELECT 1 FROM "runs" AS "r"
        LEFT JOIN "read_states" AS "rs"
          ON "rs"."actor_id" = "r"."agent_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "r"."target_conversation_id"
        WHERE "r"."id" = "o"."settled_run_id" AND "r"."retry_through" > coalesce("rs"."last_delivered_seq", 0))`);
  await tx.execute(sql`COMMENT ON TABLE "obligations" IS NULL`);
  return true;
}

/**
 * How far the rules before counted the debtor of the row in scope as `o` done with its conversation: read or given
 * there, and for the return of its own `pier wake`, given.
 */
const doneBefore = sql`SELECT CASE WHEN "o"."reason" = 'own_wake' THEN coalesce("rs"."last_delivered_seq", 0)
    ELSE GREATEST(coalesce("rs"."last_read_seq", 0), coalesce("rs"."last_delivered_seq", 0)) END
  FROM "read_states" AS "rs"
  WHERE "rs"."actor_id" = "o"."debtor_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "o"."conversation_id"`;

/** The debtor of the row in scope as `o` watches its channel from before the row's message (obligations/owedBy.ts). */
const stillWatched = sql`EXISTS (SELECT 1 FROM "conversation_members" AS "m"
  WHERE "m"."conversation_id" = "o"."conversation_id" AND "m"."actor_id" = "o"."debtor_id" AND "m"."watch_from_seq" < "o"."cause_seq")`;

/** The debtor of the row in scope as `o` follows its thread, with replies calling on it from before the row's message. */
const stillFollowed = sql`EXISTS (SELECT 1 FROM "read_states" AS "rs"
  WHERE "rs"."actor_id" = "o"."debtor_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "o"."conversation_id"
    AND "rs"."following" AND coalesce("rs"."replies_wake_after_seq", 0) < "o"."cause_seq")`;

/** The row in scope as `o` was handed to a turn of its debtor's that has not ended: that turn settles it. */
const inFlight = sql`EXISTS (SELECT 1 FROM "runs" AS "r"
  WHERE "r"."agent_id" = "o"."debtor_id" AND "r"."status" IN ('starting', 'running', 'idle')
    AND ("r"."pending_deliveries" -> "o"."conversation_id"::text ->> 'delivered')::integer >= "o"."cause_seq")`;

/** A turn of the debtor's there failed and is still to be done again through the row in scope as `o` (`runs.retry_through`). */
const toBeDoneAgain = sql`EXISTS (SELECT 1 FROM "runs" AS "r"
  LEFT JOIN "read_states" AS "rs"
    ON "rs"."actor_id" = "r"."agent_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "r"."target_conversation_id"
  WHERE "r"."agent_id" = "o"."debtor_id" AND "r"."target_conversation_id" = "o"."conversation_id"
    AND "r"."retry_through" >= "o"."cause_seq" AND "r"."retry_through" > coalesce("rs"."last_delivered_seq", 0))`;

/** Rows for the messages stored from `from` until `until` that have none, as far as each is verified still owed. */
async function recordWhatWasMissed(tx: DbTx, from: Date, until: Date): Promise<void> {
  const unrecorded = await tx
    .select()
    .from(messages)
    .where(
      and(
        gte(messages.createdAt, from),
        lt(messages.createdAt, until),
        sql`NOT EXISTS (SELECT 1 FROM ${obligations} WHERE ${obligations.causeId} = ${messages.id})`,
        sql`NOT (coalesce(${messages.metadata}, '{}'::jsonb) ? ${sql.raw(`'${PASSED_TO_TASK_KEY}'`)})`,
      ),
    )
    .orderBy(asc(messages.createdAt), asc(messages.convSeq));
  for (const message of unrecorded) {
    const verified = [];
    // What needs a person beyond a Task's question is only compared (T-1254): this switch is the agents'.
    for (const { row, shadow } of await owedRowsFor(tx, message)) if (!shadow && (await stillOwed(tx, row))) verified.push(row);
    if (verified.length > 0) await tx.insert(obligations).values(verified).onConflictDoNothing({ target: [obligations.debtorId, obligations.causeId] });
  }
}

/** A question its Task still waits on from the debtor; a turn the rules before had not counted as done with. */
async function stillOwed(tx: DbTx, row: typeof obligations.$inferInsert): Promise<boolean> {
  const found = (await tx.execute(
    row.kind === "answer"
      ? sql`SELECT 1 FROM "tasks" WHERE "workroom_conversation_id" = ${row.conversationId} AND "status" = 'waiting'
          AND "waiting_event_id" = ${row.causeId} AND "waiting_for_id" = ${row.debtorId}`
      : sql`SELECT 1 FROM (SELECT ${row.debtorId}::uuid AS "debtor_id", ${row.conversationId}::uuid AS "conversation_id",
          ${row.reason}::text AS "reason") AS "o" WHERE ${row.causeSeq}::bigint > coalesce((${doneBefore}), 0)`,
  )) as { readonly rows: readonly unknown[] };
  return found.rows.length > 0;
}
