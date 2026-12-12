import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AGENT_RUNTIMES,
  HANDLE_PATTERN,
  type AgentRole,
  type AgentRuntime,
  type CredentialLimitDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
} from "@pier/shared/protocol";
import { limitNote, runtimeName } from "../agents/agentDetails.ts";
import { effortAfterModelChange, effortChoices, modelChoices } from "../agents/modelChoices.ts";
import { type ChannelWithAttention } from "../channels/channelDetails.ts";
import {
  ALL_COMPUTERS_FILTER,
  ALL_RUNTIMES_FILTER,
  buildAgentsSectionSummary,
  buildManagedAgentViews,
  DEFAULT_AGENT_LIST_FILTER,
  filterManagedAgents,
  type AgentActivityFilter,
  type AgentListFilter,
  type ManagedAgentView,
} from "../manage/manageView.ts";
import { hashForAgentDetails, hashForConversation, hashForTarget } from "../routes.ts";
import {
  ALERT,
  Avatar,
  CHIP,
  FIELD,
  formatTime,
  Icon,
  ICON_BUTTON_SM,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { reportFailure, Select } from "./kit.tsx";
import { ArchiveAgent, ArchivedAgents } from "./ManageAgentArchive.tsx";
import { messageOf, useActors, useManagedAgents, useSession } from "./session.ts";
import {
  DOT_BG,
  FilterSearchInput,
  FORM_CARD,
  LABEL,
  LIST,
  NAME_RULE,
  NOTE,
  SectionHead,
  useRefresh,
} from "./ManageShared.tsx";

const RUNTIME_OPTIONS = AGENT_RUNTIMES.map((runtime) => ({
  value: runtime as string,
  label: runtimeName(runtime),
  icon: <RuntimeIcon runtime={runtime} className="size-4" />,
}));

export function Agents({
  sectionRef,
  agentsQuery,
  actors,
  runners,
  channels,
  runs,
  queued,
  limits,
  nowMs,
  filter,
  filterOpen,
  onFilterChange,
  onFilterOpenChange,
}: {
  readonly sectionRef: React.RefObject<HTMLElement | null>;
  readonly agentsQuery: ReturnType<typeof useManagedAgents>;
  readonly actors: ReturnType<typeof useActors>["data"] extends infer D
    ? D extends { readonly actors: infer A }
      ? A
      : never
    : never;
  readonly runners: readonly RunnerDto[];
  readonly channels: readonly ChannelWithAttention[];
  readonly runs: readonly RunDto[];
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
  readonly filter: AgentListFilter;
  readonly filterOpen: boolean;
  onFilterChange(next: AgentListFilter): void;
  onFilterOpenChange(open: boolean): void;
}) {
  const [adding, setAdding] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  // Archived agents are listed apart, below, where they can be unarchived (T-239).
  const everyAgent = agentsQuery.data?.agents;
  const agentList = useMemo(() => everyAgent?.filter((agent) => agent.archived_at == null), [everyAgent]);
  const archivedAgents = useMemo(() => everyAgent?.filter((agent) => agent.archived_at != null) ?? [], [everyAgent]);

  const views = useMemo(
    () =>
      buildManagedAgentViews({
        agents: agentList ?? [],
        actors,
        runners,
        runs,
        queued,
        limits,
        nowMs,
      }),
    [agentList, actors, runners, runs, queued, limits, nowMs],
  );

  const sectionSummary = useMemo(() => buildAgentsSectionSummary(views), [views]);
  const filtered = useMemo(() => filterManagedAgents(views, filter, runners), [views, filter, runners]);

  const effectiveComputer = filtered.computerOptions.some((opt) => opt.value === filter.computer)
    ? filter.computer
    : ALL_COMPUTERS_FILTER;
  const effectiveRuntime = filtered.runtimeOptions.some((opt) => opt.value === filter.runtime)
    ? filter.runtime
    : ALL_RUNTIMES_FILTER;

  const toggleActivityShortcut = (target: "active" | "attention"): void => {
    if (filter.activity === target && filter.query === "" && filter.computer === ALL_COMPUTERS_FILTER && filter.runtime === ALL_RUNTIMES_FILTER) {
      onFilterChange(DEFAULT_AGENT_LIST_FILTER);
    } else {
      onFilterChange({ ...DEFAULT_AGENT_LIST_FILTER, activity: target });
      onFilterOpenChange(true);
    }
  };

  const activityTabs: readonly {
    readonly value: AgentActivityFilter;
    readonly label: string;
    readonly shortLabel?: string;
    readonly count: number;
  }[] = [
    { value: "all", label: "All", count: filtered.counts.all },
    ...(filtered.counts.totalActive > 0 || filter.activity === "active"
      ? [{ value: "active" as const, label: "Working / waiting", shortLabel: "Active", count: filtered.counts.active }]
      : []),
    ...(filtered.counts.totalAttention > 0 || filter.activity === "attention"
      ? [
          {
            value: "attention" as const,
            label: "Needs attention",
            shortLabel: "Attention",
            count: filtered.counts.attention,
          },
        ]
      : []),
    ...(filtered.counts.totalAdmin > 0 || filter.activity === "admin"
      ? [{ value: "admin" as const, label: "Admins", count: filtered.counts.admin }]
      : []),
  ];

  const openChannelNames = useMemo(
    () =>
      channels
        .map((channel) => channel.name)
        .filter((name): name is string => name !== null),
    [channels],
  );

  const canFilter = agentList !== undefined && (agentList.length > 1 || filtered.hasActiveFilter);

  return (
    <section
      ref={sectionRef}
      id="manage-agents"
      aria-labelledby="manage-agents-heading"
      className="border-t border-ink-200 pt-4 dark:border-ink-800"
    >
      <SectionHead
        id="manage-agents-heading"
        title="Agents"
        count={agentList?.length}
        summary={
          (sectionSummary.activeLabel !== null || sectionSummary.attentionLabel !== null) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {sectionSummary.activeLabel !== null && (
                <button
                  type="button"
                  aria-pressed={filter.activity === "active"}
                  onClick={() => toggleActivityShortcut("active")}
                  className={`${CHIP} cursor-pointer tabular-nums transition-colors ${
                    filter.activity === "active"
                      ? "bg-sky-100 text-sky-900 ring-sky-700/40 dark:bg-sky-900/70 dark:text-sky-100 dark:ring-sky-400/50"
                      : `${TONE.sea} hover:bg-sky-100 dark:hover:bg-sky-950`
                  }`}
                >
                  {sectionSummary.activeLabel}
                </button>
              )}
              {sectionSummary.attentionLabel !== null && (
                <button
                  type="button"
                  aria-pressed={filter.activity === "attention"}
                  onClick={() => toggleActivityShortcut("attention")}
                  className={`${CHIP} cursor-pointer tabular-nums transition-colors ${
                    filter.activity === "attention"
                      ? "bg-amber-100 text-amber-950 ring-amber-600/50 dark:bg-amber-900/70 dark:text-amber-100 dark:ring-amber-400/50"
                      : `${TONE.amber} hover:bg-amber-100 dark:hover:bg-amber-950`
                  }`}
                >
                  {sectionSummary.attentionLabel}
                </button>
              )}
            </div>
          )
        }
        action={
          <>
            {!filterOpen && filtered.hasActiveFilter && (
              <button
                type="button"
                className={QUIET_BUTTON}
                onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
              >
                Reset
              </button>
            )}
            {canFilter && (
              <button
                type="button"
                aria-expanded={filterOpen}
                aria-label="Filter agents"
                className={filterOpen || filtered.hasActiveFilter ? PRESSED_BUTTON : QUIET_BUTTON}
                onClick={() => onFilterOpenChange(!filterOpen)}
              >
                Filter
              </button>
            )}
            <button
              ref={addButtonRef}
              type="button"
              aria-expanded={adding}
              className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
              onClick={() => setAdding((open) => !open)}
              disabled={runners.length === 0}
            >
              Add an agent
            </button>
          </>
        }
      />

      {adding && <AddAgent runners={runners} channelNames={openChannelNames} onDone={closeAdd} />}

      {agentList === undefined ? (
        <p className="mt-2.5 text-sm text-ink-500">
          {agentsQuery.error === null ? "Loading…" : messageOf(agentsQuery.error)}
        </p>
      ) : agentList.length === 0 && archivedAgents.length > 0 ? (
        <p className="mt-2.5 text-sm text-ink-500 dark:text-ink-400">Every agent is archived.</p>
      ) : agentList.length === 0 ? (
        <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
          <p className="text-sm text-ink-500 dark:text-ink-400">
            {runners.length === 0
              ? "Add a computer above before creating your first agent."
              : "No agents yet. Click Add an agent above to create one."}
          </p>
        </div>
      ) : (
        <>
          {canFilter && filterOpen && (
            <div className="mt-2.5 space-y-2 rounded-lg border border-ink-200/80 bg-ink-50/70 p-2.5 dark:border-ink-800 dark:bg-ink-900/50">
              <div className="flex flex-wrap items-center gap-2">
                <FilterSearchInput
                  label="Filter agents"
                  placeholder="Search @handle, description, model, #channel…"
                  value={filter.query}
                  onChange={(query) => onFilterChange({ ...filter, query })}
                />
                {filtered.computerOptions.length > 2 && (
                  <Select
                    label="Filter agents by computer"
                    value={effectiveComputer}
                    options={filtered.computerOptions}
                    onChange={(computer) => onFilterChange({ ...filter, computer })}
                    className={`${FIELD} max-w-full min-w-36`}
                  />
                )}
                {filtered.runtimeOptions.length > 2 && (
                  <Select
                    label="Filter agents by runtime"
                    value={effectiveRuntime}
                    options={filtered.runtimeOptions.map((opt) =>
                      opt.runtime === undefined
                        ? opt
                        : { ...opt, icon: <RuntimeIcon runtime={opt.runtime} className="size-4" /> },
                    )}
                    onChange={(runtime) => onFilterChange({ ...filter, runtime })}
                    className={`${FIELD} max-w-full min-w-44`}
                  />
                )}
              </div>

              {(activityTabs.length > 1 || filtered.hasActiveFilter) && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {activityTabs.length > 1 ? (
                    <div
                      role="group"
                      aria-label="Filter agents by status"
                      className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
                    >
                      {activityTabs.map((tab) => {
                        const active = filter.activity === tab.value;
                        return (
                          <button
                            key={tab.value}
                            type="button"
                            aria-pressed={active}
                            aria-label={
                              tab.shortLabel !== undefined ? `${tab.label} (${tab.count})` : undefined
                            }
                            onClick={() => onFilterChange({ ...filter, activity: tab.value })}
                            className={`inline-flex h-5 items-center justify-center gap-1 rounded-sm px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                              active
                                ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                                : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                            }`}
                          >
                            {tab.shortLabel !== undefined ? (
                              <>
                                <span className="sm:hidden">{tab.shortLabel}</span>
                                <span className="max-sm:hidden">{tab.label}</span>
                              </>
                            ) : (
                              <span>{tab.label}</span>
                            )}
                            <span
                              className={`font-mono text-[11px] tabular-nums ${
                                active ? "text-ink-500 dark:text-ink-300" : "text-ink-400 dark:text-ink-500"
                              }`}
                            >
                              {tab.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span />
                  )}

                  {filtered.hasActiveFilter && (
                    <button
                      type="button"
                      className={`${QUIET_BUTTON} text-xs`}
                      onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
                    >
                      Reset filters
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {filtered.items.length === 0 ? (
            <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
              <p className="text-sm text-ink-500 dark:text-ink-400">No agents match this filter.</p>
              <div className="mt-3 flex justify-center">
                <button
                  type="button"
                  className={OUTLINE_BUTTON}
                  onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
                >
                  Reset filters
                </button>
              </div>
            </div>
          ) : (
            <ul className={LIST}>
              {filtered.items.map((view) => (
                <AgentRow key={view.agent.handle} view={view} runners={runners} />
              ))}
            </ul>
          )}
        </>
      )}
      {archivedAgents.length > 0 && <ArchivedAgents agents={archivedAgents} />}
    </section>
  );
}

const INITIAL_AGENT_CHANNELS_SHOWN = 8;

function AgentRow({
  view,
  runners,
}: {
  readonly view: ManagedAgentView;
  readonly runners: readonly RunnerDto[];
}) {
  const { agent } = view;
  const { api } = useSession();
  const refresh = useRefresh();
  const [editing, setEditing] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showAllChannels, setShowAllChannels] = useState(false);
  const currentRuntime = agent.runtime ?? "";
  const [runtime, setRuntime] = useState(currentRuntime);
  const [model, setModel] = useState(agent.model);
  const [effort, setEffort] = useState(agent.effort);
  // The computer chosen, by id: renamed while the form is open, it is still the one chosen, and another computer that
  // takes its old name is not (T-162). Its name now is what the move asks for.
  const currentRunnerId = agent.runner_id ?? "";
  const [runnerId, setRunnerId] = useState(currentRunnerId);
  const chosenRunner = runners.find((r) => r.id === runnerId);
  const [role, setRole] = useState<AgentRole>(agent.role ?? "member");
  const [busy, setBusy] = useState(false);

  const openEdit = (): void => {
    // From the agent as it is now: a change cancelled before is not carried into this one.
    setRuntime(currentRuntime);
    setModel(agent.model);
    setEffort(agent.effort);
    setRunnerId(currentRunnerId);
    setRole(agent.role ?? "member");
    setEditing(true);
  };

  const movingComputer = chosenRunner !== undefined && chosenRunner.id !== currentRunnerId;
  const switchingRuntime = runtime !== "" && runtime !== currentRuntime;

  const save = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    api
      .updateAgent(agent.handle, {
        // A new runtime takes the model and effort chosen with it, none meaning its defaults.
        ...(switchingRuntime ? { runtime: runtime as AgentRuntime, model, effort } : {}),
        ...(switchingRuntime || model === agent.model ? {} : { model }),
        ...(switchingRuntime || effort === agent.effort ? {} : { effort }),
        ...(movingComputer ? { runner: chosenRunner.name } : {}),
        ...(role === (agent.role ?? "member") ? {} : { role }),
      })
      .then(
        () => {
          refresh();
          setEditing(false);
        },
        (error: unknown) => reportFailure(`@${agent.handle} was not changed`, messageOf(error)),
      )
      .finally(() => setBusy(false));
  };

  const shownChannels = showAllChannels ? agent.channels : agent.channels.slice(0, INITIAL_AGENT_CHANNELS_SHOWN);
  const hiddenChannelsCount = agent.channels.length - shownChannels.length;

  return (
    <li className="px-3 py-2 sm:px-3.5 sm:py-2.5">
      <div className="flex items-start gap-2.5">
        <Avatar handle={agent.handle} agent size="small" seed={view.avatarSeed} />

        <div className="min-w-0 flex-1">
          {/* Line 1: Identity & actionable live work / limit chips */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <a
              className="text-sm font-semibold text-ink-900 hover:underline dark:text-ink-100"
              href={hashForTarget(`@${agent.handle}`)}
            >
              @{agent.handle}
            </a>
            {view.role === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}

            {view.working !== null && (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
                <Working label={`@${agent.handle} is working`} />
                <span className={`${CHIP} ${TONE.sea}`}>
                  {view.working.count > 1 ? `${view.working.count} working` : "working"}
                </span>
                {view.working.conversation !== null && (
                  <a className={LINK} href={hashForConversation(view.working.conversation)}>
                    {view.working.conversation.target}
                  </a>
                )}
              </span>
            )}

            {view.queued.map((wake, idx) => (
              <span
                key={`${wake.reason}-${wake.conversation?.id ?? idx}`}
                className="inline-flex flex-wrap items-center gap-1 text-xs"
              >
                <span className={`${CHIP} ${TONE.amber}`}>{wake.label}</span>
                {wake.conversation !== null && (
                  <a className={LINK} href={hashForConversation(wake.conversation)}>
                    {wake.conversation.target}
                  </a>
                )}
              </span>
            ))}

            {view.usageLimit !== null && (
              <span
                className={`${CHIP} ${TONE.amber}`}
                title={limitNote(view.usageLimit, (iso) => formatTime(iso))}
              >
                {view.usageLimit.failure === "rate_limited" ? "Rate limited" : "Usage limit"} until{" "}
                {formatTime(view.usageLimit.until)}
              </span>
            )}

            {view.backoffUntil !== null && (
              <span className={`${CHIP} ${TONE.amber}`}>Paused until {formatTime(view.backoffUntil)}</span>
            )}

            {(agent.runtime === null || agent.runner_name === null) &&
              view.configIssue !== null &&
              view.queued.length === 0 && <span className={`${CHIP} ${TONE.amber}`}>{view.configIssue}</span>}
          </div>

          {/* Line 2: Compact inline Runtime, Model, Effort, Computer */}
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
            {agent.runtime === null ? (
              <span className="font-medium text-amber-700 dark:text-amber-400">{view.runtimeLabel}</span>
            ) : (
              <span className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
                <RuntimeIcon runtime={agent.runtime} className="size-3.5" />
                <span>{view.runtimeLabel}</span>
              </span>
            )}
            {agent.model !== null ? (
              <code className="font-mono text-[11.5px] break-all text-ink-700 dark:text-ink-300">{agent.model}</code>
            ) : (
              <span className="text-ink-400 dark:text-ink-500">default model</span>
            )}
            {agent.effort !== null && <span>{agent.effort} effort</span>}
            <span className="inline-flex flex-wrap items-center gap-1">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${DOT_BG[view.runnerDotTone]}`} />
              <span
                className={
                  agent.runner_name === null
                    ? "font-medium text-amber-700 dark:text-amber-400"
                    : "text-ink-700 dark:text-ink-300"
                }
              >
                {agent.runner_name ?? "no computer"}
              </span>
              {view.runnerStateNote !== null && (
                <span className="text-amber-700 dark:text-amber-400">({view.runnerStateNote})</span>
              )}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className={`${editing ? PRESSED_BUTTON : QUIET_BUTTON} -my-0.5`}
            aria-expanded={editing}
            onClick={() => {
              if (editing) setEditing(false);
              else openEdit();
            }}
            aria-label={`Edit @${agent.handle}`}
          >
            Edit
          </button>
          <button
            type="button"
            className={`${ICON_BUTTON_SM} -my-0.5`}
            aria-expanded={detailsOpen}
            aria-label={`Details of @${agent.handle}`}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <Icon
              name="chevronDown"
              className={`size-3.5 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* Folded: Distinct display name, description, joined channels, idle runs & agent details link */}
      {detailsOpen && (
        <div className="mt-2 space-y-1.5 rounded-md bg-ink-50/75 px-3 py-2 text-xs text-ink-600 ring-1 ring-ink-200/70 ring-inset sm:ml-9.5 dark:bg-ink-900/50 dark:text-ink-300 dark:ring-ink-800">
          {view.hasDistinctDisplayName && (
            <p className="font-medium text-ink-800 dark:text-ink-200">{view.displayName}</p>
          )}
          {view.description !== null && (
            <p className="leading-relaxed break-words">{view.description}</p>
          )}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ink-500 dark:text-ink-400">
            {agent.channels.length === 0 ? (
              <span className="text-ink-400 dark:text-ink-500">Not in any channel</span>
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
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-500 dark:text-ink-400">
            {view.idleCount > 0 && <span className="tabular-nums">{view.idleCount} idle</span>}
            <a href={hashForAgentDetails(agent.handle)} className={LINK}>
              Open details
            </a>
          </div>
        </div>
      )}

      {editing && (
        <form
          className="mt-2.5 space-y-3 rounded-lg bg-ink-50/90 p-3 ring-1 ring-ink-200 ring-inset sm:ml-9.5 dark:bg-ink-900/60 dark:ring-ink-800"
          onSubmit={save}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setEditing(false);
            }
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>Computer</span>
              <Select
                label={`Computer of @${agent.handle}`}
                value={runnerId}
                options={runners.map((r) => ({ value: r.id, label: r.name }))}
                onChange={setRunnerId}
                className={`${FIELD} w-44 max-w-full`}
              />
            </div>
            <div className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>Runtime</span>
              <Select
                label={`Runtime of @${agent.handle}`}
                value={runtime}
                options={RUNTIME_OPTIONS}
                onChange={(chosen) => {
                  // The old runtime's model and effort mean nothing to another: back to the agent's own when it returns.
                  setRuntime(chosen);
                  setModel(chosen === currentRuntime ? agent.model : null);
                  setEffort(chosen === currentRuntime ? agent.effort : null);
                }}
                className={`${FIELD} w-44 max-w-full`}
              />
            </div>
            <ModelFields
              of={`@${agent.handle}`}
              runner={chosenRunner}
              runtime={runtime}
              model={model}
              effort={effort}
              onModel={setModel}
              onEffort={setEffort}
            />
            <div className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>Role</span>
              <Select
                label={`Role of @${agent.handle}`}
                value={role}
                options={[
                  { value: "member", label: "Member" },
                  { value: "admin", label: "Admin" },
                ]}
                onChange={(value) => setRole(value === "admin" ? "admin" : "member")}
                className={`${FIELD} w-32 max-w-full`}
              />
            </div>
          </div>

          {movingComputer && (
            <p className={NOTE}>
              Moving @{agent.handle} to <span className="font-medium">{chosenRunner.name}</span> starts its sessions anew there;
              refused while a Run is actively in a turn.
            </p>
          )}

          {switchingRuntime && (
            <p className={NOTE}>
              Switching @{agent.handle} to <span className="font-medium">{runtimeName(runtime)}</span> starts its sessions
              anew; its past Runs stay with {runtimeName(currentRuntime)}. Refused while a Run is actively in a turn.
            </p>
          )}

          {role === "admin" && (
            <p className={NOTE}>
              An admin agent creates and renames channels, adds and removes members (owners excepted), binds guides,
              and sets what other agents watch, in the channels it can see. Each change is recorded in the channel.
              This guards against mistakes; it is no security boundary between agents on one computer.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </button>
            <ArchiveAgent handle={agent.handle} disabled={busy} onArchived={() => setEditing(false)} />
          </div>
        </form>
      )}
    </li>
  );
}

/**
 * An agent's model and effort, chosen from what its runtime on the chosen computer offers. Choosing another model
 * keeps the effort only when that model takes it too.
 */
function ModelFields({
  of,
  runner,
  runtime,
  model,
  effort,
  onModel,
  onEffort,
}: {
  /** Whose they are, for the dropdowns' labels. */
  readonly of: string;
  readonly runner: RunnerDto | undefined;
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  onModel(model: string | null): void;
  onEffort(effort: string | null): void;
}) {
  const models = modelChoices(runner, runtime, model);
  const efforts = effortChoices(runner, runtime, model, effort);
  return (
    <>
      <div className="flex max-w-full min-w-0 flex-col gap-1">
        <span className={LABEL}>Model</span>
        <Select
          label={`Model of ${of}`}
          value={model}
          options={models.options}
          onChange={(chosen) => {
            onModel(chosen);
            onEffort(effortAfterModelChange(runner, runtime, chosen, effort));
          }}
          className={`${FIELD} w-60 max-w-full`}
        />
      </div>
      <div className="flex max-w-full min-w-0 flex-col gap-1">
        <span className={LABEL}>Effort</span>
        <Select
          label={`Effort of ${of}`}
          value={effort}
          options={efforts.options}
          onChange={onEffort}
          className={`${FIELD} w-48 max-w-full`}
        />
      </div>
      {(models.note ?? efforts.note) !== undefined && <p className={`w-full ${NOTE}`}>{models.note ?? efforts.note}</p>}
    </>
  );
}

function AddAgent({
  runners,
  channelNames,
  onDone,
}: {
  readonly runners: readonly RunnerDto[];
  readonly channelNames: readonly string[];
  onDone(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [handle, setHandle] = useState("");
  const [runtime, setRuntime] = useState<string>("claude");
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  // By id, as in an agent's Edit form: a computer renamed while this is open stays the one chosen (T-162).
  const [runnerId, setRunnerId] = useState(runners[0]?.id ?? "");
  const [selectedChannels, setSelectedChannels] = useState<ReadonlySet<string>>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const chosenRunner = runners.find((r) => r.id === runnerId) ?? runners[0];
  const effectiveSelectedChannels = useMemo<ReadonlySet<string>>(() => {
    if (selectedChannels === undefined) {
      return channelNames.includes("general") ? new Set(["general"]) : new Set();
    }
    return new Set([...selectedChannels].filter((name) => channelNames.includes(name)));
  }, [channelNames, selectedChannels]);

  const toggleChannel = (name: string): void => {
    const next = new Set(effectiveSelectedChannels);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelectedChannels(next);
  };

  const add = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    api
      .createAgent({
        handle,
        runtime,
        ...(chosenRunner === undefined ? {} : { runner: chosenRunner.name }),
        ...(model === null ? {} : { model }),
        ...(effort === null ? {} : { effort }),
        ...(channelNames.length > 0 ? { channels: [...effectiveSelectedChannels] } : {}),
      })
      .then(
        () => {
          refresh();
          onDone();
        },
        (error: unknown) => {
          setBusy(false);
          setProblem(messageOf(error));
        },
      );
  };

  return (
    <form
      className={FORM_CARD}
      onSubmit={add}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          onDone();
        }
      }}
      aria-label="Add an agent"
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Handle</span>
          <input
            className={`${FIELD} w-40 max-w-full`}
            value={handle}
            onChange={(event) => setHandle(event.target.value)}
            placeholder="ember"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
            autoFocus
          />
        </label>
        <div className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Computer</span>
          <Select
            label="Computer"
            value={chosenRunner?.id ?? ""}
            options={runners.map((r) => ({ value: r.id, label: r.name }))}
            onChange={(id) => {
              setRunnerId(id);
              setModel(null);
              setEffort(null);
            }}
            className={`${FIELD} w-40 max-w-full`}
          />
        </div>
        <div className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Runtime</span>
          <Select
            label="Runtime"
            value={runtime}
            options={RUNTIME_OPTIONS}
            onChange={(chosen) => {
              setRuntime(chosen);
              setModel(null);
              setEffort(null);
            }}
            className={`${FIELD} w-44 max-w-full`}
          />
        </div>
        <ModelFields
          of="the new agent"
          runner={chosenRunner}
          runtime={runtime}
          model={model}
          effort={effort}
          onModel={setModel}
          onEffort={setEffort}
        />
      </div>

      {channelNames.length > 0 && (
        <div>
          <span className={LABEL}>Initial channels</span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {channelNames.map((channelName) => {
              const chosen = effectiveSelectedChannels.has(channelName);
              return (
                <button
                  key={channelName}
                  type="button"
                  aria-pressed={chosen}
                  onClick={() => toggleChannel(channelName)}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${
                    chosen
                      ? "bg-ink-900 text-white dark:bg-ink-100 dark:text-ink-900"
                      : "bg-white text-ink-600 ring-1 ring-ink-200 ring-inset hover:bg-ink-100 hover:text-ink-900 dark:bg-ink-950 dark:text-ink-300 dark:ring-ink-700 dark:hover:bg-ink-800"
                  }`}
                >
                  <span>#{channelName}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
          {busy ? "Adding…" : "Add agent"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
        <p className={NOTE}>New agents join on standby; switch any channel to watching below when needed.</p>
      </div>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}
