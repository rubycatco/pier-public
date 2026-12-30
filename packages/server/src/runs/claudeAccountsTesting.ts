// What the test files on several Claude accounts share (T-2321, T-2322): a computer with its own sign-in and two others, as
// its daemon reports them, and the owner's choices among them. On top of orchestratorTesting.ts.

import { expect } from "vitest";

import {
  CLAUDE_ACCOUNTS_FEATURE,
  OWN_CLAUDE_ACCOUNT,
  STEER_FEATURE,
  type ClaudeAccountRef,
  type ClaudeAccountReport,
  type RuntimeCatalogDto,
} from "@pier/shared/protocol";

import { credentialLimits } from "../db/schema.ts";
import { agentHandle, allRuns, api, database, orchestrator, queued, ready, workspace } from "./orchestratorTesting.ts";

export const DIRECTORY = "/Users/ada/.pier/runtimes/claude";
export const OFFERS: RuntimeCatalogDto = { status: "ok", models: [{ id: "claude-opus-5-6", default: true }], side_question: true, isolated_panel: true };
export const signedIn = (name: string, who: string): ClaudeAccountReport => ({
  name,
  who,
  email: `${who}@example.com`,
  organization: `${who} Inc`,
  plan: "team",
  ...(name === OWN_CLAUDE_ACCOUNT ? {} : { catalog: OFFERS }),
});
export const OWN = signedIn(OWN_CLAUDE_ACCOUNT, "ada");
export const TEAM = signedIn("team", "keel");
export const SPARE = signedIn("spare", "alice");
export const ref = ({ name, who }: ClaudeAccountReport): ClaudeAccountRef => ({ name, who: who ?? "" });

export const report = (...accounts: ClaudeAccountReport[]) => orchestrator.claudeAccountsReported(workspace.runnerId, { directory: DIRECTORY, accounts });
export const connect = (active: string[] = [], receivedThrough?: Record<string, number>, more: readonly string[] = []) =>
  ready(active, receivedThrough, [CLAUDE_ACCOUNTS_FEATURE, STEER_FEATURE, ...more]);

/** Sets the accounts of an agent, in order, as the Edit form does, and lets the pass after it finish. */
export async function choose(accounts: readonly ClaudeAccountReport[], handle = agentHandle()): Promise<void> {
  const saved = await api.call(workspace.owner.token, "PATCH", `/api/agents/${handle}`, { body: { claude_accounts: accounts.map(ref) } });
  expect(saved.status, JSON.stringify(saved.error)).toBe(200);
  await orchestrator.reconcile();
}
export const pick = (account: ClaudeAccountReport | undefined, handle?: string) => choose(account === undefined ? [] : [account], handle);
export async function setDefault(account: ClaudeAccountReport | null): Promise<void> {
  const saved = await api.call(workspace.owner.token, "PATCH", `/api/runners/${workspace.runnerId}`, { body: { claude_default_account: account === null ? null : ref(account) } });
  expect(saved.status, JSON.stringify(saved.error)).toBe(200);
  await orchestrator.reconcile();
}

export const key = (account?: string) => [workspace.runnerId, "claude", ...(account === undefined ? [] : [account])].join("/");
export const limits = async () => (await database.db.select().from(credentialLimits)).map((row) => row.credentialKey).toSorted();
export const lastRun = async (agentId = workspace.agentId) => (await allRuns()).filter((run) => run.agentId === agentId).at(-1)!;
export const stoppedAtRest = (runId: string) => orchestrator.handleFrame(workspace.runnerId, { type: "run:stopped", run_id: runId, reason: "requested" });
export const waits = async () => (await queued()).map((wake) => [wake.reason, wake.account, wake.account_obstacle]);
