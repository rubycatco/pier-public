/**
 * The Docs' routes, `/api/docs` and below: a Doc and its text, its comments and reviews.
 * What each may do, and who may do it, lives in `docs/`.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Context, Hono } from "hono";

import {
  createDocBodySchema,
  createDocCommentBodySchema,
  docContentQuerySchema,
  editDocBodySchema,
  listDocCommentsQuerySchema,
  listDocsQuerySchema,
  markDocReadBodySchema,
  parseWith,
  publishDocReviewBodySchema,
  submitDocBodySchema,
  updateDocBodySchema,
  updateDocCommentBodySchema,
} from "@pier/shared/core";
import {
  DOC_STATUSES,
  DOCS_LISTED_CAP,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  SEEN_MESSAGE_IDS_HEADER,
  SEEN_UP_TO_SEQ_HEADER,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocDto,
  type DocResponse,
  type DocsResponse,
  type DocStatus,
  type EditDocResponse,
  type MarkDocReadResponse,
  type NotWoken,
  type PublishDocReviewResponse,
  type SubmitDocResponse,
} from "@pier/shared/protocol";

import { requireOwnerWebSession } from "../auth/permissions.ts";
import { findListedHome } from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { createDoc, editDoc, submitDoc, updateDoc } from "../docs/changeDoc.ts";
import { createComment, getCommentChange, listComments, markDocRead, publishReview, updateComment } from "../docs/comments.ts";
import type { ChangedDoc } from "../docs/docLock.ts";
import { getDocContent, listDocs } from "../docs/docView.ts";
import { markDocShown } from "../docs/versionsShown.ts";
import { InvalidRequestError } from "../errors.ts";
import type { ReceiptChanges } from "../messages/receipts.ts";
import type { SeenCursor } from "../messages/sendMessage.ts";
import { WAKES_UNCHANGED } from "../wakes/wakes.ts";
import type { AppDependencies } from "./app.ts";
import { jsonBody, parseSeenCursor, valid, type Env } from "./requestHelpers.ts";

/** What the Docs' routes take from `createApp`: its own dependencies as they were given, and its `notWokenBy`. */
export interface DocsRoutesOptions {
  readonly db: DbPool;
  readonly onMessageSent: AppDependencies["onMessageSent"];
  readonly onDocChanged: AppDependencies["onDocChanged"];
  readonly onRunsChanged: AppDependencies["onRunsChanged"];
  readonly onInboxChanged: AppDependencies["onInboxChanged"];
  readonly onReceiptsChanged: AppDependencies["onReceiptsChanged"];
  /** `not_woken` for an answer: see `createApp`. */
  readonly notWokenBy: (
    tx: DbTx,
    messageIds: readonly (string | undefined)[],
  ) => Promise<{ readonly not_woken?: NotWoken; readonly not_woken_archived?: readonly string[] }>;
}

/** The Doc a route changed, as browsers are told of it (T-700). */
const ofDto = (doc: DocDto): ChangedDoc => ({ ref: doc.ref, conversationId: doc.conversation_id });

/** What goes with comments the request publishes: what its writer has seen of the Doc's conversation, as on a message. */
const publishing = (c: Context<Env>): { readonly seen: SeenCursor | undefined; readonly changes: ReceiptChanges } => ({
  seen: parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER)),
  changes: new Set(),
});

export function serveDocs(
  app: Hono<Env>,
  { db, onMessageSent, onDocChanged, onInboxChanged, onReceiptsChanged, onRunsChanged, notWokenBy }: DocsRoutesOptions,
): void {
  const tellReceipts = (changes: ReceiptChanges): void => {
    for (const conversationId of changes) onReceiptsChanged?.(conversationId);
  };

  app.get("/api/docs", async (c) => {
    const query = valid(parseWith(listDocsQuerySchema, c.req.query()));
    const homeId = query.home === undefined ? undefined : await findListedHome(db, c.var.actor.id, query.home, "Docs");
    const response: DocsResponse = {
      docs: await listDocs(db, c.var.actor, DOCS_LISTED_CAP, {
        homeId,
        folder: query.folder ?? undefined,
        status: query.status,
        pinned: query.pinned === "true",
      }),
    };
    return c.json(response);
  });

  app.post("/api/docs", async (c) => {
    const body = valid(parseWith(createDocBodySchema, await jsonBody(c.req)));
    const change = await db.transaction((tx) => createDoc(tx, c.var.actor, body));
    onMessageSent?.(change.event, WAKES_UNCHANGED);
    onDocChanged?.(undefined, ofDto(change.doc));
    if (change.startsEditing === true) onRunsChanged?.();
    const response: DocResponse = { doc: change.doc };
    return c.json(response, 201);
  });

  app.get("/api/docs/:ref", async (c) => {
    const { version } = valid(parseWith(docContentQuerySchema, c.req.query()));
    // Like a quoted passage's change, an earlier version is for the owner's comparison on the page, not for agents.
    if (version !== undefined) requireOwnerWebSession(c.var.actor, "Only the signed-in owner can compare earlier versions of a Doc.");
    return c.json(await getDocContent(db, c.var.actor, c.req.param("ref"), version));
  });

  app.post("/api/docs/:ref/edits", async (c) => {
    const body = valid(parseWith(editDocBodySchema, await jsonBody(c.req)));
    const edit = await db.transaction((tx) => editDoc(tx, c.var.actor, c.req.param("ref"), body));
    onMessageSent?.(edit.event, WAKES_UNCHANGED);
    onDocChanged?.(undefined, ofDto(edit.doc));
    if (edit.startsEditing === true) onRunsChanged?.();
    const response: EditDocResponse = { doc: edit.doc, applied: edit.applied, refused: edit.refused };
    return c.json(response);
  });

  app.put("/api/docs/:ref/content", async (c) => {
    const body = valid(parseWith(submitDocBodySchema, await jsonBody(c.req)));
    const published = publishing(c);
    const { submission, notWoken } = await db.transaction(async (tx) => {
      const submitted = await submitDoc(tx, c.var.actor, c.req.param("ref"), body, published);
      return { submission: submitted, notWoken: await notWokenBy(tx, [submitted.review?.id]) };
    });
    if (submission.event !== undefined) onMessageSent?.(submission.event, WAKES_UNCHANGED);
    if (submission.review !== undefined) onMessageSent?.(submission.review, WAKES_UNCHANGED);
    if (submission.changed || submission.published.length > 0) onDocChanged?.(undefined, ofDto(submission.doc));
    if (submission.editingChanged) onRunsChanged?.();
    tellReceipts(published.changes);
    const response: SubmitDocResponse = {
      doc: submission.doc,
      changed: submission.changed,
      merged: submission.merged,
      kept: submission.kept,
      published: submission.published,
      ...notWoken,
    };
    return c.json(response);
  });

  app.patch("/api/docs/:ref", async (c) => {
    const body = valid(parseWith(updateDocBodySchema, await jsonBody(c.req)));
    const change = await db.transaction((tx) => updateDoc(tx, c.var.actor, c.req.param("ref"), body));
    if (change.event !== undefined) onMessageSent?.(change.event, WAKES_UNCHANGED);
    onDocChanged?.(undefined, ofDto(change.doc));
    const response: DocResponse = { doc: change.doc };
    return c.json(response);
  });

  app.get("/api/docs/:ref/comments", async (c) => {
    const query = valid(parseWith(listDocCommentsQuerySchema, c.req.query()));
    const rawSeenVersion = c.req.header(SEEN_DOC_VERSION_HEADER);
    const seenVersion =
      rawSeenVersion !== undefined && /^[1-9]\d{0,14}$/.test(rawSeenVersion) ? Number(rawSeenVersion) : undefined;
    const rawSeenStatus = c.req.header(SEEN_DOC_STATUS_HEADER);
    const seenStatus =
      rawSeenStatus !== undefined && (DOC_STATUSES as readonly string[]).includes(rawSeenStatus)
        ? (rawSeenStatus as DocStatus)
        : undefined;
    let readAdvanced = false;
    const response: DocCommentsResponse = await db.transaction(async (tx) => {
      readAdvanced = false;
      const listed = await listComments(tx, c.var.actor, c.req.param("ref"), {
        peek: query.peek === "true",
        seenVersion,
        seenStatus,
        onReadAdvanced: () => {
          readAdvanced = true;
        },
      });
      // `pier doc show` fetches the comments of the whole Doc it shows, and says which version and status that was.
      if (c.var.actor.kind === "agent" && query.peek !== "true" && seenVersion !== undefined) {
        await markDocShown(tx, c.var.actor.id, c.req.param("ref"), { version: seenVersion, status: seenStatus });
      }
      return listed;
    });
    if (readAdvanced && c.var.actor.kind === "human") onInboxChanged?.(c.var.actor.id);
    return c.json(response);
  });

  app.post("/api/docs/:ref/read", async (c) => {
    const body = valid(parseWith(markDocReadBodySchema, await jsonBody(c.req)));
    const response: MarkDocReadResponse = await db.transaction((tx) =>
      markDocRead(tx, c.var.actor, c.req.param("ref"), body),
    );
    if (response.advanced) onInboxChanged?.(c.var.actor.id);
    return c.json(response);
  });

  app.post("/api/docs/:ref/comments", async (c) => {
    const body = valid(parseWith(createDocCommentBodySchema, await jsonBody(c.req)));
    const published = publishing(c);
    const { made, notWoken } = await db.transaction(async (tx) => {
      const commented = await createComment(tx, c.var.actor, c.req.param("ref"), body, published);
      return { made: commented, notWoken: await notWokenBy(tx, [commented.message?.id]) };
    });
    if (made.message !== undefined) onMessageSent?.(made.message, WAKES_UNCHANGED);
    onDocChanged?.(undefined, made.doc);
    if (made.editingChanged === true) onRunsChanged?.();
    tellReceipts(published.changes);
    const [comment] = made.comments;
    if (comment === undefined) throw new Error("A comment was made and not returned");
    const response: DocCommentResponse = { comment, ...notWoken };
    return c.json(response, 201);
  });

  app.post("/api/docs/:ref/review", async (c) => {
    // It took no body at first, and some callers still send none.
    const { drafts } = valid(parseWith(publishDocReviewBodySchema, (await c.req.text()) === "" ? {} : await jsonBody(c.req)));
    const published = publishing(c);
    const { review, notWoken } = await db.transaction(async (tx) => {
      const reviewed = await publishReview(tx, c.var.actor, c.req.param("ref"), published, drafts);
      return { review: reviewed, notWoken: await notWokenBy(tx, [reviewed.message?.id]) };
    });
    if (review.message !== undefined) onMessageSent?.(review.message, WAKES_UNCHANGED);
    onDocChanged?.(undefined, review.doc);
    if (review.editingChanged === true) onRunsChanged?.();
    tellReceipts(published.changes);
    const response: PublishDocReviewResponse = { comments: review.comments, ...notWoken };
    return c.json(response);
  });

  app.get("/api/docs/:ref/comments/:number/change", async (c) => {
    requireOwnerWebSession(c.var.actor, "Only the signed-in owner can compare earlier passages in a Doc.");
    const number = Number(c.req.param("number"));
    if (!Number.isSafeInteger(number) || number < 1) throw new InvalidRequestError("Name a comment by its number.");
    return c.json(await getCommentChange(db, c.var.actor.id, c.req.param("ref"), number));
  });

  app.patch("/api/docs/:ref/comments/:number", async (c) => {
    const number = Number(c.req.param("number"));
    if (!Number.isSafeInteger(number) || number < 1) throw new InvalidRequestError("Name a comment by its number.");
    const body = valid(parseWith(updateDocCommentBodySchema, await jsonBody(c.req)));
    const changed = await db.transaction((tx) => updateComment(tx, c.var.actor, c.req.param("ref"), number, body));
    if (changed.message !== undefined) onMessageSent?.(changed.message, WAKES_UNCHANGED);
    onDocChanged?.(undefined, changed.doc);
    const response: DocCommentResponse = { comment: changed.comment };
    return c.json(response);
  });
}
