/**
 * `DELETE /api/conversations/:id`: the owner, signed in to the web page, deletes a thread for good
 * (conversations/threadDelete.ts, T-1493). No agent may, nor a token of the owner's own: what cannot be undone is
 * done only by hand. Anything but a thread is refused; nothing else is ever deleted.
 *
 * This route comes after the `/api/*` sign-in, so it has an actor.
 */

import type { Hono } from "hono";

import type { DeleteThreadResponse } from "@pier/shared/protocol";

import type { AttachmentFiles } from "../attachments/attachments.ts";
import { requireOwnerWebSession } from "../auth/permissions.ts";
import { deleteThreadWithRetries } from "../conversations/threadDelete.ts";
import type { DbPool } from "../db/client.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, type Env } from "./requestHelpers.ts";

const ONLY_BY_HAND = "Only the owner, signed in to the web page, can delete a thread. An agent asks the owner to.";

export function serveThreadDeletion(
  app: Hono<Env>,
  { db, now, files, panels, onRunEnded, onThreadDeleted, onInboxChanged }: {
    readonly db: DbPool;
    readonly now: () => Date;
    /** Where attachments' files are; without it there are none to take away. */
    readonly files: AttachmentFiles | undefined;
    readonly panels?: AppDependencies["panels"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
    readonly onThreadDeleted: AppDependencies["onThreadDeleted"];
    readonly onInboxChanged: AppDependencies["onInboxChanged"];
  },
): void {
  app.delete(
    "/api/conversations/:id",
    beforeParsing((actor) => requireOwnerWebSession(actor, ONLY_BY_HAND)),
    async (c) => {
      const deleted = await deleteThreadWithRetries(db, c.var.actor, c.req.param("id"), now);
      for (const run of deleted.endedRuns) onRunEnded?.(run);
      if (deleted.stoppedPanelRuns.length > 0) panels?.stopRuns(deleted.stoppedPanelRuns, "ended");
      onThreadDeleted?.({ conversationId: deleted.response.conversation_id, threadId: deleted.threadId, rootSeq: deleted.response.root_seq });
      for (const actorId of deleted.readers) onInboxChanged?.(actorId);
      const filesNotRemoved = files === undefined ? 0 : await files.removeUnused(deleted.storageKeys);
      return c.json({ ...deleted.response, files_not_removed: filesNotRemoved } satisfies DeleteThreadResponse);
    },
  );
}
