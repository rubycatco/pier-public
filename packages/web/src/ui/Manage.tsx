import { useLayoutEffect, useMemo, useRef, useState } from "react";

import { BackLink, PAGE_TITLE, tabClass } from "@pier/design/bits";

import {
  computerFilterValue,
  DEFAULT_AGENT_LIST_FILTER,
  type AgentListFilter,
} from "../manage/manageView.ts";
import { hashForManageSection, isPlainLeftClick, navigateHash, type ManageSection, type Place } from "../routes.ts";
import { TO_CHANNELS } from "./ReturningBackLink.tsx";
import { PageHeader } from "./PageSky.tsx";
import {
  useActors,
  useManagedAgents,
  useManagedChannels,
  useNow,
  useRunners,
  useRuns,
} from "./session.ts";
import { useRefreshWhenAccountsReturn, useRefreshWhenLimitsEnd } from "./useRefreshWhenBack.ts";
import { Agents } from "./ManageAgents.tsx";
import { Channels } from "./ManageChannels.tsx";
import { ComputerPane } from "./ComputerPane.tsx";
import { usePane } from "./PaneContext.ts";
import { sidePaneMainClass } from "./SidePane.tsx";
import { Computers } from "./ManageComputers.tsx";
import { GithubSection } from "./ManageGithub.tsx";
import { useKeepScroll } from "./useKeepScroll.ts";

/** Share live activity, the detail pane and the agent filter across Computers and Manage. */
function useManagement(section: ManageSection | undefined) {
  const runnersQuery = useRunners({ cachedUsage: true });
  const agentsQuery = useManagedAgents();
  const runsQuery = useRuns();
  const liveRuns = runsQuery.data?.runs;
  const queuedWakes = runsQuery.data?.queued ?? [];
  const limits = runsQuery.data?.limits ?? [];
  useRefreshWhenLimitsEnd(limits);
  useRefreshWhenAccountsReturn(agentsQuery.data?.agents ?? []);
  const nowMs = useNow(true);
  const [agentFilter, setAgentFilter] = useState<AgentListFilter>(DEFAULT_AGENT_LIST_FILTER);
  const [agentFilterOpen, setAgentFilterOpen] = useState(false);
  const [repeat, setRepeat] = useState(0);

  // A link still jumps when the reader has scrolled away from the section already in the URL.
  function jumpTo(next: ManageSection) {
    if ((section ?? "agents") === next) setRepeat((value) => value + 1);
    navigateHash(hashForManageSection(next));
  }

  function filterAgentsByComputer(runnerId: string) {
    setAgentFilter({ ...DEFAULT_AGENT_LIST_FILTER, computer: computerFilterValue(runnerId) });
    setAgentFilterOpen(true);
    jumpTo("agents");
  }

  const notice = (runsQuery.isError || runnersQuery.isError || agentsQuery.isError) && (
    <p role="status" className="px-3 pt-2 text-xs text-amber-800 dark:text-amber-300">
      {runsQuery.isError && (liveRuns ? "Live activity could not refresh. " : "Live activity is unavailable. ")}
      {runnersQuery.isError && "Computer status is unavailable. "}
      {agentsQuery.isError && "Agent assignments are unavailable."}
    </p>
  );

  return {
    work: { runnersQuery, agents: agentsQuery.data?.agents, runs: liveRuns, queued: queuedWakes, limits, nowMs },
    filterAgentsByComputer,
    notice,
    section, repeat, jumpTo, agentsQuery, runsPending: runsQuery.isPending,
    agentFilter, setAgentFilter, agentFilterOpen, setAgentFilterOpen,
  };
}

export function ManagementPages({ place }: { readonly place: Extract<Place, { kind: "manage" | "computers" }> }) {
  const { open } = usePane();
  const state = useManagement(place.kind === "manage" ? place.section : undefined);
  const { work, filterAgentsByComputer, notice } = state;
  return (
    <>
      {place.kind === "computers" ? (
        <Computers key={place.pairCode} pairCode={place.pairCode} {...work} notice={notice} onFilterAgentsByComputer={filterAgentsByComputer} />
      ) : (
        <Manage {...state} />
      )}
      {open && <ComputerPane {...work} onFilter={filterAgentsByComputer} />}
    </>
  );
}

function Manage({
  section, repeat, jumpTo, agentsQuery, runsPending, agentFilter, setAgentFilter, agentFilterOpen, setAgentFilterOpen,
  work: { runnersQuery, runs: liveRuns, queued: queuedWakes, limits, nowMs }, notice,
}: ReturnType<typeof useManagement>) {
  const { open } = usePane();
  const actorsQuery = useActors();
  const channelsQuery = useManagedChannels();
  const [channelsOpen, setChannelsOpen] = useState(section === "channels");
  const [current, setCurrent] = useState<ManageSection>(section ?? "agents");
  const scroller = useRef<HTMLDivElement>(null);
  // A pane opened on the default page names Agents explicitly. Keep the list at the row that opened it.
  const destination = `${section ?? "agents"}:${repeat}`;
  const lastJump = useRef<string | undefined>(undefined);
  const keepScroll = useKeepScroll(open, destination);

  // Leave all sections mounted so switching sections keeps unfinished edits. Wait for the lists above the
  // destination to take up space on first load, then leave the reader in place through live updates.
  const pending = section !== undefined && section !== "agents" && (
    runnersQuery.isPending || agentsQuery.isPending || runsPending ||
    channelsQuery.isPending || actorsQuery.isPending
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
    <div ref={keepScroll} className={`@container min-h-0 min-w-0 flex-col ${sidePaneMainClass(open)}`}>
      <PageHeader className="gap-y-0! py-0!">
        <div className="flex min-h-11 items-center gap-2">
          <BackLink {...TO_CHANNELS} />
          <h1 className={PAGE_TITLE}>Manage</h1>
        </div>
        <nav
          aria-label="Manage sections"
          className="order-last flex w-full flex-wrap items-center justify-between gap-x-1 text-[13px] sm:order-none @max-[360px]:text-xs @md:justify-start @md:gap-6 @md:text-sm sm:ml-6 sm:w-auto sm:self-stretch"
        >
          {SECTIONS.map(([key, label]) => (
            <a
              key={key}
              href={hashForManageSection(key)}
              aria-current={current === key ? "location" : undefined}
              className={`${tabClass(current === key)} sm:self-stretch`}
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
      </PageHeader>
      {notice}
      <div
        ref={scroller}
        className="min-h-0 flex-1 overflow-y-auto scroll-pt-3"
        onScroll={(event) => {
          const top = event.currentTarget.getBoundingClientRect().top;
          const first = SECTIONS.findLast(([key]) => {
            const element = document.getElementById(`manage-${key}`);
            return element && element.getBoundingClientRect().top <= top + 24;
          });
          setCurrent(first?.[0] ?? "agents");
        }}
      >
        <div className={`mx-auto h-full w-full max-w-5xl space-y-5 px-3 pt-3 @md:px-5 @md:pt-4 [&>section:focus]:outline-none [&>section:focus>div:first-child_h2]:underline [&>section:focus>div:first-child_h2]:underline-offset-4 ${
          section && section !== "agents" ? "[&>section:last-child]:min-h-full" : ""
        }`}>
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

          <GithubSection nowMs={nowMs} expanded={section === "github"} />
        </div>
      </div>
    </div>
  );
}

const SECTIONS = [
  ["agents", "Agents"],
  ["channels", "Channels"],
  ["github", "GitHub"],
] as const satisfies readonly [ManageSection, string][];
