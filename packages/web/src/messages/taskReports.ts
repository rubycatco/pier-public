/**
 * What Tasks reported in a thread, shown where the thread is listed (its reply bar in the channel, its row in
 * Activity) so that nobody opens it for that (T-1051). The server gives them only while nothing else is unread there
 * (`InboxEntry.task_reports`). A Task done or canceled is read by being seen; one that waits for a person is not.
 */

import { summarizeThreadTopic, type InboxEntry, type TaskDto, type TaskReportDto } from "@pier/shared/protocol";

import { asksOf } from "../tasks/asks.ts";

/** How long a report must stay in view to count as seen, so that scrolling past reads nothing. */
export const REPORT_SEEN_AFTER_MS = 1_000;

/** A report is shared with the thread. Address the reader only when the live Task asks them. */
export function reportLead(report: TaskReportDto, yours = false): string {
  switch (report.status) {
    case "done": return "is done";
    case "canceled": return "was canceled";
    case "waiting":
      if (report.waiting_on === "approval") return yours ? "waits for your approval" : "waits for approval";
      return yours ? "waits for your answer" : "waits for an answer";
  }
}

export const reportSentence = (report: TaskReportDto, yours = false): string =>
  `${report.task_ref} ${reportLead(report, yours)}${report.text === "" ? "" : `: ${report.text}`}`;

/**
 * How far a thread is read once the reports in `seen` were: through the last of them with every one before it seen
 * too, stopping short of one that still waits for a person. Undefined when that reads nothing.
 */
export function readThrough(reports: readonly TaskReportDto[], seen: ReadonlySet<number>): number | undefined {
  let through: number | undefined;
  for (const report of reports) {
    if (report.status === "waiting" || !seen.has(report.seq)) break;
    through = report.seq;
  }
  return through;
}

/** A thread whose reports were read where it is listed: they stay there while the reader does. */
export interface ReadReports {
  readonly entry: InboxEntry;
  readonly reports: readonly TaskReportDto[];
}

/** The Tasks the page knows of, by their `T-n`. */
export type KnownTasks = ReadonlyMap<string, Pick<TaskDto, "status">>;

/**
 * False once a Task that was reported done or canceled is at work again. That posts nothing in the thread, so neither
 * the thread's preview nor what was read here would change by itself. A Task the page does not know counts as ended.
 */
export function stillEnded(report: Pick<TaskReportDto, "status" | "task_ref">, tasks: KnownTasks): boolean {
  const task = tasks.get(report.task_ref.toUpperCase());
  return report.status === "waiting" || task === undefined || task.status === report.status;
}

/** The server cuts what a report says here. */
const REPORT_CHARS = 120;

/** What tells whether a Task still asks what was reported. */
type AskedTask = Pick<TaskDto, "status" | "title" | "waiting_on" | "waiting_note"> & Partial<Pick<TaskDto, "asks" | "waiting_for_kind">>;

/** The question of `ask` in the words of a report, which the server makes in the same way (`taskReportOf`). */
const questionOf = (ask: Pick<TaskDto, "waiting_note">): string | undefined =>
  summarizeThreadTopic((ask.waiting_note ?? "").replace(/^\s*TL;DR:\s+(?=.)/i, ""), REPORT_CHARS);

/** All a report of `ask` says: the Task's title when it asks nothing in words. */
const textOf = (ask: AskedTask): string => questionOf(ask) ?? summarizeThreadTopic(ask.title, REPORT_CHARS) ?? "";

/**
 * `reports` as their Tasks stand now, for those kept on screen after their thread was read (T-1213:17): an ending while
 * the Task stays ended (`stillEnded`), and one report for each thing the Task still asks a person. Answered or approved,
 * a request is not told any more. A report does not name its request, so it is known by all its words, as #83 also
 * begins #831; when none has those of what is asked now, the latest of its kind says that instead. A Task the page does
 * not know is taken at their word.
 */
export function reportsNow(reports: readonly TaskReportDto[], tasks: ReadonlyMap<string, AskedTask>): readonly TaskReportDto[] {
  const now = new Map<number, TaskReportDto>();
  const waiting = new Map<string, TaskReportDto[]>();
  for (const report of reports) {
    const ref = report.task_ref.toUpperCase();
    if (report.status === "waiting" && tasks.has(ref)) waiting.set(ref, [report, ...(waiting.get(ref) ?? [])]);
    else if (stillEnded(report, tasks)) now.set(report.seq, report);
  }
  for (const [ref, latestFirst] of waiting) {
    const untold = new Set(asksOf(tasks.get(ref)!).filter((ask) => ask.waiting_for_kind !== "agent").toReversed());
    const tell = (says: (report: TaskReportDto, ask: AskedTask) => TaskReportDto | undefined): void => {
      for (const report of latestFirst) {
        if (now.has(report.seq)) continue;
        for (const ask of untold) {
          const told = report.waiting_on === undefined || ask.waiting_on === report.waiting_on ? says(report, ask) : undefined;
          if (told === undefined) continue;
          now.set(report.seq, told);
          untold.delete(ask);
          break;
        }
      }
    };
    tell((report, ask) => (textOf(ask) === report.text ? report : undefined));
    tell((report, ask) => ({ ...report, text: textOf(ask) }));
  }
  return reports.flatMap(({ seq }) => now.get(seq) ?? []);
}

/**
 * Whether `reports` already give the question `task` asks now, for a line shown beside them (T-1525). One of an earlier
 * question does not count.
 */
export function reportsGiveQuestion(reports: readonly TaskReportDto[], task: Pick<TaskDto, "ref" | "waiting_note">): boolean {
  const asked = questionOf(task);
  return asked !== undefined && reports.some(({ status, task_ref, text }) => status === "waiting" && task_ref.toUpperCase() === task.ref.toUpperCase() && text === asked);
}

/** `one` and `other` as one list by their place in the thread, each report once. */
export function joinReports(one: readonly TaskReportDto[], other: readonly TaskReportDto[]): readonly TaskReportDto[] {
  const bySeq = new Map([...one, ...other].map((report) => [report.seq, report]));
  return [...bySeq.values()].toSorted((a, b) => a.seq - b.seq);
}

/** What is kept of `entry` once it is read through `through`, with what was kept of it before. */
export function keepRead(before: ReadReports | undefined, entry: InboxEntry, through: number): ReadReports {
  return { entry, reports: joinReports(before?.reports ?? [], (entry.task_reports ?? []).filter((report) => report.seq <= through)) };
}

/** `read` without the Tasks at work again since (`stillEnded`), nor the threads that leaves nothing of. */
export function withoutReopenedReports(read: ReadonlyMap<string, ReadReports>, tasks: KnownTasks): ReadonlyMap<string, ReadReports> {
  const kept = new Map<string, ReadReports>();
  for (const [id, { entry, reports }] of read) {
    const ended = reports.filter((report) => stillEnded(report, tasks));
    if (ended.length > 0) kept.set(id, { entry, reports: ended });
  }
  return kept;
}

/**
 * The reports to show for a thread: the unread ones, after those read here during this visit. None while something
 * else is unread in it, such as a reply: it then shows as any unread thread does.
 */
export function reportsToShow(
  entry: Pick<InboxEntry, "unread" | "task_reports"> | undefined,
  read: ReadReports | undefined,
): readonly TaskReportDto[] {
  if (entry !== undefined && entry.unread > 0 && entry.task_reports === undefined) return [];
  return joinReports(read?.reports ?? [], entry?.task_reports ?? []);
}
