/**
 * Tasks: commitments with a number (`T-42`), a state, dependencies and a
 * workroom conversation (docs/DESIGN.md §4.2).
 */

import type { ComputerObstacle, PassedOver } from "./awayRuns.ts";
import type { ClaudeAccountObstacle } from "./claudeAccounts.ts";
import type { ActorKind, ApiErrorResponse, ConversationDto, WakeWaitReason } from "./index.ts";
import type { TaskDocChangeDto } from "./docs.ts";
import type { TaskActivePanelDto } from "./panels.ts";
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
  /** The name of the computer it is on. Given with a Task; absent from older servers. */
  readonly computer?: string | undefined;
}

/** The computer the assignee's last Run on a Task was started on. */
export interface TaskComputerDto {
  readonly name: string;
  /** It is not the agent's own, as that is set now: the Task was sent there, or was begun there before the agent was moved. */
  readonly away: boolean;
  readonly started_at: string;
  /**
   * On `GET /api/tasks/:ref` alone, when the server chose it for a new Task: the other computers by name, and why not
   * those. Absent when there was no choice, as with work begun in a worktree, and for a Run started more than a week ago.
   */
  readonly passed_over?: Readonly<Record<string, PassedOver>> | undefined;
}

/**
 * The label that names the repository a Task's new session starts in, such as `repo=webapp`. The daemon running
 * the session knows a repository by that name only if its owner listed it on that machine (docs/manual/task-workspace.md).
 */
export const TASK_REPO_LABEL = "repo";

/**
 * The label that names the computer a new Task is to start on, such as `computer=studio`. It only narrows the choice
 * among the computers that may take the Task (server's runs/placement.ts), and says nothing once the Task was begun.
 */
export const TASK_COMPUTER_LABEL = "computer";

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
 * make an agent; change an agent's model, effort or runner; pause a runner, or lift its pause.
 */
export const TASK_WAITING_ACTION_KINDS = ["create_agent", "update_agent", "pause_runner", "resume_runner"] as const;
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
  | { readonly kind: "resume_runner"; readonly runner: string };

/** What approving the request a Task waits for has the server do, when it does anything: its note says it in full. */
export interface TaskWaitingActionDto {
  readonly kind: TaskWaitingActionKind;
}

/** At most this many options with an answer; an approval has one to approve and one to decline at most. */
export const MAX_TASK_WAITING_OPTIONS = 6;
export const MAX_TASK_WAITING_OPTION_LENGTH = 80;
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
  /** Handle of who asked: whoever had the Task, or a person in it. */
  readonly requested_by: string | null;
  /** Handle of who decided. */
  readonly decided_by: string;
  readonly decided_at: string;
  /** What they added: a condition, or why not. */
  readonly note: string | null;
}

/** A model with what it is asked to do, by its full name, such as `codex-gpt-6.3-astra-xhigh` (server's execs/names.ts). */
export interface TaskModelDto {
  /** As the computers show it now; made from what the runtime is asked for when none offers it any more. */
  readonly name: string;
  readonly runtime: string;
  /** Null for a model without efforts to choose from, or left to it. */
  readonly effort: string | null;
}

/** One that can be chosen for a Task. */
export interface TaskModelChoiceDto extends TaskModelDto {
  /** As its runtime shows it, without the effort, such as `GPT-6.3 Astra`. */
  readonly model: string;
}

/** `GET /api/task-models?task=` or `?assignee=`: what the Task may be written with now, where it is or would be worked on. */
export interface TaskModelsResponse {
  readonly models: readonly TaskModelChoiceDto[];
  /** What its assignee uses without a choice. Null when that is left to the runtime, or no agent has the Task. */
  readonly own: TaskModelDto | null;
  /** Whether the Task can be written with that: a choice cannot be taken back where the assignee's own model could not go on. */
  readonly own_offered: boolean;
}

/** A Run at work in a Task's workroom right now. */
export interface TaskActiveRunDto {
  readonly id: string;
  readonly agent_handle: string;
  readonly status: "starting" | "running";
  readonly activity: string | null;
  readonly last_activity_at: string | null;
  readonly started_at: string;
  /** What the Run was started with, chosen for the Task or its agent's own. Null when the agent leaves the model to its runtime; absent from older servers. */
  readonly model?: TaskModelDto | null | undefined;
  /** The Task's own Run, not on the model it is to be written with any more: it finishes its turn, and another goes on. Absent from older servers. */
  readonly ending?: boolean | undefined;
}

/** Something in a Task's workroom needs an agent, and it got no Run in the server's last pass. */
export interface TaskQueuedWakeDto {
  readonly agent_handle: string;
  readonly reason: WakeWaitReason;
  /** When the oldest message that needs the agent there was sent. */
  readonly since: string;
  /** The next five as in `QueuedWakeDto`. Before T-2322 only `backoff` had `until`. */
  readonly until: string | null;
  readonly account?: string | undefined;
  readonly account_obstacle?: ClaudeAccountObstacle | undefined;
  readonly computer?: string | undefined;
  readonly computer_obstacle?: ComputerObstacle | undefined;
}

/**
 * One thing a Task asks (T-1155). Each is answered, approved or declined on its own, by its `waiting_event_id`, and stays
 * as it is while another is. Its fields are named and mean as `TaskDto`'s own of the same name.
 */
export interface TaskAskDto {
  /** Names it: null only for a Task that waits since before it was kept, which asks nothing else. */
  readonly waiting_event_id: string | null;
  /** That event's `conv_seq` in the workroom: `T-42:12` names this one of T-42's questions. */
  readonly waiting_seq: number | null;
  readonly waiting_on: "answer" | "approval";
  readonly waiting_note: string | null;
  readonly waiting_for: string | null;
  readonly waiting_for_kind: ActorKind | null;
  readonly waiting_since: string | null;
  readonly waiting_by: string | null;
  /** What a person put off is all that waits on them in the workroom, so each of their questions has the same time. */
  readonly waiting_later_until: string | null;
  readonly waiting_options: readonly TaskWaitingOption[];
  readonly waiting_questions: readonly TaskWaitingQuestion[];
  readonly waiting_action: TaskWaitingActionDto | null;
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
   * The person's reminder time or SOMEDAY for a question put off without a reminder.
   * Null when not put off. Absent from older servers.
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
   * Everything the Task asks now, the oldest first: empty when it asks nobody anything, also while it waits for something
   * outside Pier; absent from older servers. The `waiting_*` fields above name one of them: the newest that asks a
   * person, else the newest.
   */
  readonly asks?: readonly TaskAskDto[] | undefined;
  /** Who approved or declined what the Task waited for, oldest first. */
  readonly decisions: readonly TaskDecisionDto[];
  /** Handle of who is responsible for the Task. */
  readonly assignee: string | null;
  /** The model chosen for its work. Null when none is: it is written with its assignee's then. Absent from older servers. */
  readonly model?: TaskModelDto | null | undefined;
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
  /**
   * On `GET /api/tasks/:ref` alone: the Docs its Runs changed, each once, said of or not (T-1722). Only those the caller
   * may see; absent when there are none. Has no line counts: they would take reading the texts.
   */
  readonly doc_changes?: readonly TaskDocChangeDto[] | undefined;
  /** Absent before the assignee's first Run on it, for a closed Task but on `GET /api/tasks/:ref`, and from older servers. */
  readonly computer?: TaskComputerDto | undefined;
  /** A Run at work in the Task's workroom right now, when there is one; absent from older servers. */
  readonly active_run?: TaskActiveRunDto | null | undefined;
  /** An isolated headless review running on the Task right now, when there is one; absent from older servers. */
  readonly active_panel?: TaskActivePanelDto | null | undefined;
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
  /** One key per creation by this actor. Retrying with it returns the existing Task even if the fields changed. */
  readonly idempotency_key?: string | undefined;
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
  /** The full name of the model it is to be written with, Claude's or Codex's. Left out, it is its assignee's. Refused when no computer it may be written on offers it. */
  readonly model?: string | undefined;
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
   * With `waiting_on: approval`, by an admin agent: what the server is to do once an owner approves. The server writes
   * the request's note from it (`waiting_note`, when given, is added as why) and the options to tap; like any approval,
   * it waits for the owner.
   */
  readonly waiting_action?: TaskWaitingActionRequest | undefined;
  /**
   * What is asked now stands beside what the Task asks the same one already. By default it takes the place of that; what
   * the Task asks others stays either way.
   */
  readonly waiting_also?: boolean | undefined;
  /** The open question (`TaskAskDto.waiting_event_id`) that what is asked now takes the place of. Refused once it is open no more. */
  readonly waiting_replaces?: string | undefined;
  /** Summary of the conclusion; only with status `done` or `canceled`. */
  readonly result?: string | undefined;
  /** A handle, or null to leave the Task to nobody. */
  readonly assignee?: string | null | undefined;
  /**
   * The full name of the model it is written with from now on, or null (or `default`) for its assignee's. Only for its
   * assignee and the owner. A Run at work finishes its turn first; the next one goes on in the same worktree.
   */
  readonly model?: string | null | undefined;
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
  /** A retry of a create found an earlier Task. No changes were applied. */
  readonly replayed?: true | undefined;
  readonly task: TaskDto;
  /** With `from_doc.quote`: the Doc the Task's reference was appended to, and the version that made. */
  readonly appended_to?: { readonly doc: string; readonly version: number } | undefined;
  /** Agents that what was done to the Task would have woken, had the limit on agents waking agents not been reached. */
  readonly not_woken?: NotWoken | undefined;
  /** Archived agents it would have woken, by handle (`SendMessageResponse.not_woken_archived`). */
  readonly not_woken_archived?: readonly string[] | undefined;
  /** The number in the workroom of the open question that what was asked now took the place of (`TaskAskDto.waiting_seq`). */
  readonly replaced_seq?: number | undefined;
}

/**
 * How the workroom event of an answer or a decision ends when the Task asks something else too (T-1155): it goes on
 * waiting. `answered [12]: yes; still waiting`, where the last one, or the only one, ends `; waiting → in progress`.
 */
export const STILL_WAITING = "still waiting";

/** One calendar day of `GET /api/tasks/day/trends`, as the owner's web session sees it (T-422, T-1192). */
export interface TaskTrendDay {
  readonly date: string;
  /** Tasks the day closed as done. */
  readonly done: number;
  /** Pull requests those closings recorded as merged, each once. */
  readonly merged: number;
  /** Answers and approvals asked of the viewer that day, in Tasks and in messages. */
  readonly asks: number;
  /** How long they waited in all: until answered, asked again, the day's end or now, whichever came first. */
  readonly waited_ms: number;
}

/** `GET /api/tasks/day/trends?day=&tz=`: the seven calendar days through `day` in `tz`, oldest first. */
export interface TaskTrendsResponse {
  readonly days: readonly TaskTrendDay[];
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
   * Whether this pull request (`repo`, `number`, and `merge_commit`) is live: listed in the running server's release
   * manifest for its own repository, or placed in another repository's live GitHub deployment (T-1305). Derived on
   * read, never stored; omitted when not known, which is never taken as not live. For one `while_open`, only `true`
   * is said: its commit may be the head the pull request was read at, not its merge.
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
   * the branch starts with is not the one in the main checkout, or no plain file at that very path. Absent from a daemon that does not say.
   */
  readonly setup_skipped?: string | null | undefined;
  /** Where the new worktree's branch starts. Null when the Task had the worktree; absent from a daemon that does not say. */
  readonly started_from?: WorktreeStartDto | null | undefined;
  /** How the repository's `.pier/worktree-setup` went in the new worktree. Null when it was not run. */
  readonly setup: { readonly exit_code: number | null; readonly output: string } | null;
}
