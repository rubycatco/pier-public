/**
 * Doc public previews: persisted release drafts, immutable approved
 * publications (shared foundation with D-7 Stage 1), and unauthenticated
 * public preview links (T-68).
 *
 * Security boundaries:
 * - Only a human workspace owner who can see the source Doc may publish,
 *   update, revoke, or discard a public preview draft.
 * - Approval is bound in one transaction to the exact `draft_revision` and
 *   `content_sha256` reviewed on screen, plus fresh server preflight checks.
 * - Public GET/HEAD requests at `/p/:token` and `/p/:token.txt` look up only
 *   `doc_public_links` joined to `doc_publications` by SHA-256 token hash, perform
 *   zero writes, never touch workspace tables, and never wake agents or create receipts.
 * - Every `/p/*` response (200 and 404, GET and HEAD, HTML and `.txt`) sends
 *   `Cache-Control: no-store`, `CDN-Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
 *   `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, and a zero-script,
 *   zero-remote-resource CSP.
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";

import {
  publicPreviewPath,
  type DocPublicationDraftDto,
  type DocPublicationDto,
  type DocPublicationStateResponse,
  type DocPublicationSummaryDto,
  type DocPublicLinkDto,
  type MessageDto,
  type PublicationPreflightDto,
  type PublishDocBody,
  type SaveDocPublicationDraftBody,
} from "@pier/shared/protocol";

import { isOwner, isOwnerWebSession, requireOwner, requireOwnerWebSession } from "../auth/permissions.ts";
import { hashToken, type Actor } from "../auth/tokens.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { actors, docPublicationDrafts, docPublications, docPublicLinks } from "../db/schema.ts";
import {
  InvalidRequestError,
  PublicationBlockedError,
  PublicationDraftChangedError,
  PublicationWarningsUnconfirmedError,
} from "../errors.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { lockDoc } from "./docLock.ts";
import { getDoc } from "./docView.ts";
import {
  renderPublicPreviewDocument,
  renderPublicPreviewError,
  renderPublicPreviewErrorText,
  renderPublicPreviewNotFound,
  renderPublicPreviewNotFoundText,
  renderPublicPreviewText,
} from "./publicMarkdown.ts";
import {
  hasPrivateConversationExcerptBlock,
  runPublicationPreflight,
  type PreflightBudget,
} from "./publicPreflight.ts";

/** Strictly validates a public link token before hashing or querying the database. */
const PUBLIC_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export const PUBLIC_PREVIEW_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "script-src 'none'",
  "connect-src 'none'",
  "img-src 'none'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

const PUBLIC_PREVIEW_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "cdn-cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
  "content-security-policy": PUBLIC_PREVIEW_CSP,
  vary: "Accept",
};

export const PUBLIC_PREVIEW_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  ...PUBLIC_PREVIEW_SECURITY_HEADERS,
};

export const PUBLIC_PREVIEW_TEXT_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/plain; charset=utf-8",
  ...PUBLIC_PREVIEW_SECURITY_HEADERS,
};

/**
 * Allows search crawlers to fetch `/p/` so they can observe `X-Robots-Tag: noindex`,
 * while keeping internal API, auth, git, and WebSocket endpoints disallowed and
 * omitting any sitemap of token URLs.
 */
export const ROBOTS_TXT = [
  "User-agent: *",
  "Allow: /p/",
  "Disallow: /api/",
  "Disallow: /auth/",
  "Disallow: /git/",
  "Disallow: /ws/",
  "",
].join("\n");

export interface PublicPreviewOptions {
  /** Override `PIER_ALLOWED_HOSTS` during preflight (used in tests). */
  readonly allowedHosts?: readonly string[] | undefined;
  /** Override preflight DB scan budget (used in tests). */
  readonly preflightBudget?: Partial<PreflightBudget> | undefined;
  /** Disable in-flight preflight coalescing when called inside a database transaction. */
  readonly coalescePreflight?: boolean | undefined;
}

function normalizeByline(byline: string | null | undefined): string | null {
  if (byline === undefined || byline === null) return null;
  const trimmed = byline.trim();
  return trimmed === "" ? null : trimmed;
}

/** Canonical SHA-256 hex digest binding approval to the exact title, content, and byline. */
export function canonicalPublicationSha256(artifact: {
  readonly title: string;
  readonly content: string;
  readonly byline: string | null;
}): string {
  const payload = JSON.stringify({
    title: artifact.title,
    content: artifact.content,
    byline: normalizeByline(artifact.byline),
  });
  return createHash("sha256").update(payload).digest("hex");
}

/** Redacts the secret token segment from `/p/<token>` before writing any server log line. */
export function redactPathForLog(path: string): string {
  return path.replace(/^(\/p\/)[^/]+/i, "$1[redacted]");
}

/** True when `path` belongs to the isolated public preview namespace (`/p` or `/p/...`). */
export const isPublicPreviewPath = (path: string): boolean => path === "/p" || path.startsWith("/p/");

const PUBLICATION_API_PATH = /^\/api\/docs\/[^/]+\/publication(?:\/|$)/i;

/**
 * True for paths that may handle unsanitized draft content or live public tokens.
 * Failures on these paths must never dump raw Error / Drizzle query messages or parameters into logs.
 */
export const isPublicationSensitivePath = (path: string): boolean =>
  isPublicPreviewPath(path) || PUBLICATION_API_PATH.test(path);

const SAFE_ERROR_NAME = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_ERROR_CODE = /^(?:[0-9A-Z]{5}|[A-Z][A-Z0-9_]{1,31})$/;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Formats an operational error log line for publication and `/p/*` routes containing ONLY
 * the HTTP method, redacted path, request identifier, and allowlisted error class / code.
 * Never logs `error.message`, SQL query text, or bound parameters (which may contain unsanitized drafts).
 */
export function formatSafePublicationErrorLog(
  method: string,
  path: string,
  error: unknown,
  headerRequestId?: string,
): string {
  const requestId =
    headerRequestId !== undefined && SAFE_REQUEST_ID.test(headerRequestId) ? headerRequestId : randomUUID();
  let errorName = "Error";
  let errorCode: string | undefined;
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && typeof current === "object"; depth += 1) {
    const record = current as { readonly name?: unknown; readonly code?: unknown; readonly cause?: unknown };
    if (depth === 0 && typeof record.name === "string" && SAFE_ERROR_NAME.test(record.name)) {
      errorName = record.name;
    }
    if (errorCode === undefined && typeof record.code === "string" && SAFE_ERROR_CODE.test(record.code)) {
      errorCode = record.code;
    }
    current = record.cause;
  }
  const codePart = errorCode === undefined ? "" : ` code=${errorCode}`;
  return `${method} ${redactPathForLog(path)} failed [request_id=${requestId} error=${errorName}${codePart}]`;
}

/**
 * Preserves a save-time private-conversation excerpt block recorded under the draft author's
 * visibility when viewed or approved by an actor (such as an owner) who cannot see that
 * private conversation—without revealing the conversation, line number, or matched text.
 */
function applyAuthorPrivateExcerptBlock(
  preflight: PublicationPreflightDto,
  authorPrivateExcerptBlockedBy: readonly string[],
): PublicationPreflightDto {
  if (authorPrivateExcerptBlockedBy.length === 0 || hasPrivateConversationExcerptBlock(preflight)) {
    return preflight;
  }
  return {
    ...preflight,
    blocked: true,
    findings: [
      {
        severity: "block",
        rule: "private_excerpt",
        field: "source",
        line: null,
        excerpt: "Draft author's private conversation excerpt",
        message:
          "The draft author's save-time preflight detected a verbatim excerpt from a private conversation. Have the draft author remove it, or discard the draft and start fresh.",
      },
      ...preflight.findings,
    ],
  };
}

/** Reads the Doc's draft, preflight, exact visitor HTML preview, and active public link state. */
export async function getDocPublicationState(
  db: DbPool,
  actor: Actor,
  reference: string,
  options: PublicPreviewOptions = {},
): Promise<DocPublicationStateResponse> {
  const doc = await getDoc(db, actor.id, reference);
  const owner = isOwner(actor);
  const canPublish = isOwnerWebSession(actor);

  const [draftRow] = await db
    .select({
      revision: docPublicationDrafts.revision,
      sourceVersion: docPublicationDrafts.sourceVersion,
      title: docPublicationDrafts.title,
      content: docPublicationDrafts.content,
      byline: docPublicationDrafts.byline,
      contentSha256: docPublicationDrafts.contentSha256,
      approvalNonce: docPublicationDrafts.approvalNonce,
      authorPrivateExcerptBlockedBy: docPublicationDrafts.authorPrivateExcerptBlockedBy,
      updatedAt: docPublicationDrafts.updatedAt,
      updatedBy: actors.handle,
    })
    .from(docPublicationDrafts)
    .innerJoin(actors, eq(actors.id, docPublicationDrafts.updatedBy))
    .where(and(eq(docPublicationDrafts.docId, doc.id), isNull(docPublicationDrafts.discardedAt)))
    .limit(1);

  let draft: DocPublicationDraftDto | null = null;
  if (draftRow !== undefined) {
    const preflight = applyAuthorPrivateExcerptBlock(
      await runPublicationPreflight(db, {
        actorId: actor.id,
        title: draftRow.title,
        content: draftRow.content,
        byline: draftRow.byline,
        sourceHomeKind: doc.home?.kind ?? null,
        allowedHosts: options.allowedHosts,
        budget: options.preflightBudget,
        coalesce: options.coalescePreflight,
      }),
      draftRow.authorPrivateExcerptBlockedBy,
    );
    draft = {
      revision: draftRow.revision,
      source_version: draftRow.sourceVersion,
      title: draftRow.title,
      content: draftRow.content,
      byline: draftRow.byline,
      content_sha256: draftRow.contentSha256,
      approval_nonce: draftRow.approvalNonce,
      updated_by: draftRow.updatedBy,
      updated_at: draftRow.updatedAt.toISOString(),
      preflight,
      preview_html: renderPublicPreviewDocument({
        title: draftRow.title,
        content: draftRow.content,
        byline: draftRow.byline,
      }),
    };
  }

  const [activeLink] = await db
    .select({
      createdAt: docPublicLinks.createdAt,
      updatedAt: docPublicLinks.updatedAt,
      shareToken: docPublicLinks.shareToken,
      pubId: docPublications.id,
      pubNumber: docPublications.publicationNumber,
      sourceVersion: docPublications.sourceVersion,
      draftRevision: docPublications.draftRevision,
      title: docPublications.title,
      content: docPublications.content,
      byline: docPublications.byline,
      contentSha256: docPublications.contentSha256,
      approvedAt: docPublications.approvedAt,
      approvedBy: actors.handle,
    })
    .from(docPublicLinks)
    .innerJoin(docPublications, eq(docPublications.id, docPublicLinks.publicationId))
    .innerJoin(actors, eq(actors.id, docPublications.approvedBy))
    .where(and(eq(docPublicLinks.docId, doc.id), isNull(docPublicLinks.revokedAt)))
    .limit(1);

  let published: DocPublicationDto | null = null;
  let publicLink: DocPublicLinkDto | null = null;
  if (activeLink !== undefined) {
    published = {
      id: activeLink.pubId,
      publication_number: activeLink.pubNumber,
      source_version: activeLink.sourceVersion,
      draft_revision: activeLink.draftRevision,
      title: activeLink.title,
      content: activeLink.content,
      byline: activeLink.byline,
      content_sha256: activeLink.contentSha256,
      approved_by: activeLink.approvedBy,
      approved_at: activeLink.approvedAt.toISOString(),
      preview_html: renderPublicPreviewDocument({
        title: activeLink.title,
        content: activeLink.content,
        byline: activeLink.byline,
      }),
    };
    publicLink = {
      created_at: activeLink.createdAt.toISOString(),
      updated_at: activeLink.updatedAt.toISOString(),
      // Only human owners receive the live URL path so agents do not capture live public tokens in transcripts.
      path: owner && activeLink.shareToken !== null ? publicPreviewPath(activeLink.shareToken) : null,
    };
  }

  const [latestPubRow] = await db
    .select({
      id: docPublications.id,
      publicationNumber: docPublications.publicationNumber,
      sourceVersion: docPublications.sourceVersion,
      title: docPublications.title,
      approvedAt: docPublications.approvedAt,
      approvedBy: actors.handle,
    })
    .from(docPublications)
    .innerJoin(actors, eq(actors.id, docPublications.approvedBy))
    .where(eq(docPublications.docId, doc.id))
    .orderBy(desc(docPublications.publicationNumber))
    .limit(1);

  const latestPublication: DocPublicationSummaryDto | null =
    latestPubRow === undefined
      ? null
      : {
          id: latestPubRow.id,
          publication_number: latestPubRow.publicationNumber,
          source_version: latestPubRow.sourceVersion,
          title: latestPubRow.title,
          approved_by: latestPubRow.approvedBy,
          approved_at: latestPubRow.approvedAt.toISOString(),
        };

  return {
    doc_ref: doc.ref,
    doc_version: doc.version,
    can_publish: canPublish,
    draft,
    published,
    public_link: publicLink,
    latest_publication: latestPublication,
  };
}

/** Saves (or creates) the Doc's publication draft, bumping `revision` and recalculating `content_sha256`. */
export async function saveDocPublicationDraft(
  tx: DbTx,
  actor: Actor,
  reference: string,
  body: SaveDocPublicationDraftBody,
  options: PublicPreviewOptions = {},
): Promise<DocPublicationStateResponse> {
  const doc = await lockDoc(tx, actor, reference);
  const docDto = await getDoc(tx, actor.id, doc.id);
  const sourceVersion = body.source_version ?? doc.version;
  if (sourceVersion > doc.version) {
    throw new InvalidRequestError(`${doc.ref} has no version ${sourceVersion}; its latest is ${doc.version}.`);
  }

  const [existing] = await tx
    .select({
      revision: docPublicationDrafts.revision,
      contentSha256: docPublicationDrafts.contentSha256,
      approvalNonce: docPublicationDrafts.approvalNonce,
      discardedAt: docPublicationDrafts.discardedAt,
      authorPrivateExcerptBlockedBy: docPublicationDrafts.authorPrivateExcerptBlockedBy,
    })
    .from(docPublicationDrafts)
    .where(eq(docPublicationDrafts.docId, doc.id))
    .for("update");

  const activeExisting = existing !== undefined && existing.discardedAt === null ? existing : undefined;
  const currentActiveRevision = activeExisting?.revision ?? 0;
  if (currentActiveRevision !== body.expected_revision) {
    throw new PublicationDraftChangedError(doc.ref, {
      current_revision: activeExisting?.revision ?? null,
      current_sha256: activeExisting?.contentSha256 ?? null,
      current_approval_nonce: activeExisting?.approvalNonce ?? null,
    });
  }

  const title = body.title.trim();
  const byline = normalizeByline(body.byline);
  const contentSha256 = canonicalPublicationSha256({ title, content: body.content, byline });
  const nextApprovalNonce = randomUUID();

  // Evaluate save-time private-conversation excerpt coverage under the draft author's own visibility.
  // Maintain the set of ALL authors whose saves flagged a private excerpt so neither another collaborator
  // tweaking the draft nor a second author flagging & later clearing only their own excerpt can silently
  // clear an earlier author's outstanding block; only each flagged author saving a clean revision (or
  // discarding the draft) clears their own entry.
  const authorPreflight = await runPublicationPreflight(tx, {
    actorId: actor.id,
    title,
    content: body.content,
    byline,
    sourceHomeKind: docDto.home?.kind ?? null,
    allowedHosts: options.allowedHosts,
    budget: options.preflightBudget,
    coalesce: false,
  });
  const blockedAuthors = new Set<string>(activeExisting?.authorPrivateExcerptBlockedBy ?? []);
  if (hasPrivateConversationExcerptBlock(authorPreflight)) {
    blockedAuthors.add(actor.id);
  } else {
    blockedAuthors.delete(actor.id);
  }
  const nextAuthorBlockedBy = [...blockedAuthors].toSorted();

  if (existing === undefined) {
    await tx.insert(docPublicationDrafts).values({
      docId: doc.id,
      revision: 1,
      sourceVersion,
      title,
      content: body.content,
      byline,
      contentSha256,
      approvalNonce: nextApprovalNonce,
      discardedAt: null,
      authorPrivateExcerptBlockedBy: nextAuthorBlockedBy,
      updatedBy: actor.id,
    });
  } else {
    // Keep `revision` strictly monotonic even across discard + recreate so stale tabs can never overwrite a replacement draft.
    await tx
      .update(docPublicationDrafts)
      .set({
        revision: existing.revision + 1,
        sourceVersion,
        title,
        content: body.content,
        byline,
        contentSha256,
        approvalNonce: nextApprovalNonce,
        discardedAt: null,
        authorPrivateExcerptBlockedBy: nextAuthorBlockedBy,
        updatedBy: actor.id,
        updatedAt: sql`now()`,
      })
      .where(eq(docPublicationDrafts.docId, doc.id));
  }

  return getDocPublicationState(tx, actor, doc.id, { ...options, coalescePreflight: false });
}

export interface DiscardDocPublicationDraftResult {
  readonly docId: string;
}

/**
 * Discards the Doc's active publication draft without changing any active public link.
 * Clears draft text/title/byline while preserving the row's monotonic `revision` tombstone
 * so recreating a draft never reuses an earlier revision number. Owner only.
 */
export async function discardDocPublicationDraft(
  tx: DbTx,
  actor: Actor,
  reference: string,
): Promise<DiscardDocPublicationDraftResult> {
  requireOwner(actor);
  const doc = await lockDoc(tx, actor, reference);
  const emptySha = canonicalPublicationSha256({ title: "", content: "", byline: null });
  await tx
    .update(docPublicationDrafts)
    .set({
      title: "",
      content: "",
      byline: null,
      contentSha256: emptySha,
      approvalNonce: randomUUID(),
      discardedAt: sql`now()`,
      authorPrivateExcerptBlockedBy: [],
      updatedBy: actor.id,
      updatedAt: sql`now()`,
    })
    .where(and(eq(docPublicationDrafts.docId, doc.id), isNull(docPublicationDrafts.discardedAt)));
  return { docId: doc.id };
}

export interface PublishDocResult {
  readonly state: DocPublicationStateResponse;
  readonly createdNewLink: boolean;
  readonly event: MessageDto;
}

/**
 * Approves the exact reviewed draft in one transaction: verifies owner + source
 * Doc visibility, confirms `draft_revision` and `content_sha256` match the locked
 * draft, enforces server preflight, freezes a new immutable `doc_publications` row,
 * and issues (or updates) the Doc's single active public link.
 */
export async function publishDocPreview(
  tx: DbTx,
  actor: Actor,
  reference: string,
  body: PublishDocBody,
  options: PublicPreviewOptions = {},
): Promise<PublishDocResult> {
  requireOwnerWebSession(actor);
  const doc = await lockDoc(tx, actor, reference);
  const docDto = await getDoc(tx, actor.id, doc.id);

  const [draft] = await tx
    .select()
    .from(docPublicationDrafts)
    .where(and(eq(docPublicationDrafts.docId, doc.id), isNull(docPublicationDrafts.discardedAt)))
    .for("update");

  if (draft === undefined) {
    throw new InvalidRequestError(`Save a public preview draft for ${doc.ref} before publishing.`);
  }
  const actualSha = canonicalPublicationSha256({ title: draft.title, content: draft.content, byline: draft.byline });
  if (
    draft.revision !== body.draft_revision ||
    draft.contentSha256 !== body.content_sha256 ||
    draft.approvalNonce !== body.approval_nonce ||
    actualSha !== body.content_sha256
  ) {
    throw new PublicationDraftChangedError(doc.ref, {
      current_revision: draft.revision,
      current_sha256: draft.contentSha256,
      current_approval_nonce: draft.approvalNonce,
    });
  }

  const preflight = applyAuthorPrivateExcerptBlock(
    await runPublicationPreflight(tx, {
      actorId: actor.id,
      title: draft.title,
      content: draft.content,
      byline: draft.byline,
      sourceHomeKind: docDto.home?.kind ?? null,
      allowedHosts: options.allowedHosts,
      budget: options.preflightBudget,
      coalesce: false,
    }),
    draft.authorPrivateExcerptBlockedBy,
  );
  if (preflight.blocked) {
    throw new PublicationBlockedError(doc.ref, { preflight });
  }
  if (
    preflight.warnings_sha256 !== null &&
    body.acknowledged_warnings_sha256 !== preflight.warnings_sha256
  ) {
    throw new PublicationWarningsUnconfirmedError(doc.ref, { preflight });
  }

  const [latest] = await tx
    .select({ maxNumber: sql<number>`coalesce(max(${docPublications.publicationNumber}), 0)::int` })
    .from(docPublications)
    .where(eq(docPublications.docId, doc.id));
  const publicationNumber = (latest?.maxNumber ?? 0) + 1;

  const [createdPublication] = await tx
    .insert(docPublications)
    .values({
      docId: doc.id,
      publicationNumber,
      sourceVersion: draft.sourceVersion,
      draftRevision: draft.revision,
      title: draft.title,
      content: draft.content,
      byline: draft.byline,
      contentSha256: actualSha,
      approvedBy: actor.id,
    })
    .returning({ id: docPublications.id });
  if (createdPublication === undefined) throw new Error("INSERT doc_publications produced no row");

  const [activeLink] = await tx
    .select({ id: docPublicLinks.id })
    .from(docPublicLinks)
    .where(and(eq(docPublicLinks.docId, doc.id), isNull(docPublicLinks.revokedAt)))
    .for("update");

  let createdNewLink: boolean;
  if (activeLink !== undefined) {
    await tx
      .update(docPublicLinks)
      .set({ publicationId: createdPublication.id, updatedAt: sql`now()` })
      .where(eq(docPublicLinks.id, activeLink.id));
    createdNewLink = false;
  } else {
    const token = randomBytes(32).toString("base64url");
    await tx.insert(docPublicLinks).values({
      docId: doc.id,
      publicationId: createdPublication.id,
      tokenHash: hashToken(token),
      shareToken: token,
      createdBy: actor.id,
    });
    createdNewLink = true;
  }

  // Consume the one-time approval nonce so a delayed retry cannot re-publish or undo a later revocation.
  await tx
    .update(docPublicationDrafts)
    .set({ approvalNonce: randomUUID() })
    .where(eq(docPublicationDrafts.docId, doc.id));

  // Audit event in the Doc's conversation: never includes the share token, URL, or published text, and wakes nobody.
  const event = await appendMessage(tx, {
    conversationId: doc.conversationId,
    senderId: actor.id,
    kind: "event",
    content: createdNewLink
      ? `Published public preview #${publicationNumber} of ${doc.ref} (from version ${draft.sourceVersion})`
      : `Updated public preview of ${doc.ref} to #${publicationNumber} (from version ${draft.sourceVersion})`,
    wakeDepth: doc.wakeDepth,
    countsUnread: false,
    breaksFreshness: false,
  });

  const state = await getDocPublicationState(tx, actor, doc.id, { ...options, coalescePreflight: false });
  return { state, createdNewLink, event: toMessageDto({ ...event, senderHandle: actor.handle }) };
}

export interface RevokeDocPublicLinkResult {
  readonly docId: string;
  readonly revoked: boolean;
  readonly event: MessageDto | undefined;
}

/**
 * Revokes the Doc's active public link immediately. Clears `share_token`, sets
 * `revoked_at`, rotates any active draft's `approval_nonce`, and records the audit
 * event—without running draft preflight or panel reads inside the transaction, so
 * a preflight/read error can never roll back a revocation. Owner only.
 */
export async function revokeDocPublicLink(
  tx: DbTx,
  actor: Actor,
  reference: string,
): Promise<RevokeDocPublicLinkResult> {
  requireOwner(actor);
  const doc = await lockDoc(tx, actor, reference);

  const revokedRows = await tx
    .update(docPublicLinks)
    .set({
      revokedAt: sql`now()`,
      revokedBy: actor.id,
      shareToken: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(docPublicLinks.docId, doc.id), isNull(docPublicLinks.revokedAt)))
    .returning({ id: docPublicLinks.id });

  // Rotate any active draft's approval nonce on revoke as well, invalidating any in-flight confirmation from before revocation.
  await tx
    .update(docPublicationDrafts)
    .set({ approvalNonce: randomUUID() })
    .where(and(eq(docPublicationDrafts.docId, doc.id), isNull(docPublicationDrafts.discardedAt)));

  const revoked = revokedRows.length > 0;
  let event: MessageDto | undefined;
  if (revoked) {
    const written = await appendMessage(tx, {
      conversationId: doc.conversationId,
      senderId: actor.id,
      kind: "event",
      content: `Revoked public preview of ${doc.ref}`,
      wakeDepth: doc.wakeDepth,
      countsUnread: false,
      breaksFreshness: false,
    });
    event = toMessageDto({ ...written, senderHandle: actor.handle });
  }

  return { docId: doc.id, revoked, event };
}

/**
 * Reads the currently approved public artifact for a visitor's token.
 * Touches ONLY `doc_public_links` and `doc_publications`, performs zero writes,
 * and returns only `{ title, content, byline }`.
 */
export async function loadActivePublicPreview(
  db: DbPool,
  rawToken: string,
): Promise<{ readonly title: string; readonly content: string; readonly byline: string | null } | undefined> {
  if (!PUBLIC_TOKEN_PATTERN.test(rawToken)) return undefined;
  const [row] = await db
    .select({
      title: docPublications.title,
      content: docPublications.content,
      byline: docPublications.byline,
    })
    .from(docPublicLinks)
    .innerJoin(docPublications, eq(docPublications.id, docPublicLinks.publicationId))
    .where(and(eq(docPublicLinks.tokenHash, hashToken(rawToken)), isNull(docPublicLinks.revokedAt)))
    .limit(1);
  return row;
}

const Q_VALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

// True when an HTTP `Accept` header explicitly names `text/plain` with a positive
// weight strictly preferred over `text/html` (per RFC 9110 §12.5.1).
// Default `*/*`, `text/*`, browser `text/html`, and equal-weight ties keep returning HTML.
export function prefersPlainTextAccept(acceptHeader: string | undefined): boolean {
  if (acceptHeader === undefined || acceptHeader.trim() === "") return false;
  const bounded = acceptHeader.length > 1024 ? acceptHeader.slice(0, 1024) : acceptHeader;
  const clauses = bounded.split(",");
  const limit = Math.min(clauses.length, 32);

  let bestPlainSpec = 0;
  let bestPlainQ = 0;
  let bestHtmlSpec = 0;
  let bestHtmlQ = 0;

  for (let i = 0; i < limit; i += 1) {
    const rawClause = (clauses[i] ?? "").trim();
    if (rawClause === "") continue;
    const parts = rawClause.split(";");
    const mediaRange = (parts[0] ?? "").trim().toLowerCase();
    if (
      mediaRange !== "text/plain" &&
      mediaRange !== "text/html" &&
      mediaRange !== "text/*" &&
      mediaRange !== "*/*"
    ) {
      continue;
    }

    let q = 1;
    let invalidQ = false;
    for (let p = 1; p < parts.length; p += 1) {
      const param = parts[p] ?? "";
      const eqAt = param.indexOf("=");
      if (eqAt === -1) continue;
      const key = param.slice(0, eqAt).trim().toLowerCase();
      if (key !== "q") continue;
      const val = param.slice(eqAt + 1).trim();
      if (!Q_VALUE_PATTERN.test(val)) {
        invalidQ = true;
      } else {
        q = Number(val);
      }
      break;
    }
    if (invalidQ) continue;

    if (mediaRange === "text/plain" || mediaRange === "text/*" || mediaRange === "*/*") {
      const spec = mediaRange === "text/plain" ? 3 : mediaRange === "text/*" ? 2 : 1;
      if (spec > bestPlainSpec || (spec === bestPlainSpec && q > bestPlainQ)) {
        bestPlainSpec = spec;
        bestPlainQ = q;
      }
    }

    if (mediaRange === "text/html" || mediaRange === "text/*" || mediaRange === "*/*") {
      const spec = mediaRange === "text/html" ? 3 : mediaRange === "text/*" ? 2 : 1;
      if (spec > bestHtmlSpec || (spec === bestHtmlSpec && q > bestHtmlQ)) {
        bestHtmlSpec = spec;
        bestHtmlQ = q;
      }
    }
  }

  return (
    bestPlainSpec === 3 &&
    bestPlainQ > 0 &&
    (bestPlainQ > bestHtmlQ || (bestPlainQ === bestHtmlQ && bestPlainSpec > bestHtmlSpec))
  );
}

function respondPublicHtml(method: string, status: 200 | 404 | 500, html: string): Response {
  return new Response(method === "HEAD" ? null : html, { status, headers: PUBLIC_PREVIEW_HEADERS });
}

function respondPublicText(method: string, status: 200 | 404 | 500, text: string): Response {
  return new Response(method === "HEAD" ? null : text, { status, headers: PUBLIC_PREVIEW_TEXT_HEADERS });
}

/**
 * Mounts the unauthenticated read-only visitor routes (`/p/:token`, `/p/:token.txt`, and `/robots.txt`).
 * Must be registered before `/api/*` auth middleware and before `serveWebPage`.
 */
export function servePublicPreviews<E extends object>(app: Hono<E>, { db }: { readonly db: DbPool }): void {
  const notFoundHtml = renderPublicPreviewNotFound();
  const notFoundText = renderPublicPreviewNotFoundText();

  app.get("/robots.txt", (c) =>
    new Response(c.req.method === "HEAD" ? null : ROBOTS_TXT, {
      status: 200,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
      },
    }),
  );

  app.get("/p/:token", async (c) => {
    const param = c.req.param("token");
    const hasTxtSuffix = param.endsWith(".txt");
    const rawToken = hasTxtSuffix ? param.slice(0, -4) : param;
    const wantsText = hasTxtSuffix || prefersPlainTextAccept(c.req.header("accept"));
    try {
      const artifact = await loadActivePublicPreview(db, rawToken);
      if (artifact === undefined) {
        return wantsText
          ? respondPublicText(c.req.method, 404, notFoundText)
          : respondPublicHtml(c.req.method, 404, notFoundHtml);
      }
      return wantsText
        ? respondPublicText(c.req.method, 200, renderPublicPreviewText(artifact))
        : respondPublicHtml(c.req.method, 200, renderPublicPreviewDocument(artifact));
    } catch (error) {
      console.error(
        formatSafePublicationErrorLog(
          c.req.method,
          c.req.path,
          error,
          c.req.header("x-request-id") ?? c.req.header("fly-request-id"),
        ),
      );
      return publicPreviewErrorResponse(c.req.method, wantsText);
    }
  });

  // Any other path or method under `/p` gets the identical uniform no-store, noindex 404
  // and never falls through to the workspace SPA.
  const respondNotFound = (method: string, path: string, accept: string | undefined): Response =>
    path.endsWith(".txt") || prefersPlainTextAccept(accept)
      ? respondPublicText(method, 404, notFoundText)
      : respondPublicHtml(method, 404, notFoundHtml);
  app.all("/p", (c) => respondNotFound(c.req.method, c.req.path, c.req.header("accept")));
  app.all("/p/*", (c) => respondNotFound(c.req.method, c.req.path, c.req.header("accept")));
}

/** Safe static 500 response for unexpected failures on `/p/*`. */
export function publicPreviewErrorResponse(method: string, wantsText = false): Response {
  return wantsText
    ? respondPublicText(method, 500, renderPublicPreviewErrorText())
    : respondPublicHtml(method, 500, renderPublicPreviewError());
}
