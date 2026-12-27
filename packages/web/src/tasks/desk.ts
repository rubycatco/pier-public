/**
 * The Board's default view (T-1013): only what the person decides comes before them. What waits on them leads, whole,
 * with its answer buttons; open Tasks nobody holds come next; the rest of the work follows as one line each, saying
 * its next step, who takes it and what it waits on (`ball.ts`), whose move first. Nothing here is stored: it reads the
 * Board's own groups, so a Task is where `arrangeBoard` put it and the focus views and filters work as before.
 */

import { outcomeOf, type InboxRequest } from "@pier/shared/protocol";

import { BALL_ORDER, type Ball } from "./ball.ts";
import type { BoardColumn, BoardColumnId, TaskCard } from "./board.ts";
import type { WorkRow } from "./byWork.ts";

export interface DeskRow {
  readonly card: TaskCard;
  readonly ball: Ball;
}

export interface Desk {
  /** What waits on the person and was not put off. */
  readonly requests: readonly TaskCard[];
  /**
   * What agents asked the person in messages (T-1027): it waits on them as the Tasks above do, so the desk says
   * Decisions, and never All clear, while one is there.
   */
  readonly messages: readonly InboxRequest[];
  /** The questions the person put off (T-687), the soonest back first. */
  readonly later: readonly TaskCard[];
  /** Open Tasks nobody is on (`nobody`): nothing will bring anyone back to them. */
  readonly nobody: readonly DeskRow[];
  /** The rest of the live work, whose move first; in the order the Board gave within each. */
  readonly work: readonly DeskRow[];
  /** What waits only for its own repeating or distant return (D-166 ②), the soonest back first. */
  readonly backLater: readonly DeskRow[];
}

/** The live groups whose Tasks are lines of the desk; To do, Backlog and Closed stay folded until pulled out. */
const LIVE: readonly BoardColumnId[] = ["running", "nobody", "waiting", "in_progress"];

const rank = (row: DeskRow): number => BALL_ORDER.indexOf(row.ball.kind);

export function arrangeDesk(columns: readonly BoardColumn[], ballOf: (card: TaskCard) => Ball, messages: readonly InboxRequest[] = []): Desk {
  const of = (id: BoardColumnId): BoardColumn | undefined => columns.find((column) => column.id === id);
  const row = (card: TaskCard): DeskRow => ({ card, ball: ballOf(card) });
  const live = LIVE.flatMap((id) => of(id)?.cards ?? []).map(row);
  const requests = of("requests");
  return {
    requests: requests?.cards ?? [],
    messages,
    later: requests?.later ?? [],
    nobody: live.filter(({ ball }) => ball.state === "nobody"),
    work: live.filter(({ ball }) => ball.state !== "nobody").toSorted((one, other) => rank(one) - rank(other)),
    backLater: (of("waiting")?.backLater ?? []).map(row),
  };
}

/** How many things wait on the person on the desk: what each Task asks them, and requests asked in messages. */
export const waitingOnYou = (desk: Pick<Desk, "requests" | "messages">): number =>
  desk.requests.reduce((sum, { asksMe }) => sum + asksMe.length, 0) + desk.messages.length;

/** Every Task the desk shows as a card or line, top to bottom, for the keys that step between them. */
export const deskOrder = (desk: Desk, pulledOut: readonly BoardColumn[]): TaskCard[] => [
  ...desk.requests,
  ...desk.nobody.map(({ card }) => card),
  ...desk.work.map(({ card }) => card),
  ...pulledOut.flatMap((column) => column.cards),
];

/** One piece of work's lines on the desk grouped By work, under what its row says; `row` undefined for no Doc's work. */
export interface WorkGroup {
  readonly row: WorkRow | undefined;
  readonly lines: readonly DeskRow[];
}

/**
 * The desk's lines grouped by the Doc of their work (By work, D-166 ③), in the order By work gives its rows, each
 * group whose move comes first. Each Doc keeps its To do and Backlog lines. Once Backlog is pulled out, those Tasks
 * appear there instead, so each Task has only one link for keyboard navigation.
 */
export function groupByWork(desk: Desk, columns: readonly BoardColumn[], rows: readonly WorkRow[], ballOf: (card: TaskCard) => Ball, backlogOpen = false): WorkGroup[] {
  const live = [...desk.nobody, ...desk.work, ...desk.backLater];
  const unplanned = columns.filter(({ id }) => id === "todo" || (!backlogOpen && id === "backlog")).flatMap(({ cards }) => cards.map((card) => ({ card, ball: ballOf(card) })));
  const byDoc = new Map<string, DeskRow[]>();
  const loose: DeskRow[] = [];
  for (const line of [...live, ...unplanned]) {
    const doc = outcomeOf(line.card.task.labels);
    if (doc !== undefined) byDoc.set(doc, [...(byDoc.get(doc) ?? []), line]);
    else if (live.includes(line)) loose.push(line);
  }
  const ranked = (lines: readonly DeskRow[]) => lines.toSorted((one, other) => rank(one) - rank(other));
  return [
    ...rows.flatMap((row) => {
      const lines = byDoc.get(row.doc) ?? [];
      return lines.length === 0 ? [] : [{ row, lines: ranked(lines) }];
    }),
    ...(loose.length === 0 ? [] : [{ row: undefined, lines: ranked(loose) }]),
  ];
}

/** Only a complete, unfiltered Board can say that nothing needs the reader. */
export const CHECKING_REQUESTS = "Checking requests…";

export function emptyRequestNote({ scoped, loading, incomplete, waitingCount }: {
  readonly scoped: boolean;
  readonly loading: boolean;
  readonly incomplete: boolean;
  readonly waitingCount: number;
}): string | undefined {
  if (incomplete) return "Some requests may be missing.";
  if (loading) return CHECKING_REQUESTS;
  if (scoped) return "No requests in this view.";
  // The all-work and waiting lists can briefly disagree as they refresh.
  return waitingCount > 0 ? "Some requests may be missing." : undefined;
}

/** The phone has a line for the next step and a caption beside the name. Say each fact only once. */
export function phoneStep({ card, ball }: DeskRow): {
  readonly showNext?: boolean;
  readonly caption?: string;
  readonly waitingForReply?: boolean;
  readonly workingDots?: boolean;
} {
  const { kind, next, waitingOn } = ball;
  switch (kind) {
    case "working":
      return next === "Working on it" ? { workingDots: true } : { caption: next };
    case "agent":
    case "person":
      return card.task.status === "waiting" ? { showNext: true, waitingForReply: true } : { caption: "To act" };
    case "outside":
      return { showNext: next !== "Wait outside Pier", caption: "Waiting outside Pier" };
    case "queue":
      // The busy line includes a link to the place where the agent is working.
      return card.queued?.reason === "busy" ? { showNext: true } : { caption: waitingOn };
    case "check_in":
    case "command":
    case "pr":
    case "time":
      return { showNext: true, caption: waitingOn };
    case "task":
      return { caption: `Needs ${waitingOn}` };
    case "closed":
      return { showNext: next !== waitingOn, caption: waitingOn };
    default:
      return { caption: next };
  }
}
