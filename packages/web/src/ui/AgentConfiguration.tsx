/**
 * The `Configuration` section of an agent's details page: what it runs, on which computer, with which model and role.
 * The owner edits it here, with the same form as Manage → Agents (T-840); everyone else reads it.
 */

import type { ReactNode, Ref } from "react";

import type { AgentDetailsResponse, RunnerDto } from "@pier/shared/protocol";
import { OUTLINE_BUTTON, LIST_PANEL, PANEL, SECTION_TITLE } from "@pier/design/bits";

import { runtimeName, type AgentRunnerState } from "../agents/agentDetails.ts";
import { CLAUDE, type AgentAccounts } from "../agents/claudeAccounts.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { AccountsSet, accountsLabel, showsAccounts } from "./AgentClaudeAccounts.tsx";
import { AgentSettingsForm, PANE_FORM_GRID } from "./AgentSettingsForm.tsx";
import { useManagedAgents, useSession } from "./session.ts";

const UNSET = "text-ink-500 dark:text-ink-400";

const RUNNER_DOT: Readonly<Record<AgentRunnerState, { readonly dot: string; readonly label: string }>> = {
  online: { dot: "bg-emerald-500", label: "online" },
  paused: { dot: "bg-amber-500", label: "paused" },
  draining: { dot: "bg-amber-500", label: "draining" },
  incompatible: { dot: "bg-amber-500", label: "upgrade needed" },
  offline: { dot: "bg-ink-300 dark:bg-ink-600", label: "offline" },
};

/** Whether the signed-in person may edit this agent: the owner, while it is not archived (as in Manage). */
export function useCanEditAgent(agent: AgentDetailsResponse["agent"]): boolean {
  const { me } = useSession();
  return me.kind === "human" && me.role === "owner" && agent.archived_at == null;
}

export function AgentConfiguration({
  ref,
  agent,
  role,
  runnerState,
  runners,
  accounts,
  editing,
  onEditingChange,
}: {
    readonly ref?: Ref<HTMLElement> | undefined;
    readonly agent: AgentDetailsResponse["agent"];
    readonly role: AgentDetailsResponse["agent"]["role"];
    readonly runnerState: AgentRunnerState | null;
    readonly runners: readonly RunnerDto[] | undefined;
    /** The Claude accounts it may use, once the owner's page knows them. */
    readonly accounts: AgentAccounts | undefined;
    readonly editing: boolean;
    onEditingChange(editing: boolean): void;
}) {
  const canEdit = useCanEditAgent(agent);
  // Manage's own list: it names the computer by id, which stays when a computer is renamed (T-162).
  const managed = useManagedAgents(canEdit).data?.agents.find((candidate) => candidate.handle === agent.handle);
  const home = runners?.find((runner) => runner.id === managed?.runner_id);
  const ready = managed !== undefined && runners !== undefined;
  const open = canEdit && editing && ready;

  return (
    <section ref={ref} aria-label="Configuration" className="@container scroll-mt-2 px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_TITLE}>Configuration</h2>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          {canEdit && !open && (
            <button
              type="button"
              className={`${OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
              disabled={!ready}
              aria-label={`Edit @${agent.handle}`}
              onClick={() => onEditingChange(true)}
            >
              Edit
            </button>
          )}
        </div>
      </div>

      {open ? (
        <AgentSettingsForm
          agent={managed}
          description={agent.description}
          runners={runners}
          grid={PANE_FORM_GRID}
          className={`${PANEL} mt-3 p-3`}
          escapeLayer
          onSaved={() => onEditingChange(false)}
          onCancel={() => onEditingChange(false)}
        />
      ) : (
        <dl className={`${LIST_PANEL} mt-3 text-sm`}>
          <ConfigRow name="Runtime">
            {agent.runtime === null ? (
              <span className={UNSET}>None set</span>
            ) : (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <RuntimeIcon runtime={agent.runtime} className="size-4" />
                <span className="font-medium">{runtimeName(agent.runtime)}</span>
                {runtimeName(agent.runtime) !== agent.runtime && (
                  <code className="rounded bg-ink-100 px-1.5 py-px font-mono text-[11px] text-ink-600 dark:bg-ink-800 dark:text-ink-300">
                    {agent.runtime}
                  </code>
                )}
              </span>
            )}
          </ConfigRow>
          <ConfigRow name="Model">
            {agent.model === null ? (
              <span className={UNSET}>The runtime&rsquo;s default</span>
            ) : (
              <code className="font-mono text-xs break-all text-ink-900 dark:text-ink-100">{agent.model}</code>
            )}
          </ConfigRow>
          <ConfigRow name="Effort">
            {agent.effort === null ? (
              <span className={UNSET}>The runtime&rsquo;s default</span>
            ) : (
              <span className="font-medium">{agent.effort}</span>
            )}
          </ConfigRow>
          <ConfigRow name="Runs on">
            {agent.runner_name === null ? (
              <span className={UNSET}>No computer set</span>
            ) : (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span className="font-medium break-all">{agent.runner_name}</span>
                {runnerState !== null && (
                  <span className="inline-flex items-center gap-1 text-xs text-ink-500 dark:text-ink-400">
                    <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${RUNNER_DOT[runnerState].dot}`} />
                    {RUNNER_DOT[runnerState].label}
                  </span>
                )}
              </span>
            )}
          </ConfigRow>
          {accounts !== undefined && (agent.runtime === CLAUDE || showsAccounts(home, managed?.claude_accounts ?? [])) && (
            <ConfigRow name={accountsLabel(agent.runtime)}>
              <AccountsSet set={accounts} runtime={agent.runtime} />
            </ConfigRow>
          )}
          {role === "admin" && (
            <ConfigRow name="Role">
              <span>Admin (manages channels it can see)</span>
            </ConfigRow>
          )}
          <ConfigRow name="Here since">{formatTime(agent.created_at)}</ConfigRow>
        </dl>
      )}
    </section>
  );
}

function ConfigRow({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_1fr] items-baseline gap-3 px-3 py-2">
      <dt className="text-xs text-ink-500 dark:text-ink-400">{name}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}
