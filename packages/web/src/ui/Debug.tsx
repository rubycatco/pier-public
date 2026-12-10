import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";

import type { RunDto, WakeTraceDto } from "@pier/shared/protocol";

import { lasted, RUN_STATUS_LABEL, runtimeName } from "../agents/agentDetails.ts";
import { formatTokenValue, tokensInFull } from "../agents/agentUsage.ts";
import {
  conversationChoices,
  describeTrace,
  flattenTracePages,
  formatTraceTime,
  isRunOwnConversationTrace,
  resolveInspectedRunConversation,
  resolveRunFilter,
  shortRunId,
} from "../debug/traces.ts";
import { hashForDebug, hashForTarget, RUNS_HASH, type DebugFilters } from "../routes.ts";
import { describeRunActivity } from "../runs/activity.ts";
import { askEntry } from "../runs/sideQuestion.ts";
import { formatFullDateTime } from "../time.ts";
import {
  ALERT,
  BackLink,
  CHIP,
  FIELD,
  formatTime,
  HEADER,
  LINK,
  OUTLINE_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
} from "./bits.tsx";
import { Select } from "./kit.tsx";
import { MessageTracePane, type MessageTraceTarget } from "./MessageTracePane.tsx";
import { StopButton, Transcript } from "./Runs.tsx";
import {
  messageOf,
  useActors,
  useAgentUsage,
  useChannels,
  useDisplayTimeZone,
  useDocs,
  useInbox,
  useNow,
  useRuns,
  useSession,
  useTasks,
} from "./session.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { AskButton, AskPanel } from "./SideQuestion.tsx";

const TRACE_PAGE_SIZE = 50;

const RUN_TONE = {
  starting: TONE.amber,
  running: TONE.sea,
  idle: TONE.neutral,
  stopped: TONE.neutral,
  failed: TONE.rose,
  fenced: TONE.neutral,
} as const;

export interface DebugProps {
  readonly filters: DebugFilters;
}

/**
 * Owners-only wake trace stream (`GET /api/debug/traces`), filterable by agent,
 * conversation and Run, refreshed live on `trace:new`, with cursor pagination
 * and an optional right-hand sidebar for inspecting any source event's timeline.
 */
export function Debug({ filters }: DebugProps) {
  const { me } = useSession();
  const isOwner = me.kind === "human" && me.role === "owner";

  if (!isOwner) {
    return (
      <>
        <header className={HEADER}>
          <BackLink />
          <h1 className="text-[15px] font-semibold">Debug</h1>
          <span className="text-sm text-ink-400">Wake traces</span>
        </header>
        <p className="p-4 text-sm text-ink-500">Only an owner can view wake traces.</p>
      </>
    );
  }

  return <OwnerDebug filters={filters} />;
}

const setFilters = (next: DebugFilters): void => {
  location.hash = hashForDebug(next);
};

function OwnerDebug({ filters }: DebugProps) {
  const { api } = useSession();
  const queries = useQueryClient();
  const actors = useActors().data?.actors ?? [];
  const channels = useChannels().data?.channels ?? [];
  const inbox = useInbox().data?.entries ?? [];
  const openTasks = useTasks("open").data?.tasks ?? [];
  const closedTasks = useTasks("closed").data?.tasks ?? [];
  const docs = useDocs().data?.docs ?? [];
  const liveRuns = useRuns().data?.runs ?? [];

  const [runInput, setRunInput] = useState(filters.runId ?? "");
  const [runProblem, setRunProblem] = useState<string>();
  const [rememberedTargets, setRememberedTargets] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [inspectedEvent, setInspectedEvent] = useState<MessageTraceTarget | undefined>();
  const [maximized, setMaximized] = useState(false);
  if (inspectedEvent === undefined && maximized) setMaximized(false);
  const traceOpenerRef = useRef<HTMLElement | null>(null);
  const pendingFocusTraceRef = useRef(false);

  const closeInspectedEvent = useCallback(() => {
    pendingFocusTraceRef.current = true;
    setInspectedEvent(undefined);
  }, []);

  useLayoutEffect(() => {
    if (inspectedEvent !== undefined || !pendingFocusTraceRef.current) return;
    pendingFocusTraceRef.current = false;
    if (traceOpenerRef.current?.isConnected === true) {
      traceOpenerRef.current.focus({ preventScroll: true });
    }
  }, [inspectedEvent]);

  useEffect(() => {
    setRunInput(filters.runId ?? "");
    setRunProblem(undefined);
  }, [filters.runId]);

  const traceQuery = useInfiniteQuery({
    queryKey: ["debug", "traces", filters.agent ?? null, filters.conversationId ?? null, filters.runId ?? null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.debugTraces({
        agent: filters.agent,
        conversationId: filters.conversationId,
        runId: filters.runId,
        before: pageParam,
        limit: TRACE_PAGE_SIZE,
      }),
    getNextPageParam: (lastPage) => lastPage.next_before ?? undefined,
  });

  const traces = useMemo(
    () => (traceQuery.data === undefined ? [] : flattenTracePages(traceQuery.data.pages)),
    [traceQuery.data],
  );

  useEffect(() => {
    if (traces.length === 0) return;
    setRememberedTargets((previous) => {
      let next: Map<string, string> | undefined;
      for (const trace of traces) {
        if (trace.conversation_id === null || trace.conversation_target === null) continue;
        if (previous.get(trace.conversation_id) !== trace.conversation_target) {
          next ??= new Map(previous);
          next.set(trace.conversation_id, trace.conversation_target);
        }
      }
      return next ?? previous;
    });
  }, [traces]);

  const agents = useMemo(() => {
    const handles = new Set(actors.filter((actor) => actor.kind === "agent").map((actor) => actor.handle));
    if (filters.agent !== undefined) handles.add(filters.agent);
    for (const trace of traces) {
      if (trace.agent_handle !== null) handles.add(trace.agent_handle);
    }
    return [...handles].toSorted((one, other) => one.localeCompare(other));
  }, [actors, filters.agent, traces]);

  const conversations = useMemo(
    () =>
      conversationChoices({
        channels,
        inbox,
        tasks: [...openTasks, ...closedTasks],
        docs,
        runs: liveRuns,
        traces: [
          ...traces,
          ...[...rememberedTargets.entries()].map(([id, target]) => ({
            conversation_id: id,
            conversation_target: target,
          })),
        ],
        selectedId: filters.conversationId,
      }),
    [channels, inbox, openTasks, closedTasks, docs, liveRuns, traces, rememberedTargets, filters.conversationId],
  );

  const knownRuns = useMemo(() => {
    const byId = new Map<string, { readonly agent: string | null; readonly target: string | null; readonly live: boolean }>();
    for (const run of liveRuns) {
      byId.set(run.id, { agent: run.agent_handle, target: run.conversation?.target ?? null, live: true });
    }
    for (const trace of traces) {
      if (trace.run_id === null) continue;
      const ownTarget = isRunOwnConversationTrace(trace) ? trace.conversation_target : null;
      const existing = byId.get(trace.run_id);
      if (existing === undefined) {
        byId.set(trace.run_id, { agent: trace.agent_handle, target: ownTarget, live: false });
      } else if (!existing.live && existing.target === null && ownTarget !== null) {
        byId.set(trace.run_id, { ...existing, target: ownTarget });
      }
    }
    return byId;
  }, [liveRuns, traces]);

  const applyRunInput = (raw: string): void => {
    const resolved = resolveRunFilter(raw, [...knownRuns.keys()]);
    if (resolved.kind === "all") {
      setRunProblem(undefined);
      setFilters({ ...filters, runId: undefined });
      return;
    }
    if (resolved.kind === "uuid") {
      setRunProblem(undefined);
      setFilters({ ...filters, runId: resolved.runId });
      return;
    }
    setRunProblem(resolved.message);
  };

  const onSubmitRun = (event: FormEvent): void => {
    event.preventDefault();
    applyRunInput(runInput);
  };

  const hasFilters = filters.agent !== undefined || filters.conversationId !== undefined || filters.runId !== undefined;
  const runDatalistId = useId();
  const hasRightPane = inspectedEvent !== undefined;

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <div className={`min-h-0 min-w-0 flex-col overflow-hidden ${sidePaneMainClass(hasRightPane)}`}>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header className={HEADER}>
            <BackLink />
            <h1 className="text-[15px] font-semibold">Debug</h1>
            <span className="text-sm text-ink-400">Wake, delivery and Run traces (7 days)</span>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                className={QUIET_BUTTON}
                disabled={traceQuery.isFetching}
                onClick={() => void queries.invalidateQueries({ queryKey: ["debug", "traces"] })}
              >
                {traceQuery.isFetching ? "Reading…" : "Reload"}
              </button>
            </div>
          </header>

          <div className="border-b border-ink-200 px-4 py-2.5 dark:border-ink-800">
            <div className="flex flex-wrap items-center gap-2">
              <Select
                label="Filter traces by agent"
                value={filters.agent ?? null}
                options={[
                  { value: null, label: "All agents" },
                  ...agents.map((handle) => ({ value: handle, label: `@${handle}` })),
                ]}
                onChange={(agent) => setFilters({ ...filters, agent: agent ?? undefined })}
                className={`${FIELD} max-w-full min-w-36`}
              />

              <Select
                label="Filter traces by conversation"
                value={filters.conversationId ?? null}
                options={[
                  { value: null, label: "All conversations" },
                  ...conversations.map((choice) => ({ value: choice.id, label: choice.label })),
                ]}
                onChange={(conversationId) => setFilters({ ...filters, conversationId: conversationId ?? undefined })}
                className={`${FIELD} max-w-full min-w-44`}
              />

              <form onSubmit={onSubmitRun} className="flex min-w-0 basis-56 flex-1 items-center gap-1.5">
                <input
                  list={runDatalistId}
                  value={runInput}
                  onChange={(event) => {
                    const value = event.target.value;
                    setRunInput(value);
                    setRunProblem(undefined);
                    if (value.trim() === "") {
                      if (filters.runId !== undefined) setFilters({ ...filters, runId: undefined });
                    } else {
                      const resolved = resolveRunFilter(value, []);
                      if (resolved.kind === "uuid" && resolved.runId !== filters.runId) {
                        setFilters({ ...filters, runId: resolved.runId });
                      }
                    }
                  }}
                  placeholder="Filter by Run ID (UUID or prefix)…"
                  aria-label="Filter traces by Run ID"
                  className={`${FIELD} min-w-0 flex-1 font-mono text-base sm:text-xs`}
                />
                <datalist id={runDatalistId}>
                  {[...knownRuns.entries()].map(([id, info]) => (
                    <option
                      key={id}
                      value={id}
                      label={[
                        info.agent === null ? undefined : `@${info.agent}`,
                        info.target ?? undefined,
                        info.live ? "live" : undefined,
                      ]
                        .filter((part) => part !== undefined)
                        .join(" · ")}
                    />
                  ))}
                </datalist>
                {runInput.trim() !== (filters.runId ?? "") && (
                  <button type="submit" className={OUTLINE_BUTTON}>
                    Apply
                  </button>
                )}
              </form>

              {hasFilters && (
                <button
                  type="button"
                  className={QUIET_BUTTON}
                  onClick={() => {
                    setRunInput("");
                    setRunProblem(undefined);
                    setFilters({});
                  }}
                >
                  Clear filters
                </button>
              )}
            </div>
            {runProblem !== undefined && (
              <p role="alert" className={`${ALERT} mt-1.5 text-xs`}>
                {runProblem}
              </p>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {filters.runId !== undefined && (
              <SelectedRunPanel
                key={filters.runId}
                runId={filters.runId}
                liveRuns={liveRuns}
                traces={traces}
                fallbackAgent={filters.agent}
              />
            )}

            {traceQuery.data === undefined ? (
              traceQuery.error === null ? (
                <p className="p-4 text-sm text-ink-500">Loading wake traces…</p>
              ) : (
                <div className="flex flex-col items-start gap-2.5 p-4">
                  <p role="alert" className={ALERT}>
                    {messageOf(traceQuery.error)}
                  </p>
                  <button type="button" className={PRIMARY_BUTTON} onClick={() => void traceQuery.refetch()}>
                    Try again
                  </button>
                </div>
              )
            ) : traces.length === 0 ? (
              <p className="p-4 text-sm text-ink-500">
                {hasFilters
                  ? "No wake traces match these filters within the last 7 days."
                  : "No wake traces have been recorded in the last 7 days."}
              </p>
            ) : (
              <>
                <ol aria-label="Wake trace events" className="divide-y divide-ink-200 dark:divide-ink-800">
                  {traces.map((trace) => (
                    <TraceStreamRow
                      key={trace.id}
                      trace={trace}
                      filters={filters}
                      inspectedMessageId={inspectedEvent?.messageId}
                      onFilter={setFilters}
                      onInspectEvent={(messageId, opener) => {
                        traceOpenerRef.current = opener;
                        setInspectedEvent({ messageId });
                      }}
                    />
                  ))}
                </ol>

                <div className="border-t border-ink-200 px-4 py-3 text-center dark:border-ink-800">
                  {traceQuery.hasNextPage ? (
                    <button
                      type="button"
                      className={OUTLINE_BUTTON}
                      disabled={traceQuery.isFetchingNextPage}
                      onClick={() => void traceQuery.fetchNextPage()}
                    >
                      {traceQuery.isFetchingNextPage ? "Loading older events…" : "Load older events"}
                    </button>
                  ) : (
                    <p className="text-xs text-ink-400">End of recorded traces (kept for 7 days).</p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {inspectedEvent !== undefined && (
        <MessageTracePane
          key={inspectedEvent.messageId}
          target={inspectedEvent}
          maximized={maximized}
          onToggleMaximize={() => setMaximized((now) => !now)}
          onClose={closeInspectedEvent}
        />
      )}
    </div>
  );
}

function SelectedRunPanel({
  runId,
  liveRuns,
  traces,
  fallbackAgent,
}: {
  readonly runId: string;
  readonly liveRuns: readonly RunDto[];
  readonly traces: readonly WakeTraceDto[];
  readonly fallbackAgent: string | undefined;
}) {
  const { api } = useSession();
  const [showsTranscript, setShowsTranscript] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();

  const liveRun = liveRuns.find((run) => run.id === runId);
  const now = useNow(liveRun !== undefined && liveRun.status !== "idle" && liveRun.last_activity_at != null);
  const activity = liveRun === undefined ? null : describeRunActivity(liveRun, now);
  const agentHandle =
    liveRun?.agent_handle ??
    traces.find((trace) => trace.run_id === runId && trace.agent_handle !== null)?.agent_handle ??
    fallbackAgent;

  const agentUsage = useAgentUsage(agentHandle ?? "", "all", null, agentHandle !== undefined);
  const historicalRun = agentHandle === undefined ? undefined : agentUsage.data?.runs.find((run) => run.id === runId);
  const runConversation = resolveInspectedRunConversation({ runId, liveRun, historicalRun, traces });
  const status = liveRun?.status ?? historicalRun?.status;
  const runtime = liveRun?.runtime ?? historicalRun?.runtime ?? null;
  const runnerName = liveRun?.runner_name ?? historicalRun?.runner_name;
  const startedAt = liveRun?.started_at ?? historicalRun?.started_at;
  const ask = liveRun === undefined ? ({ kind: "hidden" } as const) : askEntry(liveRun.side_question);

  const summary = (
    <>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm break-words">
        <span className="font-semibold">Run</span>
        <code className="rounded bg-ink-100 px-1.5 py-0.5 font-mono text-xs break-all select-all dark:bg-ink-800">{runId}</code>
        {status !== undefined && <span className={`${CHIP} ${RUN_TONE[status]}`}>{RUN_STATUS_LABEL[status]}</span>}
        {agentHandle !== undefined && (
          <span>
            of{" "}
            <a href={hashForTarget(`@${agentHandle}`)} className={LINK}>
              @{agentHandle}
            </a>
          </span>
        )}
        {runConversation.kind === "known" ? (
          <span>
            in{" "}
            <a href={hashForTarget(runConversation.target)} className={LINK}>
              {runConversation.target}
            </a>
          </span>
        ) : runConversation.kind === "hidden" ? (
          <span className="text-ink-500">in a conversation you cannot see</span>
        ) : null}
        {activity !== null && (
          <span className="inline-flex min-w-0 items-center gap-1.5 text-xs text-ink-600 dark:text-ink-300">
            <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
              ·
            </span>
            {activity.summary !== null && <span className="truncate font-mono">{activity.summary}</span>}
            {activity.age !== null && (
              <span className={activity.stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-ink-400"}>
                {activity.summary !== null ? `· ${activity.age}` : activity.age}
              </span>
            )}
          </span>
        )}
      </p>

      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500">
        {runtime !== null && (
          <span className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
            <RuntimeIcon runtime={runtime} className="size-3.5" />
            <span>{runtimeName(runtime)}</span>
          </span>
        )}
        {runnerName !== undefined && (
          <span>
            {runtime === null ? "" : "· "}on {runnerName}
          </span>
        )}
        {startedAt !== undefined && (
          <span>
            {runtime === null && runnerName === undefined ? "" : "· "}
            {formatTime(startedAt)}
            {historicalRun !== undefined && `, ${historicalRun.ended_at === null ? "for" : "lasted"} ${lasted(historicalRun.started_at, historicalRun.ended_at)}`}
          </span>
        )}
        {historicalRun !== undefined && (
          <span title={tokensInFull(historicalRun.tokens)} className="tabular-nums">
            · {formatTokenValue(historicalRun.tokens.input)} tokens in, {formatTokenValue(historicalRun.tokens.output)} out
          </span>
        )}
        <span>
          {runtime !== null || runnerName !== undefined || startedAt !== undefined ? "· " : ""}
          <button
            type="button"
            className={`${QUIET_BUTTON} -my-1 text-xs`}
            aria-expanded={showsTranscript}
            onClick={() => setShowsTranscript((open) => !open)}
          >
            {showsTranscript ? "Hide transcript" : "Transcript"}
          </button>
        </span>
        {liveRun !== undefined && (
          <>
            <span>·</span>
            <a href={RUNS_HASH} className={LINK}>
              Live Runs
            </a>
          </>
        )}
        {ask.kind !== "hidden" && agentHandle !== undefined && (
          <>
            <span>·</span>
            <AskButton
              entry={ask}
              handle={agentHandle}
              open={asking}
              onToggle={() => setAsking((open) => !open)}
              controls={askId}
              className="-my-1 text-xs"
            />
          </>
        )}
      </p>
    </>
  );

  return (
    <section
      aria-label={`Details of Run ${shortRunId(runId)}`}
      className="border-b border-ink-200 bg-ink-50/70 px-4 py-3 dark:border-ink-800 dark:bg-ink-900/50"
    >
      {liveRun !== undefined ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <StopButton
            label="Stop"
            ariaLabel={`Stop the Run of @${liveRun.agent_handle}`}
            confirm={`Stop @${liveRun.agent_handle} now`}
            stop={() => api.stopRun(liveRun.id)}
          >
            {summary}
          </StopButton>
        </div>
      ) : (
        summary
      )}
      {asking && liveRun !== undefined && agentHandle !== undefined && (
        <div className="mt-2">
          <AskPanel id={askId} runId={liveRun.id} handle={agentHandle} entry={ask} onClose={() => setAsking(false)} />
        </div>
      )}
      {showsTranscript && (
        <div className="mt-2.5">
          <Transcript runId={runId} live={liveRun !== undefined} />
        </div>
      )}
    </section>
  );
}

function TraceStreamRow({
  trace,
  filters,
  inspectedMessageId,
  onFilter,
  onInspectEvent,
}: {
  readonly trace: WakeTraceDto;
  readonly filters: DebugFilters;
  readonly inspectedMessageId: string | undefined;
  onFilter(next: DebugFilters): void;
  onInspectEvent(messageId: string, opener: HTMLElement): void;
}) {
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const described = describeTrace(trace, (iso) => formatTraceTime(iso, undefined, displayTimeZone));
  const target = trace.conversation_target ?? undefined;

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className={`${CHIP} ${TONE[described.tone]}`}>{described.chip}</span>

        {trace.agent_handle !== null ? (
          <button
            type="button"
            className="cursor-pointer font-medium text-ink-900 hover:underline dark:text-ink-100"
            title={`Filter by @${trace.agent_handle}`}
            onClick={() => onFilter({ ...filters, agent: trace.agent_handle ?? undefined })}
          >
            @{trace.agent_handle}
          </button>
        ) : (
          <span className="text-xs text-ink-500">No agent</span>
        )}

        {target !== undefined ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-ink-500">
            in{" "}
            <a href={hashForTarget(target)} className={`text-sm ${LINK}`}>
              {target}
            </a>
            {trace.conversation_id !== null && filters.conversationId !== trace.conversation_id && (
              <button
                type="button"
                className="cursor-pointer rounded px-1 py-0.5 text-[11px] text-ink-400 hover:bg-ink-100 hover:text-ink-700 dark:hover:bg-ink-800 dark:hover:text-ink-200"
                title={`Filter traces to ${target}`}
                onClick={() => onFilter({ ...filters, conversationId: trace.conversation_id ?? undefined })}
              >
                filter
              </button>
            )}
          </span>
        ) : (
          trace.conversation_id !== null && (
            <span className="font-mono text-xs text-ink-400">in {trace.conversation_id.slice(0, 8)}</span>
          )
        )}

        {trace.run_id !== null &&
          described.runLabel !== null &&
          (filters.runId === trace.run_id ? (
            <span className="font-mono text-xs text-ink-400" title={trace.run_id}>
              {described.runLabel}
            </span>
          ) : (
            <a
              href={hashForDebug({ runId: trace.run_id })}
              title={`Open Run ${trace.run_id}`}
              className={`font-mono text-xs ${LINK}`}
            >
              {described.runLabel}
            </a>
          ))}

        <time
          dateTime={trace.at}
          title={formatFullDateTime(trace.at, displayTimeZone)}
          className="ml-auto font-mono text-xs text-ink-400 tabular-nums"
        >
          {formatTraceTime(trace.at, undefined, displayTimeZone)}
        </time>
      </div>

      <p className="mt-1 text-xs leading-relaxed break-words text-ink-600 dark:text-ink-300">{described.summary}</p>

      {(described.facts.length > 0 || trace.source_message_ids.length > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-ink-500">
          {described.facts.map((fact) => (
            <span key={fact} className="max-w-full rounded bg-ink-100 px-1.5 py-0.5 font-mono break-words dark:bg-ink-800">
              {fact}
            </span>
          ))}

          {trace.source_message_ids.map((messageId, index) => {
            const active = inspectedMessageId === messageId;
            const label =
              trace.source_message_ids.length === 1 ? "Event timeline" : `Event ${index + 1} (${messageId.slice(0, 6)})`;
            return (
              <button
                key={messageId}
                type="button"
                aria-pressed={active}
                className={`${CHIP} cursor-pointer ${active ? TONE.sea : TONE.neutral} hover:ring-2`}
                onClick={(event) => onInspectEvent(messageId, event.currentTarget)}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
    </li>
  );
}
