/**
 * How a Task stands, in one line beside its number (T-1525): under the message it was made from, in a row of Threads and
 * in a channel's details. It says what the Board's overview says of the same Task (`taskLine`), put together for a line
 * that has no columns: who, what they do or wait on, and how long that has been so, read as one sentence.
 */

import { taskNumberOf, type ActorKind, type ConversationBackgroundDto, type QueuedWakeDto, type RunDto, type TaskDto, type TaskReportDto, type WakeDto } from "@pier/shared/protocol";

import { reportsGiveQuestion } from "../messages/taskReports.ts";
import { describeTaskActivity, doingNow, lastUpdate } from "../runs/activity.ts";
import { ballOf } from "./ball.ts";
import { cardFor, isClosed, type TaskCard } from "./board.ts";
import { releaseLabel } from "./mergedPrs.ts";
import { taskLine, type TaskLine } from "./taskLine.ts";

/**
 * What is read beside the Tasks. Each is undefined while it loads and after it failed to load: a Task is then never said
 * to have nobody on it (`ballPlace`).
 */
export interface LiveSources {
  readonly me: string;
  readonly viewerKind: ActorKind;
  readonly agents: ReadonlySet<string> | undefined;
  readonly runs: readonly RunDto[] | undefined;
  readonly queued: readonly QueuedWakeDto[] | undefined;
  readonly wakes: readonly WakeDto[] | undefined;
  readonly background: readonly ConversationBackgroundDto[] | undefined;
}

export interface ShortLineOptions extends LiveSources {
  /** False once a list the Tasks came from failed to refresh. */
  readonly tasksFresh: boolean;
  /** Under a message, the age of a quoted update has its own column. */
  readonly branched?: boolean;
  /** The Task reports on screen right beside the line: a question one of them gives is not said twice. */
  readonly reports?: readonly TaskReportDto[] | undefined;
  readonly now: number;
  readonly zone: string;
}

/** The status mark on a progress line, including how a closed Task ended. */
export type ShortLineMark = "working" | "you" | "nobody" | "stuck" | "failed" | "later" | "pr" | "waiting" | "done" | "canceled" | null;

export interface ShortLine {
  readonly ref: string;
  /** `you` in red, `stuck` in amber, a failure too, `closed` side by side; the rest quiet. */
  readonly tone: "you" | "stuck" | "plain" | "closed";
  readonly mark: ShortLineMark;
  /** Whose move it is, said first; null when nobody's, or when the words name them. */
  readonly who: string | null;
  readonly model?: TaskLine["model"];
  readonly text: string;
  /** How long it has been like this (`12m`); empty when not known, or when the words tell a time of their own. */
  readonly since: string;
  /** The Task's title and all of the above in full, on hover. */
  readonly title: string;
}

const joined = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(" · ");

type Said = Pick<ShortLine, "mark" | "text"> & { readonly who?: string | null; readonly tone?: ShortLine["tone"]; readonly full?: string | undefined; readonly timed?: boolean };

const lower = (text: string) => text.replace(/^[A-Z](?=[a-z])/, (first) => first.toLowerCase());
const asks = ({ task, asksMe: [first = task, ...more] }: TaskCard) =>
  more.length > 0 ? `asks you ${more.length + 1} things` : first.waiting_on === "approval" ? "asks for approval" : "asks you";

/** Several things asked of others: whom, after the name the line starts with. All that is asked is on hover. */
function severalAsked(newest: string | null, all: NonNullable<TaskLine["asks"]>): Said {
  const others = [...new Set(all.map(({ of }) => of))].filter((of) => of !== `@${newest}`);
  const text = others.length === 0 ? `to reply to ${all.length} requests` : `and ${others.length === 1 ? others[0] : `${others.length} others`} to reply`;
  return { mark: "waiting", text, full: `${text}: ${all.map((ask) => `${ask.of} ${ask.text}`).join(" · ")}` };
}

const LINE_TONE = { plain: "plain", quiet: "stuck", failed: "stuck" } as const;

function said(card: TaskCard, line: TaskLine, kind: ReturnType<typeof ballOf>, questionShown: boolean): Said {
  const { task } = card;
  switch (line.group) {
    case "requests": {
      const first = `${asks(card)}: ${line.note}`;
      const full = line.asks ? `${asks(card)}: ${line.asks.filter(({ mine }) => mine).map(({ text }) => text).join(" · ")}` : first;
      return { mark: "you", tone: "you", text: questionShown ? asks(card) : first, full };
    }
    case "nobody":
      if (line.who === null) return { mark: "nobody", tone: "stuck", text: "Nobody on it" };
      // Whose it is stays in the line, to ask or to hand it on. Without a time, its agent never came or was stopped.
      return { mark: "nobody", tone: "stuck", text: `${line.since === "" ? "not at work" : `stopped ${line.since} ago`} · no return set`, full: "Nobody on it: nothing set to bring it back", timed: true };
    case "running":
      return { mark: line.tone === "plain" ? "working" : line.tone === "failed" ? "failed" : "stuck", tone: LINE_TONE[line.tone], text: line.status, full: line.statusTitle };
    case "upcoming": {
      // Put off by the reader: it comes back to them, not to who asks.
      if (card.later !== undefined) {
        const back = `${asks(card)}, ${lower(line.status)}`;
        return { mark: "later", text: questionShown ? back : `${back}: ${line.note}`, full: `${back}: ${line.note}` };
      }
      const mark = kind.kind === "pr" ? "pr" : kind.kind === "command" ? "waiting" : "later";
      // What any pull request or command leads to next is not news: on hover.
      return (kind.kind === "pr" || kind.kind === "command") && line.note === kind.next ? { mark, text: line.status, full: joined(line.status, line.note) } : { mark, text: joined(line.status, line.note) };
    }
    case "todo":
      return { mark: null, text: line.status };
    case "waiting":
  }
  switch (kind.kind) {
    case "queue": {
      const busy = card.queued?.reason === "busy" ? card.queued.busyTarget : undefined;
      return { mark: line.tone === "failed" ? "failed" : "waiting", tone: LINE_TONE[line.tone], text: busy ? `Busy in ${busy}, then here` : card.queued?.reason === "busy" ? "Busy elsewhere, then here" : line.status };
    }
    case "agent":
    case "person":
      // A person's own Task is theirs to move.
      if (task.status !== "waiting") return { mark: "waiting", text: "has it" };
      if (line.asks) return severalAsked(line.who, line.asks);
      return { mark: "waiting", text: `to ${task.waiting_on === "approval" ? "approve" : "answer"}: ${line.status}`, full: line.statusTitle };
    case "backlog":
      return { mark: null, who: null, text: "Backlog" };
    case "unseen":
      return { mark: null, text: "In progress" };
    default:
      return { mark: "waiting", text: line.status };
  }
}

/** What a closed Task says: how it ended, and with a build that tells, whether its work is live. */
function closedText(task: TaskDto): string {
  if (task.status === "canceled") return "Canceled";
  const release = releaseLabel(task);
  return release === undefined ? "Done ✓" : `Done · ${release}`;
}

export function shortLine(task: TaskDto, sources: ShortLineOptions): ShortLine {
  const { ref } = task;
  const name = `${ref}: ${task.title}`;
  if (isClosed(task.status)) return { ref, tone: "closed", mark: task.status === "done" ? "done" : "canceled", who: null, text: closedText(task), since: "", title: name };
  const { runs, queued, me, now, zone } = sources;
  const card = cardFor(task, [], runs, queued, me, sources);
  const run = describeTaskActivity(task, runs, now);
  const ball = ballOf(card, { now, zone, activity: run && doingNow(run, now) });
  const line = taskLine(card, ball, { now, zone, runOf: () => run });
  const { mark, text, who = line.who, tone = "plain", full = text, timed = line.timed } = said(card, line, ball, reportsGiveQuestion(sources.reports ?? [], task));
  const update = sources.branched && mark === "working" && run?.said ? lastUpdate(run.said, now) : undefined;
  // Keep qualifications such as “Answering …” when the status says more than the update.
  const separate = update && text === `${update.age} ${update.quote}`;
  return {
    ref, tone, mark, who, model: line.model,
    // After a name the words go on in the same sentence: `scout back 15:25`, but `scout PR #42`.
    text: separate ? update.quote : who === null ? text : lower(text),
    since: separate ? update.age : timed ? "" : line.since,
    title: [name, joined(who === null ? full : `${who}: ${full}`, line.sinceTitle)].join("\n"),
  };
}

/** How many Tasks of one message are shown before the rest fold into `+N`. */
export const MAX_SHORT_LINES = 3;

/** What waits on the reader and what nobody is on come first, so that `+N` never hides them; closed Tasks come last. */
const rank = ({ mark, tone }: ShortLine) => (tone === "you" ? 0 : mark === "nobody" ? 1 : tone === "closed" ? 3 : 2);

/** The lines of the Tasks one message led to, each Task once, and by number within what comes first. */
export function shortLines(tasks: readonly TaskDto[], sources: ShortLineOptions): ShortLine[] {
  const unique = new Map(tasks.map((task) => [task.ref.toUpperCase(), task]));
  return [...unique.values()]
    .map((task) => shortLine(task, sources))
    .toSorted((one, other) => rank(one) - rank(other) || (taskNumberOf(one.ref) ?? 0) - (taskNumberOf(other.ref) ?? 0));
}
