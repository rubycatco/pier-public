import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref } from "react";

import type {
  ConversationDto,
  CredentialLimitDto,
  QueuedWakeDto,
  RunLogEntry,
} from "@pier/shared/protocol";

import { limitNote, runtimeName } from "../agents/agentDetails.ts";
import { isEditableTarget, isImeComposing } from "../keyboard.ts";
import { hashForConversation, MANAGE_HASH, RUNS_HASH } from "../routes.ts";
import {
  buildRunsPageModel,
  CLOSED_RUN_PANELS,
  hasOpenRunPanel,
  runStepForKey,
  slotWaitLead,
  stepRunRowId,
  updateRunPanelState,
  visibleNavigableRunIds,
  type BackgroundProcessItem,
  type RunRowPanelState,
  type RunsLimitView,
  type RunsLiveItemView,
  type RunsQueuedItemView,
  type WakeSlotHolder,
} from "../runs/runsView.ts";
import { askEntry } from "../runs/sideQuestion.ts";
import { formatClockSeconds } from "../time.ts";
import {
  ALERT,
  BackLink,
  CHIP,
  DANGER_BUTTON,
  formatTime,
  HEADER,
  Icon,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  QUIET_BUTTON,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import { AskButton, AskPanel } from "./SideQuestion.tsx";
import {
  messageOf,
  useBackground,
  useDisplayTimeZone,
  useNow,
  usePageVisible,
  useRefreshWhenLimitsEnd,
  useRuns,
  useSession,
  useTasks,
} from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";

const LIST =
  "mt-2 divide-y divide-ink-200/80 overflow-hidden rounded-lg border border-ink-200 bg-white shadow-2xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/60";

const OPEN_BLOCKING_LAYER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([data-closed]), [role="menu"]:not([data-closed]), [role="listbox"][data-open]';

const STOP_RUN_CONFIRM_NOTE =
  "Stopping a Run ends its processes at once; the agent wakes again only for what is said next.";

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/**
 * Prioritized operational view of live agent work (`#/runs`, T-167):
 * puts account limits, hard-blocked wakes, and active slot-holding Runs on the first screen,
 * places normal slot/busy queue behind active Runs, and folds between-turn `idle` processes
 * and `pier bg` background processes behind single-line count bars.
 */
export function Runs() {
  const { me } = useSession();
  const isOwner = me.kind === "human" && me.role === "owner";
  const isHuman = me.kind === "human";

  const runs = useRuns();
  const background = useBackground(isHuman);
  const openTasks = useTasks("open").data?.tasks;

  const limits = runs.data?.limits ?? [];
  useRefreshWhenLimitsEnd(limits);

  const hasTimedState =
    (runs.data?.runs.some((run) => run.status !== "idle") ?? false) ||
    ((runs.data?.queued?.length ?? 0) > 0) ||
    limits.length > 0;
  const nowMs = useNow(hasTimedState);

  const { effective: displayTimeZone } = useDisplayTimeZone();
  const processes = background.data?.processes ?? [];
  const model = useMemo(
    () =>
      buildRunsPageModel({
        runsResponse: runs.data,
        processes,
        openTasks,
        actorKind: me.kind,
        nowMs,
        formatAt: (iso) => formatTime(iso, undefined, displayTimeZone),
      }),
    [runs.data, processes, openTasks, me.kind, nowMs, displayTimeZone],
  );

  const [openPanels, setOpenPanels] = useState<Readonly<Record<string, RunRowPanelState>>>({});
  const [idleOpen, setIdleOpen] = useState(false);
  const [prevIdleIds, setPrevIdleIds] = useState<ReadonlySet<string>>(() => new Set());

  const liveRunIds = useMemo(
    () => (runs.data === undefined ? undefined : new Set(runs.data.runs.map((run) => run.id))),
    [runs.data],
  );
  const currentIdleIds = useMemo(() => new Set(model.idle.map((item) => item.run.id)), [model.idle]);

  if (!sameStringSet(prevIdleIds, currentIdleIds)) {
    setPrevIdleIds(currentIdleIds);
    const newlyIdleWithOpenPanel = model.idle.some(
      (item) => !prevIdleIds.has(item.run.id) && hasOpenRunPanel(openPanels[item.run.id]),
    );
    if (newlyIdleWithOpenPanel && !idleOpen) {
      setIdleOpen(true);
    }
  }

  const setRunPanel = useCallback(
    (runId: string, panel: keyof RunRowPanelState, open: boolean): void => {
      setOpenPanels((current) => updateRunPanelState(current, runId, panel, open, liveRunIds));
    },
    [liveRunIds],
  );

  const scrollerRef = useRef<HTMLDivElement>(null);
  const rowElementsRef = useRef(new Map<string, HTMLLIElement>());
  const focusedRunIdRef = useRef<string | undefined>(undefined);
  const idleToggleRef = useRef<HTMLButtonElement>(null);

  const registerRunRow = useCallback((runId: string, element: HTMLLIElement | null) => {
    if (element === null) {
      rowElementsRef.current.delete(runId);
    } else {
      rowElementsRef.current.set(runId, element);
    }
  }, []);

  const navigableRunIds = useMemo(
    () => (runs.data === undefined ? [] : visibleNavigableRunIds(model, idleOpen)),
    [idleOpen, model, runs.data],
  );

  // Window-level `j`/`k` and `ArrowDown`/`ArrowUp` focus stepping across visible Run rows.
  useEffect(() => {
    if (runs.data === undefined) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isImeComposing(event)) return;
      const step = runStepForKey(event.key);
      if (step === undefined) return;
      const isArrowKey = event.key === "ArrowUp" || event.key === "ArrowDown";
      if (isArrowKey && event.shiftKey) return;

      const scroller = scrollerRef.current;
      if (scroller === null || scroller.clientHeight === 0) return;
      if (document.querySelector(OPEN_BLOCKING_LAYER_SELECTOR) !== null) return;

      const target = event.target instanceof Element ? event.target : document.activeElement;
      if (isEditableTarget(target instanceof HTMLElement ? target : target)) return;

      if (isArrowKey) {
        const isEntryLink = target instanceof Element && target.getAttribute("href") === RUNS_HASH;
        if (
          target !== null &&
          target !== document.body &&
          target !== document.documentElement &&
          !isEntryLink &&
          !(target instanceof Node && scroller.contains(target))
        ) {
          return;
        }
      }

      if (navigableRunIds.length === 0) {
        if (!idleOpen && model.idle.length > 0 && idleToggleRef.current !== null) {
          event.preventDefault();
          idleToggleRef.current.focus({ preventScroll: true });
          idleToggleRef.current.scrollIntoView({ block: "nearest" });
        }
        return;
      }

      const activeRow =
        document.activeElement instanceof Element ? document.activeElement.closest("[data-run-row]") : null;
      const activeRunId = activeRow?.getAttribute("data-run-row") ?? focusedRunIdRef.current;
      const nextRunId = stepRunRowId(navigableRunIds, activeRunId, step);
      if (nextRunId === undefined) return;
      const rowElement = rowElementsRef.current.get(nextRunId);
      if (rowElement === undefined) return;
      event.preventDefault();
      focusedRunIdRef.current = nextRunId;
      rowElement.focus({ preventScroll: true });
      rowElement.scrollIntoView({ block: "nearest" });
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [idleOpen, model.idle.length, navigableRunIds, runs.data]);

  return (
    <>
      <header className={HEADER}>
        <BackLink />
        <h1 className="text-[15px] font-semibold">Runs</h1>
        {model.headerAtWorkLabel !== null && (
          <span className="text-sm text-ink-400 tabular-nums">{model.headerAtWorkLabel}</span>
        )}
      </header>

      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl space-y-4 px-3 py-3.5 sm:px-5 sm:py-4">
          {runs.data === undefined ? (
            runs.error === null ? (
              <p className="text-sm text-ink-500">Loading…</p>
            ) : (
              <p role="alert" className={ALERT}>
                {messageOf(runs.error)}
              </p>
            )
          ) : (
            <>
              {model.limits.length > 0 && (
                <div className="space-y-2">
                  {model.limits.map((item) => (
                    <CompactLimitBanner key={item.key} item={item} isOwner={isOwner} />
                  ))}
                </div>
              )}

              {model.blockedWakes.length > 0 && (
                <section aria-label="Blocked">
                  <SectionHeading title="Blocked" count={model.blockedWakes.length} tone="amber" />
                  <ul className={LIST}>
                    {model.blockedWakes.map((item) => (
                      <QueuedRow key={item.key} item={item} />
                    ))}
                  </ul>
                </section>
              )}

              {model.atWork.length > 0 && (
                <section aria-label="At work">
                  <SectionHeading title="At work" count={model.atWork.length} />
                  <ul className={LIST}>
                    {model.atWork.map((item) => (
                      <RunRow
                        key={item.run.id}
                        item={item}
                        panels={openPanels[item.run.id] ?? CLOSED_RUN_PANELS}
                        onRegisterRow={registerRunRow}
                        onSetPanel={(panel, next) => setRunPanel(item.run.id, panel, next)}
                      />
                    ))}
                  </ul>
                </section>
              )}

              {model.slotWakes.length > 0 && (
                <section aria-label="Waiting for a Run">
                  <SectionHeading title="Waiting for a Run" count={model.slotWakes.length} />
                  <ul className={LIST}>
                    {model.slotWakes.map((item) => (
                      <QueuedRow key={item.key} item={item} />
                    ))}
                  </ul>
                </section>
              )}

              {model.idle.length > 0 && (
                <FoldedIdleSection
                  items={model.idle}
                  open={idleOpen}
                  toggleRef={idleToggleRef}
                  onToggle={() => setIdleOpen((now) => !now)}
                  openPanels={openPanels}
                  onRegisterRow={registerRunRow}
                  onSetPanel={setRunPanel}
                />
              )}

              {isHuman && background.data === undefined && background.error !== null && (
                <p role="alert" className={ALERT}>
                  {messageOf(background.error)}
                </p>
              )}

              {processes.length > 0 && <FoldedBackgroundSection processes={processes} />}

              {model.showEmptyState && background.error === null && (
                <p className="text-sm text-ink-500 dark:text-ink-400">No agent is at work.</p>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

function SectionHeading({
  title,
  count,
  tone = "neutral",
}: {
  readonly title: string;
  readonly count: number;
  readonly tone?: "neutral" | "amber" | undefined;
}) {
  return (
    <div className="flex items-center gap-2">
      <h2 className="text-[15px] font-semibold">{title}</h2>
      <span className={`${CHIP} font-mono tabular-nums ${TONE[tone]}`}>{count}</span>
    </div>
  );
}

/** An account whose agents wait for a limit, used in Agent details and Runtime usage cards. */
export function LimitNotice({ limit, className = "" }: { readonly limit: CredentialLimitDto; readonly className?: string }) {
  return (
    <p
      role="status"
      title={limit.reason}
      className={`flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm break-words text-amber-950 ring-1 ring-amber-600/20 ring-inset dark:bg-amber-950/40 dark:text-amber-100 dark:ring-amber-400/20 ${className}`}
    >
      <RuntimeIcon runtime={limit.runtime} className="mt-0.5 size-4" />
      <span className="min-w-0 flex-1">{limitNote(limit, (iso) => formatTime(iso))}</span>
    </p>
  );
}

function CompactLimitBanner({
  item,
  isOwner,
}: {
  readonly item: RunsLimitView;
  readonly isOwner: boolean;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { limit } = item;

  return (
    <div
      role="status"
      className="rounded-lg border border-amber-300/85 bg-amber-50/80 px-3 py-2 text-amber-950 shadow-2xs dark:border-amber-500/35 dark:bg-amber-950/35 dark:text-amber-100"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <p className="flex min-w-0 flex-1 items-center gap-2 text-xs font-medium break-words sm:text-[13px]">
          <RuntimeIcon runtime={limit.runtime} className="size-3.5" />
          <span className="min-w-0">{item.headline}</span>
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {isOwner && (
            <a href={MANAGE_HASH} className={`${LINK} text-xs`}>
              Manage
            </a>
          )}
          <button
            type="button"
            aria-expanded={detailsOpen}
            aria-label={`Details of ${runtimeName(limit.runtime)} limit on ${limit.runner_name}`}
            onClick={() => setDetailsOpen((open) => !open)}
            className={detailsOpen ? PRESSED_BUTTON : QUIET_BUTTON}
          >
            <span>Details</span>
            <Icon
              name="chevronDown"
              className={`size-3.5 text-ink-500 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {detailsOpen && (
        <div className="mt-2 space-y-1.5 border-t border-amber-300/60 pt-2 text-xs text-amber-900 dark:border-amber-500/30 dark:text-amber-200">
          <p className="break-words">{item.fullNote}</p>
          {item.rawReason !== null && (
            <p className="rounded bg-white/80 px-2 py-1 font-mono text-[11px] break-words text-ink-700 ring-1 ring-amber-600/15 ring-inset dark:bg-ink-950/60 dark:text-ink-300 dark:ring-amber-400/20">
              {item.rawReason}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function TargetWhere({
  conversation,
  taskTitle,
}: {
  readonly conversation: ConversationDto | null;
  readonly taskTitle: string | null;
}) {
  if (conversation === null) {
    return <span className="text-ink-500 dark:text-ink-400">in a conversation you cannot see</span>;
  }
  return (
    <span className="min-w-0 break-words">
      {"in "}
      <PlaceLink className={LINK} href={hashForConversation(conversation)}>
        {conversation.target}
      </PlaceLink>
      {taskTitle !== null && (
        <span className="text-ink-600 dark:text-ink-300">
          {" · "}
          {taskTitle}
        </span>
      )}
    </span>
  );
}

function SlotWaitNote({
  wake,
  holders,
}: {
  readonly wake: Pick<QueuedWakeDto, "reason" | "runner_name">;
  readonly holders: readonly WakeSlotHolder[];
}) {
  return (
    <>
      {slotWaitLead(wake)}
      {holders.length > 0 && (
        <>
          {" (at work: "}
          {holders.map((holder, index) => (
            <span key={`${holder.agentHandle}-${holder.conversation?.id ?? index}`}>
              {index > 0 && ", "}
              @{holder.agentHandle} in{" "}
              {holder.conversation === null ? (
                "a conversation you cannot see"
              ) : (
                <PlaceLink className={LINK} href={hashForConversation(holder.conversation)}>
                  {holder.conversation.target}
                </PlaceLink>
              )}
            </span>
          ))}
          {")"}
        </>
      )}
    </>
  );
}

/** Something that needs an agent and has no Run yet: why, and for how long. */
function QueuedRow({ item }: { readonly item: RunsQueuedItemView }) {
  const { wake } = item;
  const rowAccent = item.hardBlocked
    ? "border-l-2 border-l-amber-500 bg-amber-50/30 dark:bg-amber-950/20"
    : "";

  return (
    <li className={`px-3.5 py-2.5 ${rowAccent}`}>
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 break-words">
          {wake.runtime !== null && (
            <RuntimeIcon runtime={wake.runtime} className="size-3.5" title={runtimeName(wake.runtime)} />
          )}
          <span className="font-semibold text-ink-900 dark:text-ink-100">@{wake.agent_handle}</span>
          <span className={`${CHIP} ${TONE[item.chipTone]}`}>{item.chipLabel}</span>
          <TargetWhere conversation={wake.conversation} taskTitle={item.taskTitle} />
        </div>
        <span
          className="shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400"
          title={`Since ${formatTime(wake.since)}`}
        >
          waiting {item.waitingFor}
        </span>
      </div>

      <p className="mt-1 text-xs break-words text-ink-600 dark:text-ink-300">
        {wake.reason === "busy" ? (
          <BusyWaitNote target={item.busyTarget} />
        ) : wake.reason === "no_slot" || wake.reason === "no_task_slot" ? (
          <SlotWaitNote wake={wake} holders={item.holders} />
        ) : (
          item.reasonText
        )}
      </p>
    </li>
  );
}

function FoldedIdleSection({
  items,
  open,
  toggleRef,
  onToggle,
  openPanels,
  onRegisterRow,
  onSetPanel,
}: {
  readonly items: readonly RunsLiveItemView[];
  readonly open: boolean;
  readonly toggleRef: Ref<HTMLButtonElement>;
  onToggle(): void;
  readonly openPanels: Readonly<Record<string, RunRowPanelState>>;
  onRegisterRow(runId: string, element: HTMLLIElement | null): void;
  onSetPanel(runId: string, panel: keyof RunRowPanelState, next: boolean): void;
}) {
  return (
    <section aria-label="Idle">
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        aria-controls="runs-idle-body"
        onClick={onToggle}
        className="group -ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 pointer-coarse:min-h-11 text-left transition-colors hover:bg-ink-100/80 dark:hover:bg-ink-800/60"
      >
        <Icon
          name="chevronDown"
          className={`size-4 shrink-0 text-ink-400 transition-transform group-hover:text-ink-600 dark:group-hover:text-ink-200 ${
            open ? "" : "-rotate-90"
          }`}
        />
        <h2 className="text-[15px] font-semibold">Idle</h2>
        <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>{items.length}</span>
      </button>

      {open && (
        <ul id="runs-idle-body" className={LIST}>
          {items.map((item) => (
            <RunRow
              key={item.run.id}
              item={item}
              panels={openPanels[item.run.id] ?? CLOSED_RUN_PANELS}
              onRegisterRow={onRegisterRow}
              onSetPanel={(panel, next) => onSetPanel(item.run.id, panel, next)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function FoldedBackgroundSection({ processes }: { readonly processes: readonly BackgroundProcessItem[] }) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label="Background processes">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="runs-background-body"
        onClick={() => setOpen((now) => !now)}
        className="group -ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 pointer-coarse:min-h-11 text-left transition-colors hover:bg-ink-100/80 dark:hover:bg-ink-800/60"
      >
        <Icon
          name="chevronDown"
          className={`size-4 shrink-0 text-ink-400 transition-transform group-hover:text-ink-600 dark:group-hover:text-ink-200 ${
            open ? "" : "-rotate-90"
          }`}
        />
        <h2 className="text-[15px] font-semibold">Background processes</h2>
        <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>{processes.length}</span>
      </button>

      {open && (
        <ul id="runs-background-body" className={LIST}>
          {processes.map((entry) => (
            <BackgroundRow key={`${entry.runner_id}/${entry.id}`} entry={entry} />
          ))}
        </ul>
      )}
    </section>
  );
}

function BackgroundRow({ entry }: { readonly entry: BackgroundProcessItem }) {
  const { api } = useSession();
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5">
      <StopButton
        label={`Kill ${entry.name}`}
        ariaLabel={`Kill the background process ${entry.name} of @${entry.agent_handle}`}
        confirm={`Kill ${entry.name} now`}
        stop={() => api.stopBackground(entry.id)}
      >
        <p className="text-sm break-words">
          <span className="font-semibold text-ink-900 dark:text-ink-100">{entry.name}</span>{" "}
          <span className="text-ink-500 dark:text-ink-400">of @{entry.agent_handle}</span>
        </p>
        <p className="mt-0.5 truncate font-mono text-xs text-ink-600 dark:text-ink-400" title={entry.command.join(" ")}>
          {entry.command.join(" ")}
        </p>
        <p className="mt-0.5 text-xs break-words text-ink-500 dark:text-ink-400">
          on {entry.runner_name}, pid {entry.pid}, since {formatTime(entry.started_at)} · in{" "}
          <code className="font-mono break-all">{entry.cwd}</code>
        </p>
      </StopButton>
    </li>
  );
}

function RunRow({
  item,
  panels,
  onRegisterRow,
  onSetPanel,
}: {
  readonly item: RunsLiveItemView;
  readonly panels: RunRowPanelState;
  onRegisterRow(runId: string, element: HTMLLIElement | null): void;
  onSetPanel(panel: keyof RunRowPanelState, next: boolean): void;
}) {
  const { run, activity } = item;
  const { api } = useSession();
  const { transcript: open, ask: asking, details: detailsOpen } = panels;
  const askId = useId();
  const ask = askEntry(run.side_question);

  const rowAccent =
    activity?.stale === true ? "border-l-2 border-l-amber-500 bg-amber-50/25 dark:bg-amber-950/15" : "";

  const metaLine = (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs break-words text-ink-600 dark:text-ink-400">
      {run.runtime !== null && item.runtimeLabel !== null && (
        <>
          <span className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
            <RuntimeIcon runtime={run.runtime} className="size-3.5" />
            <span>{item.runtimeLabel}</span>
          </span>
          <span aria-hidden="true">·</span>
        </>
      )}
      <span>
        on <span className="font-medium text-ink-800 dark:text-ink-200">{run.runner_name}</span>
      </span>
      <span aria-hidden="true">·</span>
      <span>started {formatTime(run.started_at)}</span>
      <span aria-hidden="true">·</span>
      <code className="font-mono" title={run.id}>
        {item.shortId}
      </code>
    </p>
  );

  return (
    <li
      ref={(element) => onRegisterRow(run.id, element)}
      tabIndex={-1}
      data-run-row={run.id}
      onKeyDown={(event) => {
        if (
          event.target === event.currentTarget &&
          event.key === "Enter" &&
          !event.defaultPrevented &&
          !event.repeat &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          !event.shiftKey &&
          !isImeComposing(event.nativeEvent)
        ) {
          event.preventDefault();
          onSetPanel("details", !detailsOpen);
        }
      }}
      className={`px-3.5 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-signal-500/70 focus-visible:ring-inset ${rowAccent}`}
    >
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm break-words">
            {run.runtime !== null && (
              <RuntimeIcon runtime={run.runtime} className="size-3.5" title={item.runtimeLabel ?? undefined} />
            )}
            <span className="font-semibold text-ink-900 dark:text-ink-100">@{run.agent_handle}</span>
            {run.status === "running" && <Working label={`@${run.agent_handle} is working`} />}
            <span className={`${CHIP} ${TONE[item.statusTone]}`}>{item.statusLabel}</span>
            <TargetWhere conversation={run.conversation} taskTitle={item.taskTitle} />
          </div>

          {activity !== null && (activity.summary !== null || activity.age !== null) && (
            <p className="mt-1 flex min-w-0 items-center gap-1.5 text-xs">
              {activity.summary !== null && (
                <span
                  className="min-w-0 truncate font-mono text-ink-600 dark:text-ink-300"
                  title={activity.summary}
                >
                  {activity.summary}
                </span>
              )}
              {activity.age !== null && (
                <span
                  className={`shrink-0 ${
                    activity.stale
                      ? "font-medium text-amber-700 dark:text-amber-400"
                      : "text-ink-400 dark:text-ink-500"
                  }`}
                >
                  {activity.summary !== null ? `· ${activity.age}` : activity.age}
                </span>
              )}
            </p>
          )}
        </div>

        <div className="-ml-2 flex shrink-0 flex-wrap items-center gap-1 sm:ml-0">
          {item.canManage && (
            <button
              type="button"
              className={open ? PRESSED_BUTTON : QUIET_BUTTON}
              aria-expanded={open}
              onClick={() => onSetPanel("transcript", !open)}
            >
              {open ? "Hide transcript" : "Transcript"}
            </button>
          )}
          {ask.kind !== "hidden" && (
            <AskButton
              entry={ask}
              handle={run.agent_handle}
              open={asking}
              onToggle={() => onSetPanel("ask", !asking)}
              controls={askId}
            />
          )}
          <button
            type="button"
            className={detailsOpen ? PRESSED_BUTTON : QUIET_BUTTON}
            aria-expanded={detailsOpen}
            aria-label={`Details of @${run.agent_handle} Run`}
            onClick={() => onSetPanel("details", !detailsOpen)}
          >
            <span>Details</span>
            <Icon
              name="chevronDown"
              className={`size-3.5 text-ink-400 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {detailsOpen && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-md bg-ink-50/85 px-2.5 py-2 ring-1 ring-ink-200/80 ring-inset dark:bg-ink-900/50 dark:ring-ink-800">
          {item.canManage ? (
            <StopButton
              label="Stop"
              ariaLabel={`Stop the Run of @${run.agent_handle}`}
              confirm={`Stop @${run.agent_handle} now`}
              confirmNote={STOP_RUN_CONFIRM_NOTE}
              stop={() => api.stopRun(run.id)}
            >
              {metaLine}
            </StopButton>
          ) : (
            metaLine
          )}
        </div>
      )}

      {asking && (
        <div className="mt-2.5">
          <AskPanel
            id={askId}
            runId={run.id}
            handle={run.agent_handle}
            entry={ask}
            onClose={() => onSetPanel("ask", false)}
          />
        </div>
      )}

      {open && (
        <div className="mt-2.5">
          <Transcript runId={run.id} />
        </div>
      )}
    </li>
  );
}

const ENTRY_LABEL = {
  input: "given",
  text: "said",
  reasoning: "thought",
  turn_ended: "turn ended",
  compacted: "context compacted",
  exited: "runtime exited",
} as const;

/** One entry as `pier runs logs` prints it: when, what, and its text in a box below. */
function TranscriptEntry({ entry }: { readonly entry: RunLogEntry }) {
  const time = formatClockSeconds(entry.at);
  const by = entry.sub_agent === undefined ? "" : ` [${entry.sub_agent}]`;
  let head: string;
  let body: string[] = [];
  switch (entry.kind) {
    case "tool":
      head = `ran ${entry.tool}${entry.ok === undefined ? "" : entry.ok ? " · ok" : " · failed"}${entry.exit_code === undefined ? "" : ` · exit ${entry.exit_code ?? "unknown"}`}`;
      body = [entry.input, entry.output === undefined ? undefined : `→ ${entry.output}`].filter(
        (part) => part !== undefined,
      );
      break;
    case "turn_ended":
      head = `turn ended: ${entry.outcome}`;
      body = entry.reason === undefined ? [] : [entry.reason];
      break;
    case "exited":
      head = `runtime exited (code ${entry.code ?? "none"})`;
      break;
    case "compacted":
      head = ENTRY_LABEL.compacted;
      break;
    default:
      head = ENTRY_LABEL[entry.kind];
      body = [entry.text];
  }
  const failed = entry.kind === "tool" && entry.ok === false;
  return (
    <li className="py-1.5">
      <p className={`text-xs break-words ${failed ? "text-red-700 dark:text-red-400" : "text-ink-500"}`}>
        <span className="font-mono">{time}</span>
        {by} <span className={`font-medium ${failed ? "" : "text-ink-700 dark:text-ink-300"}`}>{head}</span>
      </p>
      {body.map((part, index) => (
        <pre
          key={index}
          className={`mt-1 max-h-60 overflow-auto rounded bg-ink-100 px-2 py-1 font-mono text-xs whitespace-pre-wrap break-words dark:bg-ink-900 ${entry.kind === "reasoning" ? "italic text-ink-600 dark:text-ink-400" : ""}`}
        >
          {part}
        </pre>
      ))}
    </li>
  );
}

/**
 * The newest entries of a Run's transcript, read from its machine, and read again every two seconds while the
 * page is in view; an ended Run's, which no longer grows, is read once.
 */
export function Transcript({ runId, live = true }: { readonly runId: string; readonly live?: boolean }) {
  const { api } = useSession();
  const visible = usePageVisible();
  const logs = useQuery({
    queryKey: ["runs", "logs", runId],
    queryFn: () => api.runLogs(runId),
    refetchInterval: live && visible ? 2_000 : false,
  });
  const data = logs.data;
  return (
    <div className="min-w-0 basis-full border-l-2 border-ink-200 pl-3 dark:border-ink-800">
      {data === undefined ? (
        <p className="text-sm break-words text-ink-500">
          {logs.error === null ? "Asking its machine…" : messageOf(logs.error)}
        </p>
      ) : data.total === 0 ? (
        <p className="text-sm text-ink-500">
          {live ? "Nothing in its transcript yet." : "Its machine has no transcript of this Run."}
        </p>
      ) : (
        <>
          {data.first > 0 && (
            <p className="text-xs break-words text-ink-500">
              The newest {data.entries.length} of {data.total} entries;{" "}
              <code className="font-mono break-all">pier runs logs {runId}</code> shows them all.
            </p>
          )}
          <ol className="divide-y divide-ink-100 dark:divide-ink-900">
            {data.entries.map((entry, index) => (
              <TranscriptEntry key={data.first + index} entry={entry} />
            ))}
          </ol>
          {logs.error !== null && (
            <p role="alert" className="text-xs text-red-700 dark:text-red-400">
              {messageOf(logs.error)}
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** A row's description, and a button that asks once before it stops something for good. */
export function StopButton({
  label,
  ariaLabel,
  confirm,
  busy = "Stopping…",
  confirmNote,
  stop,
  children,
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly confirm: string;
  /** What the button says while it is being done. */
  readonly busy?: string;
  /** Shown only once the user clicks `Stop` and is confirming the destructive action. */
  readonly confirmNote?: string | undefined;
  /** Rejected, its message is shown in the row. */
  readonly stop: () => Promise<unknown>;
  readonly children?: ReactNode;
}) {
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<string>();

  const confirmed = (): void => {
    setStopping(true);
    setProblem(undefined);
    stop()
      .then(() => queries.invalidateQueries({ queryKey: ["runs"] }))
      .catch((failure: unknown) => {
        setProblem(messageOf(failure));
        setStopping(false);
        setAsking(false);
      });
  };

  return (
    <>
      <div className="min-w-0 flex-1">
        {children}
        {asking && confirmNote !== undefined && (
          <p className="mt-1 text-xs break-words text-ink-500 dark:text-ink-400">{confirmNote}</p>
        )}
        {problem !== undefined && (
          <p role="alert" className="mt-1 text-sm text-red-700 dark:text-red-400">
            {problem}
          </p>
        )}
      </div>
      {asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={stopping} onClick={confirmed} className={DANGER_BUTTON}>
            {stopping ? busy : confirm}
          </button>
          <button type="button" disabled={stopping} className={OUTLINE_BUTTON} onClick={() => setAsking(false)}>
            Keep it
          </button>
        </div>
      ) : (
        <button type="button" className={OUTLINE_BUTTON} onClick={() => setAsking(true)} aria-label={ariaLabel}>
          {label}
        </button>
      )}
    </>
  );
}
