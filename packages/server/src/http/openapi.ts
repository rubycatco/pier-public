import { writeFileSync } from "node:fs";
import { z } from "zod";

import { actorKindSchema, actorRoleSchema, conversationKindSchema, docStatusSchema, messageKindSchema, taskStatusSchema, taskWaitingOnSchema } from "@pier/shared/core";
import {
  MAX_AVATAR_SEED_LENGTH,
  MAX_SEEN_MESSAGE_IDS, READ_AT_HEADER, RECEIPT_STATES, SEEN_MESSAGE_IDS_HEADER, SEEN_PARENT_FROM_SEQ_HEADER, SEEN_UP_TO_SEQ_HEADER, SESSION_COOKIE, SESSION_KEY_HEADER,
  type DiscoveryResponse, type ChangelogResponse, type ConversationDto, type InboxAsk, type InboxDocSummary, type InboxGroupSummary, type InboxLastMessage, type InboxNeedsMeMessage, type InboxResponse, type InboxTaskSummary, type InboxThreadsSummary, type MarkReadResponse, type MeResponse, type MessageDto,
  type ImageSizeDto, type ReceiptDto, type TaskReportDto, type ThreadReplyPreview, type ThreadSummaryDto, type ReadMessagesResponse, type SendMessageResponse, type UnseenMessagesResponse,
} from "@pier/shared/protocol";

import { buildSchema, entrySchema } from "../release.ts";
import { apiV1 } from "./apiV1.ts";

const sequence = z.int().nonnegative();
const conversation = z.object({
  id: z.uuid(),
  kind: conversationKindSchema,
  name: z.string().nullable(),
  target: z.string(),
  archived_at: z.iso.datetime().nullable().optional(),
  between: z.tuple([z.string(), z.string()]).optional(),
}) satisfies z.ZodType<ConversationDto>;

const receipt = z.object({
  actor_id: z.uuid(), handle: z.string(), kind: actorKindSchema, state: z.enum(RECEIPT_STATES), at: z.iso.datetime().optional(),
}) satisfies z.ZodType<ReceiptDto>;

const message = z.object({
  id: z.uuid(),
  conversation_id: z.uuid(),
  conv_seq: z.int().positive(),
  sender_id: z.uuid(),
  sender_handle: z.string(),
  kind: messageKindSchema,
  content: z.string(),
  mentions: z.array(z.uuid()),
  doc_review: z.object({ ref: z.string(), end: sequence, comments: z.array(z.int().positive()).optional() }).optional(),
  task_ref: z.string().optional(),
  waiting_event_id: z.uuid().optional(),
  by_server: z.literal(true).optional(),
  wake_return: z.int().positive().optional(),
  created_at: z.iso.datetime(),
  thread_replies: sequence.optional(),
  thread_chat_replies: sequence.optional(),
  receipts: z.array(receipt).optional(),
}) satisfies z.ZodType<MessageDto>;

const unseen = z.object({
  error: z.object({ code: z.literal("UNSEEN_MESSAGES"), message: z.string() }),
  unseen: z.array(message), unseen_truncated: z.boolean(), seen_up_to_seq: sequence,
}) satisfies z.ZodType<UnseenMessagesResponse>;

const inboxGroupSummary = z.object({
  needs_me: sequence.max(99),
  needs_me_capped: z.boolean(),
  has_unread: z.boolean(),
}) satisfies z.ZodType<InboxGroupSummary>;

const inboxThreadsSummary = z.object({
  unread: sequence.max(99),
  unread_capped: z.boolean(),
  mentioned: z.boolean(),
}) satisfies z.ZodType<InboxThreadsSummary>;

const inboxLastMessage = z.object({
  sender_handle: z.string(),
  kind: messageKindSchema,
  text: z.string(),
  by_server: z.literal(true).optional(),
}) satisfies z.ZodType<InboxLastMessage>;

const inboxNeedsMeMessage = inboxLastMessage.extend({
  seq: sequence,
  created_at: z.iso.datetime(),
}) satisfies z.ZodType<InboxNeedsMeMessage>;

const taskReport = z.object({
  seq: sequence,
  task_ref: z.string(),
  status: z.enum(["done", "canceled", "waiting"]),
  waiting_on: z.enum(["answer", "approval"]).optional(),
  text: z.string(),
}) satisfies z.ZodType<TaskReportDto>;

const threadSummary = z.object({
  seq: z.int().positive(),
  target: z.string(),
  replies: sequence,
  chat_replies: sequence.optional(),
  last_reply_at: z.iso.datetime().nullable().optional(),
  repliers: z.array(z.string()).optional(),
  latest_replies: z.array(z.object({ sender_handle: z.string(), text: z.string() }) satisfies z.ZodType<ThreadReplyPreview>).optional(),
  latest_report: taskReport.optional(),
  // Sent for a few hours only (T-1666). API v1 drops no field, so the contract keeps it; no type offers it.
  conclusion: z.object({
    answers: z.array(z.object({
      seq: sequence,
      by: z.string(),
      at: z.iso.datetime(),
      line: z.string(),
      whole: z.boolean(),
      report: taskReport.pick({ task_ref: true, status: true, waiting_on: true }).optional(),
    })),
    asked: z.object({ seq: sequence, line: z.string() }).optional(),
    pending: z.boolean(),
  }).optional().meta({ deprecated: true, description: "No longer sent." }),
}) satisfies z.ZodType<ThreadSummaryDto>;

const inboxTaskSummary = z.object({
  title: z.string(),
  status: taskStatusSchema,
  assignee: z.string().nullable(),
  waiting_on: taskWaitingOnSchema.nullable(),
  waiting_for: z.string().nullable(),
  waiting_for_kind: actorKindSchema.nullable(),
  waiting_note: z.string().nullable(),
}) satisfies z.ZodType<InboxTaskSummary>;

const inboxAsk = z.object({
  task_id: z.uuid(),
  workroom_conversation_id: z.uuid(),
  waiting_event_id: z.uuid().nullable(),
  waiting_since: z.iso.datetime().nullable(),
  later_until: z.iso.datetime().optional(),
}) satisfies z.ZodType<InboxAsk>;

const inboxDocSummary = z.object({
  discussion: z.object({ unread: sequence.max(99), unread_capped: z.boolean(), mentioned: z.boolean() }).optional(),
  title: z.string(),
  status: docStatusSchema,
  version: z.int().positive(),
  open_comments: sequence,
  needs_me: z.boolean(),
  for_me: z.object({ number: z.int().positive(), author: z.string(), text: z.string(), count: z.int().positive() }).optional(),
}) satisfies z.ZodType<InboxDocSummary>;

const models = {
  Conversation: conversation,
  Receipt: receipt,
  Message: message,
  Discovery: z.object({
    product: z.literal("pier"), api_majors: z.array(z.int().positive()), capabilities: z.array(z.string()),
    ...buildSchema.partial().shape,
  }) satisfies z.ZodType<DiscoveryResponse>,
  Changelog: z.object({
    commit: buildSchema.shape.commit.optional(), continuous: z.boolean(), entries: z.array(entrySchema),
  }) satisfies z.ZodType<ChangelogResponse>,
  Me: z.object({
    actor: z.object({
      id: z.uuid(),
      handle: z.string(),
      kind: actorKindSchema,
      role: actorRoleSchema,
      avatar_seed: z.string().min(1).max(MAX_AVATAR_SEED_LENGTH).nullable().optional(),
    }),
    session_expires_at: z.iso.datetime().optional().describe("When the web page's sign-in ends; absent for a request with a token."),
    two_factor_recovery_codes_left: z.int().min(0).nullable().optional()
      .describe("How many two-factor recovery codes are left, or null when two-factor sign-in is off; absent for a request with a token."),
  }) satisfies z.ZodType<MeResponse>,
  Inbox: z.object({
    entries: z.array(z.object({
      conversation,
      unread: sequence.max(99),
      unread_capped: z.boolean(),
      mentioned: z.boolean(),
      needs_me: z.boolean().optional(),
      needs_me_message: inboxNeedsMeMessage.optional(),
      task_reports: z.array(taskReport).optional(),
      last_chat_at: z.iso.datetime().nullable(),
      topic: z.string().optional(),
      last_activity_at: z.iso.datetime().optional(),
      private: z.boolean().optional(),
      home: z.string().nullable().optional(),
      last_message: inboxLastMessage.optional(),
      task: inboxTaskSummary.optional(),
      doc: inboxDocSummary.optional(),
    })),
    board: inboxGroupSummary.optional(),
    docs: inboxGroupSummary.optional(),
    threads: inboxThreadsSummary.optional(),
    next_before: z.string().nullable().optional(),
    attention: z.object({ count: sequence, capped: z.boolean() }).optional()
      .describe("With needs_me=true alone: how many things wait on the person, less what they put off."),
    asks: z.array(inboxAsk).optional().describe("With needs_me=true alone: each thing a Task asks the person."),
  }) satisfies z.ZodType<InboxResponse>,
  MessagePage: z.object({
    conversation, messages: z.array(message), last_seq: sequence, last_read_seq: sequence,
    thread_summaries: z.array(threadSummary).optional()
      .describe("With include_previews=true: the threads under the page's messages, newest message first, with their last three replies."),
    image_sizes: z.record(z.uuid(), z.object({ width: z.int().positive(), height: z.int().positive() }) satisfies z.ZodType<ImageSizeDto>).optional()
      .describe("With include_previews=true: by attachment id, the size in pixels of each picture the page links to that the caller may see, when known."),
  }) satisfies z.ZodType<ReadMessagesResponse>,
  SendResult: z.object({
    message, replayed: z.boolean(), not_woken: z.object({ handles: z.array(z.string()), hop: sequence, limit: sequence }).optional(),
    not_woken_archived: z.array(z.string()).optional(), not_woken_followers: z.array(z.string()).optional(),
  }) satisfies z.ZodType<SendMessageResponse>,
  ReadCursor: z.object({ last_read_seq: sequence }) satisfies z.ZodType<MarkReadResponse>,
  Error: z.object({ error: z.object({ code: z.string(), message: z.string() }) }),
  UnseenMessages: unseen,
  SendConflict: z.union([
    unseen,
    z.object({ error: z.object({ code: z.enum(["CONVERSATION_ARCHIVED", "LEASE_FENCED"]), message: z.string() }) }),
  ]),
  SendMessageBody: apiV1.sendMessage.body,
  MarkReadBody: apiV1.markRead.body,
  UpdateMeBody: apiV1.updateMe.body,
};

type Model = keyof typeof models;
const modelRef = (name: string) => "#/components/schemas/" + name;
const jsonContent = (name: Model) => ({ "application/json": { schema: { $ref: modelRef(name) } } });
const response = (description: string, name: Model = "Error") => ({ description, content: jsonContent(name) });

const protectedResponses = {
  401: response("UNAUTHENTICATED. Supply valid credentials."),
  403: response("FORBIDDEN. The caller or the web session's origin cannot perform this operation."),
  409: response("LEASE_FENCED. The daemon's run has ended."),
  500: response("INTERNAL. The server could not complete the request."),
};
const conversationResponses = {
  ...protectedResponses,
  400: response("INVALID_REQUEST. Check the conversation reference and request parameters."),
  404: response("CONVERSATION_NOT_FOUND. The target does not exist or is hidden from the caller."),
};

const target = {
  name: "target", in: "path", required: true, schema: { type: "string" },
  description: "Encode the entire conversation reference as one path segment, for example %23dev%3A52 for #dev:52.",
};
function queryParameters(model: z.ZodType) {
  const query = z.toJSONSchema(model, { io: "input" });
  return Object.entries(query.properties ?? {}).map(([name, schema]) => ({
    name, in: "query", required: query.required?.includes(name) ?? false, schema,
  }));
}

const operations = {
  discoverVersion: {
    summary: "Discover the API majors and optional capabilities offered by this instance.",
    security: [], responses: { 200: response("The instance identifies its protocol.", "Discovery") },
  },
  getChangelog: {
    summary: "Read user-visible changes through the current deployment, excluding the since commit.",
    description: "An absent or unknown cursor or a rollback returns up to 50 recent matching entries with continuous=false.",
    parameters: queryParameters(apiV1.getChangelog.query),
    responses: { ...protectedResponses, 400: response("INVALID_REQUEST. Check the query parameters."), 200: response("The deployed changelog.", "Changelog") },
  },
  getMe: {
    summary: "Get the authenticated actor.", responses: { ...protectedResponses, 200: response("The current actor.", "Me") },
  },
  updateMe: {
    summary: "Update the authenticated person's own profile fields.",
    requestBody: { required: true, content: jsonContent("UpdateMeBody") },
    responses: {
      ...protectedResponses,
      400: response("INVALID_REQUEST. Check the profile fields in the request body."),
      413: response("INVALID_REQUEST. The request body is too large."),
      200: response("The updated actor.", "Me"),
    },
  },
  getInbox: {
    summary: "List conversations with unread activity, or all participated threads, Tasks and Docs (only threads with kind=thread) when include_read=true.",
    description: "For an agent, only the unread conversations where it owes a response, unless all=true. For a person, needs_me=true on its own returns only what waits on them, already counted: a cheap read for a badge.",
    parameters: queryParameters(apiV1.getInbox.query),
    responses: {
      ...protectedResponses,
      400: response("INVALID_REQUEST. Check the query parameters."),
      200: response("Newest activity first.", "Inbox"),
    },
  },
  listMessages: {
    summary: "Read a page of messages in conversation sequence order.",
    description: "Choose at most one of after, before and unread=true. Omit them for the newest page. Use peek=true when prefetching.",
    parameters: [target, ...queryParameters(apiV1.listMessages.query), {
      name: READ_AT_HEADER, in: "header", schema: { type: "string", format: "date-time" },
      description: "Sent by a daemon for a Run: when it passed the read on, by the clock it dates the end of the Run's turns by.",
    }],
    responses: { ...conversationResponses, 200: response("The page and the caller's resulting read cursor.", "MessagePage") },
  },
  sendMessage: {
    summary: "Send a message or retrieve an earlier send with the same idempotency key.",
    parameters: [target, {
      name: SEEN_UP_TO_SEQ_HEADER, in: "header", schema: { type: "string", pattern: "^[0-9]{1,15}$" },
      description: "The sender has seen all messages through this sequence.",
    }, {
      name: SEEN_MESSAGE_IDS_HEADER, in: "header",
      schema: { type: "array", items: { type: "string", format: "uuid" }, maxItems: MAX_SEEN_MESSAGE_IDS },
      description: "Additional seen message IDs, comma-separated. Requires " + SEEN_UP_TO_SEQ_HEADER + ".",
    }, {
      name: SEEN_PARENT_FROM_SEQ_HEADER, in: "header", schema: { type: "string", pattern: "^[0-9]{1,15}$" },
      description: "For a thread: the sender has seen every message of the channel from this sequence to the one the thread hangs from.",
    }],
    requestBody: { required: true, content: jsonContent("SendMessageBody") },
    responses: {
      ...conversationResponses,
      200: response("An earlier send by this actor in this conversation matched the key.", "SendResult"),
      201: response("The message was created.", "SendResult"),
      409: response("The agent has unseen messages, the conversation is archived, or the daemon's run has ended.", "SendConflict"),
    },
  },
  markRead: {
    summary: "Advance a person's read cursor through the given sequence.",
    parameters: [target], requestBody: { required: true, content: jsonContent("MarkReadBody") },
    responses: { ...conversationResponses, 200: response("The resulting read cursor.", "ReadCursor") },
  },
} satisfies Record<keyof typeof apiV1, object>;

export function openApiDocument() {
  const registry = z.registry<{ id: string }>();
  for (const [id, schema] of Object.entries(models)) registry.add(schema, { id });
  // Input mode keeps optional defaults optional and permits clients to ignore new response fields.
  const { schemas } = z.toJSONSchema(registry, { io: "input", uri: modelRef });
  for (const schema of Object.values(schemas)) {
    delete schema.$id;
    delete schema.$schema;
  }

  const paths: Record<string, Record<string, object>> = {};
  for (const operationId of Object.keys(apiV1) as (keyof typeof apiV1)[]) {
    const [method, route] = apiV1[operationId].route;
    const path = route.replace(/:(\w+)/g, "{$1}");
    (paths[path] ??= {})[method.toLowerCase()] = { operationId, ...operations[operationId] };
  }

  return {
    openapi: "3.1.0",
    info: { title: "Pier HTTP API", version: "1.0.0" },
    servers: [{ url: ".", description: "Set the instance base URL, including its reverse proxy path prefix." }],
    security: [{ actorBearer: [] }, { webCookie: [], webSessionKey: [] }],
    paths,
    components: {
      securitySchemes: {
        actorBearer: { type: "http", scheme: "bearer", description: "The actor's API token." },
        webCookie: { type: "apiKey", in: "cookie", name: SESSION_COOKIE },
        webSessionKey: { type: "apiKey", in: "header", name: SESSION_KEY_HEADER },
      },
      schemas,
    },
  };
}

if (import.meta.main) {
  const file = new URL("../../../../docs/openapi-v1.json", import.meta.url);
  writeFileSync(file, JSON.stringify(openApiDocument(), null, 2) + "\n");
}
