/**
 * The details behind a conversation's usage badge (T-586, T-676), in three views: the timeline of who woke whose
 * Run (`ConversationTimeline.tsx`), the same as a list in the order things came, and the summary of what the Runs
 * spent together, how they began, how that compares, what the transcripts of the newest record by part, and each
 * Run with what started it. A Run picked in the first two shows its details beside them (`ConversationRunPanel.tsx`).
 * Logic and wording live in `usage/conversationUsage.ts` and `usage/runTimeline.ts`.
 */

import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import type { ActorDto, ConversationContextResponse, ConversationPeersResponse, ConversationRunDto, ConversationUsageResponse } from "@pier/shared/protocol";

import { exactCount, lasted } from "../agents/agentDetails.ts";
import { estimateNote, formatTokenValue, tokensInFull } from "../agents/agentUsage.ts";
import {
  contextRows,
  conversationUsageKey,
  laterLine,
  missingLabel,
  runContextOf,
  startedByLine,
  startLabel,
  startsLine,
  summarizeContext,
  topParts,
} from "../usage/conversationUsage.ts";
import { comparePeers, contextWithin, type PeerComparison } from "../usage/peerAdvice.ts";
import { chainRows, coverageNotes, sourceKind } from "../usage/runTimeline.ts";
import { ALERT, CHIP, Fact, Facts, formatTime, RuntimeIcon, SEGMENT_GROUP, segmentClass, TONE } from "./bits.tsx";
import { Chain, Rows, RunPanel, START_TONE } from "./ConversationRunPanel.tsx";
import { ConversationTimeline } from "./ConversationTimeline.tsx";
import { CostText, NOTE, UsageSummary } from "./UsageSummary.tsx";
import { messageOf, useActors, useDisplayTimeZone, useSession } from "./session.ts";

const CHARS_NOTE =
  "Characters of text the transcripts recorded, not tokens: a runtime may send one text to its model many times, or never, and its own system prompt and tool definitions are not recorded.";

function Composition({ context, error }: { readonly context: ConversationContextResponse | undefined; readonly error: unknown }) {
  if (error !== null && error !== undefined) {
    return <p className={`mt-2 ${NOTE}`}>Not available: {messageOf(error)}</p>;
  }
  if (context === undefined) return <p className={`mt-2 ${NOTE}`}>Reading the transcripts on each computer…</p>;
  const summary = summarizeContext(context);
  return (
    <>
      <p className={`mt-1 ${NOTE}`}>
        From {summary.coverage}
        {summary.partial && ", some only in part (a very long transcript is read up to its first 8 MB)"}
        {summary.compactions > 0 && `; the context was compacted ${summary.compactions} ${summary.compactions === 1 ? "time" : "times"}`}.
      </p>
      {summary.missing.length > 0 && (
        <ul className={`mt-1 list-disc pl-4 ${NOTE}`}>
          {summary.missing.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {summary.rows.length === 0 ? <p className={`mt-2 ${NOTE}`}>Nothing recorded to count.</p> : <Rows rows={summary.rows} />}
      <p className={`mt-2 leading-relaxed ${NOTE}`}>{CHARS_NOTE}</p>
    </>
  );
}

function Peers({ comparison }: { readonly comparison: PeerComparison }) {
  return (
    <section className="mt-5 border-t border-ink-200 pt-4 dark:border-ink-800" aria-label="Compared with similar conversations">
      <h3 className="text-sm font-semibold">Compared with similar conversations</h3>
      <p className={`mt-1 ${NOTE}`}>{comparison.heading}. The badge counts all time; this compares the same 30 days on both sides.</p>
      <table className="mt-2 w-full text-xs tabular-nums">
        <thead>
          <tr className="text-left text-ink-500 dark:text-ink-400">
            <th className="py-1 font-normal" />
            <th className="py-1 text-right font-normal">Here</th>
            <th className="py-1 text-right font-normal">Median</th>
          </tr>
        </thead>
        <tbody>
          {comparison.rows.map((row) => (
            <tr key={row.key} className="border-t border-ink-100 dark:border-ink-800">
              <td className="py-1">{row.label}</td>
              <td className={`py-1 text-right ${row.high ? "font-semibold text-amber-700 dark:text-amber-300" : ""}`}>
                {row.current}
                {row.high && <span className="sr-only"> (high)</span>}
              </td>
              <td className="py-1 text-right text-ink-500 dark:text-ink-400">{row.median ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {comparison.note !== null && <p className={`mt-2 ${NOTE}`}>{comparison.note}</p>}
      {comparison.advice.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {comparison.advice.map((line) => (
            <li key={line} className="rounded-md bg-amber-50 px-2.5 py-1.5 text-xs leading-relaxed text-amber-950 dark:bg-amber-400/10 dark:text-amber-100">
              {line}
            </li>
          ))}
        </ul>
      )}
      {comparison.note === null && !comparison.anyHigh && <p className={`mt-2 ${NOTE}`}>Nothing here is twice its median or more.</p>}
      {comparison.anyHigh && comparison.advice.length === 0 && (
        <p className={`mt-2 ${NOTE}`}>What is marked is twice its median or more; the numbers do not show why, so there is no advice.</p>
      )}
    </section>
  );
}

function RunRow({ run, context }: { readonly run: ConversationRunDto; readonly context: ConversationContextResponse | undefined }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const [open, setOpen] = useState(false);
  const start = startLabel(run);
  const parts = runContextOf(context, run.id);
  return (
    <li className="px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {run.runtime !== null && <RuntimeIcon runtime={run.runtime} />}
        <span className="font-medium">{run.agent_handle}</span>
        <span className={`${CHIP} ${START_TONE[run.session_start ?? ""] ?? TONE.neutral}`} title={start.title}>
          {start.text}
        </span>
        <span className={`${NOTE} tabular-nums`}>
          {formatTime(run.started_at, new Date(), timeZone)} · {lasted(run.started_at, run.ended_at)}
        </span>
        <CostText cost={run.cost} className="ml-auto text-xs font-medium tabular-nums" />
      </div>
      <p className={`mt-1 tabular-nums ${NOTE}`} title={tokensInFull(run.tokens)}>
        {formatTokenValue(run.tokens.input)} in ({formatTokenValue(run.tokens.cache_read)} cache read, {formatTokenValue(run.tokens.cache_write)} cache
        write) · {formatTokenValue(run.tokens.output)} out
        {run.last_context_tokens !== null && ` · context ${formatTokenValue({ value: run.last_context_tokens, status: "complete" })} at its last turn`}
      </p>
      <p className={`mt-0.5 ${NOTE}`}>{startedByLine(run)}</p>
      <p className={`mt-0.5 ${NOTE}`}>{laterLine(run)}</p>
      {parts !== undefined && (
        <div className="mt-1">
          <button type="button" aria-expanded={open} onClick={() => setOpen((was) => !was)} className="text-xs font-medium text-ink-600 hover:underline dark:text-ink-300">
            {open ? "Hide what its transcript records" : "What its transcript records"}
          </button>
          {open &&
            (parts.parts === undefined ? (
              <p className={`mt-1 ${NOTE}`}>Not available: {missingLabel(parts.missing)}.</p>
            ) : (
              <Rows rows={contextRows([parts.parts])} max={12} />
            ))}
        </div>
      )}
    </li>
  );
}

type View = "timeline" | "chain" | "summary";

const VIEWS: readonly { readonly view: View; readonly label: string }[] = [
  { view: "timeline", label: "Timeline" },
  { view: "chain", label: "Who woke whom" },
  { view: "summary", label: "Summary" },
];

export function ConversationUsageDetails({ conversationId }: { readonly conversationId: string }) {
  const { api } = useSession();
  const usage = useQuery({ queryKey: [...conversationUsageKey(conversationId), "details"], queryFn: () => api.conversationUsage(conversationId) });
  const context = useQuery({
    // Not under `conversation-usage`, which each change of Runs refreshes: this asks the computers to read transcripts.
    queryKey: ["conversation-context", conversationId],
    queryFn: () => api.conversationContext(conversationId),
    retry: false,
    staleTime: 60_000,
  });
  const peers = useQuery({ queryKey: [...conversationUsageKey(conversationId), "peers"], queryFn: () => api.conversationPeers(conversationId) });
  const actors = useActors().data?.actors ?? NO_ACTORS;
  const [view, setView] = useState<View>("timeline");
  const [selected, setSelected] = useState<string | null>(null);
  const data = usage.data;
  const people = useMemo(() => new Set(actors.filter((actor) => actor.kind === "human").map((actor) => actor.handle)), [actors]);
  if (data === undefined) {
    return <p className={`px-4 py-4 ${usage.error === null ? "text-sm text-ink-500" : ALERT}`}>{usage.error === null ? "Loading…" : messageOf(usage.error)}</p>;
  }
  const picked = data.runs.find((run) => run.id === selected);
  const notes = coverageNotes(data);
  const select = (runId: string) => setSelected((was) => (was === runId ? null : runId));
  return (
    <div className="px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className={SEGMENT_GROUP} role="tablist" aria-label="View">
          {VIEWS.map((one) => (
            <button key={one.view} type="button" role="tab" aria-selected={view === one.view} onClick={() => setView(one.view)} className={segmentClass(view === one.view)}>
              {one.label}
            </button>
          ))}
        </div>
        <p className={`tabular-nums ${NOTE}`}>
          <CostText cost={data.total.cost} className="font-medium text-ink-800 dark:text-ink-100" /> · {data.total.runs} {data.total.runs === 1 ? "run" : "runs"} · {startsLine(data.starts)}
        </p>
      </div>
      {view === "summary" ? (
        <Summary data={data} context={context.data} contextError={context.error} peers={peers.data} />
      ) : (
        <div className={`mt-3 grid gap-3 ${picked === undefined ? "" : "lg:grid-cols-[minmax(0,1fr)_24rem]"}`}>
          <div className="min-w-0">
            {view === "timeline" ? (
              <ConversationTimeline runs={data.runs} actors={actors} selected={selected} onSelect={select} />
            ) : (
              <Chain rows={chainRows(data.runs, actors)} selected={selected} onSelect={select} />
            )}
            {notes.length > 0 && (
              <ul className={`mt-2 space-y-0.5 ${NOTE}`}>
                {notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
            {picked === undefined && <p className={`mt-2 ${NOTE}`}>Pick a run, a turn or a delivery to see its details.</p>}
          </div>
          {picked !== undefined && (
            <div className="min-w-0 rounded-lg border border-ink-200 bg-white p-3 lg:sticky lg:top-0 lg:max-h-[calc(var(--app-height,100dvh)-9rem)] lg:self-start lg:overflow-y-auto dark:border-ink-800 dark:bg-ink-950">
              <RunPanel
                run={picked}
                context={context.data}
                contextError={context.error !== null}
                kindOf={(message) => sourceKind(message, people)}
                onClose={() => setSelected(null)}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const NO_ACTORS: readonly ActorDto[] = [];

/** What the Runs spent together, how they began, how that compares, what the transcripts record, and each Run. */
function Summary({
  data,
  context,
  contextError,
  peers,
}: {
  readonly data: ConversationUsageResponse;
  readonly context: ConversationContextResponse | undefined;
  readonly contextError: unknown;
  readonly peers: ConversationPeersResponse | undefined;
}) {
  const composition = context === undefined ? undefined : summarizeContext(context);
  const rows = composition?.rows ?? [];
  // The advice compares the last 30 days: what the transcripts record counts only the Runs of that window too.
  const windowed =
    context === undefined || peers === undefined
      ? undefined
      : summarizeContext(contextWithin(context, new Map(data.runs.map((run) => [run.id, run.started_at])), peers.since, peers.current.runs));
  const comparison = peers === undefined ? null : comparePeers(peers, windowed);
  return (
    <div className="mx-auto mt-4 max-w-3xl">
      <div className="@container">
        <UsageSummary summary={data.total} />
      </div>
      <Facts className="mt-3">
        <Fact name="Sessions">{startsLine(data.starts)}</Fact>
        <Fact name="Turns">{data.turns.value === null ? "Not numbered" : `${exactCount(data.turns.value)}${data.turns.status === "partial" ? " (some runs numbered none)" : ""}`}</Fact>
        <Fact name="Largest parts">{contextError !== null ? "Not available" : context === undefined ? "Reading…" : rows.length === 0 ? "Nothing recorded" : topParts(rows)}</Fact>
      </Facts>
      <p className={`mt-2 leading-relaxed ${NOTE}`}>{estimateNote(data.estimate)}</p>

      {comparison !== null && <Peers comparison={comparison} />}

      <section className="mt-5 border-t border-ink-200 pt-4 dark:border-ink-800" aria-label="What the transcripts record">
        <h3 className="text-sm font-semibold">What the transcripts record</h3>
        <Composition context={context} error={contextError} />
      </section>

      <section className="mt-5 border-t border-ink-200 pt-4 dark:border-ink-800" aria-label="Runs">
        <h3 className="text-sm font-semibold">
          Runs <span className={`${NOTE} font-normal`}>{data.more_runs ? `newest ${data.runs.length} of ${data.total.runs}` : data.total.runs}</span>
        </h3>
        <ul className="mt-2 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/70">
          {data.runs.map((run) => (
            <RunRow key={run.id} run={run} context={context} />
          ))}
        </ul>
      </section>
    </div>
  );
}
