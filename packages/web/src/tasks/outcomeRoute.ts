/**
 * The Tasks of a Doc as a route (T-1768): what comes first on the left, what can be done at the same time side by side,
 * and a line only where one Task really needs another. `outcomeRoute` works out the order from what each Task depends on,
 * `routeView` what of it fits in two rows, and `standing` says why a Task is where it is.
 */

import { waitsLabel, type OutcomeRow, type OutcomeSummary } from "@pier/shared/protocol";

import { plainHeadline } from "./ball.ts";
import { waitsOnMeNow } from "./board.ts";
import { prerequisitesFirst } from "./boardDependencies.ts";

/** Tasks that hang together. Each one in a stage needs at least one in the stage before it. */
export type RouteChain = readonly (readonly OutcomeRow[])[];

export interface OutcomeRoute {
  /** Neither `done` nor `canceled`; those with work in progress first, then by number. */
  readonly chains: readonly RouteChain[];
  readonly done: readonly OutcomeRow[];
  readonly canceled: readonly OutcomeRow[];
  /** The open Tasks that need one of those done. */
  readonly afterDone: ReadonlySet<OutcomeRow>;
  /** In progress or waiting, the one most worth a look first: on the reader, then what waits, then what holds up most. */
  readonly now: readonly OutcomeRow[];
  /** With nothing under way, the Task that can start. */
  readonly next: OutcomeRow | undefined;
}

const numberOf = (row: OutcomeRow): number => Number(row.task.ref.slice(2));
export const isUnderWay = ({ task }: OutcomeRow): boolean => task.status === "in_progress" || task.status === "waiting";

/** Which of `some` a Task needs first. */
function neededAmong(some: readonly OutcomeRow[]): (row: OutcomeRow) => readonly string[] {
  const refs = new Set(some.map(({ task }) => task.ref));
  return ({ task }) => task.depends_on.map(({ ref }) => ref).filter((ref) => refs.has(ref));
}

/** Groups that share a link, whatever its direction, in the order of their first row. */
function pieces(rows: readonly OutcomeRow[], needs: (row: OutcomeRow) => readonly string[]): OutcomeRow[][] {
  const piece = new Map(rows.map((row) => [row.task.ref, [row]]));
  for (const row of rows) {
    for (const ref of needs(row)) {
      const mine = piece.get(row.task.ref)!;
      const other = piece.get(ref);
      if (other === undefined || other === mine) continue;
      mine.push(...other);
      for (const each of other) piece.set(each.task.ref, mine);
    }
  }
  return [...new Set(piece.values())];
}

/** The stages of one piece, or each row alone where the links go round in a circle and there is no first. */
function chainsOf(piece: readonly OutcomeRow[], needs: (row: OutcomeRow) => readonly string[]): RouteChain[] {
  const byNumber = piece.toSorted((a, b) => numberOf(a) - numberOf(b));
  const sequence = prerequisitesFirst(byNumber, ({ task }) => task.ref, needs);
  if (sequence === undefined) return byNumber.map((row) => [[row]]);
  const stageOf = new Map<string, number>();
  const stages: OutcomeRow[][] = [];
  for (const row of sequence) {
    const stage = Math.max(-1, ...needs(row).map((ref) => stageOf.get(ref) ?? -1)) + 1;
    stageOf.set(row.task.ref, stage);
    (stages[stage] ??= []).push(row);
  }
  return [stages];
}

/** These Tasks in the order they need each other, chains with work under way first, then by number. */
function arranged(rows: readonly OutcomeRow[]): RouteChain[] {
  const byNumber = rows.toSorted((a, b) => numberOf(a) - numberOf(b));
  const needs = neededAmong(byNumber);
  const chains = pieces(byNumber, needs).flatMap((piece) => chainsOf(piece, needs));
  const underWay = (chain: RouteChain) => chain.some((stage) => stage.some(isUnderWay));
  return [...chains.filter(underWay), ...chains.filter((chain) => !underWay(chain))];
}

/** Whether all of `chains` is one piece that starts from what is done, so a line may lead from there. */
export const doneLeads = ({ afterDone }: OutcomeRoute, chains: readonly RouteChain[]): boolean =>
  chains.length === 1 && chains[0]![0]!.every((row) => afterDone.has(row));

export function outcomeRoute(rows: OutcomeSummary["rows"], me: string): OutcomeRoute {
  const byNumber = rows.toSorted((a, b) => numberOf(a) - numberOf(b));
  const done = byNumber.filter(({ task }) => task.status === "done");
  const canceled = byNumber.filter(({ task }) => task.status === "canceled");
  const open = byNumber.filter(({ task }) => task.status !== "done" && task.status !== "canceled");
  const needs = neededAmong(open);
  const needsDone = neededAmong(done);

  // Everything after a Task waits for it, however far down.
  const neededBy = new Map<string, OutcomeRow[]>();
  for (const row of open) for (const ref of needs(row)) neededBy.set(ref, [...(neededBy.get(ref) ?? []), row]);
  const holdsUp = (row: OutcomeRow): number => {
    const seen = new Set<OutcomeRow>();
    const walk = (ref: string): void => {
      for (const each of neededBy.get(ref) ?? []) {
        if (seen.has(each)) continue;
        seen.add(each);
        walk(each.task.ref);
      }
    };
    walk(row.task.ref);
    return seen.size;
  };
  const urgency = (row: OutcomeRow): number => (waitsOnMeNow(row.task, me) ? 0 : row.task.status === "waiting" ? 1 : 2);
  const now = rows
    .filter(isUnderWay)
    .map((row) => ({ row, urgency: urgency(row), holds: holdsUp(row) }))
    .toSorted((a, b) => a.urgency - b.urgency || b.holds - a.holds)
    .map(({ row }) => row);

  return {
    chains: arranged(open),
    done,
    canceled,
    afterDone: new Set(open.filter((row) => needsDone(row).length > 0)),
    now,
    next: now.length > 0 ? undefined : open.find((row) => row.task.status === "todo" && row.heldUpBy.length === 0) ?? open.find((row) => row.task.status === "todo"),
  };
}

export interface RouteView {
  /** As in `OutcomeRoute`, of the Tasks shown: a stage needs the one before it, so a line leads to each but the first. */
  readonly chains: readonly RouteChain[];
  /** A line leads from what is done to the first stage. */
  readonly doneLeads: boolean;
  /** Open Tasks left out: `+11 later` when none of them has started, else `+3 more`. */
  readonly hidden: number;
  readonly hiddenLabel: "later" | "more";
  /** The ones left out come after the last shown, in the same chain. */
  readonly hiddenJoined: boolean;
}

/** In CSS pixels, of what `OutcomeProgress.tsx` draws. A letter is of the 11px mono of a stub. */
const LETTER = 6.6;
const STUB_FRAME = 35;
const LINE = 24;
const GAP = 4;
/** The stubs of one stage share an edge. */
const SHARED_EDGE = -1;
const CHAIN_GAP = 12;
/** `12 done` and `+11 later`, in an 11px chip. */
const FOLD = 66;
const MAX_ROWS = 2;

/** It stays whole on a row where it can. Where it is too wide, it wraps between its `parts`, on rows of its own. */
interface Block {
  readonly width: number;
  readonly gap: number;
  readonly parts: readonly Block[];
}

const stubWidth = ({ task }: OutcomeRow): number => STUB_FRAME + LETTER * task.ref.length;
const single = (width: number): Block => ({ width, gap: 0, parts: [] });
const block = (parts: readonly Block[], gap: number): Block => ({ width: parts.reduce((sum, each) => sum + each.width, gap * (parts.length - 1)), gap, parts });

/** How many rows the parts of a block take, as `flex-wrap` lays them out. */
function rowsTaken({ parts, gap }: Block, width: number): number {
  let rows = 1;
  let x = 0;
  for (const part of parts) {
    if (x > 0 && x + gap + part.width > width) {
      rows += 1;
      x = 0;
    }
    if (part.width <= width || part.parts.length === 0) {
      x += (x > 0 ? gap : 0) + part.width;
    } else {
      rows += rowsTaken(part, width) - 1;
      x = width;
    }
  }
  return rows;
}

/**
 * What of the route to draw in `width`. All of it where two rows hold it. One chain loses its far end, stage by stage;
 * of several, what has not started folds together, and last of all the Tasks least worth a look.
 */
export function routeView(route: OutcomeRoute, width: number): RouteView {
  const rows = route.chains.flat(2);
  const view = (chains: readonly RouteChain[], hiddenJoined = false): RouteView => {
    const shown = new Set(chains.flat(2));
    const left = rows.filter((row) => !shown.has(row));
    return { chains, doneLeads: doneLeads(route, chains), hidden: left.length, hiddenLabel: left.some(isUnderWay) ? "more" : "later", hiddenJoined };
  };
  const fits = (seen: RouteView): boolean => {
    const drawn = seen.chains.map((chain) =>
      chain.map((stage, index) =>
        block(stage.map((row, at) => single(stubWidth(row) + (at === 0 && (index > 0 || seen.doneLeads) ? LINE + GAP : 0))), SHARED_EDGE),
      ),
    );
    if (seen.hiddenJoined) drawn[0]!.push(single(LINE + GAP + FOLD));
    else if (seen.hidden > 0) drawn.push([single(FOLD)]);
    // One Task done keeps its stub. More of them fold.
    const done = single(route.done.length === 1 ? stubWidth(route.done[0]!) : FOLD);
    if (seen.doneLeads) drawn[0]!.unshift(done);
    else if (route.done.length > 0) drawn.unshift([done]);
    return rowsTaken(block(drawn.map((chain) => block(chain, GAP)), CHAIN_GAP), width) <= MAX_ROWS;
  };

  const whole = view(route.chains);
  if (fits(whole)) return whole;
  if (route.chains.length === 1) {
    const stages = route.chains[0]!;
    // Never past a stage with work under way: it is what the route is for.
    const last = stages.findLastIndex((stage) => stage.some(isUnderWay));
    for (let end = stages.length - 1; end > Math.max(last, 0); end -= 1) {
      const cut = view([stages.slice(0, end)], true);
      if (fits(cut)) return cut;
    }
  }
  const worth = route.now.length > 0 ? route.now : route.next === undefined ? rows : [route.next, ...rows.filter((row) => row !== route.next)];
  // Arranged anew: with the Tasks between them left out, two that were in one chain may need nothing of each other.
  for (let count = Math.min(worth.length, Math.floor((MAX_ROWS * width) / STUB_FRAME)); count > 1; count -= 1) {
    const some = view(arranged(worth.slice(0, count)));
    if (fits(some)) return some;
  }
  return view(arranged(worth.slice(0, 1)));
}

/** The first sentence of what was asked or waited for, without Markdown marks. */
export function firstSentence(note: string | null | undefined): string | null {
  const line = plainHeadline(note);
  if (line === null) return null;
  // A dot inside `1.11.0` or a file name ends nothing: a Latin mark counts only before a space.
  const end = /[。！？；]|[.!?;](?=\s)/.exec(line);
  const sentence = end === null ? line : line.slice(0, /[！？!?]/.test(end[0]) ? end.index + 1 : end.index);
  return sentence.trim() || line;
}

/** Why a Task is where it is, in a few words: what it waits for, or what it needs that the route does not show. */
export function standing(row: OutcomeRow, me: string, inRoute: ReadonlySet<string>): string | null {
  const { waits } = row;
  if (waits !== undefined) {
    const said = firstSentence(waits.note);
    if (said === null) return waitsLabel(waits, me);
    return waits.on === "external" || waitsOnMeNow(row.task, me) ? said : `${waitsLabel(waits, me)}: ${said}`;
  }
  const elsewhere = row.heldUpBy.filter((ref) => !inRoute.has(ref));
  return elsewhere.length > 0 ? `needs ${elsewhere.join(", ")}` : null;
}
