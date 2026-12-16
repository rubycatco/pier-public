/**
 * The accounts a runtime on a machine may be signed in to, and switching it to another one (T-649; Codex with T-749).
 * The owner keeps several accounts of a runtime on a machine with magpie (github.com/yetone/magpie), which moves the
 * runtime's own sign-in between them; Pier holds no credential and only asks the machine's daemon to run magpie there. Listing and switching
 * share one pair of frames: `runtime:account_request` names `switch_to` to switch, and nothing to list. A daemon that
 * says `RUNTIME_ACCOUNTS_FEATURE` understands them; magpie may still be missing there, which the answer says.
 *
 * A switch changes what new runtime processes on the machine sign in with; one already open keeps its account until it
 * is closed. The daemon counts the sign-ins it switched to (a generation): a session opened before the latest is on the
 * account it was opened with, its turn ends say so (`account_switched` on `run:turn_end`) and count neither for nor
 * against the account the machine is on now, and it is closed and continued before its next turn.
 */

/** What one answer may hold. */
export const RUNTIME_ACCOUNT_LIMITS = {
  accounts: 50,
  /** An account as magpie names it: its email, and the organization after " · " where it has one. */
  id: 300,
  text: 200,
  reason: 500,
  /** Usage windows of one account (T-828). */
  windows: 12,
} as const;

/** How long the daemon gives magpie, and the runtime's own check of the sign-in, each; the server waits for all of it. */
export const RUNTIME_ACCOUNT_TIMING = {
  stepTimeoutMs: 40_000,
  /** Listing, or switching: a list, the switch, and the check of the sign-in after it. */
  serverWaitMs: 3 * 40_000 + 10_000,
} as const;

/** The daemon says it understands `runtime:account_request`. */
export const RUNTIME_ACCOUNTS_FEATURE = "runtime_accounts";

/**
 * The runtimes whose accounts Pier lists and switches, and magpie's name for each (`magpie accounts <agent>`). How a
 * runtime's sign-in is checked after a switch is the daemon's (daemon/src/runtime/runtimeAccounts.ts).
 */
export const MAGPIE_AGENTS: Readonly<Record<string, string>> = { claude: "claude", codex: "codex" };

/** The runtimes whose accounts Pier lists and switches. */
export const SWITCHABLE_RUNTIMES: readonly string[] = Object.keys(MAGPIE_AGENTS);

/**
 * One allowance of an account as magpie last read it (T-828), such as `5 hours`, `7 days` or `7 days · Fable`. Without
 * `unit`, `used` and `remaining` are percentages of the allowance; with one (`USD` for Claude's usage credits), amounts.
 * magpie may leave `remaining` out.
 */
export interface RuntimeAccountWindowDto {
  readonly name: string;
  readonly used: number;
  readonly remaining?: number | undefined;
  readonly unit?: string | undefined;
  readonly resets_at?: string | undefined;
}

export interface RuntimeAccountDto {
  /** magpie's name for it, which a switch names: the email, with " · " and the organization where it has one. */
  readonly id: string;
  readonly email: string;
  readonly organization?: string | undefined;
  /** A name the owner gave it in magpie. */
  readonly alias?: string | undefined;
  readonly plan?: string | undefined;
  /** The runtime is signed in to it now. */
  readonly active: boolean;
  /** Its sign-in has lapsed: it must be signed in to again on the machine before it can be switched to. */
  readonly lapsed?: boolean | undefined;
  /** The account's allowances as magpie last read them (T-828); absent when magpie reported none, or is older. */
  readonly windows?: readonly RuntimeAccountWindowDto[] | undefined;
  /** What is left of a balance, in magpie's words, such as Codex's `26010.96 credits`. */
  readonly balance?: string | undefined;
  /** When magpie last read the account's usage: it reads accounts not in use less often. */
  readonly read_at?: string | undefined;
}

/**
 * `listed`: here are the accounts. `switched`: the runtime is signed in to the account asked for now, checked by a new
 * process of the runtime's. `same`: it already was, and nothing changed. `unknown_account`, `lapsed`: nothing was
 * done. `unavailable`: magpie is not installed or did not answer, and nothing changed. `unsupported`: not this runtime,
 * or not by this daemon, which is older than the server.
 * `failed`: magpie refused, as when the keychain is locked; nothing changed. `unknown`: the switch was made or may have
 * been, and the new sign-in could not be checked: look at the list again.
 */
export const RUNTIME_ACCOUNT_OUTCOMES = ["listed", "switched", "same", "unknown_account", "lapsed", "unavailable", "unsupported", "failed", "unknown"] as const;
export type RuntimeAccountOutcome = (typeof RUNTIME_ACCOUNT_OUTCOMES)[number];

// --- Server to daemon ---

/** Lists the runtime's accounts, or switches it to `switch_to` (an account's `id`). Answered by `runtime:account_result`. */
export interface RuntimeAccountRequestFrame {
  readonly type: "runtime:account_request";
  readonly request_id: string;
  readonly runtime: string;
  readonly switch_to?: string | undefined;
}

// --- Daemon to server ---

export interface RuntimeAccountResultFrame {
  readonly type: "runtime:account_result";
  readonly request_id: string;
  readonly runtime: string;
  readonly outcome: RuntimeAccountOutcome;
  /** The accounts as they stand after the request, where they could be read. */
  readonly accounts?: readonly RuntimeAccountDto[] | undefined;
  /** For `switched`: the account the runtime was signed in to before, where it was known. */
  readonly from?: string | undefined;
  readonly reason?: string | undefined;
}

// --- HTTP ---

/** `POST /api/runners/:id/runtime-accounts/:runtime/switch`. */
export interface RuntimeAccountSwitchBody {
  readonly account: string;
}

/** `GET /api/runners/:id/runtime-accounts/:runtime` and the answer to a switch. */
export interface RuntimeAccountsResponse {
  readonly runner_id: string;
  readonly runtime: string;
  readonly outcome: RuntimeAccountOutcome;
  readonly accounts: readonly RuntimeAccountDto[];
  /** What happened, in a sentence to show. */
  readonly message?: string | undefined;
}
