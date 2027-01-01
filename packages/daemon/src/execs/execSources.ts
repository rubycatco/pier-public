/**
 * What this computer's owner lets the models of other runtimes than Claude and Codex see when they are called with
 * `pier exec` (T-2544): `<pierHome>/exec-repos.json`, by runtime, such as
 * `{ "grok": [{ "repo": "webapp", "key": "acme/webapp", "channels": ["#webapp"] }] }`. Nothing is seen that is not listed.
 *
 * The server weighs the material by it, and the daemon the code, by the repository's remote and not by its name.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { runtimeExecSchema } from "@pier/shared/core";
import { EXEC_TRUSTED_RUNTIMES, type ExecSourceDto } from "@pier/shared/protocol";

export const EXEC_REPOS_FILE = "exec-repos.json";

export type ExecSources = Readonly<Record<string, readonly ExecSourceDto[]>>;

/** What was last wrong with the file, said once in the log. */
let said: string | undefined;

/** The file as it is now: the owner may change it while the daemon runs. A list that does not read as one lets its runtime see nothing. */
export async function execSources(pierHome: string): Promise<ExecSources> {
  const file = join(pierHome, EXEC_REPOS_FILE);
  const text = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "{}";
  });
  const wrong: string[] = [];
  let listed: unknown;
  try {
    listed = JSON.parse(text);
  } catch {
    wrong.push("it is not valid JSON");
  }
  const entries = typeof listed === "object" && listed !== null && !Array.isArray(listed) ? Object.entries(listed) : [];
  const sources = entries.flatMap(([runtime, given]): [string, readonly ExecSourceDto[]][] => {
    const read = Array.isArray(given) ? runtimeExecSchema.parse({ sources: given })?.sources : undefined;
    if (read === undefined) wrong.push(`what it lists for ${runtime} is not a list of { "repo", "key", "channels": ["#name"] }`);
    return read === undefined ? [] : [[runtime, read.map((source) => ({ ...source, key: source.key.toLowerCase() }))]];
  });
  const problem = wrong.length === 0 ? undefined : `${file}: ${wrong.join("; ")}. That lets nothing be seen.`;
  if (problem !== undefined && problem !== said) console.error(problem);
  said = problem;
  return Object.fromEntries(sources);
}

/** Why `runtime` may not see the repository with this key here; undefined when it may. */
export const whyNotCode = (runtime: string, repoKey: string, sources: ExecSources): string | undefined =>
  EXEC_TRUSTED_RUNTIMES.includes(runtime) || sources[runtime]?.some(({ key }) => key === repoKey) === true ? undefined : `the owner of this computer does not let ${runtime} see ${repoKey}`;
