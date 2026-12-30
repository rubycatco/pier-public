import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { formatWakeWait, type ActorDto, type AgentDetailsResponse } from "@pier/shared/protocol";
import {
  AgentTag,
  ALERT,
  CHIP,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  TONE,
  Working,
  tabClass,
  NOTICE,
  PANEL,
  SECTION_TITLE,
} from "@pier/design/bits";

import {
  AGENT_DETAIL_TAB_LABEL,
  AGENT_DETAIL_TABS,
  compactCount,
  describeAgentHealth,
  exactCount,
  inputTokens,
  stepAgentDetailTab,
  usageInFull,
  type AgentDetailTab,
} from "../agents/agentDetails.ts";
import { accountProblem, agentAccounts, CLAUDE, heldLabel, heldWithoutLimit, limitHolding } from "../agents/claudeAccounts.ts";
import { managePaneHash } from "../paneRoute.ts";
import { hashForConversation, hashForTarget, COMPUTERS_HASH, RUNS_HASH } from "../routes.ts";
import { askEntry } from "../runs/sideQuestion.ts";
import { buildAgentWorkSnapshot, type AgentWorkSnapshot, type SlotRunEntry } from "../runs/slots.ts";
import { showsAccounts } from "./AgentClaudeAccounts.tsx";
import { AgentConfiguration, useCanEditAgent } from "./AgentConfiguration.tsx";
import { AgentMcp } from "./AgentMcp.tsx";
import { AgentMemory } from "./AgentMemory.tsx";
import { AgentAvatarButton } from "./AgentSettingsForm.tsx";
import { AgentRunsSection, AgentUsageSection, useAgentUsageController } from "./AgentUsage.tsx";
import { AgentWakes } from "./AgentWakes.tsx";
import { Avatar } from "./Avatar.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { AGENT_DETAILS_ID } from "./LazySlot.tsx";
import { AgentArchiveSection } from "./ManageAgentArchive.tsx";
import { LimitNotice } from "./Runs.tsx";
import { Transcript } from "./RunTranscript.tsx";
import { SidePane } from "./SidePane.tsx";
import { AskButton, AskPanel } from "./SideQuestion.tsx";
import { messageOf, useAgent, useManagedAgents, useNow, useRunners, useRuns } from "./session.ts";
import { useRefreshWhenAccountsReturn, useRefreshWhenLimitsEnd } from "./useRefreshWhenBack.ts";

export interface AgentDetailsProps {
  readonly handle: string;
  readonly origin?: { readonly href: string; readonly label: string };
  readonly actor?: ActorDto | undefined;
  readonly maximized: boolean;
  onToggleMaximize(): void;
  onClose(): void;
}

/** Agent details can open from a direct conversation or from a computer. */
export function AgentDetails({
  handle,
  origin,
  actor,
  maximized,
  onToggleMaximize,
  onClose,
}: AgentDetailsProps) {
  const details = useAgent(handle);
  const runsQuery = useRuns();
  const live = runsQuery.data?.runs;
  const atWorkCount =
    live?.filter((run) => run.agent_handle === handle && (run.status === "starting" || run.status === "running")).length ?? 0;
  const avatarSeed = details.data?.agent.avatar_seed ?? actor?.avatar_seed;

  return (
    <SidePane
      ariaLabel={`Details of @${handle}`}
      title="Details"
      subtitle={
        <span className="inline-flex min-w-0 items-center gap-1.5 text-sm font-medium text-ink-500 dark:text-ink-400">
          <Avatar handle={handle} agent size="tiny" seed={avatarSeed} />
          <span className="truncate">@{handle}</span>
        </span>
      }
      headerExtra={
        atWorkCount > 0 ? (
          <p className="mr-1 flex items-center gap-1.5 text-xs text-ink-500 dark:text-ink-400">
            <Working label={`@${handle} is working`} />
            <span className="hidden sm:inline">{atWorkCount === 1 ? "Working" : `${atWorkCount} working`}</span>
          </p>
        ) : undefined
      }
      backHref={origin?.href ?? hashForTarget(`@${handle}`)}
      backLabel={origin?.label ?? `Back to @${handle}`}
      maximized={maximized}
      maximizeLabel={`Maximize details of @${handle}`}
      restoreLabel={`Restore details width of @${handle}`}
      closeLabel={`Close details of @${handle}`}
      onToggleMaximize={onToggleMaximize}
      onClose={onClose}
    >
      {details.data === undefined ? (
        <div id={AGENT_DETAILS_ID} className="min-h-0 flex-1 overflow-y-auto p-4">
          {details.error === null ? (
            <p className="text-sm text-ink-500">Loading…</p>
          ) : (
            <div className="flex flex-col items-start gap-2.5">
              <p role="alert" className={ALERT}>
                {messageOf(details.error)}
              </p>
              <button type="button" className={PRIMARY_BUTTON} onClick={() => void details.refetch()}>
                Try again
              </button>
            </div>
          )}
        </div>
      ) : (
        <DetailsBody
          key={details.data.agent.id}
          details={details.data}
          actorRole={actor?.role}
          runsQuery={runsQuery}
        />
      )}
    </SidePane>
  );
}

function DetailsBody({
  details,
  actorRole,
  runsQuery,
}: {
  readonly details: AgentDetailsResponse;
  readonly actorRole: ActorDto["role"];
  readonly runsQuery: ReturnType<typeof useRuns>;
}) {
  const { agent, usage: quickUsage } = details;
  const effectiveRole = agent.role ?? actorRole;
  const limits = runsQuery.data?.limits;
  useRefreshWhenLimitsEnd([...(limits ?? []), ...(agent.usage_limit == null ? [] : [agent.usage_limit])]);

  const [tab, setTab] = useState<AgentDetailTab>("overview");
  const [usageLoaded, setUsageLoaded] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const configurationRef = useRef<HTMLElement>(null);
  // The owner's edit of its settings, closed by leaving the Overview: nothing half-typed is kept or sent.
  const [editing, setEditing] = useState(false);
  const canEdit = useCanEditAgent(agent);
  const editHere = (): void => {
    setEditing(true);
    configurationRef.current?.scrollIntoView({ block: "start", behavior: "smooth" });
  };
  const tabButtonRefs = useRef(new Map<AgentDetailTab, HTMLButtonElement>());

  const switchTab = (next: AgentDetailTab): void => {
    if (next === "runs" || next === "usage") setUsageLoaded(true);
    setEditing(false);
    setTab(next);
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
  };

  const usageEnabled = usageLoaded || tab === "runs" || tab === "usage";
  const usageController = useAgentUsageController(agent.handle, usageEnabled);

  const runnersQuery = useRunners();
  const live = runsQuery.data?.runs;
  const queued = runsQuery.data?.queued;
  // Which Claude accounts it may use is for the owner to see, by the list that says which are set for it.
  const managed = useManagedAgents(canEdit).data?.agents.find((candidate) => candidate.handle === agent.handle);
  useRefreshWhenAccountsReturn(managed === undefined ? [] : [managed]);
  const hasTimedState =
    (live?.some((run) => run.agent_handle === agent.handle) ?? false) ||
    (queued?.some((wake) => wake.agent_handle === agent.handle) ?? false) ||
    (limits !== undefined && limits.length > 0) ||
    agent.usage_limit != null ||
    (managed?.claude_accounts?.some(({ until }) => until !== undefined) ?? false);
  const nowMs = useNow(hasTimedState);

  const snapshot =
    live === undefined
      ? undefined
      : buildAgentWorkSnapshot({
          agent,
          runs: live,
          queued,
          runners: runnersQuery.data?.runners,
          nowMs,
        });

  const matchedRunner =
    agent.runner_name === null
      ? undefined
      : runnersQuery.data?.runners.find((candidate) => candidate.name === agent.runner_name);

  const home = runnersQuery.data?.runners.find((candidate) => candidate.id === managed?.runner_id);
  const accounts = managed === undefined || home === undefined ? undefined : agentAccounts(managed.claude_accounts, home, limits ?? [], nowMs);
  const held = agent.runtime === CLAUDE && accounts !== undefined ? heldWithoutLimit(accounts) : undefined;

  // The server tells its limit by the account's short name, under which somebody else may be signed in by now.
  const byAccount = agent.runtime === CLAUDE && accounts !== undefined && (limits !== undefined || held !== undefined);

  const health = describeAgentHealth({
    agent: byAccount ? { ...agent, usage_limit: limitHolding(accounts) } : agent,
    atWorkCount: snapshot?.atWork.length ?? 0,
    queuedCount: snapshot?.queued.length ?? 0,
    runner: matchedRunner,
    accountsHeld: held && heldLabel(held),
    nowMs,
  });

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const next = stepAgentDetailTab(AGENT_DETAIL_TABS, tab, event.key);
    if (next === undefined) return;
    event.preventDefault();
    switchTab(next);
    tabButtonRefs.current.get(next)?.focus({ preventScroll: true });
  };

  return (
    <>
      <div
        role="tablist"
        aria-label="Agent details sections"
        className="flex shrink-0 items-center gap-5 overflow-x-auto border-b border-hairline bg-paper px-4 text-xs"
      >
        {AGENT_DETAIL_TABS.map((item) => {
          const selected = item === tab;
          const showRunsPulse = item === "runs" && (snapshot?.atWork.length ?? 0) > 0;
          const showFilterDot = item === "runs" && !showRunsPulse && usageController.selectedGroup !== null;
          return (
            <button
              key={item}
              ref={(node) => {
                if (node === null) tabButtonRefs.current.delete(item);
                else tabButtonRefs.current.set(item, node);
              }}
              id={`agent-tab-${item}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`agent-panel-${item}`}
              tabIndex={selected ? 0 : -1}
              onClick={() => switchTab(item)}
              onKeyDown={onTabKeyDown}
              className={tabClass(selected)}
            >
              <span>{AGENT_DETAIL_TAB_LABEL[item]}</span>
              {(showRunsPulse || showFilterDot) && (
                <span
                  aria-hidden="true"
                  title={showRunsPulse ? "Has active Runs" : "Filtered to a selected group"}
                  className={`size-1.5 rounded-full ${showRunsPulse ? "bg-working" : "bg-ink-900 dark:bg-ink-50"}`}
                />
              )}
            </button>
          );
        })}
      </div>

      <div id={AGENT_DETAILS_ID} ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div role="tabpanel" id={`agent-panel-${tab}`} aria-labelledby={`agent-tab-${tab}`}>
          {tab === "overview" ? (
            <div className="divide-y divide-hairline">
              {/* 1. Identity & Status Alerts */}
              <section className="px-4 py-4">
                <div className="flex items-start gap-3">
                  {canEdit ? (
                    <AgentAvatarButton handle={agent.handle} seed={agent.avatar_seed} size="medium" runtime={agent.runtime} />
                  ) : (
                    <Avatar handle={agent.handle} agent size="medium" seed={agent.avatar_seed} runtime={agent.runtime} />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 text-base leading-snug font-semibold break-words">{agent.display_name}</p>
                      <span className={`${CHIP} ${TONE[health.tone]}`}>{health.label}</span>
                    </div>
                    <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-ink-500 dark:text-ink-400">
                      <span className="truncate">@{agent.handle}</span>
                      <AgentTag />
                      {effectiveRole === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}
                      {agent.archived_at != null && <span className={`${CHIP} ${TONE.neutral}`}>archived</span>}
                    </p>
                  </div>
                </div>

                {agent.description !== null && agent.description.trim() !== "" && (
                  <p className="mt-3 text-sm leading-relaxed break-words whitespace-pre-line text-ink-700 dark:text-ink-300">
                    {agent.description}
                  </p>
                )}

                {health.setupNotice !== null && (
                  <p
                    role="status"
                    className={`${NOTICE} mt-3 px-3 py-2 text-sm break-words`}
                  >
                    {health.setupNotice}
                    {canEdit && (
                      <>
                        {" "}
                        <button type="button" className={LINK} onClick={editHere}>
                          Set it up below
                        </button>
                        .
                      </>
                    )}
                  </p>
                )}

                {health.runnerNotice !== null && (
                  <p
                    role="status"
                    className={`${NOTICE} mt-3 px-3 py-2 text-sm break-words`}
                  >
                    {health.runnerNotice}
                    {health.runnerNotice.endsWith(".") ? " " : " · "}
                    <a className={LINK} href={COMPUTERS_HASH}>
                      Open Computers
                    </a>
                    {health.runnerNotice.endsWith(".") ? "." : ""}
                  </p>
                )}

                {held !== undefined && (
                  <p role="status" className={`${NOTICE} mt-3 px-3 py-2 text-sm break-words`}>
                    {accountProblem(held, (iso) => formatTime(iso))}{" "}
                    {showsAccounts(home, managed?.claude_accounts ?? []) || home === undefined ? (
                      <button type="button" className={LINK} onClick={editHere}>
                        Choose its account below
                      </button>
                    ) : (
                      // With no other account left there, all there is to change is the computer's default.
                      <a className={LINK} href={managePaneHash(COMPUTERS_HASH, "limits", home.id)}>
                        Change the default of {home.name}
                      </a>
                    )}
                    .
                  </p>
                )}

                {health.activeUsageLimit !== null && <LimitNotice limit={health.activeUsageLimit} className="mt-3" />}
              </section>

              {/* 2. Live Current Work & Slot Pool */}
              <AgentCurrentWork
                agent={agent}
                snapshot={snapshot}
                error={runsQuery.error}
                onOpenRunsTab={() => switchTab("runs")}
                onSetUp={canEdit ? editHere : undefined}
              />

              <AgentWakes handle={agent.handle} />

              {/* 3. Runtime & Machine Configuration, edited here by the owner (T-840) */}
              <AgentConfiguration
                ref={configurationRef}
                agent={agent}
                role={effectiveRole}
                runnerState={health.runnerState}
                runners={runnersQuery.data?.runners}
                accounts={accounts}
                editing={editing}
                onEditingChange={setEditing}
              />

              <AgentMcp handle={agent.handle} />
              {/* 4. Quick 7-day Activity Glance & Section Shortcuts */}
              <AgentActivityGlance usage={quickUsage} onSelectTab={switchTab} />
              <AgentArchiveSection handle={agent.handle} archivedAt={agent.archived_at ?? null} />
            </div>
          ) : tab === "runs" ? (
            <AgentRunsSection
              handle={agent.handle}
              controller={usageController}
              live={live}
              onOpenUsage={() => switchTab("usage")}
            />
          ) : tab === "usage" ? (
            <AgentUsageSection
              controller={usageController}
              onInspectGroupRuns={() => switchTab("runs")}
            />
          ) : (
            <AgentMemory handle={agent.handle} />
          )}
        </div>
      </div>
    </>
  );
}

function AgentCurrentWork({
  agent,
  snapshot,
  error,
  onOpenRunsTab,
  onSetUp,
}: {
  readonly agent: AgentDetailsResponse["agent"];
  readonly snapshot: AgentWorkSnapshot | undefined;
  readonly error: Error | null;
  onOpenRunsTab(): void;
  /** Opens its settings on this page, for the owner; absent for anyone else. */
  readonly onSetUp?: (() => void) | undefined;
}) {
  return (
    <section aria-label="Current work" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_TITLE}>Now</h2>
        {snapshot !== undefined && (
          <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{snapshot.headline}</span>
        )}
      </div>

      {snapshot?.pool != null && (
        <div className="mt-2 rounded-lg bg-ink-100/80 px-3 py-2.5 dark:bg-ink-800/60">
          <p className="text-xs break-words text-ink-600 dark:text-ink-400">
            Shares{" "}
            <span className="inline-flex items-center gap-1 align-text-bottom font-medium text-ink-700 dark:text-ink-300">
              <RuntimeIcon runtime={snapshot.pool.runtime} className="size-3.5" />
              <span>{snapshot.pool.runtimeLabel}</span>
            </span>{" "}
            slots on {snapshot.pool.runnerName}:{" "}
            <span
              className={`tabular-nums ${
                snapshot.pool.overLimit
                  ? "font-semibold text-amber-800 dark:text-amber-300"
                  : "font-medium text-ink-800 dark:text-ink-200"
              }`}
            >
              {snapshot.pool.summary}
            </span>
            {" · "}
            <a className={LINK} href={COMPUTERS_HASH}>
              Computers
            </a>
          </p>
          {snapshot.pool.totalLimit !== null && snapshot.pool.totalLimit > 0 && (
            <div aria-hidden="true" className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
              <div
                className={`h-full transition-[width] ${
                  snapshot.pool.overLimit
                    ? "bg-amber-500"
                    : snapshot.pool.atWorkTotal > 0
                      ? "bg-working"
                      : "bg-transparent"
                }`}
                style={{
                  width: `${Math.min(100, (snapshot.pool.atWorkTotal / snapshot.pool.totalLimit) * 100)}%`,
                }}
              />
            </div>
          )}
        </div>
      )}

      {snapshot === undefined ? (
        <p className="mt-2.5 text-sm text-ink-500">{error === null ? "Loading…" : messageOf(error)}</p>
      ) : snapshot.atWork.length === 0 && snapshot.queued.length === 0 && snapshot.idle.length === 0 ? (
        <p className="mt-2.5 text-sm text-ink-500 dark:text-ink-400">
          {agent.runtime === null || agent.runner_name === null ? (
            <>
              No active Runs. It needs a runtime and a computer before it can be woken
              {onSetUp === undefined ? (
                "."
              ) : (
                <>
                  :{" "}
                  <button type="button" className={LINK} onClick={onSetUp}>
                    set them up
                  </button>
                  .
                </>
              )}
            </>
          ) : (
            "No active Runs or waiting messages right now."
          )}
        </p>
      ) : (
        <ul className="mt-2.5 space-y-2">
          {snapshot.atWork.map((entry) => (
            <LiveWorkRunCard
              key={entry.run.id}
              entry={entry}
              handle={agent.handle}
              onOpenRunsTab={onOpenRunsTab}
            />
          ))}
          {snapshot.queued.map((entry) => (
            <li
              key={`queued-${entry.wake.conversation?.id ?? entry.wake.since}`}
              className={`${NOTICE} px-3 py-3`}
            >
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm break-words">
                <span className={`${CHIP} ${TONE.amber}`}>{entry.label}</span>
                <span className={`${CHIP} ${TONE.neutral}`}>{entry.wake.for_task ? "Task" : "Conversation"}</span>
                {entry.wake.conversation === null ? (
                  <span className="text-xs text-ink-500">in a conversation you cannot see</span>
                ) : (
                  <a className={LINK} href={hashForConversation(entry.wake.conversation)}>
                    {entry.wake.conversation.target}
                  </a>
                )}
                <span className="ml-auto text-xs text-amber-800 tabular-nums dark:text-amber-300">
                  waiting {entry.waitingFor}
                </span>
              </div>
              <p className="mt-1 text-xs break-words text-ink-600 dark:text-ink-300">
                Since {formatTime(entry.wake.since)} ·{" "}
                {entry.wake.reason === "busy" ? (
                  <BusyWaitNote target={entry.busyTarget} />
                ) : (
                  formatWakeWait(entry.wake, entry.heldBy, (iso) => formatTime(iso))
                )}
              </p>
            </li>
          ))}
          {snapshot.idle.map((entry) => (
            <LiveIdleRunCard key={entry.run.id} entry={entry} handle={agent.handle} />
          ))}
        </ul>
      )}
    </section>
  );
}

function LiveWorkRunCard({
  entry,
  handle,
  onOpenRunsTab,
}: {
  readonly entry: SlotRunEntry;
  readonly handle: string;
  onOpenRunsTab(): void;
}) {
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();
  const ask = askEntry(entry.run.side_question);

  return (
    <li className={`${PANEL} px-3 py-3`}>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm break-words">
        {entry.status === "running" && <Working label={`@${handle} is working`} />}
        <span className={`${CHIP} ${TONE.active}`}>
          {entry.status === "running" ? "working" : "starting"}
        </span>
        <span className={`${CHIP} ${TONE.neutral}`}>{entry.forTask ? "Task" : "Conversation"}</span>
        {entry.run.conversation === null ? (
          <span className="text-xs text-ink-500">in a conversation you cannot see</span>
        ) : (
          <a className={LINK} href={hashForConversation(entry.run.conversation)}>
            {entry.run.conversation.target}
          </a>
        )}
        <span className="ml-auto text-xs text-ink-500 tabular-nums">{entry.elapsed}</span>
      </div>

      {entry.activity !== null && (entry.activity.summary !== null || entry.activity.age !== null) && (
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-ink-600 dark:text-ink-300">
          {entry.activity.summary !== null && (
            <span className="min-w-0 font-mono break-words">{entry.activity.summary}</span>
          )}
          {entry.activity.age !== null && (
            <span
              className={
                entry.activity.stale
                  ? "font-medium text-amber-700 dark:text-amber-400"
                  : "text-ink-400 dark:text-ink-500"
              }
            >
              {entry.activity.summary !== null ? `· ${entry.activity.age}` : entry.activity.age}
            </span>
          )}
        </p>
      )}

      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-500 dark:text-ink-400">
        <span className="min-w-0 break-words">
          Holds 1 {entry.forTask ? "Task" : "conversation"} slot on {entry.run.runner_name}
          {entry.run.account !== undefined && ` · account ${entry.run.account}`} · started{" "}
          {formatTime(entry.run.started_at)} ·{" "}
          <a className={`${LINK} whitespace-nowrap`} href={RUNS_HASH}>
            Stop on Runs
          </a>
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={`${transcriptOpen ? PRESSED_BUTTON : OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen((now) => !now)}
          >
            {transcriptOpen ? "Hide transcript" : "Transcript"}
          </button>
          {ask.kind !== "hidden" && (
            <AskButton
              entry={ask}
              handle={handle}
              open={asking}
              onToggle={() => setAsking((now) => !now)}
              controls={askId}
              className={`${asking ? PRESSED_BUTTON : OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
            />
          )}
          <button type="button" onClick={onOpenRunsTab} className={`${OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}>
            Turns
          </button>
        </div>
      </div>

      {asking && (
        <div className="mt-2.5">
          <AskPanel
            id={askId}
            runId={entry.run.id}
            handle={handle}
            entry={ask}
            onClose={() => setAsking(false)}
          />
        </div>
      )}
      {transcriptOpen && (
        <div className="mt-2.5">
          <Transcript runId={entry.run.id} live />
        </div>
      )}
    </li>
  );
}

function LiveIdleRunCard({
  entry,
  handle,
}: {
  readonly entry: SlotRunEntry;
  readonly handle: string;
}) {
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();
  const ask = askEntry(entry.run.side_question);

  return (
    <li className={`${PANEL} px-3 py-2`}>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm break-words">
        <span className={`${CHIP} ${TONE.neutral}`}>idle</span>
        <span className={`${CHIP} ${TONE.neutral}`}>{entry.forTask ? "Task" : "Conversation"}</span>
        {entry.run.conversation === null ? (
          <span className="text-xs text-ink-500">in a conversation you cannot see</span>
        ) : (
          <a className={LINK} href={hashForConversation(entry.run.conversation)}>
            {entry.run.conversation.target}
          </a>
        )}
        <span className="ml-auto text-xs text-ink-500 tabular-nums">{entry.elapsed}</span>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-ink-500 dark:text-ink-400">
        <span className="min-w-0 break-words">
          Between turns (holds no slot) · on {entry.run.runner_name}{entry.run.account !== undefined && `, account ${entry.run.account}`}, started {formatTime(entry.run.started_at)}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={`${QUIET_BUTTON} -my-1 px-1.5 py-0.5 text-xs`}
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen((now) => !now)}
          >
            {transcriptOpen ? "Hide transcript" : "Transcript"}
          </button>
          {ask.kind !== "hidden" && (
            <AskButton
              entry={ask}
              handle={handle}
              open={asking}
              onToggle={() => setAsking((now) => !now)}
              controls={askId}
              className="-my-1 px-1.5 py-0.5 text-xs"
            />
          )}
        </div>
      </div>
      {asking && (
        <div className="mt-2">
          <AskPanel
            id={askId}
            runId={entry.run.id}
            handle={handle}
            entry={ask}
            onClose={() => setAsking(false)}
          />
        </div>
      )}
      {transcriptOpen && (
        <div className="mt-2">
          <Transcript runId={entry.run.id} live />
        </div>
      )}
    </li>
  );
}

function AgentActivityGlance({
  usage,
  onSelectTab,
}: {
  readonly usage: AgentDetailsResponse["usage"];
  onSelectTab(tab: AgentDetailTab): void;
}) {
  const week = usage.last_7_days;
  const allTime = usage.all_time;

  return (
    <section aria-label="Recent activity" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_TITLE}>Last 7 days</h2>
        <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
          {exactCount(allTime.runs)} {allTime.runs === 1 ? "Run" : "Runs"} all time
        </span>
      </div>

      <div className={`${PANEL} mt-2.5 px-3 py-3 text-xs tabular-nums`}>
        {allTime.runs === 0 ? (
          <p className="text-sm text-ink-500 dark:text-ink-400">This agent has not run yet.</p>
        ) : (
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
            <span className="font-semibold text-ink-900 dark:text-ink-100">
              {exactCount(week.runs)} {week.runs === 1 ? "Run" : "Runs"}
            </span>
            <span className="text-xs text-ink-600 dark:text-ink-300" title={usageInFull(week)}>
              {compactCount(inputTokens(week))} in ({compactCount(week.cache_read)} cached) · {compactCount(week.output)} out
            </span>
          </div>
        )}
        <div className="mt-2.5 flex flex-wrap items-center gap-2 font-sans">
          <button
            type="button"
            onClick={() => onSelectTab("runs")}
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
          >
            Inspect Runs
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("usage")}
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
          >
            Usage breakdown
          </button>
          <button
            type="button"
            onClick={() => onSelectTab("memory")}
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
          >
            Browse Memory
          </button>
        </div>
      </div>
    </section>
  );
}
