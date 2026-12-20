/**
 * How far an agent has been shown a Doc's versions (T-1259): `last_delivered_seq` on its `target_kind = 'doc'` row of
 * `read_states`, kept apart from how far it has fetched the Doc's comments (`last_read_seq` there, which an edit over
 * comments it has not seen is refused by, `UNREAD_COMMENTS`). The Doc's version and status events up to there are not
 * unread to it (inbox/needsMe.ts); its comments, and what is said in its conversation, stay unread until it reads them.
 *
 * Moved on by the guide a turn that ended well was given (runs/runLifecycle.ts), up to the event of the version the
 * delivery held, as fixed when it was made; and by `pier doc show`, up to the version and status it showed. Never back.
 */

import { and, eq, sql } from "drizzle-orm";

import type { DocStatus } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { docs, docVersions, messages, readStates } from "../db/schema.ts";
import { isDocVersionOrStatusEventSql } from "./comments.ts";
import { getDoc } from "./docView.ts";

/** The agent has been shown the Doc's versions up to the event at `through` in its conversation. */
export async function markVersionsShown(tx: DbTx, agentId: string, docId: string, through: number): Promise<void> {
  await tx
    .insert(readStates)
    .values({ actorId: agentId, targetKind: "doc", targetId: docId, lastDeliveredSeq: through })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: { lastDeliveredSeq: sql`GREATEST(${readStates.lastDeliveredSeq}, excluded.last_delivered_seq)` },
    });
}

/**
 * The agent was shown the whole Doc at `version` with `status`: as it stands, every version and status event so far;
 * an older version, or another status, only up to that version's event. The Doc is held (`FOR SHARE`) until commit, so
 * no change comes between what was looked at and the mark. Nothing for a Doc it cannot see, or a version it has not.
 */
export async function markDocShown(
  tx: DbTx,
  agentId: string,
  reference: string,
  shown: { readonly version: number; readonly status: DocStatus | undefined },
): Promise<void> {
  const visible = await getDoc(tx, agentId, reference);
  const [doc] = await tx
    .select({ version: docs.currentVersion, status: docs.status, conversationId: docs.conversationId })
    .from(docs)
    .where(eq(docs.id, visible.id))
    .for("share");
  if (doc === undefined || shown.version > doc.version) return;
  const [through] =
    shown.version === doc.version && shown.status === doc.status
      ? await tx
          .select({ seq: sql<number | null>`max(${messages.convSeq})`.mapWith(Number) })
          .from(messages)
          .where(and(eq(messages.conversationId, doc.conversationId), isDocVersionOrStatusEventSql(sql`${visible.id}::uuid`)))
      : await tx
          .select({ seq: docVersions.eventSeq })
          .from(docVersions)
          .where(and(eq(docVersions.docId, visible.id), eq(docVersions.version, shown.version)));
  if (through?.seq === null || through?.seq === undefined) return;
  await markVersionsShown(tx, agentId, visible.id, through.seq);
}
