import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

import {
  formatWakeWait,
  type ActorDto,
  type AgentDetailsResponse,
} from "@pier/shared/protocol";

import {
  AGENT_DETAIL_TAB_LABEL,
  agentDetailTabs,
  compactCount,
  describeAgentHealth,
  exactCount,
  inputTokens,
  resolveAgentDetailTab,
  runtimeName,
  stepAgentDetailTab,
  usageInFull,
  type AgentDetailTab,
  type AgentRunnerState,
} from "../agents/agentDetails.ts";
import { hashForConversation, hashForDebug, hashForTarget, MANAGE_HASH, RUNS_HASH } from "../routes.ts";
import { askEntry } from "../runs/sideQuestion.ts";
import { buildAgentWorkSnapshot, type AgentWorkSnapshot, type SlotRunEntry } from "../runs/slots.ts";
import { AgentMemory } from "./AgentMemory.tsx";
import { AgentRunsSection, AgentUsageSection, useAgentUsageController } from "./AgentUsage.tsx";
import {
  AgentTag,
  ALERT,
  Avatar,
  CHIP,
  formatTime,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { LimitNotice, Transcript } from "./Runs.tsx";
import { SidePane } from "./SidePane.tsx";
import { AskButton, AskPanel } from "./SideQuestion.tsx";
import {
  messageOf,
  useAgent,
  useNow,
  useRefreshWhenLimitsEnd,
  useRunners,
  useRuns,
  useSession,
} from "./session.ts";

const UNSET = "text-ink-500 dark:text-ink-400";
const SECTION_HEADING = "text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400";

/** The `id` of the scrollable panel body, referenced by the header `Details` toggle button. */
export const AGENT_DETAILS_ID = "agent-details";

const RUNNER_DOT: Readonly<Record<AgentRunnerState, { readonly dot: string; readonly label: string }>> = {
  online: { dot: "bg-emerald-500", label: "online" },
  paused: { dot: "bg-amber-500", label: "paused" },
  draining: { dot: "bg-amber-500", label: "draining" },
  incompatible: { dot: "bg-amber-500", label: "upgrade needed" },
  offline: { dot: "bg-ink-300 dark:bg-ink-600", label: "offline" },
};

function useRefreshWhenWakePauseEnds(wakePausedUntil: string | null): void {
  const queries = useQueryClient();
  const untilMs = wakePausedUntil === null ? Number.NaN : Date.parse(wakePausedUntil);
  useEffect(() => {
    if (!Number.isFinite(untilMs)) return;
    const timer = setTimeout(
      () => void queries.invalidateQueries({ queryKey: ["runs"] }),
      Math.max(0, untilMs - Date.now()) + 1_000,
    );
    return () => clearTimeout(timer);
  }, [untilMs, queries]);
}

export interface AgentDetailsProps {
  readonly handle: string;
  readonly actor?: ActorDto | undefined;
  readonly maximized: boolean;
  readonly hidden?: boolean;
  onToggleMaximize(): void;
  onClose(): void;
}

/**
 * Right-hand `SidePane` beside a direct conversation with an agent: sticky header with resize,
 * maximize/restore, and close/back controls, plus tabbed navigation across `Overview` (identity,
 * health alerts, current work, configuration), `Runs` (per-turn usage, live/ended transcripts,
 * side questions), `Usage` (token composition and Task/conversation spend), and `Memory`.
 */
export function AgentDetails({
  handle,
  actor,
  maximized,
  hidden = false,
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
      backHref={hashForTarget(`@${handle}`)}
      backLabel={`Back to @${handle}`}
      maximized={maximized}
      maximizeLabel={`Maximize details of @${handle}`}
      restoreLabel={`Restore details width of @${handle}`}
      closeLabel={`Close details of @${handle}`}
      hidden={hidden}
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
          hidden={hidden}
        />
      )}
    </SidePane>
  );
}

function DetailsBody({
  details,
  actorRole,
  runsQuery,
  hidden,
}: {
  readonly details: AgentDetailsResponse;
  readonly actorRole: ActorDto["role"];
  readonly runsQuery: ReturnType<typeof useRuns>;
  readonly hidden: boolean;
}) {
  const { agent, usage: quickUsage } = details;
  const effectiveRole = agent.role ?? actorRole;
  useRefreshWhenLimitsEnd(agent.usage_limit == null ? [] : [agent.usage_limit]);
  useRefreshWhenWakePauseEnds(agent.wake_paused_until);

  const { me } = useSession();
  const isOwner = me.kind === "human" && me.role === "owner";
  // The server refuses everyone else; the page does not offer it to them.
  const mayReadMemory = me.kind === "human" && (me.role === "owner" || me.role === "admin");

  const [tab, setTab] = useState<AgentDetailTab>("overview");
  const [usageLoaded, setUsageLoaded] = useState(false);
  const tabs = agentDetailTabs(mayReadMemory);
  const activeTab = resolveAgentDetailTab(tab, mayReadMemory);

  const scrollRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef(new Map<AgentDetailTab, HTMLButtonElement>());

  const switchTab = (next: AgentDetailTab): void => {
    const resolved = resolveAgentDetailTab(next, mayReadMemory);
    if (resolved === "runs" || resolved === "usage") setUsageLoaded(true);
    setTab(resolved);
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
  };

  const usageEnabled = usageLoaded || activeTab === "runs" || activeTab === "usage";
  const usageController = useAgentUsageController(agent.handle, usageEnabled);

  const runnersQuery = useRunners(isOwner);
  const live = runsQuery.data?.runs;
  const queued = runsQuery.data?.queued;
  const hasTimedState =
    (live?.some((run) => run.agent_handle === agent.handle) ?? false) ||
    (queued?.some((wake) => wake.agent_handle === agent.handle) ?? false) ||
    agent.wake_paused_until !== null ||
    agent.usage_limit != null;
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

  const health = describeAgentHealth({
    agent,
    atWorkCount: snapshot?.atWork.length ?? 0,
    queuedCount: snapshot?.queued.length ?? 0,
    runner: matchedRunner,
    nowMs,
  });

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const next = stepAgentDetailTab(tabs, activeTab, event.key);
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
        className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-ink-200 bg-white/60 px-3 dark:border-ink-800 dark:bg-ink-950/40"
      >
        {tabs.map((item) => {
          const selected = item === activeTab;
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
              className={`relative inline-flex h-8 shrink-0 items-center gap-1.5 px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-signal-500/50 focus-visible:ring-inset ${
                selected
                  ? "text-ink-950 after:absolute after:inset-x-1.5 after:bottom-0 after:h-0.5 after:rounded-full after:bg-signal-500 dark:text-white"
                  : "text-ink-500 hover:text-ink-800 dark:text-ink-400 dark:hover:text-ink-200"
              }`}
            >
              <span>{AGENT_DETAIL_TAB_LABEL[item]}</span>
              {(showRunsPulse || showFilterDot) && (
                <span
                  aria-hidden="true"
                  title={showRunsPulse ? "Has active Runs" : "Filtered to a selected group"}
                  className="size-1.5 rounded-full bg-signal-500"
                />
              )}
            </button>
          );
        })}
      </div>

      <div id={AGENT_DETAILS_ID} ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div role="tabpanel" id={`agent-panel-${activeTab}`} aria-labelledby={`agent-tab-${activeTab}`}>
          {activeTab === "overview" ? (
            <div className="divide-y divide-ink-200 dark:divide-ink-800">
              {/* 1. Identity & Status Alerts */}
              <section className="px-4 py-4">
                <div className="flex items-start gap-3">
                  <Avatar handle={agent.handle} agent size="medium" seed={agent.avatar_seed} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="min-w-0 text-base leading-snug font-semibold break-words">{agent.display_name}</p>
                      <span className={`${CHIP} ${TONE[health.tone]}`}>{health.label}</span>
                    </div>
                    <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-sm text-ink-500 dark:text-ink-400">
                      <span className="truncate">@{agent.handle}</span>
                      <AgentTag />
                      {effectiveRole === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}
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
                    className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm break-words text-amber-950 ring-1 ring-amber-600/20 ring-inset dark:bg-amber-950/40 dark:text-amber-100 dark:ring-amber-400/20"
                  >
                    {health.setupNotice}
                    {isOwner && (
                      <>
                        {" "}
                        <a className={LINK} href={MANAGE_HASH}>
                          Set it up in Manage
                        </a>
                        .
                      </>
                    )}
                  </p>
                )}

                {health.runnerNotice !== null && (
                  <p
                    role="status"
                    className="mt-3 rounded-lg bg-amber-50/75 px-3 py-2 text-sm break-words text-amber-950 ring-1 ring-amber-600/20 ring-inset dark:bg-amber-950/35 dark:text-amber-100 dark:ring-amber-400/20"
                  >
                    {health.runnerNotice}
                    {isOwner && (
                      <>
                        {health.runnerNotice.endsWith(".") ? " " : " · "}
                        <a className={LINK} href={MANAGE_HASH}>
                          Open Manage
                        </a>
                        {health.runnerNotice.endsWith(".") ? "." : ""}
                      </>
                    )}
                  </p>
                )}

                {health.activePausedUntil !== null && (
                  <p
                    role="status"
                    className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm break-words text-amber-950 ring-1 ring-amber-600/20 ring-inset dark:bg-amber-950/40 dark:text-amber-100 dark:ring-amber-400/20"
                  >
                    Its Runs kept failing. It is not woken again before {formatTime(health.activePausedUntil)}.
                  </p>
                )}

                {health.activeUsageLimit !== null && <LimitNotice limit={health.activeUsageLimit} className="mt-3" />}
              </section>

              {/* 2. Live Current Work & Slot Pool */}
              <AgentCurrentWork
                agent={agent}
                snapshot={snapshot}
                error={runsQuery.error}
                isOwner={isOwner}
                hidden={hidden}
                onOpenRunsTab={() => switchTab("runs")}
              />

              {/* 3. Runtime & Machine Configuration */}
              <section aria-label="Configuration" className="px-4 py-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className={SECTION_HEADING}>Configuration</h2>
                  {isOwner && (
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <a className={LINK} href={hashForDebug({ agent: agent.handle })}>
                        Wake traces
                      </a>
                      <a className={LINK} href={MANAGE_HASH}>
                        Edit in Manage
                      </a>
                    </div>
                  )}
                </div>

                <dl className="mt-2.5 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white text-sm dark:divide-ink-800/80 dark:border-ink-800 dark:bg-ink-950/60">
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
                        {health.runnerState !== null && (
                          <span className="inline-flex items-center gap-1 text-xs text-ink-500 dark:text-ink-400">
                            <span
                              aria-hidden="true"
                              className={`size-1.5 shrink-0 rounded-full ${RUNNER_DOT[health.runnerState].dot}`}
                            />
                            {RUNNER_DOT[health.runnerState].label}
                          </span>
                        )}
                      </span>
                    )}
                  </ConfigRow>
                  {effectiveRole === "admin" && (
                    <ConfigRow name="Role">
                      <span>Admin (manages channels it can see)</span>
                    </ConfigRow>
                  )}
                  <ConfigRow name="Here since">{formatTime(agent.created_at)}</ConfigRow>
                </dl>
              </section>

              {/* 4. Quick 7-day Activity Glance & Section Shortcuts */}
              <AgentActivityGlance
                usage={quickUsage}
                mayReadMemory={mayReadMemory}
                onSelectTab={switchTab}
              />
            </div>
          ) : activeTab === "runs" ? (
            <AgentRunsSection
              handle={agent.handle}
              controller={usageController}
              live={live}
              hidden={hidden}
              onOpenUsage={() => switchTab("usage")}
            />
          ) : activeTab === "usage" ? (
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

function ConfigRow({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_1fr] items-baseline gap-3 px-3 py-2">
      <dt className="text-xs text-ink-500 dark:text-ink-400">{name}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function AgentCurrentWork({
  agent,
  snapshot,
  error,
  isOwner,
  hidden,
  onOpenRunsTab,
}: {
  readonly agent: AgentDetailsResponse["agent"];
  readonly snapshot: AgentWorkSnapshot | undefined;
  readonly error: Error | null;
  readonly isOwner: boolean;
  readonly hidden: boolean;
  onOpenRunsTab(): void;
}) {
  return (
    <section aria-label="Current work" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_HEADING}>Now</h2>
        {snapshot !== undefined && (
          <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{snapshot.headline}</span>
        )}
      </div>

      {snapshot?.pool != null && (
        <div className="mt-1.5 rounded-lg border border-ink-200/80 bg-white px-3 py-2 dark:border-ink-800 dark:bg-ink-950/50">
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
            {isOwner && (
              <>
                {" · "}
                <a className={LINK} href={MANAGE_HASH}>
                  Manage
                </a>
              </>
            )}
          </p>
          {snapshot.pool.totalLimit !== null && snapshot.pool.totalLimit > 0 && (
            <div aria-hidden="true" className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
              <div
                className={`h-full transition-[width] ${
                  snapshot.pool.overLimit
                    ? "bg-amber-500"
                    : snapshot.pool.atWorkTotal > 0
                      ? "bg-signal-500"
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
          {agent.runtime === null || agent.runner_name === null
            ? "No active Runs. Set a runtime and computer in Manage before waking it."
            : "No active Runs or waiting messages right now."}
        </p>
      ) : (
        <ul className="mt-2.5 space-y-2">
          {snapshot.atWork.map((entry) => (
            <LiveWorkRunCard
              key={entry.run.id}
              entry={entry}
              handle={agent.handle}
              hidden={hidden}
              onOpenRunsTab={onOpenRunsTab}
            />
          ))}
          {snapshot.queued.map((entry) => (
            <li
              key={`queued-${entry.wake.conversation?.id ?? entry.wake.since}`}
              className="rounded-lg border border-amber-300/80 bg-amber-50/40 px-3 py-2.5 dark:border-amber-500/40 dark:bg-amber-950/20"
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
            <LiveIdleRunCard key={entry.run.id} entry={entry} handle={agent.handle} hidden={hidden} />
          ))}
        </ul>
      )}
    </section>
  );
}

function LiveWorkRunCard({
  entry,
  handle,
  hidden,
  onOpenRunsTab,
}: {
  readonly entry: SlotRunEntry;
  readonly handle: string;
  readonly hidden: boolean;
  onOpenRunsTab(): void;
}) {
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();
  const ask = askEntry(entry.run.side_question);

  return (
    <li className="rounded-lg border border-ink-200 bg-white px-3 py-2.5 dark:border-ink-800 dark:bg-ink-950/60">
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm break-words">
        {entry.status === "running" && <Working label={`@${handle} is working`} />}
        <span className={`${CHIP} ${entry.status === "running" ? TONE.sea : TONE.amber}`}>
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
          Holds 1 {entry.forTask ? "Task" : "conversation"} slot on {entry.run.runner_name} · started{" "}
          {formatTime(entry.run.started_at)} ·{" "}
          <a className={LINK} href={RUNS_HASH}>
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
            hidden={hidden}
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
  hidden,
}: {
  readonly entry: SlotRunEntry;
  readonly handle: string;
  readonly hidden: boolean;
}) {
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();
  const ask = askEntry(entry.run.side_question);

  return (
    <li className="rounded-lg border border-ink-200/80 bg-ink-50/50 px-3 py-2 dark:border-ink-800 dark:bg-ink-900/40">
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
          Between turns (holds no slot) · on {entry.run.runner_name}, started {formatTime(entry.run.started_at)}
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
            hidden={hidden}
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
  mayReadMemory,
  onSelectTab,
}: {
  readonly usage: AgentDetailsResponse["usage"];
  readonly mayReadMemory: boolean;
  onSelectTab(tab: AgentDetailTab): void;
}) {
  const week = usage.last_7_days;
  const allTime = usage.all_time;

  return (
    <section aria-label="Recent activity" className="px-4 py-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className={SECTION_HEADING}>Last 7 days</h2>
        <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">
          {exactCount(allTime.runs)} {allTime.runs === 1 ? "Run" : "Runs"} all time
        </span>
      </div>

      <div className="mt-2.5 rounded-lg border border-ink-200 bg-white px-3 py-2.5 text-xs tabular-nums dark:border-ink-800 dark:bg-ink-950/60">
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
          {mayReadMemory && (
            <button
              type="button"
              onClick={() => onSelectTab("memory")}
              className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            >
              Browse Memory
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
