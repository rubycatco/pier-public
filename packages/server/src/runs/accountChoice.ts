/**
 * The account an agent's next turn is on, as the orchestrator dispatches by it: its computer's default, or the first of its
 * own order that can be used now (accountOrder.ts, T-2322). What is still to be known of an account is asked for here, and
 * the pass that found it missing does not wait for the answer: the next one does with it.
 *
 * A turn begins at once on an account that is far from used up by what was read of it before, and it is read again meanwhile
 * (T-2589): what that says is for the next turn.
 *
 * A Run at work is left on its account while nothing known speaks against it: only a turn that is to begin has an account
 * read, and an account by an old reading is no reason to leave another. Once another account is due, the Run is given nothing
 * more, and ends when it is at rest (`heldByAccount`).
 *
 * For a Task (T-2545), only the accounts of the order that offer the model it is written with count, chosen for it or not:
 * where one of them does, the Task is placed there (placement.ts `cannotWrite`), and on another its Run could not begin.
 */

import type { AgentClaudeAccountDto, ClaudeAccountRef, RuntimeCatalogDto } from "@pier/shared/protocol";

import { firstOf, standingsOf, type OrderedAccount } from "./accountOrder.ts";
import type { AccountUsages } from "./accountUsage.ts";
import { defaultModelOf, isOnAccount, wantedAccount, type ClaudeAccountsOfRunner, type WantedAccount } from "./claudeAccounts.ts";
import type { AccountWait } from "./credentialLimits.ts";
import type { Offers } from "./placement.ts";
import type { AdmittedRun } from "./runLifecycle.ts";
import type { TaskModel } from "../tasks/taskModel.ts";

/** What of an agent decides which account it is on. */
export interface ChoosingAgent {
  readonly runtime: string | null;
  readonly model: string | null;
  readonly claudeAccounts: readonly ClaudeAccountRef[] | null;
  /** For a Task, the model it is written with, which an account has to offer. Null or left out for all else, or when it is left to the runtime. */
  readonly needs?: TaskModel | null | undefined;
}

type Limits = ReadonlyMap<string, AccountWait>;

/** An agent's own accounts as they stand now, for people; as they were chosen while its computer is not connected. */
export type ShownAccounts = (runnerId: string | null, agent: ChoosingAgent & { readonly claudeAccounts: readonly ClaudeAccountRef[] }) => Promise<readonly AgentClaudeAccountDto[]>;

export function createAccountChoice({
  accountsOn,
  offered,
  whoOffers,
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
  /** Which computers offer the model a Task is written with, by account. */
  readonly whoOffers: (needed: TaskModel) => Promise<Offers>;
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

  /** Those of the order that offer the model the Task is written with, or all of them where none does: placement says then what is missing. */
  async function offering(runnerId: string, order: readonly ClaudeAccountRef[], needed: TaskModel): Promise<readonly ClaudeAccountRef[]> {
    const offers = await whoOffers(needed);
    const those = order.filter((ref) => offers({ id: runnerId, config: {} }, { claudeAccounts: [ref] }));
    return those.length === 0 ? order : those;
  }

  /**
   * The account the agent's next turn on the runner is on, or the one it waits for (`limited`, `unavailable`). `atWork`: a
   * Run of its in a turn, for what may be added to that. Undefined for an agent without a runtime or runner.
   */
  async function of(runnerId: string | null, { runtime, model, claudeAccounts, needs }: ChoosingAgent, limits: Limits, atWork?: AdmittedRun): Promise<WantedAccount | undefined> {
    if (runnerId === null || runtime === null) return undefined;
    const order = runtime === "claude" && claudeAccounts !== null && claudeAccounts.length > 1 && needs != null ? await offering(runnerId, claudeAccounts, needs) : claudeAccounts;
    const accounts = runtime !== "claude" || order === null ? [] : await standings(runnerId, order, () => model, limits);
    const first = firstOf(accounts);
    if (first === undefined) {
      const wanted = wantedAccount(runnerId, runtime, null, await accountsOn(runnerId), daemonKnows(runnerId) === true);
      return wanted.unavailable === undefined && limits.has(wanted.key) ? { ...wanted, limited: {} } : wanted;
    }
    const { ref, wanted, standing } = first;
    /** Where a Run at work stays while the first account is not known for certain to have usage left. */
    const staysOn = (): WantedAccount | undefined => {
      const its = atWork === undefined ? undefined : accounts.find((each) => isOnAccount(each.wanted, atWork));
      return its?.standing.kind === "usable" || its?.standing.kind === "to_read" ? its.wanted : undefined;
    };
    /** Not waited for here: whoever asked is told by the next pass. */
    const readIt = (): void => {
      if (atWork === undefined && takesWork(runnerId)) void usages.read(runnerId, ref);
    };
    switch (standing.kind) {
      case "usable":
        if (standing.old !== true) return wanted;
        readIt();
        return staysOn() ?? wanted;
      case "unavailable":
        return wanted;
      case "used_up":
      case "rate_limited":
        return { ...wanted, limited: { until: standing.until } };
      case "unread":
        return { ...wanted, unavailable: "usage_unread", until: standing.until };
      case "to_read":
        readIt();
        return staysOn() ?? { ...wanted, unavailable: "usage_unread" };
    }
  }

  return {
    of,

    /**
     * The same, for what waits for no later pass (`pier exec`): the usage that is missing is read first, account by account,
     * until one can be used. An account takes two rounds at most: one that finds what the database kept, and one that reads it.
     */
    async read(runnerId: string, agent: ChoosingAgent): Promise<WantedAccount | undefined> {
      for (let round = 0; ; round += 1) {
        // oxlint-disable-next-line no-await-in-loop -- the next account only when this one is used up.
        const limits = await limitsNow();
        // oxlint-disable-next-line no-await-in-loop -- as above.
        const account = await of(runnerId, agent, limits);
        if (account?.unavailable !== "usage_unread" || account.until !== undefined || account.ref === undefined || round >= 2 * (agent.claudeAccounts?.length ?? 0)) {
          return account?.limited === undefined ? account : { ...account, limited: { until: account.limited.until ?? limits.get(account.key)?.until } };
        }
        // oxlint-disable-next-line no-await-in-loop -- as above.
        await usages.read(runnerId, account.ref);
      }
    },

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
