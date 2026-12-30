/**
 * The account an agent's next turn is on, as the orchestrator dispatches by it: its computer's default, or the first of its
 * own order that can be used now (accountOrder.ts, T-2322). What is still to be known of an account is asked for here, and
 * the pass that found it missing does not wait for the answer: the next one does with it.
 *
 * A Run at work is left on its account while nothing known speaks against it: only a turn that is to begin has an account
 * read. Once another account is due, the Run is given nothing more, and ends when it is at rest (`heldByAccount`).
 */

import type { AgentClaudeAccountDto, ClaudeAccountRef, RuntimeCatalogDto } from "@pier/shared/protocol";

import { firstOf, standingsOf, type OrderedAccount } from "./accountOrder.ts";
import type { AccountUsages } from "./accountUsage.ts";
import { defaultModelOf, isOnAccount, wantedAccount, type ClaudeAccountsOfRunner, type WantedAccount } from "./claudeAccounts.ts";
import type { AccountWait } from "./credentialLimits.ts";
import type { AdmittedRun } from "./runLifecycle.ts";

/** What of an agent decides which account it is on. */
export interface ChoosingAgent {
  readonly runtime: string | null;
  readonly model: string | null;
  readonly claudeAccounts: readonly ClaudeAccountRef[] | null;
}

type Limits = ReadonlyMap<string, AccountWait>;

/** An agent's own accounts as they stand now, for people; as they were chosen while its computer is not connected. */
export type ShownAccounts = (runnerId: string | null, agent: ChoosingAgent & { readonly claudeAccounts: readonly ClaudeAccountRef[] }) => Promise<readonly AgentClaudeAccountDto[]>;

export function createAccountChoice({
  accountsOn,
  offered,
  usages,
  daemonKnows,
  carriesSessions,
  takesWork,
  limitsNow,
  now,
}: {
  readonly accountsOn: (runnerId: string) => Promise<ClaudeAccountsOfRunner>;
  /** What each account of the runner offers, by its name. */
  readonly offered: (runnerId: string) => Promise<(name: string) => RuntimeCatalogDto | undefined>;
  readonly usages: AccountUsages;
  /** The runner's daemon says `claude_accounts`; undefined while none is connected. */
  readonly daemonKnows: (runnerId: string) => boolean | undefined;
  /** It says `claude_handover`: a session of one account can go on on another there. */
  readonly carriesSessions: (runnerId: string) => boolean;
  /** The runner is given work now, of Claude too. */
  readonly takesWork: (runnerId: string) => boolean;
  /** The accounts that wait for a limit now. */
  readonly limitsNow: () => Promise<Limits>;
  readonly now: () => Date;
}) {
  const standings = async (runnerId: string, order: readonly ClaudeAccountRef[], modelOf: (account: ClaudeAccountRef) => string | null, limits: Limits): Promise<OrderedAccount[]> => {
    const on = await accountsOn(runnerId);
    return standingsOf(order, { runnerId, on, daemonKnows: daemonKnows(runnerId) === true, limits, usageOf: (account) => usages.of(runnerId, account, on), modelOf, now: now() });
  };

  /**
   * The account the agent's next turn on the runner is on, or the one it waits for (`limited`, `unavailable`). `atWork`: a
   * Run of its in a turn, for what may be added to that. Undefined for an agent without a runtime or runner.
   */
  async function of(runnerId: string | null, { runtime, model, claudeAccounts: order }: ChoosingAgent, limits: Limits, atWork?: AdmittedRun): Promise<WantedAccount | undefined> {
    if (runnerId === null || runtime === null) return undefined;
    const accounts = runtime !== "claude" || order === null ? [] : await standings(runnerId, order, () => model, limits);
    const first = firstOf(accounts);
    if (first === undefined) {
      const wanted = wantedAccount(runnerId, runtime, null, await accountsOn(runnerId), daemonKnows(runnerId) === true);
      return wanted.unavailable === undefined && limits.has(wanted.key) ? { ...wanted, limited: {} } : wanted;
    }
    const { ref, wanted, standing } = first;
    switch (standing.kind) {
      case "usable":
      case "unavailable":
        return wanted;
      case "used_up":
      case "rate_limited":
        return { ...wanted, limited: { until: standing.until } };
      case "unread":
        return { ...wanted, unavailable: "usage_unread", until: standing.until };
      case "to_read": {
        const its = atWork === undefined ? undefined : accounts.find((each) => isOnAccount(each.wanted, atWork));
        if (its?.standing.kind === "usable" || its?.standing.kind === "to_read") return its.wanted;
        if (atWork === undefined && takesWork(runnerId)) void usages.read(runnerId, ref);
        return { ...wanted, unavailable: "usage_unread" };
      }
    }
  }

  return {
    of,

    /**
     * Whether a Run in a turn is on the account its agent is to use now, and that can be used: else it is told nothing more.
     * Without `limits` they are looked up, but not for an agent with no order: what is steered into its turn never waited for one.
     */
    async keeps(run: AdmittedRun & ChoosingAgent & { readonly runnerId: string }, limits?: Limits): Promise<boolean> {
      const account = await of(run.runnerId, run, limits ?? (run.claudeAccounts === null ? new Map() : await limitsNow()), run);
      return account !== undefined && account.unavailable === undefined && account.limited === undefined && isOnAccount(account, run);
    },

    /** How the accounts of agents stand now (`ManagedAgentDto.claude_accounts`), by the same rules. Nothing is read for it. */
    async shown(): Promise<ShownAccounts> {
      const limits = await limitsNow();
      return async (runnerId, { runtime, claudeAccounts: order, model }) => {
        if (runnerId === null || daemonKnows(runnerId) === undefined) return order;
        // Of an agent of another runtime only the reviews of its Tasks run on them, each with the account's own default (runnerSelection.ts).
        const offers = runtime === "claude" ? undefined : await offered(runnerId);
        const modelOf = ({ name }: ClaudeAccountRef): string | null => (offers === undefined ? model : defaultModelOf(offers(name)));
        return (await standings(runnerId, order, modelOf, limits)).map(({ ref, standing }) => ({
          ...ref,
          standing: standing.kind,
          ...(standing.kind === "unavailable" ? { obstacle: standing.obstacle } : {}),
          ...("until" in standing && standing.until !== undefined ? { until: standing.until.toISOString() } : {}),
        }));
      };
    },

    /**
     * Whose session a Run left, for the next to go on with on another account (`RunStartFrame.resume_account`): another of the
     * agent's order, with the sign-in the Run was on. One the owner took out of it is not gone on with, nor one signed out by now.
     */
    async sourceOf(runnerId: string, { runtime, claudeAccounts: order }: ChoosingAgent): Promise<(run: AdmittedRun) => ClaudeAccountRef | undefined> {
      if (runtime !== "claude" || order === null || !carriesSessions(runnerId)) return () => undefined;
      const on = await accountsOn(runnerId);
      const usable = order.map((ref) => ({ ref, wanted: wantedAccount(runnerId, runtime, [ref], on, true) })).filter(({ wanted }) => wanted.unavailable === undefined);
      return (run) => usable.find(({ wanted }) => isOnAccount(wanted, run))?.ref;
    },
  };
}
