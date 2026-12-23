/**
 * Whose move a Task is (T-1028, D-213 §6): one reading, in five words, that every place showing it reads, so that two
 * places never disagree on it. Read each time from what is known of the Task; nothing is stored.
 *
 * - `you`: the reader answers or approves.
 * - `working`: an agent is at work on it now.
 * - `waiting`: on something else: a person or agent's answer, something outside Pier, a pull request, a command its agent
 *   comes back to, a planned return, other Tasks, a start, or Pier's check-in after its agent's turn ended a short while
 *   ago.
 * - `nobody`: an open Task in progress that nothing will bring anyone back to: no Run, call, command, return, pull
 *   request or Task it needs first, and Pier's check-in, if one comes, is past.
 * - `closed`: done or canceled.
 *
 * Pier's check-in (the server's tasks/checkIn.ts) looks at the same Tasks: those in `CHECK_IN_STATUSES`, from
 * `CHECK_IN_AFTER_MS` after `quiet_since`. It also reads what no page sees (messages its agent was not given yet,
 * turns to be retried, its own earlier check-ins), so it decides whether to write one; the cases both are tested
 * against are in `ballCases.ts`.
 */

import type { TaskStatus, TaskWaitingOn } from "./tasks.ts";
import { CHECK_IN_AFTER_MS, CHECK_IN_LOOK_EVERY_MS, type ActorKind } from "./vocabulary.ts";

export const BALL_STATES = ["you", "working", "waiting", "nobody", "closed"] as const;
export type BallState = (typeof BALL_STATES)[number];

/**
 * What, within its state, the Task is on. `working`: an agent at work, the one it asks included. `agent` / `person`:
 * someone else answers (or a person's own Task, theirs to move). `outside`: something outside Pier. `queue`: an agent
 * is called but cannot start yet. `pr`: a pull request's checks, review or merge. `task`: other Tasks first. `command`:
 * a command its agent started with `pier bg --wake`, whose end brings it back. `time`: a planned return. `check_in`: Pier checks in if nothing comes first. `start`: assigned, not begun. `backlog`: not
 * planned yet. `owner`: nobody has it. `unseen`: the reader cannot tell (live data missing, or not a person's view).
 */
export type BallOn =
  | "you"
  | "working"
  | "agent"
  | "person"
  | "outside"
  | "queue"
  | "pr"
  | "task"
  | "command"
  | "time"
  | "check_in"
  | "start"
  | "backlog"
  | "owner"
  | "unseen"
  | "nobody"
  | "closed";

export interface BallPlace {
  readonly state: BallState;
  readonly on: BallOn;
  /** With `check_in`: when Pier checks in. */
  readonly checkInAt?: string | undefined;
}

/** The statuses in which Pier checks in on a Task its agent went quiet on (T-1012). */
export const CHECK_IN_STATUSES = ["todo", "in_progress"] as const satisfies readonly TaskStatus[];

/**
 * When Pier checks in on a Task its agent went quiet on at `quietSince`, while that is still to come at `now`:
 * `CHECK_IN_AFTER_MS` later, and one of the server's passes after that at the latest. Undefined once it passed, and
 * when no check-in comes (`quietSince` null: the agent never worked on it, or its Run was stopped in a turn), or the
 * server does not say (undefined, from an older one).
 */
export function checkInStillToCome(quietSince: string | null | undefined, now: number): string | undefined {
  if (quietSince == null) return undefined;
  const due = Date.parse(quietSince) + CHECK_IN_AFTER_MS;
  return Number.isFinite(due) && now < due + CHECK_IN_LOOK_EVERY_MS ? new Date(due).toISOString() : undefined;
}

/** What the reader knows of a Task, from the Task and from the live Runs, queue and wakes. */
export interface BallFacts {
  readonly status: TaskStatus;
  readonly waiting_on: TaskWaitingOn | null;
  readonly waiting_for_kind: ActorKind | null;
  readonly assignee: string | null;
  /** Whether the assignee is an agent; undefined while unknown. */
  readonly assigneeIsAgent: boolean | undefined;
  /** It waits for the reader's own answer or approval. */
  readonly waitsOnReader: boolean;
  /** The agent it asks has a Run at work in its workroom. */
  readonly handedOffAtWork: boolean;
  /** A Run is at work in its workroom. */
  readonly working: boolean;
  /** An agent is called there and has no Run yet. */
  readonly queued: boolean;
  /** Its open pull requests. */
  readonly openPrs: number;
  /** The Tasks it needs first that are not done. */
  readonly heldUp: number;
  /**
   * The commands running in its workroom whose end brings its agent back (`ConversationBackgroundDto.awaited`, which the
   * server's check-in goes by too); none from a server that does not say.
   */
  readonly awaitedCommands: number;
  /** Pending wakes in its workroom, anyone's. */
  readonly wakes: number;
  /** `TaskDto.quiet_since`: undefined from an older server. */
  readonly quietSince: string | null | undefined;
  /**
   * Whether the reader sees everything above as it is now: a person (an agent sees only its own wakes), with Tasks,
   * Runs, the queue, wakes and pull requests loaded and fresh. Absent data is no evidence that nothing is coming.
   */
  readonly seesAll: boolean;
  readonly now: number;
}

/** Whose move it is, from what the reader knows. */
export function ballPlace(facts: BallFacts): BallPlace {
  const { status } = facts;
  if (status === "done" || status === "canceled") return { state: "closed", on: "closed" };
  if (facts.waitsOnReader) return { state: "you", on: "you" };
  if (status === "waiting") {
    // A question to an agent is its work while that agent is at it; nobody's check-in takes a question away.
    if (facts.waiting_for_kind === "agent") return facts.handedOffAtWork ? { state: "working", on: "working" } : { state: "waiting", on: "agent" };
    return { state: "waiting", on: facts.waiting_on === "external" ? "outside" : "person" };
  }
  if (facts.working) return { state: "working", on: "working" };
  if (facts.queued) return { state: "waiting", on: "queue" };
  if (facts.openPrs > 0) return { state: "waiting", on: "pr" };
  if (facts.heldUp > 0) return { state: "waiting", on: "task" };
  if (facts.awaitedCommands > 0) return { state: "waiting", on: "command" };
  if (facts.wakes > 0) return { state: "waiting", on: "time" };
  if (status === "backlog") return { state: "waiting", on: "backlog" };
  // An unclaimed To do stays To do: whoever plans the work picks it up there.
  if (status === "todo") return { state: "waiting", on: facts.assignee === null ? "owner" : "start" };
  if (facts.assignee === null) return { state: "nobody", on: "owner" };
  // A person's own Task is theirs to move.
  if (facts.assigneeIsAgent === false) return { state: "waiting", on: "person" };
  if (facts.assigneeIsAgent === undefined || !facts.seesAll) return { state: "waiting", on: "unseen" };
  const checkInAt = checkInStillToCome(facts.quietSince, facts.now);
  if (checkInAt !== undefined) return { state: "waiting", on: "check_in", checkInAt };
  return { state: "nobody", on: "nobody" };
}
