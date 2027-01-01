/**
 * Choosing the model a Task is written with (T-2629, D-385 §4): the server's list of full names (`GET /api/task-models`)
 * is picked from in two steps, the model and then its effort.
 */

import type { TaskDto, TaskModelDto, TaskModelsResponse } from "@pier/shared/protocol";

import { modelWords } from "../agents/modelWords.ts";
import { isClosed } from "./board.ts";

/** One model of the list with its efforts, the lowest first. */
export interface ModelGroup {
  readonly key: string;
  readonly runtime: string;
  readonly label: string;
  readonly choices: readonly TaskModelDto[];
}

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
/** One Pier does not know goes last. */
const rank = (effort: string | null): number => (effort === null || !EFFORTS.includes(effort) ? EFFORTS.length : EFFORTS.indexOf(effort));

/** Of one runtime the newest of each family first: the list is long, and the older ones are seldom wanted. */
const newestFirst = (a: ModelGroup, b: ModelGroup): number =>
  a.runtime.localeCompare(b.runtime) || b.label.localeCompare(a.label, "en", { numeric: true });

/** The server's list by model. Nothing is added to it. */
export function modelGroups(models: TaskModelsResponse["models"]): readonly ModelGroup[] {
  const groups = new Map<string, TaskModelDto[]>();
  for (const { name, runtime, effort } of models) {
    const each = { name, runtime, effort };
    const key = `${runtime} ${modelWords(each).model}`;
    groups.set(key, [...(groups.get(key) ?? []), each]);
  }
  return [...groups]
    .map(([key, choices]) => ({
      key,
      runtime: choices[0]!.runtime,
      label: modelWords(choices[0]!).model,
      choices: choices.toSorted((a, b) => rank(a.effort) - rank(b.effort)),
    }))
    .toSorted(newestFirst);
}

export const groupOf = (groups: readonly ModelGroup[], name: string): ModelGroup | undefined =>
  groups.find(({ choices }) => choices.some((choice) => choice.name === name));

/** What a model is picked with: the effort of the one before where it has it, or else `high`, or its first. */
export const pickIn = ({ choices }: ModelGroup, effort: string | null | undefined): TaskModelDto =>
  choices.find((choice) => choice.effort === effort) ?? choices.find((choice) => choice.effort === "high") ?? choices[0]!;

/**
 * How a Task's header says its model. `none`: an older server does not tell, nobody has the Task and none was chosen, or
 * it is closed without a choice. `read`: what was chosen stands there, for whoever may not change it, and on a closed
 * Task, where it would look like changing the past.
 */
export function modelInHeader(
  task: Pick<TaskDto, "status" | "assignee" | "model">,
  { mayChange, agent }: { readonly mayChange: boolean; readonly agent: boolean },
): "none" | "read" | "change" {
  if (task.model === undefined || (task.model === null && !agent)) return "none";
  if (mayChange && !isClosed(task.status)) return "change";
  return task.model === null ? "none" : "read";
}
