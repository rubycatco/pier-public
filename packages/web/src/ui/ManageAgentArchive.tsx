/**
 * Archiving an agent from Manage → Agents, and the archived agents with a way back (T-239). Nothing wakes an
 * archived agent and nobody can give it a Task; its handle, messages, Docs, memory and settings stay.
 */

import { useState } from "react";

import type { ManagedAgentDto } from "@pier/shared/protocol";

import { runtimeName } from "../agents/agentDetails.ts";
import { hashForAgentDetails } from "../routes.ts";
import { ALERT, Avatar, DANGER_BUTTON, formatTime, LINK, OUTLINE_BUTTON, PRESSED_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { LIST, NOTE, useRefresh } from "./ManageShared.tsx";
import { messageOf, useSession } from "./session.ts";

/** In an agent's edit form: Archive…, and once pressed, what it does and the button that does it. */
export function ArchiveAgent({ handle, disabled, onArchived }: { readonly handle: string; readonly disabled: boolean; onArchived(): void }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  const archive = (): void => {
    setBusy(true);
    setProblem(undefined);
    api
      .archiveAgent(handle)
      .then(
        () => {
          refresh();
          onArchived();
        },
        // Refused while it has Tasks: the answer names them.
        (error: unknown) => setProblem(messageOf(error)),
      )
      .finally(() => setBusy(false));
  };

  return (
    <>
      <button
        type="button"
        aria-expanded={confirming}
        className={`${confirming ? PRESSED_BUTTON : QUIET_BUTTON} ml-auto`}
        disabled={disabled || busy}
        onClick={() => {
          setProblem(undefined);
          setConfirming((open) => !open);
        }}
      >
        Archive…
      </button>
      {confirming && (
        <div data-archive-agent className="w-full space-y-2.5 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800">
          <p className="text-xs leading-relaxed text-ink-700 dark:text-ink-300">
            Archive <span className="font-semibold">@{handle}</span>? Nothing wakes it any more: whoever mentions it or writes
            to it is told it is archived. Nobody can give it a Task, and it leaves the sidebar and the mention list. Its Runs
            stop and the returns it set are called off. Its handle, messages, Docs, memory and settings stay, and it can be
            unarchived here.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={DANGER_BUTTON} disabled={busy} onClick={archive}>
              {busy ? "Archiving…" : `Archive @${handle}`}
            </button>
            <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
          {problem !== undefined && (
            <p role="alert" className={`${ALERT} whitespace-pre-line`}>
              {problem}
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** The archived agents: what they ran on and since when, each with a way back. */
export function ArchivedAgents({ agents }: { readonly agents: readonly ManagedAgentDto[] }) {
  return (
    <div className="mt-4" data-archived-agents>
      <h3 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">
        Archived <span className="font-mono tabular-nums">{agents.length}</span>
      </h3>
      <p className={`${NOTE} mt-1`}>Nothing wakes an archived agent and nobody can give it a Task. Its messages, Docs, memory and settings are kept.</p>
      <ul className={LIST}>
        {agents.map((agent) => (
          <ArchivedAgentRow key={agent.handle} agent={agent} />
        ))}
      </ul>
    </div>
  );
}

function ArchivedAgentRow({ agent }: { readonly agent: ManagedAgentDto }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [busy, setBusy] = useState(false);
  const unarchive = (): void => {
    setBusy(true);
    api
      .unarchiveAgent(agent.handle)
      .then(refresh, (error: unknown) => reportFailure(`@${agent.handle} was not unarchived`, messageOf(error)))
      .finally(() => setBusy(false));
  };
  const runsOn = [agent.runtime === null ? undefined : runtimeName(agent.runtime), agent.runner_name ?? undefined].filter((part) => part !== undefined);
  return (
    <li className="flex flex-wrap items-center gap-2.5 px-3 py-2 sm:px-3.5">
      <Avatar handle={agent.handle} agent size="small" />
      <div className="min-w-0 flex-1 text-sm">
        <span className="font-medium text-ink-600 dark:text-ink-300">@{agent.handle}</span>
        <span className="ml-2 text-xs text-ink-500 dark:text-ink-400">
          {[...runsOn, ...(agent.archived_at == null ? [] : [`archived ${formatTime(agent.archived_at)}`])].join(" · ")}
        </span>
      </div>
      <a href={hashForAgentDetails(agent.handle)} className={`${LINK} text-xs`}>
        Open details
      </a>
      <button
        type="button"
        className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
        disabled={busy}
        title="What was left for it while archived may wake it"
        onClick={unarchive}
      >
        {busy ? "Unarchiving…" : "Unarchive"}
      </button>
    </li>
  );
}
