/** The lists, patterns and header names every Pier package shares: kinds of actors, conversations and messages, and the states of a Run. */

export const ACTOR_KINDS = ["human", "agent"] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

export const ACTOR_ROLES = ["owner", "admin", "member"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

export const RUNNER_KINDS = ["local_daemon", "e2b", "cf_sandbox"] as const;

export const CONVERSATION_KINDS = ["channel", "private", "dm", "thread", "task", "doc"] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export const CONVERSATION_MEMBER_ROLES = ["admin", "member"] as const;

/** What a read cursor points at. Docs join in Step 3; the table is shared from the start. */
export const READ_TARGET_KINDS = ["conv", "doc"] as const;

export const MESSAGE_KINDS = ["chat", "event", "projection"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const RUN_STATUSES = ["starting", "running", "idle", "stopped", "failed", "fenced"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/**
 * Statuses in which a Run's runtime process is alive. An `idle` Run is waiting
 * for its next delivery and still holds its slot: the unique indexes that allow
 * one non-Task Run per agent and one Run per Task cover exactly these statuses.
 */
export const ACTIVE_RUN_STATUSES = ["starting", "running", "idle"] as const satisfies readonly RunStatus[];
export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUSES)[number];

/**
 * Statuses in which a Run is in a turn, or starting one, and holds a concurrency
 * slot on its machine. An `idle` Run's process is alive between turns, so it
 * holds no slot.
 */
export const AT_WORK_RUN_STATUSES = ["starting", "running"] as const satisfies readonly ActiveRunStatus[];
export type AtWorkRunStatus = (typeof AT_WORK_RUN_STATUSES)[number];
export const isRunAtWork = (status: RunStatus): status is AtWorkRunStatus =>
  status === "starting" || status === "running";

/**
 * How long a Task stays quiet (`TaskDto.quiet_since`) before Pier checks in on its agent (T-1012), and how often the
 * server looks for such Tasks. Until then no page says nobody is on it (`ball.ts`, T-1021).
 */
export const CHECK_IN_AFTER_MS = 30 * 60_000;
export const CHECK_IN_LOOK_EVERY_MS = 60_000;

/** Ids of actors, conversations, messages and Runs. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Actor handles: what follows `@` in a mention. The server's CHECK constraint uses the same pattern. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A sanity bound, not a delivery budget: inline delivery to agents has its own, smaller limits. */
export const MAX_MESSAGE_CONTENT_LENGTH = 100_000;
/** Most a frame between a daemon and the server may be, in bytes of its JSON: a larger one closes the connection. */
export const DAEMON_FRAME_MAX_BYTES = 1_000_000;

/**
 * Freshness cursors a client sends with a write (docs/DESIGN.md §4.1). The daemon's
 * loopback proxy sets them for a Run; without them the server falls back to the
 * sender's read cursor.
 */
export const SEEN_UP_TO_SEQ_HEADER = "x-pier-seen-seq";
export const SEEN_MESSAGE_IDS_HEADER = "x-pier-seen-msg-ids";
/** How many ids `x-pier-seen-msg-ids` may carry. A client holding more drops the oldest, which only makes the gate stricter. */
export const MAX_SEEN_MESSAGE_IDS = 500;
/**
 * Sent by the same proxy with a write to a thread under a channel's message: the Run has seen every message of the
 * channel from this number to the one the thread hangs from. Left out when it has not seen that one.
 */
export const SEEN_PARENT_FROM_SEQ_HEADER = "x-pier-seen-parent-from-seq";

/**
 * Sent by the same proxy with a read of messages: when it passed the read on, by the daemon's clock, as an ISO instant.
 * The daemon dates the end of a turn by the same clock, so the server tells whether a Run read a message before its
 * turn ended without comparing the clocks of two machines (obligations/settle.ts, T-1136).
 */
export const READ_AT_HEADER = "x-pier-read-at";

/**
 * Names the Run a request is made for. Sent only by a daemon, with its runner
 * token: the request then acts as that Run's agent, for as long as the Run is live.
 */
export const RUN_ID_HEADER = "x-pier-run-id";
/**
 * The file in a Run's own directory (`PIER_STATE_DIR`) that holds the Run's key to the daemon's proxy, as the one line of a
 * request's header, `Authorization: Bearer <key>`: `pier` reads it, and `curl -H "@$PIER_STATE_DIR/authorization"` sends it.
 */
export const RUN_AUTHORIZATION_FILE = "authorization";

/**
 * Where the server serves an agent's memory as a git repository (docs/DESIGN.md §4.4):
 * `git clone <server>/git/memory/<handle>.git`, with an API token as the password.
 */
export const memoryRepositoryPath = (agentHandle: string): string => `/git/memory/${agentHandle}.git`;
