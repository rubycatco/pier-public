/**
 * The Claude accounts signed in side by side on this machine (protocol/claudeAccounts.ts, T-2321): finds their folders,
 * says who is signed in to each, and runs Claude Code on one of them.
 *
 * A folder is Claude Code's own (`CLAUDE_CONFIG_DIR`), and its owner signs in to it with Claude Code. Nothing in it is
 * read here, and nothing is shared between two but a session handed over (claudeHandover.ts): whose it is, Claude Code is
 * asked (claudeLogin.ts). On macOS it keeps the sign-in under a name made from the folder's path as given, so the path is
 * always put together the same way.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  CLAUDE_ACCOUNT_CHANGED,
  CLAUDE_ACCOUNT_LIMITS,
  CLAUDE_ACCOUNT_NAME,
  OWN_CLAUDE_ACCOUNT,
  SESSION_NOT_CARRIED,
  type ClaudeAccountRef,
  type ClaudeAccountReport,
  type ClaudeAccountsReport,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import { claudeFolder, copyClaudeSession } from "./claudeHandover.ts";
import { ResumeTargetMissingError, RuntimeRefusedError, type OpenSessionOptions, type RuntimeDriver, type RuntimeKind, type SignedIn } from "./runtimeSession.ts";

export const claudeAccountsDirectory = (pierHome: string): string => join(pierHome, "runtimes", "claude");

/** What Claude Code is given to use an account: nothing for the machine's own sign-in, which it finds without. */
const accountEnv = (pierHome: string, name: string): Readonly<Record<string, string>> =>
  name === OWN_CLAUDE_ACCOUNT ? {} : { CLAUDE_CONFIG_DIR: join(claudeAccountsDirectory(pierHome), name) };

/** The folders there are now, by name. Not a symbolic link: two names for one folder would be one account. */
async function accountFolders(pierHome: string): Promise<string[]> {
  const entries = await readdir(claudeAccountsDirectory(pierHome), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && CLAUDE_ACCOUNT_NAME.test(entry.name) && entry.name !== OWN_CLAUDE_ACCOUNT)
    .map((entry) => entry.name)
    .toSorted()
    .slice(0, CLAUDE_ACCOUNT_LIMITS.accounts - 1);
}

const CANNOT_SAY: SignedIn = { ok: false, problem: "unknown", reason: "This runtime does not say which account it is signed in to." };

/** How long after Claude Code did not say who is signed in it is asked again. It answers in 0.1 s, but not within 10 s on a busy computer. */
const AGAIN_AFTER_MS = 3_000;

/**
 * Asks once more when no answer came, so that a moment in which the computer is busy does not make an account one that
 * cannot be used (T-2403). An answer is taken at once, also that nobody or somebody else is signed in, or a key is used.
 */
async function askedAgain(ask: () => Promise<SignedIn>): Promise<SignedIn> {
  const found = await ask();
  if (found.ok || found.problem !== "unknown") return found;
  await sleep(AGAIN_AFTER_MS, undefined, { ref: false });
  return ask();
}

const notCarried = (why: string, cause?: unknown): RuntimeRefusedError =>
  new RuntimeRefusedError(SESSION_NOT_CARRIED, `The session could not be brought to this account: ${why}`, { cause });

/** Why an account cannot be used. `known`: it is so, rather than that it could not be told. */
interface Obstacle {
  readonly why: string;
  readonly known: boolean;
}

/** That an account is not signed in as chosen is no failure that may pass: the server does not ask again for it. */
const unread = ({ why, known }: Obstacle) => ({ status: known ? "reauth_required" : "unavailable", reason: why }) as const;

/**
 * `driver` on one account: each session, side question, review and usage read runs with its folder, and only after Claude
 * Code said, there and then, that the folder is signed in to the account chosen. Nothing runs on any other.
 */
export function onClaudeAccount(driver: RuntimeDriver, pierHome: string, account: ClaudeAccountRef): RuntimeDriver {
  const env = accountEnv(pierHome, account.name);
  const placed = <T extends { readonly env: Readonly<Record<string, string | null>> }>(options: T): T => ({ ...options, env: { ...options.env, ...env } });

  /** What keeps the account, or another one, from being used, or undefined when it can be. */
  const obstacle = async (cwd: string, changes: Readonly<Record<string, string | null>>, { name, who }: ClaudeAccountRef = account): Promise<Obstacle | undefined> => {
    const named = name === OWN_CLAUDE_ACCOUNT ? "the computer's own Claude sign-in" : `the Claude account ${name}`;
    // Asked of a folder that is gone, Claude Code would make it again.
    if (name !== OWN_CLAUDE_ACCOUNT && !(await accountFolders(pierHome)).includes(name)) return { why: `There is no folder for ${named} on this computer.`, known: true };
    const { signedIn } = driver;
    const found = signedIn === undefined ? CANNOT_SAY : await askedAgain(() => signedIn({ cwd, env: changes }));
    if (!found.ok) return { why: `Pier could not confirm ${named}: ${found.reason}`, known: found.problem !== "unknown" };
    return found.who === who ? undefined : { why: `Another account is signed in to ${named} now.`, known: true };
  };
  const whyNot = async (...asked: Parameters<typeof obstacle>): Promise<string | undefined> => (await obstacle(...asked))?.why;

  /**
   * Goes on here with a session of the account `source`: copied over, and forked. That neither account is somebody else's by
   * now is known before anything is copied. Only while nothing has run is it said not to have been carried: what Claude Code
   * refuses once it has the session, such as a limit reached, is this account's own word.
   */
  const handOver = async (source: ClaudeAccountRef, { resume, ...options }: OpenSessionOptions, onEvent: Parameters<RuntimeDriver["open"]>[1]) => {
    if (resume === undefined || source.name === account.name) throw notCarried("the server named no session of another account");
    const there = { ...options.env, ...accountEnv(pierHome, source.name) };
    const why =
      (await whyNot(options.cwd, there, source)) ??
      (await copyClaudeSession(resume, claudeFolder(there), claudeFolder(placed(options).env)).catch((error: unknown) => {
        throw notCarried(error instanceof Error ? error.message : String(error), error);
      }));
    if (why !== undefined) throw notCarried(why);
    try {
      return await driver.open({ ...placed(options), resume, fork: true }, onEvent);
    } catch (error) {
      throw error instanceof ResumeTargetMissingError ? notCarried(error.message, error) : error;
    }
  };

  const { sideQuestion, runIsolatedPanel, accountUsage } = driver;
  return {
    async open(options, onEvent) {
      const on = placed(options);
      const why = await whyNot(on.cwd, on.env);
      if (why !== undefined) throw new RuntimeRefusedError(CLAUDE_ACCOUNT_CHANGED, why);
      const { resumeAccount, ...here } = options;
      return resumeAccount === undefined ? driver.open(on, onEvent) : handOver(resumeAccount, here, onEvent);
    },
    ...(sideQuestion === undefined
      ? {}
      : {
          sideQuestion: async (options) => {
            const on = placed(options);
            const why = await whyNot(on.cwd, on.env);
            return why === undefined ? sideQuestion(on) : { ok: false, failure: "failed", reason: why, usage: null };
          },
        }),
    ...(runIsolatedPanel === undefined
      ? {}
      : {
          runIsolatedPanel: async (options) => {
            const on = placed(options);
            let why: string | undefined;
            // Asked only as its session is about to open: somebody else may have signed in while it was being prepared.
            const openInLogin: NonNullable<typeof options.openInLogin> = async (open) => {
              why = await whyNot(on.directory, on.env);
              if (why !== undefined) throw new RuntimeRefusedError(CLAUDE_ACCOUNT_CHANGED, why);
              return open();
            };
            const answer = await runIsolatedPanel({ ...on, openInLogin });
            return why === undefined ? answer : { ok: false, outcome: "failed", failure: CLAUDE_ACCOUNT_CHANGED, reason: why, usage: null, usageByModel: [] };
          },
        }),
    ...(accountUsage === undefined
      ? {}
      : {
          accountUsage: async ({ timeoutMs }) => {
            const before = await obstacle(pierHome, env);
            if (before !== undefined) return unread(before);
            const usage = await accountUsage({ timeoutMs, env });
            // Signed in to by someone else meanwhile: whose usage it is cannot be told.
            const after = await obstacle(pierHome, env);
            return after === undefined ? usage : unread(after);
          },
        }),
  };
}

/** How often the folders are looked at, for one that is new or was not usable. */
export const CLAUDE_ACCOUNTS_LOOK_MS = 60_000;
/** After how long a usable account is asked about again: another person may have signed in to its folder. */
const RECHECK_MS = 5 * 60_000;

const same = (a: SignedIn, b: SignedIn): boolean => (a.ok ? b.ok && a.who === b.who : !b.ok && a.problem === b.problem);

export interface ClaudeAccounts {
  /** Every account with what it offers, each asked now. */
  report(): Promise<ClaudeAccountsReport>;
  close(): void;
}

/**
 * Lists the accounts, and calls `changed` when one came, went or is somebody else's than it was last said to be. A list
 * of models that could not be read in time is the last one of the same account; who is signed in is never taken from before.
 */
export function followClaudeAccounts(options: {
  readonly pierHome: string;
  readonly loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  readonly changed: () => void;
  readonly fitted: (catalog: RuntimeCatalogDto) => RuntimeCatalogDto;
  readonly listTimeoutMs: number;
  readonly lookMs?: number | undefined;
}): ClaudeAccounts {
  const { pierHome, loadDriver, fitted, listTimeoutMs } = options;
  const known = new Map<string, { readonly found: SignedIn; readonly at: number }>();
  const lists = new Map<string, { readonly who: string; readonly catalog: RuntimeCatalogDto }>();

  const names = async (): Promise<string[]> => {
    const folders = await accountFolders(pierHome);
    return folders.length === 0 ? [] : [OWN_CLAUDE_ACCOUNT, ...folders];
  };
  const askOnce = async (name: string): Promise<SignedIn> => {
    const asked = async () => (await loadDriver("claude")).signedIn?.({ cwd: pierHome, env: accountEnv(pierHome, name) });
    return (await asked().catch(() => undefined)) ?? CANNOT_SAY;
  };
  const ask = (name: string): Promise<SignedIn> => askedAgain(() => askOnce(name));

  const listed = async (name: string, who: string): Promise<RuntimeCatalogDto> => {
    const asked = async () => (await loadDriver("claude")).listModels?.(pierHome, accountEnv(pierHome, name)) ?? "It cannot list its models.";
    const listing = asked().catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const catalog = await Promise.race([listing, sleep(listTimeoutMs, "It took too long to list its models.", { ref: false })]);
    if (typeof catalog === "string") {
      const last = lists.get(name);
      return last?.who === who ? last.catalog : fitted({ status: "unavailable", reason: catalog });
    }
    const fits = fitted(catalog);
    if (fits.status === "ok") lists.set(name, { who, catalog: fits });
    else lists.delete(name);
    return fits;
  };

  const reportOne = async (name: string): Promise<ClaudeAccountReport> => {
    const found = await ask(name);
    known.set(name, { found, at: Date.now() });
    if (!found.ok) return { name, problem: found.problem };
    const said = (["email", "organization", "plan"] as const).flatMap((key) => (found[key] === undefined ? [] : [[key, found[key].slice(0, CLAUDE_ACCOUNT_LIMITS.text)]]));
    return { name, who: found.who, ...(Object.fromEntries(said) as Pick<ClaudeAccountReport, "email" | "organization" | "plan">), ...(name === OWN_CLAUDE_ACCOUNT ? {} : { catalog: await listed(name, found.who) }) };
  };

  /** Whether an account is not what it was last said to be. */
  const look = async (): Promise<boolean> => {
    const now = await names();
    if (now.length !== known.size || now.some((name) => !known.has(name))) return true;
    for (const name of now) {
      const last = known.get(name);
      if (last === undefined || (last.found.ok && Date.now() - last.at < RECHECK_MS)) continue;
      // One that was no good last time is asked once: its turn comes again in a minute.
      // oxlint-disable-next-line no-await-in-loop -- One process of Claude Code's at a time.
      const found = await (last.found.ok ? ask(name) : askOnce(name));
      if (!same(found, last.found)) return true;
      known.set(name, { found, at: Date.now() });
    }
    return false;
  };

  let looking = false;
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    look()
      .then((differs) => differs && options.changed())
      .catch((error: unknown) => console.error("Looking at the Claude accounts failed:", error))
      .finally(() => {
        looking = false;
      });
  }, options.lookMs ?? CLAUDE_ACCOUNTS_LOOK_MS);
  timer.unref();

  return {
    async report() {
      const now = await names();
      for (const name of known.keys()) if (!now.includes(name)) known.delete(name);
      return { directory: claudeAccountsDirectory(pierHome), accounts: await Promise.all(now.map(reportOne)) };
    },
    close: () => clearInterval(timer),
  };
}
