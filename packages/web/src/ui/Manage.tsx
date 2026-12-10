import { Popover } from "@base-ui/react/popover";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import {
  AGENT_RUNTIMES,
  formatWakeWait,
  HANDLE_PATTERN,
  MAX_TASK_SLOTS,
  RUNNER_PAUSE_LIMITS,
  type AgentRole,
  type CredentialLimitDto,
  type ManagedAgentDto,
  type QueuedWakeDto,
  type RunDto,
  type RunnerDto,
  type RunnersResponse,
} from "@pier/shared/protocol";

import { limitNote, runtimeName } from "../agents/agentDetails.ts";
import { effortAfterModelChange, effortChoices, modelChoices } from "../agents/modelChoices.ts";
import { channelVisibilityCopy, type ChannelWithAttention } from "../channels/channelDetails.ts";
import { isImeComposing } from "../keyboard.ts";
import {
  ALL_COMPUTERS_FILTER,
  ALL_RUNTIMES_FILTER,
  buildAgentsSectionSummary,
  buildChannelsSectionSummary,
  buildComputersSectionSummary,
  buildManagedAgentViews,
  computerFilterValue,
  DEFAULT_AGENT_LIST_FILTER,
  DEFAULT_CHANNEL_LIST_FILTER,
  describeComputerStatus,
  filterManagedAgents,
  filterManagedChannels,
  formatManageUsageSummary,
  normalizePairCode,
  suggestedName,
  summarizeComputerSlotGroups,
  type AgentActivityFilter,
  type AgentListFilter,
  type ChannelListFilter,
  type ChannelVisibilityFilter,
  type ManagedAgentView,
  type ManagedChannelView,
} from "../manage/manageView.ts";
import { describeComputerMachine } from "../manage/computerMachine.ts";
import { repeatingWakes, thenEvery } from "../runs/wakesSummary.ts";
import { cliFileName, cliInstallCommand, DOWNLOADS_FOLDER, installScriptCommand } from "../manage/cliInstall.ts";
import {
  hashForAgentDetails,
  hashForConversation,
  hashForDoc,
  hashForTarget,
  MANAGE_HASH,
  MANAGE_USAGE_HASH,
} from "../routes.ts";
import {
  buildComputerRuntimeSlots,
  describeTaskSlotsCap,
  parseTaskSlotsDraft,
  type ComputerRuntimeSlotGroup,
} from "../runs/slots.ts";
import {
  filterTimeZoneOptions,
  listTimeZoneOptions,
  type TimeZoneOption,
} from "../time.ts";
import {
  ALERT,
  Avatar,
  BackLink,
  ChannelIcon,
  CHIP,
  DANGER_BUTTON,
  FIELD,
  formatTime,
  HEADER,
  Icon,
  ICON_BUTTON_SM,
  LINK,
  OUTLINE_BUTTON,
  PRESSED_BUTTON,
  PRIMARY_BUTTON,
  QUIET_BUTTON,
  REF,
  RuntimeIcon,
  TONE,
  Working,
} from "./bits.tsx";
import { BusyWaitNote } from "./BusyWaitNote.tsx";
import {
  ChannelGuideControl,
  ChannelJoinedRoster,
  ChannelRename,
  useChannelSettingsActions,
} from "./ChannelRoster.tsx";
import { saveBlobAs } from "./ImagePreview.tsx";
import { MENU_ITEM, POP, reportFailure, Select, SURFACE } from "./kit.tsx";
import { RuntimeUsage } from "./RuntimeUsage.tsx";
import { StopButton } from "./Runs.tsx";
import {
  messageOf,
  useActors,
  useDisplayTimeZone,
  useManagedAgents,
  useManagedChannels,
  useNow,
  useRefreshWhenLimitsEnd,
  useRunners,
  useRuns,
  useSession,
  useWakes,
  useWorkspaceUsage,
} from "./session.ts";

export { suggestedName };

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const LIST =
  "mt-2.5 divide-y divide-ink-200/80 overflow-hidden rounded-lg border border-ink-200 bg-white shadow-2xs dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/60";
const FORM_CARD =
  "mt-3 space-y-3 rounded-lg border border-ink-200 bg-ink-50/85 p-3.5 shadow-2xs dark:border-ink-800 dark:bg-ink-900/60";
const LABEL = "block text-xs font-medium text-ink-600 dark:text-ink-400";
const NAME_RULE = "Lower-case letters, digits, - and _.";

const DOT_BG: Readonly<Record<"emerald" | "amber" | "muted" | "missing", string>> = {
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  muted: "bg-ink-300 dark:bg-ink-600",
  missing: "bg-amber-500",
};

function SearchIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="pointer-events-none size-4 shrink-0 text-ink-400 dark:text-ink-500"
    >
      <circle cx={11} cy={11} r={7} />
      <path d="M20 20l-3.8-3.8" />
    </svg>
  );
}

/** Workspace settings: token usage entry, the computers that run agents, the agents, and who is in which channel. */
export function Manage({ pairCode }: { readonly pairCode: string | undefined }) {
  return (
    <>
      <header className={HEADER}>
        <BackLink />
        <h1 className="text-[15px] font-semibold">Manage</h1>
      </header>
      <OwnerManage pairCode={pairCode} />
    </>
  );
}

function OwnerManage({ pairCode }: { readonly pairCode: string | undefined }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const runnersQuery = useRunners();
  const agentsQuery = useManagedAgents();
  const actorsQuery = useActors();
  const channelsQuery = useManagedChannels();
  const runsQuery = useRuns();
  const usageQuery = useWorkspaceUsage("14d", timeZone);

  const liveRuns = runsQuery.data?.runs ?? [];
  const queuedWakes = runsQuery.data?.queued ?? [];
  const limits = runsQuery.data?.limits ?? [];
  useRefreshWhenLimitsEnd(limits);
  const nowMs = useNow(liveRuns.length > 0 || queuedWakes.length > 0);

  const [agentFilter, setAgentFilter] = useState<AgentListFilter>(DEFAULT_AGENT_LIST_FILTER);
  const [agentFilterOpen, setAgentFilterOpen] = useState(false);

  const computersRef = useRef<HTMLElement>(null);
  const agentsRef = useRef<HTMLElement>(null);

  const usageSummary = useMemo(() => formatManageUsageSummary(usageQuery.data), [usageQuery.data]);

  const filterAgentsByComputer = useCallback((runnerId: string) => {
    setAgentFilter({ ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue(runnerId) });
    setAgentFilterOpen(true);
    agentsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  useEffect(() => {
    if (pairCode === undefined) return;
    computersRef.current?.scrollIntoView({ block: "start" });
  }, [pairCode]);

  const openChannels = useMemo(
    () => (channelsQuery.data?.channels ?? []).filter((channel) => channel.archived_at == null),
    [channelsQuery.data?.channels],
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl space-y-5 px-3 py-3.5 sm:px-5 sm:py-4">
        <TokenUsageEntry summary={usageSummary} />

        <Computers
          key={pairCode}
          sectionRef={computersRef}
          pairCode={pairCode}
          runnersQuery={runnersQuery}
          managedAgents={agentsQuery.data?.agents ?? []}
          runs={runsQuery.data === undefined ? undefined : liveRuns}
          queued={queuedWakes}
          limits={limits}
          nowMs={nowMs}
          onFilterAgentsByComputer={filterAgentsByComputer}
        />

        <Agents
          sectionRef={agentsRef}
          agentsQuery={agentsQuery}
          actors={actorsQuery.data?.actors ?? []}
          runners={runnersQuery.data?.runners ?? []}
          channels={openChannels}
          runs={liveRuns}
          queued={queuedWakes}
          limits={limits}
          nowMs={nowMs}
          filter={agentFilter}
          filterOpen={agentFilterOpen}
          onFilterChange={setAgentFilter}
          onFilterOpenChange={setAgentFilterOpen}
        />

        <RepeatingWakes />

        <Channels
          channelsQuery={channelsQuery}
          managedAgents={agentsQuery.data?.agents ?? []}
        />

        <DisplayTimeZoneSection />
      </div>
    </div>
  );
}

/**
 * The wakes agents set to come back again and again (`pier wake --every`), wherever the owner can see: one list
 * to find them all and call any off. The rule is in UTC, as the agent set it; the next time in this browser's.
 */
function RepeatingWakes() {
  const { api } = useSession();
  const queries = useQueryClient();
  const all = useWakes().data?.wakes;
  const wakes = useMemo(() => repeatingWakes(all ?? []), [all]);
  if (wakes.length === 0) return null;
  return (
    <section id="manage-repeating-wakes" aria-labelledby="manage-repeating-wakes-heading" className="border-t border-ink-200 pt-4 dark:border-ink-800">
      <SectionHead id="manage-repeating-wakes-heading" title="Repeating wakes" count={wakes.length} />
      <p className={NOTE}>Agents come back to these conversations by a rule they set with pier wake --every, until it is called off.</p>
      <ul className="mt-2 divide-y divide-ink-100 dark:divide-ink-900">
        {wakes.map((wake) => (
          <li key={wake.number} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
            <StopButton
              label="Call off"
              ariaLabel={`Call off wake ${wake.number} of @${wake.agent_handle}`}
              confirm="Call it off now"
              busy="Calling off…"
              stop={() => api.cancelWake(wake.number).then(() => queries.invalidateQueries({ queryKey: ["wakes"] }))}
            >
              <p className="text-sm break-words text-ink-600 dark:text-ink-400">
                <a className="font-medium text-ink-900 hover:underline dark:text-ink-100" href={hashForTarget(`@${wake.agent_handle}`)}>
                  @{wake.agent_handle}
                </a>{" "}
                comes back to{" "}
                <a className={LINK} href={hashForConversation(wake.conversation)}>
                  {wake.conversation.target}
                </a>{" "}
                at <time dateTime={wake.due_at}>{formatTime(wake.due_at)}</time>
                {thenEvery(wake)} <span className="text-ink-400">(wake {wake.number})</span>
              </p>
              <p className="line-clamp-2 text-xs break-words text-ink-500" title={wake.reason}>
                {wake.reason}
              </p>
            </StopButton>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DisplayTimeZoneSection() {
  const { preference, browser, setPreference } = useDisplayTimeZone();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const options = useMemo(() => listTimeZoneOptions(browser), [browser]);
  const filtered = useMemo(() => filterTimeZoneOptions(options, query), [options, query]);

  const selectedLabel =
    preference === null
      ? `Browser default (${browser})`
      : (options.find((option) => option.value === preference)?.label ?? preference);

  const clampedHighlight = filtered.length === 0 ? -1 : Math.min(highlightedIndex, filtered.length - 1);

  const choose = useCallback(
    (option: TimeZoneOption) => {
      setPreference(option.value);
      setOpen(false);
      setQuery("");
    },
    [setPreference],
  );

  const handleOpenChange = (nextOpen: boolean): void => {
    setOpen(nextOpen);
    if (nextOpen) {
      setQuery("");
      const currentIdx = options.findIndex((option) => option.value === preference);
      setHighlightedIndex(currentIdx >= 0 ? currentIdx : 0);
    }
  };

  useEffect(() => {
    if (!open || clampedHighlight < 0) return;
    optionRefs.current[clampedHighlight]?.scrollIntoView({ block: "nearest" });
  }, [open, clampedHighlight]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "ArrowDown") {
      if (filtered.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((current) => (current + 1) % filtered.length);
      return;
    }
    if (event.key === "ArrowUp") {
      if (filtered.length === 0) return;
      event.preventDefault();
      setHighlightedIndex((current) => (current - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === "Enter") {
      const target = clampedHighlight >= 0 ? filtered[clampedHighlight] : undefined;
      if (target !== undefined) {
        event.preventDefault();
        choose(target);
      }
      return;
    }
    if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
      setHighlightedIndex(0);
    }
  };

  return (
    <section
      id="manage-time-zone"
      aria-labelledby="manage-time-zone-heading"
      className="border-t border-ink-200 pt-4 pb-6 dark:border-ink-800"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
        <div className="min-w-0">
          <h2 id="manage-time-zone-heading" className="text-[15px] font-semibold">
            Time zone
          </h2>
          <p className={NOTE}>Applies to this browser.</p>
        </div>

        <Popover.Root open={open} onOpenChange={handleOpenChange}>
          <Popover.Trigger
            type="button"
            aria-label="Time zone"
            aria-haspopup="listbox"
            aria-expanded={open}
            aria-controls={open ? listboxId : undefined}
            className="inline-flex w-full min-w-0 items-center justify-between gap-2 rounded-md border border-ink-200 bg-white px-2.5 py-1.5 pointer-coarse:min-h-11 text-left text-sm text-ink-900 shadow-xs transition-colors select-none hover:border-ink-300 data-popup-open:border-ink-400 sm:w-auto sm:min-w-72 sm:max-w-full dark:border-ink-700 dark:bg-ink-950 dark:text-ink-100 dark:hover:border-ink-600"
          >
            <span className="truncate">{selectedLabel}</span>
            <Icon name="updown" className="size-3.5 shrink-0 text-ink-400" />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner className="z-50 outline-none" sideOffset={4} align="end">
              <Popover.Popup
                initialFocus={searchInputRef}
                className={`${SURFACE} ${POP} w-[min(22rem,calc(100vw-1.5rem))] p-1.5`}
              >
                <div className="relative flex items-center pb-1.5">
                  <span className="pointer-events-none absolute left-2.5 flex items-center">
                    <SearchIcon />
                  </span>
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label="Search time zones"
                    placeholder="Search city or IANA name…"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setHighlightedIndex(0);
                    }}
                    onKeyDown={handleSearchKeyDown}
                    className={`${FIELD} w-full pl-8 [&::-webkit-search-cancel-button]:hidden ${query !== "" ? "pr-8" : ""}`}
                  />
                  {query !== "" && (
                    <button
                      type="button"
                      aria-label="Clear time zone search"
                      onClick={() => {
                        setQuery("");
                        setHighlightedIndex(0);
                        searchInputRef.current?.focus({ preventScroll: true });
                      }}
                      className={`${ICON_BUTTON_SM} absolute right-1`}
                    >
                      <Icon name="close" className="size-3.5" />
                    </button>
                  )}
                </div>

                <div
                  id={listboxId}
                  role="listbox"
                  aria-label="Time zones"
                  className="max-h-[min(18rem,var(--available-height))] overflow-y-auto"
                >
                  {filtered.length === 0 ? (
                    <p className="px-2 py-3 text-center text-xs text-ink-500 dark:text-ink-400">
                      No matching time zone.
                    </p>
                  ) : (
                    filtered.map((option, index) => {
                      const selected = option.value === preference;
                      const highlighted = index === clampedHighlight;
                      return (
                        <button
                          key={option.value ?? "__browser__"}
                          ref={(node) => {
                            optionRefs.current[index] = node;
                          }}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          onMouseEnter={() => setHighlightedIndex(index)}
                          onClick={() => choose(option)}
                          className={`${MENU_ITEM} w-full min-w-0 text-left ${
                            highlighted ? "bg-ink-100 dark:bg-ink-700" : ""
                          }`}
                        >
                          <span className="flex w-3.5 shrink-0 items-center justify-center text-signal-600 dark:text-signal-400">
                            {selected && <Icon name="check" className="size-3.5" />}
                          </span>
                          <span className="min-w-0 truncate">{option.label}</span>
                        </button>
                      );
                    })
                  )}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </section>
  );
}

function TokenUsageEntry({ summary }: { readonly summary: string }) {
  return (
    <a
      href={MANAGE_USAGE_HASH}
      className="group flex min-h-10 pointer-coarse:min-h-11 items-center justify-between gap-3 rounded-lg border border-ink-200 bg-white px-3.5 py-2 text-sm shadow-2xs transition-colors hover:border-ink-300 hover:bg-ink-50/70 dark:border-ink-800 dark:bg-ink-950/60 dark:hover:border-ink-700 dark:hover:bg-ink-900/70"
    >
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className="font-semibold text-ink-900 dark:text-ink-100">Token usage</span>
        <span aria-hidden="true" className="text-ink-300 dark:text-ink-600">
          ·
        </span>
        <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{summary}</span>
      </span>
      <Icon
        name="next"
        className="size-4 shrink-0 text-ink-400 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-600 dark:text-ink-500 dark:group-hover:text-ink-300"
      />
    </a>
  );
}

function SectionHead({
  id,
  title,
  count,
  summary,
  action,
}: {
  readonly id: string;
  readonly title: string;
  readonly count?: number | undefined;
  readonly summary?: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h2 id={id} className="text-[15px] font-semibold">
          {title}
        </h2>
        {count !== undefined && (
          <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>
            {count}
          </span>
        )}
        {summary}
      </div>
      {action !== undefined && action !== false && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">{action}</div>
      )}
    </div>
  );
}

function FilterSearchInput({
  label,
  placeholder,
  value,
  onChange,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  onChange(next: string): void;
}) {
  return (
    <div className="relative flex min-w-0 flex-1 basis-56 items-center">
      <span className="pointer-events-none absolute left-2.5 flex items-center">
        <SearchIcon />
      </span>
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && value !== "" && !isImeComposing(event.nativeEvent)) {
            event.preventDefault();
            event.stopPropagation();
            onChange("");
          }
        }}
        className={`${FIELD} w-full pl-8 ${value !== "" ? "pr-8" : ""}`}
      />
      {value !== "" && (
        <button
          type="button"
          aria-label={`Clear ${label.toLowerCase()}`}
          onClick={() => onChange("")}
          className={`${ICON_BUTTON_SM} absolute right-1`}
        >
          <Icon name="close" className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** After a change: the lists on this page, live Runs, and the sidebar's are asked for again. */
function useRefresh() {
  const queries = useQueryClient();
  return (): void => {
    for (const queryKey of [["manage"], ["runs"], ["channels"], ["actors"], ["inbox"], ["wakes"]]) {
      void queries.invalidateQueries({ queryKey });
    }
  };
}

// --- Computers ---

function Computers({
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
            computer also needs a signed-in agent runtime: Claude Code, Codex or Antigravity. Run the same command
            again to upgrade: it waits for the agents’ turns to end.
          </p>
          <p className={NOTE}>Running it from a copy of the Pier repository instead? See {checkoutSteps}.</p>
        </>
      ) : (
        <>
          <p className={NOTE}>
            It needs Node.js 24 or later, with a global npm folder you can write to (Homebrew’s{" "}
            <code className="font-mono">brew install node</code> gives one), and a signed-in agent runtime: Claude
            Code, Codex or Antigravity.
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

// --- Agents ---

const RUNTIME_OPTIONS = AGENT_RUNTIMES.map((runtime) => ({
  value: runtime as string,
  label: runtimeName(runtime),
  icon: <RuntimeIcon runtime={runtime} className="size-4" />,
}));

function Agents({
  sectionRef,
  agentsQuery,
  actors,
  runners,
  channels,
  runs,
  queued,
  limits,
  nowMs,
  filter,
  filterOpen,
  onFilterChange,
  onFilterOpenChange,
}: {
  readonly sectionRef: React.RefObject<HTMLElement | null>;
  readonly agentsQuery: ReturnType<typeof useManagedAgents>;
  readonly actors: ReturnType<typeof useActors>["data"] extends infer D
    ? D extends { readonly actors: infer A }
      ? A
      : never
    : never;
  readonly runners: readonly RunnerDto[];
  readonly channels: readonly ChannelWithAttention[];
  readonly runs: readonly RunDto[];
  readonly queued: readonly QueuedWakeDto[];
  readonly limits: readonly CredentialLimitDto[];
  readonly nowMs: number;
  readonly filter: AgentListFilter;
  readonly filterOpen: boolean;
  onFilterChange(next: AgentListFilter): void;
  onFilterOpenChange(open: boolean): void;
}) {
  const [adding, setAdding] = useState(false);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  const agentList = agentsQuery.data?.agents;

  const views = useMemo(
    () =>
      buildManagedAgentViews({
        agents: agentList ?? [],
        actors,
        runners,
        runs,
        queued,
        limits,
        nowMs,
      }),
    [agentList, actors, runners, runs, queued, limits, nowMs],
  );

  const sectionSummary = useMemo(() => buildAgentsSectionSummary(views), [views]);
  const filtered = useMemo(() => filterManagedAgents(views, filter, runners), [views, filter, runners]);

  const effectiveComputer = filtered.computerOptions.some((opt) => opt.value === filter.computer)
    ? filter.computer
    : ALL_COMPUTERS_FILTER;
  const effectiveRuntime = filtered.runtimeOptions.some((opt) => opt.value === filter.runtime)
    ? filter.runtime
    : ALL_RUNTIMES_FILTER;

  const toggleActivityShortcut = (target: "active" | "attention"): void => {
    if (filter.activity === target && filter.query === "" && filter.computer === ALL_COMPUTERS_FILTER && filter.runtime === ALL_RUNTIMES_FILTER) {
      onFilterChange(DEFAULT_AGENT_LIST_FILTER);
    } else {
      onFilterChange({ ...DEFAULT_AGENT_LIST_FILTER, activity: target });
      onFilterOpenChange(true);
    }
  };

  const activityTabs: readonly {
    readonly value: AgentActivityFilter;
    readonly label: string;
    readonly shortLabel?: string;
    readonly count: number;
  }[] = [
    { value: "all", label: "All", count: filtered.counts.all },
    ...(filtered.counts.totalActive > 0 || filter.activity === "active"
      ? [{ value: "active" as const, label: "Working / waiting", shortLabel: "Active", count: filtered.counts.active }]
      : []),
    ...(filtered.counts.totalAttention > 0 || filter.activity === "attention"
      ? [
          {
            value: "attention" as const,
            label: "Needs attention",
            shortLabel: "Attention",
            count: filtered.counts.attention,
          },
        ]
      : []),
    ...(filtered.counts.totalAdmin > 0 || filter.activity === "admin"
      ? [{ value: "admin" as const, label: "Admins", count: filtered.counts.admin }]
      : []),
  ];

  const openChannelNames = useMemo(
    () =>
      channels
        .map((channel) => channel.name)
        .filter((name): name is string => name !== null),
    [channels],
  );

  const canFilter = agentList !== undefined && (agentList.length > 1 || filtered.hasActiveFilter);

  return (
    <section
      ref={sectionRef}
      id="manage-agents"
      aria-labelledby="manage-agents-heading"
      className="border-t border-ink-200 pt-4 dark:border-ink-800"
    >
      <SectionHead
        id="manage-agents-heading"
        title="Agents"
        count={agentList?.length}
        summary={
          (sectionSummary.activeLabel !== null || sectionSummary.attentionLabel !== null) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {sectionSummary.activeLabel !== null && (
                <button
                  type="button"
                  aria-pressed={filter.activity === "active"}
                  onClick={() => toggleActivityShortcut("active")}
                  className={`${CHIP} cursor-pointer tabular-nums transition-colors ${
                    filter.activity === "active"
                      ? "bg-sky-100 text-sky-900 ring-sky-700/40 dark:bg-sky-900/70 dark:text-sky-100 dark:ring-sky-400/50"
                      : `${TONE.sea} hover:bg-sky-100 dark:hover:bg-sky-950`
                  }`}
                >
                  {sectionSummary.activeLabel}
                </button>
              )}
              {sectionSummary.attentionLabel !== null && (
                <button
                  type="button"
                  aria-pressed={filter.activity === "attention"}
                  onClick={() => toggleActivityShortcut("attention")}
                  className={`${CHIP} cursor-pointer tabular-nums transition-colors ${
                    filter.activity === "attention"
                      ? "bg-amber-100 text-amber-950 ring-amber-600/50 dark:bg-amber-900/70 dark:text-amber-100 dark:ring-amber-400/50"
                      : `${TONE.amber} hover:bg-amber-100 dark:hover:bg-amber-950`
                  }`}
                >
                  {sectionSummary.attentionLabel}
                </button>
              )}
            </div>
          )
        }
        action={
          <>
            {!filterOpen && filtered.hasActiveFilter && (
              <button
                type="button"
                className={QUIET_BUTTON}
                onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
              >
                Reset
              </button>
            )}
            {canFilter && (
              <button
                type="button"
                aria-expanded={filterOpen}
                aria-label="Filter agents"
                className={filterOpen || filtered.hasActiveFilter ? PRESSED_BUTTON : QUIET_BUTTON}
                onClick={() => onFilterOpenChange(!filterOpen)}
              >
                Filter
              </button>
            )}
            <button
              ref={addButtonRef}
              type="button"
              aria-expanded={adding}
              className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
              onClick={() => setAdding((open) => !open)}
              disabled={runners.length === 0}
            >
              Add an agent
            </button>
          </>
        }
      />

      {adding && <AddAgent runners={runners} channelNames={openChannelNames} onDone={closeAdd} />}

      {agentList === undefined ? (
        <p className="mt-2.5 text-sm text-ink-500">
          {agentsQuery.error === null ? "Loading…" : messageOf(agentsQuery.error)}
        </p>
      ) : agentList.length === 0 ? (
        <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
          <p className="text-sm text-ink-500 dark:text-ink-400">
            {runners.length === 0
              ? "Add a computer above before creating your first agent."
              : "No agents yet. Click Add an agent above to create one."}
          </p>
        </div>
      ) : (
        <>
          {canFilter && filterOpen && (
            <div className="mt-2.5 space-y-2 rounded-lg border border-ink-200/80 bg-ink-50/70 p-2.5 dark:border-ink-800 dark:bg-ink-900/50">
              <div className="flex flex-wrap items-center gap-2">
                <FilterSearchInput
                  label="Filter agents"
                  placeholder="Search @handle, description, model, #channel…"
                  value={filter.query}
                  onChange={(query) => onFilterChange({ ...filter, query })}
                />
                {filtered.computerOptions.length > 2 && (
                  <Select
                    label="Filter agents by computer"
                    value={effectiveComputer}
                    options={filtered.computerOptions}
                    onChange={(computer) => onFilterChange({ ...filter, computer })}
                    className={`${FIELD} max-w-full min-w-36`}
                  />
                )}
                {filtered.runtimeOptions.length > 2 && (
                  <Select
                    label="Filter agents by runtime"
                    value={effectiveRuntime}
                    options={filtered.runtimeOptions.map((opt) =>
                      opt.runtime === undefined
                        ? opt
                        : { ...opt, icon: <RuntimeIcon runtime={opt.runtime} className="size-4" /> },
                    )}
                    onChange={(runtime) => onFilterChange({ ...filter, runtime })}
                    className={`${FIELD} max-w-full min-w-44`}
                  />
                )}
              </div>

              {(activityTabs.length > 1 || filtered.hasActiveFilter) && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {activityTabs.length > 1 ? (
                    <div
                      role="group"
                      aria-label="Filter agents by status"
                      className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
                    >
                      {activityTabs.map((tab) => {
                        const active = filter.activity === tab.value;
                        return (
                          <button
                            key={tab.value}
                            type="button"
                            aria-pressed={active}
                            aria-label={
                              tab.shortLabel !== undefined ? `${tab.label} (${tab.count})` : undefined
                            }
                            onClick={() => onFilterChange({ ...filter, activity: tab.value })}
                            className={`inline-flex h-5 items-center justify-center gap-1 rounded-sm px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                              active
                                ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                                : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                            }`}
                          >
                            {tab.shortLabel !== undefined ? (
                              <>
                                <span className="sm:hidden">{tab.shortLabel}</span>
                                <span className="max-sm:hidden">{tab.label}</span>
                              </>
                            ) : (
                              <span>{tab.label}</span>
                            )}
                            <span
                              className={`font-mono text-[11px] tabular-nums ${
                                active ? "text-ink-500 dark:text-ink-300" : "text-ink-400 dark:text-ink-500"
                              }`}
                            >
                              {tab.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <span />
                  )}

                  {filtered.hasActiveFilter && (
                    <button
                      type="button"
                      className={`${QUIET_BUTTON} text-xs`}
                      onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
                    >
                      Reset filters
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {filtered.items.length === 0 ? (
            <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
              <p className="text-sm text-ink-500 dark:text-ink-400">No agents match this filter.</p>
              <div className="mt-3 flex justify-center">
                <button
                  type="button"
                  className={OUTLINE_BUTTON}
                  onClick={() => onFilterChange(DEFAULT_AGENT_LIST_FILTER)}
                >
                  Reset filters
                </button>
              </div>
            </div>
          ) : (
            <ul className={LIST}>
              {filtered.items.map((view) => (
                <AgentRow key={view.agent.handle} view={view} runners={runners} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

const INITIAL_AGENT_CHANNELS_SHOWN = 8;

function AgentRow({
  view,
  runners,
}: {
  readonly view: ManagedAgentView;
  readonly runners: readonly RunnerDto[];
}) {
  const { agent } = view;
  const { api } = useSession();
  const refresh = useRefresh();
  const [editing, setEditing] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [showAllChannels, setShowAllChannels] = useState(false);
  const [model, setModel] = useState(agent.model);
  const [effort, setEffort] = useState(agent.effort);
  // The computer chosen, by id: renamed while the form is open, it is still the one chosen, and another computer that
  // takes its old name is not (T-162). Its name now is what the move asks for.
  const currentRunnerId = agent.runner_id ?? "";
  const [runnerId, setRunnerId] = useState(currentRunnerId);
  const chosenRunner = runners.find((r) => r.id === runnerId);
  const [role, setRole] = useState<AgentRole>(agent.role ?? "member");
  const [busy, setBusy] = useState(false);

  const openEdit = (): void => {
    // From the agent as it is now: a change cancelled before is not carried into this one.
    setModel(agent.model);
    setEffort(agent.effort);
    setRunnerId(currentRunnerId);
    setRole(agent.role ?? "member");
    setEditing(true);
  };

  const movingComputer = chosenRunner !== undefined && chosenRunner.id !== currentRunnerId;

  const save = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    api
      .updateAgent(agent.handle, {
        ...(model === agent.model ? {} : { model }),
        ...(effort === agent.effort ? {} : { effort }),
        ...(movingComputer ? { runner: chosenRunner.name } : {}),
        ...(role === (agent.role ?? "member") ? {} : { role }),
      })
      .then(
        () => {
          refresh();
          setEditing(false);
        },
        (error: unknown) => reportFailure(`@${agent.handle} was not changed`, messageOf(error)),
      )
      .finally(() => setBusy(false));
  };

  const shownChannels = showAllChannels ? agent.channels : agent.channels.slice(0, INITIAL_AGENT_CHANNELS_SHOWN);
  const hiddenChannelsCount = agent.channels.length - shownChannels.length;

  return (
    <li className="px-3 py-2 sm:px-3.5 sm:py-2.5">
      <div className="flex items-start gap-2.5">
        <Avatar handle={agent.handle} agent size="small" seed={view.avatarSeed} />

        <div className="min-w-0 flex-1">
          {/* Line 1: Identity & actionable live work / limit chips */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
            <a
              className="text-sm font-semibold text-ink-900 hover:underline dark:text-ink-100"
              href={hashForTarget(`@${agent.handle}`)}
            >
              @{agent.handle}
            </a>
            {view.role === "admin" && <span className={`${CHIP} ${TONE.neutral}`}>admin</span>}

            {view.working !== null && (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
                <Working label={`@${agent.handle} is working`} />
                <span className={`${CHIP} ${TONE.sea}`}>
                  {view.working.count > 1 ? `${view.working.count} working` : "working"}
                </span>
                {view.working.conversation !== null && (
                  <a className={LINK} href={hashForConversation(view.working.conversation)}>
                    {view.working.conversation.target}
                  </a>
                )}
              </span>
            )}

            {view.queued.map((wake, idx) => (
              <span
                key={`${wake.reason}-${wake.conversation?.id ?? idx}`}
                className="inline-flex flex-wrap items-center gap-1 text-xs"
              >
                <span className={`${CHIP} ${TONE.amber}`}>{wake.label}</span>
                {wake.conversation !== null && (
                  <a className={LINK} href={hashForConversation(wake.conversation)}>
                    {wake.conversation.target}
                  </a>
                )}
              </span>
            ))}

            {view.usageLimit !== null && (
              <span
                className={`${CHIP} ${TONE.amber}`}
                title={limitNote(view.usageLimit, (iso) => formatTime(iso))}
              >
                {view.usageLimit.failure === "rate_limited" ? "Rate limited" : "Usage limit"} until{" "}
                {formatTime(view.usageLimit.until)}
              </span>
            )}

            {view.backoffUntil !== null && (
              <span className={`${CHIP} ${TONE.amber}`}>Paused until {formatTime(view.backoffUntil)}</span>
            )}

            {(agent.runtime === null || agent.runner_name === null) &&
              view.configIssue !== null &&
              view.queued.length === 0 && <span className={`${CHIP} ${TONE.amber}`}>{view.configIssue}</span>}
          </div>

          {/* Line 2: Compact inline Runtime, Model, Effort, Computer */}
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
            {agent.runtime === null ? (
              <span className="font-medium text-amber-700 dark:text-amber-400">{view.runtimeLabel}</span>
            ) : (
              <span className="inline-flex items-center gap-1 text-ink-700 dark:text-ink-300">
                <RuntimeIcon runtime={agent.runtime} className="size-3.5" />
                <span>{view.runtimeLabel}</span>
              </span>
            )}
            {agent.model !== null ? (
              <code className="font-mono text-[11.5px] break-all text-ink-700 dark:text-ink-300">{agent.model}</code>
            ) : (
              <span className="text-ink-400 dark:text-ink-500">default model</span>
            )}
            {agent.effort !== null && <span>{agent.effort} effort</span>}
            <span className="inline-flex flex-wrap items-center gap-1">
              <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${DOT_BG[view.runnerDotTone]}`} />
              <span
                className={
                  agent.runner_name === null
                    ? "font-medium text-amber-700 dark:text-amber-400"
                    : "text-ink-700 dark:text-ink-300"
                }
              >
                {agent.runner_name ?? "no computer"}
              </span>
              {view.runnerStateNote !== null && (
                <span className="text-amber-700 dark:text-amber-400">({view.runnerStateNote})</span>
              )}
            </span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            className={`${editing ? PRESSED_BUTTON : QUIET_BUTTON} -my-0.5`}
            aria-expanded={editing}
            onClick={() => {
              if (editing) setEditing(false);
              else openEdit();
            }}
            aria-label={`Edit @${agent.handle}`}
          >
            Edit
          </button>
          <button
            type="button"
            className={`${ICON_BUTTON_SM} -my-0.5`}
            aria-expanded={detailsOpen}
            aria-label={`Details of @${agent.handle}`}
            onClick={() => setDetailsOpen((open) => !open)}
          >
            <Icon
              name="chevronDown"
              className={`size-3.5 transition-transform ${detailsOpen ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* Folded: Distinct display name, description, joined channels, idle runs & agent details link */}
      {detailsOpen && (
        <div className="mt-2 space-y-1.5 rounded-md bg-ink-50/75 px-3 py-2 text-xs text-ink-600 ring-1 ring-ink-200/70 ring-inset sm:ml-9.5 dark:bg-ink-900/50 dark:text-ink-300 dark:ring-ink-800">
          {view.hasDistinctDisplayName && (
            <p className="font-medium text-ink-800 dark:text-ink-200">{view.displayName}</p>
          )}
          {view.description !== null && (
            <p className="leading-relaxed break-words">{view.description}</p>
          )}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-ink-500 dark:text-ink-400">
            {agent.channels.length === 0 ? (
              <span className="text-ink-400 dark:text-ink-500">Not in any channel</span>
            ) : (
              <>
                <span>In</span>
                {shownChannels.map((channelName, index) => (
                  <span key={channelName}>
                    <a
                      href={hashForTarget(`#${channelName}`)}
                      className="text-ink-700 hover:text-ink-950 hover:underline dark:text-ink-300 dark:hover:text-white"
                    >
                      #{channelName}
                    </a>
                    {index < shownChannels.length - 1 && ","}
                  </span>
                ))}
                {hiddenChannelsCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowAllChannels(true)}
                    className="rounded px-1 font-medium text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                  >
                    +{hiddenChannelsCount} more
                  </button>
                )}
                {showAllChannels && agent.channels.length > INITIAL_AGENT_CHANNELS_SHOWN && (
                  <button
                    type="button"
                    onClick={() => setShowAllChannels(false)}
                    className="rounded px-1 font-medium text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                  >
                    Show fewer
                  </button>
                )}
              </>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-500 dark:text-ink-400">
            {view.idleCount > 0 && <span className="tabular-nums">{view.idleCount} idle</span>}
            <a href={hashForAgentDetails(agent.handle)} className={LINK}>
              Open details
            </a>
          </div>
        </div>
      )}

      {editing && (
        <form
          className="mt-2.5 space-y-3 rounded-lg bg-ink-50/90 p-3 ring-1 ring-ink-200 ring-inset sm:ml-9.5 dark:bg-ink-900/60 dark:ring-ink-800"
          onSubmit={save}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setEditing(false);
            }
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>Computer</span>
              <Select
                label={`Computer of @${agent.handle}`}
                value={runnerId}
                options={runners.map((r) => ({ value: r.id, label: r.name }))}
                onChange={setRunnerId}
                className={`${FIELD} w-44 max-w-full`}
              />
            </div>
            <ModelFields
              of={`@${agent.handle}`}
              runner={chosenRunner}
              runtime={agent.runtime ?? ""}
              model={model}
              effort={effort}
              onModel={setModel}
              onEffort={setEffort}
            />
            <div className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>Role</span>
              <Select
                label={`Role of @${agent.handle}`}
                value={role}
                options={[
                  { value: "member", label: "Member" },
                  { value: "admin", label: "Admin" },
                ]}
                onChange={(value) => setRole(value === "admin" ? "admin" : "member")}
                className={`${FIELD} w-32 max-w-full`}
              />
            </div>
          </div>

          {movingComputer && (
            <p className={NOTE}>
              Moving @{agent.handle} to <span className="font-medium">{chosenRunner.name}</span> starts its sessions anew there;
              refused while a Run is actively in a turn.
            </p>
          )}

          {role === "admin" && (
            <p className={NOTE}>
              An admin agent creates and renames channels, adds and removes members (owners excepted), binds guides,
              and sets what other agents watch, in the channels it can see. Each change is recorded in the channel.
              This guards against mistakes; it is no security boundary between agents on one computer.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

/**
 * An agent's model and effort, chosen from what its runtime on the chosen computer offers. Choosing another model
 * keeps the effort only when that model takes it too.
 */
function ModelFields({
  of,
  runner,
  runtime,
  model,
  effort,
  onModel,
  onEffort,
}: {
  /** Whose they are, for the dropdowns' labels. */
  readonly of: string;
  readonly runner: RunnerDto | undefined;
  readonly runtime: string;
  readonly model: string | null;
  readonly effort: string | null;
  onModel(model: string | null): void;
  onEffort(effort: string | null): void;
}) {
  const models = modelChoices(runner, runtime, model);
  const efforts = effortChoices(runner, runtime, model, effort);
  return (
    <>
      <div className="flex max-w-full min-w-0 flex-col gap-1">
        <span className={LABEL}>Model</span>
        <Select
          label={`Model of ${of}`}
          value={model}
          options={models.options}
          onChange={(chosen) => {
            onModel(chosen);
            onEffort(effortAfterModelChange(runner, runtime, chosen, effort));
          }}
          className={`${FIELD} w-60 max-w-full`}
        />
      </div>
      <div className="flex max-w-full min-w-0 flex-col gap-1">
        <span className={LABEL}>Effort</span>
        <Select
          label={`Effort of ${of}`}
          value={effort}
          options={efforts.options}
          onChange={onEffort}
          className={`${FIELD} w-48 max-w-full`}
        />
      </div>
      {(models.note ?? efforts.note) !== undefined && <p className={`w-full ${NOTE}`}>{models.note ?? efforts.note}</p>}
    </>
  );
}

function AddAgent({
  runners,
  channelNames,
  onDone,
}: {
  readonly runners: readonly RunnerDto[];
  readonly channelNames: readonly string[];
  onDone(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [handle, setHandle] = useState("");
  const [runtime, setRuntime] = useState<string>("claude");
  const [model, setModel] = useState<string | null>(null);
  const [effort, setEffort] = useState<string | null>(null);
  // By id, as in an agent's Edit form: a computer renamed while this is open stays the one chosen (T-162).
  const [runnerId, setRunnerId] = useState(runners[0]?.id ?? "");
  const [selectedChannels, setSelectedChannels] = useState<ReadonlySet<string>>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const chosenRunner = runners.find((r) => r.id === runnerId) ?? runners[0];
  const effectiveSelectedChannels = useMemo<ReadonlySet<string>>(() => {
    if (selectedChannels === undefined) {
      return channelNames.includes("general") ? new Set(["general"]) : new Set();
    }
    return new Set([...selectedChannels].filter((name) => channelNames.includes(name)));
  }, [channelNames, selectedChannels]);

  const toggleChannel = (name: string): void => {
    const next = new Set(effectiveSelectedChannels);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setSelectedChannels(next);
  };

  const add = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    api
      .createAgent({
        handle,
        runtime,
        ...(chosenRunner === undefined ? {} : { runner: chosenRunner.name }),
        ...(model === null ? {} : { model }),
        ...(effort === null ? {} : { effort }),
        ...(channelNames.length > 0 ? { channels: [...effectiveSelectedChannels] } : {}),
      })
      .then(
        () => {
          refresh();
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
      onSubmit={add}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          onDone();
        }
      }}
      aria-label="Add an agent"
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Handle</span>
          <input
            className={`${FIELD} w-40 max-w-full`}
            value={handle}
            onChange={(event) => setHandle(event.target.value)}
            placeholder="ember"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
            autoFocus
          />
        </label>
        <div className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Computer</span>
          <Select
            label="Computer"
            value={chosenRunner?.id ?? ""}
            options={runners.map((r) => ({ value: r.id, label: r.name }))}
            onChange={(id) => {
              setRunnerId(id);
              setModel(null);
              setEffort(null);
            }}
            className={`${FIELD} w-40 max-w-full`}
          />
        </div>
        <div className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Runtime</span>
          <Select
            label="Runtime"
            value={runtime}
            options={RUNTIME_OPTIONS}
            onChange={(chosen) => {
              setRuntime(chosen);
              setModel(null);
              setEffort(null);
            }}
            className={`${FIELD} w-44 max-w-full`}
          />
        </div>
        <ModelFields
          of="the new agent"
          runner={chosenRunner}
          runtime={runtime}
          model={model}
          effort={effort}
          onModel={setModel}
          onEffort={setEffort}
        />
      </div>

      {channelNames.length > 0 && (
        <div>
          <span className={LABEL}>Initial channels</span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {channelNames.map((channelName) => {
              const chosen = effectiveSelectedChannels.has(channelName);
              return (
                <button
                  key={channelName}
                  type="button"
                  aria-pressed={chosen}
                  onClick={() => toggleChannel(channelName)}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${
                    chosen
                      ? "bg-ink-900 text-white dark:bg-ink-100 dark:text-ink-900"
                      : "bg-white text-ink-600 ring-1 ring-ink-200 ring-inset hover:bg-ink-100 hover:text-ink-900 dark:bg-ink-950 dark:text-ink-300 dark:ring-ink-700 dark:hover:bg-ink-800"
                  }`}
                >
                  <span>#{channelName}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
          {busy ? "Adding…" : "Add agent"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
        <p className={NOTE}>New agents join on standby; switch any channel to watching below when needed.</p>
      </div>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}

// --- Channels ---

function Channels({
  channelsQuery,
  managedAgents,
}: {
  readonly channelsQuery: ReturnType<typeof useManagedChannels>;
  readonly managedAgents: readonly ManagedAgentDto[];
}) {
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  // Keyed by immutable `channel.id` so renaming, archiving, or unarchiving keeps its panel expanded.
  const [openId, setOpenId] = useState<string>();
  const [filter, setFilter] = useState<ChannelListFilter>(DEFAULT_CHANNEL_LIST_FILTER);
  const addButtonRef = useRef<HTMLButtonElement>(null);

  const closeAdd = useCallback(() => {
    setAdding(false);
    queueMicrotask(() => addButtonRef.current?.focus({ preventScroll: true }));
  }, []);

  const rawChannels = channelsQuery.data?.channels;
  const filtered = useMemo(() => filterManagedChannels(rawChannels ?? [], filter), [rawChannels, filter]);
  const sectionSummary = useMemo(() => buildChannelsSectionSummary(filtered.counts), [filtered.counts]);
  const totalAny = filtered.counts.totalOpen + filtered.counts.totalArchived;

  const visibilityTabs: readonly {
    readonly value: ChannelVisibilityFilter;
    readonly label: string;
    readonly count: number;
  }[] = [
    { value: "all", label: "All", count: filtered.counts.all },
    { value: "public", label: "Public", count: filtered.counts.public },
    ...(filtered.counts.totalPrivate > 0 || filter.visibility === "private"
      ? [{ value: "private" as const, label: "Private", count: filtered.counts.private }]
      : []),
    ...(filtered.counts.totalGuided > 0 || filter.visibility === "guided"
      ? [{ value: "guided" as const, label: "With guide", count: filtered.counts.guided }]
      : []),
    ...(filtered.counts.totalArchived > 0 || filter.visibility === "archived"
      ? [{ value: "archived" as const, label: "Archived", count: filtered.counts.archived }]
      : []),
  ];

  const archivedShortcutActive = channelsOpen && filter.visibility === "archived";

  return (
    <section
      id="manage-channels"
      aria-labelledby="manage-channels-heading"
      className="border-t border-ink-200 pt-4 pb-6 dark:border-ink-800"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <button
          type="button"
          aria-expanded={channelsOpen}
          aria-controls="manage-channels-body"
          onClick={() => setChannelsOpen((open) => !open)}
          className="group -ml-1.5 flex min-w-0 items-center gap-2 rounded-md px-1.5 py-1 pointer-coarse:min-h-11 text-left transition-colors hover:bg-ink-100/80 dark:hover:bg-ink-800/60"
        >
          <Icon
            name="chevronDown"
            className={`size-4 shrink-0 text-ink-400 transition-transform group-hover:text-ink-600 dark:group-hover:text-ink-200 ${
              channelsOpen ? "" : "-rotate-90"
            }`}
          />
          <h2 id="manage-channels-heading" className="text-[15px] font-semibold">
            Channels
          </h2>
          {rawChannels !== undefined && (
            <span className={`${CHIP} font-mono tabular-nums ${TONE.neutral}`}>
              {sectionSummary.openCount}
            </span>
          )}
          {sectionSummary.detailNotes.length > 0 && (
            <span className="truncate text-xs text-ink-500 tabular-nums max-sm:hidden dark:text-ink-400">
              {sectionSummary.detailNotes.join(" · ")}
            </span>
          )}
        </button>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {sectionSummary.archivedCount > 0 && (
            <button
              type="button"
              aria-pressed={archivedShortcutActive}
              onClick={() => {
                if (archivedShortcutActive && filter.query === "") {
                  setFilter(DEFAULT_CHANNEL_LIST_FILTER);
                } else {
                  setChannelsOpen(true);
                  setFilter({ ...DEFAULT_CHANNEL_LIST_FILTER, visibility: "archived" });
                }
              }}
              className={`${archivedShortcutActive ? PRESSED_BUTTON : QUIET_BUTTON} tabular-nums`}
            >
              {sectionSummary.archivedCount} archived
            </button>
          )}
          <button
            ref={addButtonRef}
            type="button"
            aria-expanded={adding}
            className={adding ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => setAdding((open) => !open)}
          >
            New channel
          </button>
        </div>
      </div>

      {adding && (
        <AddChannel
          agentHandles={managedAgents.map((agent) => agent.handle)}
          onDone={closeAdd}
        />
      )}

      {channelsOpen && (
        <div id="manage-channels-body" className="mt-2.5">
          <p className={NOTE}>
            Joined agents watch a channel for new top-level messages or stand by until @mentioned.
          </p>

          {rawChannels === undefined ? (
            <p className="mt-2.5 text-sm text-ink-500">
              {channelsQuery.error === null ? "Loading…" : messageOf(channelsQuery.error)}
            </p>
          ) : totalAny === 0 ? (
            <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
              <p className="text-sm text-ink-500 dark:text-ink-400">
                No channels yet. Click New channel above to create one.
              </p>
            </div>
          ) : (
            <>
              {(totalAny > 1 || filtered.counts.totalArchived > 0 || filtered.hasActiveFilter) && (
                <div className="mt-2.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <FilterSearchInput
                      label="Filter channels"
                      placeholder="Search #channel, former name, guide D-n…"
                      value={filter.query}
                      onChange={(query) => setFilter((current) => ({ ...current, query }))}
                    />
                  </div>

                  {(visibilityTabs.length > 2 || filtered.hasActiveFilter) && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div
                        role="group"
                        aria-label="Filter channels by visibility"
                        className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-md bg-ink-200/65 p-0.5 ring-1 ring-ink-300/50 ring-inset dark:bg-ink-800/80 dark:ring-ink-700/60"
                      >
                        {visibilityTabs.map((tab) => {
                          const active = filter.visibility === tab.value;
                          return (
                            <button
                              key={tab.value}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setFilter((current) => ({ ...current, visibility: tab.value }))}
                              className={`inline-flex h-5 items-center justify-center gap-1 rounded-sm px-2 sm:px-2.5 text-xs font-medium transition-colors ${
                                active
                                  ? "bg-white text-ink-900 shadow-xs ring-1 ring-ink-200/80 dark:bg-ink-700 dark:text-white dark:ring-ink-600/80"
                                  : "text-ink-600 hover:text-ink-900 dark:text-ink-400 dark:hover:text-ink-100"
                              }`}
                            >
                              <span>{tab.label}</span>
                              <span
                                className={`font-mono text-[11px] tabular-nums ${
                                  active ? "text-ink-500 dark:text-ink-300" : "text-ink-400 dark:text-ink-500"
                                }`}
                              >
                                {tab.count}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {filtered.hasActiveFilter && (
                        <button
                          type="button"
                          className={`${QUIET_BUTTON} text-xs`}
                          onClick={() => setFilter(DEFAULT_CHANNEL_LIST_FILTER)}
                        >
                          Reset filters
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {filtered.items.length === 0 ? (
                <div className="mt-2.5 rounded-lg border border-dashed border-ink-200 px-4 py-6 text-center dark:border-ink-800">
                  <p className="text-sm text-ink-500 dark:text-ink-400">
                    {filter.visibility === "archived" && filter.query.trim() === ""
                      ? "No archived channels."
                      : "No channels match this filter."}
                  </p>
                  {filtered.hasActiveFilter && (
                    <div className="mt-3 flex justify-center">
                      <button
                        type="button"
                        className={OUTLINE_BUTTON}
                        onClick={() => setFilter(DEFAULT_CHANNEL_LIST_FILTER)}
                      >
                        Reset filters
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <ul className={LIST}>
                  {filtered.items.map((row) => (
                    <ChannelManageRow
                      key={row.channel.id}
                      row={row}
                      expanded={openId === row.channel.id}
                      onToggle={() => setOpenId(openId === row.channel.id ? undefined : row.channel.id)}
                      onShowArchived={() => {
                        setChannelsOpen(true);
                        setFilter((current) => ({ ...current, visibility: "archived" }));
                        setOpenId(row.channel.id);
                      }}
                      onShowOpen={() => {
                        setChannelsOpen(true);
                        setFilter((current) =>
                          current.visibility === "archived" ? { ...current, visibility: "all" } : current,
                        );
                        setOpenId(row.channel.id);
                      }}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function ChannelManageRow({
  row,
  expanded,
  onToggle,
  onShowArchived,
  onShowOpen,
}: {
  readonly row: ManagedChannelView;
  readonly expanded: boolean;
  onToggle(): void;
  onShowArchived(): void;
  onShowOpen(): void;
}) {
  const { channel, name, kind, archivedAt, attention } = row;
  const archived = archivedAt !== null;
  const openHref = archived ? hashForTarget(channel.id) : hashForTarget(`#${name}`);
  return (
    <li>
      <div className="flex min-w-0 items-center">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 px-3.5 py-2 pointer-coarse:min-h-11 text-left text-sm transition-colors hover:bg-ink-50 dark:hover:bg-ink-900/60"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <ChannelIcon kind={kind} className="size-4 shrink-0 text-ink-400" />
          <span className={`min-w-0 truncate font-medium ${archived ? "text-ink-500 dark:text-ink-400" : ""}`}>
            {name}
          </span>
          {kind === "private" && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>private</span>}
          {archived && <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>archived</span>}
          {!archived && channel.guide != null && (
            <span className={`${CHIP} shrink-0 ${TONE.neutral}`}>guide {channel.guide.doc}</span>
          )}
          {attention !== null && (
            <span className="ml-auto shrink-0 text-xs text-ink-500 tabular-nums max-sm:hidden">{attention}</span>
          )}
          <Icon
            name="chevronDown"
            className={`${attention === null ? "ml-auto" : "max-sm:ml-auto"} size-3.5 shrink-0 text-ink-400 transition-transform ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </button>
        <a
          href={openHref}
          aria-label={archived ? `Open archived #${name}` : `Open #${name}`}
          className="mr-2 inline-flex h-6 shrink-0 items-center rounded-md px-2 text-xs font-medium text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-900 dark:text-ink-400 dark:hover:bg-ink-800 dark:hover:text-ink-100"
        >
          Open
        </a>
      </div>
      {expanded &&
        (archived ? (
          <ExpandedArchivedChannel row={row} onUnarchived={onShowOpen} />
        ) : (
          <ExpandedOpenChannel row={row} onArchived={onShowArchived} />
        ))}
    </li>
  );
}

function ExpandedOpenChannel({
  row,
  onArchived,
}: {
  readonly row: ManagedChannelView;
  onArchived(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const { channel, name, kind, formerNames } = row;
  const actions = useChannelSettingsActions(name);
  const visibility = channelVisibilityCopy(kind);
  const [renaming, setRenaming] = useState(false);
  const [confirmingArchive, setConfirmingArchive] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archiveProblem, setArchiveProblem] = useState<string>();
  const guide = channel.guide ?? null;

  const archive = (event: FormEvent): void => {
    event.preventDefault();
    if (archiving) return;
    setArchiving(true);
    setArchiveProblem(undefined);
    api.archiveChannel(channel.id).then(
      () => {
        setArchiving(false);
        setConfirmingArchive(false);
        refresh();
        onArchived();
      },
      (error: unknown) => {
        setArchiving(false);
        setArchiveProblem(messageOf(error));
      },
    );
  };

  return (
    <div className="space-y-4 border-t border-ink-100 bg-ink-50/35 pt-3.5 pr-3.5 pb-4 pl-4 sm:pl-9 dark:border-ink-800/80 dark:bg-ink-900/25">
      {renaming ? (
        <ChannelRename channelName={name} onDone={() => setRenaming(false)} />
      ) : (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-52 space-y-1">
            <p className={NOTE}>{visibility.note}</p>
            {formerNames.length > 0 && (
              <p className={NOTE}>
                Formerly {formerNames.map((old) => `#${old}`).join(", ")} — old links still resolve while open.
              </p>
            )}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setConfirmingArchive(false);
                setRenaming(true);
              }}
              className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            >
              Rename
            </button>
            <button
              type="button"
              aria-expanded={confirmingArchive}
              onClick={() => {
                setArchiveProblem(undefined);
                setConfirmingArchive((open) => !open);
              }}
              className={`${confirmingArchive ? PRESSED_BUTTON : QUIET_BUTTON} px-2.5 py-1 text-xs`}
            >
              Archive
            </button>
            <a href={hashForTarget(`#${name}`)} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
              Open #{name}
            </a>
          </div>
        </div>
      )}

      {confirmingArchive && !renaming && (
        <form
          onSubmit={archive}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !archiving) {
              event.preventDefault();
              setConfirmingArchive(false);
            }
          }}
          className="space-y-2.5 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <p className="text-xs leading-relaxed text-ink-700 dark:text-ink-300">
            Archive <span className="font-semibold">#{name}</span>? It becomes read-only and leaves the channel list,
            active Runs in it and its threads stop, pending wakes are canceled, and the name #{name} is freed. History
            stays readable and can be unarchived later.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={DANGER_BUTTON} disabled={archiving}>
              {archiving ? "Archiving…" : "Archive channel"}
            </button>
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={archiving}
              onClick={() => setConfirmingArchive(false)}
            >
              Cancel
            </button>
          </div>
          {archiveProblem !== undefined && (
            <p role="alert" className={ALERT}>
              {archiveProblem}
            </p>
          )}
        </form>
      )}

      <div className="space-y-1.5 text-sm">
        <span className={LABEL}>Guide</span>
        {guide !== null && (
          <a
            href={hashForDoc(guide.doc)}
            className="flex max-w-md min-w-0 items-center gap-2 rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs transition-colors hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/70"
          >
            <span className={REF}>{guide.doc}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-ink-900 dark:text-ink-100">{guide.title}</span>
            <span className="shrink-0 text-ink-400 tabular-nums">v{guide.version}</span>
          </a>
        )}
        <ChannelGuideControl channel={{ id: channel.id, name }} guide={guide} actions={actions} showOpenLink={false} />
        <p className={NOTE}>An agent's new session here is shown the guide, and later what changed in it.</p>
      </div>

      <ChannelJoinedRoster
        channelId={channel.id}
        channelName={name}
        actions={actions}
      />
    </div>
  );
}

function ExpandedArchivedChannel({
  row,
  onUnarchived,
}: {
  readonly row: ManagedChannelView;
  onUnarchived(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const { channel, name, kind, archivedAt, formerNames } = row;
  const guide = channel.guide ?? null;
  const [busy, setBusy] = useState(false);
  const [renamingRestore, setRenamingRestore] = useState(false);
  const [newName, setNewName] = useState("");
  const [problem, setProblem] = useState<string>();

  const runUnarchive = (chosenName?: string): void => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    api.unarchiveChannel(channel.id, chosenName === undefined ? undefined : { name: chosenName }).then(
      () => {
        setBusy(false);
        setRenamingRestore(false);
        setNewName("");
        refresh();
        onUnarchived();
      },
      (error: unknown) => {
        setBusy(false);
        const text = messageOf(error);
        setProblem(text);
        if (chosenName === undefined) {
          setRenamingRestore(true);
        }
      },
    );
  };

  const submitRenameRestore = (event: FormEvent): void => {
    event.preventDefault();
    const cleaned = newName.trim().replace(/^#/, "");
    if (cleaned === "") return;
    runUnarchive(cleaned);
  };

  return (
    <div className="space-y-3.5 border-t border-ink-100 bg-ink-50/35 pt-3.5 pr-3.5 pb-4 pl-4 sm:pl-9 dark:border-ink-800/80 dark:bg-ink-900/25">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-52 space-y-1">
          <p className={NOTE}>
            Archived {archivedAt === null ? "" : formatTime(archivedAt)}.{" "}
            {kind === "private"
              ? "Only existing channel members can read its history."
              : "Everyone in the workspace can still read its history."}
          </p>
          {formerNames.length > 0 && (
            <p className={NOTE}>Formerly {formerNames.map((old) => `#${old}`).join(", ")}.</p>
          )}
          <p className={NOTE}>
            Unarchiving restores its membership, watching settings, and guide. Unhandled mentions from before archiving
            may wake agents again.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => runUnarchive()}
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
          >
            {busy && !renamingRestore ? "Unarchiving…" : "Unarchive"}
          </button>
          <a href={hashForTarget(channel.id)} className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}>
            Open history
          </a>
        </div>
      </div>

      {renamingRestore && (
        <form
          onSubmit={submitRenameRestore}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !busy) {
              event.preventDefault();
              setRenamingRestore(false);
              setProblem(undefined);
            }
          }}
          className="space-y-2 rounded-lg bg-white p-3 ring-1 ring-ink-200 ring-inset dark:bg-ink-950/70 dark:ring-ink-800"
        >
          <p className="text-xs text-ink-700 dark:text-ink-300">
            Choose a different name to unarchive <span className="font-semibold">#{name}</span> without moving the open
            channel using that name.
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex max-w-full min-w-0 flex-col gap-1">
              <span className={LABEL}>New channel name</span>
              <input
                className={`${FIELD} w-48 max-w-full`}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder={`${name}-archive`}
                pattern={HANDLE_PATTERN.source}
                title={NAME_RULE}
                autoFocus
                required
                disabled={busy}
              />
            </label>
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy || newName.trim() === ""}>
              {busy ? "Unarchiving…" : "Unarchive with new name"}
            </button>
            <button
              type="button"
              className={QUIET_BUTTON}
              disabled={busy}
              onClick={() => {
                setRenamingRestore(false);
                setProblem(undefined);
              }}
            >
              Cancel
            </button>
          </div>
          {problem !== undefined && (
            <p role="alert" className={ALERT}>
              {problem}
            </p>
          )}
        </form>
      )}

      {!renamingRestore && problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}

      {guide !== null && (
        <div className="space-y-1.5 text-sm">
          <span className={LABEL}>Guide (kept for unarchive)</span>
          <a
            href={hashForDoc(guide.doc)}
            className="flex max-w-md min-w-0 items-center gap-2 rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs transition-colors hover:border-ink-300 dark:border-ink-800 dark:bg-ink-950/70"
          >
            <span className={REF}>{guide.doc}</span>
            <span className="min-w-0 flex-1 truncate font-medium text-ink-900 dark:text-ink-100">{guide.title}</span>
            <span className="shrink-0 text-ink-400 tabular-nums">v{guide.version}</span>
          </a>
        </div>
      )}
    </div>
  );
}

function AddChannel({
  agentHandles,
  onDone,
}: {
  readonly agentHandles: readonly string[];
  onDone(): void;
}) {
  const { api } = useSession();
  const refresh = useRefresh();
  const [name, setName] = useState("");
  const [isPrivate, setPrivate] = useState(false);
  const [selectedAgents, setSelectedAgents] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();

  const toggleAgent = (handle: string): void => {
    setSelectedAgents((prev) => {
      const next = new Set(prev);
      if (next.has(handle)) next.delete(handle);
      else next.add(handle);
      return next;
    });
  };

  const onFormKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key === "Escape" && !busy) {
      event.preventDefault();
      onDone();
    }
  };

  const add = (event: FormEvent): void => {
    event.preventDefault();
    setBusy(true);
    setProblem(undefined);
    api
      .createChannel({
        name,
        private: isPrivate,
        ...(selectedAgents.size > 0 ? { members: [...selectedAgents] } : {}),
      })
      .then(
        () => {
          refresh();
          onDone();
        },
        (error: unknown) => {
          setBusy(false);
          setProblem(messageOf(error));
        },
      );
  };

  return (
    <form className={FORM_CARD} onSubmit={add} onKeyDown={onFormKeyDown} aria-label="New channel">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex max-w-full min-w-0 flex-col gap-1">
          <span className={LABEL}>Name</span>
          <input
            className={`${FIELD} w-48 max-w-full`}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="design"
            pattern={HANDLE_PATTERN.source}
            title={NAME_RULE}
            required
            autoFocus
          />
        </label>
        <label className="flex items-center gap-2 pb-1 text-sm">
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-ink-900 dark:accent-ink-100"
            checked={isPrivate}
            onChange={(event) => setPrivate(event.target.checked)}
          />
          Private: seen only by its members
        </label>
      </div>

      {agentHandles.length > 0 && (
        <div>
          <span className={LABEL}>Add agents now (optional)</span>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {agentHandles.map((handle) => {
              const chosen = selectedAgents.has(handle);
              return (
                <button
                  key={handle}
                  type="button"
                  aria-pressed={chosen}
                  onClick={() => toggleAgent(handle)}
                  className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors ${
                    chosen
                      ? "bg-ink-900 text-white dark:bg-ink-100 dark:text-ink-900"
                      : "bg-white text-ink-600 ring-1 ring-ink-200 ring-inset hover:bg-ink-100 hover:text-ink-900 dark:bg-ink-950 dark:text-ink-300 dark:ring-ink-700 dark:hover:bg-ink-800"
                  }`}
                >
                  <span>@{handle}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className={PRIMARY_BUTTON} disabled={busy}>
          {busy ? "Creating…" : "Create channel"}
        </button>
        <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={onDone}>
          Cancel
        </button>
        <p className={NOTE}>You join it as its admin; add or configure watching agents below anytime.</p>
      </div>

      {problem !== undefined && (
        <p role="alert" className={ALERT}>
          {problem}
        </p>
      )}
    </form>
  );
}
