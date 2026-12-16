import { useId, useState } from "react";

import {
  USAGE_PERIODS,
  type RunDto,
  type RunUsageDto,
  type UsageGroupDto,
  type UsagePeriod,
} from "@pier/shared/protocol";

import { exactCount, lasted, RUN_STATUS_LABEL, runtimeName } from "../agents/agentDetails.ts";
import {
  describeGroup,
  DIMENSION_LABEL,
  estimateNote,
  fallbackGroupHeading,
  formatTokenValue,
  groupCostShare,
  groupHeading,
  matchingRunCount,
  PERIOD_LABEL,
  runsCountLabel,
  runUsageItems,
  selectedGroupOf,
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
import { Segmented } from "./Segmented.tsx";
import { CostText, NOTE, UsageSummary } from "./UsageSummary.tsx";
import { Transcript } from "./RunTranscript.tsx";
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

          <div className="@container mt-3"><UsageSummary summary={data.total} /></div>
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
            ? "bg-signal-50/75 dark:bg-signal-950/30"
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
          <div aria-hidden="true" className="mt-1.5 h-1.5 overflow-hidden rounded-sm bg-ink-100 dark:bg-ink-800/90">
            <div
              className="h-full rounded-sm bg-sky-700 dark:bg-sky-500"
              style={{ width: `${share * 100}%` }}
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
