import { outcomeOf, SOMEDAY, type InboxRequest, type InboxResponse } from "@pier/shared/protocol";
import { approvalTargets } from "../later.ts";
import { requestHeadline } from "../messages/ownerRequests.ts";
import { hashForTarget, withMessage } from "../routeHash.ts";
import { backLaterWhen } from "./backLaterWhen.ts";
import type { Ball } from "./ball.ts";
import type { TaskCard } from "./board.ts";
import type { Desk, DeskRow, WorkGroup } from "./desk.ts";
import { taskLine, type LineGroup, type TaskLine, type TaskLineOptions } from "./taskLine.ts";

/**
 * One line of the overview. Every line fills the same cells, whatever its section, so the columns line up down the
 * page (T-1170): the Task, its title, whose move it is, its status, and how long it has been so.
 */
export interface OverviewRow extends DeskRow, Omit<TaskLine, "group"> {
  /** Its Home, given only when the lines come from more than one. */
  readonly home?: string | undefined;
}

export interface OverviewMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly target: string;
  readonly sender: string | undefined;
  readonly headline: string;
  readonly href: string;
  readonly approval: boolean;
  readonly multipleApprovals?: boolean;
  readonly later: string | undefined;
}

function approval({ message, target, later_until }: InboxRequest): OverviewMessage {
  return {
    id: message.id, conversationId: message.conversation_id, target, sender: message.sender_handle,
    headline: requestHeadline(message), href: withMessage(hashForTarget(target), message.conv_seq),
    approval: true, later: later_until,
  };
}

/** A reminder can be for an ordinary message as well as a request. Each conversation comes back once. */
function messageReminders(inbox: InboxResponse | undefined): OverviewMessage[] {
  if (!inbox) return [];
  const requests = (inbox.requests ?? []).filter((entry) => entry.later_until !== undefined);
  const targets = approvalTargets(requests);
  const reminders: OverviewMessage[] = requests.map(entry => {
    const row = approval(entry);
    return (targets.get(row.conversationId)?.approvalIds?.length ?? 0) > 1 ? { ...row, multipleApprovals: true } : row;
  });
  for (const { conversation, later_until, needs_me_message } of inbox.entries) {
    if (!later_until || later_until === SOMEDAY || conversation.kind === "task" || targets.has(conversation.id)) continue;
    const { id, target } = conversation;
    reminders.push({
      id, conversationId: id, target, sender: needs_me_message?.sender_handle, headline: needs_me_message?.text ?? target,
      href: withMessage(hashForTarget(target), needs_me_message?.seq), approval: false, later: later_until,
    });
  }
  return reminders;
}

export interface OverviewSection {
  readonly id: LineGroup;
  readonly title: string;
  readonly rows: OverviewRow[];
  readonly messages: readonly OverviewMessage[];
  /** The Home every line of the section shares, said once beside its title instead of on each line (T-1336). */
  readonly home?: string | undefined;
  /** The same lines, in the same order, under the name of their Home (T-1774). */
  readonly byHome?: readonly { readonly name: string; readonly rows: readonly OverviewRow[] }[] | undefined;
}

/**
 * Where the lines come from more than one Home, a section whose lines all share one says it once, beside its title,
 * and its lines leave it out. A section with a request or reminder in a message keeps each line's own: the message's
 * place is not a Home.
 */
export function shareHomes(sections: readonly OverviewSection[]): OverviewSection[] {
  return sections.map((section) => {
    const [first] = section.rows;
    const home = first?.home;
    if (home === undefined || section.messages.length > 0 || section.rows.some((row) => row.home !== home)) return section;
    return { ...section, home, rows: section.rows.map((row) => ({ ...row, home: undefined })) };
  });
}

/** What waits on the reader keeps its own order, and what comes back is in the order of time. */
const IN_ORDER: ReadonlySet<LineGroup> = new Set(["requests", "upcoming"]);

/**
 * On a phone a Home beside each title takes the room the title needs (T-1774), so the lines go under their Homes. The
 * Homes keep the order in which the Board's own order first comes to them, and what everyone sees goes last. Sorted by
 * the last thing said instead, they would change places under the finger while agents write.
 */
export function groupHomes(sections: readonly OverviewSection[]): OverviewSection[] {
  return sections.map((section) => {
    if (IN_ORDER.has(section.id) || section.rows.every(({ home }) => home === undefined)) return section;
    const homes = Map.groupBy(section.rows, ({ home }) => home);
    const everyone = homes.get(undefined);
    homes.delete(undefined);
    const byHome = [...homes].map(([name, rows]) => ({ name: name!, rows: rows.map((row) => ({ ...row, home: undefined })) }));
    if (everyone) byHome.push({ name: "Everyone", rows: everyone.map((row) => ({ ...row, home: undefined })) });
    return { ...section, byHome, rows: byHome.flatMap(({ rows }) => rows) };
  });
}

/** How many Tasks agents are at work on and how many have nobody on them, whether or not work is grouped by Doc. */
export function underWay(sections: readonly OverviewSection[], work: readonly WorkGroup[] = []): { readonly working: number; readonly nobody: number } {
  const count = (id: LineGroup, state: Ball["state"]) =>
    sections.reduce((sum, section) => section.id === id ? sum + section.rows.length : sum, 0)
    + work.reduce((sum, { lines }) => sum + lines.filter(({ ball }) => ball.state === state).length, 0);
  return { working: count("running", "working"), nobody: count("nobody", "nobody") };
}

const time = (row: OverviewRow) => row.due ? Date.parse(row.due) : 0;

export interface OverviewOptions extends Omit<TaskLineOptions, "repeats"> {
  /** With work grouped by Doc, keep the queue, reminders and ungrouped To do above those groups. */
  readonly byWork?: boolean;
  /** Where the lines come from more than one Home, put them under the names of their Homes. */
  readonly byHome?: boolean;
}

/** Group by the next step, without changing the place the Board gave any Task. */
export function boardOverview(desk: Desk, todo: readonly TaskCard[], inbox: InboxResponse | undefined, ballFor: (card: TaskCard) => Ball, { now, zone, runOf, byWork, byHome }: OverviewOptions): OverviewSection[] {
  const groups: OverviewSection[] = [];
  const add = (id: OverviewSection["id"], title: string, messages: readonly OverviewMessage[] = []): OverviewRow[] => {
    const rows: OverviewRow[] = [];
    groups.push({ id, title, rows, messages });
    return rows;
  };
  const rowsOf: Record<LineGroup, OverviewRow[]> = {
    requests: add("requests", "Decisions", desk.messages.map(approval)),
    nobody: add("nobody", "Nobody on it"),
    running: add("running", "Working"),
    waiting: add("waiting", "Waiting"),
    upcoming: add("upcoming", "Upcoming", messageReminders(inbox)),
    todo: add("todo", "To do"),
  };
  const describe = (card: TaskCard) => ({ card, ball: ballFor(card) });
  const work = [...desk.nobody, ...desk.work, ...desk.backLater];
  const live = byWork ? [] : work;
  const unstarted = byWork ? todo.filter((card) => !outcomeOf(card.task.labels)) : todo;
  const lines = [...desk.requests.map(describe), ...live, ...desk.later.map(describe), ...unstarted.map(describe)];
  // Keep the same Home hints when work moves into groups below the queue.
  const cards = [...desk.requests, ...desk.later, ...todo, ...work.map(({ card }) => card)];
  const homes = new Set(cards.flatMap(({ task }) => task.home?.id ?? []));
  for (const row of lines) {
    const { group, ...line } = taskLine(row.card, row.ball, { now, zone, runOf, repeats: (wake) => backLaterWhen(wake, now, zone) });
    rowsOf[group].push({ ...row, ...line, home: homes.size > 1 ? row.card.task.home?.target : undefined });
  }
  rowsOf.upcoming.sort((a, b) => time(a) - time(b));
  const shared = shareHomes(groups.filter(({ id, rows, messages }) => id === "requests" || rows.length || messages.length));
  return byHome ? groupHomes(shared) : shared;
}
