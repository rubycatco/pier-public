/** How a computer's runtime accounts and the outcome of a switch are told on the page (ui/RuntimeAccounts.tsx, T-649). */

import { MAGPIE_AGENTS, type RuntimeAccountDto, type RuntimeAccountsResponse } from "@pier/shared/protocol";

/** The setup guide for magpie, in the public copy of Pier's repository (docs/running-agents.md). */
export const ACCOUNTS_GUIDE_URL = "https://github.com/rubycatco/pier-public/blob/main/docs/running-agents.md#switching-accounts-with-magpie";

/**
 * What the daemon runs for a runtime, as the card tells it: magpie's commands under its name for the runtime, and how
 * the new sign-in is checked (daemon/src/runtime/runtimeAccounts.ts), which is Claude's, the only one switched so.
 */
export function accountCommands(runtime: string): { readonly list: string; readonly switchTo: string; readonly add: string; readonly check: string } {
  const agent = MAGPIE_AGENTS[runtime] ?? runtime;
  return {
    list: `magpie accounts ${agent} --json`,
    switchTo: `magpie accounts switch ${agent} <account>`,
    add: `magpie accounts add ${agent}`,
    check: "claude auth status",
  };
}

/** The computer needs something before Pier can list or switch: magpie is missing or did not answer, or keeps no account. */
export function needsSetup(answer: RuntimeAccountsResponse): boolean {
  if (answer.outcome === "listed") return answer.accounts.length === 0;
  return answer.outcome === "unavailable" || answer.outcome === "failed";
}

/** The name the owner gave it first, then the email and organization. */
export function accountLabel(account: RuntimeAccountDto): string {
  const who = account.organization === undefined ? account.email : `${account.email} · ${account.organization}`;
  return account.alias === undefined || account.alias === account.email ? who : `${account.alias} (${who})`;
}

/** What to say of an answer, if anything: a switch that went through reads as fine, anything else as a warning. */
export function accountsSay(answer: RuntimeAccountsResponse): { readonly text: string; readonly tone: "fine" | "warn" } | undefined {
  if (answer.outcome === "listed") {
    if (answer.accounts.length === 0) return { text: `magpie keeps no account here yet. Add one with \`${accountCommands(answer.runtime).add}\` on the computer.`, tone: "warn" };
    if (answer.accounts.every((account) => account.active || account.lapsed === true)) {
      return { text: "There is no other account to switch to.", tone: "fine" };
    }
    return undefined;
  }
  const text = answer.message ?? (answer.outcome === "unknown" ? "It is not known whether the switch was made. Look at the accounts again." : "Nothing changed.");
  return { text, tone: answer.outcome === "switched" || answer.outcome === "same" ? "fine" : "warn" };
}
