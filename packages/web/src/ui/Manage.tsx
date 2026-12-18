import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  computerFilterValue,
  DEFAULT_AGENT_LIST_FILTER,
  formatManageUsageSummary,
  type AgentListFilter,
} from "../manage/manageView.ts";
import { hashForManageSection, isPlainLeftClick, MANAGE_USAGE_HASH, navigateHash, type ManageSection } from "../routes.ts";
import { metricValue } from "../usage/workspaceUsage.ts";
import { BackLink, HEADER, Icon, PAGE_TITLE } from "./bits.tsx";
import {
  useActors,
  useDisplayTimeZone,
  useManagedAgents,
  useManagedChannels,
  useNow,
  useRefreshWhenLimitsEnd,
  useRunners,
  useRuns,
  useWakes,
  useWorkspaceUsage,
} from "./session.ts";
import { Agents } from "./ManageAgents.tsx";
import { Channels } from "./ManageChannels.tsx";
import { ComputerPane } from "./ComputerPane.tsx";
import { usePane } from "./PaneContext.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { Computers } from "./ManageComputers.tsx";
import { GithubSection } from "./ManageGithub.tsx";
import { useKeepScroll } from "./useKeepScroll.ts";
import { RepeatingWakes } from "./ManageWakes.tsx";

/** Workspace settings: token usage entry, the computers that run agents, the agents, and who is in which channel. */
interface ManageProps {
  readonly pairCode: string | undefined;
  readonly section: ManageSection | undefined;
}

export function Manage({ pairCode, section }: ManageProps) {
  const { open } = usePane();
  const { effective: timeZone } = useDisplayTimeZone();
  const runnersQuery = useRunners({ cachedUsage: true });
  const agentsQuery = useManagedAgents();
  const actorsQuery = useActors();
  const channelsQuery = useManagedChannels();
  const runsQuery = useRuns();
  const wakesQuery = useWakes();
  const usageQuery = useWorkspaceUsage("14d", timeZone);

  const liveRuns = runsQuery.data?.runs;
  const queuedWakes = runsQuery.data?.queued ?? [];
  const limits = runsQuery.data?.limits ?? [];
  useRefreshWhenLimitsEnd(limits);
  const nowMs = useNow(true);

  const [agentFilter, setAgentFilter] = useState<AgentListFilter>(DEFAULT_AGENT_LIST_FILTER);
  const [agentFilterOpen, setAgentFilterOpen] = useState(false);

  const [channelsOpen, setChannelsOpen] = useState(section === "channels");
  const [current, setCurrent] = useState<ManageSection>(section ?? "computers");
  const [repeat, setRepeat] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  // A new pairing link also starts at the top, even if a phone was showing a panel over the list.
  const destination = pairCode === undefined ? `${section}:${repeat}` : `pair:${pairCode}`;
  const lastJump = useRef<string | undefined>(undefined);
  const keepScroll = useKeepScroll(open, destination);
  const usageSummary = useMemo(() => formatManageUsageSummary(usageQuery.data), [usageQuery.data]);

  // A link still jumps when the reader has scrolled away from the section already in the URL.
  function jumpTo(next: ManageSection) {
    if (section === next) setRepeat((value) => value + 1);
    navigateHash(hashForManageSection(next));
  }

  function filterAgentsByComputer(runnerId: string) {
    setAgentFilter({ ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue(runnerId) });
    setAgentFilterOpen(true);
    jumpTo("agents");
  }

  // Leave all sections mounted so switching sections keeps unfinished edits. Wait for the lists above the
  // destination to take up space on first load, then leave the reader in place through live updates.
  const pending = section !== undefined && section !== "computers" && (
    runnersQuery.isPending || agentsQuery.isPending || runsQuery.isPending ||
    (section !== "agents" && (channelsQuery.isPending || actorsQuery.isPending)) ||
    (section === "github" && wakesQuery.isPending)
  );
  useLayoutEffect(() => {
    if (lastJump.current === destination || pending) return;
    // A phone hides the page behind a pane. Apply a new deep link only once its section can scroll.
    if (open && !scroller.current?.getClientRects().length) return;
    lastJump.current = destination;
    if (section === "channels") setChannelsOpen(true);
    if (section === undefined) {
      scroller.current?.scrollTo({ top: 0 });
      return;
    }
    const target = document.getElementById(`manage-${section}`);
    if (!target) return;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }, [section, pending, destination, open]);

  const openChannels = useMemo(
    () => (channelsQuery.data?.channels ?? []).filter((channel) => channel.archived_at == null),
    [channelsQuery.data?.channels],
  );

  return (
    <>
      <div ref={keepScroll} className={`@container min-h-0 min-w-0 flex-col ${sidePaneMainClass(open)}`}>
        <header className={`${HEADER} gap-y-0! py-0!`}>
          <BackLink />
          <h1 className={PAGE_TITLE}>Manage</h1>
          <nav
            aria-label="Manage sections"
            className="order-last flex w-full flex-wrap items-center justify-between gap-x-1 text-[13px] @min-[54rem]:order-none @max-[360px]:text-xs @md:justify-start @md:gap-6 @md:text-sm @min-[54rem]:ml-6 @min-[54rem]:w-auto"
          >
            {SECTIONS.map(([key, label]) => (
              <a
                key={key}
                href={hashForManageSection(key)}
                aria-current={current === key ? "location" : undefined}
                className={`border-b-2 py-2 @min-[54rem]:py-[11px] ${current === key
                  ? "border-sky-700 font-semibold text-ink-950 dark:border-sky-400 dark:text-white"
                  : "border-transparent font-medium text-ink-500 hover:text-ink-900 dark:text-ink-400 dark:hover:text-white"}`}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) return;
                  event.preventDefault();
                  jumpTo(key);
                }}
              >
                {label}
              </a>
            ))}
          </nav>
          <TokenUsageEntry
            summary={usageQuery.isError && !usageQuery.data ? "Unavailable" : usageSummary}
            days={usageQuery.data?.days.map(({ total }) => metricValue(total.tokens, "all").value) ?? []}
          />
        </header>
        {(runsQuery.isError || runnersQuery.isError || agentsQuery.isError) && (
          <p role="status" className="px-3 pt-2 text-xs text-amber-800 dark:text-amber-300">
            {runsQuery.isError && (liveRuns ? "Live activity could not refresh. " : "Live activity is unavailable. ")}
            {runnersQuery.isError && "Computer status is unavailable. "}
            {agentsQuery.isError && "Agent assignments are unavailable."}
          </p>
        )}
        <div
          ref={scroller}
          className="min-h-0 flex-1 overflow-y-auto scroll-pt-3"
          onScroll={(event) => {
            const top = event.currentTarget.getBoundingClientRect().top;
            const first = SECTIONS.findLast(([key]) => {
              const element = document.getElementById(`manage-${key}`);
              return element && element.getBoundingClientRect().top <= top + 24;
            });
            setCurrent(first?.[0] ?? "computers");
          }}
        >
          <div className={`mx-auto h-full w-full max-w-5xl space-y-5 px-3 pt-3 @md:px-5 @md:pt-4 [&>section:focus]:outline-none [&>section:focus>div:first-child_h2]:underline [&>section:focus>div:first-child_h2]:underline-offset-4 ${
            section && section !== "computers" ? "[&>section:last-child]:min-h-full" : ""
          }`}>
            <Computers
              key={pairCode}
              pairCode={pairCode}
              runnersQuery={runnersQuery}
              managedAgents={agentsQuery.data?.agents}
              runs={liveRuns}
              queued={queuedWakes}
              limits={limits}
              nowMs={nowMs}
              onFilterAgentsByComputer={filterAgentsByComputer}
            />

            <Agents
              agentsQuery={agentsQuery}
              actors={actorsQuery.data?.actors ?? []}
              runners={runnersQuery.data?.runners ?? []}
              channels={openChannels}
              runs={liveRuns ?? []}
              queued={queuedWakes}
              limits={limits}
              nowMs={nowMs}
              filter={agentFilter}
              filterOpen={agentFilterOpen}
              onFilterChange={setAgentFilter}
              onFilterOpenChange={setAgentFilterOpen}
            />

            <Channels
              channelsOpen={channelsOpen}
              setChannelsOpen={setChannelsOpen}
              channelsQuery={channelsQuery}
              managedAgents={agentsQuery.data?.agents ?? []}
            />

            <RepeatingWakes query={wakesQuery} nowMs={nowMs} />
            <GithubSection nowMs={nowMs} expanded={section === "github"} />
          </div>
        </div>
      </div>
      {open && (
        <ComputerPane
          runnersQuery={runnersQuery}
          agents={agentsQuery.data?.agents}
          runs={runsQuery.data?.runs}
          queued={queuedWakes}
          limits={limits}
          nowMs={nowMs}
          onFilter={filterAgentsByComputer}
        />
      )}
    </>
  );
}

const SECTIONS = [
  ["computers", "Computers"],
  ["agents", "Agents"],
  ["channels", "Channels"],
  ["repeating-wakes", "Wakes"],
  ["github", "GitHub"],
] as const satisfies readonly [ManageSection, string][];

function TokenUsageEntry({ summary, days }: { readonly summary: string; readonly days: readonly (number | null)[] }) {
  const max = Math.max(0, ...days.map((value) => value ?? 0));
  return (
    <a
      href={MANAGE_USAGE_HASH}
      className="group ml-auto flex min-h-11 min-w-0 max-w-[65%] items-center gap-1.5 text-xs @min-[54rem]:max-w-[36%]"
    >
      <span className="flex min-w-0 flex-wrap items-baseline justify-end gap-x-1.5">
        <span className="font-medium text-ink-900 group-hover:underline dark:text-ink-100">Token usage</span>
        <span aria-hidden="true" className="text-ink-300 @max-[350px]:hidden dark:text-ink-600">
          ·
        </span>
        <span className="text-xs text-ink-500 tabular-nums dark:text-ink-400">{summary}</span>
      </span>
      {max > 0 && !days.includes(null) && (
        <span aria-hidden="true" className="hidden h-4 w-20 shrink-0 items-end gap-0.5 @md:flex">
          {days.map((value, index) => (
            <span key={index} className="flex-1 rounded-t-xs bg-sky-700 dark:bg-sky-500" style={{ height: `${(value ?? 0) / max * 100}%` }} />
          ))}
        </span>
      )}
      <Icon
        name="next"
        className="size-4 shrink-0 text-ink-400 transition-transform group-hover:translate-x-0.5 group-hover:text-ink-600 dark:text-ink-500 dark:group-hover:text-ink-300"
      />
    </a>
  );
}
