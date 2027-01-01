/** Where a Task is worked on (T-2503) and with which model (T-2545), in `pier task show`. */

import { formatMinute, passedOver, type TaskDto } from "@pier/shared/protocol";

/** The model chosen for the Task, and the one still at work on it while that finishes its turn. */
function modelLines({ assignee, model, active_run: run }: TaskDto): string[] {
  if (model == null) return [];
  const leaving = run != null && run.agent_handle === assignee && run.model != null && run.model.name !== model.name ? `. ${run.model.name} is at work until its turn ends` : "";
  return [`  model       ${model.name}, chosen for this Task${leaving}`];
}

/** The model chosen for it, the computer the assignee's last Run was started on, why the server chose no other, and each worktree. */
export function placeLines(task: TaskDto): string[] {
  const { assignee, computer, workspaces } = task;
  return [
    ...modelLines(task),
    ...(computer === undefined
      ? []
      : [
          `  computer    ${computer.name}${computer.away ? `, not @${assignee}'s own` : ""}, last started there ${formatMinute(computer.started_at)}`,
          ...Object.entries(computer.passed_over ?? {}).map(([name, why]) => `    not chosen: ${passedOver(name, why)}`),
        ]),
    ...workspaces.map(({ path, computer: at, branch, repo_path: repo }) => `  workspace   ${path}${at === undefined ? "" : ` on ${at}`} (branch ${branch} of ${repo})`),
  ];
}
