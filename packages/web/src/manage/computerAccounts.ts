/**
 * The Claude accounts on a computer's card (T-2387): what each has left, the agents set to use it, and which of their work
 * is on it. What is set and what is at work are told apart, as an agent may have several accounts and a Run is on one.
 *
 * | Of an agent                                          | It stands                               |
 * |------------------------------------------------------|-----------------------------------------|
 * | what it is set to use                                | under each of those accounts            |
 * | a Run at work on one of them                         | at work, under that one                 |
 * | a Run at work on another: it was set anew meanwhile  | at work, under the runtime (`others`)   |
 * | what waits for it, where it has several              | waiting, under the runtime (`others`)   |
 */

import { isRunAtWork, OWN_CLAUDE_ACCOUNT, type RunDto } from "@pier/shared/protocol";

import { accountName, CLAUDE, type AccountUse, type AccountUser } from "../agents/claudeAccounts.ts";
import type { MapAgent } from "./computerMap.ts";
import { CANNOT_READ, type AccountReading } from "./computerSummary.ts";

/** An agent under one of its accounts, with only what is on that account. */
export interface AccountAgent {
  readonly user: AccountUser;
  readonly agent: MapAgent;
}

export interface AccountRow {
  /** What the page calls the account. */
  readonly name: string;
  readonly reading: AccountReading | undefined;
  /** Why nobody can use it now. */
  readonly problem: string | undefined;
  /** Who uses it; undefined until the agents are read, or where the reader may not see them. */
  readonly users: { readonly set: readonly AccountAgent[]; readonly byDefault: readonly AccountAgent[]; readonly reviews: boolean } | undefined;
}

type AccountRun = Pick<RunDto, "agent_handle" | "runner_id" | "runtime" | "account" | "status">;

/** Undefined where the computer has its own sign-in alone, and nothing else is set: its card is as that of any other runtime. */
export function accountRows({ runnerId, readings, uses, agents, runs }: {
  readonly runnerId: string;
  readonly readings: readonly AccountReading[];
  readonly uses: readonly AccountUse[] | undefined;
  /** Those of Claude there, with all their work. */
  readonly agents: readonly MapAgent[];
  readonly runs: readonly AccountRun[] | undefined;
}): { readonly rows: readonly AccountRow[]; readonly others: readonly MapAgent[] } | undefined {
  const atWork = (handle: string, account: string): number =>
    (runs ?? []).filter((run) =>
      // One of another runtime names no account either, and is on none of these.
      run.runner_id === runnerId && run.agent_handle === handle && run.runtime === CLAUDE && isRunAtWork(run.status) && (run.account ?? OWN_CLAUDE_ACCOUNT) === account).length;
  const under = (account: string) => (user: AccountUser): AccountAgent => ({
    user,
    agent: {
      handle: user.handle,
      atWork: atWork(user.handle, account),
      waiting: user.place === undefined ? (agents.find(({ handle }) => handle === user.handle)?.waiting ?? null) : null,
    },
  });

  const rows = uses === undefined || uses.length === 0
    ? readings.map((reading): AccountRow => ({ name: accountName(reading.account), reading, problem: undefined, users: undefined }))
    : uses.flatMap(({ name, account, set, byDefault, reviews }): AccountRow[] => {
      const reading = readings.find((each) => accountName(each.account) === accountName(name));
      // A folder nobody signed in to is no account yet, unless an agent is to use it.
      if (reading === undefined && set.length + byDefault.length === 0) return [];
      return [{
        name: accountName(name),
        reading,
        problem: account === undefined ? "Not on this computer" : account.problem === undefined ? undefined : CANNOT_READ[account.problem],
        users: {
          set: set.filter((user) => user.reviews !== true).map(under(name)),
          byDefault: byDefault.map(under(name)),
          reviews: reviews.length > 0 || set.some((user) => user.reviews),
        },
      }];
    });
  if (rows.every(({ name }) => name === accountName(OWN_CLAUDE_ACCOUNT))) return undefined;

  const others = agents.flatMap((agent) => {
    const its = rows.flatMap(({ users }) => [...(users?.set ?? []), ...(users?.byDefault ?? [])].filter(({ user }) => user.handle === agent.handle));
    if (its.length === 0) return [agent];
    const rest: MapAgent = {
      handle: agent.handle,
      atWork: agent.atWork - its.reduce((sum, each) => sum + each.agent.atWork, 0),
      waiting: its.some(({ user }) => user.place !== undefined) ? agent.waiting : null,
    };
    return rest.atWork > 0 || rest.waiting !== null ? [rest] : [];
  });
  return { rows, others };
}
