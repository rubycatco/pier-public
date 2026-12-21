import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ComponentProps, type FormEvent } from "react";
import {
  formatWakeWait, MAX_TASK_SLOTS, RUNNER_PAUSE_LIMITS,
  type CachedRuntimeUsageDto, type CredentialLimitDto, type ManagedAgentDto, type QueuedWakeDto, type RunDto, type RunnerDto, type RunnersResponse,
} from "@pier/shared/protocol";
import { describeComputerStatus, shortBuildSha } from "../manage/manageView.ts";
import { assignedAgents } from "../manage/computerMap.ts";
import type { ComputerMachineItem } from "../manage/computerMachine.ts";
import { describeComputerMachine } from "../manage/computerMachine.ts";
import { agentChanges, comparisonRows, computerAttention } from "../manage/computerSummary.ts";
import { summarizeComputerSlotGroups } from "../manage/manageView.ts";
import { managePaneHash } from "../paneRoute.ts";
import { hashForConversation, isPlainLeftClick, placeFromHash } from "../routes.ts";
import {
  buildComputerRuntimeSlots,
  describeTaskSlotsCap,
  parseTaskSlotsDraft,
  type ComputerRuntimeSlotGroup,
} from "../runs/slots.ts";
import { CHIP, FIELD, formatTime, LINK, OUTLINE_BUTTON, PRESSED_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, RuntimeIcon, TONE, Working } from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { AllAccountsButton } from "./AccountsUsage.tsx";
import { AttentionChips, Warning } from "./ComputerAttention.tsx";
import { reportFailure } from "./kit.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { LazyAgentDetailsPane } from "./LazyPanels.tsx";
import { NOTE, useRefresh } from "./ManageShared.tsx";
import { RuntimeUsage } from "./RuntimeUsage.tsx";
import { COMPUTERS_QUERY, messageOf, useActors, useRunners, useServerVersion, useSession } from "./session.ts";
import { usePane } from "./PaneContext.ts";
import { SidePane } from "./SidePane.tsx";
import { Who } from "./Who.tsx";

export function useAgentChanges(runner: RunnerDto) {
  const { api } = useSession();
  const server = useServerVersion().data?.commit;
  const build = runner.build_sha ?? "";
  const { data } = useQuery({
    queryKey: ["changelog", server, "agent", build],
    enabled: Boolean(server && /^[0-9a-f]{40}$/.test(build) && server !== build && runner.speaks !== false),
    queryFn: () => api.changelog({ since: build, audience: "agent" }),
    staleTime: Infinity,
    retry: false,
  });
  return { server, changes: agentChanges(build, server, data) };
}

interface Work {
  readonly agents: readonly ManagedAgentDto[] | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
}

export function ComputerPane({ runnersQuery, onFilter, ...work }: Work & {
  readonly runnersQuery: ReturnType<typeof useRunners>;
  onFilter?(runnerId: string): void;
}) {
  const { base, manage, close, maximized, setMaximized } = usePane();
  const actors = useActors().data?.actors;
  if (!manage) return null;
  const backLabel = placeFromHash(base)?.kind === "computers" ? "Back to Computers" : "Back to Manage";
  const shell = { maximized, onClose: close, onToggleMaximize: () => setMaximized((value) => !value) };
  if (manage.kind === "agent") {
    return (
      <LazyAgentDetailsPane
        key={manage.id}
        handle={manage.id}
        actor={actors?.find((actor) => actor.handle === manage.id)}
        origin={{ href: base, label: backLabel }}
        {...shell}
      />
    );
  }
  const runner = runnersQuery.data?.runners.find((candidate) => candidate.id === manage.id);
  const name = runner?.name ?? "Computer";
  const limits = manage.kind === "limits";
  return (
    <SidePane
      key={manage.kind + manage.id}
      title={name}
      ariaLabel={limits ? `Account limits on ${name}` : `Details of ${name}`}
      backHref={base}
      backLabel={backLabel}
      closeLabel="Close computer panel"
      maximizeLabel="Maximize computer panel"
      restoreLabel="Restore computer panel width"
      {...shell}
    >
      <div className="min-h-0 flex-1 overflow-y-auto py-4 wrap-anywhere">
        {!runner ? (
          <p className={`px-4 ${NOTE}`}>
            {runnersQuery.isPending ? "Loading…" : runnersQuery.error ? messageOf(runnersQuery.error) : "This computer is unavailable."}
          </p>
        ) : limits ? (
          <>
            <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-3 px-3.5">
              <p className={NOTE}>Account limits on {runner.name}. Use Refresh to read a runtime again.</p>
              <AllAccountsButton className={`${QUIET_BUTTON} -my-1 text-xs`} />
            </div>
            <RuntimeUsage runner={runner} limits={work.limits} />
          </>
        ) : (
          <ComputerDetails
            runner={runner} usage={runnersQuery.data?.usage ?? []}
            onFilterAgents={onFilter ? () => onFilter(runner.id) : undefined} {...work}
          />
        )}
      </div>
    </SidePane>
  );
}

function ComputerAgent({ handle, ...props }: ComponentProps<"a"> & { handle: string }) {
  const pane = usePane();
  return (
    <a
      {...props}
      href={managePaneHash(pane.base, "agent", handle)}
      onClick={(event) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        pane.show(event.currentTarget.hash, event.currentTarget);
      }}
    />
  );
}

const INITIAL_COMPUTER_AGENT_CHIPS = 10;

/** A runtime with nothing at work, waiting or held back says so in one line, not a card of its own. */
function quiet(group: ComputerRuntimeSlotGroup): boolean {
  return group.runtime !== null && group.atWork.length === 0 && group.queued.length === 0 && group.idle.length === 0 &&
    group.limit === null && !(group.counts?.overTaskLimit || group.counts?.overTotalLimit);
}

function ComputerDetails({
  runner,
  agents,
  runs,
  queued,
  limits,
  nowMs,
  usage,
  onFilterAgents,
}: Work & {
  readonly runner: RunnerDto;
  readonly usage: readonly CachedRuntimeUsageDto[];
  readonly onFilterAgents: (() => void) | undefined;
}) {
  const { server, changes } = useAgentChanges(runner);
  const pane = usePane();
  const { api } = useSession();
  const queries = useQueryClient();
  const refresh = useRefresh();
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [confirmingPause, setConfirmingPause] = useState(false);
  const [pauseReason, setPauseReason] = useState("");
  const [pausing, setPausing] = useState(false);
  const [slotsDraft, setSlotsDraft] = useState<string>();
  const [savingSlots, setSavingSlots] = useState(false);
  const [renaming, setRenaming] = useState(false);

  useEscapeLayer(confirmingPause && !pausing, () => setConfirmingPause(false), "overlay");

  const shownSlots = slotsDraft ?? String(runner.task_slots);
  const dirtySlots = slotsDraft !== undefined && slotsDraft.trim() !== String(runner.task_slots);
  const parsedSlots = parseTaskSlotsDraft(shownSlots);
  const slotGroups =
    runs === undefined ? undefined : buildComputerRuntimeSlots({ runner, agents, runs, queued, limits, nowMs });

  const status = describeComputerStatus(runner, (iso) => formatTime(iso));
  const { pause } = runner;
  const machine = describeComputerMachine(runner, new Date(nowMs), (iso) => formatTime(iso));
  const attention = computerAttention({
    online: runner.online,
    rows: comparisonRows(runner, slotGroups, usage, nowMs),
    machine: machine?.items ?? [],
    daemonChanges: changes.length,
  });
  const busyGroups = slotGroups?.filter((group) => !quiet(group)) ?? [];
  const quietGroups = slotGroups?.filter(quiet) ?? [];
  const dot = { emerald: "bg-emerald-500", amber: "bg-amber-500", muted: "bg-ink-300 dark:bg-ink-600" }[status.dotTone];
  const handles = onFilterAgents && agents ? assignedAgents(runner, agents).map((agent) => agent.handle) : runner.agents;
  const shownAgentHandles = showAllAgents ? handles : handles.slice(0, INITIAL_COMPUTER_AGENT_CHIPS);
  const hiddenAgentsCount = handles.length - shownAgentHandles.length;

  const pauseComputer = (event: FormEvent): void => {
    event.preventDefault();
    setPausing(true);
    const trimmed = pauseReason.trim();
    api
      .pauseRunner(runner.id, trimmed === "" ? {} : { reason: trimmed })
      .then(
        () => {
          setConfirmingPause(false);
          setPauseReason("");
          refresh();
        },
        (error: unknown) => reportFailure(`${runner.name} was not paused`, messageOf(error)),
      )
      .finally(() => setPausing(false));
  };

  const saveSlots = (event: FormEvent): void => {
    event.preventDefault();
    if (!parsedSlots.ok || !dirtySlots) return;
    setSavingSlots(true);
    api
      .updateRunner(runner.id, { task_slots: parsedSlots.value })
      .then(
        ({ runner: updated }) => {
          queries.setQueryData<RunnersResponse>(COMPUTERS_QUERY, (current) =>
            current === undefined
              ? current
              : { ...current, runners: current.runners.map((each) => (each.id === updated.id ? updated : each)) },
          );
          setSlotsDraft(undefined);
          refresh();
        },
        (error: unknown) => reportFailure(`Task slots on ${runner.name} were not changed`, messageOf(error)),
      )
      .finally(() => setSavingSlots(false));
  };

  const agentCountText =
    handles.length === 0
      ? "No agents"
      : `${handles.length} ${handles.length === 1 ? "agent" : "agents"}`;

  return (
    <div className="space-y-4 px-3.5">
      <div className="space-y-2">
        <p className="flex items-center gap-1.5 text-sm font-medium text-ink-800 dark:text-ink-200">
          <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${dot}`} />
          {status.detail}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {runner.runtimes !== null && (
            <button
              type="button"
              className={OUTLINE_BUTTON}
              onClick={(event) => pane.show(managePaneHash(pane.base, "limits", runner.id), event.currentTarget)}
            >
              Account limits
            </button>
          )}
          <button
            type="button"
            aria-expanded={renaming}
            aria-label={`Rename ${runner.name}`}
            className={renaming ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => {
              setConfirmingPause(false);
              setRenaming((open) => !open);
            }}
          >
            Rename
          </button>
          {pause === null && (
            <button
              type="button"
              aria-expanded={confirmingPause}
              aria-label={`Pause ${runner.name}`}
              className={confirmingPause ? PRESSED_BUTTON : OUTLINE_BUTTON}
              onClick={() => {
                setRenaming(false);
                setConfirmingPause((open) => !open);
              }}
            >
              Pause
            </button>
          )}
        </div>
      </div>

      {renaming && <ComputerRename runner={runner} onDone={() => setRenaming(false)} />}

      {confirmingPause && pause === null && (
        <form
          onSubmit={pauseComputer}
          className="space-y-2 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <p className="text-xs text-ink-700 dark:text-ink-300">
            Pause new work on <span className="font-semibold">{runner.name}</span>? Turns already in flight finish;
            no new turns start until resumed.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              aria-label={`Reason for pausing ${runner.name}`}
              placeholder="Optional reason (for example, upgrading macOS)"
              maxLength={RUNNER_PAUSE_LIMITS.reason}
              value={pauseReason}
              onChange={(event) => setPauseReason(event.target.value)}
              disabled={pausing}
              className={`${FIELD} flex-1 basis-52`}
            />
            <button type="submit" className={OUTLINE_BUTTON} disabled={pausing}>
              {pausing ? "Pausing…" : "Pause computer"}
            </button>
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={pausing}
              onClick={() => setConfirmingPause(false)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {runner.speaks === false && (
        <p className={`rounded-md px-3 py-2 text-xs ring-1 ring-inset ${TONE.amber}`}>
          Its daemon speaks no protocol version this server does, so it is given no work. Upgrade it: on the computer,
          run <code className="font-mono">pier daemon upgrade</code>.
        </p>
      )}
      <AttentionChips
        name={runner.name}
        items={attention}
        slots={summarizeComputerSlotGroups(slotGroups)}
        className="flex flex-wrap gap-1.5"
      />

      {/* Who works here now, by runtime; runtimes with nothing going on share one line. */}
      {slotGroups !== undefined && slotGroups.length > 0 && (
        <section aria-label={`Work on ${runner.name}`} className="space-y-2">
          {busyGroups.map((group) => (
            <RuntimeSlotCard key={group.runtime ?? "__none__"} group={group} />
          ))}
          {quietGroups.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
              <span>{busyGroups.length === 0 ? "Nothing at work on" : "Nothing at work on the others:"}</span>
              {quietGroups.map((group) => (
                <span key={group.runtime} className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
                  {group.runtime !== null && <RuntimeIcon runtime={group.runtime} className="size-3.5" />}
                  {group.label}
                </span>
              ))}
            </p>
          )}
        </section>
      )}

      {machine !== null && <MachineMeters items={machine.items} updated={machine.updated} />}

      {/* Assigned agents strip */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
        <span className="font-medium text-ink-500 dark:text-ink-400">
          {handles.length === 0 ? "No agents assigned" : `${agentCountText}:`}
        </span>
        {shownAgentHandles.map((handle) => (
          <ComputerAgent
            key={handle}
            handle={handle}
            className={`${CHIP} bg-white text-ink-700 ring-ink-200/80 transition-colors hover:bg-ink-100 hover:text-ink-950 dark:bg-ink-900 dark:text-ink-300 dark:ring-ink-800 dark:hover:bg-ink-800 dark:hover:text-white`}
          >
            <Who handle={handle} />
          </ComputerAgent>
        ))}
        {hiddenAgentsCount > 0 && (
          <button
            type="button"
            onClick={() => setShowAllAgents(true)}
            className="rounded-md px-1.5 py-px text-[11px] font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100"
          >
            +{hiddenAgentsCount} more
          </button>
        )}
        {showAllAgents && handles.length > INITIAL_COMPUTER_AGENT_CHIPS && (
          <button
            type="button"
            onClick={() => setShowAllAgents(false)}
            className="rounded-md px-1.5 py-px text-[11px] font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100"
          >
            Show fewer
          </button>
        )}
        {onFilterAgents && agents && handles.length > 0 && (
          <button
            type="button"
            onClick={onFilterAgents}
            className={`ml-auto text-xs ${LINK} inline-flex items-center`}
          >
            Filter in Agents
          </button>
        )}
      </div>

      {/* The one setting: how many Task turns each runtime may run at once. */}
      <form className="flex flex-wrap items-center gap-x-2.5 gap-y-2 border-t border-ink-200/70 pt-3 dark:border-ink-800/80" onSubmit={saveSlots}>
        <label className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-700 dark:text-ink-300">
          <span>Task slots per runtime</span>
          <input
            type="number"
            min={0}
            max={MAX_TASK_SLOTS}
            step={1}
            inputMode="numeric"
            aria-label={`Task slots per runtime on ${runner.name}`}
            className={`${FIELD} w-20 max-w-full text-right tabular-nums`}
            value={shownSlots}
            onChange={(event) => setSlotsDraft(event.target.value)}
          />
        </label>
        <button type="submit" className={PRIMARY_BUTTON} disabled={savingSlots || !dirtySlots || !parsedSlots.ok}>
          {savingSlots ? "Saving…" : "Save"}
        </button>
        {slotsDraft !== undefined && (
          <button
            type="button"
            className={QUIET_BUTTON}
            disabled={savingSlots}
            onClick={() => setSlotsDraft(undefined)}
          >
            Cancel
          </button>
        )}
        <p className={`w-full ${NOTE} break-words`}>
          {parsedSlots.ok ? (
            describeTaskSlotsCap(parsedSlots.value)
          ) : (
            <span role="alert" className="text-red-700 dark:text-red-400">
              {parsedSlots.error}
            </span>
          )}
        </p>
      </form>

      {(server || runner.build_sha || runner.version) && (
        <div className={`border-t border-ink-200/70 pt-3 dark:border-ink-800/80 ${NOTE}`}>
          Daemon <code title={runner.build_sha ?? undefined}>{runner.version || status.shortSha || "unknown"}</code>
          {runner.version && status.shortSha && !runner.version.includes(status.shortSha) && <> · <code>{status.shortSha}</code></>}
          {server && <> · Server <code title={server}>{shortBuildSha(server)}</code></>}
          {changes.length > 0 && (
            <details className="mt-1.5">
              <summary className="cursor-pointer font-medium">Agent changes since this daemon was built ({changes.length})</summary>
              <ul className="mt-2 list-disc space-y-1 pl-4">
                {changes.map((entry, index) => <li key={index}>#{entry.pr} · {entry.text}</li>)}
              </ul>
            </details>
          )}
          <details className="mt-1.5">
            <summary className="cursor-pointer font-medium">Service commands</summary>
            <p className="mt-1.5">
              Its service, on {runner.name}: <code className="font-mono">pier daemon status</code> shows it,{" "}
              <code className="font-mono">pier daemon logs -f</code> follows its log,{" "}
              <code className="font-mono">pier daemon upgrade</code> moves it to the version this server offers, and{" "}
              <code className="font-mono">pier daemon uninstall</code> stops and removes it.
            </p>
          </details>
        </div>
      )}
    </div>
  );
}

/** Its memory and disk as last read, as two meters like the list's, a low one in amber. */
function MachineMeters({ items, updated }: { readonly items: readonly ComputerMachineItem[]; readonly updated: string | null }) {
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs tabular-nums">
      {items.map((item) => (
        <div key={item.kind} title={item.title} className="min-w-0">
          <div className={`flex flex-wrap items-center justify-between gap-x-1 ${item.low ? "font-semibold text-amber-800 dark:text-amber-300" : ""}`}>
            <span className={`inline-flex items-center gap-1 ${item.low ? "" : "text-ink-500 dark:text-ink-400"}`}>
              {item.low && <Warning />}{item.label}
            </span>
            <span className={item.low ? "" : "font-medium text-ink-800 dark:text-ink-200"}>{item.value}</span>
          </div>
          <div aria-hidden="true" className="mt-1 h-1 overflow-hidden rounded-full bg-ink-200/75 dark:bg-ink-800">
            <div
              style={{ width: `${Math.min(1, item.usedRatio) * 100}%` }}
              className={`h-full rounded-full ${item.low ? "bg-amber-600 dark:bg-amber-400" : "bg-ink-400"}`}
            />
          </div>
          {updated === null && !item.current && <p className="mt-0.5 text-ink-400 dark:text-ink-500">{item.updated}</p>}
        </div>
      ))}
      {/* A current reading needs no date; an old one, or one from a computer now offline, says how old it is. */}
      {updated !== null && items.some((item) => !item.current) && <p className="col-span-2 text-ink-400 dark:text-ink-500">{updated}</p>}
    </div>
  );
}

/**
 * Renames a computer, by its id. Everything that keeps a computer keeps its id, so only what is shown changes, and
 * what `--runner` takes; its old name is free at once.
 */
function ComputerRename({ runner, onDone }: { readonly runner: RunnerDto; onDone(): void }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const refresh = useRefresh();
  const [name, setName] = useState(runner.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const wanted = name.trim();
  useEscapeLayer(!busy, onDone, "overlay");

  const save = async (): Promise<void> => {
    if (wanted === runner.name) return onDone();
    setBusy(true);
    setProblem(undefined);
    try {
      const { runner: renamed } = await api.updateRunner(runner.id, { name: wanted });
      queries.setQueryData<RunnersResponse>(COMPUTERS_QUERY, (current) =>
        current === undefined ? current : { ...current, runners: current.runners.map((each) => (each.id === renamed.id ? renamed : each)) },
      );
      refresh();
      onDone();
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      className="space-y-2 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
    >
      <label className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-700 dark:text-ink-300">
        <span>New name</span>
        <input
          aria-label={`New name for ${runner.name}`}
          className={`${FIELD} min-w-0 flex-1 basis-52`}
          value={name}
          maxLength={32}
          autoFocus
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {problem !== undefined && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {problem}
        </p>
      )}
      <p className={NOTE}>
        Its agents, Runs and daemon stay as they are. Commands that name it with --runner take the new name from now on.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={OUTLINE_BUTTON} disabled={busy || wanted === ""}>
          {busy ? "Renaming…" : "Rename"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function RuntimeSlotCard({ group }: { readonly group: ComputerRuntimeSlotGroup }) {
  const { counts, limit, atWork, queued, idle } = group;
  const overCap = counts !== null && (counts.overTaskLimit || counts.overTotalLimit);
  const full = counts !== null && (counts.totalFull || counts.taskFull);
  const hasRows = atWork.length > 0 || queued.length > 0 || idle.length > 0;
  const fillPct =
    counts !== null && counts.totalLimit > 0
      ? Math.min(100, Math.round((counts.atWorkTotal / counts.totalLimit) * 100))
      : 0;

  return (
    <div className="rounded-lg bg-ink-100/70 px-3 py-2.5 dark:bg-ink-800/60">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {group.runtime !== null && <RuntimeIcon runtime={group.runtime} className="size-3.5" />}
          <span className="text-xs font-semibold text-ink-800 dark:text-ink-200">{group.label}</span>
          {overCap && <span className={`${CHIP} ${TONE.amber}`}>Over lowered cap</span>}
          {limit !== null && (
            <span className={`${CHIP} ${TONE.amber}`}>
              {limit.failure === "rate_limited" ? "Rate limited" : "Usage limit"} until {formatTime(limit.until)}
            </span>
          )}
        </div>
        {counts !== null && (
          <span
            className={`text-xs tabular-nums ${
              overCap
                ? "font-medium text-amber-800 dark:text-amber-300"
                : full
                  ? "font-medium text-ink-800 dark:text-ink-200"
                  : "text-ink-500"
            }`}
          >
            {counts.summary}
          </span>
        )}
      </div>

      {counts !== null && counts.atWorkTotal > 0 && (
        <div aria-hidden="true" className="mt-1.5 h-1 overflow-hidden rounded-full bg-ink-200/75 dark:bg-ink-800">
          <div
            style={{ width: `${fillPct}%` }}
            className={`h-full rounded-full ${overCap ? "bg-amber-500" : "bg-sky-600 dark:bg-sky-500"}`}
          />
        </div>
      )}

      {hasRows && (
        <ul className="mt-2 space-y-1.5 border-t border-ink-200/70 pt-1.5 text-xs dark:border-ink-800">
          {atWork.map((entry) => (
            <li key={entry.run.id} className="min-w-0 break-words">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                {entry.status === "running" && <Working label={`@${entry.run.agent_handle} is working`} />}
                <ComputerAgent className="font-medium hover:underline" handle={entry.run.agent_handle}>
                  <Who handle={entry.run.agent_handle} />
                </ComputerAgent>
                <span className={`${CHIP} ${entry.status === "running" ? TONE.sea : TONE.amber}`}>
                  {entry.status === "running" ? "working" : "starting"}
                </span>
                <span className={`${CHIP} ${TONE.neutral}`}>{entry.forTask ? "Task" : "Conversation"}</span>
                {entry.run.conversation === null ? (
                  <span className="text-ink-500">in a conversation you cannot see</span>
                ) : (
                  <span>
                    {"in "}
                    <a className={LINK} href={hashForConversation(entry.run.conversation)}>
                      {entry.run.conversation.target}
                    </a>
                  </span>
                )}
                <span className="ml-auto text-ink-500 tabular-nums">{entry.elapsed}</span>
              </div>
              {entry.activity !== null && (entry.activity.summary !== null || entry.activity.age !== null) && (
                <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ink-600 dark:text-ink-300">
                  {entry.activity.summary !== null && (
                    <span className="min-w-0 break-words font-mono">{entry.activity.summary}</span>
                  )}
                  {entry.activity.age !== null && (
                    <span
                      className={
                        entry.activity.stale
                          ? "font-medium text-amber-700 dark:text-amber-400"
                          : "text-ink-400 dark:text-ink-500"
                      }
                    >
                      {entry.activity.summary !== null ? `· ${entry.activity.age}` : entry.activity.age}
                    </span>
                  )}
                </p>
              )}
            </li>
          ))}
          {queued.map((entry) => (
            <li
              key={`queued-${entry.wake.agent_handle}-${entry.wake.conversation?.id ?? entry.wake.since}`}
              className="min-w-0 break-words"
            >
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <ComputerAgent className="font-medium hover:underline" handle={entry.wake.agent_handle}>
                  <Who handle={entry.wake.agent_handle} />
                </ComputerAgent>
                <span className={`${CHIP} ${TONE.amber}`}>{entry.label}</span>
                <span className={`${CHIP} ${TONE.neutral}`}>{entry.wake.for_task ? "Task" : "Conversation"}</span>
                {entry.wake.conversation === null ? (
                  <span className="text-ink-500">in a conversation you cannot see</span>
                ) : (
                  <span>
                    {"in "}
                    <a className={LINK} href={hashForConversation(entry.wake.conversation)}>
                      {entry.wake.conversation.target}
                    </a>
                  </span>
                )}
                <span className="ml-auto text-amber-800 tabular-nums dark:text-amber-300">
                  waiting {entry.waitingFor}
                </span>
              </div>
              <p className="mt-0.5 text-ink-500">
                since {formatTime(entry.wake.since)} ·{" "}
                {entry.wake.reason === "busy" ? (
                  <BusyWaitNote target={entry.busyTarget} />
                ) : (
                  formatWakeWait(entry.wake, entry.heldBy, (iso) => formatTime(iso))
                )}
              </p>
            </li>
          ))}
          {idle.length > 0 && (
            <li className="min-w-0 break-words text-ink-500">
              <span>Idle between turns (holds no slot): </span>
              {idle.map((entry, index) => (
                <span key={entry.run.id}>
                  {index > 0 && ", "}
                  <ComputerAgent
                    className="font-medium text-ink-700 hover:underline dark:text-ink-300"
                    handle={entry.run.agent_handle}
                  >
                    <Who handle={entry.run.agent_handle} />
                  </ComputerAgent>{" "}
                  {entry.run.conversation === null ? (
                    <span>in a conversation you cannot see</span>
                  ) : (
                    <>
                      {"in "}
                      <a className={LINK} href={hashForConversation(entry.run.conversation)}>
                        {entry.run.conversation.target}
                      </a>
                    </>
                  )}
                </span>
              ))}
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
