/** Validation of the Docs' requests (docs/DESIGN.md §4.3, §4.6); `@pier/shared/core` exports it with the rest. */

import { z } from "zod";

import {
  DOC_REF_PATTERN,
  DOC_STATUSES,
  MAX_PUBLISH_DOCS,
  MAX_DOC_COMMENT_LENGTH,
  MAX_DOC_CONTENT_LENGTH,
  MAX_DOC_EDITS,
  MAX_DOC_FOLDER_LENGTH,
  MAX_DOC_LINES,
  MAX_DOC_SUMMARY_LENGTH,
  MAX_DOC_TITLE_LENGTH,
  MAX_PUBLICATION_BYLINE_LENGTH,
  normalizeDocFolder,
  PUBLICATION_SHA256_PATTERN,
  UUID_PATTERN,
  withinDocLines,
  type CreateDocBody,
  type CreateDocCommentBody,
  type EditDocBody,
  type MarkDocReadBody,
  type PublishDocBody,
  type SaveDocPublicationDraftBody,
  type SubmitDocBody,
  type UpdateDocBody,
  type UpdateDocCommentBody,
} from "../protocol/index.ts";

/** A folder as written, stored as `normalizeDocFolder` makes it: null for none. */
export const docFolder = z
  .string()
  .max(MAX_DOC_FOLDER_LENGTH * 4)
  .transform((text, context) => {
    const normalized = normalizeDocFolder(text);
    if ("refused" in normalized) {
      context.addIssue({ code: "custom", message: normalized.refused });
      return z.NEVER;
    }
    return normalized.folder;
  });

const docContent = z
  .string()
  .max(MAX_DOC_CONTENT_LENGTH)
  .refine(withinDocLines, { message: `A Doc has at most ${MAX_DOC_LINES} lines` });

export const createDocBodySchema: z.ZodType<CreateDocBody> = z.strictObject({
  title: z.string().trim().min(1).max(MAX_DOC_TITLE_LENGTH),
  content: docContent,
  home: z.string().min(1).max(200).nullable().optional(),
  folder: docFolder.nullable().optional(),
});

export const editDocBodySchema: z.ZodType<EditDocBody> = z.strictObject({
  edits: z
    .array(z.strictObject({ old_text: z.string().min(1).max(MAX_DOC_CONTENT_LENGTH), new_text: z.string().max(MAX_DOC_CONTENT_LENGTH) }))
    .min(1)
    .max(MAX_DOC_EDITS),
  summary: z.string().trim().min(1).max(MAX_DOC_SUMMARY_LENGTH).optional(),
  reopen: z.boolean().optional(),
});

export const submitDocBodySchema: z.ZodType<SubmitDocBody> = z.strictObject({
  base_version: z.number().int().min(1),
  content: docContent,
  summary: z.string().trim().min(1).max(MAX_DOC_SUMMARY_LENGTH).optional(),
  keep_others: z.boolean().optional(),
  reopen: z.boolean().optional(),
  publish_drafts: z.boolean().optional(),
  resolutions: z
    .array(
      z.strictObject({
        theirs: z.string().max(MAX_DOC_CONTENT_LENGTH),
        yours: z.string().max(MAX_DOC_CONTENT_LENGTH),
        base_block: z.number().int().min(0).max(MAX_DOC_CONTENT_LENGTH),
        take: z.enum(["theirs", "yours"]),
      }),
    )
    .max(1_000)
    .optional(),
});

/** `GET /api/docs/:ref`: `version=n` gives that version's text instead of the latest. */
export const docContentQuerySchema = z.strictObject({
  version: z.string().regex(/^[1-9][0-9]{0,8}$/, "Name a version by its number, from 1.").transform(Number).optional(),
});

/** `GET /api/docs/:ref/comments`: `peek=true` leaves the caller's seen-comments cursor where it is. */
export const listDocCommentsQuerySchema = z.strictObject({
  peek: z.enum(["true", "false"]).optional(),
});

export const createDocCommentBodySchema: z.ZodType<CreateDocCommentBody> = z
  .strictObject({
    body: z.string().trim().min(1).max(MAX_DOC_COMMENT_LENGTH),
    quote: z.string().min(1).max(MAX_DOC_COMMENT_LENGTH).optional(),
    reply_to: z.number().int().min(1).optional(),
    draft: z.boolean().optional(),
  })
  .refine((body) => body.quote === undefined || body.reply_to === undefined, "A reply belongs to its thread's quote: give quote or reply_to, not both.");

export const updateDocCommentBodySchema: z.ZodType<UpdateDocCommentBody> = z.strictObject({ resolved: z.boolean() });

export const updateDocBodySchema: z.ZodType<UpdateDocBody> = z
  .strictObject({
    status: z.enum(["settled", "working"]).optional(),
    archived: z.boolean().optional(),
    folder: docFolder.nullable().optional(),
  })
  .refine((body) => body.status !== undefined || body.archived !== undefined || body.folder !== undefined, {
    message: "Say what to change: status, archived or folder.",
  })
  .refine((body) => body.status === undefined || body.archived === undefined, { message: "Use status or archived, not both." });

export const markDocReadBodySchema: z.ZodType<MarkDocReadBody> = z.strictObject({
  version: z.number().int().min(1).optional(),
  status: z.enum(DOC_STATUSES).optional(),
  comment_seq: z.number().int().min(0).nullable().optional(),
});

export const saveDocPublicationDraftBodySchema: z.ZodType<SaveDocPublicationDraftBody> = z.strictObject({
  title: z.string().trim().min(1, "Give the public preview a title.").max(MAX_DOC_TITLE_LENGTH),
  content: docContent,
  byline: z.string().trim().max(MAX_PUBLICATION_BYLINE_LENGTH).nullable().optional(),
  source_version: z.number().int().min(1).optional(),
  expected_revision: z.number().int().min(0),
});

export const publishDocBodySchema: z.ZodType<PublishDocBody> = z.strictObject({
  draft_revision: z.number().int().min(1),
  content_sha256: z.string().regex(PUBLICATION_SHA256_PATTERN, "content_sha256 must be a 64-character hex digest."),
  approval_nonce: z.uuid("approval_nonce must be the UUID from the reviewed draft."),
  acknowledged_warnings_sha256: z
    .string()
    .regex(PUBLICATION_SHA256_PATTERN, "acknowledged_warnings_sha256 must be a 64-character hex digest.")
    .nullable()
    .optional(),
});

/** An agent's request that an owner approve publishing these Docs' drafts (`waiting_action`, tasks/waitingAction.ts). */
export const publishDocsAction = z.strictObject({
  kind: z.literal("publish_docs"),
  docs: z
    .array(z.string().regex(DOC_REF_PATTERN, "Name each Doc as D-<number>."))
    .min(1)
    .max(MAX_PUBLISH_DOCS)
    .refine((refs) => new Set(refs.map((ref) => ref.toUpperCase())).size === refs.length, { message: "Name each Doc once." }),
});

/** What the owner saw of each Doc before approving that request. */
export const publishAck = z
  .array(
    z.strictObject({
      doc_id: z.string().regex(UUID_PATTERN, "doc_id is a Doc's id"),
      warnings_sha256: z.string().regex(PUBLICATION_SHA256_PATTERN, "warnings_sha256 must be a 64-character hex digest.").nullable(),
    }),
  )
  .min(1)
  .max(MAX_PUBLISH_DOCS);
