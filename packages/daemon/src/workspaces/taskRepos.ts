/**
 * The repositories this machine's owner lets a Task's session start in (T-583).
 *
 * A Task names one with its `repo` label, such as `repo=webapp`. Only a name the owner listed in
 * `<pierHome>/task-repos.json` counts: `{ "webapp": "/Users/me/space/webapp" }`. A session that starts in a
 * repository loads that repository's own instructions and hooks with no one there to look at them first, so a
 * repository that merely is on the machine, such as a clone of someone else's, is never one by default.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { MACHINE_REPOSITORIES_LIMIT, MAX_TASK_LABEL_VALUE_LENGTH } from "@pier/shared/protocol";

import { hasCommit } from "./taskWorktree.ts";

export const TASK_REPOS_FILE = "task-repos.json";

/** The main checkout a name stands for, or why the name stands for none. */
export type ApprovedRepo = { readonly path: string } | { readonly refused: string };

/** What the file lists, by name; undefined when it is not valid JSON. Read afresh each time: the owner may change it while the daemon runs. */
async function listedIn(file: string): Promise<ReadonlyMap<string, unknown> | undefined> {
  const text = await readFile(file, "utf8").catch(() => "{}");
  try {
    const listed: unknown = JSON.parse(text);
    return new Map(typeof listed !== "object" || listed === null || Array.isArray(listed) ? [] : Object.entries(listed));
  } catch {
    return undefined;
  }
}

/** The repository listed under `name`. */
export async function approvedRepo(pierHome: string, name: string): Promise<ApprovedRepo> {
  const file = join(pierHome, TASK_REPOS_FILE);
  const listed = await listedIn(file);
  if (listed === undefined) return { refused: `${file} is not valid JSON` };
  if (!listed.has(name)) return { refused: `this computer lists no repository named "${name}" in ${file}` };
  const path = listed.get(name);
  if (typeof path !== "string" || !isAbsolute(path)) return { refused: `${file} gives "${name}" no absolute path` };
  return { path };
}

/**
 * The names a Task's session could start in now, for the server to choose this computer by: listed, and a worktree
 * can be made of what is at the path. One that is moved away or taken off the list is gone from here at the next look.
 */
export async function usableRepos(pierHome: string): Promise<string[]> {
  const listed = [...((await listedIn(join(pierHome, TASK_REPOS_FILE))) ?? [])];
  const usable = await Promise.all(
    listed.map(async ([name, path]) => name !== "" && name.length <= MAX_TASK_LABEL_VALUE_LENGTH && typeof path === "string" && isAbsolute(path) && (await hasCommit(path))),
  );
  return listed.flatMap(([name], index) => (usable[index] === true ? [name] : [])).slice(0, MACHINE_REPOSITORIES_LIMIT);
}
