/**
 * The collaboration map's arithmetic (T-251): the span a period names, where each one sits on the ring, how thick
 * each line is, and one actor's dealings, all from what `GET /api/collab` returned.
 */

import type { CollabActorDto, CollabEdgeDto, CollabKind } from "@pier/shared/protocol";

import { startOfDay } from "../time.ts";

export const COLLAB_PERIODS = ["today", "7d", "30d"] as const;
export type CollabPeriod = (typeof COLLAB_PERIODS)[number];
export const DEFAULT_COLLAB_PERIOD: CollabPeriod = "7d";

export const PERIOD_LABEL: Record<CollabPeriod, string> = { today: "Today", "7d": "7 days", "30d": "30 days" };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Where a period starts, from `now`. */
export function sinceOf(period: CollabPeriod, now: Date, timeZone: string): Date {
  switch (period) {
    case "today":
      return startOfDay(now, timeZone);
    case "7d":
      return new Date(now.getTime() - 7 * DAY_MS);
    case "30d":
      return new Date(now.getTime() - 30 * DAY_MS);
  }
}

export const totalOf = (edge: Pick<CollabEdgeDto, CollabKind>): number => edge.mention + edge.dm + edge.task + edge.ask;

/** How many times each one was reached: how busy others kept them. */
export function receivedBy(edges: readonly CollabEdgeDto[]): Map<string, number> {
  const received = new Map<string, number>();
  for (const edge of edges) received.set(edge.to, (received.get(edge.to) ?? 0) + totalOf(edge));
  return received;
}

export interface NodeAt {
  readonly actor: CollabActorDto;
  readonly received: number;
  readonly x: number;
  readonly y: number;
  readonly r: number;
}

export interface EdgePath {
  readonly edge: CollabEdgeDto;
  readonly total: number;
  /** An SVG path from the edge of one circle to the edge of the other, bowed to its right so both directions show. */
  readonly d: string;
  /** Its arrowhead: the points of a triangle. */
  readonly head: string;
  readonly width: number;
  /** Where to put its count. */
  readonly labelX: number;
  readonly labelY: number;
}

export const MAP_SIZE = 480;
const RING = 180;
const MIN_R = 9;
const MAX_R = 24;
const MIN_WIDTH = 1.25;
const MAX_WIDTH = 9;

/**
 * The people at the top, then the rest clockwise by how often they were reached, the busiest first. A circle's
 * area grows with how often it was reached; a line's width with how often its one reached the other.
 */
export function layout(actors: readonly CollabActorDto[], edges: readonly CollabEdgeDto[]): { nodes: NodeAt[]; paths: EdgePath[] } {
  const received = receivedBy(edges);
  const ordered = actors.toSorted(
    (a, b) =>
      Number(b.kind === "human") - Number(a.kind === "human") ||
      (received.get(b.handle) ?? 0) - (received.get(a.handle) ?? 0) ||
      a.handle.localeCompare(b.handle),
  );
  const most = Math.max(1, ...received.values());
  const center = MAP_SIZE / 2;
  const nodes = ordered.map((actor, index): NodeAt => {
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / Math.max(1, ordered.length);
    const count = received.get(actor.handle) ?? 0;
    return {
      actor,
      received: count,
      x: center + RING * Math.cos(angle),
      y: center + RING * Math.sin(angle),
      r: MIN_R + (MAX_R - MIN_R) * Math.sqrt(count / most),
    };
  });
  const at = new Map(nodes.map((node) => [node.actor.handle, node]));
  const busiest = Math.max(1, ...edges.map(totalOf));
  const paths = edges.flatMap((edge): EdgePath[] => {
    const from = at.get(edge.from);
    const to = at.get(edge.to);
    if (from === undefined || to === undefined) return [];
    const total = totalOf(edge);
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    const [ux, uy] = [dx / length, dy / length];
    // Bow to the right of the direction of travel, so that A→B and B→A are two lines.
    const bow = Math.min(40, length / 5);
    const cx = (from.x + to.x) / 2 - uy * bow;
    const cy = (from.y + to.y) / 2 + ux * bow;
    const leave = unit(cx - from.x, cy - from.y);
    const arrive = unit(to.x - cx, to.y - cy);
    const width = MIN_WIDTH + (MAX_WIDTH - MIN_WIDTH) * (total / busiest);
    const sx = from.x + leave[0] * (from.r + 2);
    const sy = from.y + leave[1] * (from.r + 2);
    // The arrowhead's tip touches the circle; the line stops at its base. It grows with the line.
    const tipX = to.x - arrive[0] * (to.r + 2);
    const tipY = to.y - arrive[1] * (to.r + 2);
    const headLength = 6 + width * 1.2;
    const headHalf = 3.5 + width * 0.8;
    const ex = tipX - arrive[0] * headLength;
    const ey = tipY - arrive[1] * headLength;
    const corners = [
      [tipX, tipY],
      [ex - arrive[1] * headHalf, ey + arrive[0] * headHalf],
      [ex + arrive[1] * headHalf, ey - arrive[0] * headHalf],
    ];
    return [
      {
        edge,
        total,
        d: `M ${round(sx)} ${round(sy)} Q ${round(cx)} ${round(cy)} ${round(ex)} ${round(ey)}`,
        head: corners.map(([x, y]) => `${round(x ?? 0)},${round(y ?? 0)}`).join(" "),
        width: round(width),
        // The curve's midpoint.
        labelX: round(0.25 * sx + 0.5 * cx + 0.25 * ex),
        labelY: round(0.25 * sy + 0.5 * cy + 0.25 * ey),
      },
    ];
  });
  // Thin lines on top of thick ones, so each can be pointed at.
  return { nodes, paths: paths.toSorted((a, b) => b.total - a.total) };
}

function unit(x: number, y: number): [number, number] {
  const length = Math.hypot(x, y) || 1;
  return [x / length, y / length];
}

const round = (value: number): number => Math.round(value * 10) / 10;

/** "12 @ · 3 DM · 2 Tasks · 4 asks", leaving out what is none. */
export function describeCounts(counts: Pick<CollabEdgeDto, CollabKind>): string {
  const said = [
    counts.mention > 0 ? `${counts.mention} @` : null,
    counts.dm > 0 ? `${counts.dm} DM` : null,
    counts.task > 0 ? `${counts.task} ${counts.task === 1 ? "Task" : "Tasks"}` : null,
    counts.ask > 0 ? `${counts.ask} ${counts.ask === 1 ? "ask" : "asks"}` : null,
  ].filter((part) => part !== null);
  return said.length === 0 ? "nothing" : said.join(" · ");
}

export interface Partner {
  readonly handle: string;
  readonly total: number;
}

export interface Dealings {
  readonly out: Pick<CollabEdgeDto, CollabKind>;
  readonly in: Pick<CollabEdgeDto, CollabKind>;
  /** Whom they reached, the most first. */
  readonly reached: Partner[];
  /** Who reached them, the most first. */
  readonly reachedBy: Partner[];
  /** How long their asks waited for others. */
  readonly waitedOnOthers: number;
  /** How long others' asks waited for them, and how many still wait. */
  readonly othersWaited: number;
  readonly stillWaiting: number;
}

const zero = (): { -readonly [K in CollabKind]: number } => ({ mention: 0, dm: 0, task: 0, ask: 0 });

/** One actor's dealings, from the edges at either end of which they are. */
export function dealingsOf(handle: string, edges: readonly CollabEdgeDto[]): Dealings {
  const out = zero();
  const into = zero();
  const reached: Partner[] = [];
  const reachedBy: Partner[] = [];
  let waitedOnOthers = 0;
  let othersWaited = 0;
  let stillWaiting = 0;
  for (const edge of edges) {
    if (edge.from === handle) {
      for (const kind of ["mention", "dm", "task", "ask"] as const) out[kind] += edge[kind];
      reached.push({ handle: edge.to, total: totalOf(edge) });
      waitedOnOthers += edge.ask_waited_ms;
    }
    if (edge.to === handle) {
      for (const kind of ["mention", "dm", "task", "ask"] as const) into[kind] += edge[kind];
      reachedBy.push({ handle: edge.from, total: totalOf(edge) });
      othersWaited += edge.ask_waited_ms;
      stillWaiting += edge.ask_open;
    }
  }
  const byTotal = (a: Partner, b: Partner): number => b.total - a.total || a.handle.localeCompare(b.handle);
  return {
    out,
    in: into,
    reached: reached.toSorted(byTotal),
    reachedBy: reachedBy.toSorted(byTotal),
    waitedOnOthers,
    othersWaited,
    stillWaiting,
  };
}
