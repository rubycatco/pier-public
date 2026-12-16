/**
 * A Doc's progress (T-898, D-169 A2): the Tasks labelled `outcome=<the Doc>`, printed by `pier doc show` after the Doc,
 * summed up as the web's Doc page does (`@pier/shared/protocol` `outcome.ts`). An agent reading the Doc then sees how
 * far its Tasks have got, not only the Doc's own status line. Whether the goal is reached stays for the Doc to say.
 */

import { OUTCOME_LABEL, OUTCOME_ROWS_SHOWN, outcomeLine, outcomeSummary, outcomeTasksQuery, type TaskDto, type TasksResponse } from "@pier/shared/protocol";

import type { Client } from "./api.ts";
import { table, taskState } from "./format.ts";

/** Pages read at most, of 200 Tasks each; past them the counts say "or more". */
const MAX_PAGES = 5;

export type OutcomeTasks = { readonly tasks: readonly TaskDto[]; readonly truncated: boolean } | { readonly error: string };

/** The Tasks under `doc` the caller may see, page by page, or why they could not be read. */
export async function readOutcomeTasks(client: Pick<Client, "get">, doc: string): Promise<OutcomeTasks> {
  const query = outcomeTasksQuery(doc);
  const tasks: TaskDto[] = [];
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const response = await client.get<TasksResponse>(`/api/tasks?${query.toString()}`);
      const last = response.tasks.at(-1);
      if (last !== undefined && last.ref === query.get("before")) break;
      tasks.push(...response.tasks);
      if (!response.truncated || last === undefined) return { tasks, truncated: false };
      query.set("before", last.ref);
    }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return { tasks, truncated: true };
}

/**
 * A few lines after the Doc: one summing the Tasks up, then the first rows as the web orders them, what waits first.
 * Nothing when no Task is labelled with the Doc, so a Doc without Tasks prints as it always has.
 */
export function formatOutcomeProgress(doc: string, read: OutcomeTasks): string {
  if ("error" in read) return `Progress of ${doc} could not be read: ${read.error}`;
  if (read.tasks.length === 0) return "";
  // The reader's handle is not known here; who each Task waits on is named in its row.
  const summary = outcomeSummary(read.tasks, "", read.truncated);
  const rows = summary.rows.slice(0, OUTCOME_ROWS_SHOWN).map(({ task, heldUpBy, prs }) => [
    task.ref,
    taskState(task),
    task.assignee === null ? "" : `@${task.assignee}`,
    [...(heldUpBy.length > 0 ? [`held up by ${heldUpBy.join(", ")}`] : []), ...prs.map((pr) => `${pr.name} ${pr.state}`)].join(", "),
    task.title,
  ]);
  const label = `${OUTCOME_LABEL}=${doc}`;
  const more = summary.rows.length - rows.length;
  return [
    `Progress of ${doc} (Tasks labelled ${label}): ${outcomeLine(summary)}`,
    table(rows).replace(/^/gm, "  "),
    ...(more > 0 ? [`  ${more} more: pier task list --label ${label} --status all`] : []),
  ].join("\n");
}
