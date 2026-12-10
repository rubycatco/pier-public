import { and, eq, sql } from "drizzle-orm";

import type { ConversationKind, PinChannelResponse } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { conversations, docs, readStates } from "../db/schema.ts";
import { ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { ensureDirectConversation, findConversation, parseTarget } from "./access.ts";

export interface SetPinnedResult {
  readonly response: PinChannelResponse;
  readonly kind: ConversationKind;
}

/**
 * Pins or unpins an open, visible channel, direct message, or unarchived, visible Doc in the caller's own
 * sidebar (`read_states.pinned_at` on `target_kind = 'conv'`), addressed by `#name`, `@handle`, `D-<number>`,
 * immutable `conversation.id`, or `docs.id`.
 *
 * Pinning a direct message by `@handle` creates the DM conversation if it does not exist yet (never on unpin);
 * pinning never joins the caller to a channel, never marks a pure reader as following a Doc (`following` defaults
 * to `false` when inserting a new Doc row), and leaves any existing `last_read_seq`, `last_delivered_seq`, and
 * `following` settings untouched. Re-pinning an already-pinned target preserves its original `pinned_at`
 * timestamp so pin order does not shift.
 */
export async function setConversationPinned(
  tx: DbTx,
  actor: Actor,
  targetText: string,
  pinned: boolean,
): Promise<SetPinnedResult> {
  if (actor.run !== undefined) await holdRunLive(tx, actor.run.id);
  const parsed = parseTarget(targetText);
  if (pinned && parsed.type === "dm") {
    await ensureDirectConversation(tx, actor.id, parsed.handle);
  }
  let conversation = await findConversation(tx, actor.id, parsed);
  if (conversation === undefined && isUuid(targetText)) {
    const [docById] = await tx
      .select({ conversationId: docs.conversationId })
      .from(docs)
      .where(eq(docs.id, targetText.toLowerCase()));
    if (docById !== undefined) {
      conversation = await findConversation(tx, actor.id, { type: "id", id: docById.conversationId });
    }
  }
  if (conversation === undefined) throw new ConversationNotFoundError(targetText);

  if (conversation.kind === "doc") {
    const [doc] = await tx
      .select({ status: docs.status })
      .from(docs)
      .where(eq(docs.conversationId, conversation.id));
    if (conversation.archivedAt !== null || doc === undefined || doc.status === "archived") {
      throw new InvalidRequestError(
        `${conversation.target} is archived. Only open channels, direct messages, and unarchived Docs can be pinned.`,
      );
    }
  } else if (
    (conversation.kind !== "channel" && conversation.kind !== "private" && conversation.kind !== "dm") ||
    conversation.archivedAt !== null
  ) {
    throw new InvalidRequestError(
      `${conversation.target} is not an open channel, direct message, or unarchived Doc. Only open channels, direct messages, and unarchived Docs can be pinned.`,
    );
  }

  const [fresh] = await tx
    .select({ archivedAt: conversations.archivedAt })
    .from(conversations)
    .where(eq(conversations.id, conversation.id))
    .for("share");
  if (fresh === undefined || fresh.archivedAt !== null) {
    throw new InvalidRequestError(
      `${conversation.target} is archived. Only open channels, direct messages, and unarchived Docs can be pinned.`,
    );
  }

  if (!pinned) {
    await tx
      .update(readStates)
      .set({ pinnedAt: null })
      .where(
        and(
          eq(readStates.actorId, actor.id),
          eq(readStates.targetKind, "conv"),
          eq(readStates.targetId, conversation.id),
        ),
      );
    return {
      kind: conversation.kind,
      response: {
        id: conversation.id,
        target: conversation.target,
        pinned: false,
        pinned_at: null,
      },
    };
  }

  const [state] = await tx
    .insert(readStates)
    .values({
      actorId: actor.id,
      targetKind: "conv",
      targetId: conversation.id,
      following: conversation.kind !== "doc",
      pinnedAt: sql`now()`,
    })
    .onConflictDoUpdate({
      target: [readStates.actorId, readStates.targetKind, readStates.targetId],
      set: {
        pinnedAt: sql`coalesce(${readStates.pinnedAt}, now())`,
      },
    })
    .returning({ pinnedAt: readStates.pinnedAt });

  const pinnedAt = state?.pinnedAt ?? null;
  return {
    kind: conversation.kind,
    response: {
      id: conversation.id,
      target: conversation.target,
      pinned: pinnedAt !== null,
      pinned_at: pinnedAt === null ? null : pinnedAt.toISOString(),
    },
  };
}
