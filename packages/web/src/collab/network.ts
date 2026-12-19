import type { CollabEdgeDto, CollabResponse } from "@pier/shared/protocol";

import { formatSpan } from "../tasks/span.ts";
import { totalOf } from "./graph.ts";

export type Selected = { readonly kind: "edge"; readonly from: string; readonly to: string } | { readonly kind: "actor"; readonly handle: string };

export const sameEdge = (selected: Selected | undefined, edge: Pick<CollabEdgeDto, "from" | "to">): boolean =>
  selected?.kind === "edge" && selected.from === edge.from && selected.to === edge.to;

export const direction = (edge: CollabEdgeDto): Selected => ({ kind: "edge", from: edge.from, to: edge.to });

export function duration(ms: number): string {
  return ms < 1000 ? "<1s" : ms < 60_000 ? `${Math.floor(ms / 1000)}s` : formatSpan(ms);
}

export interface Wait {
  readonly handle: string;
  readonly count: number;
  readonly oldest: CollabEdgeDto["oldest_open_ask"];
}

export function ageOf(wait: Wait, until: string): string | undefined {
  return wait.oldest && duration(Date.parse(until) - Date.parse(wait.oldest.at));
}

const lineKey = (a: string, b: string) => `${a} ${b}`;

/** The pair's two directions count independently. A response to a Task ask never adds a reverse interaction. */
export function network(data: CollabResponse, me: string) {
  const waits = new Map<string, Wait>();
  const volume = new Map<string, number>();
  const lines = new Map<string, CollabEdgeDto>();
  for (const edge of data.edges) {
    lines.set(lineKey(edge.from, edge.to), edge);
    for (const h of [edge.from, edge.to]) volume.set(h, (volume.get(h) ?? 0) + totalOf(edge));
    if (edge.ask_open === 0) continue;
    const last = waits.get(edge.to);
    const ask = edge.oldest_open_ask;
    waits.set(edge.to, {
      handle: edge.to,
      count: (last?.count ?? 0) + edge.ask_open,
      oldest: ask && (!last?.oldest || ask.at < last.oldest.at) ? ask : last?.oldest,
    });
  }
  const reverse = (e: CollabEdgeDto) => lines.get(lineKey(e.to, e.from));
  const pairTotal = (e: CollabEdgeDto) => {
    const back = reverse(e);
    return totalOf(e) + (back ? totalOf(back) : 0);
  };
  // The server orders by descending traffic, so the heavier direction wins ties within a pair.
  const pair = data.edges.reduce<CollabEdgeDto | undefined>((best, e) => !best || pairTotal(e) > pairTotal(best) ? e : best, undefined);
  const waiting = [...waits.values()].toSorted((a, b) =>
    Number(b.handle === me) - Number(a.handle === me) ||
    (a.oldest?.at ?? "~").localeCompare(b.oldest?.at ?? "~") || b.count - a.count,
  );
  const other = pair && reverse(pair);
  const reply = pair?.replies ? pair : other?.replies ? other : data.edges.find((e) => e.replies);
  return { pair, pairTotal, reverse, waiting, waits, reply, volume };
}

export type Network = ReturnType<typeof network>;

/** Reserve the middle for the chosen direction or the busiest pair. A participant gets their own neighborhood. */
export function visibleNetwork(data: CollabResponse, net: Network, selected: Selected | undefined, compact: boolean) {
  const actor = selected?.kind === "actor" ? selected.handle : undefined;
  const candidates = actor ? data.edges.filter((e) => e.from === actor || e.to === actor) : data.edges;
  const main = actor ? candidates[0] : candidates.find((e) => sameEdge(selected, e)) ?? net.pair;
  const back = main && net.reverse(main);
  const maxPeople = compact ? 8 : 18;
  const maxLines = compact ? 10 : 21;
  const people = new Set<string>();
  const edges = new Set<CollabEdgeDto>();
  function include(edge: CollabEdgeDto | undefined) {
    if (!edge || edges.size >= maxLines) return;
    const extra = Number(!people.has(edge.from)) + Number(!people.has(edge.to));
    if (people.size + extra > maxPeople) return;
    people.add(edge.from);
    people.add(edge.to);
    edges.add(edge);
  }
  include(main);
  include(back);
  const outstanding = candidates.filter((e) => e.ask_open > 0);
  for (const wait of net.waiting.slice(0, 2)) {
    include(outstanding.find((e) => e.to === wait.handle && e.oldest_open_ask === wait.oldest));
  }
  for (const e of outstanding) include(e);
  // Leave a path to each displayed participant before filling the remaining space with busy lines.
  for (const e of candidates) {
    if (!people.has(e.from) || !people.has(e.to)) include(e);
  }
  for (const e of candidates) {
    if (people.has(e.from) && people.has(e.to)) include(e);
  }
  const handles = [...people];
  const byVolume = (a: string, b: string) => (net.volume.get(b) ?? 0) - (net.volume.get(a) ?? 0);
  return { main, back, handles: [...handles.slice(0, 2), ...handles.slice(2).toSorted(byVolume)], edges: [...edges] };
}

export type VisibleNetwork = ReturnType<typeof visibleNetwork>;
