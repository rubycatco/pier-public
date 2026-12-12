import { useMemo, useState } from "react";

import type { CollabEdgeDto, CollabItemDto, CollabKind, CollabResponse } from "@pier/shared/protocol";

import {
  COLLAB_PERIODS,
  dealingsOf,
  describeCounts,
  layout,
  MAP_SIZE,
  PERIOD_LABEL,
  sinceOf,
  totalOf,
  type CollabPeriod,
  type Partner,
} from "../collab/graph.ts";
import { withMessage } from "../routeHash.ts";
import { BOARD_HASH, hashForCollab, hashForTarget, hashForTaskView, navigateHash } from "../routes.ts";
import { formatSpan } from "../tasks/flow.ts";
import { ALERT, BackLink, CHIP, formatTime, HEADER, LINK, PRESSED_BUTTON, QUIET_BUTTON, TONE } from "./bits.tsx";
import { messageOf, useCollab, useCollabItems, useDisplayTimeZone } from "./session.ts";

type Selected = { readonly kind: "edge"; readonly from: string; readonly to: string } | { readonly kind: "actor"; readonly handle: string };

const KIND_LABEL: Record<CollabKind, string> = { mention: "@", dm: "DM", task: "Task", ask: "Ask" };
const KIND_TONE: Record<CollabKind, string> = { mention: TONE.neutral, dm: TONE.neutral, task: TONE.sea, ask: TONE.amber };
const SECTION_TITLE = "text-xs font-semibold tracking-wide text-ink-500 uppercase dark:text-ink-400";
const ROW_BUTTON =
  "flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-ink-50 focus-visible:bg-ink-50 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60";

const sameEdge = (selected: Selected | undefined, edge: Pick<CollabEdgeDto, "from" | "to">): boolean =>
  selected?.kind === "edge" && selected.from === edge.from && selected.to === edge.to;

/**
 * Who reached whom (T-251): a ring of everyone who reached or was reached in the period, a line for each
 * direction as thick as how often, and the lines listed. Choosing a line lists each time, and choosing someone
 * shows their dealings.
 */
export function Collab({ period }: { readonly period: CollabPeriod }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const [asOf, setAsOf] = useState(() => Date.now());
  const since = useMemo(() => sinceOf(period, new Date(asOf), timeZone).toISOString(), [period, asOf, timeZone]);
  const collab = useCollab(since, asOf);
  const [selected, setSelected] = useState<Selected>();
  const [hovered, setHovered] = useState<Selected>();
  const data = collab.data;

  return (
    <>
      <header className={HEADER}>
        <BackLink href={BOARD_HASH} label="Back to the Board" always />
        <h1 className="text-[15px] font-semibold">Collab</h1>
        <div role="group" aria-label="Period" className="flex items-center gap-1">
          {COLLAB_PERIODS.map((each) => (
            <button
              key={each}
              type="button"
              aria-pressed={period === each}
              onClick={() => {
                setAsOf(Date.now());
                navigateHash(hashForCollab(each), "replace");
              }}
              className={`${period === each ? PRESSED_BUTTON : QUIET_BUTTON} px-2 py-0.5 text-xs`}
            >
              {PERIOD_LABEL[each]}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-2 text-xs text-ink-500 dark:text-ink-400">
          {data !== undefined && <span>as of {formatTime(data.until, new Date(), timeZone)}</span>}
          <button type="button" className={`${QUIET_BUTTON} text-xs`} disabled={collab.isFetching} onClick={() => setAsOf(Date.now())}>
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
        ) : data.edges.length === 0 ? (
          <p className="p-4 text-sm text-ink-500 dark:text-ink-400">Nobody reached anyone in this period, as far as you can see.</p>
        ) : (
          <div className="mx-auto grid w-full max-w-6xl gap-4 px-3 py-3.5 sm:px-5 lg:grid-cols-[minmax(0,1fr)_24rem]">
            <figure className="min-w-0">
              <CollabMap data={data} selected={selected} hovered={hovered} onSelect={setSelected} onHover={setHovered} />
              <figcaption className="mt-1 text-center text-xs text-ink-500 dark:text-ink-400">
                A circle grows with how often others reached them; a line, with how often one reached the other: @ mentions, direct
                messages, Tasks made for or given to them, and questions asked of them (reviews too).
              </figcaption>
            </figure>
            <aside className="min-w-0">
              {selected?.kind === "edge" ? (
                <EdgeDetail data={data} from={selected.from} to={selected.to} onClose={() => setSelected(undefined)} onSelect={setSelected} />
              ) : selected?.kind === "actor" ? (
                <ActorDetail data={data} handle={selected.handle} onClose={() => setSelected(undefined)} onSelect={setSelected} />
              ) : (
                <EdgeList edges={data.edges} onSelect={setSelected} onHover={setHovered} />
              )}
            </aside>
          </div>
        )}
      </div>
    </>
  );
}

function CollabMap({
  data,
  selected,
  hovered,
  onSelect,
  onHover,
}: {
  readonly data: CollabResponse;
  readonly selected: Selected | undefined;
  readonly hovered: Selected | undefined;
  readonly onSelect: (selected: Selected) => void;
  readonly onHover: (hovered: Selected | undefined) => void;
}) {
  const { nodes, paths } = useMemo(() => layout(data.actors, data.edges), [data]);
  const focus = hovered ?? selected;
  const lit = (edge: CollabEdgeDto): boolean =>
    focus === undefined || (focus.kind === "edge" ? sameEdge(focus, edge) : edge.from === focus.handle || edge.to === focus.handle);
  const center = MAP_SIZE / 2;
  return (
    <svg
      viewBox={`-110 -30 ${MAP_SIZE + 220} ${MAP_SIZE + 60}`}
      role="img"
      aria-label={`Who reached whom: ${data.edges.length} lines between ${data.actors.length}. The list beside it says the same.`}
      className="mx-auto block w-full max-w-[640px] touch-manipulation select-none"
    >
      {paths.map((path) => {
        const on = lit(path.edge);
        const chosen = sameEdge(selected, path.edge);
        const tone = chosen ? "text-amber-500" : on && focus !== undefined ? "text-sky-600 dark:text-sky-400" : "text-ink-400 dark:text-ink-500";
        const edge: Selected = { kind: "edge", from: path.edge.from, to: path.edge.to };
        return (
          <g
            key={`${path.edge.from} ${path.edge.to}`}
            data-collab-edge={`${path.edge.from}>${path.edge.to}`}
            className={`cursor-pointer ${tone}`}
            opacity={on ? 1 : 0.15}
            onClick={() => onSelect(edge)}
            onPointerEnter={() => onHover(edge)}
            onPointerLeave={() => onHover(undefined)}
          >
            <title>{`@${path.edge.from} → @${path.edge.to}: ${describeCounts(path.edge)}`}</title>
            {/* A wider, unseen line to point at. */}
            <path d={path.d} fill="none" stroke="transparent" strokeWidth={Math.max(14, path.width + 8)} />
            <path d={path.d} fill="none" stroke="currentColor" strokeWidth={path.width} strokeLinecap="round" opacity={0.75} />
            <polygon points={path.head} fill="currentColor" />
            {(chosen || sameEdge(hovered, path.edge)) && (
              <text x={path.labelX} y={path.labelY} textAnchor="middle" dominantBaseline="central" className="fill-ink-900 stroke-white text-[13px] font-semibold dark:fill-ink-50 dark:stroke-ink-950" paintOrder="stroke" strokeWidth={4}>
                {path.total}
              </text>
            )}
          </g>
        );
      })}
      {nodes.map((node) => {
        const chosen = selected?.kind === "actor" && selected.handle === node.actor.handle;
        const outward = Math.atan2(node.y - center, node.x - center);
        const lx = node.x + Math.cos(outward) * (node.r + 8);
        const ly = node.y + Math.sin(outward) * (node.r + 8);
        const anchor = Math.abs(Math.cos(outward)) < 0.3 ? "middle" : Math.cos(outward) > 0 ? "start" : "end";
        const actor: Selected = { kind: "actor", handle: node.actor.handle };
        return (
          <g
            key={node.actor.handle}
            data-collab-actor={node.actor.handle}
            className="cursor-pointer"
            onClick={() => onSelect(actor)}
            onPointerEnter={() => onHover(actor)}
            onPointerLeave={() => onHover(undefined)}
          >
            <title>{`@${node.actor.handle}: reached ${node.received} ${node.received === 1 ? "time" : "times"}`}</title>
            <circle
              cx={node.x}
              cy={node.y}
              r={node.r}
              className={
                node.actor.kind === "human"
                  ? "fill-amber-100 stroke-amber-600 dark:fill-amber-950 dark:stroke-amber-400"
                  : "fill-sky-100 stroke-sky-700 dark:fill-sky-950 dark:stroke-sky-400"
              }
              strokeWidth={chosen ? 3 : 1.5}
            />
            <text x={node.x} y={node.y} textAnchor="middle" dominantBaseline="central" pointerEvents="none" className="fill-ink-800 text-[11px] font-semibold tabular-nums dark:fill-ink-100">
              {node.received}
            </text>
            <text
              x={lx}
              y={ly}
              textAnchor={anchor}
              dominantBaseline={Math.sin(outward) > 0.7 ? "hanging" : Math.sin(outward) < -0.7 ? "auto" : "central"}
              className="fill-ink-700 text-[14px] font-medium dark:fill-ink-200"
            >
              @{node.actor.handle}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function EdgeList({
  edges,
  onSelect,
  onHover,
}: {
  readonly edges: readonly CollabEdgeDto[];
  readonly onSelect: (selected: Selected) => void;
  readonly onHover: (hovered: Selected | undefined) => void;
}) {
  return (
    <section aria-label="Lines, the busiest first">
      <h2 className={SECTION_TITLE}>Lines, the busiest first</h2>
      <ul className="mt-1.5">
        {edges.map((edge) => {
          const selected: Selected = { kind: "edge", from: edge.from, to: edge.to };
          return (
            <li key={`${edge.from} ${edge.to}`}>
              <button
                type="button"
                className={ROW_BUTTON}
                onClick={() => onSelect(selected)}
                onPointerEnter={() => onHover(selected)}
                onPointerLeave={() => onHover(undefined)}
                onFocus={() => onHover(selected)}
                onBlur={() => onHover(undefined)}
              >
                <span className="w-8 shrink-0 text-right font-semibold tabular-nums">{totalOf(edge)}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-ink-900 dark:text-ink-50">
                    @{edge.from} → @{edge.to}
                  </span>
                  <span className="block text-xs text-ink-500 dark:text-ink-400">
                    {describeCounts(edge)}
                    {edge.ask > 0 && ` · waited ${formatSpan(edge.ask_waited_ms)}${edge.ask_open > 0 ? `, ${edge.ask_open} still waiting` : ""}`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function DetailHeader({ title, subtitle, onClose }: { readonly title: string; readonly subtitle: string; readonly onClose: () => void }) {
  return (
    <div className="flex items-start gap-2">
      <div className="min-w-0 flex-1">
        <h2 className="text-sm font-semibold text-ink-900 dark:text-ink-50">{title}</h2>
        <p className="text-xs text-ink-500 dark:text-ink-400">{subtitle}</p>
      </div>
      <button type="button" className={`${QUIET_BUTTON} text-xs`} onClick={onClose}>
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
  // The span the map was read for, so the list says the same as the line, however long the page stays open.
  const items = useCollabItems({ since: data.since, until: data.until, from, to });
  const back = data.edges.find((each) => each.from === to && each.to === from);
  return (
    <section aria-label={`@${from} → @${to}`}>
      <DetailHeader
        title={`@${from} → @${to}`}
        subtitle={
          edge === undefined
            ? "Nothing in this period."
            : `${describeCounts(edge)}${edge.ask > 0 ? ` · their questions waited ${formatSpan(edge.ask_waited_ms)}` : ""}`
        }
        onClose={onClose}
      />
      <p className="mt-1 text-xs">
        {back !== undefined && (
          <button type="button" className={LINK} onClick={() => onSelect({ kind: "edge", from: to, to: from })}>
            The other way: {totalOf(back)}
          </button>
        )}
      </p>
      {items.data === undefined ? (
        items.error === null ? (
          <p className="mt-2 text-sm text-ink-500">Loading…</p>
        ) : (
          <p role="alert" className={`mt-2 ${ALERT}`}>
            {messageOf(items.error)}
          </p>
        )
      ) : (
        <>
          {items.data.total > items.data.items.length && (
            <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">
              Showing the latest {items.data.items.length} of {items.data.total}.
            </p>
          )}
          <ol className="mt-2 space-y-2">
            {items.data.items.map((item) => (
              <CollabItem key={`${item.target} ${item.seq} ${item.kind}`} item={item} until={data.until} />
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

function CollabItem({ item, until }: { readonly item: CollabItemDto; readonly until: string }) {
  const { effective: timeZone } = useDisplayTimeZone();
  return (
    <li className="text-xs">
      <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span className={`${CHIP} ${KIND_TONE[item.kind]}`}>{KIND_LABEL[item.kind]}</span>
        <a href={withMessage(hashForTarget(item.target), item.seq)} className={`font-mono ${LINK}`}>
          {item.ref}
        </a>
        <span className="text-ink-400 dark:text-ink-500">{formatTime(item.at, new Date(until), timeZone)}</span>
        {item.waited_ms !== null && (
          <span className={item.open ? `${CHIP} ${TONE.amber}` : "text-ink-500 dark:text-ink-400"}>
            {item.open ? `still waiting · ${formatSpan(item.waited_ms)}` : `waited ${formatSpan(item.waited_ms)}`}
          </span>
        )}
        {item.kind === "ask" && item.task !== null && (
          <a href={hashForTaskView(item.task, "flow")} className={LINK}>
            Flow
          </a>
        )}
      </p>
      <p className="mt-0.5 line-clamp-2 break-words text-ink-600 dark:text-ink-300">{item.excerpt}</p>
    </li>
  );
}

function PartnerList({
  title,
  partners,
  edgeOf,
  onSelect,
}: {
  readonly title: string;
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
              <span className="w-8 shrink-0 text-right font-semibold tabular-nums">{partner.total}</span>
              <span className="min-w-0 flex-1 truncate">@{partner.handle}</span>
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
  return (
    <section aria-label={`Dealings of @${handle}`}>
      <DetailHeader title={`@${handle}`} subtitle={actor?.display_name ?? ""} onClose={onClose} />
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-ink-500 dark:text-ink-400">Reached others</dt>
        <dd>{describeCounts(dealings.out)}</dd>
        <dt className="text-ink-500 dark:text-ink-400">Was reached</dt>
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
        title="Reached most"
        partners={dealings.reached}
        edgeOf={(partner) => ({ kind: "edge", from: handle, to: partner })}
        onSelect={onSelect}
      />
      <PartnerList
        title="Reached by"
        partners={dealings.reachedBy}
        edgeOf={(partner) => ({ kind: "edge", from: partner, to: handle })}
        onSelect={onSelect}
      />
    </section>
  );
}
