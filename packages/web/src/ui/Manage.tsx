import { Popover } from "@base-ui/react/popover";
import { useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { isImeComposing } from "../keyboard.ts";
import {
  computerFilterValue,
  DEFAULT_AGENT_LIST_FILTER,
  formatManageUsageSummary,
  type AgentListFilter,
} from "../manage/manageView.ts";
import { repeatingWakes, thenEvery } from "../runs/wakesSummary.ts";
import { hashForConversation, hashForTarget, MANAGE_USAGE_HASH } from "../routes.ts";
import { filterTimeZoneOptions, listTimeZoneOptions, type TimeZoneOption } from "../time.ts";
import {
  BackLink,
  FIELD,
  formatTime,
  HEADER,
  Icon,
  ICON_BUTTON_SM,
  LINK,
} from "./bits.tsx";
import { MENU_ITEM, POP, SURFACE } from "./kit.tsx";
import { StopButton } from "./StopButton.tsx";
import {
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
import { Agents } from "./ManageAgents.tsx";
import { Channels } from "./ManageChannels.tsx";
import { Computers } from "./ManageComputers.tsx";
import { NOTE, SearchIcon, SectionHead } from "./ManageShared.tsx";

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
