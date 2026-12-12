import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  formatWakeWait,
  HANDLE_PATTERN,
  MAX_TASK_SLOTS,
  RUNNER_PAUSE_LIMITS,
  type CredentialLimitDto,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
  type RunnersResponse,
} from "@pier/shared/protocol";
import { limitNote } from "../agents/agentDetails.ts";
import {
  buildComputersSectionSummary,
  describeComputerStatus,
  normalizePairCode,
  suggestedName,
  summarizeComputerSlotGroups,
} from "../manage/manageView.ts";
import { describeComputerMachine } from "../manage/computerMachine.ts";
import {
  cliFileName,
  cliInstallCommand,
  DOWNLOADS_FOLDER,
  installScriptCommand,
} from "../manage/cliInstall.ts";
import { hashForConversation, hashForTarget, MANAGE_HASH } from "../routes.ts";
import {
  buildComputerRuntimeSlots,
  describeTaskSlotsCap,
  parseTaskSlotsDraft,
  type ComputerRuntimeSlotGroup,
} from "../runs/slots.ts";
import {
  ALERT,
  CHIP,
  FIELD,
  formatTime,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { saveBlobAs } from "./ImagePreview.tsx";
import { reportFailure } from "./kit.tsx";
import { RuntimeUsage } from "./RuntimeUsage.tsx";
import { messageOf, useNow, useRunners, useSession } from "./session.ts";
import { DOT_BG, FORM_CARD, LABEL, NAME_RULE, NOTE, SectionHead, useRefresh } from "./ManageShared.tsx";

export function Computers({
  sectionRef,
  pairCode,
  runnersQuery,
  managedAgents,
  runs,
  queued,
  limits,
  nowMs,
  onFilterAgentsByComputer,
}: {
  readonly sectionRef: React.RefObject<HTMLElement | null>;
  readonly pairCode: string | undefined;
  readonly runnersQuery: ReturnType<typeof useRunners>;
  readonly managedAgents: readonly ManagedAgentDto[];
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
  onFilterAgentsByComputer(runnerId: string): void;
}) {
  const [adding, setAdding] = useState(pairCode !== undefined);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const runnersList = runnersQuery.data?.runners;

  const sectionSummary = useMemo(
    () => buildComputersSectionSummary({ runners: runnersList, runs, queued }),
    [runnersList, runs, queued],
  );

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  return (
    <section
      ref={sectionRef}
      id="manage-computers"
      aria-labelledby="manage-computers-heading"
    >
      <SectionHead
        id="manage-computers-heading"
        title="Computers"
        count={runnersList?.length}
        summary={
          (sectionSummary.alertNotes.length > 0 || sectionSummary.activityNotes.length > 0) && (
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs tabular-nums">
              {sectionSummary.alertNotes.map((note) => (
                <span key={note} className={`${CHIP} ${TONE.amber}`}>
                  {note}
                </span>
              ))}
              {sectionSummary.activityNotes.length > 0 && (
                <span className="text-ink-500 dark:text-ink-400">{sectionSummary.activityNotes.join(" · ")}</span>
              )}
            </span>
          )
        }
        action={
          <button
            ref={addButtonRef}
            type="button"
            aria-expanded={adding}
            className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => setAdding((open) => !open)}
          >
            Add a computer
          </button>
        }
      />

      {adding && <AddComputer initialCode={pairCode ?? ""} onDone={closeAdd} />}

      {runnersList === undefined ? (
        <p className="mt-2.5 text-sm text-ink-500">
          {runnersQuery.error === null ? "Loading…" : messageOf(runnersQuery.error)}
        </p>
      ) : runnersList.length === 0 ? (
        <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
          <p className="text-sm text-ink-500 dark:text-ink-400">
            No computers are paired yet. Each runs the Pier daemon as you, with your logins. Add a computer shows how
            to install it on one and pair it.
          </p>
        </div>
      ) : (
        <ul className="mt-2.5 space-y-2.5">
          {runnersList.map((runner) => (
            <ComputerRow
              key={runner.id}
              runner={runner}
              totalComputers={runnersList.length}
              agents={managedAgents}
              runs={runs}
              queued={queued}
              limits={limits}
              nowMs={nowMs}
              onFilterAgents={() => onFilterAgentsByComputer(runner.id)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

const INITIAL_COMPUTER_AGENT_CHIPS = 10;

function ComputerRow({
  runner,
  totalComputers,
  agents,
  runs,
  queued,
  limits,
  nowMs,
  onFilterAgents,
}: {
  readonly runner: RunnerDto;
  readonly totalComputers: number;
  readonly agents: readonly ManagedAgentDto[];
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
  onFilterAgents(): void;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const refresh = useRefresh();
  // Closed until asked: each read starts the runtimes on the computer.
  const [showLimits, setShowLimits] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [confirmingPause, setConfirmingPause] = useState(false);
  const [pauseReason, setPauseReason] = useState("");
  const [pausing, setPausing] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [slotsDraft, setSlotsDraft] = useState<string>();
  const [savingSlots, setSavingSlots] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const shownSlots = slotsDraft ?? String(runner.task_slots);
  const dirtySlots = slotsDraft !== undefined && slotsDraft.trim() !== String(runner.task_slots);
  const parsedSlots = parseTaskSlotsDraft(shownSlots);
  const slotGroups =
    runs === undefined ? undefined : buildComputerRuntimeSlots({ runner, agents, runs, queued, limits, nowMs });
  const slotSummary = useMemo(() => summarizeComputerSlotGroups(slotGroups), [slotGroups]);

  const status = describeComputerStatus(runner, (iso) => formatTime(iso));
  const { pause } = runner;
  const shownAgentHandles = showAllAgents ? runner.agents : runner.agents.slice(0, INITIAL_COMPUTER_AGENT_CHIPS);
  const hiddenAgentsCount = runner.agents.length - shownAgentHandles.length;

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

  const saveSlots = (event: FormEvent): void => {
    event.preventDefault();
    if (!parsedSlots.ok || !dirtySlots) return;
    setSavingSlots(true);
    api
      .updateRunner(runner.id, { task_slots: parsedSlots.value })
      .then(
        ({ runner: updated }) => {
          queries.setQueryData<RunnersResponse>(["manage", "runners"], (current) =>
            current === undefined
              ? current
              : { runners: current.runners.map((each) => (each.id === updated.id ? updated : each)) },
          );
          setSlotsDraft(undefined);
          refresh();
        },
        (error: unknown) => reportFailure(`Task slots on ${runner.name} were not changed`, messageOf(error)),
      )
      .finally(() => setSavingSlots(false));
  };

  const agentCountText =
    runner.agents.length === 0
      ? "No agents"
      : `${runner.agents.length} ${runner.agents.length === 1 ? "agent" : "agents"}`;

  return (
    <li className="overflow-hidden rounded-lg border border-ink-200 bg-white shadow-2xs dark:border-ink-800 dark:bg-ink-950/60">
      {/* First-screen compact computer summary */}
      <div className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${DOT_BG[status.dotTone]}`} />
            <h3 className="text-sm font-semibold break-words">{runner.name}</h3>
            <span className={`${CHIP} ${TONE[status.tone]}`}>{status.label}</span>
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-500 dark:text-ink-400">
            {!runner.online && <span>{status.detail}</span>}
            {slotSummary.atWorkCount > 0 && (
              <span className="tabular-nums">{slotSummary.atWorkCount} at work</span>
            )}
            {totalComputers > 1 && runner.agents.length > 0 ? (
              <button
                type="button"
                onClick={onFilterAgents}
                aria-label={`Filter agents on ${runner.name} (${runner.agents.length})`}
                className={`${LINK} text-xs tabular-nums`}
              >
                {agentCountText}
              </button>
            ) : (
              <span className="tabular-nums">{agentCountText}</span>
            )}
            {slotSummary.overCap && <span className={`${CHIP} ${TONE.amber}`}>Over lowered cap</span>}
            {slotSummary.queuedCount > 0 && (
              <span className={`${CHIP} tabular-nums ${TONE.amber}`}>{slotSummary.queuedCount} waiting</span>
            )}
            {slotSummary.limits.map(({ runtime, runtimeLabel, limit }) => (
              <span
                key={runtime ?? "__none__"}
                className={`${CHIP} gap-1 ${TONE.amber}`}
                title={limitNote(limit, (iso) => formatTime(iso))}
              >
                <RuntimeIcon runtime={limit.runtime} className="size-3.5" />
                <span>
                  {runtimeLabel} {limit.failure === "rate_limited" ? "rate limited" : "usage limit"} until{" "}
                  {formatTime(limit.until)}
                </span>
              </span>
            ))}
          </div>
          <ComputerMachine runner={runner} />
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {runner.runtimes !== null && (
            <button
              type="button"
              className={showLimits ? PRESSED_BUTTON : OUTLINE_BUTTON}
              aria-expanded={showLimits}
              aria-label={`Account limits on ${runner.name}`}
              onClick={() => setShowLimits((open) => !open)}
            >
              Account limits
            </button>
          )}
          <button
            type="button"
            className={detailsOpen ? PRESSED_BUTTON : QUIET_BUTTON}
            aria-expanded={detailsOpen}
            aria-label={`Details of ${runner.name}`}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <span>Details</span>
            <Icon
              name="chevronDown"
              className={`size-3.5 text-ink-400 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* First-screen conditional alerts: protocol mismatch & active pause */}
      {runner.speaks === false && (
        <p className={`mx-3.5 mb-2.5 rounded-md px-3 py-2 text-xs ring-1 ring-inset ${TONE.amber}`}>
          Its daemon speaks no protocol version this server does, so it is given no work. Upgrade it: on the computer,
          run <code className="font-mono">pier daemon upgrade</code>.
        </p>
      )}

      {pause !== null && (
        <div
          className={`mx-3.5 mb-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md px-3 py-2 text-xs ring-1 ring-inset ${TONE.amber}`}
        >
          <p className="min-w-0 flex-1">
            Paused {pause.by === "upgrade" ? "by its upgrade" : "by an owner"} since {formatTime(pause.since)}
            {pause.reason === "" ? "" : `: ${pause.reason}`}. It is given no new work until the pause is lifted.
          </p>
          <button
            type="button"
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            disabled={resuming}
            onClick={resume}
          >
            {resuming ? "Resuming…" : "Resume"}
          </button>
        </div>
      )}

      {/* Folded: Runtime account quotas & limit resets (lazy-loaded on click) */}
      {showLimits && runner.runtimes !== null && (
        <div className="border-t border-ink-100 bg-ink-50/45 pt-3 dark:border-ink-800/80 dark:bg-ink-900/35">
          <p className={`mb-2.5 px-3.5 ${NOTE}`}>
            Account limits reported by signed-in runtimes on {runner.name}. Use Refresh on a card to read it again.
          </p>
          <RuntimeUsage runner={runner} />
        </div>
      )}

      {/* Folded: Version, Pause, assigned agents, task-slots config, and per-runtime slot breakdown */}
      {detailsOpen && (
        <div className="space-y-3 border-t border-ink-100 bg-ink-50/40 px-3.5 py-3 dark:border-ink-800/80 dark:bg-ink-900/30">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className={NOTE}>{status.detail}</span>
              {runner.version !== null && (
                <span title={runner.build_sha ?? undefined} className={`${CHIP} font-mono ${TONE.neutral}`}>
                  version {runner.version}
                  {status.shortSha !== null ? ` · ${status.shortSha}` : ""}
                </span>
              )}
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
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

          <p className={NOTE}>
            Its service, on {runner.name}: <code className="font-mono">pier daemon status</code> shows it,{" "}
            <code className="font-mono">pier daemon logs -f</code> follows its log,{" "}
            <code className="font-mono">pier daemon upgrade</code> moves it to the version this server offers, and{" "}
            <code className="font-mono">pier daemon uninstall</code> stops and removes it.
          </p>

          {renaming && <ComputerRename runner={runner} onDone={() => setRenaming(false)} />}

          {confirmingPause && pause === null && (
            <form
              onSubmit={pauseComputer}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !pausing) {
                  event.preventDefault();
                  setConfirmingPause(false);
                }
              }}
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

          {/* Assigned agents strip */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="font-medium text-ink-500 dark:text-ink-400">
              {runner.agents.length === 0 ? "No agents assigned" : `${agentCountText}:`}
            </span>
            {shownAgentHandles.map((handle) => (
              <a
                key={handle}
                href={hashForTarget(`@${handle}`)}
                className={`${CHIP} bg-white text-ink-700 ring-ink-200/80 transition-colors hover:bg-ink-100 hover:text-ink-950 dark:bg-ink-900 dark:text-ink-300 dark:ring-ink-800 dark:hover:bg-ink-800 dark:hover:text-white`}
              >
                @{handle}
              </a>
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
            {showAllAgents && runner.agents.length > INITIAL_COMPUTER_AGENT_CHIPS && (
              <button
                type="button"
                onClick={() => setShowAllAgents(false)}
                className="rounded-md px-1.5 py-px text-[11px] font-medium text-ink-500 hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100"
              >
                Show fewer
              </button>
            )}
            {totalComputers > 1 && runner.agents.length > 0 && (
              <button
                type="button"
                onClick={onFilterAgents}
                className={`ml-auto text-xs ${LINK} inline-flex items-center`}
              >
                Filter in Agents
              </button>
            )}
          </div>

          {/* Concurrency & per-runtime slots */}
          <div className="border-t border-ink-200/70 pt-3 dark:border-ink-800/80">
            <form className="flex flex-wrap items-center gap-x-2.5 gap-y-2" onSubmit={saveSlots}>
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

            {slotGroups !== undefined && slotGroups.length > 0 && (
              <div className="mt-3 space-y-2">
                {slotGroups.map((group) => (
                  <RuntimeSlotCard key={group.runtime ?? "__none__"} group={group} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * Renames a computer, by its id. Everything that keeps a computer keeps its id, so only what is shown changes, and
 * what `--runner` takes; its old name is free at once.
 */
/** Its memory and disk as last read, each with how long ago; nothing for a daemon that never reported them. */
function ComputerMachine({ runner }: { readonly runner: RunnerDto }) {
  const hasReading = runner.machine.memory !== null || runner.machine.disk !== null;
  const nowMs = useNow(hasReading, 30_000);
  const view = describeComputerMachine(runner, new Date(nowMs), (iso) => formatTime(iso));
  if (view === null) return null;
  return (
    <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-500 tabular-nums dark:text-ink-400">
      {view.items.map((item) => (
        <span
          key={item.kind}
          title={item.title}
          className={item.low ? "font-medium text-amber-800 dark:text-amber-300" : undefined}
        >
          {item.text}
          {view.updated === null && <span className="text-ink-400 dark:text-ink-500"> · {item.updated}</span>}
        </span>
      ))}
      {view.updated !== null && <span className="text-ink-400 dark:text-ink-500">{view.updated}</span>}
    </p>
  );
}

function ComputerRename({ runner, onDone }: { readonly runner: RunnerDto; onDone(): void }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const refresh = useRefresh();
  const [name, setName] = useState(runner.name);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const wanted = name.trim();

  const save = async (): Promise<void> => {
    if (wanted === runner.name) return onDone();
    setBusy(true);
    setProblem(undefined);
    try {
      const { runner: renamed } = await api.updateRunner(runner.id, { name: wanted });
      queries.setQueryData<RunnersResponse>(["manage", "runners"], (current) =>
        current === undefined ? current : { runners: current.runners.map((each) => (each.id === renamed.id ? renamed : each)) },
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
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) onDone();
          }}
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
    <div className="rounded-md bg-ink-50/80 px-3 py-2 ring-1 ring-ink-200/80 ring-inset dark:bg-ink-900/50 dark:ring-ink-800">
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
                <a className="font-medium hover:underline" href={hashForTarget(`@${entry.run.agent_handle}`)}>
                  @{entry.run.agent_handle}
                </a>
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
                <a className="font-medium hover:underline" href={hashForTarget(`@${entry.wake.agent_handle}`)}>
                  @{entry.wake.agent_handle}
                </a>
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
                  <a
                    className="font-medium text-ink-700 hover:underline dark:text-ink-300"
                    href={hashForTarget(`@${entry.run.agent_handle}`)}
                  >
                    @{entry.run.agent_handle}
                  </a>{" "}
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

function AddComputer({ initialCode, onDone }: { readonly initialCode: string; onDone(): void }) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [code, setCode] = useState(initialCode);
  const [name, setName] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const normalized = normalizePairCode(code);
  const complete = normalized.length === 8;
  const waiting = useQuery({
    queryKey: ["manage", "pairing", normalized],
    queryFn: () => api.pairing(code),
    enabled: complete,
    retry: false,
  });
  const machine = complete ? waiting.data?.machine : undefined;
  const chosenName = name ?? (machine === undefined ? "" : suggestedName(machine));

  const approve = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    api.approvePairing(code, chosenName).then(
      () => {
        refresh();
        if (location.hash !== MANAGE_HASH) history.replaceState(null, "", MANAGE_HASH);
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
      onSubmit={approve}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          onDone();
        }
      }}
      aria-label="Add a computer"
    >
      {initialCode === "" ? (
        <InstallCli />
      ) : (
        <p className={NOTE}>Approve it only if your own computer shows this code.</p>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full flex-col gap-1">
          <span className={LABEL}>{initialCode === "" ? "2. Pairing code" : "Pairing code"}</span>
          <input
            className={`${FIELD} w-36 max-w-full font-mono tracking-wider uppercase`}
            value={code}
            onChange={(event) => {
              setCode(event.target.value);
              setName(undefined);
            }}
            placeholder="ABCD-EFGH"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            required
          />
        </label>
        <label className="flex max-w-full flex-col gap-1">
          <span className={LABEL}>Name</span>
          <input
            className={`${FIELD} w-48 max-w-full`}
            value={chosenName}
            onChange={(event) => setName(event.target.value)}
            placeholder="mac-mini"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
          />
        </label>
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy || machine === undefined}>
          {busy ? "Approving…" : "Approve"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>

      <p role="status" className="text-sm break-words">
        {!complete ? (
          <span className="text-ink-500">Enter the 8-letter code it shows.</span>
        ) : waiting.isPending ? (
          <span className="text-ink-500">Looking for it…</span>
        ) : machine !== undefined ? (
          <span className="text-emerald-700 dark:text-emerald-400">
            <span className="font-mono">{machine}</span> is waiting to be added.
          </span>
        ) : (
          <span className="text-red-700 dark:text-red-400">{messageOf(waiting.error)}</span>
        )}
      </p>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}

/**
 * Step 1 of Add a computer: the one command that installs the package this server offers, pairs the computer and runs
 * its daemon as a service. A package from before the install script is installed by hand instead: saved here, its
 * SHA-256 checked first, then one command for the file. Nothing here holds up the approval below.
 */
function InstallCli() {
  const { api } = useSession();
  const offered = useQuery({ queryKey: ["runner-package"], queryFn: () => api.runnerPackage(), retry: false });
  const [downloading, setDownloading] = useState(false);
  const [downloadProblem, setDownloadProblem] = useState<string>();
  const [copied, setCopied] = useState(false);
  const target = offered.data ?? undefined;
  const oneLine = target?.installScript === true;
  const command = target === undefined ? undefined : oneLine ? installScriptCommand(location.origin) : cliInstallCommand(target, location.origin);

  const download = (): void => {
    if (target === undefined) return;
    setDownloading(true);
    setDownloadProblem(undefined);
    api
      .downloadRunnerPackage(target)
      .then(
        (blob) => saveBlobAs(blob, cliFileName(target)),
        (error: unknown) => setDownloadProblem(messageOf(error)),
      )
      .finally(() => setDownloading(false));
  };

  const copyCommand = (): void => {
    if (command === undefined) return;
    if (navigator.clipboard === undefined) {
      reportFailure("Clipboard is unavailable", "Select and copy the command manually.");
      return;
    }
    navigator.clipboard.writeText(command).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      },
      () => reportFailure("Could not copy command", "Select and copy the command manually."),
    );
  };

  const checkoutSteps = "“Running a computer from a checkout” in the repository’s README";

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium">1. Install Pier on the computer</p>
      {offered.isPending ? (
        <p className={NOTE}>Looking for the CLI package…</p>
      ) : offered.isError ? (
        <p role="alert" className={`${ALERT} flex flex-wrap items-center gap-2`}>
          <span>Could not look for the CLI package: {messageOf(offered.error)}</span>
          <button type="button" className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`} onClick={() => void offered.refetch()}>
            Try again
          </button>
        </p>
      ) : target === undefined || command === undefined ? (
        <p className={NOTE}>
          This server has not released a CLI package yet. Until it does, a computer runs the daemon from a copy of the
          Pier repository: see {checkoutSteps}.
        </p>
      ) : oneLine ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm">In a terminal on that computer, macOS or Linux, run</p>
            <button
              type="button"
              onClick={copyCommand}
              aria-label="Copy install command"
              className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
            >
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
          <pre className="rounded-md bg-white px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap ring-1 ring-ink-200 ring-inset dark:bg-ink-950 dark:ring-ink-800">
            {command}
          </pre>
          <p className={NOTE}>
            It prints an 8-letter code: enter it below, and approve only a code shown on your own computer. Then it
            installs Pier {target.version}, its SHA-256 checked, and runs the daemon as a service (launchd on macOS,
            systemd on Linux): it starts when you log in and is restarted when it exits, so the terminal can be closed.
            It uses Node.js 24 or later when the computer has it, and otherwise fetches Node.js for Pier alone. The
            computer also needs a signed-in agent runtime: Claude Code, Codex, Antigravity, Kimi Code or DeepSeek
            Harness. Run the same command again to upgrade: it waits for the agents’ turns to end.
          </p>
          <p className={NOTE}>Running it from a copy of the Pier repository instead? See {checkoutSteps}.</p>
        </>
      ) : (
        <>
          <p className={NOTE}>
            It needs Node.js 24 or later, with a global npm folder you can write to (Homebrew’s{" "}
            <code className="font-mono">brew install node</code> gives one), and a signed-in agent runtime: Claude
            Code, Codex, Antigravity, Kimi Code or DeepSeek Harness.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={OUTLINE_BUTTON} disabled={downloading} onClick={download}>
              {downloading ? "Downloading…" : `Download ${cliFileName(target)}`}
            </button>
            <span className={NOTE}>Its SHA-256 is checked before it is saved.</span>
          </div>
          {downloadProblem !== undefined && (
            <p role="alert" className={ALERT}>
              Could not download it: {downloadProblem}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-sm">Then, in a terminal on that computer, run</p>
            <button
              type="button"
              onClick={copyCommand}
              aria-label="Copy install command"
              className={`${QUIET_BUTTON} px-2 py-0.5 text-xs`}
            >
              {copied ? "Copied" : "Copy command"}
            </button>
          </div>
          <pre className="rounded-md bg-white px-2.5 py-1.5 font-mono text-xs break-all whitespace-pre-wrap ring-1 ring-ink-200 ring-inset dark:bg-ink-950 dark:ring-ink-800">
            {command}
          </pre>
          <p className={NOTE}>
            Saved it somewhere else? Change <code className="font-mono">{DOWNLOADS_FOLDER}</code> to that folder. The
            login prints a link to this page with an 8-letter code: approve only a code shown on your own computer.
            Then the daemon is installed as a launchd service on macOS: it starts when you log in and is restarted when
            it exits, so the terminal can be closed. On Linux, the last step says to use{" "}
            <code className="font-mono">pier daemon install --no-service</code>, which prints the command to hand to a
            supervisor of your own.
          </p>
          <p className={NOTE}>Running it from a copy of the Pier repository instead? See {checkoutSteps}.</p>
        </>
      )}
    </div>
  );
}
