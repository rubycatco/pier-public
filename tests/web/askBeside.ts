import type { TaskAskDto, TaskDto, TaskResponse, UpdateTaskBody } from "../../packages/shared/src/protocol/index.ts";
import type { WebStack } from "./stack.ts";

interface Beside extends Partial<Pick<TaskAskDto, "waiting_options" | "waiting_questions">> {
  readonly of: { readonly handle: string };
  readonly on: "answer" | "approval";
  readonly note: string;
}

/** Has the Task's agent ask one thing more beside what the Task asks already, as `pier task block --also` does. */
export async function askBeside({ api, workspace: { agent } }: WebStack, task: TaskDto, { of, on, note, ...offered }: Beside): Promise<TaskDto> {
  const body: UpdateTaskBody = { status: "waiting", waiting_on: on, waiting_for: of.handle, waiting_note: note, waiting_also: true, ...offered };
  return (await api<TaskResponse>("PATCH", `/api/tasks/${task.ref}`, body, agent.token)).task;
}
