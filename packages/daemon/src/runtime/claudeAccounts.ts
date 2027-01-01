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
  ACCOUNT_NOT_SAID,
  CLAUDE_ACCOUNT_CHANGED,
  CLAUDE_ACCOUNT_LIMITS,
  CLAUDE_ACCOUNT_NAME,
  CLAUDE_ACCOUNT_UNCONFIRMED,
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

/** The code of what was not begun for it: only what is known of an account is held against it. */
const codeOf = ({ known }: Obstacle): string => (known ? CLAUDE_ACCOUNT_CHANGED : CLAUDE_ACCOUNT_UNCONFIRMED);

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

  /**
   * Goes on here with a session of the account `source`: copied over, and forked. That neither account is somebody else's by
   * now is known before anything is copied. Only while nothing has run is it said not to have been carried: what Claude Code
   * refuses once it has the session, such as a limit reached, is this account's own word.
   */
  const handOver = async (source: ClaudeAccountRef, { resume, ...options }: OpenSessionOptions, onEvent: Parameters<RuntimeDriver["open"]>[1]) => {
    if (resume === undefined || source.name === account.name) throw notCarried("the server named no session of another account");
    const there = { ...options.env, ...accountEnv(pierHome, source.name) };
    const blocked = await obstacle(options.cwd, there, source);
    if (blocked !== undefined) {
      if (blocked.known) throw notCarried(blocked.why);
      // No answer about the source leaves the session worth retrying and says nothing about the destination.
      throw new RuntimeRefusedError(codeOf(blocked), blocked.why);
    }
    const why = await copyClaudeSession(resume, claudeFolder(there), claudeFolder(placed(options).env)).catch((error: unknown) => {
      throw notCarried(error instanceof Error ? error.message : String(error), error);
    });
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
      const blocked = await obstacle(on.cwd, on.env);
      if (blocked !== undefined) throw new RuntimeRefusedError(codeOf(blocked), blocked.why);
      const { resumeAccount, ...here } = options;
      return resumeAccount === undefined ? driver.open(on, onEvent) : handOver(resumeAccount, here, onEvent);
    },
    ...(sideQuestion === undefined
      ? {}
      : {
          sideQuestion: async (options) => {
            const on = placed(options);
            const blocked = await obstacle(on.cwd, on.env);
            return blocked === undefined ? sideQuestion(on) : { ok: false, failure: "failed", reason: blocked.why, usage: null };
          },
        }),
    ...(runIsolatedPanel === undefined
      ? {}
      : {
          runIsolatedPanel: async (options) => {
            const on = placed(options);
            let blocked: Obstacle | undefined;
            // Asked only as its session is about to open: somebody else may have signed in while it was being prepared.
            const openInLogin: NonNullable<typeof options.openInLogin> = async (open) => {
              blocked = await obstacle(on.directory, on.env);
              if (blocked !== undefined) throw new RuntimeRefusedError(codeOf(blocked), blocked.why);
              return open();
            };
            const answer = await runIsolatedPanel({ ...on, openInLogin });
            return blocked === undefined ? answer : { ok: false, outcome: "failed", failure: codeOf(blocked), reason: blocked.why, usage: null, usageByModel: [] };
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
/**
 * For how long the last answer stands while Claude Code gives none (T-2713). It is six minutes old when the account's turn to
 * be asked about comes, and one a minute is asked for from then on. It lets nothing run: each session is confirmed as it opens.
 */
const LAST_ANSWER_STANDS_MS = 15 * 60_000;

/** What was found of an account, and by which question: they are numbered in the order they were asked. */
interface Answer {
  readonly found: SignedIn;
  readonly question: number;
}

const same = (a: SignedIn, b: SignedIn): boolean => (a.ok ? b.ok && a.who === b.who : !b.ok && a.problem === b.problem);

export interface ClaudeAccounts {
  /** Every account with what it offers, each asked now. `ownList`: the models of the computer's own, which are being listed. */
  report(ownList?: Promise<RuntimeCatalogDto>): Promise<ClaudeAccountsReport>;
  close(): void;
}

/**
 * Lists the accounts, and calls `changed` when one came, went or is somebody else's than it was last said to be. A list
 * of models that could not be read in time is the last one of the same account, and an account Claude Code says nothing of
 * for a while is still the one it last named: a busy computer is no reason to hold up all that use it.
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
  /** What Claude Code last answered of each, and when; or that it gave no answer for too long. */
  const known = new Map<string, Answer & { readonly at: number }>();
  let questions = 0;
  const lists = new Map<string, { readonly who: string; readonly catalog: RuntimeCatalogDto }>();
  /** Those reported without a list, as nobody said whose they were just then: listed as soon as somebody does. */
  const unlisted = new Set<string>();

  const names = async (): Promise<string[]> => {
    const folders = await accountFolders(pierHome);
    return folders.length === 0 ? [] : [OWN_CLAUDE_ACCOUNT, ...folders];
  };
  const askOnce = async (name: string): Promise<SignedIn> => {
    const asked = async () => (await loadDriver("claude")).signedIn?.({ cwd: pierHome, env: accountEnv(pierHome, name) });
    return (await asked().catch(() => undefined)) ?? CANNOT_SAY;
  };
  const ask = async (name: string, again = true): Promise<Answer> => {
    let question = 0;
    const once = (): Promise<SignedIn> => {
      question = questions += 1;
      return askOnce(name);
    };
    const found = await (again ? askedAgain(once) : once());
    return { found, question };
  };
  /**
   * What an account counts as now that this was found. The last answer standing in for none is not made any newer by it.
   * A look and the list may ask at the same time: what was asked first and is answered last is out of date, and changes nothing.
   */
  const learned = (name: string, { found, question }: Answer): SignedIn => {
    const last = known.get(name);
    const silent = !found.ok && found.problem === "unknown";
    const stands = silent && last?.found.ok === true && Date.now() - last.at < LAST_ANSWER_STANDS_MS;
    if (last !== undefined && (stands || question < last.question)) return last.found;
    known.set(name, { found, question, at: Date.now() });
    return found;
  };

  const lastListed = (name: string, who: string, otherwise: string): RuntimeCatalogDto => {
    const last = lists.get(name);
    return last?.who === who ? last.catalog : fitted({ status: "unavailable", reason: otherwise });
  };
  const listed = async (name: string, who: string): Promise<RuntimeCatalogDto> => {
    const asked = async () => (await loadDriver("claude")).listModels?.(pierHome, accountEnv(pierHome, name)) ?? "It cannot list its models.";
    const listing = asked().catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
    const catalog = await Promise.race([listing, sleep(listTimeoutMs, "It took too long to list its models.", { ref: false })]);
    if (typeof catalog === "string") return lastListed(name, who, catalog);
    const fits = fitted(catalog);
    if (fits.status === "ok") lists.set(name, { who, catalog: fits });
    else lists.delete(name);
    return fits;
  };

  const reportOne = async (name: string, ownList: Promise<RuntimeCatalogDto> | undefined): Promise<ClaudeAccountReport> => {
    // The computer's own is being listed with the other runtimes, since before it is asked whose it is.
    const whenListed = (questions += 1);
    const answer = await ask(name);
    const found = learned(name, answer);
    const own = name === OWN_CLAUDE_ACCOUNT;
    const question = own ? whenListed : (questions += 1);
    // Until an account is said to be theirs still, a list made now may be somebody else's.
    const catalog = own ? await ownList : found.ok && same(found, answer.found) ? await listed(name, found.who) : undefined;
    // Asked for the list, Claude Code may say that nobody is signed in any more: an answer like any other.
    const signedOut = catalog?.status === "unavailable" && catalog.signed_out === true;
    if (signedOut) learned(name, { found: { ok: false, problem: "signed_out", reason: catalog.reason }, question });
    // A listing takes up to a minute: what a look found meanwhile counts.
    const now = known.get(name)?.found ?? found;
    unlisted.delete(name);
    if (!now.ok) return { name, problem: now.problem };
    const said = (["email", "organization", "plan"] as const).flatMap((key) => (now[key] === undefined ? [] : [[key, now[key].slice(0, CLAUDE_ACCOUNT_LIMITS.text)]]));
    const account = { name, who: now.who, ...(Object.fromEntries(said) as Pick<ClaudeAccountReport, "email" | "organization" | "plan">) };
    if (own) return account;
    if (catalog !== undefined && !signedOut && same(now, found)) return { ...account, catalog };
    if (lists.get(name)?.who !== now.who) unlisted.add(name);
    return { ...account, catalog: lastListed(name, now.who, ACCOUNT_NOT_SAID) };
  };

  /** Whether an account is not what it was last said to be, or can be listed at last. */
  const look = async (): Promise<boolean> => {
    const now = await names();
    if (now.length !== known.size || now.some((name) => !known.has(name))) return true;
    for (const name of now) {
      const last = known.get(name);
      if (last === undefined || (last.found.ok && !unlisted.has(name) && Date.now() - last.at < RECHECK_MS)) continue;
      // One that was no good last time is asked once: its turn comes again in a minute.
      // oxlint-disable-next-line no-await-in-loop -- One process of Claude Code's at a time.
      const answer = await ask(name, last.found.ok);
      // What the list has said of it meanwhile counts, also that its folder is gone.
      const before = known.get(name);
      if (before === undefined) return true;
      const found = learned(name, answer);
      if (!same(found, before.found) || (unlisted.has(name) && same(found, answer.found))) return true;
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
    async report(ownList) {
      const now = await names();
      for (const name of known.keys()) if (!now.includes(name)) known.delete(name);
      return { directory: claudeAccountsDirectory(pierHome), accounts: await Promise.all(now.map((name) => reportOne(name, ownList))) };
    },
    close: () => clearInterval(timer),
  };
}
