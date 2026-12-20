/**
 * One Run of a conversation, picked on its timeline (T-676): when it ran and how long it worked, how its session
 * began, what it spent, what led to it and to each later delivery, its turns, and what its transcript records. And
 * the chain: every delivery in the order it came, by whom and to whom. Wording lives in `usage/conversationUsage.ts`
 * and `usage/runTimeline.ts`.
 */

import { useState } from "react";

import type { ConversationContextResponse, ConversationRunDto, ConversationWakeMessageDto } from "@pier/shared/protocol";

import { exactCount, lasted } from "../agents/agentDetails.ts";
import { formatTokenValue, tokensInFull } from "../agents/agentUsage.ts";
import { calendarDayKey, formatDayDivider, formatHourMinute, formatTime } from "../time.ts";
import { contextRows, missingLabel, rowText, runContextOf, startLabel, type ContextRow } from "../usage/conversationUsage.ts";
import { SOURCE_LABEL, spanLabel, workedOf, type ChainRow, type SourceKind } from "../usage/runTimeline.ts";
import { CHIP, Fact, Facts, Icon, ICON_BUTTON_SM, RuntimeIcon, TONE } from "./bits.tsx";
import { useDisplayTimeZone } from "./session.ts";
import { CostText, NOTE } from "./UsageSummary.tsx";

export const START_TONE: Readonly<Record<string, string>> = { fresh: TONE.amber, fresh_cold: TONE.amber, resumed: TONE.sea };

export function Rows({ rows, max = 8 }: { readonly rows: readonly ContextRow[]; readonly max?: number }) {
  const shown = rows.slice(0, max);
  const rest = rows.slice(max);
  return (
    <ul className="mt-2 space-y-1.5">
      {shown.map((row) => (
        <li key={row.key} className="text-xs">
          <div className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-ink-700 dark:text-ink-200" title={row.label}>
              {row.label}
            </span>
            <span className="shrink-0 text-ink-500 tabular-nums dark:text-ink-400" title={`${exactCount(row.chars)} characters`}>
              {rowText(row)}
            </span>
          </div>
          <div aria-hidden="true" className="mt-0.5 h-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
            <div className="h-full rounded-full bg-signal-400" style={{ width: `${Math.max(1, Math.round(row.share * 100))}%` }} />
          </div>
        </li>
      ))}
      {rest.length > 0 && <li className={NOTE}>and {rest.length} smaller parts</li>}
    </ul>
  );
}

const KIND_DOT: Readonly<Record<SourceKind, string>> = {
  person: "bg-ink-900 dark:bg-white rounded-full",
  agent: "rounded-full ring-2 ring-inset ring-sky-700 dark:ring-sky-400",
  event: "rounded-[2px] bg-violet-500 dark:bg-violet-400",
  server: "rounded-[2px] bg-slate-500 dark:bg-slate-400",
  wake: "rotate-45 rounded-[1px] bg-teal-500 dark:bg-teal-400",
};

export function KindDot({ kind }: { readonly kind: SourceKind }) {
  return <span aria-hidden="true" title={SOURCE_LABEL[kind]} className={`inline-block size-2 shrink-0 ${KIND_DOT[kind]}`} />;
}

/** `#42 alice`, `#43 Pier`, `#44 wake 3`. */
export function sourceText(message: ConversationWakeMessageDto): string {
  const who = message.by_server === true ? "Pier" : (message.author_handle ?? "someone");
  return `#${message.conv_seq} ${message.wake_return === undefined ? who : `${who}'s wake ${message.wake_return}`}`;
}

const turnName = (seq: number | null): string => (seq === null ? "its turn" : `turn ${seq}`);

const SECTION = "border-t border-ink-200 pt-3 dark:border-ink-800";

export function RunPanel({
  run,
  context,
  contextError,
  kindOf,
  onClose,
}: {
  readonly run: ConversationRunDto;
  readonly context: ConversationContextResponse | undefined;
  readonly contextError: boolean;
  kindOf(message: ConversationWakeMessageDto): SourceKind;
  onClose(): void;
}) {
  const { effective: timeZone } = useDisplayTimeZone();
  const now = new Date();
  const start = startLabel(run);
  const worked = workedOf(run);
  const parts = runContextOf(context, run.id);
  const [allTurns, setAllTurns] = useState(false);
  const turns = allTurns ? run.timeline.turns : run.timeline.turns.slice(-8);
  return (
    <section aria-label={`The run of ${run.agent_handle}`} className="space-y-3 text-sm" data-run-panel={run.id}>
      <header className="flex items-start gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
          {run.runtime !== null && <RuntimeIcon runtime={run.runtime} />}
          <span className="font-semibold">{run.agent_handle}</span>
          <span className={`${CHIP} ${START_TONE[run.session_start ?? ""] ?? TONE.neutral}`} title={start.title}>
            {start.text}
          </span>
          <span className={`${CHIP} ${TONE.neutral}`}>{run.status}</span>
        </div>
        <button type="button" onClick={onClose} aria-label="Close the run's details" className={ICON_BUTTON_SM}>
          <Icon name="close" className="size-3.5" />
        </button>
      </header>
      <Facts>
        <Fact name="Ran">
          {formatTime(run.started_at, now, timeZone)} – {run.ended_at === null ? "now" : formatTime(run.ended_at, now, timeZone)} · {lasted(run.started_at, run.ended_at)}
        </Fact>
        <Fact name="Worked">{worked === null ? "No whole turn recorded" : `${spanLabel(worked.ms)} in ${worked.turns} ${worked.turns === 1 ? "turn" : "turns"} recorded`}</Fact>
        <Fact name="Spent">
          <CostText cost={run.cost} className="font-medium" />
        </Fact>
        <Fact name="Tokens">
          <span title={tokensInFull(run.tokens)}>
            {formatTokenValue(run.tokens.input)} in ({formatTokenValue(run.tokens.cache_read)} cache read, {formatTokenValue(run.tokens.cache_write)} cache write) ·{" "}
            {formatTokenValue(run.tokens.output)} out
          </span>
        </Fact>
        {run.last_context_tokens !== null && (
          <Fact name="Context">{formatTokenValue({ value: run.last_context_tokens, status: "complete" })} at its last turn</Fact>
        )}
        <Fact name="Where">
          {run.runner_name}
          {run.model === null ? "" : ` · ${run.model}`}
        </Fact>
      </Facts>

      <div className={SECTION}>
        <h4 className="text-xs font-semibold">What woke it</h4>
        {run.timeline.deliveries.length === 0 ? (
          <p className={`mt-1 ${NOTE}`}>Not recorded any more (records are kept a week).</p>
        ) : (
          <ol className="mt-1.5 space-y-1">
            {run.started_by === null && <li className={NOTE}>What started it is no longer recorded; later deliveries still are.</li>}
            {run.timeline.deliveries.map((delivery, index) => {
              const turn = delivery.turn === null ? null : run.timeline.turns[delivery.turn];
              return (
                <li key={`${delivery.at}:${index}`} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                  <span className="w-11 shrink-0 text-ink-500 tabular-nums dark:text-ink-400">{formatHourMinute(delivery.at, timeZone)}</span>
                  <span className="font-medium">{delivery.started_run ? "Started" : delivery.starts_turn === true ? "Woke" : delivery.starts_turn === false ? "Joined" : "Delivered"}</span>
                  {delivery.source.messages.length === 0 ? (
                    <span className={NOTE}>by nothing seen here</span>
                  ) : (
                    delivery.source.messages.slice(0, 4).map((message) => (
                      <span key={message.id} className="inline-flex items-center gap-1">
                        <KindDot kind={kindOf(message)} />
                        {sourceText(message)}
                      </span>
                    ))
                  )}
                  {delivery.source.messages.length > 4 && <span className={NOTE}>+{delivery.source.messages.length - 4}</span>}
                  {delivery.source.retry !== null && <span className={NOTE}>(a failed turn done again)</span>}
                  <span className={`ml-auto ${NOTE}`}>{turn === undefined || turn === null ? "no turn has ended with it" : `taken in by turn ${turn.seq ?? (delivery.turn ?? 0) + 1}`}</span>
                </li>
              );
            })}
          </ol>
        )}
        {run.timeline.trimmed && <p className={`mt-1 ${NOTE}`}>Only the newest 200 deliveries and turns are listed.</p>}
      </div>

      {run.timeline.turns.length > 0 && (
        <div className={SECTION}>
          <h4 className="text-xs font-semibold">Turns</h4>
          <ol className="mt-1.5 space-y-0.5 text-xs tabular-nums">
            {turns.map((turn, index) => (
              <li key={`${turn.seq ?? ""}:${turn.started_at ?? turn.ended_at ?? index}`} className="flex gap-2">
                <span className="w-14 shrink-0 text-ink-500 dark:text-ink-400">Turn {turn.seq ?? index + 1}</span>
                <span>
                  {turn.started_at === null ? "start not recorded" : formatHourMinute(turn.started_at, timeZone)} –{" "}
                  {turn.ended_at === null ? (run.status === "running" && turn === run.timeline.turns.at(-1) ? "at work" : "end not recorded") : formatHourMinute(turn.ended_at, timeZone)}
                </span>
                {turn.started_at !== null && turn.ended_at !== null && <span className={NOTE}>{spanLabel(Date.parse(turn.ended_at) - Date.parse(turn.started_at))}</span>}
                {turn.outcome !== null && turn.outcome !== "ok" && <span className={`${CHIP} ${TONE.rose}`}>{turn.outcome}</span>}
              </li>
            ))}
          </ol>
          {run.timeline.turns.length > turns.length && (
            <button type="button" onClick={() => setAllTurns(true)} className="mt-1 text-xs font-medium text-ink-600 hover:underline dark:text-ink-300">
              Show all {run.timeline.turns.length} turns
            </button>
          )}
        </div>
      )}

      <div className={SECTION}>
        <h4 className="text-xs font-semibold">What its transcript records</h4>
        {contextError ? (
          <p className={`mt-1 ${NOTE}`}>Not available.</p>
        ) : context === undefined ? (
          <p className={`mt-1 ${NOTE}`}>Reading the transcript on its computer…</p>
        ) : parts === undefined ? (
          <p className={`mt-1 ${NOTE}`}>Only the newest {context.runs.length} runs here are read.</p>
        ) : parts.parts === undefined ? (
          <p className={`mt-1 ${NOTE}`}>Not available: {missingLabel(parts.missing)}.</p>
        ) : (
          <Rows rows={contextRows([parts.parts])} max={12} />
        )}
      </div>
    </section>
  );
}

/** Every delivery in the order it came: who led to whose turn. */
export function Chain({
  rows,
  selected,
  onSelect,
}: {
  readonly rows: readonly ChainRow[];
  readonly selected: string | null;
  onSelect(runId: string): void;
}) {
  const { effective: timeZone } = useDisplayTimeZone();
  const now = new Date();
  if (rows.length === 0) return <p className={NOTE}>No delivery is recorded here any more (records are kept a week).</p>;
  let day = "";
  return (
    <ol className="divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white text-xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950" aria-label="What woke whom">
      {rows.map((row) => {
        const thisDay = calendarDayKey(row.at, timeZone) ?? "";
        const showDay = thisDay !== day;
        day = thisDay;
        const on = row.run.id === selected;
        return (
          <li key={row.key}>
            {showDay && <div className="bg-ink-50 px-3 py-1 text-[11px] font-medium text-ink-500 dark:bg-ink-900 dark:text-ink-400">{formatDayDivider(row.at, now, timeZone)}</div>}
            <button
              type="button"
              onClick={() => onSelect(row.run.id)}
              aria-pressed={on}
              className={`flex w-full flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-left pointer-coarse:min-h-11 ${on ? "bg-sky-50 dark:bg-sky-950/50" : "hover:bg-ink-50 dark:hover:bg-ink-900"}`}
            >
              <span className="w-11 shrink-0 text-ink-500 tabular-nums dark:text-ink-400">{formatHourMinute(row.at, timeZone)}</span>
              <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
                {row.sources.length === 0 ? (
                  <span className={NOTE}>nothing seen here</span>
                ) : (
                  row.sources.slice(0, 3).map((source) => (
                    <span key={source.message.id} className="inline-flex items-center gap-1">
                      <KindDot kind={source.kind} />
                      {sourceText(source.message)}
                    </span>
                  ))
                )}
                {row.sources.length > 3 && <span className={NOTE}>+{row.sources.length - 3}</span>}
              </span>
              <span aria-hidden="true" className="text-ink-400">
                →
              </span>
              <span className="inline-flex items-center gap-1 font-medium">
                {row.run.runtime !== null && <RuntimeIcon runtime={row.run.runtime} />}
                {row.run.agent_handle}
              </span>
              {row.startedRun ? (
                <span className={`${CHIP} ${START_TONE[row.run.session_start ?? ""] ?? TONE.neutral}`}>{startLabel(row.run).text}</span>
              ) : (
                <span className={NOTE}>{row.startsTurn === true ? "woke it" : row.startsTurn === false ? "joined a turn at work" : "delivered"}</span>
              )}
              {row.retry && <span className={NOTE}>(a failed turn done again)</span>}
              <span className={`ml-auto tabular-nums ${NOTE}`}>
                {row.turn === null
                  ? "no turn ended with it"
                  : row.turn.started_at !== null && row.turn.ended_at !== null
                    ? `${turnName(row.turn.seq)} · ${spanLabel(Date.parse(row.turn.ended_at) - Date.parse(row.turn.started_at))}${row.turn.outcome !== null && row.turn.outcome !== "ok" ? ` · ${row.turn.outcome}` : ""}`
                    : turnName(row.turn.seq)}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
