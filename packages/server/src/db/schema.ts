/**
 * The tables. docs/DESIGN.md §3 lists each with what it is for and where its rules are written, and the
 * invariants a change here must keep; `tests/designTables.test.ts` fails when that list and this file name
 * different tables. The columns are written here only: say what is not obvious about one in a comment on it.
 *
 * Every value list comes from `@pier/shared/protocol`, which keeps the TypeScript
 * unions, the Zod schemas and the CHECK constraints in agreement.
 */

import { sql, type SQL } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import {
  ACTIVE_RUN_STATUSES,
  ACTOR_KINDS,
  ACTOR_ROLES,
  CONVERSATION_KINDS,
  CONVERSATION_MEMBER_ROLES,
  DOC_STATUSES,
  HANDLE_PATTERN,
  HELD_TASK_STATUSES,
  MAX_AVATAR_SEED_LENGTH,
  MESSAGE_KINDS,
  OPEN_TASK_STATUSES,
  PUSH_OUTCOMES,
  READ_TARGET_KINDS,
  RUN_STATUSES,
  RUNNER_KINDS,
  RUNNER_PAUSE_BY,
  SIDE_QUESTION_FAILURES,
  SIDE_QUESTION_STATUSES,
  TASK_STATUSES,
  TASK_WAITING_ON,
  TASK_DECISIONS,
  MCP_CALL_REFUSALS,
  MCP_CONNECTIONS,
  MCP_GRANT_REVOCATIONS,
  OBLIGATION_KINDS,
  OBLIGATION_REASONS,
  OBLIGATION_SETTLEMENTS,
  PANEL_KINDS,
  PANEL_RUN_STATUSES,
  PANEL_STATUSES,
  PANEL_SUBJECT_KINDS,
  PANEL_TRIGGERS,
  PANEL_VERDICTS,
  WAKE_TRACE_STEPS,
  type MachineDiskDto,
  type MachineMemoryDto,
  type NotWoken,
  type PanelFindingDto,
  type PanelSubjectDto,
  type RuntimeCatalogDto,
  type TaskMergedPrDto,
  type TaskResult,
} from "@pier/shared/protocol";

/** `runners.machine`: each of a computer's readings that ever succeeded, the latest of each. */
export interface RunnerMachineReading {
  readonly memory?: MachineMemoryDto;
  readonly disk?: MachineDiskDto;
}

/**
 * `column IN ('a', 'b')` with the values written into the SQL text: CHECK
 * constraints and index predicates cannot take bind parameters. Callers pass
 * only the constant lists above.
 */
function isOneOf(column: AnyPgColumn, values: readonly string[]): SQL {
  return sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`;
}

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const tokenCount = (name: string) => bigint(name, { mode: "number" }).notNull().default(0);

/** How a Run's runtime session began (`runs.session_start`). */
export const SESSION_STARTS = ["resumed", "fresh", "fresh_cold"] as const;
export type SessionStart = (typeof SESSION_STARTS)[number];

/** What a turn in flight was given of one conversation. */
export interface PendingDelivery {
  /** Every message up to here that could wake the agent was shown or announced to it. */
  readonly delivered: number;
  /** Set when every message after `from` up to `to` was shown in full: the agent has then read them. */
  readonly read?: { readonly from: number; readonly to: number };
  /**
   * The messages shown in full, each with the `delivery_seq` of the delivery that showed it: those a turn that ended
   * well was given count as read in their receipts, and are done with (obligations/settle.ts).
   */
  readonly shown?: readonly { readonly id: string; readonly delivery: number }[];
  /** Messages calling on the agent too long for any delivery, which it was told where to read: done with as well. */
  readonly announced?: readonly { readonly id: string; readonly delivery: number }[];
  /** The guide each delivery came with: its Doc and the event of its version, or null for none (docs/versionsShown.ts). */
  readonly guides?: readonly { readonly delivery: number; readonly doc: { readonly id: string; readonly through: number } | null }[];
}

/**
 * What one model spent of a Run, as stored: counts as `runs` keeps them, a cache count null when the runtime did not
 * report it.
 */
export interface ModelTokens {
  readonly model: string;
  readonly input: number;
  readonly cache_read: number | null;
  readonly cache_write: number | null;
  readonly output: number;
}

/** Where Runs execute. Phase 1 uses only `local_daemon`. */
export const runners = pgTable(
  "runners",
  {
    id: id(),
    name: text("name").notNull(),
    kind: text("kind", { enum: RUNNER_KINDS }).notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    /** SHA-256 of the runner token its daemon authenticates with. */
    tokenHash: text("token_hash").notNull().unique(),
    ownerActorId: uuid("owner_actor_id")
      .notNull()
      .references((): AnyPgColumn => actors.id),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** The models each runtime on the machine offered when its daemon last asked them (`runner:models`). */
    runtimeModels: jsonb("runtime_models").$type<Record<string, RuntimeCatalogDto>>(),
    /** Its memory and disk as its daemon last read each (`runner:machine`); a failed reading leaves the last one. */
    machine: jsonb("machine").$type<RunnerMachineReading>(),
    /** What its daemon said it is when it last connected (`runner:ready`): package version, commit and protocol versions. */
    version: text("version"),
    buildSha: text("build_sha"),
    protocols: jsonb("protocols").$type<number[]>(),
    /**
     * Set while it is paused: no new work goes to it, whether or not it is connected, until whoever paused it
     * (`pause_by`) lifts the pause by its id. See `runs/runnerPause.ts`.
     */
    pauseId: text("pause_id"),
    pauseBy: text("pause_by", { enum: RUNNER_PAUSE_BY }),
    pauseReason: text("pause_reason"),
    pausedAt: timestamp("paused_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [
    check("runners_kind_check", isOneOf(table.kind, RUNNER_KINDS)),
    check("runners_pause_by_check", isOneOf(table.pauseBy, RUNNER_PAUSE_BY)),
    // A pause is whole or absent.
    check(
      "runners_pause_whole_check",
      sql`(${table.pauseId} IS NULL) = (${table.pauseBy} IS NULL) AND (${table.pauseId} IS NULL) = (${table.pausedAt} IS NULL) AND (${table.pauseId} IS NULL) = (${table.pauseReason} IS NULL)`,
    ),
  ],
);

/** Humans and agents share one key space, so every reference to "who" is a real foreign key. */
export const actors = pgTable(
  "actors",
  {
    id: id(),
    kind: text("kind", { enum: ACTOR_KINDS }).notNull(),
    handle: text("handle").notNull().unique(),
    displayName: text("display_name").notNull(),
    role: text("role", { enum: ACTOR_ROLES }).notNull().default("member"),
    /** SHA-256 of the actor's API token; requests are authenticated by looking this up. */
    authHash: text("auth_hash").unique(),
    /** A person's password for the web page, as `scrypt$N$r$p$salt$hash`; null when they have none. */
    passwordHash: text("password_hash"),
    // Two-factor sign-in (auth/twoFactor.ts), null while off: the encrypted authenticator secret, the last code step used, unused recovery codes' SHA-256.
    totpSecret: text("totp_secret"),
    totpLastStep: bigint("totp_last_step", { mode: "number" }),
    recoveryCodeHashes: text("recovery_code_hashes").array(),
    /** A person's email address, lowercased, once they opened the link sent to it (auth/email.ts); null when they have none. */
    email: text("email").unique(),
    /**
     * Goes up whenever an email link sent before should stop working: an address verified or removed, a password set.
     * Every link carries the value it was made under (auth/emailLinks.ts).
     */
    emailLinkVersion: integer("email_link_version").notNull().default(0),
    // Agent defaults. Where a Run actually executes is recorded on the Run.
    defaultRunnerId: uuid("default_runner_id").references((): AnyPgColumn => runners.id, { onDelete: "set null" }),
    allowCloudOverflow: boolean("allow_cloud_overflow").notNull().default(false),
    runtime: text("runtime"),
    model: text("model"),
    /** The runtime's own name for a reasoning effort; null leaves it to the runtime. */
    effort: text("effort"),
    description: text("description"),
    /** Optional custom seed for deterministic pixel avatars; null derives from `handle`. */
    avatarSeed: text("avatar_seed"),
    // Left over from when failures were counted for the whole agent (T-1076): nothing reads or writes these three.
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    wakeBackoffUntil: timestamp("wake_backoff_until", { withTimezone: true }),
    poisonMessageId: uuid("poison_message_id"),
    /**
     * When an owner archived the agent: nothing wakes it, nobody can give it a Task, and lists leave it out. Its
     * handle, messages, Docs, memory and settings stay, and unarchiving gives it all back (actors/agentArchive.ts).
     */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * Agents only: every handle it had before it was renamed, each once, the first first (actors/handles.ts). `@old`
     * still names it, and no one else may take an old name. After renaming back, its current handle may be here too.
     * The first is its key on runners: its directory, memory and background processes are filed under it.
     */
    formerHandles: text("former_handles")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (table) => [
    check("actors_kind_check", isOneOf(table.kind, ACTOR_KINDS)),
    check("actors_former_handles_check", sql`cardinality(${table.formerHandles}) = 0 OR ${table.kind} = 'agent'`),
    index("idx_actors_former_handles").using("gin", table.formerHandles),
    check("actors_archived_agent_check", sql`${table.archivedAt} IS NULL OR ${table.kind} = 'agent'`),
    check("actors_role_check", isOneOf(table.role, ACTOR_ROLES)),
    check("actors_two_factor_check", sql`(${table.totpSecret} IS NULL) = (${table.recoveryCodeHashes} IS NULL) AND (${table.totpSecret} IS NULL OR ${table.kind} = 'human')`),
    check("actors_email_check", sql`${table.email} IS NULL OR (${table.kind} = 'human' AND ${table.email} = lower(${table.email}))`),
    check("actors_handle_check", sql`${table.handle} ~ ${sql.raw(`'${HANDLE_PATTERN.source}'`)}`),
    check(
      "actors_avatar_seed_check",
      sql`${table.avatarSeed} IS NULL OR (char_length(${table.avatarSeed}) BETWEEN 1 AND ${sql.raw(String(MAX_AVATAR_SEED_LENGTH))} AND ${table.avatarSeed} = btrim(${table.avatarSeed}) AND ${table.avatarSeed} !~ '[[:cntrl:]]')`,
    ),
  ],
);

/** Channels, private channels, DMs, threads and Task workrooms are one kind of stream. */
export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    kind: text("kind", { enum: CONVERSATION_KINDS }).notNull(),
    name: text("name"),
    /** A thread's conversation, or a Task workroom's Home. Either way it decides who sees this one. */
    parentConversationId: uuid("parent_conversation_id").references((): AnyPgColumn => conversations.id, {
      onDelete: "cascade",
    }),
    parentMessageId: uuid("parent_message_id").references((): AnyPgColumn => messages.id),
    /** DMs only: the two actor ids, sorted and joined with ':'. Stops two requests creating the same DM. */
    dmKey: text("dm_key").unique(),
    /** Last allocated `conv_seq`. Written only by `appendMessage`, under the conversation lock. */
    lastSeq: bigint("last_seq", { mode: "number" }).notNull().default(0),
    /** `conv_seq` of the last message that counts as unread, so the inbox needs no COUNT(*). */
    lastChatSeq: bigint("last_chat_seq", { mode: "number" }).notNull().default(0),
    lastChatAt: timestamp("last_chat_at", { withTimezone: true }),
    /** Conversations are archived, never hard-deleted: Tasks and Docs will reference their Home with RESTRICT. */
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    /**
     * Channels only: the Doc an agent's new session there is shown, and its threads, Tasks and Docs whose Home it
     * is (docs/SESSION_MEMORY_CACHE.md, constraint 3).
     */
    guideDocId: uuid("guide_doc_id").references((): AnyPgColumn => docs.id, { onDelete: "set null" }),
    /**
     * Channels only: the names it had before it was renamed. `#old` and `#old:12` still name it while it is open,
     * and no other channel may take them meanwhile (docs/DESIGN.md §4.1). Archiving it gives them back.
     */
    formerNames: text("former_names")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: createdAt(),
  },
  (table) => [
    check("conversations_kind_check", isOneOf(table.kind, CONVERSATION_KINDS)),
    check("conversations_dm_key_check", sql`(${table.kind} = 'dm') = (${table.dmKey} IS NOT NULL)`),
    check(
      "conversations_thread_parent_check",
      sql`${table.kind} <> 'thread' OR (${table.parentConversationId} IS NOT NULL AND ${table.parentMessageId} IS NOT NULL)`,
    ),
    check("conversations_guide_check", sql`${table.guideDocId} IS NULL OR ${table.kind} IN ('channel', 'private')`),
    check("conversations_former_names_check", sql`cardinality(${table.formerNames}) = 0 OR ${table.kind} IN ('channel', 'private')`),
    uniqueIndex("uq_thread_per_message")
      .on(table.parentMessageId)
      .where(sql`${table.kind} = 'thread'`),
    // `#name` must name one conversation. An archived channel gives its name back.
    uniqueIndex("uq_open_channel_name")
      .on(table.name)
      .where(sql`${table.kind} IN ('channel', 'private') AND ${table.archivedAt} IS NULL`),
    index("idx_open_channel_former_names")
      .using("gin", table.formerNames)
      .where(sql`${table.kind} IN ('channel', 'private') AND ${table.archivedAt} IS NULL`),
  ],
);

/** Membership is the one input to visibility decisions. */
export const conversationMembers = pgTable(
  "conversation_members",
  {
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    role: text("role", { enum: CONVERSATION_MEMBER_ROLES }).notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    /**
     * Agents in channels only: set while the agent watches the channel, to the channel's `last_seq` when it began.
     * A person's new message there after that wakes it, whoever the message names (docs/DESIGN.md §4.5). Unset,
     * the agent is on standby: a mention, a Task, or a reply in a thread it follows wakes it there.
     */
    watchFromSeq: bigint("watch_from_seq", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.conversationId, table.actorId] }),
    check("conversation_members_role_check", isOneOf(table.role, CONVERSATION_MEMBER_ROLES)),
  ],
);

/**
 * Read cursor, follow and mute for conversations and (from Step 3) docs.
 * `target_id` is the schema's one polymorphic column, the price of a single read table.
 */
export const readStates = pgTable(
  "read_states",
  {
    actorId: uuid("actor_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    targetKind: text("target_kind", { enum: READ_TARGET_KINDS }).notNull(),
    targetId: uuid("target_id").notNull(),
    lastReadSeq: bigint("last_read_seq", { mode: "number" }).notNull().default(0),
    /**
     * Agents only. On a conversation, every message up to here that could wake the agent was given to a turn that ended
     * without failing: with `last_read_seq`, what still needs it, so a delivery is never repeated and never lost. On a
     * Doc, its versions up to the event here were shown to the agent, as its guide or whole (docs/versionsShown.ts).
     */
    lastDeliveredSeq: bigint("last_delivered_seq", { mode: "number" }).notNull().default(0),
    following: boolean("following").notNull().default(true),
    /**
     * Threads only: replies up to here do not wake the agent for following the thread, though they stay unread.
     * Set to the thread's `last_seq` when the agent follows it again after it stopped (`pier watch '#x:n' --off`),
     * so what was said meanwhile does not wake it all at once.
     */
    repliesWakeAfterSeq: bigint("replies_wake_after_seq", { mode: "number" }),
    /**
     * Open channels, direct messages, and unarchived Docs (`target_kind = 'conv'`, keyed by `conversations.id` /
     * `docs.conversation_id`): set while the actor keeps the item pinned in their sidebar, to when they pinned it so
     * their pins stay in the order they chose across devices.
     */
    pinnedAt: timestamp("pinned_at", { withTimezone: true }),
    /** Where the actor put the conversation in the sidebar section it is in now; null until placed (protocol/sidebar.ts). */
    sidebarPosition: integer("sidebar_position"),
    /** Until when `pier read` showed what refers to a Task, Doc or thread; `-infinity` before (refs/withRead.ts only). */
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().default(sql`'-infinity'`),
    /**
     * People only, `target_kind = 'conv'`: until when what waits on them here is put off ("Later", inbox/later.ts). Set
     * with `later_seq`, the `conv_seq` of the newest thing that needed them when they chose it; anything newer that
     * needs them clears both, and so does their coming due (docs/DESIGN.md §4.7 item 8).
     */
    laterUntil: timestamp("later_until", { withTimezone: true }),
    laterSeq: bigint("later_seq", { mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.actorId, table.targetKind, table.targetId] }),
    check("read_states_target_kind_check", isOneOf(table.targetKind, READ_TARGET_KINDS)),
    check("read_states_pinned_target_check", sql`${table.pinnedAt} IS NULL OR ${table.targetKind} = 'conv'`),
    check("read_states_sidebar_position_target_check", sql`${table.sidebarPosition} IS NULL OR ${table.targetKind} = 'conv'`),
    check(
      "read_states_later_check",
      sql`(${table.laterUntil} IS NULL) = (${table.laterSeq} IS NULL) AND (${table.laterUntil} IS NULL OR ${table.targetKind} = 'conv')`,
    ),
    index("idx_read_states_later_due").on(table.laterUntil).where(sql`${table.laterUntil} IS NOT NULL`),
  ],
);

/** Chat, status events and Task projections share a stream ordered by `conv_seq` in commit order. Reply counts and back-references index only chat. */
export const messages = pgTable(
  "messages",
  {
    id: id(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    convSeq: bigint("conv_seq", { mode: "number" }).notNull(),
    senderId: uuid("sender_id")
      .notNull()
      .references(() => actors.id),
    kind: text("kind", { enum: MESSAGE_KINDS }).notNull(),
    countsUnread: boolean("counts_unread").notNull().default(true),
    breaksFreshness: boolean("breaks_freshness").notNull().default(true),
    content: text("content").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    mentions: uuid("mentions")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /** Hops of agents waking agents; a human's message is 0 (docs/DESIGN.md §4.5). */
    wakeDepth: integer("wake_depth").notNull().default(0),
    idempotencyKey: text("idempotency_key"),
    createdAt: createdAt(),
  },
  (table) => [
    check("messages_kind_check", isOneOf(table.kind, MESSAGE_KINDS)),
    unique("messages_conversation_id_conv_seq_key").on(table.conversationId, table.convSeq),
    index("idx_messages_chat_conversation").on(table.conversationId).where(sql`${table.kind} = 'chat'`),
    index("idx_messages_chat_ref_keys").using("gin", sql`pier_ref_keys(${table.content})`).where(sql`${table.kind} = 'chat'`),
    // T-1027: the few messages that ask the owner, of which those still waiting are read for the inbox (messages/requestStanding.ts).
    index("idx_messages_requests").on(table.createdAt).where(sql`${table.kind} = 'chat' AND ${table.metadata} ? 'waiting_action'`),
    uniqueIndex("uq_messages_idempotency")
      .on(table.senderId, table.conversationId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
  ],
);

/**
 * Who a message a person wrote was meant for, fixed when it was sent, and how far each of them has got with it
 * (`GET /api/conversations/:target/receipts`). A row is written only for a person's message.
 */
export const messageReceipts = pgTable(
  "message_receipts",
  {
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    /** When the actor's runtime took input that held the message in full. */
    receivedAt: timestamp("received_at", { withTimezone: true }),
    /** When the actor read it, or a turn given it in full ended well. A read cursor past it also counts as read. */
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.messageId, table.actorId] }),
    index("idx_message_receipts_unread").on(table.actorId).where(sql`${table.readAt} IS NULL`),
  ],
);

/**
 * The messages an actor saved to come back to (T-410), shown newest first in the web page's Saved. Saving the
 * root message of a thread saves the thread. A row outlives its message (`message_id` set to null) and the
 * actor's sight of it, so it can still be listed as no longer visible and removed by its own `id`.
 */
export const savedMessages = pgTable(
  "saved_messages",
  {
    id: id(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").references(() => messages.id, { onDelete: "set null" }),
    savedAt: timestamp("saved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("saved_messages_actor_id_message_id_key").on(table.actorId, table.messageId),
    index("idx_saved_messages_actor_saved_at").on(table.actorId, table.savedAt.desc(), table.id.desc()),
  ],
);

/**
 * One lifetime of a runtime process: one or more turns, possibly resuming an
 * earlier Run's runtime session (docs/DESIGN.md §4.2).
 */
export const runs = pgTable(
  "runs",
  {
    id: id(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    /** NULL for a non-Task Run. */
    taskId: uuid("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "set null" }),
    targetConversationId: uuid("target_conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id),
    /** Local process-group marker, or a cloud sandbox id in Phase 2. */
    externalRef: text("external_ref"),
    /** What concurrency admission counts by. */
    credentialKey: text("credential_key"),
    /** Left over from an earlier design: always NULL, and nothing reads it. */
    leaseEpoch: bigint("lease_epoch", { mode: "number" }),
    /** Every active Run has a lease, so a stuck one is always reclaimed. */
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    runtimeSessionId: text("runtime_session_id"),
    /**
     * What the turn now in flight was given, by conversation id. A turn that
     * ends well moves the agent's `read_states` over it; one that fails keeps
     * it in `retry_through`, and the turn is done again.
     */
    pendingDeliveries: jsonb("pending_deliveries").$type<Record<string, PendingDelivery>>().notNull().default({}),
    /** `wake_depth` of the message this Run last acted on; what the Run sends is one deeper (docs/DESIGN.md §4.5). */
    wakeDepth: integer("wake_depth").notNull().default(0),
    status: text("status", { enum: RUN_STATUSES }).notNull(),
    // Token usage per Run, to measure the cold-start floor and cross-session cache hits, and what it cost.
    inputNewTokens: tokenCount("input_new_tokens"),
    /**
     * The cache counts. Null when the runtime did not report one. With `input_tokens` null, the Run's daemon could not
     * say: its 0 may mean either, and a count above 0 is one it reported.
     */
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }).default(0),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }).default(0),
    outputTokens: tokenCount("output_tokens"),
    /** All input, cache reads and writes included; null from a daemon that did not send it (`input_new_tokens` and the cache counts then add up to it). */
    inputTokens: bigint("input_tokens", { mode: "number" }),
    /** The root agent's share of the usage by the model the runtime named for it, as a running total (`ModelTokens`). */
    usageByModel: jsonb("usage_by_model").$type<readonly ModelTokens[]>(),
    /** The runtime the Run was started with; null on a Run from before it was kept. */
    runtime: text("runtime"),
    /** The model the Run's runtime last named as its own; null until it has. */
    model: text("model"),
    /** The price list the Run's cost is worked out with (`usage/prices.ts`), fixed when it is created. */
    priceVersion: text("price_version"),
    /**
     * How large the context of `runtime_session_id` was when its last root turn ended, as the runtime reported it,
     * and when that was by the daemon's clock. Null when the runtime did not say, as after a compaction, or the
     * daemon is older: the session is then resumed whatever its size (`resumeDecision`).
     */
    lastContextTokens: integer("last_context_tokens"),
    lastTurnEndedAt: timestamp("last_turn_ended_at", { withTimezone: true }),
    /**
     * How the Run's session began: `resumed` the one its last Run in the conversation had, `fresh` with none to
     * resume, `fresh_cold` instead of one too large to read again, gone cold or woken by `pier wake --every` alone.
     */
    sessionStart: text("session_start", { enum: SESSION_STARTS }),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /**
     * Where in its conversation the turn in flight began: its first delivery showed what came after this.
     * What it read or was given up to here is not part of the turn, nor of doing it again.
     */
    turnFrom: integer("turn_from"),
    /** Why a failed Run failed, as the conversation was told it. */
    failureReason: text("failure_reason"),
    /**
     * Set on a Run that failed with a turn in flight: how far into its conversation that turn had been given.
     * Until the agent's `last_delivered_seq` there reaches it, the turn is to be done again, whatever the agent
     * read meanwhile: a turn that ends well or Pier giving up moves it there. Cleared when the Task the Run
     * was for goes to someone else, or is closed or put on hold or back from that.
     */
    retryThrough: integer("retry_through"),
    /** Set with `retry_through` when the failure counts (runs/failures.ts): the turn is not done again before this. */
    retryAt: timestamp("retry_at", { withTimezone: true }),
  },
  (table) => [
    check("runs_status_check", isOneOf(table.status, RUN_STATUSES)),
    check("runs_session_start_check", sql`${table.sessionStart} IS NULL OR ${isOneOf(table.sessionStart, SESSION_STARTS)}`),
    // An agent has at most one live non-Task Run. `idle` counts: its process is still alive.
    uniqueIndex("uq_active_coordinator_run")
      .on(table.agentId)
      .where(sql`${table.taskId} IS NULL AND ${isOneOf(table.status, ACTIVE_RUN_STATUSES)}`),
    // A Task has at most one live Run. NULL Task ids are distinct, so this also indexes live non-Task Runs for reconciliation.
    uniqueIndex("uq_active_task_run")
      .on(table.taskId)
      .where(isOneOf(table.status, ACTIVE_RUN_STATUSES)),
    index("idx_runs_started_at").on(table.startedAt),
    // Finds the last Run of an agent in a conversation, to resume its session.
    index("idx_runs_agent_conv_recent").on(table.agentId, table.targetConversationId, table.endedAt.desc()),
    // Finds the turns still to be done again.
    index("idx_runs_retry").on(table.agentId).where(sql`${table.retryThrough} IS NOT NULL`),
  ],
);

/**
 * A Run's running total as each of its turns ended, by the turn's number (`turn_seq`): a turn spent what the total grew
 * by from the turn before. A report repeated after a reconnection counts once. A daemon that numbers no turns has none.
 */
export const runTurnUsage = pgTable(
  "run_turn_usage",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    turnSeq: integer("turn_seq").notNull(),
    /** By the daemon's clock when it said, else when the server heard. */
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull(),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull(),
    usageByModel: jsonb("usage_by_model").$type<readonly ModelTokens[]>().notNull().default([]),
  },
  (table) => [primaryKey({ columns: [table.runId, table.turnSeq] })],
);

/**
 * A question a person put to a Run's agent, answered from a throwaway copy of its conversation (T-28). What it
 * spent is kept here and never in the Run's own counts, which the daemon reports as running totals: the next
 * total would hide it. The row's id is the request id the machine answers with, so an answer counts once.
 * Neither the question nor the answer is kept: the answer reaches the person who asked, and nobody else.
 */
export const sideQuestions = pgTable(
  "side_questions",
  {
    id: uuid("id").primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    /** The agent asked, and the machine whose account paid; T-17 counts by these. */
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    askedBy: uuid("asked_by").references(() => actors.id, { onDelete: "set null" }),
    /** The agent's runtime and model when it was asked. */
    runtime: text("runtime"),
    model: text("model"),
    status: text("status", { enum: SIDE_QUESTION_STATUSES }).notNull().default("pending"),
    /** Why a `failed` one got no answer, in the machine's words (`run:side_answer`'s outcome). */
    failure: text("failure"),
    // What the question spent. NULL while not known: the machine has not said, or its runtime could not.
    inputNewTokens: bigint("input_new_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    askedAt: timestamp("asked_at", { withTimezone: true }).notNull().defaultNow(),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (table) => [
    check("side_questions_status_check", isOneOf(table.status, SIDE_QUESTION_STATUSES)),
    check("side_questions_failure_check", sql`${table.failure} IS NULL OR ${isOneOf(table.failure, SIDE_QUESTION_FAILURES)}`),
    index("idx_side_questions_run").on(table.runId),
    // What is still waiting, for the pass that gives up on it.
    index("idx_side_questions_pending").on(table.askedAt).where(sql`${table.status} = 'pending'`),
  ],
);

/**
 * A commitment with a number (`T-42`), someone responsible and a workroom
 * conversation (docs/DESIGN.md §4.2).
 *
 * Its Home, the conversation whose audience it shares, is not a column here:
 * it is the workroom's `parent_conversation_id`, so that one rule decides who
 * sees a conversation, a thread and a workroom.
 */
export const tasks = pgTable(
  "tasks",
  {
    id: id(),
    /** The n in `T-n`. Never reused. */
    taskNumber: bigserial("task_number", { mode: "number" }).notNull().unique(),
    workroomConversationId: uuid("workroom_conversation_id")
      .notNull()
      .unique()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The message the Task came from. */
    originMessageId: uuid("origin_message_id").references(() => messages.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    /** Intent only. "Held up by a dependency" is worked out from `task_dependencies`. */
    status: text("status", { enum: TASK_STATUSES }).notNull().default("todo"),
    waitingOn: text("waiting_on", { enum: TASK_WAITING_ON }),
    waitingNote: text("waiting_note"),
    /** Whom a Task waiting for an answer or approval waits for: a person, or, for an answer, an agent. */
    waitingForId: uuid("waiting_for_id").references(() => actors.id),
    /**
     * The workroom event that asked what the Task waits for now. A new one each time it starts to wait,
     * waits for something or someone else, or is handed on while it waits: an answer must name this one.
     */
    waitingEventId: uuid("waiting_event_id").references((): AnyPgColumn => messages.id, { onDelete: "set null" }),
    /** Who is responsible, across Runs and turns. */
    assigneeId: uuid("assignee_id").references(() => actors.id),
    labels: jsonb("labels").$type<Record<string, string>>().notNull().default({}),
    result: jsonb("result").$type<TaskResult>(),
    /**
     * Its pull requests that were merged, as read from its daemons when it became done (T-108). Not cleared on
     * reopen: they stay its work. A list on the Task rather than a table: it is read with the Task.
     */
    mergedPrs: jsonb("merged_prs").$type<TaskMergedPrDto[]>().notNull().default([]),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => actors.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("tasks_status_check", isOneOf(table.status, TASK_STATUSES)),
    check("tasks_waiting_on_check", sql`${table.waitingOn} IS NULL OR ${isOneOf(table.waitingOn, TASK_WAITING_ON)}`),
    check("tasks_waiting_check", sql`(${table.status} = 'waiting') = (${table.waitingOn} IS NOT NULL)`),
    check("tasks_waiting_for_check", sql`${table.waitingForId} IS NULL OR ${table.waitingOn} IN ('answer', 'approval')`),
    // The default list pages through open Tasks in task-number order.
    index("idx_tasks_open_number").on(table.taskNumber).where(isOneOf(table.status, OPEN_TASK_STATUSES)),
    index("tasks_waiting_for_idx").on(table.waitingForId).where(sql`${table.waitingForId} IS NOT NULL`),
    check(
      "tasks_held_by_assignee_check",
      sql`NOT ${isOneOf(table.status, HELD_TASK_STATUSES)} OR ${table.assigneeId} IS NOT NULL`,
    ),
  ],
);

/**
 * A build of the server that has said in Pier which Tasks' pull requests went live with it (T-110), one row per
 * build: its commit and the time it was built, so a restart of the same image is the same build, while the same
 * commit built again after a rollback is a new one. `tasks` is the batch it found the first time it started, kept
 * so that a start that finds nothing is remembered, a Task done later is not reported as going live then, and a
 * retry after a failure tells the workrooms and the Homes about the same Tasks.
 */
export const releaseAnnouncements = pgTable(
  "release_announcements",
  {
    commit: text("commit").notNull(),
    /** As the manifest writes it. */
    builtAt: text("built_at").notNull(),
    tasks: jsonb("tasks").$type<ReleaseAnnouncementTask[]>().notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.commit, table.builtAt] })],
);

/** A Task some of whose merged pull requests went live with a build. */
export interface ReleaseAnnouncementTask {
  readonly task_id: string;
  readonly prs: readonly number[];
}

/** "This Task needs that one done first." Kept free of cycles by `tasks/dependencies.ts`. */
export const taskDependencies = pgTable(
  "task_dependencies",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    dependsOnTaskId: uuid("depends_on_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.taskId, table.dependsOnTaskId] }),
    check("task_dependencies_not_itself_check", sql`${table.taskId} <> ${table.dependsOnTaskId}`),
    index("idx_task_dependencies_depends_on").on(table.dependsOnTaskId),
  ],
);

/**
 * Where a Task's code is worked on: a git worktree of its own for each
 * repository, on the machine of the runner whose daemon made it
 * (docs/DESIGN.md §4.2). The daemon makes and removes worktrees; this is the
 * server's record of them, so that the Task can say where its work is.
 */
export const taskWorkspaces = pgTable(
  "task_workspaces",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    /** Top-level directory of the repository's main checkout. */
    repoPath: text("repo_path").notNull(),
    path: text("path").notNull(),
    branch: text("branch").notNull(),
    /** The agent whose Run asked for it. */
    madeBy: uuid("made_by")
      .notNull()
      .references(() => actors.id),
    /** Set when the Task was closed and the worktree was left in place, so that it is not asked about again. */
    keptAt: timestamp("kept_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.runnerId, table.repoPath] })],
);

/** Who approved or declined what a Task waited for, and when. */
export const taskDecisions = pgTable(
  "task_decisions",
  {
    id: id(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    decision: text("decision", { enum: TASK_DECISIONS }).notNull(),
    /** What was asked: the Task's waiting note at the time, word for word. */
    request: text("request"),
    /** Who asked: whoever had the Task. */
    requestedBy: uuid("requested_by").references(() => actors.id),
    decidedBy: uuid("decided_by")
      .notNull()
      .references(() => actors.id),
    /** What the person added: a condition, or why not. */
    note: text("note"),
    decidedAt: timestamp("decided_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("task_decisions_decision_check", isOneOf(table.decision, TASK_DECISIONS)),
    index("task_decisions_task_idx").on(table.taskId, table.decidedAt),
  ],
);

/**
 * An agent's plan to come back to a conversation at a later time, once or by a rule (`pier wake`,
 * docs/DESIGN.md §4.5).
 *
 * The one thing Pier keeps about a wake that has not happened yet: nothing in a conversation can say "at
 * 12:10". When the time comes, the server posts an event there and marks the row; from then on the wake is a
 * message like any other, found by the same query as every other message that needs an agent. A wake with a
 * rule is not marked: its `due_at` moves on to the next time the rule names, until it is called off.
 */
export const wakes = pgTable(
  "wakes",
  {
    id: id(),
    /** What people and agents call it: `pier wake cancel 12`. */
    wakeNumber: bigserial("wake_number", { mode: "number" }).notNull().unique(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    reason: text("reason").notNull(),
    /** The rule by which it comes back again and again, such as `day@00:20` (`parseEvery`); NULL for a wake that comes due once. */
    every: text("every"),
    /**
     * `wake_depth` of the event that wakes the agent: one more than that of the Run that set the wake. Every
     * return of a wake with a rule has it too, until a person speaks there; from then on they have 1.
     */
    wakeDepth: integer("wake_depth").notNull(),
    /**
     * The conversation's `last_seq` when the wake was set, or last came due if it has a rule: a person who speaks
     * there afterwards starts the hops over.
     */
    setSeq: bigint("set_seq", { mode: "number" }).notNull(),
    createdAt: createdAt(),
    /** When its event was posted. */
    firedAt: timestamp("fired_at", { withTimezone: true }),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    /** Who called it off; NULL when Pier did, because there was nothing to come back to. */
    canceledBy: uuid("canceled_by").references(() => actors.id, { onDelete: "set null" }),
  },
  (table) => [
    check("wakes_one_end_check", sql`${table.firedAt} IS NULL OR ${table.canceledAt} IS NULL`),
    // What each pass asks for: the wakes still to come whose time has come.
    index("idx_wakes_pending_due")
      .on(table.dueAt)
      .where(sql`${table.firedAt} IS NULL AND ${table.canceledAt} IS NULL`),
    index("idx_wakes_pending_agent")
      .on(table.agentId)
      .where(sql`${table.firedAt} IS NULL AND ${table.canceledAt} IS NULL`),
  ],
);

/**
 * A runtime's account that reached a usage or rate limit (`runs/credentialLimits.ts`), by the `credential_key` its
 * Runs are admitted by. Until `limited_until` no turn of an agent on that account begins; what it has to do waits,
 * and none of it counts as failed. A turn on the account that ends well removes the row.
 */
export const credentialLimits = pgTable("credential_limits", {
  credentialKey: text("credential_key").primaryKey(),
  runnerId: uuid("runner_id")
    .notNull()
    .references(() => runners.id, { onDelete: "cascade" }),
  runtime: text("runtime").notNull(),
  /** The runtime's class for it: `quota` (until a reset) or `rate_limited` (short throttling). */
  failure: text("failure").notNull(),
  /** The runtime's own name for the limit, such as `five_hour`, where it said. */
  limitType: text("limit_type"),
  /** The runtime's words, as the conversation was told them. */
  reason: text("reason").notNull(),
  /** True when `limited_until` is the reset the runtime reported; false when it is Pier's own wait. */
  resetReported: boolean("reset_reported").notNull(),
  limitedUntil: timestamp("limited_until", { withTimezone: true }).notNull(),
  /** Times in a row the limit was reached anew without a turn ending well between: Pier's own wait doubles with each. */
  strikes: integer("strikes").notNull(),
  /** When it was reached this time. */
  since: timestamp("since", { withTimezone: true }).notNull(),
});

/**
 * The last usage a runtime's account on a machine reported (T-19, T-51): shown, with when it was read, to whoever
 * looks at the machine, until someone asks to read it again. Reading starts a process of the runtime's on the
 * machine, so it is never read again on its own, and the last read outlives a restart of the server.
 */
export const runtimeUsageSnapshots = pgTable(
  "runtime_usage_snapshots",
  {
    runnerId: uuid("runner_id")
      .notNull()
      .references(() => runners.id, { onDelete: "cascade" }),
    runtime: text("runtime").notNull(),
    /** The daemon's `runtime:usage`, as it reported it (`RuntimeUsageDto`). */
    usage: jsonb("usage").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull(),
    /** When a limit reset was last spent on the account after this read: the read may show resets no longer held. */
    resetSpentAt: timestamp("reset_spent_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.runnerId, table.runtime] })],
);

/**
 * Who owes whom a response (T-1136; values in `@pier/shared/protocol`'s obligations.ts): a row per actor a message
 * calls on, stored with it (obligations/record.ts) and settled by a response, a handover or the end of what it was for,
 * never by reading; agents' open rows are what Pier hands them (obligations/owed.ts). Settled rows are kept 30 days.
 * `debtor_id`, `task_id` and the Run columns have no foreign key: checking one takes locks out of order (DESIGN.md §6.2).
 */
export const obligations = pgTable(
  "obligations",
  {
    id: id(),
    /** Who owes the response: an agent, or a person asked a question. */
    debtorId: uuid("debtor_id").notNull(),
    /** Where it is owed: for a Task's question or change, its workroom. */
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The Task it is owed for, when it is owed as whoever has the Task or is asked by it. */
    taskId: uuid("task_id"),
    /** The message that calls on the debtor, and its `conv_seq`. */
    causeId: uuid("cause_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    causeSeq: bigint("cause_seq", { mode: "number" }).notNull(),
    kind: text("kind", { enum: OBLIGATION_KINDS }).notNull(),
    reason: text("reason", { enum: OBLIGATION_REASONS }).notNull(),
    /** The cause's `wake_depth`: how many hops of agents waking agents lie between it and a person's message. */
    depth: integer("depth").notNull(),
    createdAt: createdAt(),
    /** For a question: when a turn of the debtor's was first given it, and which Run's; for a turn, when a Run read it (`markRead`), and which. */
    givenAt: timestamp("given_at", { withTimezone: true }),
    givenRunId: uuid("given_run_id"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    settledHow: text("settled_how", { enum: OBLIGATION_SETTLEMENTS }),
    /** The Run whose turn or answer settled it, when one did. */
    settledRunId: uuid("settled_run_id"),
  },
  (table) => [
    check("obligations_kind_check", isOneOf(table.kind, OBLIGATION_KINDS)),
    check("obligations_reason_check", isOneOf(table.reason, OBLIGATION_REASONS)),
    check("obligations_settled_how_check", sql`${table.settledHow} IS NULL OR ${isOneOf(table.settledHow, OBLIGATION_SETTLEMENTS)}`),
    check("obligations_settled_check", sql`(${table.settledAt} IS NULL) = (${table.settledHow} IS NULL)`),
    // A message calls on each actor once: a send replayed with its idempotency key makes no second row.
    unique("uq_obligations_debtor_cause").on(table.debtorId, table.causeId),
    // What is still owed, by whom and where: every pass reads it.
    index("idx_obligations_open").on(table.debtorId, table.conversationId, table.causeSeq).where(sql`${table.settledAt} IS NULL`),
    index("idx_obligations_open_task").on(table.taskId).where(sql`${table.settledAt} IS NULL AND ${table.taskId} IS NOT NULL`),
    index("idx_obligations_cause").on(table.causeId),
    index("idx_obligations_settled").on(table.settledAt).where(sql`${table.settledAt} IS NOT NULL`),
  ],
);

/**
 * One thing that happened to what needs an agent, for an owner to look at (T-18; `@pier/shared/protocol`'s
 * traces.ts says what each step means). Written after the change it tells of took effect, and never read by a
 * decision: what needs an agent is worked out anew each pass. Kept for a week.
 */
export const wakeTraces = pgTable(
  "wake_traces",
  {
    id: id(),
    /** In the order they were recorded: what tells apart records of the same instant. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    step: text("step").notNull(),
    reason: text("reason"),
    agentId: uuid("agent_id").references(() => actors.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "cascade" }),
    deliverySeq: bigint("delivery_seq", { mode: "number" }),
    turnSeq: integer("turn_seq"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    /** Set for what a daemon may report twice, or a request may store twice: the second is not recorded. */
    dedupeKey: text("dedupe_key").unique(),
  },
  (table) => [
    check("wake_traces_step_check", isOneOf(table.step, WAKE_TRACE_STEPS)),
    index("idx_wake_traces_at").on(table.at),
    index("idx_wake_traces_agent").on(table.agentId, table.at),
    index("idx_wake_traces_conversation").on(table.conversationId, table.at),
    index("idx_wake_traces_run").on(table.runId, table.at),
  ],
);

/** The messages a trace answers: one delivery may answer several, and one message lead to several. */
export const wakeTraceSources = pgTable(
  "wake_trace_sources",
  {
    traceId: uuid("trace_id")
      .notNull()
      .references(() => wakeTraces.id, { onDelete: "cascade" }),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
  },
  (table) => [primaryKey({ columns: [table.traceId, table.messageId] }), index("idx_wake_trace_sources_message").on(table.messageId)],
);

/** Who last changed each block of a version, in the order of the blocks (docs/DESIGN.md §4.3). */
export interface BlockBlame {
  /** SHA-1 of the block's own text, without the blank lines after it. */
  readonly sha1: string;
  readonly author_id: string;
  /** The version in which it was last changed. */
  readonly ver: number;
}

/**
 * A Markdown document with a number (`D-12`) that people and agents write
 * together (docs/DESIGN.md §4.3).
 *
 * As for Tasks, its Home is not a column: it is the `parent_conversation_id` of
 * the Doc's conversation, where what happens to the Doc is recorded, so that one
 * rule decides who sees a conversation, a Task and a Doc.
 */
export const docs = pgTable(
  "docs",
  {
    id: id(),
    /** The n in `D-n`. Never reused. */
    docNumber: bigserial("doc_number", { mode: "number" }).notNull().unique(),
    conversationId: uuid("conversation_id")
      .notNull()
      .unique()
      .references(() => conversations.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    status: text("status", { enum: DOC_STATUSES }).notNull().default("working"),
    /** A name to sort Docs by, such as `pier/release`, or null; decides no visibility (docs/DESIGN.md §4.3 item 4). */
    folder: text("folder"),
    settledVersion: integer("settled_version"),
    currentVersion: integer("current_version").notNull().default(1),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => actors.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("docs_status_check", isOneOf(table.status, DOC_STATUSES)),
    check("docs_folder_check", sql`${table.folder} IS NULL OR ${table.folder} ~ '^[^/]+(/[^/]+)*$'`),
  ],
);

/** Every version of a Doc, never changed once written. */
export const docVersions = pgTable(
  "doc_versions",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => docs.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** The version the change was made to. Null for the first. */
    baseVersion: integer("base_version"),
    authorId: uuid("author_id")
      .notNull()
      .references(() => actors.id),
    content: text("content").notNull(),
    blockBlame: jsonb("block_blame").$type<BlockBlame[]>().notNull(),
    summary: text("summary"),
    /** `conv_seq` of the event in the Doc's conversation that records this version. */
    eventSeq: bigint("event_seq", { mode: "number" }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.docId, table.version] })],
);

/** Where a comment points, as written when it was made (docs/DESIGN.md §4.3). */
export interface DocCommentAnchor {
  readonly quote: string;
  /** Up to `DOC_COMMENT_CONTEXT_LENGTH` characters before and after the quote, to tell repeats of it apart later. */
  readonly prefix: string;
  readonly suffix: string;
  readonly heading: string | null;
}

/**
 * Comments on a Doc, in threads: a first comment with an anchor (or none, for
 * the whole Doc) and replies to it. Drafts are their author's until a review
 * publishes them together, under the `conv_seq` of one message.
 */
export const docComments = pgTable(
  "doc_comments",
  {
    id: id(),
    commentNumber: bigserial("comment_number", { mode: "number" }).notNull().unique(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => docs.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    authorId: uuid("author_id")
      .notNull()
      .references(() => actors.id),
    replyToId: uuid("reply_to_id").references((): AnyPgColumn => docComments.id, { onDelete: "cascade" }),
    state: text("state", { enum: ["draft", "published"] }).notNull().default("published"),
    anchor: jsonb("anchor").$type<DocCommentAnchor>(),
    body: text("body").notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => actors.id),
    /** `conv_seq` of the message in the Doc's conversation that published it; null for a draft. */
    eventSeq: bigint("event_seq", { mode: "number" }),
    createdAt: createdAt(),
  },
  (table) => [
    check("doc_comments_state_check", sql`${table.state} IN ('draft', 'published')`),
    check("doc_comments_published_check", sql`(${table.state} = 'published') = (${table.eventSeq} IS NOT NULL)`),
    check("doc_comments_reply_check", sql`${table.replyToId} IS NULL OR ${table.anchor} IS NULL`),
    index("idx_doc_comments_doc").on(table.docId, table.commentNumber),
  ],
);

/**
 * Working draft of a Doc's external public edition (T-68). At most one per Doc.
 * Every save increments `revision` and updates `content_sha256`; approval is
 * bound to both in the same transaction so edits during review cannot slip in.
 */
export const docPublicationDrafts = pgTable(
  "doc_publication_drafts",
  {
    docId: uuid("doc_id")
      .primaryKey()
      .references(() => docs.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull().default(1),
    sourceVersion: integer("source_version").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    byline: text("byline"),
    contentSha256: text("content_sha256").notNull(),
    /** One-time confirmation token rotated on every save, publish, and revoke so delayed retries cannot re-publish. */
    approvalNonce: uuid("approval_nonce").notNull().defaultRandom(),
    /** Non-null after discard so `revision` remains strictly monotonic across discard/recreate while clearing draft content. */
    discardedAt: timestamp("discarded_at", { withTimezone: true }),
    /**
     * Actor IDs whose save-time preflight detected a verbatim excerpt from a private conversation
     * visible to them; every flagged author stays recorded independently so an approving owner
     * (or another collaborator saving their own excerpt and later clearing only theirs) cannot
     * silently drop an earlier author's outstanding private-excerpt block. Each author clears only
     * their own ID by saving a clean revision, or an owner clears all by discarding the draft.
     */
    authorPrivateExcerptBlockedBy: uuid("author_private_excerpt_blocked_by")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => actors.id),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("doc_publication_drafts_revision_check", sql`${table.revision} >= 1`),
    check("doc_publication_drafts_source_version_check", sql`${table.sourceVersion} >= 1`),
    check("doc_publication_drafts_sha256_check", sql`${table.contentSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Immutable approved publication artifact of a Doc (T-68 & D-7 Stage 1).
 * Holds only the reviewed external title, Markdown body and optional public
 * byline: never comments, blame, Home, or attachments. Access grants (public
 * links in T-68, per-observer case grants later in D-7) reference this row
 * independently.
 */
export const docPublications = pgTable(
  "doc_publications",
  {
    id: id(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => docs.id, { onDelete: "cascade" }),
    publicationNumber: integer("publication_number").notNull(),
    sourceVersion: integer("source_version").notNull(),
    draftRevision: integer("draft_revision").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    byline: text("byline"),
    contentSha256: text("content_sha256").notNull(),
    approvedBy: uuid("approved_by")
      .notNull()
      .references(() => actors.id),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique("doc_publications_doc_number_key").on(table.docId, table.publicationNumber),
    check("doc_publications_number_check", sql`${table.publicationNumber} >= 1`),
    check("doc_publications_source_version_check", sql`${table.sourceVersion} >= 1`),
    check("doc_publications_draft_revision_check", sql`${table.draftRevision} >= 1`),
    check("doc_publications_sha256_check", sql`${table.contentSha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Unauthenticated public preview link for a Doc (T-68). A Doc has at most one
 * active link at a time (`revoked_at IS NULL`). Updating while live repoints
 * `publication_id` to a new immutable `doc_publications` row; revoking clears
 * `share_token` and turns the old token into 404 forever.
 */
export const docPublicLinks = pgTable(
  "doc_public_links",
  {
    id: id(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => docs.id, { onDelete: "cascade" }),
    publicationId: uuid("publication_id")
      .notNull()
      .references(() => docPublications.id, { onDelete: "cascade" }),
    /** SHA-256 hex of the random URL token; public GET/HEAD requests look up only this hash. */
    tokenHash: text("token_hash").notNull().unique(),
    /** Active URL token, returned only to human owners so they can copy the live link; cleared on revoke. */
    shareToken: text("share_token"),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => actors.id),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => actors.id),
  },
  (table) => [
    uniqueIndex("uq_doc_public_links_active_doc")
      .on(table.docId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("idx_doc_public_links_publication").on(table.publicationId),
    check("doc_public_links_token_hash_check", sql`${table.tokenHash} ~ '^[0-9a-f]{64}$'`),
    check("doc_public_links_revoked_check", sql`(${table.revokedAt} IS NULL) = (${table.revokedBy} IS NULL)`),
    check("doc_public_links_share_token_check", sql`(${table.revokedAt} IS NULL) = (${table.shareToken} IS NOT NULL)`),
  ],
);

/**
 * Files uploaded to the server (docs/DESIGN.md §3). The bytes are on
 * disk under the data directory, named by their SHA-256; a row never changes.
 * An attachment is seen by whoever sees the conversation it was uploaded to,
 * which may be a thread, a Task's workroom or a Doc's conversation.
 */
export const attachments = pgTable(
  "attachments",
  {
    id: id(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "restrict" }),
    filename: text("filename").notNull(),
    mime: text("mime").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    /** SHA-256 of the bytes, in hex: where they are on disk. */
    storageKey: text("storage_key").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => actors.id),
    createdAt: createdAt(),
    /** A picture's size as shown, read on upload (attachments/preview.ts `pictureSize`); both null when not known. */
    width: integer("width"),
    height: integer("height"),
  },
  (table) => [
    check("attachments_size_check", sql`${table.sizeBytes} >= 0`),
    check("attachments_storage_key_check", sql`${table.storageKey} ~ '^[0-9a-f]{64}$'`),
    check("attachments_dimensions_check", sql`(${table.width} IS NULL AND ${table.height} IS NULL) OR (${table.width} IS NOT NULL AND ${table.height} IS NOT NULL AND ${table.width} > 0 AND ${table.height} > 0)`),
  ],
);

/**
 * Signed-in browsers. The cookie holds a random token; only its SHA-256 is
 * kept, as for API tokens. Signing out deletes the row.
 */
export const webSessions = pgTable(
  "web_sessions",
  {
    id: id(),
    actorId: uuid("actor_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("idx_web_sessions_actor").on(table.actorId)],
);

/**
 * A computer asking to become a runner (`pier daemon login`). It shows its
 * person a code; an owner who enters the code in the web page approves it,
 * which adds the runner; the daemon then trades its secret for the runner's
 * token, once. Only hashes of the code, the secret and the token are kept.
 */
export const runnerPairings = pgTable("runner_pairings", {
  id: id(),
  codeHash: text("code_hash").notNull().unique(),
  secretHash: text("secret_hash").notNull(),
  /** What the computer calls itself, shown to whoever approves it. */
  machine: text("machine").notNull(),
  runnerId: uuid("runner_id").references(() => runners.id, { onDelete: "cascade" }),
  approvedBy: uuid("approved_by").references(() => actors.id, { onDelete: "cascade" }),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  createdAt: createdAt(),
  /** The code is good until then; approving it gives the daemon as long again to collect its token. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/** One VAPID identity per instance, shared by all its server processes. */
export const pushIdentity = pgTable("push_identity", {
  singleton: boolean("singleton").primaryKey().default(true),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
}, (t) => [check("push_identity_singleton", sql`${t.singleton}`)]);

export const pushSubscriptions = pgTable("push_subscriptions", {
  id: id(),
  sessionId: uuid("session_id").notNull().references(() => webSessions.id, { onDelete: "cascade" }),
  installation: uuid("installation").notNull(),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  subject: text("subject").notNull(),
  preview: boolean("preview").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
}, (t) => [unique().on(t.sessionId, t.installation)]);

export const pushDeliveries = pgTable("push_deliveries", {
  eventId: uuid("event_id").notNull().references(() => messages.id, { onDelete: "cascade" }),
  subscriptionId: uuid("subscription_id").notNull().references(() => pushSubscriptions.id, { onDelete: "cascade" }),
  attempts: integer("attempts").notNull().default(0),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.eventId, t.subscriptionId] }), index("idx_push_due").on(t.dueAt), index("idx_push_subscription").on(t.subscriptionId)]);

/**
 * One row per final Web Push result, or per event that found the person no device, kept 30 days (push/outcomes.ts):
 * only the person, the day and the outcome. Rows, not counters, so queuing in a long transaction locks nothing shared.
 */
export const pushOutcomes = pgTable("push_outcomes", {
  id: id(),
  actorId: uuid("actor_id").notNull().references(() => actors.id, { onDelete: "cascade" }),
  day: date("day").notNull().default(sql`(now() AT TIME ZONE 'UTC')::date`),
  outcome: text("outcome", { enum: PUSH_OUTCOMES }).notNull(),
}, (t) => [
  index("idx_push_outcomes_actor_day").on(t.actorId, t.day),
  index("idx_push_outcomes_day").on(t.day),
  check("push_outcomes_outcome_check", isOneOf(t.outcome, PUSH_OUTCOMES)),
]);

/** Minute budgets survive restarts and cover every server sharing this database. */
export const pushRateLimits = pgTable("push_rate_limits", {
  actorId: uuid("actor_id").notNull().references(() => actors.id, { onDelete: "cascade" }),
  direction: text("direction").$type<"send" | "receive">().notNull(),
  minute: timestamp("minute", { withTimezone: true }).notNull(),
  used: integer("used").notNull(),
}, (t) => [primaryKey({ columns: [t.actorId, t.direction] })]);

/**
 * What the owner let an agent call of a remote MCP server the Pier server calls for it (docs/DESIGN.md §4.5, item 7).
 * Written only once an approved request is carried out, and never deleted: revoking sets `revoked_at`. When it runs
 * out is worked out from `granted_at` (protocol `mcpGrantExpiry`).
 */
export const mcpGrants = pgTable(
  "mcp_grants",
  {
    id: id(),
    connection: text("connection", { enum: MCP_CONNECTIONS }).notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    /**
     * The Task it holds in; NULL for one that holds wherever the agent works. Deleting the Task deletes its grants: set
     * to NULL instead, a grant for one Task would become one for everywhere.
     */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    /** The upstream account it was approved for: a call is refused once the server holds another. */
    organization: text("organization").notNull(),
    project: text("project").notNull(),
    /** SHA-256 of the credential the server held then, in hex. Never the credential. */
    credentialFingerprint: text("credential_fingerprint").notNull(),
    tools: jsonb("tools").$type<string[]>().notNull(),
    /** The owner's approval that it was carried out for. */
    decisionId: uuid("decision_id")
      .notNull()
      .references(() => taskDecisions.id, { onDelete: "cascade" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBecause: text("revoked_because", { enum: MCP_GRANT_REVOCATIONS }),
    revokedBy: uuid("revoked_by").references(() => actors.id, { onDelete: "set null" }),
  },
  (table) => [
    check("mcp_grants_connection_check", isOneOf(table.connection, MCP_CONNECTIONS)),
    check("mcp_grants_revoked_because_check", sql`${table.revokedBecause} IS NULL OR ${isOneOf(table.revokedBecause, MCP_GRANT_REVOCATIONS)}`),
    check("mcp_grants_revoked_check", sql`(${table.revokedAt} IS NULL) = (${table.revokedBecause} IS NULL)`),
    // At most one that is not revoked: per agent and connection for everywhere, and per Task besides.
    uniqueIndex("uq_mcp_grants_agent_wide")
      .on(table.agentId, table.connection)
      .where(sql`${table.taskId} IS NULL AND ${table.revokedAt} IS NULL`),
    uniqueIndex("uq_mcp_grants_task")
      .on(table.taskId, table.agentId, table.connection)
      .where(sql`${table.taskId} IS NOT NULL AND ${table.revokedAt} IS NULL`),
    index("idx_mcp_grants_agent").on(table.agentId, table.connection, table.grantedAt),
  ],
);

/**
 * Every tool call an agent made through the Pier server, let through or refused: who, in which Run and conversation,
 * which tool, under which grant. Never the arguments, the answer or the credential.
 */
export const mcpCalls = pgTable(
  "mcp_calls",
  {
    id: id(),
    calledAt: timestamp("called_at", { withTimezone: true }).notNull().defaultNow(),
    connection: text("connection", { enum: MCP_CONNECTIONS }).notNull(),
    tool: text("tool").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** Where the Run worked: who sees this conversation may read the call. */
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The Run's Task; NULL for a Run that was not a Task's. */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "set null" }),
    /** The grant it was let through under; NULL when it was refused. */
    grantId: uuid("grant_id").references(() => mcpGrants.id, { onDelete: "set null" }),
    refused: text("refused", { enum: MCP_CALL_REFUSALS }),
  },
  (table) => [
    check("mcp_calls_connection_check", isOneOf(table.connection, MCP_CONNECTIONS)),
    check("mcp_calls_refused_check", sql`${table.refused} IS NULL OR ${isOneOf(table.refused, MCP_CALL_REFUSALS)}`),
    index("idx_mcp_calls_conversation").on(table.conversationId, table.calledAt),
    index("idx_mcp_calls_agent").on(table.agentId, table.calledAt),
  ],
);

// The presence of this row requires the matching external key, even before the first push.
export const sharedStorage = pgTable("shared_storage", {
  singleton: boolean("singleton").primaryKey().default(true),
  keyDigest: text("key_digest").notNull(),
}, (t) => [check("shared_storage_singleton", sql`${t.singleton}`)]);

export const memoryBundles = pgTable("memory_bundles", {
  agentId: uuid("agent_id").primaryKey().references(() => actors.id),
  bundle: customType<{ data: Buffer }>({ dataType: () => "bytea" })("bundle").notNull(),
});

/**
 * Which server process is the primary when several serve one database (ha/, T-849). Unused by a single process.
 * One row: `term` goes up by one at each election and is its key, so an election's update conflicts with the
 * `FOR KEY SHARE` every fenced write takes on the row (ha/writeFence.ts), while a renewal, which changes only
 * `expires_at`, does not. `url` is where the others forward requests; it is not an identity.
 */
export const serverLeader = pgTable("server_leader", {
  term: bigint("term", { mode: "number" }).primaryKey(),
  url: text("url").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
}, () => [uniqueIndex("server_leader_one_row").on(sql`(true)`)]);

/**
 * The secret of the GitHub App whose webhook rings the pull-request watch (github/webhookKeys.ts, T-887), when the
 * owner made it on the Manage page rather than in `PIER_GITHUB_WEBHOOK_SECRET`, which wins over it. One row at most.
 * The secret is in the database, so backups contain it: all it can do is bring a round of the watch forward
 * (docs/DESIGN.md §1.1). `id` is new with each secret, so what is known of deliveries belongs to one secret only.
 */
export const githubWebhookSecret = pgTable("github_webhook_secret", {
  singleton: boolean("singleton").primaryKey().default(true),
  id: uuid("id").notNull().defaultRandom(),
  secret: text("secret").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [check("github_webhook_secret_singleton", sql`${t.singleton}`)]);

/**
 * An identity-free multi-model discussion (`discuss`) or Task review (`review`) request (T-1229). Settled at most
 * once (`status = 'running'` -> terminal) into a single `by_server` event card (`settled_message_id`), while each
 * invited runtime's execution and late token accounting live in `panel_runs`.
 */
export const panels = pgTable(
  "panels",
  {
    id: id(),
    kind: text("kind", { enum: PANEL_KINDS }).notNull(),
    trigger: text("trigger", { enum: PANEL_TRIGGERS }).notNull().default("manual"),
    status: text("status", { enum: PANEL_STATUSES }).notNull().default("running"),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** Present if and only if `kind = 'review'`. */
    taskId: uuid("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => actors.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key"),
    /** `wake_depth` of the settled workroom card (`0` for a person's request, `callerRun.wakeDepth + 1` for an agent's). */
    wakeDepth: integer("wake_depth").notNull().default(0),
    subjectKind: text("subject_kind", { enum: PANEL_SUBJECT_KINDS }).notNull(),
    subject: jsonb("subject").$type<PanelSubjectDto>().notNull(),
    sourceMessageId: uuid("source_message_id").references(() => messages.id, { onDelete: "set null" }),
    sourceDocId: uuid("source_doc_id").references(() => docs.id, { onDelete: "set null" }),
    sourceDocVersion: integer("source_doc_version"),
    /** Normalized cross-machine repository key (`owner/name` from remote, else canonical path) for code reviews. */
    repoKey: text("repo_key"),
    repoPath: text("repo_path"),
    baseRef: text("base_ref"),
    baseCommit: text("base_commit"),
    headCommit: text("head_commit"),
    prNumber: integer("pr_number"),
    carriedFindings: jsonb("carried_findings").$type<PanelFindingDto[]>().notNull().default([]),
    openFindings: jsonb("open_findings").$type<PanelFindingDto[]>(),
    resolvedFindings: jsonb("resolved_findings").$type<PanelFindingDto[]>(),
    verdict: text("verdict", { enum: PANEL_VERDICTS }),
    createdAt: createdAt(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    settledMessageId: uuid("settled_message_id").references(() => messages.id, { onDelete: "set null" }),
    notWoken: jsonb("not_woken").$type<NotWoken>(),
  },
  (table) => [
    check("panels_kind_check", isOneOf(table.kind, PANEL_KINDS)),
    check("panels_trigger_check", isOneOf(table.trigger, PANEL_TRIGGERS)),
    check("panels_status_check", isOneOf(table.status, PANEL_STATUSES)),
    check("panels_subject_kind_check", isOneOf(table.subjectKind, PANEL_SUBJECT_KINDS)),
    check("panels_verdict_check", sql`${table.verdict} IS NULL OR ${isOneOf(table.verdict, PANEL_VERDICTS)}`),
    check("panels_task_kind_check", sql`(${table.kind} = 'review') = (${table.taskId} IS NOT NULL)`),
    check("panels_settled_check", sql`(${table.status} = 'running') = (${table.settledAt} IS NULL)`),
    uniqueIndex("uq_running_task_panel")
      .on(table.taskId)
      .where(sql`${table.taskId} IS NOT NULL AND ${table.status} = 'running'`),
    uniqueIndex("uq_running_discuss_panel")
      .on(table.conversationId)
      .where(sql`${table.kind} = 'discuss' AND ${table.status} = 'running'`),
    uniqueIndex("uq_panels_idempotency")
      .on(table.requestedBy, table.conversationId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    uniqueIndex("uq_auto_pr_review_panel")
      .on(table.taskId, table.repoKey, table.baseCommit, table.headCommit)
      .where(sql`${table.trigger} = 'pr'`),
    index("idx_panels_running_deadline")
      .on(table.deadlineAt)
      .where(sql`${table.status} = 'running'`),
    index("idx_panels_task_settled").on(table.taskId, table.settledAt),
  ],
);

/**
 * One invited runtime's isolated execution within a `panels` request (T-1229). NULL token counts mean the runtime has
 * not reported its spending yet, allowing late `panel:answer` frames after timeout or cancellation to record usage once.
 */
export const panelRuns = pgTable(
  "panel_runs",
  {
    id: id(),
    panelId: uuid("panel_id")
      .notNull()
      .references(() => panels.id, { onDelete: "cascade" }),
    /** NULL when `status = 'unavailable'` and no connected machine could run this runtime. */
    runnerId: uuid("runner_id").references(() => runners.id, { onDelete: "set null" }),
    /** Invitation order (`0, 1, ...`) so model rows render deterministically. */
    ordinal: integer("ordinal").notNull().default(0),
    runtime: text("runtime").notNull(),
    model: text("model"),
    priceVersion: text("price_version"),
    status: text("status", { enum: PANEL_RUN_STATUSES }).notNull(),
    position: text("position"),
    flipCondition: text("flip_condition"),
    body: text("body"),
    failureReason: text("failure_reason"),
    inputNewTokens: bigint("input_new_tokens", { mode: "number" }),
    cacheReadTokens: bigint("cache_read_tokens", { mode: "number" }),
    cacheWriteTokens: bigint("cache_write_tokens", { mode: "number" }),
    outputTokens: bigint("output_tokens", { mode: "number" }),
    inputTokens: bigint("input_tokens", { mode: "number" }),
    usageByModel: jsonb("usage_by_model").$type<readonly ModelTokens[]>(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    activitySummary: text("activity_summary"),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }),
  },
  (table) => [
    check("panel_runs_status_check", isOneOf(table.status, PANEL_RUN_STATUSES)),
    index("idx_panel_runs_panel").on(table.panelId, table.ordinal),
    index("idx_panel_runs_running_runner")
      .on(table.runnerId)
      .where(sql`${table.status} = 'running'`),
    index("idx_panel_runs_started_at").on(table.startedAt),
  ],
);
