/**
 * Lists the accounts magpie keeps for a runtime on this machine, and switches the runtime's sign-in to one of them, as
 * the server asks for its owner (protocol/runtimeAccounts.ts, T-649, T-749). Pier holds no credential and reads no
 * credential file: magpie moves the runtime's own sign-in, and a new process of the runtime's says where it went.
 *
 * The steps are the same for every runtime: list (`magpie accounts <agent> --json`), switch (`magpie accounts switch
 * <agent> <account>`), check. What differs is in one entry of `checks` per runtime: how a new process of the runtime's
 * is asked which account it is signed in to. magpie's name for the runtime is in `MAGPIE_AGENTS`. Another runtime
 * magpie switches needs an entry in each, and nothing else here.
 *
 * A switch runs in the runtime's login gate (loginGate.ts): none of its sessions is opened while it is under way, and
 * the generation moves on whenever the sign-in may have changed, before the answer is sent, so that a turn's end the
 * server hears after the answer is marked when its session is on the account it was opened with. A limit reset of the
 * runtime's being spent is waited for first, and none is spent while the switch is under way (`switching`).
 *
 * The list carries what magpie last read of each account's usage (T-828): its allowances, a balance, and when it read
 * them. Only the owner is shown it, by the same request; nothing of it is kept.
 *
 * magpie may wait on a keychain prompt nobody answers (a locked keychain: about 15 s, then it gives up); each step is
 * given `RUNTIME_ACCOUNT_TIMING.stepTimeoutMs`.
 */

import { execFile } from "node:child_process";

import {
  MAGPIE_AGENTS,
  RUNTIME_ACCOUNT_LIMITS,
  RUNTIME_ACCOUNT_TIMING,
  SWITCHABLE_RUNTIMES,
  type RuntimeAccountDto,
  type RuntimeAccountRequestFrame,
  type RuntimeAccountWindowDto,
  type RuntimeAccountResultFrame,
  type RuntimeUsageDto,
} from "@pier/shared/protocol";

import { LoginGate } from "./loginGate.ts";

export interface Finished {
  /** Null when the program could not be started, or was stopped for taking too long. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** The program is not installed. */
  readonly missing: boolean;
}

/** Runs a program. Tests give one of their own. */
export type Exec = (file: string, args: readonly string[], timeoutMs: number) => Promise<Finished>;

export const execProgram: Exec = (file, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
      resolve({ code, stdout, stderr, timedOut: error !== null && error.killed === true, missing: error !== null && error.code === "ENOENT" });
    });
  });

type Answer = Omit<RuntimeAccountResultFrame, "type" | "request_id" | "runtime">;

const MAGPIE_MISSING = "magpie is not installed on this computer, so Pier cannot list or switch its accounts.";

const clip = (text: string, limit: number): string => text.trim().slice(0, limit);
/** The last line a program said, as the reason it gives. */
const lastWords = ({ stderr, stdout }: Finished): string =>
  clip((stderr.trim() || stdout.trim()).split("\n").filter((line) => line.trim() !== "").at(-1) ?? "", RUNTIME_ACCOUNT_LIMITS.reason);

/** A time magpie wrote, such as `2026-12-19T16:00:00-08:00`, in UTC; undefined when it is not one. */
const timeOf = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** An account's allowances as magpie last read them (T-828): a window it wrote oddly is left out, not the account. */
export function windowsOf(value: unknown): readonly RuntimeAccountWindowDto[] {
  if (!Array.isArray(value)) return [];
  const windows: RuntimeAccountWindowDto[] = [];
  for (const each of value as unknown[]) {
    if (typeof each !== "object" || each === null) continue;
    const { name, used, remaining, unit, resetsAt } = each as Record<string, unknown>;
    if (typeof name !== "string" || name.trim() === "" || !finite(used)) continue;
    const resets = timeOf(resetsAt);
    windows.push({
      name: clip(name, RUNTIME_ACCOUNT_LIMITS.text),
      used,
      ...(finite(remaining) ? { remaining } : {}),
      ...(typeof unit === "string" && unit.trim() !== "" ? { unit: clip(unit, 20) } : {}),
      ...(resets === undefined ? {} : { resets_at: resets }),
    });
    if (windows.length === RUNTIME_ACCOUNT_LIMITS.windows) break;
  }
  return windows;
}

/** magpie's rows (`magpie accounts <agent> --json`): `user` is the email, then " · " and the organization where there is one. */
export function accountsOf(stdout: string, agent = "claude"): readonly RuntimeAccountDto[] | undefined {
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  const accounts: RuntimeAccountDto[] = [];
  for (const row of rows as unknown[]) {
    if (typeof row !== "object" || row === null) continue;
    const { agent: of, user, alias, plan, active, lapsed, windows, balance, readAt } = row as Record<string, unknown>;
    if (of !== undefined && of !== agent) continue;
    if (typeof user !== "string" || user.trim() === "" || user.length > RUNTIME_ACCOUNT_LIMITS.id) continue;
    const [email = "", ...rest] = user.split(" · ");
    const organization = rest.join(" · ").trim();
    accounts.push({
      id: user.trim(),
      email: email.trim(),
      ...(organization === "" ? {} : { organization: clip(organization, RUNTIME_ACCOUNT_LIMITS.text) }),
      ...(typeof alias === "string" && alias.trim() !== "" ? { alias: clip(alias, RUNTIME_ACCOUNT_LIMITS.text) } : {}),
      ...(typeof plan === "string" && plan.trim() !== "" ? { plan: clip(plan, RUNTIME_ACCOUNT_LIMITS.text) } : {}),
      active: active === true,
      ...(typeof lapsed === "string" && lapsed.trim() !== "" ? { lapsed: true } : {}),
      ...usageOf(windows, balance, readAt),
    });
    if (accounts.length === RUNTIME_ACCOUNT_LIMITS.accounts) break;
  }
  return accounts;
}

/** What magpie last read of an account's usage, where it said anything (T-828). */
function usageOf(windows: unknown, balance: unknown, readAt: unknown): Pick<RuntimeAccountDto, "windows" | "balance" | "read_at"> {
  const read = windowsOf(windows);
  const at = timeOf(readAt);
  return {
    ...(read.length === 0 ? {} : { windows: read }),
    ...(typeof balance === "string" && balance.trim() !== "" ? { balance: clip(balance, RUNTIME_ACCOUNT_LIMITS.text) } : {}),
    ...(at === undefined ? {} : { read_at: at }),
  };
}

/** The account a runtime is signed in to: nothing in it when it is signed in to none. */
export interface SignedIn {
  readonly email?: string;
  readonly organization?: string;
}

/**
 * Asks a new process of the runtime's which account it is signed in to now, or answers undefined when it did not say.
 * `tellsOrganization`: its answer names the organization, so two accounts of one email can be told apart.
 */
export interface SignInCheck {
  /** The program as the owner knows it, for what Pier says of it. */
  readonly product: string;
  readonly tellsOrganization: boolean;
  signedIn(exec: Exec, timeoutMs: number): Promise<SignedIn | undefined>;
}

/** Who `claude auth status --json` says Claude Code is signed in to, or undefined when it gave no answer. */
export function signedInAs(stdout: string): SignedIn | undefined {
  let status: unknown;
  try {
    status = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof status !== "object" || status === null) return undefined;
  const { loggedIn, email, orgName } = status as Record<string, unknown>;
  if (loggedIn !== true) return loggedIn === false ? {} : undefined;
  return {
    ...(typeof email === "string" ? { email: email.trim() } : {}),
    ...(typeof orgName === "string" ? { organization: orgName.trim() } : {}),
  };
}

/** Claude Code says it itself: `claude auth status --json`, which exits 1 when it is signed in to nothing. */
export const claudeCheck = (claude = "claude"): SignInCheck => ({
  product: "Claude Code",
  tellsOrganization: true,
  async signedIn(exec, timeoutMs) {
    const status = await exec(claude, ["auth", "status", "--json"], timeoutMs);
    return status.code === 0 || status.code === 1 ? signedInAs(status.stdout) : undefined;
  },
});

/**
 * Codex's `codex login status` names no account (codex-cli 0.177.3 prints only "Logged in using ChatGPT"). Its usage
 * read does: OAR starts a new `codex app-server` and asks it `account/read`, which answers with the account's email.
 * `read` must start a read of its own, not join one begun before the switch.
 */
export const usageCheck = (product: string, read: (timeoutMs: number) => Promise<RuntimeUsageDto>): SignInCheck => ({
  product,
  tellsOrganization: false,
  async signedIn(_exec, timeoutMs) {
    const usage = await read(timeoutMs);
    if (usage.status === "reauth_required") return {};
    return usage.status === "available" && usage.account !== undefined ? { email: usage.account.trim() } : undefined;
  },
});

/** How each switchable runtime's sign-in is checked. `readUsage` starts a read of the runtime's usage of its own. */
export const signInChecks = (readUsage: (runtime: "codex", timeoutMs: number) => Promise<RuntimeUsageDto>): Readonly<Record<string, SignInCheck>> => ({
  claude: claudeCheck(),
  codex: usageCheck("Codex", (timeoutMs) => readUsage("codex", timeoutMs)),
});

const sameText = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && a.toLowerCase() === b.toLowerCase();

export interface RuntimeAccounts {
  /** Answers a `runtime:account_request`: one switch of a runtime at a time, each in its login gate. */
  answer(frame: RuntimeAccountRequestFrame, send: (frame: RuntimeAccountResultFrame) => void): Promise<void>;
  /** A switch of the runtime's sign-in is under way: which account a limit reset would be spent on is not known. */
  switching(runtime: string): boolean;
  /** The gate of the runtime's sign-in, for the sessions it opens; none for a runtime Pier does not switch. */
  gateOf(runtime: string): LoginGate | undefined;
}

export function createRuntimeAccounts({
  gates = new Map(SWITCHABLE_RUNTIMES.map((runtime) => [runtime, new LoginGate()])),
  checks,
  settled = async () => undefined,
  exec = execProgram,
  magpie = "magpie",
  stepTimeoutMs = RUNTIME_ACCOUNT_TIMING.stepTimeoutMs,
}: {
  /** Each switchable runtime's login gate, shared with the sessions it opens. */
  readonly gates?: ReadonlyMap<string, LoginGate>;
  /** How each runtime's sign-in is checked after a switch. */
  readonly checks: Readonly<Record<string, SignInCheck>>;
  /** Settles once what was being spent on the runtime's account when the switch was asked for, a limit reset, is over. */
  readonly settled?: (runtime: string) => Promise<void>;
  readonly exec?: Exec;
  readonly magpie?: string;
  readonly stepTimeoutMs?: number;
}): RuntimeAccounts {
  const underWay = new Map<string, number>();
  const gateOf = (runtime: string): LoginGate | undefined => gates.get(runtime);

  const list = async (agent: string): Promise<Answer> => {
    const listed = await exec(magpie, ["accounts", agent, "--json"], stepTimeoutMs);
    if (listed.missing) return { outcome: "unavailable", reason: MAGPIE_MISSING };
    if (listed.code !== 0) {
      return { outcome: "unavailable", reason: clip(`magpie did not list the accounts${listed.timedOut ? " in time" : ""}. ${lastWords(listed)}`, RUNTIME_ACCOUNT_LIMITS.reason) };
    }
    const accounts = accountsOf(listed.stdout, agent);
    if (accounts === undefined) return { outcome: "unavailable", reason: "magpie's list of accounts could not be read. Its version may be one Pier does not know." };
    return { outcome: "listed", accounts };
  };

  /** Switches to `wanted`, moving the generation on once the sign-in may have changed. */
  const switchTo = async (agent: string, check: SignInCheck, wanted: string, moved: () => void): Promise<Answer> => {
    const { product } = check;
    const listed = await list(agent);
    if (listed.outcome !== "listed" || listed.accounts === undefined) return listed;
    const { accounts } = listed;
    const target = accounts.find((account) => sameText(account.id, wanted));
    if (target === undefined) return { outcome: "unknown_account", accounts, reason: `magpie keeps no such ${product} account on this computer.` };
    if (target.active) return { outcome: "same", accounts };
    if (target.lapsed === true) {
      return { outcome: "lapsed", accounts, reason: "This account's sign-in has lapsed. Sign in to it again in magpie on this computer first." };
    }
    const from = accounts.find((account) => account.active)?.id;

    const switched = await exec(magpie, ["accounts", "switch", agent, target.id], stepTimeoutMs);
    if (switched.missing) return { outcome: "unavailable", accounts, reason: MAGPIE_MISSING };
    if (switched.timedOut) {
      moved();
      return { outcome: "unknown", accounts, reason: `magpie did not finish switching in time. Look at the list again to see which account ${product} is on.` };
    }
    if (switched.code !== 0) {
      return { outcome: "failed", accounts, reason: clip(`magpie did not switch: ${lastWords(switched)}`, RUNTIME_ACCOUNT_LIMITS.reason) };
    }
    // From here the runtime's sign-in is another, whatever the check below finds.
    moved();
    const after = accounts.map((account) => ({ ...account, active: account.id === target.id }));
    const now = await check.signedIn(exec, stepTimeoutMs);
    if (now === undefined) {
      return { outcome: "unknown", accounts: after, reason: `magpie switched, but ${product} did not say which account it is signed in to now.` };
    }
    if (!sameText(now.email, target.email) || (target.organization !== undefined && check.tellsOrganization && !sameText(now.organization, target.organization))) {
      const who = now.email === undefined ? "no account" : [now.email, now.organization].filter((part) => part !== undefined).join(" · ");
      return { outcome: "unknown", accounts, reason: clip(`magpie switched, but ${product} says it is signed in to ${who}.`, RUNTIME_ACCOUNT_LIMITS.reason) };
    }
    // An email alone does not say which of two accounts that share it the runtime is on.
    if (!check.tellsOrganization && accounts.filter((account) => sameText(account.email, target.email)).length > 1) {
      return { outcome: "unknown", accounts: after, reason: `magpie switched, but ${product} names only the email it is signed in to, which more than one account here has.` };
    }
    return { outcome: "switched", accounts: after, ...(from === undefined ? {} : { from }) };
  };

  return {
    switching: (runtime) => (underWay.get(runtime) ?? 0) > 0,
    gateOf,

    async answer(frame, send) {
      const { runtime } = frame;
      const reply = (answer: Answer): void => send({ type: "runtime:account_result", request_id: frame.request_id, runtime, ...answer });
      const agent = Object.hasOwn(MAGPIE_AGENTS, runtime) ? MAGPIE_AGENTS[runtime] : undefined;
      const check = Object.hasOwn(checks, runtime) ? checks[runtime] : undefined;
      const gate = gateOf(runtime);
      if (agent === undefined || check === undefined || gate === undefined) {
        return reply({ outcome: "unsupported", reason: `Pier lists and switches the accounts of ${SWITCHABLE_RUNTIMES.join(", ")} only.` });
      }
      if (frame.switch_to === undefined) return reply(await list(agent));
      const wanted = frame.switch_to;
      underWay.set(runtime, (underWay.get(runtime) ?? 0) + 1);
      try {
        await settled(runtime).catch(() => undefined);
        // Told inside the gate: no session opens between the generation moving on and the server hearing why.
        await gate.switch(async (moved) => {
          let answer: Answer;
          try {
            answer = await switchTo(agent, check, wanted, moved);
          } catch (error) {
            moved();
            answer = { outcome: "unknown", reason: clip(error instanceof Error ? error.message : String(error), RUNTIME_ACCOUNT_LIMITS.reason) };
          }
          // The Runs' processes know before the server hears, so that a turn that ends after says so (T-1138).
          await gate.told();
          reply(answer);
        });
      } finally {
        underWay.set(runtime, (underWay.get(runtime) ?? 1) - 1);
      }
    },
  };
}
