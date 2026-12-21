import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  HANDLE_PATTERN,
  type CredentialLimitDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
} from "@pier/shared/protocol";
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
} from "../manage/manageView.ts";
import { COMPUTERS_HASH } from "../routes.ts";
import { orderAgentViews } from "../manage/agentRows.ts";
import {
  ALERT,
  CHIP,
  FIELD,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  SEGMENT_GROUP,
  segmentClass,
  FILTER_SELECT,
  LINK,
} from "./bits.tsx";
import { Select } from "./kit.tsx";
import { ArchivedAgents } from "./ManageAgentArchive.tsx";
import { FORM_FIELD, FORM_GRID, ModelFields, RUNTIME_OPTIONS } from "./AgentSettingsForm.tsx";
import { AgentRow } from "./ManageAgentRow.tsx";
import { messageOf, useActors, useManagedAgents, useSession } from "./session.ts";
import {
  FilterSearchInput,
  FORM_CARD,
  LABEL,
  LIST,
  NAME_RULE,
  NOTE,
  SectionHead,
  useRefresh,
} from "./ManageShared.tsx";

export function Agents({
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

  // Agents at work come first; while a row is open the order holds, so rows do not move under the pointer (T-717).
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(() => new Set());
  const [heldOrder, setHeldOrder] = useState<readonly string[] | null>(null);
  const anyOpen = filtered.items.some((view) => openRows.has(view.agent.handle));
  const rows = useMemo(() => orderAgentViews(filtered.items, anyOpen ? heldOrder : null), [filtered.items, anyOpen, heldOrder]);
  // Keep filtered-out editors mounted so searching, including an empty result, never discards a draft.
  const hiddenEditors = views.filter((view) => openRows.has(view.agent.handle) && !filtered.items.includes(view));
  const setRowOpen = (handle: string, open: boolean): void => {
    // From the latest set: a save or archive that finishes late closes only its own row, not one opened since.
    setOpenRows((current) => {
      const next = new Set(current);
      if (open) next.add(handle);
      else next.delete(handle);
      return next;
    });
    if (open && !anyOpen) setHeldOrder(rows.map((view) => view.agent.handle));
  };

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

  const canSearch = agentList !== undefined && (agentList.length > 1 || filtered.hasActiveFilter);
  const scoped = effectiveComputer !== ALL_COMPUTERS_FILTER || effectiveRuntime !== ALL_RUNTIMES_FILTER || filter.activity !== "all";
  const canFilter = canSearch && (scoped || activityTabs.length > 1 || filtered.computerOptions.length > 2 || filtered.runtimeOptions.length > 2);

  return (
    <section
      id="manage-agents"
      aria-labelledby="manage-agents-heading"
    >
      <SectionHead
        id="manage-agents-heading"
        title="Agents"
        count={agentList && filtered.hasActiveFilter ? `${filtered.items.length} of ${agentList.length}` : agentList?.length}
        summary={
          (sectionSummary.activeLabel !== null || sectionSummary.attentionLabel !== null) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {sectionSummary.activeLabel !== null && (
                <button
                  type="button"
                  title="Show all working or waiting agents in the workspace"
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
                  title="Show all agents that need attention in the workspace"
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
            {canSearch && (
              <div className="flex w-56 min-w-24 flex-1">
                <FilterSearchInput
                  label="Filter agents"
                  placeholder="Find an agent…"
                  value={filter.query}
                  onChange={(query) => onFilterChange({ ...filter, query })}
                />
              </div>
            )}
            {!filterOpen && scoped && filtered.items.length > 0 && (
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
                className={filterOpen || scoped ? PRESSED_BUTTON : QUIET_BUTTON}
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
              ? <><a href={COMPUTERS_HASH} className={LINK}>Add a computer</a> before creating your first agent.</>
              : "No agents yet. Click Add an agent above to create one."}
          </p>
        </div>
      ) : (
        <>
          {canFilter && filterOpen && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {(filtered.computerOptions.length > 2 || effectiveComputer !== ALL_COMPUTERS_FILTER) && (
                  <Select
                    label="Filter agents by computer"
                    value={effectiveComputer}
                    options={filtered.computerOptions}
                    onChange={(computer) => onFilterChange({ ...filter, computer })}
                    className={`${FILTER_SELECT} sm:min-w-36`}
                  />
                )}
                {(filtered.runtimeOptions.length > 2 || effectiveRuntime !== ALL_RUNTIMES_FILTER) && (
                  <Select
                    label="Filter agents by runtime"
                    value={effectiveRuntime}
                    options={filtered.runtimeOptions.map((opt) =>
                      opt.runtime === undefined
                        ? opt
                        : { ...opt, icon: <RuntimeIcon runtime={opt.runtime} className="size-4" /> },
                    )}
                    onChange={(runtime) => onFilterChange({ ...filter, runtime })}
                    className={`${FILTER_SELECT} sm:min-w-44`}
                  />
                )}
              </div>

              {(activityTabs.length > 1 || filtered.hasActiveFilter) && (
                <div className="flex min-w-0 flex-1 basis-auto flex-wrap items-center justify-between gap-2">
                  {activityTabs.length > 1 ? (
                    <div
                      role="group"
                      aria-label="Filter agents by status"
                      className={SEGMENT_GROUP}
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
                            className={segmentClass(active)}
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
                              className="text-[11px] tabular-nums text-ink-500 dark:text-ink-400"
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

                  {filtered.hasActiveFilter && filtered.items.length > 0 && (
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

          {filtered.items.length === 0 && (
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
          )}
          <ul className={LIST} hidden={rows.length === 0}>
            {[...rows, ...hiddenEditors].map((view) => (
              <AgentRow
                key={view.agent.handle}
                view={view}
                runners={runners}
                open={openRows.has(view.agent.handle)}
                hidden={hiddenEditors.includes(view)}
                onOpenChange={(open) => setRowOpen(view.agent.handle, open)}
              />
            ))}
          </ul>
        </>
      )}
      {archivedAgents.length > 0 && <ArchivedAgents agents={archivedAgents} />}
    </section>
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
      <div className={FORM_GRID}>
        <label className={FORM_FIELD}>
          <span className={LABEL}>Handle</span>
          <input
            className={`${FIELD} w-full`}
            value={handle}
            onChange={(event) => setHandle(event.target.value)}
            placeholder="ember"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
            autoFocus
          />
        </label>
        <div className={FORM_FIELD}>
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
            className={`${FIELD} w-full`}
          />
        </div>
        <div className={FORM_FIELD}>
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
            className={`${FIELD} w-full`}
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
