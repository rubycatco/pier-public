import { memo, useMemo, useRef, useState } from "react";

import { COLLAB_KINDS, type CollabEdgeDto, type CollabKind, type CollabResponse } from "@pier/shared/protocol";

import { exactCount } from "../agents/agentDetails.ts";
import {
  COLLAB_PERIODS,
  dealingsOf,
  describeCounts,
  interactionCounts,
  PERIOD_LABEL,
  sinceOf,
  totalOf,
  type CollabPeriod,
  type Partner,
} from "../collab/graph.ts";
import { ageOf, direction, duration, network, sameEdge, type Network, type Selected } from "../collab/network.ts";
import { BOARD_HASH, hashForCollab, hashForTarget, navigateHash } from "../routes.ts";
import { formatSpan } from "../tasks/span.ts";
import { ALERT, Avatar, BackLink, Icon, formatTime, HEADER, LINK, QUIET_BUTTON, PAGE_TITLE } from "./bits.tsx";
import { CollabItemList } from "./CollabItems.tsx";
import { CollabMap, RED, TEAL, type Participant } from "./CollabMap.tsx";
import { Segmented } from "./Segmented.tsx";
import { messageOf, useActors, useCollab, useDisplayTimeZone, useSession } from "./session.ts";

// The same avatars may occur on hundreds of lines. Moving across arrows only changes the highlight.
const Portrait = memo(Avatar);

const PANEL = "min-w-0 rounded-xl border border-ink-200 bg-white shadow-xs dark:border-ink-800 dark:bg-ink-950";
const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const KIND_NAME: Record<CollabKind, string> = { mention: "mentions", dm: "DMs", task: "Tasks", ask: "asks" };
const SECTION_TITLE = "text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400";
const ROW_BUTTON =
  "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm pointer-coarse:min-h-11 hover:bg-ink-50 focus-visible:bg-ink-50 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60";

export function Collab({ period }: { readonly period: CollabPeriod }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const [asOf, setAsOf] = useState(() => Date.now());
  const since = useMemo(() => sinceOf(period, new Date(asOf), timeZone).toISOString(), [period, asOf, timeZone]);
  const collab = useCollab(since, asOf);
  const [choice, setChoice] = useState<Selected>();
  const [hovered, setHovered] = useState<Selected>();
  const data = collab.data;
  const { me } = useSession();
  const roster = useActors().data?.actors;
  const net = useMemo(() => data && network(data, me.handle), [data, me.handle]);
  const people = useMemo(() => {
    const byName = new Map(roster?.map((actor) => [actor.handle, actor]));
    return new Map(data?.actors.map((actor) => {
      const info = byName.get(actor.handle);
      return [actor.handle, { ...actor, seed: info?.avatar_seed, runtime: info?.runtime }];
    }));
  }, [data, roster]);
  const selected = choice?.kind === "actor"
    ? data?.actors.some(({ handle }) => handle === choice.handle) ? choice : undefined
    : data?.edges.some((edge) => sameEdge(choice, edge)) ? choice : undefined;
  const detail = useRef<HTMLElement>(null);
  const select = (next: Selected | undefined): void => {
    setHovered(undefined);
    setChoice(next);
    // A line deep in the list may be below the fold when the shorter detail replaces it.
    requestAnimationFrame(() => {
      const panel = detail.current;
      if (!panel) return;
      panel.focus({ preventScroll: true });
      const top = next ? panel.querySelector("h2") : panel.parentElement;
      top?.scrollIntoView({ block: next ? "nearest" : "start" });
    });
  };

  return (
    <>
      <header className={HEADER}>
        <BackLink href={BOARD_HASH} label="Back to the Board" always />
        <h1 className={PAGE_TITLE}>Collab</h1>
        <Segmented
          label="Period"
          options={COLLAB_PERIODS}
          labels={PERIOD_LABEL}
          value={period}
          onChange={(each) => {
            setAsOf(Date.now());
            setHovered(undefined);
            navigateHash(hashForCollab(each), "replace");
          }}
        />
        <div className="ml-auto flex items-center gap-2 text-xs text-ink-500 dark:text-ink-400">
          {data !== undefined && <span className="max-sm:hidden">as of {formatTime(data.until, new Date(), timeZone)}</span>}
          <button type="button" className={`${QUIET_BUTTON} text-xs max-[360px]:px-1`} disabled={collab.isFetching} onClick={() => setAsOf(Date.now())}>
            {collab.isFetching ? "Loading…" : "Refresh"}
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {data === undefined ? (
          collab.error === null ? (
            <p className="p-4 text-sm text-ink-500">Loading…</p>
          ) : (
            <p role="alert" className={`p-4 ${ALERT}`}>
              {messageOf(collab.error)}
            </p>
          )
        ) : !net || data.edges.length === 0 ? (
          <div className={`mx-auto mt-6 w-[calc(100%-1.5rem)] max-w-md p-6 text-center ${PANEL}`}>
            <h2 className="text-sm font-semibold">No visible interactions</h2>
            <p className={`mt-1 ${NOTE}`}>No mentions, direct messages, Task assignments or questions were visible in this period.</p>
          </div>
        ) : (
          <div className="@container mx-auto w-full max-w-[1220px] px-2.5 py-3 sm:px-4 sm:py-4">
            <Overview data={data} />
            <div className={`${PANEL} grid items-start @min-[880px]:grid-cols-[minmax(0,2fr)_minmax(20rem,1fr)]`}>
              <CollabMap data={data} people={people} net={net} selected={selected} hovered={hovered} onSelect={select} onHover={setHovered} />
              <aside ref={detail} tabIndex={-1} className="min-w-0 self-stretch overflow-clip border-ink-200 outline-none @max-[880px]:border-t @min-[880px]:border-s dark:border-ink-800">
                {selected?.kind === "edge" ? (
                  <EdgeDetail data={data} from={selected.from} to={selected.to} onClose={() => select(undefined)} onSelect={select} />
                ) : selected?.kind === "actor" ? (
                  <ActorDetail data={data} handle={selected.handle} onClose={() => select(undefined)} onSelect={select} />
                ) : (
                  <>
                    <Highlights data={data} net={net} onSelect={select} />
                    <EdgeList edges={data.edges} people={people} hovered={hovered} onSelect={select} onHover={setHovered} />
                  </>
                )}
              </aside>
            </div>
            <p className={`mt-3 ${NOTE}`}>
              Each recipient counts once per message. DMs exclude mentions. Tasks include assignments and reassignments. Asks include reviews and approval requests.
            </p>
          </div>
        )}
      </div>
    </>
  );
}

function Overview({ data }: { readonly data: CollabResponse }) {
  const counts = useMemo(() => interactionCounts(data.edges), [data]);
  const total = totalOf(counts);
  const { effective: timeZone } = useDisplayTimeZone();
  return (
    <section aria-label="Interactions by kind" className="flex flex-wrap items-baseline gap-x-6 gap-y-1 px-1 pb-3 sm:pb-4">
      <h2 className="text-sm font-semibold">
        <span className="text-xl font-bold tracking-tight tabular-nums">{exactCount(total)}</span> {total === 1 ? "interaction" : "interactions"}
      </h2>
      <span className={`ml-auto sm:hidden ${NOTE}`}>as of {formatTime(data.until, new Date(), timeZone)}</span>
      <dl className="flex flex-1 basis-full flex-wrap justify-between gap-1 text-xs sm:basis-auto sm:justify-start sm:gap-x-5 sm:text-[13px]">
        {COLLAB_KINDS.map((kind) => (
          <div key={kind} className="flex flex-row-reverse gap-1">
            <dt className="text-ink-600 dark:text-ink-300">{KIND_NAME[kind]}</dt>
            <dd className="font-semibold tabular-nums">{exactCount(counts[kind])}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const FACT = "flex w-full items-start gap-2 rounded-lg p-2 text-left text-sm hover:bg-ink-50 dark:hover:bg-ink-900";
function Highlights({ data, net, onSelect }: {
  readonly data: CollabResponse;
  readonly net: Network;
  onSelect(selected: Selected): void;
}) {
  const { reply, waiting } = net;
  if (!waiting.length && !reply) return null;
  return (
    <div className="border-b border-ink-100 p-2 sm:p-3 dark:border-ink-800">
      {waiting.slice(0, 2).map((wait) => {
        const fact = (
          <>
            <Icon name="clock" className={`mt-0.5 size-4 ${RED}`} />
            <span className="min-w-0 flex-1 wrap-anywhere">
              <b>{wait.count} {wait.count === 1 ? "Task is" : "Tasks are"} waiting on @{wait.handle}.</b>
              {wait.oldest && <span className={`mt-0.5 block ${NOTE}`}>
                <b className={RED}>{wait.oldest.task}</b> has waited {wait.count > 1 ? "longest at " : ""}{ageOf(wait, data.until)}.
              </span>}
            </span>
            <Icon name="next" className="size-4 self-center text-ink-400" />
          </>
        );
        return wait.oldest ? (
          <a key={wait.handle} className={FACT} href={hashForTarget(wait.oldest.task)}>{fact}</a>
        ) : (
          <button key={wait.handle} type="button" className={FACT} onClick={() => onSelect({ kind: "actor", handle: wait.handle })}>{fact}</button>
        );
      })}
      {reply?.replies && (
        <button type="button" className={FACT} onClick={() => onSelect(direction(reply))}>
          <Icon name="backlink" className={`mt-0.5 size-4 ${TEAL}`} />
          <span className="min-w-0 flex-1 wrap-anywhere">
            <b>@{reply.to} replied to {reply.replies.count} {reply.replies.count === 1 ? "ask" : "asks"} from @{reply.from}.</b>
            <span className={`mt-0.5 block ${NOTE}`}>The median response time was <b className={TEAL}>{duration(reply.replies.median_ms)}</b>.</span>
          </span>
          <Icon name="next" className="size-4 self-center text-ink-400" />
        </button>
      )}
      <p className={`px-2 pt-1 ${NOTE}`}>Only asks made in this period count. Replies include approval decisions.</p>
    </div>
  );
}

function EdgeList({
  edges, people, hovered, onSelect, onHover,
}: {
  readonly edges: readonly CollabEdgeDto[];
  readonly people: ReadonlyMap<string, Participant>;
  readonly hovered: Selected | undefined;
  onSelect(selected: Selected): void;
  onHover(hovered: Selected | undefined): void;
}) {
  const max = edges[0] ? totalOf(edges[0]) : 1;
  function end(handle: string) {
    const actor = people.get(handle)!;
    return (
      <span className="flex min-w-0 items-center gap-1.5">
        <Portrait handle={handle} agent={actor.kind === "agent"} seed={actor.seed} size="tiny" />
        <span className="min-w-0 wrap-anywhere">@{handle}</span>
      </span>
    );
  }
  return (
    <section aria-label="Lines, the busiest first">
      <h2 className="flex scroll-my-10 items-baseline justify-between gap-2 px-3 py-3 text-sm font-semibold sm:px-4">
        Busiest connections <span className={`font-normal ${NOTE}`}>{exactCount(edges.length)} {edges.length === 1 ? "direction" : "directions"}</span>
      </h2>
      <ol className="divide-y divide-ink-100 border-t border-ink-100 dark:divide-ink-800 dark:border-ink-800">
        {edges.map((edge) => {
          const target = direction(edge);
          return (
            <li key={`${edge.from} ${edge.to}`}>
              <button
                type="button"
                className={`block w-full px-3 py-3 text-left tabular-nums -outline-offset-2 sm:px-4 ${
                  sameEdge(hovered, edge) ? "bg-purple-50 dark:bg-purple-950/40" : "hover:bg-ink-50 dark:hover:bg-ink-900"
                }`}
                onClick={() => onSelect(target)}
                onPointerEnter={(event) => { if (event.pointerType !== "touch") onHover(target); }}
                onPointerLeave={() => onHover(undefined)}
                onFocus={() => onHover(target)}
                onBlur={() => onHover(undefined)}
              >
                <span className="flex items-center gap-1.5 text-sm font-semibold">
                  {end(edge.from)} <span className={NOTE}>→</span> {end(edge.to)}
                  <span className="ml-auto text-base font-bold">{exactCount(totalOf(edge))}</span>
                </span>
                <span aria-hidden="true" className="my-1.5 block h-1 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800">
                  <span className="block h-full rounded-full bg-working/80 dark:bg-purple-300" style={{ width: `${totalOf(edge) / max * 100}%` }} />
                </span>
                <span className={`flex flex-wrap items-center gap-x-2 gap-y-1 ${NOTE}`}>
                  {describeCounts(edge)}
                  {edge.ask_open > 0 ? (
                    <span className={`ml-auto flex items-center gap-1 font-semibold ${RED}`}><Icon name="clock" className="size-3.5" />{edge.ask_open} waiting</span>
                  ) : edge.replies && (
                    <span className={`ml-auto flex items-center gap-1 font-semibold ${TEAL}`}><Icon name="backlink" className="size-3.5" />{duration(edge.replies.median_ms)} median</span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function DetailHeader({ title, subtitle, onClose }: { readonly title: string; readonly subtitle: string; readonly onClose: () => void }) {
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1 wrap-anywhere">
        <h2 className="scroll-my-16 text-base font-semibold text-ink-900 dark:text-ink-50">{title}</h2>
        <p className="text-xs text-ink-500 dark:text-ink-400">{subtitle}</p>
      </div>
      <button type="button" className={`${QUIET_BUTTON} shrink-0 text-xs`} onClick={onClose}>
        All lines
      </button>
    </div>
  );
}

function EdgeDetail({
  data,
  from,
  to,
  onClose,
  onSelect,
}: {
  readonly data: CollabResponse;
  readonly from: string;
  readonly to: string;
  readonly onClose: () => void;
  readonly onSelect: (selected: Selected) => void;
}) {
  const edge = data.edges.find((each) => each.from === from && each.to === to);
  const back = data.edges.find((each) => each.from === to && each.to === from);
  return (
    <section className="p-4" aria-label={`@${from} → @${to}`}>
      <DetailHeader
        title={`@${from} → @${to} · ${exactCount(edge ? totalOf(edge) : 0)}`}
        subtitle={
          edge === undefined
            ? "Nothing in this period."
            : `${describeCounts(edge)}${edge.ask > 0 ? ` · total wait ${duration(edge.ask_waited_ms)}` : ""}`
        }
        onClose={onClose}
      />
      {edge?.oldest_open_ask && (
        <a className={`mt-2 block text-xs font-semibold ${RED}`} href={hashForTarget(edge.oldest_open_ask.task)}>
          {edge.ask_open} still waiting · {edge.oldest_open_ask.task} has waited {duration(Date.parse(data.until) - Date.parse(edge.oldest_open_ask.at))}.
        </a>
      )}
      {edge?.replies && (
        <p className={`mt-1 text-xs font-semibold ${TEAL}`}>
          {edge.replies.count} {edge.replies.count === 1 ? "reply" : "replies"} · {duration(edge.replies.median_ms)} median
        </p>
      )}
      <p className="mt-1 text-xs">
        {back !== undefined && (
          <button type="button" className={LINK} onClick={() => onSelect({ kind: "edge", from: to, to: from })}>
            The other way · {totalOf(back)}
          </button>
        )}
      </p>
      <CollabItemList since={data.since} until={data.until} from={from} to={to} />
    </section>
  );
}

function PartnerList({
  title,
  incoming,
  max,
  partners,
  edgeOf,
  onSelect,
}: {
  readonly title: string;
  readonly incoming?: boolean;
  readonly max: number;
  readonly partners: readonly Partner[];
  readonly edgeOf: (partner: string) => Selected;
  readonly onSelect: (selected: Selected) => void;
}) {
  if (partners.length === 0) return null;
  return (
    <div className="mt-3">
      <h3 className={SECTION_TITLE}>{title}</h3>
      <ul className="mt-1">
        {partners.map((partner) => (
          <li key={partner.handle}>
            <button type="button" className={ROW_BUTTON} onClick={() => onSelect(edgeOf(partner.handle))}>
              <span className="min-w-0 flex-1 wrap-anywhere">@{partner.handle}</span>
              <span aria-hidden="true" className="h-1.5 w-1/3 overflow-hidden rounded-sm bg-ink-100 dark:bg-ink-800">
                <span className={`block h-full rounded-sm ${incoming ? "bg-teal-500 dark:bg-teal-400" : "bg-sky-700 dark:bg-sky-500"}`} style={{ width: `${partner.total / max * 100}%` }} />
              </span>
              <span className="min-w-8 shrink-0 text-right font-semibold tabular-nums">{exactCount(partner.total)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ActorDetail({
  data,
  handle,
  onClose,
  onSelect,
}: {
  readonly data: CollabResponse;
  readonly handle: string;
  readonly onClose: () => void;
  readonly onSelect: (selected: Selected) => void;
}) {
  const actor = data.actors.find((each) => each.handle === handle);
  const dealings = dealingsOf(handle, data.edges);
  const max = Math.max(1, dealings.reached[0]?.total ?? 0, dealings.reachedBy[0]?.total ?? 0);
  return (
    <section className="p-4" aria-label={`Dealings of @${handle}`}>
      <DetailHeader title={`@${handle}`} subtitle={actor?.display_name ?? ""} onClose={onClose} />
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="font-medium text-sky-700 dark:text-sky-400">Sent · {exactCount(totalOf(dealings.out))}</dt>
        <dd>{describeCounts(dealings.out)}</dd>
        <dt className="font-medium text-teal-700 dark:text-teal-400">Received · {exactCount(totalOf(dealings.in))}</dt>
        <dd>{describeCounts(dealings.in)}</dd>
        <dt className="text-ink-500 dark:text-ink-400">Waited on others</dt>
        <dd>{formatSpan(dealings.waitedOnOthers)}</dd>
        <dt className="text-ink-500 dark:text-ink-400">Others waited on them</dt>
        <dd>
          {formatSpan(dealings.othersWaited)}
          {dealings.stillWaiting > 0 && ` · ${dealings.stillWaiting} still waiting`}
        </dd>
      </dl>
      <PartnerList
        title="Outgoing"
        max={max}
        partners={dealings.reached}
        edgeOf={(partner) => ({ kind: "edge", from: handle, to: partner })}
        onSelect={onSelect}
      />
      <PartnerList
        title="Incoming"
        incoming
        max={max}
        partners={dealings.reachedBy}
        edgeOf={(partner) => ({ kind: "edge", from: partner, to: handle })}
        onSelect={onSelect}
      />
    </section>
  );
}
