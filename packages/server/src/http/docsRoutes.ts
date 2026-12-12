/**
 * The Docs' routes, `/api/docs` and below: a Doc and its text, its comments and reviews, and its public preview.
 * What each may do, and who may do it, lives in `docs/`.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import {
  createDocBodySchema,
  createDocCommentBodySchema,
  editDocBodySchema,
  listDocCommentsQuerySchema,
  listDocsQuerySchema,
  markDocReadBodySchema,
  parseWith,
  publishDocBodySchema,
  saveDocPublicationDraftBodySchema,
  submitDocBodySchema,
  updateDocBodySchema,
  updateDocCommentBodySchema,
} from "@pier/shared/core";
import {
  DOC_STATUSES,
  SEEN_DOC_STATUS_HEADER,
  SEEN_DOC_VERSION_HEADER,
  type DocCommentResponse,
  type DocCommentsResponse,
  type DocPublicationStateResponse,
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
import { createComment, listComments, markDocRead, publishReview, updateComment } from "../docs/comments.ts";
import { getDocContent, listDocs } from "../docs/docView.ts";
import {
  discardDocPublicationDraft,
  getDocPublicationState,
  publishDocPreview,
  revokeDocPublicLink,
  saveDocPublicationDraft,
} from "../docs/publicPreview.ts";
import { InvalidRequestError } from "../errors.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, jsonBody, valid, type Env } from "./requestHelpers.ts";

/** What the Docs' routes take from `createApp`: its own dependencies as they were given, and its `notWokenBy`. */
export interface DocsRoutesOptions {
  readonly db: DbPool;
  readonly onMessageSent: AppDependencies["onMessageSent"];
  readonly onDocChanged: AppDependencies["onDocChanged"];
  readonly onInboxChanged: AppDependencies["onInboxChanged"];
  readonly publicPreviewOptions: AppDependencies["publicPreviewOptions"];
  /** `not_woken` for an answer: see `createApp`. */
  readonly notWokenBy: (
    tx: DbTx,
    messageIds: readonly (string | undefined)[],
  ) => Promise<{ readonly not_woken?: NotWoken; readonly not_woken_archived?: readonly string[] }>;
}

/** `GET /api/docs` lists the newest this many. */
const MAX_DOCS_LISTED = 200;

export function serveDocs(
  app: Hono<Env>,
  { db, onMessageSent, onDocChanged, onInboxChanged, publicPreviewOptions, notWokenBy }: DocsRoutesOptions,
): void {
  app.get("/api/docs", async (c) => {
    const query = valid(parseWith(listDocsQuerySchema, c.req.query()));
    const homeId = query.home === undefined ? undefined : await findListedHome(db, c.var.actor.id, query.home, "Docs");
    const response: DocsResponse = { docs: await listDocs(db, c.var.actor, MAX_DOCS_LISTED, { homeId, folder: query.folder ?? undefined, status: query.status }) };
    return c.json(response);
  });

  app.post("/api/docs", async (c) => {
    const body = valid(parseWith(createDocBodySchema, await jsonBody(c.req)));
    const change = await db.transaction((tx) => createDoc(tx, c.var.actor, body));
    onMessageSent?.(change.event);
    onDocChanged?.();
    const response: DocResponse = { doc: change.doc };
    return c.json(response, 201);
  });

  app.get("/api/docs/:ref", async (c) => c.json(await getDocContent(db, c.var.actor.id, c.req.param("ref"))));

  app.post("/api/docs/:ref/edits", async (c) => {
    const body = valid(parseWith(editDocBodySchema, await jsonBody(c.req)));
    const edit = await db.transaction((tx) => editDoc(tx, c.var.actor, c.req.param("ref"), body));
    onMessageSent?.(edit.event);
    onDocChanged?.();
    const response: EditDocResponse = { doc: edit.doc, applied: edit.applied, refused: edit.refused };
    return c.json(response);
  });

  app.put("/api/docs/:ref/content", async (c) => {
    const body = valid(parseWith(submitDocBodySchema, await jsonBody(c.req)));
    const { submission, notWoken } = await db.transaction(async (tx) => {
      const submitted = await submitDoc(tx, c.var.actor, c.req.param("ref"), body);
      return { submission: submitted, notWoken: await notWokenBy(tx, [submitted.review?.id]) };
    });
    if (submission.event !== undefined) onMessageSent?.(submission.event);
    if (submission.review !== undefined) onMessageSent?.(submission.review);
    if (submission.changed || submission.published.length > 0) onDocChanged?.();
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
    if (change.event !== undefined) onMessageSent?.(change.event);
    onDocChanged?.();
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
    const response: DocCommentsResponse = await db.transaction((tx) => {
      readAdvanced = false;
      return listComments(tx, c.var.actor, c.req.param("ref"), {
        peek: query.peek === "true",
        seenVersion,
        seenStatus,
        onReadAdvanced: () => {
          readAdvanced = true;
        },
      });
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
    const { made, notWoken } = await db.transaction(async (tx) => {
      const commented = await createComment(tx, c.var.actor, c.req.param("ref"), body);
      return { made: commented, notWoken: await notWokenBy(tx, [commented.message?.id]) };
    });
    if (made.message !== undefined) onMessageSent?.(made.message);
    onDocChanged?.();
    const [comment] = made.comments;
    if (comment === undefined) throw new Error("A comment was made and not returned");
    const response: DocCommentResponse = { comment, ...notWoken };
    return c.json(response, 201);
  });

  app.post("/api/docs/:ref/review", async (c) => {
    const { review, notWoken } = await db.transaction(async (tx) => {
      const published = await publishReview(tx, c.var.actor, c.req.param("ref"));
      return { review: published, notWoken: await notWokenBy(tx, [published.message?.id]) };
    });
    if (review.message !== undefined) onMessageSent?.(review.message);
    onDocChanged?.();
    const response: PublishDocReviewResponse = { comments: review.comments, ...notWoken };
    return c.json(response);
  });

  app.patch("/api/docs/:ref/comments/:number", async (c) => {
    const number = Number(c.req.param("number"));
    if (!Number.isSafeInteger(number) || number < 1) throw new InvalidRequestError("Name a comment by its number.");
    const body = valid(parseWith(updateDocCommentBodySchema, await jsonBody(c.req)));
    const changed = await db.transaction((tx) => updateComment(tx, c.var.actor, c.req.param("ref"), number, body));
    if (changed.message !== undefined) onMessageSent?.(changed.message);
    onDocChanged?.();
    const response: DocCommentResponse = { comment: changed.comment };
    return c.json(response);
  });

  // Doc public preview workflow: persisted drafts, server preflight, owner approval, and revocation (T-68).
  app.get("/api/docs/:ref/publication", async (c) => {
    const response: DocPublicationStateResponse = await getDocPublicationState(
      db,
      c.var.actor,
      c.req.param("ref"),
      publicPreviewOptions,
    );
    return c.json(response);
  });

  app.put("/api/docs/:ref/publication/draft", async (c) => {
    const body = valid(parseWith(saveDocPublicationDraftBodySchema, await jsonBody(c.req)));
    const state = await db.transaction((tx) =>
      saveDocPublicationDraft(tx, c.var.actor, c.req.param("ref"), body, publicPreviewOptions),
    );
    onDocChanged?.();
    return c.json(state);
  });

  app.delete("/api/docs/:ref/publication/draft", async (c) => {
    const discarded = await db.transaction((tx) => discardDocPublicationDraft(tx, c.var.actor, c.req.param("ref")));
    onDocChanged?.();
    const state = await getDocPublicationState(db, c.var.actor, discarded.docId, publicPreviewOptions);
    return c.json(state);
  });

  app.post("/api/docs/:ref/publication/publish", beforeParsing(requireOwnerWebSession), async (c) => {
    const body = valid(parseWith(publishDocBodySchema, await jsonBody(c.req)));
    const published = await db.transaction((tx) =>
      publishDocPreview(tx, c.var.actor, c.req.param("ref"), body, publicPreviewOptions),
    );
    onMessageSent?.(published.event);
    onDocChanged?.();
    return c.json(published.state, published.createdNewLink ? 201 : 200);
  });

  app.post("/api/docs/:ref/publication/revoke", async (c) => {
    // Commit revocation, nonce rotation, and audit event first; refresh panel state outside the
    // transaction so a draft preflight or read failure can never roll back a revocation.
    const revoked = await db.transaction((tx) => revokeDocPublicLink(tx, c.var.actor, c.req.param("ref")));
    if (revoked.event !== undefined) onMessageSent?.(revoked.event);
    onDocChanged?.();
    const state = await getDocPublicationState(db, c.var.actor, revoked.docId, publicPreviewOptions);
    return c.json(state);
  });
}
