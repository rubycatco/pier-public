import { useId, useState } from "react";

import {
  USAGE_PERIODS,
  type RunDto,
  type RunUsageDto,
  type UsageCost,
  type UsageGroupDto,
  type UsagePeriod,
  type UsageSummaryDto,
  type UsageValue,
} from "@pier/shared/protocol";

import { exactCount, lasted, RUN_STATUS_LABEL, runtimeName } from "../agents/agentDetails.ts";
import {
  costParts,
  describeGroup,
  describeInputComposition,
  DIMENSION_LABEL,
  estimateNote,
  exactCost,
  exactTokenValue,
  fallbackGroupHeading,
  formatTokenValue,
  groupCostShare,
  groupHeading,
  matchingRunCount,
  PERIOD_LABEL,
  runsCountLabel,
  runUsageItems,
  selectedGroupOf,
  tokenParts,
  tokensInFull,
  turnsButtonLabel,
  USAGE_DIMENSIONS,
  type RunUsageItem,
  type UsageDimension,
} from "../agents/agentUsage.ts";
import { hashForTarget, RUNS_HASH } from "../routes.ts";
import { askEntry, type AskEntry } from "../runs/sideQuestion.ts";
import {
  ALERT,
  CHIP,
  formatTime,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  QUIET_BUTTON,
  REF,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { Transcript } from "./Runs.tsx";
import { AskButton, AskPanel, useAsked } from "./SideQuestion.tsx";
import { messageOf, useAgentUsage, useNow } from "./session.ts";

const STATUS_TONE = {
  starting: TONE.amber,
  running: TONE.sea,
  idle: TONE.neutral,
  stopped: TONE.neutral,
  failed: TONE.rose,
  fenced: TONE.neutral,
} as const;

const NOTE = "text-xs text-ink-500 dark:text-ink-400";

export interface AgentUsageController {
  readonly period: UsagePeriod;
  setPeriod(next: UsagePeriod): void;
  readonly dimension: UsageDimension;
  chooseDimension(next: UsageDimension): void;
  readonly selectedGroup: string | null;
  readonly rememberedHeading: string | null;
  selectGroup(group: UsageGroupDto): void;
  clearGroup(): void;
  readonly usage: ReturnType<typeof useAgentUsage>;
  readonly periodSettled: boolean;
  readonly runsSettled: boolean;
  readonly groups: readonly UsageGroupDto[];
  readonly chosenGroup: UsageGroupDto | undefined;
  readonly matchingRuns: number;
}

/** Shared period, grouping dimension, and group filter state across the Usage and Runs tabs of Agent Details. */
export function useAgentUsageController(handle: string, enabled: boolean): AgentUsageController {
  const [period, setPeriod] = useState<UsagePeriod>("7d");
  const [dimension, setDimension] = useState<UsageDimension>("task");
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [rememberedHeading, setRememberedHeading] = useState<string | null>(null);

  const usage = useAgentUsage(handle, period, selectedGroup, enabled);
  const data = usage.data;
  const periodSettled = data !== undefined && data.period === period;
  const runsSettled = periodSettled && data.group === selectedGroup;

  const chooseDimension = (next: UsageDimension): void => {
    if (next === dimension) return;
    setDimension(next);
    setSelectedGroup(null);
    setRememberedHeading(null);
  };

  const selectGroup = (group: UsageGroupDto): void => {
    setSelectedGroup(group.key);
    setRememberedHeading(groupHeading(group));
  };

  const clearGroup = (): void => {
    setSelectedGroup(null);
    setRememberedHeading(null);
  };

  const groups = data === undefined ? [] : dimension === "task" ? data.by_task : data.by_conversation;
  const chosenGroup = data === undefined ? undefined : selectedGroupOf(data);
  const matchingRuns = data === undefined ? 0 : matchingRunCount(data);

  return {
    period,
    setPeriod,
    dimension,
    chooseDimension,
    selectedGroup,
    rememberedHeading,
    selectGroup,
    clearGroup,
    usage,
    periodSettled,
    runsSettled,
    groups,
    chosenGroup,
    matchingRuns,
  };
}

/**
 * Compact segmented switcher shared across Agent Details sub-controls (`Usage` periods, grouping dimensions,
 * and `Memory` sub-views).
 */
export function Segmented<Value extends string>({
  label,
  options,
  labels,
  value,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly Value[];
  readonly labels: Readonly<Record<Value, string>>;
  readonly value: Value;
  onChange(next: Value): void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 text-xs ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
    >
      {options.map((option) => {
        const active = option === value;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option)}
            className={`inline-flex h-5 items-center justify-center rounded-sm px-2 sm:px-2.5 font-medium transition-colors ${
              active
                ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
            }`}
          >
            {labels[option]}
          </button>
        );
      })}
    </div>
  );
}

/**
 * The `Usage` tab of Agent Details: estimated cost and token composition (new input vs prompt cache reads and writes)
 * for the chosen period, followed by the `By Task` or `By conversation` spend leaderboard.
 */
export function AgentUsageSection({
  controller,
  onInspectGroupRuns,
}: {
  readonly controller: AgentUsageController;
  onInspectGroupRuns(): void;
}) {
  const {
    period,
    setPeriod,
    dimension,
    chooseDimension,
    selectedGroup,
    selectGroup,
    clearGroup,
    usage,
    periodSettled,
    groups,
  } = controller;
  const data = usage.data;

  return (
    <section className="px-4 py-4" aria-label="Usage">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Usage</h2>
        <Segmented label="Usage period" options={USAGE_PERIODS} labels={PERIOD_LABEL} value={period} onChange={setPeriod} />
      </div>

      {data === undefined ? (
        <p className="mt-3 text-sm text-ink-500">{usage.error === null ? "Loading…" : messageOf(usage.error)}</p>
      ) : (
        <div className={periodSettled ? "" : "opacity-60 transition-opacity"} aria-busy={!periodSettled}>
          {usage.error !== null && (
            <p role="alert" className={`mt-2 ${ALERT}`}>
              {messageOf(usage.error)}
            </p>
          )}

          <SummaryCards summary={data.total} className="mt-3" />
          <p className={`mt-2 leading-relaxed ${NOTE}`}>
            {estimateNote(data.estimate)} Runs count in the period they started in.
          </p>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-ink-200 pt-4 dark:border-ink-800">
            <Segmented
              label="Group usage by"
              options={USAGE_DIMENSIONS}
              labels={DIMENSION_LABEL}
              value={dimension}
              onChange={chooseDimension}
            />
            {selectedGroup !== null && (
              <button type="button" className={`${QUIET_BUTTON} -my-1 text-xs`} onClick={clearGroup}>
                Clear filter
              </button>
            )}
          </div>
          <p className={`mt-1.5 ${NOTE}`}>
            {dimension === "task"
              ? "Most spent first. Select a group to inspect its Runs."
              : "By the conversation each Run was started for, most spent first. Select a group to inspect its Runs."}
          </p>

          {groups.length === 0 ? (
            <p className={`mt-3 rounded-lg border border-dashed border-ink-200 px-3.5 py-4 text-center ${NOTE} dark:border-ink-800`}>
              No Runs started in this period.
            </p>
          ) : (
            <ul className="mt-2.5 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/70">
              {groups.map((group) => (
                <GroupRow
                  key={group.key}
                  group={group}
                  share={groupCostShare(group.summary.cost, groups)}
                  selected={selectedGroup === group.key}
                  onSelect={() => {
                    selectGroup(group);
                    onInspectGroupRuns();
                  }}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * The `Runs` tab of Agent Details: live and ended Runs in the chosen period (optionally filtered to one Task or
 * target conversation), each with per-turn token/cost breakdowns, transcript inspection, and side questions.
 */
export function AgentRunsSection({
  handle,
  controller,
  live,
  hidden = false,
  onOpenUsage,
}: {
  readonly handle: string;
  readonly controller: AgentUsageController;
  readonly live: readonly RunDto[] | undefined;
  readonly hidden?: boolean;
  onOpenUsage(): void;
}) {
  const {
    period,
    setPeriod,
    dimension,
    selectedGroup,
    rememberedHeading,
    clearGroup,
    usage,
    runsSettled,
    chosenGroup,
    matchingRuns,
  } = controller;
  const data = usage.data;
  const hasLiveRun = runsSettled && data !== undefined && data.runs.some((run) => run.ended_at === null);
  const now = new Date(useNow(hasLiveRun));

  return (
    <section className="px-4 py-4" aria-label="Runs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-2">
          <h2 className="text-sm font-semibold">Runs</h2>
          {runsSettled && data !== undefined && <span className={`${NOTE} tabular-nums`}>{runsCountLabel(data)}</span>}
        </div>
        <Segmented label="Runs period" options={USAGE_PERIODS} labels={PERIOD_LABEL} value={period} onChange={setPeriod} />
      </div>
      <p className={`mt-1.5 leading-relaxed ${NOTE}`}>
        A Run is one life of its runtime&rsquo;s process. Live processes can be stopped on{" "}
        <a href={RUNS_HASH} className={LINK}>
          Runs
        </a>
        .
      </p>

      {!runsSettled || data === undefined ? (
        <p className="mt-3 text-sm text-ink-500">{usage.error === null ? "Loading…" : messageOf(usage.error)}</p>
      ) : (
        <>
          {usage.error !== null && (
            <p role="alert" className={`mt-2 ${ALERT}`}>
              {messageOf(usage.error)}
            </p>
          )}

          {selectedGroup !== null && (
            <SelectedGroupCard
              groupKey={selectedGroup}
              group={chosenGroup}
              rememberedHeading={rememberedHeading}
              dimension={dimension}
              listedCount={data.runs.length}
              moreRuns={data.more_runs}
              onClear={clearGroup}
              onOpenUsage={onOpenUsage}
            />
          )}
          {selectedGroup === null && data.more_runs && (
            <p className={`mt-2.5 ${NOTE}`}>
              Showing the latest {exactCount(data.runs.length)} of {exactCount(matchingRuns)} Runs; period totals under Usage cover
              all {exactCount(matchingRuns)}.
            </p>
          )}

          {data.runs.length === 0 ? (
            <p className={`mt-3 rounded-lg border border-dashed border-ink-200 px-3.5 py-5 text-center text-sm text-ink-500 dark:border-ink-800 dark:text-ink-400`}>
              {data.total.runs === 0 && data.period === "all"
                ? "It has not run yet."
                : selectedGroup !== null
                  ? "No Runs in this group started in this period."
                  : "No Runs started in this period."}
            </p>
          ) : (
            <ul className="mt-3 space-y-2.5">
              {data.runs.map((run) => (
                <UsageRunRow
                  key={run.id}
                  run={run}
                  handle={handle}
                  live={live?.find((candidate) => candidate.id === run.id)}
                  now={now}
                  hidden={hidden}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function TokenText({ item, className = "" }: { readonly item: UsageValue; readonly className?: string }) {
  const { main, note } = tokenParts(item);
  return (
    <span title={exactTokenValue(item)} className={className}>
      {main}
      {note !== null && <span className="text-xs font-normal text-ink-500"> ({note})</span>}
    </span>
  );
}

function CostText({ cost, className = "" }: { readonly cost: UsageCost; readonly className?: string }) {
  const { main, note } = costParts(cost);
  return (
    <span title={exactCost(cost)} className={className}>
      {main}
      {note !== null && <span className="text-xs font-normal text-ink-500"> ({note})</span>}
    </span>
  );
}

function SummaryCards({ summary, className = "" }: { readonly summary: UsageSummaryDto; readonly className?: string }) {
  const composition = describeInputComposition(summary.tokens);
  return (
    <div className={`space-y-2.5 tabular-nums ${className}`}>
      <div className="grid grid-cols-2 gap-2.5">
        <div className="min-w-0 rounded-lg border border-ink-200 bg-white px-3 py-2.5 dark:border-ink-800 dark:bg-ink-950/60">
          <p className="text-xs text-ink-500 dark:text-ink-400">Estimated cost</p>
          <p className="mt-0.5 text-base font-semibold break-words text-ink-900 dark:text-ink-50">
            <CostText cost={summary.cost} />
          </p>
        </div>
        <div className="min-w-0 rounded-lg border border-ink-200 bg-white px-3 py-2.5 dark:border-ink-800 dark:bg-ink-950/60">
          <p className="text-xs text-ink-500 dark:text-ink-400">Runs started</p>
          <p className="mt-0.5 text-base font-semibold text-ink-900 dark:text-ink-50">{exactCount(summary.runs)}</p>
        </div>
      </div>

      <div className="rounded-lg border border-ink-200 bg-white px-3 py-2.5 dark:border-ink-800 dark:bg-ink-950/60">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-xs font-medium text-ink-600 dark:text-ink-300">Token composition</p>
          {composition !== null && (
            <span className={`${CHIP} ${TONE.emerald}`}>{composition.cacheReadLabel}</span>
          )}
        </div>

        <div className="mt-2 grid grid-cols-2 gap-3 border-b border-ink-100 pb-2 text-sm dark:border-ink-800/80">
          <div className="min-w-0">
            <p className="text-xs text-ink-500 dark:text-ink-400">Input total</p>
            <p className="mt-0.5 font-semibold break-words">
              <TokenText item={summary.tokens.input} />
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-xs text-ink-500 dark:text-ink-400">Output</p>
            <p className="mt-0.5 font-semibold break-words">
              <TokenText item={summary.tokens.output} />
            </p>
          </div>
        </div>

        {composition !== null && (
          <div
            aria-hidden="true"
            className="mt-2.5 flex h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800"
          >
            {composition.cacheReadPct > 0 && (
              <span className="h-full bg-emerald-500" style={{ width: `${composition.cacheReadPct}%` }} />
            )}
            {composition.cacheWritePct > 0 && (
              <span className="h-full bg-amber-400 dark:bg-amber-500" style={{ width: `${composition.cacheWritePct}%` }} />
            )}
            {composition.inputNewPct > 0 && (
              <span className="h-full bg-sky-500" style={{ width: `${composition.inputNewPct}%` }} />
            )}
          </div>
        )}

        <dl className="mt-2 space-y-1 text-xs">
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex min-w-0 items-center gap-1.5 text-ink-600 dark:text-ink-400">
              <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-emerald-500" />
              <span className="truncate">Cache read</span>
            </dt>
            <dd className="text-right font-medium text-ink-800 dark:text-ink-200">
              <TokenText item={summary.tokens.cache_read} />
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex min-w-0 items-center gap-1.5 text-ink-600 dark:text-ink-400">
              <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-amber-400 dark:bg-amber-500" />
              <span className="truncate">Cache written</span>
            </dt>
            <dd className="text-right font-medium text-ink-800 dark:text-ink-200">
              <TokenText item={summary.tokens.cache_write} />
            </dd>
          </div>
          <div className="flex items-baseline justify-between gap-2">
            <dt className="flex min-w-0 items-center gap-1.5 text-ink-600 dark:text-ink-400">
              <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-sky-500" />
              <span className="truncate">New input</span>
            </dt>
            <dd className="text-right font-medium text-ink-800 dark:text-ink-200">
              <TokenText item={summary.tokens.input_new} />
            </dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

function GroupRow({
  group,
  share,
  selected,
  onSelect,
}: {
  readonly group: UsageGroupDto;
  readonly share: number | null;
  readonly selected: boolean;
  onSelect(): void;
}) {
  const display = describeGroup(group);
  const { summary } = group;
  return (
    <li>
      <button
        type="button"
        aria-pressed={selected}
        onClick={onSelect}
        className={`group block w-full px-3 py-2.5 pointer-coarse:min-h-11 text-left transition-colors ${
          selected
            ? "bg-signal-50/75 shadow-[inset_2px_0_0_0_var(--color-signal-500)] dark:bg-signal-950/30"
            : "hover:bg-ink-50 dark:hover:bg-ink-900/60"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          {display.kind === "task" ? (
            <>
              <span className={REF}>{display.ref}</span>
              <span className="min-w-0 flex-1 truncate font-medium" title={display.title}>
                {display.title}
              </span>
            </>
          ) : display.kind === "conversation" ? (
            <span className="min-w-0 flex-1 truncate font-medium">{display.target}</span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-ink-600 dark:text-ink-400">{display.label}</span>
          )}
          <CostText cost={summary.cost} className="shrink-0 font-semibold text-ink-900 tabular-nums dark:text-ink-100" />
          <Icon
            name="next"
            className="size-3.5 shrink-0 text-ink-300 transition-colors group-hover:text-ink-600 dark:text-ink-600 dark:group-hover:text-ink-300"
          />
        </div>
        <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs text-ink-500 tabular-nums dark:text-ink-400">
          <span title={tokensInFull(summary.tokens)}>
            {exactCount(summary.runs)} {summary.runs === 1 ? "Run" : "Runs"} · {formatTokenValue(summary.tokens.input)} in ·{" "}
            {formatTokenValue(summary.tokens.output)} out
          </span>
        </div>
        {share !== null && (
          <div aria-hidden="true" className="mt-1.5 h-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800/90">
            <div
              className="h-full rounded-full bg-signal-500/75 dark:bg-signal-400/75"
              style={{ width: `${Math.max(3, Math.round(share * 100))}%` }}
            />
          </div>
        )}
      </button>
    </li>
  );
}

function SelectedGroupCard({
  groupKey,
  group,
  rememberedHeading,
  dimension,
  listedCount,
  moreRuns,
  onClear,
  onOpenUsage,
}: {
  readonly groupKey: string;
  readonly group: UsageGroupDto | undefined;
  readonly rememberedHeading: string | null;
  readonly dimension: UsageDimension;
  readonly listedCount: number;
  readonly moreRuns: boolean;
  onClear(): void;
  onOpenUsage(): void;
}) {
  const display = group === undefined ? undefined : describeGroup(group);
  return (
    <div className="mt-3 rounded-lg border border-signal-300/70 bg-signal-50/55 px-3 py-2.5 text-xs dark:border-signal-500/35 dark:bg-signal-950/25">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
        <p className="min-w-0 text-sm font-medium break-words">
          {display === undefined ? (
            rememberedHeading ?? fallbackGroupHeading(groupKey)
          ) : display.kind === "task" ? (
            <>
              <a className={LINK} href={hashForTarget(display.target)}>
                {display.ref}
              </a>{" "}
              · {display.title}
            </>
          ) : display.kind === "conversation" ? (
            <a className={LINK} href={hashForTarget(display.target)}>
              {display.target}
            </a>
          ) : (
            display.label
          )}
        </p>
        {group !== undefined && <CostText cost={group.summary.cost} className="text-sm font-semibold tabular-nums" />}
      </div>
      {group !== undefined && (
        <p className={`mt-1 ${NOTE} tabular-nums`}>
          {exactCount(group.summary.runs)} {group.summary.runs === 1 ? "Run" : "Runs"} · {formatTokenValue(group.summary.tokens.input)} in
          (new {formatTokenValue(group.summary.tokens.input_new)}, read {formatTokenValue(group.summary.tokens.cache_read)}, write{" "}
          {formatTokenValue(group.summary.tokens.cache_write)}) · {formatTokenValue(group.summary.tokens.output)} out
        </p>
      )}
      {group !== undefined && moreRuns && (
        <p className={`mt-1 ${NOTE}`}>
          Showing the latest {exactCount(listedCount)} of {exactCount(group.summary.runs)} Runs; group totals cover all{" "}
          {exactCount(group.summary.runs)}.
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={onClear} className={`${OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}>
          All Runs
        </button>
        <button type="button" onClick={onOpenUsage} className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}>
          {DIMENSION_LABEL[dimension]}
        </button>
      </div>
    </div>
  );
}

/** How the way to ask shows for one of the agent's Runs: an ended one keeps only what was asked of it from this page. */
function askEntryFor(run: Pick<RunUsageDto, "ended_at">, live: RunDto | undefined, askedHere: boolean): AskEntry {
  if (run.ended_at === null) return askEntry(live?.side_question);
  return askedHere ? { kind: "unavailable", reason: "The Run has ended." } : { kind: "hidden" };
}

function UsageRunRow({
  run,
  handle,
  live,
  now,
  hidden,
}: {
  readonly run: RunUsageDto;
  readonly handle: string;
  readonly live: RunDto | undefined;
  readonly now: Date;
  readonly hidden: boolean;
}) {
  const [turnsOpen, setTurnsOpen] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const askId = useId();
  const ask = askEntryFor(run, live, useAsked(run.id) !== undefined);
  const alive = run.ended_at === null;
  const turnsLabel = turnsButtonLabel(run);
  const items = turnsOpen ? runUsageItems(run) : [];

  return (
    <li className="rounded-lg border border-ink-200 bg-white px-3 py-2.5 dark:border-ink-800 dark:bg-ink-950/60">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {run.status === "running" && <Working label={`@${handle} is working`} />}
          <span className={`${CHIP} ${STATUS_TONE[run.status]}`}>{RUN_STATUS_LABEL[run.status]}</span>
          <span className="text-ink-500 tabular-nums dark:text-ink-400">
            {alive ? "for" : "lasted"} {lasted(run.started_at, run.ended_at, now)}
          </span>
        </div>
        <CostText cost={run.cost} className="shrink-0 text-sm font-semibold text-ink-900 tabular-nums dark:text-ink-100" />
      </div>

      <p className="mt-1.5 text-sm leading-snug break-words">
        <RunPlace run={run} />
      </p>

      <p className={`mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ${NOTE} break-words`}>
        <span>{formatTime(run.started_at)}</span>
        <span aria-hidden="true">·</span>
        <span>
          on <span className="text-ink-700 dark:text-ink-300">{run.runner_name}</span>
        </span>
        {run.model !== null ? (
          <>
            <span aria-hidden="true">·</span>
            <span
              title={run.runtime === null ? undefined : runtimeName(run.runtime)}
              className="inline-flex min-w-0 items-center gap-1"
            >
              {run.runtime !== null && <RuntimeIcon runtime={run.runtime} className="size-3.5" />}
              <code className="font-mono break-all">{run.model}</code>
            </span>
          </>
        ) : run.runtime !== null ? (
          <>
            <span aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1">
              <RuntimeIcon runtime={run.runtime} className="size-3.5" />
              <span>{runtimeName(run.runtime)}</span>
            </span>
          </>
        ) : null}
        <span aria-hidden="true">·</span>
        <code className="font-mono">{run.id.slice(0, 8)}</code>
      </p>

      <div className={`mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 border-t border-ink-100 pt-2 ${NOTE} tabular-nums dark:border-ink-800/80`}>
        <span className="min-w-0 break-words" title={tokensInFull(run.tokens)}>
          <span className="font-medium text-ink-700 dark:text-ink-300">
            {formatTokenValue(run.tokens.input)} in · {formatTokenValue(run.tokens.output)} out
          </span>
          <span className="block text-[11px] text-ink-500 dark:text-ink-400">
            new {formatTokenValue(run.tokens.input_new)} · read {formatTokenValue(run.tokens.cache_read)} · write{" "}
            {formatTokenValue(run.tokens.cache_write)}
          </span>
        </span>
        <div className="flex flex-wrap items-center gap-1.5 font-sans">
          {turnsLabel !== null && (
            <button
              type="button"
              className={`${turnsOpen ? PRESSED_BUTTON : OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
              aria-expanded={turnsOpen}
              onClick={() => setTurnsOpen(!turnsOpen)}
            >
              {turnsOpen ? "Hide turns" : turnsLabel}
            </button>
          )}
          <button
            type="button"
            className={`${transcriptOpen ? PRESSED_BUTTON : OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
            aria-expanded={transcriptOpen}
            onClick={() => setTranscriptOpen(!transcriptOpen)}
          >
            {transcriptOpen ? "Hide transcript" : "Transcript"}
          </button>
          {ask.kind !== "hidden" && (
            <AskButton
              entry={ask}
              handle={handle}
              open={asking}
              onToggle={() => setAsking(!asking)}
              controls={askId}
              className={`${asking ? PRESSED_BUTTON : OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
            />
          )}
        </div>
      </div>

      {turnsOpen && items.length > 0 && <RunTurnsList items={items} />}
      {asking && (
        <div className="mt-2.5">
          <AskPanel id={askId} runId={run.id} handle={handle} entry={ask} hidden={hidden} onClose={() => setAsking(false)} />
        </div>
      )}
      {transcriptOpen && (
        <div className="mt-2.5">
          <Transcript runId={run.id} live={alive} />
        </div>
      )}
    </li>
  );
}

function RunPlace({ run }: { readonly run: Pick<RunUsageDto, "task" | "conversation"> }) {
  const { task, conversation } = run;
  if (conversation === null) {
    return task === null ? (
      <span className="text-ink-500">in a conversation you cannot see</span>
    ) : (
      <>
        {"for "}
        <a className={LINK} href={hashForTarget(task.ref)}>
          {task.ref}
        </a>
        <span className="text-ink-500"> in a conversation you cannot see</span>
      </>
    );
  }
  const sameAsTask = task !== null && conversation.target.toUpperCase() === task.ref.toUpperCase();
  return (
    <>
      {"in "}
      <a className={LINK} href={hashForTarget(conversation.target)}>
        {conversation.target}
      </a>
      {sameAsTask && <span className="text-ink-600 dark:text-ink-400"> · {task.title}</span>}
      {task !== null && !sameAsTask && (
        <span className="text-ink-600 dark:text-ink-400">
          {" "}
          (for{" "}
          <a className={LINK} href={hashForTarget(task.ref)}>
            {task.ref}
          </a>
          )
        </span>
      )}
    </>
  );
}

function RunTurnsList({ items }: { readonly items: readonly RunUsageItem[] }) {
  return (
    <ol className="mt-2.5 divide-y divide-ink-100 border-l-2 border-ink-200 pl-3 dark:divide-ink-800/80 dark:border-ink-800">
      {items.map((item) => (
        <li key={item.key} className="py-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs">
            {item.kind === "turn" ? (
              <span>
                <span className="font-medium text-ink-800 dark:text-ink-200">{item.label}</span>
                <span className="text-ink-500"> · {formatTime(item.ended_at)}</span>
              </span>
            ) : (
              <span title={item.note}>
                <span className="font-medium text-amber-800 dark:text-amber-300">{item.label}</span>
                <span className="text-ink-500"> · {item.detail}</span>
              </span>
            )}
            <CostText cost={item.cost} className="font-medium text-ink-800 tabular-nums dark:text-ink-200" />
          </div>
          <p className={`mt-0.5 ${NOTE} tabular-nums`} title={tokensInFull(item.tokens)}>
            {formatTokenValue(item.tokens.input)} in · {formatTokenValue(item.tokens.output)} out · new{" "}
            {formatTokenValue(item.tokens.input_new)} · read {formatTokenValue(item.tokens.cache_read)} · write{" "}
            {formatTokenValue(item.tokens.cache_write)}
          </p>
        </li>
      ))}
    </ol>
  );
}
