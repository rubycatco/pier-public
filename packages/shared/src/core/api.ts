/** Schemas of the kinds, and of the requests for messages, reading, search, Runs and signing in. */

import { z } from "zod";

import {
  MAX_RECEIPTS_SPAN,
  SIDE_QUESTION_MAX_WAIT_SECONDS,
  HANDLE_PATTERN,
  RUNTIME_USAGE_LIMITS,
  type LimitResetBody,
  type LoginBody,
  type SendMessageBody,
  ACTOR_KINDS,
  ACTOR_ROLES,
  CONVERSATION_KINDS,
  DOC_STATUSES,
  MAX_AVATAR_SEED_LENGTH,
  isValidAvatarSeed,
  type UpdateMeBody,
  MAX_MESSAGE_CONTENT_LENGTH,
  MESSAGE_KINDS,
  TASK_WAITING_ON,
  UUID_PATTERN,
} from "../protocol/index.ts";

import { docFolder } from "./docs.ts";

export const actorKindSchema = z.enum(ACTOR_KINDS);
export const actorRoleSchema = z.enum(ACTOR_ROLES);
export const conversationKindSchema = z.enum(CONVERSATION_KINDS);
export const messageKindSchema = z.enum(MESSAGE_KINDS);
export const taskWaitingOnSchema = z.enum(TASK_WAITING_ON);
export const docStatusSchema = z.enum(DOC_STATUSES);

/** `GET /api/inbox`: optional `kind` filters unread entries by conversation kind; `include_read=true` lists participated threads, Tasks, and Docs with keyset pagination. */
export const inboxQuerySchema = z.strictObject({
  kind: conversationKindSchema.optional(),
  include_read: z.enum(["true", "false"]).optional(),
  before: z.string().trim().min(1).max(120).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export const sendMessageBodySchema: z.ZodType<SendMessageBody> = z.strictObject({
  content: z.string().min(1).max(MAX_MESSAGE_CONTENT_LENGTH),
  idempotency_key: z.string().min(1).max(200).optional(),
  force: z.boolean().optional(),
});

/** `POST /api/conversations/:target/messages/preview`: the draft, as it would be sent. */
export const sendPreviewBodySchema: z.ZodType<Pick<SendMessageBody, "content">> = z.strictObject({
  content: z.string().min(1).max(MAX_MESSAGE_CONTENT_LENGTH),
});

export const updateMeBodySchema: z.ZodType<UpdateMeBody> = z.strictObject({
  avatar_seed: z
    .string()
    .trim()
    .min(1, "Give a non-empty avatar seed, or null to reset.")
    .max(MAX_AVATAR_SEED_LENGTH, `Avatar seed must be at most ${MAX_AVATAR_SEED_LENGTH} characters.`)
    .refine(isValidAvatarSeed, "Avatar seed must be a single line without control characters.")
    .nullable(),
});

/**
 * Query of `GET /api/conversations/:target/messages`. One of three pages: `after=n` reads forward from n, `before=n`
 * the page that ends below n, `unread=true` forward from the caller's read cursor; with none, the newest. `peek=true`
 * leaves the read cursor where it is, for a page on a screen. `refs=all|new` (a Task, a Doc, a thread; not with peek)
 * adds what refers to it: the newest, or only what is new since the caller last asked (T-218).
 */
export const readMessagesQuerySchema = z
  .strictObject({
    after: z.coerce.number().int().min(0).optional(),
    before: z.coerce.number().int().min(1).optional(),
    unread: z.enum(["true", "false"]).optional(),
    peek: z.enum(["true", "false"]).optional(),
    refs: z.enum(["all", "new"]).optional(),
    /** With `true`, the page also carries `thread_summaries` and `image_sizes`: what the web page needs to draw it at once (T-1133). */
    include_previews: z.enum(["true", "false"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  })
  .refine(
    (query) => [query.after !== undefined, query.before !== undefined, query.unread === "true"].filter(Boolean).length <= 1,
    { message: "Use at most one of after, before and unread" },
  );
export type ReadMessagesQuery = z.infer<typeof readMessagesQuerySchema>;

export const receiptsQuerySchema = z
  .strictObject({
    from_seq: z.coerce.number().int().min(1),
    to_seq: z.coerce.number().int().min(1),
  })
  .refine((query) => query.to_seq >= query.from_seq && query.to_seq - query.from_seq < MAX_RECEIPTS_SPAN, {
    message: `to_seq must not be below from_seq, and the stretch at most ${MAX_RECEIPTS_SPAN} messages long`,
  });
export type ReceiptsQuery = z.infer<typeof receiptsQuerySchema>;

export const searchQuerySchema = z.strictObject({
  q: z.string().trim().min(1, "Say what to search for with ?q=").max(200),
  in: z.string().trim().min(1).optional(),
  /** Only Docs in this folder or under it, and the messages in their conversations. */
  folder: docFolder.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  /** `relevance`: the best match first (BM25 over the words as substrings); `newest`: messages newest first, Docs highest number first. */
  sort: z.enum(["relevance", "newest"]).default("relevance"),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

/** `GET /api/collab` (T-251): from `since` up to `until`, now when it is not given. */
export const collabQuerySchema = z.strictObject({
  since: z.iso.datetime({ offset: true }),
  until: z.iso.datetime({ offset: true }).optional(),
});
export type CollabQuery = z.infer<typeof collabQuerySchema>;

/** `GET /api/collab/items`: the times `from` reached `to`, over the span `GET /api/collab` answered for. */
export const collabItemsQuerySchema = z.strictObject({
  since: z.iso.datetime({ offset: true }),
  until: z.iso.datetime({ offset: true }),
  from: z.string().trim().regex(HANDLE_PATTERN, "Name whom it is from with ?from=<handle>."),
  to: z.string().trim().regex(HANDLE_PATTERN, "Name whom it reached with ?to=<handle>."),
});
export type CollabItemsQuery = z.infer<typeof collabItemsQuerySchema>;

/** `GET /api/actors`: with `target`, only those whom a mention there reaches. */
export const actorsQuerySchema = z.strictObject({
  target: z.string().trim().min(1).optional(),
  /** `include`: archived agents too, each with its `archived_at` (the web page names them in old messages). */
  archived: z.enum(["include"]).optional(),
});

export const runLogsQuerySchema = z.strictObject({ after: z.coerce.number().int().min(0).optional() });

/** `POST /api/runs/:id/side-questions`. Its length is checked where the refusal can say how long it is. */
export const sideQuestionBodySchema = z.strictObject({ question: z.string().trim().min(1, "Ask a question: the text is empty.") });

/** How long a `GET /api/side-questions/:id` may wait for the answer, in seconds. */
export const sideQuestionQuerySchema = z.strictObject({ wait: z.coerce.number().int().min(0).max(SIDE_QUESTION_MAX_WAIT_SECONDS).optional() });

/** `GET /api/runners/:id/runtime-usage/:runtime`. */
export const runtimeUsageQuerySchema = z.strictObject({ refresh: z.enum(["true", "false"]).optional() });

export const limitResetBodySchema: z.ZodType<LimitResetBody> = z.strictObject({
  idempotency_key: z.uuid("Name the attempt with a UUID: a new one for each attempt, the same one to retry it."),
  reset_id: z.string().min(1).max(RUNTIME_USAGE_LIMITS.id).optional(),
});

const pushInstallation = z.string().regex(UUID_PATTERN).optional();
export const loginBodySchema: z.ZodType<LoginBody> = z.union([
  z.strictObject({ handle: z.string().trim().min(1).max(100), password: z.string().min(1).max(1_000), code: z.string().trim().min(1).max(64).optional(), push_installation: pushInstallation }),
  z.strictObject({ token: z.string().trim().min(1).max(500), code: z.string().trim().min(1).max(64).optional(), push_installation: pushInstallation }),
]);
