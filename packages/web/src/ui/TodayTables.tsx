import { useState } from "react";
import type { ActorDto, ManagedAgentDto, RunsResponse } from "@pier/shared/protocol";
import { exactCost, tokensInFull } from "../agents/agentUsage.ts";
import { limitNote } from "../agents/agentDetails.ts";
import { describeComputerMachine } from "../manage/computerMachine.ts";
import { comparisonRows } from "../manage/computerSummary.ts";
import { buildComputersSectionSummary, describeComputerStatus, summarizeComputerSlotGroups } from "../manage/manageView.ts";
import { managePaneHash } from "../paneRoute.ts";
import { buildComputerRuntimeSlots } from "../runs/slots.ts";
import { formatSpan } from "../tasks/flow.ts";
import { type TodayAgent, usageFigures } from "../tasks/todayReport.ts";
import { AllAccountsButton } from "./AccountsUsage.tsx";
import { Avatar, formatTime } from "./bits.tsx";
import { usePane } from "./PaneContext.ts";
import { Next, ReportLink } from "./TodayCharts.tsx";
import { messageOf, type useRunners } from "./session.ts";

export function TodayAgents({ rows, actors, loaded, complete, limited }: {
  rows: readonly TodayAgent[]; actors: readonly ActorDto[] | undefined; loaded: boolean; complete: boolean; limited: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const pane = usePane();
  const largest = Math.max(...rows.map((row) => row.usage?.cost.usd ?? 0));
  return (
    <section className="td-panel td-agents" aria-label="Agent results and usage">
      <div className="td-heading">
        <h2>Agents</h2>
        <small>{rows.length || (complete ? "0" : "—")} · by est. cost</small>
        <ReportLink panel="usage" className="td-go">Token usage<Next /></ReportLink>
      </div>
      <div className="td-agent td-labels" aria-hidden="true">
        <span>Agent</span><span>Done</span><span>PRs</span><span>Asks</span><span>Tokens</span><span>Run time</span><span>Est. cost</span>
      </div>
      {!rows.length && <p className="td-empty">{!loaded ? "Loading agents…" : complete ? "No recorded agent activity." : "Agent data is incomplete."}</p>}
      {(expanded ? rows : rows.slice(0, 5)).map(({ handle, done, merged, requests, usage, elapsed }) => {
        const { tokenText, amount, partial, usd } = usageFigures(usage);
        const time = elapsed === undefined ? "—" : elapsed === 0 ? "0m" : formatSpan(elapsed);
        const cost = amount + (partial ? "+" : "");
        const actor = actors?.find((item) => item.handle === handle);
        return (
          <a key={handle} className="td-agent" href={managePaneHash(pane.base, "agent", handle)} data-pane-link="today"
            aria-label={`@${handle}, ${done ?? "—"} done, ${merged ?? "—"} PRs, ${requests ?? "—"} requests, ${tokenText} tokens, ${time} Run time, ${cost} estimated`}>
            <span className="td-person">
              <Avatar handle={handle} agent seed={actor?.avatar_seed} size="tiny" /><b className="truncate">{handle}</b>
            </span>
            <b>{done ?? "—"}</b><span>{merged ?? "—"}</span><span>{requests ?? "—"}</span>
            <span title={usage && tokensInFull(usage.tokens)}>{tokenText}</span><span>{time}</span>
            <span className="td-cost" title={usage && exactCost(usage.cost)}>
              {usd !== null && largest > 0 && <i><i style={{ width: `${usd * 100 / largest}%` }} /></i>}{cost}
            </span>
            <small>{tokenText} tokens · {time} Run time<span className="td-asks"> · {requests ?? "—"} requests</span></small>
          </a>
        );
      })}
      <div className="td-foot">
        <small>{limited && "Latest 500 Tasks. "}+ means partial. Parallel Runs overlap and include idle time.</small>
        {rows.length > 5 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "Show fewer" : `All ${rows.length}`}<Next />
        </button>}
      </div>
    </section>
  );
}

export function TodayComputers({ runners, runs, agents, now, inPanel }: {
  inPanel: boolean;
  runners: ReturnType<typeof useRunners>; runs: RunsResponse | undefined; agents: readonly ManagedAgentDto[]; now: number;
}) {
  const pane = usePane();
  const machines = runners.data?.runners;
  const summary = buildComputersSectionSummary({ runners: machines, runs: runs?.runs, queued: runs?.queued });
  const state = [...summary.activityNotes, ...summary.alertNotes].join(" · ") || (runs && machines?.length ? "Idle" : "");
  return (
    <section className="td-panel td-computers" aria-label="Computers">
      <div className="td-heading">
        <h2>Computers</h2>
        {state && <small>{inPanel ? state : <ReportLink panel="computers">{state}</ReportLink>}</small>}
        {!inPanel && <ReportLink panel="computers" className="td-go">Manage<Next /></ReportLink>}
      </div>
      {runners.error && <p role="alert" className="td-empty">{messageOf(runners.error)} <button onClick={() => void runners.refetch()}>Retry</button></p>}
      {!machines?.length && !runners.error && <p className="td-empty">{machines ? "No computers paired." : "Loading computers…"}</p>}
      {machines?.length ? <div className="td-machine td-labels"><span>Computer</span><span>Task slots</span><span>Week left · resets in</span></div> : null}
      {machines?.map((runner) => {
        const groups = runs && buildComputerRuntimeSlots({ runner, agents, runs: runs.runs, queued: runs.queued ?? [], limits: runs.limits ?? [], nowMs: now });
        const { atWorkCount, queuedCount, limits, overCap } = summarizeComputerSlotGroups(groups);
        const status = describeComputerStatus(runner, (iso) => formatTime(iso));
        const metrics = describeComputerMachine(runner, new Date(now), (iso) => formatTime(iso));
        const rows = comparisonRows(runner, groups, runners.data?.usage ?? [], now);
        const details = managePaneHash(pane.base, "computer", runner.id);
        const account = managePaneHash(pane.base, "limits", runner.id);
        return (
          <div key={runner.id} className="td-machine">
            <a className="td-host" href={details} data-pane-link="today" title={status.detail}>
              <b>{runner.name}</b>
              <small className={status.dotTone === "emerald" ? "" : "td-warn"}>
                {status.dotTone !== "emerald" && status.label + " · "}
                {runs ? atWorkCount ? `${atWorkCount} at work` : "Idle" : "Load unknown"}
                {queuedCount > 0 && ` · ${queuedCount} waiting`}{overCap && " · Over cap"}
              </small>
              {metrics?.items.map((item) => (
                <small key={item.kind} title={item.title} className={item.low ? "td-warn" : ""}>
                  {item.low && "⚠ "}{item.kind === "memory" ? `${item.value} RAM` : `Disk · ${item.value}`}
                  {!item.current && " · " + item.updated}
                </small>
              ))}
              {!metrics && <small>No resource readings</small>}
            </a>
            <div className="td-runtime">
              {rows.map(({ runtime, label, slots, quota, age, failed }) => (
                <div key={runtime}>
                  <a data-pane-link="today" href={details} aria-label={`${runner.name} · ${label} Task slots · ${slots ? `${slots.used} of ${slots.cap}` : "unknown"}`}>
                    {label}<b className={slots?.full ? "td-warn" : ""}>{slots ? `${slots.used}/${slots.cap}` : "—"}</b>
                  </a>
                  <a data-pane-link="today" href={account} aria-label={`${runner.name} · ${label} weekly quota · ${quota ? `${quota.remaining} left, resets in ${quota.reset}` : "unknown"}`}
                    className={quota && quota.level !== "normal" && runner.online ? "td-warn" : ""}
                    title={quota?.resetAt && formatTime(quota.resetAt)}>
                    {quota ? `${quota.remaining} · ${quota.reset}` : "—"}
                    {(age || failed) && <small>{failed && "Refresh failed. "}{age && "Read " + age}</small>}
                  </a>
                </div>
              ))}
              {!rows.length && <a href={details} data-pane-link="today">Runtime details<Next /></a>}
              {limits.map(({ limit }) => <a key={limit.runtime} className="td-warn" data-pane-link="today" href={account}>
                {limitNote(limit, (iso) => formatTime(iso))}
              </a>)}
            </div>
          </div>
        );
      })}
      {machines?.length ? <AllAccountsButton className="td-foot">All Claude and Codex accounts<Next /></AllAccountsButton> : null}
    </section>
  );
}
