import { TASK_TRANSITIONS, type TaskDto, type TaskStatus } from "@pier/shared/protocol";

import { isClosed } from "./board.ts";

/** Somewhere a person may move a Task from the page. */
export interface TaskMove {
  readonly status: TaskStatus;
  /** What the button says. */
  readonly label: string;
  /** The Task is closed by it, and may be given a conclusion. */
  readonly closes: boolean;
  /** Offered in More, away from the main action. */
  readonly secondary: boolean;
}

function moveLabel(from: TaskStatus, to: TaskStatus): string {
  if (to === "todo") return isClosed(from) ? "Reopen" : from === "backlog" ? "Move to To do" : "Put back to To do";
  if (to === "in_progress") return from === "waiting" ? "Resume" : "Start";
  if (to === "backlog") return "Move to Backlog";
  if (to === "done") return "Mark done";
  return "Cancel Task";
}

/**
 * Where the page offers to move a Task that has this status: everywhere the server allows,
 * except to `waiting`, which is for whoever works on a Task to say, with what it waits for.
 */
export function movesFrom({ status, waiting_for_kind }: Pick<TaskDto, "status" | "waiting_for_kind">): TaskMove[] {
  const waitingForPerson = status === "waiting" && waiting_for_kind === "human";
  return TASK_TRANSITIONS[status]
    .filter((next) => next !== "waiting")
    .map((next) => ({
      status: next,
      label: moveLabel(status, next),
      closes: isClosed(next),
      secondary: waitingForPerson || next === "canceled" || next === "backlog" || (next === "todo" && !isClosed(status) && status !== "backlog"),
    }));
}
