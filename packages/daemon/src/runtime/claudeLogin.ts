/**
 * Whether Claude Code is logged in on this machine, for the list of what it offers (`runner:models`, T-1454).
 *
 * Claude Code answers its model list the same whether it is logged in or not, so a machine where it is installed and
 * never logged in looked ready to run it: the server sent it advisors (`pier consult`) and reviews (`pier task review`)
 * whenever it was the least busy machine, and each failed with "Not logged in". `claude auth status --json` says
 * `loggedIn` for a claude.ai login, an API key or a cloud provider alike; when it says false, the list is the one OAR
 * gives for a runtime that refuses to answer until someone logs in, and the daemon reports the runtime unavailable
 * ("It is not logged in on this machine."). When it says nothing usable (an older Claude Code, a timeout), the list
 * is Claude's own, as before.
 */

import type { Runtime } from "@botiverse/oar/browser";

import { execProgram, type Exec } from "./runtimeAccounts.ts";

/** It answers in well under a second; the listing that follows has the rest of the daemon's minute. */
const AUTH_STATUS_TIMEOUT_MS = 10_000;

/** Whether `claude auth status --json` says Claude Code is logged in, or undefined when it did not say. */
export async function claudeLoggedIn(claude: string, exec: Exec = execProgram): Promise<boolean | undefined> {
  // It exits 1 when it is logged in nowhere.
  const status = await exec(claude, ["auth", "status", "--json"], AUTH_STATUS_TIMEOUT_MS);
  if (status.code !== 0 && status.code !== 1) return undefined;
  try {
    const { loggedIn } = JSON.parse(status.stdout) as { readonly loggedIn?: unknown };
    return typeof loggedIn === "boolean" ? loggedIn : undefined;
  } catch {
    return undefined;
  }
}

/** Claude's runtime, its model list asked only once `claude auth status` does not say it is logged in nowhere. */
export function saysWhetherClaudeIsLoggedIn(runtime: Runtime, exec: Exec = execProgram): Runtime {
  const { listModels } = runtime;
  if (listModels === undefined) return runtime;
  return {
    ...runtime,
    listModels: async (installation, options) =>
      installation.via === "executable" && (await claudeLoggedIn(installation.command, exec)) === false
        ? { kind: "unauthenticated", detail: "claude auth status: not logged in" }
        : listModels(installation, options),
  };
}
