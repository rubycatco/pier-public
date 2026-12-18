/**
 * Tasks: commitments with a number (`T-42`), a state, dependencies and a
 * workroom conversation (docs/DESIGN.md §4.2).
 */

import type { ActorKind, ApiErrorResponse, ConversationDto, WakeWaitReason } from "./index.ts";
import type { McpConnectionName } from "./mcp.ts";
import type { NotWoken } from "./wakes.ts";

/**
 * What is stored about how far a Task is. Only intent is stored: whether a
 * Task is held up by another one is worked out from its dependencies, and
 * whether an agent is at work on it right now from its Runs.
 *
 * - `backlog`: not to be picked up yet.
 * - `todo`: may be picked up.
 * - `in_progress`: its assignee is on it.
 * - `waiting`: its assignee keeps it, and waits for what `waiting_on` names.
 * - `done`, `canceled`: closed.
 */
export const TASK_STATUSES = ["backlog", "todo", "in_progress", "waiting", "done", "canceled"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Statuses of a Task that is not closed. */
export const OPEN_TASK_STATUSES = ["backlog", "todo", "in_progress", "waiting"] as const satisfies readonly TaskStatus[];

/** Statuses in which a Task has someone responsible for it. */
export const HELD_TASK_STATUSES = ["in_progress", "waiting"] as const satisfies readonly TaskStatus[];

/**
 * What a waiting Task waits for: an answer to a question, from a person or
 * another agent; a person's approval; or something outside Pier such as a CI run.
 */
export const TASK_WAITING_ON = ["answer", "approval", "external"] as const;
export type TaskWaitingOn = (typeof TASK_WAITING_ON)[number];

/** Which status may follow which. Staying in a status is always allowed. */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ["todo", "canceled"],
  todo: ["backlog", "in_progress", "canceled"],
  in_progress: ["todo", "waiting", "done", "canceled"],
  waiting: ["todo", "in_progress", "done", "canceled"],
  // Reopening.
  done: ["todo"],
  canceled: ["todo"],
};

/** `T-42`, in either case. */
export const TASK_REF_PATTERN = /^T-([1-9]\d{0,14})$/i;

export const taskRef = (number: number): string => `T-${number}`;

/** The number in `T-42`, or undefined when the text is not a Task reference. */
export function taskNumberOf(text: string): number | undefined {
  const digits = TASK_REF_PATTERN.exec(text)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

export const MAX_TASK_TITLE_LENGTH = 300;
export const MAX_TASK_NOTE_LENGTH = 2_000;
export const MAX_TASK_RESULT_LENGTH = 20_000;
/** How many origin message ids or Task references `GET /api/tasks` takes in one request. */
export const MAX_ORIGIN_MESSAGES_QUERIED = 100;
export const MAX_TASK_REFS_QUERIED = 100;
export const MAX_TASK_DEPENDENCIES = 50;
export const MAX_TASK_LABELS = 20;
/** Label names: what `--label name=value` takes before the `=`. */
export const TASK_LABEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
export const MAX_TASK_LABEL_VALUE_LENGTH = 100;

/**
 * The last line of what a Task that waits for a person says where it was asked
 * for: where to answer. The server writes it and the page tells it from the
 * question above it, so both take it from here.
 */
export const whereToAnswer = (ref: string): string => `Its conversation is ${ref}.`;

/** The conclusion of a closed Task. More fields may join `summary`. */
export interface TaskResult {
  readonly summary: string;
}

/** Another Task, as one Task's list of dependencies shows it. */
export interface TaskLinkDto {
  readonly ref: string;
  /** Null when the caller cannot see that Task. */
  readonly title: string | null;
  readonly status: TaskStatus;
}

/** A git worktree made for a Task, on the machine that runs the Task's sessions. */
export interface TaskWorkspaceDto {
  /** Top-level directory of the repository's main checkout. */
  readonly repo_path: string;
  /** Where the worktree is. */
  readonly path: string;
  /** The branch checked out there, `pier/T-42`. It outlives the worktree. */
  readonly branch: string;
}

/**
 * The label that names the repository a Task's new session starts in, such as `repo=voyager`. The daemon running
 * the session knows a repository by that name only if its owner listed it on that machine (docs/manual/task-workspace.md).
 */
export const TASK_REPO_LABEL = "repo";

/** The branch a Task's worktrees are on. */
export const taskBranch = (ref: string): string => `pier/${ref.toUpperCase()}`;

/** What a person may answer a Task that waits for their approval. */
export const TASK_DECISIONS = ["approved", "declined"] as const;
export type TaskDecision = (typeof TASK_DECISIONS)[number];

/**
 * What follows the owner's words when they answer a request for approval instead of approving or declining it, to talk
 * it over first (T-695): `answered: <words>` and then this, naming the request, so whoever is woken reads that nothing
 * was approved. Not a decision: no `task_decisions` row, and nothing an approval would have done is done.
 */
const DISCUSS_MARK = "\n\nNot approved: the owner wants to discuss ";
const DISCUSS_LINE = /^the owner wants to discuss (T-\d+(?::\d+)?) first(?: \("(?:[^"\\]|\\.)*"\))?\. Reply here, and ask for approval again if it is still needed\.$/;

/** The line that marks an answer to a request for approval: `request` is its event, such as `T-12:5`. */
export function discussLine(request: string, excerpt: string): string {
  const quoted = excerpt === "" ? "" : ` (${JSON.stringify(excerpt)})`;
  return `${DISCUSS_MARK}${request} first${quoted}. Reply here, and ask for approval again if it is still needed.`;
}

/** An answer's own words and the request it discusses, when it answers a request for approval; else undefined. */
export function readDiscussed(answer: string): { readonly words: string; readonly request: string } | undefined {
  const at = answer.lastIndexOf(DISCUSS_MARK);
  if (at < 0) return undefined;
  const line = DISCUSS_LINE.exec(answer.slice(at + "\n\nNot approved: ".length));
  return line === null ? undefined : { words: answer.slice(0, at), request: line[1]! };
}

/**
 * A ready answer offered with what a Task waits for: whoever is asked chooses it with one tap, or writes
 * their own. Kept on the workroom event that asked, so it belongs to that one question.
 */
export interface TaskWaitingOption {
  /** What it says, and what the answer is when it is chosen: word for word. */
  readonly text: string;
  /**
   * Only with an approval, and then always: what choosing it decides. Its text goes with the decision as its note.
   * Without it, choosing it answers with its text.
   */
  readonly decision?: TaskDecision | undefined;
  /** Only with an answer: a line under the option saying what choosing it means. */
  readonly detail?: string | undefined;
}

/**
 * One of the questions a card asks at once with an answer (T-473): whoever is asked taps an option of each, or
 * writes their own, and sends them together. Kept on the workroom event that asked, like the options of one question.
 */
export interface TaskWaitingQuestion {
  /** The question, as the one answering reads it. */
  readonly text: string;
  /** Markdown to review before choosing. The answer repeats only the question text. */
  readonly detail?: string | undefined;
  /** Any number of its options may be chosen; otherwise one. */
  readonly multi?: true | undefined;
  /** In the order given; none decides anything. */
  readonly options: readonly TaskWaitingOption[];
}

/**
 * What an admin agent may ask an owner to approve, for the server to do once approved (docs/DESIGN.md §4.5, item 6):
 * make an agent; change an agent's model, effort or runner; pause a runner, or lift its pause. Two kinds are not an
 * admin agent's: the agent that has the Task asks them from the Task's own Run: `grant_mcp`, for itself (`mcp.ts`),
 * and `publish_docs`, to publish the public preview drafts of some Docs as they are when asked (§4.6).
 */
export const TASK_WAITING_ACTION_KINDS = ["create_agent", "update_agent", "pause_runner", "resume_runner", "grant_mcp", "publish_docs"] as const;
export type TaskWaitingActionKind = (typeof TASK_WAITING_ACTION_KINDS)[number];

/**
 * An admin agent's request, given with `status: waiting` and `waiting_on: approval` (`UpdateTaskBody.waiting_action`).
 * The server fixes every value as it is asked (the runner and channels a new agent gets, what an agent has now, which
 * Runs a move ends) and writes them out as the request's note: approving it approves those values, and only an owner
 * approves. Asked again with other values, it is a new request, and approving the old one is refused.
 */
export type TaskWaitingActionRequest =
  | {
      readonly kind: "create_agent";
      readonly handle: string;
      readonly runtime: string;
      readonly model?: string | undefined;
      readonly effort?: string | undefined;
      /** By name; may be left out when there is only one. */
      readonly runner?: string | undefined;
      /** Public channels by name; left out: `#general`, when there is one. */
      readonly channels?: readonly string[] | undefined;
    }
  | {
      readonly kind: "update_agent";
      readonly handle: string;
      /** null leaves it to the runtime. */
      readonly model?: string | null | undefined;
      /** null leaves it to the runtime. */
      readonly effort?: string | null | undefined;
      /** By name: moves the agent there. */
      readonly runner?: string | undefined;
      /** Renames the agent; its old handle still names it. */ readonly new_handle?: string | undefined;
    }
  | { readonly kind: "pause_runner"; readonly runner: string; readonly reason?: string | undefined }
  | { readonly kind: "resume_runner"; readonly runner: string }
  | {
      /** Let the asking agent call these tools of a connection: in this Task, or with `for_agent` wherever it works. */
      readonly kind: "grant_mcp";
      readonly connection: McpConnectionName;
      readonly tools: readonly string[];
      readonly for_agent?: boolean | undefined;
    }
  | {
      /** Publish these Docs' saved public preview drafts (`D-12`), all or none, at most `MAX_PUBLISH_DOCS`. */
      readonly kind: "publish_docs";
      readonly docs: readonly string[];
    };

/** A `publish_docs` request names at most this many Docs. */
export const MAX_PUBLISH_DOCS = 20;

/** What approving the request a Task waits for has the server do, when it does anything: its note says it in full. */
export interface TaskWaitingActionDto {
  readonly kind: TaskWaitingActionKind;
}

/** At most this many options with an answer; an approval has one to approve and one to decline at most. */
export const MAX_TASK_WAITING_OPTIONS = 6;
export const MAX_TASK_WAITING_OPTION_LENGTH = 80;
/** Longest `waiting_urgent`: one line saying what waiting costs, or by when (T-699). */
export const MAX_TASK_WAITING_URGENT_LENGTH = 200;
export const MAX_TASK_WAITING_OPTION_DETAIL_LENGTH = 200;
/** A card asks this many questions at most, each with at least two options and at most `MAX_TASK_WAITING_OPTIONS`. */
export const MAX_TASK_WAITING_QUESTIONS = 4;
export const MIN_TASK_WAITING_QUESTION_OPTIONS = 2;
export const MAX_TASK_WAITING_QUESTION_LENGTH = 200;

/** A person's approval, or refusal, of what a Task waited for. */
export interface TaskDecisionDto {
  readonly decision: TaskDecision;
  /** What was asked, word for word as the Task's waiting note had it. */
  readonly request: string | null;
  /** Handle of who asked: whoever had the Task. */
  readonly requested_by: string | null;
  /** Handle of who decided. */
  readonly decided_by: string;
  readonly decided_at: string;
  /** What they added: a condition, or why not. */
  readonly note: string | null;
}

/** A Run at work in a Task's workroom right now. */
export interface TaskActiveRunDto {
  readonly id: string;
  readonly agent_handle: string;
  readonly status: "starting" | "running";
  readonly activity: string | null;
  readonly last_activity_at: string | null;
  readonly started_at: string;
}

/** Something in a Task's workroom needs an agent, and it got no Run in the server's last pass. */
export interface TaskQueuedWakeDto {
  readonly agent_handle: string;
  readonly reason: WakeWaitReason;
  /** When the oldest message that needs the agent there was sent. */
  readonly since: string;
  /** For `backoff`: when the agent is tried again. */
  readonly until: string | null;
}

export interface TaskDto {
  readonly id: string;
  /** `T-42`. Also the target that addresses the Task's workroom: `pier read T-42`. */
  readonly ref: string;
  readonly title: string;
  readonly status: TaskStatus;
  /** Set exactly when the status is `waiting`. */
  readonly waiting_on: TaskWaitingOn | null;
  readonly waiting_note: string | null;
  /** Handle of whom a Task waiting for an answer or approval waits for; otherwise null. */
  readonly waiting_for: string | null;
  /** Whether `waiting_for` is a person or an agent. Only an answer is ever asked of an agent. */
  readonly waiting_for_kind: ActorKind | null;
  /**
   * The workroom event that asked what the Task waits for now. Each time it starts to wait, or waits
   * for something else or someone else, this changes: an answer names the one it answers.
   */
  readonly waiting_event_id: string | null;
  /** When that was asked. */
  readonly waiting_since: string | null;
  /**
   * Until when the person it waits on put this question off (T-687, "Later"): they know of it and will look then, or
   * sooner if asked anew. Null when not put off; absent from older servers.
   */
  readonly waiting_later_until?: string | null | undefined;
  /**
   * Handle of who asked what the Task waits for now (the sender of `waiting_event_id`); null when not
   * waiting, and absent from older servers.
   */
  readonly waiting_by?: string | null | undefined;
  /**
   * Ready answers offered with what the Task waits for now, in the order given: empty when none were,
   * and absent from older servers.
   */
  readonly waiting_options?: readonly TaskWaitingOption[] | undefined;
  /**
   * The questions asked at once with the answer it waits for now, in the order given: empty when it asks none (one
   * question, maybe with `waiting_options`), and absent from older servers.
   */
  readonly waiting_questions?: readonly TaskWaitingQuestion[] | undefined;
  /**
   * What approving the request it waits for has the server do (an admin agent's request; only an owner approves it,
   * and only on what it saw: `waiting_event_id`). Null when approving does nothing but record the decision; absent
   * from older servers.
   */
  readonly waiting_action?: TaskWaitingActionDto | null | undefined;
  /**
   * Why the answer or approval it waits for now is urgent, as the asking agent put it: what handling it later costs, or
   * by when. Null when it was asked as an ordinary request or the Task does not wait; absent from older servers (T-699).
   */
  readonly waiting_urgent?: string | null | undefined;
  /** Who approved or declined what the Task waited for, oldest first. */
  readonly decisions: readonly TaskDecisionDto[];
  /** Handle of who is responsible for the Task. */
  readonly assignee: string | null;
  /** Handle of who created it. */
  readonly created_by: string;
  /**
   * The conversation whose audience is the Task's audience: whoever sees it
   * sees the Task and its workroom. Null for a Task everyone sees.
   */
  readonly home: ConversationDto | null;
  readonly workroom_conversation_id: string;
  /** The message the Task came from. */
  readonly origin_message_id: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly result: TaskResult | null;
  /** Ascending by number. */
  readonly depends_on: readonly TaskLinkDto[];
  /** A Task it depends on is not done and holds it up (`heldUpBy`: never closed or waiting). Derived on read, never stored. */
  readonly blocked: boolean;
  /** Where its code is worked on, one worktree per repository. */
  readonly workspaces: readonly TaskWorkspaceDto[];
  /**
   * Its pull requests found merged when it became done, by repository and number; kept when it is reopened and added
   * to when it is done again. Empty for a Task done without any, or before they were recorded; absent from
   * older servers.
   */
  readonly merged_prs?: readonly TaskMergedPrDto[] | undefined;
  /** Each PR last reported open has its owner/repo#number and most recent workroom event time. Older servers omit this. */
  readonly watched_prs?: readonly { readonly pr: string; readonly last_event_at: string }[] | undefined;
  /** A Run at work in the Task's workroom right now, when there is one; absent from older servers. */
  readonly active_run?: TaskActiveRunDto | null | undefined;
  /** Its workroom needs an agent that has no Run there yet, and why; absent from older servers. */
  readonly queued_wake?: TaskQueuedWakeDto | null | undefined;
  /**
   * When its agent's last Run on it ended its last turn (T-1021); Pier checks in `CHECK_IN_AFTER_MS` later if nothing
   * else brings the agent back (server's tasks/checkIn.ts). Null with no such Run, one at work, or one stopped or failed
   * in a turn, as no check-in comes then. Absent from older servers.
   */
  readonly quiet_since?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

/** `POST /api/tasks` */
export interface CreateTaskBody {
  readonly title: string;
  /**
   * Target of the Home conversation, such as `#backend`; null for a Task everyone sees. Left out, the Home is where
   * `from_message` or `from_doc` is; or else, when a Run makes the Task, the Home of the conversation the Run is in;
   * or else none.
   */
  readonly home?: string | null | undefined;
  /** The message the Task comes from: the conversation it is in, and its number there. */
  readonly from_message?: { readonly target: string; readonly seq: number } | undefined;
  /** The Doc it comes from, not with `from_message`: its Home and `outcome`; `quote` appends ` (T-n)` (server's tasks/fromDoc.ts). */
  readonly from_doc?: { readonly doc: string; readonly quote?: string | undefined } | undefined;
  /** References of the Tasks that must be done first. */
  readonly depends_on?: readonly string[] | undefined;
  /** Handle of who is responsible. */
  readonly assignee?: string | undefined;
  /** Start in `backlog` instead of `todo`. */
  readonly backlog?: boolean | undefined;
  /** Null leaves one out, as `outcome`, which a Task's session otherwise passes on (server's `inheritOutcome.ts`). */
  readonly labels?: Readonly<Record<string, string | null>> | undefined;
  /**
   * What whoever takes the Task needs to know beyond its title: said in the workroom as the maker's message,
   * in the same transaction as the Task is made, so the Task's session is given it with the Task.
   */
  readonly brief?: string | undefined;
}

/** `PATCH /api/tasks/:ref`. Fields that are left out stay as they are. */
export interface UpdateTaskBody {
  readonly title?: string | undefined;
  readonly status?: TaskStatus | undefined;
  /** Required when the status becomes `waiting`. */
  readonly waiting_on?: TaskWaitingOn | undefined;
  readonly waiting_note?: string | undefined;
  /**
   * Handle of whom to wait for, with an answer: a person, or an agent other than the one that has the Task.
   * By default the owner. An approval always waits for the owner: naming them is accepted, anyone else refused.
   */
  readonly waiting_for?: string | undefined;
  /**
   * Ready answers to offer with what it waits for, with status `waiting`: for an answer, up to six with no
   * `decision`; for an approval, at most one that approves and one that declines; none for something outside
   * Pier. Left out when what it waits for is said anew, it offers none. Different options are a new question.
   */
  readonly waiting_options?: readonly TaskWaitingOption[] | undefined;
  /**
   * Several questions to ask at once, with status `waiting` and `waiting_on: answer`: one to four, each with two to
   * six options, instead of `waiting_options`. Like the options, they belong to what is asked now: left out when it
   * is said anew, it asks none, and different questions (or options, details, or which allow several) are a new question.
   */
  readonly waiting_questions?: readonly TaskWaitingQuestion[] | undefined;
  /**
   * With status `waiting` for a person's answer or approval: marks the request urgent, saying in one line what handling
   * it later costs, or by when. The person's lists show it first and larger, with this line. Like the options, it
   * belongs to what is asked now: left out when it is said anew, the request is ordinary (T-699).
   */
  readonly waiting_urgent?: string | undefined;
  /**
   * With `waiting_on: approval`, by an admin agent: what the server is to do once an owner approves. The server writes
   * the request's note from it (`waiting_note`, when given, is added as why) and the options to tap; like any approval,
   * it waits for the owner.
   */
  readonly waiting_action?: TaskWaitingActionRequest | undefined;
  /** Summary of the conclusion; only with status `done` or `canceled`. */
  readonly result?: string | undefined;
  /** A handle, or null to leave the Task to nobody. */
  readonly assignee?: string | null | undefined;
  readonly add_dependencies?: readonly string[] | undefined;
  readonly remove_dependencies?: readonly string[] | undefined;
  /** Merged into the labels the Task has; null removes a label. */
  readonly labels?: Readonly<Record<string, string | null>> | undefined;
}

/**
 * `POST /api/tasks/:ref/approve` and `POST /api/tasks/:ref/decline`: a person approves, or declines,
 * what a Task waits for. The decision is recorded, and the Task goes back to in progress, which wakes
 * whoever has it to go on, or to find another way. Answers `TaskResponse`.
 */
export interface TaskDecisionBody {
  /** A condition with an approval; why not, with a refusal. */
  readonly note?: string | undefined;
  /**
   * The request decided on: the `waiting_event_id` the one deciding saw. When the Task has been asked again
   * since, the decision is refused. Left out, it is about what the Task waits for now.
   */
  readonly waiting_event_id?: string | undefined;
  /**
   * Approving a `publish_docs` request, which only a signed-in owner in the web app may: for each of its Docs, the
   * preflight warnings confirmed on the Task's page (`warnings_sha256`, null when it showed none). Each Doc once.
   */
  readonly publish_ack?: readonly PublishAck[] | undefined;
}

/** One Doc of a `publish_docs` request as the owner saw it before approving. */
export interface PublishAck {
  readonly doc_id: string;
  readonly warnings_sha256: string | null;
}

/** A Doc of a `publish_docs` request, as it was fixed when asked. */
export interface PublishDocHeldDto {
  readonly doc_id: string;
  readonly ref: string;
  readonly draft_revision: number;
  readonly content_sha256: string;
  /** The draft's one-time confirmation code then: saving, publishing or revoking since changes it. */
  readonly approval_nonce: string;
  /** Whether it had no public link then. */
  readonly new_link: boolean;
  /**
   * Its draft's public title now, or the Doc's own title when it has no draft, so the page can name each Doc before
   * its public text and warnings are read. Left out by servers before T-735.
   */
  readonly title?: string | undefined;
  /**
   * Whether its draft now is not the one asked about: saved again, published, discarded, or its link revoked (each
   * changes the confirmation code). Approving the request then publishes none. Left out by servers before T-735.
   */
  readonly changed?: boolean | undefined;
}

/**
 * `GET /api/tasks/:ref/waiting-action`, for the owner: what the request a Task waits for holds, when the note does
 * not say it in full. For `publish_docs`, the Docs the owner sees, and how many of them they do not.
 */
export interface TaskWaitingActionReviewResponse {
  readonly waiting_event_id: string;
  readonly kind: TaskWaitingActionKind;
  readonly docs?: readonly PublishDocHeldDto[] | undefined;
  readonly unseen_docs?: number | undefined;
}

/**
 * `POST /api/tasks/:ref/answer`: whom a Task waits for answers it. The answer is recorded in the
 * workroom and the Task goes back to in progress, which wakes whoever has it. Answers `TaskResponse`.
 * Only for the one it waits for, person or agent; an owner does not answer for someone else.
 */
export interface TaskAnswerBody {
  readonly answer: string;
  /**
   * The question answered: the `waiting_event_id` the one answering saw. When the Task has been
   * asked again since, the answer is refused. Left out, an agent's answer is held to what its Run
   * has seen of the workroom, and refused while it has not seen the question.
   */
  readonly waiting_event_id?: string | undefined;
}

/**
 * `POST /api/tasks/:ref/reopen`: puts a Task that is done or canceled back to todo and says in its workroom
 * what is asked now, both or neither. That wakes whoever has the Task. Answers `TaskResponse`.
 */
export interface ReopenTaskBody {
  /** What is to be done now. */
  readonly note: string;
}

export interface TaskResponse {
  readonly task: TaskDto;
  /** With `from_doc.quote`: the Doc the Task's reference was appended to, and the version that made. */
  readonly appended_to?: { readonly doc: string; readonly version: number } | undefined;
  /** Agents that what was done to the Task would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents it would have woken, by handle (`SendMessageResponse.not_woken_archived`). */
  readonly not_woken_archived?: readonly string[] | undefined;
}

/**
 * Who had a Task's next move during a stretch of its life (T-250): its assignee while it is to do or in progress,
 * whom it waits for while it waits for an answer or approval. Worked out when read from the workroom's events.
 *
 * - `actor`: that agent or person.
 * - `person`: a person's answer or approval, in an old record that does not say whose.
 * - `nobody`: to do, and nobody has it. `backlog`: put away.
 * - `outside`: waits for something outside Pier.
 * - `done`, `canceled`: closed; nobody's time.
 * - `unclear`: the record does not say for sure; counted for nobody.
 */
export type TaskFlowHolder =
  | { readonly kind: "actor"; readonly handle: string }
  | { readonly kind: "person" | "nobody" | "backlog" | "outside" | "done" | "canceled" | "unclear" };

/** One thing a workroom event says happened to the Task, as far as its flow goes. Free text is cut to 200 characters. */
export type TaskFlowChange =
  | { readonly kind: "created"; readonly assignee: string | null }
  | { readonly kind: "assigned"; readonly to: string | null }
  | { readonly kind: "took"; readonly who: string }
  | { readonly kind: "status"; readonly from: TaskStatus; readonly to: TaskStatus }
  /** `whom` is null for something outside Pier, and for a person in an old record that does not say whose. */
  | { readonly kind: "asked"; readonly waiting_on: TaskWaitingOn; readonly whom: string | null; readonly note: string | null }
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "decided"; readonly decision: TaskDecision; readonly note: string | null }
  | { readonly kind: "needs"; readonly tasks: readonly string[] }
  | { readonly kind: "no_longer_needs"; readonly tasks: readonly string[] }
  | { readonly kind: "unblocked"; readonly task: string }
  /** What the Pier server saw of a pull request: when it started to watch it, and when it saw it merged or closed. */
  | { readonly kind: "pr"; readonly seen: "watching" | "merged" | "closed"; readonly pr: string; readonly url: string }
  /** The pull requests recorded as merged when the Task was done, as the event says them. */
  | { readonly kind: "merged_recorded"; readonly prs: string }
  | { readonly kind: "result"; readonly text: string }
  /** An event about the Task whose words could not be read for sure: its text, cut. */
  | { readonly kind: "unclear"; readonly text: string };

/** A workroom event that changed the Task's flow. */
export interface TaskFlowNodeDto {
  /** Its number in the workroom: `T-n:seq`. */
  readonly seq: number;
  readonly at: string;
  /** Handle of who did it; null when the Pier server says it. */
  readonly by: string | null;
  readonly changes: readonly TaskFlowChange[];
}

/** A stretch during which the same one had the Task's next move. */
export interface TaskFlowStretchDto {
  /** The event that began it. */
  readonly from_seq: number;
  readonly from: string;
  /** When the next began; null for the one it is in now. */
  readonly to: string | null;
  readonly holder: TaskFlowHolder;
}

/**
 * `GET /api/tasks/:ref/flow` (T-250): how a Task went, read from its workroom's events, oldest first. Seen by
 * whoever sees the Task, like its workroom.
 */
export interface TaskFlowResponse {
  readonly ref: string;
  readonly status: TaskStatus;
  readonly created_at: string;
  /** The server's clock, which the stretch it is in now runs up to. */
  readonly now: string;
  /** The message it came from, as the reader names it (`#general:12`, `dm:a+b:7`); null when none or not theirs to see. */
  readonly origin: string | null;
  /** Where it is now, from the Task itself. */
  readonly current: {
    readonly holder: TaskFlowHolder;
    /** Since when; null when the record does not say. */
    readonly since: string | null;
    readonly waiting_on: TaskWaitingOn | null;
    readonly waiting_note: string | null;
    /** What it needs done first and is not done yet. */
    readonly needs: readonly TaskLinkDto[];
  };
  readonly nodes: readonly TaskFlowNodeDto[];
  readonly stretches: readonly TaskFlowStretchDto[];
}

/** The longest span `GET /api/tasks/day` answers for: a calendar day, 25 hours on the day clocks go back. */
export const TASK_DAY_MAX_HOURS = 25;
/** At most this many Tasks are in one answer of `GET /api/tasks/day`, the latest active first. */
export const TASK_DAY_LIMIT = 500;

/**
 * What a Task's day was, as `GET /api/tasks/day` reads it from its workroom: closed in the span (`done` or `canceled`,
 * by the last change of status in it, if that left it closed at the span's end), or still open at the span's end
 * (`moving`: in progress or waiting) with something said in its workroom in the span.
 */
export type TaskDayKind = "done" | "canceled" | "moving";

export interface TaskDayEntryDto {
  /** The Task as it is now. */
  readonly task: TaskDto;
  readonly kind: TaskDayKind;
  /** When the event that closed it was said; for `moving`, the last thing said in its workroom in the span. */
  readonly at: string;
  /** Chat messages in its workroom in the span (events not counted). */
  readonly messages: number;
  /**
   * The pull requests found merged when it was done in the span, each once, as `task.merged_prs` names them (with
   * `deployed`). Empty for `moving` and `canceled`. When a pull request was merged on GitHub is not kept.
   */
  readonly merged_prs: readonly TaskMergedPrDto[];
}

/**
 * `GET /api/tasks/day?since=&until=` (T-422): the Tasks the reader sees whose workroom had something said in the span,
 * that the span closed or left moving; the latest first, at most `TASK_DAY_LIMIT`. Read when asked; nothing is stored.
 */
export interface TaskDayResponse {
  readonly since: string;
  readonly until: string;
  readonly entries: readonly TaskDayEntryDto[];
  /** True when more Tasks were active in the span than `entries` holds. */
  readonly truncated: boolean;
  /** As on `TasksResponse`: whether `merged_prs[].deployed` can say if a pull request is in this server's build. */
  readonly release_tracked: boolean;
}

/** The last seven calendar days through the selected date, available to the owner's web session. */
export interface TaskTrendDay {
  readonly date: string;
  readonly done: number;
  readonly merged: number;
  readonly truncated: boolean;
  readonly asks: number;
  readonly waited_ms: number;
}

export interface TaskTrendsResponse {
  readonly days: readonly TaskTrendDay[];
  /** Formal requests for the viewer on the selected day, including requests still open at the cutoff. */
  readonly by_agent: readonly { readonly handle: string; readonly asks: number; readonly waited_ms: number }[];
}

/** `GET /api/tasks`: newest first. */
export interface TasksResponse {
  readonly tasks: readonly TaskDto[];
  /** True when there are more Tasks than `tasks` holds. */
  readonly truncated: boolean;
  /**
   * True when the server runs from a release manifest that names its repository, so `merged_prs[].deployed` and
   * `?undeployed=true` can compare merged pull requests against this server build. Absent from older servers.
   */
  readonly release_tracked?: boolean | undefined;
}

/** Body of the 409 `TASK_BLOCKED`: the Task cannot be started before these are done. */
export interface TaskBlockedResponse extends ApiErrorResponse {
  readonly blocked_by: readonly TaskLinkDto[];
}

// --- A Task's pull requests (T-39) ---

/**
 * A pull request that is a Task's own work and is not merged yet, as the daemon that holds the Task's worktree
 * read it from GitHub. Nothing about it is stored: it is read when the Task is about to be done.
 */
export interface TaskPullRequestDto {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly draft: boolean;
  /** GitHub's word for it: `MERGEABLE`, `CONFLICTING` or `UNKNOWN`; null when it did not say. */
  readonly mergeable: string | null;
  readonly head_ref: string;
  /**
   * Why it is the Task's: its head is the Task's branch or what that branch is pushed to (`branch`), one of its
   * commits says `Pier-Task: T-n` (`trailer`), or its head is the commit the Task's branch is at (`commit`).
   */
  readonly matched_by: "branch" | "trailer" | "commit";
}

/**
 * A pull request of the Task's that is merged (T-108), recorded when the Task becomes done. It is the Task's by
 * the same rules as an open one (`TaskPullRequestDto.matched_by`). `merge_commit` names it across repositories
 * and releases: another repository has its own #106. While the Task is not done, those its workroom saw merged
 * (T-593) are given too, marked `while_open`.
 */
export interface TaskMergedPrDto {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  /** The commit GitHub made or used for the merge, in full. */
  readonly merge_commit: string;
  /**
   * Whether this pull request (`repo`, `number`, and `merge_commit`) is listed in the running server's release
   * manifest (`true` = on this server, `false` = not listed in this build). Derived on read, never stored; omitted
   * when the server has no release manifest with a repository, or when `repo` is another repository. For one
   * `while_open`, only `true` is said: its commit may be the head the pull request was read at, not its merge.
   */
  readonly deployed?: boolean | undefined;
  /**
   * Not recorded with the Task: the server saw it merged in the Task's workroom (its PR watch) while the Task was
   * not done. Read each time; absent for those recorded.
   */
  readonly while_open?: true | undefined;
}

/** The GitHub pull requests a text links to, once each, in the order they first appear. */
export function pullRequestLinks(text: string): { readonly repo: string; readonly number: number; readonly url: string }[] {
  const found = new Map<string, { repo: string; number: number; url: string }>();
  for (const match of text.matchAll(/https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/gi)) {
    const repo = `${match[1]}/${match[2]}`;
    const number = Number(match[3]);
    const key = `${repo.toLowerCase()}#${number}`;
    if (!found.has(key)) found.set(key, { repo, number, url: match[0] });
  }
  return [...found.values()];
}

/** Body of the 409 `PR_NOT_MERGED`: the Task is done once these are merged (or closed on GitHub). */
export interface PrNotMergedResponse extends ApiErrorResponse {
  readonly open_prs: readonly TaskPullRequestDto[];
}

// --- A Task's workspace (docs/DESIGN.md §4.2) ---

export const MAX_PATH_LENGTH = 4_000;

/**
 * `PUT /api/tasks/:ref/workspaces`: a daemon says for the Task's own Run where
 * the worktree it made for the Task is. Answers `TaskResponse`.
 */
export type RecordTaskWorkspaceBody = TaskWorkspaceDto;

/**
 * `POST` to this path on the daemon's loopback proxy is `pier task workspace`.
 * The daemon answers it itself, because the worktree is on its machine; it is
 * not a route of the server.
 */
export const LOCAL_TASK_WORKSPACE_PATH = "/local/task/workspace";

export interface TaskWorkspaceRequest {
  /** A directory in the repository to work on, as an absolute path. */
  readonly path: string;
}

/** Where the branch of a worktree made just now starts, or continues. */
export interface WorktreeStartDto {
  /**
   * `remote`: at the default branch of the repository's remote, fetched just now. `local`: where the main
   * checkout's HEAD is. `branch`: the Task's branch was there already, and the worktree continues on it.
   */
  readonly from: "remote" | "local" | "branch";
  /** What that is called: `origin/main`, `HEAD`, `pier/T-42`. */
  readonly name: string;
  readonly commit: string;
  /** The first line of that commit's message. */
  readonly subject: string;
  /** Why the branch starts at the local HEAD although the repository has a remote; null otherwise. */
  readonly remote_skipped: string | null;
  /** Commits the main checkout's HEAD has that the branch does not start with; 0 unless it starts at the remote's branch. */
  readonly local_ahead: number;
}

export interface TaskWorkspaceResponse {
  readonly task_ref: string;
  readonly workspace: TaskWorkspaceDto;
  /** False when the Task already had this worktree. */
  readonly created: boolean;
  /**
   * Why the repository's `.pier/worktree-setup` was not run in the new worktree although it is there: the one
   * the branch starts with is not the one in the main checkout. Absent from a daemon that does not say.
   */
  readonly setup_skipped?: string | null | undefined;
  /** Where the new worktree's branch starts. Null when the Task had the worktree; absent from a daemon that does not say. */
  readonly started_from?: WorktreeStartDto | null | undefined;
  /** How the repository's `.pier/worktree-setup` went in the new worktree. Null when it was not run. */
  readonly setup: { readonly exit_code: number | null; readonly output: string } | null;
}
