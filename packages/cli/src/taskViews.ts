/**
 * The Tasks a Doc's `pier-view` blocks select (T-705; `@pier/shared/protocol` `taskView.ts`), printed by
 * `pier doc show` after the Doc, so an agent can check the view it wrote without a screenshot. They come after the
 * whole text rather than in place, so the Doc's lines and the text quoted to edit it stay the Doc's own.
 */

import {
  groupTaskView,
  parseTaskView,
  TASK_VIEW_LIMIT,
  taskViewBlocks,
  type TaskDto,
  type TasksResponse,
} from "@pier/shared/protocol";

import type { Client } from "./api.ts";
import { table, taskState } from "./format.ts";

interface ShownTask {
  readonly ref: string;
  readonly status: TaskDto["status"];
  readonly assignee: string | null;
  readonly home: string | null;
  readonly title: string;
  /** As `pier task list` words it, for the text. */
  readonly state: string;
}

/** One block: the Doc's line its fence is on, and what it selects, or why it selects nothing. */
export type TaskViewResult =
  | { readonly line: number; readonly error: string }
  | {
      readonly line: number;
      readonly group: string;
      readonly groups: readonly { readonly title: string; readonly tasks: readonly ShownTask[] }[];
      readonly truncated: boolean;
    };

/**
 * Asks for each block's Tasks at once. A block that is wrong or whose Tasks cannot be read says so on its own; the
 * others and the Doc are shown all the same. `firstLine` is the Doc's line `content` starts on.
 */
export async function readTaskViews(client: Pick<Client, "get">, content: string, firstLine = 1): Promise<TaskViewResult[]> {
  return Promise.all(
    taskViewBlocks(content).map(async ({ line: at, source }): Promise<TaskViewResult> => {
      const line = firstLine + at - 1;
      const parsed = parseTaskView(source);
      if (!parsed.ok) return { line, error: parsed.message };
      const { view } = parsed;
      let response: TasksResponse;
      try {
        response = await client.get<TasksResponse>(`/api/tasks?${view.query}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { line, error: view.filterLine === undefined ? message : `Line ${view.filterLine} (filter): ${message}` };
      }
      const groups = groupTaskView(response.tasks, view).map((group) => ({
        title: group.title,
        tasks: group.tasks.map((task) => ({
          ref: task.ref,
          status: task.status,
          assignee: task.assignee,
          home: task.home?.target ?? null,
          title: task.title,
          state: taskState(task),
        })),
      }));
      const group = view.group.by === "label" ? `label:${view.group.name}` : view.group.by;
      return { line, group, groups, truncated: response.truncated };
    }),
  );
}

export function formatTaskViews(results: readonly TaskViewResult[]): string {
  return results
    .map((result) => {
      const head = `pier-view at line ${result.line}`;
      if ("error" in result) return `${head}: ${result.error}`;
      const count = result.groups.reduce((sum, group) => sum + group.tasks.length, 0);
      if (count === 0) return `${head}: No Tasks match this view.`;
      const more = result.truncated ? `\n  Only the ${TASK_VIEW_LIMIT} newest matching Tasks are shown.` : "";
      const groups = result.groups.map((group) => {
        const rows = table(group.tasks.map((task) => [task.ref, task.state, task.assignee === null ? "" : `@${task.assignee}`, task.home ?? "", task.title]));
        return `  ${group.title} (${group.tasks.length})\n${rows.replace(/^/gm, "    ")}`;
      });
      return `${head}: ${count} Task${count === 1 ? "" : "s"} by ${result.group}\n${groups.join("\n")}${more}`;
    })
    .join("\n\n");
}
