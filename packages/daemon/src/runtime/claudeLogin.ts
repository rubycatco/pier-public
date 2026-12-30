/**
 * What `claude auth status --json` says of Claude Code's sign-in: whether there is one, for the list of what it offers
 * (`runner:models`, T-1454), and whose, where a computer has several (claudeAccounts.ts, T-2321).
 *
 * Claude Code answers its model list the same whether it is logged in or not, so a machine where it is installed and
 * never logged in looked ready to run it: the server sent it reviews (`pier task review`) whenever it was the least busy
 * machine, and each failed with "Not logged in". `claude auth status --json` says
 * `loggedIn` for a claude.ai login, an API key or a cloud provider alike; when it says false, the list is the one OAR
 * gives for a runtime that refuses to answer until someone logs in, and the daemon reports the runtime unavailable
 * ("It is not logged in on this computer."). When it says nothing usable (an older Claude Code, a timeout), the list
 * is Claude's own, as before.
 *
 * Asked where a session would run, with the environment it would have, it also says what that session would use: an
 * `ANTHROPIC_API_KEY`, or an `apiKeyHelper` in the settings there, comes before the account signed in.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

import type { Runtime } from "@botiverse/oar/browser";
import { ACCOUNT_NOT_SAID, type ClaudeAccountProblem } from "@pier/shared/protocol";

import type { SignedIn } from "./runtimeSession.ts";

/** What a program said, and how it exited: `code` is null when it could not be started, or was stopped for taking too long. */
export interface Finished {
  readonly code: number | null;
  readonly stdout: string;
}

/** Where a program runs, and what it changes of the daemon's environment: null takes a variable away. */
interface ExecPlace {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string | null>> | undefined;
}

/** Runs a program. Tests give one of their own. */
export type Exec = (file: string, args: readonly string[], timeoutMs: number, place?: ExecPlace) => Promise<Finished>;

const execProgram: Exec = (file, args, timeoutMs, { cwd, env = {} } = {}) =>
  new Promise((resolve) => {
    const placed = { cwd, env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== null)) as NodeJS.ProcessEnv };
    execFile(file, [...args], { ...placed, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout });
    });
  });

/** It answers in well under a second; the listing that follows has the rest of the daemon's minute. */
const AUTH_STATUS_TIMEOUT_MS = 10_000;

/** What it answers, or undefined when it did not say whether it is logged in. */
async function authStatus(claude: string, exec: Exec, place: ExecPlace): Promise<(Readonly<Record<string, unknown>> & { readonly loggedIn: boolean }) | undefined> {
  // It exits 1 when it is logged in nowhere.
  const status = await exec(claude, ["auth", "status", "--json"], AUTH_STATUS_TIMEOUT_MS, place);
  if (status.code !== 0 && status.code !== 1) return undefined;
  try {
    const said = JSON.parse(status.stdout) as Record<string, unknown> & { loggedIn: boolean };
    return typeof said.loggedIn === "boolean" ? said : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `claude auth status --json` says Claude Code is logged in, or undefined when it did not say. */
export const claudeLoggedIn = async (claude: string, exec: Exec = execProgram, place: ExecPlace = {}): Promise<boolean | undefined> =>
  (await authStatus(claude, exec, place))?.loggedIn;

/** Claude's runtime, its model list asked only once `claude auth status` does not say it is logged in nowhere. */
export function saysWhetherClaudeIsLoggedIn(runtime: Runtime, exec: Exec = execProgram): Runtime {
  const { listModels } = runtime;
  if (listModels === undefined) return runtime;
  return {
    ...runtime,
    listModels: async (installation, options) =>
      installation.via === "executable" && (await claudeLoggedIn(installation.command, exec, { env: options?.env })) === false
        ? { kind: "unauthenticated", detail: "claude auth status: not logged in" }
        : listModels(installation, options),
  };
}

const not = (problem: ClaudeAccountProblem, reason: string): SignedIn => ({ ok: false, problem, reason });

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/**
 * Tells one account from another, and from the same person's in another organization. It is not the email: where only
 * this is shown, nothing is said of whose the account is.
 */
const whoOf = (email: string, organization: string | undefined): string =>
  createHash("sha256").update(JSON.stringify([email.toLowerCase(), organization ?? null])).digest("hex").slice(0, 32);

/**
 * The claude.ai account Claude Code would use, started in `cwd` with `env`. Anything else it would use, such as an API
 * key, is no account of anyone's to choose, and is said to be in the way, also when an account is signed in beneath it.
 */
export async function claudeSignedIn(runtime: Runtime, { cwd, env }: { readonly cwd: string; readonly env: Readonly<Record<string, string | null>> }, exec: Exec = execProgram): Promise<SignedIn> {
  const installation = await runtime.installation?.({ env }).catch(() => undefined);
  if (installation?.kind !== "available" || installation.via !== "executable") return not("unknown", "Claude Code is not installed on this machine.");
  const status = await authStatus(installation.command, exec, { cwd, env });
  if (status === undefined) return not("unknown", ACCOUNT_NOT_SAID);
  if (!status.loggedIn) return not("signed_out", "Nobody is signed in to it.");
  if (status.authMethod !== "claude.ai" || (status.apiProvider !== undefined && status.apiProvider !== "firstParty")) {
    const instead = text(status.apiKeySource) ?? text(status.apiProvider === "firstParty" ? status.authMethod : status.apiProvider) ?? "something else";
    return not("overridden", `Claude Code would use ${instead.slice(0, 100)} instead of the account signed in.`);
  }
  const email = text(status.email);
  if (email === undefined) return not("unknown", ACCOUNT_NOT_SAID);
  const [organization, plan] = [text(status.orgName), text(status.subscriptionType)];
  return {
    ok: true,
    who: whoOf(email, text(status.orgId)),
    email,
    ...(organization === undefined ? {} : { organization }),
    ...(plan === undefined ? {} : { plan }),
  };
}
