import { useMemo, useState } from "react";
import type {
  CachedRuntimeUsageDto,
  CredentialLimitDto,
  ManagedAgentDto,
  QueuedWakeDto,
  RunDto,
  RunnerDto,
} from "@pier/shared/protocol";
import { Clock as ClockIcon } from "lucide-react";
import { buildComputerMap, cardMarks, cardRuntimes, placeAttention, type MapAgent, type MapRuntime } from "../manage/computerMap.ts";
import { describeComputerMachine, type ComputerMachineView } from "../manage/computerMachine.ts";
import { comparisonRows, computerAttention, type ComputerAttention } from "../manage/computerSummary.ts";
import { describeComputerStatus, drainWaitingFor, summarizeComputerSlotGroups } from "../manage/manageView.ts";
import { managePaneHash } from "../paneRoute.ts";
import { buildComputerRuntimeSlots } from "../runs/slots.ts";
import { Avatar, CHIP, formatTime, Icon, LINK, OUTLINE_BUTTON, RuntimeIcon, TONE } from "./bits.tsx";
import { useAgentChanges } from "./ComputerPane.tsx";
import { Warning } from "./ComputerAttention.tsx";
import { reportFailure } from "./kit.tsx";
import { useRefresh } from "./ManageShared.tsx";
import { usePane } from "./PaneContext.ts";
import { messageOf, useActors, useSession } from "./session.ts";
import "./computerCards.css";

interface Work {
  readonly usage: readonly CachedRuntimeUsageDto[];
  readonly agents: readonly ManagedAgentDto[] | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
}

type Reading = ReturnType<typeof comparisonRows>[number];
type Seeds = ReadonlyMap<string, string | null | undefined>;

/** Each computer keeps its readings and the agents on each runtime together, including in a narrow split view. */
export function ComputerCards({
  runners,
  onFilterAgentsByComputer,
  ...work
}: Work & { readonly runners: readonly RunnerDto[]; onFilterAgentsByComputer(runnerId: string): void }) {
  const { agents, runs, queued } = work;
  const map = useMemo(() => buildComputerMap({ runners, agents: agents ?? [], runs, queued }), [runners, agents, runs, queued]);
  const seeds = useSeeds();
  const anyone = map.computers.some((computer) => computer.assignedCount > 0 || computer.atWork > 0) || map.unplaced.length > 0;

  return (
    <>
      <ul className="computer-cards">
        {map.computers.map(({ runner, runtimes, atWork, assignedCount }) => (
          <ComputerCard
            key={runner.id}
            runner={runner}
            drawn={runtimes}
            atWork={atWork}
            agentCount={agents === undefined ? undefined : assignedCount}
            seeds={seeds}
            work={work}
            onFilterAgents={() => onFilterAgentsByComputer(runner.id)}
          />
        ))}
        {map.unplaced.length > 0 && (
          <li className="computer-card">
            <div className="card-computer">
              <h3 className="card-name text-ink-500 dark:text-ink-400">Not on a computer</h3>
            </div>
            <div className="card-runtimes">
              {map.unplaced.map(({ runtime, label, agents: placed }) => (
                <RuntimeBlock key={runtime ?? "__none__"} runtime={runtime} label={label} agents={placed} reading={undefined} marks={[]} online seeds={seeds} />
              ))}
            </div>
          </li>
        )}
      </ul>
      {anyone && runs !== undefined && (
        <p className="card-legend">
          <span><i className="card-dot at-work" aria-hidden="true" />At work</span>
          <span><i className="card-dot waiting" aria-hidden="true" />Waiting</span>
        </p>
      )}
    </>
  );
}

function useSeeds(): Seeds {
  const { data } = useActors();
  return useMemo(() => new Map((data?.actors ?? []).map((actor) => [actor.handle, actor.avatar_seed])), [data]);
}

function ComputerCard({
  runner,
  drawn,
  atWork,
  agentCount,
  seeds,
  work: { usage, agents, runs, queued, limits, nowMs },
  onFilterAgents,
}: {
  readonly runner: RunnerDto;
  readonly drawn: readonly MapRuntime[];
  readonly atWork: number;
  readonly agentCount: number | undefined;
  readonly seeds: Seeds;
  readonly work: Work;
  onFilterAgents(): void;
}) {
  const pane = usePane();
  const { changes } = useAgentChanges(runner);
  const status = describeComputerStatus(runner, (iso) => formatTime(iso));
  const slotGroups = runs === undefined ? undefined : buildComputerRuntimeSlots({ runner, agents, runs, queued, limits, nowMs });
  const slots = summarizeComputerSlotGroups(slotGroups);
  const rows = comparisonRows(runner, slotGroups, usage, nowMs);
  const machine = describeComputerMachine(runner, new Date(nowMs), (iso) => formatTime(iso));
  const runtimes = cardRuntimes(drawn, rows);
  const marks = cardMarks(placeAttention({
    online: runner.online,
    items: computerAttention({ online: runner.online, rows, machine: machine?.items ?? [], daemonChanges: changes.length }),
    rows,
    slots,
    drawn: runtimes.map((group) => group.runtime),
    formatWhen: (iso) => formatTime(iso),
  }));
  const online = status.dotTone === "emerald";
  const detailHref = managePaneHash(pane.base, "computer", runner.id);
  const limitsHref = managePaneHash(pane.base, "limits", runner.id);
  const selected = pane.manage?.id === runner.id && (pane.manage.kind === "computer" || pane.manage.kind === "limits");
  const note = !runner.online ? status.detail : runner.speaks === false ? "Cannot take work" : null;

  return (
    <li className={`computer-card ${runner.online ? "" : "offline"} ${selected ? "selected" : ""}`}>
      <div className="card-computer">
        <div className="card-head">
          <h3 className="card-name">
            <button
              type="button"
              aria-label={`Details of ${runner.name}`}
              aria-description={status.detail}
              aria-expanded={selected && pane.manage?.kind === "computer"}
              title={status.detail}
              onClick={(event) => pane.show(detailHref, event.currentTarget)}
            >
              <span aria-hidden="true" className={`card-status ${online ? "online" : status.dotTone === "amber" ? "amber" : ""}`} />
              <span className="min-w-0 wrap-anywhere">{runner.name}</span>
              <Icon name="next" className="size-4 shrink-0 text-ink-400" />
            </button>
          </h3>
          <span className="card-activity">
            {!online ? (
              <strong className="warning"><Warning />{status.label}</strong>
            ) : atWork > 0 ? (
              <strong className="at-work">{atWork} at work</strong>
            ) : (
              <span>{runs === undefined ? status.label : "Idle"}</span>
            )}
          </span>
        </div>
        <div className="card-sub">
          {agentCount !== undefined && agentCount > 0 ? (
            <button type="button" onClick={onFilterAgents} aria-label={`Filter agents on ${runner.name} (${agentCount})`} className={LINK}>
              {agentCount} {agentCount === 1 ? "agent" : "agents"}
            </button>
          ) : (
            agentCount === 0 && <span>No agents</span>
          )}
          {slots.queuedCount > 0 && <span className="waiting-count">{slots.queuedCount} waiting</span>}
          {runner.runtimes !== null && (
            <button
              type="button"
              className="card-limits"
              aria-label={`Account limits on ${runner.name}`}
              aria-expanded={selected && pane.manage?.kind === "limits"}
              title={`Account limits on ${runner.name}`}
              onClick={(event) => pane.show(limitsHref, event.currentTarget)}
            >
              Account limits<Icon name="next" className="size-3.5" />
            </button>
          )}
        </div>
        {note !== null && <p className="card-note">{note}</p>}
        <Marks name={runner.name} items={marks.computer} className="card-marks" />
        <Readings machine={machine} />
      </div>
      {runtimes.length > 0 && (
        <div className="card-runtimes">
          {runtimes.map(({ runtime, label, agents: placed, reading }) => (
            <RuntimeBlock
              key={runtime ?? "__none__"}
              runtime={runtime}
              label={label}
              agents={placed}
              reading={reading}
              marks={marks.runtimes.get(runtime) ?? []}
              online={runner.online}
              seeds={seeds}
            />
          ))}
        </div>
      )}
      {runner.pause !== null && <Paused runner={runner} runs={runs} />}
    </li>
  );
}

/** Memory and disk as two lines with a meter each; a low one turns amber here rather than in a second chip. */
function Readings({ machine }: { readonly machine: ComputerMachineView | null }) {
  if (machine === null) return <p className="card-note">No memory or disk readings</p>;
  return (
    <div className="card-readings">
      {machine.items.map((item) => (
        <div key={item.kind} className={`card-line ${item.low ? "warning" : ""}`} title={item.title}>
          <span className="card-label">{item.low && <Warning />}{item.label}</span>
          <Meter ratio={item.usedRatio} tone={item.low ? "low" : ""} />
          <span className="card-value">{item.value}</span>
        </div>
      ))}
      {machine.items.some((item) => !item.current) && (
        <p className="card-note">{machine.updated ?? machine.items.map((item) => `${item.label}: ${item.updated.toLowerCase()}`).join(" · ")}</p>
      )}
    </div>
  );
}

function Meter({ ratio, tone }: { readonly ratio: number; readonly tone: string }) {
  return (
    <span aria-hidden="true" className="card-meter">
      <span className={tone} style={{ width: `${ratio * 100}%` }} />
    </span>
  );
}

function Clock() {
  return <ClockIcon aria-hidden="true" className="size-3 shrink-0" />;
}

/** Slots and quota share the first line when there is room. The agents on this runtime follow. */
function RuntimeBlock({
  runtime,
  label,
  agents,
  reading,
  marks,
  online,
  seeds,
}: {
  readonly runtime: string | null;
  readonly label: string;
  readonly agents: readonly MapAgent[];
  readonly reading: Reading | undefined;
  readonly marks: readonly ComputerAttention[];
  readonly online: boolean;
  readonly seeds: Seeds;
}) {
  const slots = reading?.slots;
  const quota = reading?.quota;
  const warn = quota !== undefined && quota.level !== "normal" && online;
  const gap = reading?.gap;
  const age = reading !== undefined && (reading.failed || (reading.stale && reading.age)) ? reading.age : undefined;
  return (
    <div role="group" className={`card-runtime ${agents.length === 0 ? "quiet" : ""}`} aria-label={label}>
      <div className="card-line">
        <span className="card-label runtime-name">
          {runtime !== null && <RuntimeIcon runtime={runtime} className="size-4" />}
          <span className="min-w-0 wrap-anywhere">{label}</span>
        </span>
        {slots && (
          <span className={`card-value slot-count ${slots.full ? "warning" : slots.used ? "at-work" : ""}`} title="Task slots in use of this computer's cap">
            <span className="sr-only">Task slots </span><b>{slots.used}</b> / {slots.cap}
            <span aria-hidden="true"> slots</span>
          </span>
        )}
      </div>
      {(quota !== undefined || gap !== undefined || age !== undefined) && (
        <p className={`card-quota ${warn ? `warning ${quota.level}` : reading?.stale ? "stale" : ""}`}>
          {quota !== undefined ? (
            <>
              {warn && <Warning />}
              <span className="quota-left"><span className="sr-only">Weekly quota </span>{quota.remaining} left</span>
              <span>this week</span>
              {quota.reset !== "—" && (
                <span className="card-reset" title={quota.resetAt && formatTime(quota.resetAt)}>· resets in {quota.reset}</span>
              )}
            </>
          ) : gap !== undefined ? (
            <span><span className="sr-only">Weekly quota: </span>{gap}</span>
          ) : null}
          {age !== undefined && (
            <span className="quota-age"><Clock />{reading?.failed ? `Refresh failed · read ${age}` : `Read ${age}`}</span>
          )}
        </p>
      )}
      <Marks name={label} items={marks} className="card-marks" />
      {agents.length > 0 && (
        <ul className="card-agents" aria-label={`Agents on ${label}`}>
          {agents.map((agent) => <AgentChip key={agent.handle} agent={agent} seed={seeds.get(agent.handle)} />)}
        </ul>
      )}
    </div>
  );
}

function AgentChip({ agent: { handle, atWork, waiting }, seed }: { readonly agent: MapAgent; readonly seed: string | null | undefined }) {
  const pane = usePane();
  const selected = pane.manage?.kind === "agent" && pane.manage.id === handle;
  const state = [atWork > 0 && `${atWork} at work`, waiting !== null && waitingText(waiting)].filter(Boolean).join(", ");
  return (
    <li>
      <button
        type="button"
        className={`card-agent ${atWork > 0 ? "at-work" : waiting !== null ? "waiting" : ""} ${selected ? "selected" : ""}`}
        aria-label={`Details of @${handle}${state === "" ? "" : `, ${state}`}`}
        title={state === "" ? `@${handle}` : `@${handle}, ${state}`}
        onClick={(event) => pane.show(managePaneHash(pane.base, "agent", handle), event.currentTarget)}
      >
        <span className="relative shrink-0">
          <Avatar agent handle={handle} size="icon" seed={seed} />
          {(atWork > 0 || waiting !== null) && <i aria-hidden="true" className={`card-dot ${atWork > 0 ? "at-work" : "waiting"}`} />}
        </span>
        <span className="truncate">{handle}</span>
        {atWork > 1 && <span className="card-times">×{atWork}</span>}
        {waiting !== null && <span className="card-waiting">waiting</span>}
      </button>
    </li>
  );
}

/** "waiting for a slot", "waiting: machine offline": the queued wake's own reason, as the agent list says it. */
function waitingText(label: string): string {
  const lower = label.charAt(0).toLowerCase() + label.slice(1);
  return label.startsWith("Waiting") ? lower : `waiting: ${lower}`;
}

function Marks({ name, items, className }: { readonly name: string; readonly items: readonly ComputerAttention[]; readonly className: string }) {
  if (items.length === 0) return null;
  return (
    <ul className={className} aria-label={`Needs attention on ${name}`}>
      {items.map((item) => (
        <li key={item.key} className={`${CHIP} gap-1 ${TONE[item.tone]}`} title={item.title}>
          {item.tone === "neutral" ? <span aria-hidden="true">↑</span> : <Warning />}
          {item.text}
        </li>
      ))}
    </ul>
  );
}

function Paused({ runner, runs }: { readonly runner: RunnerDto; readonly runs: readonly RunDto[] | undefined }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [resuming, setResuming] = useState(false);
  const { pause } = runner;
  if (pause === null) return null;
  const drainNote = drainWaitingFor(runner, runs);
  const resume = (): void => {
    setResuming(true);
    api.resumeRunner(runner.id).then(
      () => {
        setResuming(false);
        refresh();
      },
      (error: unknown) => {
        setResuming(false);
        reportFailure(`${runner.name} is still paused`, messageOf(error));
      },
    );
  };
  return (
    <div className={`card-paused flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md px-3 py-2 text-xs ring-1 ring-inset ${TONE.amber}`}>
      <p className="min-w-0 flex-1">
        Paused {pause.by === "upgrade" ? "by its upgrade" : "by an owner"} since {formatTime(pause.since)}
        {pause.reason === "" ? "" : `: ${pause.reason}`}. It is given no new work until the pause is lifted.
        {drainNote !== null && <span className="mt-1 block">{drainNote}</span>}
      </p>
      <button type="button" className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`} disabled={resuming} onClick={resume}>
        {resuming ? "Resuming…" : "Resume"}
      </button>
    </div>
  );
}
