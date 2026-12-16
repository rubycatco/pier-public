/**
 * Archiving an agent from Manage → Agents or its details page, and the archived agents with a way back (T-239,
 * T-827). Nothing wakes an archived agent and nobody can give it a Task; its handle, messages, Docs, memory and
 * settings stay.
 */

import { useState } from "react";

import type { ManagedAgentDto } from "@pier/shared/protocol";

import { runtimeName } from "../agents/agentDetails.ts";
import { splitTaskRefs } from "../agents/archived.ts";
import { hashForAgentDetails, hashForTarget } from "../routes.ts";
import { ALERT, Avatar, DANGER_BUTTON, formatTime, LINK, OUTLINE_BUTTON, PRESSED_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { LIST, NOTE, useRefresh } from "./ManageShared.tsx";
import { messageOf, useSession } from "./session.ts";

/**
 * In an agent's edit form and on its details page: Archive…, and once pressed, what it does and the button that does
 * it. A refusal names the Tasks holding the agent, each a link.
 */
export function ArchiveAgent({
  handle,
  disabled,
  triggerClassName = "ml-auto",
  onArchived,
}: {
  readonly handle: string;
  readonly disabled: boolean;
  readonly triggerClassName?: string;
  onArchived(): void;
}) {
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
        className={`${confirming ? PRESSED_BUTTON : QUIET_BUTTON} ${triggerClassName}`}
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
              <Refusal text={problem} />
            </p>
          )}
        </div>
      )}
    </>
  );
}

/** Why the server refused, with each Task it names linked. */
function Refusal({ text }: { readonly text: string }) {
  return (
    <>
      {splitTaskRefs(text).map((part, index) =>
        "task" in part ? (
          <a key={index} href={hashForTarget(part.task)} className={LINK}>
            {part.task}
          </a>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

/** Unarchive, for the archived list and the details page. What was left for the agent meanwhile may wake it. */
function UnarchiveButton({ handle, className }: { readonly handle: string; readonly className: string }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [busy, setBusy] = useState(false);
  const unarchive = (): void => {
    setBusy(true);
    api
      .unarchiveAgent(handle)
      .then(refresh, (error: unknown) => reportFailure(`@${handle} was not unarchived`, messageOf(error)))
      .finally(() => setBusy(false));
  };
  return (
    <button type="button" className={className} disabled={busy} title="What was left for it while archived may wake it" onClick={unarchive}>
      {busy ? "Unarchiving…" : "Unarchive"}
    </button>
  );
}

/**
 * The `Archive` section of an agent's details page, for the owner, who alone archives: the same archive as in Manage,
 * or, once archived, since when and the way back.
 */
export function AgentArchiveSection({ handle, archivedAt }: { readonly handle: string; readonly archivedAt: string | null }) {
  const { me } = useSession();
  if (me.kind !== "human" || me.role !== "owner") return null;
  return (
    <section aria-label="Archive" data-agent-archive className="px-4 py-4">
      <h2 className="text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400">Archive</h2>
      {archivedAt === null ? (
        <div className="mt-2 flex flex-wrap items-center gap-2.5">
          <p className={`${NOTE} min-w-0 flex-1`}>
            Done with @{handle}? Archiving stops it being woken or given Tasks, and keeps its messages, Docs and memory.
          </p>
          <ArchiveAgent handle={handle} disabled={false} triggerClassName="" onArchived={() => undefined} />
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-center gap-2.5">
          <p className={`${NOTE} min-w-0 flex-1`}>
            Archived {formatTime(archivedAt)}. Nothing wakes it and nobody can give it a Task; its messages, Docs, memory
            and settings are kept.
          </p>
          <UnarchiveButton handle={handle} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} />
        </div>
      )}
    </section>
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
  const runsOn = [agent.runtime === null ? undefined : runtimeName(agent.runtime), agent.runner_name ?? undefined].filter((part) => part !== undefined);
  return (
    <li className="flex flex-wrap items-center gap-2.5 px-3 py-2 sm:px-3.5">
      <Avatar handle={agent.handle} agent size="small" seed={agent.avatar_seed} />
      <div className="min-w-0 flex-1 text-sm">
        <span className="font-medium text-ink-600 dark:text-ink-300">@{agent.handle}</span>
        <span className="ml-2 text-xs text-ink-500 dark:text-ink-400">
          {[...runsOn, ...(agent.archived_at == null ? [] : [`archived ${formatTime(agent.archived_at)}`])].join(" · ")}
        </span>
      </div>
      <a href={hashForAgentDetails(agent.handle)} className={`${LINK} text-xs`}>
        Open details
      </a>
      <UnarchiveButton handle={agent.handle} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} />
    </li>
  );
}
