/**
 * Messages and the conversations they are in: reading and sending them, whom a draft would be for, their receipts,
 * watching and pinning a conversation, its threads, and marking it or the whole inbox read.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import { markAllReadBodySchema, parseWith, pinChannelBodySchema, receiptsQuerySchema, sendPreviewBodySchema, watchBodySchema } from "@pier/shared/core";
import { READ_AT_HEADER, SEEN_MESSAGE_IDS_HEADER, SEEN_PARENT_FROM_SEQ_HEADER, SEEN_UP_TO_SEQ_HEADER, type WatchResponse } from "@pier/shared/protocol";

import { setWatching } from "../conversations/attention.ts";
import { listThreads } from "../conversations/listThreads.ts";
import { markAllRead, markRead } from "../conversations/markRead.ts";
import { setConversationPinned } from "../conversations/pins.ts";
import { messageTransaction } from "../db/asyncCommit.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { retryWhenReportMoves } from "../messages/passToTask.ts";
import { previewSend } from "../messages/previewSend.ts";
import { readMessages } from "../messages/readMessages.ts";
import { readReceipts, type ReceiptChanges } from "../messages/receipts.ts";
import { sendMessage } from "../messages/sendMessage.ts";
import { followersNotWoken } from "../runs/notWoken.ts";
import { apiV1 } from "./apiV1.ts";
import { WAKES_UNCHANGED } from "../wakes/wakes.ts";
import type { AppDependencies } from "./app.ts";
import type { DocsRoutesOptions } from "./docsRoutes.ts";
import { jsonBody, parseReadAt, parseSeenCursor, parseSeenParentFrom, valid, type Env } from "./requestHelpers.ts";

export function serveMessages(
  app: Hono<Env>,
  { db, onMessageSent, onReceiptsChanged, onInboxChanged, onDocChanged, onActorsChanged, onChannelsChanged, onReachChanged, onMembershipChanged, onRunsChanged, notWokenBy, wakeDepthLimit }: {
    readonly db: DbPool;
    /** How many hops of agents waking agents wake an agent (`WakeLimits`): what is further reaches nobody. */
    readonly wakeDepthLimit: number;
    readonly onMessageSent: AppDependencies["onMessageSent"];
    readonly onReceiptsChanged: AppDependencies["onReceiptsChanged"];
    readonly onInboxChanged: AppDependencies["onInboxChanged"];
    readonly onDocChanged: AppDependencies["onDocChanged"];
    readonly onActorsChanged: AppDependencies["onActorsChanged"];
    readonly onChannelsChanged: AppDependencies["onChannelsChanged"];
    readonly onReachChanged: AppDependencies["onReachChanged"];
    readonly onMembershipChanged: AppDependencies["onMembershipChanged"];
    readonly onRunsChanged: AppDependencies["onRunsChanged"];
    /** `not_woken` for an answer: see `createApp`. */
    readonly notWokenBy: DocsRoutesOptions["notWokenBy"];
  },
): void {
  const tellReceipts = (changes: ReceiptChanges): void => {
    for (const conversationId of changes) onReceiptsChanged?.(conversationId);
  };

  app.on(...apiV1.listMessages.route, async (c) => {
    const query = valid(parseWith(apiV1.listMessages.query, c.req.query()));
    const changes: ReceiptChanges = new Set();
    const readAt = parseReadAt(c.req.header(READ_AT_HEADER));
    const read = (tx: DbTx) => readMessages(tx, c.var.actor, c.req.param("target"), query, changes, wakeDepthLimit, readAt);
    const page =
      query.peek === "true"
        ? await db.transaction(read, { accessMode: "read only" })
        : // The owner looking on at two others' direct conversation writes nothing either: nothing to commit early.
          await messageTransaction(db, read, { durable: ({ conversation }) => conversation.between !== undefined });
    tellReceipts(changes);
    return c.json(page);
  });

  app.get("/api/conversations/:target/receipts", async (c) => {
    const query = valid(parseWith(receiptsQuerySchema, c.req.query()));
    return c.json(await readReceipts(db, c.var.actor, c.req.param("target"), query));
  });

  // Whom a person's draft would be for, were it sent now (messages/previewSend.ts).
  app.post("/api/conversations/:target/messages/preview", async (c) => {
    const { content } = valid(parseWith(sendPreviewBodySchema, await jsonBody(c.req)));
    return c.json(await previewSend(db, c.var.actor, c.req.param("target"), content));
  });

  // Anyone for themselves, an owner for any agent, an admin agent for another in a channel: setWatching decides.
  app.post("/api/conversations/:target/watch", async (c) => {
    const { handle, on } = valid(parseWith(watchBodySchema, await jsonBody(c.req)));
    const { event, conversationId, ...watch } = await db.transaction((tx) => setWatching(tx, c.var.actor, { target: c.req.param("target"), handle, on }));
    // The event recorded tells the pages; without one, they are told it changed, so what a draft there says is asked again.
    if (event === undefined) onReachChanged?.(conversationId);
    else onMessageSent?.(event);
    return c.json(watch satisfies WatchResponse);
  });
  app.post("/api/conversations/:target/pin", async (c) => {
    const { pinned } = valid(parseWith(pinChannelBodySchema, await jsonBody(c.req)));
    const { kind, response } = await db.transaction((tx) =>
      setConversationPinned(tx, c.var.actor, c.req.param("target"), pinned),
    );
    if (kind === "doc") {
      onDocChanged?.(c.var.actor.id);
      onInboxChanged?.(c.var.actor.id);
    } else if (kind === "dm") {
      onActorsChanged?.(c.var.actor.id);
      onInboxChanged?.(c.var.actor.id);
    } else {
      onChannelsChanged?.(c.var.actor.id);
    }
    return c.json(response);
  });
  app.get("/api/conversations/:target/threads", async (c) => c.json(await listThreads(db, c.var.actor, c.req.param("target"), c.req.query("previews"))));

  app.on(...apiV1.markRead.route, async (c) => {
    const body = valid(parseWith(apiV1.markRead.body, await jsonBody(c.req)));
    const changes: ReceiptChanges = new Set();
    const read = await messageTransaction(db, (tx) => markRead(tx, c.var.actor, c.req.param("target"), body.up_to_seq, changes));
    tellReceipts(changes);
    onInboxChanged?.(c.var.actor.id);
    return c.json(read);
  });

  app.post("/api/inbox/read", async (c) => {
    const body = valid(parseWith(markAllReadBodySchema, await jsonBody(c.req)));
    const changes: ReceiptChanges = new Set();
    const read = await markAllRead(db, c.var.actor, body.kind, { changes });
    tellReceipts(changes);
    if (read.marked > 0) onInboxChanged?.(c.var.actor.id);
    return c.json(read);
  });

  app.on(...apiV1.sendMessage.route, async (c) => {
    const body = valid(parseWith(apiV1.sendMessage.body, await jsonBody(c.req)));
    const seen = parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER));
    const parentSeenFrom = parseSeenParentFrom(c.req.header(SEEN_PARENT_FROM_SEQ_HEADER));
    const changes: ReceiptChanges = new Set();
    // Sent again from the start when a Task reported in the thread meanwhile (messages/passToTask.ts).
    const { joinEvent, joinedIds, passedEvent, editingChanged, ...result } = await retryWhenReportMoves(() => messageTransaction(db, async (tx) => {
      const sent = await sendMessage(tx, c.var.actor, c.req.param("target"), body, seen, { parentSeenFrom, changes, wakeDepthLimit });
      // A message sent again was answered for the first time it was sent.
      if (sent.replayed) return sent;
      const followers = await followersNotWoken(tx, sent.message.id);
      return { ...sent, ...(await notWokenBy(tx, [sent.message.id])), ...(followers === undefined ? {} : { not_woken_followers: followers }) };
    }, { durable: (sent) => sent.joinEvent !== undefined })); // Putting someone in a channel changes who sees it.
    if (!result.replayed) onMessageSent?.(result.message, WAKES_UNCHANGED);
    if (editingChanged === true) onRunsChanged?.();
    tellReceipts(changes);
    // Those the message put in the channel, recorded there: in another conversation when it was sent in a thread.
    if (joinEvent !== undefined) onMessageSent?.(joinEvent, WAKES_UNCHANGED);
    if (joinedIds !== undefined) onMembershipChanged?.(joinedIds);
    // The reply passed to the Task reporting in the thread, in that Task's workroom.
    if (passedEvent !== undefined) onMessageSent?.(passedEvent, WAKES_UNCHANGED);
    return c.json(result, result.replayed ? 200 : 201);
  });
}
