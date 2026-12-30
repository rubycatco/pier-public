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

export const TASK_REPOS_FILE = "task-repos.json";

/** The main checkout a name stands for, or why the name stands for none. */
export type ApprovedRepo = { readonly path: string } | { readonly refused: string };

/** The repository listed under `name`, read afresh each time: the owner may change the file while the daemon runs. */
export async function approvedRepo(pierHome: string, name: string): Promise<ApprovedRepo> {
  const file = join(pierHome, TASK_REPOS_FILE);
  const unknown = { refused: `this computer lists no repository named "${name}" in ${file}` };
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return unknown;
  }
  let listed: unknown;
  try {
    listed = JSON.parse(text);
  } catch {
    return { refused: `${file} is not valid JSON` };
  }
  if (typeof listed !== "object" || listed === null || Array.isArray(listed) || !Object.hasOwn(listed, name)) return unknown;
  const path = (listed as Record<string, unknown>)[name];
  if (typeof path !== "string" || !isAbsolute(path)) return { refused: `${file} gives "${name}" no absolute path` };
  return { path };
}
