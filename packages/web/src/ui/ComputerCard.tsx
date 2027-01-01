import { Fragment, useMemo, useRef, useState } from "react";
import { AGENT_RUNTIMES } from "@pier/shared/protocol";
import type {
  AgentRuntime,
  CachedRuntimeUsageDto,
  CredentialLimitDto,
  ManagedAgentDto,
  QueuedWakeDto,
  RunDto,
  RunnerDto,
} from "@pier/shared/protocol";
import { CHIP, ComputerIcon, Icon, INLINE_QUIET_BUTTON, LINK, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "@pier/design/bits";
import { ModalDialog, reportFailure } from "@pier/design/kit";

import { assignedAgents, buildComputerMap, cardMarks, runtimeRows, placeAttention, type MapAgent, type MapRuntime } from "../manage/computerMap.ts";
import { runtimeName } from "../agents/agentDetails.ts";
import { accountUse, CLAUDE, userNote } from "../agents/claudeAccounts.ts";
import { accountRows, type AccountRow } from "../manage/computerAccounts.ts";
import { computerDevice } from "../manage/computerDevice.ts";
import { describeComputerMachine, type ComputerMachineView } from "../manage/computerMachine.ts";
import { comparisonRows, computerAttention, type AccountReading, type ComputerAttention } from "../manage/computerSummary.ts";
import { sharesTasks } from "../manage/taskSharing.ts";
import { describeComputerStatus, drainWaitingFor, summarizeComputerSlotGroups } from "../manage/manageView.ts";
import { managePaneHash } from "../paneRoute.ts";
import { buildComputerRuntimeSlots } from "../runs/slots.ts";
import { Avatar } from "./Avatar.tsx";
import { RuntimeIcon } from "./RuntimeIcon.tsx";
import { formatTime } from "../time.ts";
import { useAgentChanges } from "./ComputerPane.tsx";
import { Warning } from "./ComputerAttention.tsx";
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
  const [expanded, setExpanded] = useState(false);
  const { runtimes, hiddenCount } = runtimeRows(runner, drawn, rows, expanded);
  const assigned = agents === undefined ? undefined : assignedAgents(runner, agents);
  const marks = cardMarks(placeAttention({
    online: runner.online,
    items: computerAttention({ online: runner.online, rows, machine: machine?.items ?? [], daemonChanges: changes.length }),
    rows,
    slots,
    drawn: runtimes.map((group) => group.runtime),
    formatWhen: (iso) => formatTime(iso),
  }));
  const device = computerDevice(runner.machine.device);
  const detailHref = managePaneHash(pane.base, "computer", runner.id);
  const limitsHref = managePaneHash(pane.base, "limits", runner.id);
  const selected = pane.manage?.id === runner.id && (pane.manage.kind === "computer" || pane.manage.kind === "limits");
  const note = !runner.online ? status.detail : runner.speaks === false ? "Cannot take work" : null;

  return (
    <li className={`computer-card ${runner.online ? "" : "offline"} ${selected ? "selected" : ""}`}>
      <div className="card-computer">
        <div className="card-head">
          <ComputerIcon src={device.src} tone={status.dotTone} className="card-device" />
          <div className="card-identity min-w-0">
            <div className="card-title">
              <h3 className="card-name">
                <button
                  type="button"
                  aria-label={`Details of ${runner.name}`}
                  aria-description={status.detail}
                  aria-expanded={selected && pane.manage?.kind === "computer"}
                  title={status.detail}
                  onClick={(event) => pane.show(detailHref, event.currentTarget)}
                >
                  <span className="min-w-0 wrap-anywhere">{runner.name}</span>
                  <Icon name="next" className="size-4 shrink-0 text-ink-400" />
                </button>
              </h3>
              <Marks name={runner.name} items={marks.computer} className="card-marks" />
            </div>
            <div className="card-sub">
              {device.label && <span>{device.label}</span>}
              {agentCount !== undefined && agentCount > 0 ? (
                <button type="button" onClick={onFilterAgents} aria-label={`Filter agents on ${runner.name} (${agentCount})`} className={LINK}>
                  {agentCount} {agentCount === 1 ? "agent" : "agents"}
                </button>
              ) : (
                agentCount === 0 && <span>No agents</span>
              )}
              {status.dotTone !== "emerald" ? (
                <strong className="warning"><Warning />{status.label}</strong>
              ) : atWork > 0 ? (
                <strong className="at-work">{atWork} at work</strong>
              ) : (
                <span>{runs === undefined ? status.label : "Idle"}</span>
              )}
              {slots.queuedCount > 0 && <span className="waiting-count">{slots.queuedCount} waiting</span>}
              {sharesTasks(runner) && <span>Shares new Tasks</span>}
            </div>
          </div>
          {runner.runtimes !== null && (
            <button
              type="button"
              className={`${INLINE_QUIET_BUTTON} ml-auto shrink-0`}
              aria-label={`Account limits on ${runner.name}`}
              aria-expanded={selected && pane.manage?.kind === "limits"}
              title={`Account limits on ${runner.name}`}
              onClick={(event) => pane.show(limitsHref, event.currentTarget)}
            >
              <span className="card-account">Account limits</span>
              <span className="card-compact-limits">Limits</span>
              <Icon name="next" className="card-limits-arrow size-3.5" />
            </button>
          )}
        </div>
        {note !== null && <p className="card-note">{note}</p>}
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
              runner={runner}
              assigned={assigned}
              accounts={runtime !== CLAUDE ? undefined : accountRows({ runnerId: runner.id, readings: reading?.readings ?? [], uses: agents && accountUse(agents, runner), agents: placed, runs })}
              marks={marks.runtimes.get(runtime) ?? []}
              online={runner.online}
              seeds={seeds}
            />
          ))}
        </div>
      )}
      {hiddenCount > 0 && (
        <div className="mb-1">
          <button
            type="button"
            className={INLINE_QUIET_BUTTON}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="next" className={`size-3.5 ${expanded ? "-rotate-90" : "rotate-90"}`} />
            {expanded ? "Show fewer runtimes" : `${hiddenCount} more ${hiddenCount === 1 ? "runtime" : "runtimes"}`}
          </button>
        </div>
      )}
      {runner.pause !== null && <Paused runner={runner} runs={runs} />}
    </li>
  );
}

/** Each reading has its own meter. A low reading turns amber here. */
function Readings({ machine }: { readonly machine: ComputerMachineView | null }) {
  if (machine === null) return <p className="card-note">No memory or disk readings</p>;
  return (
    <div className="card-readings">
      {machine.items.map((item) => (
        <div key={item.kind} className={`card-line ${item.low ? "warning" : ""}`} title={item.title}>
          <span className="card-label">{item.low && <Warning />}{item.label}</span>
          <span className="card-value">{item.value}</span>
          <Meter ratio={item.usedRatio} tone={item.low ? "low" : ""} />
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
  return <Icon name="clock" className="size-3" />;
}

/** Slots and quota share the first line when there is room. The agents on this runtime follow. */
function RuntimeBlock({
  runtime,
  label,
  agents,
  reading,
  runner,
  assigned,
  accounts,
  marks,
  online,
  seeds,
}: {
  readonly runtime: string | null;
  readonly label: string;
  readonly agents: readonly MapAgent[];
  readonly reading: Reading | undefined;
  readonly runner?: RunnerDto;
  readonly assigned?: ReturnType<typeof assignedAgents> | undefined;
  /** Its accounts with their agents, where it has more than the computer's own sign-in. */
  readonly accounts?: ReturnType<typeof accountRows>;
  readonly marks: readonly ComputerAttention[];
  readonly online: boolean;
  readonly seeds: Seeds;
}) {
  const known = AGENT_RUNTIMES.find((entry) => entry === runtime);
  const off = known !== undefined && runner?.disabled_runtimes?.includes(known);
  const slots = reading?.slots;
  const others = accounts?.others ?? agents;
  return (
    <div role="group" className={`card-runtime ${agents.length === 0 ? "quiet" : ""}`} aria-label={label}>
      <div className="card-runtime-info">
        <div className="card-line">
          <span className="card-label runtime-name">
            {runtime !== null && <RuntimeIcon runtime={runtime} className="size-4" />}
            <span className="min-w-0 wrap-anywhere">{label}</span>
          </span>
          {off && <span className={`${CHIP} ${TONE.neutral}`}>Off</span>}
          {slots && (!off || slots.used > 0) && (
            <span className={`card-value slot-count ${slots.full ? "warning" : slots.used ? "at-work" : ""}`} title="Task slots in use of this computer's cap">
              <span className="sr-only">Task slots </span><b>{slots.used}</b> / {slots.cap}
              <span aria-hidden="true"> slots</span>
            </span>
          )}
        </div>
        {!off && known && runner && agents.length === 0 && reading === undefined && runner.runtimes?.[known]?.status !== "ok" && (
          <span className="card-note">{runner.runtimes?.[known]?.reason ?? "Not reported"}</span>
        )}
        {accounts === undefined && reading?.readings.map((each) => <Quota key="only" reading={each} online={online} />)}
      </div>
      {runner?.disabled_runtimes !== undefined && known !== undefined && (
        <RuntimeControl runner={runner} runtime={known} off={!!off} assigned={assigned} />
      )}
      <Marks name={label} items={marks} className="card-marks" />
      {others.length > 0 && (
        <ul className="card-agents" aria-label={`Agents on ${label}`}>
          {others.map((agent) => <AgentChip key={agent.handle} agent={agent} seed={seeds.get(agent.handle)} />)}
        </ul>
      )}
      {accounts !== undefined && (
        <ul className="card-accounts" aria-label={`Accounts of ${label}`}>
          {accounts.rows.map((row) => <Account key={row.name} row={row} online={online} seeds={seeds} />)}
        </ul>
      )}
    </div>
  );
}

/** What an account has left or why nobody can use it, then the agents it is set for and those that use it as the computer's default. */
function Account({ row: { name, reading, problem, users }, online, seeds }: { readonly row: AccountRow; readonly online: boolean; readonly seeds: Seeds }) {
  const chips = [...(users?.set ?? []), ...(users?.byDefault ?? [])];
  const held = chips.length > 0 && online;
  return (
    <li>
      <span className="card-account-name">{name}</span>
      {problem !== undefined ? (
        <p className={`card-quota ${held ? "warning" : ""}`}>{held && <Warning />}{problem}</p>
      ) : reading !== undefined && (
        <Quota reading={reading} online={online} />
      )}
      {users !== undefined && chips.length === 0 && <p className="card-note">{users.reviews ? "Only Claude reviews" : "No agents"}</p>}
      {chips.length > 0 && (
        <ul className="card-agents" aria-label={`Agents on ${name}`}>
          {chips.map(({ user, agent }, index) => (
            <Fragment key={user.handle}>
              {index === users!.set.length && <li className="card-note">By default</li>}
              <AgentChip agent={agent} note={userNote(user)} seed={seeds.get(user.handle)} />
            </Fragment>
          ))}
        </ul>
      )}
    </li>
  );
}

/** What one account has left this week, or why that is not known. */
function Quota({ reading: { quota, gap, failed, stale, age: read }, online }: { readonly reading: AccountReading; readonly online: boolean }) {
  const warn = quota !== undefined && quota.level !== "normal" && online;
  const age = failed || stale ? read : undefined;
  if (quota === undefined && gap === undefined && age === undefined) return null;
  return (
    <p className={`card-quota ${warn ? `warning ${quota.level}` : stale ? "stale" : ""}`}>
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
        <span className="quota-age">
          <Clock />
          {failed ? `Refresh failed · read ${age}` : <span><span className="read-label">Read </span>{age}</span>}
        </span>
      )}
    </p>
  );
}

function RuntimeControl({ runner, runtime, off, assigned }: {
  readonly runner: RunnerDto;
  readonly runtime: AgentRuntime;
  readonly off: boolean;
  readonly assigned: ReturnType<typeof assignedAgents> | undefined;
}) {
  const { api, me } = useSession();
  const refresh = useRefresh();
  const [confirm, setConfirm] = useState<readonly string[]>();
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (me.kind !== "human" || me.role !== "owner") return null;
  const name = runtimeName(runtime);
  const change = async (agents?: readonly string[]) => {
    setSaving(true);
    try {
      await api.updateRunner(runner.id, {
        runtime_change: agents === undefined ? { runtime, enabled: true } : { runtime, enabled: false, agents },
      });
    } catch (error) {
      reportFailure(`Could not change ${name} on ${runner.name}`, messageOf(error));
    } finally {
      setSaving(false);
      setConfirm(undefined);
      refresh();
    }
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={`${INLINE_QUIET_BUTTON} shrink-0`}
        aria-label={`Turn ${off ? "on" : "off"} ${name} on ${runner.name}`}
        disabled={saving || (!off && assigned === undefined)}
        onClick={() => off ? void change() : setConfirm(assigned?.filter((agent) => agent.runtime === runtime).map((agent) => agent.handle))}
      >
        {saving ? "Saving…" : off ? "Turn on" : "Turn off"}
      </button>
      {confirm !== undefined && (
        <ModalDialog
          open
          title={`Turn off ${name} on ${runner.name}?`}
          onClose={() => { if (!saving) setConfirm(undefined); }}
          finalFocus={trigger}
          footer={
            <div className="flex justify-end gap-2 px-4 pb-3">
              <button type="button" className={QUIET_BUTTON} disabled={saving} onClick={() => setConfirm(undefined)}>Cancel</button>
              <button type="button" className={PRIMARY_BUTTON} disabled={saving} onClick={() => void change(confirm)}>
                {saving ? "Turning off…" : "Turn off"}
              </button>
            </div>
          }
        >
          <div className="space-y-2 px-4 py-3 text-sm wrap-anywhere">
            {confirm.length === 0 ? <p>No agents use this runtime here.</p> : (
              <p>
                New messages for <strong>{confirm.map((handle) => `@${handle}`).join(", ")}</strong> will wait until you turn {name} back on or move {confirm.length === 1 ? "this agent" : "these agents"}.
              </p>
            )}
            <p>Work already sent can finish. Pier will send no new work to {name} here, including reviews and side questions.</p>
          </div>
        </ModalDialog>
      )}
    </>
  );
}

function AgentChip({ agent: { handle, atWork, waiting }, note = "", seed }: { readonly agent: MapAgent; readonly note?: string; readonly seed: string | null | undefined }) {
  const pane = usePane();
  const selected = pane.manage?.kind === "agent" && pane.manage.id === handle;
  const state = [note, atWork > 0 && `${atWork} at work`, waiting !== null && waitingText(waiting)].filter(Boolean).join(", ");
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
        {note !== "" && <span className="card-times">{note}</span>}
        {atWork > 1 && <span className="card-times">×{atWork}</span>}
        {waiting !== null && <span className="card-waiting">waiting</span>}
      </button>
    </li>
  );
}

/** "waiting for a slot", "waiting: computer offline": the queued wake's own reason, as the agent list says it. */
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
          {item.tone === "neutral" ? <Icon name="send" className="size-3" /> : <Warning />}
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
