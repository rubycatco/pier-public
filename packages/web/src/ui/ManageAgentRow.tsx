import { useState } from "react";
import { claudeAccountOf, type RunnerDto } from "@pier/shared/protocol";
import { CHIP, Icon, LINK, PRESSED_BUTTON, QUIET_BUTTON, TONE, Working } from "@pier/design/bits";

import { limitNote } from "../agents/agentDetails.ts";
import { accountProblem, heldLabel, type HeldAccounts } from "../agents/claudeAccounts.ts";
import { modelLabel } from "../agents/modelChoices.ts";
import { groupQueuedWaits } from "../manage/agentRows.ts";
import { type ManagedAgentView } from "../manage/manageView.ts";
import { managePaneHash } from "../paneRoute.ts";
import { hashForAgentDetails, hashForConversation, hashForTarget } from "../routes.ts";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { AgentAvatarButton, AgentSettingsForm } from "./AgentSettingsForm.tsx";
import { ArchiveAgent } from "./ManageAgentArchive.tsx";
import { usePane } from "./PaneContext.ts";

const INITIAL_AGENT_CHANNELS_SHOWN = 8;
/** Conversations named beside one wait before the rest are counted. */
const WAIT_LINKS_SHOWN = 2;

/**
 * One agent in Manage → Agents: who it is and what it does, then where it runs and on what. Its Edit control opens
 * one panel under the row with the agent's channels, a link to its details and its settings, on the row's own surface.
 */
export function AgentRow({
  view,
  runners,
  open,
  hidden,
  onOpenChange,
}: {
  readonly view: ManagedAgentView;
  readonly runners: readonly RunnerDto[];
  readonly open: boolean;
  readonly hidden: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { agent } = view;
  const pane = usePane();
  const [showAllChannels, setShowAllChannels] = useState(false);
  const agentRunner = view.runner;

  const shownChannels = showAllChannels ? agent.channels : agent.channels.slice(0, INITIAL_AGENT_CHANNELS_SHOWN);
  const hiddenChannelsCount = agent.channels.length - shownChannels.length;

  return (
    <li hidden={hidden} className={open ? "bg-ink-50 dark:bg-ink-900/60" : undefined}>
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-1 px-3 py-2.5 wrap-anywhere @2xl:grid-cols-[auto_minmax(0,1fr)_35%_auto] @2xl:px-3.5">
        <AgentAvatarButton handle={agent.handle} seed={view.avatarSeed} size="small" />

        <div className="min-w-0">
          {/* Who, and whether it is at work now. */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <a
              className="text-sm font-semibold text-ink-900 hover:underline dark:text-ink-100"
              href={hashForTarget(`@${agent.handle}`)}
            >
              @{agent.handle}
            </a>
            {view.hasDistinctDisplayName && (
              <span className="min-w-0 truncate text-sm text-ink-500 dark:text-ink-400">{view.displayName}</span>
            )}
            {view.role === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}
            <AgentState view={view} />
          </div>

          {/* What it does. */}
          {view.description !== null && (
            <p
              className={`mt-0.5 text-[13px] leading-snug text-ink-600 dark:text-ink-300 ${open ? "break-words" : "truncate"}`}
              title={open ? undefined : view.description}
            >
              {view.description}
            </p>
          )}
        </div>

        <div className="col-span-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-500 @2xl:col-span-1 @2xl:block dark:text-ink-400">
          <div className="flex min-w-0 flex-wrap items-center gap-x-1">
            {agentRunner ? (
              <button
                type="button"
                className={`${LINK} text-left text-[13px]`}
                aria-label={`Open ${agentRunner.name} for @${agent.handle}`}
                onClick={(event) => pane.show(managePaneHash(pane.base, "computer", agentRunner.id), event.currentTarget)}
              >
                {agentRunner.name}
              </button>
            ) : agent.runner_name !== null ? (
              <span>{agent.runner_name}</span>
            ) : (
              <span className="font-medium text-amber-700 dark:text-amber-400">No computer</span>
            )}
            {view.runnerStateNote !== null && (
              <span className="font-medium text-amber-700 dark:text-amber-400">{view.runnerStateNote}</span>
            )}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 @2xl:mt-0.5">
            {agent.runtime === null ? (
              <span className="font-medium text-amber-700 dark:text-amber-400">{view.runtimeLabel}</span>
            ) : (
              <span className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
                <RuntimeIcon runtime={agent.runtime} className="size-3.5" />
                {view.runtimeLabel}
              </span>
            )}
            {agent.runtime !== null && (
              <>
                <Dot />
                <span className="break-all text-ink-700 dark:text-ink-300">{modelLabel(agentRunner, agent.runtime, agent.model, claudeAccountOf(agent.claude_accounts, agentRunner?.claude_accounts?.default_account))}</span>
              </>
            )}
            {agent.effort !== null && (
              <>
                <Dot />
                <span>{agent.effort} effort</span>
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          className={`${open ? PRESSED_BUTTON : QUIET_BUTTON} col-start-3 row-start-1 -my-0.5 shrink-0 @2xl:col-start-4`}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
          aria-label={`Edit @${agent.handle}`}
        >
          Edit
          <Icon name="chevronDown" className={`size-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      </div>

      {open && (
        <AgentSettingsForm
          agent={agent}
          description={view.description}
          runners={runners}
          className="border-t border-hairline px-3 pt-3 pb-3.5 sm:px-3.5 sm:pl-[3.25rem]"
          before={
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
              {agent.channels.length === 0 ? (
                <span>Not in any channel</span>
              ) : (
                <>
                  <span>In</span>
                  {shownChannels.map((channelName, index) => (
                    <span key={channelName}>
                      <a
                        href={hashForTarget(`#${channelName}`)}
                        className="text-ink-700 hover:text-ink-950 hover:underline dark:text-ink-300 dark:hover:text-white"
                      >
                        #{channelName}
                      </a>
                      {index < shownChannels.length - 1 && ","}
                    </span>
                  ))}
                  {hiddenChannelsCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setShowAllChannels(true)}
                      className="rounded px-1 font-medium text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                    >
                      +{hiddenChannelsCount} more
                    </button>
                  )}
                  {showAllChannels && agent.channels.length > INITIAL_AGENT_CHANNELS_SHOWN && (
                    <button
                      type="button"
                      onClick={() => setShowAllChannels(false)}
                      className="rounded px-1 font-medium text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                    >
                      Show fewer
                    </button>
                  )}
                </>
              )}
              {view.idleCount > 0 && (
                <>
                  <Dot />
                  <span className="tabular-nums">{view.idleCount} idle</span>
                </>
              )}
              <Dot />
              <a href={hashForAgentDetails(agent.handle)} className={LINK}>
                Open details
              </a>
            </div>
          }
          actions={(busy) => <ArchiveAgent handle={agent.handle} disabled={busy} onArchived={() => onOpenChange(false)} />}
          onSaved={() => onOpenChange(false)}
          onCancel={() => onOpenChange(false)}
        />
      )}
    </li>
  );
}

function Dot() {
  return (
    // Between items on one line; on a phone the line wraps, so gaps alone part them there.
    <span aria-hidden="true" className="text-ink-300 max-sm:hidden dark:text-ink-600">
      ·
    </span>
  );
}

/** Why none of its accounts can be used, unless a chip on what waits says as much. */
function AccountsHeld({ set, waits }: { readonly set: HeldAccounts; readonly waits: readonly string[] }) {
  const label = heldLabel(set);
  const { until } = set.held;
  if (until === undefined && waits.includes(label)) return null;
  return (
    <span className={`${CHIP} ${TONE.amber}`} title={accountProblem(set, (iso) => formatTime(iso))}>
      {label}
      {until !== undefined && ` until ${formatTime(until)}`}
    </span>
  );
}

/** Whether the agent is at work, waits, or is held back, each said once. */
function AgentState({ view }: { readonly view: ManagedAgentView }) {
  const { agent } = view;
  return (
    <>
      {view.working !== null && (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
          <Working label={`@${agent.handle} is working`} />
          <span className={`${CHIP} ${TONE.active}`}>
            {view.working.count > 1 ? `${view.working.count} working` : "Working"}
          </span>
          {view.working.conversation !== null && (
            <a className={LINK} href={hashForConversation(view.working.conversation)}>
              {view.working.conversation.target}
            </a>
          )}
        </span>
      )}

      {groupQueuedWaits(view.queued).map((group) => (
        <span key={group.label} className="inline-flex min-w-0 flex-wrap items-center gap-1 text-xs">
          <span className={`${CHIP} ${TONE.amber}`}>{group.label}</span>
          {group.conversations.slice(0, WAIT_LINKS_SHOWN).map((conversation, index, shown) => (
            <span key={conversation.id}>
              <a className={LINK} href={hashForConversation(conversation)}>
                {conversation.target}
              </a>
              {index < shown.length - 1 && ","}
            </span>
          ))}
          {group.conversations.length > WAIT_LINKS_SHOWN && (
            <span className="text-ink-500 tabular-nums dark:text-ink-400">+{group.conversations.length - WAIT_LINKS_SHOWN} more</span>
          )}
        </span>
      ))}

      {view.usageLimit !== null && (
        <span className={`${CHIP} ${TONE.amber}`} title={limitNote(view.usageLimit, (iso) => formatTime(iso))}>
          {view.usageLimit.failure === "rate_limited" ? "Rate limited" : "Usage limit"} until {formatTime(view.usageLimit.until)}
        </span>
      )}

      {view.accountsHeld !== null && <AccountsHeld set={view.accountsHeld} waits={view.queued.map((wake) => wake.label)} />}

      {(agent.runtime === null || agent.runner_name === null) && view.configIssue !== null && view.queued.length === 0 && (
        <span className={`${CHIP} ${TONE.amber}`}>{view.configIssue}</span>
      )}
    </>
  );
}
