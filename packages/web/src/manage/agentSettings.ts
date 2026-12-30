import type { AgentRole, AgentRuntime, ClaudeAccountRef, ManagedAgentDto, RunnerDto, UpdateAgentBody } from "@pier/shared/protocol";

import { sameOrder } from "../agents/claudeAccounts.ts";
import { descriptionChange } from "./agentDescription.ts";

interface AgentSettings {
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly role: AgentRole;
  readonly runnerId: string;
  readonly description: string;
  /** The Claude accounts set for it, in order; none for its computer's default. */
  readonly accounts: readonly ClaudeAccountRef[];
}

export function agentSettings(agent: ManagedAgentDto, description: string | null): AgentSettings {
  return {
    runtime: agent.runtime ?? "",
    model: agent.model,
    effort: agent.effort,
    role: agent.role ?? "member",
    runnerId: agent.runner_id ?? "",
    description: description ?? "",
    accounts: agent.claude_accounts ?? [],
  };
}

/** Only the form's own edits. A model and effort belong to the runtime they were chosen for. */
export function agentChange(
  opened: AgentSettings,
  edited: Omit<AgentSettings, "runnerId">,
  runner: Pick<RunnerDto, "id" | "name"> | undefined,
): UpdateAgentBody {
  const { runtime, model, effort, role, description, accounts } = edited;
  const switching = runtime !== "" && runtime !== opened.runtime;
  const tuning = model !== opened.model || effort !== opened.effort;
  return {
    ...(switching ? { runtime: runtime as AgentRuntime } : {}),
    ...(!switching && tuning ? { if_runtime: opened.runtime || null } : {}),
    ...(switching || model !== opened.model ? { model } : {}),
    ...(switching || effort !== opened.effort ? { effort } : {}),
    ...(runner !== undefined && runner.id !== opened.runnerId ? { runner: runner.name } : {}),
    // Only when the owner chose others: neither another edit nor a move to another computer changes whose accounts it uses.
    ...(sameOrder(opened.accounts, accounts) ? {} : { claude_accounts: accounts }),
    ...(role === opened.role ? {} : { role }),
    ...descriptionChange(opened.description, description),
  };
}
