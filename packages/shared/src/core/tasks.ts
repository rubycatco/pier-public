/** Schemas of the requests for Tasks, and of the query that lists Docs. */

import { z } from "zod";

import {
  AGENT_RUNTIMES,
  MAX_ORIGIN_MESSAGES_QUERIED,
  MAX_TASK_REFS_QUERIED,
  RUNTIME_CATALOG_LIMITS,
  type CreateTaskBody,
  RUNNER_PAUSE_LIMITS,
  type RecordTaskWorkspaceBody,
  type TaskWorkspaceRequest,
  type UpdateTaskBody,
  type TaskAnswerBody,
  type ReopenTaskBody,
  type AskOwnerBody,
  type RequestDecisionBody,
  DOC_LIST_STATUSES,
  DOC_REF_PATTERN,
  MAX_DOC_COMMENT_LENGTH,
  MAX_MESSAGE_CONTENT_LENGTH,
  MAX_TASK_DEPENDENCIES,
  MAX_TASK_LABEL_VALUE_LENGTH,
  MAX_TASK_LABELS,
  MAX_TASK_NOTE_LENGTH,
  MAX_TASK_RESULT_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  TASK_LABEL_NAME_PATTERN,
  TASK_REF_PATTERN,
  TASK_STATUSES,
  TASK_WAITING_ON,
  UUID_PATTERN,
} from "../protocol/index.ts";

import { docFolder } from "./docs.ts";
import { waitingOptions, waitingQuestions } from "./taskWaiting.ts";
import { nameSchema, absolutePath, oneLine } from "./fields.ts";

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

/** A model's full name: runtime, model and effort in one word. */
const modelName = z.string().trim().min(1).max(RUNTIME_CATALOG_LIMITS.id + RUNTIME_CATALOG_LIMITS.effort + 40);

export const createTaskBodySchema: z.ZodType<CreateTaskBody> = z.strictObject({
  idempotency_key: z.string().min(1).max(200).optional(),
  title: taskTitle,
  home: z.string().min(1).max(200).nullable().optional(),
  from_message: z.strictObject({ target: z.string().min(1).max(200), seq: z.number().int().min(1) }).optional(),
  from_doc: z
    .strictObject({
      doc: z.string().regex(DOC_REF_PATTERN, "Name the Doc as D-<number>."),
      quote: z.string().min(1).max(MAX_DOC_COMMENT_LENGTH).optional(),
    })
    .optional(),
  depends_on: taskReferences.optional(),
  assignee: z.string().min(1).max(40).optional(),
  model: modelName.optional(),
  backlog: z.boolean().optional(),
  labels: z.record(labelName, labelValue.nullable()).refine(atMostLabels, tooManyLabels).optional(),
  brief: handOff.optional(),
}).refine((body) => body.from_message === undefined || body.from_doc === undefined, {
  message: "A Task comes from a message or a Doc, not both",
});

export const reopenTaskBodySchema: z.ZodType<ReopenTaskBody> = z.strictObject({ note: handOff });

const createAgentAction = z.strictObject({
  kind: z.literal("create_agent"),
  handle: nameSchema,
  runtime: z.enum(AGENT_RUNTIMES),
  model: oneLine(RUNTIME_CATALOG_LIMITS.id).optional(),
  effort: oneLine(RUNTIME_CATALOG_LIMITS.effort).optional(),
  runner: z.string().min(1).max(100).optional(),
  channels: z.array(nameSchema).max(50).optional(),
});

/** `POST /api/conversations/:target/requests` (requests.ts): only what `MESSAGE_REQUEST_KINDS` lists. */
export const askOwnerBodySchema: z.ZodType<AskOwnerBody> = z.strictObject({
  action: createAgentAction,
  reason: z.string().trim().min(1).max(MAX_TASK_NOTE_LENGTH).optional(),
});

/** `POST /api/messages/:id/approve|decline`. */
export const requestDecisionBodySchema: z.ZodType<RequestDecisionBody> = z.strictObject({
  note: z.string().trim().min(1).max(MAX_TASK_NOTE_LENGTH).optional(),
});

const waitingAction = z.discriminatedUnion("kind", [
  createAgentAction,
  z
    .strictObject({
      kind: z.literal("update_agent"),
      handle: nameSchema,
      model: oneLine(RUNTIME_CATALOG_LIMITS.id).nullable().optional(),
      effort: oneLine(RUNTIME_CATALOG_LIMITS.effort).nullable().optional(),
      runner: z.string().min(1).max(100).optional(),
      new_handle: nameSchema.optional(),
    })
    .refine((asked) => asked.model !== undefined || asked.effort !== undefined || asked.runner !== undefined || asked.new_handle !== undefined, {
      message: "Say what to change: model, effort, runner or handle.",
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
  waiting_questions: waitingQuestions.optional(),
  waiting_action: waitingAction.optional(),
  waiting_also: z.boolean().optional(),
  waiting_replaces: z.string().regex(UUID_PATTERN, "waiting_replaces is a message id").optional(),
  result: z.string().trim().min(1).max(MAX_TASK_RESULT_LENGTH).optional(),
  assignee: z.string().min(1).max(40).nullable().optional(),
  model: modelName.nullable().optional(),
  add_dependencies: taskReferences.optional(),
  remove_dependencies: taskReferences.optional(),
  labels: z.record(labelName, labelValue.nullable()).refine(atMostLabels, tooManyLabels).optional(),
});

export const taskAnswerBodySchema: z.ZodType<TaskAnswerBody> = z.strictObject({
  answer: z.string().trim().min(1).max(MAX_TASK_RESULT_LENGTH),
  waiting_event_id: z.string().regex(UUID_PATTERN, "waiting_event_id is a message id").optional(),
});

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

/** Query of `GET /api/task-models`: a Task, or the handle of whom one is to be made for. */
export const taskModelsQuerySchema = z
  .strictObject({ task: z.string().min(1).max(40).optional(), assignee: z.string().min(1).max(40).optional() })
  .refine(({ task, assignee }) => (task === undefined) !== (assignee === undefined), "Name either a Task (task=) or whom it is for (assignee=).");
export type TaskModelsQuery = z.infer<typeof taskModelsQuerySchema>;

/** Query of `GET /api/docs`. */
export const listDocsQuerySchema = z.strictObject({
  /** A channel or direct conversation, as `#name`, `@handle` or its id: only Docs whose Home it is. */
  home: listedHome,
  /** Only Docs in this folder or in folders under it; `pier` is not a prefix of `pierx`. Empty means all. */
  folder: docFolder.optional(),
  /** `active` (working and settled) or `archived`; without it, all. */
  status: z.enum(DOC_LIST_STATUSES).optional(),
  /** `true`: only unarchived Docs the caller pinned in their sidebar, omitting `status_line`. */
  pinned: z.enum(["true", "false"]).optional(),
});
