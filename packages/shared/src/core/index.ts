/**
 * Runtime validation for the vocabulary in `@pier/shared/protocol`.
 *
 * Every schema is derived from the protocol's list, so a value can never be
 * valid here and unknown there. Server and daemon import this entry; the CLI
 * must not (it would pull Zod into its cold start).
 */

import { z } from "zod";

import {
  AGENT_RUNTIMES,
  CACHE_COUNTS,
  MAX_ORIGIN_MESSAGES_QUERIED,
  MAX_RECEIPTS_SPAN,
  MAX_TASK_REFS_QUERIED,
  MAX_TASK_SLOTS,
  MODEL_USAGE_LIMIT,
  MACHINE_DISK_PATH_LIMIT,
  RUNTIME_CATALOG_LIMITS,
  SIDE_QUESTION_MAX_WAIT_SECONDS,
  type AddChannelMembersBody,
  type SetChannelGuideBody,
  type WatchBody,
  type ApprovePairingBody,
  type RunnerPauseBody,
  type CreateAgentBody,
  type CreateChannelBody,
  type RenameChannelBody,
  type UnarchiveChannelBody,
  HANDLE_PATTERN,
  type PairingClaimBody,
  type PairingStartBody,
  type UpdateAgentBody,
  type UpdateRunnerBody,
  BACKGROUND_LIMITS,
  BACKGROUND_NAME_PATTERN,
  type CreateDocBody,
  type CreateDocCommentBody,
  type MarkDocReadBody,
  type UpdateDocCommentBody,
  type CreateTaskBody,
  type EditDocBody,
  type PublishDocBody,
  type SaveDocPublicationDraftBody,
  type SubmitDocBody,
  type UpdateDocBody,
  MAX_RUN_ACTIVITY_LENGTH,
  RUN_LOG_LIMITS,
  SIDE_QUESTION_FAILURES,
  SIDE_QUESTION_LIMITS,
  LIMIT_RESET_OUTCOMES,
  RUNTIME_USAGE_LIMITS,
  RUNNER_PAUSE_BY,
  RUNNER_PAUSE_LIMITS,
  type LimitResetBody,
  type LoginBody,
  type MarkAllReadBody,
  type MarkReadBody,
  type PinChannelBody,
  type RecordTaskWorkspaceBody,
  type SendMessageBody,
  type SetWakeBody,
  type DebugReportBody,
  type TaskWorkspaceRequest,
  type UpdateTaskBody,
  type TaskAnswerBody,
  type ReopenTaskBody,
  type TaskDecisionBody,
  type WebClientFrame,
  ACTOR_KINDS,
  ACTOR_ROLES,
  CONVERSATION_KINDS,
  DOC_STATUSES,
  INBOX_READ_KINDS,
  MAX_AVATAR_SEED_LENGTH,
  MAX_DOC_COMMENT_LENGTH,
  isValidAvatarSeed,
  type UpdateMeBody,
  MAX_DOC_CONTENT_LENGTH,
  MAX_DOC_EDITS,
  MAX_DOC_LINES,
  MAX_DOC_SUMMARY_LENGTH,
  MAX_DOC_TITLE_LENGTH,
  MAX_PUBLICATION_BYLINE_LENGTH,
  PUBLICATION_SHA256_PATTERN,
  MAX_MESSAGE_CONTENT_LENGTH,
  MAX_PATH_LENGTH,
  MAX_TASK_DEPENDENCIES,
  MAX_TASK_LABEL_VALUE_LENGTH,
  MAX_TASK_LABELS,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_RESULT_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  MAX_TASK_WAITING_OPTION_LENGTH,
  MAX_TASK_WAITING_OPTIONS,
  MAX_WAKE_REASON_LENGTH,
  MESSAGE_KINDS,
  TASK_LABEL_NAME_PATTERN,
  TASK_REF_PATTERN,
  TASK_STATUSES,
  TASK_DECISIONS,
  TASK_WAITING_ON,
  UUID_PATTERN,
  withinDocLines,
} from "../protocol/index.ts";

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
 * Query of `GET /api/conversations/:target/messages`. One of three pages:
 * `after=n` reads forward from n, `before=n` reads the page that ends below n,
 * `unread=true` reads forward from the caller's read cursor. With none, the page
 * is the newest messages. `peek=true` leaves the caller's read cursor where it is:
 * for a page on a screen, which fetches more than its user has looked at.
 */
export const readMessagesQuerySchema = z
  .strictObject({
    after: z.coerce.number().int().min(0).optional(),
    before: z.coerce.number().int().min(1).optional(),
    unread: z.enum(["true", "false"]).optional(),
    peek: z.enum(["true", "false"]).optional(),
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
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type SearchQuery = z.infer<typeof searchQuerySchema>;

/** `GET /api/actors`: with `target`, only those whom a mention there reaches. */
export const actorsQuerySchema = z.strictObject({ target: z.string().trim().min(1).optional() });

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

export const loginBodySchema: z.ZodType<LoginBody> = z.union([
  z.strictObject({ handle: z.string().trim().min(1).max(100), password: z.string().min(1).max(1_000) }),
  z.strictObject({ token: z.string().trim().min(1).max(500) }),
]);

// --- Managing computers, agents and channels (protocol/manage.ts) ---

/** A handle or a channel name, with or without its `@` or `#`. */
const nameSchema = z
  .string()
  .trim()
  .transform((name) => name.replace(/^[@#]/, ""))
  .pipe(z.string().regex(HANDLE_PATTERN, 'Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.'));

export const pairingStartBodySchema: z.ZodType<PairingStartBody> = z.strictObject({ machine: z.string().trim().min(1).max(200) });
export const pairingClaimBodySchema: z.ZodType<PairingClaimBody> = z.strictObject({
  pairing_id: z.uuid(),
  secret: z.string().min(1).max(200),
});
/** `POST /api/runner/pause` and `POST /api/runners/:id/pause`. The runner's daemon names its pause; an owner's is named for it. */
export const runnerPauseBodySchema: z.ZodType<RunnerPauseBody, unknown> = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(RUNNER_PAUSE_LIMITS.id)
    .regex(/^[A-Za-z0-9._:-]+$/)
    .optional(),
  reason: z.string().max(RUNNER_PAUSE_LIMITS.reason).optional(),
});

export const approvePairingBodySchema: z.ZodType<ApprovePairingBody, unknown> = z.strictObject({ name: nameSchema });

export const updateRunnerBodySchema: z.ZodType<UpdateRunnerBody, unknown> = z
  .strictObject({
    name: nameSchema.optional(),
    task_slots: z
      .number()
      .int("Give a whole number of Task slots.")
      .min(0, "Task slots cannot be negative; 0 stops new Task turns while leaving 1 slot per runtime for conversations.")
      .max(MAX_TASK_SLOTS, `At most ${MAX_TASK_SLOTS} Task slots per runtime may be set.`)
      .optional(),
  })
  .refine((body) => body.name !== undefined || body.task_slots !== undefined, { message: "Give a new name, task_slots, or both." });

export const createAgentBodySchema: z.ZodType<CreateAgentBody, unknown> = z.strictObject({
  handle: nameSchema,
  runtime: z.enum(AGENT_RUNTIMES),
  model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).optional(),
  effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
  runner: z.string().min(1).max(100).optional(),
  channels: z.array(nameSchema).max(50).optional(),
});
export const updateAgentBodySchema: z.ZodType<UpdateAgentBody> = z.strictObject({
  model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).nullable().optional(),
  effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).nullable().optional(),
  runner: z.string().min(1).max(100).optional(),
  role: z.enum(["admin", "member"]).optional(),
});
export const createChannelBodySchema: z.ZodType<CreateChannelBody, unknown> = z.strictObject({
  name: nameSchema,
  private: z.boolean(),
  members: z.array(nameSchema).max(50).optional(),
});
export const renameChannelBodySchema: z.ZodType<RenameChannelBody, unknown> = z.strictObject({
  name: nameSchema,
});
export const unarchiveChannelBodySchema: z.ZodType<UnarchiveChannelBody, unknown> = z.strictObject({
  name: nameSchema.optional(),
});
export const channelsQuerySchema = z.strictObject({
  archived: z.enum(["include"]).optional(),
});
export const addChannelMembersBodySchema: z.ZodType<AddChannelMembersBody, unknown> = z.strictObject({
  handles: z.array(nameSchema).min(1).max(50),
});

export const setChannelGuideBodySchema: z.ZodType<SetChannelGuideBody, unknown> = z.strictObject({
  doc: z.string().trim().min(1).max(100).nullable(),
});
export const watchBodySchema: z.ZodType<WatchBody, unknown> = z.strictObject({
  handle: nameSchema.optional(),
  on: z.boolean(),
});

export const pinChannelBodySchema: z.ZodType<PinChannelBody, unknown> = z.strictObject({
  pinned: z.boolean(),
});

export const markReadBodySchema: z.ZodType<MarkReadBody> = z.strictObject({
  up_to_seq: z.number().int().min(0),
});

export const markAllReadBodySchema: z.ZodType<MarkAllReadBody> = z.strictObject({
  kind: z.enum(INBOX_READ_KINDS),
});

// --- An agent's own wake ---

export const setWakeBodySchema: z.ZodType<SetWakeBody> = z
  .strictObject({
    // How long at most is the server's to say: it is a setting there.
    in_seconds: z.number().int().min(1).max(1_000_000_000).optional(),
    // What the rule may be is `parseEvery`'s to say, so that its message reaches the agent.
    every: z.string().trim().min(1).max(100).optional(),
    reason: z.string().trim().min(1, "Say what to come back for.").max(MAX_WAKE_REASON_LENGTH),
  })
  .refine((body) => (body.in_seconds === undefined) !== (body.every === undefined), {
    message: "Say either in how long to come back (in_seconds) or by which rule (every), not both.",
  });
/** `POST /api/debug/report`. */
export const debugReportBodySchema: z.ZodType<DebugReportBody> = z.strictObject({ about: z.string().trim().min(1).max(300).optional() });
export const listWakesQuerySchema = z.strictObject({ conversation: z.string().trim().min(1).optional() });

/** `GET /api/debug/traces`: see `WakeTracesResponse`. */
export const wakeTracesQuerySchema = z.strictObject({
  agent: z.string().trim().min(1).max(100).optional(),
  conversation_id: z.uuid().optional(),
  run_id: z.uuid().optional(),
  before: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

// --- Tasks ---

export const taskStatusSchema = z.enum(TASK_STATUSES);
const taskTitle = z.string().trim().min(1).max(MAX_TASK_TITLE_LENGTH);
/** A Task as a caller names it: `T-42` or its id. */
const taskReference = z.string().refine((text) => TASK_REF_PATTERN.test(text) || UUID_PATTERN.test(text), {
  message: "Name a Task as T-<number> or by its id",
});
const taskReferences = z.array(taskReference).max(MAX_TASK_DEPENDENCIES);
const labelName = z.string().regex(TASK_LABEL_NAME_PATTERN, "A label name is lower-case letters, digits, '_', '.' and '-'");
const labelValue = z.string().min(1).max(MAX_TASK_LABEL_VALUE_LENGTH);
const atMostLabels = <T>(labels: Record<string, T>): boolean => Object.keys(labels).length <= MAX_TASK_LABELS;
const tooManyLabels = { message: `A Task has at most ${MAX_TASK_LABELS} labels` };

/** A message like any other, and not an empty one. */
const handOff = z
  .string()
  .max(MAX_MESSAGE_CONTENT_LENGTH)
  .refine((text) => text.trim() !== "", { message: "It is empty" });

export const createTaskBodySchema: z.ZodType<CreateTaskBody> = z.strictObject({
  title: taskTitle,
  home: z.string().min(1).max(200).nullable().optional(),
  from_message: z.strictObject({ target: z.string().min(1).max(200), seq: z.number().int().min(1) }).optional(),
  depends_on: taskReferences.optional(),
  assignee: z.string().min(1).max(40).optional(),
  backlog: z.boolean().optional(),
  labels: z.record(labelName, labelValue).refine(atMostLabels, tooManyLabels).optional(),
  brief: handOff.optional(),
});

export const reopenTaskBodySchema: z.ZodType<ReopenTaskBody> = z.strictObject({ note: handOff });

const waitingOptions = z
  .array(
    z.strictObject({
      text: z.string().trim().min(1).max(MAX_TASK_WAITING_OPTION_LENGTH),
      decision: z.enum(TASK_DECISIONS).optional(),
    }),
  )
  .max(MAX_TASK_WAITING_OPTIONS)
  .refine((options) => new Set(options.map((option) => option.text)).size === options.length, {
    message: "Each option says something different",
  });

const waitingAction = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("create_agent"),
    handle: nameSchema,
    runtime: z.enum(AGENT_RUNTIMES),
    model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).optional(),
    effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
    runner: z.string().min(1).max(100).optional(),
    channels: z.array(nameSchema).max(50).optional(),
  }),
  z
    .strictObject({
      kind: z.literal("update_agent"),
      handle: nameSchema,
      model: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id).nullable().optional(),
      effort: z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.effort).nullable().optional(),
      runner: z.string().min(1).max(100).optional(),
    })
    .refine((asked) => asked.model !== undefined || asked.effort !== undefined || asked.runner !== undefined, {
      message: "Say what to change: model, effort or runner.",
    }),
  z.strictObject({ kind: z.literal("pause_runner"), runner: z.string().min(1).max(100), reason: z.string().trim().min(1).max(RUNNER_PAUSE_LIMITS.reason).optional() }),
  z.strictObject({ kind: z.literal("resume_runner"), runner: z.string().min(1).max(100) }),
]);

export const updateTaskBodySchema: z.ZodType<UpdateTaskBody> = z.strictObject({
  title: taskTitle.optional(),
  status: taskStatusSchema.optional(),
  waiting_on: z.enum(TASK_WAITING_ON).optional(),
  waiting_note: z.string().trim().min(1).max(MAX_TASK_NOTE_LENGTH).optional(),
  waiting_for: z.string().min(1).max(40).optional(),
  waiting_options: waitingOptions.optional(),
  waiting_action: waitingAction.optional(),
  result: z.string().trim().min(1).max(MAX_TASK_RESULT_LENGTH).optional(),
  assignee: z.string().min(1).max(40).nullable().optional(),
  add_dependencies: taskReferences.optional(),
  remove_dependencies: taskReferences.optional(),
  labels: z.record(labelName, labelValue.nullable()).refine(atMostLabels, tooManyLabels).optional(),
});

export const taskDecisionBodySchema: z.ZodType<TaskDecisionBody> = z.strictObject({
  note: z.string().trim().min(1).max(MAX_TASK_NOTE_LENGTH).optional(),
  waiting_event_id: z.string().regex(UUID_PATTERN, "waiting_event_id is a message id").optional(),
});

export const taskAnswerBodySchema: z.ZodType<TaskAnswerBody> = z.strictObject({
  answer: z.string().trim().min(1).max(MAX_TASK_RESULT_LENGTH),
  waiting_event_id: z.string().regex(UUID_PATTERN, "waiting_event_id is a message id").optional(),
});

// --- Docs ---

const docContent = z
  .string()
  .max(MAX_DOC_CONTENT_LENGTH)
  .refine(withinDocLines, { message: `A Doc has at most ${MAX_DOC_LINES} lines` });

export const createDocBodySchema: z.ZodType<CreateDocBody> = z.strictObject({
  title: z.string().trim().min(1).max(MAX_DOC_TITLE_LENGTH),
  content: docContent,
  home: z.string().min(1).max(200).nullable().optional(),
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

export const updateDocBodySchema: z.ZodType<UpdateDocBody> = z.strictObject({
  status: z.enum(["settled", "working"]),
});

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

/** A path on the daemon's machine, as the daemon resolved it. */
const absolutePath = z.string().min(1).max(MAX_PATH_LENGTH).startsWith("/", "Give an absolute path");

export const recordTaskWorkspaceBodySchema: z.ZodType<RecordTaskWorkspaceBody> = z.strictObject({
  repo_path: absolutePath,
  path: absolutePath,
  branch: z.string().min(1).max(200),
});

export const taskWorkspaceRequestSchema: z.ZodType<TaskWorkspaceRequest> = z.strictObject({ path: absolutePath });

/** The Home a list of Tasks or Docs is narrowed to. */
const listedHome = z.string().min(1).max(200).optional();

/**
 * Query of `GET /api/tasks`. Without `status`, open Tasks only. `ready=true`:
 * what can be picked up now, `todo` and held up by nothing.
 */
export const listTasksQuerySchema = z.strictObject({
  status: z
    .string()
    .transform((text) => text.split(","))
    .pipe(z.array(z.union([taskStatusSchema, z.literal("all")])).min(1))
    .optional(),
  /** A handle, or `me`. */
  assignee: z.string().min(1).max(40).optional(),
  ready: z.enum(["true", "false"]).optional(),
  /** A handle, or `me`: waiting Tasks that wait for this person's answer or approval. */
  waiting_for: z.string().min(1).max(40).optional(),
  /**
   * `true`: only Tasks with at least one merged pull request in this server's released repository that is not listed
   * in the running server's release manifest. Answers none when the server has no repository-tagged release manifest.
   */
  undeployed: z.enum(["true", "false"]).optional(),
  /** `name=value` */
  label: z
    .string()
    .regex(/^[^=]+=.+$/, "Give a label as name=value")
    .optional(),
  /** Message ids, separated by commas: Tasks that came from any of these messages. */
  origin_message_id: z
    .string()
    .transform((text) => text.split(","))
    .pipe(z.array(z.uuid()).min(1).max(MAX_ORIGIN_MESSAGES_QUERIED))
    .optional(),
  /** Task references such as `T-12`, separated by commas. */
  ref: z
    .string()
    .transform((text) => text.split(",").map((part) => part.toUpperCase()))
    .pipe(z.array(z.string().regex(TASK_REF_PATTERN)).min(1).max(MAX_TASK_REFS_QUERIED))
    .optional(),
  /** Cursor for older Tasks (`T-n`): only Tasks with a smaller number are returned. */
  before: z.string().regex(TASK_REF_PATTERN, "Name a Task cursor as T-<number>").optional(),
  /** A channel or direct conversation, as `#name`, `@handle` or its id: only Tasks whose Home it is. */
  home: listedHome,
  limit: z.coerce.number().int().min(1).max(200).default(100),
});
export type ListTasksQuery = z.infer<typeof listTasksQuerySchema>;

/** Query of `GET /api/docs`. */
export const listDocsQuerySchema = z.strictObject({
  /** A channel or direct conversation, as `#name`, `@handle` or its id: only Docs whose Home it is. */
  home: listedHome,
});

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };

/** Validates untrusted input, and on failure says what is wrong in words a caller can act on. */
export function parseWith<S extends z.ZodType>(schema: S, input: unknown): Parsed<z.output<S>> {
  const result = schema.safeParse(input);
  return result.success ? { ok: true, value: result.data } : { ok: false, message: z.prettifyError(result.error) };
}

// --- Daemon protocol (docs/SUBSTRATE_AND_STACK.md §2.1) ---
// Unknown fields are dropped, not refused, so that either side can be upgraded first.

const runId = z.uuid();
const taskRefText = z.string().regex(TASK_REF_PATTERN);
const tokenCount = z.number().int().min(0);
const tokenUsageSchema = z.object({
  input_new: tokenCount,
  cache_read: tokenCount,
  cache_write: tokenCount,
  output: tokenCount,
  input: tokenCount.optional(),
  unreported: z.array(z.enum(CACHE_COUNTS)).max(CACHE_COUNTS.length).optional(),
});
const runtimeModel = z.string().min(1).max(200);
const modelUsageSchema = z.array(z.object({ model: runtimeModel, usage: tokenUsageSchema })).max(MODEL_USAGE_LIMIT);
const deliverySeq = z.number().int().min(0);
const turnSeq = z.number().int().min(1);
const backgroundProcesses = z
  .array(
    z.object({
      id: z.string().min(1).max(100),
      name: z.string().regex(BACKGROUND_NAME_PATTERN),
      agent_handle: z.string().min(1).max(40),
      command: z.array(z.string().max(BACKGROUND_LIMITS.argumentLength)).min(1).max(BACKGROUND_LIMITS.arguments),
      cwd: z.string().min(1).max(BACKGROUND_LIMITS.pathLength),
      pid: z.number().int().min(1),
      started_at: z.string().max(40),
      log_path: z.string().min(1).max(BACKGROUND_LIMITS.pathLength),
    }),
  )
  .max(200);
/** A text in a transcript, which the daemon cut to `RUN_LOG_LIMITS.textLength` plus a note of what it left out. */
const logText = z.string().max(RUN_LOG_LIMITS.textLength + 100);
const runLogEntrySchema = z.intersection(
  z.object({ at: z.string().max(40), sub_agent: z.string().max(500).optional() }),
  z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("input"), text: logText }),
    z.object({ kind: z.literal("text"), text: logText }),
    z.object({ kind: z.literal("reasoning"), text: logText }),
    z.object({
      kind: z.literal("tool"),
      tool: z.string().max(500),
      input: logText.optional(),
      output: logText.optional(),
      ok: z.boolean().optional(),
      exit_code: z.number().int().nullable().optional(),
    }),
    z.object({ kind: z.literal("turn_ended"), outcome: z.string().max(40), reason: logText.optional() }),
    z.object({ kind: z.literal("compacted") }),
    z.object({ kind: z.literal("exited"), code: z.number().int().nullable() }),
  ]),
);
const machineBytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const pingSchema = z.object({ type: z.literal("ping") });
const pongSchema = z.object({ type: z.literal("pong") });
const runActivitySummary = z.string().min(1).max(MAX_RUN_ACTIVITY_LENGTH).nullable();
const runActivityTimestamp = z
  .string()
  .max(40)
  .refine((value) => !Number.isNaN(Date.parse(value)), "Give an ISO timestamp")
  .nullable();
const runActivityReportSchema = z.object({
  summary: runActivitySummary,
  last_activity_at: runActivityTimestamp,
});

const usageText = z.string().max(RUNTIME_USAGE_LIMITS.text);
const usageInstant = z.string().max(100);
/** What a daemon reports of a runtime's account (`runtime:usage`). */
const runtimeUsageSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    plan: usageText.optional(),
    account: usageText.optional(),
    rate_limited: z.boolean(),
    windows: z
      .array(
        z.object({
          id: z.string().max(RUNTIME_USAGE_LIMITS.id).optional(),
          label: z.string().max(RUNTIME_USAGE_LIMITS.label),
          used_ratio: z.number().min(0).max(1),
          resets_at: usageInstant.optional(),
          duration_ms: z.number().min(0).optional(),
          scope: z
            .discriminatedUnion("kind", [
              z.object({ kind: z.literal("account") }),
              z.object({ kind: z.literal("model"), name: z.string().max(RUNTIME_USAGE_LIMITS.label) }),
              z.object({ kind: z.literal("models"), name: z.string().max(RUNTIME_USAGE_LIMITS.label) }),
            ])
            .optional(),
        }),
      )
      .max(RUNTIME_USAGE_LIMITS.windows),
    credits: z
      .object({ available: z.boolean(), unlimited: z.boolean().optional(), balance: z.string().max(100).optional() })
      .optional(),
    limit_resets: z
      .object({
        available: z.number().int().min(0),
        resets: z
          .array(
            z.object({
              id: z.string().min(1).max(RUNTIME_USAGE_LIMITS.id),
              status: z.enum(["available", "redeeming", "redeemed", "unknown"]),
              granted_at: usageInstant.optional(),
              expires_at: usageInstant.optional(),
              title: usageText.optional(),
              description: usageText.optional(),
            }),
          )
          .max(RUNTIME_USAGE_LIMITS.resets)
          .optional(),
      })
      .optional(),
  }),
  z.object({ status: z.enum(["reauth_required", "unsupported", "unavailable"]), reason: z.string().max(RUNTIME_USAGE_LIMITS.reason) }),
]);
const requestId = z.string().min(1).max(100);
const runnerPauseSchema = z.object({
  id: z.string().min(1).max(RUNNER_PAUSE_LIMITS.id),
  reason: z.string().max(RUNNER_PAUSE_LIMITS.reason),
  by: z.enum(RUNNER_PAUSE_BY),
  since: z.string(),
});
const runtimeName = z.string().min(1).max(40);

/** What a daemon may send to the server. */
export const daemonFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("runner:ready"),
    runner_version: z.string().max(100),
    active_run_ids: z.array(runId).max(1_000),
    received_through: z.record(runId, deliverySeq).optional(),
    background: backgroundProcesses.optional(),
    run_activities: z.record(runId, runActivityReportSchema).optional(),
    features: z.array(z.string().min(1).max(100)).max(100).optional(),
    protocols: z.array(z.number().int().min(1).max(1_000)).max(100).optional(),
    build_sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  }),
  z.object({ type: z.literal("bg:snapshot"), processes: backgroundProcesses }),
  z.object({
    type: z.literal("run:event"),
    run_id: runId,
    summary: runActivitySummary.optional(),
    last_activity_at: runActivityTimestamp.optional(),
  }),
  z.object({ type: z.literal("run:turn_start"), run_id: runId, turn_seq: turnSeq.optional() }),
  z.object({
    type: z.literal("run:received"),
    run_id: runId,
    message_ids: z.array(z.uuid()).max(1_000),
    delivery_seq: deliverySeq.optional(),
  }),
  z.object({
    type: z.literal("run:turn_end"),
    run_id: runId,
    outcome: z.enum(["ok", "error", "aborted"]),
    error_class: z.string().max(100).optional(),
    reason: z.string().max(2_000).optional(),
    // Read leniently: a time the server cannot parse counts as none, and must not cost the turn's end.
    resets_at: z.string().max(100).optional(),
    limit_type: z.string().max(100).optional(),
    runtime_session_id: z.string().min(1).max(500).optional(),
    usage: tokenUsageSchema,
    by_model: modelUsageSchema.optional(),
    model: runtimeModel.optional(),
    delivered_through: deliverySeq.optional(),
    turn_seq: turnSeq.optional(),
    context_tokens: z.number().int().min(0).nullable().optional(),
    ended_at: z.iso.datetime({ offset: true }).optional(),
  }),
  z.object({
    type: z.literal("run:stopped"),
    run_id: runId,
    reason: z.enum(["requested", "fenced", "idle", "failed", "unknown"]),
    usage: tokenUsageSchema.optional(),
    by_model: modelUsageSchema.optional(),
    model: runtimeModel.optional(),
  }),
  z.object({
    type: z.literal("workspace:settled"),
    task_ref: taskRefText,
    path: absolutePath,
    outcome: z.enum(["removed", "kept"]),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    type: z.literal("task:prs"),
    request_id: requestId,
    open_prs: z
      .array(
        z.object({
          repo: z.string().min(1).max(200),
          number: z.number().int().min(1),
          url: z.string().min(1).max(500),
          draft: z.boolean(),
          mergeable: z.string().max(50).nullable(),
          head_ref: z.string().max(500),
          matched_by: z.enum(["branch", "trailer", "commit"]),
        }),
      )
      .max(100),
    error: z.string().max(2_000).optional(),
    merged_prs: z
      .array(
        z.object({
          repo: z.string().min(1).max(200),
          number: z.number().int().min(1),
          url: z.string().min(1).max(500),
          merge_commit: z.string().regex(/^[0-9a-f]{40,64}$/),
        }),
      )
      .max(100)
      .optional(),
    merged_error: z.string().max(2_000).optional(),
  }),
  z.object({
    type: z.literal("run:side_answer"),
    request_id: z.string().min(1).max(100),
    outcome: z.enum(["answered", ...SIDE_QUESTION_FAILURES]),
    answer: z.string().max(SIDE_QUESTION_LIMITS.answerLength).optional(),
    truncated: z.boolean().optional(),
    reason: z.string().max(2_000).optional(),
    usage: tokenUsageSchema.optional(),
  }),
  z.object({
    type: z.literal("run:logs"),
    request_id: z.string().min(1).max(100),
    first: z.number().int().min(0),
    entries: z.array(runLogEntrySchema).max(100_000),
    total: z.number().int().min(0),
  }),
  pingSchema,
  pongSchema,
  z.object({ type: z.literal("runner:draining") }),
  z.object({ type: z.literal("runtime:usage"), request_id: requestId, runtime: runtimeName, usage: runtimeUsageSchema }),
  z.object({
    type: z.literal("runtime:limit_reset_result"),
    request_id: requestId,
    runtime: runtimeName,
    outcome: z.enum(LIMIT_RESET_OUTCOMES),
    reason: z.string().max(RUNTIME_USAGE_LIMITS.reason).optional(),
  }),
  z.object({
    type: z.literal("runner:machine"),
    memory: z
      .object({ total: machineBytes, available: machineBytes })
      .refine((memory) => memory.available <= memory.total, "Memory available exceeds the total.")
      .nullable(),
    disk: z
      .object({
        path: z.string().min(1).max(MACHINE_DISK_PATH_LIMIT),
        total: machineBytes,
        used: machineBytes,
        free: machineBytes,
      })
      .refine((disk) => disk.used + disk.free <= disk.total, "Disk used and free exceed the total.")
      .nullable(),
  }),
  z.object({
    type: z.literal("runner:models"),
    runtimes: z.record(
      z.string().min(1).max(40),
      z.discriminatedUnion("status", [
        z.object({
          status: z.literal("ok"),
          models: z
            .array(
              z.object({
                id: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.id),
                display_name: z.string().max(RUNTIME_CATALOG_LIMITS.id).optional(),
                effort_levels: z.array(z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort)).max(RUNTIME_CATALOG_LIMITS.effortLevels).optional(),
                default_effort: z.string().min(1).max(RUNTIME_CATALOG_LIMITS.effort).optional(),
                default: z.boolean().optional(),
              }),
            )
            .max(RUNTIME_CATALOG_LIMITS.models),
          side_question: z.boolean().optional(),
        }),
        z.object({ status: z.literal("unavailable"), reason: z.string().max(RUNTIME_CATALOG_LIMITS.reason) }),
      ]),
    ),
  }),
]);

/** What the server may send to a daemon. */
export const serverFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run:logs_request"), request_id: z.string().min(1).max(100), run_id: runId, after: z.number().int().min(0).optional() }),
  z.object({
    type: z.literal("run:side_question"),
    request_id: z.string().min(1).max(100),
    run_id: runId,
    question: z.string().min(1).max(SIDE_QUESTION_LIMITS.questionLength),
  }),
  z.object({ type: z.literal("runner:welcome"), live_run_ids: z.array(runId), pause: runnerPauseSchema.optional() }),
  z.object({ type: z.literal("runner:paused"), pause: runnerPauseSchema }),
  z.object({ type: z.literal("runner:resumed") }),
  z.object({ type: z.literal("runtime:usage_request"), request_id: requestId, runtime: runtimeName }),
  z.object({
    type: z.literal("runtime:limit_reset"),
    request_id: requestId,
    runtime: runtimeName,
    idempotency_key: z.string().min(1).max(200),
    reset_id: z.string().min(1).max(RUNTIME_USAGE_LIMITS.id).optional(),
  }),
  z.object({
    type: z.literal("run:start"),
    run_id: runId,
    agent_handle: z.string().min(1),
    runtime: z.string().min(1),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    resume: z.string().min(1).optional(),
    task_ref: taskRefText.optional(),
  }),
  z.object({
    type: z.literal("run:deliver"),
    run_id: runId,
    mode: z.enum(["inline", "notice"]),
    urgent: z.boolean(),
    text: z.string().min(1),
    seen: z.array(
      z.object({
        conversation_id: z.uuid(),
        target: z.string().min(1),
        read_seq: z.number().int().min(0),
        continuous: z.object({ from_seq: z.number().int().min(0), up_to_seq: z.number().int().min(0) }).optional(),
        messages: z.array(z.object({ id: z.uuid(), conv_seq: z.number().int().min(1) })),
      }),
    ),
    delivery_seq: deliverySeq.optional(),
    guide: z
      .object({
        channel: z.string().min(1),
        doc: z.string().min(1),
        doc_id: z.uuid(),
        version: z.number().int().min(1),
        content: z.string(),
      })
      .nullable()
      .optional(),
  }),
  z.object({ type: z.literal("run:stop"), run_id: runId, reason: z.enum(["requested", "ended"]) }),
  z.object({ type: z.literal("workspace:settle"), task_ref: taskRefText, repo_path: absolutePath, path: absolutePath }),
  z.object({
    type: z.literal("task:prs_request"),
    request_id: requestId,
    task_ref: taskRefText,
    workspaces: z.array(z.object({ repo_path: absolutePath, branch: z.string().min(1).max(500) })).max(100),
    links: z.array(z.string().min(1).max(500)).max(100),
    since: z.iso.datetime({ offset: true }).optional(),
  }),
  z.object({ type: z.literal("bg:stop"), id: z.string().min(1).max(100) }),
  pingSchema,
  pongSchema,
]);

/** What a browser may send to the server at `/ws/web`. */
export const webClientFrameSchema: z.ZodType<WebClientFrame> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auth"), token: z.string().min(1).max(500).optional(), session_key: z.string().min(1).max(500).optional() }),
  pingSchema,
  pongSchema,
]);

/** Reads one WebSocket message as a frame, or says why it is not one. */
export function parseFrame<S extends z.ZodType>(schema: S, data: string): Parsed<z.output<S>> {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return { ok: false, message: "The message is not JSON." };
  }
  return parseWith(schema, json);
}
