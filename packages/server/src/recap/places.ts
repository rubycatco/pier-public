/** What the owner may be told of the conversations a day's recap names (recap.ts). */

import { and, eq, inArray } from "drizzle-orm";

import { taskRef, type RecapTask } from "@pier/shared/protocol";

import { isRootOfConversation, root, targetFor, visibleTo } from "../conversations/access.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, tasks } from "../db/schema.ts";

export interface Place {
  /** As the reader writes it: `T-42`, `#dev:12`. */
  readonly target: string;
  /** The channel it is, or whose thread, Task or Doc it is; null in a direct conversation, or with no Home. */
  readonly channel: { readonly id: string; readonly name: string } | null;
  /** Set for a Task's workroom. */
  readonly task: RecapTask | null;
}

/** The places of those of the conversations the reader sees: one not seen is not in the map. */
export async function placesSeen(tx: DbTx, readerId: string, ids: ReadonlySet<string>): Promise<ReadonlyMap<string, Place>> {
  if (ids.size === 0) return new Map();
  const rows = await tx
    .select({
      id: conversations.id,
      target: targetFor(readerId),
      rootId: root.id,
      rootKind: root.kind,
      rootName: root.name,
      taskNumber: tasks.taskNumber,
      title: tasks.title,
    })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .leftJoin(tasks, eq(tasks.workroomConversationId, conversations.id))
    .where(and(inArray(conversations.id, [...ids]), visibleTo(readerId)));
  return new Map(
    rows.map((row) => [
      row.id,
      {
        target: row.target,
        channel: (row.rootKind === "channel" || row.rootKind === "private") && row.rootName !== null ? { id: row.rootId, name: row.rootName } : null,
        task: row.taskNumber === null || row.title === null ? null : { ref: taskRef(row.taskNumber), title: row.title },
      },
    ]),
  );
}
